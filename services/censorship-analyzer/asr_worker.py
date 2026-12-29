"""Private subprocess entry point; accepts only parent-provisioned 16 kHz PCM."""

from __future__ import annotations

import sys
from pathlib import Path

from asr import ASR_RATE, MAX_ASR_BYTES, worker_result
from contract import MAX_DURATION_SECONDS


def main() -> int:
    """No lyrics, words or errors leave stderr; only typed JSON goes to parent."""
    if len(sys.argv) != 3:
        return 2
    limit = MAX_DURATION_SECONDS * ASR_RATE * 4
    data = sys.stdin.buffer.read(limit + 1)
    if not data or len(data) > limit or len(data) % 4:
        return 2
    try:
        result = worker_result(Path(sys.argv[1]), sys.argv[2], data).model_dump_json().encode()
        if len(result) > MAX_ASR_BYTES:
            return 2
        sys.stdout.buffer.write(result)
    except Exception:
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
