"""Authenticated FastAPI compute plane for local censorship analysis."""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from asr import model_available
from config import Settings
from contract import JobRequest
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from jobs import Jobs, QueueFull, RequestConflict, Runner, runner_for
from media import ffmpeg_ready
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from services.common.logging_utils import configure_service_logger
from services.common.sidecar_runtime_utils import register_error_handlers, require_internal_secret

_MAX_REQUEST = 16 * 1024
_JOB_ID = re.compile(r"[0-9a-f]{64}")
_NO_STORE = {"Cache-Control": "private, no-store"}


def _auth(request: Request) -> None:
    try:
        require_internal_secret(request)
    except TypeError:
        raise HTTPException(403, detail="Forbidden") from None


def _check_id(job_id: str) -> None:
    if not _JOB_ID.fullmatch(job_id):
        raise HTTPException(404, detail="JOB_NOT_FOUND")


def _unique_pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate JSON keys")
    return result


def create_app(settings: Settings | None = None, *, runner: Runner | None = None) -> FastAPI:
    """Construct an isolated app, with an injectable stage runner for tests."""
    config = settings or Settings.from_env()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.decoder_ready = await run_in_threadpool(ffmpeg_ready, config)
        jobs = Jobs(config, runner or runner_for(config))
        app.state.jobs = jobs
        try:
            yield
        finally:
            jobs.close()

    app = FastAPI(
        title="Soundspan Censorship Analyzer",
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        redirect_slashes=False,
    )
    logger = configure_service_logger("CensorshipAnalyzer.Http")
    register_error_handlers(app, logger)
    auth = [Depends(_auth)]

    @app.exception_handler(Exception)
    async def internal_error(_request: Request, _exc: Exception) -> Response:
        """Do not log request content, path or a raw exception from compute."""
        logger.error("Unexpected analyzer HTTP error")
        return JSONResponse({"error": "COMPUTE_ERROR"}, status_code=500, headers=_NO_STORE)

    @app.get("/health")
    def health() -> dict[str, str]:
        """Liveness does not depend on a model, secret or a populated library."""
        return {"status": "ok"}

    @app.get("/ready", dependencies=auth)
    def ready() -> Response:
        """Signal whether local DSP can receive work; report optional ASR separately."""
        dsp = bool(
            app.state.decoder_ready and config.library.is_dir() and not config.library.is_symlink()
        )
        return JSONResponse(
            {
                "status": "ready" if dsp else "not_ready",
                "dsp": dsp,
                "asr": "available" if model_available(config) else "deferred",
            },
            status_code=200 if dsp else 503,
            headers=_NO_STORE,
        )

    @app.post("/v1/jobs", status_code=202, dependencies=auth)
    async def submit(request: Request) -> Response:
        """Bound JSON before parsing; identical lease requests reuse the same jobId."""
        length = request.headers.get("content-length")
        if length is not None and (
            not length.isascii()
            or not length.isdecimal()
            or len(length) > 10
            or int(length) > _MAX_REQUEST
        ):
            raise HTTPException(413, detail="REQUEST_LIMIT")
        raw = bytearray()
        try:
            async with asyncio.timeout(5):
                async for part in request.stream():
                    if len(raw) + len(part) > _MAX_REQUEST:
                        raise HTTPException(413, detail="REQUEST_LIMIT")
                    raw.extend(part)
        except TimeoutError:
            raise HTTPException(408, detail="REQUEST_TIMEOUT") from None
        except ClientDisconnect:
            raise HTTPException(400, detail="INVALID_REQUEST") from None
        try:
            data = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_pairs)
            job = JobRequest.model_validate(data)
        except (ValueError, RecursionError, ValidationError):
            raise HTTPException(422, detail="INVALID_REQUEST") from None
        try:
            job_id = request.app.state.jobs.submit(job)
        except RequestConflict:
            raise HTTPException(409, detail="JOB_KEY_CONFLICT") from None
        except QueueFull:
            raise HTTPException(429, detail="QUEUE_FULL", headers={"Retry-After": "2"}) from None
        return JSONResponse({"jobId": job_id}, status_code=202, headers=_NO_STORE)

    @app.get("/v1/jobs/{job_id}", dependencies=auth)
    def status(job_id: str, request: Request) -> Response:
        """Retrieve typed stage result or stable error from this process only."""
        _check_id(job_id)
        status_data = request.app.state.jobs.get(job_id)
        if status_data is None:
            raise HTTPException(404, detail="JOB_NOT_FOUND")
        data = status_data.model_dump(mode="json")
        for key in ("result", "errorCode"):
            if data[key] is None:
                del data[key]
        return JSONResponse(data, headers=_NO_STORE)

    @app.delete("/v1/jobs/{job_id}", status_code=202, dependencies=auth)
    def cancel(job_id: str, request: Request) -> Response:
        """Request best-effort cancellation; poll the existing job for outcome."""
        _check_id(job_id)
        if not request.app.state.jobs.cancel(job_id):
            raise HTTPException(404, detail="JOB_NOT_FOUND")
        return JSONResponse({"jobId": job_id}, status_code=202, headers=_NO_STORE)

    @app.get("/v1/jobs/{job_id}/media", dependencies=auth)
    def media(job_id: str, request: Request) -> Response:
        """Only serve a ready preview keyed by its job; never open a request path."""
        _check_id(job_id)
        clip = request.app.state.jobs.get_media(job_id)
        if clip is None:
            raise HTTPException(404, detail="MEDIA_NOT_FOUND")
        return Response(clip, media_type="audio/mpeg", headers=_NO_STORE)

    return app
