export const censorshipAdminErrors = {
    INVALID_QUERY: [400, "Invalid censorship request"],
    NOT_FOUND: [404, "Censorship resource not found"],
    PREVIEW_NOT_READY: [404, "Preview is not ready"],
    IDEMPOTENCY_CONFLICT: [
        409,
        "Idempotency key was already used for a different request",
    ],
    ACTIVE_LIBRARY_SCAN: [409, "A library scan is already active"],
    STALE_INPUT: [
        409,
        "The audio or its reference no longer matches this result",
    ],
    STALE_REVIEW: [409, "The result or the review revision has changed"],
    UNSUPPORTED_INPUT: [422, "This local audio input is not supported"],
    RATE_LIMITED: [429, "Censorship request limit exceeded"],
    ANALYZER_UNAVAILABLE: [503, "The censorship analyzer is unavailable"],
} as const;

/** Safe route-domain error; messages and HTTP statuses are owned by the API. */
export class CensorshipAdminError extends Error {
    constructor(
        readonly code: keyof typeof censorshipAdminErrors,
        readonly retryAfterSeconds?: number,
    ) {
        super(code);
    }
}
