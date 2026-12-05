import type { Response } from "express";
import { trackAudioDirectory } from "../services/trackAudioVersions";
import { sendRouteError } from "../utils/routeErrorResponse";

/** Send an authorized immutable audio version, honoring the request's byte range. */
export function sendTrackAudioFile(
    res: Response,
    versionId: string,
    onError: (error: unknown) => void,
): void {
    res.set({ "ETag": `"${versionId}"`, "Cache-Control": "private, no-store" });
    res.sendFile(
        `${versionId}.mp3`,
        { root: trackAudioDirectory(), cacheControl: false, dotfiles: "deny" },
        (error) => {
            if (!error || res.destroyed) return;
            if (res.headersSent) {
                res.destroy(error);
                return;
            }
            const status = (error as { status?: number }).status;
            if (status === 404)
                return sendRouteError(res, 404, "Audio version not found");
            if (status === 416)
                return sendRouteError(res, 416, "Invalid byte range");
            onError(error);
        },
    );
}
