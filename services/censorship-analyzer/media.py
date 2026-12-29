"""Read exact local bytes by no-follow descriptor; run FFmpeg without file/URL access."""

from __future__ import annotations

import os
import re
import selectors
import signal
import stat
import subprocess
import time
from collections.abc import Iterator, Sequence
from contextlib import contextmanager, suppress
from pathlib import Path
from threading import Event as ThreadEvent
from typing import BinaryIO

import numpy as np
from compute import F32, RATE, milliseconds
from config import Settings
from contract import ComputeError, ErrorCode, Locator, PreviewSettings

MAX_BYTES = 256 * 1024 * 1024
MAX_MP3 = 512 * 1024
_DIR_FLAGS = os.O_DIRECTORY | os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW
_FILE_FLAGS = os.O_NONBLOCK | os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW
_HASH = re.compile(rb"\d+,a,SHA256=([a-fA-F0-9]{64})\r?\n?")
_FORMATS = "wav,mp3,flac,ogg,aac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,aiff,ape,asf,wv"
_CHILD_ENV = (
    "PATH",
    "LANG",
    "LC_ALL",
    "PYTHONPATH",
    "LD_LIBRARY_PATH",
    "CUDA_VISIBLE_DEVICES",
    "OPENBLAS_NUM_THREADS",
    "OMP_NUM_THREADS",
    "MKL_NUM_THREADS",
)


def checkpoint(cancel: ThreadEvent, deadline: float, timeout_code: ErrorCode) -> None:
    """Every bounded subprocess/compute stage honors cancellation and a monotonic deadline."""
    if cancel.is_set():
        raise ComputeError("CANCELLED")
    if time.monotonic() >= deadline:
        raise ComputeError(timeout_code)


def _snapshot(info: os.stat_result) -> tuple[int, int, int, int, int]:
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


@contextmanager
def _open_at(root: Path, relative: str) -> Iterator[BinaryIO]:
    # O_NOFOLLOW applies independently to every component. No user component is
    # ever re-interpreted by FFmpeg, a shell, a URL parser or a path resolver.
    try:
        fd = os.open(root, _DIR_FLAGS)
        try:
            parts = relative.split("/")
            for name in parts[:-1]:
                child = os.open(name, _DIR_FLAGS, dir_fd=fd)
                os.close(fd)
                fd = child
            asset = os.open(parts[-1], _FILE_FLAGS, dir_fd=fd)
        finally:
            os.close(fd)
    except OSError:
        raise ComputeError("INPUT_UNAVAILABLE") from None
    with os.fdopen(asset, "rb", buffering=0) as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ComputeError("INPUT_UNAVAILABLE")
        if not 0 < info.st_size <= MAX_BYTES:
            raise ComputeError("SIZE_LIMIT")
        yield source


@contextmanager
def open_media(settings: Settings, locator: Locator) -> Iterator[BinaryIO]:
    """Guard both stable open bytes and a still-current locator after computation."""
    root = settings.library if locator.root == "library" else settings.track_audio
    if root is None:
        raise ComputeError("INPUT_UNAVAILABLE")
    with _open_at(root, locator.relativePath) as source:
        original = _snapshot(os.fstat(source.fileno()))
        yield source
        if _snapshot(os.fstat(source.fileno())) != original:
            raise ComputeError("STALE_INPUT")
        try:
            with _open_at(root, locator.relativePath) as current:
                if _snapshot(os.fstat(current.fileno())) != original:
                    raise ComputeError("STALE_INPUT")
        except ComputeError:
            raise ComputeError("STALE_INPUT") from None


def bounded_process(
    argv: Sequence[str],
    source: BinaryIO,
    limit: int,
    cancel: ThreadEvent,
    deadline: float,
    timeout: ErrorCode,
    invalid: ErrorCode,
    *,
    overflow: ErrorCode | None = None,
    unavailable: ErrorCode = "ANALYZER_UNAVAILABLE",
) -> bytearray:
    """Run an allowlisted executable with capped output and process-group cleanup."""
    checkpoint(cancel, deadline, timeout)
    source.seek(0)
    try:
        proc = subprocess.Popen(  # noqa: S603 -- operator binary and code-owned args; no shell
            argv,
            stdin=source,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            env={key: os.environ[key] for key in _CHILD_ENV if key in os.environ},
        )
    except OSError:
        raise ComputeError(unavailable) from None
    out = bytearray()
    try:
        with selectors.DefaultSelector() as selector:
            if proc.stdout is None:  # defensive: stdout is forced to PIPE
                raise ComputeError(invalid)
            selector.register(proc.stdout, selectors.EVENT_READ)
            while True:
                checkpoint(cancel, deadline, timeout)
                if not selector.select(timeout=max(0, min(0.1, deadline - time.monotonic()))):
                    continue
                chunk = os.read(proc.stdout.fileno(), min(64 * 1024, limit - len(out) + 1))
                if not chunk:
                    break
                if len(out) + len(chunk) > limit:
                    raise ComputeError(overflow or invalid)
                out.extend(chunk)
        while proc.poll() is None:
            checkpoint(cancel, deadline, timeout)
            cancel.wait(0.02)
        if proc.returncode != 0 or not out:
            raise ComputeError(invalid)
        return out
    finally:
        if proc.returncode is None:
            with suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
        if proc.stdout is not None:
            proc.stdout.close()


def _ffmpeg(settings: Settings) -> list[str]:
    return [
        settings.ffmpeg,
        "-hide_banner",
        "-nostats",
        "-v",
        "error",
        "-nostdin",
        "-xerror",
        "-threads",
        "1",
        "-filter_threads",
        "1",
        "-max_alloc",
        "67108864",
    ]


def ffmpeg_ready(settings: Settings) -> bool:
    """Check for the seekable local-only protocol, not just an executable name."""
    try:
        with open(os.devnull, "rb") as source:
            protocols = bounded_process(
                [settings.ffmpeg, "-hide_banner", "-protocols"],
                source,
                8 * 1024,
                ThreadEvent(),
                time.monotonic() + 3,
                "DECODE_TIMEOUT",
                "ANALYZER_UNAVAILABLE",
            )
        return any(line.strip() == b"fd" for line in protocols.splitlines())
    except (ComputeError, OSError):
        return False


def _first_audio(settings: Settings) -> list[str]:
    return [
        *_ffmpeg(settings),
        "-probesize",
        "5M",
        "-analyzeduration",
        "5M",
        "-protocol_whitelist",
        "fd",
        "-format_whitelist",
        _FORMATS,
        "-fd",
        "0",
        "-i",
        "fd:",
        "-map",
        "0:a:0",
        "-vn",
        "-sn",
        "-dn",
        "-threads",
        "1",
    ]


def stream_revision(
    settings: Settings,
    source: BinaryIO,
    locator: Locator,
    cancel: ThreadEvent,
    deadline: float,
    timeout: ErrorCode,
    *,
    enforce: bool = True,
) -> str:
    """Calculate the backend's tag-invariant hash on the already-open descriptor."""
    out = bounded_process(
        [*_first_audio(settings), "-c", "copy", "-f", "streamhash", "-hash", "sha256", "pipe:1"],
        source,
        256,
        cancel,
        deadline,
        timeout,
        "INVALID_MEDIA",
    )
    match = _HASH.fullmatch(out)
    if match is None:
        raise ComputeError("INVALID_MEDIA")
    revision = "sha256:" + match[1].decode("ascii").lower()
    if enforce and locator.audioRevision is not None and revision != locator.audioRevision:
        raise ComputeError("STALE_INPUT")
    return revision


def decode(
    settings: Settings,
    source: BinaryIO,
    cancel: ThreadEvent,
    deadline: float,
    timeout: ErrorCode,
    *,
    rate: int = RATE,
    channels: int = 2,
) -> F32:
    """Decode the first audio stream to capped, finite float32 PCM only."""
    max_samples = settings.max_duration_seconds * rate
    # Decoder processes at most one extra millisecond; our output cap detects it.
    out = bounded_process(
        [
            *_first_audio(settings),
            "-t",
            f"{settings.max_duration_seconds}.001",
            "-ac",
            str(channels),
            "-ar",
            str(rate),
            "-f",
            "f32le",
            "pipe:1",
        ],
        source,
        max_samples * channels * 4,
        cancel,
        deadline,
        timeout,
        "INVALID_MEDIA",
        overflow="DURATION_LIMIT",
    )
    if len(out) % (channels * 4):
        raise ComputeError("INVALID_MEDIA")
    pcm = np.frombuffer(out, dtype="<f4").reshape(-1, channels)
    for i in range(0, len(pcm), rate * 10):
        block = pcm[i : i + rate * 10]
        if not np.isfinite(block).all() or np.max(np.abs(block)) > 16:
            raise ComputeError("INVALID_MEDIA")
    return pcm


def preview(
    settings: Settings, pcm: F32, window: PreviewSettings, cancel: ThreadEvent, deadline: float
) -> bytes:
    """Encode only the requested clip into a small MP3, never a caller-named file."""
    if window.endMs > milliseconds(len(pcm)):
        raise ComputeError("INVALID_WINDOW")
    a, b = window.startMs * RATE // 1000, window.endMs * RATE // 1000
    clip = pcm[a:b]
    # Linux memfd avoids both path persistence and file-writing protocols.
    with os.fdopen(os.memfd_create("censorship-pcm", os.MFD_CLOEXEC), "w+b") as transient:
        transient.write(clip.tobytes())
        transient.flush()
        out = bounded_process(
            [
                *_ffmpeg(settings),
                "-protocol_whitelist",
                "fd",
                "-f",
                "f32le",
                "-ar",
                str(RATE),
                "-ac",
                "2",
                "-fd",
                "0",
                "-i",
                "fd:",
                "-map_metadata",
                "-1",
                "-c:a",
                "libmp3lame",
                "-b:a",
                "96k",
                "-f",
                "mp3",
                "pipe:1",
            ],
            transient,
            MAX_MP3,
            cancel,
            deadline,
            "PREVIEW_TIMEOUT",
            "INVALID_MEDIA",
        )
    return bytes(out)
