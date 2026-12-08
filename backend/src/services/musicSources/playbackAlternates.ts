import { musicSourceResolver } from "./runtime";
import { createSefonPlayback } from "./sefonPlayback";
import type { RecordingRequest } from "./types";

/** Shared Sefon leases for both playback discovery and the authenticated stream route. */
export const sefonPlayback = createSefonPlayback();

/** Race the connected catalogs and Sefon while holding only the winning lease. */
export async function resolvePlaybackAlternates(
    userId: string,
    recording: RecordingRequest,
    signal: AbortSignal,
) {
    signal.throwIfAborted();
    const competitors = new AbortController();
    const attempt = AbortSignal.any([signal, competitors.signal]);
    const requests = [
        musicSourceResolver.resolve(userId, recording, attempt),
        sefonPlayback.resolve(userId, recording, attempt),
    ];
    try {
        return await Promise.any(
            requests.map(async (request) => {
                const result = await request;
                if (!result) throw new Error("No matching playable audio");
                if (attempt.aborted) {
                    discardPlaybackAlternate(userId, result.leaseId);
                    attempt.throwIfAborted();
                }
                competitors.abort();
                return result;
            }),
        );
    } catch {
        signal.throwIfAborted();
        return null;
    }
}

/** Free a losing alternate lease without affecting unrelated streams. */
export function discardPlaybackAlternate(userId: string, id: string): void {
    sefonPlayback.discard(userId, id);
    musicSourceResolver.discardLease(userId, id);
}
