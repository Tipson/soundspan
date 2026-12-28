import { waitForInitialStreamAudio } from "../../utils/waitForInitialStreamAudio";
import { randomBytes } from "node:crypto";
import { Transform } from "node:stream";
import { chooseClosestRecording, matchesRecording } from "./matcher";
import { createMusicSourceUsage } from "./usage";
import { createResolutionSingleFlight } from "./resolutionSingleFlight";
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
    /**
     * Separate speculative probe budget. Preload coalescing never consumes
     * foreground resolution slots, so cold playback cannot wait behind warmup.
     */
    preloadSlots?: number;
}
interface Lease {
    userId: string;
    provider: MusicSource;
    trackId: string;
    version: number;
    expiresAt: number;
    validator: string;
    total: string;
    speculative: boolean;
}
/** Immutable readiness descriptor for one selected recording; never a stream. */
interface PlaybackLease {
    leaseId: string;
    provider: MusicSource;
    expiresAt: number;
    streamPath: string;
}
/** Per-attempt inputs shared by foreground resolve and speculative preload. */
interface AttemptContext {
    userId: string;
    wanted: RecordingRequest | null;
    selectedTrackId?: string;
    initialRequest?: MusicStreamRequest;
    startedAt: number;
    deadline: AbortSignal;
    /** Caller cancellation, distinct from the shared deadline. */
    parent: AbortSignal;
    winner: AbortController;
    speculative?: boolean;
    userRevision?: { valid: boolean };
    generation: number;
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
    const readinessLeases = new Map<string, Lease>();
    // Keep an owner's token while waiters or uncooperative work remain.
    // Revocation invalidates it until the final reference settles.
    const ownerRevisions = new Map<string, { valid: boolean; refs: number }>();
    function releaseOwner(id: string, owner: { valid: boolean; refs: number }) {
        owner.refs--;
        if (!owner.refs && ownerRevisions.get(id) === owner)
            ownerRevisions.delete(id);
    }
    const getLease = (id: string) => leases.get(id) ?? readinessLeases.get(id);
    const deleteLease = (id: string) => {
        leases.delete(id);
        readinessLeases.delete(id);
    };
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
    const activePreloads = new Map<string, number>();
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
    /** Speculative exact probes coalesce apart from the foreground budget. */
    const speculative = createResolutionSingleFlight<PlaybackLease | null>(
        options.preloadSlots ?? 16,
    );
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
        for (const [key, value] of readinessLeases)
            if (value.expiresAt <= now()) readinessLeases.delete(key);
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
    async function attempt(
        context: AttemptContext,
        source: MusicSourceAdapter,
    ): Promise<PlaybackLease | null> {
        const operation = lifetime(
            source.provider,
            AbortSignal.any([context.deadline, context.winner.signal]),
        );
        if (!context.speculative) usage.resolutionStarted(source.provider);
        let probe: MusicSourceStream | undefined;
        const transport = new AbortController();
        const abortOpen = () => transport.abort(operation.signal.reason);
        try {
            const observedAt = new Date(now());
            const selected = context.selectedTrackId
                ? await source.lookup(context.selectedTrackId, operation.signal)
                : null;
            const candidates = context.selectedTrackId
                ? selected?.id === context.selectedTrackId
                    ? [selected]
                    : []
                : await source.search(
                      `${context.wanted!.artists.join(" ")} ${context.wanted!.title}`,
                      operation.signal,
                  );
            operation.signal.throwIfAborted();
            const matches = [
                ...new Map(
                    candidates
                        .filter(
                            (c) =>
                                c.provider === source.provider &&
                                matchesRecording(context.wanted ?? c, c),
                        )
                        .map((c) => [c.id, c]),
                ).values(),
            ];
            const candidate = chooseClosestRecording(context.wanted, matches);
            if (!candidate) {
                if (!context.speculative)
                    usage.noMatch(
                        source.provider,
                        matches.length
                            ? "ambiguous"
                            : candidates.length
                              ? "rejected"
                              : "empty",
                    );
                return null;
            }
            const prepare =
                context.initialRequest && prepared.size < 16
                    ? context.initialRequest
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
            // An unbounded range from byte zero also requests the whole file.
            // Some CDNs serve it as 200 even though bounded probes return 206.
            const fullStart =
                prepare?.range === "bytes=0-" &&
                probe.status === 200 &&
                probe.headers["content-range"] === undefined;
            if (
                !fullStart &&
                probe.status !== (prepare && !prepare.range ? 200 : 206)
            )
                throw new MusicSourceError("unsupported_stream");
            if (
                context.speculative &&
                !/^bytes 0-0\/\d+$/.test(probe.headers["content-range"] ?? "")
            )
                throw new MusicSourceError("unsupported_stream");
            const identity = representation(probe);
            if (prepare)
                await waitForInitialStreamAudio(probe.data, operation.signal);
            else await readProbe(probe, operation.signal);
            operation.signal.throwIfAborted();
            if (!context.speculative && context.selectedTrackId && selected) {
                await recordVerified(
                    {
                        provider: source.provider,
                        providerTrackId: context.selectedTrackId,
                        connectionVersion: source.version,
                        recording: candidate,
                        observedAt,
                    },
                    operation.signal,
                    16_000 - (performance.now() - context.startedAt),
                );
            }
            // Awaiting even a skipped optional writer yields to owner cancellation.
            operation.signal.throwIfAborted();
            if (
                context.generation !== revision ||
                (context.speculative && !context.userRevision?.valid)
            )
                throw new MusicSourceError("lease_expired");
            const target = context.speculative ? readinessLeases : leases;
            if (target.size >= (context.speculative ? 128 : 1000))
                throw new MusicSourceError("busy", 5);
            const leaseId = randomBytes(24).toString("hex");
            const expiresAt =
                now() + (context.speculative ? 30_000 : 3_600_000);
            target.set(leaseId, {
                speculative: Boolean(context.speculative),
                userId: context.userId,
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
                    response.data.off("close", closed).off("error", closed);
                    if (!consume) response.data.destroy();
                };
                const closed = () => cleanup(false);
                const timer = setTimeout(closed, 5_000).unref();
                prepared.set(leaseId, {
                    request: prepare,
                    response,
                    release: cleanup,
                });
                response.data.once("close", closed).once("error", closed);
                probe = undefined;
                operation.signal.removeEventListener("abort", abortOpen);
            }
            if (!context.speculative)
                usage.resolutionFinished(source.provider, "selected");
            context.winner.abort();
            return {
                leaseId,
                provider: source.provider,
                expiresAt,
                streamPath: `/api/music-sources/leases/${leaseId}/stream`,
            };
        } catch (error) {
            if (!context.speculative)
                usage.resolutionFinished(
                    source.provider,
                    context.parent.aborted ||
                        (operation.signal.aborted && !context.deadline.aborted)
                        ? "resolutionCancelled"
                        : "resolutionFailed",
                    error,
                );
            if (!context.speculative && !operation.signal.aborted)
                failed(keyOf(source), error);
            return null;
        } finally {
            operation.signal.removeEventListener("abort", abortOpen);
            probe?.data.destroy();
            operation.dispose();
        }
    }
    /** Race the eligible connections for one immutable lease descriptor. */
    async function raceExact(
        context: AttemptContext,
        eligible: MusicSourceAdapter[],
    ): Promise<PlaybackLease | null> {
        if (context.speculative) {
            const results = await Promise.all(
                eligible.map((source) => attempt(context, source)),
            );
            return results.find((result) => result !== null) ?? null;
        }
        try {
            return await Promise.any(
                eligible.map(async (source) => {
                    const playback = await attempt(context, source);
                    if (!playback) throw new MusicSourceError("unavailable");
                    return playback;
                }),
            );
        } catch {
            context.deadline.throwIfAborted();
            return null;
        }
    }
    /** Speculative exact probe; the opened stream is always destroyed, never shared. */
    async function probeExact(
        userId: string,
        provider: MusicSource,
        selectedTrackId: string,
        parent: AbortSignal,
        ownerRevision: { valid: boolean },
        generation: number,
    ): Promise<PlaybackLease | null> {
        const startedAt = performance.now();
        const deadline = parent;
        // Keep the single-flight slot until an uncooperative config read settles.
        const connections = await options.connections();
        deadline.throwIfAborted();
        if (generation !== revision || !ownerRevision.valid)
            throw new MusicSourceError("lease_expired");
        const eligible = connections
            .filter(
                (source) => available(source) && source.provider === provider,
            )
            .slice(0, 1);
        const playback = await raceExact(
            {
                userId,
                wanted: null,
                selectedTrackId,
                startedAt,
                deadline,
                parent,
                speculative: true,
                generation,
                userRevision: ownerRevision,
                winner: new AbortController(),
            },
            eligible,
        );
        if (parent.aborted || generation !== revision || !ownerRevision.valid) {
            if (playback) readinessLeases.delete(playback.leaseId);
            parent.throwIfAborted();
            throw new MusicSourceError("lease_expired");
        }
        return playback;
    }
    return {
        /**
         * Speculative exact-recording readiness probe. Exact duplicate probes
         * coalesce on owner/source/representation; the descriptor is immutable
         * and the probe stream is never retained or handed to a subscriber.
         */
        preload(
            userId: string,
            provider: MusicSource,
            selectedTrackId: string,
            signal: AbortSignal,
        ): Promise<PlaybackLease | null> {
            signal.throwIfAborted();
            if (!provider || !selectedTrackId)
                throw new MusicSourceError("invalid_request");
            prune();
            let owner = ownerRevisions.get(userId);
            if (!owner) {
                owner = { valid: true, refs: 0 };
                ownerRevisions.set(userId, owner);
            }
            if (!owner.valid) throw new MusicSourceError("lease_expired");
            owner.refs++;
            const currentOwner = owner;
            const generation = revision;
            const waiterSignal = AbortSignal.any([
                signal,
                AbortSignal.timeout(16_000),
            ]);
            return speculative
                .run(
                    {
                        principal: userId,
                        source: provider,
                        representation: JSON.stringify([
                            selectedTrackId,
                            generation,
                        ]),
                    },
                    waiterSignal,
                    async (workSignal) => {
                        currentOwner.refs++;
                        try {
                            return await probeExact(
                                userId,
                                provider,
                                selectedTrackId,
                                workSignal,
                                currentOwner,
                                generation,
                            );
                        } finally {
                            releaseOwner(userId, currentOwner);
                        }
                    },
                )
                .then((value) => {
                    waiterSignal.throwIfAborted();
                    const lease = value && getLease(value.leaseId);
                    if (
                        !currentOwner.valid ||
                        generation !== revision ||
                        (value && (!lease || lease.expiresAt <= now()))
                    )
                        throw new MusicSourceError("lease_expired");
                    return value && { ...value };
                })
                .finally(() => {
                    releaseOwner(userId, currentOwner);
                });
        },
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
                return await raceExact(
                    {
                        userId,
                        wanted,
                        selectedTrackId,
                        initialRequest,
                        startedAt,
                        deadline,
                        parent: signal,
                        generation,
                        winner: new AbortController(),
                    },
                    eligible,
                );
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
            const lease = getLease(leaseId);
            if (!lease || lease.userId !== userId)
                throw new MusicSourceError("not_found");
            if (lease.expiresAt <= now()) {
                releasePrepared(leaseId);
                deleteLease(leaseId);
                throw new MusicSourceError("lease_expired");
            }
            const range = lease.speculative
                ? /^bytes=(\d+)-(\d+)$/.exec(request.range ?? "")
                : null;
            if (
                lease.speculative &&
                (!range ||
                    request.head ||
                    Number(range[1]) > Number(range[2]) ||
                    Number(range[2]) > 65535 ||
                    Number(range[1]) >= Number(lease.total))
            )
                throw new MusicSourceError("invalid_request");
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
            if (
                generation !== revision ||
                getLease(leaseId) !== lease ||
                lease.expiresAt <= now()
            )
                throw new MusicSourceError("lease_expired");
            if (!source) throw new MusicSourceError("lease_expired");
            const key = keyOf(source);
            const budget = lease.speculative ? activePreloads : active;
            if (
                !available(source) ||
                (budget.get(key) ?? 0) >=
                    (lease.speculative
                        ? (options.preloadSlots ?? 16)
                        : maxStreams)
            )
                throw new MusicSourceError("busy", 5);
            signal.throwIfAborted();
            budget.set(key, (budget.get(key) ?? 0) + 1);
            const operation = lifetime(source.provider, signal);
            signal = operation.signal;
            let released = false;
            let outcomeRecorded = false;
            if (!lease.speculative) usage.streamStarted(source.provider);
            const recordOutcome = (
                outcome: "streamCompleted" | "streamFailed" | "streamCancelled",
                error?: unknown,
            ) => {
                if (outcomeRecorded) return;
                outcomeRecorded = true;
                if (!lease.speculative)
                    usage.streamFinished(source.provider, outcome, error);
            };
            const release = () => {
                if (!released) {
                    released = true;
                    const remaining = (budget.get(key) ?? 1) - 1;
                    if (remaining > 0) budget.set(key, remaining);
                    else budget.delete(key);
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
                if (getLease(leaseId) !== lease || lease.expiresAt <= now()) {
                    response.data.destroy();
                    throw new MusicSourceError("lease_expired");
                }
                if (lease.speculative) {
                    const contentRange = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
                        response.headers["content-range"] ?? "",
                    );
                    const start = Number(range![1]),
                        end = Number(range![2]);
                    if (
                        response.status !== 206 ||
                        !contentRange ||
                        Number(contentRange[1]) !== start ||
                        Number(contentRange[2]) !==
                            Math.min(end, Number(lease.total) - 1)
                    ) {
                        response.data.destroy();
                        throw new MusicSourceError("unsupported_stream");
                    }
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
                let returnResponse = response;
                if (lease.speculative) {
                    const upstream = response.data;
                    let remaining =
                        Math.min(Number(range![2]), Number(lease.total) - 1) -
                        Number(range![1]) +
                        1;
                    const bounded = new Transform({
                        transform(chunk: Buffer, _encoding, callback) {
                            const count = Math.min(remaining, chunk.length);
                            remaining -= count;
                            if (count) this.push(chunk.subarray(0, count));
                            if (!remaining) {
                                upstream.destroy();
                                this.push(null);
                            }
                            callback();
                        },
                        destroy(error, callback) {
                            upstream.destroy();
                            callback(error);
                        },
                    });
                    upstream.once("end", () => {
                        if (remaining > 0)
                            bounded.destroy(
                                new MusicSourceError("unavailable"),
                            );
                    });
                    upstream.once("error", (error) => bounded.destroy(error));
                    upstream.once("close", () => {
                        if (
                            remaining > 0 &&
                            !bounded.destroyed &&
                            !upstream.readableEnded
                        )
                            bounded.destroy(
                                new MusicSourceError("unavailable"),
                            );
                    });
                    upstream.pipe(bounded);
                    returnResponse = { ...response, data: bounded };
                }
                const abort = () => returnResponse.data.destroy();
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
                returnResponse.data
                    .once("end", () => done("streamCompleted"))
                    .once("close", () =>
                        done(
                            signal.aborted
                                ? "streamCancelled"
                                : returnResponse.data.readableEnded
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
                if (
                    returnResponse.data.destroyed ||
                    returnResponse.data.readableEnded
                )
                    done(
                        signal.aborted
                            ? "streamCancelled"
                            : returnResponse.data.readableEnded
                              ? "streamCompleted"
                              : "streamFailed",
                    );
                return returnResponse;
            } catch (error) {
                recordOutcome(
                    signal.aborted ? "streamCancelled" : "streamFailed",
                    error,
                );
                release();
                if (!lease.speculative) failed(key, error);
                throw error;
            }
        },
        discardLease(userId: string, leaseId: string) {
            if (getLease(leaseId)?.userId === userId) {
                releasePrepared(leaseId);
                deleteLease(leaseId);
            }
        },
        revokeUser(userId: string) {
            // Invalidate only this owner's in-flight preload generation.
            const owner = ownerRevisions.get(userId);
            if (owner) owner.valid = false;
            for (const [id, lease] of [...leases, ...readinessLeases])
                if (lease.userId === userId) {
                    releasePrepared(id);
                    deleteLease(id);
                }
        },
        revokeProvider(provider: MusicSource) {
            revision++;
            for (const [id, lease] of [...leases, ...readinessLeases])
                if (lease.provider === provider) {
                    releasePrepared(id);
                    deleteLease(id);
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
