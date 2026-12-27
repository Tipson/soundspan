import {
    collectVerifiedCanonicalFeedbackAliases,
    findVerifiedCanonicalReferences,
} from "../recommendations/canonicalIdentity";
import { readPublishedTrackAudio } from "../trackAudioVersions";
import { unavailablePublicYouTubeIds } from "../youtubePlaybackAvailability";
import type { VerifiedStreamRecovery } from "./fallback";
import { musicSourceResolver } from "./runtime";
import type { RecordingRequest } from "./types";

/** Read durable aliases for the exact provider ID, excluding ambiguous identities. */
export async function readVerifiedYouTubeAliases(
    videoId: string,
    signal: AbortSignal,
): Promise<string[]> {
    const check = () => signal.throwIfAborted();
    check();
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return [];
    const [identity] = await findVerifiedCanonicalReferences(
        [{ source: "youtube", providerTrackId: videoId }],
        check,
    );
    if (!identity?.verifiedCanonicalKey) return [];
    const coverage = await collectVerifiedCanonicalFeedbackAliases(
        [identity],
        check,
    );
    check();
    return [
        ...(coverage.referencesByCanonicalKey.get(
            identity.verifiedCanonicalKey,
        ) ?? []),
    ];
}

/** Recover only an administrator publication or a durable, unambiguous recording alias. */
export async function* resolveVerifiedYouTubeRecovery(
    userId: string,
    videoId: string,
    signal: AbortSignal,
    readRecording: (videoId: string) => Promise<RecordingRequest | null>,
): AsyncGenerator<VerifiedStreamRecovery> {
    const check = () => signal.throwIfAborted();
    check();
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return;
    const publishedAudioId = await readPublishedTrackAudio({
        source: "youtube",
        trackId: videoId,
    });
    check();
    if (publishedAudioId) {
        yield { publishedAudioId };
        return;
    }

    const aliases = await readVerifiedYouTubeAliases(videoId, signal);
    const youtubeIds = aliases.flatMap((alias) => {
        const match = /^yt:([A-Za-z0-9_-]{11})$/.exec(alias);
        return match && match[1] !== videoId ? [match[1]] : [];
    });
    if (youtubeIds.length) {
        const unavailable = await unavailablePublicYouTubeIds(youtubeIds);
        check();
        for (const alternate of youtubeIds
            .filter((id) => !unavailable.has(id))
            .slice(0, 2)) {
            yield { youtubeVideoId: alternate };
        }
    }

    const native = aliases
        .filter((alias) =>
            /^(?:vk:-?\d{1,20}_\d{1,20}|yandex:\d{1,20})$/.test(alias),
        )
        .slice(0, 2);
    if (!native.length) return;
    const wanted = await readRecording(videoId);
    check();
    if (!wanted) return;
    const selected = new AbortController();
    const attempt = AbortSignal.any([signal, selected.signal]);
    const requests = native.map(async (alias) => {
        attempt.throwIfAborted();
        const [source, trackId] = alias.split(":");
        const provider = source === "vk" ? "vk" : "yandex";
        const lease = await musicSourceResolver.resolve(
            userId,
            wanted,
            attempt,
            provider,
            trackId,
        );
        if (!lease) throw new Error("Native alias unavailable");
        if (attempt.aborted && lease.leaseId)
            musicSourceResolver.discardLease(userId, lease.leaseId);
        attempt.throwIfAborted();
        selected.abort();
        return lease;
    });
    const lease = await Promise.any(requests).catch(() => null);
    if (signal.aborted && lease?.leaseId)
        musicSourceResolver.discardLease(userId, lease.leaseId);
    check();
    if (lease) yield { redirect: lease.streamPath, leaseId: lease.leaseId };
}
