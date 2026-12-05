import { getHttpErrorStatus } from "../utils/httpErrorStatus";
import { logger } from "../utils/logger";
import { redisClient } from "../utils/redis";
import { withTimeout } from "../utils/withTimeout";

const log = logger.child("YouTubePlaybackAvailability");
const videoIdPattern = /^[A-Za-z0-9_-]{11}$/;
const key = (videoId: string) => `soundspan:ytmusic:stream-404:${videoId}`;
const unavailableTtlSeconds = 15 * 60;
const cacheDeadlineMs = 150;

function cache() {
    return redisClient.withCommandOptions({
        abortSignal: AbortSignal.timeout(cacheDeadlineMs),
    });
}

async function recordAvailability(videoId: string, unavailable: boolean) {
    if (!redisClient.isReady || !videoIdPattern.test(videoId)) return;
    try {
        await withTimeout(
            async () => {
                if (unavailable)
                    await cache().setEx(
                        key(videoId),
                        unavailableTtlSeconds,
                        "1",
                    );
                else await cache().del(key(videoId));
            },
            cacheDeadlineMs,
            "record public audio availability",
            log,
        );
    } catch (error) {
        log.debug("Could not record public audio availability", { error });
    }
}

/** Record public interactive stream outcomes without delaying successful audio. */
export async function observePublicYouTubeAudio<T extends { status: number }>(
    videoId: string,
    signal: AbortSignal,
    acquire: () => Promise<T>,
): Promise<T> {
    try {
        const result = await acquire();
        if (!signal.aborted && (result.status === 200 || result.status === 206))
            void recordAvailability(videoId, false);
        return result;
    } catch (error) {
        if (!signal.aborted && getHttpErrorStatus(error) === 404)
            await recordAvailability(videoId, true);
        throw error;
    }
}

/** Look up recent public audio failures in one bounded, optional cache read. */
export async function unavailablePublicYouTubeIds(
    videoIds: readonly string[],
): Promise<Set<string>> {
    const ids = [
        ...new Set(videoIds.filter((id) => videoIdPattern.test(id))),
    ].slice(0, 1000);
    if (!redisClient.isReady || !ids.length) return new Set();
    try {
        const values = await withTimeout(
            () => cache().mGet(ids.map(key)),
            cacheDeadlineMs,
            "read public audio availability",
            log,
        );
        return new Set(ids.filter((_, index) => values?.[index] === "1"));
    } catch (error) {
        log.debug("Could not read public audio availability", { error });
        return new Set();
    }
}
