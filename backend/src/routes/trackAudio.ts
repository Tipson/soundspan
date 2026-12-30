import {
    Router,
    raw,
    type Request,
    type RequestHandler,
    type Response,
} from "express";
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
import { playbackReportLabels } from "../services/playbackFeedback";
import {
    importTrackAudioAnalysis,
    trackAudioAnalysisInput,
} from "../services/trackAudioAnalyses";
import {
    readTrackAudioAnalysisLyrics,
    readTrackAudioAnalysisPreview,
} from "../services/trackAudioAnalysisMedia";
import {
    listTrackAudioReviews,
    saveTrackAudioAnalysisDecision,
    trackAudioAnalysisDecisionInput,
    trackAudioReviewQuery,
} from "../services/trackAudioReviews";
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
import { parseRangeHeader } from "../utils/rangeParser";
import { sendRouteError } from "../utils/routeErrorResponse";
import { trackAudioAnalysisPlayedHandler } from "../services/trackAudioAnalysisPlayGate";
import { createStreamProxyRequestAbort } from "./streamProxyRequestAbort";
import trackAudioArchiveRouter from "./trackAudioArchive";
import { sendTrackAudioFile } from "./trackAudioFile";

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
router.use(trackAudioArchiveRouter);

const reportStatus = z.enum(["open", "resolved", "dismissed"]);
const reportId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);

/**
 * @openapi
 * /api/track-audio/reports:
 *   get:
 *     summary: Page through the shared playback report moderation queue
 *     tags: [Streaming]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [open, resolved, dismissed], default: open } }
 *       - { in: query, name: cursor, schema: { type: string, pattern: '^[a-zA-Z0-9_-]{1,128}$' } }
 *     responses:
 *       200: { description: Up to 25 reports and the next cursor (null on the last page) }
 *       400: { description: Invalid report filter }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 *       429: { description: Administrator request limit reached }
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
 *       - { in: path, name: id, required: true, schema: { type: string, pattern: '^[a-zA-Z0-9_-]{1,128}$' } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, additionalProperties: false, required: [status], properties: { status: { type: string, enum: [open, resolved, dismissed] } } }
 *     responses:
 *       200: { description: Report status updated }
 *       400: { description: Invalid report update }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 *       404: { description: Report not found }
 *       429: { description: Administrator request limit reached }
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

/**
 * @openapi
 * /api/track-audio/analyses/played:
 *   post:
 *     summary: Count saved plays for a batch of exact catalogue recordings
 *     description: Administrator only. This gate does not fetch audio or claim that a play used any particular byte snapshot.
 *     tags: [Streaming]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: false
 *             required: [targets]
 *             properties:
 *               targets:
 *                 type: array
 *                 maxItems: 80
 *                 items:
 *                   type: object
 *                   additionalProperties: false
 *                   required: [source, trackId]
 *                   properties:
 *                     source: {type: string, enum: [library, youtube, vk, yandex]}
 *                     trackId: {type: string, minLength: 1, maxLength: 256, description: Exact identifier for the selected source}
 *     responses:
 *       200:
 *         description: Known catalogue recordings with one or more saved plays
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [played]
 *               properties:
 *                 played:
 *                   type: array
 *                   items:
 *                     type: object
 *                     required: [source, trackId, playCount]
 *                     properties:
 *                       source: {type: string}
 *                       trackId: {type: string}
 *                       playCount: {type: integer, minimum: 1}
 *       400: {description: Invalid targets}
 *       401: {description: Authentication required}
 *       403: {description: Administrator required}
 *       429: {description: Rate limit exceeded}
 */
router.post(
    "/analyses/played",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    trackAudioAnalysisPlayedHandler,
);

const playId = z.string().min(1).max(128);
const analysisId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const previewSide = z.enum(["current", "reference"]);
const SINGLE_BYTE_RANGE = /^bytes=(?:\d+-\d*|-\d+)$/;
const MAX_ACTIVE_ANALYSIS_PREVIEWS = 2;
let activeAnalysisPreviews = 0;

function withAnalysisPreview(
    handler: (req: Request, res: Response) => Promise<unknown>,
) {
    return asyncHandler(async (req, res) => {
        if (activeAnalysisPreviews >= MAX_ACTIVE_ANALYSIS_PREVIEWS)
            return sendRouteError(res, 429, "analysis_preview_busy");
        activeAnalysisPreviews++;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            activeAnalysisPreviews--;
        };
        try {
            return await handler(req, res);
        } finally {
            // A slow client may still hold the byte buffer after res.end().
            if (res.destroyed || res.writableFinished || !res.headersSent) {
                release();
            } else {
                res.once("finish", release);
                res.once("close", release);
            }
        }
    });
}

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
 * /api/track-audio/analyses:
 *   post:
 *     summary: Import an offline snapshot comparison without changing review or publication state
 *     description: For uncertain or different recordings, priority must be null and events must be empty.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: false
 *             required: [source, trackId, referenceTrackId, sourceVersion, analyzerVersion, currentSha256, referenceSha256, match, priority, probability, events]
 *             properties:
 *               source: { type: string, enum: [library, youtube, vk, yandex] }
 *               trackId: { type: string, maxLength: 256, description: Exact existing catalog target in the source namespace }
 *               referenceTrackId: { type: string, maxLength: 256, description: Exact local reference track ID }
 *               candidateLibraryTrackId: { type: string, maxLength: 256, nullable: true, description: Optional explicit existing local candidate ID for provider evidence only }
 *               sourceVersion: { type: string, minLength: 1, maxLength: 96, description: Opaque snapshot version (not an audio revision ID) }
 *               analyzerVersion: { type: string, minLength: 1, maxLength: 96 }
 *               currentSha256: { type: string, pattern: '^[a-fA-F0-9]{64}$' }
 *               referenceSha256: { type: string, pattern: '^[a-fA-F0-9]{64}$' }
 *               match: { type: string, enum: [same_recording, uncertain, different_recording] }
 *               priority: { type: integer, nullable: true, minimum: 0, maximum: 100 }
 *               probability: { type: number, nullable: true, description: Must be null without calibration }
 *               events:
 *                 type: array
 *                 maxItems: 250
 *                 items:
 *                   type: object
 *                   additionalProperties: false
 *                   required: [startMs, endMs, referenceStartMs, referenceEndMs, kind]
 *                   properties:
 *                     startMs: { type: integer, minimum: 0, maximum: 3600000 }
 *                     endMs: { type: integer, minimum: 0, maximum: 3600000 }
 *                     referenceStartMs: { type: integer, minimum: 0, maximum: 3600000 }
 *                     referenceEndMs: { type: integer, minimum: 0, maximum: 3600000 }
 *                     kind: { type: string, enum: [tone, silence, other] }
 *     responses:
 *       200: { description: Imported or exact replay, returns the evidence ID }
 *       400: { description: Invalid analysis }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 *       404: { description: Target, reference or requested local candidate is not known to the server }
 *       409: { description: Same input snapshots and versions already have a different result }
 */
router.post(
    "/analyses",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const analysis = trackAudioAnalysisInput.safeParse(req.body);
        if (!analysis.success)
            return sendRouteError(res, 400, "Invalid analysis");
        const result = await importTrackAudioAnalysis(analysis.data);
        if (result.error) {
            return sendRouteError(
                res,
                result.error === "track_not_found" ? 404 : 409,
                result.error,
            );
        }
        return res.json({ id: result.id });
    }),
);

/**
 * @openapi
 * /api/track-audio/analyses/{id}/review:
 *   patch:
 *     summary: Decide on the exact imported comparison independently of reports and publications
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: false
 *             required: [decision]
 *             properties:
 *               decision: { type: string, enum: [confirmed, dismissed, uncertain, null], nullable: true, description: Null resets the decision to pending }
 *     responses:
 *       200: { description: Exact analysis ID, decision and date (including date of reset) }
 *       400: { description: Invalid analysis ID or decision }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 *       404: { description: Analysis does not exist }
 */
router.patch(
    "/analyses/:id/review",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const id = analysisId.safeParse(req.params.id);
        const input = trackAudioAnalysisDecisionInput.safeParse(req.body);
        if (!id.success || !input.success)
            return sendRouteError(res, 400, "Invalid analysis decision");
        const result = await saveTrackAudioAnalysisDecision(
            id.data,
            input.data.decision,
        );
        if (!result) return sendRouteError(res, 404, "Analysis not found");
        return res.json(result);
    }),
);

/**
 * @openapi
 * /api/track-audio/analyses/{id}/audio/{side}:
 *   parameters:
 *     - { in: path, name: id, required: true, schema: { type: string } }
 *     - { in: path, name: side, required: true, schema: { type: string, enum: [current, reference] } }
 *   get:
 *     summary: Audition one exact local snapshot after verifying its recorded byte hash
 *     parameters:
 *       - { in: header, name: Range, schema: { type: string }, description: Optional single byte range }
 *     responses:
 *       200: { description: Exact snapshot bytes }
 *       206: { description: Requested bytes from the verified snapshot }
 *       400: { description: Invalid analysis ID or side }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 *       404: { description: No local snapshot at the exact binding }
 *       409: { description: Local file no longer matches or cannot be previewed safely }
 *       416: { description: Invalid or unsatisfiable byte range }
 *       429: { description: Preview capacity reached }
 *   head:
 *     summary: Inspect headers of the same hash-verified local snapshot without receiving its bytes
 *     responses:
 *       200: { description: Verified representation headers }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 *       404: { description: No local snapshot at the exact binding }
 *       409: { description: Local file no longer matches or cannot be previewed safely }
 */
router.get(
    "/analyses/:id/audio/:side",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    withAnalysisPreview(async (req, res) => {
        const id = analysisId.safeParse(req.params.id);
        const side = previewSide.safeParse(req.params.side);
        if (!id.success || !side.success)
            return sendRouteError(res, 400, "Invalid analysis audio");
        const result = await readTrackAudioAnalysisPreview(id.data, side.data);
        if (res.destroyed) return;
        if ("error" in result)
            return sendRouteError(res, result.status, result.error);
        const { bytes, contentType } = result;
        const header = req.get("Range");
        let body = bytes;
        res.set("Accept-Ranges", "bytes");
        // Range applies only to GET. This no-store representation provides no
        // validator, so an If-Range request gets the full verified snapshot.
        if (
            req.method === "GET" &&
            header !== undefined &&
            !req.get("If-Range")
        ) {
            const range =
                SINGLE_BYTE_RANGE.test(header) &&
                parseRangeHeader(header, bytes.length);
            if (!range || !range.ok) {
                res.set("Content-Range", `bytes */${bytes.length}`);
                return sendRouteError(res, 416, "Invalid byte range");
            }
            const { start, end } = range;
            res.status(206).set(
                "Content-Range",
                `bytes ${start}-${end}/${bytes.length}`,
            );
            body = bytes.subarray(start, end + 1);
        }
        res.set({
            "Content-Type": contentType,
            "Content-Length": String(body.length),
            "X-Content-Type-Options": "nosniff",
        });
        return res.end(req.method === "HEAD" ? undefined : body);
    }),
);

/**
 * @openapi
 * /api/track-audio/analyses/{id}/lyrics:
 *   get:
 *     summary: Read existing local lyrics for the verified reference snapshot only
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Local text if available; otherwise both fields are null
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [plainLyrics, syncedLyrics]
 *               properties:
 *                 plainLyrics: { type: string, nullable: true }
 *                 syncedLyrics: { type: string, nullable: true }
 *       400: { description: Invalid analysis ID }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 *       404: { description: Analysis does not exist }
 *       429: { description: Preview capacity reached }
 */
router.get(
    "/analyses/:id/lyrics",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    withAnalysisPreview(async (req, res) => {
        const id = analysisId.safeParse(req.params.id);
        if (!id.success) return sendRouteError(res, 400, "Invalid analysis ID");
        const result = await readTrackAudioAnalysisLyrics(id.data);
        if (res.destroyed) return;
        if ("error" in result)
            return sendRouteError(res, result.status, "Analysis not found");
        return res.json(result);
    }),
);

/**
 * @openapi
 * /api/track-audio/reviews:
 *   get:
 *     summary: List reported revisions and imported snapshot evidence, plus the confirmed censored play count
 *     description: Evidence is not linked to the bytes played. Its decision, decisionAt and candidateLibraryTrackId are nullable. Replacement means an admin publication exists, not a draft. The confirmed total is independent of filters and analysis decisions.
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, minimum: 0, maximum: 100000 } }
 *       - { in: query, name: q, schema: { type: string, maxLength: 300 } }
 *       - { in: query, name: minPlays, schema: { type: integer, minimum: 0, maximum: 2147483647 } }
 *       - { in: query, name: minPriority, schema: { type: integer, minimum: 0, maximum: 100 } }
 *       - { in: query, name: unreplaced, schema: { type: boolean } }
 *     responses:
 *       200: { description: Administrative queue (up to 25 rows) and aggregate count }
 *       400: { description: Invalid filters }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 */
router.get(
    "/reviews",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const query = trackAudioReviewQuery.safeParse(req.query);
        if (!query.success)
            return sendRouteError(res, 400, "Invalid review filters");
        return res.json(await listTrackAudioReviews(query.data));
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
        const id = String(req.params.id);
        if (id.startsWith("analysis:"))
            return sendRouteError(res, 404, "Review not found");
        const result = await prisma.trackAudioRevision.updateMany({
            where: { id, reports: { some: {} } },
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
 *     summary: Stream the published version or preview a draft or archive as an administrator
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
