import { createHash } from "node:crypto";
import { readYouTubeRecoveryRecording } from "../services/musicSources/youtubeRecoveryRecording";
import type { Readable } from "node:stream";
import { waitForInitialStreamAudio } from "../utils/waitForInitialStreamAudio";
import type { Request, Response } from "express";
import {
    discardPlaybackAlternate,
    resolvePlaybackAlternates,
} from "../services/musicSources/playbackAlternates";
import { createMusicSourceFallback } from "../services/musicSources/fallback";
import { sendDiagnosticAlert } from "../services/diagnosticAlertSender";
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

const fallback = createMusicSourceFallback({
    raceInitialSources: true,
    resolvePreferred: (userId, videoId, signal, initialRequest) =>
        resolveApprovedYouTubePlayback(
            userId,
            { videoId },
            signal,
            initialRequest,
        ),
    recording: readYouTubeRecoveryRecording,
    discardAlternate: (userId, playback) => {
        if (playback.leaseId)
            discardPlaybackAlternate(userId, playback.leaseId);
    },
    resolve: resolvePlaybackAlternates,
    recoverVerified: (userId, videoId, signal) =>
        resolveVerifiedYouTubeRecovery(
            userId,
            videoId,
            signal,
            readYouTubeRecoveryRecording,
        ),
    exhausted: (userId, sessionId, videoId, details) => {
        // Terminal server fallback exhaustion only: fire-and-forget, scrubbed
        // to server-owned scope; cancellation and recovery never reach here.
        void sendDiagnosticAlert(
            {
                kind: "server_playback_failure",
                code: "TRACK_FALLBACK_EXHAUSTED",
                occurredAt: new Date().toISOString(),
                stage: "terminal",
                ...details,
                source: "ytmusic",
                trackId: videoId,
                correlation: createHash("sha256")
                    .update(sessionId)
                    .digest("hex")
                    .slice(0, 16),
                platform: "server",
                os: process.platform,
            },
            { principalKey: userId, dedupeKey: `${sessionId}:${videoId}` },
        ).catch(() => {
            // Diagnostic delivery is best-effort and stays off the playback path.
        });
    },
});
/** Recover before the first audio bytes while preserving the original queue identity. */
export async function acquireWithMusicSourceFallback<
    T extends { status: number; data: Readable },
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
        initialRequest:
            req.method === "GET" ? { range: req.headers.range } : undefined,
        probeOriginal: async (stream, attempt) => {
            if (stream.status === 200 || stream.status === 206)
                await waitForInitialStreamAudio(stream.data, attempt);
        },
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
