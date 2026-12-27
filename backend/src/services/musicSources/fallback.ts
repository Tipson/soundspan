import {
    MusicSourceError,
    type MusicStreamRequest,
    type RecordingRequest,
} from "./types";
import { getHttpErrorStatus } from "../../utils/httpErrorStatus";
import { fallbackNetworkCodes } from "../playbackDiagnosticContext";
import { logger } from "../../utils/logger";
import { withTimeout } from "../../utils/withTimeout";

/** An alternate representation backed by published audio or verified identity. */
export type VerifiedStreamRecovery =
    | { redirect: string; leaseId?: string }
    | { publishedAudioId: string }
    | { youtubeVideoId: string };

type ClientStreamRecovery = Exclude<
    VerifiedStreamRecovery,
    { youtubeVideoId: string }
>;

const log = logger.child("MusicSourceFallback");

interface AlternatePlayback {
    streamPath: string;
    leaseId?: string;
}

type AlternateFailure =
    | "missing_metadata"
    | "no_playable_match"
    | "resolver_error";

interface Dependencies {
    enabled?(): Promise<boolean>;
    raceInitialSources?: boolean;
    initialDeadlineMs?: number;
    resolvePreferred?(
        userId: string,
        videoId: string,
        signal: AbortSignal,
        initialRequest?: MusicStreamRequest,
    ): Promise<AlternatePlayback | null>;
    primaryTimeoutMs?: number;
    fallbackDelayMs?: number;
    preparedAlternateDeadlineMs?: number;
    recording(videoId: string): Promise<RecordingRequest | null>;
    resolve(
        userId: string,
        recording: RecordingRequest,
        signal: AbortSignal,
        initialRequest?: MusicStreamRequest,
    ): Promise<AlternatePlayback | null>;
    discardAlternate?(userId: string, playback: AlternatePlayback): void;
    recoverVerified?(
        userId: string,
        videoId: string,
        signal: AbortSignal,
    ): AsyncIterable<VerifiedStreamRecovery>;
    now?: () => number;
    /**
     * Terminal server fallback exhaustion reporter. Called fire-and-forget
     * only when the primary failed with a retryable status and no alternate
     * playback exists; never awaited, so alert delivery cannot delay or
     * redirect the playback outcome.
     */
    exhausted?(
        userId: string,
        sessionId: string,
        videoId: string,
        details: {
            httpStatus?: number;
            reason?: AlternateFailure;
            errorCode?: string;
            elapsedMs: number;
            title?: string;
            artist?: string;
        },
    ): void | Promise<unknown>;
}
interface Input<T> {
    userId: string;
    videoId: string;
    sessionId?: string;
    range?: string;
    signal: AbortSignal;
    probeOriginal?(stream: T, signal: AbortSignal): Promise<void>;
    initialRequest?: MusicStreamRequest;
    original(
        signal: AbortSignal,
        verifiedVideoId?: string,
        timeoutMs?: number,
    ): Promise<T>;
}

const recoveryBudgetMs = 8_000;

async function acquireVerifiedRecovery<T>(
    input: Input<T>,
    recover: NonNullable<Dependencies["recoverVerified"]>,
    allowYouTubeAlias: boolean,
    discovery: AbortSignal,
    onLease: (playback: AlternatePlayback) => void,
) {
    const deadline = performance.now() + recoveryBudgetMs;
    const signal = AbortSignal.any([
        discovery,
        AbortSignal.timeout(recoveryBudgetMs),
    ]);
    for await (const candidate of recover(
        input.userId,
        input.videoId,
        signal,
    )) {
        if ("redirect" in candidate && candidate.leaseId)
            onLease({
                streamPath: candidate.redirect,
                leaseId: candidate.leaseId,
            });
        signal.throwIfAborted();
        if ("redirect" in candidate)
            return { candidate, client: { redirect: candidate.redirect } };
        if (!("youtubeVideoId" in candidate))
            return { candidate, client: candidate };
        if (!allowYouTubeAlias) continue;
        try {
            const timeout = Math.floor(deadline - performance.now());
            if (timeout <= 0) break;
            const stream = await input.original(
                input.signal,
                candidate.youtubeVideoId,
                timeout,
            );
            return { candidate, client: { stream } };
        } catch {
            signal.throwIfAborted();
        }
    }
    return null;
}
/** Pin one representation per playback attempt so a retry cannot splice different codecs. */
export function createMusicSourceFallback(deps: Dependencies) {
    const bindings = new Map<
        string,
        { recovery?: VerifiedStreamRecovery; expires: number }
    >();
    const pending = new Set<string>();
    const now = deps.now ?? Date.now;
    return {
        async acquire<T>(
            input: Input<T>,
        ): Promise<{ stream: T } | ClientStreamRecovery> {
            input.signal.throwIfAborted();
            // Web uses UUIDv4; Android uses 24 random bytes encoded as base64url.
            if (
                !input.sessionId ||
                !/^(?:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|[A-Za-z0-9_-]{32})$/i.test(
                    input.sessionId,
                )
            )
                return { stream: await input.original(input.signal) };
            const key = `${input.userId}:${input.sessionId}:${input.videoId}`;
            const acquisitionStart = now();
            let metadata: RecordingRequest | null = null;
            const reportExhausted = (
                httpStatus: number | undefined,
                reason: AlternateFailure | undefined,
                errorCode?: string,
            ) => {
                if (!deps.exhausted || !input.sessionId) return;
                void Promise.resolve()
                    .then(() =>
                        deps.exhausted!(
                            input.userId,
                            input.sessionId!,
                            input.videoId,
                            {
                                httpStatus,
                                reason,
                                errorCode,
                                elapsedMs: now() - acquisitionStart,
                                title: metadata?.title,
                                artist: metadata?.artists[0],
                            },
                        ),
                    )
                    .catch(() => {
                        // Diagnostic delivery is best-effort and stays off the playback path.
                    });
            };
            for (const [id, value] of bindings)
                if (value.expires <= now()) bindings.delete(id);
            const bound = bindings.get(key);
            if (bound) {
                const recovery = bound.recovery;
                if (!recovery)
                    return { stream: await input.original(input.signal) };
                if ("youtubeVideoId" in recovery)
                    return {
                        stream: await input.original(
                            input.signal,
                            recovery.youtubeVideoId,
                        ),
                    };
                return "redirect" in recovery
                    ? { redirect: recovery.redirect }
                    : recovery;
            }
            if (bindings.size >= 2000 || pending.size >= 64 || pending.has(key))
                throw new MusicSourceError("busy", 3);
            pending.add(key);
            const cutoff = new AbortController();
            let cutoffTimer: NodeJS.Timeout | undefined;
            try {
                if (input.range && !/^bytes=0-\d*$/.test(input.range)) {
                    const stream = await input.original(input.signal);
                    input.signal.throwIfAborted();
                    bindings.set(key, { expires: now() + 3_600_000 });
                    return { stream };
                }
                const timeout = Object.assign(
                    new Error("Playback startup timed out"),
                    {
                        response: {
                            status: 503,
                            headers: { "retry-after": "1" },
                        },
                    },
                );
                const expired = new Promise<never>((_, reject) => {
                    if (deps.initialDeadlineMs === undefined) return;
                    cutoffTimer = setTimeout(() => {
                        reject(timeout);
                        cutoff.abort(timeout);
                    }, deps.initialDeadlineMs).unref();
                });
                const discoverySignal = AbortSignal.any([
                    input.signal,
                    cutoff.signal,
                ]);
                const initial: [MusicStreamRequest?] = input.initialRequest
                    ? [input.initialRequest]
                    : [];
                const preferredRequest = deps.raceInitialSources
                    ? null
                    : deps.resolvePreferred?.(
                          input.userId,
                          input.videoId,
                          discoverySignal,
                          ...initial,
                      );
                const preferred = preferredRequest
                    ? await Promise.race([preferredRequest, expired])
                    : null;
                discoverySignal.throwIfAborted();
                if (preferred) {
                    const recovery = { redirect: preferred.streamPath };
                    bindings.set(key, { recovery, expires: now() + 3_600_000 });
                    return recovery;
                }
                const enabled = deps.enabled
                    ? await Promise.race([
                          deps.enabled().catch(() => false),
                          expired,
                      ])
                    : true;
                const startup = new AbortController();
                const startedAt = now();
                let preparedAlternateTimer: NodeJS.Timeout | undefined;
                const alternate = new AbortController();
                const alternateSignal = AbortSignal.any([
                    discoverySignal,
                    alternate.signal,
                ]);
                type Outcome =
                    | { kind: "stream"; stream: T }
                    | { kind: "error"; error: unknown }
                    | {
                          kind: "alternate";
                          playback: AlternatePlayback | null;
                      };
                let completeAlternate!: (
                    outcome: Extract<Outcome, { kind: "alternate" }>,
                ) => void;
                const alternateResult = new Promise<Outcome>((finish) => {
                    let pending =
                        deps.raceInitialSources && deps.resolvePreferred
                            ? 2
                            : 1;
                    completeAlternate = (outcome) => {
                        if (outcome.playback) {
                            if (
                                alternateSignal.aborted ||
                                resolvedAlternate.playback
                            ) {
                                deps.discardAlternate?.(
                                    input.userId,
                                    outcome.playback,
                                );
                                return;
                            }
                            resolvedAlternate.playback = outcome.playback;
                        } else if (--pending) return;
                        finish(outcome);
                    };
                });
                let alternateFailure: AlternateFailure | undefined;
                const resolvedAlternate: {
                    playback: AlternatePlayback | null;
                } = { playback: null };
                let alternateRetained = false;
                let alternateStarted = false;
                const startAlternate = () => {
                    if (alternateStarted || alternateSignal.aborted) return;
                    alternateStarted = true;
                    if (deps.raceInitialSources && deps.resolvePreferred) {
                        void Promise.resolve()
                            .then(() =>
                                deps.resolvePreferred!(
                                    input.userId,
                                    input.videoId,
                                    alternateSignal,
                                    ...initial,
                                ),
                            )
                            .then(
                                (playback) =>
                                    completeAlternate({
                                        kind: "alternate",
                                        playback,
                                    }),
                                () =>
                                    completeAlternate({
                                        kind: "alternate",
                                        playback: null,
                                    }),
                            );
                    }
                    void Promise.resolve()
                        .then(async () => {
                            alternateSignal.throwIfAborted();
                            const recording = await deps.recording(
                                input.videoId,
                            );
                            alternateSignal.throwIfAborted();
                            if (!recording) {
                                alternateFailure = "missing_metadata";
                                return null;
                            }
                            metadata = recording;
                            const playback = await deps.resolve(
                                input.userId,
                                recording,
                                alternateSignal,
                                ...initial,
                            );
                            if (playback && alternateSignal.aborted) {
                                deps.discardAlternate?.(input.userId, playback);
                                return null;
                            }
                            if (!playback)
                                alternateFailure = "no_playable_match";
                            return playback;
                        })
                        .then(
                            (playback) =>
                                completeAlternate({
                                    kind: "alternate",
                                    playback,
                                }),
                            () => {
                                alternateFailure = "resolver_error";
                                completeAlternate({
                                    kind: "alternate",
                                    playback: null,
                                });
                            },
                        );
                };
                const timer = enabled
                    ? setTimeout(
                          () =>
                              startup.abort(
                                  new MusicSourceError("unavailable"),
                              ),
                          deps.primaryTimeoutMs ?? 60_000,
                      ).unref()
                    : undefined;
                const primarySignal = enabled
                    ? AbortSignal.any([input.signal, startup.signal])
                    : input.signal;
                if (enabled && deps.raceInitialSources) startAlternate();
                const fallbackTimer =
                    enabled && !deps.raceInitialSources
                        ? setTimeout(
                              startAlternate,
                              deps.fallbackDelayMs ?? 6_000,
                          ).unref()
                        : undefined;
                let cancel = () => {};
                const cancelled = new Promise<never>((_, reject) => {
                    cancel = () => reject(input.signal.reason);
                    input.signal.addEventListener("abort", cancel, {
                        once: true,
                    });
                    if (input.signal.aborted) cancel();
                });
                const primary = Promise.resolve()
                    .then(async () => {
                        primarySignal.throwIfAborted();
                        const stream = await input.original(primarySignal);
                        if (enabled && deps.raceInitialSources)
                            await input.probeOriginal?.(stream, primarySignal);
                        return stream;
                    })
                    .then<Outcome, Outcome>(
                        (stream) => ({ kind: "stream", stream }),
                        (error: unknown) => ({ kind: "error", error }),
                    );
                let primaryWon = false;
                const verifiedController = new AbortController();
                let verifiedWon = false;
                let verifiedLease: AlternatePlayback | undefined;
                try {
                    let waiting = [primary, alternateResult, cancelled];
                    let primaryFailure:
                        | {
                              error: unknown;
                              errorCode?: string;
                              status?: number;
                          }
                        | undefined;
                    let result: { stream: T } | ClientStreamRecovery;
                    let selectedRecovery: VerifiedStreamRecovery | undefined;
                    for (;;) {
                        const outcome = await Promise.race([
                            ...waiting,
                            expired,
                        ]);
                        if (outcome.kind === "stream") {
                            primaryWon = true;
                            result = { stream: outcome.stream };
                            break;
                        }
                        if (outcome.kind === "alternate") {
                            if (outcome.playback) {
                                // Wait for the primary status so 404 can prefer
                                // a verified version and restricted responses stay final.
                                if (
                                    deps.recoverVerified &&
                                    !deps.raceInitialSources &&
                                    !primaryFailure
                                ) {
                                    if (
                                        deps.preparedAlternateDeadlineMs !==
                                        undefined
                                    ) {
                                        preparedAlternateTimer = setTimeout(
                                            () =>
                                                startup.abort(
                                                    new MusicSourceError(
                                                        "unavailable",
                                                    ),
                                                ),
                                            Math.max(
                                                0,
                                                startedAt +
                                                    deps.preparedAlternateDeadlineMs -
                                                    now(),
                                            ),
                                        ).unref();
                                    }
                                    waiting = [primary, cancelled];
                                    continue;
                                }
                                result = {
                                    redirect: outcome.playback.streamPath,
                                };
                                break;
                            }
                            if (primaryFailure) {
                                input.signal.throwIfAborted();
                                log.warn(
                                    "YouTube playback fallback exhausted",
                                    {
                                        status: primaryFailure.status,
                                        reason: alternateFailure,
                                    },
                                );
                                reportExhausted(
                                    primaryFailure.status,
                                    alternateFailure,
                                    primaryFailure.errorCode,
                                );
                                throw primaryFailure.error;
                            }
                            waiting = [primary, cancelled];
                            continue;
                        }
                        clearTimeout(timer);
                        const { error } = outcome;
                        const status = getHttpErrorStatus(error);
                        if (
                            [404, 502, 503, 504].includes(status ?? 0) &&
                            deps.recoverVerified
                        ) {
                            const recoverVerified = deps.recoverVerified;
                            clearTimeout(fallbackTimer);
                            const raceCatalog =
                                enabled &&
                                (status !== 404 || deps.raceInitialSources);
                            if (raceCatalog) startAlternate();
                            try {
                                // A miss must not win. If recovery misses first the normal
                                // fallback below still awaits the same in-flight catalog.
                                const verified = withTimeout(
                                    () =>
                                        acquireVerifiedRecovery(
                                            {
                                                ...input,
                                                signal: AbortSignal.any([
                                                    input.signal,
                                                    verifiedController.signal,
                                                ]),
                                            },
                                            recoverVerified,
                                            status === 404,
                                            AbortSignal.any([
                                                discoverySignal,
                                                verifiedController.signal,
                                            ]),
                                            (playback) => {
                                                if (
                                                    verifiedController.signal
                                                        .aborted
                                                )
                                                    deps.discardAlternate?.(
                                                        input.userId,
                                                        playback,
                                                    );
                                                else verifiedLease = playback;
                                            },
                                        ),
                                    recoveryBudgetMs,
                                    "verified recording recovery",
                                    log,
                                );
                                const winner = await Promise.race([
                                    verified,
                                    ...(raceCatalog
                                        ? [
                                              alternateResult.then(
                                                  (outcome) => {
                                                      if (
                                                          outcome.kind !==
                                                              "alternate" ||
                                                          !outcome.playback
                                                      )
                                                          return verified;
                                                      const redirect = {
                                                          redirect:
                                                              outcome.playback
                                                                  .streamPath,
                                                      };
                                                      return {
                                                          candidate: redirect,
                                                          client: redirect,
                                                      };
                                                  },
                                              ),
                                          ]
                                        : []),
                                    cancelled,
                                    expired,
                                ]);
                                if (winner) {
                                    result = winner.client;
                                    selectedRecovery = winner.candidate;
                                    verifiedWon =
                                        "youtubeVideoId" in selectedRecovery ||
                                        ("redirect" in selectedRecovery &&
                                            !!selectedRecovery.leaseId);
                                    break;
                                }
                            } catch {
                                discoverySignal.throwIfAborted();
                                log.debug(
                                    "Verified recovery could not be opened",
                                );
                            }
                        }
                        if (!enabled) throw error;
                        const networkCode = (error as { code?: string } | null)
                            ?.code;
                        const errorCode = fallbackNetworkCodes.has(
                            networkCode ?? "",
                        )
                            ? networkCode
                            : startup.signal.aborted
                              ? "PRIMARY_TIMEOUT"
                              : undefined;
                        if (
                            !primarySignal.aborted &&
                            ![404, 429, 500, 502, 503, 504].includes(
                                status ?? 0,
                            ) &&
                            !errorCode
                        )
                            throw error;
                        primaryFailure = { error, status, errorCode };
                        startAlternate();
                        waiting = [alternateResult, cancelled];
                    }
                    input.signal.throwIfAborted();
                    alternateRetained =
                        resolvedAlternate.playback !== null &&
                        "redirect" in result &&
                        result.redirect ===
                            resolvedAlternate.playback.streamPath;
                    bindings.set(key, {
                        recovery:
                            selectedRecovery ??
                            ("redirect" in result ? result : undefined),
                        expires: now() + 3_600_000,
                    });
                    return result;
                } finally {
                    clearTimeout(timer);
                    clearTimeout(fallbackTimer);
                    clearTimeout(preparedAlternateTimer);
                    input.signal.removeEventListener("abort", cancel);
                    alternate.abort();
                    if (resolvedAlternate.playback && !alternateRetained)
                        deps.discardAlternate?.(
                            input.userId,
                            resolvedAlternate.playback,
                        );
                    if (!verifiedWon || input.signal.aborted) {
                        verifiedController.abort();
                        if (verifiedLease)
                            deps.discardAlternate?.(
                                input.userId,
                                verifiedLease,
                            );
                    }
                    if (!primaryWon) startup.abort();
                }
            } finally {
                clearTimeout(cutoffTimer);
                pending.delete(key);
            }
        },
    };
}
