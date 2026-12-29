import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../middleware/asyncHandler";
import { requireAdmin, requireAuth } from "../middleware/auth";
import { adminSurfaceLimiter } from "../middleware/rateLimiter";
import {
    audioVersionIdSchema,
    listArchivedTrackAudio,
    restoreArchivedTrackAudio,
    TrackAudioError,
    trackAudioTargetSchema,
} from "../services/trackAudioVersions";
import { sendRouteError } from "../utils/routeErrorResponse";

const router = Router();
const restoreInput = z.strictObject({
    expectedPublishedId: audioVersionIdSchema.nullable(),
});

/**
 * @openapi
 * /api/track-audio/{source}/{trackId}/history:
 *   parameters:
 *     - { in: path, name: source, required: true, schema: { type: string, enum: [library, youtube, vk, yandex] } }
 *     - { in: path, name: trackId, required: true, schema: { type: string } }
 *   get:
 *     summary: List up to 50 archived local audio versions, newest first
 *     tags: [Streaming]
 *     responses:
 *       200:
 *         description: Archived audio versions with a local file
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [versions]
 *               properties:
 *                 versions:
 *                   type: array
 *                   maxItems: 50
 *                   items:
 *                     type: object
 *                     required: [id, archivedAt]
 *                     properties:
 *                       id: { type: string, format: uuid }
 *                       archivedAt: { type: string, format: date-time }
 *       400: { description: Invalid track identity }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 */
router.get(
    "/:source/:trackId/history",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const target = trackAudioTargetSchema.safeParse(req.params);
        if (!target.success) return sendRouteError(res, 400, "Invalid track");
        return res.json({
            versions: await listArchivedTrackAudio(target.data),
        });
    }),
);

/**
 * @openapi
 * /api/track-audio/{source}/{trackId}/history/{versionId}/restore:
 *   parameters:
 *     - { in: path, name: source, required: true, schema: { type: string, enum: [library, youtube, vk, yandex] } }
 *     - { in: path, name: trackId, required: true, schema: { type: string } }
 *     - { in: path, name: versionId, required: true, schema: { type: string, format: uuid } }
 *   post:
 *     summary: Replace the observed publication with this track's archived version
 *     tags: [Streaming]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [expectedPublishedId]
 *             properties:
 *               expectedPublishedId: { type: string, format: uuid, nullable: true }
 *     responses:
 *       200: { description: Version restored and any previous publication archived }
 *       400: { description: Invalid track identity, version ID or expected publication }
 *       401: { description: Authentication required }
 *       403: { description: Administrator required }
 *       404: { description: Archived version or local audio file not found }
 *       409: { description: Publication changed since the administrator last observed it }
 */
router.post(
    "/:source/:trackId/history/:versionId/restore",
    adminSurfaceLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
        const { versionId, ...params } = req.params;
        const target = trackAudioTargetSchema.safeParse(params);
        const id = audioVersionIdSchema.safeParse(versionId);
        const input = restoreInput.safeParse(req.body);
        if (!target.success || !id.success || !input.success)
            return sendRouteError(res, 400, "Invalid track or version");
        try {
            return res.json(
                await restoreArchivedTrackAudio(
                    target.data,
                    id.data,
                    input.data.expectedPublishedId,
                ),
            );
        } catch (error) {
            if (error instanceof TrackAudioError) {
                if (error.kind === "version_changed")
                    return sendRouteError(res, 409, error.kind);
                if (
                    error.kind === "version_file_missing" ||
                    error.kind === "track_not_found"
                )
                    return sendRouteError(res, 404, error.kind);
            }
            throw error;
        }
    }),
);

export default router;
