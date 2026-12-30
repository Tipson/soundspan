import { resolveApiBaseUrl } from "../api-base-url";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
import { syncBrowserMediaAuthCookie } from "../media-auth";
import {
    AUTH_SESSION_CHANGE_KEY,
    publishAuthSessionChange,
} from "../auth-offline-session";
import {
    createPlayCreateLoginNonce,
    preparePlayCreateLoginFence,
    readPlayCreateLoginFence,
    restorePlayCreateLoginFence,
    retirePlayCreateLoginFence,
} from "../playCreateLoginFence";
import { readPlayRetryAfterMs } from "../playCreateWire";

const AUTH_TOKEN_KEY = "auth_token";
const REFRESH_TOKEN_KEY = "refresh_token";
const PLAYBACK_DEVICE_ID_KEY = "soundspan_playback_device_id";
const DEFAULT_API_TIMEOUT_MS = 15_000;
const AUTH_REFRESH_TIMEOUT_MS = 30_000;
export const IMPORT_PREVIEW_TIMEOUT_MS = 120_000;
const DEFAULT_TIMEOUT_RETRY_BACKOFF_MS = 350;
const MAX_TIMEOUT_RETRIES = 1;
const PROACTIVE_REFRESH_LIFETIME_RATIO = 0.8;
const INITIAL_PROACTIVE_REFRESH_BACKOFF_MS = 60_000;
const MAX_PROACTIVE_REFRESH_BACKOFF_MS = 10 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Quoted extension values cannot supply the journal's required cache directives. */
function hasPrivateNoStore(value: string | null): boolean {
    if (!value) return false;
    const directives: string[] = [];
    let start = 0,
        quoted = false,
        escaped = false;
    for (let index = 0; index < value.length; index++) {
        const character = value[index];
        if (quoted && escaped) {
            escaped = false;
            continue;
        }
        if (quoted && character === "\\") {
            escaped = true;
            continue;
        }
        if (character === '"') quoted = !quoted;
        else if (character === "," && !quoted) {
            directives.push(value.slice(start, index).trim().toLowerCase());
            start = index + 1;
        }
    }
    if (quoted || escaped) return false;
    directives.push(value.slice(start).trim().toLowerCase());
    return directives.includes("private") && directives.includes("no-store");
}

interface ApiError extends Error {
    status?: number;
    data?: Record<string, unknown>;
    retryAfterMs?: number;
    responseReceipt?: ApiResponseReceipt;
}

/** Safe journal response metadata captured at headers, before body or storage awaits. */
export interface ApiResponseReceipt {
    readonly status: number;
    readonly receivedMonotonicMs: number;
    readonly privateNoStore: boolean;
    readonly retryAfterMs: number | null;
}

/** API-only options are removed before fetch; observers never join shared UI GETs. */
export type ApiRequestOptions = RequestInit & {
    silent404?: boolean;
    _retryCount?: number;
    _timeoutRetryCount?: number;
    _authSessionGeneration?: number;
    timeoutMs?: number;
    retryOnTimeout?: boolean;
    _onResponseReceipt?: (receipt: ApiResponseReceipt) => void;
    /** Recheck logical ownership before every wire hop without passing the guard to fetch. */
    _assertSession?: () => void;
    /** Internal decoder for a bounded, typed binary success body. Errors stay JSON. */
    _blob?: { mediaType: string; maxBytes: number };
};

async function readBoundedBlob(
    response: Response,
    { mediaType, maxBytes }: NonNullable<ApiRequestOptions["_blob"]>,
): Promise<Blob> {
    const type = response.headers
        .get("Content-Type")
        ?.split(";")[0]
        .trim()
        .toLowerCase();
    if (response.status !== 200 || type !== mediaType || !response.body)
        throw new Error("Unexpected binary response media type or status");
    if (Number(response.headers.get("Content-Length")) > maxBytes)
        throw new Error("Binary response exceeds size limit");

    const reader = response.body.getReader();
    const chunks: BlobPart[] = [];
    let size = 0;
    try {
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > maxBytes) {
                void reader.cancel().catch(() => undefined);
                throw new Error("Binary response exceeds size limit");
            }
            chunks.push(Uint8Array.from(chunk.value));
        }
    } finally {
        reader.releaseLock();
    }
    if (size === 0) throw new Error("Empty binary response");
    return new Blob(chunks, { type });
}

/** A response from credentials that were replaced while it was in flight. */
export class SupersededAuthSessionError extends Error {
    constructor() {
        super("Authentication session changed while the request was pending");
        this.name = "SupersededAuthSessionError";
    }
}

type TokenRefreshResult = "ok" | "rejected" | "unavailable" | "superseded";
type RefreshOwnership = Readonly<{
    accessToken: string | null;
    refreshToken: string | null;
    publication: string | null;
}>;

/** Narrow an unknown failure to an API error with the requested HTTP status. */
export function hasApiErrorStatus(
    error: unknown,
    status: number,
): error is Error & { status: number } {
    return (
        error instanceof Error &&
        "status" in error &&
        typeof error.status === "number" &&
        error.status === status
    );
}

export interface ServiceTestResult {
    success?: boolean;
    version?: string;
    error?: string;
}

// API response data type - represents unvalidated JSON from the server.
// Using a single suppression here allows all 100+ API methods to return
// properly loose types without scattering suppressions across the file.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ApiData = any;

// Mixin base constructor for domain modules. `any[]` is required by the TS
// mixin pattern; scoped to this single alias.
export type ApiClientConstructor = abstract new (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...args: any[]
) => ApiClientCore;

export function toSearchParams(
    params: Record<string, string | number | boolean | undefined>,
): URLSearchParams {
    const entries: Record<string, string> = {};
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) {
            entries[key] = String(value);
        }
    }
    return new URLSearchParams(entries);
}

const getApiBaseUrl = () => {
    if (typeof window === "undefined") {
        return resolveApiBaseUrl({
            isServer: true,
            backendUrl: process.env.BACKEND_URL,
        });
    }

    return resolveApiBaseUrl({
        isServer: false,
        configuredApiUrl: process.env.NEXT_PUBLIC_API_URL,
        apiPathMode: process.env.NEXT_PUBLIC_API_PATH_MODE,
        browserLocation: window.location,
    });
};

export abstract class ApiClientCore {
    private baseUrl: string;
    protected token: string | null = null;
    protected tokenInitialized: boolean = false;
    private readonly inFlightGetRequests = new Map<string, Promise<unknown>>();
    private refreshPromise: Promise<TokenRefreshResult> | null = null;
    private sessionGeneration = 0;
    private playCreateLoginNonce: string | null = null;
    private proactiveRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    private proactiveRefreshAtMs: number | null = null;
    private proactiveRefreshBackoffMs = INITIAL_PROACTIVE_REFRESH_BACKOFF_MS;

    private readonly handleVisibilityChange = (): void => {
        if (
            typeof window === "undefined" ||
            typeof document === "undefined" ||
            document.visibilityState !== "visible" ||
            this.proactiveRefreshAtMs === null ||
            Date.now() < this.proactiveRefreshAtMs
        ) {
            return;
        }

        this.cancelProactiveRefreshTimer();
        void this.refreshAccessToken();
    };

    constructor(baseUrl?: string) {
        // Don't set baseUrl in constructor - determine it dynamically on each request
        this.baseUrl = baseUrl || "";

        // Try to load token synchronously
        if (typeof window !== "undefined") {
            this.token = localStorage.getItem(AUTH_TOKEN_KEY);
            if (this.token) {
                this.playCreateLoginNonce = restorePlayCreateLoginFence();
                this.tokenInitialized = true;
                syncBrowserMediaAuthCookie(this.token);
                this.scheduleProactiveTokenRefresh(this.token);
            } else {
                syncBrowserMediaAuthCookie(null);
            }
            // Note: Refresh token is loaded on-demand via getRefreshToken()
        }

        if (typeof window !== "undefined" && typeof document !== "undefined") {
            document.addEventListener(
                "visibilitychange",
                this.handleVisibilityChange,
            );
        }
    }

    /**
     * Initialize the auth token from storage
     * Call this early in the app lifecycle to ensure the token is loaded
     */
    async initToken(): Promise<string | null> {
        if (typeof window === "undefined") {
            return null;
        }

        const storedToken = localStorage.getItem(AUTH_TOKEN_KEY);
        if (storedToken) {
            this.token = storedToken;
            this.playCreateLoginNonce = restorePlayCreateLoginFence();
            syncBrowserMediaAuthCookie(storedToken);
            this.scheduleProactiveTokenRefresh(storedToken);
        } else {
            this.playCreateLoginNonce = null;
            syncBrowserMediaAuthCookie(null);
        }

        this.tokenInitialized = true;
        return this.token;
    }

    /**
     * Check if token has been initialized
     */
    isTokenInitialized(): boolean {
        return this.tokenInitialized;
    }

    /**
     * Get the current token (may be null)
     */
    getToken(): string | null {
        return this.token;
    }

    /** Snapshot the logical credential generation for race-safe auth commits. */
    getSessionGeneration(): number {
        return this.sessionGeneration;
    }

    /** A durable login fence only; online owner identity and capability are still required. */
    getPlayCreateLoginNonce(): string | null {
        try {
            return this.token &&
                this.playCreateLoginNonce &&
                typeof window !== "undefined" &&
                localStorage.getItem(AUTH_TOKEN_KEY) &&
                readPlayCreateLoginFence() === this.playCreateLoginNonce
                ? this.playCreateLoginNonce
                : null;
        } catch {
            return null;
        }
    }

    // Refresh the base URL from configuration
    refreshBaseUrl(): void {
        this.baseUrl = "";
    }

    // Store JWT token and optionally refresh token
    setToken(token: string, refreshToken?: string) {
        this.sessionGeneration += 1;
        this.refreshPromise = null;
        const publication = createPlayCreateLoginNonce();
        this.playCreateLoginNonce =
            publication && preparePlayCreateLoginFence(publication)
                ? publication
                : null;
        this.storeTokensForCurrentSession(token, refreshToken);
        publishAuthSessionChange(
            undefined,
            publication ? () => publication : undefined,
        );
    }

    private storeTokensForCurrentSession(
        token: string,
        refreshToken?: string,
        preserveExistingRefreshToken = false,
    ): void {
        this.token = token;
        this.proactiveRefreshBackoffMs = INITIAL_PROACTIVE_REFRESH_BACKOFF_MS;
        if (typeof window !== "undefined") {
            localStorage.setItem(AUTH_TOKEN_KEY, token);
            syncBrowserMediaAuthCookie(token);
            if (refreshToken !== undefined) {
                localStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
            } else if (!preserveExistingRefreshToken) {
                localStorage.removeItem(REFRESH_TOKEN_KEY);
            }
        }
        this.scheduleProactiveTokenRefresh(token);
    }

    // Get refresh token from storage
    getRefreshToken(): string | null {
        if (typeof window === "undefined") {
            return null;
        }
        return localStorage.getItem(REFRESH_TOKEN_KEY);
    }

    // Clear both JWT tokens
    clearToken() {
        this.sessionGeneration += 1;
        this.refreshPromise = null;
        retirePlayCreateLoginFence(this.playCreateLoginNonce);
        this.playCreateLoginNonce = null;
        this.token = null;
        this.proactiveRefreshBackoffMs = INITIAL_PROACTIVE_REFRESH_BACKOFF_MS;
        this.clearProactiveRefreshSchedule();
        if (typeof window !== "undefined") {
            localStorage.removeItem(AUTH_TOKEN_KEY);
            localStorage.removeItem(REFRESH_TOKEN_KEY);
            syncBrowserMediaAuthCookie(null);
        }
        publishAuthSessionChange();
    }

    /**
     * Replace only this tab's in-memory credential from shared browser
     * storage. Unlike setToken/clearToken, this never emits another cross-tab
     * event and therefore cannot create a storage-event feedback loop.
     */
    reloadTokenFromStorage(): string | null {
        this.sessionGeneration += 1;
        this.refreshPromise = null;
        this.proactiveRefreshBackoffMs = INITIAL_PROACTIVE_REFRESH_BACKOFF_MS;
        this.clearProactiveRefreshSchedule();

        const storedToken =
            typeof window === "undefined"
                ? null
                : localStorage.getItem(AUTH_TOKEN_KEY);
        this.token = storedToken;
        this.playCreateLoginNonce = storedToken
            ? restorePlayCreateLoginFence()
            : null;
        this.tokenInitialized = true;
        syncBrowserMediaAuthCookie(storedToken);
        if (storedToken) {
            this.scheduleProactiveTokenRefresh(storedToken);
        }
        return storedToken;
    }

    private expireSession(
        status: number,
        data: Record<string, unknown>,
    ): ApiError {
        this.clearToken();
        if (typeof window !== "undefined") {
            window.dispatchEvent(new Event("auth:session-expired"));
        }
        return this.createAuthError(status, data);
    }

    private createAuthError(
        status: number,
        data: Record<string, unknown>,
    ): ApiError {
        const authError = new Error("Not authenticated") as ApiError;
        authError.status = status;
        authError.data = data;
        return authError;
    }

    private decodeTokenExpiryMs(token: string): number | null {
        const payloadSegment = token.split(".")[1];
        if (!payloadSegment || typeof atob !== "function") {
            return null;
        }

        try {
            const base64Payload = payloadSegment
                .replace(/-/g, "+")
                .replace(/_/g, "/");
            const paddedPayload = base64Payload.padEnd(
                Math.ceil(base64Payload.length / 4) * 4,
                "=",
            );
            const payload: unknown = JSON.parse(atob(paddedPayload));
            if (!payload || typeof payload !== "object") {
                return null;
            }

            const expiresAtSeconds = (payload as Record<string, unknown>).exp;
            const expiresAtMs = Number(expiresAtSeconds) * 1000;
            return typeof expiresAtSeconds === "number" &&
                Number.isFinite(expiresAtMs) &&
                expiresAtMs > 0
                ? expiresAtMs
                : null;
        } catch {
            return null;
        }
    }

    private scheduleProactiveTokenRefresh(token: string): void {
        this.clearProactiveRefreshSchedule();
        if (typeof window === "undefined") {
            return;
        }

        const expiresAtMs = this.decodeTokenExpiryMs(token);
        if (expiresAtMs === null) {
            return;
        }

        const nowMs = Date.now();
        const remainingLifetimeMs = Math.max(0, expiresAtMs - nowMs);
        const refreshDelayMs = Math.min(
            Math.floor(remainingLifetimeMs * PROACTIVE_REFRESH_LIFETIME_RATIO),
            MAX_TIMER_DELAY_MS,
        );
        this.proactiveRefreshAtMs = nowMs + refreshDelayMs;
        this.proactiveRefreshTimer = setTimeout(() => {
            this.proactiveRefreshTimer = null;
            void this.refreshAccessToken();
        }, refreshDelayMs);
    }

    private cancelProactiveRefreshTimer(): void {
        if (this.proactiveRefreshTimer === null) {
            return;
        }
        clearTimeout(this.proactiveRefreshTimer);
        this.proactiveRefreshTimer = null;
    }

    private clearProactiveRefreshSchedule(): void {
        this.cancelProactiveRefreshTimer();
        this.proactiveRefreshAtMs = null;
    }

    private parseRetryAfterMs(response: Response): number | null {
        const retryAfter = response.headers.get("Retry-After")?.trim();
        if (!retryAfter) {
            return null;
        }

        const seconds = Number(retryAfter);
        if (Number.isFinite(seconds) && seconds >= 0) {
            return seconds * 1000;
        }

        const retryAtMs = Date.parse(retryAfter);
        return Number.isFinite(retryAtMs)
            ? Math.max(0, retryAtMs - Date.now())
            : null;
    }

    private scheduleProactiveRefreshRetry(retryAfterMs: number | null): void {
        this.cancelProactiveRefreshTimer();
        const retryDelayMs = Math.min(
            MAX_PROACTIVE_REFRESH_BACKOFF_MS,
            Math.max(this.proactiveRefreshBackoffMs, retryAfterMs ?? 0),
        );
        this.proactiveRefreshAtMs = Date.now() + retryDelayMs;
        this.proactiveRefreshTimer = setTimeout(() => {
            this.proactiveRefreshTimer = null;
            void this.refreshAccessToken();
        }, retryDelayMs);
        this.proactiveRefreshBackoffMs = Math.min(
            retryDelayMs * 2,
            MAX_PROACTIVE_REFRESH_BACKOFF_MS,
        );
    }

    private isCurrentSession(generation: number): boolean {
        return generation === this.sessionGeneration;
    }

    private assertCurrentSession(
        generation: number,
        assertSession?: () => void,
    ): void {
        if (!this.isCurrentSession(generation)) {
            throw new SupersededAuthSessionError();
        }
        assertSession?.();
    }

    private captureRefreshOwnership(): RefreshOwnership | null {
        if (typeof window === "undefined") return null;
        return {
            accessToken: localStorage.getItem(AUTH_TOKEN_KEY),
            refreshToken: localStorage.getItem(REFRESH_TOKEN_KEY),
            publication: localStorage.getItem(AUTH_SESSION_CHANGE_KEY),
        };
    }

    private ownsRefreshCredentials(expected: RefreshOwnership | null): boolean {
        try {
            const current = this.captureRefreshOwnership();
            if (!expected || !current) return expected === current;
            return (
                current.accessToken === expected.accessToken &&
                current.refreshToken === expected.refreshToken &&
                current.publication === expected.publication
            );
        } catch {
            return false;
        }
    }

    private unavailableRefresh(
        generation: number,
        response?: Response,
    ): TokenRefreshResult {
        if (!this.isCurrentSession(generation)) {
            return "unavailable";
        }
        const retryAfterMs =
            response?.status === 429 ? this.parseRetryAfterMs(response) : null;
        this.scheduleProactiveRefreshRetry(retryAfterMs);
        return "unavailable";
    }

    // Get the base URL dynamically to support switching between localhost and IP
    protected getBaseUrl(): string {
        if (this.baseUrl) {
            return this.baseUrl;
        }
        return getApiBaseUrl();
    }

    protected toAbsoluteApiUrl(pathOrUrl: string): string {
        if (/^https?:\/\//i.test(pathOrUrl)) {
            return pathOrUrl;
        }
        const normalizedPath = pathOrUrl.startsWith("/")
            ? pathOrUrl
            : `/${pathOrUrl}`;
        return `${this.getBaseUrl()}${normalizedPath}`;
    }

    private isTimeoutError(error: unknown): boolean {
        return error instanceof Error && (error as ApiError).status === 408;
    }

    private async delay(ms: number): Promise<void> {
        await new Promise((resolve) => {
            setTimeout(resolve, ms);
        });
    }

    /**
     * Refresh the access token using the refresh token
     * @returns `ok` on rotation, `rejected` for invalid refresh credentials,
     * or `unavailable` when refresh could not be completed temporarily.
     */
    private rejectRefreshForCurrentSession(): TokenRefreshResult {
        this.clearToken();
        if (typeof window !== "undefined") {
            window.dispatchEvent(new Event("auth:session-expired"));
        }
        return "rejected";
    }

    private async applyRefreshResponse(
        response: Response,
        generation: number,
        ownership: RefreshOwnership | null,
    ): Promise<TokenRefreshResult> {
        if (!this.isCurrentSession(generation)) {
            return "unavailable";
        }
        if (!this.ownsRefreshCredentials(ownership)) return "superseded";
        if (!response.ok) {
            return response.status === 401 || response.status === 403
                ? this.rejectRefreshForCurrentSession()
                : this.unavailableRefresh(generation, response);
        }

        const data: unknown = await response.json();
        if (!this.isCurrentSession(generation)) {
            return "unavailable";
        }
        if (!this.ownsRefreshCredentials(ownership)) return "superseded";
        if (!data || typeof data !== "object") {
            return this.unavailableRefresh(generation, response);
        }

        const tokens = data as Record<string, unknown>;
        if (typeof tokens.token !== "string") {
            return this.unavailableRefresh(generation, response);
        }
        const refreshToken =
            typeof tokens.refreshToken === "string"
                ? tokens.refreshToken
                : undefined;
        // A refresh response may rotate only the access token. Unlike a public
        // credential replacement, that must keep the refresh credential that
        // authenticated this same session.
        this.storeTokensForCurrentSession(tokens.token, refreshToken, true);
        return "ok";
    }

    private async performTokenRefresh(
        generation: number,
    ): Promise<TokenRefreshResult> {
        const refreshToken = this.getRefreshToken();
        if (!refreshToken) {
            if (this.isCurrentSession(generation)) {
                this.clearProactiveRefreshSchedule();
            }
            return "unavailable";
        }
        let ownership: RefreshOwnership | null;
        try {
            ownership = this.captureRefreshOwnership();
        } catch {
            return "superseded";
        }
        if (ownership && ownership.refreshToken !== refreshToken)
            return "superseded";

        for (let attempt = 0; attempt <= MAX_TIMEOUT_RETRIES; attempt++) {
            try {
                return await this.fetchWithTimeout(
                    `${this.getBaseUrl()}/api/auth/refresh`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ refreshToken }),
                        credentials: "include",
                        priority: "high",
                    },
                    AUTH_REFRESH_TIMEOUT_MS,
                    (response) =>
                        this.applyRefreshResponse(
                            response,
                            generation,
                            ownership,
                        ),
                );
            } catch (error) {
                if (!this.isCurrentSession(generation)) {
                    return "unavailable";
                }
                if (!this.ownsRefreshCredentials(ownership))
                    return "superseded";
                if (
                    this.isTimeoutError(error) &&
                    attempt < MAX_TIMEOUT_RETRIES
                ) {
                    await this.delay(DEFAULT_TIMEOUT_RETRY_BACKOFF_MS);
                    if (!this.isCurrentSession(generation)) {
                        return "unavailable";
                    }
                    if (!this.ownsRefreshCredentials(ownership))
                        return "superseded";
                    continue;
                }
                sharedFrontendLogger.error(
                    "[API] Token refresh failed:",
                    error,
                );
                return this.unavailableRefresh(generation);
            }
        }

        return this.unavailableRefresh(generation);
    }

    /**
     * Refresh the access token using the refresh token.
     * Single-flight: concurrent callers share one in-flight refresh so N
     * simultaneous 401s trigger exactly one POST /api/auth/refresh (mirrors the
     * inFlightGetRequests dedup pattern). The shared promise is always cleared
     * in `finally`, on both success and failure.
     * @returns the shared refresh outcome, including replaced cross-tab ownership.
     */
    private async refreshAccessToken(): Promise<TokenRefreshResult> {
        if (this.refreshPromise) {
            return this.refreshPromise;
        }
        const refreshPromise = this.performTokenRefresh(this.sessionGeneration);
        this.refreshPromise = refreshPromise;
        try {
            return await refreshPromise;
        } finally {
            if (this.refreshPromise === refreshPromise) {
                this.refreshPromise = null;
            }
        }
    }

    /**
     * Retain timeout and upstream cancellation until the response consumer finishes.
     */
    private async fetchWithTimeout<T>(
        url: string,
        options: RequestInit,
        timeoutMs: number,
        consume: (response: Response) => Promise<T>,
    ): Promise<T> {
        const controller = new AbortController();
        const upstreamSignal = options.signal;
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        let timedOut = false;
        let response: Response | undefined;

        const abortFromUpstream = () => {
            controller.abort((upstreamSignal as AbortSignal).reason);
        };

        if (upstreamSignal) {
            if (upstreamSignal.aborted) {
                abortFromUpstream();
            } else {
                upstreamSignal.addEventListener("abort", abortFromUpstream, {
                    once: true,
                });
            }
        }

        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
            timeoutId = setTimeout(() => {
                timedOut = true;
                controller.abort();
            }, timeoutMs);
        }

        try {
            response = await fetch(url, {
                ...options,
                signal: controller.signal,
            });
            return await consume(response);
        } catch (error) {
            if (timedOut) {
                const timeoutError = new Error(
                    `Request timed out after ${timeoutMs}ms`,
                );
                (timeoutError as ApiError).status = 408;
                (timeoutError as ApiError).data = {
                    error: "Request timeout",
                    timeoutMs,
                };
                throw timeoutError;
            }
            throw error;
        } finally {
            // Status-only refresh handling can leave a body unread; do not
            // leave its connection running after the consumer has returned.
            if (response?.body && !response.bodyUsed) controller.abort();
            if (timeoutId) {
                clearTimeout(timeoutId);
            }
            if (upstreamSignal) {
                upstreamSignal.removeEventListener("abort", abortFromUpstream);
            }
        }
    }

    private buildInFlightGetKey(
        endpoint: string,
        timeoutMs: number,
        hasSignal: boolean,
        retryOnTimeout: boolean,
        authSessionGeneration: number,
    ): string | null {
        if (hasSignal) return null;
        return `${endpoint}|timeout=${timeoutMs}|timeoutRetry=${retryOnTimeout}|token=${this.token ?? ""}|session=${authSessionGeneration}`;
    }

    async request<T>(
        endpoint: string,
        options: ApiRequestOptions = {},
    ): Promise<T> {
        const {
            silent404,
            _retryCount = 0,
            _timeoutRetryCount = 0,
            _authSessionGeneration = this.sessionGeneration,
            timeoutMs = DEFAULT_API_TIMEOUT_MS,
            retryOnTimeout = true,
            _onResponseReceipt,
            _assertSession,
            _blob,
            ...fetchOptions
        } = options;
        this.assertCurrentSession(_authSessionGeneration, _assertSession);
        const headers: HeadersInit = {
            "Content-Type": "application/json",
            ...fetchOptions.headers,
        };

        // Add Authorization header if token exists
        if (this.token) {
            (headers as Record<string, string>)["Authorization"] =
                `Bearer ${this.token}`;
        }

        // All API endpoints are prefixed with /api
        const url = `${this.getBaseUrl()}/api${endpoint}`;
        const method = (fetchOptions.method || "GET").toUpperCase();
        const isIdempotentMethod = method === "GET" || method === "HEAD";
        const isRetryAttempt = _retryCount > 0 || _timeoutRetryCount > 0;
        const inFlightGetKey =
            method === "GET" &&
            !isRetryAttempt &&
            !_onResponseReceipt &&
            !_assertSession &&
            !_blob
                ? this.buildInFlightGetKey(
                      endpoint,
                      timeoutMs,
                      Boolean(fetchOptions.signal),
                      retryOnTimeout,
                      _authSessionGeneration,
                  )
                : null;

        if (inFlightGetKey) {
            const existingRequest =
                this.inFlightGetRequests.get(inFlightGetKey);
            if (existingRequest) {
                return existingRequest as Promise<T>;
            }
        }

        const performRequest = async (): Promise<T> => {
            let response: Response;
            let rawBody: string;
            const captured: {
                receipt: ApiResponseReceipt | null;
                bodyReadStarted: boolean;
            } = {
                receipt: null,
                bodyReadStarted: false,
            };
            try {
                const received = await this.fetchWithTimeout(
                    url,
                    {
                        ...fetchOptions,
                        headers,
                        credentials: "include", // Still send cookies for backward compatibility
                    },
                    timeoutMs,
                    async (response) => {
                        if (
                            _onResponseReceipt ||
                            response.status === 429 ||
                            response.status === 503
                        ) {
                            const receivedMonotonicMs = performance.now();
                            captured.receipt = Object.freeze({
                                status: response.status,
                                receivedMonotonicMs,
                                privateNoStore: hasPrivateNoStore(
                                    response.headers.get("Cache-Control"),
                                ),
                                retryAfterMs:
                                    response.status === 429 ||
                                    response.status === 503
                                        ? readPlayRetryAfterMs(
                                              response.headers.get(
                                                  "Retry-After",
                                              ),
                                              response.headers.get("Date"),
                                          )
                                        : null,
                            });
                            _onResponseReceipt?.(captured.receipt);
                        }
                        captured.bodyReadStarted = true;
                        if (_blob && response.ok) {
                            const blob = await readBoundedBlob(response, _blob);
                            return { response, rawBody: "", blob };
                        }
                        return {
                            response,
                            rawBody:
                                response.status === 204 ||
                                response.status === 205
                                    ? ""
                                    : await response.text(),
                        };
                    },
                );
                if (received.blob) {
                    this.assertCurrentSession(
                        _authSessionGeneration,
                        _assertSession,
                    );
                    fetchOptions.signal?.throwIfAborted();
                    return received.blob as T;
                }
                response = received.response;
                rawBody = received.rawBody;
            } catch (error) {
                this.assertCurrentSession(
                    _authSessionGeneration,
                    _assertSession,
                );
                const receipt = captured.receipt;
                if (
                    captured.bodyReadStarted &&
                    receipt &&
                    (receipt.status === 429 || receipt.status === 503) &&
                    !fetchOptions.signal?.aborted
                ) {
                    // Received rejection headers remain authoritative even if
                    // their body fails. Do not turn this into an inner timeout
                    // replay before the caller can honor the server holdoff.
                    const requestError = new Error(
                        receipt.status === 429
                            ? "Слишком много запросов. Повторите попытку позже."
                            : "Сервис временно недоступен. Повторите попытку позже.",
                        { cause: error },
                    ) as ApiError;
                    requestError.status = receipt.status;
                    requestError.responseReceipt = receipt;
                    if (receipt.retryAfterMs !== null)
                        requestError.retryAfterMs = receipt.retryAfterMs;
                    throw requestError;
                }
                if (
                    this.isTimeoutError(error) &&
                    isIdempotentMethod &&
                    retryOnTimeout &&
                    _timeoutRetryCount < MAX_TIMEOUT_RETRIES
                ) {
                    await this.delay(DEFAULT_TIMEOUT_RETRY_BACKOFF_MS);
                    this.assertCurrentSession(
                        _authSessionGeneration,
                        _assertSession,
                    );
                    return this.request<T>(endpoint, {
                        ...options,
                        _timeoutRetryCount: _timeoutRetryCount + 1,
                        _authSessionGeneration,
                        retryOnTimeout,
                    });
                }
                throw error;
            }

            this.assertCurrentSession(_authSessionGeneration, _assertSession);

            if (!response.ok) {
                const error = (() => {
                    try {
                        const parsed: unknown = JSON.parse(rawBody);
                        return parsed !== null &&
                            typeof parsed === "object" &&
                            !Array.isArray(parsed)
                            ? (parsed as Record<string, unknown>)
                            : { error: response.statusText };
                    } catch {
                        return { error: response.statusText };
                    }
                })();
                this.assertCurrentSession(
                    _authSessionGeneration,
                    _assertSession,
                );

                // Only log non-404 errors (404s are often expected)
                if (!(silent404 && response.status === 404)) {
                    sharedFrontendLogger.error(
                        `[API] Request failed: ${url}`,
                        error,
                    );
                }

                const isAuthRequired =
                    response.status === 401 && error.code === "AUTH_REQUIRED";
                const requestError = new Error(
                    typeof error.error === "string" && error.error
                        ? error.error
                        : response.statusText || "An error occurred",
                );
                (requestError as ApiError).status = response.status;
                (requestError as ApiError).data = error;
                if (
                    captured.receipt &&
                    (response.status === 429 || response.status === 503)
                ) {
                    (requestError as ApiError).responseReceipt =
                        captured.receipt;
                    if (captured.receipt.retryAfterMs !== null)
                        (requestError as ApiError).retryAfterMs =
                            captured.receipt.retryAfterMs;
                }

                // Handle marked session-auth failures with bounded token refresh.
                if (
                    isAuthRequired &&
                    _retryCount < 2 &&
                    endpoint !== "/auth/refresh"
                ) {
                    this.assertCurrentSession(
                        _authSessionGeneration,
                        _assertSession,
                    );
                    const refreshResult = await this.refreshAccessToken();

                    if (refreshResult === "superseded")
                        throw new SupersededAuthSessionError();

                    if (refreshResult === "ok") {
                        this.assertCurrentSession(
                            _authSessionGeneration,
                            _assertSession,
                        );
                        // Retry the request with new token
                        return this.request<T>(endpoint, {
                            ...options,
                            _retryCount: _retryCount + 1,
                            _authSessionGeneration,
                        });
                    }

                    if (refreshResult === "unavailable") {
                        this.assertCurrentSession(
                            _authSessionGeneration,
                            _assertSession,
                        );
                        throw requestError;
                    }

                    throw this.createAuthError(response.status, error);
                }

                if (response.status === 401 && endpoint === "/auth/refresh") {
                    throw this.expireSession(response.status, error);
                }

                throw requestError;
            }

            // 204/205 and other empty bodies have nothing to parse; WebKit
            // rejects response.json() on them even when the request succeeded.
            if (response.status === 204 || response.status === 205) {
                return undefined as T;
            }
            this.assertCurrentSession(_authSessionGeneration, _assertSession);
            if (rawBody === "") {
                return undefined as T;
            }
            return JSON.parse(rawBody) as T;
        };

        if (!inFlightGetKey) {
            return performRequest();
        }

        const requestPromise = performRequest();
        this.inFlightGetRequests.set(inFlightGetKey, requestPromise);
        void requestPromise
            .finally(() => {
                if (
                    this.inFlightGetRequests.get(inFlightGetKey) ===
                    requestPromise
                ) {
                    this.inFlightGetRequests.delete(inFlightGetKey);
                }
            })
            .catch(() => undefined);
        return requestPromise;
    }

    /** A fresh request with bounded body consumption and no shared UI GET receipt. */
    protected async requestWithReceipt<T>(
        endpoint: string,
        options: Omit<ApiRequestOptions, "_onResponseReceipt"> = {},
    ): Promise<{ data: T; receipt: ApiResponseReceipt }> {
        const captured: { receipt: ApiResponseReceipt | null } = {
            receipt: null,
        };
        try {
            const data = await this.request<T>(endpoint, {
                ...options,
                cache: "no-store",
                _onResponseReceipt: (value) => {
                    captured.receipt = value;
                },
            });
            if (!captured.receipt)
                throw new Error("API response receipt unavailable");
            return { data, receipt: captured.receipt };
        } catch (error) {
            const observed = captured.receipt;
            if (
                error instanceof Error &&
                observed &&
                (observed.status === 429 || observed.status === 503) &&
                (error as ApiError).status === observed.status
            ) {
                (error as ApiError).responseReceipt = observed;
                if (observed.retryAfterMs !== null)
                    (error as ApiError).retryAfterMs = observed.retryAfterMs;
            }
            throw error;
        }
    }

    /** Read a private binary success body with the standard auth and error flow. */
    protected requestBlob(
        endpoint: string,
        mediaType: string,
        maxBytes: number,
        signal?: AbortSignal,
    ): Promise<Blob> {
        return this.request<Blob>(endpoint, {
            method: "GET",
            headers: { Accept: mediaType },
            cache: "no-store",
            silent404: true,
            retryOnTimeout: false,
            signal,
            _blob: { mediaType, maxBytes },
        });
    }

    // Generic POST method for convenience
    async post<T = unknown>(endpoint: string, data?: unknown): Promise<T> {
        return this.request<T>(endpoint, {
            method: "POST",
            body: data ? JSON.stringify(data) : undefined,
        });
    }

    // Generic GET method for convenience
    async get<T = unknown>(endpoint: string): Promise<T> {
        return this.request<T>(endpoint, {
            method: "GET",
        });
    }

    // Generic DELETE method for convenience
    async delete<T = unknown>(endpoint: string): Promise<T> {
        return this.request<T>(endpoint, {
            method: "DELETE",
        });
    }

    // Generic PATCH method for convenience
    async patch<T = unknown>(endpoint: string, data?: unknown): Promise<T> {
        return this.request<T>(endpoint, {
            method: "PATCH",
            body: data ? JSON.stringify(data) : undefined,
        });
    }

    /**
     * Get the current token, lazily loading from localStorage if needed.
     * This handles the case where the singleton was created during SSR
     * and this.token wasn't set from localStorage.
     */
    protected getCurrentToken(): string | null {
        // If we already have a token, use it
        if (this.token) {
            return this.token;
        }
        // Try to load from localStorage if on client
        if (typeof window !== "undefined") {
            const storedToken = localStorage.getItem(AUTH_TOKEN_KEY);
            if (storedToken) {
                this.token = storedToken;
                this.tokenInitialized = true;
                syncBrowserMediaAuthCookie(storedToken);
                this.scheduleProactiveTokenRefresh(storedToken);
                return storedToken;
            }
        }
        return null;
    }

    protected getPlaybackDeviceId(): string {
        if (typeof window === "undefined") {
            return "server";
        }

        try {
            const existing = localStorage.getItem(PLAYBACK_DEVICE_ID_KEY);
            if (existing) {
                return existing;
            }

            const generated =
                typeof crypto !== "undefined" && crypto.randomUUID
                    ? crypto.randomUUID()
                    : `device-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
            localStorage.setItem(PLAYBACK_DEVICE_ID_KEY, generated);
            return generated;
        } catch {
            return "unknown-device";
        }
    }
}
