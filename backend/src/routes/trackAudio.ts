import { Router, raw, type RequestHandler, type Response } from "express";
import { z } from "zod";
import {
    requireAdmin,
    requireAuth,
    requireAuthOrToken,
} from "../middleware/auth";
import { asyncHandler } from "../middleware/asyncHandler";
import {
    adminSurfaceLimiter,
    apiLimiter,
    sefonSearchLimiter,
    streamingLimiter,
    ytMusicSearchLimiter,
} from "../middleware/rateLimiter";
import {
    audioVersionIdSchema,
    canStreamTrackAudio,
    MAX_TRACK_AUDIO_DRAFT_BYTES,
    readPublishedTrackAudio,
    readTrackAudioVersions,
    setTrackAudioPublication,
    stageTrackAudio,
    TrackAudioError,
    trackAudioTargetSchema,
} from "../services/trackAudioVersions";
import { findTrackAudioCandidates } from "../services/trackAudioCandidates";
import { loadYouTubeDraftMp3 } from "../services/trackAudioYoutube";
import {
    loadSefonDraftMp3,
    searchSefonTrackAudioCandidates,
    sefonTrackPageSchema,
} from "../services/trackAudioSefon";
import { prisma } from "../utils/db";
import { sendRouteError } from "../utils/routeErrorResponse";
import { createStreamProxyRequestAbort } from "./streamProxyRequestAbort";
import { sendTrackAudioFile } from "./trackAudioFile";
import { playbackReportLabels } from "../services/playbackFeedback";

const router = Router();
const candidateQuery = z
    .object({
        title: z.string().trim().min(1).max(300),
        artist: z.string().trim().min(1).max(300),
        duration: z
            .string()
            .regex(/^\d+(?:\.\d+)?$/)
            .transform(Number)
            .pipe(z.number().positive().max(3_600)),
    })
    .strict();
const youtubeDraftInput = z
    .object({
        videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
        duration: z.number().positive().max(3_600),
        expectedDraftId: audioVersionIdSchema.nullable(),
    })
    .strict();
const sefonDraftInput = youtubeDraftInput.omit({ videoId: true }).extend({
    url: sefonTrackPageSchema,
});
const parseMp3 = raw({
    type: "audio/mpeg",
    limit: MAX_TRACK_AUDIO_DRAFT_BYTES,
});
const readMp3: RequestHandler = (req, res, next) => {
    if (!req.is("audio/mpeg"))
        return sendRouteError(res, 415, "Expected audio/mpeg");
    parseMp3(req, res, (error?: { status?: number }) => {
        if (error?.status === 413)
            return sendRouteError(res, 413, "Audio exceeds 16 MiB");
        return next(error);
    });
};

function reportVersionError(res: Response, error: unknown) {
    if (!(error instanceof TrackAudioError)) throw error;
    const status = {
        track_not_found: 404,
        invalid_audio: 422,
        audio_too_large: 422,
        duration_mismatch: 422,
        import_busy: 429,
        version_changed: 409,
        version_file_missing: 409,
        sefon_unavailable: 502,
        youtube_unavailable: 502,
    }[error.kind];
    return sendRouteError(res, status, error.kind);
}

router.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
});

const reportStatus = z.enum(["open", "resolved", "dismissed"]);
const reportId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);

/**
 * @openapi
 * /api/track-audio/reports:
 *   get:
 *     summary: Page through the shared audio moderation queue
 *     tags: [Streaming]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [open, resolved, dismissed] } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200: { description: Reports and optional next cursor }
 *       400: { description: Invalid filter }
 *       403: { description: Administrator required }
 */
router.get(
    "/reports",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const query = z
            .object({
                status: reportStatus.default("open"),
                cursor: reportId.optional(),
            })
            .safeParse(req.query);
        if (!query.success)
            return sendRouteError(res, 400, "Invalid report filter");
        const { status, cursor } = query.data;
        const rows = await prisma.playbackReport.findMany({
            where: { status },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: 26,
            select: {
                id: true,
                reason: true,
                trackId: true,
                artist: true,
                title: true,
                source: true,
                sourceId: true,
                sourceKind: true,
                position: true,
                duration: true,
                observedAt: true,
                user: { select: { username: true } },
            },
        });
        const items = rows
            .slice(0, 25)
            .map(({ source, sourceId, reason, ...row }) => {
                const target = trackAudioTargetSchema.safeParse({
                    source,
                    trackId: sourceId,
                });
                return {
                    ...row,
                    source,
                    reason:
                        playbackReportLabels[
                            reason as keyof typeof playbackReportLabels
                        ] ?? reason,
                    target: target.success ? target.data : null,
                };
            });
        return res.json({ items, next: rows.length > 25 ? rows[24].id : null });
    }),
);

/**
 * @openapi
 * /api/track-audio/reports/{id}:
 *   patch:
 *     summary: Resolve, dismiss or reopen a playback report
 *     tags: [Streaming]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [status], properties: { status: { type: string, enum: [open, resolved, dismissed] } } }
 *     responses:
 *       200: { description: Report status updated }
 *       400: { description: Invalid status or ID }
 *       403: { description: Administrator required }
 *       404: { description: Report not found }
 */
router.patch(
    "/reports/:id",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const id = reportId.safeParse(req.params.id);
        const body = z
            .object({ status: reportStatus })
            .strict()
            .safeParse(req.body);
        if (!id.success || !body.success)
            return sendRouteError(res, 400, "Invalid report update");
        const { count } = await prisma.playbackReport.updateMany({
            where: { id: id.data },
            data: body.data,
        });
        if (!count) return sendRouteError(res, 404, "Report not found");
        return res.json(body.data);
    }),
);

const playId = z.string().min(1).max(128);
const listenInput = z.strictObject({
    playId,
    publishedId: audioVersionIdSchema.nullable(),
});
const reportInput = candidateQuery.extend({
    playId,
    duration: z.number().positive().max(3600),
});

function ownedPlay(
    userId: string,
    id: string,
    target: z.infer<typeof trackAudioTargetSchema>,
) {
    const { source, trackId } = target;
    const identity =
        source === "library"
            ? { trackId }
            : source === "youtube"
              ? { trackYtMusic: { videoId: trackId } }
              : {
                    trackMusicSource: {
                        provider: source,
                        providerTrackId: trackId,
                    },
                };
    return prisma.play.findFirst({
        where: { id, userId, ...identity },
        select: { audioRevisionId: true },
    });
}

/**
 * @openapi
 * /api/track-audio/{source}/{trackId}/listen:
 *   post:
 *     summary: Attach the selected web stream to an owned Play once
 *     parameters:
 *       - { in: path, name: source, required: true, schema: { type: string } }
 *       - { in: path, name: trackId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: {type: object, required: [playId, publishedId], properties: {playId: {type: string}, publishedId: {type: string, nullable: true}}}
 *     responses:
 *       204: { description: Attached }
 *       409: { description: Version changed }
 */
router.post(
    "/:source/:trackId/listen",
    apiLimiter,
    requireAuth,
    asyncHandler(async (req, res) => {
        const target = trackAudioTargetSchema.safeParse(req.params);
        const input = listenInput.safeParse(req.body);
        if (!target.success || !input.success)
            return sendRouteError(res, 400, "Invalid listen");
        const userId = req.user!.id;
        const { playId: id, publishedId } = input.data;
        const play = await ownedPlay(userId, id, target.data);
        if (!play) return sendRouteError(res, 404, "Play not found");
        if (
            play.audioRevisionId ||
            (publishedId &&
                (await readTrackAudioVersions(target.data)).publishedId !==
                    publishedId)
        )
            return sendRouteError(res, 409, "Version changed");
        const key = { ...target.data, version: publishedId ?? "standard" };
        const revision = await prisma.trackAudioRevision.upsert({
            where: { source_trackId_version: key },
            create: key,
            update: {},
            select: { id: true },
        });
        const result = await prisma.play.updateMany({
            where: { id, userId, audioRevisionId: null },
            data: { audioRevisionId: revision.id },
        });
        if (!result.count) return sendRouteError(res, 409, "Version changed");
        return res.sendStatus(204);
    }),
);

/**
 * @openapi
 * /api/track-audio/{source}/{trackId}/report:
 *   post:
 *     summary: Report censorship on a previously attributed play
 *     parameters:
 *       - { in: path, name: source, required: true, schema: { type: string } }
 *       - { in: path, name: trackId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: {type: object, required: [playId, title, artist, duration], properties: {playId: {type: string}, title: {type: string}, artist: {type: string}, duration: {type: number}}}
 *     responses:
 *       204: { description: Report recorded once per listener and revision }
 */
router.post(
    "/:source/:trackId/report",
    apiLimiter,
    requireAuth,
    asyncHandler(async (req, res) => {
        const target = trackAudioTargetSchema.safeParse(req.params);
        const input = reportInput.safeParse(req.body);
        if (!target.success || !input.success)
            return sendRouteError(res, 400, "Invalid report");
        const userId = req.user!.id;
        const { playId, ...hints } = input.data;
        const play = await ownedPlay(userId, playId, target.data);
        if (!play?.audioRevisionId)
            return sendRouteError(res, 404, "Attributed play not found");
        const key = { revisionId: play.audioRevisionId, userId };
        await prisma.trackAudioReport.upsert({
            where: { revisionId_userId: key },
            create: { ...key, ...hints },
            update: {},
        });
        return res.sendStatus(204);
    }),
);

/**
 * @openapi
 * /api/track-audio/reviews:
 *   get:
 *     summary: List reported audio revisions and confirmed censored play count
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, minimum: 0 } }
 *     responses:
 *       200: { description: Administrative queue and aggregate count }
 */
router.get(
    "/reviews",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const page = z.coerce
            .number()
            .int()
            .min(0)
            .max(100000)
            .safeParse(req.query.page ?? 0);
        if (!page.success) return sendRouteError(res, 400, "Invalid page");
        const [confirmedPlays, rows] = await Promise.all([
            prisma.play.count({
                where: { audioRevision: { status: "CENSORED" } },
            }),
            prisma.trackAudioRevision.findMany({
                where: { reports: { some: {} } },
                orderBy: [{ status: "asc" }, { id: "desc" }],
                take: 26,
                skip: page.data * 25,
                select: {
                    id: true,
                    source: true,
                    trackId: true,
                    status: true,
                    version: true,
                    _count: { select: { reports: true, plays: true } },
                    reports: {
                        take: 1,
                        orderBy: { createdAt: "desc" },
                        select: { title: true, artist: true, duration: true },
                    },
                },
            }),
        ]);
        return res.json({
            confirmedPlays,
            hasNext: rows.length > 25,
            items: rows
                .slice(0, 25)
                .map(({ reports, _count, ...revision }) => ({
                    ...revision,
                    ...reports[0],
                    ..._count,
                })),
        });
    }),
);

/**
 * @openapi
 * /api/track-audio/reviews/{id}:
 *   patch:
 *     summary: Confirm or dismiss a censorship report without publishing audio
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: {type: object, required: [status], properties: {status: {type: string, enum: [CENSORED, DISMISSED]}}}
 *     responses:
 *       204: { description: Review saved }
 */
router.patch(
    "/reviews/:id",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const input = z
            .strictObject({ status: z.enum(["CENSORED", "DISMISSED"]) })
            .safeParse(req.body);
        if (!input.success) return sendRouteError(res, 400, "Invalid decision");
        const result = await prisma.trackAudioRevision.updateMany({
            where: { id: String(req.params.id), reports: { some: {} } },
            data: input.data,
        });
        if (!result.count) return sendRouteError(res, 404, "Review not found");
        return res.sendStatus(204);
    }),
);

/**
 * @openapi
 * /api/track-audio/{source}/{trackId}:
 *   parameters:
 *     - { in: path, name: source, required: true, schema: { type: string, enum: [library, youtube, vk, yandex] } }
 *     - { in: path, name: trackId, required: true, schema: { type: string } }
 *   get:
 *     summary: Read the published alternate audio ID of an exact track
 *     tags: [Streaming]
 *     responses:
 *       200: { description: Published version ID or null }
 *       400: { description: Invalid track identity }
 *       401: { description: Authentication required }
 */
router.get(
    "/:source/:trackId",
    apiLimiter,
    requireAuthOrToken,
    asyncHandler(async (req, res) => {
        const target = trackAudioTargetSchema.safeParse(req.params);
        if (!target.success)
            return sendRouteError(res, 400, "Invalid track identity");
        const publishedId = await readPublishedTrackAudio(target.data);
        return res.json({ publishedId });
    }),
);

/**
 * @openapi
 * /api/track-audio/{source}/{trackId}/manage:
 *   parameters:
 *     - { in: path, name: source, required: true, schema: { type: string, enum: [library, youtube, vk, yandex] } }
 *     - { in: path, name: trackId, required: true, schema: { type: string } }
 *   get:
 *     summary: Read alternate audio draft and publication state as an administrator
 *     tags: [Streaming]
 *     responses:
 *       200: { description: Draft and published version IDs }
 *       403: { description: Administrator required }
 */
router.get(
    "/:source/:trackId/manage",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const target = trackAudioTargetSchema.safeParse(req.params);
        if (!target.success)
            return sendRouteError(res, 400, "Invalid track identity");
        return res.json(await readTrackAudioVersions(target.data));
    }),
);

/**
 * @openapi
 * /api/track-audio/{source}/{trackId}/candidates:
 *   parameters:
 *     - { in: path, name: source, required: true, schema: { type: string, enum: [library, youtube, vk, yandex] } }
 *     - { in: path, name: trackId, required: true, schema: { type: string } }
 *     - { in: query, name: title, required: true, schema: { type: string, maxLength: 300 } }
 *     - { in: query, name: artist, required: true, schema: { type: string, maxLength: 300 } }
 *     - { in: query, name: duration, required: true, schema: { type: number, minimum: 0, exclusiveMinimum: true, maximum: 3600 } }
 *   get:
 *     summary: Find possible alternate recordings on YouTube for administrator audition
 *     tags: [Streaming]
 *     responses:
 *       200:
 *         description: Bounded ordered candidates and YouTube availability
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [candidates, unavailable]
 *               properties:
 *                 candidates:
 *                   type: array
 *                   maxItems: 8
 *                   items:
 *                     type: object
 *                     required: [source, trackId, title, artist, duration, hint, uploadDate]
 *                     properties:
 *                       source: { type: string, enum: [youtube] }
 *                       trackId: { type: string }
 *                       title: { type: string }
 *                       artist: { type: string }
 *                       duration: { type: number }
 *                       hint: { type: string, enum: [explicit, uncensored_title, unmarked] }
 *                       uploadDate: { type: string, format: date, nullable: true }
 *                 unavailable: { type: array, items: { type: string, enum: [youtube] } }
 *       400: { description: Invalid track identity or search metadata }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 *       429: { description: Administrator request limit reached }
 */
router.get(
    "/:source/:trackId/candidates",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    ytMusicSearchLimiter,
    asyncHandler(async (req, res) => {
        const target = trackAudioTargetSchema.safeParse(req.params);
        const search = candidateQuery.safeParse(req.query);
        if (!target.success || !search.success)
            return sendRouteError(res, 400, "Invalid track search");
        const lifetime = createStreamProxyRequestAbort(req, res);
        try {
            const result = await findTrackAudioCandidates(
                req.user!.id,
                { ...target.data, ...search.data },
                lifetime.signal,
            );
            if (!lifetime.wasClientAborted()) return res.json(result);
        } catch (error) {
            if (!lifetime.wasClientAborted()) throw error;
        } finally {
            lifetime.dispose();
        }
    }),
);

/**
 * @openapi
 * /api/track-audio/{source}/{trackId}/candidates/sefon:
 *   parameters:
 *     - { in: path, name: source, required: true, schema: { type: string, enum: [library, youtube, vk, yandex] } }
 *     - { in: path, name: trackId, required: true, schema: { type: string } }
 *     - { in: query, name: title, required: true, schema: { type: string, minLength: 1, maxLength: 300 } }
 *     - { in: query, name: artist, required: true, schema: { type: string, minLength: 1, maxLength: 300 } }
 *     - { in: query, name: duration, required: true, schema: { type: number, minimum: 0, exclusiveMinimum: true, maximum: 3600 } }
 *   get:
 *     summary: Find Sefon track pages for administrator audition
 *     tags: [Streaming]
 *     responses:
 *       200:
 *         description: Up to eight candidate pages from Sefon
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [candidates]
 *               properties:
 *                 candidates:
 *                   type: array
 *                   maxItems: 8
 *                   items:
 *                     type: object
 *                     required: [url, title, artist, duration]
 *                     properties:
 *                       url: { type: string, format: uri, maxLength: 512 }
 *                       title: { type: string, maxLength: 300 }
 *                       artist: { type: string, maxLength: 300 }
 *                       duration: { type: number, nullable: true, minimum: 0, exclusiveMinimum: true, maximum: 3600 }
 *       400: { description: Invalid track identity or search metadata }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 *       429: { description: Search capacity or request limit reached }
 *       502: { description: Sefon search unavailable }
 *       504: { description: Search deadline elapsed }
 */
router.get(
    "/:source/:trackId/candidates/sefon",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    sefonSearchLimiter,
    asyncHandler(async (req, res) => {
        const target = trackAudioTargetSchema.safeParse(req.params);
        const search = candidateQuery.safeParse(req.query);
        if (!target.success || !search.success)
            return sendRouteError(res, 400, "Invalid track search");
        const lifetime = createStreamProxyRequestAbort(req, res);
        const deadline = AbortSignal.timeout(8_000);
        const signal = AbortSignal.any([lifetime.signal, deadline]);
        try {
            const candidates = await searchSefonTrackAudioCandidates(
                search.data,
                signal,
            );
            if (!lifetime.wasClientAborted()) return res.json({ candidates });
        } catch (error) {
            if (lifetime.wasClientAborted()) return;
            if (deadline.aborted)
                return sendRouteError(res, 504, "sefon_search_timeout");
            return reportVersionError(res, error);
        } finally {
            lifetime.dispose();
        }
    }),
);

/**
 * @openapi
 * /api/track-audio/{source}/{trackId}/draft:
 *   parameters:
 *     - { in: path, name: source, required: true, schema: { type: string, enum: [library, youtube, vk, yandex] } }
 *     - { in: path, name: trackId, required: true, schema: { type: string } }
 *   put:
 *     summary: Upload an MP3 draft as an administrator
 *     tags: [Streaming]
 *     requestBody:
 *       required: true
 *       content:
 *         audio/mpeg:
 *           schema: { type: string, format: binary }
 *     responses:
 *       201: { description: Draft staged }
 *       403: { description: Administrator required }
 *       404: { description: Track not found }
 *       413: { description: File exceeds 16 MiB }
 *       415: { description: Unsupported media type }
 *       422: { description: Invalid MP3 }
 */
router.put(
    "/:source/:trackId/draft",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    readMp3,
    asyncHandler(async (req, res) => {
        const target = trackAudioTargetSchema.safeParse(req.params);
        if (!target.success)
            return sendRouteError(res, 400, "Invalid track identity");
        if (!Buffer.isBuffer(req.body) || !req.body.length)
            return sendRouteError(res, 422, "invalid_audio");
        const lifetime = createStreamProxyRequestAbort(req, res);
        try {
            const versions = await stageTrackAudio(
                target.data,
                req.body,
                AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]),
            );
            if (!lifetime.wasClientAborted())
                return res.status(201).json(versions);
        } catch (error) {
            if (!lifetime.wasClientAborted())
                return reportVersionError(res, error);
        } finally {
            lifetime.dispose();
        }
    }),
);

/**
 * @openapi
 * /api/track-audio/{source}/{trackId}/draft/youtube:
 *   parameters:
 *     - { in: path, name: source, required: true, schema: { type: string, enum: [library, youtube, vk, yandex] } }
 *     - { in: path, name: trackId, required: true, schema: { type: string } }
 *   post:
 *     summary: Stage a YouTube recording as a private MP3 draft
 *     tags: [Streaming]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [videoId, duration, expectedDraftId]
 *             properties:
 *               videoId: { type: string, minLength: 11, maxLength: 11 }
 *               duration: { type: number, minimum: 0, exclusiveMinimum: true, maximum: 3600 }
 *               expectedDraftId: { type: string, format: uuid, nullable: true }
 *     responses:
 *       201: { description: Private draft staged for preview }
 *       400: { description: Invalid target or candidate }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 *       404: { description: Track not found }
 *       409: { description: Draft changed during import }
 *       422: { description: Audio format, size or duration could not be accepted }
 *       429: { description: Import capacity reached }
 *       502: { description: YouTube audio was unavailable }
 *       504: { description: Import deadline elapsed }
 */
router.post(
    "/:source/:trackId/draft/youtube",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const target = trackAudioTargetSchema.safeParse(req.params);
        const input = youtubeDraftInput.safeParse(req.body);
        if (!target.success || !input.success)
            return sendRouteError(
                res,
                400,
                "Invalid target or YouTube candidate",
            );
        const { videoId, duration, expectedDraftId } = input.data;
        const lifetime = createStreamProxyRequestAbort(req, res);
        const deadline = AbortSignal.timeout(80_000);
        const signal = AbortSignal.any([lifetime.signal, deadline]);
        try {
            const versions = await stageTrackAudio(
                target.data,
                () => loadYouTubeDraftMp3(videoId, signal),
                signal,
                { duration, draftId: expectedDraftId },
            );
            if (!lifetime.wasClientAborted())
                return res.status(201).json(versions);
        } catch (error) {
            if (lifetime.wasClientAborted()) return;
            if (deadline.aborted)
                return sendRouteError(res, 504, "youtube_import_timeout");
            return reportVersionError(res, error);
        } finally {
            lifetime.dispose();
        }
    }),
);

/**
 * @openapi
 * /api/track-audio/{source}/{trackId}/draft/sefon:
 *   parameters:
 *     - { in: path, name: source, required: true, schema: { type: string, enum: [library, youtube, vk, yandex] } }
 *     - { in: path, name: trackId, required: true, schema: { type: string } }
 *   post:
 *     summary: Stage a private audio draft from a Sefon track page
 *     tags: [Streaming]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [url, duration, expectedDraftId]
 *             properties:
 *               url: { type: string, maxLength: 512, description: HTTPS track page at sefon.pro/mp3/ }
 *               duration: { type: number, minimum: 0, exclusiveMinimum: true, maximum: 3600 }
 *               expectedDraftId: { type: string, format: uuid, nullable: true }
 *     responses:
 *       201: { description: Private draft staged for preview }
 *       400: { description: Invalid track or Sefon track page }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 *       404: { description: Track not found }
 *       409: { description: Draft changed during import }
 *       422: { description: Unsupported audio format, size or duration }
 *       429: { description: Import capacity reached }
 *       502: { description: Sefon audio unavailable }
 *       504: { description: Import deadline elapsed }
 */
router.post(
    "/:source/:trackId/draft/sefon",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const target = trackAudioTargetSchema.safeParse(req.params);
        const input = sefonDraftInput.safeParse(req.body);
        if (!target.success || !input.success)
            return sendRouteError(
                res,
                400,
                "Invalid track or Sefon track page",
            );
        const { url, duration, expectedDraftId } = input.data;
        const lifetime = createStreamProxyRequestAbort(req, res);
        const deadline = AbortSignal.timeout(30_000);
        const signal = AbortSignal.any([lifetime.signal, deadline]);
        try {
            const versions = await stageTrackAudio(
                target.data,
                () => loadSefonDraftMp3(url, signal),
                signal,
                { duration, draftId: expectedDraftId },
            );
            if (!lifetime.wasClientAborted())
                return res.status(201).json(versions);
        } catch (error) {
            if (lifetime.wasClientAborted()) return;
            if (deadline.aborted)
                return sendRouteError(res, 504, "sefon_import_timeout");
            return reportVersionError(res, error);
        } finally {
            lifetime.dispose();
        }
    }),
);

/**
 * @openapi
 * /api/track-audio/{source}/{trackId}/publish:
 *   parameters:
 *     - { in: path, name: source, required: true, schema: { type: string, enum: [library, youtube, vk, yandex] } }
 *     - { in: path, name: trackId, required: true, schema: { type: string } }
 *   post:
 *     summary: Publish the specified staged audio version as an administrator
 *     tags: [Streaming]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [versionId]
 *             properties:
 *               versionId: { type: string, format: uuid }
 *     responses:
 *       200: { description: Version published }
 *       403: { description: Administrator required }
 *       409: { description: Draft was replaced or its audio file is missing }
 */
router.post(
    "/:source/:trackId/publish",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const target = trackAudioTargetSchema.safeParse(req.params);
        const body = z
            .object({ versionId: audioVersionIdSchema })
            .safeParse(req.body);
        if (!target.success || !body.success)
            return sendRouteError(res, 400, "Invalid track or version");
        try {
            return res.json(
                await setTrackAudioPublication(
                    target.data,
                    body.data.versionId,
                    true,
                ),
            );
        } catch (error) {
            return reportVersionError(res, error);
        }
    }),
);

/**
 * @openapi
 * /api/track-audio/{source}/{trackId}/published/{versionId}:
 *   parameters:
 *     - { in: path, name: source, required: true, schema: { type: string, enum: [library, youtube, vk, yandex] } }
 *     - { in: path, name: trackId, required: true, schema: { type: string } }
 *     - { in: path, name: versionId, required: true, schema: { type: string, format: uuid } }
 *   delete:
 *     summary: Withdraw the specified published version as an administrator
 *     tags: [Streaming]
 *     responses:
 *       200: { description: Version withdrawn }
 *       403: { description: Administrator required }
 *       409: { description: Publication was replaced }
 */
router.delete(
    "/:source/:trackId/published/:versionId",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const { versionId, ...params } = req.params;
        const target = trackAudioTargetSchema.safeParse(params);
        const id = audioVersionIdSchema.safeParse(versionId);
        if (!target.success || !id.success)
            return sendRouteError(res, 400, "Invalid track or version");
        try {
            return res.json(
                await setTrackAudioPublication(target.data, id.data, false),
            );
        } catch (error) {
            return reportVersionError(res, error);
        }
    }),
);

/**
 * @openapi
 * /api/track-audio/versions/{versionId}/stream:
 *   parameters:
 *     - { in: path, name: versionId, required: true, schema: { type: string, format: uuid } }
 *   get:
 *     summary: Stream the published version or preview a draft as an administrator
 *     tags: [Streaming]
 *     responses:
 *       200: { description: MP3 audio }
 *       206: { description: Byte range }
 *       404: { description: Unknown or unpublished version }
 *       416: { description: Invalid byte range }
 *   head:
 *     summary: Inspect the headers of an authorized audio version
 *     tags: [Streaming]
 *     responses:
 *       200: { description: Representation headers }
 *       404: { description: Unknown or unpublished version }
 */
router.get(
    "/versions/:versionId/stream",
    streamingLimiter,
    requireAuthOrToken,
    asyncHandler(async (req, res, next) => {
        const id = audioVersionIdSchema.safeParse(req.params.versionId);
        if (
            !id.success ||
            !(await canStreamTrackAudio(id.data, req.user?.role === "admin"))
        ) {
            return sendRouteError(res, 404, "Audio version not found");
        }
        sendTrackAudioFile(res, id.data, next);
    }),
);

export default router;
