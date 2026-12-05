import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { config } from "../config";
import { requireAuth } from "../middleware/auth";
import { asyncHandler } from "../middleware/asyncHandler";
import { audiusService, AudiusError } from "../services/audius";
import { isAudiusEnabledForUser } from "../services/audiusAccess";
import {
    AudiusStreamUnavailableError,
    openAudiusProxyMedia,
} from "../services/audiusStream";
import { validateMusicRange } from "../services/musicSources/transport";
import { logger } from "../utils/logger";
import { sendRouteError } from "../utils/routeErrorResponse";
import { createStreamProxyRequestAbort } from "./streamProxyRequestAbort";

const router = Router();
const log = logger.child("Audius");
const MAX_ACTIVE_PROXY_STREAMS = 4;
let activeProxyStreams = 0;
const searchSchema = z.object({
    query: z.string().trim().min(1).max(200),
    limit: z
        .string()
        .regex(/^(?:[1-9]|1[0-9]|20)$/)
        .optional(),
});
const idSchema = z.object({ id: z.string().regex(/^[A-Za-z0-9]{3,32}$/) });

router.use(requireAuth);
router.use((req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    if (!isAudiusEnabledForUser(req.user!.id))
        return sendRouteError(res, 404, "Audius is not enabled");
    next();
});
router.use(
    rateLimit({
        windowMs: 60_000,
        limit: 60,
        keyGenerator: (req) => req.user!.id,
        standardHeaders: true,
        legacyHeaders: false,
        handler: (_req, res) =>
            sendRouteError(res, 429, "Too many Audius requests"),
    }),
);

async function run(
    req: Request,
    res: Response,
    operation: (signal: AbortSignal) => Promise<unknown>,
) {
    const lifetime = createStreamProxyRequestAbort(req, res);
    try {
        if (lifetime.wasClientAborted()) return;
        const result = await operation(lifetime.signal);
        if (!lifetime.wasClientAborted()) res.json(result);
    } catch (error) {
        if (lifetime.wasClientAborted()) return;
        if (error instanceof AudiusError) {
            if (error.status === 503) res.setHeader("Retry-After", "30");
            return sendRouteError(res, error.status, error.message);
        }
        // No raw upstream error/config logging: those may contain private headers.
        log.warn("Audius metadata request failed");
        return sendRouteError(res, 502, "Audius is temporarily unavailable");
    } finally {
        lifetime.dispose();
    }
}

/**
 * @openapi
 * /api/audius/search:
 *   get:
 *     summary: Search the opt-in Audius independent music catalog
 *     tags: [Audius]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: query
 *         required: true
 *         schema: { type: string, minLength: 1, maxLength: 200 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 20, default: 10 }
 *     responses:
 *       200: { description: Source-labelled fully streamable tracks with attribution }
 *       400: { description: Invalid query }
 *       401: { description: Authentication required }
 *       404: { description: Audius feature disabled }
 *       429: { description: Account rate limit reached }
 *       502: { description: Invalid or unavailable provider response }
 *       503: { description: Provider concurrency or cooldown limit reached }
 */
router.get(
    "/search",
    asyncHandler(async (req, res) => {
        const parsed = searchSchema.safeParse(req.query);
        if (!parsed.success)
            return sendRouteError(res, 400, "Invalid Audius search query");
        return run(req, res, async (signal) => ({
            source: "audius",
            tracks: await audiusService.search(
                parsed.data.query,
                Number(parsed.data.limit ?? 10),
                signal,
            ),
        }));
    }),
);

/**
 * @openapi
 * /api/audius/tracks/{id}/playback:
 *   get:
 *     summary: Revalidate full Audius access and resolve a playback URL
 *     description: Returns an approved public media URL or a same-origin path when the Audius proxy is configured. Does not grant download or cross-provider replacement rights.
 *     tags: [Audius]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[A-Za-z0-9]{3,32}$' }
 *     responses:
 *       200: { description: Audius source and approved playback URL }
 *       400: { description: Invalid track id }
 *       401: { description: Authentication required }
 *       404: { description: Feature disabled or track absent }
 *       422: { description: Full public stream unavailable }
 *       429: { description: Account rate limit reached }
 *       502: { description: Invalid or unavailable provider response }
 *       503: { description: Provider concurrency or cooldown limit reached }
 */
router.get(
    "/tracks/:id/playback",
    asyncHandler(async (req, res) => {
        const parsed = idSchema.safeParse(req.params);
        if (!parsed.success)
            return sendRouteError(res, 400, "Invalid Audius track id");
        const { id } = parsed.data;
        return run(req, res, async (signal) => {
            if (config.audiusHttpsProxy) {
                await audiusService.assertStreamable(id, signal);
                return {
                    source: "audius",
                    trackId: id,
                    streamUrl: `/api/audius/tracks/${id}/stream`,
                };
            }
            return {
                source: "audius",
                trackId: id,
                streamUrl: await audiusService.resolveStream(id, signal),
            };
        });
    }),
);

/**
 * @openapi
 * /api/audius/tracks/{id}/stream:
 *   get:
 *     summary: Stream a public Audius track via the configured proxy
 *     tags: [Audius]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[A-Za-z0-9]{3,32}$' }
 *     responses:
 *       200: { description: Complete audio representation }
 *       206: { description: Partial audio representation }
 *       401: { description: Authentication required }
 *       404: { description: Proxy or preview access disabled }
 *       416: { description: Invalid or unsatisfiable range }
 *       422: { description: Full public stream unavailable }
 *       502: { description: Provider unavailable }
 *       503: { description: Stream capacity temporarily unavailable }
 */
router.get(
    "/tracks/:id/stream",
    asyncHandler(async (req, res) => {
        if (!config.audiusHttpsProxy)
            return sendRouteError(res, 404, "Audius proxy is not enabled");
        const parsed = idSchema.safeParse(req.params);
        if (!parsed.success)
            return sendRouteError(res, 400, "Invalid Audius track id");
        const range = req.headers.range;
        if (range && !validateMusicRange(range))
            return sendRouteError(res, 416, "Invalid audio range");
        if (activeProxyStreams >= MAX_ACTIVE_PROXY_STREAMS) {
            res.setHeader("Retry-After", "5");
            return sendRouteError(
                res,
                503,
                "Audius playback capacity is temporarily unavailable",
            );
        }

        const lifetime = createStreamProxyRequestAbort(req, res);
        activeProxyStreams += 1;
        try {
            if (lifetime.wasClientAborted()) return;
            const url = await audiusService.resolveStream(
                parsed.data.id,
                lifetime.signal,
            );
            const media = await openAudiusProxyMedia(
                url,
                range,
                lifetime.signal,
            );
            if (lifetime.wasClientAborted()) {
                media.body.destroy();
                return;
            }
            res.status(media.status).set(media.headers);
            if (req.method === "HEAD") {
                media.body.destroy();
                return res.end();
            }
            await pipeline(media.body, res, { signal: lifetime.signal });
        } catch (error) {
            if (lifetime.wasClientAborted() || res.destroyed) return;
            if (res.headersSent) {
                res.destroy();
                return;
            }
            if (error instanceof AudiusError)
                return sendRouteError(res, error.status, error.message);
            if (error instanceof AudiusStreamUnavailableError) {
                if (error.status === 429) res.setHeader("Retry-After", "30");
                return sendRouteError(
                    res,
                    error.status === 429 ? 503 : error.status,
                    error.message,
                );
            }
            log.warn("Audius audio stream failed");
            return sendRouteError(
                res,
                502,
                "Audius is temporarily unavailable",
            );
        } finally {
            activeProxyStreams -= 1;
            lifetime.dispose();
        }
    }),
);

export default router;
