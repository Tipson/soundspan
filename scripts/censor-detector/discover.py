#!/usr/bin/env python3
"""Build batch manifest shards from authorized local metadata exports only.

A pair means exact normalized artist/title and compatible duration, not proof
of the same performance. Paths are checked lexically, not opened or resolved;
consumers must enforce containment under their authorized media roots.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass
import json
from math import isfinite
from pathlib import Path
import re
from unicodedata import category, normalize


SOURCES = ("library", "youtube", "vk", "yandex")
AB_FIELD = "candidateLibraryTrackId"
LIBRARY_ID = re.compile(r"[A-Za-z0-9_-]{1,256}")
DURATION_TOLERANCE_SECONDS = 8
# Mirror the batch reader's limits without importing its audio dependencies.
SHARD_SIZE = 80
MAX_MANIFEST_BYTES = 256 * 1024
AUDIO_SUFFIXES = {".mp3", ".m4a", ".flac", ".ogg", ".wav", ".opus", ".aac", ".webm"}
OUTCOMES = ("paired", "noMetadataMatch", "sameCatalogTrack", "durationMismatch", "durationUnknown", "ambiguous")


@dataclass(frozen=True)
class Track:
    """Validated export row with normalized metadata and opaque identity."""

    track_id: str
    artist: str
    title: str
    duration: float | None
    relative_path: str
    source: str = "library"
    source_version: str = ""
    candidate_library_track_id: str | None = None


def metadata_key(value: str) -> str:
    """Normalize canonical Unicode, case and whitespace without fuzzy matching."""
    return normalize("NFC", " ".join(normalize("NFC", value).casefold().split()))


def required_text(row: dict, field: str, label: str) -> str:
    """Read a non-blank Unicode scalar string without modifying it."""
    value = row.get(field)
    if (not isinstance(value, str) or not value.strip()
            or any(category(char) == "Cs" for char in value)):
        raise ValueError(f"{label}.{field}: expected a non-blank Unicode string")
    return value


def identity_text(row: dict, field: str, label: str) -> str:
    """Accept only identity fields that the batch reader can consume as-is."""
    value = required_text(row, field, label)
    if len(value) > 128 or value != value.strip() or not value.isprintable() or "://" in value:
        raise ValueError(f"{label}.{field}: expected a printable identity of up to 128 characters")
    return value


def duration_seconds(value: object, location: str) -> float | None:
    """Allow missing, null or zero as unknown; validate known seconds."""
    if value is None:
        return None
    if type(value) in (int, float):
        try:
            seconds = float(value)
        except OverflowError:
            seconds = float("inf")
        if isfinite(seconds) and seconds >= 0:
            return seconds or None
    raise ValueError(f"{location}.duration: expected null or finite non-negative seconds")


def read_export(path: Path, label: str) -> tuple[list[Track], int]:
    """Validate an entire export; collapse equivalent but not conflicting rows."""
    try:
        records = json.loads(path.read_text(encoding="utf-8-sig"))
    except (UnicodeError, ValueError) as error:
        raise ValueError(f"{label}: expected a UTF-8 JSON array") from error
    if not isinstance(records, list):
        raise ValueError(f"{label}: expected a JSON array")

    unique: dict[tuple[str, str, str], Track] = {}
    for index, row in enumerate(records):
        location = f"{label}[{index}]"
        if not isinstance(row, dict):
            raise ValueError(f"{location}: expected an object")
        track_id = identity_text(row, "trackId", location)
        artist = metadata_key(required_text(row, "artist", location))
        title = metadata_key(required_text(row, "title", location))
        duration = duration_seconds(row.get("duration"), location)
        relative_path = required_text(row, "relativePath", location)
        if (len(relative_path) > 1024 or any(part in ("", ".", "..") for part in relative_path.split("/"))
                or any(char in '\\:<>"|?*' or category(char) == "Cc" for char in relative_path)
                or Path(relative_path).suffix.lower() not in AUDIO_SUFFIXES):
            raise ValueError(f"{location}.relativePath: expected a safe relative audio path")

        source, version, ab_id = "library", "", None
        if label == "candidates":
            source = required_text(row, "source", location)
            if source not in SOURCES:
                raise ValueError(f"{location}.source: expected one of {', '.join(SOURCES)}")
            version = identity_text(row, "sourceVersion", location)
            if AB_FIELD in row:
                ab_id = row[AB_FIELD]
                if not isinstance(ab_id, str) or LIBRARY_ID.fullmatch(ab_id) is None:
                    raise ValueError(f"{location}.{AB_FIELD}: expected a library track ID")

        key = (source, track_id, version)
        track = Track(track_id, artist, title, duration, relative_path, source, version, ab_id)
        if unique.setdefault(key, track) != track:
            raise ValueError(f"{location}: conflicting identity in export")
    return [unique[key] for key in sorted(unique)], len(records) - len(unique)


def find_reference(candidate: Track, matches: list[Track]) -> tuple[str, Track | None]:
    """Require exactly one eligible reference; never use duration to rank ties."""
    if not matches:
        return "noMetadataMatch", None
    eligible = [ref for ref in matches
                if candidate.source != "library" or candidate.track_id != ref.track_id]
    if not eligible:
        return "sameCatalogTrack", None
    duration = candidate.duration
    if duration is None:
        return "durationUnknown", None
    compatible = [ref for ref in eligible
                  if ref.duration is not None and abs(duration - ref.duration) <= DURATION_TOLERANCE_SECONDS]
    if len(compatible) > 1:
        return "ambiguous", None
    if any(ref.duration is None for ref in eligible):
        return "durationUnknown", None
    if not compatible:
        return "durationMismatch", None
    return "paired", compatible[0]


def build_manifest(originals: list[Track], candidates: list[Track]) -> tuple[list[dict[str, str]], dict]:
    """Return batch rows and mutually exclusive outcomes for unique candidates."""
    index: dict[tuple[str, str], list[Track]] = defaultdict(list)
    for original in originals:
        index[original.artist, original.title].append(original)

    rows = []
    paired_refs = set()
    outcomes = dict.fromkeys(OUTCOMES, 0)
    by_source = {source: dict.fromkeys(OUTCOMES, 0) for source in SOURCES}
    for candidate in candidates:
        status, ref = find_reference(candidate, index.get((candidate.artist, candidate.title), []))
        outcomes[status] += 1
        by_source[candidate.source][status] += 1
        if ref is None:
            continue
        paired_refs.add(ref.track_id)
        rows.append({
            "trackId": candidate.track_id,
            "referenceTrackId": ref.track_id,
            "source": candidate.source,
            "sourceVersion": candidate.source_version,
            "candidate": candidate.relative_path,
            "reference": ref.relative_path,
        })
        if candidate.candidate_library_track_id is not None:
            rows[-1][AB_FIELD] = candidate.candidate_library_track_id
    return rows, {
        "candidates": len(candidates),
        "unknownOriginalDurations": sum(track.duration is None for track in originals),
        "unknownCandidateDurations": sum(track.duration is None for track in candidates),
        **outcomes,
        "bySource": by_source,
        "referenceCoverage": {
            "total": len(originals),
            "paired": len(paired_refs),
            "unpaired": len(originals) - len(paired_refs),
        },
    }


def shard_payloads(rows: list[dict[str, str]]) -> Iterator[bytes]:
    """Bound each JSON array by both its row count and encoded byte size."""
    encoded: list[bytes] = []
    size = 5  # [ followed by newline; newline, ] and newline at the end.
    for row in rows:
        item = json.dumps(row, ensure_ascii=False).encode("utf-8")
        if encoded and (len(encoded) == SHARD_SIZE or size + 2 + len(item) > MAX_MANIFEST_BYTES):
            yield b"[\n" + b",\n".join(encoded) + b"\n]\n"
            encoded = []
            size = 5
        size += len(item) + (2 if encoded else 0)
        encoded.append(item)
    if encoded:
        yield b"[\n" + b",\n".join(encoded) + b"\n]\n"


def write_shards(directory: Path, rows: list[dict[str, str]]) -> int:
    """Write UTF-8 JSON arrays to a fresh or empty output directory."""
    directory.mkdir(exist_ok=True)
    if directory.is_symlink() or next(directory.iterdir(), None) is not None:
        raise ValueError("--out-dir must be a new or empty directory (not a symlink)")
    count = 0
    for count, payload in enumerate(shard_payloads(rows), 1):
        with (directory / f"manifest-{count:04d}.json").open("xb") as file:
            file.write(payload)
    return count


def main() -> None:
    """Parse the offline CLI, write manifest shards and print statistics."""
    parser = argparse.ArgumentParser(description=(
        "Build offline batch manifests from two UTF-8 JSON arrays. Match exact normalized "
        "artist/title with duration difference up to 8 seconds; unknown durations do not "
        "qualify. This does not verify recordings. "
        "Print aggregate statistics as JSON after writing shards."
    ))
    parser.add_argument("--originals", required=True, type=Path, help="originals export JSON file")
    parser.add_argument("--candidates", required=True, type=Path, help="candidates export JSON file")
    parser.add_argument("--out-dir", required=True, type=Path, help="new or empty manifest directory")
    args = parser.parse_args()

    try:
        originals, duplicate_originals = read_export(args.originals, "originals")
        candidates, duplicate_candidates = read_export(args.candidates, "candidates")
        rows, stats = build_manifest(originals, candidates)
        stats["duplicateOriginalRows"] = duplicate_originals
        stats["duplicateCandidateRows"] = duplicate_candidates
        stats["shards"] = write_shards(args.out_dir, rows)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print(json.dumps(stats, indent=2))


if __name__ == "__main__":
    main()
