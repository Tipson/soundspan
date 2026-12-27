"""Bounded idle maintenance for completed audio. The standalone CLI only previews."""

import argparse
import json
import re
import stat
import sys
import time
from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass
from pathlib import Path

NAME = re.compile(r"[A-Za-z0-9_-]{11}-(LOW|MEDIUM|HIGH|LOSSLESS)\.(webm|m4a|mp4|aac|opus)")
TTL = 14 * 86400
GRACE = 86400
BATCH = 64


@dataclass(frozen=True)
class Entry:
    """Identity and freshness captured without following links."""

    path: Path
    size: int
    modified_ns: int
    inode: int
    device: int


def inspect_entry(path: Path) -> Entry | None:
    """Accept only single-link regular files owned by the audio spool."""
    if not NAME.fullmatch(path.name):
        return None
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not info.st_size:
        return None
    return Entry(path, info.st_size, info.st_mtime_ns, info.st_ino, info.st_dev)


def snapshot(root: Path) -> list[Entry]:
    """Scan a single trusted directory without entering subdirectories."""
    if not stat.S_ISDIR(root.lstat().st_mode):
        raise ValueError("Expected a real spool directory")
    return [item for path in root.iterdir() if (item := inspect_entry(path)) is not None]


def plan(rows: list[Entry], limit: int, now: float) -> list[tuple[Entry, str]]:
    """Expire cold tracks first; trim to 85% only outside the recent window."""
    if limit <= 0:
        raise ValueError("Expected positive spool limit")
    remaining = sum(row.size for row in rows)
    batch: list[tuple[Entry, str]] = []
    for row in sorted(rows, key=lambda item: (item.modified_ns, item.path)):
        age = now - row.modified_ns / 1e9
        if age < GRACE or (age < TTL and remaining <= limit * 85 // 100):
            break
        batch.append((row, "ttl" if age >= TTL else "lru"))
        remaining -= row.size
        if len(batch) == BATCH:
            break
    return batch


def sweep(
    root: Path,
    limit: int,
    remove: Callable[[Path], bool] | None = None,
    lock: AbstractContextManager[object] | None = None,
) -> dict[str, int]:
    """Preview by default. In-process maintenance delegates deletion to the pin owner."""
    rows = snapshot(root)
    batch = plan(rows, limit, time.time())
    removed = removed_bytes = 0
    if remove is not None:
        if lock is None:
            raise ValueError("Maintenance requires the stream owner's lock")
        for row, _ in batch:
            with lock:
                if inspect_entry(row.path) == row and remove(row.path):
                    removed += 1
                    removed_bytes += row.size
    return {
        "files": len(rows),
        "bytes": sum(row.size for row in rows),
        "ttl": sum(reason == "ttl" for _, reason in batch),
        "lru": sum(reason == "lru" for _, reason in batch),
        "planned_bytes": sum(row.size for row, _ in batch),
        "removed": removed,
        "removed_bytes": removed_bytes,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Read-only preview of one spool batch")
    parser.add_argument("root", type=Path)
    parser.add_argument("limit", type=int)
    args = parser.parse_args()
    sys.stdout.write(json.dumps(sweep(args.root, args.limit)) + "\n")
