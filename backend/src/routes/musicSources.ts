import {
    resolvePlaybackAlternates,
    sefonPlayback,
} from "../services/musicSources/playbackAlternates";
import {
    readLegacyYouTubeRecoveryRecording,
    readYouTubeRecoveryRecording,
} from "../services/musicSources/youtubeRecoveryRecording";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import rateLimit from "express-rate-limit";
import {
    requireAuth,
    requireAuthOrToken,
    requireAdmin,
} from "../middleware/auth";
import { asyncHandler } from "../middleware/asyncHandler";
import { musicSourceHealthSnapshot } from "../metrics/musicSourceHealth";
import { sendRouteError } from "../utils/routeErrorResponse";
import {
    listMusicSourceConnections,
    saveMusicSourceConnection,
    loadMusicSourceAdapters,
} from "../services/musicSources/connections";
import {
    musicSourceResolver,
    musicSourceCatalog,
} from "../services/musicSources/runtime";
import { resolveApprovedYouTubePlayback } from "../services/musicSources/approvedYouTubePlayback";
import { MusicSourceError } from "../services/musicSources/types";
import { createStreamProxyRequestAbort } from "./streamProxyRequestAbort";
import { preloadCorrelation } from "../services/preloadFailure";

const router = Router();
const sourceSchema = z.enum(["yandex", "vk"]);
const updateSchema = z
    .object({
        token: z.string().min(8).max(8192).regex(/^\S+$/).optional(),
        enabled: z.boolean(),
    })
    .strict();
const recordingSchema = z
    .object({
        title: z.string().trim().min(1).max(200),
        artists: z.array(z.string().trim().min(1).max(100)).min(1).max(10),
        duration: z.number().positive().max(3600),
        contentVersion: z.enum(["explicit", "clean", "unknown"]),
        isrc: z
            .string()
            .regex(/^[A-Za-z]{2}[A-Za-z0-9]{3}\d{7}$/)
            .optional(),
    })
    .strict();

function report(res: Response, error: unknown) {
    if (res.headersSent) {
        res.destroy();
        return;
    }
    const code = error instanceof MusicSourceError ? error.code : "unavailable";
    const status =
        code === "not_found"
            ? 404
            : code === "lease_expired"
              ? 410
              : code === "invalid_request"
                ? 400
                : ["auth_required", "entitlement_required"].includes(code)
                  ? 424
                  : code === "unsupported_stream"
                    ? 422
                    : 503;
    if (status === 503)
        res.setHeader(
            "Retry-After",
            String(
                error instanceof MusicSourceError
                    ? Math.max(1, Math.min(900, error.retryAfter))
                    : 30,
            ),
        );
    sendRouteError(res, status, code);
}
async function jsonOperation(
    req: Request,
    res: Response,
    run: (signal: AbortSignal) => Promise<unknown>,
) {
    const lifetime = createStreamProxyRequestAbort(req, res);
    try {
        res.setHeader("Cache-Control", "no-store");
        if (lifetime.wasClientAborted()) return;
        const result = await run(lifetime.signal);
        if (!lifetime.wasClientAborted()) res.json(result);
    } catch (error) {
        if (!lifetime.wasClientAborted()) report(res, error);
    } finally {
        lifetime.dispose();
    }
}
router.use(requireAuthOrToken);
router.use(
    rateLimit({
        windowMs: 60_000,
        limit: 90,
        keyGenerator: (req) => req.user!.id,
        standardHeaders: true,
        legacyHeaders: false,
    }),
);

/**
 * @openapi
 * /api/music-sources/connections:
 *   get:
 *     summary: Inspect redacted server music connections as an administrator
 *     tags: [Admin]
 *     responses:
 *       200: { description: "Connection state, playback counters and passive per-source HTTP availability, latency, error counts and timestamps for this API process" }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 */
router.get(
    "/connections",
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) =>
        jsonOperation(req, res, async () => ({
            connections: await listMusicSourceConnections(),
            health: {
                ...musicSourceResolver.health(),
                sources: musicSourceHealthSnapshot(),
            },
        })),
    ),
);

/**
 * @openapi
 * /api/music-sources/connections/{provider}:
 *   put:
 *     summary: Store encrypted server credentials or enable and disable a connection
 *     tags: [Admin]
 *     responses:
 *       200: { description: Saved without returning credentials }
 *       400: { description: Invalid connection settings }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 *       424: { description: Credentials required before enabling }
 */
router.put(
    "/connections/:provider",
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const provider = sourceSchema.safeParse(req.params.provider),
            input = updateSchema.safeParse(req.body);
        if (!provider.success || !input.success)
            return sendRouteError(res, 400, "invalid_request");
        await jsonOperation(req, res, async () => {
            await saveMusicSourceConnection(provider.data, input.data);
            musicSourceResolver.revokeProvider(provider.data);
            return { saved: true };
        });
    }),
);

/**
 * @openapi
 * /api/music-sources/catalog:
 *   get:
 *     summary: Search enabled service catalogs without connecting a personal account
 *     tags: [Search]
 *     parameters:
 *       - in: query
 *         name: query
 *         required: true
 *         schema: { type: string, minLength: 1, maxLength: 200 }
 *     responses:
 *       200: { description: Sanitized exact recording candidates and unavailable provider names }
 *       400: { description: Invalid query }
 *       401: { description: Authentication required }
 *       429: { description: Account request limit reached }
 */
router.get(
    "/catalog",
    requireAuth,
    asyncHandler(async (req, res) => {
        const parsed = z
            .object({ query: z.string().trim().min(1).max(200) })
            .safeParse(req.query);
        if (!parsed.success) return sendRouteError(res, 400, "invalid_request");
        await jsonOperation(req, res, (signal) =>
            musicSourceCatalog.search(parsed.data.query, signal),
        );
    }),
);

/**
 * @openapi
 * /api/music-sources/search:
 *   get:
 *     summary: Test enabled server catalog connections as an administrator
 *     tags: [Admin]
 *     responses:
 *       200: { description: Sanitized candidates from the selected provider }
 *       400: { description: Invalid search }
 *       403: { description: Administrator required }
 */
router.get(
    "/search",
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const parsed = z
            .object({
                provider: sourceSchema,
                query: z.string().trim().min(1).max(200),
            })
            .safeParse(req.query);
        if (!parsed.success) return sendRouteError(res, 400, "invalid_request");
        await jsonOperation(req, res, async (signal) => {
            const source = (await loadMusicSourceAdapters()).find(
                (s) => s.provider === parsed.data.provider,
            );
            if (!source) throw new MusicSourceError("auth_required");
            return { tracks: await source.search(parsed.data.query, signal) };
        });
    }),
);

/**
 * @openapi
 * /api/music-sources/resolve:
 *   post:
 *     summary: Resolve an exact recording to a user-bound same-origin playback lease
 *     description: Recovery clients can send youtubeVideoId to use server-side recording metadata in place of display metadata. Native warmup may mark purpose=preload with an exact provider identity to use the coalesced speculative probe. Optional UUID v4 correlation is accepted for legacy clients and does not change resolution.
 *     tags: [Streaming]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: false
 *             required: [title, artists, duration, contentVersion]
 *             properties:
 *               title: { type: string, minLength: 1, maxLength: 200 }
 *               artists: { type: array, minItems: 1, maxItems: 10, items: { type: string, minLength: 1, maxLength: 100 } }
 *               duration: { type: number, minimum: 0, exclusiveMinimum: true, maximum: 3600 }
 *               contentVersion: { type: string, enum: [explicit, clean, unknown] }
 *               isrc: { type: string, pattern: '^[A-Za-z]{2}[A-Za-z0-9]{3}\d{7}$' }
 *               provider: { type: string, enum: [yandex, vk] }
 *               providerTrackId: { type: string, minLength: 1, maxLength: 42, description: Must match the selected provider identity }
 *               purpose: { type: string, enum: [playback, preload], description: Preload requires provider and providerTrackId }
 *               youtubeVideoId: { type: string, pattern: '^[A-Za-z0-9_-]{11}$', description: Mutually exclusive with provider }
 *               correlation: { type: string, format: uuid, description: Optional UUID v4 }
 *     responses:
 *       200: { description: Opaque playback lease or no exact candidate }
 *       400: { description: Invalid recording }
 *       401: { description: Authentication required }
 *       503: { description: Source budget or deadline exceeded }
 */
router.post(
    "/resolve",
    asyncHandler(async (req, res) => {
        const parsed = recordingSchema
            .extend({
                provider: sourceSchema.optional(),
                providerTrackId: z.string().min(1).max(42).optional(),
                correlation: preloadCorrelation.optional(),
                purpose: z.enum(["playback", "preload"]).optional(),
                youtubeVideoId: z
                    .string()
                    .regex(/^[A-Za-z0-9_-]{11}$/)
                    .optional(),
            })
            .refine((value) => !value.youtubeVideoId || !value.provider)
            .refine(
                (value) =>
                    value.purpose !== "preload" ||
                    Boolean(value.provider && value.providerTrackId),
            )
            .refine(
                (value) =>
                    value.providerTrackId === undefined ||
                    (value.provider === "yandex"
                        ? /^\d{1,20}$/.test(value.providerTrackId)
                        : value.provider === "vk" &&
                          /^-?\d{1,20}_\d{1,20}$/.test(value.providerTrackId)),
            )
            .safeParse(req.body);
        if (!parsed.success) return sendRouteError(res, 400, "invalid_request");
        await jsonOperation(req, res, async (signal) => {
            const {
                provider,
                providerTrackId,
                youtubeVideoId,
                purpose,
                correlation: _correlation,
                ...display
            } = parsed.data;
            const userId = req.user!.id;
            if (provider === undefined) {
                const recording = youtubeVideoId
                    ? await readYouTubeRecoveryRecording(youtubeVideoId)
                    : await readLegacyYouTubeRecoveryRecording(display);
                const original = youtubeVideoId
                    ? { videoId: youtubeVideoId }
                    : recording;
                if (!original) return { playback: null };
                return {
                    playback: await resolvePlaybackAlternates(
                        userId,
                        recording,
                        signal,
                        undefined,
                        (attempt) =>
                            resolveApprovedYouTubePlayback(
                                userId,
                                original,
                                attempt,
                            ),
                    ),
                };
            }
            return {
                playback:
                    purpose === "preload" && providerTrackId !== undefined
                        ? // Warmup probes coalesce speculatively and never
                          // hold an opened stream; playback keeps the
                          // foreground path.
                          await musicSourceResolver.preload(
                              userId,
                              provider,
                              providerTrackId,
                              signal,
                          )
                        : await musicSourceResolver.resolve(
                              userId,
                              display,
                              signal,
                              provider,
                              providerTrackId,
                          ),
            };
        });
    }),
);

/**
 * @openapi
 * /api/music-sources/recordings/{provider}/{id}/stream:
 *   get:
 *     summary: Renew an exact recording as an authenticated same-origin stream
 *     tags: [Streaming]
 *     responses:
 *       307: { description: Private owned playback lease; range and method are retained }
 *       400: { description: Invalid provider identity }
 *       401: { description: Authentication required }
 *       404: { description: Exact recording unavailable }
 *       503: { description: Source budget or deadline exceeded }
 *   head:
 *     summary: Resolve the headers of an exact recording
 *     tags: [Streaming]
 *     responses:
 *       307: { description: Private owned playback lease }
 *       401: { description: Authentication required }
 */
router.get(
    "/recordings/:provider/:id/stream",
    asyncHandler(async (req, res) => {
        const parsed = z
            .object({ provider: sourceSchema, id: z.string().max(42) })
            .refine((value) =>
                (value.provider === "vk"
                    ? /^-?\d{1,20}_\d{1,20}$/
                    : /^\d{1,20}$/
                ).test(value.id),
            )
            .safeParse(req.params);
        if (!parsed.success) return sendRouteError(res, 400, "invalid_request");
        const lifetime = createStreamProxyRequestAbort(req, res);
        try {
            const lease = await musicSourceResolver.resolve(
                req.user!.id,
                null,
                lifetime.signal,
                parsed.data.provider,
                parsed.data.id,
            );
            if (lifetime.wasClientAborted()) return;
            if (!lease) return sendRouteError(res, 404, "not_found");
            res.set("Cache-Control", "private, no-store").redirect(
                307,
                lease.streamPath,
            );
        } catch (error) {
            if (!lifetime.wasClientAborted()) report(res, error);
        } finally {
            lifetime.dispose();
        }
    }),
);

/**
 * @openapi
 * /api/music-sources/leases/{id}/stream:
 *   get:
 *     summary: Stream an owned music lease with byte ranges and cancellation
 *     tags: [Streaming]
 *     responses:
 *       200: { description: Complete audio representation }
 *       206: { description: Partial audio representation }
 *       401: { description: Authentication required }
 *       404: { description: Unknown or unowned lease }
 *       410: { description: Expired lease or revoked credential generation }
 *       416: { description: Unsatisfiable byte range }
 *       503: { description: Temporarily unavailable source }
 *   head:
 *     summary: Inspect an owned audio representation without transferring its body
 *     tags: [Streaming]
 *     responses:
 *       200: { description: Representation headers }
 *       401: { description: Authentication required }
 *       404: { description: Unknown or unowned lease }
 */
router.get(
    "/leases/:id/stream",
    asyncHandler(async (req, res) => {
        if (
            typeof req.params.id !== "string" ||
            !/^[a-f0-9]{48}$/.test(req.params.id)
        )
            return sendRouteError(res, 404, "not_found");
        const lifetime = createStreamProxyRequestAbort(req, res);
        try {
            const request = {
                range: req.headers.range,
                ifRange:
                    typeof req.headers["if-range"] === "string"
                        ? req.headers["if-range"]
                        : undefined,
                head: req.method === "HEAD",
            };
            const response =
                sefonPlayback.open(req.user!.id, req.params.id, request) ??
                (await musicSourceResolver.open(
                    req.user!.id,
                    req.params.id,
                    request,
                    lifetime.signal,
                ));
            if (lifetime.wasClientAborted()) {
                response.data.destroy();
                return;
            }
            res.status(response.status)
                .set(response.headers)
                .set("Cache-Control", "private, no-store");
            const finish = () => {
                response.data.destroy();
                lifetime.dispose();
            };
            res.once("close", finish).once("finish", finish);
            response.data.once("error", (error) => report(res, error));
            response.data.once("close", () => {
                if (!res.writableEnded) res.destroy();
            });
            response.data.pipe(res);
        } catch (error) {
            lifetime.dispose();
            if (!lifetime.wasClientAborted()) report(res, error);
        }
    }),
);
export default router;
