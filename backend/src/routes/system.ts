import { Router } from "express";
import { featureDetection } from "../services/featureDetection";
import { requireAuth } from "../middleware/auth";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { config } from "../config";
import { playAccounting } from "../services/playAccounting";
import { readMobileRelease } from "../services/mobileReleases";
import { isAudiusEnabledForUser } from "../services/audiusAccess";
import { sendRouteError } from "../utils/routeErrorResponse";

const router = Router();
const log = logger.child("SystemMobileRelease");

/**
 * @openapi
 * /api/system/mobile-release/manifest:
 *   get:
 *     summary: Read the current verified operator-published Android release metadata
 *     tags: [System]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: channel
 *         required: true
 *         schema: { type: string, enum: [stable, test] }
 *     responses:
 *       200:
 *         description: Exact native updater v1 manifest. APK bytes are served separately at the immutable same-origin apkPath.
 *       204:
 *         description: No release is published for this channel.
 *       400:
 *         description: Invalid or ambiguous channel query.
 *       401:
 *         description: Not authenticated.
 *       503:
 *         description: Authentication or release verification metadata is unavailable.
 */
router.get(
    "/mobile-release/manifest",
    (_req, res, next) => {
        res.setHeader("Cache-Control", "private, no-store");
        next();
    },
    requireAuth,
    async (req, res) => {
        const query = new URL(req.originalUrl, "http://localhost").searchParams;
        const channel = query.get("channel");
        if (query.size !== 1 || (channel !== "stable" && channel !== "test")) {
            return sendRouteError(res, 400, "Invalid mobile release channel", {
                code: "INVALID_MOBILE_RELEASE_CHANNEL",
            });
        }
        try {
            const manifest = await readMobileRelease(
                config.mobileReleaseRoot,
                channel,
            );
            if (!manifest) return res.status(204).end();
            // Avoid Express's automatic ETag/304 shortcut: this is a fresh admission check.
            res.status(200)
                .type("application/json")
                .end(JSON.stringify(manifest));
        } catch {
            log.warn("Operator mobile release metadata is unavailable");
            return sendRouteError(res, 503, "Mobile release unavailable", {
                code: "MOBILE_RELEASE_UNAVAILABLE",
            });
        }
    },
);

/**
 * @openapi
 * /api/system/features:
 *   get:
 *     summary: Get available system features based on running services and configured feature flags
 *     tags: [System]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Available features, configured flags, and cached vibe provider and migration state.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [censorshipDetection]
 *               properties:
 *                 audius:
 *                   type: boolean
 *                   description: Audius is available to the authenticated account.
 *                 censorshipDetection:
 *                   type: boolean
 *                   description: Whether censorship detection is enabled by the operator. This is not a sidecar health or authorization check.
 *                 importDrafts:
 *                   type: object
 *                   additionalProperties: false
 *                   required: [version]
 *                   description: Revision-bound text and Spotify export drafts; absent on servers without this protocol.
 *                   properties:
 *                     version: { type: integer, enum: [1] }
 *                 orderedWave:
 *                   type: object
 *                   additionalProperties: false
 *                   required: [version]
 *                   description: Present only when the server permits explicitly opted-in ordered Wave requests.
 *                   properties:
 *                     version: { type: integer, enum: [1] }
 *                 vibe:
 *                   type: object
 *                   required: [provider, activeSpace, migration]
 *                   properties:
 *                     provider:
 *                       type: object
 *                       required: [configured, reachable, checkedAt, fresh]
 *                       properties:
 *                         configured: { type: boolean }
 *                         reachable: { type: boolean, nullable: true }
 *                         checkedAt: { type: string, format: date-time, nullable: true }
 *                         fresh: { type: boolean }
 *                     activeSpace:
 *                       type: object
 *                       nullable: true
 *                       properties:
 *                         id: { type: string }
 *                         family: { type: string }
 *                     migration:
 *                       type: object
 *                       nullable: true
 *                       properties:
 *                         spaceId: { type: string }
 *                         family: { type: string }
 *                         coverage:
 *                           type: object
 *                           nullable: true
 *                           properties:
 *                             embedded: { type: integer, minimum: 0 }
 *                             pending: { type: integer, minimum: 0 }
 *                             failed: { type: integer, minimum: 0 }
 *                         cutoverThreshold: { type: number, minimum: 0, maximum: 1 }
 *                 loudnessTargetLufs:
 *                   type: number
 *                   minimum: -30
 *                   maximum: -10
 *                   description: Server reference loudness used for normalization metadata.
 *       401:
 *         description: Not authenticated
 */
router.get("/features", requireAuth, async (req, res) => {
    try {
        const features = await featureDetection.getFeatures();
        const playCreation = await playAccounting.capabilities(req.user!.id);
        res.setHeader("Cache-Control", "private, no-store");
        res.json({
            ...features,
            playCreation,
            importDrafts: { version: 1 },
            ...(config.recommendations.waveSequenceEnabled
                ? { orderedWave: { version: 1 } }
                : {}),
            audioAnalysis: config.features.audioAnalysis,
            discovery: config.features.discovery,
            autoPlaylists: config.features.autoPlaylists,
            federation: config.features.federation,
            audius: isAudiusEnabledForUser(req.user!.id),
            censorshipDetection: config.censorship.enabled,
            loudnessTargetLufs: config.loudnessTargetLufs,
        });
    } catch (error: any) {
        logger.error("Feature detection error:", error);
        res.status(500).json({ error: "Failed to detect features" });
    }
});

/**
 * @openapi
 * /api/system/ui-settings:
 *   get:
 *     summary: Get public-facing UI settings
 *     tags: [System]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: UI settings (non-sensitive)
 *       401:
 *         description: Not authenticated
 */
router.get("/ui-settings", requireAuth, async (req, res) => {
    try {
        const settings = await prisma.systemSettings.findUnique({
            where: { id: "default" },
            select: { showVersion: true },
        });
        res.json({ showVersion: settings?.showVersion ?? false });
    } catch (error: any) {
        logger.error("UI settings error:", error);
        res.status(500).json({ error: "Failed to get UI settings" });
    }
});

export default router;
