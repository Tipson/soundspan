"""Build an offline analysis report from a bounded manifest of existing local files."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile

# This CLI processes one pair at a time and never fans out its CPU libraries.
os.environ['OPENBLAS_NUM_THREADS'] = '1'
os.environ['OMP_NUM_THREADS'] = '1'

from pair_metrics import ANALYZER_VERSION, EVENT_WEIGHTS, MAX_BYTES, MAX_EVENTS, analyze, decode

MAX_PAIRS = 80
MAX_MANIFEST_BYTES = 256 * 1024
MAX_CACHE_ENTRY_BYTES = 64 * 1024
LIBRARY_ID = r'[A-Za-z0-9_-]{1,256}'
TARGET_IDS = {'library': LIBRARY_ID, 'youtube': r'[A-Za-z0-9_-]{11}',
              'vk': r'-?[0-9]{1,20}_[0-9]{1,20}', 'yandex': r'[0-9]{1,20}'}
SOURCE_VERSION = r'[A-Za-z0-9._:+-]{1,96}'
META_FIELDS = ('trackId', 'referenceTrackId', 'source', 'sourceVersion')
AB_FIELD = 'candidateLibraryTrackId'
ROW_FIELDS = set(META_FIELDS) | {'reference', 'candidate'}
AUDIO_SUFFIXES = {'.mp3', '.m4a', '.flac', '.ogg', '.wav', '.opus', '.aac', '.webm'}
TIME_FIELDS = ('startMs', 'endMs', 'referenceStartMs', 'referenceEndMs')


class PairError(Exception):
    """An operator-safe error code; never includes file paths or FFmpeg stderr."""


def input_path(root, value):
    """Accept only existing-file paths relative to their designated input root."""
    if (not isinstance(value, str) or not 1 <= len(value) <= 1024
            or any(ord(c) < 32 or c in '\\:<>"|?*' for c in value)
            or any(part in ('', '.', '..') for part in value.split('/'))
            or Path(value).suffix.lower() not in AUDIO_SUFFIXES):
        raise ValueError('invalid audio path')
    path = (root / value).resolve()
    if not path.is_relative_to(root):
        raise ValueError('audio path outside input root')
    return path


def read_manifest(path):
    """Bound the document and queue length before loading any media."""
    with path.open('rb') as stream:
        data = stream.read(MAX_MANIFEST_BYTES + 1)
    if len(data) > MAX_MANIFEST_BYTES:
        raise ValueError('manifest too large')
    rows = json.loads(data.decode('utf-8-sig'))
    if not isinstance(rows, list) or not 1 <= len(rows) <= MAX_PAIRS:
        raise ValueError('invalid pair count')
    return rows


def parse_row(row, reference_root, candidate_root):
    """Validate one pair so malformed entries cannot block later rows."""
    if not isinstance(row, dict) or set(row) - {AB_FIELD} != ROW_FIELDS:
        raise ValueError('invalid row fields')
    meta = {key: row[key] for key in META_FIELDS}
    if not all(isinstance(value, str) for value in meta.values()) or meta['source'] not in TARGET_IDS:
        raise ValueError('invalid source or metadata')
    if (re.fullmatch(TARGET_IDS[meta['source']], meta['trackId']) is None
            or re.fullmatch(LIBRARY_ID, meta['referenceTrackId']) is None
            or re.fullmatch(SOURCE_VERSION, meta['sourceVersion']) is None):
        raise ValueError('invalid track identity or source version')
    if AB_FIELD in row:
        candidate_id = row[AB_FIELD]
        if not isinstance(candidate_id, str) or re.fullmatch(LIBRARY_ID, candidate_id) is None:
            raise ValueError('invalid A/B library track ID')
        meta[AB_FIELD] = candidate_id
    return meta, input_path(reference_root, row['reference']), input_path(candidate_root, row['candidate'])


def file_bytes(path, role):
    """Read and hash exactly the bounded bytes subsequently sent to the decoder."""
    try:
        if not stat.S_ISREG(path.stat().st_mode):
            raise OSError('not a regular file')
        flags = os.O_RDONLY | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_NOFOLLOW', 0)
        with os.fdopen(os.open(path, flags), 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise OSError('not a regular file')
            if not 0 < info.st_size <= MAX_BYTES:
                raise PairError(f'{role}_unsupported_size')
            data = stream.read(MAX_BYTES + 1)
            if not 0 < len(data) <= MAX_BYTES:
                raise PairError(f'{role}_unsupported_size')
    except OSError as error:
        raise PairError(f'{role}_unavailable') from error
    return data, hashlib.sha256(data).hexdigest()


def decode_input(data, role):
    """Translate decoder failure into a safe, role-specific batch error."""
    try:
        return decode(data)
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        raise PairError(f'{role}_decode_failed') from error


def cache_path(cache_dir, identity):
    key = hashlib.sha256(json.dumps(identity).encode()).hexdigest()
    return cache_dir / f'{key}.json'


def valid_result(result):
    """Treat missing or malformed cache state as a miss, never as a finished pair."""
    if not isinstance(result, dict) or result.keys() != {'match', 'priority', 'events', 'diagnostics'}:
        return False
    match, priority, events = (result[k] for k in ('match', 'priority', 'events'))
    if not isinstance(result['diagnostics'], dict) or not isinstance(events, list) or len(events) > MAX_EVENTS:
        return False
    if match in ('uncertain', 'different_recording'):
        return priority is None and not events
    if match != 'same_recording' or type(priority) is not int or not 0 <= priority <= 100:
        return False
    for event in events:
        if (not isinstance(event, dict) or event.keys() != {*TIME_FIELDS, 'kind'}
                or event['kind'] not in EVENT_WEIGHTS
                or any(type(event[k]) is not int or event[k] < 0 for k in TIME_FIELDS)
                or event['startMs'] >= event['endMs']
                or event['referenceStartMs'] >= event['referenceEndMs']):
            return False
    return True


def read_cache(path, identity):
    """Read an operator-owned cache without depending on it for queue progress."""
    try:
        if not stat.S_ISREG(path.lstat().st_mode):
            return None
        with path.open('rb') as stream:
            raw = stream.read(MAX_CACHE_ENTRY_BYTES + 1)
        if len(raw) > MAX_CACHE_ENTRY_BYTES:
            return None
        entry = json.loads(raw)
        if entry['identity'] == identity and valid_result(entry['result']):
            json.dumps(entry['result'], allow_nan=False)
            return entry['result']
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        pass
    return None


def write_cache(path, identity, result):
    """Atomically store a successful comparison; cache I/O does not discard results."""
    try:
        with tempfile.TemporaryDirectory(dir=path.parent) as temp:
            entry = Path(temp) / 'entry'
            with os.fdopen(os.open(entry, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w',
                           encoding='utf-8') as stream:
                json.dump({'identity': identity, 'result': result}, stream, allow_nan=False)
            os.replace(entry, path)
    except OSError:
        pass


def compare_pair(reference, candidate, cache_dir):
    """Hash the current byte snapshots and reuse only their ordered comparison."""
    reference_data, reference_hash = file_bytes(reference, 'reference')
    current_data, current_hash = file_bytes(candidate, 'candidate')
    identity = [ANALYZER_VERSION, current_hash, reference_hash]
    path = cache_path(cache_dir, identity)
    result = read_cache(path, identity)
    hit = result is not None
    if not hit:
        left = decode_input(reference_data, 'reference')
        right = decode_input(current_data, 'candidate')
        try:
            result = analyze(left, right)
        except (ValueError, ArithmeticError, RuntimeError) as error:
            raise PairError('analysis_failed') from error
        write_cache(path, identity, result)
    return result, hit, reference_hash, current_hash


def process(rows, reference_root, candidate_root, cache_dir):
    """Process each pair independently in order and split payloads from diagnostics."""
    report = {'ready': [], 'errors': [], 'diagnostics': []}
    for number, row in enumerate(rows, 1):
        try:
            meta, reference, candidate = parse_row(row, reference_root, candidate_root)
        except (ValueError, OSError, RuntimeError):
            report['errors'].append({'row': number, 'code': 'invalid_row'})
            continue
        try:
            result, hit, reference_hash, current_hash = compare_pair(reference, candidate, cache_dir)
            report['ready'].append({
                **meta, 'analyzerVersion': ANALYZER_VERSION, 'currentSha256': current_hash,
                'referenceSha256': reference_hash, 'match': result['match'], 'priority': result['priority'],
                'probability': None, 'events': result['events'],
            })
            report['diagnostics'].append({'row': number, 'cacheHit': hit, **result['diagnostics']})
        except PairError as error:
            report['errors'].append({'row': number, 'code': str(error)})
    return report


def main():
    """Write local JSON only; there is no import, POST, or publishing operation."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest', type=Path)
    parser.add_argument('--reference-root', required=True, type=Path)
    parser.add_argument('--candidate-root', required=True, type=Path)
    parser.add_argument('--cache-dir', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    try:
        reference, candidate = args.reference_root.resolve(), args.candidate_root.resolve()
        if not reference.is_dir() or not candidate.is_dir():
            raise ValueError('input roots must exist')
        rows = read_manifest(args.manifest)
    except (OSError, ValueError, RuntimeError):
        parser.exit(2, 'Invalid manifest or input roots\n')
    try:
        args.cache_dir.mkdir(mode=0o700, exist_ok=True)
        if not args.cache_dir.is_dir():
            raise ValueError('invalid cache directory')
        with os.fdopen(os.open(args.output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w',
                       encoding='utf-8') as output:
            report = process(rows, reference, candidate, args.cache_dir)
            json.dump(report, output, ensure_ascii=False, allow_nan=False, indent=2)
            output.write('\n')
    except (OSError, ValueError):
        parser.exit(2, 'Cannot create or finish the report/cache; choose a fresh output file and an existing cache parent\n')
    return 0 if report['ready'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
