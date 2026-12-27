"use client";

import { useAudioState, type Track } from "@/lib/audio-state-context";
import { useAudioVolumeMode } from "@/lib/audio-volume-mode-context";
import { usePlaybackStatus } from "@/lib/audio-playback-context";
import { useAudioControls } from "@/lib/audio-controls-context";
import { PlaybackProgressSnapshot } from "@/components/player/PlaybackProgressSnapshot";
import {
    shouldAllowInitialPersistedTrackResume,
    shouldPreemptInFlightAudioLoad,
} from "@/lib/audio-load-preemption";
import { api } from "@/lib/api";
import { isTrackAudioStreamUrl } from "@/lib/audio/trackAudioVersions";
import { getAuthRuntimeGeneration } from "@/lib/auth-runtime-generation";
import type { PlaybackOrchestratorRefs } from "./hooks/usePlaybackOrchestratorRefs";
import { resolveNextTrackPreloadDecision } from "@/lib/audio-engine/nextTrackPreloadPolicy";

import { restartPlaybackProgressConfirmation } from "@/lib/audio-engine/playbackProgressConfirmation";
import {
    consumePlaybackAdvanceOrigin,
    getExplicitPlaybackPauseGeneration,
    getPlaybackIntentGeneration,
    isPlaybackAutoRestartSuppressed,
} from "@/lib/audio-engine/playbackAdvanceOrigin";
import {
    getTrackProviderFailureKey,
    providerFailureCooldown,
} from "@/lib/audio-engine/providerFailureCooldown";
import { resolvePlaybackOccurrenceMediaIdentity } from "@/lib/audio-engine/playbackOccurrence";
import { resolveQueueAdvance } from "@/lib/audio/queue-advance-policy";
import {
    getListenTogetherSessionSnapshot,
    isListenTogetherActiveOrPending,
    subscribeListenTogetherMembership,
} from "@/lib/listen-together-session";
import {
    isAdvancePlayIntentFresh,
    resolveLoadAutoplayDecision,
    resolvePlaybackDuration,
    resolveTrackFormatHint,
    shouldAttemptRecoveryOnUnexpectedPause,
} from "./audioPlaybackOrchestratorPolicy";
import { readMigratingStorageItem } from "@/lib/storage-migration";
import { playbackStateMachine } from "@/lib/audio";
import { markPlaybackHeartbeat } from "@/lib/audio/playback-liveness";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef, memo } from "react";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
import { resolveDeviceOfflineMediaIdentity } from "@/features/device-offline/playbackResolver";
import {
    getNextTrackInfo,
    PlaybackInterruptionError,
    isRetiredProviderTrack,
    resolveAudioLoadTimeoutPolicy,
    resolveDirectTrackSourceType,
} from "@/lib/audio-engine/audioPlaybackTrackPolicy";
import {
    AUDIO_LOAD_RETRY_DELAY_MS,
    CURRENT_TIME_KEY,
    CURRENT_TIME_TRACK_ID_KEY,
    FORMAT_TO_CODEC,
    MANUAL_YOUTUBE_STABLE_POSITION_SEC,
    MANUAL_YOUTUBE_STABLE_SWITCH_DEBOUNCE_MS,
    MANUAL_YOUTUBE_SWITCH_DEBOUNCE_MS,
    STARTUP_AUDIBLE_THRESHOLD_SEC,
    TRACK_END_WATCHDOG_BOUNDARY_SEC,
    UNEXPECTED_PAUSE_RECOVERY_DEBOUNCE_MS,
    UNEXPECTED_PAUSE_RECOVERY_MAX_BUFFERED_AHEAD_SEC,
    UNEXPECTED_PAUSE_RECOVERY_MIN_SILENCE_MS,
} from "@/lib/audio-engine/audioPlaybackOrchestratorConstants";
import {
    audioEngine,
    logPlaybackClientMetric,
    orchestratorLogger,
    podcastDebugLog,
} from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import type { DesiredLoadPlayIntent } from "./hooks";
import * as H from "./hooks";
import type { PlaybackSourceLease } from "./hooks/playbackSourceLeaseController";
import { useServerMusicSourceRecovery } from "./hooks/useServerMusicSourceRecovery";
import { subscribeRecommendationFeedbackChanges } from "@/lib/audio/recommendationFeedbackBridge";

// Native stop resets the clock. Only the explicit retry owns playback until
// it restores the retained position for this exact occurrence and identity.
function hasPendingSourceRecoveryPosition(
    refs: PlaybackOrchestratorRefs,
): boolean {
    const track = refs.currentTrackRef.current;
    return (
        refs.serverSourceRecoveryPositionRef.current?.key ===
        JSON.stringify([
            track?.id,
            track?.playlistItemId,
            track?.youtubeVideoId,
            refs.loadIdRef.current,
            getAuthRuntimeGeneration(),
        ])
    );
}

/** A committed local start reloads even the same source; cursor remaps retain the loaded identity. */
function resolveTrackRunMediaIdentity(
    track: Track,
    occurrence: number,
): string {
    const mediaId = resolvePlaybackOccurrenceMediaIdentity(
        track,
        resolveDeviceOfflineMediaIdentity(track),
    );
    return occurrence > 0
        ? `${mediaId}\u0000local-start:${occurrence}`
        : mediaId;
}
/**
 * AudioPlaybackOrchestrator - Unified audio playback using runtime audio engines
 * Handles: web playback, progress saving for audiobooks/podcasts
 * Browser media controls are handled separately by useMediaSession hook
 */
export const AudioPlaybackOrchestrator = memo(
    function AudioPlaybackOrchestrator() {
        const {
            currentTrack,
            currentAudiobook,
            currentPodcast,
            playbackType,
            repeatMode,
            setCurrentAudiobook,
            setCurrentTrack,
            setCurrentPodcast,
            setPlaybackType,
            queue,
            setQueue,
            currentIndex,
            localTrackPlaybackOccurrence,
            localTrackStartPosition,
            isShuffle,
            shuffleIndices,
            vibeMode,
            waveMode,
            recommendationFeedback,
        } = useAudioState();
        const { allows: admitsRecommendedTrack, revision: feedbackRevision } =
            recommendationFeedback;
        const admitsPreparedTrack =
            recommendationFeedback.readyFor ?? admitsRecommendedTrack;
        const prepareRecommendedTrack = recommendationFeedback.prepareTrack;
        const { volume, isMuted } = useAudioVolumeMode();
        const {
            isPlaying,
            setCurrentTime,
            setCurrentTimeFromEngine,
            setDuration,
            setIsPlaying,
            isBuffering,
            setIsBuffering,
            setTargetSeekPosition,
            canSeek,
            setCanSeek,
            setDownloadProgress,
            setStreamProfile,
        } = usePlaybackStatus();
        const { pause, advanceQueue: next, startVibeMode } = useAudioControls();
        const queryClient = useQueryClient();
        const canAdvanceTo = useCallback(
            (index: number) => {
                const track = queue[index];
                return Boolean(track && admitsRecommendedTrack(track));
            },
            [queue, admitsRecommendedTrack],
        );
        const canPrepareTo = useCallback(
            (index: number) => {
                const track = queue[index];
                return Boolean(track && admitsPreparedTrack(track));
            },
            [queue, admitsPreparedTrack],
        );
        useEffect(() => {
            if (
                playbackType === "track" &&
                repeatMode === "one" &&
                currentTrack &&
                prepareRecommendedTrack
            )
                void prepareRecommendedTrack(currentTrack);
        }, [
            playbackType,
            repeatMode,
            currentTrack,
            prepareRecommendedTrack,
            feedbackRevision,
        ]);

        useLayoutEffect(() => {
            const syncAuthority = () => {
                const local = !isListenTogetherActiveOrPending();
                audioEngine.setContinuousEnabled?.(local);
                audioEngine.setRepeatCurrent?.(
                    local &&
                        playbackType === "track" &&
                        repeatMode === "one" &&
                        (!currentTrack || admitsPreparedTrack(currentTrack)),
                );
            };
            syncAuthority();
            const unsubscribe =
                subscribeListenTogetherMembership(syncAuthority);
            const unsubscribeFeedback =
                subscribeRecommendationFeedbackChanges(syncAuthority);
            return () => {
                unsubscribe();
                unsubscribeFeedback();
                audioEngine.setRepeatCurrent?.(false);
            };
        }, [playbackType, repeatMode, currentTrack, admitsPreparedTrack]);
        const orchestratorRefs = H.usePlaybackOrchestratorRefs({
            currentTrack,
            playbackType,
            queueLength: queue.length,
            isPlaying,
            volume,
            isMuted,
        });
        const playbackSourceLeaseController =
            H.usePlaybackSourceLeaseController();
        const publishedAudioFallbackLoadIdRef = useRef<number | null>(null);
        const usedStartPositionOccurrence = useRef<number | null>(null);
        const {
            lastTrackIdRef,
            hasSeenTrackLoadRef,
            lastPlayingStateRef,
            advancePlayIntentAtMsRef,
            progressSaveIntervalRef,
            lastProgressSaveRef,
            isUserInitiatedRef,
            isLoadingRef,
            outputStateRef,
            loadIdRef,
            desiredLoadPlayRef,
            cancelledLoadPlayIdRef,
            loadTimeoutRef,
            pendingManualProviderLoadRef,
            loadTimeoutRetryCountRef,
            seekReloadListenerRef,
            seekReloadInProgressRef,
            isSeekingRef,
            loadListenerRef,
            loadErrorListenerRef,
            iosBackgroundTrackHandoffRef,
            consecutiveErrorBreakerRef,
            playbackProgressConfirmationRef,
            wasPlayingWhenHiddenRef,
            currentTrackRef,
            queueLengthRef,
            currentTimeSnapshotRef,
            currentTimeSnapshotTrackIdRef,
            playbackTypeRef,
            activeEngineTrackIdRef,
            activeEngineLoadIdRef,
            engineEventHandlersRef,
            recoverablePlayErrorPendingRef,
            unexpectedPauseRecoveryTimeoutRef,
            lastTrackTimeUpdateAtMsRef,
            ytMusicAuthenticatedRef,
            lastHandledTrackEndRef,
            trackEndWatchdogRef,
            howlerLoadStartMsRef,
            playbackStartTimingRef,
            heartbeatRef,
        } = orchestratorRefs;
        const applyCurrentOutputState = H.useApplyCurrentOutputState({
            refs: orchestratorRefs,
        });
        const { markStartupStabilityWindow, noteStartupProgress } =
            H.useStartupStability({ refs: orchestratorRefs });
        const playbackRecoveryHelpers = H.usePlaybackRecoveryHelpers({
            refs: orchestratorRefs,
        });
        const attemptServerMusicSourceRecovery = useServerMusicSourceRecovery({
            refs: orchestratorRefs,
            currentTrack,
            playbackType,
            isPlaying,
            playbackRecoveryHelpers,
            setCurrentTime,
            setIsBuffering,
            applyCurrentOutputState,
            releasePlaybackSource: playbackSourceLeaseController.release,
            getPlaybackSourceUrl: playbackSourceLeaseController.getSourceUrl,
        });
        const {
            clearPendingTrackErrorSkip,
            clearUnexpectedPauseRecoveryCheck,
            resolveBufferedAheadSec,
            clearStartupPlaybackRecovery,
            clearTransientTrackRecovery,
        } = playbackRecoveryHelpers;
        const {
            scheduleStartupPlaybackRecovery,
            scheduleTrackErrorSkip,
            attemptTransientTrackRecovery,
            attemptUnavailableYtMusicRecovery,
            unavailableYtMusicRecoveryInFlightRef,
        } = H.useTrackRecovery({
            refs: orchestratorRefs,
            playbackRecoveryHelpers,
            next,
            setCurrentTime,
            setIsBuffering,
            setCurrentTrack,
            setQueue,
        });
        H.useYtMusicAuth(ytMusicAuthenticatedRef);
        const requestAutoMatchVibe = H.useAutoMatchVibe({
            refs: orchestratorRefs,
            startVibeMode,
            radioOrigin: currentTrack?.radioOrigin,
        });
        const isCurrentEngineOccurrence = useCallback(
            () =>
                Boolean(
                    currentTrack &&
                    currentTrackRef.current === currentTrack &&
                    lastTrackIdRef.current ===
                        resolveTrackRunMediaIdentity(
                            currentTrack,
                            localTrackPlaybackOccurrence,
                        ) &&
                    playbackTypeRef.current === "track" &&
                    !isLoadingRef.current &&
                    activeEngineTrackIdRef.current === currentTrack.id &&
                    activeEngineLoadIdRef.current === loadIdRef.current &&
                    !hasPendingSourceRecoveryPosition(orchestratorRefs) &&
                    orchestratorRefs.serverSourceRecoveryLoadIdRef.current !==
                        loadIdRef.current &&
                    audioEngine.isPlaying(),
                ),
            [
                currentTrack,
                currentTrackRef,
                lastTrackIdRef,
                localTrackPlaybackOccurrence,
                playbackTypeRef,
                isLoadingRef,
                activeEngineTrackIdRef,
                activeEngineLoadIdRef,
                loadIdRef,
                orchestratorRefs,
            ],
        );
        const playEngagement = H.usePlayEngagementTracking({
            getSourceUrl: playbackSourceLeaseController.getSourceUrl,
            currentTrack,
            currentIndex,
            localTrackPlaybackOccurrence,
            playbackType,
            isCurrentEngineOccurrence,
            vibeMode,
            waveMode,
        });
        H.usePlaybackStateSync({
            refs: orchestratorRefs,
            playbackRecoveryHelpers,
            currentTrack,
            playbackType,
            queueLength: queue.length,
            setStreamProfile,
        });
        const continueQueueAfterAutoMatch = H.useQueueRecoveryEffects({
            refs: orchestratorRefs,
            vibeMode,
            playbackType,
            queue,
            queueLength: queue.length,
            currentIndex,
            isShuffle,
            shuffleIndices,
            repeatMode,
            currentTrack,
            requestAutoMatchVibe,
            advanceQueue: next,
            clearPendingTrackErrorSkip,
            clearStartupPlaybackRecovery,
            clearTransientTrackRecovery,
        });
        H.usePlaybackWatchdogs({
            refs: orchestratorRefs,
            getPlaybackSourceUrl: playbackSourceLeaseController.getSourceUrl,
            trackRecovery: {
                scheduleStartupPlaybackRecovery,
                attemptTransientTrackRecovery,
            },
            isPlaying,
            isBuffering,
            setIsBuffering,
            setIsPlaying,
        });
        H.usePlaybackMetadataSync({
            queryClient,
            playbackType,
            currentTrack,
            currentAudiobook,
            currentPodcast,
            setDuration,
        });
        const { saveAudiobookProgress, savePodcastProgress } =
            H.useProgressSaveCallbacks({
                currentAudiobook,
                currentPodcast,
                isBuffering,
                setCurrentAudiobook,
                lastProgressSaveRef,
            });
        const {
            preloadTrack: preloadNextTrack,
            preloadNetworkWhenDue,
            consumeReadyCurrentTrackPreload,
        } = H.useNextTrackPreload({
            occurrence: localTrackPlaybackOccurrence,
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
            prepareTrack: prepareRecommendedTrack,
            feedbackRevision,
            refs: orchestratorRefs,
        });
        useLayoutEffect(() => {
            const handleTimeUpdate = (data: {
                timeSec: number;
                time?: number;
            }) => {
                if (
                    orchestratorRefs.serverSourceRecoveryLoadIdRef.current ===
                        loadIdRef.current ||
                    hasPendingSourceRecoveryPosition(orchestratorRefs)
                )
                    return;
                const currentTimeValue =
                    typeof data.timeSec === "number"
                        ? data.timeSec
                        : (data.time ?? 0);
                if (audioEngine.isPlaying()) {
                    markPlaybackHeartbeat();
                }
                const invocationTrackId =
                    playbackType === "track"
                        ? (currentTrack?.id ?? null)
                        : null;
                // Respect the seek lock and reject stale prior-track callbacks.
                // Loading may still expose the prior position before load replaces
                // the source, so engine time must not update UI in that window.
                if (!isLoadingRef.current) {
                    setCurrentTimeFromEngine(
                        currentTimeValue,
                        invocationTrackId,
                    );
                }
                if (playbackTypeRef.current === "track") {
                    const liveTrackId = currentTrackRef.current?.id ?? null;
                    // Real progress can precede the synthetic load callback. Treat it
                    // as loaded so startup retries do not restart healthy playback.
                    if (
                        isLoadingRef.current &&
                        liveTrackId &&
                        currentTimeValue >= STARTUP_AUDIBLE_THRESHOLD_SEC
                    ) {
                        if (loadTimeoutRef.current) {
                            clearTimeout(loadTimeoutRef.current);
                            loadTimeoutRef.current = null;
                        }
                        loadTimeoutRetryCountRef.current = 0;
                        isLoadingRef.current = false;
                        activeEngineTrackIdRef.current = liveTrackId;
                        activeEngineLoadIdRef.current = loadIdRef.current;
                        logPlaybackClientMetric(
                            "session.startup_timeout_skip",
                            {
                                trackId: liveTrackId,
                                sourceType: currentTrackRef.current
                                    ? resolveDirectTrackSourceType(
                                          currentTrackRef.current,
                                      )
                                    : "unknown",
                                reason: "progress_before_load_event",
                            },
                        );
                    }

                    lastTrackTimeUpdateAtMsRef.current = Date.now();
                    if (audioEngine.isPlaying()) {
                        clearUnexpectedPauseRecoveryCheck();
                    }
                    noteStartupProgress(liveTrackId, currentTimeValue);

                    const durationSec = audioEngine.getDuration();
                    preloadNetworkWhenDue({
                        currentTimeSec: currentTimeValue,
                        isLoading: isLoadingRef.current,
                        liveTrackId,
                        loadedDurationSec: durationSec,
                    });
                    const isEndAdjacent =
                        !isLoadingRef.current &&
                        Boolean(liveTrackId) &&
                        Number.isFinite(durationSec) &&
                        durationSec > 0 &&
                        durationSec - currentTimeValue <=
                            TRACK_END_WATCHDOG_BOUNDARY_SEC;
                    if (isEndAdjacent && liveTrackId) {
                        trackEndWatchdogRef.current?.arm({
                            trackId: liveTrackId,
                            loadId: loadIdRef.current,
                            statusWasPlaying:
                                audioEngine.isPlaying() ||
                                playbackStateMachine.isPlaying ||
                                isPlaying ||
                                lastPlayingStateRef.current,
                        });
                    } else {
                        trackEndWatchdogRef.current?.clear();
                    }
                }

                heartbeatRef.current?.notifyProgress(currentTimeValue);
                playEngagement.noteProgress(currentTimeValue);
            };

            const handleLoad = (data: {
                durationSec: number;
                duration?: number;
            }) => {
                if (
                    orchestratorRefs.serverSourceRecoveryLoadIdRef.current ===
                        loadIdRef.current ||
                    hasPendingSourceRecoveryPosition(orchestratorRefs)
                )
                    return;
                trackEndWatchdogRef.current?.clear();
                const loadedDuration =
                    typeof data.durationSec === "number"
                        ? data.durationSec
                        : (data.duration ?? 0);
                const metadataDuration =
                    currentTrack?.duration ||
                    currentAudiobook?.duration ||
                    currentPodcast?.duration ||
                    0;
                const isRemote = currentTrack?.streamSource === "youtube";
                setDuration(
                    resolvePlaybackDuration({
                        loadedDurationSec: loadedDuration,
                        metadataDurationSec: metadataDuration,
                        isRemoteStream: isRemote,
                    }),
                );
                const desiredLoadPlay = desiredLoadPlayRef.current;
                const shouldPlayAfterLoad = Boolean(
                    desiredLoadPlay?.shouldPlay &&
                    desiredLoadPlay.loadId === loadIdRef.current,
                );

                // Autoplaying loads remain transitional until the engine's play
                // event lands. READY deliberately means the load should stay paused.
                if (
                    playbackStateMachine.getState() === "LOADING" &&
                    !shouldPlayAfterLoad
                ) {
                    playbackStateMachine.transition("READY");
                }

                if (
                    playbackType === "track" &&
                    currentTrack?.id &&
                    (lastPlayingStateRef.current ||
                        isPlaying ||
                        shouldPlayAfterLoad)
                ) {
                    scheduleStartupPlaybackRecovery(currentTrack.id);
                }

                if (howlerLoadStartMsRef.current > 0) {
                    const durationMs =
                        Date.now() - howlerLoadStartMsRef.current;
                    howlerLoadStartMsRef.current = 0;
                    logPlaybackClientMetric("player.engine_startup", {
                        durationMs,
                        trackId: currentTrack?.id ?? null,
                        sourceType: currentTrack
                            ? resolveDirectTrackSourceType(currentTrack)
                            : "unknown",
                        playbackType,
                    });
                }
            };

            const rejectTrackEnd = (
                reason:
                    | "engine_source_loading"
                    | "stale_engine_load"
                    | "stale_engine_track"
                    | "duplicate_end",
                details: Record<string, unknown> = {},
            ): void => {
                const fields = {
                    reason,
                    currentTrackId: currentTrackRef.current?.id ?? null,
                    activeEngineTrackId: activeEngineTrackIdRef.current,
                    activeLoadId: activeEngineLoadIdRef.current,
                };
                orchestratorLogger.warn("Rejected track end event", {
                    ...fields,
                    ...details,
                });
                logPlaybackClientMetric("player.track_end_rejected", fields);
            };

            const handleEnd = (viaWatchdog: boolean = false) => {
                const isListenTogether = Boolean(
                    getListenTogetherSessionSnapshot()?.groupId,
                );
                const currentTrackId = currentTrackRef.current?.id ?? null;
                const advanceEndedTrack = (): void => {
                    advancePlayIntentAtMsRef.current = Date.now();
                    logPlaybackClientMetric("player.track_end_advanced", {
                        trackId: currentTrackId,
                        viaWatchdog,
                    });
                    next(null);
                };
                if (playbackType === "track") {
                    if (isLoadingRef.current) {
                        rejectTrackEnd("engine_source_loading", {
                            currentLoadId: loadIdRef.current,
                        });
                        return;
                    }

                    // Guard: stale end event from a previous load cycle
                    if (activeEngineLoadIdRef.current !== loadIdRef.current) {
                        rejectTrackEnd("stale_engine_load", {
                            currentLoadId: loadIdRef.current,
                        });
                        return;
                    }
                    const activeEngineTrackId = activeEngineTrackIdRef.current;
                    if (
                        currentTrackId &&
                        activeEngineTrackId &&
                        currentTrackId !== activeEngineTrackId
                    ) {
                        rejectTrackEnd("stale_engine_track");
                        return;
                    }

                    const activeLoadId = loadIdRef.current;
                    const now = Date.now();
                    const lastHandled = lastHandledTrackEndRef.current;
                    if (repeatMode !== "one") {
                        if (
                            currentTrackId &&
                            lastHandled.trackId === currentTrackId &&
                            lastHandled.loadId === activeLoadId &&
                            now - lastHandled.handledAtMs < 1500
                        ) {
                            rejectTrackEnd("duplicate_end", {
                                sinceLastHandledMs:
                                    now - lastHandled.handledAtMs,
                            });
                            return;
                        }
                    }
                    // Publish completion for every playback cycle, including
                    // repeat-one, so in-flight error work loses its owner.
                    lastHandledTrackEndRef.current = {
                        trackId: currentTrackId,
                        loadId: activeLoadId,
                        handledAtMs: now,
                    };
                    trackEndWatchdogRef.current?.clear();
                    // A buffered source can finish after a transient recovery
                    // was queued. That old timer/load listener no longer owns
                    // playback while next-track continuation is pending.
                    clearUnexpectedPauseRecoveryCheck();
                    clearTransientTrackRecovery(false);
                    playEngagement.finishCompleted();
                }

                if (playbackType === "audiobook" && currentAudiobook) {
                    saveAudiobookProgress(true);
                } else if (playbackType === "podcast" && currentPodcast) {
                    savePodcastProgress(true);
                }

                // Handle track advancement based on playback type
                if (playbackType === "podcast") {
                    // Episodes advance through the same unified mixed-media queue
                    // as tracks; pause when the queue has nowhere left to go.
                    const podcastAdvance = resolveQueueAdvance({
                        action: "next",
                        queue,
                        currentIndex,
                        isShuffle,
                        shuffleIndices,
                        repeatMode,
                    });
                    if (podcastAdvance.kind === "stop") {
                        pause();
                    } else {
                        advancePlayIntentAtMsRef.current = Date.now();
                        next(null);
                    }
                } else if (playbackType === "audiobook") {
                    pause();
                } else if (playbackType === "track") {
                    if (
                        repeatMode === "one" &&
                        !isListenTogether &&
                        currentTrack &&
                        admitsPreparedTrack(currentTrack)
                    ) {
                        playbackProgressConfirmationRef.current =
                            restartPlaybackProgressConfirmation(
                                currentTrack?.id ?? null,
                            );
                        audioEngine.seek(0);
                        audioEngine.play();
                    } else {
                        // Preload before React updates to retain the iOS audio session.
                        // The track-change load promotes this instance instead of
                        // creating a redundant stream.
                        const preloadDecision = resolveNextTrackPreloadDecision(
                            {
                                playbackType,
                                repeatMode,
                                isListenTogether,
                                isLoading: isLoadingRef.current,
                            },
                        );
                        if (preloadDecision.shouldPreload) {
                            const nextTrack = getNextTrackInfo(
                                queue,
                                currentIndex,
                                isShuffle,
                                shuffleIndices,
                                repeatMode,
                                canAdvanceTo,
                            );
                            if (nextTrack) {
                                preloadNextTrack(nextTrack, {
                                    allowNetworkYouTube: true,
                                });
                            }
                        }

                        if (continueQueueAfterAutoMatch(viaWatchdog)) return;
                        if (
                            !isListenTogether &&
                            resolveQueueAdvance({
                                action: "next",
                                queue,
                                currentIndex,
                                isShuffle,
                                shuffleIndices,
                                repeatMode,
                                canAdvanceTo,
                            }).kind === "stop"
                        ) {
                            pause();
                            return;
                        }
                        advanceEndedTrack();
                    }
                } else {
                    pause();
                }
            };

            const handleError = H.createPlaybackErrorHandler({
                refs: orchestratorRefs,
                playbackType,
                currentTrack,
                queueLength: queue.length,
                setIsPlaying,
                setIsBuffering,
                setCurrentTrack,
                setCurrentAudiobook,
                setCurrentPodcast,
                setPlaybackType,
                clearPendingTrackErrorSkip,
                clearStartupPlaybackRecovery,
                clearTransientTrackRecovery,
                releasePlaybackSource: playbackSourceLeaseController.release,
                getPlaybackSourceUrl:
                    playbackSourceLeaseController.getSourceUrl,
                attemptUnavailableYtMusicRecovery,
                attemptServerMusicSourceRecovery,
                attemptTransientTrackRecovery,
                scheduleTrackErrorSkip,
                finishFailedPlay: playEngagement.finishFailed,
            });

            const handlePlay = () => {
                markPlaybackHeartbeat();
                playbackStateMachine.transition("PLAYING");
                clearUnexpectedPauseRecoveryCheck();
                clearStartupPlaybackRecovery();
                clearTransientTrackRecovery(false);
                if (recoverablePlayErrorPendingRef.current) {
                    recoverablePlayErrorPendingRef.current = false;
                    setIsBuffering(false);
                }
                if (playbackTypeRef.current === "track") {
                    lastTrackTimeUpdateAtMsRef.current = Date.now();
                    playEngagement.startCurrentPlay();
                }

                if (!isUserInitiatedRef.current) {
                    setIsPlaying(true);
                }
                isUserInitiatedRef.current = false;
            };

            const handlePause = () => {
                trackEndWatchdogRef.current?.clear();
                iosBackgroundTrackHandoffRef.current.reset();
                if (isLoadingRef.current) return;
                if (seekReloadInProgressRef.current) return;
                clearUnexpectedPauseRecoveryCheck();

                const currentPositionSec = Math.max(
                    0,
                    typeof audioEngine.getActualCurrentTime === "function"
                        ? audioEngine.getActualCurrentTime()
                        : audioEngine.getCurrentTime(),
                );
                const durationSec = audioEngine.getDuration();
                const nearTrackEnd =
                    Number.isFinite(durationSec) &&
                    durationSec > 0 &&
                    durationSec - currentPositionSec <= 0.75;
                const hasPlayIntent =
                    playbackStateMachine.isPlaying ||
                    isPlaying ||
                    lastPlayingStateRef.current;
                const isNonUserPause = !isUserInitiatedRef.current;

                // In a listen-together session as a follower, the host heartbeat
                // mechanism handles playback recovery. Independent pause recovery
                // would race with it and cause overlapping audio.
                const ltSession = getListenTogetherSessionSnapshot();
                const isListenTogetherFollower = Boolean(
                    ltSession?.groupId && !ltSession.isHost,
                );

                const shouldAttemptUnexpectedPauseRecovery =
                    playbackType === "track" &&
                    isNonUserPause &&
                    hasPlayIntent &&
                    !nearTrackEnd &&
                    !isListenTogetherFollower;

                if (shouldAttemptUnexpectedPauseRecovery) {
                    const pauseObservedAtMs = Date.now();
                    const pausedTrackId = currentTrack?.id ?? null;
                    const pausedLoadId = loadIdRef.current;
                    const pausedIntentGeneration =
                        getPlaybackIntentGeneration();

                    const finalizeAsRegularPause = () => {
                        if (playbackStateMachine.isPlaying) {
                            playbackStateMachine.transition("READY");
                        }
                        if (!isUserInitiatedRef.current) {
                            setIsPlaying(false);
                        }
                    };

                    const runUnexpectedPauseRecoveryCheck = () => {
                        unexpectedPauseRecoveryTimeoutRef.current = null;

                        if (
                            playbackTypeRef.current !== "track" ||
                            seekReloadInProgressRef.current ||
                            isLoadingRef.current ||
                            loadIdRef.current !== pausedLoadId ||
                            getPlaybackIntentGeneration() !==
                                pausedIntentGeneration ||
                            getExplicitPlaybackPauseGeneration() !== 0 ||
                            isPlaybackAutoRestartSuppressed()
                        ) {
                            return;
                        }

                        const liveTrackId = currentTrackRef.current?.id ?? null;
                        if (!liveTrackId || liveTrackId !== pausedTrackId) {
                            return;
                        }

                        const stillPaused = !audioEngine.isPlaying();
                        if (!stillPaused) {
                            return;
                        }

                        const silenceSinceTimeUpdateMs = Math.max(
                            0,
                            Date.now() - lastTrackTimeUpdateAtMsRef.current,
                        );
                        if (
                            silenceSinceTimeUpdateMs <
                            UNEXPECTED_PAUSE_RECOVERY_MIN_SILENCE_MS
                        ) {
                            const remainingSilenceMs =
                                UNEXPECTED_PAUSE_RECOVERY_MIN_SILENCE_MS -
                                silenceSinceTimeUpdateMs;
                            unexpectedPauseRecoveryTimeoutRef.current =
                                setTimeout(
                                    runUnexpectedPauseRecoveryCheck,
                                    Math.min(
                                        UNEXPECTED_PAUSE_RECOVERY_DEBOUNCE_MS,
                                        Math.max(remainingSilenceMs, 50),
                                    ),
                                );
                            return;
                        }

                        const bufferedAheadSec = resolveBufferedAheadSec();
                        const hasBufferedAheadMeasurement =
                            Number.isFinite(bufferedAheadSec);
                        const hasLowBufferedAhead =
                            shouldAttemptRecoveryOnUnexpectedPause(
                                bufferedAheadSec,
                                UNEXPECTED_PAUSE_RECOVERY_MAX_BUFFERED_AHEAD_SEC,
                            );

                        if (!hasBufferedAheadMeasurement) {
                            logPlaybackClientMetric("player.unexpected_pause", {
                                reason: "pause_without_buffered_ahead_measurement",
                                trackId: liveTrackId,
                                sourceType: currentTrackRef.current
                                    ? resolveDirectTrackSourceType(
                                          currentTrackRef.current,
                                      )
                                    : "unknown",
                                hasPlayIntent,
                                nearTrackEnd,
                                bufferedAheadSec,
                                silenceSinceTimeUpdateMs,
                            });
                            finalizeAsRegularPause();
                            return;
                        }

                        // A background native element can be paused by the browser
                        // with a fully buffered source. Buffer availability does
                        // not turn that interruption into an intentional pause.
                        const hasBufferedBackgroundInterruption =
                            audioEngine.getActiveEngineDescriptor() ===
                                "native" &&
                            typeof document !== "undefined" &&
                            document.visibilityState === "hidden";
                        if (
                            !hasLowBufferedAhead &&
                            !hasBufferedBackgroundInterruption
                        ) {
                            logPlaybackClientMetric("player.unexpected_pause", {
                                reason: "pause_with_buffered_ahead",
                                trackId: liveTrackId,
                                sourceType: currentTrackRef.current
                                    ? resolveDirectTrackSourceType(
                                          currentTrackRef.current,
                                      )
                                    : "unknown",
                                hasPlayIntent,
                                nearTrackEnd,
                                bufferedAheadSec,
                                silenceSinceTimeUpdateMs,
                            });
                            finalizeAsRegularPause();
                            return;
                        }

                        const pauseError = new PlaybackInterruptionError(
                            "unexpected_pause",
                        );
                        logPlaybackClientMetric("player.unexpected_pause", {
                            reason: "engine_pause_while_play_intent_stall_confirmed",
                            trackId: liveTrackId,
                            sourceType: currentTrackRef.current
                                ? resolveDirectTrackSourceType(
                                      currentTrackRef.current,
                                  )
                                : "unknown",
                            hasPlayIntent,
                            nearTrackEnd,
                            bufferedAheadSec,
                            silenceSinceTimeUpdateMs,
                            debounceElapsedMs: Math.max(
                                0,
                                Date.now() - pauseObservedAtMs,
                            ),
                            stateMachineState: playbackStateMachine.getState(),
                            uiIsPlaying: isPlaying,
                        });
                        setIsBuffering(true);
                        playbackStateMachine.forceTransition("LOADING");
                        const didScheduleTransientRecovery =
                            attemptTransientTrackRecovery(
                                liveTrackId,
                                pauseError,
                            );
                        if (didScheduleTransientRecovery) {
                            return;
                        }

                        setIsPlaying(false);
                        setIsBuffering(false);
                        playbackStateMachine.forceTransition("READY");
                    };

                    unexpectedPauseRecoveryTimeoutRef.current = setTimeout(
                        runUnexpectedPauseRecoveryCheck,
                        UNEXPECTED_PAUSE_RECOVERY_DEBOUNCE_MS,
                    );
                    isUserInitiatedRef.current = false;
                    return;
                }
                if (isNonUserPause && playbackType === "track") {
                    logPlaybackClientMetric("player.unexpected_pause", {
                        reason: nearTrackEnd
                            ? "pause_near_track_end"
                            : "pause_without_play_intent",
                        trackId: currentTrack?.id ?? null,
                        sourceType: currentTrack
                            ? resolveDirectTrackSourceType(currentTrack)
                            : "unknown",
                        hasPlayIntent,
                        nearTrackEnd,
                        stateMachineState: playbackStateMachine.getState(),
                        uiIsPlaying: isPlaying,
                    });
                }

                // Transition state machine to READY (paused)
                if (playbackStateMachine.isPlaying) {
                    playbackStateMachine.transition("READY");
                }

                if (!isUserInitiatedRef.current) {
                    setIsPlaying(false);
                }
                isUserInitiatedRef.current = false;
            };
            engineEventHandlersRef.current = {
                handleTimeUpdate,
                handleLoad,
                handleEnd,
                handleError: (data) => {
                    if (
                        publishedAudioFallbackLoadIdRef.current ===
                        loadIdRef.current
                    ) {
                        // No engine source belongs to the replacement yet.
                        return Promise.resolve();
                    }
                    const source = playbackSourceLeaseController.getSourceUrl();
                    const loadError = loadErrorListenerRef.current;
                    if (
                        isLoadingRef.current &&
                        source &&
                        isTrackAudioStreamUrl(source) &&
                        loadError &&
                        !data.recoverable &&
                        data.code !== "NotAllowedError"
                    ) {
                        // The per-load handler can retry the original recording
                        // before provider recovery treats this as a track failure.
                        loadError();
                        return Promise.resolve();
                    }
                    return handleError(data);
                },
                handlePlay,
                handlePause,
                cleanup: () => {
                    clearUnexpectedPauseRecoveryCheck();
                    iosBackgroundTrackHandoffRef.current.reset();
                },
            };
        });
        H.useAudioEngineBindings({
            refs: orchestratorRefs,
            uiIsPlaying: isPlaying,
            onPlaybackProgressConfirmed: () => {
                clearPendingTrackErrorSkip();
                clearTransientTrackRecovery(true);
            },
        });
        H.useForegroundRecovery({
            currentAudiobook,
            currentPodcast,
            next,
            setIsBuffering,
            wasPlayingWhenHiddenRef,
            consecutiveErrorBreakerRef,
            currentTrackRef,
            playbackTypeRef,
            loadIdRef,
            lastHandledTrackEndRef,
            activeEngineTrackIdRef,
            activeEngineLoadIdRef,
            advancePlayIntentAtMsRef,
            trackEndWatchdogRef,
        });
        useEffect(() => {
            // Keep queue-triggered loads aligned with the latest UI output state,
            // even when track and volume updates are committed in the same render.
            outputStateRef.current = { volume, isMuted };

            const currentMediaId = currentTrack
                ? resolveTrackRunMediaIdentity(
                      currentTrack,
                      localTrackPlaybackOccurrence,
                  )
                : currentAudiobook?.id || currentPodcast?.id || null;

            if (!currentMediaId) {
                trackEndWatchdogRef.current?.clear();
                desiredLoadPlayRef.current = null;
                cancelledLoadPlayIdRef.current = null;
                wasPlayingWhenHiddenRef.current = false;
                markStartupStabilityWindow(null, "media_cleared");
                setStreamProfile(null);
                clearPendingTrackErrorSkip();
                clearStartupPlaybackRecovery();
                clearTransientTrackRecovery(true);
                if (loadTimeoutRef.current) {
                    clearTimeout(loadTimeoutRef.current);
                    loadTimeoutRef.current = null;
                }
                if (pendingManualProviderLoadRef.current) {
                    clearTimeout(pendingManualProviderLoadRef.current.timeout);
                    pendingManualProviderLoadRef.current = null;
                }
                loadTimeoutRetryCountRef.current = 0;
                activeEngineTrackIdRef.current = null;
                iosBackgroundTrackHandoffRef.current.reset();
                audioEngine.stop();
                playbackSourceLeaseController.release();
                lastTrackIdRef.current = null;
                isLoadingRef.current = false;
                playbackStateMachine.forceTransition("IDLE");
                heartbeatRef.current?.stop();
                return;
            }

            const previousMediaId = lastTrackIdRef.current;
            if (currentMediaId !== previousMediaId) {
                trackEndWatchdogRef.current?.clear();
                iosBackgroundTrackHandoffRef.current.reset();
                if (pendingManualProviderLoadRef.current) {
                    clearTimeout(pendingManualProviderLoadRef.current.timeout);
                    pendingManualProviderLoadRef.current = null;
                }
            }

            if (currentMediaId === previousMediaId) {
                // Skip if a seek operation is in progress - the seek handler will manage playback
                if (isSeekingRef.current) {
                    return;
                }

                // The load-complete handler starts playback; a second play click
                // here could race it and produce overlapping streams.
                if (
                    isLoadingRef.current ||
                    hasPendingSourceRecoveryPosition(orchestratorRefs)
                ) {
                    return;
                }

                const shouldPlay = lastPlayingStateRef.current || isPlaying;
                const isCurrentlyPlaying = audioEngine.isPlaying();

                if (shouldPlay && !isCurrentlyPlaying) {
                    applyCurrentOutputState();
                    audioEngine.play();
                }
                return;
            }

            // Snapshot before stop() clears the old engine state. Idle/paused
            // playback has no burst to drain, but an in-flight selection must
            // retain the long gate even though its engine is not playing yet.
            const previousPlaybackWasSettled =
                !isLoadingRef.current &&
                (previousMediaId === null ||
                    !audioEngine.isPlaying() ||
                    audioEngine.getActualCurrentTime() >=
                        MANUAL_YOUTUBE_STABLE_POSITION_SEC);

            const loadStartedAtMs = Date.now();
            const pendingAdvanceStartedAtMs = advancePlayIntentAtMsRef.current;
            const hasAdvancePlayIntent = isAdvancePlayIntentFresh(
                pendingAdvanceStartedAtMs,
                loadStartedAtMs,
            );
            const advanceOrigin = consumePlaybackAdvanceOrigin();
            const preparedCurrentTrackSource =
                playbackType === "track" &&
                currentTrack &&
                consumeReadyCurrentTrackPreload(currentTrack);
            const currentTrackPreloadWasReady = Boolean(
                preparedCurrentTrackSource,
            );
            const providerFailureKey = currentTrack
                ? getTrackProviderFailureKey(currentTrack)
                : null;
            // A prepared natural handoff must not pause/reset the primary
            // element between sources. Native load replaces src on that SAME
            // element, so it already prevents overlap. All manual, cold,
            // and in-flight switches retain the eager stop below.
            const preserveNativeHandoff =
                hasAdvancePlayIntent &&
                advanceOrigin === null &&
                currentTrackPreloadWasReady &&
                !isLoadingRef.current &&
                audioEngine.getActiveEngineDescriptor() === "native" &&
                !isListenTogetherActiveOrPending() &&
                !(
                    providerFailureKey &&
                    providerFailureCooldown.isCoolingDown(providerFailureKey)
                );

            if (previousMediaId !== null && !preserveNativeHandoff) {
                // Stop the previous source while an unprepared source resolves.
                audioEngine.stop();
                activeEngineTrackIdRef.current = null;
            }
            if (preparedCurrentTrackSource) {
                playbackSourceLeaseController.adopt(preparedCurrentTrackSource);
            }

            if (
                shouldPreemptInFlightAudioLoad({
                    currentMediaId,
                    previousMediaId,
                    isLoading: isLoadingRef.current,
                })
            ) {
                // Preempt in-flight loads so the new selection is not dropped.
                clearPendingTrackErrorSkip();
                clearStartupPlaybackRecovery();
                clearTransientTrackRecovery(true);
                if (loadTimeoutRef.current) {
                    clearTimeout(loadTimeoutRef.current);
                    loadTimeoutRef.current = null;
                }
                if (loadListenerRef.current) {
                    audioEngine.off("load", loadListenerRef.current);
                    loadListenerRef.current = null;
                }
                if (loadErrorListenerRef.current) {
                    audioEngine.off("loaderror", loadErrorListenerRef.current);
                    loadErrorListenerRef.current = null;
                }
                if (seekReloadListenerRef.current) {
                    audioEngine.off("load", seekReloadListenerRef.current);
                    seekReloadListenerRef.current = null;
                }
                seekReloadInProgressRef.current = false;
                activeEngineTrackIdRef.current = null;
                audioEngine.stop();
                isLoadingRef.current = false;
            }

            if (isLoadingRef.current) return;

            isLoadingRef.current = true;
            activeEngineTrackIdRef.current = null;
            activeEngineLoadIdRef.current = -1;
            lastTrackIdRef.current = currentMediaId;
            loadIdRef.current += 1;
            const thisLoadId = loadIdRef.current;
            desiredLoadPlayRef.current = null;
            cancelledLoadPlayIdRef.current = null;
            advancePlayIntentAtMsRef.current = null;
            if (advanceOrigin?.origin === "manual") {
                consecutiveErrorBreakerRef.current.reset();
            }
            if (
                playbackType === "track" &&
                currentTrack &&
                isRetiredProviderTrack(currentTrack)
            ) {
                isLoadingRef.current = false;
                setIsBuffering(false);
                logPlaybackClientMetric("player.retired_provider_skip", {
                    trackId: currentTrack.id,
                    sourceType: "tidal",
                });
                scheduleTrackErrorSkip(currentTrack.id);
                return;
            }
            const skipCoolingProvider =
                playbackType === "track" &&
                currentTrack &&
                advanceOrigin?.origin !== "manual" &&
                providerFailureKey &&
                providerFailureCooldown.isCoolingDown(providerFailureKey);
            loadTimeoutRetryCountRef.current = 0;
            playbackStartTimingRef.current = {
                trackId:
                    playbackType === "track"
                        ? (currentTrack?.id ?? null)
                        : null,
                loadId: thisLoadId,
                startedAtMs: loadStartedAtMs,
                transitionStartedAtMs: hasAdvancePlayIntent
                    ? pendingAdvanceStartedAtMs
                    : null,
                reported: false,
            };
            markStartupStabilityWindow(
                playbackType === "track" ? (currentTrack?.id ?? null) : null,
                "track_load_started",
            );

            if (loadTimeoutRef.current) {
                clearTimeout(loadTimeoutRef.current);
                loadTimeoutRef.current = null;
            }

            // Transition state machine to LOADING
            playbackStateMachine.forceTransition("LOADING");
            // Protect an in-flight first load from a waiting service-worker
            // activation before the engine can emit its first play/progress
            // event. The heartbeat expires, so a genuinely stuck load still
            // cannot postpone an update indefinitely.
            markPlaybackHeartbeat();

            let streamUrl: string | null = null;
            let startTime = 0;

            if (playbackType === "track" && currentTrack) {
                const isInitialTrackLoad = !hasSeenTrackLoadRef.current;
                if (isInitialTrackLoad) {
                    hasSeenTrackLoadRef.current = true;
                }

                if (currentTrack.streamSource === "audius") {
                    // Metadata locator only: the source lease revalidates and resolves it
                    // before any native media load. Never fall through to local/YouTube.
                    streamUrl = `/api/audius/tracks/${encodeURIComponent(currentTrack.provider?.providerTrackId ?? "")}/playback`;
                } else if (
                    currentTrack.streamSource === "youtube" &&
                    currentTrack.youtubeVideoId
                ) {
                    // Playback is always public: user OAuth only unlocks private
                    // YouTube Music library surfaces, not the yt-dlp audio path.
                    streamUrl = api.getYtMusicStreamUrl(
                        currentTrack.youtubeVideoId,
                        undefined,
                        true,
                    );
                } else if (
                    currentTrack.streamSource === "youtube-direct" &&
                    currentTrack.youtubeVideoId
                ) {
                    streamUrl = api.getYouTubeStreamUrl(
                        currentTrack.youtubeVideoId,
                    );
                } else if (currentTrack.streamSource === "peer") {
                    // The consumer library route applies the peer stream fallback ladder.
                    streamUrl = api.getStreamUrl(currentTrack.id);
                } else {
                    streamUrl = api.getStreamUrl(currentTrack.id);
                }
                // Only restore persisted position on initial player boot when
                // Listen Together playback is not active or pending.
                const allowPersistedResume =
                    shouldAllowInitialPersistedTrackResume({
                        isInitialTrackLoad,
                        listenTogetherActiveOrPending:
                            isListenTogetherActiveOrPending(),
                    });
                if (
                    !isListenTogetherActiveOrPending() &&
                    localTrackStartPosition?.trackId === currentTrack.id &&
                    usedStartPositionOccurrence.current !==
                        localTrackPlaybackOccurrence
                ) {
                    usedStartPositionOccurrence.current =
                        localTrackPlaybackOccurrence;
                    startTime = localTrackStartPosition.seconds;
                } else if (
                    allowPersistedResume &&
                    typeof window !== "undefined"
                ) {
                    let resumeTrackId: string | null = null;
                    let persistedCurrentTime = 0;
                    try {
                        resumeTrackId = readMigratingStorageItem(
                            CURRENT_TIME_TRACK_ID_KEY,
                        );
                        const persistedRaw =
                            readMigratingStorageItem(CURRENT_TIME_KEY);
                        const parsed = Number.parseFloat(
                            String(persistedRaw ?? "0"),
                        );
                        persistedCurrentTime = Number.isFinite(parsed)
                            ? Math.max(0, parsed)
                            : 0;
                    } catch {
                        resumeTrackId = null;
                        persistedCurrentTime = 0;
                    }

                    if (
                        resumeTrackId === currentTrack.id &&
                        persistedCurrentTime > 0
                    ) {
                        startTime = persistedCurrentTime;
                    }
                }
            } else if (playbackType === "audiobook" && currentAudiobook) {
                streamUrl = api.getAudiobookStreamUrl(currentAudiobook.id);
                startTime = currentAudiobook.progress?.currentTime || 0;
            } else if (playbackType === "podcast" && currentPodcast) {
                const [podcastId, episodeId] = currentPodcast.id.split(":");
                streamUrl = api.getPodcastEpisodeStreamUrl(
                    podcastId,
                    episodeId,
                );
                startTime = currentPodcast.progress?.currentTime || 0;
                podcastDebugLog("load podcast", {
                    currentPodcastId: currentPodcast.id,
                    podcastId,
                    episodeId,
                    title: currentPodcast.title,
                    podcastTitle: currentPodcast.podcastTitle,
                    startTime,
                    loadId: thisLoadId,
                });
            }

            if (streamUrl) {
                const networkUrl = streamUrl;
                const authGeneration = getAuthRuntimeGeneration();
                const isCurrentLoad = () =>
                    loadIdRef.current === thisLoadId &&
                    isLoadingRef.current &&
                    getAuthRuntimeGeneration() === authGeneration;
                let capturedLoadPlayIntent: DesiredLoadPlayIntent | null = null;
                const startAudioEngineLoad = (
                    resolvedStreamUrl: string,
                ): void => {
                    const streamUrl = resolvedStreamUrl;
                    const isPublishedAudio = isTrackAudioStreamUrl(streamUrl);
                    const {
                        timeoutMs: loadTimeoutMs,
                        maxRetries: loadTimeoutRetries,
                    } = resolveAudioLoadTimeoutPolicy(
                        playbackType,
                        currentTrack,
                        streamUrl,
                    );
                    setCurrentTime(Math.max(0, startTime));
                    const wasEnginePlayingBeforeLoad = audioEngine.isPlaying();
                    const fallbackDuration =
                        currentTrack?.duration ||
                        currentAudiobook?.duration ||
                        currentPodcast?.duration ||
                        0;
                    setDuration(fallbackDuration);

                    const format =
                        currentTrack?.streamSource === "audius" ||
                        isPublishedAudio
                            ? "mp3"
                            : resolveTrackFormatHint(currentTrack ?? null);

                    if (playbackType === "track" && currentTrack) {
                        setStreamProfile({
                            mode: "direct",
                            sourceType:
                                resolveDirectTrackSourceType(currentTrack),
                            codec:
                                (format ? FORMAT_TO_CODEC[format] : null) ??
                                null,
                            bitrateKbps: null,
                        });
                    } else {
                        setStreamProfile(null);
                    }

                    const clearLoadListeners = () => {
                        if (loadListenerRef.current) {
                            audioEngine.off("load", loadListenerRef.current);
                            loadListenerRef.current = null;
                        }
                        if (loadErrorListenerRef.current) {
                            audioEngine.off(
                                "loaderror",
                                loadErrorListenerRef.current,
                            );
                            loadErrorListenerRef.current = null;
                        }
                    };

                    const fallBackToStandardAudio = (): boolean => {
                        if (
                            !isPublishedAudio ||
                            !currentTrack ||
                            !isCurrentLoad()
                        ) {
                            return false;
                        }
                        clearLoadListeners();
                        if (loadTimeoutRef.current) {
                            clearTimeout(loadTimeoutRef.current);
                            loadTimeoutRef.current = null;
                        }
                        publishedAudioFallbackLoadIdRef.current = thisLoadId;
                        loadTimeoutRetryCountRef.current = 0;
                        audioEngine.stop();
                        startTrackSource(currentTrack, false);
                        return true;
                    };

                    const startLoadAttempt = () => {
                        clearLoadListeners();

                        if (loadTimeoutRef.current) {
                            clearTimeout(loadTimeoutRef.current);
                            loadTimeoutRef.current = null;
                        }

                        if (
                            loadIdRef.current !== thisLoadId ||
                            !isLoadingRef.current
                        ) {
                            return;
                        }

                        const deferAutoplay = startTime > 0;
                        if (!capturedLoadPlayIntent) {
                            const listenTogetherSnapshotForLoad =
                                getListenTogetherSessionSnapshot();
                            const wasPlayingBeforeLoad =
                                lastPlayingStateRef.current ||
                                wasEnginePlayingBeforeLoad;
                            const resolvedShouldAutoPlay =
                                resolveLoadAutoplayDecision({
                                    wasPlayingBeforeLoad,
                                    hasAdvancePlayIntent,
                                    // Followers start playback via the LT play-at/delta
                                    // resume, never from local state (audible-blip fix).
                                    isListenTogetherFollower: Boolean(
                                        listenTogetherSnapshotForLoad?.groupId &&
                                        !listenTogetherSnapshotForLoad.isHost,
                                    ),
                                });
                            const shouldAutoPlayOnLoad =
                                cancelledLoadPlayIdRef.current === thisLoadId
                                    ? false
                                    : resolvedShouldAutoPlay;
                            capturedLoadPlayIntent = {
                                loadId: thisLoadId,
                                shouldPlay: shouldAutoPlayOnLoad,
                                decidedAtMs: Date.now(),
                            };
                            desiredLoadPlayRef.current = capturedLoadPlayIntent;
                            logPlaybackClientMetric(
                                "player.load_autoplay_decision",
                                {
                                    loadId: thisLoadId,
                                    shouldAutoPlayOnLoad,
                                    deferAutoplay,
                                    hasAdvancePlayIntent,
                                    wasPlayingBeforeLoad,
                                    startTime,
                                },
                            );
                        }
                        const desiredLoadPlay = desiredLoadPlayRef.current;
                        const shouldAutoPlayOnLoad = Boolean(
                            desiredLoadPlay?.shouldPlay &&
                            desiredLoadPlay.loadId === thisLoadId,
                        );

                        howlerLoadStartMsRef.current = Date.now();
                        // When resuming from a non-zero position, defer autoplay to
                        // handleLoaded so the seek completes before playback starts.
                        // Passing autoplay=true here would cause Howler's onload to
                        // play() from position 0 before handleLoaded can seek,
                        // producing overlapping audio streams.
                        if (currentTrack?.streamSource === "audius") {
                            audioEngine.load(
                                {
                                    url: streamUrl,
                                    trackId: currentTrack.id,
                                    sourceType: "audius",
                                },
                                {
                                    autoplay: deferAutoplay
                                        ? false
                                        : shouldAutoPlayOnLoad,
                                    format,
                                    withCredentials: false,
                                },
                            );
                        } else {
                            audioEngine.load(
                                streamUrl,
                                deferAutoplay ? false : shouldAutoPlayOnLoad,
                                format,
                            );
                        }
                        applyCurrentOutputState();

                        if (playbackType === "podcast" && currentPodcast) {
                            podcastDebugLog("audioEngine.load()", {
                                url: streamUrl,
                                format,
                                loadId: thisLoadId,
                                attempt: loadTimeoutRetryCountRef.current + 1,
                            });
                        }

                        const handleLoaded = () => {
                            if (loadIdRef.current !== thisLoadId) return;

                            if (loadTimeoutRef.current) {
                                clearTimeout(loadTimeoutRef.current);
                                loadTimeoutRef.current = null;
                            }
                            loadTimeoutRetryCountRef.current = 0;
                            isLoadingRef.current = false;
                            activeEngineTrackIdRef.current =
                                playbackType === "track" && currentTrack
                                    ? currentTrack.id
                                    : null;
                            activeEngineLoadIdRef.current =
                                playbackType === "track" && currentTrack
                                    ? thisLoadId
                                    : -1;

                            if (startTime > 0) {
                                audioEngine.seek(startTime);
                                setCurrentTime(startTime);
                            }

                            applyCurrentOutputState();
                            if (playbackType === "podcast" && currentPodcast) {
                                podcastDebugLog("loaded", {
                                    loadId: thisLoadId,
                                    durationEngine: audioEngine.getDuration(),
                                    engineTime: audioEngine.getCurrentTime(),
                                    actualTime:
                                        audioEngine.getActualCurrentTime(),
                                    startTime,
                                    canSeek,
                                });
                            }

                            const listenTogetherSnapshotAtLoaded =
                                getListenTogetherSessionSnapshot();
                            const desiredLoadPlay = desiredLoadPlayRef.current;
                            const shouldAutoPlay = Boolean(
                                desiredLoadPlay?.shouldPlay &&
                                desiredLoadPlay.loadId === thisLoadId &&
                                // Same follower rule as the load-time decision: the
                                // deferred (seek-then-play) path must not start
                                // follower playback from local state either.
                                !(
                                    listenTogetherSnapshotAtLoaded?.groupId &&
                                    !listenTogetherSnapshotAtLoaded.isHost
                                ),
                            );

                            if (shouldAutoPlay) {
                                setIsPlaying(true);
                                if (!audioEngine.isPlaying()) {
                                    applyCurrentOutputState();
                                    audioEngine.play();
                                }
                            }

                            clearLoadListeners();
                        };

                        const handleLoadError = (loadError?: unknown) => {
                            if (isPublishedAudio && !isCurrentLoad()) return;
                            if (fallBackToStandardAudio()) return;
                            if (loadTimeoutRef.current) {
                                clearTimeout(loadTimeoutRef.current);
                                loadTimeoutRef.current = null;
                            }
                            const loadErrorMessage =
                                loadError instanceof Error
                                    ? loadError.message
                                    : String(loadError ?? "engine load error");
                            loadTimeoutRetryCountRef.current = 0;
                            isLoadingRef.current = false;
                            activeEngineTrackIdRef.current = null;
                            lastTrackIdRef.current = null;
                            clearLoadListeners();
                            audioEngine.stop();
                            if (unavailableYtMusicRecoveryInFlightRef.current) {
                                playbackStateMachine.forceTransition("LOADING");
                                setIsPlaying(false);
                                setIsBuffering(true);
                                return;
                            }
                            playbackSourceLeaseController.release();
                            playbackStateMachine.forceTransition("ERROR", {
                                error:
                                    loadErrorMessage ||
                                    "Audio failed while loading",
                                errorCode: 502,
                            });
                            setIsPlaying(false);
                            setIsBuffering(false);
                        };

                        loadListenerRef.current = handleLoaded;
                        loadErrorListenerRef.current = handleLoadError;

                        audioEngine.on("load", handleLoaded);
                        audioEngine.on("loaderror", handleLoadError);

                        loadTimeoutRef.current = setTimeout(() => {
                            if (!isCurrentLoad()) return;

                            if (fallBackToStandardAudio()) return;

                            if (
                                playbackType === "track" &&
                                typeof navigator !== "undefined" &&
                                navigator.onLine === false
                            ) {
                                loadTimeoutRetryCountRef.current = 0;
                                isLoadingRef.current = false;
                                activeEngineTrackIdRef.current = null;
                                lastTrackIdRef.current = null;
                                clearLoadListeners();
                                audioEngine.stop();
                                loadTimeoutRef.current = null;
                                void engineEventHandlersRef.current?.handleError(
                                    {
                                        error: new Error(
                                            "Offline audio load timed out",
                                        ),
                                        code: "MEDIA_ERR_NETWORK",
                                        recoverable: false,
                                    },
                                );
                                return;
                            }

                            const retryAttempt =
                                loadTimeoutRetryCountRef.current + 1;
                            if (retryAttempt <= loadTimeoutRetries) {
                                loadTimeoutRetryCountRef.current = retryAttempt;
                                sharedFrontendLogger.warn(
                                    `[AudioPlaybackOrchestrator] Audio load timed out after ${loadTimeoutMs}ms; retrying (${retryAttempt}/${loadTimeoutRetries})`,
                                );
                                clearLoadListeners();
                                if (loadTimeoutRef.current) {
                                    clearTimeout(loadTimeoutRef.current);
                                    loadTimeoutRef.current = null;
                                }
                                audioEngine.stop();
                                playbackStateMachine.forceTransition("LOADING");
                                setTimeout(() => {
                                    if (
                                        loadIdRef.current !== thisLoadId ||
                                        !isLoadingRef.current
                                    ) {
                                        return;
                                    }
                                    startLoadAttempt();
                                }, AUDIO_LOAD_RETRY_DELAY_MS);
                                return;
                            }

                            sharedFrontendLogger.error(
                                `[AudioPlaybackOrchestrator] Audio load timed out after ${loadTimeoutMs}ms`,
                            );
                            loadTimeoutRetryCountRef.current = 0;
                            isLoadingRef.current = false;
                            activeEngineTrackIdRef.current = null;
                            lastTrackIdRef.current = null;
                            clearLoadListeners();
                            audioEngine.stop();
                            playbackSourceLeaseController.release();
                            playbackStateMachine.forceTransition("ERROR", {
                                error: "Не удалось дождаться загрузки аудиопотока",
                                errorCode: 408,
                            });
                            setIsPlaying(false);
                            setIsBuffering(false);
                            playEngagement.finishFailed();
                            if (
                                playbackType === "track" &&
                                queueLengthRef.current > 1
                            ) {
                                scheduleTrackErrorSkip(
                                    currentTrackRef.current?.id ?? null,
                                );
                            }
                            loadTimeoutRef.current = null;
                        }, loadTimeoutMs);
                    };

                    startLoadAttempt();
                };

                const startTrackAudioEngineLoad = (
                    resolvedStreamUrl: string,
                ): void => {
                    if (
                        skipCoolingProvider &&
                        currentTrack &&
                        providerFailureKey &&
                        !isTrackAudioStreamUrl(resolvedStreamUrl) &&
                        !resolvedStreamUrl.startsWith("blob:") &&
                        !resolvedStreamUrl.startsWith("/__offline/audio/")
                    ) {
                        playbackSourceLeaseController.release();
                        isLoadingRef.current = false;
                        setIsBuffering(false);
                        logPlaybackClientMetric(
                            "player.provider_cooldown_skip",
                            {
                                trackId: currentTrack.id,
                                sourceType:
                                    resolveDirectTrackSourceType(currentTrack),
                            },
                        );
                        scheduleTrackErrorSkip(currentTrack.id, {
                            kind: "confirmed_provider_unavailable",
                            failureKey: providerFailureKey,
                        });
                        return;
                    }
                    const shouldCoalesceManualYouTubeSelection =
                        advanceOrigin?.origin === "manual" &&
                        currentTrack?.streamSource === "youtube" &&
                        !currentTrackPreloadWasReady &&
                        !isTrackAudioStreamUrl(resolvedStreamUrl) &&
                        !resolvedStreamUrl.startsWith("blob:") &&
                        !resolvedStreamUrl.startsWith("/__offline/audio/");
                    if (!shouldCoalesceManualYouTubeSelection) {
                        startAudioEngineLoad(resolvedStreamUrl);
                        return;
                    }

                    const selectionDelayMs = previousPlaybackWasSettled
                        ? MANUAL_YOUTUBE_STABLE_SWITCH_DEBOUNCE_MS
                        : MANUAL_YOUTUBE_SWITCH_DEBOUNCE_MS;
                    const timeout = setTimeout(() => {
                        if (
                            pendingManualProviderLoadRef.current?.loadId !==
                            thisLoadId
                        ) {
                            return;
                        }
                        pendingManualProviderLoadRef.current = null;
                        if (
                            loadIdRef.current === thisLoadId &&
                            isLoadingRef.current
                        ) {
                            startAudioEngineLoad(resolvedStreamUrl);
                        }
                    }, selectionDelayMs);
                    pendingManualProviderLoadRef.current = {
                        loadId: thisLoadId,
                        timeout,
                    };
                };

                const startTrackSource = (
                    track: Track,
                    allowPublished: boolean,
                    preparedSource?: PlaybackSourceLease | null,
                ) => {
                    H.startTrackPlaybackSourceLease({
                        controller: playbackSourceLeaseController,
                        track,
                        networkUrl,
                        preparedSource,
                        allowPublished,
                        isCurrent: isCurrentLoad,
                        onReady: (url) => {
                            if (!isCurrentLoad()) return;
                            publishedAudioFallbackLoadIdRef.current = null;
                            startTrackAudioEngineLoad(url);
                        },
                        onError: (error) => {
                            publishedAudioFallbackLoadIdRef.current = null;
                            isLoadingRef.current = false;
                            activeEngineTrackIdRef.current = null;
                            lastTrackIdRef.current = null;
                            void engineEventHandlersRef.current?.handleError({
                                error,
                                recoverable: false,
                            });
                        },
                    });
                };
                if (playbackType === "track" && currentTrack) {
                    startTrackSource(
                        currentTrack,
                        !isListenTogetherActiveOrPending(),
                        preparedCurrentTrackSource
                            ? playbackSourceLeaseController.take()
                            : null,
                    );
                } else {
                    playbackSourceLeaseController.release();
                    startAudioEngineLoad(streamUrl);
                }
            } else {
                playbackSourceLeaseController.release();
                if (loadTimeoutRef.current) {
                    clearTimeout(loadTimeoutRef.current);
                    loadTimeoutRef.current = null;
                }
                loadTimeoutRetryCountRef.current = 0;
                isLoadingRef.current = false;
                activeEngineTrackIdRef.current = null;
            }
            // eslint-disable-next-line react-hooks/exhaustive-deps -- canSeek/isPlaying/setIsPlaying intentionally excluded: adding them would re-trigger audio loading on play/pause or seek state changes, breaking playback
        }, [
            currentTrack,
            localTrackPlaybackOccurrence,
            localTrackStartPosition,
            currentAudiobook,
            currentPodcast,
            playbackType,
            setDuration,
            setStreamProfile,
            clearPendingTrackErrorSkip,
            clearStartupPlaybackRecovery,
            clearTransientTrackRecovery,
            applyCurrentOutputState,
            markStartupStabilityWindow,
            playbackSourceLeaseController,
        ]);
        H.usePlaybackControlSync({
            refs: orchestratorRefs,
            playbackType,
            currentPodcast,
            currentTrack,
            isPlaying,
            repeatMode,
            volume,
            isMuted,
            setCanSeek,
            setDownloadProgress,
            applyCurrentOutputState,
            scheduleStartupPlaybackRecovery,
            clearStartupPlaybackRecovery,
        });
        H.usePodcastSeeking({
            refs: orchestratorRefs,
            playbackType,
            currentPodcast,
            setCurrentTime,
            setIsBuffering,
            setTargetSeekPosition,
            setIsPlaying,
        });
        H.useProgressPersistence({
            playbackType,
            isPlaying,
            saveAudiobookProgress,
            savePodcastProgress,
            progressSaveIntervalRef,
        });
        H.usePlaybackUnmountCleanup({
            refs: orchestratorRefs,
            clearPendingTrackErrorSkip,
            clearStartupPlaybackRecovery,
            clearTransientTrackRecovery,
        });
        return (
            <PlaybackProgressSnapshot
                snapshotRef={currentTimeSnapshotRef}
                snapshotTrackIdRef={currentTimeSnapshotTrackIdRef}
                currentTrackRef={currentTrackRef}
                playbackType={playbackType}
            />
        );
    },
);
