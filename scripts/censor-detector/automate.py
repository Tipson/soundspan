"""Run one bounded local SoundSpan comparison tick; schedule invocations externally."""

import argparse
from contextlib import closing
import hashlib
import json
from math import ceil
import os
from pathlib import Path
import sqlite3
import stat
import time

import batch
from submit import SoundSpanApi, TOKEN_ENV, retry_request, stops_queue


MAX_SHARDS = 8
LOCK_DB = 'worker-lock.sqlite3'
STATE_DB = 'checkpoint.sqlite3'
SNAPSHOT_FIELDS = (*batch.META_FIELDS, batch.AB_FIELD, 'analyzerVersion', 'referenceSha256', 'currentSha256')


def new_report():
    return dict(pairs=0, missingReference=0, missingCurrent=0, unplayed=0, ready=0,
                alreadySent=0, sent=0, errors=[])


def private_directory(path):
    if path.is_symlink():
        raise ValueError('worker directory must not be a symlink')
    path.mkdir(mode=0o700, exist_ok=True)
    if not path.is_dir():
        raise ValueError('expected a worker directory')
    if os.name == 'posix' and path.stat().st_mode & 0o077:
        raise ValueError('worker directory must be private (mode 0700)')


def open_database(directory, name):
    path = directory / name
    if path.is_symlink():
        raise ValueError('worker databases must not be symlinks')
    return sqlite3.connect(path, timeout=0)


class Checkpoint:
    """Store acknowledged snapshot identities and absolute API retry deadlines."""

    def __init__(self, database, endpoint):
        self.db = database
        self.endpoint = endpoint
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS delivered (digest TEXT PRIMARY KEY NOT NULL);
            CREATE TABLE IF NOT EXISTS cooldown (endpoint TEXT PRIMARY KEY NOT NULL, until REAL NOT NULL);
        ''')

    def key(self, payload):
        identity = [self.endpoint, *(payload.get(field) for field in SNAPSHOT_FIELDS)]
        return hashlib.sha256(json.dumps(identity, separators=(',', ':')).encode()).hexdigest()

    def acknowledged(self, digest):
        return self.db.execute('SELECT 1 FROM delivered WHERE digest = ?', (digest,)).fetchone() is not None

    def mark_acknowledged(self, digest):
        with self.db:
            self.db.execute('INSERT OR IGNORE INTO delivered VALUES (?)', (digest,))

    def defer(self, seconds):
        # A pathological numeric header must not overflow a timestamp.
        deadline = time.time() + min(seconds, 253402300799)
        with self.db:
            self.db.execute('INSERT INTO cooldown VALUES (?, ?) ON CONFLICT(endpoint) DO UPDATE '
                            'SET until = excluded.until', (self.endpoint, deadline))

    def retry_in(self):
        row = self.db.execute('SELECT until FROM cooldown WHERE endpoint = ?', (self.endpoint,)).fetchone()
        return max(0, ceil(row[0] - time.time())) if row else 0


def exists_as_audio(path):
    """Distinguish a missing asset from an existing but invalid asset."""
    try:
        mode = path.stat().st_mode
    except (FileNotFoundError, NotADirectoryError):
        return False
    if not stat.S_ISREG(mode):
        raise ValueError('audio path must point to a regular file')
    return True


def eligible_rows(rows, reference_root, candidate_root, report, shard):
    """Inspect only named paths; never decode an invalid or unavailable pair."""
    available = []
    for number, row in enumerate(rows, 1):
        try:
            meta, reference, current = batch.parse_row(row, reference_root, candidate_root)
            has_reference = exists_as_audio(reference)
            has_current = exists_as_audio(current)
        except (ValueError, OSError, RuntimeError):
            report['errors'].append({'shard': shard, 'row': number, 'code': 'invalid_row'})
            continue
        report['missingReference'] += int(not has_reference)
        report['missingCurrent'] += int(not has_current)
        if has_reference and has_current:
            available.append((number, (meta['source'], meta['trackId']), row))
    return available


def run_shard(rows, roots, cache, api, checkpoint, report, shard):
    """Gate each shard on trusted play counts, then compare and import sequentially."""
    available = eligible_rows(rows, *roots, report, shard)
    if not available:
        return True
    targets = dict.fromkeys(target for _, target, _ in available)
    request = {'targets': [{'source': source, 'trackId': track_id} for source, track_id in targets]}
    status, _, body = retry_request(lambda: api.post(request, played=True), defer=checkpoint.defer)
    if status != 200:
        report['errors'].append({'shard': shard, 'code': 'played_request_failed', 'status': status})
        return False
    try:
        played = api.played_targets(body, targets)
    except (ValueError, RecursionError):
        report['errors'].append({'shard': shard, 'code': 'invalid_played_response'})
        return False

    for number, key, row in available:
        if key not in played:
            report['unplayed'] += 1
            continue
        result = batch.process([row], *roots, cache)
        for issue in result['errors']:
            report['errors'].append({'shard': shard, 'row': number, 'code': issue['code']})
        for payload in result['ready']:
            report['ready'] += 1
            digest = checkpoint.key(payload)
            if checkpoint.acknowledged(digest):
                report['alreadySent'] += 1
                continue
            status, _, _ = retry_request(lambda: api.post(payload), defer=checkpoint.defer)
            if status == 200:
                checkpoint.mark_acknowledged(digest)
                report['sent'] += 1
            else:
                report['errors'].append({'shard': shard, 'row': number, 'code': 'submit_failed', 'status': status})
                if stops_queue(status):
                    return False
    return True


def run(shards, roots, directory, api, report):
    """Hold an independent SQLite lock while committing acknowledgments individually."""
    with closing(open_database(directory, LOCK_DB)) as lease:
        try:
            lease.execute('BEGIN IMMEDIATE')
        except sqlite3.OperationalError as error:
            if error.sqlite_errorcode in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                report['errors'].append({'code': 'worker_busy'})
                return
            raise
        cache = directory / 'comparisons'
        private_directory(cache)
        with closing(open_database(directory, STATE_DB)) as database:
            checkpoint = Checkpoint(database, api.endpoint)
            if retry_in := checkpoint.retry_in():
                report.update(retryInSeconds=retry_in)
                report['errors'].append({'code': 'api_backoff'})
                return
            for number, rows in enumerate(shards, 1):
                if not run_shard(rows, roots, cache, api, checkpoint, report, number):
                    if retry_in := checkpoint.retry_in():
                        report.update(retryInSeconds=retry_in)
                    break


def main(argv=None, *, token=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifests', nargs='+', type=Path, help=f'up to {MAX_SHARDS} local manifest shards')
    parser.add_argument('--origin', required=True)
    parser.add_argument('--reference-root', required=True, type=Path)
    parser.add_argument('--candidate-root', required=True, type=Path)
    parser.add_argument('--state-dir', required=True, type=Path, help='private local state directory outside both roots')
    args = parser.parse_args(argv)
    report = new_report()
    if len(args.manifests) > MAX_SHARDS:
        parser.error(f'choose at most {MAX_SHARDS} manifest shards per run')
    try:
        api = SoundSpanApi(args.origin, os.environ.get(TOKEN_ENV, '') if token is None else token)
    except ValueError:
        parser.error(f'expected an HTTPS or HTTP loopback origin and {TOKEN_ENV} in a protected environment')
    try:
        roots = args.reference_root.resolve(), args.candidate_root.resolve()
        directory = args.state_dir
        if not all(root.is_dir() for root in roots) or any(directory.resolve().is_relative_to(root) for root in roots):
            raise ValueError('invalid paths')
        shards = [batch.read_manifest(path) for path in args.manifests]
        report['pairs'] = sum(map(len, shards))
    except (OSError, ValueError, RuntimeError):
        report['errors'].append({'code': 'invalid_manifest_or_roots'})
    else:
        try:
            private_directory(directory)
            run(shards, roots, directory, api, report)
        except (OSError, ValueError, sqlite3.Error):
            report['errors'].append({'code': 'worker_state_or_payload_error'})
    print(json.dumps(report, allow_nan=False))
    return int(bool(report['errors']))


if __name__ == '__main__':
    # The analyzer's child decoder must not inherit the API credential.
    raise SystemExit(main(token=os.environ.pop(TOKEN_ENV, '')))
