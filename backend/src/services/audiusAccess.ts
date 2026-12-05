import { config } from "../config";

/** Use the same authenticated account gate for API access and discovery. */
export function isAudiusEnabledForUser(userId: string): boolean {
    return (
        config.features.audius === true ||
        Boolean(userId && config.features.audiusPreviewUserId === userId)
    );
}
