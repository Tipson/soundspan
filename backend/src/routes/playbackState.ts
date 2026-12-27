import express from "express";
import { z } from "zod";
import { logger } from "../utils/logger";
import { prisma, Prisma } from "../utils/db";
import { requireAuth } from "../middleware/auth";
import { playbackStateLimiter } from "../middleware/rateLimiter";
import { publishSocialPresenceUpdate } from "../services/socialPresenceEvents";
import {
    normalizeCanonicalMediaProviderIdentity,
    normalizePlaybackRadioOrigin,
    toLegacyStreamFields,
} from "@soundspan/media-metadata-contract";
import { isForeignKeyViolationOn } from "../utils/prismaErrors";
import { sendRouteError, sendRouteFailure } from "../utils/routeErrorResponse";

const router = express.Router();
const PLAYBACK_STATE_AUDIOBOOK_FK = "PlaybackState_audiobookId_fkey";
const CONTINUE_DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const NONDEVICE_IDS = ["legacy", "server", "unknown-device"];
const CONTINUE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Mirrors the analyzer's EBU R128 sanity ranges (services/audio-analyzer/loudness.py).
// Restored playback queues carry these measurements so client-side leveling
// still applies after a resume; anything outside the ranges is discarded.
const LOUDNESS_LUFS_BOUNDS = { min: -70, max: 0 } as const;
const TRUE_PEAK_DB_BOUNDS = { min: -70, max: 10 } as const;

// Public recording metadata required by the existing exact-source resolver.
// Unknown fields (including credentials and stream URLs) are stripped by Zod.
const musicSourceRecordingSchema = z
    .object({
        provider: z.enum(["vk", "yandex"]),
        id: z.string().min(1).max(42),
        title: z.string().trim().min(1).max(200),
        artists: z.array(z.string().trim().min(1).max(100)).min(1).max(10),
        duration: z.number().positive().max(3600),
        contentVersion: z.enum(["explicit", "clean", "unknown"]),
        preview: z.literal(false),
        isrc: z
            .string()
            .regex(/^[A-Za-z]{2}[A-Za-z0-9]{3}\d{7}$/)
            .optional(),
    })
    .refine((recording) =>
        (recording.provider === "vk"
            ? /^-?\d{1,20}_\d{1,20}$/
            : /^\d{1,20}$/
        ).test(recording.id),
    );

type PlaybackStateUpsertArgs = {
    where: Prisma.PlaybackStateWhereUniqueInput;
    update: Prisma.PlaybackStateUncheckedUpdateInput;
    create: Prisma.PlaybackStateUncheckedCreateInput;
};

async function upsertPlaybackStateWithAudiobookRetry(
    args: PlaybackStateUpsertArgs,
) {
    try {
        return await prisma.playbackState.upsert(args);
    } catch (error: unknown) {
        if (!isForeignKeyViolationOn(error, PLAYBACK_STATE_AUDIOBOOK_FK)) {
            throw error;
        }
        return prisma.playbackState.upsert({
            ...args,
            update: { ...args.update, audiobookId: null },
            create: { ...args.create, audiobookId: null },
        });
    }
}

function getPlaybackDeviceId(req: express.Request): string {
    const raw = req.header("X-Playback-Device-Id") || "legacy";
    const trimmed = raw.trim();
    if (!trimmed) return "legacy";
    // Keep identifiers bounded to avoid untrusted oversized header values
    return trimmed.substring(0, 128);
}

function sanitizeOptionalString(
    value: unknown,
    maxLen: number,
): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return trimmed.substring(0, maxLen);
}

function sanitizeLoudnessMeasurement(
    value: unknown,
    bounds: { min: number; max: number },
): number | undefined {
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
    return value >= bounds.min && value <= bounds.max ? value : undefined;
}

/**
 * Sanitizes a podcast-episode queue item from a mixed-media queue payload.
 * Episode entries are flagged with `itemType: "episode"` and identified by a
 * composite "podcastId:episodeId" id; missing podcastId/episodeId fields are
 * derived from the composite id. Returns null when the identity is unusable.
 */
function sanitizeEpisodeQueueItem(item: any): Record<string, unknown> | null {
    const id = String(item.id || "");
    const [idPodcastId = "", idEpisodeId = ""] = id.split(":");
    const podcastId = String(item.podcastId || idPodcastId || "").substring(
        0,
        128,
    );
    const episodeId = String(item.episodeId || idEpisodeId || "").substring(
        0,
        128,
    );
    if (!podcastId || !episodeId) return null;

    return {
        itemType: "episode",
        id: `${podcastId}:${episodeId}`,
        title: String(item.title || "Unknown").substring(0, 500),
        podcastTitle: String(item.podcastTitle || "").substring(0, 500),
        podcastId,
        episodeId,
        coverUrl: item.coverUrl
            ? String(item.coverUrl).substring(0, 1000)
            : null,
        duration: Number(item.duration) || 0,
    };
}

/**
 * Sanitizes a music-track queue item, keeping only the essential fields to
 * reduce JSON size. Items without an `itemType` are treated as tracks
 * (legacy clients) and tagged with `itemType: "track"`.
 */
function sanitizeTrackQueueItem(item: any): Record<string, unknown> {
    const radioOrigin = normalizePlaybackRadioOrigin(item.radioOrigin);
    const loudnessLufs = sanitizeLoudnessMeasurement(
        item.loudnessLufs,
        LOUDNESS_LUFS_BOUNDS,
    );
    const truePeakDb = sanitizeLoudnessMeasurement(
        item.truePeakDb,
        TRUE_PEAK_DB_BOUNDS,
    );
    const albumLoudnessLufs = sanitizeLoudnessMeasurement(
        item.album?.albumLoudnessLufs ?? item.albumLoudnessLufs,
        LOUDNESS_LUFS_BOUNDS,
    );
    const albumTruePeakDb = sanitizeLoudnessMeasurement(
        item.album?.albumTruePeakDb ?? item.albumTruePeakDb,
        TRUE_PEAK_DB_BOUNDS,
    );
    const recommendationGenerationId = sanitizeOptionalString(
        item.recommendationGenerationId,
        128,
    );
    const recommendationSessionId = sanitizeOptionalString(
        item.recommendationSessionId,
        128,
    );
    const provider = normalizeCanonicalMediaProviderIdentity({
        mediaSource: item.mediaSource,
        streamSource: item.streamSource,
        sourceType: item.sourceType,
        providerTrackId: item.provider?.providerTrackId ?? item.providerTrackId,
        tidalTrackId: item.provider?.tidalTrackId ?? item.tidalTrackId,
        youtubeVideoId: item.provider?.youtubeVideoId ?? item.youtubeVideoId,
        youtubeAudioFormat:
            item.provider?.youtubeAudioFormat ?? item.youtubeAudioFormat,
    });
    const sanitizedProvider = {
        source: provider.source,
        ...(sanitizeOptionalString(provider.providerTrackId, 128)
            ? {
                  providerTrackId: sanitizeOptionalString(
                      provider.providerTrackId,
                      128,
                  ),
              }
            : {}),
        ...(typeof provider.tidalTrackId === "number" &&
        Number.isFinite(provider.tidalTrackId)
            ? { tidalTrackId: provider.tidalTrackId }
            : {}),
        ...(sanitizeOptionalString(provider.youtubeVideoId, 64)
            ? {
                  youtubeVideoId: sanitizeOptionalString(
                      provider.youtubeVideoId,
                      64,
                  ),
              }
            : {}),
        ...(provider.youtubeAudioFormat
            ? { youtubeAudioFormat: provider.youtubeAudioFormat }
            : {}),
    };
    const recordingResult = musicSourceRecordingSchema.safeParse(
        item.musicSourceRecording,
    );
    const recording = recordingResult.success ? recordingResult.data : null;
    const musicSourceRecording =
        recording &&
        provider.source === recording.provider &&
        provider.providerTrackId === recording.id &&
        item.id === `${recording.provider}:${recording.id}` &&
        [item.mediaSource, item.streamSource, item.provider?.source].every(
            (source) => source === undefined || source === recording.provider,
        )
            ? recording
            : null;

    return {
        itemType: "track",
        ...(musicSourceRecording ? { musicSourceRecording } : {}),
        ...(radioOrigin ? { radioOrigin } : {}),
        ...(recommendationGenerationId ? { recommendationGenerationId } : {}),
        ...(recommendationSessionId ? { recommendationSessionId } : {}),
        ...(item.recommendationQueueMode === "finite"
            ? { recommendationQueueMode: "finite" }
            : {}),
        ...(item.playbackSourcePolicy === "device-only"
            ? { playbackSourcePolicy: "device-only" }
            : {}),
        mediaSource: provider.source,
        provider: sanitizedProvider,
        ...toLegacyStreamFields(provider),
        id: String(item.id || ""),
        title: String(item.title || "Unknown").substring(0, 500),
        duration: Number(item.duration) || 0,
        ...(loudnessLufs !== undefined ? { loudnessLufs } : {}),
        ...(truePeakDb !== undefined ? { truePeakDb } : {}),
        ...(albumLoudnessLufs !== undefined ? { albumLoudnessLufs } : {}),
        ...(albumTruePeakDb !== undefined ? { albumTruePeakDb } : {}),
        artist: item.artist
            ? {
                  id: String(item.artist.id || ""),
                  name: String(item.artist.name || "Unknown").substring(0, 200),
              }
            : null,
        album: item.album
            ? {
                  id: String(item.album.id || ""),
                  title: String(item.album.title || "Unknown").substring(
                      0,
                      500,
                  ),
                  coverArt: item.album.coverArt
                      ? String(item.album.coverArt).substring(0, 1000)
                      : null,
                  ...(albumLoudnessLufs !== undefined
                      ? { albumLoudnessLufs }
                      : {}),
                  ...(albumTruePeakDb !== undefined
                      ? { albumTruePeakDb }
                      : {}),
              }
            : null,
    };
}

function isQueueRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function portableContinueTrack(value: unknown): Record<string, unknown> | null {
    if (
        !isQueueRecord(value) ||
        value.itemType === "episode" ||
        value.playbackSourcePolicy === "device-only" ||
        typeof value.id !== "string" ||
        !value.id ||
        value.id.length > 256
    ) {
        return null;
    }

    const album = isQueueRecord(value.album) ? value.album : null;
    const track = sanitizeTrackQueueItem({
        id: value.id,
        title: value.title,
        artist: value.artist,
        album: album && {
            id: album.id,
            title: album.title,
            albumLoudnessLufs: album.albumLoudnessLufs,
            albumTruePeakDb: album.albumTruePeakDb,
        },
        duration: value.duration,
        loudnessLufs: value.loudnessLufs,
        truePeakDb: value.truePeakDb,
        albumLoudnessLufs: value.albumLoudnessLufs,
        albumTruePeakDb: value.albumTruePeakDb,
        mediaSource: value.mediaSource,
        streamSource: value.streamSource,
        sourceType: value.sourceType,
        provider: value.provider,
        providerTrackId: value.providerTrackId,
        youtubeVideoId: value.youtubeVideoId,
        youtubeAudioFormat: value.youtubeAudioFormat,
        musicSourceRecording: value.musicSourceRecording,
    });

    switch (track.mediaSource) {
        case "local":
            if (!/^[A-Za-z0-9_-]+$/.test(value.id)) return null;
            break;
        case "youtube":
        case "youtube-direct":
            if (
                typeof track.youtubeVideoId !== "string" ||
                !/^[A-Za-z0-9_-]{11}$/.test(track.youtubeVideoId)
            ) {
                return null;
            }
            break;
        case "vk":
        case "yandex":
            if (!track.musicSourceRecording) return null;
            break;
        default:
            return null;
    }

    track.duration =
        typeof track.duration === "number" &&
        Number.isFinite(track.duration) &&
        track.duration > 0
            ? track.duration
            : 0;
    return track;
}

/**
 * @openapi
 * /api/playback-state/continue:
 *   get:
 *     summary: Read a recent music snapshot from another device of the authenticated user
 *     tags: [Playback State]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Playback-Device-Id
 *         required: true
 *         schema: { type: string, minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' }
 *         description: Stable identifier of the receiving device, excluded from selection.
 *     responses:
 *       200:
 *         description: The newest usable snapshot updated within 24 hours, or null. The client starts playback only after an explicit action.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               nullable: true
 *               required: [state, updatedAt]
 *               properties:
 *                 updatedAt: { type: string, format: date-time }
 *                 state:
 *                   type: object
 *                   required: [playbackType, trackId, queue, currentIndex, currentTime, isShuffle, isPlaying]
 *                   properties:
 *                     playbackType: { type: string, enum: [track] }
 *                     trackId: { type: string }
 *                     queue:
 *                       type: array
 *                       maxItems: 100
 *                       items:
 *                         type: object
 *                         description: Portable playback-state track entry with its exact library, YouTube, VK or Yandex identity.
 *                     currentIndex: { type: integer, minimum: 0 }
 *                     currentTime: { type: number, minimum: 0, description: Captured position in seconds. }
 *                     isShuffle: { type: boolean }
 *                     isPlaying: { type: boolean, enum: [false] }
 *       400: { description: A valid receiving device identifier is required }
 *       401: { description: Not authenticated }
 */
router.get("/continue", playbackStateLimiter, requireAuth, async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const deviceId = req.header("X-Playback-Device-Id")?.trim();
    if (
        !deviceId ||
        !CONTINUE_DEVICE_ID.test(deviceId) ||
        NONDEVICE_IDS.includes(deviceId)
    ) {
        return sendRouteError(res, 400, "Invalid playback device identifier");
    }

    try {
        const snapshots = await prisma.playbackState.findMany({
            where: {
                userId: req.user!.id,
                deviceId: { notIn: [deviceId, ...NONDEVICE_IDS] },
                playbackType: "track",
                trackId: { not: null },
                updatedAt: { gte: new Date(Date.now() - CONTINUE_MAX_AGE_MS) },
            },
            orderBy: [{ updatedAt: "desc" }, { deviceId: "asc" }],
            take: 20,
            select: {
                trackId: true,
                queue: true,
                currentIndex: true,
                currentTime: true,
                isShuffle: true,
                updatedAt: true,
            },
        });

        for (const snapshot of snapshots) {
            if (!Array.isArray(snapshot.queue) || !snapshot.trackId) continue;
            const portable = snapshot.queue
                .slice(0, 100)
                .flatMap((item, index) => {
                    const track = portableContinueTrack(item);
                    return track ? [{ track, index }] : [];
                });

            const queuedCurrent = snapshot.queue[snapshot.currentIndex];
            let currentIndex: number;
            if (
                isQueueRecord(queuedCurrent) &&
                queuedCurrent.id === snapshot.trackId
            ) {
                currentIndex = portable.findIndex(
                    ({ index }) => index === snapshot.currentIndex,
                );
            } else {
                const candidates = portable.flatMap(({ track }, index) =>
                    track.id === snapshot.trackId ? [index] : [],
                );
                currentIndex = candidates.length === 1 ? candidates[0] : -1;
            }
            if (currentIndex < 0) continue;
            const duration = Number(portable[currentIndex].track.duration);
            const currentTime = Number.isFinite(snapshot.currentTime)
                ? Math.max(0, snapshot.currentTime)
                : 0;
            return res.json({
                state: {
                    playbackType: "track",
                    trackId: snapshot.trackId,
                    queue: portable.map(({ track }) => track),
                    currentIndex,
                    currentTime:
                        duration > 0
                            ? Math.min(currentTime, duration)
                            : currentTime,
                    isShuffle: snapshot.isShuffle,
                    isPlaying: false,
                },
                updatedAt: snapshot.updatedAt.toISOString(),
            });
        }
        return res.json(null);
    } catch (error) {
        return sendRouteFailure(
            res,
            logger,
            "read a playback resume snapshot",
            error,
        );
    }
});

/**
 * @openapi
 * /api/playback-state:
 *   get:
 *     summary: Get current playback state for the authenticated user
 *     tags: [Playback State]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Playback-Device-Id
 *         schema:
 *           type: string
 *         description: Device identifier (defaults to "legacy")
 *     responses:
 *       200:
 *         description: Current playback state or null if none exists
 *       401:
 *         description: Not authenticated
 */
// Get current playback state for the authenticated user
router.get("/", playbackStateLimiter, requireAuth, async (req, res) => {
    try {
        const userId = req.user!.id;
        const deviceId = getPlaybackDeviceId(req);

        const playbackState = await prisma.playbackState.findUnique({
            where: { userId_deviceId: { userId, deviceId } },
        });

        if (playbackState) {
            return res.json(playbackState);
        }

        // Backward compatibility for pre-device rows
        const legacyState = await prisma.playbackState.findUnique({
            where: { userId_deviceId: { userId, deviceId: "legacy" } },
        });

        if (!legacyState) {
            return res.json(null);
        }

        // Opportunistically migrate legacy state to this device without removing legacy.
        // Multiple active devices can copy once and then diverge independently.
        if (deviceId !== "legacy") {
            await upsertPlaybackStateWithAudiobookRetry({
                where: { userId_deviceId: { userId, deviceId } },
                update: {
                    playbackType: legacyState.playbackType,
                    trackId: legacyState.trackId,
                    audiobookId: legacyState.audiobookId,
                    podcastId: legacyState.podcastId,
                    queue: legacyState.queue ?? Prisma.DbNull,
                    currentIndex: legacyState.currentIndex,
                    isShuffle: legacyState.isShuffle,
                    isPlaying: legacyState.isPlaying,
                    currentTime: legacyState.currentTime,
                },
                create: {
                    userId,
                    deviceId,
                    playbackType: legacyState.playbackType,
                    trackId: legacyState.trackId,
                    audiobookId: legacyState.audiobookId,
                    podcastId: legacyState.podcastId,
                    queue: legacyState.queue ?? Prisma.DbNull,
                    currentIndex: legacyState.currentIndex,
                    isShuffle: legacyState.isShuffle,
                    isPlaying: legacyState.isPlaying,
                    currentTime: legacyState.currentTime,
                },
            });
        }

        res.json(legacyState);
    } catch (error) {
        logger.error("Get playback state error:", error);
        res.status(500).json({ error: "Failed to get playback state" });
    }
});

/**
 * @openapi
 * /api/playback-state:
 *   post:
 *     summary: Update current playback state for the authenticated user
 *     tags: [Playback State]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Playback-Device-Id
 *         schema:
 *           type: string
 *         description: Device identifier (defaults to "legacy")
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - playbackType
 *             properties:
 *               playbackType:
 *                 type: string
 *                 enum: [track, audiobook, podcast]
 *               trackId:
 *                 type: string
 *               audiobookId:
 *                 type: string
 *               podcastId:
 *                 type: string
 *               queue:
 *                 type: array
 *                 description: >-
 *                   Mixed-media queue items. Entries with itemType "episode"
 *                   are podcast episodes ({itemType, id, title, podcastTitle,
 *                   podcastId, episodeId, coverUrl, duration}); all other
 *                   entries are music tracks (itemType defaults to "track"
 *                   for legacy clients).
 *                 items:
 *                   type: object
 *                   properties:
 *                     itemType:
 *                       type: string
 *                       enum: [track, episode]
 *                     loudnessLufs:
 *                       type: number
 *                       minimum: -70
 *                       maximum: 0
 *                       description: Stored EBU R128 integrated loudness retained so client-side volume leveling survives a queue resume.
 *                     truePeakDb:
 *                       type: number
 *                       minimum: -70
 *                       maximum: 10
 *                       description: Stored true-peak measurement used to bound normalization boosts.
 *                     albumLoudnessLufs:
 *                       type: number
 *                       minimum: -70
 *                       maximum: 0
 *                       description: Album rollup for album-mode leveling, also mirrored on the nested album object.
 *                     albumTruePeakDb:
 *                       type: number
 *                       minimum: -70
 *                       maximum: 10
 *                       description: Album true-peak rollup for album-mode leveling.
 *                     recommendationGenerationId:
 *                       type: string
 *                       maxLength: 128
 *                       description: Track attribution; ownership is checked when recording engagement.
 *                     recommendationSessionId:
 *                       type: string
 *                       maxLength: 128
 *                     recommendationQueueMode:
 *                       type: string
 *                       enum: [finite]
 *                       description: Track belongs to a finite recommendation playlist rather than Wave.
 *                     musicSourceRecording:
 *                       type: object
 *                       description: Public exact VK/Yandex recording metadata for restoration. Retained only when queue id and provider identity agree; invalid records and unknown fields are discarded. Stream URLs and credentials are not persisted.
 *                       required: [provider, id, title, artists, duration, contentVersion, preview]
 *                       additionalProperties: false
 *                       properties:
 *                         provider:
 *                           type: string
 *                           enum: [vk, yandex]
 *                         id:
 *                           type: string
 *                           maxLength: 42
 *                           description: VK signed owner_track id or Yandex numeric track id, with each numeric component bounded to 20 digits.
 *                         title:
 *                           type: string
 *                           minLength: 1
 *                           maxLength: 200
 *                         artists:
 *                           type: array
 *                           minItems: 1
 *                           maxItems: 10
 *                           items:
 *                             type: string
 *                             minLength: 1
 *                             maxLength: 100
 *                         duration:
 *                           type: number
 *                           minimum: 0
 *                           exclusiveMinimum: true
 *                           maximum: 3600
 *                         contentVersion:
 *                           type: string
 *                           enum: [explicit, clean, unknown]
 *                         preview:
 *                           type: boolean
 *                           enum: [false]
 *                         isrc:
 *                           type: string
 *                           pattern: '^[A-Za-z]{2}[A-Za-z0-9]{3}[0-9]{7}$'
 *                     radioOrigin:
 *                       type: object
 *                       description: Original radio station identity, sanitized independently of the playing song. IDs are bounded to 128 characters and discovery artist names to 200. Unsupported origins and extra fields are discarded.
 *                       properties:
 *                         kind:
 *                           type: string
 *                           enum: [track, artist]
 *                         source:
 *                           type: string
 *                           enum: [youtube, library, discovery]
 *                         id:
 *                           type: string
 *                           maxLength: 128
 *                         name:
 *                           type: string
 *                           maxLength: 200
 *               currentIndex:
 *                 type: integer
 *               isShuffle:
 *                 type: boolean
 *               isPlaying:
 *                 type: boolean
 *               currentTime:
 *                 type: number
 *     responses:
 *       200:
 *         description: Playback state updated
 *       400:
 *         description: Invalid playbackType or missing required fields
 *       401:
 *         description: Not authenticated
 */
// Update current playback state for the authenticated user
router.post("/", playbackStateLimiter, requireAuth, async (req, res) => {
    try {
        const userId = req.user!.id;
        const deviceId = getPlaybackDeviceId(req);
        const {
            playbackType,
            trackId,
            audiobookId,
            podcastId,
            queue,
            currentIndex,
            isShuffle,
            isPlaying,
            currentTime,
        } = req.body;

        // Validate required field
        if (!playbackType) {
            return res.status(400).json({ error: "playbackType is required" });
        }

        // Validate playback type
        const validPlaybackTypes = ["track", "audiobook", "podcast"];
        if (!validPlaybackTypes.includes(playbackType)) {
            logger.warn(
                `[PlaybackState] Invalid playbackType: ${playbackType}`,
            );
            return res.status(400).json({ error: "Invalid playbackType" });
        }

        const hasExplicitQueue = Array.isArray(queue);
        const hasExplicitCurrentIndex = Number.isInteger(currentIndex);
        const hasExplicitCurrentTime =
            typeof currentTime === "number" && Number.isFinite(currentTime);
        const hasExplicitIsShuffle = typeof isShuffle === "boolean";
        const hasExplicitIsPlaying = typeof isPlaying === "boolean";
        const safeIsPlaying = hasExplicitIsPlaying ? isPlaying : false;
        const safeCurrentTime = hasExplicitCurrentTime
            ? Math.max(0, currentTime)
            : 0;

        // `undefined` means caller omitted queue and we should preserve persisted value.
        let safeQueue: any[] | null | undefined = undefined;
        if (hasExplicitQueue) {
            safeQueue = null;
            if (queue.length > 0) {
                // Only keep essential fields from each queue item to reduce JSON size.
                try {
                    safeQueue = queue
                        .slice(0, 100)
                        .filter((item: any) => item && item.id)
                        .map((item: any) => {
                            // Mixed-media queues: podcast episode entries are
                            // persisted in their own compact shape.
                            if (item.itemType === "episode") {
                                return sanitizeEpisodeQueueItem(item);
                            }
                            return sanitizeTrackQueueItem(item);
                        })
                        .filter(
                            (item: Record<string, unknown> | null) =>
                                item !== null,
                        );
                    if (safeQueue.length === 0) {
                        safeQueue = null;
                    }
                } catch (sanitizeError: any) {
                    logger.error(
                        "[PlaybackState] Queue sanitization failed:",
                        sanitizeError?.message,
                    );
                    safeQueue = null;
                }
            }
        }

        const safeCurrentIndexFromPayload = hasExplicitCurrentIndex
            ? Math.max(0, currentIndex)
            : 0;
        const safeCurrentIndex =
            safeQueue !== undefined
                ? Math.min(
                      safeCurrentIndexFromPayload,
                      safeQueue?.length ? safeQueue.length - 1 : 0,
                  )
                : safeCurrentIndexFromPayload;

        const updatePayload: Prisma.PlaybackStateUncheckedUpdateInput = {
            playbackType,
            trackId: trackId || null,
            audiobookId: audiobookId || null,
            podcastId: podcastId || null,
            ...(hasExplicitIsPlaying ? { isPlaying: safeIsPlaying } : {}),
        };
        if (safeQueue !== undefined) {
            updatePayload.queue =
                safeQueue === null ? Prisma.DbNull : safeQueue;
        }
        if (hasExplicitCurrentIndex || safeQueue !== undefined) {
            updatePayload.currentIndex = safeCurrentIndex;
        }
        if (hasExplicitIsShuffle) {
            updatePayload.isShuffle = isShuffle;
        }
        if (hasExplicitCurrentTime) {
            updatePayload.currentTime = safeCurrentTime;
        }

        const createPayload: Prisma.PlaybackStateUncheckedCreateInput = {
            userId,
            deviceId,
            playbackType,
            trackId: trackId || null,
            audiobookId: audiobookId || null,
            podcastId: podcastId || null,
            queue:
                safeQueue === undefined || safeQueue === null
                    ? Prisma.DbNull
                    : safeQueue,
            currentIndex:
                hasExplicitCurrentIndex || safeQueue !== undefined
                    ? safeCurrentIndex
                    : 0,
            isShuffle: hasExplicitIsShuffle ? isShuffle : false,
            isPlaying: safeIsPlaying,
            currentTime: hasExplicitCurrentTime ? safeCurrentTime : 0,
        };

        const playbackState = await upsertPlaybackStateWithAudiobookRetry({
            where: { userId_deviceId: { userId, deviceId } },
            update: updatePayload,
            create: createPayload,
        });
        publishSocialPresenceUpdate({
            userId,
            deviceId,
            reason: "playback-state",
            timestampMs: Date.now(),
        });

        res.json(playbackState);
    } catch (error: any) {
        logger.error(
            "[PlaybackState] Error saving state:",
            error?.message || error,
        );
        logger.error(
            "[PlaybackState] Full error:",
            JSON.stringify(error, Object.getOwnPropertyNames(error), 2),
        );
        if (error?.code) {
            logger.error("[PlaybackState] Error code:", error.code);
        }
        if (error?.meta) {
            logger.error("[PlaybackState] Prisma meta:", error.meta);
        }
        // Raw failure detail is available only in the server logs above.
        res.status(500).json({ error: "Failed to save playback state" });
    }
});

/**
 * @openapi
 * /api/playback-state:
 *   delete:
 *     summary: Clear playback state when the user stops playback
 *     tags: [Playback State]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Playback-Device-Id
 *         schema:
 *           type: string
 *         description: Device identifier (defaults to "legacy")
 *     responses:
 *       200:
 *         description: Playback state cleared
 *       401:
 *         description: Not authenticated
 */
// Clear playback state (when user stops playback completely)
router.delete("/", playbackStateLimiter, requireAuth, async (req, res) => {
    try {
        const userId = req.user!.id;
        const deviceId = getPlaybackDeviceId(req);

        // An explicit clear must also remove the shared "legacy" row;
        // otherwise the GET fallback re-migrates it onto this device and
        // the cleared queue resurrects on the next playback-state poll.
        await prisma.playbackState.deleteMany({
            where: { userId, deviceId: { in: [deviceId, "legacy"] } },
        });
        publishSocialPresenceUpdate({
            userId,
            deviceId,
            reason: "playback-state-cleared",
            timestampMs: Date.now(),
        });

        res.json({ success: true });
    } catch (error) {
        logger.error("Delete playback state error:", error);
        res.status(500).json({ error: "Failed to delete playback state" });
    }
});

export default router;
