import { preloadFailure, type PreloadFailure } from "./preloadFailure";
import { createHash, randomUUID } from "node:crypto";
import { config } from "../config";
import {
    mobileIncident,
    diagnosticCaption,
    projectPlaybackContext,
} from "./playbackDiagnosticContext";

/**
 * Low-cardinality send result.
 *
 * Dedupe is best-effort and bounded: `duplicate` is reported only when an
 * earlier attempt was confirmed delivered, and every mark expires after a
 * finite TTL, so no at-least-once or exactly-once guarantee is claimed.
 * Uncertain states (an in-flight or interrupted pending mark, a transport
 * failure/timeout, a store outage) surface as `retryable` so callers can
 * re-queue instead of dropping the event.
 */
export type DiagnosticAlertOutcome =
    | "sent"
    | "disabled"
    | "duplicate"
    | "rate_limited"
    | "retryable";

type AlertKind =
    | "server_playback_failure"
    | "flutter_error"
    | "platform_error"
    | "playback_failure"
    | "preload_failure"
    | "web_preload_failure";
type AlertCode =
    | "TRACK_FALLBACK_EXHAUSTED"
    | "FLUTTER_FRAMEWORK"
    | "PLATFORM_RUNTIME"
    | "PLAYBACK_TERMINAL"
    | "PRELOAD_FAILED";

/** The complete set of fields eligible for the diagnostic document. */
export interface DiagnosticAlert {
    kind: AlertKind;
    code: AlertCode;
    occurredAt: string;
    stage?: string;
    appVersion?: string;
    trackId?: string;
    title?: string;
    artist?: string;
    source?: string;
    reason?: string;
    errorCode?: string;
    correlation?: string;
    httpStatus?: number;
    elapsedMs?: number;
    platform?: string;
    os?: string;
    incident?: typeof mobileIncident._output;
    preload?: PreloadFailure;
}

/** Identifies who/what the alert is about without embedding PII: both keys are
 *  SHA-256 hashed before they ever reach the store. */
export interface DiagnosticAlertScope {
    principalKey: string;
    dedupeKey: string;
}

/** Store verdict. `pending` marks an attempt that is in flight or was
 *  interrupted before confirmation; it must NOT be reported as a duplicate. */
type Reservation = "allowed" | "duplicate" | "pending" | "rate_limited";

type Dependencies = {
    enabled: boolean;
    token: string;
    chatId: string;
    reserve: (
        scope: DiagnosticAlertScope,
        attemptId: string,
    ) => Promise<Reservation>;
    transport: (document: string) => Promise<boolean>;
    confirm: (scope: DiagnosticAlertScope, attemptId: string) => Promise<void>;
    release: (scope: DiagnosticAlertScope, attemptId: string) => Promise<void>;
};

const codes: Record<AlertKind, AlertCode> = {
    server_playback_failure: "TRACK_FALLBACK_EXHAUSTED",
    flutter_error: "FLUTTER_FRAMEWORK",
    platform_error: "PLATFORM_RUNTIME",
    playback_failure: "PLAYBACK_TERMINAL",
    preload_failure: "PRELOAD_FAILED",
    web_preload_failure: "PRELOAD_FAILED",
};

/**
 * Canonical stage allowlist — must stay in sync with the mobile diagnostics
 * parser (render / runtime / playback). Unknown stages are dropped, never
 * echoed into the document.
 */
const STAGES = new Set(["playback", "render", "runtime"]);

/**
 * Server-only terminal stage emitted by the fallback-exhaustion route. It is
 * deliberately not part of the mobile parser allowlist and is admitted only
 * for server events.
 */
const SERVER_TERMINAL_STAGE = "terminal";

/**
 * Mobile-parser-compatible UTC instant: whole seconds (`...T03:04:05Z`) or a
 * 1-3 digit fraction (`...T03:04:05.12Z`). Accepted input is normalized to
 * canonical millisecond form (`...T03:04:05.120Z`).
 */
const OCCURRED_AT_PATTERN =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

function isLeapYear(year: number): boolean {
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
    if (month === 2) return isLeapYear(year) ? 29 : 28;
    return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/**
 * Strict calendar validation plus canonicalization. Date.parse alone is not
 * usable here: it silently normalizes nonexistent dates (for example Feb 31
 * rolls into March), so the components are range-checked explicitly and the
 * canonical string is built from them — an exact round-trip by construction.
 * Returns the canonical millisecond form or null.
 */
function canonicalOccurredAt(value: string): string | null {
    const match = OCCURRED_AT_PATTERN.exec(value);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
        return null;
    }
    if (
        Number(match[4]) > 23 ||
        Number(match[5]) > 59 ||
        Number(match[6]) > 59
    ) {
        return null;
    }
    const millis = (match[7] ?? "").padEnd(3, "0");
    return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${millis}Z`;
}

/**
 * Mobile-parser version shape, aligned with the diagnostics ingestion route:
 * up to four dot-separated numeric components of at most six digits each,
 * and an optional build of at most nine digits, all without leading zeros.
 * The whole value is at most 32 characters.
 */
const APP_VERSION_PATTERN =
    /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){0,3}(?:\+(?:0|[1-9]\d{0,8}))?$/;
const APP_VERSION_MAX_CHARS = 32;

/**
 * Telegram bot token (`<bot id>:<base64url-ish secret>`). The restrictive
 * shape guarantees the configured value can only ever address the fixed
 * Telegram API origin/path below — it cannot inject path segments, queries,
 * or a different host.
 */
const BOT_TOKEN_PATTERN = /^\d{6,12}:[A-Za-z0-9_-]{30,64}$/;

/** Telegram chat target: numeric id (negative for groups) or @channel name. */
const CHAT_ID_PATTERN = /^(?:-?\d{1,20}|@[A-Za-z0-9_]{1,64})$/;

const DOCUMENT_MAX_BYTES = 4096;

export function isValidBotToken(token: string): boolean {
    return BOT_TOKEN_PATTERN.test(token);
}

export function isValidChatId(chatId: string): boolean {
    return CHAT_ID_PATTERN.test(chatId);
}

/**
 * Authoritative validator/projection for the outbound diagnostic document:
 * canonical allowlist including bounded playback context, validated
 * and canonicalized UTC timestamp, and a hard 4 KiB bound. Returns the
 * in-memory JSON document or null when the event is not representable;
 * callers treat null as a retryable input rejection and never fall back to
 * raw payloads.
 */
export function buildDiagnosticAlertDocument(
    event: DiagnosticAlert,
): string | null {
    if (
        !event ||
        typeof event.kind !== "string" ||
        !Object.hasOwn(codes, event.kind) ||
        codes[event.kind] !== event.code ||
        typeof event.occurredAt !== "string"
    ) {
        return null;
    }
    const occurredAt = canonicalOccurredAt(event.occurredAt);
    if (!occurredAt) return null;
    const projection: DiagnosticAlert = {
        kind: event.kind,
        code: event.code,
        occurredAt,
    };
    if (event.kind === "web_preload_failure") return null;
    projectPlaybackContext(event, projection);
    if (event.incident !== undefined) {
        const incident = mobileIncident.safeParse(event.incident);
        if (
            !incident.success ||
            event.kind !== "playback_failure" ||
            event.stage !== "playback"
        )
            return null;
        projection.incident = incident.data;
    }
    if (event.kind === "preload_failure") {
        const parsed = preloadFailure.safeParse(event.preload);
        if (!parsed.success || event.stage !== "playback") return null;
        projection.preload = parsed.data;
    }
    if (typeof event.stage === "string") {
        const canonical =
            STAGES.has(event.stage) ||
            (event.kind === "server_playback_failure" &&
                event.stage === SERVER_TERMINAL_STAGE);
        if (canonical) projection.stage = event.stage;
    }
    if (
        typeof event.appVersion === "string" &&
        event.appVersion.length <= APP_VERSION_MAX_CHARS &&
        APP_VERSION_PATTERN.test(event.appVersion)
    ) {
        projection.appVersion = event.appVersion;
    }
    const result = JSON.stringify(projection);
    // Allowlisted fields are bounded far below 4 KiB, so no canonical input
    // can reach this defensive backstop.
    /* istanbul ignore next */
    if (Buffer.byteLength(result, "utf8") > DOCUMENT_MAX_BYTES) {
        return null;
    }
    return result;
}

/**
 * Construct a sender with fully injectable store and transport boundaries.
 *
 * Ordering: the dedupe mark is only *confirmed* after the transport reports
 * confirmed delivery, so a definitive failed send never leaves a false
 * `duplicate` behind (the previous defect: reserving before transport
 * permanently swallowed retried events). Every attempt carries a unique
 * internal id that the store scripts compare-and-set on, so a stale
 * reconciliation from an interrupted attempt can neither promote nor delete
 * another attempt's mark. A rejected/timed-out transport is uncertain (the
 * request may still land) and keeps its bounded `pending` mark until TTL
 * expiry; only an explicit definitive `false` releases it. No delivery
 * guarantee is claimed beyond best-effort bounded dedupe.
 */
export function createDiagnosticAlertSender(deps: Dependencies) {
    return async (
        event: DiagnosticAlert,
        scope: DiagnosticAlertScope,
    ): Promise<DiagnosticAlertOutcome> => {
        // Misconfiguration (disabled, malformed token/chat id) is not
        // retryable: every attempt would fail the same way.
        if (
            !deps.enabled ||
            !isValidBotToken(deps.token) ||
            !isValidChatId(deps.chatId)
        ) {
            return "disabled";
        }
        if (
            !scope ||
            typeof scope.principalKey !== "string" ||
            scope.principalKey.length === 0 ||
            typeof scope.dedupeKey !== "string" ||
            scope.dedupeKey.length === 0
        ) {
            return "retryable";
        }
        const body = buildDiagnosticAlertDocument(event);
        if (!body) return "retryable";
        // Unique per-attempt identity (never logged): the store scripts
        // compare-and-set on it so stale reconciliation is harmless.
        const attemptId = randomUUID();
        let decision: Reservation;
        try {
            decision = await deps.reserve(scope, attemptId);
        } catch {
            // Fail closed on the store: never open the transport without an
            // atomic reservation.
            return "retryable";
        }
        if (decision === "duplicate" || decision === "rate_limited") {
            return decision;
        }
        if (decision !== "allowed") return "retryable"; // uncertain pending
        let uncertain = false;
        let delivered = false;
        try {
            delivered = await deps.transport(body);
        } catch {
            // Uncertain: a rejected fetch or timeout may still land on the
            // other side. Keep the bounded pending mark (it expires within
            // PENDING_TTL_MS) instead of releasing it, and report retryable.
            uncertain = true;
        }
        if (uncertain) return "retryable";
        try {
            // Best-effort reconciliation; failures never change the outcome
            // or surface raw errors. An unreleased pending mark expires
            // within PENDING_TTL_MS and becomes retryable again.
            if (delivered) await deps.confirm(scope, attemptId);
            else await deps.release(scope, attemptId);
        } catch {
            // Bounded pending expiry covers the lost reconciliation.
        }
        return delivered ? "sent" : "retryable";
    };
}

// ---------------------------------------------------------------------------
// Production store/transport adapters (unit tests mock these boundaries; no
// Redis connection or HTTP is ever made from tests).
// ---------------------------------------------------------------------------

const DEDUPE_TTL_MS = 600_000; // confirmed dedupe window: 10 minutes
const PENDING_TTL_MS = 15_000; // bounded uncertain window (> transport timeout)
const RATE_WINDOW_MS = 60_000; // fixed window from first hit for each cap
const PRINCIPAL_RATE_CAP = 5; // alerts per principal per window
const GLOBAL_RATE_CAP = 30; // cheap whole-instance cap per window
const REDIS_TIMEOUT_MS = 250;
const TRANSPORT_TIMEOUT_MS = 3000;
const TELEGRAM_API_ORIGIN = "https://api.telegram.org";

function hash(value: string): string {
    return createHash("sha256").update(value).digest("hex");
}

/**
 * All store keys share the `{alert}` hash tag so the three-key reservation
 * script stays single-slot on clustered Redis; on standalone Redis the tag
 * is just part of the literal key name and everything keeps working.
 */
function storeDedupeKey(scope: DiagnosticAlertScope): string {
    return `diag:{alert}:dedupe:${hash(scope.principalKey)}:${hash(scope.dedupeKey)}`;
}

/**
 * Atomic reservation (single EVAL — no cross-call races, fail-closed):
 *   - existing confirmed mark          -> 1 (duplicate)
 *   - existing pending mark            -> 3 (pending/uncertain, retryable)
 *   - global or per-principal cap hit  -> 2 (rate_limited)
 *   - otherwise                        -> set bounded pending mark tagged
 *                                         with this attempt's id (ARGV[1]),
 *                                         bump both rate counters, return 0
 */
const reserveScript = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  if redis.call('GET', KEYS[1]) == 'confirmed' then return 1 end
  return 3
end
local global = tonumber(redis.call('GET', KEYS[3]) or '0')
if global >= ${GLOBAL_RATE_CAP} then return 2 end
local n = tonumber(redis.call('GET', KEYS[2]) or '0')
if n >= ${PRINCIPAL_RATE_CAP} then return 2 end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ${PENDING_TTL_MS})
redis.call('INCR', KEYS[2])
if n == 0 then redis.call('PEXPIRE', KEYS[2], ${RATE_WINDOW_MS}) end
redis.call('INCR', KEYS[3])
if global == 0 then redis.call('PEXPIRE', KEYS[3], ${RATE_WINDOW_MS}) end
return 0
`;

/** Promote this attempt's pending mark into the confirmed dedupe window
 *  after the transport confirmed delivery. Compare-and-set on the unique
 *  per-attempt id: a stale confirm cannot promote a different attempt's
 *  mark. */
const confirmScript = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('SET', KEYS[1], 'confirmed', 'PX', ${DEDUPE_TTL_MS})
end
return 0
`;

/** Drop this attempt's pending mark after a definitive transport failure so
 *  the event can be retried. Compare-and-set on the unique per-attempt id:
 *  a stale release cannot delete a mark now owned by another attempt. */
const releaseScript = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

async function runStoreScript(
    script: string,
    keys: string[],
    args: string[],
): Promise<unknown> {
    const { redisClient } = await import("../utils/redis");
    if (!redisClient.isReady) {
        throw new Error("diagnostic alert store unavailable");
    }
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new Error("diagnostic alert store timeout"));
        }, REDIS_TIMEOUT_MS);
    });
    try {
        return await Promise.race([
            redisClient.sendCommand(
                ["EVAL", script, String(keys.length), ...keys, ...args],
                { abortSignal: controller.signal },
            ),
            timeout,
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function reserve(
    scope: DiagnosticAlertScope,
    attemptId: string,
): Promise<Reservation> {
    const principal = hash(scope.principalKey);
    const result = await runStoreScript(
        reserveScript,
        [
            storeDedupeKey(scope),
            `diag:{alert}:rate:${principal}`,
            "diag:{alert}:rate:global",
        ],
        [attemptId],
    );
    if (result === 0) return "allowed";
    if (result === 1) return "duplicate";
    if (result === 2) return "rate_limited";
    if (result === 3) return "pending";
    throw new Error("unexpected diagnostic alert reservation result");
}

async function confirm(
    scope: DiagnosticAlertScope,
    attemptId: string,
): Promise<void> {
    await runStoreScript(confirmScript, [storeDedupeKey(scope)], [attemptId]);
}

async function release(
    scope: DiagnosticAlertScope,
    attemptId: string,
): Promise<void> {
    await runStoreScript(releaseScript, [storeDedupeKey(scope)], [attemptId]);
}

/**
 * Fixed-host Telegram transport: the origin and endpoint shape are constants,
 * the token format is validated before it reaches the URL, redirects are
 * rejected, and the timeout is fixed. A resolved response carries the
 * definitive verdict via `response.ok`; a rejected fetch or timeout stays
 * uncertain and is handled by the caller.
 */
async function transport(
    token: string,
    chatId: string,
    body: string,
): Promise<boolean> {
    const form = new FormData();
    form.set("chat_id", chatId);
    form.set("caption", diagnosticCaption(body));
    form.set(
        "document",
        new Blob([body], { type: "application/json" }),
        "diagnostic.json",
    );
    const response = await fetch(
        `${TELEGRAM_API_ORIGIN}/bot${token}/sendDocument`,
        {
            method: "POST",
            body: form,
            redirect: "error",
            signal: AbortSignal.timeout(TRANSPORT_TIMEOUT_MS),
        },
    );
    // Do not wait on an unread response or allow cleanup errors to change a
    // definitive transport verdict.
    try {
        void response.body?.cancel().catch(() => undefined);
    } catch {
        // Best-effort cleanup only.
    }
    return response.ok;
}

/** Send a bounded diagnostic document without blocking playback callers. */
export async function sendDiagnosticAlert(
    event: DiagnosticAlert,
    scope: DiagnosticAlertScope,
): Promise<DiagnosticAlertOutcome> {
    const settings = config.diagnosticAlerts;
    return createDiagnosticAlertSender({
        enabled: settings.enabled,
        token: settings.botToken,
        chatId: settings.chatId,
        reserve,
        transport: (body) =>
            transport(settings.botToken, settings.chatId, body),
        confirm,
        release,
    })(event, scope);
}
