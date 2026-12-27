import { beginPreload, preloadState } from "@/lib/audio/preloadFailure";
import { resolveQueueAdvance } from "@/lib/audio/queue-advance-policy";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { Podcast, Track } from "@/lib/audio-state-context";
import type { QueueItem } from "@/lib/queue-item";
import { api } from "@/lib/api";
import {
    acquireDeviceOfflinePlaybackSource,
    hasDeviceOfflinePlaybackCopy,
    resolveDeviceOfflineMediaIdentity,
} from "@/features/device-offline/playbackResolver";
import {
    getNextTrackInfo,
    isRetiredProviderTrack,
    resolveDirectTrackSourceType,
} from "@/lib/audio-engine/audioPlaybackTrackPolicy";
import { resolveNetworkNextTrackPreloadDecision } from "@/lib/audio-engine/nextTrackPreloadPolicy";
import { resolveRemoteStreamFormat } from "../audioPlaybackOrchestratorPolicy";
import { audioEngine } from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import {
    usePlaybackSourceLeaseController,
    isDevicePlaybackSourceUrl,
    type PlaybackSourceLease,
} from "./playbackSourceLeaseController";
import { observeIosBackgroundTrackHandoff } from "../iosBackgroundTrackHandoffController";
import type { PlaybackOrchestratorRefs } from "./usePlaybackOrchestratorRefs";
import {
    AdaptiveQueueWarmupCoordinator,
    resolveUpcomingQueueTracks,
    type NetworkConnectionHints,
} from "@/lib/audio-engine/adaptiveQueueWarmup";
import type { AudioPreloadLease } from "@/lib/audio-engine/types";
import { frontendLogger } from "@/lib/logger";
import { subscribeRecommendationFeedbackChanges } from "@/lib/audio/recommendationFeedbackBridge";

interface UseNextTrackPreloadOptions {
    playbackType: "track" | "audiobook" | "podcast" | null;
    currentTrack: Track | null;
    currentPodcast: Podcast | null;
    isPlaying: boolean;
    occurrence?: number;
    queue: QueueItem[];
    currentIndex: number;
    isShuffle: boolean;
    shuffleIndices: number[];
    repeatMode: "off" | "one" | "all";
    /** Automatic recommendation admission; manual/current audio stays separate. */
    canAdvanceTo?: (index: number) => boolean;
    /** Prepared permission is stricter than candidate discovery. */
    canPrepareTo?: (index: number) => boolean;
    prepareTrack?: (track: QueueItem) => Promise<boolean>;
    feedbackRevision?: number;
    refs: PlaybackOrchestratorRefs;
}

type PreloadableTrack = NonNullable<ReturnType<typeof getNextTrackInfo>> &
    Pick<Track, "musicSourceRecording">;
type PreloadTrackOptions = {
    /** Stable playback or natural end may prepare one network provider item. */
    allowNetworkYouTube?: boolean;
};
type NetworkPreloadTiming = {
    currentTimeSec: number;
    isLoading: boolean;
    loadedDurationSec: number;
    liveTrackId: string | null;
};
interface NextTrackPreloadController {
    preloadTrack: (
        track: PreloadableTrack,
        options?: PreloadTrackOptions,
    ) => void;
    preloadNetworkWhenDue: (timing: NetworkPreloadTiming) => void;
    consumeReadyCurrentTrackPreload: (
        track: Track,
    ) => PlaybackSourceLease | null;
}

function resolveWarmableYtMusicVideoId(
    track: PreloadableTrack | Track | null | undefined,
): string | null {
    if (
        !track ||
        track.playbackSourcePolicy === "device-only" ||
        resolveDirectTrackSourceType(track) !== "ytmusic" ||
        hasDeviceOfflinePlaybackCopy(track)
    ) {
        return null;
    }
    return track.provider?.youtubeVideoId ?? track.youtubeVideoId ?? null;
}

function readConnectionHints(): NetworkConnectionHints {
    const connection =
        typeof navigator === "undefined"
            ? undefined
            : (
                  navigator as Navigator & {
                      connection?: {
                          saveData?: boolean;
                          effectiveType?: string;
                      };
                  }
              ).connection;
    return {
        saveData: connection?.saveData,
        effectiveType: connection?.effectiveType,
    };
}

function createWarmupOwnerId(): string {
    if (typeof crypto !== "undefined" && crypto.randomUUID) {
        return `player-${crypto.randomUUID()}`;
    }
    return `player-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Preloads the next music queue item without changing playback state. */
export function useNextTrackPreload({
    occurrence = 0,
    playbackType,
    currentTrack,
    currentPodcast,
    isPlaying,
    queue,
    currentIndex,
    isShuffle,
    shuffleIndices,
    repeatMode,
    canAdvanceTo,
    canPrepareTo,
    prepareTrack,
    feedbackRevision,
    refs,
}: UseNextTrackPreloadOptions): NextTrackPreloadController {
    const {
        iosBackgroundTrackHandoffRef,
        lastPreloadedTrackIdRef,
        enginePreloadLeaseRef,
        readyPreloadedTrackIdRef,
    } = refs;
    const leaseController = usePlaybackSourceLeaseController();
    const preloadRequestIdRef = useRef(0);
    const speculativeTrackRef = useRef<PreloadableTrack | null>(null);
    const pendingAdmissionRef = useRef<{
        identity: string;
        track: PreloadableTrack;
        options: PreloadTrackOptions;
        perform: NextTrackPreloadController["preloadTrack"];
    } | null>(null);
    const failedNetworkPreloadRef = useRef<{
        identity: string;
        sourceUrl: string;
        retryAt: number;
    } | null>(null);
    const readyCurrentTrackPreloadAtCommitRef = useRef<{
        identity: string;
        lease: AudioPreloadLease;
        source: PlaybackSourceLease | null;
    } | null>(null);
    const pendingYtMusicPreloadRef = useRef<{
        requestId: number;
        identity: string;
        videoId: string;
        track: PreloadableTrack;
        reconcile: (
            immediateTrack: PreloadableTrack,
            immediateLease: AudioPreloadLease,
        ) => void;
    } | null>(null);
    const warmupCoordinatorRef = useRef<AdaptiveQueueWarmupCoordinator | null>(
        null,
    );
    useLayoutEffect(() => {
        const coordinator = new AdaptiveQueueWarmupCoordinator(
            createWarmupOwnerId(),
            (request, signal) =>
                api.reconcileYtMusicTailWarmup(request, signal),
            (error) =>
                frontendLogger.warn(
                    "[Player] Tail warmup reconcile failed:",
                    error,
                ),
        );
        warmupCoordinatorRef.current = coordinator;
        return () => {
            if (warmupCoordinatorRef.current === coordinator) {
                warmupCoordinatorRef.current = null;
            }
            coordinator.dispose();
        };
    }, []);

    useLayoutEffect(() => {
        // Snapshot readiness before this hook's passive queue effect replaces
        // the old next-track preload ahead of the parent's load effect.
        const currentIdentity =
            playbackType === "track" && currentTrack
                ? resolveDeviceOfflineMediaIdentity(currentTrack)
                : null;
        const preloadLease = enginePreloadLeaseRef.current;
        readyCurrentTrackPreloadAtCommitRef.current?.source?.release();
        readyCurrentTrackPreloadAtCommitRef.current =
            currentIdentity &&
            preloadLease &&
            lastPreloadedTrackIdRef.current === currentIdentity &&
            readyPreloadedTrackIdRef.current === currentIdentity
                ? {
                      identity: currentIdentity,
                      lease: preloadLease,
                      source: leaseController.take(),
                  }
                : null;
    }, [
        currentIndex,
        currentTrack,
        enginePreloadLeaseRef,
        lastPreloadedTrackIdRef,
        playbackType,
        readyPreloadedTrackIdRef,
        leaseController,
    ]);

    useEffect(
        () => () => {
            pendingAdmissionRef.current = null;
            readyCurrentTrackPreloadAtCommitRef.current?.source?.release();
            readyCurrentTrackPreloadAtCommitRef.current = null;
        },
        [],
    );

    const consumeReadyCurrentTrackPreload = useCallback(
        (track: Track): PlaybackSourceLease | null => {
            const readyAtCommit = readyCurrentTrackPreloadAtCommitRef.current;
            readyCurrentTrackPreloadAtCommitRef.current = null;
            const expectedPreloadUrl =
                (track.streamSource === "vk" ||
                    track.streamSource === "yandex") &&
                !hasDeviceOfflinePlaybackCopy(track)
                    ? api.getMusicSourceStreamUrl(
                          track.streamSource,
                          track.provider?.providerTrackId ??
                              track.id.slice(track.streamSource.length + 1),
                      )
                    : track.streamSource === "youtube" &&
                        track.youtubeVideoId &&
                        !hasDeviceOfflinePlaybackCopy(track)
                      ? api.getYtMusicStreamUrl(
                            track.youtubeVideoId,
                            undefined,
                            true,
                            "preload",
                        )
                      : null;
            const usable =
                readyAtCommit?.identity ===
                    resolveDeviceOfflineMediaIdentity(track) &&
                (expectedPreloadUrl !== null
                    ? readyAtCommit.lease.sourceUrl === expectedPreloadUrl
                    : hasDeviceOfflinePlaybackCopy(track) &&
                      isDevicePlaybackSourceUrl(readyAtCommit.lease.sourceUrl));
            if (usable) return readyAtCommit?.source ?? null;
            readyAtCommit?.source?.release();
            return null;
        },
        [],
    );

    const reconcileAdaptiveWarmup = useCallback(
        (
            immediateTrack: PreloadableTrack,
            immediateLease: AudioPreloadLease | null,
        ) => {
            const upcoming = resolveUpcomingQueueTracks(
                queue,
                currentIndex,
                isShuffle,
                shuffleIndices,
                repeatMode,
                5,
            );
            const tailVideoIds = upcoming
                .filter(
                    (track) =>
                        (!canAdvanceTo || canAdvanceTo(queue.indexOf(track))) &&
                        (!canPrepareTo || canPrepareTo(queue.indexOf(track))),
                )
                .slice(
                    upcoming[0] && upcoming[0].id === immediateTrack.id ? 1 : 0,
                )
                .map((track) =>
                    track.itemType === "episode"
                        ? null
                        : resolveWarmableYtMusicVideoId(track),
                )
                .filter((videoId): videoId is string => Boolean(videoId));
            void warmupCoordinatorRef.current?.reconcile({
                currentVideoId: resolveWarmableYtMusicVideoId(currentTrack),
                immediateVideoId: resolveWarmableYtMusicVideoId(immediateTrack),
                tailVideoIds,
                connection: readConnectionHints(),
                immediateLease,
                retainOnly: immediateLease === null,
            });
        },
        [
            currentIndex,
            currentTrack,
            isShuffle,
            queue,
            repeatMode,
            shuffleIndices,
            canAdvanceTo,
            canPrepareTo,
        ],
    );

    const isPreloadAdmitted = useCallback(
        (track: PreloadableTrack) => {
            const index = queue.indexOf(track as QueueItem);
            return (
                index >= 0 &&
                (!canAdvanceTo || canAdvanceTo(index)) &&
                (!canPrepareTo || canPrepareTo(index))
            );
        },
        [queue, canAdvanceTo, canPrepareTo],
    );

    useLayoutEffect(
        () =>
            subscribeRecommendationFeedbackChanges(() => {
                const candidate = speculativeTrackRef.current;
                if (!candidate) return;
                if (isPreloadAdmitted(candidate)) {
                    reconcileAdaptiveWarmup(
                        candidate,
                        enginePreloadLeaseRef.current,
                    );
                    return;
                }
                preloadRequestIdRef.current += 1;
                speculativeTrackRef.current = null;
                pendingYtMusicPreloadRef.current = null;
                enginePreloadLeaseRef.current?.cancel();
                enginePreloadLeaseRef.current = null;
                leaseController.release();
                lastPreloadedTrackIdRef.current = null;
                readyPreloadedTrackIdRef.current = null;
                void warmupCoordinatorRef.current?.clear();
            }),
        [
            isPreloadAdmitted,
            reconcileAdaptiveWarmup,
            enginePreloadLeaseRef,
            leaseController,
            lastPreloadedTrackIdRef,
            readyPreloadedTrackIdRef,
        ],
    );

    const performPreloadTrack = useCallback(
        (
            nextTrack: PreloadableTrack,
            options: PreloadTrackOptions = {},
        ): void => {
            if (
                !isPreloadAdmitted(nextTrack) ||
                isRetiredProviderTrack(nextTrack) ||
                (nextTrack.playbackSourcePolicy === "device-only" &&
                    !hasDeviceOfflinePlaybackCopy(nextTrack)) ||
                nextTrack.streamSource === "audius" ||
                nextTrack.provider?.source === "audius"
            ) {
                speculativeTrackRef.current = null;
                preloadRequestIdRef.current += 1;
                pendingYtMusicPreloadRef.current = null;
                enginePreloadLeaseRef.current?.cancel();
                enginePreloadLeaseRef.current = null;
                leaseController.release();
                lastPreloadedTrackIdRef.current = null;
                readyPreloadedTrackIdRef.current = null;
                void warmupCoordinatorRef.current?.clear();
                return;
            }
            speculativeTrackRef.current = nextTrack;
            const preloadIdentity =
                resolveDeviceOfflineMediaIdentity(nextTrack);
            const hasDeviceCopy = hasDeviceOfflinePlaybackCopy(nextTrack);
            const requestedYtMusicVideoId =
                nextTrack.streamSource === "youtube"
                    ? (nextTrack.youtubeVideoId ?? null)
                    : null;
            const expectedNetworkYtMusicPreloadUrl =
                requestedYtMusicVideoId && !hasDeviceCopy
                    ? api.getYtMusicStreamUrl(
                          requestedYtMusicVideoId,
                          undefined,
                          true,
                          "preload",
                      )
                    : null;
            const candidate = resolveQueueAdvance({
                action: "next",
                queue,
                currentIndex,
                isShuffle,
                shuffleIndices,
                repeatMode,
                canAdvanceTo,
            });
            const target =
                candidate.kind === "track" &&
                queue[candidate.index] === nextTrack
                    ? candidate.index
                    : -1;
            const previous = preloadState(
                queue,
                currentIndex,
                target,
                occurrence,
            );
            if (previous === "failed" && !hasDeviceCopy) {
                const failed = failedNetworkPreloadRef.current;
                if (
                    !expectedNetworkYtMusicPreloadUrl ||
                    (failed?.identity === preloadIdentity &&
                        failed.sourceUrl === expectedNetworkYtMusicPreloadUrl &&
                        Date.now() < failed.retryAt)
                )
                    return;
            }
            if (
                (previous !== null || hasDeviceCopy) &&
                preloadIdentity === lastPreloadedTrackIdRef.current
            ) {
                const existingLease = enginePreloadLeaseRef.current;
                const existingLeaseMatchesSource =
                    expectedNetworkYtMusicPreloadUrl === null ||
                    existingLease?.sourceUrl ===
                        expectedNetworkYtMusicPreloadUrl;
                if (existingLease && existingLeaseMatchesSource) {
                    // A device lease can survive a tail edit; failures remain
                    // attached to the original queue, never its replacement.
                    reconcileAdaptiveWarmup(nextTrack, existingLease);
                    return;
                }
                const pendingPreload = pendingYtMusicPreloadRef.current;
                if (
                    !existingLease &&
                    requestedYtMusicVideoId !== null &&
                    pendingPreload?.identity === preloadIdentity &&
                    pendingPreload.videoId === requestedYtMusicVideoId
                ) {
                    // Time updates retain the same expensive device-source
                    // acquisition. A queue-only change refreshes the tail
                    // context consumed when that acquisition completes.
                    pendingPreload.track = nextTrack;
                    pendingPreload.reconcile = reconcileAdaptiveWarmup;
                    return;
                }
            }
            if (
                !hasDeviceCopy &&
                (nextTrack.streamSource === "vk" ||
                    nextTrack.streamSource === "yandex") &&
                previous !== null &&
                preloadIdentity === lastPreloadedTrackIdRef.current
            )
                return;
            enginePreloadLeaseRef.current?.cancel();
            enginePreloadLeaseRef.current = null;
            readyPreloadedTrackIdRef.current = null;
            const requestId = ++preloadRequestIdRef.current;
            pendingYtMusicPreloadRef.current = null;
            const isCurrentRequest = () =>
                preloadRequestIdRef.current === requestId &&
                lastPreloadedTrackIdRef.current === preloadIdentity &&
                isPreloadAdmitted(nextTrack);

            // A YouTube Music preload starts a real sidecar spool job. The
            // default effect remains device-only; the timing policy opts one
            // network item in after current playback is confirmed, and the end
            // handler may do the same as an iOS audio-session fallback.
            if (
                nextTrack.streamSource === "youtube" &&
                !hasDeviceCopy &&
                !options.allowNetworkYouTube
            ) {
                leaseController.release();
                lastPreloadedTrackIdRef.current = null;
                readyPreloadedTrackIdRef.current = null;
                // Keep only existing work needed after this queue change.
                // Do not admit a new network preload before timing permits it.
                reconcileAdaptiveWarmup(nextTrack, null);
                return;
            }

            const native =
                nextTrack.streamSource === "vk" ||
                nextTrack.streamSource === "yandex";
            const attempt =
                target >= 0
                    ? beginPreload(queue, currentIndex, target, occurrence)
                    : null;
            const started = Date.now();
            const info: {
                phase: "resolve" | "prefix" | "engine";
                correlation?: string;
                httpStatus?: number;
            } = {
                phase: native && !hasDeviceCopy ? "resolve" : "engine",
                correlation: globalThis.crypto?.randomUUID?.(),
            };
            const fail = (error?: unknown) => {
                if (!isCurrentRequest() || !attempt?.fail()) return;
                if (expectedNetworkYtMusicPreloadUrl)
                    failedNetworkPreloadRef.current = {
                        identity: preloadIdentity,
                        sourceUrl: expectedNetworkYtMusicPreloadUrl,
                        retryAt: Date.now() + 60_000,
                    };
                if (!info.correlation) return;
                const status =
                    info.httpStatus ??
                    (error as { status?: number } | undefined)?.status;
                const httpStatus =
                    typeof status === "number" && status >= 100 && status <= 599
                        ? status
                        : undefined;
                void api
                    .reportPreloadFailure({
                        source:
                            nextTrack.streamSource === "vk" ||
                            nextTrack.streamSource === "yandex"
                                ? nextTrack.streamSource
                                : nextTrack.youtubeVideoId
                                  ? "ytmusic"
                                  : "library",
                        phase: info.phase,
                        correlation: info.correlation,
                        elapsedMs: Math.min(
                            600000,
                            Math.max(0, Date.now() - started),
                        ),
                        httpStatus,
                        reason:
                            error instanceof Error &&
                            error.name === "TimeoutError"
                                ? "timeout"
                                : httpStatus
                                  ? httpStatus >= 400
                                      ? "http"
                                      : "invalid"
                                  : "unavailable",
                    })
                    .catch(() => {});
            };
            let streamUrl: string;
            let format: string | undefined = "mp3";

            if (
                nextTrack.streamSource === "vk" ||
                nextTrack.streamSource === "yandex"
            ) {
                const source = nextTrack.streamSource;
                const id =
                    nextTrack.provider?.providerTrackId ??
                    nextTrack.id.slice(source.length + 1);
                if (
                    nextTrack.id !== `${source}:${id}` ||
                    !(
                        source === "vk" ? /^-?\d{1,20}_\d{1,20}$/ : /^\d{1,20}$/
                    ).test(id)
                ) {
                    leaseController.release();
                    lastPreloadedTrackIdRef.current = null;
                    return;
                }
                if (!hasDeviceCopy) {
                    const recording = nextTrack.musicSourceRecording;
                    if (
                        !recording ||
                        recording.provider !== source ||
                        recording.id !== id
                    ) {
                        leaseController.release();
                        lastPreloadedTrackIdRef.current = null;
                        return;
                    }
                    lastPreloadedTrackIdRef.current = preloadIdentity;
                    void leaseController
                        .acquire(async (signal) => {
                            await api.preloadMusicSource(
                                recording,
                                AbortSignal.any([
                                    signal,
                                    AbortSignal.timeout(25000),
                                ]),
                                info,
                            );
                            return { url: "", release() {} };
                        }, isCurrentRequest)
                        .then(
                            (result) => {
                                if (!isCurrentRequest()) return;
                                if (result === null) {
                                    attempt?.cancel();
                                    lastPreloadedTrackIdRef.current = null;
                                } else attempt?.ready();
                                leaseController.release();
                            },
                            (error) => {
                                if (!isCurrentRequest()) return;
                                fail(error);
                                lastPreloadedTrackIdRef.current = null;
                                readyPreloadedTrackIdRef.current = null;
                                leaseController.release();
                            },
                        );
                    reconcileAdaptiveWarmup(nextTrack, null);
                    return;
                }
                streamUrl = api.getMusicSourceStreamUrl(source, id);
            } else if (
                nextTrack.streamSource === "youtube" &&
                nextTrack.youtubeVideoId
            ) {
                streamUrl =
                    expectedNetworkYtMusicPreloadUrl ??
                    api.getYtMusicStreamUrl(
                        nextTrack.youtubeVideoId,
                        undefined,
                        true,
                        "preload",
                    );
                format = resolveRemoteStreamFormat("youtube");
            } else if (
                nextTrack.streamSource === "youtube-direct" &&
                nextTrack.youtubeVideoId
            ) {
                streamUrl = api.getYouTubeStreamUrl(nextTrack.youtubeVideoId);
                format =
                    nextTrack.youtubeAudioFormat === "webm" ? "webm" : "mp4";
            } else {
                streamUrl = api.getStreamUrl(nextTrack.id);
                const filePath = nextTrack.filePath || "";
                if (filePath) {
                    const ext = filePath.split(".").pop()?.toLowerCase();
                    if (ext === "flac") format = "flac";
                    else if (ext === "m4a" || ext === "aac") format = "mp4";
                    else if (ext === "ogg" || ext === "opus") format = "webm";
                    else if (ext === "wav") format = "wav";
                }
            }

            lastPreloadedTrackIdRef.current = preloadIdentity;
            if (requestedYtMusicVideoId !== null) {
                pendingYtMusicPreloadRef.current = {
                    requestId,
                    identity: preloadIdentity,
                    videoId: requestedYtMusicVideoId,
                    track: nextTrack,
                    reconcile: reconcileAdaptiveWarmup,
                };
            }
            void leaseController
                .acquire(
                    (signal) =>
                        acquireDeviceOfflinePlaybackSource(
                            nextTrack,
                            streamUrl,
                            signal,
                        ),
                    isCurrentRequest,
                )
                .then(
                    (resolvedUrl) => {
                        if (!isCurrentRequest()) return;
                        const pendingPreload =
                            pendingYtMusicPreloadRef.current?.requestId ===
                            requestId
                                ? pendingYtMusicPreloadRef.current
                                : null;
                        pendingYtMusicPreloadRef.current = null;
                        if (!resolvedUrl) {
                            attempt?.cancel();
                            lastPreloadedTrackIdRef.current = null;
                            readyPreloadedTrackIdRef.current = null;
                            void warmupCoordinatorRef.current?.clear();
                            return;
                        }
                        if (
                            nextTrack.streamSource === "youtube" &&
                            !options.allowNetworkYouTube &&
                            !isDevicePlaybackSourceUrl(resolvedUrl)
                        ) {
                            attempt?.cancel();
                            leaseController.release();
                            lastPreloadedTrackIdRef.current = null;
                            readyPreloadedTrackIdRef.current = null;
                            void warmupCoordinatorRef.current?.clear();
                            return;
                        }
                        const preloadLease = audioEngine.preload(
                            resolvedUrl,
                            format,
                        );
                        if (!preloadLease) {
                            attempt?.cancel();
                            leaseController.release();
                            lastPreloadedTrackIdRef.current = null;
                            readyPreloadedTrackIdRef.current = null;
                            return;
                        }
                        enginePreloadLeaseRef.current = preloadLease;
                        (pendingPreload?.reconcile ?? reconcileAdaptiveWarmup)(
                            pendingPreload?.track ?? nextTrack,
                            preloadLease,
                        );
                        void preloadLease.result.then((result) => {
                            if (
                                !isCurrentRequest() ||
                                enginePreloadLeaseRef.current !== preloadLease
                            ) {
                                return;
                            }
                            if (result.state === "ready") {
                                attempt?.ready();
                                readyPreloadedTrackIdRef.current =
                                    preloadIdentity;
                                return;
                            }
                            if (result.state === "failed") fail();
                            else attempt?.cancel();
                            enginePreloadLeaseRef.current = null;
                            lastPreloadedTrackIdRef.current = null;
                            readyPreloadedTrackIdRef.current = null;
                            leaseController.release();
                            void warmupCoordinatorRef.current?.clear();
                        });
                    },
                    (error) => {
                        if (isCurrentRequest()) {
                            fail(error);
                            pendingYtMusicPreloadRef.current = null;
                            lastPreloadedTrackIdRef.current = null;
                            readyPreloadedTrackIdRef.current = null;
                            void warmupCoordinatorRef.current?.clear();
                        }
                    },
                );
        },
        [
            enginePreloadLeaseRef,
            lastPreloadedTrackIdRef,
            leaseController,
            reconcileAdaptiveWarmup,
            readyPreloadedTrackIdRef,
            isPreloadAdmitted,
            queue,
            currentIndex,
            isShuffle,
            shuffleIndices,
            repeatMode,
            canAdvanceTo,
            occurrence,
        ],
    );

    const preloadTrack = useCallback(
        (track: PreloadableTrack, options: PreloadTrackOptions = {}): void => {
            const index = queue.indexOf(track as QueueItem);
            if (
                !prepareTrack ||
                isPreloadAdmitted(track) ||
                index < 0 ||
                (canAdvanceTo && !canAdvanceTo(index))
            ) {
                pendingAdmissionRef.current = null;
                performPreloadTrack(track, options);
                return;
            }
            const identity = resolveDeviceOfflineMediaIdentity(track);
            const existing = pendingAdmissionRef.current;
            if (
                existing?.identity === identity &&
                existing.perform === performPreloadTrack
            ) {
                existing.options = {
                    allowNetworkYouTube:
                        existing.options.allowNetworkYouTube ||
                        options.allowNetworkYouTube,
                };
                return;
            }
            const pending = {
                identity,
                track,
                options,
                perform: performPreloadTrack,
            };
            pendingAdmissionRef.current = pending;
            void Promise.resolve()
                .then(() => prepareTrack(track as QueueItem))
                .then(
                    (allowed) => {
                        if (pendingAdmissionRef.current !== pending) return;
                        pendingAdmissionRef.current = null;
                        if (allowed && isPreloadAdmitted(track))
                            pending.perform(pending.track, pending.options);
                    },
                    () => {
                        if (pendingAdmissionRef.current === pending)
                            pendingAdmissionRef.current = null;
                    },
                );
        },
        [
            queue,
            canAdvanceTo,
            prepareTrack,
            isPreloadAdmitted,
            performPreloadTrack,
        ],
    );

    const preloadNetworkWhenDue = useCallback(
        (timing: NetworkPreloadTiming): void => {
            const nextTrack = getNextTrackInfo(
                queue,
                currentIndex,
                isShuffle,
                shuffleIndices,
                repeatMode,
                canAdvanceTo,
            );
            if (
                nextTrack &&
                resolveNetworkNextTrackPreloadDecision({
                    nextStreamSource: nextTrack.streamSource,
                    currentTimeSec: timing.currentTimeSec,
                    isPlaying: audioEngine.isPlaying(),
                    isLoading: timing.isLoading,
                }).shouldPreload
            ) {
                preloadTrack(nextTrack, { allowNetworkYouTube: true });
            }
            observeIosBackgroundTrackHandoff({
                refs,
                queue,
                currentIndex,
                isShuffle,
                shuffleIndices,
                repeatMode,
                canAdvanceTo,
                liveTrackId: timing.liveTrackId,
                currentTimeSec: timing.currentTimeSec,
                loadedDurationSec: timing.loadedDurationSec,
            });
        },
        [
            queue,
            currentIndex,
            isShuffle,
            shuffleIndices,
            repeatMode,
            preloadTrack,
            refs,
            canAdvanceTo,
        ],
    );

    // Preload next track for gapless playback (music only)
    useEffect(() => {
        iosBackgroundTrackHandoffRef.current.reset();
        // Preload while a track or podcast episode plays — but only when the
        // NEXT queue item is a music track (getNextTrackInfo returns null for
        // episode items). Audiobooks have no queue and never preload.
        const hasActiveQueueMedia =
            playbackType === "track"
                ? Boolean(currentTrack)
                : playbackType === "podcast"
                  ? Boolean(currentPodcast)
                  : false;
        if (!hasActiveQueueMedia || !isPlaying) {
            pendingAdmissionRef.current = null;
            preloadRequestIdRef.current += 1;
            pendingYtMusicPreloadRef.current = null;
            enginePreloadLeaseRef.current?.cancel();
            enginePreloadLeaseRef.current = null;
            leaseController.release();
            lastPreloadedTrackIdRef.current = null;
            readyPreloadedTrackIdRef.current = null;
            void warmupCoordinatorRef.current?.clear();
            return;
        }

        const nextTrack = getNextTrackInfo(
            queue,
            currentIndex,
            isShuffle,
            shuffleIndices,
            repeatMode,
            canAdvanceTo,
        );

        if (!nextTrack) {
            pendingAdmissionRef.current = null;
            preloadRequestIdRef.current += 1;
            pendingYtMusicPreloadRef.current = null;
            enginePreloadLeaseRef.current?.cancel();
            enginePreloadLeaseRef.current = null;
            leaseController.release();
            lastPreloadedTrackIdRef.current = null;
            readyPreloadedTrackIdRef.current = null;
            void warmupCoordinatorRef.current?.clear();
            return;
        }
        preloadTrack(nextTrack);
        // Source acquisition may finish before the parent's current-track load.
        // Rebind a device preload after that load so it belongs to the active
        // transport, rather than a native lease from the previous transport.
        const onLoaded = () => {
            if (!hasDeviceOfflinePlaybackCopy(nextTrack)) return;
            if (!enginePreloadLeaseRef.current) {
                preloadTrack(nextTrack);
                return;
            }
            enginePreloadLeaseRef.current?.cancel();
            enginePreloadLeaseRef.current = null;
            lastPreloadedTrackIdRef.current = null;
            readyPreloadedTrackIdRef.current = null;
            preloadTrack(nextTrack);
        };
        audioEngine.on("load", onLoaded);
        return () => audioEngine.off("load", onLoaded);
    }, [
        playbackType,
        currentTrack,
        currentPodcast,
        isPlaying,
        queue,
        currentIndex,
        isShuffle,
        shuffleIndices,
        repeatMode,
        iosBackgroundTrackHandoffRef,
        enginePreloadLeaseRef,
        leaseController,
        lastPreloadedTrackIdRef,
        preloadTrack,
        readyPreloadedTrackIdRef,
        canAdvanceTo,
        feedbackRevision,
    ]);

    return {
        preloadTrack,
        preloadNetworkWhenDue,
        consumeReadyCurrentTrackPreload,
    };
}
