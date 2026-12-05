import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * Component tests for MiniPlayer enhancements.
 *
 * Tests verify:
 * - MiniPlayer keeps both preferences and play/pause in compact chrome
 * - MiniPlayer does not expose stream diagnostics in the listening surface
 * - The empty MiniPlayer offers one-shot continuation on mobile
 */

// Shared mutable state
const state = {
    currentTrack: null as {
        id: string;
        title: string;
        streamSource?: string;
        duration?: number;
    } | null,
    currentAudiobook: null as {
        id: string;
        title: string;
        duration?: number;
    } | null,
    currentPodcast: null as {
        id: string;
        title: string;
        duration?: number;
    } | null,
    playbackType: "track" as "track" | "audiobook" | "podcast" | null,
    isPlaying: false,
    isBuffering: false,
    currentTime: 0,
    duration: 200,
    audioError: null as string | null,
    isMobile: true,
    isTablet: false,
    playerMode: "mini" as string,
    qualityBadge: null as {
        variant: "tidal" | "youtube" | "local";
        label: string;
    } | null,
};

// Stub icon component
const Icon = (props: Record<string, unknown>) =>
    React.createElement("i", props);

// Mock lucide-react
mock.module("@/lib/audio-volume-mode-context", {
    namedExports: {
        useAudioVolumeMode: () => ({
            volume: 1,
            isMuted: false,
            playerMode: "full",
            previousPlayerMode: "full",
            setVolume: () => undefined,
            setIsMuted: () => undefined,
            setPlayerMode: () => undefined,
            setPreviousPlayerMode: () => undefined,
        }),
    },
});

mock.module("lucide-react", {
    namedExports: {
        Play: Icon,
        Pause: Icon,
        Music: Icon,
        Loader2: Icon,
        MonitorSmartphone: Icon,
        RefreshCw: Icon,
        SkipForward: Icon,
        X: Icon,
    },
});

// Mock cn
mock.module("@/utils/cn", {
    namedExports: {
        cn: (...values: Array<string | false | null | undefined>) =>
            values.filter(Boolean).join(" "),
    },
});

// Mock formatTime
mock.module("@/utils/formatTime", {
    namedExports: {
        clampTime: (time: number) => time,
        formatTime: (s: number) =>
            `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`,
    },
});

// Mock audio context (useAudio)
mock.module("@/lib/audio-context", {
    namedExports: {
        useAudioState: () => ({
            currentTrack: state.currentTrack,
            currentAudiobook: state.currentAudiobook,
            currentPodcast: state.currentPodcast,
            playbackType: state.playbackType,
        }),
        usePlaybackStatus: () => ({
            isPlaying: state.isPlaying,
            isBuffering: state.isBuffering,
            duration: state.duration,
            audioError: state.audioError,
            clearAudioError: () => undefined,
        }),
        useAudioControls: () => ({
            pause: () => undefined,
            resume: () => undefined,
            next: () => undefined,
            setPlayerMode: () => undefined,
        }),
    },
});

mock.module("@/lib/audio-controls-context", {
    namedExports: {
        useAudioControls: () => ({
            continueFromAnotherDevice: async () => "unavailable",
        }),
    },
});

// Mock useMediaInfo
mock.module("@/hooks/useMediaInfo", {
    namedExports: {
        useMediaInfo: () => ({
            title: state.currentTrack?.title ?? "Unknown",
            subtitle: "Test Artist",
            coverUrl: null,
            hasMedia:
                !!state.currentTrack ||
                !!state.currentAudiobook ||
                !!state.currentPodcast,
        }),
    },
});

// Mock useStreamBitrate
mock.module("@/hooks/useStreamBitrate", {
    namedExports: {
        useStreamBitrate: () => ({
            bitrate: null,
            codec: null,
            tidalQuality: null,
            localQuality: null,
            qualityBadge: state.qualityBadge,
        }),
        formatLocalQualityBadge: () => null,
        formatYtQualityBadge: () => null,
    },
});

// Mock useMediaQuery
mock.module("@/hooks/useMediaQuery", {
    namedExports: {
        useIsMobile: () => state.isMobile,
        useIsTablet: () => state.isTablet,
    },
});

// Mock next/image
mock.module("next/image", {
    defaultExport: (props: Record<string, unknown>) =>
        React.createElement("img", {
            src: props.src as string,
            alt: props.alt as string,
        }),
});

// Mock framer-motion (animated artwork renders as a plain span).
mock.module("framer-motion", {
    namedExports: {
        motion: {
            span: ({
                children,
                ...props
            }: {
                children?: React.ReactNode;
                [key: string]: unknown;
            }) => React.createElement("span", props, children),
        },
    },
});

// Mock audio-state-context
mock.module("@/lib/audio-state-context", {
    namedExports: {
        useAudioState: () => ({
            currentTrack: state.currentTrack,
            currentAudiobook: state.currentAudiobook,
            currentPodcast: state.currentPodcast,
            playbackType: state.playbackType,
        }),
    },
});

// Mock audio-playback-context
mock.module("@/lib/audio-playback-context", {
    namedExports: {
        useAudioPlayback: () => ({
            streamProfile: null,
        }),
        usePlaybackStatus: () => ({
            streamProfile: null,
        }),
        usePlaybackProgress: () => ({
            currentTime: state.currentTime,
        }),
    },
});

// Mock TidalBadge

// Mock SyncBadge
mock.module("@/components/player/SyncBadge", {
    namedExports: {
        SyncBadge: () => null,
    },
});

// Mock the active-track wrapper; its skip guard is covered separately.
mock.module("@/components/player/CurrentTrackPreferenceButtons", {
    namedExports: {
        CurrentTrackPreferenceButtons: (props: {
            trackId: string;
            mode?: string;
        }) =>
            React.createElement(
                "div",
                {
                    "data-testid": "track-pref-buttons",
                    "data-track-id": props.trackId,
                    "data-mode": props.mode,
                },
                "thumbs",
            ),
    },
});

beforeEach(() => {
    state.currentTrack = { id: "t1", title: "Test Track", duration: 200 };
    state.currentAudiobook = null;
    state.currentPodcast = null;
    state.playbackType = "track";
    state.isPlaying = true;
    state.isBuffering = false;
    state.currentTime = 60;
    state.duration = 200;
    state.audioError = null;
    state.isMobile = true;
    state.isTablet = false;
    state.playerMode = "mini";
    state.qualityBadge = null;
});

test("MiniPlayer keeps a compact 64px identity, ratings and play surface", async () => {
    const { MiniPlayer } = await import("../../components/player/MiniPlayer");

    const html = renderToStaticMarkup(React.createElement(MiniPlayer));

    assert.doesNotMatch(html, /aria-label="Следующий трек"/);
    const playButton = html.match(/<button[^>]*aria-label="Пауза"[^>]*>/)?.[0];
    assert.ok(playButton);
    assert.match(playButton, /h-11 w-11/);
    assert.match(html, /min-h-\[64px\]/);
    assert.match(
        html,
        /padding-left:calc\(0\.75rem \+ var\(--safe-area-left\)\)/,
    );
    assert.match(
        html,
        /padding-right:calc\(0\.75rem \+ var\(--safe-area-right\)\)/,
    );
    assert.match(html, /data-mobile-player="dock"/);
    assert.match(html, /data-player-layout="identity-ratings-play"/);
    assert.doesNotMatch(
        html,
        /hidden flex-shrink-0 items-center min-\[360px\]:flex/,
    );
});

test("MiniPlayer exposes both like and dislike in compact chrome", async () => {
    const { MiniPlayer } = await import("../../components/player/MiniPlayer");

    const html = renderToStaticMarkup(React.createElement(MiniPlayer));

    // Should render TrackPreferenceButtons with the track id
    assert.match(
        html,
        /track-pref-buttons/,
        "Should render TrackPreferenceButtons",
    );
    assert.match(html, /data-track-id="t1"/, "Should pass correct track ID");
    assert.match(html, /data-mode="both"/, "Should expose both preferences");
});

test("MiniPlayer retains the pause action while restoring a playing track", async () => {
    state.isPlaying = true;
    state.isBuffering = true;
    const { MiniPlayer } = await import("../../components/player/MiniPlayer");
    const html = renderToStaticMarkup(React.createElement(MiniPlayer));
    assert.match(html, /aria-label="Пауза"/);
    assert.doesNotMatch(html, /aria-label="Пауза"[^>]*disabled/);
});

test("empty mobile MiniPlayer offers continue without unrelated playback controls", async () => {
    state.currentTrack = null;
    state.playbackType = null;

    const { MiniPlayer } = await import("../../components/player/MiniPlayer");

    const html = renderToStaticMarkup(React.createElement(MiniPlayer));

    assert.match(html, /Продолжить с другого устройства/);
    assert.doesNotMatch(html, /track-pref-buttons|Управление воспроизведением/);
});

test("MiniPlayer does not render thumbs for audiobook playback", async () => {
    state.currentTrack = null;
    state.currentAudiobook = {
        id: "ab1",
        title: "Test Audiobook",
        duration: 3600,
    };
    state.playbackType = "audiobook";

    const { MiniPlayer } = await import("../../components/player/MiniPlayer");

    const html = renderToStaticMarkup(React.createElement(MiniPlayer));

    // Should still render the player (audiobook is media)
    assert.match(
        html,
        /Test Audiobook|Управление воспроизведением/,
        "Should render MiniPlayer for audiobook",
    );
    // But should NOT render TrackPreferenceButtons for audiobooks
    assert.doesNotMatch(
        html,
        /track-pref-buttons/,
        "Should not render thumbs for audiobook",
    );
});

test("MiniPlayer keeps playback quality diagnostics out of the compact surface", async () => {
    state.qualityBadge = { variant: "tidal", label: "FLAC · 24/96kHz" };

    const { MiniPlayer } = await import("../../components/player/MiniPlayer");

    const html = renderToStaticMarkup(React.createElement(MiniPlayer));

    assert.doesNotMatch(html, /FLAC · 24\/96kHz/);
});

test("MiniPlayer renders recoverable playback errors in Russian", async () => {
    state.audioError = "network disconnected";

    const { MiniPlayer } = await import("../../components/player/MiniPlayer");
    const html = renderToStaticMarkup(React.createElement(MiniPlayer));

    assert.match(html, /Ошибка воспроизведения/);
    assert.match(html, /Нажмите «Повторить», чтобы переподключиться/);
    assert.doesNotMatch(html, /Playback Error|Tap retry to reconnect/);
});
