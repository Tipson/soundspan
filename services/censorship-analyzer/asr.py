"""Offline faster-whisper adapter: verify immutable model bytes, bound worker and output."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import stat
import statistics
import sys
import time
from collections.abc import Iterable
from dataclasses import dataclass
from itertools import islice
from pathlib import Path
from threading import Event as ThreadEvent
from typing import Protocol

import numpy as np
from compute import F32
from config import Settings
from contract import AsrResult, ComputeError, Segment, Word
from media import bounded_process
from pydantic import ValidationError

ASR_RATE = 16_000
MAX_WORDS = 12_000
MAX_SEGMENTS = 900
MAX_ASR_BYTES = 2 * 1024 * 1024


@dataclass(frozen=True, slots=True)
class ModelPin:
    """Immutable upstream snapshot and SHA-256 for every consumed model file."""

    repo: str
    revision: str
    device: str
    compute_type: str
    files: dict[str, tuple[int, str]]


def _read_pins() -> dict[str, ModelPin]:
    # This file is shipped with the code, not loaded from the model mount.
    manifest = json.loads(Path(__file__).with_name("models.lock.json").read_text(encoding="utf-8"))
    return {
        profile: ModelPin(
            repo=pin["repo"],
            revision=pin["revision"],
            device=pin["device"],
            compute_type=pin["compute_type"],
            files={name: (size, digest) for name, (size, digest) in pin["files"].items()},
        )
        for profile, pin in manifest.items()
    }


PINS = _read_pins()


class RawWord(Protocol):
    """Fields from a provider word, also implemented by synthetic test doubles."""

    @property
    def start(self) -> float: ...
    @property
    def end(self) -> float: ...
    @property
    def word(self) -> str: ...
    @property
    def probability(self) -> float: ...


class RawSegment(Protocol):
    """Provider segment and optional timestamped words."""

    @property
    def start(self) -> float: ...
    @property
    def end(self) -> float: ...
    @property
    def avg_logprob(self) -> float: ...
    @property
    def words(self) -> Iterable[RawWord] | None: ...


def model_available(settings: Settings) -> bool:
    """Cheap readiness: exact files are mounted; integrity is checked before use."""
    root = settings.model_path
    if root is None or importlib.util.find_spec("faster_whisper") is None:
        return False
    return _model_files_present(root, PINS[settings.asr_profile])


def _model_files_present(root: Path, pin: ModelPin) -> bool:
    def pinned_file(name: str, size: int) -> bool:
        info = (root / name).lstat()
        return stat.S_ISREG(info.st_mode) and info.st_size == size

    try:
        if not stat.S_ISDIR(root.lstat().st_mode):
            return False
        names = {entry.name for entry in islice(root.iterdir(), len(pin.files) + 1)}
        return names == pin.files.keys() and all(
            pinned_file(name, size) for name, (size, _) in pin.files.items()
        )
    except OSError:
        return False


def _validate_model(root: Path, pin: ModelPin) -> None:
    # Model volume is operator-controlled and read-only; never materialize from HTTP.
    if not _model_files_present(root, pin):
        raise ComputeError("MODEL_ERROR")
    for name, (_, expected) in pin.files.items():
        with (root / name).open("rb") as asset:
            if hashlib.file_digest(asset, "sha256").hexdigest() != expected:
                raise ComputeError("MODEL_ERROR")


def timestamped_result(
    segments: Iterable[RawSegment],
    duration: int,
    language: str,
    language_probability: float,
    model_version: str,
) -> AsrResult:
    """Preserve restored VAD/original clock and flag usable words, not verdicts."""

    def ms(sec: float) -> int:
        return min(duration, max(0, round(float(sec) * 1000)))

    words: list[Word] = []
    stats: list[Segment] = []
    for raw in segments:
        start, end = ms(raw.start), ms(raw.end)
        if end <= start:
            continue
        if len(stats) >= MAX_SEGMENTS:
            raise ComputeError("MODEL_ERROR")
        probs: list[float] = []
        for word in raw.words or ():
            ws, we = ms(word.start), ms(word.end)
            text = word.word.strip()
            if we <= ws or not text:
                continue
            if len(words) >= MAX_WORDS or len(text) > 160 or not 0 <= word.probability <= 1:
                raise ComputeError("MODEL_ERROR")
            probs.append(float(word.probability))
            words.append(
                Word(
                    startMs=ws,
                    endMs=we,
                    text=text,
                    probability=round(float(word.probability), 4),
                    segmentIndex=len(stats),
                )
            )
        median = statistics.median(probs) if probs else None
        log_prob = float(raw.avg_logprob)
        stats.append(
            Segment(
                startMs=start,
                endMs=end,
                avgLogProb=round(log_prob, 4),
                medianWordProbability=round(median, 4) if median is not None else None,
                reliable=median is not None and median >= 0.6 and log_prob >= -1.0,
            )
        )
    return AsrResult(
        durationMs=duration,
        status="ready",
        words=words,
        segments=stats,
        language=language,
        languageProbability=round(float(language_probability), 4),
        modelVersion=model_version,
    )


def transcribe(settings: Settings, pcm: F32, cancel: ThreadEvent) -> AsrResult:
    """Isolate the native inference in a killable subprocess; no transcript logs."""
    root = settings.model_path
    if root is None:
        raise ComputeError("MODEL_ERROR")
    with os.fdopen(os.memfd_create("censorship-asr", os.MFD_CLOEXEC), "w+b") as transient:
        transient.write(pcm.tobytes())
        transient.flush()
        output = bounded_process(
            [
                sys.executable,
                "-B",
                str(Path(__file__).with_name("asr_worker.py")),
                str(root),
                settings.asr_profile,
            ],
            transient,
            MAX_ASR_BYTES,
            cancel,
            time.monotonic() + 900,
            "ASR_TIMEOUT",
            "MODEL_ERROR",
            unavailable="MODEL_ERROR",
        )
    try:
        return AsrResult.model_validate_json(output)
    except ValidationError:
        raise ComputeError("MODEL_ERROR") from None


def worker_result(root: Path, profile: str, data: bytes) -> AsrResult:
    """ASR child only: inference on a pre-resampled PCM array with VAD restored."""
    pin = PINS[profile]
    _validate_model(root, pin)
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    whisper_model = importlib.import_module("faster_whisper").WhisperModel
    audio = np.frombuffer(data, dtype="<f4")
    model = whisper_model(
        str(root),
        device=pin.device,
        compute_type=pin.compute_type,
        local_files_only=True,
        cpu_threads=4,
        num_workers=1,
    )
    segments, info = model.transcribe(
        audio,
        word_timestamps=True,
        vad_filter=True,
        beam_size=5,
        temperature=0.0,
        condition_on_previous_text=False,
    )
    return timestamped_result(
        segments,
        (len(audio) * 1000 + ASR_RATE - 1) // ASR_RATE,
        info.language,
        info.language_probability,
        f"{profile}@{pin.revision}",
    )
