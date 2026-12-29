"""Verify offline model provisioning and ASR timing without downloaded weights."""

import hashlib
from types import SimpleNamespace

import pytest
from asr import PINS, ModelPin, _validate_model, model_available, timestamped_result
from config import Settings
from contract import ComputeError


def test_offline_snapshot_is_deferred_if_symlinked_and_checked_before_use(tmp_path, monkeypatch):
    payload = b"neutral model fixture"
    pin = ModelPin(
        "test/repo",
        "a" * 40,
        "cpu",
        "int8",
        {
            "model.bin": (len(payload), hashlib.sha256(payload).hexdigest()),
        },
    )
    monkeypatch.setattr("asr.importlib.util.find_spec", lambda _: object())
    monkeypatch.setitem(PINS, "cpu-small-int8", pin)
    root = tmp_path / "model"
    root.mkdir()
    config = Settings(model_path=root)
    assert not model_available(config)
    outside = tmp_path / "not-in-model.bin"
    outside.write_bytes(payload)
    artifact = root / "model.bin"
    artifact.symlink_to(outside)
    assert not model_available(config)
    with pytest.raises(ComputeError, match="MODEL_ERROR"):
        _validate_model(root, pin)

    artifact.unlink()
    artifact.write_bytes(payload)
    assert model_available(config)
    _validate_model(root, pin)
    artifact.write_bytes(b"!" + payload[1:])  # Exact size, wrong bytes.
    with pytest.raises(ComputeError, match="MODEL_ERROR"):
        _validate_model(root, pin)


def test_timestamped_asr_keeps_stretches_of_silence_and_marks_quality():
    segments = [
        SimpleNamespace(
            start=2.15,
            end=3.0,
            avg_logprob=-0.48,
            words=[
                SimpleNamespace(start=2.15, end=2.45, word=" проба ", probability=0.85),
                SimpleNamespace(start=2.45, end=2.8, word="test", probability=0.6),
            ],
        ),
        SimpleNamespace(
            start=9.4,
            end=10.4,
            avg_logprob=-1.05,
            words=[
                SimpleNamespace(start=9.4, end=10.4, word="снова", probability=0.9),
            ],
        ),
    ]
    result = timestamped_result(segments, 10_000, "ru", 0.94, "test@a")
    assert [(word.startMs, word.endMs, word.text, word.segmentIndex) for word in result.words] == [
        (2150, 2450, "проба", 0),
        (2450, 2800, "test", 0),
        (9400, 10000, "снова", 1),
    ]
    assert [segment.reliable for segment in result.segments] == [True, False]
