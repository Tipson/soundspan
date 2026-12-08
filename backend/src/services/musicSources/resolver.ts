import { waitForInitialStreamAudio } from "../../utils/waitForInitialStreamAudio";
import { randomBytes } from "node:crypto";
import { chooseClosestRecording, matchesRecording } from "./matcher";
import { createMusicSourceUsage } from "./usage";
import {
    MusicSourceError,
    type MusicSourceAdapter,
    type MusicSource,
    type MusicSourceStream,
    type MusicStreamRequest,
    type RecordingRequest,
    type VerifiedMusicSourceRecording,
} from "./types";

interface Options {
    connections(): Promise<MusicSourceAdapter[]>;
    now?: () => number;
    maxStreams?: number;
    /** Optional shared metadata writer, fed only by exact lookup and a successful audio probe. */
    recordVerified?(
        input: VerifiedMusicSourceRecording,
        signal: AbortSignal,
        budgetMs: number,
    ): Promise<void>;
}
interface Lease {
    userId: string;
    provider: MusicSource;
    trackId: string;
    version: number;
    expiresAt: number;
    validator: string;
    total: string;
}
function representation(response: MusicSourceStream) {
    const etag = response.headers.etag;
    const validator = etag?.startsWith('"')
        ? etag
        : response.headers["last-modified"];
    const total =
        response.status === 206
            ? /^bytes \d+-\d+\/(\d+)$/.exec(
                  response.headers["content-range"] ?? "",
              )?.[1]
            : response.headers["content-length"];
    if (
        !validator ||
        !total ||
        !Number.isSafeInteger(Number(total)) ||
        Number(total) <= 0
    )
        throw new MusicSourceError("unsupported_stream");
    return { validator, total };
}
async function readProbe(response: MusicSourceStream, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        const dispose = () => {
            signal.removeEventListener("abort", abort);
            response.data.removeListener("data", data);
            response.data.removeListener("end", empty);
            response.data.removeListener("error", failure);
            response.data.on("error", () => {});
            response.data.destroy();
        };
        const data = (bytes: Buffer) => {
            if (bytes.length) {
                dispose();
                resolve();
            }
        };
        const empty = () => {
            dispose();
            reject(new MusicSourceError("unavailable"));
        };
        const failure = () => {
            dispose();
            reject(new MusicSourceError("unavailable"));
        };
        const abort = () => {
            dispose();
            reject(signal.reason);
        };
        if (signal.aborted) {
            abort();
            return;
        }
        signal.addEventListener("abort", abort, { once: true });
        response.data
            .once("end", empty)
            .once("error", failure)
            .on("data", data);
    });
}
/** Resolve exact recordings and own bounded, user-bound transport leases. */
export function createMusicSourceResolver(options: Options) {
    const now = options.now ?? Date.now;
    const usage = createMusicSourceUsage(now());
    const leases = new Map<string, Lease>();
    const prepared = new Map<
        string,
        {
            request: MusicStreamRequest;
            response: MusicSourceStream;
            release(consume: boolean): void;
        }
    >();
    function releasePrepared(id: string) {
        prepared.get(id)?.release(false);
    }
    const circuits = new Map<string, { until: number; code: string }>();
    const active = new Map<string, number>();
    const controllers = new Map<MusicSource, Set<AbortController>>();
    let revision = 0;
    type ConnectionOutcome =
        | { connections: MusicSourceAdapter[] }
        | { error: unknown };
    let connectionRead:
        | {
              revision: number;
              waiters: Set<(outcome: ConnectionOutcome) => void>;
          }
        | undefined;
    function startConnectionRead() {
        const read = {
            revision,
            waiters: new Set<(outcome: ConnectionOutcome) => void>(),
        };
        connectionRead = read;
        const finish = (outcome: ConnectionOutcome) => {
            if (connectionRead === read) connectionRead = undefined;
            for (const settle of read.waiters) settle(outcome);
            read.waiters.clear();
        };
        void Promise.resolve()
            .then(() => options.connections())
            .then(
                (connections) => finish({ connections }),
                (error: unknown) => finish({ error }),
            );
        return read;
    }
    /** Coalesce only the pending service-config read; each caller retains its own deadline. */
    function readConnections(
        signal: AbortSignal,
    ): Promise<MusicSourceAdapter[]> {
        signal.throwIfAborted();
        const read = connectionRead ?? startConnectionRead();
        return new Promise((resolve, reject) => {
            const abort = () => {
                read.waiters.delete(settle);
                signal.removeEventListener("abort", abort);
                reject(signal.reason);
            };
            const settle = (outcome: ConnectionOutcome) => {
                read.waiters.delete(settle);
                signal.removeEventListener("abort", abort);
                if (signal.aborted) reject(signal.reason);
                else if ("error" in outcome) reject(outcome.error);
                else if (read.revision !== revision)
                    reject(new MusicSourceError("lease_expired"));
                else resolve(outcome.connections);
            };
            read.waiters.add(settle);
            signal.addEventListener("abort", abort, { once: true });
        });
    }
    function lifetime(provider: MusicSource, parent: AbortSignal) {
        const controller = new AbortController();
        const group = controllers.get(provider) ?? new Set<AbortController>();
        group.add(controller);
        controllers.set(provider, group);
        return {
            signal: AbortSignal.any([parent, controller.signal]),
            dispose: () => {
                group.delete(controller);
                if (!group.size) controllers.delete(provider);
            },
        };
    }
    const keyOf = (source: MusicSourceAdapter) =>
        `${source.provider}:${source.version}`;
    const maxStreams = options.maxStreams ?? 8;
    let resolving = 0;
    function failed(key: string, error: unknown) {
        if (!(error instanceof MusicSourceError)) return;
        if (
            [
                "provider_challenge",
                "rate_limit",
                "auth_required",
                "entitlement_required",
            ].includes(error.code)
        ) {
            circuits.set(key, {
                until:
                    now() +
                    Math.max(30, Math.min(900, error.retryAfter)) * 1000,
                code: error.code,
            });
        }
    }
    const available = (source: MusicSourceAdapter) =>
        source.enabled && (circuits.get(keyOf(source))?.until ?? 0) <= now();
    function prune() {
        for (const [key, value] of leases)
            if (value.expiresAt <= now()) {
                releasePrepared(key);
                leases.delete(key);
            }
        for (const [key, value] of circuits)
            if (value.until <= now()) circuits.delete(key);
    }
    async function recordVerified(
        input: VerifiedMusicSourceRecording,
        parent: AbortSignal,
        remainingMs: number,
    ) {
        const budgetMs = Math.min(500, Math.floor(remainingMs - 50));
        if (!options.recordVerified || budgetMs < 50) return;
        parent.throwIfAborted();
        const timeout = new AbortController();
        const signal = AbortSignal.any([parent, timeout.signal]);
        const timer = setTimeout(() => timeout.abort(), budgetMs).unref();
        let aborted = () => {};
        const cancelled = new Promise<never>((_, reject) => {
            aborted = () => reject(signal.reason);
            if (signal.aborted) aborted();
            else signal.addEventListener("abort", aborted, { once: true });
        });
        try {
            await Promise.race([
                Promise.resolve().then(() => {
                    signal.throwIfAborted();
                    return options.recordVerified!(input, signal, budgetMs);
                }),
                cancelled,
            ]);
        } catch {
            // Optional shared metadata cannot turn a probed recording into a provider failure.
        } finally {
            clearTimeout(timer);
            signal.removeEventListener("abort", aborted);
        }
        parent.throwIfAborted();
    }
    return {
        async resolve(
            userId: string,
            wanted: RecordingRequest | null,
            signal: AbortSignal,
            provider?: MusicSource,
            selectedTrackId?: string,
            initialRequest?: MusicStreamRequest,
        ) {
            signal.throwIfAborted();
            if (!wanted && (!provider || !selectedTrackId))
                throw new MusicSourceError("invalid_request");
            if (
                selectedTrackId !== undefined &&
                (!provider || !selectedTrackId)
            )
                throw new MusicSourceError("invalid_request");
            prune();
            if (resolving >= 2 || leases.size >= 1000)
                throw new MusicSourceError("busy", 5);
            resolving++;
            try {
                const startedAt = performance.now();
                const deadline = AbortSignal.any([
                    signal,
                    AbortSignal.timeout(16_000),
                ]);
                const generation = revision;
                const connections = await readConnections(deadline);
                if (generation !== revision)
                    throw new MusicSourceError("lease_expired");
                const eligible = connections.filter(
                    (source) =>
                        available(source) &&
                        (!provider || source.provider === provider),
                );
                const winner = new AbortController();
                const attempt = async (source: MusicSourceAdapter) => {
                    const operation = lifetime(
                        source.provider,
                        AbortSignal.any([deadline, winner.signal]),
                    );
                    usage.resolutionStarted(source.provider);
                    let probe: MusicSourceStream | undefined;
                    const transport = new AbortController();
                    const abortOpen = () =>
                        transport.abort(operation.signal.reason);
                    try {
                        const observedAt = new Date(now());
                        const selected = selectedTrackId
                            ? await source.lookup(
                                  selectedTrackId,
                                  operation.signal,
                              )
                            : null;
                        const candidates = selectedTrackId
                            ? selected?.id === selectedTrackId
                                ? [selected]
                                : []
                            : await source.search(
                                  `${wanted!.artists.join(" ")} ${wanted!.title}`,
                                  operation.signal,
                              );
                        operation.signal.throwIfAborted();
                        const matches = [
                            ...new Map(
                                candidates
                                    .filter(
                                        (c) =>
                                            c.provider === source.provider &&
                                            matchesRecording(wanted ?? c, c),
                                    )
                                    .map((c) => [c.id, c]),
                            ).values(),
                        ];
                        const candidate = chooseClosestRecording(
                            wanted,
                            matches,
                        );
                        if (!candidate) {
                            usage.resolutionFinished(
                                source.provider,
                                "noMatch",
                            );
                            return null;
                        }
                        const prepare =
                            initialRequest && prepared.size < 16
                                ? initialRequest
                                : undefined;
                        operation.signal.throwIfAborted();
                        operation.signal.addEventListener("abort", abortOpen, {
                            once: true,
                        });
                        probe = await source.open(
                            candidate.id,
                            prepare ?? { range: "bytes=0-0" },
                            transport.signal,
                        );
                        if (
                            probe.status !==
                            (prepare && !prepare.range ? 200 : 206)
                        )
                            throw new MusicSourceError("unsupported_stream");
                        const identity = representation(probe);
                        if (prepare)
                            await waitForInitialStreamAudio(
                                probe.data,
                                operation.signal,
                            );
                        else await readProbe(probe, operation.signal);
                        operation.signal.throwIfAborted();
                        if (selectedTrackId && selected) {
                            await recordVerified(
                                {
                                    provider: source.provider,
                                    providerTrackId: selectedTrackId,
                                    connectionVersion: source.version,
                                    recording: candidate,
                                    observedAt,
                                },
                                operation.signal,
                                16_000 - (performance.now() - startedAt),
                            );
                        }
                        // Awaiting even a skipped optional writer yields to owner cancellation.
                        operation.signal.throwIfAborted();
                        if (leases.size >= 1000)
                            throw new MusicSourceError("busy", 5);
                        const leaseId = randomBytes(24).toString("hex");
                        const expiresAt = now() + 3_600_000;
                        leases.set(leaseId, {
                            userId,
                            provider: source.provider,
                            trackId: candidate.id,
                            version: source.version,
                            expiresAt,
                            ...identity,
                        });
                        if (prepare && prepared.size < 16) {
                            const response = probe;
                            const cleanup = (consume: boolean) => {
                                clearTimeout(timer);
                                prepared.delete(leaseId);
                                response.data
                                    .off("close", closed)
                                    .off("error", closed);
                                if (!consume) response.data.destroy();
                            };
                            const closed = () => cleanup(false);
                            const timer = setTimeout(closed, 5_000).unref();
                            prepared.set(leaseId, {
                                request: prepare,
                                response,
                                release: cleanup,
                            });
                            response.data
                                .once("close", closed)
                                .once("error", closed);
                            probe = undefined;
                            operation.signal.removeEventListener(
                                "abort",
                                abortOpen,
                            );
                        }
                        usage.resolutionFinished(source.provider, "selected");
                        winner.abort();
                        return {
                            leaseId,
                            provider: source.provider,
                            expiresAt,
                            streamPath: `/api/music-sources/leases/${leaseId}/stream`,
                        };
                    } catch (error) {
                        usage.resolutionFinished(
                            source.provider,
                            signal.aborted ||
                                (operation.signal.aborted && !deadline.aborted)
                                ? "resolutionCancelled"
                                : "resolutionFailed",
                            error,
                        );
                        if (!operation.signal.aborted)
                            failed(keyOf(source), error);
                        return null;
                    } finally {
                        operation.signal.removeEventListener(
                            "abort",
                            abortOpen,
                        );
                        probe?.data.destroy();
                        operation.dispose();
                    }
                };
                try {
                    return await Promise.any(
                        eligible.map(async (source) => {
                            const playback = await attempt(source);
                            if (!playback)
                                throw new MusicSourceError("unavailable");
                            return playback;
                        }),
                    );
                } catch {
                    deadline.throwIfAborted();
                    return null;
                }
            } finally {
                resolving--;
            }
        },
        async open(
            userId: string,
            leaseId: string,
            request: MusicStreamRequest,
            signal: AbortSignal,
        ) {
            signal.throwIfAborted();
            const lease = leases.get(leaseId);
            if (!lease || lease.userId !== userId)
                throw new MusicSourceError("not_found");
            if (lease.expiresAt <= now()) {
                releasePrepared(leaseId);
                leases.delete(leaseId);
                throw new MusicSourceError("lease_expired");
            }
            const generation = revision;
            const source = (
                await readConnections(
                    AbortSignal.any([signal, AbortSignal.timeout(16_000)]),
                )
            ).find(
                (s) =>
                    s.provider === lease.provider &&
                    s.enabled &&
                    s.version === lease.version,
            );
            if (generation !== revision)
                throw new MusicSourceError("lease_expired");
            if (!source) throw new MusicSourceError("lease_expired");
            const key = keyOf(source);
            if (!available(source) || (active.get(key) ?? 0) >= maxStreams)
                throw new MusicSourceError("busy", 5);
            signal.throwIfAborted();
            active.set(key, (active.get(key) ?? 0) + 1);
            const operation = lifetime(source.provider, signal);
            signal = operation.signal;
            let released = false;
            let outcomeRecorded = false;
            usage.streamStarted(source.provider);
            const recordOutcome = (
                outcome: "streamCompleted" | "streamFailed" | "streamCancelled",
                error?: unknown,
            ) => {
                if (outcomeRecorded) return;
                outcomeRecorded = true;
                usage.streamFinished(source.provider, outcome, error);
            };
            const release = () => {
                if (!released) {
                    released = true;
                    const remaining = (active.get(key) ?? 1) - 1;
                    if (remaining > 0) active.set(key, remaining);
                    else active.delete(key);
                    operation.dispose();
                }
            };
            try {
                const waiting = prepared.get(leaseId);
                const reuse =
                    waiting &&
                    !waiting.response.data.destroyed &&
                    !request.head &&
                    waiting.request.range === request.range &&
                    (!request.ifRange || request.ifRange === lease.validator);
                waiting?.release(Boolean(reuse));
                const response = reuse
                    ? waiting.response
                    : await source.open(
                          lease.trackId,
                          {
                              ...request,
                              ...(request.range
                                  ? { ifRange: lease.validator }
                                  : {}),
                          },
                          signal,
                      );
                if (signal.aborted) {
                    response.data.destroy();
                    signal.throwIfAborted();
                }
                if (response.status !== 416) {
                    try {
                        const identity = representation(response);
                        if (
                            identity.validator !== lease.validator ||
                            identity.total !== lease.total
                        )
                            throw new MusicSourceError("lease_expired");
                    } catch (error) {
                        response.data.destroy();
                        throw error;
                    }
                }
                const abort = () => response.data.destroy();
                signal.addEventListener("abort", abort, { once: true });
                const done = (
                    outcome:
                        | "streamCompleted"
                        | "streamFailed"
                        | "streamCancelled",
                    error?: unknown,
                ) => {
                    recordOutcome(outcome, error);
                    signal.removeEventListener("abort", abort);
                    release();
                };
                response.data
                    .once("end", () => done("streamCompleted"))
                    .once("close", () =>
                        done(
                            signal.aborted
                                ? "streamCancelled"
                                : response.data.readableEnded
                                  ? "streamCompleted"
                                  : "streamFailed",
                        ),
                    )
                    .once("error", (error) =>
                        done(
                            signal.aborted ? "streamCancelled" : "streamFailed",
                            error,
                        ),
                    );
                if (response.data.destroyed || response.data.readableEnded)
                    done(
                        signal.aborted
                            ? "streamCancelled"
                            : response.data.readableEnded
                              ? "streamCompleted"
                              : "streamFailed",
                    );
                return response;
            } catch (error) {
                recordOutcome(
                    signal.aborted ? "streamCancelled" : "streamFailed",
                    error,
                );
                release();
                failed(key, error);
                throw error;
            }
        },
        discardLease(userId: string, leaseId: string) {
            if (leases.get(leaseId)?.userId === userId) {
                releasePrepared(leaseId);
                leases.delete(leaseId);
            }
        },
        revokeUser(userId: string) {
            for (const [id, lease] of leases)
                if (lease.userId === userId) {
                    releasePrepared(id);
                    leases.delete(id);
                }
        },
        revokeProvider(provider: MusicSource) {
            revision++;
            for (const [id, lease] of leases)
                if (lease.provider === provider) {
                    releasePrepared(id);
                    leases.delete(id);
                }
            for (const controller of controllers.get(provider) ?? [])
                controller.abort(new MusicSourceError("lease_expired"));
        },
        health() {
            prune();
            return {
                usage: usage.snapshot(),
                activeStreams: Object.fromEntries(active),
                circuits: [...circuits].map(([connection, state]) => ({
                    connection,
                    ...state,
                })),
                leases: leases.size,
            };
        },
    };
}
