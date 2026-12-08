import type { Request, Response } from "express";
import { prisma } from "../utils/db";
import { musicSourceResolver } from "../services/musicSources/runtime";
import { createMusicSourceFallback } from "../services/musicSources/fallback";
import { resolveVerifiedYouTubeRecovery } from "../services/musicSources/verifiedYouTubeRecovery";
import { canStreamTrackAudio } from "../services/trackAudioVersions";
import { observePublicYouTubeAudio } from "../services/youtubePlaybackAvailability";
import { logger } from "../utils/logger";
import {
    sendInternalRouteError,
    sendRouteError,
} from "../utils/routeErrorResponse";
import { resolveApprovedYouTubePlayback } from "../services/musicSources/approvedYouTubePlayback";
import { sendTrackAudioFile } from "./trackAudioFile";

const log = logger.child("YouTubeStreamRecovery");

async function recording(videoId: string) {
    const track = await prisma.trackYtMusic.findUnique({
        where: { videoId },
        select: { title: true, artist: true, duration: true },
    });
    return track && track.duration > 0
        ? {
              title: track.title,
              artists: [track.artist],
              artistCredit: "primary" as const,
              duration: track.duration,
              contentVersion: "unknown" as const,
          }
        : null;
}

const fallback = createMusicSourceFallback({
    preparedAlternateDeadlineMs: 12_000,
    resolvePreferred: (userId, videoId, signal) =>
        resolveApprovedYouTubePlayback(userId, { videoId }, signal),
    enabled: async () =>
        (await prisma.musicSourceConnection.count({
            where: { enabled: true },
        })) > 0,
    recording,
    resolve: (userId, recording, signal) =>
        musicSourceResolver.resolve(userId, recording, signal),
    recoverVerified: (userId, videoId, signal) =>
        resolveVerifiedYouTubeRecovery(userId, videoId, signal, recording),
});
/** Recover before the first audio bytes while preserving the original queue identity. */
export async function acquireWithMusicSourceFallback<
    T extends { status: number },
>(
    req: Request,
    res: Response,
    signal: AbortSignal,
    original: (
        signal: AbortSignal,
        verifiedVideoId?: string,
        timeoutMs?: number,
    ) => Promise<T>,
): Promise<T | null> {
    // Preloads cannot establish availability or start alternate playback.
    if (req.query.purpose === "preload") return original(signal);
    const videoId = String(req.params.videoId);
    const acquire = (
        attempt: AbortSignal,
        alternateId?: string,
        timeoutMs?: number,
    ) =>
        observePublicYouTubeAudio(alternateId ?? videoId, attempt, () =>
            original(attempt, alternateId, timeoutMs),
        );
    if (!req.query.playbackSession) return acquire(signal);
    const result = await fallback.acquire({
        userId: req.user!.id,
        videoId,
        sessionId:
            typeof req.query.playbackSession === "string"
                ? req.query.playbackSession
                : undefined,
        range: req.headers.range,
        signal,
        original: acquire,
    });
    if ("publishedAudioId" in result) {
        const accessible = await canStreamTrackAudio(
            result.publishedAudioId,
            false,
        );
        if (signal.aborted || res.destroyed) return null;
        if (accessible) {
            sendTrackAudioFile(res, result.publishedAudioId, (error) => {
                log.warn("Could not serve verified audio", { error });
                sendInternalRouteError(res, "Failed to stream audio version");
            });
        } else {
            sendRouteError(res, 404, "Audio version not found");
        }
        return null;
    }
    if ("redirect" in result) {
        if (!signal.aborted && !res.destroyed)
            res.set("Cache-Control", "private, no-store").redirect(
                307,
                result.redirect,
            );
        return null;
    }
    return result.stream;
}
