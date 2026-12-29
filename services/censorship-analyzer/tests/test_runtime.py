"""Test local descriptor decoding and authenticated stage orchestration."""

import hashlib
import json
import os
import shutil
import sys
import threading
import time
import wave

import numpy as np
import pytest
from app import create_app
from config import Settings
from contract import ComputeError, Locator, PrepareResult
from fastapi.testclient import TestClient
from media import bounded_process, open_media

HEADERS = {"x-internal-secret": "synthetic-test-secret"}


@pytest.fixture()
def library(tmp_path, monkeypatch):
    monkeypatch.setenv("INTERNAL_API_SECRET", HEADERS["x-internal-secret"])
    root = tmp_path / "music"
    root.mkdir()
    audio = root / "neutral.wav"
    pcm = (9000 * np.sin(2 * np.pi * 133 * np.arange(48_000) / 24_000)).astype("<i2")
    with wave.open(str(audio), "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(24_000)
        writer.writeframes(pcm.tobytes())
    return root, "sha256:" + hashlib.sha256(pcm.tobytes()).hexdigest()


def request(stage, revision=None, path="neutral.wav", settings=None, lease="test-lease"):
    return {
        "runId": "test-run",
        "stage": stage,
        "leaseToken": lease,
        "algorithmVersion": "rules-v1",
        "subject": {"root": "library", "relativePath": path, "audioRevision": revision},
        "references": [],
        "settings": settings or {},
    }


def submit(client, body):
    response = client.post("/v1/jobs", json=body, headers=HEADERS)
    assert response.status_code == 202, response.text
    return response.json()["jobId"]


def wait(client, job):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        rsp = client.get(f"/v1/jobs/{job}", headers=HEADERS)
        assert rsp.status_code == 200
        data = rsp.json()
        if data["state"] in {"done", "error"}:
            return data
        time.sleep(0.01)
    pytest.fail("job did not terminate")


def ffmpeg():
    exe = os.environ.get("CENSORSHIP_TEST_FFMPEG") or shutil.which("ffmpeg")
    if not exe:
        pytest.skip("FFmpeg >= 7 is needed for descriptor media tests")
    return exe


def test_internal_auth_validation_json_cap_and_idempotency(library):
    root, _ = library
    with TestClient(create_app(Settings(library=root))) as client:
        assert client.get("/health").status_code == 200
        assert client.get("/ready").status_code == 403
        assert client.post("/v1/jobs", json=request("prepare")).status_code == 403
        assert client.get("/v1/jobs/" + "0" * 64).status_code == 403
        for path in (
            "../x",
            "/x",
            "a/../x",
            "https://example.test/x",
            "a\\x",
            "a//b",
            "%2e%2e/x",
            "a\x00b",
        ):
            assert (
                client.post(
                    "/v1/jobs", json=request("prepare", path=path), headers=HEADERS
                ).status_code
                == 422
            )
        assert client.post("/v1/jobs", json=request("quick"), headers=HEADERS).status_code == 422
        assert (
            client.post("/v1/jobs", content=b"x" * (20 * 1024), headers=HEADERS).status_code == 413
        )


def test_prepare_streamhash_preview_and_deferred_asr(library):
    root, revision = library
    with TestClient(create_app(Settings(library=root, ffmpeg=ffmpeg()))) as client:
        rsp = client.get("/ready", headers=HEADERS)
        assert rsp.status_code == 200
        assert rsp.json()["asr"] == "deferred"
        body = request("prepare")
        job = submit(client, body)
        assert (
            job
            == hashlib.sha256(
                json.dumps(["test-run", "prepare", "test-lease"], separators=(",", ":")).encode()
            ).hexdigest()
        )
        assert submit(client, body) == job
        assert (
            client.post(
                "/v1/jobs", json=request("prepare", path="other.wav"), headers=HEADERS
            ).status_code
            == 409
        )
        assert wait(client, job)["result"] == {
            "schemaVersion": 1,
            "stage": "prepare",
            "audioRevision": revision,
            "durationMs": 2000,
        }
        assert (
            wait(client, submit(client, request("quick", revision)))["result"]["durationMs"] == 2000
        )
        mismatch = wait(
            client, submit(client, request("quick", "sha256:" + "0" * 64, lease="other"))
        )
        assert mismatch["errorCode"] == "STALE_INPUT"
        absent = wait(client, submit(client, request("asr", revision)))
        assert absent["result"]["status"] == "deferred"
        assert absent["result"]["reasonCode"] == "MODEL_UNAVAILABLE"
        comparison = request("compare", revision)
        comparison["references"] = [comparison["subject"]]
        compared = wait(client, submit(client, comparison))["result"]
        assert compared["durationMs"] == 2000
        assert compared["comparisons"] == [
            {
                "referenceIndex": 0,
                "referenceDurationMs": 2000,
                "identity": "metadata_only",
                "anchors": [],
                "alignedMs": 0,
                "mapping": [],
                "medianErrorMs": None,
                "drift": None,
                "offsetMs": None,
                "events": [],
            }
        ]
        preview = submit(
            client, request("preview", revision, settings={"startMs": 250, "endMs": 1100})
        )
        assert wait(client, preview)["result"]["mediaKey"] == preview
        assert client.get(f"/v1/jobs/{preview}/media").status_code == 403
        mp3 = client.get(f"/v1/jobs/{preview}/media", headers=HEADERS)
        assert mp3.status_code == 200
        assert mp3.headers["content-type"] == "audio/mpeg"
        assert mp3.headers["cache-control"] == "private, no-store"
        assert 1000 < len(mp3.content) < 20_000
        assert client.get(f"/v1/jobs/{job}/media", headers=HEADERS).status_code == 404


def test_refuses_symlink_directory_fifo_nonmedia_size_and_duration(library, tmp_path):
    root, _ = library
    (root / "a.wav").symlink_to(root / "neutral.wav")
    (root / "directory").symlink_to(tmp_path, target_is_directory=True)
    (root / "fake.wav").write_bytes(b"not an audio file")
    os.mkfifo(root / "fifo.wav")
    with (root / "large.wav").open("wb") as f:
        f.truncate(256 * 1024 * 1024 + 1)
    settings = Settings(library=root, ffmpeg=ffmpeg(), max_duration_seconds=1)
    with TestClient(create_app(settings)) as client:
        for i, (path, code) in enumerate(
            (
                ("a.wav", "INPUT_UNAVAILABLE"),
                ("directory/other.wav", "INPUT_UNAVAILABLE"),
                ("fifo.wav", "INPUT_UNAVAILABLE"),
                ("large.wav", "SIZE_LIMIT"),
                ("fake.wav", "INVALID_MEDIA"),
                ("neutral.wav", "DURATION_LIMIT"),
            )
        ):
            result = wait(client, submit(client, request("prepare", path=path, lease=f"test-{i}")))
            assert result["state"] == "error"
            assert result["errorCode"] == code
            assert path not in json.dumps(result)


def test_queue_bounds_and_cancellation(library):
    root, revision = library
    first = threading.Event()
    resume = threading.Event()

    def blocked(body, job_id, cancelled):
        first.set()
        resume.wait(2)
        return PrepareResult(audioRevision=revision, durationMs=2000), None

    with TestClient(
        create_app(Settings(library=root, max_active_jobs=2), runner=blocked)
    ) as client:
        running = submit(client, request("prepare", lease="running"))
        assert first.wait(1)
        queued = submit(client, request("prepare", lease="queued"))
        assert client.get(f"/v1/jobs/{running}", headers=HEADERS).json()["state"] == "running"
        assert client.get(f"/v1/jobs/{queued}", headers=HEADERS).json()["state"] == "queued"
        assert (
            client.post(
                "/v1/jobs", json=request("prepare", lease="over-limit"), headers=HEADERS
            ).status_code
            == 429
        )
        assert client.delete(f"/v1/jobs/{queued}", headers=HEADERS).status_code == 202
        assert wait(client, queued)["errorCode"] == "CANCELLED"
        assert client.delete(f"/v1/jobs/{running}", headers=HEADERS).status_code == 202
        resume.set()
        assert wait(client, running)["errorCode"] == "CANCELLED"


def test_two_workers_are_opt_in_and_third_stays_queued(library):
    root, revision = library
    both_running = threading.Barrier(3)
    release = threading.Event()

    def blocked(body, job_id, cancelled):
        if body.leaseToken in {"first", "second"}:
            both_running.wait(timeout=3)
            assert release.wait(3)
        return PrepareResult(audioRevision=revision, durationMs=2000), None

    with TestClient(create_app(Settings(library=root, concurrency=2), runner=blocked)) as client:
        first = submit(client, request("prepare", lease="first"))
        second = submit(client, request("prepare", lease="second"))
        try:
            both_running.wait(timeout=3)
            third = submit(client, request("prepare", lease="third"))
            assert client.get(f"/v1/jobs/{third}", headers=HEADERS).json()["state"] == "queued"
        finally:
            release.set()
        for job in (first, second, third):
            assert wait(client, job)["state"] == "done"


def test_operator_duration_and_parallel_worker_limits():
    assert Settings().max_duration_seconds == 900
    assert Settings().concurrency == 1
    assert Settings(max_duration_seconds=1800, concurrency=2).max_duration_seconds == 1800
    with pytest.raises(ValueError, match="Invalid analyzer configuration"):
        Settings(max_duration_seconds=1801)
    with pytest.raises(ValueError, match="Invalid analyzer configuration"):
        Settings(concurrency=3)


def test_old_descriptor_does_not_authorize_replaced_locator(library):
    root, revision = library
    locator = Locator(root="library", relativePath="neutral.wav", audioRevision=revision)
    with (
        pytest.raises(ComputeError, match="STALE_INPUT"),
        open_media(Settings(library=root), locator) as src,
    ):
        assert src.read(4) == b"RIFF"
        replacement = root / "replacement.wav"
        replacement.write_bytes(b"not the bytes already opened")
        replacement.replace(root / "neutral.wav")


def test_decoder_subprocess_does_not_inherit_http_secret(library):
    root, _ = library
    with (root / "neutral.wav").open("rb") as asset:
        output = bounded_process(
            [sys.executable, "-c", "import os; print('INTERNAL_API_SECRET' in os.environ)"],
            asset,
            32,
            threading.Event(),
            time.monotonic() + 2,
            "DECODE_TIMEOUT",
            "INVALID_MEDIA",
        )
    assert output == b"False\n"
