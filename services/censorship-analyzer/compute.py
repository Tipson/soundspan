"""Bounded rules-v1 acoustic observations and audio-only temporal alignment."""

from __future__ import annotations

from collections.abc import Callable, Iterator

import numpy as np
from contract import Anchor, ComparedEvent, Comparison, Event, Mapping, QuickResult
from numpy.typing import NDArray

RATE = 24_000
MAX_EVENTS = 64
RMS_WINDOW = RATE // 50
FFT_WINDOW = RATE // 25
HOP = RATE // 100
BIN_HZ = RATE / FFT_WINDOW
HANN = np.hanning(FFT_WINDOW).astype(np.float32)
EDGES = np.unique(np.geomspace(2, FFT_WINDOW // 2 + 1, 25).astype(np.int32))
F32 = NDArray[np.float32]


def milliseconds(samples: int) -> int:
    """Use a half-open end that covers the last fractional millisecond."""
    return (samples * 1000 + RATE - 1) // RATE


def _check_nothing() -> None:
    """Default checkpoint for direct offline use."""


def _runs(mask: NDArray[np.bool_], gap: int = 0) -> Iterator[tuple[int, int]]:
    """Yield half-open true groups with up to gap inactive frames inside."""
    edges = np.flatnonzero(np.diff(np.r_[False, mask, False]))
    if not len(edges):
        return
    start, stop = int(edges[0]), int(edges[1])
    for a, b in zip(edges[2::2], edges[3::2], strict=True):
        if a - stop > gap:
            yield start, stop
            start = int(a)
        stop = int(b)
    yield start, stop


def _power(signal: F32, hop: int) -> Iterator[tuple[int, F32]]:
    frames = np.lib.stride_tricks.sliding_window_view(signal, FFT_WINDOW, axis=0)[::hop]
    for i in range(0, len(frames), 256):
        spectra = np.fft.rfft(frames[i : i + 256] * HANN, axis=-1)
        yield i, np.square(np.abs(spectra))


def _db(energy: F32) -> F32:
    return 10 * np.log10(np.maximum(energy, 1e-12))


def _band_db(power: F32) -> F32:
    return _db(np.add.reduceat(power, EDGES[:-1], axis=-1))


def _quick_features(audio: F32, check: Callable[[], None]) -> tuple[F32, F32, F32, F32]:
    n = (len(audio) - FFT_WINDOW) // HOP + 1
    frames = np.lib.stride_tricks.sliding_window_view(audio, FFT_WINDOW, axis=0)[::HOP]
    rms = np.empty((n, 4), dtype=np.float32)
    peak_hz = rms.copy()
    fraction = rms.copy()
    bands = np.empty((n, 4, len(EDGES) - 1), dtype=np.float32)
    for i in range(0, n, 256):
        check()
        block = slice(i, i + 256)
        stereo = frames[block]
        left, right = stereo[:, :1], stereo[:, 1:]
        views = np.concatenate((stereo, 0.5 * (left + right), 0.5 * (left - right)), axis=1)
        rms[block] = _db(
            np.mean(np.square(views[..., HOP : HOP + RMS_WINDOW]), axis=-1, dtype=np.float32)
        )
        power = np.square(np.abs(np.fft.rfft(views * HANN, axis=-1)))
        # A parabolic estimate reduces spurious apparent drift between FFT bins.
        peak = power[..., 26:121].argmax(axis=-1)[..., None] + 26
        a = np.take_along_axis(power, peak - 1, axis=-1)[..., 0]
        b = np.take_along_axis(power, peak, axis=-1)[..., 0]
        c = np.take_along_axis(power, peak + 1, axis=-1)[..., 0]
        fine = np.clip(0.5 * (c - a) / np.maximum(2 * b - a - c, 1e-12), -0.5, 0.5)
        peak_hz[block] = (peak[..., 0] + fine) * BIN_HZ
        bins = peak + np.arange(-2, 3)
        band = np.where(
            np.abs(bins - peak - fine[..., None]) * BIN_HZ <= 50.001,
            np.take_along_axis(power, bins, axis=-1),
            0,
        ).sum(axis=-1)
        fraction[block] = band / np.maximum(power[..., 1:].sum(axis=-1), 1e-12)
        bands[block] = _band_db(power)
    return rms, peak_hz, fraction, bands


def _quick_tones(rms: F32, hz: F32, fraction: F32) -> list[Event]:
    events: list[Event] = []
    tonal = (fraction >= 0.60) & (rms > -48) & (hz >= 650) & (hz <= 3000)
    for channel in range(4):
        for a, b in _runs(tonal[:, channel], 6):
            if a < 49 or b > len(rms) - 48 or b - a < 10:
                continue
            peaks = hz[a:b, channel][tonal[a:b, channel]]
            frequency = float(np.median(peaks))
            if (
                len(peaks) < 10
                or len(peaks) < 0.85 * (b - a)
                or np.max(np.abs(peaks - frequency)) > 0.03 * frequency
            ):
                continue
            neighbors = np.r_[a - 30 : a, b : b + 30]
            same_tone = np.abs(hz[neighbors] - frequency) <= 0.03 * frequency
            nearby = (same_tone & tonal[neighbors]).any(axis=1)
            band_share = float(np.median(fraction[a:b, channel]))
            other_share = np.where(same_tone, fraction[neighbors], 0).max(axis=1)
            if (
                max(np.mean(nearby[:30]), np.mean(nearby[30:])) > 0.20
                or band_share - max(np.median(other_share[:30]), np.median(other_share[30:])) < 0.30
            ):
                continue
            # Faded notes often spend several hops at half strength around the boundary.
            edge_share = fraction[[a - 4, b + 3], channel]
            edge_freq = hz[[a - 4, b + 3], channel]
            if np.any(
                (np.abs(edge_freq - frequency) <= 0.03 * frequency)
                & (edge_share > band_share * 0.55)
            ):
                continue
            events.append(
                Event(
                    kind="BLEEP",
                    startMs=a * 10 + 15,
                    endMs=b * 10 + 15,
                    uncertaintyMs=40,
                    strength=1,
                    reasonCode="NARROWBAND_TONE",
                    measurements={
                        "frequencyHz": round(frequency, 1),
                        "bandEnergyFraction": round(band_share, 4),
                    },
                )
            )
    deduped: list[Event] = []
    # One physical tone measured in multiple channel views is a single event.
    for event in sorted(events, key=lambda e: (-e.measurements["bandEnergyFraction"], e.startMs)):
        if not any(event.startMs < x.endMs and event.endMs > x.startMs for x in deduped):
            deduped.append(event)
        if len(deduped) >= MAX_EVENTS:
            break
    for event in deduped:
        f = event.measurements["frequencyHz"]
        others = [
            x.startMs
            for x in deduped
            if x is not event and abs(x.measurements["frequencyHz"] - f) <= 0.03 * f
        ]
        if len(others) >= 2:
            periods = np.diff(sorted([*others, event.startMs]))
            if np.max(np.abs(periods - np.median(periods))) <= max(50, np.median(periods) * 0.05):
                event.strength = 0.5
                event.reasonCode = "PERIODIC_TONE"
                event.measurements["repeatPeriodMs"] = int(np.median(periods))
    return deduped


def _context_floor(db: F32) -> F32:
    # Sample the 2s neighborhood every 100ms, then interpolate the context level.
    ticks = np.arange(0, len(db), 10)
    medians = np.stack([np.median(db[max(0, i - 200) : i + 201], axis=0) for i in ticks])
    return np.column_stack(
        [np.interp(np.arange(len(db)), ticks, medians[:, c]) for c in range(db.shape[1])]
    )


def _quick_dips(rms: F32, bands: F32) -> list[Event]:
    events: list[Event] = []
    floor = _context_floor(rms)
    drop = np.min(floor[:, :2] - rms[:, :2], axis=1)
    for a, b in _runs(drop >= 15, 6):
        if a < 49 or b > len(rms) - 48 or not 8 <= b - a <= 100:
            continue
        inside = np.median(rms[a:b, :2], axis=0)
        before = np.median(rms[a - 12 : a - 2, :2], axis=0)
        after = np.median(rms[b + 2 : b + 12, :2], axis=0)
        contrast = float(np.min(np.minimum(before, after) - inside))
        if contrast < 15 or np.max(np.abs(before - after)) > 8:
            continue
        # Naturally faded silences usually do not cross 12 dB in 30ms at both edges.
        if (
            min(np.min(rms[a - 3, :2] - rms[a + 1, :2]), np.min(rms[b + 2, :2] - rms[b - 2, :2]))
            < 12
        ):
            continue
        events.append(
            Event(
                kind="MUTE_MIX",
                startMs=a * 10 + 15,
                endMs=b * 10 + 15,
                uncertaintyMs=30,
                strength=1,
                reasonCode="STEREO_RMS_DIP",
                measurements={"dropDb": round(contrast, 2)},
            )
        )
    side = rms[:, 3]
    speech = (EDGES[:-1] * BIN_HZ >= 300) & (EDGES[:-1] * BIN_HZ < 3400)
    mid_band = np.mean(bands[:, 2, speech], axis=1)
    loss = _context_floor(mid_band[:, None])[:, 0] - mid_band
    for a, b in _runs((loss >= 12) & (side > -42) & (np.abs(side - floor[:, 3]) < 4), 6):
        if a < 49 or b > len(rms) - 48 or not 8 <= b - a <= 100 or np.max(drop[a:b]) >= 15:
            continue
        events.append(
            Event(
                kind="MASK_OR_VOCAL_MUTE",
                startMs=a * 10 + 15,
                endMs=b * 10 + 15,
                uncertaintyMs=80,
                strength=0.5,
                reasonCode="MID_SPEECH_BAND_DIP",
                measurements={"midBandDropDb": round(float(np.median(loss[a:b])), 2)},
            )
        )
    return events


def _quick_cuts(bands: F32, known: list[Event]) -> list[Event]:
    # Robust log-band flux; ignore changes explained by gain alone or by a known tone/dip.
    shapes = bands - np.mean(bands, axis=-1, keepdims=True)
    delta = shapes[4:] - shapes[:-4]
    flux = np.max(np.mean(np.abs(delta), axis=-1), axis=-1)
    threshold = max(5.5, float(np.percentile(flux, 95)))
    result: list[Event] = []
    for a, b in _runs(flux > threshold, 6):
        center = (a + int(np.argmax(flux[a:b]))) * 10 + 40
        if center < 500 or center > (len(bands) - 48) * 10 or b - a > 12:
            continue
        idx = center // 10 - 2
        before = np.mean(shapes[idx - 11 : idx - 4, :3], axis=0)
        after = np.mean(shapes[idx + 4 : idx + 11, :3], axis=0)
        normalized = np.sum(before * after, axis=-1) / np.maximum(
            np.linalg.norm(before, axis=-1) * np.linalg.norm(after, axis=-1), 1e-9
        )
        if np.min(normalized) > 0.85 or any(e.startMs - 90 < center < e.endMs + 90 for e in known):
            continue
        result.append(
            Event(
                kind="CUT_OR_INSERT",
                startMs=center - 30,
                endMs=center + 30,
                uncertaintyMs=100,
                strength=0.5,
                reasonCode="ISOLATED_SPECTRAL_TRANSITION",
                measurements={"flux": round(float(np.max(flux[a:b])), 3)},
            )
        )
    return result


def analyze_audio(audio: F32, check: Callable[[], None] = _check_nothing) -> QuickResult:
    """Find local acoustic candidates; ambiguous or periodic signals remain weak."""
    duration = milliseconds(len(audio))
    if duration < 1100:
        return QuickResult(durationMs=duration, events=[])
    rms, hz, fraction, bands = _quick_features(audio, check)
    events = _quick_tones(rms, hz, fraction) + _quick_dips(rms, bands)
    events.extend(_quick_cuts(bands, events))
    events.sort(key=lambda e: (-e.strength, e.startMs, e.kind, e.endMs))
    return QuickResult(
        durationMs=duration, events=sorted(events[:MAX_EVENTS], key=lambda e: (e.startMs, e.kind))
    )


# Comparison uses level-normalized log bands at 50ms hops, with 2s templates.
PAIR_HOP_MS = 50
PAIR_HOP = RATE * PAIR_HOP_MS // 1000
ANCHOR_WIDTH = 40
ANCHOR_STEP = 40


def _pair_features(audio: F32, check: Callable[[], None]) -> tuple[F32, F32, F32]:
    # Average channel energy, rather than a mid signal that can cancel opposite phase.
    chunks: list[F32] = []
    levels: list[F32] = []
    for _, power in _power(audio, PAIR_HOP):
        check()
        energy = np.mean(power, axis=1)
        chunks.append(_band_db(energy))
        levels.append(_db(np.sum(energy, axis=-1)))
    bands = np.concatenate(chunks)
    db = np.concatenate(levels)
    shape = bands - db[:, None]
    texture = np.clip(shape - np.median(shape, axis=0), -22, 22)
    db = db - np.median(db)
    return texture, shape, db


def _templates(feature: F32) -> F32:
    windows = np.lib.stride_tricks.sliding_window_view(feature, ANCHOR_WIDTH, axis=0)
    # Subtract each template's mean per frequency band, retaining temporal texture.
    windows = windows - np.mean(windows, axis=-1, keepdims=True, dtype=np.float32)
    norm = np.linalg.norm(windows.reshape(len(windows), -1), axis=-1, keepdims=True)
    return np.asarray(windows.reshape(len(windows), -1) / np.maximum(norm, 8), dtype=np.float32)


def _match(template: F32, candidates: F32, origin: int, radius: int) -> tuple[int, float] | None:
    lo, hi = max(0, origin - radius), min(len(candidates), origin + radius + 1)
    if hi <= lo:
        return None
    scores = candidates[lo:hi] @ template
    idx = int(np.argmax(scores))
    # A match should be more than an ambiguous repeated section nearby.
    rival = max(scores[: max(0, idx - 8)].max(initial=-1), scores[idx + 9 :].max(initial=-1))
    score = float(scores[idx])
    if score < 0.74 or score - rival < 0.08:
        return None
    return lo + idx, min(score, 1.0)


def _anchors(target: F32, ref: F32, check: Callable[[], None]) -> list[Anchor]:
    left, right = _templates(target), _templates(ref)
    radius = min(1800, max(600, abs(len(left) - len(right)) + round(0.02 * len(left))))
    results: list[Anchor] = []
    for i in range(0, len(left), ANCHOR_STEP):
        check()
        match = _match(left[i], right, i, radius)
        if match is None:
            continue
        j, score = match
        reverse = _match(right[j], left, j, radius)
        if reverse is not None and abs(reverse[0] - i) <= 1:
            results.append(
                Anchor(
                    targetMs=(i + ANCHOR_WIDTH // 2) * PAIR_HOP_MS,
                    referenceMs=(j + ANCHOR_WIDTH // 2) * PAIR_HOP_MS,
                    similarity=round(min(score, reverse[1]), 4),
                )
            )
    return results


def _fit(anchors: list[Anchor]) -> tuple[float, list[int], int | None, NDArray[np.float64]] | None:
    xs = np.asarray([a.targetMs for a in anchors], dtype=np.float64)
    ys = np.asarray([a.referenceMs for a in anchors], dtype=np.float64)
    ds = ys - xs
    if len(xs) < 4 or np.min(np.diff(ys)) <= 0:
        return None
    change = np.diff(ds)
    jumps = np.flatnonzero(np.abs(change) > np.diff(xs) * 0.02 + 150) + 1
    if len(jumps) > 1:
        return None  # rules-v1 deliberately withholds unsupported multi-cut matches.
    split = int(jumps[0]) if len(jumps) else None
    groups = [slice(0, split)] if split is None else [slice(0, split), slice(split, None)]
    if split is not None and min(split, len(xs) - split) < 2:
        return None
    centered_x = np.concatenate([xs[g] - xs[g].mean() for g in groups])
    centered_d = np.concatenate([ds[g] - ds[g].mean() for g in groups])
    slope = float(np.dot(centered_x, centered_d) / np.dot(centered_x, centered_x))
    if abs(slope) > 0.02001:
        return None
    offsets = [round(float(np.median(ds[g] - slope * xs[g]))) for g in groups]
    err = np.concatenate(
        [np.abs(ds[g] - slope * xs[g] - offset) for g, offset in zip(groups, offsets, strict=True)]
    )
    if np.median(err) > 120 or np.max(err) > 200:
        return None
    return 1 + slope, offsets, split, err


def _background_similarity(x: F32, y: F32) -> F32:
    norm = np.linalg.norm(x, axis=1) * np.linalg.norm(y, axis=1)
    return np.asarray(np.sum(x * y, axis=1) / np.maximum(norm, 1e-6), dtype=np.float32)


def _map_indices(xidx: NDArray[np.int64], drift: float, offset: int) -> NDArray[np.int64]:
    return np.rint(xidx * drift + offset / PAIR_HOP_MS).astype(np.int64)


def _cut_position(lo: int, hi: int, drift: float, offsets: list[int], a: F32, b: F32) -> int:
    idx = np.arange(lo, hi, dtype=np.int64)
    mapped = [np.clip(_map_indices(idx, drift, o), 0, len(b) - 1) for o in offsets]
    # The crossing maximizes the continuous, locally normalized texture match.
    errors = [np.mean(np.abs(a[idx] - b[j]), axis=-1) for j in mapped]
    return (lo + int(np.argmin(np.r_[0, np.cumsum(errors[0] - errors[1])]))) * PAIR_HOP_MS


def _difference_events(
    segments: list[Mapping],
    target: tuple[F32, F32, F32],
    ref: tuple[F32, F32, F32],
    duration: int,
    ref_duration: int,
) -> tuple[int, list[ComparedEvent]]:
    xt, x, xdb = target
    yt, y, ydb = ref
    events: list[ComparedEvent] = []
    aligned = 0
    for m in segments:
        idx = np.arange(
            m.startMs // PAIR_HOP_MS, min(len(x), m.endMs // PAIR_HOP_MS), dtype=np.int64
        )
        j = _map_indices(idx, m.drift, m.offsetMs)
        valid = (j >= 0) & (j < len(y))
        idx, j = idx[valid], j[valid]
        if len(idx) < 8:
            continue
        texture_error = np.median(np.abs(xt[idx] - yt[j]), axis=1)
        contrast = np.abs(xdb[idx] - ydb[j])
        similarity = _background_similarity(x[idx], y[j])
        agrees = (similarity >= 0.85) & (texture_error < 8) & (contrast < 12)
        aligned += int(agrees.sum()) * PAIR_HOP_MS
        flagged = (contrast >= 15) | (texture_error >= max(9, np.median(texture_error) + 7))
        for a, b in _runs(flagged, 1):
            if (
                a < 6
                or b > len(idx) - 6
                or not 2 <= b - a <= 60
                or min(np.mean(agrees[a - 6 : a]), np.mean(agrees[b : b + 6])) < 0.8
            ):
                continue
            start, end = (
                int(idx[a]) * PAIR_HOP_MS,
                min(duration, (int(idx[b - 1]) + 1) * PAIR_HOP_MS),
            )
            rs, re = round(m.drift * start + m.offsetMs), round(m.drift * end + m.offsetMs)
            events.append(
                ComparedEvent(
                    startMs=start,
                    endMs=end,
                    referenceStartMs=max(0, rs),
                    referenceEndMs=min(ref_duration, re),
                    uncertaintyMs=100,
                    strength=0.5,
                    reasonCode="LOCAL_ACOUSTIC_DIFFERENCE",
                    measurements={
                        "levelDeltaDb": round(float(np.median(contrast[a:b])), 2),
                        "bandDeltaDb": round(float(np.median(texture_error[a:b])), 2),
                    },
                )
            )
    return aligned, events


def compare_audio(
    target: F32, ref: F32, index: int, check: Callable[[], None] = _check_nothing
) -> Comparison:
    """Corroborate only unique acoustic anchors, with bounded drift/one internal jump."""
    duration, ref_duration = milliseconds(len(target)), milliseconds(len(ref))
    weak = Comparison(referenceIndex=index, referenceDurationMs=ref_duration)
    if min(duration, ref_duration) < 8000:
        return weak
    a, b = _pair_features(target, check), _pair_features(ref, check)
    anchors = _anchors(a[0], b[0], check)
    fit = _fit(anchors)
    if fit is None or {min(2, 3 * t.targetMs // duration) for t in anchors} != {0, 1, 2}:
        return weak
    if min(len(anchors), int(np.floor(min(duration, ref_duration) / 2000))) < 4:
        return weak
    drift, offsets, split, errors = fit
    cut: int | None = None
    domain = [(0, duration)]
    if split is not None:
        left, right = anchors[split - 1].targetMs, anchors[split].targetMs
        if right - left > 8000:
            return weak
        cut = _cut_position(left // PAIR_HOP_MS, right // PAIR_HOP_MS, drift, offsets, a[0], b[0])
        domain = [(0, cut), (cut, duration)]
    mappings = [
        Mapping(startMs=start, endMs=end, drift=round(drift, 7), offsetMs=o)
        for (start, end), o in zip(domain, offsets, strict=True)
    ]
    aligned, events = _difference_events(mappings, a, b, duration, ref_duration)
    if aligned < 0.8 * min(duration, ref_duration):
        return weak
    if cut is not None:
        rs, re = sorted(round(drift * cut + o) for o in offsets)
        if not 0 <= rs < re <= ref_duration:
            return weak
        # Source interval is a review window around the splice, not an assertion of direction.
        events.append(
            ComparedEvent(
                startMs=max(0, cut - 100),
                endMs=min(duration, cut + 100),
                referenceStartMs=max(0, rs - 50),
                referenceEndMs=min(ref_duration, re + 50),
                uncertaintyMs=150,
                strength=0.5,
                reasonCode="ALIGNMENT_JUMP",
                measurements={"offsetJumpMs": offsets[1] - offsets[0]},
            )
        )
    return Comparison(
        referenceIndex=index,
        referenceDurationMs=ref_duration,
        identity="corroborated_audio",
        alignedMs=aligned,
        anchors=anchors,
        drift=round(drift, 7),
        offsetMs=offsets[0],
        medianErrorMs=round(float(np.median(errors))),
        mapping=mappings,
        events=sorted(events, key=lambda e: (e.startMs, e.reasonCode))[:MAX_EVENTS],
    )
