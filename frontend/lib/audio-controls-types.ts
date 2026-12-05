import type {
    Audiobook,
    PlayerMode,
    Podcast,
    Track,
} from "./audio-state-context";
import type { PlaybackAdvanceOrigin } from "./audio-engine/playbackAdvanceOrigin";
import type { EpisodeQueueItem } from "./queue-item";
import type { Episode } from "@/features/podcast/types";
import type { PlaybackRadioOrigin } from "@soundspan/media-metadata-contract";

/** Explicit collection/station start options; omitted radio intent clears prior context. */
export interface PlayTracksOptions {
    /** Validated page handed to the actual cloned playback queue. */
    orderedWave?: {
        page: import("./audio/orderedWaveSequence").OrderedWavePage;
        owner: import("./audio/orderedWaveSequence").OrderedWaveOwner;
    };
    replaceQueue?: boolean;
    preserveOrder?: boolean;
    radioOrigin?: PlaybackRadioOrigin;
    /** Restore a saved position and shuffle mode when starting a portable queue. */
    resume?: { currentTime: number; isShuffle: boolean };
}

/** Queue mutation committed by a local Match Vibe request. */
export type VibeQueueMutationKind = "append" | "replace" | "replace-upcoming";

/** Opaque proof that one Match Vibe request committed a local queue mutation. */
export interface VibeQueueCommit {
    token: object;
    mutation: VibeQueueMutationKind;
}

/** Optional internal handshake used to bind auto-advance to a Vibe-owned commit. */
export interface VibeModeStartOptions {
    /** Replace the prepared provider tail without interrupting current playback. */
    queueStrategy?: "append" | "replace-upcoming";
    queueCommitToken?: object;
    onLocalQueueCommit?: (commit: VibeQueueCommit) => void;
}

/** Outcome returned after attempting to start Match Vibe. */
export interface VibeModeStartResult {
    success: boolean;
    trackCount: number;
}

/** Result of an explicit one-shot continue action. */
export type ContinuePlaybackResult =
    | "started"
    | "unavailable"
    | "superseded"
    | "in-group";

/** Public playback and queue actions provided by AudioControlsProvider. */
export interface AudioControlsContextType {
    continueFromAnotherDevice(
        signal: AbortSignal,
    ): Promise<ContinuePlaybackResult>;
    playTrack: (track: Track) => void;
    playTracks: (
        tracks: Track[],
        startIndex?: number,
        isVibeQueue?: boolean,
        /** Explicit collection start replaces the queue even for the current track. */
        options?: PlayTracksOptions,
    ) => void;
    playAudiobook: (audiobook: Audiobook) => void;
    playPodcast: (
        podcast: Podcast,
        options?: { episodeQueue?: EpisodeQueueItem[] },
    ) => void;
    addEpisodeToQueue: (
        episode: Episode,
        podcast: { id: string; title: string; coverUrl: string | null },
    ) => void;
    playEpisodeNext: (
        episode: Episode,
        podcast: { id: string; title: string; coverUrl: string | null },
    ) => void;
    pause: (options?: { suppressListenTogetherBroadcast?: boolean }) => void;
    resume: (options?: {
        suppressListenTogetherBroadcast?: boolean;
        listenTogetherForceIsPlaying?: boolean;
        listenTogetherPositionMs?: number;
        listenTogetherServerTimeMs?: number;
    }) => void;
    play: () => void;
    next: () => void;
    advanceQueue: (origin: PlaybackAdvanceOrigin) => void;
    previous: () => void;
    playNow: (track: Track) => void;
    playNext: (track: Track) => void;
    addToQueue: (track: Track, options?: { silent?: boolean }) => void;
    addTracksToQueue: (tracks: Track[], options?: { silent?: boolean }) => void;
    playQueueIndex: (index: number) => void;
    removeFromQueue: (index: number) => void;
    /**
     * Move an UPCOMING queue item (index > currentIndex) to another
     * upcoming position with splice semantics. No-op in Listen Together
     * sessions, for out-of-range indexes, and for history/current rows;
     * shuffle indices are remapped so the shuffle order keeps pointing
     * at the same items.
     */
    moveQueueItem: (fromIndex: number, toIndex: number) => void;
    clearQueue: () => void;
    setUpcoming: (
        tracks: Track[],
        preserveOrder?: boolean,
        isVibeQueue?: boolean,
        options?: { radioOrigin?: PlaybackRadioOrigin },
    ) => void;
    toggleShuffle: () => void;
    toggleRepeat: () => void;
    updateCurrentTime: (time: number) => void;
    seek: (
        time: number,
        options?: {
            allowListenTogetherFollower?: boolean;
            suppressListenTogetherBroadcast?: boolean;
        },
    ) => void;
    skipForward: (seconds?: number) => void;
    skipBackward: (seconds?: number) => void;
    setPlayerMode: (mode: PlayerMode) => void;
    returnToPreviousMode: () => void;
    setVolume: (volume: number) => void;
    toggleMute: () => void;
    startVibeMode: (
        options?: VibeModeStartOptions,
    ) => Promise<VibeModeStartResult>;
    stopVibeMode: () => void;
}
