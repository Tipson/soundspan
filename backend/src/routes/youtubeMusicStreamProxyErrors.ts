import type { Response } from "express";
import { getHttpErrorStatus } from "../utils/httpErrorStatus";

type StreamProxyErrorBody = { error: string; message?: string };

// Matches the sidecar's maximum provider challenge cooldown.
const MAX_STREAM_RETRY_AFTER_SECONDS = 900;

const STREAM_PROXY_ERRORS: Record<number, StreamProxyErrorBody> = {
    404: { error: "Stream not found" },
    429: { error: "YouTube Music rate limit reached" },
    451: {
        error: "age_restricted",
        message:
            "This content requires age verification and cannot be streamed via YouTube Music.",
    },
    502: { error: "YouTube Music network unavailable" },
    503: { error: "YouTube Music streaming is busy" },
    504: { error: "YouTube Music stream timed out" },
};

/** Sends the mapped sidecar error and preserves its numeric cooldown, if present. */
export function handleYtMusicStreamProxyError(
    res: Response,
    error: unknown,
): boolean {
    const status = getHttpErrorStatus(error);
    if (typeof status !== "number" || !STREAM_PROXY_ERRORS[status]) {
        return false;
    }
    if (status === 429 || status === 503) {
        const upstream = error as {
            response?: { headers?: Record<string, unknown> };
        };
        const retryAfter = upstream.response?.headers?.["retry-after"];
        if (
            typeof retryAfter === "string" &&
            /^\d{1,12}$/.test(retryAfter) &&
            Number(retryAfter) <= MAX_STREAM_RETRY_AFTER_SECONDS
        ) {
            res.setHeader("Retry-After", retryAfter);
        }
    }
    res.status(status).json(STREAM_PROXY_ERRORS[status]);
    return true;
}
