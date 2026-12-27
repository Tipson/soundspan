"use client";

import { useCallback, useLayoutEffect, useRef } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { Track, useAudioState } from "@/lib/audio-state-context";
import { isEpisodeQueueItem } from "@/lib/queue-item";
import {
    formatListenTogetherQueueAccepted,
    formatMatchVibeConfirmation,
    listenTogetherFeedbackRu,
} from "@/lib/i18n/listenDeviceRu";
import { userFacingError } from "@/lib/i18n/ru";
import { listenTogetherSocket } from "@/lib/listen-together-socket";
import type { ListenTogetherSessionSnapshot } from "@/lib/listen-together-session";
import { frontendLogger } from "@/lib/logger";
import { toSharedQueueTrackRef } from "@/lib/trackRef";
import type { PersonalizedHomeFeed } from "@/features/home/types";
import {
    PERSONALIZED_HOME_REQUEST_TIMEOUT_MS,
    PERSONALIZED_HOME_TIMEOUT_RETRY,
} from "@/features/home/personalizedHomeRequestPolicy";
import {
    buildProviderRadioContinuationPath,
    collectProviderRadioContinuation,
    isProviderRadioTrack,
} from "./providerRadioContinuation";
import type {
    VibeModeStartOptions,
    VibeModeStartResult,
    VibeQueueMutationKind,
} from "../audio-controls-types";
import {
    getPlaybackIntentGeneration,
    getQueueReplacementGeneration,
} from "../audio-engine/playbackAdvanceOrigin";
import {
    normalizePlaybackRadioOrigin,
    playbackRadioOriginsMatch,
    type PlaybackRadioOrigin,
} from "@soundspan/media-metadata-contract";
import {
    collectOriginalRadioContinuation,
    type OriginalRadioContinuationResponse,
} from "../radio/originalRadioContinuation";
import { getRecommendationSessionId } from "../recommendationSession";
import {
    fetchPersonalizedWaveFeed,
    orderedWaveOwner,
} from "./fetchPersonalizedWaveFeed";
import {
    orderedWaveQueueCheckpoints,
    type OrderedWavePage,
    type OrderedWaveCheckpoint,
} from "./orderedWaveSequence";

type AudioState = ReturnType<typeof useAudioState>;
const MAX_PROVIDER_CONTINUATION_PAGES = 2;

interface QueueMutationMessages {
    singleAccepted: string;
    multiAccepted: (acceptedCount: number) => string;
    noneAccepted?: string;
}

interface QueueMutationResult {
    acceptedCount: number;
    skippedCount: number;
    truncated: boolean;
}

interface UseVibeModeControlsOptions {
    state: AudioState;
    getActiveListenTogetherSession: () => ListenTogetherSessionSnapshot | null;
    showQueueMutationToasts: (
        result: QueueMutationResult,
        messages: QueueMutationMessages,
    ) => void;
}

export function useVibeModeControls({
    state,
    getActiveListenTogetherSession,
    showQueueMutationToasts,
}: UseVibeModeControlsOptions) {
    const requestGenerationRef = useRef(0);
    const queueOrderRevisionRef = useRef(0);
    const providerRadioCursorRef = useRef(0);
    const originalRadioCursorRef = useRef<{
        origin: PlaybackRadioOrigin | null;
        replacementGeneration: number;
        cursor: number;
    }>({ origin: null, replacementGeneration: -1, cursor: 0 });
    const playbackContextRef = useRef({
        track: state.currentTrack,
        trackId: state.currentTrack?.id ?? null,
        currentIndex: state.currentIndex,
        queue: state.queue,
        vibeMode: state.vibeMode,
        waveMode: state.waveMode,
        waveMood: state.waveMood,
        waveLanguage: state.waveLanguage,
        isShuffle: state.isShuffle,
    });

    useLayoutEffect(() => {
        const previous = playbackContextRef.current;
        if (
            previous.queue !== state.queue ||
            previous.isShuffle !== state.isShuffle ||
            previous.waveMode !== state.waveMode ||
            previous.waveMood !== state.waveMood ||
            previous.waveLanguage !== state.waveLanguage ||
            previous.vibeMode !== state.vibeMode
        ) {
            queueOrderRevisionRef.current++;
            orderedWaveQueueCheckpoints.invalidate(previous.queue);
        }
        orderedWaveQueueCheckpoints.capture(
            state.queue,
            orderedWaveOwner(
                state.waveMode,
                state.waveMood,
                state.waveLanguage,
            ),
            Boolean(state.isShuffle),
        );
        playbackContextRef.current = {
            track: state.currentTrack,
            trackId: state.currentTrack?.id ?? null,
            currentIndex: state.currentIndex,
            queue: state.queue,
            vibeMode: state.vibeMode,
            waveMode: state.waveMode,
            waveMood: state.waveMood,
            waveLanguage: state.waveLanguage,
            isShuffle: state.isShuffle,
        };
    }, [
        state.currentIndex,
        state.currentTrack,
        state.queue,
        state.vibeMode,
        state.waveMode,
        state.waveMood,
        state.waveLanguage,
        state.isShuffle,
    ]);

    const startVibeMode = useCallback(
        async (
            options?: VibeModeStartOptions,
        ): Promise<VibeModeStartResult> => {
            const currentTrack = state.currentTrack;
            if (!currentTrack?.id) {
                return { success: false, trackCount: 0 };
            }
            const requestGeneration = ++requestGenerationRef.current;
            const queueOrderRevision = queueOrderRevisionRef.current;
            const queueIds = state.queue.map((row) => row.id).join("\u0000");
            let orderedQueueRequest = false;
            const orderedAuthGeneration = api.getSessionGeneration();
            const radioOrigin = normalizePlaybackRadioOrigin(
                currentTrack.radioOrigin,
            );
            const authGeneration = radioOrigin
                ? api.getSessionGeneration()
                : null;
            const initialListenTogetherGroup = radioOrigin
                ? (getActiveListenTogetherSession()?.groupId ?? null)
                : null;
            const playbackIntentGeneration = getPlaybackIntentGeneration();
            const queueReplacementGeneration = getQueueReplacementGeneration();
            const admissionCapture = getActiveListenTogetherSession()
                ? undefined
                : state.recommendationFeedback.captureAdmission?.();
            const replaceUpcoming =
                options?.queueStrategy === "replace-upcoming";
            const requestContext = {
                trackId: currentTrack.id,
                currentIndex: state.currentIndex,
                queue: state.queue,
                waveMode: state.waveMode,
                waveMood: state.waveMood,
                waveLanguage: state.waveLanguage,
                vibeMode: state.vibeMode,
                isShuffle: state.isShuffle,
            };
            const requestIsCurrent = () => {
                const currentContext = playbackContextRef.current;
                if (
                    orderedQueueRequest &&
                    (api.getSessionGeneration() !== orderedAuthGeneration ||
                        queueOrderRevisionRef.current !== queueOrderRevision ||
                        currentContext.queue !== requestContext.queue ||
                        currentContext.queue
                            .map((row) => row.id)
                            .join("\u0000") !== queueIds ||
                        Boolean(currentContext.isShuffle) !==
                            Boolean(requestContext.isShuffle))
                )
                    return false;
                if (
                    requestGenerationRef.current !== requestGeneration ||
                    getQueueReplacementGeneration() !==
                        queueReplacementGeneration ||
                    (admissionCapture &&
                        state.recommendationFeedback.isAdmissionCurrent &&
                        !state.recommendationFeedback.isAdmissionCurrent(
                            admissionCapture,
                        ))
                ) {
                    return false;
                }
                if (
                    !playbackRadioOriginsMatch(
                        radioOrigin,
                        currentContext.track?.radioOrigin,
                    )
                )
                    return false;
                if (
                    radioOrigin &&
                    (api.getSessionGeneration() !== authGeneration ||
                        currentContext.isShuffle !== requestContext.isShuffle ||
                        (getActiveListenTogetherSession()?.groupId ?? null) !==
                            initialListenTogetherGroup)
                )
                    return false;
                // Tail-only adaptation preserves the current selection. Other
                // continuations belong to the playback command that requested
                // them and must not rewrite a later pause, replay or seek.
                if (
                    !replaceUpcoming &&
                    getPlaybackIntentGeneration() !== playbackIntentGeneration
                ) {
                    return false;
                }
                if (
                    currentContext.vibeMode !== requestContext.vibeMode ||
                    currentContext.waveMode !== requestContext.waveMode ||
                    currentContext.waveMood !== requestContext.waveMood ||
                    currentContext.waveLanguage !== requestContext.waveLanguage
                )
                    return false;
                if (replaceUpcoming) {
                    if (radioOrigin) return true;
                    return (
                        currentContext.vibeMode &&
                        currentContext.waveMode === requestContext.waveMode &&
                        currentContext.waveMood === requestContext.waveMood &&
                        currentContext.waveLanguage ===
                            requestContext.waveLanguage &&
                        Boolean(
                            currentContext.track &&
                            isProviderRadioTrack(currentContext.track),
                        )
                    );
                }
                return (
                    currentContext.trackId === requestContext.trackId &&
                    currentContext.currentIndex ===
                        requestContext.currentIndex &&
                    currentContext.queue === requestContext.queue
                );
            };
            const reportLocalQueueCommit = (
                mutation: VibeQueueMutationKind,
            ) => {
                const token = options?.queueCommitToken;
                if (!token) return;
                options.onLocalQueueCommit?.({ token, mutation });
            };
            const readyFor =
                state.recommendationFeedback.readyFor ??
                state.recommendationFeedback.allows;
            const prepareContinuation = async (
                tracks: Track[],
            ): Promise<Track[] | null> => {
                const candidates = tracks.filter(
                    state.recommendationFeedback.allows,
                );
                if (getActiveListenTogetherSession()) return candidates;
                if (
                    candidates.length &&
                    state.recommendationFeedback.prepareTracks
                ) {
                    const result =
                        await state.recommendationFeedback.prepareTracks(
                            candidates,
                        );
                    if (result === "superseded" || !requestIsCurrent())
                        return null;
                }
                return candidates.filter(readyFor);
            };

            try {
                // A series of negative actions retunes the upcoming remote
                // queue from the account's taste rather than asking the same
                // rejected station for another batch. Ordinary continuation
                // still belongs to its original song/artist.
                if (
                    radioOrigin &&
                    !(replaceUpcoming && isProviderRadioTrack(currentTrack))
                ) {
                    const previous = originalRadioCursorRef.current;
                    if (
                        !playbackRadioOriginsMatch(
                            previous.origin,
                            radioOrigin,
                        ) ||
                        previous.replacementGeneration !==
                            queueReplacementGeneration
                    ) {
                        originalRadioCursorRef.current = {
                            origin: radioOrigin,
                            replacementGeneration: queueReplacementGeneration,
                            cursor: 0,
                        };
                    }
                    const sessionId = getRecommendationSessionId();
                    let cursor = originalRadioCursorRef.current.cursor;
                    let response: OriginalRadioContinuationResponse | null =
                        null;
                    let continuation: Track[] = [];
                    for (
                        let attempt = 0;
                        attempt < MAX_PROVIDER_CONTINUATION_PAGES;
                        attempt++
                    ) {
                        response = await api.getRadioContinuation({
                            origin: radioOrigin,
                            queue: playbackContextRef.current.queue,
                            cursor,
                            limit: 25,
                            sessionId,
                        });
                        if (!requestIsCurrent())
                            return { success: false, trackCount: 0 };
                        const prepared = await prepareContinuation(
                            collectOriginalRadioContinuation(
                                response,
                                playbackContextRef.current.queue,
                                radioOrigin,
                                25,
                                sessionId,
                            ),
                        );
                        if (!prepared || !requestIsCurrent())
                            return { success: false, trackCount: 0 };
                        continuation = prepared;
                        cursor =
                            typeof response?.nextCursor === "number" &&
                            Number.isInteger(response.nextCursor) &&
                            response.nextCursor >= 0 &&
                            response.nextCursor <= 1_000_000
                                ? response.nextCursor
                                : cursor < 1_000_000
                                  ? cursor + 1
                                  : 0;
                        originalRadioCursorRef.current.cursor = cursor;
                        if (continuation.length > 0) break;
                    }
                    if (!response || !continuation.length)
                        return { success: false, trackCount: 0 };
                    const listenTogetherSession =
                        getActiveListenTogetherSession();
                    if (listenTogetherSession) {
                        if (replaceUpcoming)
                            return { success: false, trackCount: 0 };
                        if (
                            typeof window !== "undefined" &&
                            !window.confirm(
                                formatMatchVibeConfirmation(
                                    continuation.length,
                                ),
                            )
                        ) {
                            toast.info(
                                listenTogetherFeedbackRu.matchVibeCancelled,
                            );
                            return { success: false, trackCount: 0 };
                        }
                        if (!requestIsCurrent())
                            return { success: false, trackCount: 0 };
                        const queueResult =
                            await listenTogetherSocket.addToQueue(
                                continuation.map(toSharedQueueTrackRef),
                            );
                        showQueueMutationToasts(queueResult, {
                            singleAccepted:
                                formatListenTogetherQueueAccepted(1),
                            multiAccepted: (count) =>
                                formatListenTogetherQueueAccepted(count),
                        });
                        return {
                            success: queueResult.acceptedCount > 0,
                            trackCount: queueResult.acceptedCount,
                        };
                    }
                    if (!requestIsCurrent())
                        return { success: false, trackCount: 0 };
                    const latest = playbackContextRef.current;
                    const fresh = collectOriginalRadioContinuation(
                        response,
                        latest.queue,
                        radioOrigin,
                        25,
                        sessionId,
                    ).filter(readyFor);
                    if (!fresh.length) return { success: false, trackCount: 0 };
                    const history = replaceUpcoming
                        ? latest.queue.slice(
                              0,
                              Math.max(
                                  0,
                                  Math.min(
                                      latest.currentIndex,
                                      latest.queue.length - 1,
                                  ),
                              ) + 1,
                          )
                        : latest.queue;
                    const nextQueue = [...history, ...fresh];
                    if (replaceUpcoming) {
                        state.setIsShuffle(false);
                        state.setShuffleIndices([]);
                    } else if (state.isShuffle) {
                        state.setShuffleIndices((indices) => [
                            ...indices,
                            ...fresh.map(
                                (_, offset) => history.length + offset,
                            ),
                        ]);
                    }
                    if (latest.vibeMode)
                        state.setVibeQueueIds(
                            nextQueue.map((track) => track.id),
                        );
                    state.setQueue(nextQueue);
                    reportLocalQueueCommit(
                        replaceUpcoming ? "replace-upcoming" : "append",
                    );
                    return { success: true, trackCount: fresh.length };
                }
                if (
                    isProviderRadioTrack(currentTrack) ||
                    (state.vibeMode &&
                        !radioOrigin &&
                        currentTrack.recommendationGenerationId &&
                        currentTrack.recommendationQueueMode !== "finite")
                ) {
                    if (!state.vibeMode) {
                        providerRadioCursorRef.current = 0;
                    }
                    let cursor = providerRadioCursorRef.current;
                    let feed: PersonalizedHomeFeed | null = null;
                    let continuation: Track[] = [];
                    let orderedPage: OrderedWavePage | undefined;
                    const waveOwner = orderedWaveOwner(
                        state.waveMode,
                        state.vibeMode ? state.waveMood : null,
                        state.vibeMode ? state.waveLanguage : "any",
                    );
                    const resetBudget = { remaining: 1 };
                    let sequenceCheckpoint: OrderedWaveCheckpoint | undefined =
                        replaceUpcoming
                            ? undefined
                            : orderedWaveQueueCheckpoints.capture(
                                  state.queue,
                                  waveOwner,
                                  Boolean(state.isShuffle),
                              );
                    if (replaceUpcoming)
                        orderedWaveQueueCheckpoints.invalidate(state.queue);
                    orderedQueueRequest =
                        Boolean(sequenceCheckpoint) ||
                        typeof api.getFeatures === "function";
                    for (
                        let attempt = 0;
                        attempt < MAX_PROVIDER_CONTINUATION_PAGES;
                        attempt += 1
                    ) {
                        const path = buildProviderRadioContinuationPath(
                            state.queue,
                            cursor,
                            25,
                            state.waveMode,
                            state.vibeMode ? state.waveMood : null,
                            undefined,
                            state.vibeMode ? state.waveLanguage : "any",
                        );
                        const receipt = orderedQueueRequest
                            ? await fetchPersonalizedWaveFeed(path, {
                                  checkpoint: sequenceCheckpoint,
                                  resetBudget,
                              })
                            : {
                                  feed: await api.request<PersonalizedHomeFeed>(
                                      path,
                                      {
                                          timeoutMs:
                                              PERSONALIZED_HOME_REQUEST_TIMEOUT_MS,
                                          retryOnTimeout:
                                              PERSONALIZED_HOME_TIMEOUT_RETRY,
                                      },
                                  ),
                                  page: undefined,
                                  reset: false,
                              };
                        feed = receipt.feed;
                        orderedPage = receipt.page;
                        if (orderedPage) orderedQueueRequest = true;
                        if (receipt.reset)
                            orderedWaveQueueCheckpoints.invalidate(state.queue);
                        if (!requestIsCurrent()) {
                            return { success: false, trackCount: 0 };
                        }
                        const prepared = await prepareContinuation(
                            collectProviderRadioContinuation(
                                feed,
                                replaceUpcoming
                                    ? playbackContextRef.current.queue
                                    : state.queue,
                                25,
                                state.waveMode,
                            ),
                        );
                        if (!prepared || !requestIsCurrent())
                            return { success: false, trackCount: 0 };
                        continuation = prepared;
                        if (orderedPage) {
                            sequenceCheckpoint = {
                                sequenceId: orderedPage.sequenceId,
                                nextPosition:
                                    orderedPage.startPosition +
                                    orderedPage.items.length,
                                nextCursor: orderedPage.nextCursor,
                                tail: orderedPage.tail,
                            };
                            if (
                                orderedPage.items.length === 0 &&
                                !state.isShuffle
                            )
                                orderedWaveQueueCheckpoints.commit(
                                    state.queue,
                                    orderedPage,
                                    waveOwner,
                                );
                            else if (
                                continuation.length !== orderedPage.items.length
                            ) {
                                sequenceCheckpoint = undefined;
                                orderedWaveQueueCheckpoints.invalidate(
                                    state.queue,
                                );
                            }
                        }
                        cursor =
                            typeof feed.nextCursor === "number"
                                ? feed.nextCursor
                                : cursor + 1;
                        providerRadioCursorRef.current = cursor;
                        if (continuation.length > 0) break;
                    }
                    if (!feed || continuation.length === 0) {
                        return { success: false, trackCount: 0 };
                    }

                    const listenTogetherSession =
                        getActiveListenTogetherSession();
                    if (replaceUpcoming && listenTogetherSession) {
                        return { success: false, trackCount: 0 };
                    }
                    if (listenTogetherSession) {
                        if (typeof window !== "undefined") {
                            const confirmed = window.confirm(
                                formatMatchVibeConfirmation(
                                    continuation.length,
                                ),
                            );
                            if (!confirmed) {
                                toast.info(
                                    listenTogetherFeedbackRu.matchVibeCancelled,
                                );
                                return { success: false, trackCount: 0 };
                            }
                        }
                        const queueResult =
                            await listenTogetherSocket.addToQueue(
                                continuation.map(toSharedQueueTrackRef),
                            );
                        showQueueMutationToasts(queueResult, {
                            singleAccepted:
                                formatListenTogetherQueueAccepted(1),
                            multiAccepted: (acceptedCount) =>
                                formatListenTogetherQueueAccepted(
                                    acceptedCount,
                                ),
                        });
                        return {
                            success: queueResult.acceptedCount > 0,
                            trackCount: queueResult.acceptedCount,
                        };
                    }

                    if (orderedPage) {
                        if (!requestIsCurrent())
                            return { success: false, trackCount: 0 };
                        const latest = playbackContextRef.current;
                        const fresh = collectProviderRadioContinuation(
                            feed,
                            latest.queue,
                            25,
                            latest.waveMode,
                        ).filter(readyFor);
                        if (!fresh.length)
                            return { success: false, trackCount: 0 };
                        const history = replaceUpcoming
                            ? latest.queue.slice(
                                  0,
                                  Math.max(
                                      0,
                                      Math.min(
                                          latest.currentIndex,
                                          latest.queue.length - 1,
                                      ),
                                  ) + 1,
                              )
                            : latest.queue;
                        const nextQueue = [...history, ...fresh];
                        if (replaceUpcoming) {
                            state.setIsShuffle(false);
                            state.setShuffleIndices([]);
                        } else if (state.isShuffle)
                            state.setShuffleIndices((indices) => [
                                ...indices,
                                ...fresh.map(
                                    (_, index) => history.length + index,
                                ),
                            ]);
                        state.setVibeMode(true);
                        state.setVibeSourceFeatures(null);
                        state.setVibeQueueIds(nextQueue.map((row) => row.id));
                        if (!state.isShuffle || replaceUpcoming)
                            orderedWaveQueueCheckpoints.commit(
                                nextQueue,
                                orderedPage,
                                waveOwner,
                            );
                        state.setQueue(nextQueue);
                        reportLocalQueueCommit(
                            replaceUpcoming ? "replace-upcoming" : "append",
                        );
                        return { success: true, trackCount: fresh.length };
                    }

                    if (replaceUpcoming) {
                        const latestContext = playbackContextRef.current;
                        const freshContinuation =
                            collectProviderRadioContinuation(
                                feed,
                                latestContext.queue,
                                25,
                                latestContext.waveMode,
                            ).filter(readyFor);
                        if (freshContinuation.length === 0) {
                            return { success: false, trackCount: 0 };
                        }
                        const boundedCurrentIndex = Math.max(
                            0,
                            Math.min(
                                latestContext.currentIndex,
                                Math.max(0, latestContext.queue.length - 1),
                            ),
                        );
                        const history = latestContext.queue.slice(
                            0,
                            boundedCurrentIndex + 1,
                        );
                        const replacementQueue = [
                            ...history,
                            ...freshContinuation,
                        ];
                        state.setIsShuffle(false);
                        state.setShuffleIndices([]);
                        state.setVibeMode(true);
                        state.setVibeSourceFeatures(null);
                        state.setVibeQueueIds(
                            replacementQueue.map((track) => track.id),
                        );
                        state.setQueue(replacementQueue);
                        // Adapt only the upcoming tail. The user may already
                        // be listening to (or have paused) the latest selection.
                        // Replacing it here aborts healthy playback and discards
                        // its prepared source when the request finishes late.
                        reportLocalQueueCommit("replace-upcoming");
                        return {
                            success: true,
                            trackCount: freshContinuation.length,
                        };
                    }

                    reportLocalQueueCommit("append");
                    if (state.isShuffle) {
                        const continuationStartIndex = state.queue.length;
                        state.setShuffleIndices((previousIndices) => [
                            ...previousIndices,
                            ...continuation.map(
                                (_, offset) => continuationStartIndex + offset,
                            ),
                        ]);
                    }
                    state.setVibeMode(true);
                    state.setVibeSourceFeatures(null);
                    state.setVibeQueueIds([
                        ...(state.vibeMode
                            ? state.queue.map((track) => track.id)
                            : [currentTrack.id]),
                        ...continuation.map((track) => track.id),
                    ]);
                    state.setQueue((previousQueue) => {
                        const freshContinuation =
                            collectProviderRadioContinuation(
                                feed,
                                previousQueue,
                                25,
                                state.waveMode,
                            ).filter(readyFor);
                        return freshContinuation.length > 0
                            ? [...previousQueue, ...freshContinuation]
                            : previousQueue;
                    });
                    return { success: true, trackCount: continuation.length };
                }

                const response = await api.getVibeSimilarTracks(
                    currentTrack.id,
                    50,
                );
                if (!requestIsCurrent()) {
                    return { success: false, trackCount: 0 };
                }
                if (!response.tracks || response.tracks.length === 0) {
                    return { success: false, trackCount: 0 };
                }

                const listenTogetherSession = getActiveListenTogetherSession();
                if (listenTogetherSession) {
                    const queueIds = [
                        currentTrack.id,
                        ...response.tracks.map((track) => track.id),
                    ];
                    const uniqueQueueIds = Array.from(new Set(queueIds));
                    if (uniqueQueueIds.length === 0) {
                        return { success: false, trackCount: 0 };
                    }

                    if (typeof window !== "undefined") {
                        const confirmed = window.confirm(
                            formatMatchVibeConfirmation(uniqueQueueIds.length),
                        );
                        if (!confirmed) {
                            toast.info(
                                listenTogetherFeedbackRu.matchVibeCancelled,
                            );
                            return { success: false, trackCount: 0 };
                        }
                    }

                    const queueResult =
                        await listenTogetherSocket.addToQueue(uniqueQueueIds);
                    showQueueMutationToasts(queueResult, {
                        singleAccepted: formatListenTogetherQueueAccepted(1),
                        multiAccepted: (acceptedCount) =>
                            formatListenTogetherQueueAccepted(acceptedCount),
                    });
                    return {
                        success: queueResult.acceptedCount > 0,
                        trackCount: queueResult.acceptedCount,
                    };
                }

                const sessionId =
                    currentTrack.recommendationSessionId ??
                    getRecommendationSessionId();
                const vibeTracks = await prepareContinuation(
                    response.tracks.map((track) => ({
                        id: track.id,
                        title: track.title,
                        duration: track.duration,
                        artist: {
                            name: track.artist.name,
                            id: track.artist.id,
                        },
                        album: {
                            title: track.album.title,
                            coverArt: track.album.coverUrl || undefined,
                            id: track.album.id,
                        },
                        audioFeatures: track.audioFeatures,
                        recommendationSessionId: sessionId,
                    })),
                );
                if (!vibeTracks?.length || !requestIsCurrent())
                    return { success: false, trackCount: 0 };

                const current =
                    playbackContextRef.current.queue[
                        playbackContextRef.current.currentIndex
                    ];
                const base =
                    current && !isEpisodeQueueItem(current)
                        ? current
                        : currentTrack;
                const enriched: Track = {
                    ...base,
                    recommendationSessionId: sessionId,
                    ...(response.sourceFeatures
                        ? {
                              audioFeatures: {
                                  ...base.audioFeatures,
                                  ...response.sourceFeatures,
                              },
                          }
                        : {}),
                };
                reportLocalQueueCommit("replace");
                state.setIsShuffle(false);
                state.setShuffleIndices([]);

                state.setVibeMode(true);
                state.setVibeSourceFeatures(
                    response.sourceFeatures ||
                        currentTrack.audioFeatures ||
                        null,
                );
                state.setVibeQueueIds([
                    enriched.id,
                    ...vibeTracks.map((track) => track.id),
                ]);
                state.setQueue([enriched, ...vibeTracks]);
                state.setCurrentTrack(enriched);
                state.setCurrentIndex(0);

                return { success: true, trackCount: vibeTracks.length };
            } catch (error) {
                if (radioOrigin && !requestIsCurrent())
                    return { success: false, trackCount: 0 };
                frontendLogger.error(
                    "[Vibe] Failed to get similar tracks:",
                    error,
                );
                toast.error(
                    userFacingError(
                        error,
                        listenTogetherFeedbackRu.matchVibeFailed,
                    ),
                );
                return { success: false, trackCount: 0 };
            }
        },
        [state, getActiveListenTogetherSession, showQueueMutationToasts],
    );

    const stopVibeMode = useCallback(() => {
        requestGenerationRef.current++;
        providerRadioCursorRef.current = 0;
        originalRadioCursorRef.current = {
            origin: null,
            replacementGeneration: -1,
            cursor: 0,
        };
        state.setVibeMode(false);
        state.setWaveMood(null);
        state.setVibeSourceFeatures(null);
        state.setVibeQueueIds([]);
    }, [state]);

    return { startVibeMode, stopVibeMode };
}
