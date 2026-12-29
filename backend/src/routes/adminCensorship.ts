import { Router, type ErrorRequestHandler, type Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../middleware/asyncHandler";
import {
    requireAdmin,
    requireAuth,
    requireInteractiveSession,
} from "../middleware/auth";
import type {
    AdminCensorshipCatalog,
    AdminCensorshipPreview,
    AdminCensorshipScans,
} from "../services/censorshipAdmin/contracts";
import {
    CensorshipAdminError,
    censorshipAdminErrors,
} from "../services/censorshipAdmin/errors";
import {
    comparisonSchema,
    exactId,
    listSchema,
    previewSchema,
    requestKeySchema,
    reviewSchema,
    scanInputSchema,
} from "../services/censorshipAdmin/schemas";
import { logger } from "../utils/logger";
import {
    sendInternalRouteError,
    sendRouteError,
} from "../utils/routeErrorResponse";

const log = logger.child("AdminCensorship");
const maxPreviewBytes = 2 * 1024 * 1024;
const scanParams = z.strictObject({ scanId: exactId });
const trackParams = z.strictObject({ trackId: exactId });
const eventParams = z.strictObject({ runId: exactId, eventId: exactId });
const trackQuery = z.strictObject({ runId: exactId.optional() });
const emptyQuery = z.strictObject({});

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
    const parsed = schema.safeParse(input);
    if (!parsed.success) throw new CensorshipAdminError("INVALID_QUERY");
    return parsed.data;
}

function requireItem<T>(item: T | null): T {
    if (item === null) throw new CensorshipAdminError("NOT_FOUND");
    return item;
}

const handleError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
    if (res.headersSent) return next(error);
    const code =
        error != null && typeof error === "object" && "code" in error
            ? error.code
            : null;
    if (
        typeof code === "string" &&
        Object.hasOwn(censorshipAdminErrors, code)
    ) {
        const [status, message] =
            censorshipAdminErrors[code as keyof typeof censorshipAdminErrors];
        if (status === 429) {
            const delay =
                error instanceof CensorshipAdminError
                    ? error.retryAfterSeconds
                    : undefined;
            res.set("Retry-After", String(Math.max(1, Math.ceil(delay ?? 1))));
        }
        return sendRouteError(res, status, message, { code });
    }
    // Exceptions may contain internal paths or evidence. Never echo them or log the payload.
    log.error("Unhandled censorship route failure");
    return sendInternalRouteError(res, "Censorship request failed");
};

/** Creates the feature-gated admin surface; the caller owns the top-level mount. */
export function createAdminCensorshipRouter({
    enabled,
    scans,
    catalog,
    preview,
}: {
    enabled: boolean;
    scans: AdminCensorshipScans;
    catalog: AdminCensorshipCatalog;
    preview?: AdminCensorshipPreview;
}): Router {
    const router = Router();
    router.use((_req, res, next) => {
        res.set("Cache-Control", "private, no-store");
        if (!enabled)
            return sendRouteError(res, 404, "Censorship resource not found", {
                code: "NOT_FOUND",
            });
        next();
    });
    router.use(requireAuth, requireAdmin);

    /**
     * @openapi
     * /api/admin/censorship/scans:
     *   post:
     *     summary: Schedule an idempotent local track or library censorship scan
     *     security: [{ bearerAuth: [] }]
     *     parameters:
     *       - { in: header, name: Idempotency-Key, required: true, schema: { type: string, format: uuid } }
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             oneOf:
     *               - type: object
     *                 additionalProperties: false
     *                 required: [scope, trackIds, mode]
     *                 properties:
     *                   scope: { type: string, enum: [ids] }
     *                   trackIds: { type: array, minItems: 1, maxItems: 100, uniqueItems: true, items: { type: string, pattern: '^[A-Za-z0-9_-]{1,256}$' } }
     *                   mode: { type: string, enum: [if_changed, force] }
     *               - type: object
     *                 additionalProperties: false
     *                 required: [scope, mode]
     *                 properties:
     *                   scope: { type: string, enum: [library] }
     *                   mode: { type: string, enum: [if_changed, force] }
     *     responses:
     *       202: { description: Scan ID and state }
     *       409: { description: Active library scan or idempotency conflict }
     *       429:
     *         description: Request limit exceeded
     *         headers:
     *           Retry-After: { schema: { type: integer, minimum: 1 } }
     */
    router.post(
        "/scans",
        requireInteractiveSession,
        asyncHandler(async (req, res) => {
            parse(emptyQuery, req.query);
            const requestKey = parse(
                requestKeySchema,
                req.get("Idempotency-Key"),
            );
            const parsed = scanInputSchema.safeParse(req.body);
            if (!parsed.success) {
                if (
                    parsed.error.issues.every(
                        (issue) =>
                            issue.code === "too_big" &&
                            issue.path[0] === "trackIds",
                    )
                ) {
                    throw new CensorshipAdminError("RATE_LIMITED", 1);
                }
                throw new CensorshipAdminError("INVALID_QUERY");
            }
            const { scanId, state } = await scans.createScan({
                ...parsed.data,
                actorUserId: req.user!.id,
                requestKey,
            });
            res.status(202).json({ scanId, state });
        }),
    );

    /**
     * @openapi
     * /api/admin/censorship/scans/{scanId}:
     *   get:
     *     summary: Read scan progress
     *     parameters:
     *       - { in: path, name: scanId, required: true, schema: { type: string } }
     *     responses:
     *       200: { description: Scan state, timestamps, and work counts }
     *       404: { description: Scan not found or detector disabled }
     *   delete:
     *     summary: Cancel active work belonging only to this scan
     *     security: [{ bearerAuth: [] }]
     *     parameters:
     *       - { in: path, name: scanId, required: true, schema: { type: string } }
     *     responses:
     *       202: { description: Scan ID and state }
     *       404: { description: Scan not found or detector disabled }
     */
    router.get(
        "/scans/:scanId",
        asyncHandler(async (req, res) => {
            parse(emptyQuery, req.query);
            const {
                state,
                scope,
                discoveryComplete,
                counts,
                createdAt,
                finishedAt,
            } = requireItem(
                await scans.getScan(parse(scanParams, req.params).scanId),
            );
            const { discovered, queued, running, completed, failed, skipped } =
                counts;
            res.json({
                state,
                scope,
                discoveryComplete,
                counts: {
                    discovered,
                    queued,
                    running,
                    completed,
                    failed,
                    skipped,
                },
                createdAt,
                finishedAt,
            });
        }),
    );
    router.delete(
        "/scans/:scanId",
        requireInteractiveSession,
        asyncHandler(async (req, res) => {
            parse(emptyQuery, req.query);
            if (req.body !== undefined) parse(emptyQuery, req.body);
            const { scanId, state } = requireItem(
                await scans.cancelScan(parse(scanParams, req.params).scanId),
            );
            res.status(202).json({ scanId, state });
        }),
    );

    /**
     * @openapi
     * /api/admin/censorship/tracks:
     *   get:
     *     summary: List local detector tracks with optional filters and keyset cursor
     *     parameters:
     *       - { in: query, name: q, schema: { type: string, maxLength: 100 } }
     *       - { in: query, name: jobState, schema: { type: string, enum: [QUEUED, RUNNING, RETRY_WAIT, COMPLETED, FAILED, SUPERSEDED, CANCELLED] } }
     *       - { in: query, name: decision, schema: { type: string, enum: [SUSPECTED, NO_FINDINGS, INSUFFICIENT] } }
     *       - { in: query, name: reviewState, schema: { type: string, enum: [UNREVIEWED, REVIEWED] } }
     *       - { in: query, name: kind, schema: { type: string, enum: [BLEEP, MUTE_MIX, MASK_OR_VOCAL_MUTE, CUT_OR_INSERT, REVOICED, TEXT_DIFFERENCE, VERSION_DIFFERENCE] } }
     *       - { in: query, name: minPriority, schema: { type: integer, minimum: 0, maximum: 100 } }
     *       - { in: query, name: minProbability, schema: { type: number, minimum: 0, maximum: 1 } }
     *       - { in: query, name: sort, schema: { type: string, enum: [priority_desc, probability_desc, updated_desc], default: priority_desc } }
     *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 100, default: 30 } }
     *       - { in: query, name: cursor, schema: { type: string, minLength: 1, maxLength: 1024, pattern: '^[A-Za-z0-9_-]+$' } }
     *     responses:
     *       200: { description: Track items and a nullable next cursor. Priority is a review score; pCensored and calibrationId are null until calibration is validated. }
     */
    router.get(
        "/tracks",
        asyncHandler(async (req, res) => {
            res.json(await catalog.list(parse(listSchema, req.query)));
        }),
    );

    /**
     * @openapi
     * /api/admin/censorship/tracks/{trackId}:
     *   get:
     *     summary: Read a local track result or a specific owned run
     *     parameters:
     *       - { in: path, name: trackId, required: true, schema: { type: string } }
     *       - { in: query, name: runId, schema: { type: string } }
     *     responses:
     *       200: { description: Track state, review revision, events and references }
     *       404: { description: Track or owned run not found }
     */
    router.get(
        "/tracks/:trackId",
        asyncHandler(async (req, res) => {
            const { runId } = parse(trackQuery, req.query);
            const { trackId } = parse(trackParams, req.params);
            res.json(requireItem(await catalog.detail(trackId, runId)));
        }),
    );

    /**
     * @openapi
     * /api/admin/censorship/tracks/{trackId}/reviews:
     *   post:
     *     summary: Append a track verdict or event label with an expected review revision
     *     security: [{ bearerAuth: [] }]
     *     parameters:
     *       - { in: path, name: trackId, required: true, schema: { type: string } }
     *       - { in: header, name: Idempotency-Key, required: true, schema: { type: string, format: uuid } }
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             oneOf:
     *               - type: object
     *                 additionalProperties: false
     *                 required: [runId, scope, label, expectedReviewRevision]
     *                 properties:
     *                   runId: { type: string, pattern: '^[A-Za-z0-9_-]{1,256}$' }
     *                   scope: { type: string, enum: [TRACK] }
     *                   label: { type: string, enum: [CENSORED, NO_CENSORSHIP, DIFFERENT_VERSION, UNDETERMINED] }
     *                   note: { type: string, maxLength: 500 }
     *                   expectedReviewRevision: { type: integer, minimum: 0, maximum: 2147483646 }
     *               - type: object
     *                 additionalProperties: false
     *                 required: [runId, scope, eventId, label, expectedReviewRevision]
     *                 properties:
     *                   runId: { type: string, pattern: '^[A-Za-z0-9_-]{1,256}$' }
     *                   scope: { type: string, enum: [EVENT] }
     *                   eventId: { type: string, pattern: '^[A-Za-z0-9_-]{1,256}$' }
     *                   label: { type: string, enum: [MUTED, BLEEPED, REVOICED, CUT, MASKED, WORD_PRESENT, ARTISTIC_EFFECT, DIFFERENT_VERSION, UNCLEAR] }
     *                   note: { type: string, maxLength: 500 }
     *                   expectedReviewRevision: { type: integer, minimum: 0, maximum: 2147483646 }
     *     responses:
     *       201: { description: Review ID and new review revision }
     *       409: { description: Review revision, input, or idempotency conflict }
     */
    router.post(
        "/tracks/:trackId/reviews",
        requireInteractiveSession,
        asyncHandler(async (req, res) => {
            parse(emptyQuery, req.query);
            const { trackId } = parse(trackParams, req.params);
            const requestKey = parse(
                requestKeySchema,
                req.get("Idempotency-Key"),
            );
            const input = parse(reviewSchema, req.body);
            const { reviewId, reviewRevision } = await catalog.review({
                ...input,
                trackId,
                actorUserId: req.user!.id,
                requestKey,
            });
            res.status(201).json({ reviewId, reviewRevision });
        }),
    );

    /**
     * @openapi
     * /api/admin/censorship/tracks/{trackId}/compare:
     *   post:
     *     summary: Schedule an exact local library or draft comparison
     *     description: Requires an explicitly selected local reference. Matching catalog metadata does not authorize comparison.
     *     security: [{ bearerAuth: [] }]
     *     parameters:
     *       - { in: path, name: trackId, required: true, schema: { type: string } }
     *       - { in: header, name: Idempotency-Key, required: true, schema: { type: string, format: uuid } }
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             additionalProperties: false
     *             required: [baseRunId, reference]
     *             properties:
     *               baseRunId: { type: string, pattern: '^[A-Za-z0-9_-]{1,256}$' }
     *               reference:
     *                 oneOf:
     *                   - type: object
     *                     additionalProperties: false
     *                     required: [kind, trackId]
     *                     properties:
     *                       kind: { type: string, enum: [library] }
     *                       trackId: { type: string, pattern: '^[A-Za-z0-9_-]{1,256}$' }
     *                   - type: object
     *                     additionalProperties: false
     *                     required: [kind, versionId]
     *                     properties:
     *                       kind: { type: string, enum: [draft] }
     *                       versionId: { type: string, format: uuid, description: Current UUID v4 draft for this local track }
     *     responses:
     *       202: { description: Comparison run ID }
     *       409: { description: Stale input or idempotency conflict }
     *       422: { description: Unsupported local reference }
     */
    router.post(
        "/tracks/:trackId/compare",
        requireInteractiveSession,
        asyncHandler(async (req, res) => {
            parse(emptyQuery, req.query);
            const { trackId } = parse(trackParams, req.params);
            const requestKey = parse(
                requestKeySchema,
                req.get("Idempotency-Key"),
            );
            const input = parse(comparisonSchema, req.body);
            const { runId } = await scans.compare({
                ...input,
                trackId,
                actorUserId: req.user!.id,
                requestKey,
            });
            res.status(202).json({ runId });
        }),
    );

    /**
     * @openapi
     * /api/admin/censorship/runs/{runId}/events/{eventId}/preview:
     *   get:
     *     summary: Read the verified local diagnostic MP3 clip without creating a Play
     *     security: [{ bearerAuth: [] }]
     *     parameters:
     *       - { in: path, name: runId, required: true, schema: { type: string } }
     *       - { in: path, name: eventId, required: true, schema: { type: string } }
     *       - { in: query, name: side, required: true, schema: { type: string, enum: [target, reference] } }
     *     responses:
     *       200:
     *         description: Diagnostic clip
     *         content:
     *           audio/mpeg:
     *             schema: { type: string, format: binary }
     *       404: { description: Unknown event or preview not ready }
     *       409: { description: Stale or missing input }
     *       429:
     *         description: Preview request limit exceeded
     *         headers:
     *           Retry-After: { schema: { type: integer, minimum: 1 } }
     *       503: { description: Preview service unavailable }
     *   post:
     *     summary: Prepare a short local diagnostic MP3 clip
     *     security: [{ bearerAuth: [] }]
     *     parameters:
     *       - { in: path, name: runId, required: true, schema: { type: string } }
     *       - { in: path, name: eventId, required: true, schema: { type: string } }
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             additionalProperties: false
     *             required: [side]
     *             properties:
     *               side: { type: string, enum: [target, reference] }
     *     responses:
     *       200: { description: Preview ready }
     *       202: { description: Preview queued with retryAfterSeconds }
     *       404: { description: Unknown event or detector disabled }
     *       409: { description: Stale or missing input }
     *       429:
     *         description: Preview request limit exceeded
     *         headers:
     *           Retry-After: { schema: { type: integer, minimum: 1 } }
     *       503: { description: Preview queue unavailable }
     */
    router.get(
        "/runs/:runId/events/:eventId/preview",
        requireInteractiveSession,
        asyncHandler(async (req, res: Response) => {
            const { runId, eventId } = parse(eventParams, req.params);
            const { side } = parse(previewSchema, req.query);
            const input = await catalog.authorizePreview(runId, eventId, side);
            const clip = await preview?.get(input);
            if (!clip?.length)
                throw new CensorshipAdminError("PREVIEW_NOT_READY");
            if (clip.length > maxPreviewBytes)
                throw new CensorshipAdminError("ANALYZER_UNAVAILABLE");
            // The authorized mapping may have changed while waiting for the cache/sidecar.
            const current = await catalog.authorizePreview(
                runId,
                eventId,
                side,
            );
            if (JSON.stringify(input) !== JSON.stringify(current))
                throw new CensorshipAdminError("STALE_INPUT");
            res.set({
                "Content-Type": "audio/mpeg",
                "Content-Length": String(clip.length),
                "X-Content-Type-Options": "nosniff",
            });
            res.status(200).end(clip);
        }),
    );
    router.post(
        "/runs/:runId/events/:eventId/preview",
        requireInteractiveSession,
        asyncHandler(async (req, res) => {
            parse(emptyQuery, req.query);
            const { runId, eventId } = parse(eventParams, req.params);
            const { side } = parse(previewSchema, req.body);
            const input = await catalog.authorizePreview(runId, eventId, side);
            if (!preview)
                throw new CensorshipAdminError("ANALYZER_UNAVAILABLE");
            const result = await preview.enqueue(input);
            if (result.state === "ready")
                return res.status(200).json({ state: "ready" });
            res.status(202).json({
                state: "queued",
                retryAfterSeconds: result.retryAfterSeconds,
            });
        }),
    );

    router.use(handleError);
    return router;
}
