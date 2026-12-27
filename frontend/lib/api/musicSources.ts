import type { ApiClientConstructor } from "./core";
import { z } from "zod";
import { musicSourceCandidateSchema } from "../audio/musicSourcePlayback";

/** Server-owned direct playback provider. */
export type MusicSourceProvider = "yandex" | "vk";
/** Redacted administrator-visible connection state. */
export interface MusicSourceConnectionStatus {
    provider: MusicSourceProvider;
    configured: boolean;
    enabled: boolean;
    version: number;
    updatedAt?: string;
}
/** Aggregate transport operations for a provider, without account or track identifiers. */
export interface MusicSourceUsage {
    resolutionAttempts: number;
    selected: number;
    noMatch: number;
    resolutionFailed: number;
    resolutionCancelled: number;
    streamRequests: number;
    streamCompleted: number;
    streamFailed: number;
    streamCancelled: number;
    lastFailure: string | null;
}
/** Administrator diagnostics for the current playback API process. */
export interface MusicSourceHealth {
    sources?: Array<{
        name: string;
        available: boolean | null;
        checkedAt: number | null;
        latencyMs: number | null;
        errors: number;
        lastError: string | null;
    }>;
    activeStreams: Record<string, number>;
    circuits: Array<{ connection: string; until: number; code: string }>;
    usage?: {
        since: number;
        providers: Partial<Record<MusicSourceProvider, MusicSourceUsage>>;
    };
}
/** Metadata only; transport URLs and credentials remain on the server. */
export interface MusicSourceCandidate {
    provider: MusicSourceProvider;
    id: string;
    title: string;
    artists: string[];
    duration: number;
    contentVersion: "explicit" | "clean" | "unknown";
    isrc?: string;
    preview: boolean;
}
/** Original recording identity, independent of the provider carrying its audio. */
export type MusicSourceRecording = Pick<
    MusicSourceCandidate,
    "title" | "artists" | "duration" | "contentVersion" | "isrc"
> & {
    /** Server recording identity used when restoring a failed YouTube stream. */
    youtubeVideoId?: string;
};

const recoveryResponse = z.object({
    playback: z
        .object({
            leaseId: z.string().regex(/^[a-f0-9]{48}$/),
            provider: z.enum(["yandex", "vk", "sefon"]),
            streamPath: z.string(),
        })
        .nullable(),
});
/** Administrative source management through the shared authenticated API boundary. */
export function WithMusicSources<TBase extends ApiClientConstructor>(
    Base: TBase,
) {
    abstract class MusicSourcesApi extends Base {
        /** Renewable authenticated recording URL for native preloading and device downloads. */
        getMusicSourceStreamUrl(
            provider: MusicSourceProvider,
            id: string,
        ): string {
            if (
                !(
                    provider === "vk"
                        ? /^-?\d{1,20}_\d{1,20}$/
                        : provider === "yandex"
                          ? /^\d{1,20}$/
                          : /$a/
                ).test(id)
            )
                throw new Error("Invalid music source identity");
            return `/api/music-sources/recordings/${provider}/${id}/stream`;
        }
        /** Search platform connections without exposing credentials or stream addresses. */
        async searchMusicSourceCatalog(query: string, signal?: AbortSignal) {
            const response = await this.request(
                `/music-sources/catalog?${new URLSearchParams({ query })}`,
                {
                    signal,
                    timeoutMs: 6000,
                    retryOnTimeout: false,
                },
            );
            return z
                .object({
                    tracks: z.array(musicSourceCandidateSchema).max(40),
                    unavailable: z.array(z.enum(["vk", "yandex"])).max(2),
                })
                .parse(response);
        }
        /** Resolve the selected catalog ID to an authenticated same-origin stream. */
        async resolveMusicSourcePlayback(
            candidate: MusicSourceCandidate,
            signal?: AbortSignal,
        ): Promise<string> {
            const selected = musicSourceCandidateSchema.parse(candidate);
            const result = await this.resolveMusicSource(selected, signal);
            const { playback } = recoveryResponse.parse(result);
            if (!playback)
                throw new Error(
                    "Эта запись сейчас недоступна. Выберите другую версию.",
                );
            const path = `/api/music-sources/leases/${playback.leaseId}/stream`;
            if (
                playback.provider !== selected.provider ||
                playback.streamPath !== path
            )
                throw new Error("Invalid selected recording stream");
            return path;
        }
        /** Best effort, local-only diagnostic, with no exception or recording fields. */
        async reportPreloadFailure(preload: {
            source: "vk" | "yandex" | "ytmusic" | "library";
            phase: "resolve" | "prefix" | "engine";
            reason: "timeout" | "http" | "unavailable" | "invalid";
            httpStatus?: number;
            elapsedMs: number;
            correlation: string;
        }) {
            await this.request("/client-diagnostics/mobile-error", {
                method: "POST",
                retryOnTimeout: false,
                timeoutMs: 5000,
                body: JSON.stringify({
                    v: 1,
                    eventId: preload.correlation,
                    kind: "web_preload_failure",
                    code: "PRELOAD_FAILED",
                    stage: "playback",
                    occurredAt: new Date().toISOString(),
                    preload,
                }),
            });
        }
        /** Resolve an exact speculative recording and consume only its bounded prefix. */
        async preloadMusicSource(
            candidate: MusicSourceCandidate,
            signal: AbortSignal,
            attempt?: {
                correlation?: string;
                phase: "resolve" | "prefix" | "engine";
                httpStatus?: number;
            },
        ): Promise<void> {
            const selected = musicSourceCandidateSchema.parse(candidate);
            signal.throwIfAborted();
            const {
                provider,
                id,
                title,
                artists,
                duration,
                contentVersion,
                isrc,
            } = selected;
            const response = await this.request("/music-sources/resolve", {
                method: "POST",
                signal,
                timeoutMs: 20_000,
                retryOnTimeout: false,
                body: JSON.stringify({
                    provider,
                    providerTrackId: id,
                    title,
                    artists,
                    duration,
                    contentVersion,
                    ...(isrc ? { isrc } : {}),
                    purpose: "preload",
                    ...(attempt?.correlation
                        ? { correlation: attempt.correlation }
                        : {}),
                }),
            });
            signal.throwIfAborted();
            const { playback } = recoveryResponse.parse(response);
            if (
                !playback ||
                playback.provider !== provider ||
                playback.streamPath !==
                    `/api/music-sources/leases/${playback.leaseId}/stream`
            )
                throw new Error("Invalid speculative recording stream");
            if (attempt) attempt.phase = "prefix";
            const stream = await fetch(playback.streamPath, {
                headers: { Range: "bytes=0-65535" },
                signal,
                redirect: "error",
                credentials: "same-origin",
            });
            if (attempt) attempt.httpStatus = stream.status;
            if (signal.aborted || stream.status !== 206 || !stream.body) {
                await stream.body?.cancel();
                signal.throwIfAborted();
                throw new Error("Invalid speculative stream response");
            }
            const range = stream.headers.get("Content-Range");
            const match = range?.match(/^bytes 0-(\d+)\/(\d+|\*)$/);
            if (
                !match ||
                Number(match[1]) >= 65536 ||
                (match[2] !== "*" && Number(match[2]) <= Number(match[1]))
            ) {
                await stream.body.cancel();
                throw new Error("Invalid speculative stream range");
            }
            const reader = stream.body.getReader();
            const abort = () => {
                void reader.cancel().catch(() => {});
            };
            signal.addEventListener("abort", abort, { once: true });
            try {
                signal.throwIfAborted();
                let size = 0;
                while (true) {
                    const chunk = await reader.read();
                    signal.throwIfAborted();
                    if (chunk.done) break;
                    size += chunk.value.byteLength;
                    if (size > 65536 || size > Number(match[1]) + 1)
                        throw new Error("Speculative stream exceeds range");
                }
                if (size !== Number(match[1]) + 1)
                    throw new Error("Incomplete speculative stream");
            } catch (error) {
                await reader.cancel().catch(() => {});
                throw error;
            } finally {
                signal.removeEventListener("abort", abort);
                reader.releaseLock();
            }
        }
        /** Request one exact replacement without retrying or changing catalog identity. */
        async resolveMusicSourceForRecovery(
            recording: MusicSourceRecording,
            signal?: AbortSignal,
        ): Promise<string | null> {
            const response = await this.request("/music-sources/resolve", {
                method: "POST",
                body: JSON.stringify(recording),
                signal,
                timeoutMs: 20_000,
                retryOnTimeout: false,
            });
            const { playback } = recoveryResponse.parse(response);
            if (!playback) return null;
            const path = `/api/music-sources/leases/${playback.leaseId}/stream`;
            if (playback.streamPath !== path)
                throw new Error("Invalid recovery stream");
            return path;
        }
        async getMusicSourceConnections(): Promise<{
            connections: MusicSourceConnectionStatus[];
            health: MusicSourceHealth;
        }> {
            return this.request("/music-sources/connections");
        }
        async saveMusicSourceConnection(
            provider: MusicSourceProvider,
            input: { token?: string; enabled: boolean },
        ): Promise<{ saved: boolean }> {
            return this.request(`/music-sources/connections/${provider}`, {
                method: "PUT",
                body: JSON.stringify(input),
                retryOnTimeout: false,
            });
        }
        async searchMusicSource(
            provider: MusicSourceProvider,
            query: string,
        ): Promise<{ tracks: MusicSourceCandidate[] }> {
            return this.request(
                `/music-sources/search?${new URLSearchParams({ provider, query })}`,
                { retryOnTimeout: false },
            );
        }
        async resolveMusicSource(
            candidate: MusicSourceCandidate,
            signal?: AbortSignal,
        ): Promise<{
            playback: {
                leaseId: string;
                provider: MusicSourceProvider;
                streamPath: string;
            } | null;
        }> {
            const {
                provider,
                id,
                title,
                artists,
                duration,
                contentVersion,
                isrc,
            } = candidate;
            return this.request("/music-sources/resolve", {
                method: "POST",
                signal,
                timeoutMs: 20_000,
                body: JSON.stringify({
                    provider,
                    providerTrackId: id,
                    title,
                    artists,
                    duration,
                    contentVersion,
                    ...(isrc ? { isrc } : {}),
                }),
                retryOnTimeout: false,
            });
        }
    }
    return MusicSourcesApi;
}
