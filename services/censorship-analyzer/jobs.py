"""Bounded ephemeral execution; only the backend owns leases and durable results."""

from __future__ import annotations

import hashlib
import json
import time
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import ExitStack
from dataclasses import dataclass, field
from functools import partial
from threading import Event as ThreadEvent
from threading import RLock

from asr import ASR_RATE, model_available, transcribe
from compute import analyze_audio, compare_audio, milliseconds
from config import Settings
from contract import (
    AsrResult,
    CompareResult,
    ComputeError,
    ErrorCode,
    JobRequest,
    JobResult,
    JobStatus,
    PrepareResult,
    PreviewResult,
    PreviewSettings,
)
from media import checkpoint, decode, open_media, preview, stream_revision

from services.common.logging_utils import configure_service_logger

logger = configure_service_logger("CensorshipAnalyzer.Jobs")
Runner = Callable[[JobRequest, str, ThreadEvent], tuple[JobResult, bytes | None]]


def runner_for(settings: Settings) -> Runner:
    """Bind all limits/paths locally and dispatch a validated, single-stage job."""

    def run(job: JobRequest, job_id: str, cancel: ThreadEvent) -> tuple[JobResult, bytes | None]:
        timeout: ErrorCode = "PREVIEW_TIMEOUT" if job.stage == "preview" else "DECODE_TIMEOUT"
        deadline = time.monotonic() + (10 if job.stage == "preview" else 90)
        with ExitStack() as assets:
            source = assets.enter_context(open_media(settings, job.subject))
            revision = stream_revision(
                settings,
                source,
                job.subject,
                cancel,
                deadline,
                timeout,
                enforce=job.stage != "prepare",
            )
            if job.stage == "asr":
                if not model_available(settings):
                    # Check actual expected bytes before deferring the optional model.
                    return AsrResult(
                        durationMs=None, status="deferred", reasonCode="MODEL_UNAVAILABLE"
                    ), None
                pcm = decode(settings, source, cancel, deadline, timeout, rate=ASR_RATE, channels=1)
                return transcribe(settings, pcm, cancel), None
            audio = decode(settings, source, cancel, deadline, timeout)
            duration = milliseconds(len(audio))
            if job.stage == "prepare":
                return PrepareResult(audioRevision=revision, durationMs=duration), None
            if job.stage == "quick":
                stop = time.monotonic() + 30
                return analyze_audio(
                    audio, lambda: checkpoint(cancel, stop, "DECODE_TIMEOUT")
                ), None
            if job.stage == "preview" and isinstance(job.settings, PreviewSettings):
                clip = preview(settings, audio, job.settings, cancel, deadline)
                return PreviewResult(
                    startMs=job.settings.startMs, endMs=job.settings.endMs, mediaKey=job_id
                ), clip
            comparisons = []
            for idx, ref in enumerate(job.references):
                ref_source = assets.enter_context(open_media(settings, ref))
                ref_limit = time.monotonic() + 90
                stream_revision(settings, ref_source, ref, cancel, ref_limit, "DECODE_TIMEOUT")
                ref_audio = decode(settings, ref_source, cancel, ref_limit, "DECODE_TIMEOUT")
                stop = time.monotonic() + 30
                comparisons.append(
                    compare_audio(
                        audio, ref_audio, idx, partial(checkpoint, cancel, stop, "COMPARE_TIMEOUT")
                    )
                )
                del ref_audio
            return CompareResult(durationMs=duration, comparisons=comparisons), None

    return run


class QueueFull(Exception):
    """Caller should back off; no local job record was created."""


class RequestConflict(Exception):
    """The same lease/stage key cannot be reused with different inputs."""


@dataclass(slots=True)
class _Record:
    request_signature: str
    status: JobStatus
    cancel: ThreadEvent = field(default_factory=ThreadEvent)
    future: Future[None] | None = None
    finished: float | None = None
    media: bytes | None = None


class Jobs:
    """Thread-safe FIFO with bounded concurrent, queued and retained work."""

    def __init__(self, settings: Settings, runner: Runner) -> None:
        self._settings = settings
        self._run = runner
        self._jobs: dict[str, _Record] = {}
        self._lock = RLock()
        self._pool = ThreadPoolExecutor(
            max_workers=settings.concurrency, thread_name_prefix="censorship"
        )

    def _prune(self) -> None:
        now = time.monotonic()
        finished = sorted(
            (r.finished, job_id) for job_id, r in self._jobs.items() if r.finished is not None
        )
        excess = len(finished) - self._settings.max_terminal_jobs
        for i, (finished_at, job_id) in enumerate(finished):
            if i < excess or now - finished_at >= self._settings.result_ttl_seconds:
                del self._jobs[job_id]

    def submit(self, job: JobRequest) -> str:
        """Return the deterministic id, or fail before admission on conflict/overload."""
        key = json.dumps([job.runId, job.stage, job.leaseToken], separators=(",", ":"))
        job_id = hashlib.sha256(key.encode("utf-8")).hexdigest()
        signature = hashlib.sha256(job.model_dump_json().encode("utf-8")).hexdigest()
        with self._lock:
            self._prune()
            old = self._jobs.get(job_id)
            if old is not None:
                if old.request_signature != signature:
                    raise RequestConflict
                return job_id
            if (
                sum(r.finished is None for r in self._jobs.values())
                >= self._settings.max_active_jobs
            ):
                raise QueueFull
            record = _Record(signature, JobStatus(jobId=job_id, state="queued"))
            self._jobs[job_id] = record
            record.future = self._pool.submit(self._execute, job, record, job_id)
        return job_id

    def _execute(self, job: JobRequest, record: _Record, job_id: str) -> None:
        start = time.monotonic()
        with self._lock:
            record.status = JobStatus(jobId=job_id, state="running")
        code: ErrorCode | None = None
        result: JobResult | None = None
        media: bytes | None = None
        try:
            checkpoint(record.cancel, float("inf"), "COMPUTE_ERROR")
            result, media = self._run(job, job_id, record.cancel)
        except ComputeError as exc:
            code = exc.code
        except Exception:
            # Raw traceback/paths/FFmpeg output and transcriptions never go to logs.
            code = "COMPUTE_ERROR"
        with self._lock:
            if record.cancel.is_set():
                code = "CANCELLED"
            record.status = (
                JobStatus(jobId=job_id, state="error", errorCode=code)
                if code
                else JobStatus(jobId=job_id, state="done", result=result)
            )
            record.media = None if code else media
            record.finished = time.monotonic()
            self._prune()
        logger.info(
            "runId=%s stage=%s elapsedMs=%d result=%s",
            job.runId,
            job.stage,
            round((time.monotonic() - start) * 1000),
            code or "done",
        )

    def get(self, job_id: str) -> JobStatus | None:
        """Read a snapshot of the current status without reopening any input bytes."""
        with self._lock:
            self._prune()
            record = self._jobs.get(job_id)
            return record.status if record else None

    def get_media(self, job_id: str) -> bytes | None:
        """Read only immutable MP3 bytes retained for this completed preview ID."""
        with self._lock:
            self._prune()
            record = self._jobs.get(job_id)
            return record.media if record else None

    def cancel(self, job_id: str) -> bool:
        """Cancel queued work immediately and signal running work cooperatively."""
        with self._lock:
            self._prune()
            record = self._jobs.get(job_id)
            if record is None:
                return False
            if record.finished is None:
                record.cancel.set()
                if record.future is not None and record.future.cancel():
                    record.status = JobStatus(jobId=job_id, state="error", errorCode="CANCELLED")
                    record.finished = time.monotonic()
                    self._prune()
            return True

    def close(self) -> None:
        """Cancel all work at service shutdown and reap workers/subprocesses."""
        with self._lock:
            for record in self._jobs.values():
                record.cancel.set()
        self._pool.shutdown(wait=True, cancel_futures=True)
