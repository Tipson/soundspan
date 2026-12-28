import {
    logPreloadFailure,
    preloadFailure,
    type PreloadFailure,
} from "../services/preloadFailure";
import { mobileIncident } from "../services/playbackDiagnosticContext";
import express, { Router } from "express";
import type {
    ErrorRequestHandler,
    NextFunction,
    Request,
    RequestHandler,
    Response,
} from "express";
import rateLimit from "express-rate-limit";

type Kind =
    | "flutter_error"
    | "platform_error"
    | "playback_failure"
    | "preload_failure"
    | "web_preload_failure";
type Code =
    | "FLUTTER_FRAMEWORK"
    | "PLATFORM_RUNTIME"
    | "PLAYBACK_TERMINAL"
    | "PRELOAD_FAILED";
type Stage = "render" | "runtime" | "playback";

/** Deliberately excludes eventId and all request/principal data. */
export interface MobileDiagnosticAlert {
    v: 1;
    kind: Kind;
    code: Code;
    occurredAt: string;
    stage?: Stage;
    appVersion?: string;
    incident?: typeof mobileIncident._output;
    preload?: PreloadFailure;
}
export type DiagnosticSenderResult =
    | "sent"
    | "disabled"
    | "duplicate"
    | "rate_limited"
    | "retryable";
export interface MobileDiagnosticsDependencies {
    requireAuth: RequestHandler;
    sendDiagnosticAlert: (
        event: MobileDiagnosticAlert,
        scope: { principalKey: string; dedupeKey: string },
    ) => Promise<DiagnosticSenderResult>;
    enabled: boolean;
    now?: () => number;
    /** Optional override for isolated tests; production default is 30 per minute. */
    rateLimitMax?: number;
}

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_MS = 10 * 60 * 1000;
const UUID_V4 =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VERSION =
    /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){0,3}(?:\+(?:0|[1-9]\d{0,8}))?$/;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const CODES: Record<Kind, Code> = {
    flutter_error: "FLUTTER_FRAMEWORK",
    platform_error: "PLATFORM_RUNTIME",
    playback_failure: "PLAYBACK_TERMINAL",
    preload_failure: "PRELOAD_FAILED",
    web_preload_failure: "PRELOAD_FAILED",
};
const ALLOWED = new Set([
    "v",
    "eventId",
    "kind",
    "code",
    "occurredAt",
    "stage",
    "appVersion",
    "incident",
    "preload",
]);

function parseEvent(
    value: unknown,
    now: number,
): { event: MobileDiagnosticAlert; eventId: string } | null {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return null;
    const body = value as Record<string, unknown>;
    if (
        Object.keys(body).some((key) => !ALLOWED.has(key)) ||
        body.v !== 1 ||
        typeof body.eventId !== "string" ||
        !UUID_V4.test(body.eventId) ||
        typeof body.kind !== "string" ||
        !Object.hasOwn(CODES, body.kind) ||
        body.code !== CODES[body.kind as Kind] ||
        typeof body.occurredAt !== "string" ||
        !UTC_TIMESTAMP.test(body.occurredAt)
    )
        return null;
    const time = Date.parse(body.occurredAt);
    // Round trip catches calendar overflow, not merely Date.parse's permissive normalization.
    const canonical = body.occurredAt.replace(
        /(?:\.(\d{1,3}))?Z$/,
        (_match, fraction: string | undefined) =>
            `.${(fraction ?? "").padEnd(3, "0")}Z`,
    );
    if (
        !Number.isFinite(time) ||
        new Date(time).toISOString() !== canonical ||
        time < now - MAX_AGE_MS ||
        time > now + MAX_FUTURE_MS
    )
        return null;
    if (
        body.stage !== undefined &&
        body.stage !== "render" &&
        body.stage !== "runtime" &&
        body.stage !== "playback"
    )
        return null;
    if (
        body.appVersion !== undefined &&
        (typeof body.appVersion !== "string" ||
            body.appVersion.length > 32 ||
            !VERSION.test(body.appVersion))
    )
        return null;
    const details = preloadFailure.safeParse(body.preload);
    if (
        body.code === "PRELOAD_FAILED"
            ? !details.success || body.stage !== "playback"
            : body.preload !== undefined
    )
        return null;
    const incident = mobileIncident.safeParse(body.incident);
    if (
        body.incident !== undefined &&
        (!incident.success ||
            body.kind !== "playback_failure" ||
            body.stage !== "playback")
    )
        return null;
    const event: MobileDiagnosticAlert = {
        ...(incident.success ? { incident: incident.data } : {}),
        ...(details.success ? { preload: details.data } : {}),
        v: 1,
        kind: body.kind as Kind,
        code: body.code as Code,
        occurredAt: canonical,
        ...(body.stage === undefined ? {} : { stage: body.stage as Stage }),
        ...(body.appVersion === undefined
            ? {}
            : { appVersion: body.appVersion as string }),
    };
    return { event, eventId: body.eventId.toLowerCase() };
}

/**
 * @openapi
 * /api/client-diagnostics/mobile-error:
 *   post:
 *     summary: Submit a bounded, privacy-safe mobile diagnostic
 *     tags: [Client Diagnostics]
 *     security:
 *       - bearerAuth: []
 *     description: Requires authentication. JSON body is limited to 8192 bytes. Unknown fields, exception text and personal data are rejected. Event IDs are deduplicated per authenticated principal. Timestamps must be UTC and within 30 days past or 10 minutes future. The numeric version permits up to four components and a numeric build suffix.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: false
 *             required: [v, eventId, kind, code, occurredAt]
 *             properties:
 *               v: { type: integer, enum: [1] }
 *               eventId: { type: string, format: uuid, description: UUID v4 }
 *               kind: { type: string, enum: [flutter_error, platform_error, playback_failure, preload_failure, web_preload_failure] }
 *               code: { type: string, enum: [FLUTTER_FRAMEWORK, PLATFORM_RUNTIME, PLAYBACK_TERMINAL, PRELOAD_FAILED], description: Must match kind }
 *               incident:
 *                 type: object
 *                 description: Optional closed context only for PLAYBACK_TERMINAL at playback stage. Deduplication groups identical source, video, error and HTTP status per principal for ten minutes.
 *                 additionalProperties: false
 *                 required: [source, network, errorCode]
 *                 properties:
 *                   source: { type: string, enum: [ytmusic, youtube, vk, yandex, library, wave, unknown] }
 *                   network: { type: string, enum: [wifi, other, offline, unknown] }
 *                   errorCode: { type: string, enum: [http_error, media_restricted, media_network_error, media_idle_timeout, network_unavailable, network_timeout, tls_failed, playback_admission_timeout, playback_prepare_timeout, playback_start_timeout, background_playback_unavailable, playback_failed, wave_request_timeout, wave_request_failed, unauthorized, invalid_media, unknown] }
 *                   videoId: { type: string, pattern: '^[A-Za-z0-9_-]{11}$' }
 *                   httpStatus: { type: integer, minimum: 400, maximum: 599 }
 *                   recoveryAttempts: { type: integer, minimum: 0, maximum: 1 }
 *               preload:
 *                 type: object
 *                 description: Required only for PRELOAD_FAILED at playback stage. Web reports are local only.
 *                 additionalProperties: false
 *                 required: [phase, source, reason, elapsedMs, correlation]
 *                 properties:
 *                   phase: { type: string, enum: [probe, resolve, prefix, engine] }
 *                   source: { type: string, enum: [vk, yandex, library, ytmusic] }
 *                   reason: { type: string, enum: [timeout, unavailable, http, invalid, network] }
 *                   httpStatus: { type: integer, minimum: 100, maximum: 599 }
 *                   elapsedMs: { type: integer, minimum: 0, maximum: 600000 }
 *                   correlation: { type: string, format: uuid }
 *               occurredAt: { type: string, format: date-time, description: UTC timestamp }
 *               stage: { type: string, enum: [render, runtime, playback] }
 *               appVersion: { type: string, maxLength: 32, description: Numeric version with optional numeric build suffix }
 *     responses:
 *       202: { description: Sent, duplicate, or intentionally disabled }
 *       400: { description: Invalid event or JSON }
 *       401: { description: Authentication required }
 *       413: { description: Body exceeds 8192 bytes }
 *       415: { description: Unsupported media type or encoding }
 *       429:
 *         description: Rate limited
 *         headers:
 *           Retry-After: { schema: { type: integer }, description: Seconds before retry }
 *       503: { description: Retryable service failure }
 */
/** Mount before the global JSON parser, at /api/client-diagnostics. */
export function createMobileDiagnosticsRouter(
    deps: MobileDiagnosticsDependencies,
): Router {
    const router = Router();
    // Process-local guard before parsing; shared sender storage owns the
    // cross-replica rate limit and per-principal event deduplication.
    const limiter = rateLimit({
        windowMs: 60_000,
        limit: deps.rateLimitMax ?? 30,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: (req) => req.user?.id ?? "unresolved-account",
        handler: (_req, res) => {
            res.status(429).json({ error: "Rate limited" });
        },
    });
    const json = express.json({ limit: 8192, strict: true, inflate: false });
    // A body-parser error can carry raw request data. Never forward it to the
    // shared error logger, including for unexpected parser error types.
    const parserError: ErrorRequestHandler = (err, _req, res, _next) => {
        if (err?.type === "entity.too.large") {
            res.status(413).json({ error: "Payload too large" });
            return;
        }
        if (
            err?.type === "encoding.unsupported" ||
            err?.type === "charset.unsupported"
        ) {
            res.status(415).json({ error: "Unsupported encoding" });
            return;
        }
        res.status(400).json({ error: "Invalid JSON" });
    };
    router.post(
        "/mobile-error",
        deps.requireAuth,
        (req: Request, res: Response, next: NextFunction) => {
            if (!req.user?.id) {
                res.status(401).json({ error: "Authentication required" });
                return;
            }
            next();
        },
        limiter,
        (req: Request, res: Response, next: NextFunction) => {
            if (!req.is("application/json")) {
                res.status(415).json({ error: "JSON required" });
                return;
            }
            next();
        },
        json,
        parserError,
        async (req: Request, res: Response) => {
            const principalKey = req.user!.id;
            const parsed = parseEvent(req.body, (deps.now ?? Date.now)());
            if (!parsed)
                return res
                    .status(400)
                    .json({ error: "Invalid diagnostic event" });
            if (parsed.event.preload) {
                const web = parsed.event.kind === "web_preload_failure";
                logPreloadFailure(
                    web ? "web" : "mobile",
                    parsed.event.preload,
                    Date.parse(parsed.event.occurredAt),
                );
                if (web) return res.status(202).end();
            }
            if (!deps.enabled) return res.status(202).end();
            try {
                const incident = parsed.event.incident;
                const result = await deps.sendDiagnosticAlert(parsed.event, {
                    principalKey,
                    dedupeKey: incident
                        ? [
                              "mobile",
                              incident.source,
                              incident.videoId,
                              incident.errorCode,
                              incident.httpStatus,
                          ].join(":")
                        : parsed.eventId,
                });
                if (
                    result === "sent" ||
                    result === "duplicate" ||
                    result === "disabled"
                )
                    return res.status(202).end();
                if (result === "rate_limited")
                    return res
                        .set("Retry-After", "60")
                        .status(429)
                        .json({ error: "Rate limited" });
                return res
                    .status(503)
                    .json({ error: "Diagnostic service unavailable" });
            } catch {
                return res
                    .status(503)
                    .json({ error: "Diagnostic service unavailable" });
            }
        },
    );
    return router;
}
