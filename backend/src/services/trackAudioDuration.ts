/** Compare a candidate against the selected recording with a small metadata tolerance. */
export function fitsTrackAudioDuration(
    expected: number,
    actual: number,
): boolean {
    return (
        Number.isFinite(actual) &&
        actual > 0 &&
        Math.abs(actual - expected) <=
            Math.min(5, Math.max(2, expected * 0.015))
    );
}
