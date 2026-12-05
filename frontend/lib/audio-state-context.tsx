"use client";

import {
    createContext,
    useContext,
    useState,
    useEffect,
    useLayoutEffect,
    useRef,
    ReactNode,
    useMemo,
    useCallback,
} from "react";
import { api } from "@/lib/api";
import {
    useRecommendationQueueFeedback,
    type RecommendationQueueFeedbackAccess,
} from "@/lib/audio/useRecommendationQueueFeedback";
import type { RecommendationFeedbackQueue } from "@/lib/audio/recommendationQueueFeedback";
import type {
    CanonicalMediaProviderIdentity,
    CanonicalMediaSource,
    PlaybackRadioOrigin,
    FederatedTrackPeer,
    RemoteMediaSource,
    UnifiedTrackSource,
} from "@soundspan/media-metadata-contract";
import type { Episode } from "@/features/podcast/types";
import {
    createMigratingStorageKey,
    readMigratingStorageItem,
    removeMigratingStorageItem,
    writeMigratingStorageItem,
    type MigratingStorageKey,
} from "@/lib/storage-migration";
import {
    LAST_PLAYBACK_STATE_SAVE_AT_KEY_SUFFIX,
    QUEUE_CLEARED_AT_KEY_SUFFIX,
    parsePlaybackStateSaveTimestamp,
    shouldSkipPlaybackStatePoll,
    createDebouncedStorageFlush,
} from "@/lib/playback-state-cadence";
import { resolvePollingJitter } from "@/hooks/pollingCadence";
import { clampNonNegativePlaybackTime } from "@/lib/audio-playback-normalization";
import { resolveInitialAudioVolume } from "@/lib/audio-volume";
import { AudioVolumeModeContext } from "@/lib/audio-volume-mode-context";
import {
    findRemoteQueueTrackForRestore,
    findQueueTrackForRestore,
    isNonLibraryTrackId,
    normalizeQueueIndex,
    queuesMatchByTrackId,
    resolveServerPlaybackPollDecision,
    type PlaybackSnapshotType,
} from "@/lib/playback-state-reconciliation";
import {
    isEpisodeQueueItem,
    normalizeQueueItems,
    type QueueItem,
} from "@/lib/queue-item";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
import {
    getPlaybackIntentGeneration,
    getQueueReplacementGeneration,
    recordQueueContextChange,
    markRemoteTrackChange,
} from "@/lib/audio-engine/playbackAdvanceOrigin";
import { withPlaybackRadioOrigin } from "@/lib/radio/playbackRadioOrigin";
import { reconcileRadioSnapshotMetadata } from "@/lib/radio/radioSnapshotMetadata";
import {
    isListenTogetherActiveOrPending,
    subscribeListenTogetherMembership,
} from "@/lib/listen-together-session";
import { listenTogetherSocket } from "@/lib/listen-together-socket";
import {
    getUserPlaybackStorageGeneration,
    isUserPlaybackStorageGenerationCurrent,
} from "@/lib/userPlaybackStorage";

/**
 * Returns true when an error represents an expired or invalid session (HTTP
 * 401). Uses the ApiError `status` field rather than a fragile error-message
 * string comparison so message-copy changes cannot silently break detection.
 */
export function isAuthExpiryError(error: unknown): boolean {
    if (typeof error !== "object" || error === null) {
        return false;
    }
    return (error as { status?: unknown }).status === 401;
}

function queueDebugEnabled(): boolean {
    try {
        return (
            typeof window !== "undefined" &&
            window.localStorage?.getItem("soundspanQueueDebug") === "1"
        );
    } catch {
        // Intentionally ignored: localStorage may throw in SSR or restricted contexts
        return false;
    }
}

function queueDebugLog(message: string, data?: Record<string, unknown>) {
    if (!queueDebugEnabled()) return;
    sharedFrontendLogger.info(`[QueueDebug] ${message}`, data || {});
}

export type PlayerMode = "full" | "mini" | "overlay";
export type WaveMode = "for-you" | "new" | "familiar";
export type WaveMood =
    | "calm"
    | "energetic"
    | "focus"
    | "workout"
    | "favorites"
    | "forgotten"
    | null;

// Audio features for vibe mode visualization
export interface AudioFeatures {
    bpm?: number | null;
    energy?: number | null;
    valence?: number | null;
    arousal?: number | null;
    danceability?: number | null;
    keyScale?: string | null;
    instrumentalness?: number | null;
    // ML Mood predictions (Enhanced mode)
    moodHappy?: number | null;
    moodSad?: number | null;
    moodRelaxed?: number | null;
    moodAggressive?: number | null;
    moodParty?: number | null;
    moodAcoustic?: number | null;
    moodElectronic?: number | null;
    analysisMode?: string | null;
}

export interface Track {
    /** Local finite playlist preview; serialized only with the existing queue. */
    smartShuffle?: import("./audio/finiteSmartShuffle").SmartShuffleLineage;
    /** Station selected by the user; does not change as the current song advances. */
    radioOrigin?: PlaybackRadioOrigin;
    /** Exact service-catalog recording retained independently of temporary playback leases. */
    musicSourceRecording?: import("./api/musicSources").MusicSourceCandidate;
    id: string;
    /** Explicit device-library selection; retained with each queued occurrence. */
    playbackSourcePolicy?: "device-only";
    title: string;
    artist: { name: string; id?: string; mbid?: string };
    album: {
        title: string;
        coverArt?: string | null;
        id?: string;
        albumLoudnessLufs?: number | null;
        albumTruePeakDb?: number | null;
    };
    duration: number;
    filePath?: string;
    // Streaming source fields
    mediaSource?: CanonicalMediaSource;
    provider?: CanonicalMediaProviderIdentity;
    /** Public attribution page retained with queue metadata, never a signed media URL. */
    sourcePageUrl?: string;
    source?: UnifiedTrackSource;
    peer?: FederatedTrackPeer;
    streamSource?: RemoteMediaSource;
    tidalTrackId?: number;
    youtubeVideoId?: string;
    /** Direct lineage to the server generation that supplied this track. */
    recommendationGenerationId?: string;
    /** Browser-tab recommendation session used for fast session adaptation. */
    recommendationSessionId?: string;
    /** Finite recommendation playlist; lineage alone must not enable Wave on restore. */
    recommendationQueueMode?: "finite";
    /** Owning playlist item used for compare-and-swap provider recovery. */
    playlistItemId?: string;
    /** Materialized YouTube Music row currently attached to that item. */
    trackYtMusicId?: string;
    /** Audio container reported by /api/youtube/info for youtube-direct tracks. */
    youtubeAudioFormat?: "mp4" | "webm";
    // Metadata override fields
    displayTitle?: string | null;
    displayTrackNo?: number | null;
    hasUserOverrides?: boolean;
    streamBitrate?: number;
    // EBU R128 loudness measurements for playback normalization (#526).
    // Album values ride each track so album-mode gain needs no extra fetch.
    loudnessLufs?: number | null;
    truePeakDb?: number | null;
    albumLoudnessLufs?: number | null;
    albumTruePeakDb?: number | null;
    // Audio features for vibe mode visualization
    audioFeatures?: {
        bpm?: number | null;
        energy?: number | null;
        valence?: number | null;
        arousal?: number | null;
        danceability?: number | null;
        keyScale?: string | null;
        instrumentalness?: number | null;
        analysisMode?: string | null;
        // ML mood predictions
        moodHappy?: number | null;
        moodSad?: number | null;
        moodRelaxed?: number | null;
        moodAggressive?: number | null;
        moodParty?: number | null;
        moodAcoustic?: number | null;
        moodElectronic?: number | null;
    } | null;
}

/** Minimal audiobook state retained by the shared playback context. */
export interface Audiobook {
    id: string;
    title: string;
    author: string;
    narrator?: string | null;
    coverUrl: string | null;
    duration: number;
    progress?: {
        currentTime: number;
        progress: number;
        isFinished: boolean;
        lastPlayedAt: Date | string;
    } | null;
}

export interface Podcast {
    id: string; // Format: "podcastId:episodeId"
    title: string;
    podcastTitle: string;
    coverUrl: string | null;
    duration: number;
    progress?: {
        currentTime: number;
        progress: number;
        isFinished: boolean;
        lastPlayedAt: Date;
    } | null;
}

type SetStateAction<T> = T | ((prev: T) => T);

interface AudioStateContextType {
    // Media state
    currentTrack: Track | null;
    currentAudiobook: Audiobook | null;
    currentPodcast: Podcast | null;
    playbackType: "track" | "audiobook" | "podcast" | null;
    /** Committed solo track starts; queue remaps and recovery preserve this value. */
    localTrackPlaybackOccurrence: number;
    /** A one-shot start offset for the track selected in the current occurrence. */
    localTrackStartPosition: { trackId: string; seconds: number } | null;
    /** Marks an actual solo track selection in the same batch as its media state. */
    commitLocalTrackPlaybackOccurrence: (start?: {
        trackId: string;
        seconds: number;
    }) => void;

    // Queue state (unified mixed-media queue: tracks + podcast episodes)
    queue: QueueItem[];
    /** Synchronous existing context revision fences pending finite queue work. */
    getQueueRevision: () => number;
    currentIndex: number;
    isShuffle: boolean;
    repeatMode: "off" | "one" | "all";
    isRepeat: boolean;
    shuffleIndices: number[];
    /** Owner-local exact feedback; never authorizes or starts current audio. */
    recommendationFeedback: RecommendationQueueFeedbackAccess;

    // UI state

    // Vibe mode state
    vibeMode: boolean;
    waveMode: WaveMode;
    waveMood: WaveMood;
    waveLanguage: import("@/features/home/types").PersonalizedHomeLanguage;
    setWaveLanguage: React.Dispatch<
        React.SetStateAction<
            import("@/features/home/types").PersonalizedHomeLanguage
        >
    >;
    vibeSourceFeatures: AudioFeatures | null;
    vibeQueueIds: string[];

    // Internal state
    isHydrated: boolean;
    lastServerSync: Date | null;
    repeatOneCount: number;

    // State setters (for controls context)
    setCurrentTrack: (track: SetStateAction<Track | null>) => void;
    setCurrentAudiobook: (audiobook: SetStateAction<Audiobook | null>) => void;
    setCurrentPodcast: (podcast: SetStateAction<Podcast | null>) => void;
    setPlaybackType: (
        type: SetStateAction<"track" | "audiobook" | "podcast" | null>,
    ) => void;
    setQueue: (queue: SetStateAction<QueueItem[]>) => void;
    setCurrentIndex: (index: SetStateAction<number>) => void;
    setIsShuffle: (shuffle: SetStateAction<boolean>) => void;
    setRepeatMode: (mode: SetStateAction<"off" | "one" | "all">) => void;
    setShuffleIndices: (indices: SetStateAction<number[]>) => void;
    setLastServerSync: (date: SetStateAction<Date | null>) => void;
    setRepeatOneCount: (count: SetStateAction<number>) => void;
    setVibeMode: (mode: SetStateAction<boolean>) => void;
    setWaveMode: (mode: SetStateAction<WaveMode>) => void;
    setWaveMood: (mood: SetStateAction<WaveMood>) => void;
    setVibeSourceFeatures: (
        features: SetStateAction<AudioFeatures | null>,
    ) => void;
    setVibeQueueIds: (ids: SetStateAction<string[]>) => void;
}

const AudioStateContext = createContext<AudioStateContextType | undefined>(
    undefined,
);

// LocalStorage keys
const STORAGE_KEYS = {
    CURRENT_TRACK: createMigratingStorageKey("current_track"),
    CURRENT_AUDIOBOOK: createMigratingStorageKey("current_audiobook"),
    CURRENT_PODCAST: createMigratingStorageKey("current_podcast"),
    PLAYBACK_TYPE: createMigratingStorageKey("playback_type"),
    QUEUE: createMigratingStorageKey("queue"),
    CURRENT_INDEX: createMigratingStorageKey("current_index"),
    IS_SHUFFLE: createMigratingStorageKey("is_shuffle"),
    REPEAT_MODE: createMigratingStorageKey("repeat_mode"),
    PLAYER_MODE: createMigratingStorageKey("player_mode"),
    VOLUME: createMigratingStorageKey("volume"),
    IS_MUTED: createMigratingStorageKey("muted"),
    VIBE_MODE: createMigratingStorageKey("vibe_mode"),
    CURRENT_TIME: createMigratingStorageKey("current_time"),
    CURRENT_TIME_TRACK_ID: createMigratingStorageKey("current_time_track_id"),
    LAST_PLAYBACK_STATE_SAVE_AT: createMigratingStorageKey(
        LAST_PLAYBACK_STATE_SAVE_AT_KEY_SUFFIX,
    ),
    QUEUE_CLEARED_AT: createMigratingStorageKey(QUEUE_CLEARED_AT_KEY_SUFFIX),
};

function readStorage(key: MigratingStorageKey): string | null {
    return readMigratingStorageItem(key);
}

function parseStorageJson<T>(key: MigratingStorageKey, fallback: T): T {
    const raw = readStorage(key);
    if (!raw) return fallback;
    try {
        return JSON.parse(raw) as T;
    } catch {
        return fallback;
    }
}

function readPersistedTrack(): Track | null {
    const track = parseStorageJson<Track | null>(
        STORAGE_KEYS.CURRENT_TRACK,
        null,
    );
    return track ? withPlaybackRadioOrigin(track, track.radioOrigin) : null;
}

function resolvePersistedVibeState(
    queue: QueueItem[],
    honorPersistedMode = true,
): {
    active: boolean;
    queueIds: string[];
} {
    const trackQueue = queue.filter((item) => !isEpisodeQueueItem(item));
    const persistedMode = honorPersistedMode
        ? readStorage(STORAGE_KEYS.VIBE_MODE)
        : null;
    const hasRecommendationLineage = trackQueue.some(
        (track) =>
            track.recommendationQueueMode !== "finite" &&
            Boolean(track.recommendationGenerationId) &&
            Boolean(track.recommendationSessionId),
    );
    const active =
        trackQueue.length > 0 &&
        (persistedMode === "true" ||
            (persistedMode === null && hasRecommendationLineage));

    return {
        active,
        queueIds: active ? trackQueue.map((track) => track.id) : [],
    };
}

function useRadioContextSetter<T>(
    setter: (value: SetStateAction<T>) => void,
    markMutation: () => void,
): (value: SetStateAction<T>) => void {
    return useCallback(
        (value: SetStateAction<T>) => {
            markMutation();
            setter(value);
        },
        [setter, markMutation],
    );
}

/**
 * Renders the AudioStateProvider component.
 */
export function AudioStateProvider({ children }: { children: ReactNode }) {
    const [playbackStorageGeneration] = useState(
        getUserPlaybackStorageGeneration,
    );
    const [feedbackSessionGeneration] = useState(() =>
        api.getSessionGeneration(),
    );
    const [currentTrack, setCurrentTrackState] = useState<Track | null>(
        readPersistedTrack,
    );
    const [localTrackPlaybackOccurrence, setLocalTrackPlaybackOccurrence] =
        useState(0);
    const [localTrackStartPosition, setLocalTrackStartPosition] =
        useState<AudioStateContextType["localTrackStartPosition"]>(null);
    const commitLocalTrackPlaybackOccurrence = useCallback(
        (
            start?: NonNullable<
                AudioStateContextType["localTrackStartPosition"]
            >,
        ) => {
            if (isListenTogetherActiveOrPending()) return;
            setLocalTrackStartPosition(start ?? null);
            setLocalTrackPlaybackOccurrence((previous) => previous + 1);
        },
        [],
    );
    const [currentAudiobook, setCurrentAudiobook] = useState<Audiobook | null>(
        () => parseStorageJson(STORAGE_KEYS.CURRENT_AUDIOBOOK, null),
    );
    const [currentPodcast, setCurrentPodcast] = useState<Podcast | null>(() =>
        parseStorageJson(STORAGE_KEYS.CURRENT_PODCAST, null),
    );
    const [playbackType, setPlaybackTypeState] = useState<
        "track" | "audiobook" | "podcast" | null
    >(
        () =>
            readStorage(STORAGE_KEYS.PLAYBACK_TYPE) as
                | "track"
                | "audiobook"
                | "podcast"
                | null,
    );
    const [queue, setQueueState] = useState<QueueItem[]>(() =>
        normalizeQueueItems(parseStorageJson(STORAGE_KEYS.QUEUE, [])),
    );
    const [currentIndex, setCurrentIndexState] = useState(() => {
        const v = readStorage(STORAGE_KEYS.CURRENT_INDEX);
        return v ? parseInt(v) : 0;
    });
    const [isShuffle, setIsShuffleState] = useState(
        () => readStorage(STORAGE_KEYS.IS_SHUFFLE) === "true",
    );
    const [shuffleIndices, setShuffleIndicesState] = useState<number[]>([]);
    const [repeatMode, setRepeatMode] = useState<"off" | "one" | "all">(
        () =>
            (readStorage(STORAGE_KEYS.REPEAT_MODE) as "off" | "one" | "all") ??
            "off",
    );
    const [repeatOneCount, setRepeatOneCount] = useState(0);
    const [playerMode, setPlayerMode] = useState<PlayerMode>(
        () => (readStorage(STORAGE_KEYS.PLAYER_MODE) as PlayerMode) ?? "full",
    );
    const [previousPlayerMode, setPreviousPlayerMode] =
        useState<PlayerMode>("full");
    const [volume, setVolume] = useState(() =>
        resolveInitialAudioVolume(readStorage(STORAGE_KEYS.VOLUME)),
    );
    const [isMuted, setIsMuted] = useState(
        () => readStorage(STORAGE_KEYS.IS_MUTED) === "true",
    );
    const [isHydrated] = useState(() => typeof window !== "undefined");
    const [lastServerSync, setLastServerSyncState] = useState<Date | null>(
        null,
    );

    // Vibe mode state
    const [vibeMode, setVibeModeState] = useState(
        () => resolvePersistedVibeState(queue).active,
    );
    const [waveMode, setWaveMode] = useState<WaveMode>("for-you");
    const [waveMood, setWaveMood] = useState<WaveMood>(null);
    const [waveLanguage, setWaveLanguage] =
        useState<import("@/features/home/types").PersonalizedHomeLanguage>(
            "any",
        );
    const [vibeSourceFeatures, setVibeSourceFeatures] =
        useState<AudioFeatures | null>(null);
    const [vibeQueueIds, setVibeQueueIds] = useState<string[]>(
        () => resolvePersistedVibeState(queue).queueIds,
    );

    // A dispatch can precede its React commit. Fence held polls synchronously,
    // and commit the revision even when the primary setter is a no-op.
    const radioContextRevisionRef = useRef(0);
    const [radioContextRevision, setRadioContextRevision] = useState(0);
    const markRadioContextMutation = useCallback(() => {
        const revision = ++radioContextRevisionRef.current;
        setRadioContextRevision(revision);
    }, []);
    const getQueueRevision = useCallback(
        () => radioContextRevisionRef.current,
        [],
    );
    const setCurrentTrack = useRadioContextSetter(
        setCurrentTrackState,
        markRadioContextMutation,
    );
    const setQueue = useRadioContextSetter(
        setQueueState,
        markRadioContextMutation,
    );
    const setCurrentIndex = useRadioContextSetter(
        setCurrentIndexState,
        markRadioContextMutation,
    );
    const setPlaybackType = useRadioContextSetter(
        setPlaybackTypeState,
        markRadioContextMutation,
    );
    const setIsShuffle = useRadioContextSetter(
        setIsShuffleState,
        markRadioContextMutation,
    );
    const setShuffleIndices = useRadioContextSetter(
        setShuffleIndicesState,
        markRadioContextMutation,
    );
    const setVibeMode = useRadioContextSetter(
        setVibeModeState,
        markRadioContextMutation,
    );
    const setLastServerSync = useRadioContextSetter(
        setLastServerSyncState,
        markRadioContextMutation,
    );

    const feedbackOwnerIsCurrent = useCallback(
        () =>
            isUserPlaybackStorageGenerationCurrent(playbackStorageGeneration) &&
            api.getSessionGeneration() === feedbackSessionGeneration,
        [playbackStorageGeneration, feedbackSessionGeneration],
    );
    const feedbackIsCollaborative = useCallback(
        () => listenTogetherSocket.hasActiveGroup,
        [],
    );
    const publishFeedbackQueue = useCallback(
        (next: RecommendationFeedbackQueue) => {
            setQueue(next.queue);
            setCurrentIndex(next.currentIndex);
            setShuffleIndices(next.shuffleIndices);
        },
        [setQueue, setCurrentIndex, setShuffleIndices],
    );
    const recommendationFeedback = useRecommendationQueueFeedback({
        queue,
        currentIndex,
        isShuffle,
        shuffleIndices,
        currentTrack,
        publish: publishFeedbackQueue,
        isCurrent: feedbackOwnerIsCurrent,
        isCollaborative: feedbackIsCollaborative,
    });

    // Refresh audiobook/podcast progress from API on mount, then sync with server
    useEffect(() => {
        if (typeof window === "undefined") return;
        let active = true;
        const canApplyPlaybackState = () =>
            active &&
            isUserPlaybackStorageGenerationCurrent(playbackStorageGeneration);
        const startupContextRevision = radioContextRevisionRef.current;
        const startupIntent = getPlaybackIntentGeneration();
        const startupQueueReplacement = getQueueReplacementGeneration();
        const startupMembership = radioPollMembershipGenerationRef.current;
        const startupGroupActive =
            isListenTogetherActiveOrPending() ||
            listenTogetherSocket.hasActiveGroup;

        // Fetch fresh audiobook progress
        const savedAudiobook = readStorage(STORAGE_KEYS.CURRENT_AUDIOBOOK);
        if (savedAudiobook) {
            try {
                const audiobookData = JSON.parse(savedAudiobook);
                api.getAudiobook(audiobookData.id)
                    .then(
                        (audiobook: {
                            progress?: {
                                currentTime: number;
                                progress: number;
                                isFinished: boolean;
                            } | null;
                        }) => {
                            if (!canApplyPlaybackState()) return;
                            if (audiobook && audiobook.progress) {
                                setCurrentAudiobook({
                                    ...audiobookData,
                                    progress: audiobook.progress,
                                });
                            }
                        },
                    )
                    .catch((err: unknown) => {
                        if (!canApplyPlaybackState()) return;
                        sharedFrontendLogger.error(
                            "[AudioState] Failed to refresh audiobook progress:",
                            err,
                        );
                    });
            } catch {
                /* ignore parse errors */
            }
        }

        // Fetch fresh podcast progress
        const savedPodcast = readStorage(STORAGE_KEYS.CURRENT_PODCAST);
        if (savedPodcast) {
            try {
                const podcastData = JSON.parse(savedPodcast);
                const [podcastId, episodeId] = podcastData.id.split(":");
                if (podcastId && episodeId) {
                    api.getPodcast(podcastId)
                        .then(
                            (podcast: {
                                title: string;
                                coverUrl: string;
                                episodes?: Episode[];
                            }) => {
                                if (!canApplyPlaybackState()) return;
                                const episode = podcast.episodes?.find(
                                    (ep: Episode) => ep.id === episodeId,
                                );
                                if (episode && episode.progress) {
                                    setCurrentPodcast({
                                        ...podcastData,
                                        progress: episode.progress,
                                    });
                                }
                            },
                        )
                        .catch((err: unknown) => {
                            if (!canApplyPlaybackState()) return;
                            sharedFrontendLogger.error(
                                "[AudioState] Failed to refresh podcast progress:",
                                err,
                            );
                        });
                }
            } catch {
                /* ignore parse errors */
            }
        }

        // Load playback state from server
        api.getPlaybackState()
            .then((serverState) => {
                // Local commands can commit before their debounced storage write.
                // A held startup response must not replace that newer authority.
                if (
                    !canApplyPlaybackState() ||
                    radioContextRevisionRef.current !==
                        startupContextRevision ||
                    getPlaybackIntentGeneration() !== startupIntent ||
                    getQueueReplacementGeneration() !==
                        startupQueueReplacement ||
                    radioPollMembershipGenerationRef.current !==
                        startupMembership ||
                    startupGroupActive ||
                    isListenTogetherActiveOrPending() ||
                    listenTogetherSocket.hasActiveGroup
                )
                    return;
                if (!serverState) return;

                const serverPlaybackType: PlaybackSnapshotType =
                    serverState.playbackType === "track" ||
                    serverState.playbackType === "audiobook" ||
                    serverState.playbackType === "podcast"
                        ? serverState.playbackType
                        : null;
                const serverMediaId =
                    serverState.trackId ||
                    serverState.audiobookId ||
                    serverState.podcastId ||
                    null;
                const serverQueue = Array.isArray(serverState.queue)
                    ? normalizeQueueItems(serverState.queue)
                    : null;

                const hydratedLocalPlaybackTypeRaw = readStorage(
                    STORAGE_KEYS.PLAYBACK_TYPE,
                );
                const hydratedLocalPlaybackType: PlaybackSnapshotType =
                    hydratedLocalPlaybackTypeRaw === "track" ||
                    hydratedLocalPlaybackTypeRaw === "audiobook" ||
                    hydratedLocalPlaybackTypeRaw === "podcast"
                        ? hydratedLocalPlaybackTypeRaw
                        : null;
                const hydratedLocalTrack = readPersistedTrack();
                const hydratedLocalAudiobook =
                    parseStorageJson<Audiobook | null>(
                        STORAGE_KEYS.CURRENT_AUDIOBOOK,
                        null,
                    );
                const hydratedLocalPodcast = parseStorageJson<Podcast | null>(
                    STORAGE_KEYS.CURRENT_PODCAST,
                    null,
                );
                const hydratedLocalQueue = normalizeQueueItems(
                    parseStorageJson(STORAGE_KEYS.QUEUE, []),
                );
                const hydratedLocalMediaId =
                    hydratedLocalTrack?.id ||
                    hydratedLocalAudiobook?.id ||
                    hydratedLocalPodcast?.id ||
                    null;
                const localLastSaveAtMs = parsePlaybackStateSaveTimestamp(
                    readStorage(STORAGE_KEYS.LAST_PLAYBACK_STATE_SAVE_AT),
                );
                const serverUpdatedAtRaw = Date.parse(
                    String(serverState.updatedAt || ""),
                );
                const serverUpdatedAtMs = Number.isFinite(serverUpdatedAtRaw)
                    ? serverUpdatedAtRaw
                    : 0;
                const startupDecision = resolveServerPlaybackPollDecision({
                    localPlaybackType: hydratedLocalPlaybackType,
                    localMediaId: hydratedLocalMediaId,
                    localQueue: hydratedLocalQueue,
                    localLastSaveAtMs,
                    serverPlaybackType,
                    serverMediaId,
                    serverQueue,
                    serverUpdatedAtMs,
                });
                if (!startupDecision.shouldApplyServerSnapshot) {
                    queueDebugLog("Startup ignored server playback snapshot", {
                        reason: startupDecision.reason,
                        localPlaybackType: hydratedLocalPlaybackType,
                        serverPlaybackType,
                        localMediaId: hydratedLocalMediaId,
                        serverMediaId,
                        localQueueLen: hydratedLocalQueue.length,
                        serverQueueLen: serverQueue?.length || 0,
                        serverUpdatedAt: serverState.updatedAt,
                    });
                    return;
                }

                if (serverPlaybackType === "track" && serverState.trackId) {
                    const remoteQueueTrack = findRemoteQueueTrackForRestore(
                        serverState.trackId,
                        serverQueue,
                        serverState.currentIndex,
                    );
                    if (
                        remoteQueueTrack &&
                        !isEpisodeQueueItem(remoteQueueTrack)
                    ) {
                        markRemoteTrackChange(
                            hydratedLocalTrack?.id ?? null,
                            remoteQueueTrack.id,
                        );
                        // Remote (yt:/tidal:/youtube-direct) tracks are not
                        // in the library — materialize the current track from
                        // the persisted queue snapshot instead of the library
                        // lookup, which 404s for provider ids.
                        setCurrentTrack(remoteQueueTrack);
                        setPlaybackType("track");
                        setCurrentAudiobook(null);
                        setCurrentPodcast(null);
                    } else if (isNonLibraryTrackId(serverState.trackId)) {
                        // Non-library track missing from the queue snapshot:
                        // skip adoption, but never clear persisted state over
                        // a library 404 for a provider/synthetic id.
                    } else {
                        api.getTrack(serverState.trackId)
                            .then((track) => {
                                if (!canApplyPlaybackState()) return;
                                markRemoteTrackChange(
                                    hydratedLocalTrack?.id ?? null,
                                    track.id,
                                );
                                const savedTrack = findQueueTrackForRestore(
                                    track.id,
                                    serverQueue,
                                    serverState.currentIndex,
                                );
                                setCurrentTrack(
                                    withPlaybackRadioOrigin(
                                        track,
                                        savedTrack &&
                                            !isEpisodeQueueItem(savedTrack)
                                            ? savedTrack.radioOrigin
                                            : undefined,
                                    ),
                                );
                                setPlaybackType("track");
                                setCurrentAudiobook(null);
                                setCurrentPodcast(null);
                            })
                            .catch(() => {
                                if (!canApplyPlaybackState()) return;
                                // Fire-and-forget: clearing stale server state, failure is non-critical
                                api.clearPlaybackState().catch(() => {});
                                setCurrentTrack(null);
                                setCurrentAudiobook(null);
                                setCurrentPodcast(null);
                                setPlaybackType(null);
                                setQueue([]);
                                setCurrentIndex(0);
                            });
                    }
                } else if (
                    serverPlaybackType === "audiobook" &&
                    serverState.audiobookId
                ) {
                    api.getAudiobook(serverState.audiobookId)
                        .then((audiobook) => {
                            if (!canApplyPlaybackState()) return;
                            setCurrentAudiobook(audiobook);
                            setPlaybackType("audiobook");
                            setCurrentTrack(null);
                            setCurrentPodcast(null);
                        })
                        .catch((err: unknown) => {
                            if (!canApplyPlaybackState()) return;
                            sharedFrontendLogger.error(
                                "[AudioState] Failed to restore audiobook playback state:",
                                err,
                            );
                        });
                } else if (
                    serverPlaybackType === "podcast" &&
                    serverState.podcastId
                ) {
                    const [podcastId, episodeId] =
                        serverState.podcastId.split(":");
                    api.getPodcast(podcastId)
                        .then(
                            (podcast: {
                                title: string;
                                coverUrl: string;
                                episodes?: Episode[];
                            }) => {
                                if (!canApplyPlaybackState()) return;
                                const episode = podcast.episodes?.find(
                                    (ep: Episode) => ep.id === episodeId,
                                );
                                if (episode) {
                                    setCurrentPodcast({
                                        id: serverState.podcastId,
                                        title: episode.title,
                                        podcastTitle: podcast.title,
                                        coverUrl: podcast.coverUrl,
                                        duration: episode.duration,
                                        progress: episode.progress,
                                    });
                                    setPlaybackType("podcast");
                                    setCurrentTrack(null);
                                    setCurrentAudiobook(null);
                                }
                            },
                        )
                        .catch((err: unknown) => {
                            if (!canApplyPlaybackState()) return;
                            sharedFrontendLogger.error(
                                "[AudioState] Failed to restore podcast playback state:",
                                err,
                            );
                        });
                }
                if (
                    serverQueue &&
                    !queuesMatchByTrackId(hydratedLocalQueue, serverQueue)
                ) {
                    setQueue(serverQueue);
                    const restoredServerVibe = resolvePersistedVibeState(
                        serverQueue,
                        false,
                    );
                    setVibeMode(restoredServerVibe.active);
                    setVibeQueueIds(restoredServerVibe.queueIds);
                }
                if (serverQueue) {
                    setCurrentIndex(
                        normalizeQueueIndex(
                            serverState.currentIndex,
                            serverQueue.length,
                        ),
                    );
                }
                if (serverState.isShuffle !== undefined)
                    setIsShuffle(serverState.isShuffle);
                if (
                    typeof serverState.currentTime === "number" &&
                    Number.isFinite(serverState.currentTime)
                ) {
                    const safeCurrentTime = clampNonNegativePlaybackTime(
                        serverState.currentTime,
                    );
                    try {
                        writeMigratingStorageItem(
                            STORAGE_KEYS.CURRENT_TIME,
                            String(safeCurrentTime),
                        );
                        if (
                            serverState.playbackType === "track" &&
                            typeof serverState.trackId === "string" &&
                            serverState.trackId
                        ) {
                            writeMigratingStorageItem(
                                STORAGE_KEYS.CURRENT_TIME_TRACK_ID,
                                serverState.trackId,
                            );
                        } else {
                            removeMigratingStorageItem(
                                STORAGE_KEYS.CURRENT_TIME_TRACK_ID,
                            );
                        }
                    } catch {
                        // Ignore storage failures (private mode/quota/etc.)
                    }
                }
            })
            .catch(() => {
                // No server state available - this is expected on first load
            });
        return () => {
            active = false;
        };
    }, [
        playbackStorageGeneration,
        setCurrentIndex,
        setCurrentTrack,
        setIsShuffle,
        setPlaybackType,
        setQueue,
        setVibeMode,
    ]);

    // Effect A (debounced): Persist heavy JSON blobs to localStorage.
    // Debounced at 300ms to coalesce rapid state changes (e.g. queue updates).
    const storageFlushRef = useRef(createDebouncedStorageFlush(300));

    useEffect(() => {
        if (!isHydrated || typeof window === "undefined") return;

        // Snapshot current values for the debounced callback
        const snapshot = {
            currentTrack,
            currentAudiobook,
            currentPodcast,
            playbackType,
            queue,
            currentIndex,
            isShuffle,
        };

        storageFlushRef.current.schedule(() => {
            if (
                !isUserPlaybackStorageGenerationCurrent(
                    playbackStorageGeneration,
                )
            ) {
                return;
            }
            try {
                if (snapshot.currentTrack) {
                    writeMigratingStorageItem(
                        STORAGE_KEYS.CURRENT_TRACK,
                        JSON.stringify(snapshot.currentTrack),
                    );
                } else {
                    removeMigratingStorageItem(STORAGE_KEYS.CURRENT_TRACK);
                }
                if (snapshot.currentAudiobook) {
                    writeMigratingStorageItem(
                        STORAGE_KEYS.CURRENT_AUDIOBOOK,
                        JSON.stringify(snapshot.currentAudiobook),
                    );
                } else {
                    removeMigratingStorageItem(STORAGE_KEYS.CURRENT_AUDIOBOOK);
                }
                if (snapshot.currentPodcast) {
                    writeMigratingStorageItem(
                        STORAGE_KEYS.CURRENT_PODCAST,
                        JSON.stringify(snapshot.currentPodcast),
                    );
                } else {
                    removeMigratingStorageItem(STORAGE_KEYS.CURRENT_PODCAST);
                }
                if (snapshot.playbackType) {
                    writeMigratingStorageItem(
                        STORAGE_KEYS.PLAYBACK_TYPE,
                        snapshot.playbackType,
                    );
                } else {
                    removeMigratingStorageItem(STORAGE_KEYS.PLAYBACK_TYPE);
                }
                writeMigratingStorageItem(
                    STORAGE_KEYS.QUEUE,
                    JSON.stringify(snapshot.queue),
                );
                writeMigratingStorageItem(
                    STORAGE_KEYS.CURRENT_INDEX,
                    snapshot.currentIndex.toString(),
                );
                writeMigratingStorageItem(
                    STORAGE_KEYS.IS_SHUFFLE,
                    snapshot.isShuffle.toString(),
                );
            } catch (error) {
                sharedFrontendLogger.error(
                    "[AudioState] Failed to save state (debounced):",
                    error,
                );
            }
        });

        return () => {
            if (
                isUserPlaybackStorageGenerationCurrent(
                    playbackStorageGeneration,
                )
            ) {
                storageFlushRef.current.flush();
            } else {
                storageFlushRef.current.cancel();
            }
        };
    }, [
        currentTrack,
        currentAudiobook,
        currentPodcast,
        playbackType,
        queue,
        currentIndex,
        isShuffle,
        isHydrated,
        playbackStorageGeneration,
    ]);

    // Effect B (immediate): Persist cheap scalar values to localStorage.
    useEffect(() => {
        if (!isHydrated || typeof window === "undefined") return;

        try {
            writeMigratingStorageItem(STORAGE_KEYS.REPEAT_MODE, repeatMode);
            writeMigratingStorageItem(STORAGE_KEYS.PLAYER_MODE, playerMode);
            writeMigratingStorageItem(STORAGE_KEYS.VOLUME, volume.toString());
            writeMigratingStorageItem(
                STORAGE_KEYS.IS_MUTED,
                isMuted.toString(),
            );
            writeMigratingStorageItem(
                STORAGE_KEYS.VIBE_MODE,
                vibeMode.toString(),
            );
        } catch (error) {
            sharedFrontendLogger.error(
                "[AudioState] Failed to save scalar state:",
                error,
            );
        }
    }, [repeatMode, playerMode, volume, isMuted, vibeMode, isHydrated]);

    // Refs for poll effect — read inside setInterval so deps stay stable at [isHydrated]
    const queueRef = useRef(queue);
    const currentIndexRef = useRef(currentIndex);
    const isShuffleRef = useRef(isShuffle);
    const lastServerSyncRef = useRef(lastServerSync);
    const playbackTypeRef = useRef(playbackType);
    const currentTrackIdRef = useRef(currentTrack?.id);
    const currentAudiobookIdRef = useRef(currentAudiobook?.id);
    const currentPodcastIdRef = useRef(currentPodcast?.id);
    const pollInFlightRef = useRef(false);
    const radioPollContextRef = useRef({
        currentTrack,
        queue,
        currentIndex,
        playbackType,
        isShuffle,
        shuffleIndices,
        vibeMode,
        lastServerSync,
        revision: radioContextRevision,
    });
    const radioPollMembershipGenerationRef = useRef(0);

    // Capture committed station changes before asynchronous answers can see stale passive refs.
    useLayoutEffect(() => {
        radioPollContextRef.current = {
            currentTrack,
            queue,
            currentIndex,
            playbackType,
            isShuffle,
            shuffleIndices,
            vibeMode,
            lastServerSync,
            revision: radioContextRevision,
        };
    }, [
        currentTrack,
        queue,
        currentIndex,
        playbackType,
        isShuffle,
        shuffleIndices,
        vibeMode,
        lastServerSync,
        radioContextRevision,
    ]);
    useEffect(
        () =>
            subscribeListenTogetherMembership(() => {
                radioPollMembershipGenerationRef.current += 1;
            }),
        [],
    );

    // Sync refs via lightweight effects
    useEffect(() => {
        queueRef.current = queue;
    }, [queue]);
    useEffect(() => {
        currentIndexRef.current = currentIndex;
    }, [currentIndex]);
    useEffect(() => {
        isShuffleRef.current = isShuffle;
    }, [isShuffle]);
    useEffect(() => {
        lastServerSyncRef.current = lastServerSync;
    }, [lastServerSync]);
    useEffect(() => {
        playbackTypeRef.current = playbackType;
    }, [playbackType]);
    useEffect(() => {
        currentTrackIdRef.current = currentTrack?.id;
    }, [currentTrack?.id]);
    useEffect(() => {
        currentAudiobookIdRef.current = currentAudiobook?.id;
    }, [currentAudiobook?.id]);
    useEffect(() => {
        currentPodcastIdRef.current = currentPodcast?.id;
    }, [currentPodcast?.id]);

    // Poll server for persisted changes for this device (pauses when tab is hidden)
    useEffect(() => {
        if (!isHydrated) return;
        if (typeof document === "undefined") return;

        let mounted = true;
        let isVisible = !document.hidden;
        const canApplyPollState = () =>
            mounted &&
            isUserPlaybackStorageGenerationCurrent(playbackStorageGeneration);

        // Handle visibility changes to save battery/resources
        const handleVisibilityChange = () => {
            isVisible = !document.hidden;
        };
        document.addEventListener("visibilitychange", handleVisibilityChange);

        let pollInterval: ReturnType<typeof setInterval> | null = null;
        const pollCallback = async () => {
            // Skip polling when tab is hidden or unmounted
            if (!isVisible || !canApplyPollState()) {
                return;
            }
            // Prevent overlapping async poll calls
            if (pollInFlightRef.current) return;
            pollInFlightRef.current = true;

            try {
                const lastLocalSave = parsePlaybackStateSaveTimestamp(
                    readStorage(STORAGE_KEYS.LAST_PLAYBACK_STATE_SAVE_AT),
                );
                if (shouldSkipPlaybackStatePoll(lastLocalSave)) {
                    return;
                }

                // Read current state from refs
                const localQueue = queueRef.current;
                const localCurrentIndex = currentIndexRef.current;
                const localIsShuffle = isShuffleRef.current;
                const localLastServerSync = lastServerSyncRef.current;
                const localPlaybackType = playbackTypeRef.current;
                const localCurrentTrackId = currentTrackIdRef.current;
                const localCurrentAudiobookId = currentAudiobookIdRef.current;
                const localCurrentPodcastId = currentPodcastIdRef.current;

                // If the queue was recently cleared, skip adopting server state
                const queueClearedAt = parsePlaybackStateSaveTimestamp(
                    readStorage(STORAGE_KEYS.QUEUE_CLEARED_AT),
                );
                if (queueClearedAt > 0 && localQueue.length === 0) {
                    if (Date.now() - queueClearedAt < 60_000) {
                        return;
                    }
                    removeMigratingStorageItem(STORAGE_KEYS.QUEUE_CLEARED_AT);
                }

                const radioPollContext = radioPollContextRef.current;
                const radioPollIntent = getPlaybackIntentGeneration();
                const radioPollReplacement = getQueueReplacementGeneration();
                const radioPollAuth = api.getSessionGeneration();
                const radioPollMembership =
                    radioPollMembershipGenerationRef.current;
                const radioPollGroupActive =
                    isListenTogetherActiveOrPending() ||
                    listenTogetherSocket.hasActiveGroup;
                // Recheck authority after every awaited read, before adopting
                // either another medium or metadata for the current track.
                const canApplyPollSnapshot = () =>
                    canApplyPollState() &&
                    isVisible &&
                    radioPollContextRef.current === radioPollContext &&
                    radioContextRevisionRef.current ===
                        radioPollContext.revision &&
                    getPlaybackIntentGeneration() === radioPollIntent &&
                    getQueueReplacementGeneration() === radioPollReplacement &&
                    api.getSessionGeneration() === radioPollAuth &&
                    radioPollMembershipGenerationRef.current ===
                        radioPollMembership &&
                    !radioPollGroupActive &&
                    !isListenTogetherActiveOrPending() &&
                    !listenTogetherSocket.hasActiveGroup &&
                    parsePlaybackStateSaveTimestamp(
                        readStorage(STORAGE_KEYS.LAST_PLAYBACK_STATE_SAVE_AT),
                    ) === lastLocalSave;
                const serverState = await api.getPlaybackState();
                if (!serverState || !canApplyPollSnapshot()) {
                    return;
                }

                const serverUpdatedAtMs = Date.parse(
                    String(serverState.updatedAt || ""),
                );
                if (!Number.isFinite(serverUpdatedAtMs)) {
                    return;
                }
                const serverUpdatedAt = new Date(serverUpdatedAtMs);

                if (
                    localLastServerSync &&
                    serverUpdatedAt.getTime() <= localLastServerSync.getTime()
                ) {
                    return;
                }

                const serverPlaybackType: PlaybackSnapshotType =
                    serverState.playbackType === "track" ||
                    serverState.playbackType === "audiobook" ||
                    serverState.playbackType === "podcast"
                        ? serverState.playbackType
                        : null;

                const serverMediaId =
                    serverState.trackId ||
                    serverState.audiobookId ||
                    serverState.podcastId;
                const currentMediaId =
                    localCurrentTrackId ||
                    localCurrentAudiobookId ||
                    localCurrentPodcastId;

                const serverQueue = Array.isArray(serverState.queue)
                    ? normalizeQueueItems(serverState.queue)
                    : null;
                const pollDecision = resolveServerPlaybackPollDecision({
                    localPlaybackType: localPlaybackType,
                    localMediaId: currentMediaId || null,
                    localQueue: localQueue,
                    localLastSaveAtMs: lastLocalSave,
                    serverPlaybackType,
                    serverMediaId: serverMediaId || null,
                    serverQueue,
                    serverUpdatedAtMs,
                });
                if (!pollDecision.shouldApplyServerSnapshot) {
                    if (
                        pollDecision.reason === "media_unchanged" &&
                        localPlaybackType === "track" &&
                        serverPlaybackType === "track"
                    ) {
                        const latestLocalSave = parsePlaybackStateSaveTimestamp(
                            readStorage(
                                STORAGE_KEYS.LAST_PLAYBACK_STATE_SAVE_AT,
                            ),
                        );
                        const metadata = reconcileRadioSnapshotMetadata({
                            localCurrentTrack: radioPollContext.currentTrack,
                            localQueue: radioPollContext.queue,
                            localCurrentIndex: radioPollContext.currentIndex,
                            localPlaybackType: radioPollContext.playbackType,
                            localLastSaveAtMs: latestLocalSave,
                            localLastServerSyncAtMs:
                                radioPollContext.lastServerSync?.getTime() ?? 0,
                            serverPlaybackType,
                            serverMediaId: serverState.trackId ?? null,
                            serverCurrentIndex: serverState.currentIndex,
                            serverQueue: serverState.queue,
                            serverUpdatedAtMs,
                        });
                        if (metadata) {
                            // Pending station work must see this change before React commits the clone.
                            recordQueueContextChange();
                            setQueue(metadata.queue);
                            setCurrentTrack(metadata.currentTrack);
                        }
                    }
                    queueDebugLog("Polling ignored server playback snapshot", {
                        reason: pollDecision.reason,
                        localPlaybackType: localPlaybackType,
                        serverPlaybackType,
                        localMediaId: currentMediaId,
                        serverMediaId,
                        localQueueLen: localQueue.length,
                        serverQueueLen: serverQueue?.length || 0,
                        serverUpdatedAt: serverState.updatedAt,
                    });
                    setLastServerSync(serverUpdatedAt);
                    return;
                }

                if (
                    serverMediaId !== currentMediaId ||
                    serverPlaybackType !== localPlaybackType
                ) {
                    if (serverPlaybackType === "track" && serverState.trackId) {
                        const remoteQueueTrack = findRemoteQueueTrackForRestore(
                            serverState.trackId,
                            serverQueue,
                            serverState.currentIndex,
                        );
                        if (
                            remoteQueueTrack &&
                            !isEpisodeQueueItem(remoteQueueTrack)
                        ) {
                            markRemoteTrackChange(
                                localCurrentTrackId ?? null,
                                remoteQueueTrack.id,
                            );
                            // Remote (yt:/tidal:/youtube-direct) tracks are
                            // not in the library — materialize from the
                            // persisted queue snapshot instead of the library
                            // lookup, which 404s for provider ids.
                            setCurrentTrack(remoteQueueTrack);
                            setPlaybackType("track");
                            setCurrentAudiobook(null);
                            setCurrentPodcast(null);
                            if (serverQueue && serverQueue.length > 0) {
                                if (
                                    !queuesMatchByTrackId(
                                        localQueue,
                                        serverQueue,
                                    )
                                ) {
                                    setQueue(serverQueue);
                                    const restoredServerVibe =
                                        resolvePersistedVibeState(
                                            serverQueue,
                                            false,
                                        );
                                    setVibeMode(restoredServerVibe.active);
                                    setVibeQueueIds(
                                        restoredServerVibe.queueIds,
                                    );
                                }
                                setCurrentIndex(
                                    normalizeQueueIndex(
                                        serverState.currentIndex,
                                        serverQueue.length,
                                    ),
                                );
                                setIsShuffle(Boolean(serverState.isShuffle));
                            }
                        } else if (isNonLibraryTrackId(serverState.trackId)) {
                            // Non-library track missing from the queue
                            // snapshot: skip adoption, but never clear
                            // persisted state over a library 404 for a
                            // provider/synthetic id.
                            setLastServerSync(serverUpdatedAt);
                            return;
                        } else {
                            try {
                                const track = await api.getTrack(
                                    serverState.trackId,
                                );
                                if (!canApplyPollSnapshot()) return;
                                markRemoteTrackChange(
                                    localCurrentTrackId ?? null,
                                    track.id,
                                );
                                const savedTrack = findQueueTrackForRestore(
                                    track.id,
                                    serverQueue,
                                    serverState.currentIndex,
                                );
                                setCurrentTrack(
                                    withPlaybackRadioOrigin(
                                        track,
                                        savedTrack &&
                                            !isEpisodeQueueItem(savedTrack)
                                            ? savedTrack.radioOrigin
                                            : undefined,
                                    ),
                                );
                                setPlaybackType("track");
                                setCurrentAudiobook(null);
                                setCurrentPodcast(null);
                                if (serverQueue && serverQueue.length > 0) {
                                    if (
                                        !queuesMatchByTrackId(
                                            localQueue,
                                            serverQueue,
                                        )
                                    ) {
                                        setQueue(serverQueue);
                                        const restoredServerVibe =
                                            resolvePersistedVibeState(
                                                serverQueue,
                                                false,
                                            );
                                        setVibeMode(restoredServerVibe.active);
                                        setVibeQueueIds(
                                            restoredServerVibe.queueIds,
                                        );
                                    }
                                    setCurrentIndex(
                                        normalizeQueueIndex(
                                            serverState.currentIndex,
                                            serverQueue.length,
                                        ),
                                    );
                                    setIsShuffle(
                                        Boolean(serverState.isShuffle),
                                    );
                                }
                            } catch {
                                if (!canApplyPollSnapshot()) return;
                                await api.clearPlaybackState().catch(() => {});
                                if (!canApplyPollSnapshot()) return;
                                setCurrentTrack(null);
                                setCurrentAudiobook(null);
                                setCurrentPodcast(null);
                                setPlaybackType(null);
                                setQueue([]);
                                setCurrentIndex(0);
                                setVibeMode(false);
                                setVibeQueueIds([]);
                                return;
                            }
                        }
                    } else if (
                        serverPlaybackType === "audiobook" &&
                        serverState.audiobookId
                    ) {
                        const audiobook = await api.getAudiobook(
                            serverState.audiobookId,
                        );
                        if (!canApplyPollSnapshot()) return;
                        setCurrentAudiobook(audiobook);
                        setPlaybackType("audiobook");
                        setCurrentTrack(null);
                        setCurrentPodcast(null);
                    } else if (
                        serverPlaybackType === "podcast" &&
                        serverState.podcastId
                    ) {
                        const [podcastId, episodeId] =
                            serverState.podcastId.split(":");
                        const podcast: {
                            title: string;
                            coverUrl: string;
                            episodes?: Episode[];
                        } = await api.getPodcast(podcastId);
                        if (!canApplyPollSnapshot()) return;
                        const episode = podcast.episodes?.find(
                            (ep: Episode) => ep.id === episodeId,
                        );
                        if (episode) {
                            setCurrentPodcast({
                                id: serverState.podcastId,
                                title: episode.title,
                                podcastTitle: podcast.title,
                                coverUrl: podcast.coverUrl,
                                duration: episode.duration,
                                progress: episode.progress,
                            });
                            setPlaybackType("podcast");
                            setCurrentTrack(null);
                            setCurrentAudiobook(null);
                        }
                    }

                    if (!canApplyPollState()) return;
                    if (
                        serverQueue &&
                        serverQueue.length > 0 &&
                        !queuesMatchByTrackId(localQueue, serverQueue)
                    ) {
                        queueDebugLog("Polling applied server queue", {
                            reason: pollDecision.reason,
                            serverQueueLen: serverQueue.length,
                            localQueueLen: localQueue?.length || 0,
                            serverCurrentIndex: normalizeQueueIndex(
                                serverState.currentIndex,
                                serverQueue.length,
                            ),
                            localCurrentIndex: localCurrentIndex,
                            serverIsShuffle: serverState.isShuffle,
                            localIsShuffle: localIsShuffle,
                            serverUpdatedAt: serverState.updatedAt,
                        });
                        setQueue(serverQueue);
                        const restoredServerVibe = resolvePersistedVibeState(
                            serverQueue,
                            false,
                        );
                        setVibeMode(restoredServerVibe.active);
                        setVibeQueueIds(restoredServerVibe.queueIds);
                        setCurrentIndex(
                            normalizeQueueIndex(
                                serverState.currentIndex,
                                serverQueue.length,
                            ),
                        );
                        setIsShuffle(Boolean(serverState.isShuffle));
                    }

                    setLastServerSync(serverUpdatedAt);
                }
            } catch (err: unknown) {
                if (!canApplyPollState()) return;
                if (isAuthExpiryError(err)) {
                    // Session expired. ConditionalAudioProvider unmounts this
                    // provider on genuine logout and remounts it on re-login,
                    // which restarts polling. Skip this cycle instead of
                    // permanently disabling the interval so a single (possibly
                    // transient) 401 can never permanently kill polling.
                    return;
                }
                sharedFrontendLogger.error(
                    "[AudioState] Playback state poll failed:",
                    err,
                );
            } finally {
                pollInFlightRef.current = false;
            }
        };

        // Start polling with jitter to prevent alignment with other intervals
        const jitterDelay = resolvePollingJitter(8000);
        const jitterTimeout = setTimeout(() => {
            pollInterval = setInterval(pollCallback, 30000);
        }, jitterDelay);

        return () => {
            mounted = false;
            document.removeEventListener(
                "visibilitychange",
                handleVisibilityChange,
            );
            clearTimeout(jitterTimeout);
            if (pollInterval) clearInterval(pollInterval);
        };
    }, [
        isHydrated,
        playbackStorageGeneration,
        setCurrentIndex,
        setCurrentTrack,
        setIsShuffle,
        setLastServerSync,
        setPlaybackType,
        setQueue,
        setVibeMode,
    ]);

    // Memoize the context value to prevent unnecessary re-renders
    const value = useMemo(
        () => ({
            currentTrack,
            currentAudiobook,
            currentPodcast,
            playbackType,
            localTrackPlaybackOccurrence,
            localTrackStartPosition,
            commitLocalTrackPlaybackOccurrence,
            queue,
            getQueueRevision,
            currentIndex,
            isShuffle,
            repeatMode,
            isRepeat: repeatMode !== "off",
            shuffleIndices,
            recommendationFeedback,
            vibeMode,
            waveMode,
            waveMood,
            waveLanguage,
            vibeSourceFeatures,
            vibeQueueIds,
            isHydrated,
            lastServerSync,
            repeatOneCount,
            setCurrentTrack,
            setCurrentAudiobook,
            setCurrentPodcast,
            setPlaybackType,
            setQueue,
            setCurrentIndex,
            setIsShuffle,
            setRepeatMode,
            setShuffleIndices,
            setLastServerSync,
            setRepeatOneCount,
            setVibeMode,
            setWaveMode,
            setWaveMood,
            setWaveLanguage,
            setVibeSourceFeatures,
            setVibeQueueIds,
        }),
        [
            currentTrack,
            currentAudiobook,
            currentPodcast,
            playbackType,
            localTrackPlaybackOccurrence,
            localTrackStartPosition,
            commitLocalTrackPlaybackOccurrence,
            queue,
            getQueueRevision,
            currentIndex,
            isShuffle,
            repeatMode,
            shuffleIndices,
            vibeMode,
            waveMode,
            waveMood,
            waveLanguage,
            vibeSourceFeatures,
            vibeQueueIds,
            isHydrated,
            lastServerSync,
            repeatOneCount,
            setCurrentIndex,
            recommendationFeedback,
            setCurrentTrack,
            setIsShuffle,
            setLastServerSync,
            setPlaybackType,
            setQueue,
            setShuffleIndices,
            setVibeMode,
        ],
    );

    const volumeModeValue = useMemo(
        () => ({
            volume,
            isMuted,
            playerMode,
            previousPlayerMode,
            setVolume,
            setIsMuted,
            setPlayerMode,
            setPreviousPlayerMode,
        }),
        [volume, isMuted, playerMode, previousPlayerMode],
    );

    return (
        <AudioStateContext.Provider value={value}>
            <AudioVolumeModeContext.Provider value={volumeModeValue}>
                {children}
            </AudioVolumeModeContext.Provider>
        </AudioStateContext.Provider>
    );
}

/**
 * Executes useAudioState.
 */
export function useAudioState() {
    const context = useContext(AudioStateContext);
    if (!context) {
        throw new Error("useAudioState must be used within AudioStateProvider");
    }
    return context;
}
