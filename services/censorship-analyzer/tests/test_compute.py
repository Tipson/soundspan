"""Synthetic-only acceptance tests for the acoustic stages."""

import numpy as np
from compute import analyze_audio, compare_audio

RATE = 24_000


def signal(seconds: int = 18, seed: int = 14):
    """Deterministic, time-varying colored stereo noise, not a song."""
    rng = np.random.default_rng(seed)
    t = np.arange(seconds * RATE) / RATE
    audio = rng.normal(0, 0.008, (len(t), 2))
    for idx, f in enumerate([120, 310, 580, 930, 1600, 2700, 4400, 6900]):
        envelope = np.interp(
            t, np.arange(0, seconds + 0.2, 0.2), rng.uniform(0.01, 0.2, seconds * 5 + 1)
        )
        noise = envelope * np.sin(2 * np.pi * f * t)
        audio[:, 0] += noise
        audio[:, 1] += noise * (1 if idx % 3 else 0.85)
    return audio.astype("float32")


def test_quick_finds_bounded_tone_and_two_channel_mute():
    audio = signal(8)
    audio[2 * RATE : 2 * RATE + 7200] = (0.25 * np.sin(2 * np.pi * 1000 * np.arange(7200) / RATE))[
        :, None
    ]
    audio[4 * RATE : 4 * RATE + 8400] = 0
    audio[: RATE // 4] = 0
    result = analyze_audio(audio)
    assert result.durationMs == 8000
    events = {e.kind: e for e in result.events if e.kind in {"BLEEP", "MUTE_MIX"}}
    assert abs(events["BLEEP"].startMs - 2000) <= 60
    assert abs(events["BLEEP"].endMs - 2300) <= 60
    assert abs(events["MUTE_MIX"].startMs - 4000) <= 40
    assert abs(events["MUTE_MIX"].endMs - 4350) <= 40
    assert analyze_audio(audio) == result


def test_quick_does_not_call_sustained_tone_or_one_channel_loss_a_mix_edit():
    t = np.arange(5 * RATE) / RATE
    tone = np.repeat((0.2 * np.sin(2 * np.pi * 1000 * t))[:, None], 2, axis=1).astype("float32")
    tone[2 * RATE : 2 * RATE + 7200, 0] = 0
    result = analyze_audio(tone)
    assert not {"BLEEP", "MUTE_MIX"} & {e.kind for e in result.events}


def test_comparison_recovers_drift_and_offset_but_no_false_cut():
    ref = signal(18)
    duration = 17 * RATE
    target_idx = np.arange(duration) * 1.01 + 3250
    target = (
        np.column_stack([np.interp(target_idx, np.arange(len(ref)), x) for x in ref.T]).astype(
            "float32"
        )
        * 0.6
    )
    result = compare_audio(target, ref, 0)
    assert result.identity == "corroborated_audio", result
    assert result.alignedMs >= 13_600
    assert abs(result.drift - 1.01) < 0.008
    assert abs(result.offsetMs - 135) <= 120
    assert result.events == []


def test_comparison_anchors_both_sides_of_internal_cut():
    ref = signal(18)
    target = np.concatenate((ref[: 8 * RATE], ref[9 * RATE :]))
    result = compare_audio(target, ref, 0)
    assert result.identity == "corroborated_audio", result
    assert len(result.mapping) == 2
    edits = [e for e in result.events if e.reasonCode == "ALIGNMENT_JUMP"]
    assert len(edits) == 1
    e = edits[0]
    assert e.kind == "VERSION_DIFFERENCE"
    assert e.startMs <= 8200 and e.endMs >= 7800
    assert e.referenceStartMs <= 8200 and e.referenceEndMs >= 8800


def test_comparison_does_not_upgrade_unrelated_or_repetitive_audio():
    current = signal()
    unrelated = compare_audio(current, signal(seed=33), 1)
    assert unrelated.identity == "metadata_only"
    assert unrelated.alignedMs == 0
    assert unrelated.events == []
    motif = np.tile(current[: 2 * RATE], (9, 1))
    assert compare_audio(motif, motif, 0).identity == "metadata_only"
