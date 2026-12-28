"""CPU-only, constant-offset comparison of two already-local audio inputs."""

import subprocess

import imageio_ffmpeg
import numpy as np

ANALYZER_VERSION = 'stage1-v1'
RATE = 16000
HOP = 320
FRAME = 512
MAX_BYTES = 32 * 1024 * 1024
MAX_SECONDS = 600
MIN_SECONDS = 8
MAX_LAG = 3 * RATE // 2
ANCHOR = 2 * RATE // 5
MAX_EVENTS = 40
EVENT_WEIGHTS = {'tone': 70, 'silence': 60, 'other': 30}
WIN = np.hanning(FRAME)
EDGES = np.unique(np.r_[2, np.geomspace(3, 257, 25).astype(int)])


def decode(data):
    """Decode the supplied bytes only; FFmpeg can neither open a URL nor another file."""
    if not 0 < len(data) <= MAX_BYTES:
        raise ValueError('unsupported input size')
    result = subprocess.run(
        [imageio_ffmpeg.get_ffmpeg_exe(), '-v', 'error', '-nostdin', '-xerror',
         '-threads', '1', '-filter_threads', '1', '-protocol_whitelist', 'pipe',
         '-format_whitelist', 'wav,mp3,flac,ogg,aac,mov,mp4,m4a,matroska,webm',
         '-i', 'pipe:0', '-map', '0:a:0', '-vn', '-sn', '-dn', '-threads', '1',
         '-t', str(MAX_SECONDS + 1), '-ac', '1', '-ar', str(RATE), '-f', 'f32le', 'pipe:1'],
        input=data, capture_output=True, timeout=30,
    )
    if result.returncode or not 0 < len(result.stdout) <= 4 * RATE * MAX_SECONDS:
        raise ValueError('unsupported or invalid audio')
    samples = np.frombuffer(result.stdout, dtype='<f4')
    if not np.isfinite(samples).all() or np.max(np.abs(samples)) > 16:
        raise ValueError('invalid decoded samples')
    return samples


def milliseconds(samples):
    return round(int(samples) * 1000 / RATE)


def anchor_peak(template, search):
    """Return the best normalized waveform match and whether it is unambiguous."""
    template = template.astype(np.float64) - template.mean()
    search = search.astype(np.float64)
    width = len(template)
    fft_len = 1 << (len(search) + width - 2).bit_length()
    corr = np.fft.irfft(np.fft.rfft(search, n=fft_len) *
                        np.fft.rfft(template, n=fft_len).conj(), n=fft_len)[:len(search) - width + 1]
    sums = np.r_[0, np.cumsum(search)]
    sums2 = np.r_[0, np.cumsum(search ** 2)]
    energy = sums2[width:] - sums2[:-width] - (sums[width:] - sums[:-width]) ** 2 / width
    normalized = np.abs(corr) / np.sqrt(np.dot(template, template) * np.maximum(energy, width * .001 ** 2))
    peak = int(normalized.argmax())
    score = float(normalized[peak])
    # Nearby offsets can match one peak; a separated rival indicates an ambiguous motif.
    spread = RATE // 100
    rival = max(normalized[:max(0, peak - spread)].max(initial=0),
                normalized[peak + spread + 1:].max(initial=0))
    return peak, min(1., score), score >= .63 and rival < .92 * score


def align(reference, current):
    """Require strong anchors throughout the overlap at one sample-accurate lag."""
    anchors, tested, strongest = [], 0, 0.
    for i in range(RATE // 2, min(len(reference), len(current)) - ANCHOR + 1, RATE):
        template = reference[i:i + ANCHOR]
        if template.std() < .003:
            continue
        start = max(0, i - MAX_LAG)
        stop = min(len(current), i + ANCHOR + MAX_LAG)
        peak, score, reliable = anchor_peak(template, current[start:stop])
        tested += 1
        strongest = max(strongest, score)
        if reliable:
            anchors.append((i + ANCHOR // 2, start + peak - i))

    evidence = {'testedAnchors': tested, 'matchedAnchors': len(anchors),
                'peakWaveformCorrelation': round(strongest, 4)}
    if tested >= 6 and strongest < .35 and np.std(current) >= .003:
        return 'different_recording', evidence, None
    if len(anchors) < max(4, .65 * tested):
        return 'uncertain', evidence, None
    positions, lags = zip(*anchors)
    lag = round(float(np.median(lags)))
    evidence.update(lagMs=milliseconds(lag), anchorLagSpreadMs=milliseconds(max(lags) - min(lags)))
    # A stretch, insertion, or edit that changes the lag is not safely mappable.
    if max(lags) - min(lags) > RATE // 200:
        return 'uncertain', evidence, None
    sa, sb = max(0, -lag), max(0, lag)
    length = min(len(reference) - sa, len(current) - sb)
    evidence['overlapMs'] = milliseconds(length)
    groups = {min(2, 3 * (p - sa) // length) for p in positions if sa <= p < sa + length}
    if (groups != {0, 1, 2} or length < .85 * max(len(reference), len(current))
            or max(len(reference) - (sa + length), len(current) - (sb + length)) > MAX_LAG):
        return 'uncertain', evidence, None
    return 'same_recording', evidence, (sa, sb, length, positions[0], positions[-1])


def features(samples):
    """Measure 20 ms-hop loudness, log spectrum, and narrowband tone features."""
    windows = np.lib.stride_tricks.sliding_window_view(samples, FRAME)[::HOP]
    blocks = []
    for i in range(0, len(windows), 512):
        block = windows[i:i + 512]
        power = np.abs(np.fft.rfft(block * WIN, axis=1)) ** 2
        bands = np.stack([power[:, a:b].sum(axis=1) for a, b in zip(EDGES, EDGES[1:])], axis=1)
        db = 10 * np.log10(np.maximum(np.mean(block ** 2, axis=1), 1e-10))
        peak = power[:, 3:126].argmax(axis=1) + 3
        near_peak = np.take_along_axis(power, peak[:, None] + np.arange(-1, 2), axis=1).sum(axis=1)
        tone = near_peak / np.maximum(power[:, 2:].sum(axis=1), 1e-8)
        blocks.append((10 * np.log10(np.maximum(bands, 1e-8)), db, tone, peak))
    return (np.concatenate(part) for part in zip(*blocks))


def event_ranges(mask, kind, sa, sb):
    """Project a contiguous feature anomaly onto both aligned timelines."""
    edges = np.flatnonzero(np.diff(np.r_[False, mask, False]))
    return [
        {'startMs': milliseconds(sb + a * HOP), 'endMs': milliseconds(sb + b * HOP),
         'referenceStartMs': milliseconds(sa + a * HOP), 'referenceEndMs': milliseconds(sa + b * HOP),
         'kind': kind}
        for a, b in zip(edges[::2], edges[1::2]) if b - a >= 6
    ]


def analyze(reference, current):
    """Return evidence, not a censorship verdict; no events without stable alignment."""
    diagnostics = {'referenceDurationMs': milliseconds(len(reference)),
                   'currentDurationMs': milliseconds(len(current))}
    result = {'match': 'uncertain', 'priority': None, 'events': [], 'diagnostics': diagnostics}
    if min(len(reference), len(current)) < MIN_SECONDS * RATE:
        diagnostics['reason'] = 'too_short'
        return result
    match, evidence, mapped = align(reference, current)
    result['match'] = match
    diagnostics.update(evidence)
    if mapped is None:
        diagnostics['reason'] = 'weak_recording_match' if match == 'different_recording' else 'unverified_alignment'
        return result

    sa, sb, length, first, last = mapped
    fa, da, ta, pa = features(reference[sa:sa + length])
    fb, db, tb, pb = features(current[sb:sb + length])
    centers = sa + np.arange(len(da)) * HOP + FRAME // 2
    active = (da > max(-53, float(np.median(da)) - 24)) & (first <= centers) & (centers <= last)
    if active.sum() < 200:
        result['match'] = 'uncertain'
        diagnostics['reason'] = 'insufficient_active_overlap'
        return result

    delta = db - da
    gain = np.median(delta[active])
    spectral_delta = fb - fa
    spectral = np.median(np.abs(spectral_delta - np.median(spectral_delta[active], axis=0)), axis=1)
    median_spectral = float(np.median(spectral[active]))
    diagnostics.update(gainDeltaDb=round(float(gain), 3), medianSpectralDeviationDb=round(median_spectral, 3))
    if median_spectral > 7:
        result['match'] = 'uncertain'
        diagnostics['reason'] = 'large_residual'
        return result

    silence = active & (delta - gain < -22)
    stable_bin = np.abs(pb - np.r_[pb[0], pb[:-1]]) <= 1
    tone = active & ~silence & stable_bin & (tb > .55) & ((tb - ta) > .35) & ((np.abs(pb - pa) >= 2) | (ta < .20))
    other = active & ~silence & ~tone & (spectral > max(10, median_spectral + 8))
    events = sorted(event_ranges(silence, 'silence', sa, sb) + event_ranges(tone, 'tone', sa, sb) +
                    event_ranges(other, 'other', sa, sb), key=lambda event: event['startMs'])
    # A review queue rank (type + count), not a percent or calibrated probability.
    priority = min(100, max(EVENT_WEIGHTS[e['kind']] for e in events) + 5 * (len(events) - 1)) if events else 0
    diagnostics['eventCount'] = len(events)
    return {**result, 'events': events[:MAX_EVENTS], 'priority': priority}
