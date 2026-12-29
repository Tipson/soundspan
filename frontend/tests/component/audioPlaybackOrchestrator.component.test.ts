import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as realPlaybackRecoveryPolicy from "../../lib/audio-engine/playbackRecoveryPolicy";
import {
    recordExplicitPlaybackPause,
    recordExplicitPlaybackResume,
    recordExplicitPlaybackSeek,
    isPlaybackAutoRestartSuppressed,
    markRemoteTrackChange,
    setPlaybackAutoRestartSuppressed,
    writePlaybackAdvanceOrigin,
    writePlaybackReplacementIntent,
    recordQueueContextChange,
} from "../../lib/audio-engine/playbackAdvanceOrigin";
import { afterEach, before, beforeEach, mock, test } from "node:test";
import type {
    VibeModeStartOptions,
    VibeModeStartResult,
    VibeQueueMutationKind,
} from "../../lib/audio-controls-types";
import {
    clearDeviceOfflineRuntimeState,
    prepareDeviceOfflinePlaybackSource,
    setDeviceOfflineRuntimeState,
} from "../../features/device-offline/playbackResolver";
import type { DeviceOfflineDownloadRecord } from "../../features/device-offline/types";
import {
    DeviceAudioVaultError,
    installDeviceAudioVaultFactory,
    type DeviceAudioPlayResult,
    type DeviceAudioVault,
    type DeviceAudioVaultRef,
    type DeviceAudioVaultSession,
} from "../../features/device-offline/vault";
import {
    clearPlaybackHeartbeat,
    hasFreshPlaybackHeartbeat,
} from "../../lib/audio/playback-liveness";
import type {
    AudioPreloadLease,
    AudioPreloadResult,
} from "../../lib/audio-engine/types";
import { resetForegroundRecoveryThrottle } from "../../lib/audio-engine/foregroundRecoveryPolicy";
import { advanceAuthRuntimeGeneration } from "../../lib/auth-runtime-generation";
import * as feedbackBridge from "../../lib/audio/recommendationFeedbackBridge";

type PlaybackType = "track" | "audiobook" | "podcast" | null;

type Track = {
    playbackSourcePolicy?: "device-only";
    id: string;
    title: string;
    duration?: number;
    filePath?: string;
    streamSource?: "local" | "tidal" | "youtube" | "vk" | "yandex";
    tidalTrackId?: number;
    youtubeVideoId?: string;
    playlistItemId?: string;
    trackYtMusicId?: string;
    artist?: { name?: string };
    album?: { title?: string };
    displayTitle?: string;
    mediaSource?: unknown;
    provider?: {
        source?: "local" | "tidal" | "youtube" | "youtube-direct" | "vk";
        providerTrackId?: string;
        tidalTrackId?: number;
        youtubeVideoId?: string;
    };
};

type Podcast = {
    id: string;
    title?: string;
    podcastTitle?: string;
    duration?: number;
    progress?: { currentTime?: number };
};

type Audiobook = {
    id: string;
    duration?: number;
    progress?: { currentTime?: number };
};

class FakeAudioEngine {
    setContinuousEnabled(_enabled: boolean): void {}
    setRepeatCurrent(_enabled: boolean): void {}
    public readonly loadCalls: Array<{ args: unknown[] }> = [];
    public readonly onCalls: Array<{ event: string }> = [];
    public readonly offCalls: Array<{ event: string }> = [];
    public readonly seekCalls: number[] = [];
    public readonly setVolumeCalls: number[] = [];
    public readonly setMutedCalls: boolean[] = [];
    public readonly preloadCalls: Array<{ url: string; format: string }> = [];
    public readonly preloadCancelCalls: string[] = [];

    public playCalls = 0;
    public pauseCalls = 0;
    public stopCalls = 0;
    public reloadCalls = 0;
    public notifyTrackEndedCalls = 0;

    public currentTime = 0;
    public actualCurrentTime = 0;
    public duration = 240;
    public playing = false;
    public bufferedAheadSec: number | null = null;
    public trackEnded = false;
    public preloadAutoReady = true;

    private pendingPreloads: Array<{
        resolve: (result: AudioPreloadResult) => void;
        settled: boolean;
    }> = [];

    private handlers = new Map<string, Set<(payload?: unknown) => void>>();

    reset(): void {
        this.loadCalls.length = 0;
        this.onCalls.length = 0;
        this.offCalls.length = 0;
        this.seekCalls.length = 0;
        this.setVolumeCalls.length = 0;
        this.setMutedCalls.length = 0;
        this.preloadCalls.length = 0;
        this.preloadCancelCalls.length = 0;
        this.playCalls = 0;
        this.pauseCalls = 0;
        this.stopCalls = 0;
        this.reloadCalls = 0;
        this.notifyTrackEndedCalls = 0;
        this.currentTime = 0;
        this.actualCurrentTime = 0;
        this.duration = 240;
        this.playing = false;
        this.bufferedAheadSec = null;
        this.trackEnded = false;
        this.preloadAutoReady = true;
        for (const pending of this.pendingPreloads) {
            if (!pending.settled) {
                pending.settled = true;
                pending.resolve({ state: "cancelled" });
            }
        }
        this.pendingPreloads.length = 0;
        this.handlers.clear();
    }

    emit(event: string, payload?: unknown): void {
        const listeners = this.handlers.get(event);
        if (!listeners) return;
        for (const handler of listeners) {
            handler(payload);
        }
    }

    load(...args: unknown[]): void {
        this.loadCalls.push({ args });
    }

    play(): void {
        this.playing = true;
        this.playCalls += 1;
    }

    pause(): void {
        this.playing = false;
        this.pauseCalls += 1;
    }

    stop(): void {
        this.playing = false;
        this.stopCalls += 1;
    }

    seek(timeSec: number): void {
        this.currentTime = timeSec;
        this.actualCurrentTime = timeSec;
        this.seekCalls.push(timeSec);
    }

    reload(): void {
        this.reloadCalls += 1;
    }

    preload(url: string, format: string): AudioPreloadLease {
        this.preloadCalls.push({ url, format });
        let resolveResult!: (result: AudioPreloadResult) => void;
        const result = new Promise<AudioPreloadResult>((resolve) => {
            resolveResult = resolve;
        });
        const pending = { resolve: resolveResult, settled: false };
        this.pendingPreloads.push(pending);
        const settle = (value: AudioPreloadResult): void => {
            if (pending.settled) return;
            pending.settled = true;
            pending.resolve(value);
        };
        if (this.preloadAutoReady) {
            queueMicrotask(() => settle({ state: "ready" }));
        }
        return {
            sourceUrl: url,
            result,
            cancel: () => {
                this.preloadCancelCalls.push(url);
                settle({ state: "cancelled" });
            },
        };
    }

    finishLatestPreload(): void {
        this.settleLatestPreload({ state: "ready" });
    }

    settleLatestPreload(result: AudioPreloadResult): void {
        const pending = this.pendingPreloads.at(-1);
        if (!pending || pending.settled) return;
        pending.settled = true;
        pending.resolve(result);
    }

    setVolume(value: number): void {
        this.setVolumeCalls.push(value);
    }

    setMuted(value: boolean): void {
        this.setMutedCalls.push(Boolean(value));
    }

    getCurrentTime(): number {
        return this.currentTime;
    }

    getActualCurrentTime(): number {
        return this.actualCurrentTime;
    }

    getDuration(): number {
        return this.duration;
    }

    isPlaying(): boolean {
        return this.playing;
    }

    hasTrackEnded(): boolean {
        return this.trackEnded;
    }

    notifyTrackEnded(): void {
        this.notifyTrackEndedCalls += 1;
    }

    // Mirrors HybridRuntimeAudioEngine.getActiveEngineDescriptor() (GH #42
    // native-engine soak): this fake has one slot, so it keys off the same
    // runtimeEngineMode the engineMode mock uses.
    getActiveEngineDescriptor(): "howler" | "native" {
        return runtimeEngineMode === "native" ? "native" : "howler";
    }

    getBufferedAheadSec(): number | null {
        return this.bufferedAheadSec;
    }

    on(event: string, handler: (payload?: unknown) => void): void {
        let listeners = this.handlers.get(event);
        if (!listeners) {
            listeners = new Set();
            this.handlers.set(event, listeners);
        }
        listeners.add(handler);
        this.onCalls.push({ event });
    }

    off(event: string, handler: (payload?: unknown) => void): void {
        this.handlers.get(event)?.delete(handler);
        this.offCalls.push({ event });
    }

    destroy(): void {
        this.handlers.clear();
    }
}

type EffectCallback = () => void | (() => void);

type EffectHookSlot = {
    kind: "effect" | "layout";
    deps: readonly unknown[] | undefined;
    callback: EffectCallback;
    cleanup: (() => void) | null;
};

type HookSlot =
    | { kind: "ref"; value: { current: unknown } }
    | {
          kind: "callback";
          deps: readonly unknown[] | undefined;
          fn: (...args: unknown[]) => unknown;
      }
    | EffectHookSlot;

class HookRuntime {
    private slots: HookSlot[] = [];
    private cursor = 0;
    private pendingLayouts: Array<{
        index: number;
        callback: EffectCallback;
        deps: readonly unknown[] | undefined;
    }> = [];
    private pendingEffects: Array<{
        index: number;
        callback: EffectCallback;
        deps: readonly unknown[] | undefined;
    }> = [];

    render(component: () => unknown): void {
        this.cursor = 0;
        this.pendingLayouts = [];
        this.pendingEffects = [];

        component();

        this.flush(this.pendingLayouts, "layout");
        this.flush(this.pendingEffects, "effect");
    }

    unmount(): void {
        for (const slot of this.slots) {
            if (
                (slot.kind === "effect" || slot.kind === "layout") &&
                slot.cleanup
            ) {
                slot.cleanup();
                slot.cleanup = null;
            }
        }
        this.slots = [];
        this.cursor = 0;
        this.pendingLayouts = [];
        this.pendingEffects = [];
    }

    replayMountEffects(): void {
        const effects = this.slots.filter(
            (slot): slot is EffectHookSlot =>
                slot.kind === "effect" || slot.kind === "layout",
        );
        for (const slot of effects) {
            slot.cleanup?.();
            slot.cleanup = null;
        }
        for (const slot of effects) {
            const cleanup = slot.callback();
            slot.cleanup = typeof cleanup === "function" ? cleanup : null;
        }
    }

    useRef<T>(initialValue: T): { current: T } {
        const index = this.cursor;
        this.cursor += 1;

        const slot = this.slots[index];
        if (!slot) {
            const value = { current: initialValue };
            this.slots[index] = { kind: "ref", value };
            return value;
        }
        assert.equal(slot.kind, "ref");
        return slot.value as { current: T };
    }

    useCallback<T extends (...args: unknown[]) => unknown>(
        fn: T,
        deps: readonly unknown[] | undefined,
    ): T {
        const index = this.cursor;
        this.cursor += 1;

        const slot = this.slots[index];
        if (!slot) {
            this.slots[index] = { kind: "callback", deps, fn };
            return fn;
        }

        assert.equal(slot.kind, "callback");
        if (!areDepsEqual(slot.deps, deps)) {
            slot.deps = deps;
            slot.fn = fn;
        }
        return slot.fn as T;
    }

    useEffect(
        callback: EffectCallback,
        deps: readonly unknown[] | undefined,
    ): void {
        this.registerEffect("effect", callback, deps);
    }

    useLayoutEffect(
        callback: EffectCallback,
        deps: readonly unknown[] | undefined,
    ): void {
        this.registerEffect("layout", callback, deps);
    }

    private registerEffect(
        kind: "effect" | "layout",
        callback: EffectCallback,
        deps: readonly unknown[] | undefined,
    ): void {
        const index = this.cursor;
        this.cursor += 1;

        const slot = this.slots[index];
        if (!slot) {
            this.slots[index] = { kind, deps, callback, cleanup: null };
            this.enqueue(kind, index, callback, deps);
            return;
        }

        assert.equal(slot.kind, kind);
        slot.callback = callback;
        if (!areDepsEqual(slot.deps, deps)) {
            this.enqueue(kind, index, callback, deps);
        }
    }

    private enqueue(
        kind: "effect" | "layout",
        index: number,
        callback: EffectCallback,
        deps: readonly unknown[] | undefined,
    ): void {
        const queue =
            kind === "layout" ? this.pendingLayouts : this.pendingEffects;
        queue.push({ index, callback, deps });
    }

    private flush(
        queue: Array<{
            index: number;
            callback: EffectCallback;
            deps: readonly unknown[] | undefined;
        }>,
        expectedKind: "effect" | "layout",
    ): void {
        for (const entry of queue) {
            const slot = this.slots[entry.index];
            assert.ok(
                slot && (slot.kind === "effect" || slot.kind === "layout"),
            );
            assert.equal(slot.kind, expectedKind);
            if (slot.cleanup) {
                slot.cleanup();
                slot.cleanup = null;
            }
            const cleanup = entry.callback();
            slot.deps = entry.deps;
            slot.cleanup = typeof cleanup === "function" ? cleanup : null;
        }
    }
}

const areDepsEqual = (
    previous: readonly unknown[] | undefined,
    next: readonly unknown[] | undefined,
): boolean => {
    if (!previous || !next) return false;
    if (previous.length !== next.length) return false;
    for (let index = 0; index < previous.length; index += 1) {
        if (!Object.is(previous[index], next[index])) return false;
    }
    return true;
};

const hookRuntime = new HookRuntime();
const engine = new FakeAudioEngine();

const seekSubscribers = new Set<(time: number) => void | Promise<void>>();
const emitSeek = (time: number): void => {
    for (const handler of seekSubscribers) {
        void handler(time);
    }
};

const excludedPreloadIds = new Set<string>();
const audioState = {
    currentTrack: null as Track | null,
    currentAudiobook: null as Audiobook | null,
    currentPodcast: null as Podcast | null,
    playbackType: "track" as PlaybackType,
    volume: 0.8,
    isMuted: false,
    repeatMode: "off" as "off" | "one" | "all",
    queue: [] as Track[],
    currentIndex: 0,
    localTrackPlaybackOccurrence: 0,
    localTrackStartPosition: null as {
        trackId: string;
        seconds: number;
    } | null,
    isShuffle: false,
    shuffleIndices: [] as number[],
    vibeMode: false,
    waveMode: "for-you" as "for-you" | "new" | "familiar",
    recommendationFeedback: {
        allows: (track: { id: string }) => !excludedPreloadIds.has(track.id),
        readyFor: undefined as ((track: { id: string }) => boolean) | undefined,
        prepareTrack: undefined as
            | ((track: { id: string }) => Promise<boolean>)
            | undefined,
        reset: () => excludedPreloadIds.clear(),
        revision: 0,
    },
};

const playbackState = {
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    isBuffering: false,
    canSeek: true,
};

const playbackCalls = {
    setCurrentTime: [] as number[],
    setCurrentTimeFromEngine: [] as number[],
    setDuration: [] as number[],
    setIsPlaying: [] as boolean[],
    setIsBuffering: [] as boolean[],
    setTargetSeekPosition: [] as Array<number | null>,
    setCanSeek: [] as boolean[],
    setDownloadProgress: [] as Array<number | null>,
    setStreamProfile: [] as Array<unknown>,
};

const audioStateSetterCalls = {
    setCurrentTrack: [] as Array<Track | null>,
    setCurrentAudiobook: [] as Array<Audiobook | null>,
    setCurrentPodcast: [] as Array<Podcast | null>,
    setPlaybackType: [] as Array<PlaybackType>,
    setQueue: [] as Track[][],
};

const controlCalls = {
    pause: 0,
    next: 0,
    nextPodcastEpisode: 0,
    startVibeMode: 0,
};

const apiCalls = {
    resolveMusicSourcePlayback: [] as string[],
    preloadMusicSource: [] as Array<{
        recording: { id: string };
        signal: AbortSignal;
    }>,
    resolveMusicSourceForRecovery: [] as unknown[],
    getStreamUrl: [] as string[],
    getPodcastEpisodeCacheStatus: [] as Array<{
        podcastId: string;
        episodeId: string;
    }>,
    updatePodcastProgress: [] as Array<{
        podcastId: string;
        episodeId: string;
        positionSec: number;
        durationSec: number;
        isFinished: boolean;
    }>,
    reportPlaybackClientMetric: [] as Array<Record<string, unknown>>,
    recoverUnavailableYtMusicTrack: [] as Array<Record<string, unknown>>,
    reconcileYtMusicTailWarmup: [] as Array<Record<string, unknown>>,
    logPlay: [] as Array<{
        trackRef: Record<string, unknown>;
        context: Record<string, unknown>;
    }>,
    updatePlayEngagement: [] as Array<{
        playId: string;
        input: Record<string, unknown>;
    }>,
};

const preemptChecks: Array<{
    currentMediaId: string | null;
    previousMediaId: string | null;
    isLoading: boolean;
}> = [];

const toastErrors: string[] = [];
const toastErrorIds = new Map<string | number, number>();
const listenTogetherHostTrackOperations: string[] = [];
const listenTogetherResyncCalls: string[] = [];
const migratingStorageItems = new Map<string, string>();

let runtimeEngineMode: "howler" | "native" = "howler";
let listenTogetherSnapshot: {
    groupId?: string;
    isHost?: boolean;
} | null = null;
let podcastCacheStatus = {
    cached: true,
    downloading: false,
    downloadProgress: null as number | null,
};
let seekToleranceOverride: boolean | null = null;
let mirrorMachineIntentToPlaybackState = false;
let publishProgressSnapshot: ((timeSec: number) => void) | null = null;
let musicRecoveryResponse: Promise<string | null> | null = null;
let startVibeModeImpl: (
    options?: VibeModeStartOptions,
) => Promise<VibeModeStartResult> = async () => ({
    success: false,
    trackCount: 0,
});
let advanceQueueRequiresCapturedNext = false;
let recoverUnavailableYtMusicTrackImpl: (
    input: Record<string, unknown>,
) => Promise<Record<string, unknown>> = async () => {
    throw new Error("unavailable recovery disabled in harness");
};
const loggerCalls = {
    info: [] as Array<unknown[]>,
    warn: [] as Array<unknown[]>,
    error: [] as Array<unknown[]>,
};

class FakeVisibilityDocument {
    public visibilityState: "hidden" | "visible" = "visible";
    private readonly listeners = new Set<() => void>();

    addEventListener(event: string, listener: () => void): void {
        if (event === "visibilitychange") {
            this.listeners.add(listener);
        }
    }

    removeEventListener(event: string, listener: () => void): void {
        if (event === "visibilitychange") {
            this.listeners.delete(listener);
        }
    }

    dispatchVisibility(state: "hidden" | "visible"): void {
        this.visibilityState = state;
        for (const listener of this.listeners) {
            listener();
        }
    }
}

const installVisibilityDocument = (): FakeVisibilityDocument => {
    const fakeDocument = new FakeVisibilityDocument();
    (globalThis as unknown as { document: FakeVisibilityDocument }).document =
        fakeDocument;
    return fakeDocument;
};

const makeTrack = (id: string, overrides: Partial<Track> = {}): Track => ({
    id,
    title: `Track ${id}`,
    duration: 210,
    // Remote fixtures must not accidentally claim a server-local audio file.
    // A test for enriched local media can still explicitly override filePath.
    filePath:
        overrides.streamSource && overrides.streamSource !== "local"
            ? undefined
            : `${id}.mp3`,
    streamSource: "local",
    ...overrides,
});

const fakeDeviceAudioVault = (
    open: DeviceAudioVault["open"],
): DeviceAudioVault => ({
    inspectAccess: async () => ({
        status: "ready",
        code: null,
        storageKind: "desktop-directory",
        label: "Test music",
        reason: "Ready",
    }),
    requestAccess: async () => ({
        status: "ready",
        code: null,
        storageKind: "desktop-directory",
        label: "Test music",
        reason: "Ready",
    }),
    open,
});

const deferred = <T>(): {
    promise: Promise<T>;
    resolve(value: T): void;
} => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((resolvePromise) => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
};

const managedReadyRecord = (
    ownerId: string,
    key: string,
    track: Track,
    mediaRef: DeviceAudioVaultRef,
): DeviceOfflineDownloadRecord =>
    ({
        key,
        ownerId,
        trackIdentity: `youtube:${track.youtubeVideoId ?? track.id}`,
        quality: "auto",
        virtualUrl: `/__offline/audio/${key}`,
        sourceUrl: `/api/ytmusic/stream-public/${track.youtubeVideoId ?? track.id}`,
        track,
        status: "ready",
        transferMode: "foreground",
        backgroundFetchId: null,
        bytesReceived: 6,
        totalBytes: 6,
        contentType: "audio/mp4",
        persistenceGranted: true,
        attempt: 1,
        createdAt: 1,
        updatedAt: 1,
        errorCode: null,
        errorMessage: null,
        mediaRef,
    }) as DeviceOfflineDownloadRecord;

const resetHarnessState = (): void => {
    publishProgressSnapshot = null;
    clearDeviceOfflineRuntimeState();
    engine.reset();
    hookRuntime.unmount();
    heartbeatInstances.length = 0;

    audioState.currentTrack = makeTrack("track-1");
    audioState.currentAudiobook = null;
    audioState.currentPodcast = null;
    audioState.playbackType = "track";
    audioState.volume = 0.8;
    audioState.isMuted = false;
    audioState.repeatMode = "off";
    audioState.queue = [audioState.currentTrack, makeTrack("track-2")];
    audioState.currentIndex = 0;
    audioState.localTrackPlaybackOccurrence = 0;
    audioState.localTrackStartPosition = null;
    audioState.isShuffle = false;
    audioState.shuffleIndices = [0, 1];
    audioState.vibeMode = false;
    audioState.waveMode = "for-you";

    playbackState.isPlaying = false;
    playbackState.currentTime = 0;
    playbackState.duration = 0;
    playbackState.isBuffering = false;
    playbackState.canSeek = true;

    for (const values of Object.values(playbackCalls)) {
        values.length = 0;
    }
    for (const values of Object.values(audioStateSetterCalls)) {
        values.length = 0;
    }

    controlCalls.pause = 0;
    controlCalls.next = 0;
    controlCalls.nextPodcastEpisode = 0;
    controlCalls.startVibeMode = 0;

    for (const values of Object.values(apiCalls)) {
        values.length = 0;
    }
    preemptChecks.length = 0;
    toastErrors.length = 0;
    toastErrorIds.clear();
    listenTogetherHostTrackOperations.length = 0;
    listenTogetherResyncCalls.length = 0;
    migratingStorageItems.clear();

    runtimeEngineMode = "howler";
    listenTogetherSnapshot = null;
    writePlaybackAdvanceOrigin(null, null);
    setPlaybackAutoRestartSuppressed(false);
    recordExplicitPlaybackResume();
    podcastCacheStatus = {
        cached: true,
        downloading: false,
        downloadProgress: null,
    };
    seekToleranceOverride = null;
    mirrorMachineIntentToPlaybackState = false;
    musicRecoveryResponse = null;
    startVibeModeImpl = async () => ({ success: false, trackCount: 0 });
    advanceQueueRequiresCapturedNext = false;
    recoverUnavailableYtMusicTrackImpl = async () => {
        throw new Error("unavailable recovery disabled in harness");
    };
    loggerCalls.info.length = 0;
    loggerCalls.warn.length = 0;
    loggerCalls.error.length = 0;
    seekSubscribers.clear();
};

const applyValue = <T>(incoming: T | ((previous: T) => T), previous: T): T => {
    if (typeof incoming === "function") {
        return (incoming as (value: T) => T)(previous);
    }
    return incoming;
};

const reactMock = {
    createElement: (..._args: unknown[]) => ({ __mocked: true }),
    createContext: <T>(defaultValue: T) => ({
        __defaultValue: defaultValue,
    }),
    useContext: (context: { __defaultValue: unknown } | null) =>
        context?.__defaultValue ?? {
            prefetchQuery: async () => undefined,
        },
    useRef: <T>(value: T) => hookRuntime.useRef(value),
    useCallback: <T extends (...args: unknown[]) => unknown>(
        fn: T,
        deps?: readonly unknown[],
    ) => hookRuntime.useCallback(fn, deps),
    useEffect: (effect: EffectCallback, deps?: readonly unknown[]) =>
        hookRuntime.useEffect(effect, deps),
    useLayoutEffect: (effect: EffectCallback, deps?: readonly unknown[]) =>
        hookRuntime.useLayoutEffect(effect, deps),
    useState: <T>(initial: T | (() => T)) => [
        typeof initial === "function" ? (initial as () => T)() : initial,
        () => undefined,
    ],
    useMemo: <T>(factory: () => T) => factory(),
    memo: <T>(component: T) => component,
    forwardRef: <T>(render: T) => render,
    Fragment: "mock-fragment",
};

mock.module("react", {
    defaultExport: reactMock,
    namedExports: reactMock,
});

mock.module("react/jsx-runtime", {
    namedExports: {
        Fragment: "mock-fragment",
        jsx: (
            _component: unknown,
            props?: {
                snapshotRef?: { current: number };
                snapshotTrackIdRef?: { current: string | null };
                currentTrackRef?: { current: Track | null };
            },
        ) => {
            const timeRef = props?.snapshotRef;
            const trackRef = props?.snapshotTrackIdRef;
            if (timeRef && trackRef) {
                // The separate snapshot child is mocked out of this hook harness.
                // Allow tests to deliver its context update to the actual refs.
                publishProgressSnapshot = (timeSec) => {
                    timeRef.current = timeSec;
                    trackRef.current =
                        props?.currentTrackRef?.current?.id ?? null;
                };
            }
            return { __mocked: true };
        },
        jsxs: (..._args: unknown[]) => ({ __mocked: true }),
    },
});

mock.module("@/components/player/PlaybackProgressSnapshot", {
    namedExports: {
        PlaybackProgressSnapshot: () => null,
    },
});

mock.module("@/lib/audio-engine", {
    namedExports: {
        createRuntimeAudioEngine: () => engine,
    },
});

mock.module("@/lib/auth-offline-session", {
    namedExports: { readCachedAuthUser: () => ({ id: "player-test-user" }) },
});

mock.module("@/lib/audio-state-context", {
    namedExports: {
        useAudioState: () => ({
            currentTrack: audioState.currentTrack,
            currentAudiobook: audioState.currentAudiobook,
            currentPodcast: audioState.currentPodcast,
            playbackType: audioState.playbackType,
            volume: audioState.volume,
            isMuted: audioState.isMuted,
            repeatMode: audioState.repeatMode,
            recommendationFeedback: audioState.recommendationFeedback,
            setCurrentAudiobook: (
                value:
                    | Audiobook
                    | null
                    | ((previous: Audiobook | null) => Audiobook | null),
            ) => {
                audioState.currentAudiobook = applyValue(
                    value,
                    audioState.currentAudiobook,
                );
                audioStateSetterCalls.setCurrentAudiobook.push(
                    audioState.currentAudiobook,
                );
            },
            setCurrentTrack: (
                value:
                    | Track
                    | null
                    | ((previous: Track | null) => Track | null),
            ) => {
                audioState.currentTrack = applyValue(
                    value,
                    audioState.currentTrack,
                );
                audioStateSetterCalls.setCurrentTrack.push(
                    audioState.currentTrack,
                );
            },
            setCurrentPodcast: (
                value:
                    | Podcast
                    | null
                    | ((previous: Podcast | null) => Podcast | null),
            ) => {
                audioState.currentPodcast = applyValue(
                    value,
                    audioState.currentPodcast,
                );
                audioStateSetterCalls.setCurrentPodcast.push(
                    audioState.currentPodcast,
                );
            },
            setPlaybackType: (
                value:
                    | PlaybackType
                    | ((previous: PlaybackType) => PlaybackType),
            ) => {
                audioState.playbackType = applyValue(
                    value,
                    audioState.playbackType,
                );
                audioStateSetterCalls.setPlaybackType.push(
                    audioState.playbackType,
                );
            },
            setQueue: (value: Track[] | ((previous: Track[]) => Track[])) => {
                audioState.queue = applyValue(value, audioState.queue);
                audioStateSetterCalls.setQueue.push(audioState.queue);
            },
            queue: audioState.queue,
            currentIndex: audioState.currentIndex,
            localTrackPlaybackOccurrence:
                audioState.localTrackPlaybackOccurrence,
            localTrackStartPosition: audioState.localTrackStartPosition,
            isShuffle: audioState.isShuffle,
            shuffleIndices: audioState.shuffleIndices,
            vibeMode: audioState.vibeMode,
            waveMode: audioState.waveMode,
        }),
    },
});

mock.module("@/lib/audio-playback-context", {
    namedExports: {
        usePlaybackStatus: () => ({
            isPlaying: playbackState.isPlaying,
            setCurrentTime: (value: number) => {
                playbackState.currentTime = value;
                playbackCalls.setCurrentTime.push(value);
            },
            setCurrentTimeFromEngine: (value: number) => {
                playbackState.currentTime = value;
                playbackCalls.setCurrentTimeFromEngine.push(value);
            },
            setDuration: (value: number) => {
                playbackState.duration = value;
                playbackCalls.setDuration.push(value);
            },
            setIsPlaying: (value: boolean) => {
                playbackState.isPlaying = value;
                playbackCalls.setIsPlaying.push(value);
            },
            isBuffering: playbackState.isBuffering,
            setIsBuffering: (value: boolean) => {
                playbackState.isBuffering = value;
                playbackCalls.setIsBuffering.push(value);
            },
            setTargetSeekPosition: (value: number | null) => {
                playbackCalls.setTargetSeekPosition.push(value);
            },
            canSeek: playbackState.canSeek,
            setCanSeek: (value: boolean) => {
                playbackState.canSeek = value;
                playbackCalls.setCanSeek.push(value);
            },
            setDownloadProgress: (value: number | null) => {
                playbackCalls.setDownloadProgress.push(value);
            },
            setStreamProfile: (value: unknown) => {
                playbackCalls.setStreamProfile.push(value);
            },
        }),
        usePlaybackProgress: () => ({
            currentTime: playbackState.currentTime,
        }),
    },
});

mock.module("@/lib/audio-controls-context", {
    namedExports: {
        useAudioControls: () => {
            const queueLengthAtRender = audioState.queue.length;
            return {
                pause: () => {
                    controlCalls.pause += 1;
                },
                next: () => {
                    controlCalls.next += 1;
                },
                advanceQueue: () => {
                    if (
                        !advanceQueueRequiresCapturedNext ||
                        queueLengthAtRender > 1
                    ) {
                        controlCalls.next += 1;
                    }
                },
                nextPodcastEpisode: () => {
                    controlCalls.nextPodcastEpisode += 1;
                },
                startVibeMode: async (options?: VibeModeStartOptions) => {
                    controlCalls.startVibeMode += 1;
                    return startVibeModeImpl(options);
                },
            };
        },
    },
});

mock.module("@/lib/audio-load-preemption", {
    namedExports: {
        shouldAllowInitialPersistedTrackResume: (input: {
            isInitialTrackLoad: boolean;
            listenTogetherActiveOrPending: boolean;
        }) => input.isInitialTrackLoad && !input.listenTogetherActiveOrPending,
        shouldPreemptInFlightAudioLoad: (input: {
            currentMediaId: string | null;
            previousMediaId: string | null;
            isLoading: boolean;
        }) => {
            preemptChecks.push(input);
            return Boolean(
                input.isLoading &&
                input.currentMediaId &&
                input.previousMediaId &&
                input.currentMediaId !== input.previousMediaId,
            );
        },
    },
});

mock.module("@/lib/api", {
    namedExports: {
        api: {
            getMusicSourceStreamUrl: (provider: string, id: string) =>
                `/api/music-sources/recordings/${provider}/${id}/stream`,
            preloadMusicSource: (
                recording: { id: string },
                signal: AbortSignal,
            ) => {
                apiCalls.preloadMusicSource.push({ recording, signal });
                // Leave the speculative request pending until the hook gives up its interest.
                return new Promise<void>((resolve) => {
                    if (signal.aborted) resolve();
                    else
                        signal.addEventListener("abort", () => resolve(), {
                            once: true,
                        });
                });
            },
            resolveMusicSourcePlayback: async (recording: { id: string }) => {
                apiCalls.resolveMusicSourcePlayback.push(recording.id);
                return `/api/music-sources/leases/${"c".repeat(48)}/stream`;
            },
            resolveMusicSourceForRecovery: async (recording: unknown) => {
                apiCalls.resolveMusicSourceForRecovery.push(recording);
                if (musicRecoveryResponse) return musicRecoveryResponse;
                return `/api/music-sources/leases/${"a".repeat(48)}/stream`;
            },
            getStreamUrl: (trackId: string) => {
                apiCalls.getStreamUrl.push(trackId);
                return `https://stream.test/direct/${trackId}`;
            },
            getTidalStreamUrl: (trackId: number) =>
                `https://stream.test/tidal/${trackId}`,
            getYtMusicStreamUrl: (videoId: string) =>
                `https://stream.test/yt/${videoId}`,
            reconcileYtMusicTailWarmup: async (
                input: Record<string, unknown>,
            ) => {
                apiCalls.reconcileYtMusicTailWarmup.push(input);
                return {
                    ownerId: input.ownerId,
                    generation: input.generation,
                    accepted: true,
                    items: [],
                };
            },
            recoverUnavailableYtMusicTrack: async (
                input: Record<string, unknown>,
            ) => {
                apiCalls.recoverUnavailableYtMusicTrack.push(input);
                return recoverUnavailableYtMusicTrackImpl(input);
            },
            getAudiobookStreamUrl: (bookId: string) =>
                `https://stream.test/audiobook/${bookId}`,
            getPodcastEpisodeStreamUrl: (
                podcastId: string,
                episodeId: string,
            ) => `https://stream.test/podcast/${podcastId}/${episodeId}`,
            getPodcastEpisodeCacheStatus: async (
                podcastId: string,
                episodeId: string,
            ) => {
                apiCalls.getPodcastEpisodeCacheStatus.push({
                    podcastId,
                    episodeId,
                });
                return {
                    cached: podcastCacheStatus.cached,
                    downloading: podcastCacheStatus.downloading,
                    downloadProgress: podcastCacheStatus.downloadProgress,
                };
            },
            updateAudiobookProgress: async () => undefined,
            updatePodcastProgress: async (
                podcastId: string,
                episodeId: string,
                positionSec: number,
                durationSec: number,
                isFinished: boolean,
            ) => {
                apiCalls.updatePodcastProgress.push({
                    podcastId,
                    episodeId,
                    positionSec,
                    durationSec,
                    isFinished,
                });
            },
            reportPlaybackClientMetric: async (
                payload: Record<string, unknown>,
            ) => {
                apiCalls.reportPlaybackClientMetric.push(payload);
            },
            logPlay: async (
                trackRef: Record<string, unknown>,
                context: Record<string, unknown>,
            ) => {
                apiCalls.logPlay.push({ trackRef, context });
                return { id: `play-${apiCalls.logPlay.length}` };
            },
            updatePlayEngagement: async (
                playId: string,
                input: Record<string, unknown>,
            ) => {
                apiCalls.updatePlayEngagement.push({ playId, input });
                return { success: true as const };
            },
            getYtMusicStatus: async () => ({
                enabled: false,
                available: false,
                authenticated: false,
            }),
        },
    },
});

mock.module("@/lib/audio-engine/engineMode", {
    namedExports: {
        resolveStreamingEngineMode: () => runtimeEngineMode,
    },
});

mock.module("@/lib/audio-engine/recoveryPolicy", {
    namedExports: {
        resolveLocalAuthoritativeRecovery: (
            local: { positionSec: number; shouldPlay: boolean },
            server?: { resumeAtSec?: number },
        ) => ({
            resumeAtSec: Math.max(
                0,
                local.positionSec > 0
                    ? local.positionSec
                    : Number.isFinite(server?.resumeAtSec)
                      ? (server?.resumeAtSec ?? 0)
                      : 0,
            ),
            shouldPlay: local.shouldPlay,
            authority: "local",
        }),
    },
});

mock.module("@/lib/audio-engine/playbackRecoveryPolicy", {
    namedExports: {
        ...realPlaybackRecoveryPolicy,
        isSeekWithinTolerance: (
            actual: number,
            target: number,
            toleranceSec?: number,
        ) =>
            seekToleranceOverride ??
            realPlaybackRecoveryPolicy.isSeekWithinTolerance(
                actual,
                target,
                toleranceSec,
            ),
    },
});

mock.module("@/lib/audio-seek-emitter", {
    namedExports: {
        audioSeekEmitter: {
            subscribe: (handler: (time: number) => void | Promise<void>) => {
                seekSubscribers.add(handler);
                return () => {
                    seekSubscribers.delete(handler);
                };
            },
        },
    },
});

mock.module("@/lib/query-events", {
    namedExports: {
        dispatchQueryEvent: () => undefined,
    },
});

const membershipSubscribers = new Set<() => void>();
mock.module("@/lib/listen-together-session", {
    namedExports: {
        subscribeListenTogetherMembership: (listener: () => void) => {
            membershipSubscribers.add(listener);
            return () => {
                membershipSubscribers.delete(listener);
            };
        },
        enqueueLatestListenTogetherHostTrackOperation: async (operation: {
            action: string;
        }) => {
            listenTogetherHostTrackOperations.push(operation.action);
        },
        getListenTogetherSessionSnapshot: () => listenTogetherSnapshot,
        isListenTogetherActiveOrPending: () =>
            Boolean(listenTogetherSnapshot?.groupId),
        resolveListenTogetherFollowerGroupId: (
            snapshot: { groupId?: string; isHost?: boolean } | null,
        ) =>
            snapshot?.groupId && snapshot.isHost !== true
                ? snapshot.groupId
                : null,
        requestListenTogetherGroupResync: async (groupId?: string) => {
            if (typeof groupId === "string" && groupId.length > 0) {
                listenTogetherResyncCalls.push(groupId);
            }
        },
    },
});

mock.module("@/lib/storage-migration", {
    namedExports: {
        createMigratingStorageKey: (key: string) => key,
        PODCAST_DEBUG_STORAGE_KEY: "podcast_debug",
        readMigratingStorageItem: (key: string) =>
            migratingStorageItems.get(key) ?? null,
    },
});

const playbackMachine = { state: "IDLE" as string };
const heartbeatInstances: MockHeartbeatMonitor[] = [];

const transitionPlaybackMachine = (next: string): boolean => {
    playbackMachine.state = next;
    if (mirrorMachineIntentToPlaybackState && next === "READY") {
        playbackState.isPlaying = false;
        playbackCalls.setIsPlaying.push(false);
    }
    if (mirrorMachineIntentToPlaybackState && next === "PLAYING") {
        playbackState.isPlaying = true;
        playbackCalls.setIsPlaying.push(true);
    }
    return true;
};

class MockHeartbeatMonitor {
    public monitoring = false;
    public stalled = false;
    private options: Record<string, unknown>;
    private readonly callbacks: Record<string, () => void>;
    private bufferTimeout: NodeJS.Timeout | null = null;

    constructor(
        callbacks: Record<string, () => void>,
        options: Record<string, unknown> = {},
    ) {
        this.callbacks = callbacks;
        this.options = options;
        heartbeatInstances.push(this);
    }

    start(): void {
        this.monitoring = true;
    }

    stop(): void {
        this.monitoring = false;
    }

    startBufferTimeout(): void {
        this.clearBufferTimeout();
        const timeoutMs =
            typeof this.options.bufferTimeout === "number"
                ? this.options.bufferTimeout
                : 1000;
        this.bufferTimeout = setTimeout(() => {
            this.callbacks.onBufferTimeout?.();
        }, timeoutMs);
    }

    clearBufferTimeout(): void {
        if (this.bufferTimeout) {
            clearTimeout(this.bufferTimeout);
            this.bufferTimeout = null;
        }
    }

    updateConfig(next: Record<string, unknown>): void {
        this.options = { ...this.options, ...next };
    }

    notifyProgress(_time: number): void {}

    triggerStall(): void {
        this.callbacks.onStall?.();
    }

    triggerUnexpectedStop(): void {
        this.callbacks.onUnexpectedStop?.();
    }

    triggerBufferTimeout(): void {
        this.callbacks.onBufferTimeout?.();
    }

    destroy(): void {
        this.clearBufferTimeout();
        this.monitoring = false;
    }
}

mock.module("@/lib/audio", {
    namedExports: {
        playbackStateMachine: {
            transition: transitionPlaybackMachine,
            forceTransition: transitionPlaybackMachine,
            getState: () => playbackMachine.state,
            get isPlaying() {
                return playbackMachine.state === "PLAYING";
            },
            get isBuffering() {
                return playbackMachine.state === "BUFFERING";
            },
        },
        HeartbeatMonitor: MockHeartbeatMonitor,
    },
});

mock.module("@tanstack/react-query", {
    namedExports: {
        useQueryClient: () => ({
            prefetchQuery: async () => undefined,
        }),
    },
});

mock.module("@/hooks/useLyrics", {
    namedExports: {
        fetchLyrics: async () => null,
        lyricsQueryKeys: {
            lyrics: (trackId: string) => ["lyrics", trackId],
        },
    },
});

mock.module("@/lib/lyrics-cache-policy", {
    namedExports: {
        LYRICS_QUERY_STALE_TIME: 60_000,
    },
});

const notificationMock = {
    toast: {
        error: (message: string, options?: { id?: string | number }) => {
            const existing =
                options?.id === undefined
                    ? undefined
                    : toastErrorIds.get(options.id);
            if (existing !== undefined) toastErrors[existing] = message;
            else {
                if (options?.id !== undefined)
                    toastErrorIds.set(options.id, toastErrors.length);
                toastErrors.push(message);
            }
        },
    },
};
// Sonner exports separate ESM/CommonJS entrypoints. tsx-loaded handlers use
// the latter; both must hit the same observable notification boundary.
mock.module("sonner", { namedExports: notificationMock });
mock.method(
    createRequire(import.meta.url)("sonner").toast,
    "error",
    notificationMock.toast.error,
);

mock.module("@/lib/logger", {
    namedExports: {
        frontendLogger: (() => {
            const logger = {
                info: (...args: unknown[]) => {
                    loggerCalls.info.push(args);
                },
                warn: (...args: unknown[]) => {
                    loggerCalls.warn.push(args);
                },
                error: (...args: unknown[]) => {
                    loggerCalls.error.push(args);
                },
                child: () => logger,
            };
            return logger;
        })(),
    },
});

let orchestratorComponent: (() => null) | null = null;

before(async () => {
    const orchestratorModule =
        await import("../../components/player/AudioPlaybackOrchestrator");
    orchestratorComponent =
        orchestratorModule.AudioPlaybackOrchestrator as unknown as () => null;
});

beforeEach(() => {
    resetHarnessState();
    apiCalls.preloadMusicSource.length = 0;
    apiCalls.resolveMusicSourcePlayback.length = 0;
    excludedPreloadIds.clear();
    audioState.recommendationFeedback.revision = 0;
    audioState.recommendationFeedback.readyFor = undefined;
    audioState.recommendationFeedback.prepareTrack = undefined;
    playbackMachine.state = "IDLE";
    clearPlaybackHeartbeat();
});

afterEach(() => {
    hookRuntime.unmount();
    advanceAuthRuntimeGeneration();
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
    try {
        mock.timers.reset();
    } catch {
        // No timer mocks were active in this test.
    }
});

const renderOrchestrator = (): void => {
    assert.ok(orchestratorComponent, "orchestrator should be imported");
    hookRuntime.render(orchestratorComponent as () => null);
};

test("group membership immediately disables solo continuity and repeat without a React rerender", () => {
    const continuity = mock.method(engine, "setContinuousEnabled");
    const repeat = mock.method(engine, "setRepeatCurrent");
    try {
        audioState.playbackType = "track";
        audioState.repeatMode = "one";
        renderOrchestrator();
        assert.equal(continuity.mock.calls.at(-1)?.arguments[0], true);
        assert.equal(repeat.mock.calls.at(-1)?.arguments[0], true);
        listenTogetherSnapshot = { groupId: "joined", isHost: false };
        for (const listener of membershipSubscribers) listener();
        assert.equal(continuity.mock.calls.at(-1)?.arguments[0], false);
        assert.equal(repeat.mock.calls.at(-1)?.arguments[0], false);
    } finally {
        continuity.mock.restore();
        repeat.mock.restore();
    }
});

const rerenderOrchestrator = (): void => {
    assert.ok(orchestratorComponent, "orchestrator should be imported");
    hookRuntime.render(orchestratorComponent as () => null);
};

const flushAsync = async (ticks = 6): Promise<void> => {
    for (let index = 0; index < ticks; index += 1) {
        await Promise.resolve();
    }
};

const enableWindowMetrics = (
    runtimeConfig: Record<string, unknown> = {},
): void => {
    const sessionValues = new Map<string, string>();
    (globalThis as unknown as { window?: Record<string, unknown> }).window = {
        __SOUNDSPAN_RUNTIME_CONFIG__: runtimeConfig,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        sessionStorage: {
            getItem: (key: string) => sessionValues.get(key) ?? null,
            setItem: (key: string, value: string) => {
                sessionValues.set(key, value);
            },
        },
    };
};

const getServerSignalEvents = (
    eventName: string,
): Array<Record<string, unknown>> => {
    return apiCalls.reportPlaybackClientMetric.filter(
        (payload) => payload.event === eventName,
    );
};

const requireSignalSessionId = (
    fields: Record<string, unknown> | undefined,
): string => {
    const sessionId = fields?.sessionId;
    if (typeof sessionId !== "string") {
        assert.fail("playback signal must include a string sessionId");
    }
    assert.ok(sessionId.length > 0);
    return sessionId;
};

const emitFatalLoadError = async (): Promise<void> => {
    engine.emit("loaderror", {
        error: new Error("fatal decode failure"),
        code: "MEDIA_ERR_DECODE",
        recoverable: false,
    });
    await flushAsync(10);
};

const failPlayingTrack = async (): Promise<void> => {
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    await emitFatalLoadError();
    mock.timers.tick(1_201);
    await flushAsync();
};

const selectTrack = (tracks: Track[], index: number): void => {
    audioState.currentTrack = tracks[index];
    audioState.currentIndex = index;
    rerenderOrchestrator();
};

const applyListenTogetherResume = async (
    tracks: Track[],
    index: number,
): Promise<void> => {
    markRemoteTrackChange(
        audioState.currentTrack?.id ?? null,
        tracks[index]?.id ?? null,
    );
    selectTrack(tracks, index);
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    playbackState.isPlaying = true;
    rerenderOrchestrator();
    await flushAsync();
};

const applyManualListenTogetherSelection = async (
    tracks: Track[],
    index: number,
): Promise<void> => {
    writePlaybackAdvanceOrigin("manual", audioState.currentTrack?.id ?? null);
    await applyListenTogetherResume(tracks, index);
};

const extractedHookNames = [
    "usePlaybackOrchestratorRefs",
    "useApplyCurrentOutputState",
    "usePlaybackRecoveryHelpers",
    "useTrackRecovery",
    "useYtMusicAuth",
    "useAutoMatchVibe",
    "usePlaybackStateSync",
    "useQueueRecoveryEffects",
    "usePlaybackWatchdogs",
    "usePlaybackMetadataSync",
    "useProgressSaveCallbacks",
    "useAudioEngineBindings",
    "useForegroundRecovery",
    "useNextTrackPreload",
    "usePlaybackControlSync",
    "usePodcastSeeking",
    "useProgressPersistence",
    "usePlaybackUnmountCleanup",
] as const;

for (const hookName of extractedHookNames) {
    test(`mounts and cleans the extracted ${hookName} hook`, () => {
        renderOrchestrator();
        assert.doesNotThrow(() => hookRuntime.unmount());
    });
}

test("live engine load, play, and progress refresh service-worker playback liveness", () => {
    audioState.currentTrack = makeTrack("heartbeat-track");
    audioState.playbackType = "track";
    renderOrchestrator();

    assert.equal(hasFreshPlaybackHeartbeat(), true);

    engine.playing = true;
    engine.emit("play");
    assert.equal(hasFreshPlaybackHeartbeat(), true);

    clearPlaybackHeartbeat();
    engine.currentTime = 1;
    engine.emit("timeupdate", { timeSec: 1 });
    assert.equal(hasFreshPlaybackHeartbeat(), true);
});

test("StrictMode effect replay replaces the disposed tail-warmup owner", async () => {
    renderOrchestrator();
    await flushAsync();
    const initialOwner = apiCalls.reconcileYtMusicTailWarmup.at(-1)?.ownerId;
    assert.equal(typeof initialOwner, "string");

    hookRuntime.replayMountEffects();
    await flushAsync();

    const owners = new Set(
        apiCalls.reconcileYtMusicTailWarmup.map((call) => call.ownerId),
    );
    assert.equal(owners.has(initialOwner), true);
    assert.equal(owners.size, 2);
});

test("recoverable autoplay rejection preserves the track without scheduling a skip", async () => {
    mock.timers.enable();
    playbackState.isPlaying = true;
    const currentTrack = makeTrack("autoplay-blocked");
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, makeTrack("autoplay-next")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    await flushAsync();

    engine.playing = false;
    engine.emit("playerror", {
        error: new DOMException("Play requires a gesture", "NotAllowedError"),
        code: "NotAllowedError",
        recoverable: true,
    });
    await flushAsync(10);

    assert.equal(audioState.currentTrack?.id, "autoplay-blocked");
    assert.equal(playbackState.isPlaying, false);
    assert.equal(playbackState.isBuffering, true);
    assert.notEqual(playbackMachine.state, "ERROR");

    mock.timers.tick(1_201);
    await flushAsync();
    assert.equal(controlCalls.next, 0);

    engine.playing = true;
    engine.emit("play");
    await flushAsync();
    assert.equal(playbackMachine.state, "PLAYING");
    assert.equal(playbackState.isPlaying, true);
});

test("unavailable YouTube Music playback swaps in the validated alternate without skipping", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    const failedTrack = makeTrack("yt:z0NfI2NeDHI", {
        title: "Radio (Official Video)",
        streamSource: "youtube",
        youtubeVideoId: "z0NfI2NeDHI",
        artist: { name: "Rammstein" },
        album: { title: "Rammstein" },
        playlistItemId: "playlist-item-1",
        trackYtMusicId: "yt-row-original",
        provider: {
            source: "youtube",
            providerTrackId: "z0NfI2NeDHI",
            youtubeVideoId: "z0NfI2NeDHI",
        },
    });
    const repeatedOccurrence = {
        ...failedTrack,
        playlistItemId: "playlist-item-2",
    };
    audioState.currentTrack = failedTrack;
    audioState.queue = [
        failedTrack,
        repeatedOccurrence,
        makeTrack("next-after-unavailable"),
    ];
    recoverUnavailableYtMusicTrackImpl = async () => ({
        status: "replaced",
        originalVideoId: "z0NfI2NeDHI",
        replacement: {
            videoId: "alternate02",
            title: "Radio",
            duration: 274,
            trackYtMusicId: "yt-row-alternate",
        },
        persisted: true,
    });

    renderOrchestrator();
    await flushAsync();
    await emitFatalLoadError();

    assert.equal(apiCalls.recoverUnavailableYtMusicTrack.length, 1);
    assert.deepEqual(
        apiCalls.recoverUnavailableYtMusicTrack[0]?.excludedVideoIds,
        ["z0NfI2NeDHI"],
    );
    assert.equal(audioState.currentTrack?.youtubeVideoId, "alternate02");
    assert.equal(audioState.currentTrack?.trackYtMusicId, "yt-row-alternate");
    assert.equal(audioState.queue[0]?.youtubeVideoId, "alternate02");
    assert.equal(audioState.queue[1]?.youtubeVideoId, "z0NfI2NeDHI");
    assert.equal(audioState.queue[1]?.trackYtMusicId, "yt-row-original");
    assert.equal(controlCalls.next, 0);

    rerenderOrchestrator();
    await flushAsync();
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "https://stream.test/yt/alternate02",
    );

    t.mock.timers.tick(1_201);
    await flushAsync();
    assert.equal(controlCalls.next, 0);
});

test("unavailable YouTube Music playback keeps the existing skip when no alternate exists", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    const failedTrack = makeTrack("yt:z0NfI2NeDHI", {
        title: "Radio (Official Video)",
        streamSource: "youtube",
        youtubeVideoId: "z0NfI2NeDHI",
        artist: { name: "Rammstein" },
        album: { title: "Rammstein" },
    });
    audioState.currentTrack = failedTrack;
    audioState.queue = [failedTrack, makeTrack("next-after-no-candidate")];
    recoverUnavailableYtMusicTrackImpl = async () => ({
        status: "no_candidate",
        originalVideoId: "z0NfI2NeDHI",
        replacement: null,
        persisted: false,
    });

    renderOrchestrator();
    await flushAsync();
    await emitFatalLoadError();
    assert.equal(controlCalls.next, 0);

    t.mock.timers.tick(1_201);
    await flushAsync();
    assert.equal(controlCalls.next, 1);
});

test("distinct provider tracks confirmed unavailable continue past the system breaker threshold", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    const unavailableTracks = [
        makeTrack("yt:unavail0001", {
            streamSource: "youtube",
            youtubeVideoId: "unavail0001",
            artist: { name: "Unavailable Artist 1" },
        }),
        makeTrack("yt:unavail0002", {
            streamSource: "youtube",
            youtubeVideoId: "unavail0002",
            artist: { name: "Unavailable Artist 2" },
        }),
        makeTrack("yt:unavail0003", {
            streamSource: "youtube",
            youtubeVideoId: "unavail0003",
            artist: { name: "Unavailable Artist 3" },
        }),
    ];
    audioState.currentTrack = unavailableTracks[0];
    audioState.queue = [
        ...unavailableTracks,
        makeTrack("playable-after-unavailable"),
    ];
    recoverUnavailableYtMusicTrackImpl = async (input) => ({
        status: "no_candidate",
        originalVideoId: input.originalVideoId,
        replacement: null,
        persisted: false,
    });

    renderOrchestrator();
    await flushAsync();

    for (let index = 0; index < unavailableTracks.length; index += 1) {
        await emitFatalLoadError();
        t.mock.timers.tick(1_201);
        await flushAsync();
        assert.equal(controlCalls.next, index + 1);

        if (index < unavailableTracks.length - 1) {
            selectTrack(unavailableTracks, index + 1);
            await flushAsync();
        }
    }

    assert.equal(isPlaybackAutoRestartSuppressed(), false);
    assert.doesNotMatch(toastErrors.join(" "), /multiple tracks failed/i);
});

test("a repeated confirmed-unavailable provider item stops a queue recovery cycle", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    const firstUnavailable = makeTrack("yt:repeat00001", {
        streamSource: "youtube",
        youtubeVideoId: "repeat00001",
        artist: { name: "Unavailable Artist 1" },
    });
    const secondUnavailable = makeTrack("yt:repeat00002", {
        streamSource: "youtube",
        youtubeVideoId: "repeat00002",
        artist: { name: "Unavailable Artist 2" },
    });
    const tracks = [
        firstUnavailable,
        secondUnavailable,
        { ...firstUnavailable },
        makeTrack("must-not-loop-forever"),
    ];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;
    recoverUnavailableYtMusicTrackImpl = async (input) => ({
        status: "no_candidate",
        originalVideoId: input.originalVideoId,
        replacement: null,
        persisted: false,
    });

    renderOrchestrator();
    await flushAsync();

    for (const index of [0, 1]) {
        await emitFatalLoadError();
        t.mock.timers.tick(1_201);
        await flushAsync();
        assert.equal(controlCalls.next, index + 1);
        selectTrack(tracks, index + 1);
        await flushAsync();
    }

    await emitFatalLoadError();
    t.mock.timers.tick(1_201);
    await flushAsync();

    assert.equal(controlCalls.next, 2);
    assert.equal(isPlaybackAutoRestartSuppressed(), true);
});

test("preparing a verified legacy copy keeps its media identity without shadowing the active network source", async () => {
    const track = makeTrack("downloaded-track", {
        streamSource: "youtube",
        youtubeVideoId: "downloaded-video",
    });
    const record = {
        key: "downloaded-key",
        ownerId: "user-1",
        trackIdentity: "youtube:downloaded-video",
        quality: "auto",
        virtualUrl: "/__offline/audio/downloaded-key",
        sourceUrl: "/api/ytmusic/stream-public/downloaded-video",
        track,
        status: "ready",
        transferMode: "foreground",
        backgroundFetchId: null,
        bytesReceived: 6,
        totalBytes: 6,
        contentType: "audio/mp4",
        persistenceGranted: true,
        attempt: 1,
        createdAt: 1,
        updatedAt: 1,
        errorCode: null,
        errorMessage: null,
    } as DeviceOfflineDownloadRecord;
    setDeviceOfflineRuntimeState("user-1", [record]);
    audioState.currentTrack = track;
    audioState.queue = [track];

    renderOrchestrator();
    await flushAsync();
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "https://stream.test/yt/downloaded-video",
    );

    assert.equal(
        prepareDeviceOfflinePlaybackSource(
            "user-1",
            record,
            "blob:https://soundspan.test/downloaded-key",
            () => undefined,
        ),
        true,
    );
    audioState.currentTrack = { ...track };
    audioState.queue = [audioState.currentTrack];
    rerenderOrchestrator();
    await flushAsync();

    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "https://stream.test/yt/downloaded-video",
    );
    assert.equal(engine.loadCalls.length, 1);
});

for (const initialState of ["empty", "paused"] as const) {
    test(`a manual YouTube selection from ${initialState} starts in 300ms`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const tracks = ["idle-current", "idle-selection"].map((id) =>
            makeTrack(id, { streamSource: "youtube", youtubeVideoId: id }),
        );
        audioState.currentTrack = initialState === "paused" ? tracks[0] : null;
        audioState.queue = tracks;
        playbackState.isPlaying = false;
        renderOrchestrator();
        await flushAsync();
        if (initialState === "paused")
            engine.emit("load", { durationSec: 210 });
        engine.playing = false;
        engine.actualCurrentTime = 0;
        const before = engine.loadCalls.length;

        writePlaybackAdvanceOrigin(
            "manual",
            audioState.currentTrack?.id ?? null,
        );
        selectTrack(tracks, 1);
        await flushAsync();
        t.mock.timers.tick(299);
        await flushAsync();
        assert.equal(engine.loadCalls.length, before);
        t.mock.timers.tick(1);
        await flushAsync();
        assert.equal(engine.loadCalls.length, before + 1);
        assert.equal(
            engine.loadCalls.at(-1)?.args[0],
            "https://stream.test/yt/idle-selection",
        );
    });
}

test("a burst from idle cancels the fast first selection and keeps the long gate", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const tracks = ["idle-first", "idle-last"].map((id) =>
        makeTrack(id, { streamSource: "youtube", youtubeVideoId: id }),
    );
    audioState.currentTrack = null;
    audioState.queue = tracks;
    renderOrchestrator();
    await flushAsync();
    writePlaybackAdvanceOrigin("manual", null);
    selectTrack(tracks, 0);
    await flushAsync();
    t.mock.timers.tick(250);
    writePlaybackAdvanceOrigin("manual", tracks[0].id);
    selectTrack(tracks, 1);
    await flushAsync();
    t.mock.timers.tick(1_249);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 0);
    t.mock.timers.tick(1);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);
    assert.equal(
        engine.loadCalls[0].args[0],
        "https://stream.test/yt/idle-last",
    );
});

for (const action of ["pause", "clear", "unmount"] as const) {
    test(`the first manual YouTube selection respects ${action} before loading`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const track = makeTrack("idle-cancel", {
            streamSource: "youtube",
            youtubeVideoId: "idle-cancel",
        });
        audioState.currentTrack = null;
        audioState.queue = [track];
        playbackState.isPlaying = true;
        renderOrchestrator();
        await flushAsync();
        writePlaybackAdvanceOrigin("manual", null);
        selectTrack([track], 0);
        await flushAsync();
        t.mock.timers.tick(100);
        if (action === "unmount") {
            hookRuntime.unmount();
        } else {
            if (action === "clear") audioState.currentTrack = null;
            playbackState.isPlaying = false;
            rerenderOrchestrator();
        }
        await flushAsync();
        t.mock.timers.tick(1_500);
        await flushAsync();
        assert.equal(engine.loadCalls.length, action === "pause" ? 1 : 0);
        if (action === "pause")
            assert.equal(engine.loadCalls[0].args[1], false);
    });
}

for (const playedSeconds of [0.49, 0.5, 0.75, 30]) {
    const expectedDelay = playedSeconds >= 0.5 ? 300 : 1250;
    test(`an unprepared manual YouTube selection after ${playedSeconds}s of playback starts in ${expectedDelay}ms`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const tracks = ["stable-current", "cold-selection"].map((id) =>
            makeTrack(id, { streamSource: "youtube", youtubeVideoId: id }),
        );
        audioState.currentTrack = tracks[0];
        audioState.queue = tracks;
        playbackState.isPlaying = true;
        renderOrchestrator();
        await flushAsync();
        engine.emit("load", { durationSec: 210 });
        engine.playing = true;
        engine.actualCurrentTime = playedSeconds;

        writePlaybackReplacementIntent(tracks[0].id);
        selectTrack(tracks, 1);
        await flushAsync();
        assert.equal(engine.loadCalls.length, 1);
        t.mock.timers.tick(expectedDelay - 1);
        await flushAsync();
        assert.equal(engine.loadCalls.length, 1);
        t.mock.timers.tick(1);
        await flushAsync();
        assert.equal(engine.loadCalls.length, 2);
        assert.equal(
            engine.loadCalls.at(-1)?.args[0],
            "https://stream.test/yt/cold-selection",
        );
        t.mock.timers.tick(1_250);
        await flushAsync();
        assert.equal(
            engine.loadCalls.length,
            2,
            "no second load from an old timer",
        );
    });
}

test("a burst after stable playback cancels the fast selection and coalesces the rest", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const tracks = ["burst-current", "burst-first", "burst-last"].map((id) =>
        makeTrack(id, { streamSource: "youtube", youtubeVideoId: id }),
    );
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.actualCurrentTime = 30;
    writePlaybackReplacementIntent(tracks[0].id);
    selectTrack(tracks, 1);
    await flushAsync();
    t.mock.timers.tick(250);
    writePlaybackReplacementIntent(tracks[1].id);
    selectTrack(tracks, 2);
    await flushAsync();
    t.mock.timers.tick(1_249);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);
    t.mock.timers.tick(1);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 2);
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "https://stream.test/yt/burst-last",
    );
});

for (const action of ["pause", "clear", "unmount"] as const) {
    test(`a stable manual YouTube selection respects ${action} during its short timer`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const tracks = ["cancel-stable", "cancel-next"].map((id) =>
            makeTrack(id, { streamSource: "youtube", youtubeVideoId: id }),
        );
        audioState.currentTrack = tracks[0];
        audioState.queue = tracks;
        playbackState.isPlaying = true;
        renderOrchestrator();
        await flushAsync();
        engine.emit("load", { durationSec: 210 });
        engine.playing = true;
        engine.actualCurrentTime = 30;
        writePlaybackReplacementIntent(tracks[0].id);
        selectTrack(tracks, 1);
        await flushAsync();
        t.mock.timers.tick(100);
        if (action === "unmount") {
            hookRuntime.unmount();
        } else {
            if (action === "clear") audioState.currentTrack = null;
            playbackState.isPlaying = false;
            rerenderOrchestrator();
        }
        await flushAsync();
        t.mock.timers.tick(1_500);
        await flushAsync();
        assert.equal(engine.loadCalls.length, action === "pause" ? 2 : 1);
        if (action === "pause") {
            assert.equal(engine.loadCalls.at(-1)?.args[1], false);
        }
    });
}

test("rapid manual YouTube selections start only the latest remote stream", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const tracks = Array.from({ length: 6 }, (_, index) =>
        makeTrack(`rapid-youtube-${index + 1}`, {
            streamSource: "youtube",
            youtubeVideoId: `rapidvideo0${index + 1}`,
        }),
    );
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);
    assert.equal(
        engine.preloadCalls.length,
        0,
        "network YouTube preloads must not bypass the latest manual selection gate",
    );

    for (const [index, intervalMs] of [250, 500, 750, 1000].entries()) {
        writePlaybackReplacementIntent(tracks[index].id);
        selectTrack(tracks, index + 1);
        await flushAsync();
        t.mock.timers.tick(intervalMs);
        await flushAsync();
        assert.equal(engine.loadCalls.length, 1);
        assert.equal(engine.preloadCalls.length, 0);
    }

    writePlaybackReplacementIntent(tracks[4].id);
    selectTrack(tracks, 5);
    await flushAsync();

    assert.equal(engine.loadCalls.length, 1);
    assert.equal(engine.preloadCalls.length, 0);
    t.mock.timers.tick(1249);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);
    assert.equal(engine.preloadCalls.length, 0);
    t.mock.timers.tick(1);
    await flushAsync();

    assert.equal(engine.loadCalls.length, 2);
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "https://stream.test/yt/rapidvideo06",
    );
});

test("manual selection loads an engine-ready preloaded YouTube track without debounce", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const currentTrack = makeTrack("manual-ready-current", {
        streamSource: "youtube",
        youtubeVideoId: "manual-ready-current",
    });
    const readyNextTrack = makeTrack("manual-ready-next", {
        streamSource: "youtube",
        youtubeVideoId: "manual-ready-next",
    });
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, readyNextTrack];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 1 });
    await flushAsync();
    assert.equal(engine.preloadCalls.length, 1);

    writePlaybackReplacementIntent(currentTrack.id);
    selectTrack(audioState.queue, 1);
    await flushAsync();

    assert.equal(
        engine.loadCalls.length,
        2,
        "an actually ready next track must start before the manual provider debounce",
    );
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "https://stream.test/yt/manual-ready-next",
    );
    t.mock.timers.tick(1_250);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 2);
});

test("a ready preload for another track cannot bypass manual YouTube debounce", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const currentTrack = makeTrack("manual-stale-current", {
        streamSource: "youtube",
        youtubeVideoId: "manual-stale-current",
    });
    const readyNextTrack = makeTrack("manual-stale-ready-next", {
        streamSource: "youtube",
        youtubeVideoId: "manual-stale-ready-next",
    });
    const selectedTrack = makeTrack("manual-stale-selected", {
        streamSource: "youtube",
        youtubeVideoId: "manual-stale-selected",
    });
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, readyNextTrack, selectedTrack];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 1 });
    await flushAsync();
    assert.equal(engine.preloadCalls.length, 1);

    writePlaybackReplacementIntent(currentTrack.id);
    selectTrack(audioState.queue, 2);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);

    t.mock.timers.tick(1_249);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);
    t.mock.timers.tick(1);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 2);
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "https://stream.test/yt/manual-stale-selected",
    );
});

test("a same-id preload for a different YouTube source cannot bypass manual debounce", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const currentTrack = makeTrack("manual-remap-current", {
        streamSource: "youtube",
        youtubeVideoId: "manual-remap-current",
    });
    const preparedNextTrack = makeTrack("manual-remap-next", {
        streamSource: "youtube",
        youtubeVideoId: "manual-remap-original",
        playlistItemId: "manual-remap-original-row",
    });
    const remappedSelection = {
        ...preparedNextTrack,
        youtubeVideoId: "manual-remap-replacement",
        playlistItemId: "manual-remap-replacement-row",
    };
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, preparedNextTrack];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 1 });
    await flushAsync();
    assert.deepEqual(engine.preloadCalls, [
        {
            url: "https://stream.test/yt/manual-remap-original",
            format: "mp4",
        },
    ]);

    writePlaybackReplacementIntent(currentTrack.id);
    audioState.queue = [currentTrack, remappedSelection];
    selectTrack(audioState.queue, 1);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);

    t.mock.timers.tick(1_249);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);
    t.mock.timers.tick(1);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 2);
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "https://stream.test/yt/manual-remap-replacement",
    );
});

test("failed network preload is not retried by progress ticks and becomes eligible after cooldown", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1000 });
    const currentTrack = makeTrack("cooldown-current", {
        streamSource: "youtube",
        youtubeVideoId: "cooldown-current",
    });
    const nextTrack = makeTrack("cooldown-next", {
        streamSource: "youtube",
        youtubeVideoId: "cooldown-next",
    });
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, nextTrack];
    playbackState.isPlaying = true;
    engine.preloadAutoReady = false;
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 1 });
    await flushAsync();
    engine.settleLatestPreload({
        state: "failed",
        code: "MEDIA_ERR_SRC_NOT_SUPPORTED",
    });
    await flushAsync();
    for (let timeSec = 2; timeSec < 102; timeSec++) {
        engine.emit("timeupdate", { timeSec });
        await flushAsync();
    }
    assert.equal(engine.preloadCalls.length, 1);
    t.mock.timers.tick(60_000);
    engine.emit("timeupdate", { timeSec: 102 });
    await flushAsync();
    assert.equal(engine.preloadCalls.length, 2);
});

for (const preloadResult of [
    null,
    { state: "failed", code: "MEDIA_ERR_DECODE" } as const,
    { state: "cancelled" } as const,
]) {
    const stateLabel = preloadResult?.state ?? "pending";
    test(`manual selection keeps debounce for a ${stateLabel} YouTube preload`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const currentTrack = makeTrack(`manual-${stateLabel}-current`, {
            streamSource: "youtube",
            youtubeVideoId: `manual-${stateLabel}-current`,
        });
        const nextTrack = makeTrack(`manual-${stateLabel}-next`, {
            streamSource: "youtube",
            youtubeVideoId: `manual-${stateLabel}-next`,
        });
        audioState.currentTrack = currentTrack;
        audioState.queue = [currentTrack, nextTrack];
        playbackState.isPlaying = true;
        engine.preloadAutoReady = false;

        renderOrchestrator();
        await flushAsync();
        engine.emit("load", { durationSec: 210 });
        engine.playing = true;
        engine.emit("play");
        engine.emit("timeupdate", { timeSec: 1 });
        await flushAsync();
        assert.equal(engine.preloadCalls.length, 1);
        if (preloadResult) {
            engine.settleLatestPreload(preloadResult);
            await flushAsync();
        }

        writePlaybackReplacementIntent(currentTrack.id);
        selectTrack(audioState.queue, 1);
        await flushAsync();
        assert.equal(engine.loadCalls.length, 1);

        t.mock.timers.tick(1_249);
        await flushAsync();
        assert.equal(engine.loadCalls.length, 1);
        t.mock.timers.tick(1);
        await flushAsync();
        assert.equal(engine.loadCalls.length, 2);
        assert.equal(
            engine.loadCalls.at(-1)?.args[0],
            `https://stream.test/yt/manual-${stateLabel}-next`,
        );
    });
}

function catalogWarmupTrack(id: string) {
    const track = makeTrack(`vk:${id}`, { streamSource: "vk" });
    return {
        ...track,
        provider: { source: "vk" as const, providerTrackId: id },
        musicSourceRecording: {
            id,
            provider: "vk" as const,
            title: track.title,
            artists: ["Fixture artist"],
            duration: track.duration ?? 210,
            contentVersion: "unknown" as const,
            preview: false,
        },
    };
}

test("a speculative source waits for admission before the bounded request", async () => {
    const current = makeTrack("policy-source-current");
    const upcoming = catalogWarmupTrack("1_2");
    let allowed = false;
    let release!: (value: boolean) => void;
    const gate = new Promise<boolean>((resolve) => {
        release = resolve;
    });
    audioState.recommendationFeedback.readyFor = (track) =>
        track.id === current.id || allowed;
    audioState.recommendationFeedback.prepareTrack = () => gate;
    audioState.currentTrack = current;
    audioState.queue = [current, upcoming];
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    assert.equal(apiCalls.preloadMusicSource.length, 0);
    allowed = true;
    release(true);
    await flushAsync(20);
    assert.deepEqual(
        apiCalls.preloadMusicSource.map(({ recording }) => recording.id),
        ["1_2"],
    );
    assert.equal(engine.preloadCalls.length, 0);
    assert.equal(audioState.currentTrack, current);
});

for (const retirement of ["pause", "no successor"] as const) {
    test(`late admission cannot start a preload after ${retirement}`, async () => {
        const current = makeTrack("retired-policy-current");
        const upcoming = catalogWarmupTrack("1_2");
        let allowed = false;
        let release!: (value: boolean) => void;
        const gate = new Promise<boolean>((resolve) => {
            release = resolve;
        });
        audioState.recommendationFeedback.readyFor = (track) =>
            track.id === current.id || allowed;
        audioState.recommendationFeedback.prepareTrack = () => gate;
        audioState.currentTrack = current;
        audioState.queue = [current, upcoming];
        playbackState.isPlaying = true;
        renderOrchestrator();
        await flushAsync();
        assert.equal(apiCalls.preloadMusicSource.length, 0);
        if (retirement === "pause") playbackState.isPlaying = false;
        else audioState.queue = [current];
        renderOrchestrator();
        await flushAsync();
        allowed = true;
        release(true);
        await flushAsync(20);
        assert.equal(apiCalls.preloadMusicSource.length, 0);
        assert.equal(audioState.currentTrack, current);
    });
}

test("mutation revokes a prepared grant synchronously while exact eligibility remains unchanged", async () => {
    const current = makeTrack("policy-cancel-current");
    const upcoming = catalogWarmupTrack("1_2");
    let allowed = true;
    audioState.recommendationFeedback.readyFor = (track) =>
        track.id === current.id || allowed;
    audioState.recommendationFeedback.prepareTrack = async () => allowed;
    audioState.currentTrack = current;
    audioState.queue = [current, upcoming];
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    assert.deepEqual(
        apiCalls.preloadMusicSource.map(({ recording }) => recording.id),
        ["1_2"],
    );
    assert.equal(engine.preloadCalls.length, 0);
    allowed = false;
    feedbackBridge.notifyRecommendationFeedbackChange();
    assert.equal(apiCalls.preloadMusicSource[0]?.signal.aborted, true);
    assert.equal(audioState.currentTrack, current);
});

test("native repeat waits for affirmative policy rather than an unknown exact mask", async () => {
    const current = makeTrack("policy-repeat-current");
    let allowed = false;
    let release!: (value: boolean) => void;
    const gate = new Promise<boolean>((resolve) => {
        release = resolve;
    });
    audioState.currentTrack = current;
    audioState.queue = [current];
    audioState.repeatMode = "one";
    audioState.recommendationFeedback.readyFor = () => allowed;
    audioState.recommendationFeedback.prepareTrack = () => gate;
    const repeat = mock.method(engine, "setRepeatCurrent");
    try {
        renderOrchestrator();
        await flushAsync();
        assert.equal(repeat.mock.calls.at(-1)?.arguments[0], false);
        allowed = true;
        release(true);
        await flushAsync();
        feedbackBridge.notifyRecommendationFeedbackChange();
        assert.equal(repeat.mock.calls.at(-1)?.arguments[0], true);
    } finally {
        repeat.mock.restore();
    }
});

test("repeat-all warmup skips a disliked past recording", async () => {
    const blocked = catalogWarmupTrack("1_2");
    const allowed = catalogWarmupTrack("3_4");
    const current = makeTrack("warmup-current");
    audioState.currentTrack = current;
    audioState.currentIndex = 2;
    audioState.queue = [blocked, allowed, current];
    audioState.repeatMode = "all";
    excludedPreloadIds.add(blocked.id);
    audioState.recommendationFeedback.revision++;
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    assert.deepEqual(
        apiCalls.preloadMusicSource.map(({ recording }) => recording.id),
        ["3_4"],
    );
    assert.equal(engine.preloadCalls.length, 0);
});

test("feedback cancels an existing speculative lease before React rerenders", async () => {
    const current = makeTrack("playing-before-feedback");
    const blocked = catalogWarmupTrack("1_2");
    const allowed = catalogWarmupTrack("3_4");
    audioState.currentTrack = current;
    audioState.queue = [current, blocked, allowed];
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    assert.equal(apiCalls.preloadMusicSource.at(-1)?.recording.id, "1_2");
    assert.equal(apiCalls.preloadMusicSource.at(-1)?.signal.aborted, false);
    excludedPreloadIds.add(blocked.id);
    audioState.recommendationFeedback.revision++;
    feedbackBridge.notifyRecommendationFeedbackChange();
    assert.equal(apiCalls.preloadMusicSource[0]?.signal.aborted, true);
    assert.equal(audioState.currentTrack, current);
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(apiCalls.preloadMusicSource.at(-1)?.recording.id, "3_4");
    assert.equal(apiCalls.preloadMusicSource.at(-1)?.signal.aborted, false);
});

test("feedback disables native repeat-one before React rerenders", async () => {
    const track = makeTrack("no-longer-repeatable");
    audioState.currentTrack = track;
    audioState.queue = [track, makeTrack("next-after-dislike")];
    audioState.repeatMode = "one";
    const repeat = mock.method(engine, "setRepeatCurrent");
    try {
        renderOrchestrator();
        await flushAsync();
        engine.emit("load", { durationSec: 210 });
        assert.equal(repeat.mock.calls.at(-1)?.arguments[0], true);
        excludedPreloadIds.add(track.id);
        audioState.recommendationFeedback.revision++;
        feedbackBridge.notifyRecommendationFeedbackChange();
        assert.equal(repeat.mock.calls.at(-1)?.arguments[0], false);
        engine.emit("end");
        assert.equal(controlCalls.next, 1);
    } finally {
        repeat.mock.restore();
    }
});

test("service catalog Play uses its normal source without waiting on the bounded preload", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const currentTrack = makeTrack("service-current");
    const nextTrack = catalogWarmupTrack("1_2");
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, nextTrack];
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    assert.deepEqual(
        apiCalls.preloadMusicSource.map(({ recording }) => recording.id),
        ["1_2"],
    );
    assert.equal(apiCalls.preloadMusicSource[0]?.signal.aborted, false);
    assert.equal(engine.preloadCalls.length, 0);
    assert.ok(!apiCalls.getStreamUrl.includes("vk:1_2"));
    selectTrack(audioState.queue, 1);
    await flushAsync();
    t.mock.timers.tick(1_250);
    await flushAsync(20);
    assert.deepEqual(apiCalls.resolveMusicSourcePlayback, ["1_2"]);
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        `/api/music-sources/leases/${"c".repeat(48)}/stream`,
    );
});

test("stable YouTube playback prepares the next queue item without waiting for track end", async () => {
    const currentTrack = makeTrack("early-preload-current", {
        streamSource: "youtube",
        youtubeVideoId: "earlyload01",
    });
    const nextTrack = makeTrack("early-preload-next", {
        streamSource: "youtube",
        youtubeVideoId: "earlyload02",
    });
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, nextTrack];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 240 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 0.9 });
    await flushAsync();
    assert.equal(engine.preloadCalls.length, 0);

    engine.emit("timeupdate", { timeSec: 1 });
    await flushAsync();
    assert.deepEqual(engine.preloadCalls, [
        {
            url: "https://stream.test/yt/earlyload02",
            format: "mp4",
        },
    ]);

    engine.emit("timeupdate", { timeSec: 30 });
    await flushAsync();
    assert.equal(engine.preloadCalls.length, 1);
});

test("remapping the same queued track to a new YouTube source replaces its ready preload", async () => {
    const currentTrack = makeTrack("remap-preload-current", {
        streamSource: "youtube",
        youtubeVideoId: "remap-preload-current",
    });
    const originalNextTrack = makeTrack("remap-preload-next", {
        streamSource: "youtube",
        youtubeVideoId: "remap-preload-original",
    });
    const remappedNextTrack = {
        ...originalNextTrack,
        youtubeVideoId: "remap-preload-replacement",
    };
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, originalNextTrack];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 240 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 1 });
    await flushAsync();
    assert.deepEqual(engine.preloadCalls, [
        {
            url: "https://stream.test/yt/remap-preload-original",
            format: "mp4",
        },
    ]);

    audioState.queue = [currentTrack, remappedNextTrack];
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("timeupdate", { timeSec: 2 });
    await flushAsync();

    assert.deepEqual(engine.preloadCancelCalls, [
        "https://stream.test/yt/remap-preload-original",
    ]);
    assert.deepEqual(engine.preloadCalls, [
        {
            url: "https://stream.test/yt/remap-preload-original",
            format: "mp4",
        },
        {
            url: "https://stream.test/yt/remap-preload-replacement",
            format: "mp4",
        },
    ]);
});

test("stable time updates do not restart the same pending device-source preload", async (t) => {
    const currentTrack = makeTrack("pending-preload-current");
    const nextTrack = makeTrack("yt:pending-preload-next", {
        streamSource: "youtube",
        youtubeVideoId: "pending-preload-next",
    });
    const originalTailTrack = makeTrack("yt:pending-preload-old-tail", {
        streamSource: "youtube",
        youtubeVideoId: "pending-preload-old-tail",
    });
    const latestTailTrack = makeTrack("yt:pending-preload-latest-tail", {
        streamSource: "youtube",
        youtubeVideoId: "pending-preload-latest-tail",
    });
    const nextRef = "fsa1:user:pending-preload" as DeviceAudioVaultRef;
    const openedSession = deferred<DeviceAudioVaultSession>();
    let openCalls = 0;
    const restoreVault = installDeviceAudioVaultFactory(() =>
        fakeDeviceAudioVault(async () => {
            openCalls += 1;
            return openedSession.promise;
        }),
    );
    t.after(restoreVault);
    setDeviceOfflineRuntimeState("user-1", [
        managedReadyRecord("user-1", "pending-preload-key", nextTrack, nextRef),
    ]);
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, nextTrack, originalTailTrack];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();
    assert.equal(openCalls, 1);
    audioState.queue = [currentTrack, nextTrack, latestTailTrack];
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(openCalls, 1);
    engine.emit("load", { durationSec: 240 });
    engine.playing = true;
    engine.emit("play");
    for (const timeSec of [1, 2, 3]) {
        engine.emit("timeupdate", { timeSec });
        await flushAsync();
    }

    assert.equal(openCalls, 1);

    openedSession.resolve({
        ownerId: "user-1",
        authGeneration: 0,
        storage: { kind: "desktop-directory", label: "Test music" },
        retain: async () => {
            throw new Error("retain is not used by playback");
        },
        access: async () => ({
            kind: "play" as const,
            url: "blob:https://soundspan.test/pending-preload",
            release: () => undefined,
        }),
    } as unknown as DeviceAudioVaultSession);
    await flushAsync(12);
    assert.deepEqual(engine.preloadCalls, [
        {
            url: "blob:https://soundspan.test/pending-preload",
            format: "mp4",
        },
    ]);
    assert.deepEqual(apiCalls.reconcileYtMusicTailWarmup.at(-1)?.tail, [
        "pending-preload-latest-tail",
    ]);
});

test("StrictMode effect replay restarts a pending preload after source cleanup", async (t) => {
    const currentTrack = makeTrack("strict-pending-current");
    const nextTrack = makeTrack("yt:strict-pending-next", {
        streamSource: "youtube",
        youtubeVideoId: "strict-pending-next",
    });
    const openedSession = deferred<DeviceAudioVaultSession>();
    let openCalls = 0;
    const restoreVault = installDeviceAudioVaultFactory(() =>
        fakeDeviceAudioVault(async () => {
            openCalls += 1;
            return openedSession.promise;
        }),
    );
    t.after(restoreVault);
    setDeviceOfflineRuntimeState("user-1", [
        managedReadyRecord(
            "user-1",
            "strict-pending-key",
            nextTrack,
            "fsa1:user:strict-pending" as DeviceAudioVaultRef,
        ),
    ]);
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, nextTrack];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();
    assert.equal(openCalls, 1);

    hookRuntime.replayMountEffects();
    await flushAsync();

    assert.equal(openCalls, 2);
});

test("remapping a pending same-identity YouTube preload starts the new source", async (t) => {
    const currentTrack = makeTrack("pending-remap-current");
    const originalNextTrack = makeTrack("pending-remap-next", {
        filePath: "pending-remap-copy.mp4",
        streamSource: "youtube",
        youtubeVideoId: "pending-remap-original",
    });
    const remappedNextTrack = {
        ...originalNextTrack,
        youtubeVideoId: "pending-remap-replacement",
    };
    const pendingOpen = deferred<DeviceAudioVaultSession>();
    const readySession = {
        ownerId: "user-1",
        authGeneration: 0,
        storage: { kind: "desktop-directory", label: "Test music" },
        retain: async () => {
            throw new Error("retain is not used by playback");
        },
        access: async () => ({
            kind: "play" as const,
            url: "blob:https://soundspan.test/pending-remap-replacement",
            release: () => undefined,
        }),
    } as unknown as DeviceAudioVaultSession;
    let openCalls = 0;
    const restoreVault = installDeviceAudioVaultFactory(() =>
        fakeDeviceAudioVault(async () => {
            openCalls += 1;
            return openCalls === 1 ? pendingOpen.promise : readySession;
        }),
    );
    t.after(restoreVault);
    const readyRecord = managedReadyRecord(
        "user-1",
        "pending-remap-key",
        originalNextTrack,
        "fsa1:user:pending-remap" as DeviceAudioVaultRef,
    );
    readyRecord.trackIdentity = `track:${originalNextTrack.id}`;
    setDeviceOfflineRuntimeState("user-1", [readyRecord]);
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, originalNextTrack];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();
    assert.equal(openCalls, 1);

    audioState.queue = [currentTrack, remappedNextTrack];
    rerenderOrchestrator();
    await flushAsync(12);

    assert.equal(openCalls, 2);
    assert.deepEqual(engine.preloadCalls, [
        {
            url: "blob:https://soundspan.test/pending-remap-replacement",
            format: "mp4",
        },
    ]);

    pendingOpen.resolve(readySession);
    await flushAsync(12);
    assert.equal(engine.preloadCalls.length, 1);
});

for (const transition of ["pause", "no-next"] as const) {
    test(`${transition} releases a device source that resolves after its preload was cancelled`, async (t) => {
        const currentTrack = makeTrack(`cancel-pending-${transition}-current`);
        const nextTrack = makeTrack(`yt:cancel-pending-${transition}-next`, {
            streamSource: "youtube",
            youtubeVideoId: `cancel-pending-${transition}-next`,
        });
        const pendingAccess = deferred<DeviceAudioPlayResult>();
        let releases = 0;
        const session = {
            ownerId: "user-1",
            authGeneration: 0,
            storage: { kind: "desktop-directory", label: "Test music" },
            retain: async () => {
                throw new Error("retain is not used by playback");
            },
            access: () => pendingAccess.promise,
        } as unknown as DeviceAudioVaultSession;
        const restoreVault = installDeviceAudioVaultFactory(() =>
            fakeDeviceAudioVault(async () => session),
        );
        t.after(restoreVault);
        setDeviceOfflineRuntimeState("user-1", [
            managedReadyRecord(
                "user-1",
                `cancel-pending-${transition}-key`,
                nextTrack,
                `fsa1:user:cancel-pending-${transition}` as DeviceAudioVaultRef,
            ),
        ]);
        audioState.currentTrack = currentTrack;
        audioState.queue = [currentTrack, nextTrack];
        playbackState.isPlaying = true;

        renderOrchestrator();
        await flushAsync();

        if (transition === "pause") {
            playbackState.isPlaying = false;
        } else {
            audioState.queue = [currentTrack];
        }
        rerenderOrchestrator();
        await flushAsync();
        pendingAccess.resolve({
            kind: "play",
            url: `blob:https://soundspan.test/cancel-pending-${transition}`,
            release: () => {
                releases += 1;
            },
        });
        await flushAsync(12);

        assert.equal(releases, 1);
        assert.equal(engine.preloadCalls.length, 0);
    });
}

test("retiring a pending next source prevents its late device lease from preloading", async (t) => {
    const currentTrack = makeTrack("retired-pending-current");
    const nextTrack = makeTrack("yt:retired-pending-next", {
        streamSource: "youtube",
        youtubeVideoId: "retired-pending-next",
    });
    const retiredReplacement = {
        ...nextTrack,
        filePath: undefined,
        streamSource: undefined,
        youtubeVideoId: undefined,
        mediaSource: "tidal",
        tidalTrackId: 991,
    };
    const pendingOpen = deferred<DeviceAudioVaultSession>();
    let accessCalls = 0;
    const restoreVault = installDeviceAudioVaultFactory(() =>
        fakeDeviceAudioVault(async () => pendingOpen.promise),
    );
    t.after(restoreVault);
    setDeviceOfflineRuntimeState("user-1", [
        managedReadyRecord(
            "user-1",
            "retired-pending-key",
            nextTrack,
            "fsa1:user:retired-pending" as DeviceAudioVaultRef,
        ),
    ]);
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, nextTrack];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();

    audioState.queue = [currentTrack, retiredReplacement];
    rerenderOrchestrator();
    await flushAsync();
    pendingOpen.resolve({
        ownerId: "user-1",
        authGeneration: 0,
        storage: { kind: "desktop-directory", label: "Test music" },
        retain: async () => {
            throw new Error("retain is not used by playback");
        },
        access: async () => {
            accessCalls += 1;
            return {
                kind: "play" as const,
                url: "blob:https://soundspan.test/retired-pending",
                release: () => undefined,
            };
        },
    } as unknown as DeviceAudioVaultSession);
    await flushAsync(12);

    assert.equal(accessCalls, 0);
    assert.equal(engine.preloadCalls.length, 0);
});

for (const handoffScenario of [
    "hidden",
    "foreground",
    "manual",
    "feedback",
] as const) {
    test(`installed iOS PWA advances a preloaded next track before hidden source end: ${handoffScenario}`, async (t) => {
        const navigatorDescriptor = Object.getOwnPropertyDescriptor(
            globalThis,
            "navigator",
        );
        Object.defineProperty(globalThis, "navigator", {
            configurable: true,
            value: {
                userAgent:
                    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
                maxTouchPoints: 5,
                standalone: true,
                onLine: true,
            },
        });
        t.after(() => {
            if (navigatorDescriptor) {
                Object.defineProperty(
                    globalThis,
                    "navigator",
                    navigatorDescriptor,
                );
            } else {
                Reflect.deleteProperty(globalThis, "navigator");
            }
        });
        enableWindowMetrics();
        (
            globalThis as unknown as {
                window: { matchMedia: () => { matches: boolean } };
            }
        ).window.matchMedia = () => ({ matches: true });
        const visibility = installVisibilityDocument();
        visibility.dispatchVisibility("hidden");
        runtimeEngineMode = "native";

        const currentTrack = makeTrack("ios-background-current", {
            streamSource: "youtube",
            youtubeVideoId: "ios-background-01",
        });
        const nextTrack = makeTrack("ios-background-next", {
            streamSource: "youtube",
            youtubeVideoId: "ios-background-02",
        });
        audioState.currentTrack = currentTrack;
        audioState.queue = [currentTrack, nextTrack];
        playbackState.isPlaying = true;

        renderOrchestrator();
        await flushAsync();
        engine.duration = 210;
        engine.emit("load", { durationSec: 210 });
        engine.playing = true;
        engine.emit("play");
        engine.emit("timeupdate", { timeSec: 1 });
        await flushAsync();
        assert.equal(engine.preloadCalls.length, 1);

        if (handoffScenario === "feedback") {
            t.mock.timers.enable({ apis: ["setTimeout"] });
            engine.emit("timeupdate", { timeSec: 207 });
            excludedPreloadIds.add(nextTrack.id);
            audioState.recommendationFeedback.revision++;
            feedbackBridge.notifyRecommendationFeedbackChange();
            t.mock.timers.tick(3000);
            await flushAsync();
            assert.equal(
                controlCalls.next,
                0,
                "an armed handoff must not advance into a newly rejected recording",
            );
            assert.equal(audioState.currentTrack, currentTrack);
            return;
        }

        engine.emit("timeupdate", { timeSec: 209.8 });
        await flushAsync();
        assert.equal(controlCalls.next, 1);

        engine.emit("end");
        await flushAsync();
        assert.equal(controlCalls.next, 1);

        // Commit the queue advance too: observing `next()` alone misses a stop
        // inserted by the following track-load effect.
        const stopsBeforeHandoff = engine.stopCalls;
        if (handoffScenario === "foreground") {
            visibility.dispatchVisibility("visible");
        } else if (handoffScenario === "manual") {
            writePlaybackAdvanceOrigin("manual", currentTrack.id);
        }
        audioState.currentTrack = nextTrack;
        audioState.currentIndex = 1;
        rerenderOrchestrator();
        await flushAsync();
        assert.equal(engine.loadCalls.length, 2);
        assert.equal(engine.loadCalls[1]?.args[1], true);
        assert.equal(
            engine.stopCalls,
            stopsBeforeHandoff + (handoffScenario === "manual" ? 1 : 0),
        );
    });
}

test("a native natural-end transition keeps the primary element alive for a prepared source", async () => {
    runtimeEngineMode = "native";
    const first = makeTrack("yt:android0001", {
        streamSource: "youtube",
        youtubeVideoId: "android0001",
    });
    const second = makeTrack("yt:android0002", {
        streamSource: "youtube",
        youtubeVideoId: "android0002",
    });
    audioState.currentTrack = first;
    audioState.queue = [first, second];
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("timeupdate", { timeSec: 1 });
    await flushAsync();
    assert.equal(engine.preloadCalls.length, 1);
    engine.playing = false;
    engine.trackEnded = true;
    engine.emit("end");
    await flushAsync();
    const stops = engine.stopCalls;
    audioState.currentTrack = second;
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length, 2);
    assert.equal(engine.loadCalls[1]?.args[1], true);
    assert.equal(engine.stopCalls, stops);
});

test("downloaded shuffle ends without online recommendations even when connectivity reports online", async (t) => {
    const track = makeTrack("downloaded-last", {
        playbackSourcePolicy: "device-only",
        streamSource: "youtube",
        youtubeVideoId: "downloaded-last",
    });
    const restore = installDeviceAudioVaultFactory(() =>
        fakeDeviceAudioVault(
            async ({ authGeneration }) =>
                ({
                    ownerId: "user-1",
                    authGeneration,
                    access: async () => ({
                        kind: "play",
                        url: "blob:https://soundspan.test/downloaded-last",
                        release() {},
                    }),
                }) as unknown as DeviceAudioVaultSession,
        ),
    );
    t.after(restore);
    setDeviceOfflineRuntimeState("user-1", [
        managedReadyRecord(
            "user-1",
            "downloaded-last-key",
            track,
            "fsa1:user:last" as DeviceAudioVaultRef,
        ),
    ]);
    Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: true,
    });
    playbackState.isPlaying = true;
    audioState.currentTrack = track;
    audioState.queue = [
        makeTrack("first", { playbackSourcePolicy: "device-only" }),
        track,
    ];
    audioState.currentIndex = 1;
    audioState.isShuffle = true;
    audioState.shuffleIndices = [0, 1];
    startVibeModeImpl = () => new Promise(() => undefined);
    renderOrchestrator();
    await flushAsync(30);
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "blob:https://soundspan.test/downloaded-last",
    );
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("timeupdate", { timeSec: 1 });
    await flushAsync();
    engine.emit("end");
    await flushAsync();
    assert.equal(controlCalls.startVibeMode, 0);
    assert.equal(controlCalls.next, 0);
    assert.equal(controlCalls.pause, 1);
});

test("a missing downloaded occurrence cannot load or recover from the network", async () => {
    Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: true,
    });
    const track = makeTrack("yt:missing001", {
        streamSource: "youtube",
        youtubeVideoId: "missing001",
        playbackSourcePolicy: "device-only",
    });
    audioState.currentTrack = track;
    audioState.queue = [
        track,
        makeTrack("yt:missing002", {
            streamSource: "youtube",
            youtubeVideoId: "missing002",
            playbackSourcePolicy: "device-only",
        }),
    ];
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync(30);
    assert.equal(engine.loadCalls.length, 0);
    assert.equal(engine.preloadCalls.length, 0);
    assert.equal(apiCalls.resolveMusicSourceForRecovery.length, 0);
    assert.equal(apiCalls.recoverUnavailableYtMusicTrack.length, 0);
    assert.equal(controlCalls.startVibeMode, 0);
    assert.equal(controlCalls.next, 0);
    assert.equal(playbackState.isPlaying, false);
    assert.equal(playbackState.isBuffering, false);
    assert.match(toastErrors.join(" "), /не загружен/i);
});

test("the offline queue ends without waiting for network recommendations", async (t) => {
    Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: false,
    });
    t.after(() => {
        Object.defineProperty(navigator, "onLine", {
            configurable: true,
            value: true,
        });
    });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("last-offline-track");
    audioState.queue = [audioState.currentTrack];
    startVibeModeImpl = () => new Promise(() => undefined);
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("timeupdate", { timeSec: 1 });
    await flushAsync();
    engine.emit("end");
    await flushAsync();
    assert.equal(controlCalls.next, 0);
    assert.equal(controlCalls.pause, 1);
});

test("natural completion cancels a transient reload queued before the end", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
    runtimeEngineMode = "native";
    playbackState.isPlaying = true;
    const seed = makeTrack("yt:pending-end-reload", { duration: 210 });
    audioState.currentTrack = seed;
    audioState.queue = [seed];
    startVibeModeImpl = () => new Promise(() => {});

    renderOrchestrator();
    await flushAsync();
    engine.duration = 210;
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.currentTime = engine.actualCurrentTime = 209;
    engine.emit("timeupdate", { timeSec: 209 });
    await flushAsync();

    engine.emit("playerror", {
        error: new Error("network connection reset"),
    });
    await flushAsync();
    assert.equal(engine.reloadCalls, 0);

    // A buffered source can finish before an already queued network recovery.
    // Online continuation deliberately keeps Play intent while awaiting tracks.
    engine.currentTime = engine.actualCurrentTime = 210;
    engine.playing = false;
    engine.trackEnded = true;
    engine.emit("end");
    await flushAsync();
    assert.equal(controlCalls.next, 0);

    t.mock.timers.tick(451);
    await flushAsync();
    assert.equal(
        engine.reloadCalls,
        0,
        "a completed source must not be reloaded by its earlier recovery timer",
    );
});

test("natural completion retires an error handler still awaiting its first recovery decision", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
    runtimeEngineMode = "native";
    playbackState.isPlaying = true;
    const seed = makeTrack("yt:inflight-end-reload", { duration: 210 });
    audioState.currentTrack = seed;
    audioState.queue = [seed];
    startVibeModeImpl = () => new Promise(() => {});
    renderOrchestrator();
    await flushAsync();
    engine.duration = 210;
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.currentTime = engine.actualCurrentTime = 209;
    engine.emit("timeupdate", { timeSec: 209 });
    await flushAsync();
    engine.emit("playerror", { error: new Error("network connection reset") });
    engine.currentTime = engine.actualCurrentTime = 210;
    engine.playing = false;
    engine.trackEnded = true;
    engine.emit("end");
    await flushAsync();
    t.mock.timers.tick(451);
    await flushAsync();
    assert.equal(engine.reloadCalls, 0);
});

for (const responseStatus of [
    "original_available",
    "no_candidate",
    "replaced",
] as const) {
    test(`late ${responseStatus} recovery cannot take ownership after natural completion`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
        runtimeEngineMode = "native";
        playbackState.isPlaying = true;
        const videoId =
            responseStatus === "original_available"
                ? "endavail001"
                : responseStatus === "no_candidate"
                  ? "endabsnt001"
                  : "endreplc001";
        const seed = makeTrack(`yt:${videoId}`, {
            duration: 210,
            streamSource: "youtube",
            youtubeVideoId: videoId,
            artist: { name: "Artist" },
        });
        audioState.currentTrack = seed;
        audioState.queue = [makeTrack("previous"), seed];
        audioState.currentIndex = 1;
        startVibeModeImpl = () => new Promise(() => {});
        const pendingRecovery = deferred<Record<string, unknown>>();
        recoverUnavailableYtMusicTrackImpl = () => pendingRecovery.promise;
        renderOrchestrator();
        await flushAsync();
        // Admit the actual source load before emitting native callbacks; other
        // cases can leave the manual YouTube switch debounce active.
        t.mock.timers.tick(1_251);
        await flushAsync();
        engine.duration = 210;
        engine.emit("load", { durationSec: 210 });
        engine.playing = true;
        engine.emit("play");
        engine.currentTime = engine.actualCurrentTime = 209.5;
        engine.emit("timeupdate", { timeSec: 209.5 });
        await flushAsync();
        engine.emit("playerror", {
            error: new Error("network connection reset"),
            code: "MEDIA_ERR_NETWORK",
            recoverable: false,
        });
        await flushAsync();
        assert.equal(apiCalls.recoverUnavailableYtMusicTrack.length, 1);
        engine.currentTime = engine.actualCurrentTime = 210;
        engine.playing = false;
        engine.trackEnded = true;
        engine.emit("end");
        await flushAsync();
        const rejectedEnds = loggerCalls.warn.filter((call) =>
            JSON.stringify(call).includes("Rejected track end"),
        );
        assert.deepEqual(
            rejectedEnds,
            [],
            "the completed source must be admitted",
        );
        const stateBeforeResolution = playbackMachine.state;
        const pausesBeforeResolution = playbackCalls.setIsPlaying.filter(
            (value) => !value,
        ).length;
        pendingRecovery.resolve({
            status: responseStatus,
            originalVideoId: seed.youtubeVideoId,
            replacement:
                responseStatus === "replaced"
                    ? {
                          videoId: "alternate02",
                          title: "Alternate",
                          duration: 210,
                      }
                    : null,
            persisted: responseStatus === "replaced",
        });
        await flushAsync();
        t.mock.timers.tick(1_201);
        await flushAsync();
        assert.equal(
            audioState.currentTrack?.youtubeVideoId,
            seed.youtubeVideoId,
        );
        assert.equal(playbackMachine.state, stateBeforeResolution);
        assert.equal(
            playbackCalls.setIsPlaying.filter((value) => !value).length,
            pausesBeforeResolution,
        );
        assert.equal(controlCalls.next, 0);
    });
}

for (const recoveryKind of ["startup", "pause"] as const) {
    const description =
        recoveryKind === "startup"
            ? "natural completion without timeupdates does not restart startup recovery"
            : "natural completion cancels a pending pause watchdog";
    test(description, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
        runtimeEngineMode = "native";
        playbackState.isPlaying = true;
        const seed = makeTrack(`yt:ended-${recoveryKind}-watchdog`, {
            duration: 210,
        });
        audioState.currentTrack = seed;
        audioState.queue = [seed];
        startVibeModeImpl = () => new Promise(() => {});
        renderOrchestrator();
        await flushAsync();
        engine.duration = 210;
        engine.emit("load", { durationSec: 210 });
        engine.playing = true;
        engine.emit("play");
        if (recoveryKind === "pause") {
            engine.currentTime = engine.actualCurrentTime = 200;
            engine.emit("timeupdate", { timeSec: 200 });
            engine.bufferedAheadSec = 0;
            engine.playing = false;
            engine.emit("pause");
        }
        await flushAsync();
        engine.currentTime = engine.actualCurrentTime = 210;
        engine.playing = false;
        engine.trackEnded = true;
        engine.emit("end");
        await flushAsync();
        t.mock.timers.tick(2_001);
        await flushAsync();
        t.mock.timers.tick(451);
        await flushAsync();
        assert.equal(engine.reloadCalls, 0);
    });
}

test("heartbeat does not reload an ended nine-second track while online continuation is pending", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
    runtimeEngineMode = "native";
    playbackState.isPlaying = true;
    const tracks = [3, 2, 1].map((id) =>
        makeTrack(`yt:train00000${id}`, { duration: 9 }),
    );
    audioState.queue = tracks;
    audioState.currentTrack = tracks[0];
    let resolveVibe!: (result: {
        success: boolean;
        trackCount: number;
    }) => void;
    startVibeModeImpl = () =>
        new Promise((resolve) => {
            resolveVibe = resolve;
        });

    renderOrchestrator();
    await flushAsync();
    for (let index = 0; index < tracks.length; index += 1) {
        if (index > 0) {
            audioState.currentIndex = index;
            audioState.currentTrack = tracks[index];
            rerenderOrchestrator();
            await flushAsync();
        }
        engine.duration = 9;
        engine.trackEnded = false;
        engine.emit("load", { durationSec: 9 });
        engine.playing = true;
        engine.emit("play");
        engine.currentTime = 4;
        engine.actualCurrentTime = 4;
        engine.emit("timeupdate", { timeSec: 4 });
        await flushAsync();
        engine.currentTime = 9;
        engine.actualCurrentTime = 9;
        engine.playing = false;
        engine.trackEnded = true;
        engine.emit("end");
        await flushAsync();
    }
    assert.equal(controlCalls.next, 2);
    assert.equal(controlCalls.startVibeMode, 1);

    // Native status events are not user commands and must retain the pending
    // continuation for this completed occurrence.
    engine.emit("seek", { timeSec: 9 });
    engine.emit("timeupdate", { timeSec: 9 });
    await flushAsync();

    // The native element is ended, but the network request has not completed.
    // Let the unrelated startup guard expire before checking the heartbeat.
    t.mock.timers.tick(30_000);
    await flushAsync();
    heartbeatInstances[0].triggerUnexpectedStop();
    await flushAsync();
    t.mock.timers.tick(450);
    await flushAsync();
    assert.equal(engine.reloadCalls, 0);

    resolveVibe({ success: false, trackCount: 0 });
    await flushAsync();
    assert.equal(controlCalls.next, 3);

    // A replay of that same source must still recover a real mid-track stop.
    engine.trackEnded = false;
    engine.playing = true;
    engine.currentTime = engine.actualCurrentTime = 4;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 4 });
    await flushAsync();
    engine.playing = false;
    heartbeatInstances[0].triggerUnexpectedStop();
    await flushAsync();
    t.mock.timers.tick(450);
    await flushAsync();
    assert.equal(engine.reloadCalls, 1);
});

test("hidden iOS handoff waits until the engine reports the next track ready", async (t) => {
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(
        globalThis,
        "navigator",
    );
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
            userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
            maxTouchPoints: 5,
            standalone: true,
            onLine: true,
        },
    });
    t.after(() => {
        if (navigatorDescriptor) {
            Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
        } else {
            Reflect.deleteProperty(globalThis, "navigator");
        }
    });
    enableWindowMetrics();
    (
        globalThis as unknown as {
            window: { matchMedia: () => { matches: boolean } };
        }
    ).window.matchMedia = () => ({ matches: true });
    installVisibilityDocument().dispatchVisibility("hidden");
    runtimeEngineMode = "native";

    const currentTrack = makeTrack("ios-pending-current", {
        streamSource: "youtube",
        youtubeVideoId: "ios-pending-01",
    });
    const nextTrack = makeTrack("yt:ios-pending-next", {
        streamSource: "youtube",
        youtubeVideoId: "ios-pending-02",
    });
    const nextRef = "fsa1:user:ios-pending" as DeviceAudioVaultRef;
    const nextAccess = deferred<DeviceAudioPlayResult>();
    const session = {
        ownerId: "user-1",
        authGeneration: 0,
        storage: { kind: "desktop-directory", label: "Test music" },
        retain: async () => {
            throw new Error("retain is not used by playback");
        },
        access: () => nextAccess.promise,
    } as unknown as DeviceAudioVaultSession;
    const restoreVault = installDeviceAudioVaultFactory(() =>
        fakeDeviceAudioVault(async ({ authGeneration }) => ({
            ...session,
            authGeneration,
        })),
    );
    t.after(restoreVault);
    setDeviceOfflineRuntimeState("user-1", [
        managedReadyRecord("user-1", "ios-pending-key", nextTrack, nextRef),
    ]);
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, nextTrack];
    playbackState.isPlaying = true;
    engine.preloadAutoReady = false;

    renderOrchestrator();
    await flushAsync();
    engine.duration = 210;
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 209.8 });
    await flushAsync();

    assert.equal(engine.preloadCalls.length, 0);
    assert.equal(controlCalls.next, 0);

    nextAccess.resolve({
        kind: "play",
        url: "blob:https://soundspan.test/ios-pending",
        release: () => undefined,
    });
    await flushAsync();
    assert.equal(engine.preloadCalls.length, 1);

    engine.emit("timeupdate", { timeSec: 209.81 });
    await flushAsync();
    assert.equal(controlCalls.next, 0);

    engine.finishLatestPreload();
    await flushAsync();
    engine.emit("timeupdate", { timeSec: 209.82 });
    await flushAsync();
    assert.equal(controlCalls.next, 1);
});

test("manual selection cancels an armed hidden iOS handoff", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(
        globalThis,
        "navigator",
    );
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
            userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
            maxTouchPoints: 5,
            standalone: true,
            onLine: true,
        },
    });
    t.after(() => {
        if (navigatorDescriptor) {
            Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
        } else {
            Reflect.deleteProperty(globalThis, "navigator");
        }
    });
    enableWindowMetrics();
    (
        globalThis as unknown as {
            window: { matchMedia: () => { matches: boolean } };
        }
    ).window.matchMedia = () => ({ matches: true });
    installVisibilityDocument().dispatchVisibility("hidden");
    runtimeEngineMode = "native";

    const currentTrack = makeTrack("ios-manual-current", {
        streamSource: "youtube",
        youtubeVideoId: "ios-manual-01",
    });
    const nextTrack = makeTrack("ios-manual-next", {
        streamSource: "youtube",
        youtubeVideoId: "ios-manual-02",
    });
    const manuallySelectedTrack = makeTrack("ios-manual-selected");
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, nextTrack, manuallySelectedTrack];
    audioState.currentIndex = 0;
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();
    engine.duration = 210;
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 1 });
    await flushAsync();
    assert.equal(engine.preloadCalls.length, 1);

    engine.emit("timeupdate", { timeSec: 207 });
    await flushAsync();

    audioState.currentTrack = manuallySelectedTrack;
    audioState.currentIndex = 2;
    rerenderOrchestrator();
    await flushAsync();
    t.mock.timers.tick(5_000);
    await flushAsync();

    assert.equal(controlCalls.next, 0);
});

test("a late device-file lease cannot load a retired track and every acquired URL is released", async (t) => {
    const firstTrack = makeTrack("yt:first-file", {
        streamSource: "youtube",
        youtubeVideoId: "first-file",
    });
    const secondTrack = makeTrack("yt:second-file", {
        streamSource: "youtube",
        youtubeVideoId: "second-file",
    });
    const firstRef = "fsa1:user:first" as DeviceAudioVaultRef;
    const secondRef = "fsa1:user:second" as DeviceAudioVaultRef;
    const firstAccess = deferred<DeviceAudioPlayResult>();
    let firstReleases = 0;
    let secondReleases = 0;
    const session = {
        ownerId: "user-1",
        authGeneration: 0,
        storage: { kind: "desktop-directory", label: "Test music" },
        retain: async () => {
            throw new Error("retain is not used by playback");
        },
        access: (input: { ref: DeviceAudioVaultRef }) => {
            if (input.ref === firstRef) return firstAccess.promise;
            return Promise.resolve({
                kind: "play" as const,
                url: "blob:https://soundspan.test/second",
                release: () => secondReleases++,
            });
        },
    } as unknown as DeviceAudioVaultSession;
    const restoreVault = installDeviceAudioVaultFactory(() =>
        fakeDeviceAudioVault(async ({ authGeneration }) => {
            return { ...session, authGeneration };
        }),
    );
    t.after(restoreVault);
    setDeviceOfflineRuntimeState("user-1", [
        managedReadyRecord("user-1", "first-key", firstTrack, firstRef),
        managedReadyRecord("user-1", "second-key", secondTrack, secondRef),
    ]);
    audioState.currentTrack = firstTrack;
    audioState.queue = [firstTrack, secondTrack];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length, 0);

    audioState.currentTrack = secondTrack;
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);
    assert.equal(
        engine.loadCalls[0]?.args[0],
        "blob:https://soundspan.test/second",
    );

    firstAccess.resolve({
        kind: "play",
        url: "blob:https://soundspan.test/first-too-late",
        release: () => firstReleases++,
    });
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);
    assert.equal(firstReleases, 1);

    hookRuntime.unmount();
    assert.equal(secondReleases, 1);
});

test("a terminal offline error releases the active device-file playback lease", async (t) => {
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(
        globalThis,
        "navigator",
    );
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: { onLine: false },
    });
    t.after(() => {
        if (navigatorDescriptor) {
            Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
        } else {
            Reflect.deleteProperty(globalThis, "navigator");
        }
    });

    const track = makeTrack("yt:offline-file", {
        streamSource: "youtube",
        youtubeVideoId: "offline-file",
    });
    const ref = "fsa1:user:offline" as DeviceAudioVaultRef;
    let releases = 0;
    const restoreVault = installDeviceAudioVaultFactory(() =>
        fakeDeviceAudioVault(
            async ({ ownerId, authGeneration }) =>
                ({
                    ownerId,
                    authGeneration,
                    storage: {
                        kind: "desktop-directory",
                        label: "Test music",
                    },
                    retain: async () => {
                        throw new Error("retain is not used by playback");
                    },
                    access: async () => ({
                        kind: "play" as const,
                        url: "blob:https://soundspan.test/offline",
                        release: () => {
                            releases += 1;
                        },
                    }),
                }) as unknown as DeviceAudioVaultSession,
        ),
    );
    t.after(restoreVault);
    setDeviceOfflineRuntimeState("user-1", [
        managedReadyRecord("user-1", "offline-key", track, ref),
    ]);
    audioState.currentTrack = track;
    audioState.queue = [track];

    renderOrchestrator();
    await flushAsync();
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "blob:https://soundspan.test/offline",
    );

    engine.emit("loaderror", {
        error: new TypeError("network disconnected"),
        code: "MEDIA_ERR_NETWORK",
        recoverable: false,
    });
    await flushAsync(10);
    assert.equal(releases, 1);
});

test("next-track preload transfers its ready device file without a second storage read", async (t) => {
    const currentTrack = makeTrack("current-network");
    const nextTrack = makeTrack("yt:preloaded-file", {
        streamSource: "youtube",
        youtubeVideoId: "preloaded-file",
    });
    const followingNetworkTrack = makeTrack("yt:following-network", {
        streamSource: "youtube",
        youtubeVideoId: "following-network",
    });
    const nextRef = "fsa1:user:preload" as DeviceAudioVaultRef;
    let releases = 0;
    let accesses = 0;
    const session = {
        ownerId: "user-1",
        authGeneration: 0,
        storage: { kind: "desktop-directory", label: "Test music" },
        retain: async () => {
            throw new Error("retain is not used by playback");
        },
        access: async () => {
            accesses++;
            return {
                kind: "play" as const,
                url: "blob:https://soundspan.test/preload",
                release: () => releases++,
            };
        },
    } as unknown as DeviceAudioVaultSession;
    const restoreVault = installDeviceAudioVaultFactory(() =>
        fakeDeviceAudioVault(async ({ authGeneration }) => ({
            ...session,
            authGeneration,
        })),
    );
    t.after(restoreVault);
    setDeviceOfflineRuntimeState("user-1", [
        managedReadyRecord("user-1", "preload-key", nextTrack, nextRef),
    ]);
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, nextTrack, followingNetworkTrack];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();

    assert.deepEqual(engine.preloadCalls, [
        { url: "blob:https://soundspan.test/preload", format: "mp4" },
    ]);
    assert.equal(releases, 0);

    audioState.currentTrack = nextTrack;
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync();

    assert.equal(engine.preloadCalls.length, 1);
    assert.equal(accesses, 1);
    assert.equal(releases, 0);
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "blob:https://soundspan.test/preload",
    );
    hookRuntime.unmount();
    assert.equal(releases, 1);
});

test("stale downloaded metadata cannot reopen a network YouTube preload", async () => {
    const currentTrack = makeTrack("current-before-stale-copy");
    const staleTrack = makeTrack("yt:stale-copy", {
        streamSource: "youtube",
        youtubeVideoId: "stale-copy",
    });
    const staleRecord = managedReadyRecord(
        "user-1",
        "stale-copy-key",
        staleTrack,
        "fsa1:user:stale-copy" as DeviceAudioVaultRef,
    );
    delete staleRecord.mediaRef;
    setDeviceOfflineRuntimeState("user-1", [staleRecord]);
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, staleTrack];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();

    assert.equal(engine.preloadCalls.length, 0);
});

test("a recoverable device-file error cannot reopen a network YouTube preload", async (t) => {
    const currentTrack = makeTrack("current-before-unavailable-copy");
    const unavailableTrack = makeTrack("yt:unavailable-copy", {
        streamSource: "youtube",
        youtubeVideoId: "unavailable-copy",
    });
    const unavailableRef = "fsa1:user:unavailable-copy" as DeviceAudioVaultRef;
    const session = {
        ownerId: "user-1",
        authGeneration: 0,
        storage: { kind: "desktop-directory", label: "Test music" },
        retain: async () => {
            throw new Error("retain is not used by playback");
        },
        access: async () => {
            throw new DeviceAudioVaultError(
                "permission_required",
                "Directory permission is no longer available",
                "user-action",
            );
        },
    } as unknown as DeviceAudioVaultSession;
    const restoreVault = installDeviceAudioVaultFactory(() =>
        fakeDeviceAudioVault(async ({ authGeneration }) => ({
            ...session,
            authGeneration,
        })),
    );
    t.after(restoreVault);
    setDeviceOfflineRuntimeState("user-1", [
        managedReadyRecord(
            "user-1",
            "unavailable-copy-key",
            unavailableTrack,
            unavailableRef,
        ),
    ]);
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, unavailableTrack];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();

    assert.equal(engine.preloadCalls.length, 0);
});

test("a late resolved preload cannot replace a newer managed device copy", async (t) => {
    const currentTrack = makeTrack("current-before-preload-race");
    const firstTrack = makeTrack("yt:first-preload-race", {
        streamSource: "youtube",
        youtubeVideoId: "first-preload-race",
    });
    const secondTrack = makeTrack("yt:second-preload-race", {
        streamSource: "youtube",
        youtubeVideoId: "second-preload-race",
    });
    const firstRef = "fsa1:user:first-preload-race" as DeviceAudioVaultRef;
    const secondRef = "fsa1:user:second-preload-race" as DeviceAudioVaultRef;
    const firstAccess = deferred<DeviceAudioPlayResult>();
    const session = {
        ownerId: "user-1",
        authGeneration: 0,
        storage: { kind: "desktop-directory", label: "Test music" },
        retain: async () => {
            throw new Error("retain is not used by playback");
        },
        access: (input: { ref: DeviceAudioVaultRef }) =>
            input.ref === firstRef
                ? firstAccess.promise
                : Promise.resolve({
                      kind: "play" as const,
                      url: "blob:https://soundspan.test/second-preload-race",
                      release: () => undefined,
                  }),
    } as unknown as DeviceAudioVaultSession;
    const restoreVault = installDeviceAudioVaultFactory(() =>
        fakeDeviceAudioVault(async ({ authGeneration }) => ({
            ...session,
            authGeneration,
        })),
    );
    t.after(restoreVault);
    setDeviceOfflineRuntimeState("user-1", [
        managedReadyRecord(
            "user-1",
            "first-preload-race-key",
            firstTrack,
            firstRef,
        ),
        managedReadyRecord(
            "user-1",
            "second-preload-race-key",
            secondTrack,
            secondRef,
        ),
    ]);
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack, firstTrack, secondTrack];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();
    firstAccess.resolve({
        kind: "play",
        url: "blob:https://soundspan.test/first-preload-race",
        release: () => undefined,
    });
    await Promise.resolve();
    await Promise.resolve();

    audioState.currentTrack = firstTrack;
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync();

    assert.deepEqual(engine.preloadCalls, [
        {
            url: "blob:https://soundspan.test/second-preload-race",
            format: "mp4",
        },
    ]);
});

test("offline playback failure pauses once without cascading through the queue", async (t) => {
    mock.timers.enable();
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(
        globalThis,
        "navigator",
    );
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: { onLine: false },
    });
    t.after(() => {
        if (navigatorDescriptor) {
            Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
        } else {
            Reflect.deleteProperty(globalThis, "navigator");
        }
    });

    const tracks = [
        makeTrack("offline-1", {
            streamSource: "youtube",
            youtubeVideoId: "offline-video-1",
        }),
        makeTrack("offline-2", {
            streamSource: "youtube",
            youtubeVideoId: "offline-video-2",
        }),
    ];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();
    engine.emit("loaderror", {
        error: new TypeError("network disconnected"),
        code: "MEDIA_ERR_NETWORK",
        recoverable: false,
    });
    engine.emit("playerror", {
        error: new TypeError("network still disconnected"),
        code: "MEDIA_ERR_NETWORK",
        recoverable: false,
    });
    await flushAsync(10);
    mock.timers.tick(10_000);
    await flushAsync();

    assert.equal(controlCalls.next, 0);
    assert.equal(playbackState.isPlaying, false);
    assert.equal(playbackState.isBuffering, false);
    assert.ok(toastErrors.length <= 1);
    if (toastErrors[0]) {
        assert.match(toastErrors[0], /не в сети/i);
        assert.doesNotMatch(toastErrors[0], /Пробуем следующий трек/i);
    }
    assert.doesNotMatch(toastErrors.join(" "), /multiple tracks failed/i);
});

test("YouTube provider challenge preserves the queue without probing more tracks", async () => {
    mock.timers.enable();
    enableWindowMetrics();
    playbackState.isPlaying = true;
    const failedTrack = makeTrack("provider-challenge-track", {
        title: "Temporarily blocked track",
        streamSource: "youtube",
        youtubeVideoId: "challenge01",
    });
    audioState.currentTrack = failedTrack;
    audioState.queue = [failedTrack, makeTrack("local-fallback")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("loaderror", {
        error: new Error("provider_challenge"),
        code: "4",
        recoverable: false,
    });
    await flushAsync(10);
    mock.timers.tick(10_000);
    await flushAsync();

    assert.equal(controlCalls.next, 0);
    assert.equal(engine.reloadCalls, 0);
    assert.equal(engine.stopCalls, 1);
    assert.equal(apiCalls.recoverUnavailableYtMusicTrack.length, 0);
    assert.equal(playbackState.isPlaying, false);
    assert.equal(playbackState.isBuffering, false);
    assert.ok(toastErrors.length <= 1);
    if (toastErrors[0]) {
        assert.doesNotMatch(toastErrors[0], /Пробуем следующий трек/i);
        assert.match(toastErrors[0], /очередь сохранена/i);
    }
    assert.ok(
        getServerSignalEvents("player.playback_error").some(
            (event) =>
                (event.fields as Record<string, unknown> | undefined)?.stage ===
                "fatal_after_recovery",
        ),
        JSON.stringify(apiCalls.reportPlaybackClientMetric),
    );
    assert.ok(
        getServerSignalEvents("player.playback_error").every(
            (event) =>
                typeof (event.fields as Record<string, unknown> | undefined)
                    ?.playbackRunId === "string",
        ),
        "incidents must use an anonymous playback run rather than listening-session identity",
    );
});

for (const wasLoaded of [false, true]) {
    test(`generic media error plus failed provider probe preserves the YouTube queue (loaded=${wasLoaded})`, async () => {
        mock.timers.enable();
        enableWindowMetrics();
        const notificationModule = await import("sonner");
        notificationModule.toast.error("harness-probe");
        assert.deepEqual(
            toastErrors,
            ["harness-probe"],
            "notification mock must intercept the loaded module",
        );
        toastErrors.length = 0;
        createRequire(import.meta.url)("sonner").toast.error("commonjs-probe");
        assert.deepEqual(
            toastErrors,
            ["commonjs-probe"],
            "CommonJS notification mock must intercept the loaded module",
        );
        toastErrors.length = 0;
        const track = makeTrack("probe-failed", {
            streamSource: "youtube",
            youtubeVideoId: "challenge01",
            artist: { name: "Test artist" },
        });
        audioState.currentTrack = track;
        audioState.queue = [
            track,
            makeTrack("next-provider", {
                streamSource: "youtube",
                youtubeVideoId: "challenge02",
            }),
        ];
        playbackState.isPlaying = true;
        recoverUnavailableYtMusicTrackImpl = async () => {
            throw new Error("HTTP 503");
        };
        renderOrchestrator();
        await flushAsync();
        mock.timers.tick(1_250);
        await flushAsync();
        assert.equal(
            engine.loadCalls.length,
            1,
            "source load must start before its failure",
        );
        if (wasLoaded) {
            engine.emit("load", { durationSec: 180 });
            await flushAsync();
        }
        engine.emit("loaderror", {
            error: new Error("MEDIA_ERR_SRC_NOT_SUPPORTED"),
            code: "4",
            recoverable: false,
        });
        await flushAsync(40);
        mock.timers.tick(10_000);
        await flushAsync();
        assert.equal(apiCalls.recoverUnavailableYtMusicTrack.length, 1);
        assert.equal(controlCalls.next, 0);
        assert.equal(audioState.currentTrack?.id, track.id);
        assert.equal(playbackState.isPlaying, false);
        assert.equal(playbackState.isBuffering, false);
        assert.match(toastErrors.join(" "), /очередь сохранена/i);
        rerenderOrchestrator();
        await flushAsync();
        const playsBeforeRetry = engine.playCalls;
        // The real Retry button clears the visible error before resume().
        transitionPlaybackMachine("IDLE");
        playbackState.isPlaying = true;
        rerenderOrchestrator();
        await flushAsync();
        assert.equal(
            engine.reloadCalls + engine.loadCalls.length,
            2,
            "manual retry must reacquire or reload the failed source",
        );
        engine.emit("load", { durationSec: 180 });
        await flushAsync();
        assert.ok(engine.playCalls > playsBeforeRetry);
        assert.equal(audioState.currentTrack?.id, track.id);
        assert.equal(controlCalls.next, 0);
        engine.emit("end");
        await flushAsync();
        assert.equal(
            controlCalls.next,
            1,
            "a recovered source must still advance at its natural end",
        );
    });
}

test("offline load timeout stops without retrying or advancing the queue", async (t) => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(
        globalThis,
        "navigator",
    );
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: { onLine: false },
    });
    t.after(() => {
        if (navigatorDescriptor) {
            Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
        } else {
            Reflect.deleteProperty(globalThis, "navigator");
        }
    });

    const failedTrack = makeTrack("offline-timeout");
    audioState.currentTrack = failedTrack;
    audioState.queue = [failedTrack, makeTrack("must-not-autoskip")];
    playbackState.isPlaying = true;

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);

    mock.timers.tick(20_000);
    await flushAsync();
    mock.timers.tick(350);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);

    mock.timers.tick(25_000);
    await flushAsync();
    assert.equal(controlCalls.next, 0);
    assert.equal(playbackState.isPlaying, false);
    assert.equal(playbackState.isBuffering, false);
    assert.equal(playbackMachine.state, "ERROR");
    assert.ok(toastErrors.length <= 1);
});

test("foreground preserves a failed background YouTube selection until manual Retry or Next", async () => {
    mock.timers.enable();
    resetForegroundRecoveryThrottle();
    const visibilityDocument = installVisibilityDocument();
    const tracks = [
        makeTrack("playing-a"),
        makeTrack("failed-b", {
            streamSource: "youtube",
            youtubeVideoId: "challenge01",
            artist: { name: "Test artist" },
        }),
        makeTrack("next-c"),
    ];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;
    playbackState.isPlaying = true;
    recoverUnavailableYtMusicTrackImpl = async () => {
        throw new Error("HTTP 503");
    };
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    await flushAsync();
    visibilityDocument.dispatchVisibility("hidden");
    writePlaybackAdvanceOrigin("manual", tracks[0].id);
    selectTrack(tracks, 1);
    await flushAsync();
    mock.timers.tick(3_000);
    await flushAsync();
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "https://stream.test/yt/challenge01",
    );

    const failSource = async () => {
        engine.playing = false;
        engine.emit("loaderror", {
            error: new Error("MEDIA_ERR_SRC_NOT_SUPPORTED"),
            code: "4",
            recoverable: false,
        });
        await flushAsync(40);
        assert.equal(playbackMachine.state, "ERROR");
        assert.equal(playbackState.isPlaying, false);
    };
    await failSource();
    assert.equal(apiCalls.recoverUnavailableYtMusicTrack.length, 1);
    const plays = engine.playCalls;
    const loads = engine.loadCalls.length + engine.reloadCalls;
    visibilityDocument.dispatchVisibility("visible");
    mock.timers.tick(301);
    await flushAsync();
    assert.equal(engine.playCalls, plays);
    assert.equal(engine.loadCalls.length + engine.reloadCalls, loads);
    assert.equal(controlCalls.next, 0);
    assert.equal(playbackMachine.state, "ERROR");
    assert.equal(playbackState.isBuffering, false);
    assert.equal(audioState.currentTrack?.id, tracks[1].id);

    // Retry clears the visible error before resuming the same track.
    transitionPlaybackMachine("IDLE");
    playbackState.isPlaying = true;
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length + engine.reloadCalls, loads + 1);
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "https://stream.test/yt/challenge01",
    );
    await failSource();
    writePlaybackAdvanceOrigin("manual", tracks[1].id);
    playbackState.isPlaying = true;
    selectTrack(tracks, 2);
    await flushAsync();
    assert.equal(
        engine.loadCalls.at(-1)?.args[0],
        "https://stream.test/direct/next-c",
    );
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    await flushAsync();
    assert.equal(playbackMachine.state, "PLAYING");
    assert.equal(audioState.currentTrack?.id, tracks[2].id);
});

test("foreground visibility does not bypass a tripped failure breaker", async () => {
    mock.timers.enable();
    const visibilityDocument = installVisibilityDocument();
    const tracks = [
        makeTrack("breaker-1"),
        makeTrack("breaker-2"),
        makeTrack("breaker-3"),
        makeTrack("breaker-4"),
    ];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });

    await emitFatalLoadError();
    mock.timers.tick(1_201);
    await flushAsync();
    assert.equal(controlCalls.next, 1);

    audioState.currentTrack = tracks[1];
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await emitFatalLoadError();
    mock.timers.tick(1_201);
    await flushAsync();
    assert.equal(controlCalls.next, 2);

    audioState.currentTrack = tracks[2];
    audioState.currentIndex = 2;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await emitFatalLoadError();
    mock.timers.tick(1_201);
    await flushAsync();
    assert.equal(controlCalls.next, 2);

    visibilityDocument.dispatchVisibility("hidden");
    visibilityDocument.dispatchVisibility("visible");

    await emitFatalLoadError();
    mock.timers.tick(1_201);
    await flushAsync();
    assert.equal(controlCalls.next, 2);
    assert.equal(isPlaybackAutoRestartSuppressed(), true);
});

test("three play events without playback progress trip the error breaker", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("failed-play-1"),
        makeTrack("failed-play-2"),
        makeTrack("failed-play-3"),
        makeTrack("unreached-track"),
    ];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    for (let index = 0; index < 3; index += 1) {
        await failPlayingTrack();

        if (index < 2) {
            selectTrack(tracks, index + 1);
            await flushAsync();
        }
    }

    assert.equal(controlCalls.next, 2);
});

test("a manual selection rejects a late failure from its superseded occurrence", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("manual-stale-1"),
        makeTrack("manual-stale-2"),
        makeTrack("manual-fresh"),
        makeTrack("manual-next"),
    ];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    await failPlayingTrack();
    selectTrack(tracks, 1);
    await flushAsync();
    await failPlayingTrack();
    assert.equal(controlCalls.next, 2);

    writePlaybackReplacementIntent(tracks[1].id);
    await emitFatalLoadError();
    assert.equal(
        loggerCalls.warn.some((args) =>
            String(args[0]).includes("circuit breaker tripped"),
        ),
        false,
    );
    assert.doesNotMatch(toastErrors.join(" "), /multiple tracks failed/i);

    selectTrack(tracks, 2);
    await flushAsync();
    await failPlayingTrack();
    assert.equal(controlCalls.next, 3);
    assert.equal(isPlaybackAutoRestartSuppressed(), false);
});

test("listen-together host error advances preserve consecutive failures until the breaker trips", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("lt-host-failure-1"),
        makeTrack("lt-host-failure-2"),
        makeTrack("lt-host-failure-3"),
        makeTrack("lt-host-unreached"),
    ];
    listenTogetherSnapshot = { groupId: "lt-host-breaker", isHost: true };
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    for (let index = 0; index < 3; index += 1) {
        await failPlayingTrack();
        if (index < 2) {
            if (index === 0) mock.timers.tick(31_000);
            await applyListenTogetherResume(tracks, index + 1);
        }
    }

    assert.deepEqual(listenTogetherHostTrackOperations, ["next", "next"]);
    assert.ok(
        loggerCalls.warn.some((args) =>
            String(args[0]).includes("circuit breaker tripped"),
        ),
    );
});

test("listen-together follower resync preserves consecutive failures until the breaker trips", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("lt-follower-failure-1"),
        makeTrack("lt-follower-failure-2"),
        makeTrack("lt-follower-failure-3"),
        makeTrack("lt-follower-unreached"),
    ];
    listenTogetherSnapshot = {
        groupId: "lt-follower-breaker",
        isHost: false,
    };
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    for (let index = 0; index < 3; index += 1) {
        await failPlayingTrack();
        if (index < 2) {
            await applyListenTogetherResume(tracks, index + 1);
        }
    }

    assert.deepEqual(listenTogetherResyncCalls, [
        "lt-follower-breaker",
        "lt-follower-breaker",
    ]);
    assert.ok(
        loggerCalls.warn.some((args) =>
            String(args[0]).includes("circuit breaker tripped"),
        ),
    );
    assert.equal(playbackState.isBuffering, false);
    assert.equal(playbackMachine.state, "READY");
    assert.equal(isPlaybackAutoRestartSuppressed(), true);
});

test("same-track follower recoveries confirm progress after every fatal error", async () => {
    mock.timers.enable();
    const track = makeTrack("lt-follower-same-track-recovery");
    listenTogetherSnapshot = {
        groupId: "lt-follower-same-track-recovery",
        isHost: false,
    };
    audioState.currentTrack = track;
    audioState.queue = [track, makeTrack("lt-follower-next")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 0 });
    engine.emit("timeupdate", { timeSec: 0.5 });

    for (const baselineSeconds of [10, 20, 30]) {
        await emitFatalLoadError();
        mock.timers.tick(1_201);
        await flushAsync();
        engine.emit("load", { durationSec: 210 });
        engine.playing = true;
        engine.emit("timeupdate", { timeSec: baselineSeconds });
        engine.emit("timeupdate", { timeSec: baselineSeconds + 0.5 });
    }

    assert.deepEqual(listenTogetherResyncCalls, [
        "lt-follower-same-track-recovery",
        "lt-follower-same-track-recovery",
        "lt-follower-same-track-recovery",
    ]);
    assert.equal(
        loggerCalls.warn.some((args) =>
            String(args[0]).includes("circuit breaker tripped"),
        ),
        false,
    );
    assert.equal(isPlaybackAutoRestartSuppressed(), false);
});

test("fresh host media resets two follower failures before the next failure", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("lt-follower-prior-1"),
        makeTrack("lt-follower-prior-2"),
        makeTrack("lt-follower-resynced"),
        makeTrack("lt-follower-host-selection"),
        makeTrack("lt-follower-after-host-selection"),
    ];
    listenTogetherSnapshot = {
        groupId: "lt-follower-fresh-host-media",
        isHost: false,
    };
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    await failPlayingTrack();
    await applyListenTogetherResume(tracks, 1);
    await failPlayingTrack();
    await applyListenTogetherResume(tracks, 2);

    await applyListenTogetherResume(tracks, 3);
    await failPlayingTrack();

    assert.deepEqual(listenTogetherResyncCalls, [
        "lt-follower-fresh-host-media",
        "lt-follower-fresh-host-media",
        "lt-follower-fresh-host-media",
    ]);
    assert.equal(
        loggerCalls.warn.some((args) =>
            String(args[0]).includes("circuit breaker tripped"),
        ),
        false,
    );
});

test("manual host selection overrides an outstanding error advance", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("lt-overlap-error-source"),
        makeTrack("lt-overlap-auto-target"),
        makeTrack("lt-overlap-manual-target"),
        makeTrack("lt-overlap-after-manual"),
        makeTrack("lt-overlap-unreached"),
    ];
    listenTogetherSnapshot = { groupId: "lt-overlap", isHost: true };
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    await failPlayingTrack();
    await applyManualListenTogetherSelection(tracks, 2);
    await failPlayingTrack();
    await applyListenTogetherResume(tracks, 3);
    await failPlayingTrack();

    assert.deepEqual(listenTogetherHostTrackOperations, [
        "next",
        "next",
        "next",
    ]);
    assert.equal(
        loggerCalls.warn.some((args) =>
            String(args[0]).includes("circuit breaker tripped"),
        ),
        false,
    );
});

test("manual listen-together track changes still reset prior failures", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("lt-before-manual-1"),
        makeTrack("lt-before-manual-2"),
        makeTrack("lt-before-manual-3"),
        makeTrack("lt-manual-selection"),
        makeTrack("lt-after-manual"),
    ];
    listenTogetherSnapshot = { groupId: "lt-manual-reset", isHost: true };
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    for (let index = 0; index < 2; index += 1) {
        await failPlayingTrack();
        await applyListenTogetherResume(tracks, index + 1);
    }

    await applyManualListenTogetherSelection(tracks, 3);
    await failPlayingTrack();

    assert.deepEqual(listenTogetherHostTrackOperations, [
        "next",
        "next",
        "next",
    ]);
    assert.equal(
        loggerCalls.warn.some((args) =>
            String(args[0]).includes("circuit breaker tripped"),
        ),
        false,
    );
});

test("confirmed playback progress resets prior consecutive errors", async () => {
    mock.timers.enable();
    const tracks = [
        makeTrack("failed-before-progress-1"),
        makeTrack("failed-before-progress-2"),
        makeTrack("progress-then-failure"),
        makeTrack("next-after-progress"),
    ];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();

    for (let index = 0; index < 2; index += 1) {
        await failPlayingTrack();
        selectTrack(tracks, index + 1);
        await flushAsync();
    }

    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 0.5 });
    engine.emit("timeupdate", { timeSec: 1 });
    await emitFatalLoadError();
    mock.timers.tick(1_201);
    await flushAsync();

    assert.equal(controlCalls.next, 3);
});

test("foreground recovery directly advances an unhandled ended music track", async () => {
    const visibilityDocument = installVisibilityDocument();
    audioState.playbackType = null;
    audioState.currentTrack = null;
    audioState.queue = [];

    renderOrchestrator();
    await flushAsync();

    const endedTrack = makeTrack("background-ended");
    audioState.playbackType = "track";
    audioState.currentTrack = endedTrack;
    audioState.queue = [endedTrack, makeTrack("background-next")];
    playbackState.isPlaying = true;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    await flushAsync();

    visibilityDocument.dispatchVisibility("hidden");
    engine.trackEnded = true;
    engine.playing = false;
    visibilityDocument.dispatchVisibility("visible");
    await flushAsync();

    assert.equal(controlCalls.next, 1);
    assert.equal(engine.notifyTrackEndedCalls, 0);
});

for (const pauseTiming of ["hidden", "recovery-delay"] as const) {
    test(`foreground recovery preserves explicit pause during ${pauseTiming}`, async () => {
        mock.timers.enable();
        resetForegroundRecoveryThrottle();
        const visibilityDocument = installVisibilityDocument();
        playbackState.isPlaying = true;
        audioState.currentTrack = makeTrack("explicit-hidden-pause");
        audioState.queue = [audioState.currentTrack];
        renderOrchestrator();
        await flushAsync();
        engine.emit("load", { durationSec: 210 });
        engine.playing = true;
        engine.emit("play");
        engine.emit("timeupdate", { timeSec: 12 });
        await flushAsync();
        visibilityDocument.dispatchVisibility("hidden");
        mock.timers.tick(3000);
        engine.playing = false;
        if (pauseTiming === "recovery-delay")
            visibilityDocument.dispatchVisibility("visible");
        recordExplicitPlaybackPause();
        playbackState.isPlaying = false;
        rerenderOrchestrator();
        await flushAsync();
        engine.emit("pause");
        await flushAsync();
        const callsBeforeForeground = engine.playCalls;
        if (pauseTiming === "hidden")
            visibilityDocument.dispatchVisibility("visible");
        mock.timers.tick(301);
        await flushAsync();
        assert.equal(engine.playCalls, callsBeforeForeground);
        assert.equal(engine.playing, false);
    });
}

for (const resumedAfterPause of [false, true]) {
    test(`foreground does not duplicate buffered background recovery after explicit resume=${resumedAfterPause}`, async () => {
        mock.timers.enable();
        resetForegroundRecoveryThrottle();
        runtimeEngineMode = "native";
        const visibilityDocument = installVisibilityDocument();
        playbackState.isPlaying = true;
        audioState.currentTrack = makeTrack("external-buffered-pause");
        audioState.queue = [audioState.currentTrack];
        renderOrchestrator();
        await flushAsync();
        engine.emit("load", { durationSec: 210 });
        engine.playing = true;
        engine.emit("play");
        engine.emit("timeupdate", { timeSec: 12 });
        await flushAsync();
        visibilityDocument.dispatchVisibility("hidden");
        if (resumedAfterPause) {
            recordExplicitPlaybackPause();
            recordExplicitPlaybackResume();
        }
        engine.playing = false;
        engine.bufferedAheadSec = 180;
        engine.emit("pause");
        mock.timers.tick(3000);
        await flushAsync();
        mock.timers.tick(450);
        await flushAsync();
        assert.equal(engine.reloadCalls, 1);
        engine.emit("load", { durationSec: 210 });
        await flushAsync();
        assert.equal(engine.playing, true);
        const before = engine.playCalls;
        visibilityDocument.dispatchVisibility("visible");
        mock.timers.tick(301);
        await flushAsync();
        assert.equal(engine.playCalls, before);
    });
}

test("play synchronization on an already playing source does not swallow a later background pause", async () => {
    mock.timers.enable();
    runtimeEngineMode = "native";
    const visibilityDocument = installVisibilityDocument();
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("resynced-background-pause");
    audioState.queue = [audioState.currentTrack];
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 12 });
    await flushAsync();

    // Repeat changes rerun control synchronization. Native play() is a no-op
    // while already playing, so it does not emit another play event.
    const playsBeforeSync = engine.playCalls;
    audioState.repeatMode = "all";
    rerenderOrchestrator();
    await flushAsync();
    assert.ok(engine.playCalls > playsBeforeSync);
    mock.timers.tick(20000);
    await flushAsync();
    assert.equal(engine.reloadCalls, 0);
    visibilityDocument.dispatchVisibility("hidden");
    engine.playing = false;
    engine.bufferedAheadSec = 180;
    engine.emit("pause");
    mock.timers.tick(1500);
    await flushAsync();
    mock.timers.tick(450);
    await flushAsync();
    assert.equal(engine.reloadCalls, 1);
    assert.equal(playbackState.isPlaying, true);
});

test("newly loaded source can end immediately after an advance", async () => {
    const tracks = [
        makeTrack("immediate-end-1"),
        makeTrack("immediate-end-2"),
        makeTrack("immediate-end-3"),
    ];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("end");
    assert.equal(controlCalls.next, 1);

    audioState.currentTrack = tracks[1];
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("end");

    assert.equal(controlCalls.next, 2);
});

test("late Auto Match continuation advances from the rerendered shuffled queue", async () => {
    let commitQueueMutation!: (mutation: VibeQueueMutationKind) => void;
    let resolveVibe!: (result: {
        success: boolean;
        trackCount: number;
    }) => void;
    startVibeModeImpl = (options) =>
        new Promise((resolve) => {
            commitQueueMutation = (mutation) => {
                if (!options?.queueCommitToken) return;
                options.onLocalQueueCommit?.({
                    token: options.queueCommitToken,
                    mutation,
                });
            };
            resolveVibe = resolve;
        });
    const seed = makeTrack("late-vibe-seed", {
        streamSource: "youtube",
        youtubeVideoId: "AAAAAAAAAAA",
    });
    audioState.queue = [makeTrack("played-0"), seed, makeTrack("played-2")];
    audioState.currentTrack = seed;
    audioState.currentIndex = 1;
    audioState.isShuffle = true;
    audioState.shuffleIndices = [2, 0, 1];

    renderOrchestrator();
    await flushAsync();
    assert.equal(controlCalls.startVibeMode, 1);
    engine.emit("load", { durationSec: 210 });
    engine.emit("end");
    await flushAsync();
    assert.equal(controlCalls.next, 0);

    commitQueueMutation("append");
    audioState.queue = [...audioState.queue, makeTrack("provider-next")];
    audioState.shuffleIndices = [2, 0, 1, 3];
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(controlCalls.next, 0);

    resolveVibe({ success: true, trackCount: 1 });
    await flushAsync();
    assert.equal(controlCalls.next, 1);
});

test("late Audio-DNA continuation advances after replacing a longer queue", async () => {
    let commitQueueMutation!: (mutation: VibeQueueMutationKind) => void;
    let resolveVibe!: (result: {
        success: boolean;
        trackCount: number;
    }) => void;
    startVibeModeImpl = (options) =>
        new Promise((resolve) => {
            commitQueueMutation = (mutation) => {
                if (!options?.queueCommitToken) return;
                options.onLocalQueueCommit?.({
                    token: options.queueCommitToken,
                    mutation,
                });
            };
            resolveVibe = resolve;
        });
    const originalQueue = Array.from({ length: 60 }, (_, index) =>
        makeTrack(`long-queue-${index}`),
    );
    const seed = originalQueue[59];
    audioState.queue = originalQueue;
    audioState.currentTrack = seed;
    audioState.currentIndex = 59;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("end");
    await flushAsync();

    commitQueueMutation("replace");
    audioState.queue = [
        seed,
        ...Array.from({ length: 50 }, (_, index) =>
            makeTrack(`dna-next-${index}`),
        ),
    ];
    audioState.currentIndex = 0;
    rerenderOrchestrator();
    await flushAsync();

    assert.equal(controlCalls.next, 0);
    resolveVibe({ success: true, trackCount: 50 });
    await flushAsync();
    assert.equal(controlCalls.next, 1);
});

test("late Auto Match continuation does not advance a manually selected duplicate track", async () => {
    let resolveVibe!: (result: {
        success: boolean;
        trackCount: number;
    }) => void;
    startVibeModeImpl = () =>
        new Promise((resolve) => {
            resolveVibe = resolve;
        });
    const earlierDuplicate = makeTrack("duplicate-vibe-seed", {
        title: "Earlier occurrence",
    });
    const endingDuplicate = makeTrack("duplicate-vibe-seed", {
        title: "Ending occurrence",
    });
    audioState.queue = [
        earlierDuplicate,
        makeTrack("played-middle"),
        endingDuplicate,
    ];
    audioState.currentTrack = endingDuplicate;
    audioState.currentIndex = 2;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("end");
    await flushAsync();
    assert.equal(controlCalls.next, 0);

    audioState.queue = [...audioState.queue];
    audioState.currentTrack = earlierDuplicate;
    audioState.currentIndex = 0;
    rerenderOrchestrator();
    await flushAsync();

    resolveVibe({ success: false, trackCount: 0 });
    await flushAsync();
    assert.equal(controlCalls.next, 0);
});

test("successful late Auto Match cannot adopt a manually selected duplicate in a replaced queue", async () => {
    let reportForeignQueueCommit!: () => void;
    let resolveVibe!: (result: {
        success: boolean;
        trackCount: number;
    }) => void;
    startVibeModeImpl = (options) =>
        new Promise((resolve) => {
            reportForeignQueueCommit = () => {
                options?.onLocalQueueCommit?.({
                    token: {},
                    mutation: "replace",
                });
            };
            resolveVibe = resolve;
        });
    const earlierDuplicate = makeTrack("duplicate-success-seed", {
        title: "Earlier occurrence",
    });
    const endingDuplicate = makeTrack("duplicate-success-seed", {
        title: "Ending occurrence",
    });
    audioState.queue = [
        earlierDuplicate,
        makeTrack("success-middle"),
        endingDuplicate,
    ];
    audioState.currentTrack = endingDuplicate;
    audioState.currentIndex = 2;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("end");
    await flushAsync();

    audioState.queue = [...audioState.queue];
    audioState.currentTrack = earlierDuplicate;
    audioState.currentIndex = 0;
    rerenderOrchestrator();
    await flushAsync();

    reportForeignQueueCommit();
    resolveVibe({ success: true, trackCount: 1 });
    await flushAsync();
    assert.equal(controlCalls.next, 0);
});

test("late Auto Match resolution cannot advance after the player unmounts", async () => {
    let resolveVibe!: (result: {
        success: boolean;
        trackCount: number;
    }) => void;
    startVibeModeImpl = () =>
        new Promise((resolve) => {
            resolveVibe = resolve;
        });
    const seed = makeTrack("unmounted-vibe-seed");
    audioState.queue = [seed];
    audioState.currentTrack = seed;
    audioState.currentIndex = 0;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("end");
    await flushAsync();

    hookRuntime.unmount();
    resolveVibe({ success: false, trackCount: 0 });
    await flushAsync();

    assert.equal(controlCalls.next, 0);
});

test("unrelated queue replacement does not satisfy a pending Auto Match request", async () => {
    advanceQueueRequiresCapturedNext = true;
    let resolveVibe!: (result: {
        success: boolean;
        trackCount: number;
    }) => void;
    startVibeModeImpl = () =>
        new Promise((resolve) => {
            resolveVibe = resolve;
        });
    const seed = makeTrack("pending-vibe-seed", {
        streamSource: "youtube",
        youtubeVideoId: "BBBBBBBBBBB",
    });
    audioState.queue = [seed];
    audioState.currentTrack = seed;
    audioState.currentIndex = 0;

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("end");
    await flushAsync();

    audioState.queue = [seed, makeTrack("manually-added")];
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(controlCalls.next, 0);

    resolveVibe({ success: false, trackCount: 0 });
    await flushAsync();
    assert.equal(controlCalls.next, 1);
});

test("keeps engine end listeners attached across playback state churn", async () => {
    const tracks = [makeTrack("stable-1"), makeTrack("stable-2")];
    audioState.currentTrack = tracks[0];
    audioState.queue = tracks;
    audioState.repeatMode = "one";

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    const stableEvents = ["timeupdate", "end", "playerror", "play", "pause"];
    const beforeChurn = stableEvents.map((event) => ({
        event,
        on: engine.onCalls.filter((call) => call.event === event).length,
        off: engine.offCalls.filter((call) => call.event === event).length,
    }));

    playbackState.isPlaying = true;
    audioState.repeatMode = "off";
    rerenderOrchestrator();
    engine.emit("end");

    assert.equal(controlCalls.next, 1);
    assert.deepEqual(
        stableEvents.map((event) => ({
            event,
            on: engine.onCalls.filter((call) => call.event === event).length,
            off: engine.offCalls.filter((call) => call.event === event).length,
        })),
        beforeChurn,
    );
});

test("track-end watchdog advances after a lost end event and emits server telemetry", async () => {
    mock.timers.enable();
    enableWindowMetrics();
    playbackState.isPlaying = true;
    const track = makeTrack("watchdog-ended");
    audioState.currentTrack = track;
    audioState.queue = [track, makeTrack("watchdog-next")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.duration = 210;
    engine.currentTime = 209.8;
    engine.actualCurrentTime = 209.8;
    engine.emit("timeupdate", { timeSec: 209.8 });

    engine.playing = false;
    engine.trackEnded = true;
    mock.timers.tick(1_999);
    assert.equal(controlCalls.next, 0);
    mock.timers.tick(1);
    await flushAsync();

    assert.equal(controlCalls.next, 1);
    const signals = getServerSignalEvents("player.track_end_advanced");
    assert.equal(signals.length, 1);
    const sessionId = requireSignalSessionId(
        signals[0]?.fields as Record<string, unknown> | undefined,
    );
    assert.deepEqual(signals[0]?.fields, {
        engineMode: "howler",
        activeEngine: "howler",
        trackId: "watchdog-ended",
        viaWatchdog: true,
        sessionId,
    });
});

test("normal end handling cancels the watchdog and advances only once", async () => {
    mock.timers.enable();
    playbackState.isPlaying = true;
    const track = makeTrack("handled-before-watchdog");
    audioState.currentTrack = track;
    audioState.queue = [track, makeTrack("handled-next")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.duration = 210;
    engine.currentTime = 209.8;
    engine.emit("timeupdate", { timeSec: 209.8 });
    engine.emit("end");

    engine.playing = false;
    engine.trackEnded = true;
    mock.timers.tick(2_000);
    await flushAsync();

    assert.equal(controlCalls.next, 1);
});

test("pause clears an armed track-end watchdog", async () => {
    mock.timers.enable();
    playbackState.isPlaying = true;
    const track = makeTrack("paused-near-end");
    audioState.currentTrack = track;
    audioState.queue = [track, makeTrack("paused-next")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.duration = 210;
    engine.currentTime = 209.8;
    engine.emit("timeupdate", { timeSec: 209.8 });
    engine.emit("pause");

    engine.playing = false;
    engine.trackEnded = true;
    mock.timers.tick(2_000);
    await flushAsync();

    assert.equal(controlCalls.next, 0);
});

test("reports rejected and normally advanced track ends to the server", async () => {
    enableWindowMetrics();
    const track = makeTrack("telemetry-end");
    audioState.currentTrack = track;
    audioState.queue = [track, makeTrack("telemetry-next")];

    renderOrchestrator();
    engine.emit("end");
    await flushAsync();

    const rejected = getServerSignalEvents("player.track_end_rejected");
    assert.equal(rejected.length, 1);
    const rejectedSessionId = requireSignalSessionId(
        rejected[0]?.fields as Record<string, unknown> | undefined,
    );
    assert.deepEqual(rejected[0]?.fields, {
        engineMode: "howler",
        activeEngine: "howler",
        reason: "engine_source_loading",
        currentTrackId: "telemetry-end",
        activeEngineTrackId: null,
        activeLoadId: -1,
        sessionId: rejectedSessionId,
    });

    engine.emit("load", { durationSec: 210 });
    engine.emit("end");
    await flushAsync();

    const advanced = getServerSignalEvents("player.track_end_advanced");
    assert.equal(advanced.length, 1);
    const advancedSessionId = requireSignalSessionId(
        advanced[0]?.fields as Record<string, unknown> | undefined,
    );
    assert.equal(advancedSessionId, rejectedSessionId);
    assert.deepEqual(advanced[0]?.fields, {
        engineMode: "howler",
        activeEngine: "howler",
        trackId: "telemetry-end",
        viaWatchdog: false,
        sessionId: advancedSessionId,
    });

    engine.emit("end");
    await flushAsync();

    const duplicateRejected = getServerSignalEvents(
        "player.track_end_rejected",
    );
    assert.equal(duplicateRejected.length, 2);
    const duplicateSessionId = requireSignalSessionId(
        duplicateRejected[1]?.fields as Record<string, unknown> | undefined,
    );
    assert.equal(duplicateSessionId, rejectedSessionId);
    assert.deepEqual(duplicateRejected[1]?.fields, {
        engineMode: "howler",
        activeEngine: "howler",
        reason: "duplicate_end",
        currentTrackId: "telemetry-end",
        activeEngineTrackId: "telemetry-end",
        activeLoadId: 1,
        sessionId: duplicateSessionId,
    });
});

test("startup playback watchdog does not reload for a listen-together follower", async () => {
    mock.timers.enable();
    playbackState.isPlaying = true;
    listenTogetherSnapshot = {
        groupId: "lt-startup-follower",
        isHost: false,
    };
    const track = makeTrack("lt-startup-track");
    audioState.currentTrack = track;
    audioState.queue = [track];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    mock.timers.tick(1_500);
    await flushAsync();

    assert.equal(engine.reloadCalls, 0);
});

test("natural queue advance preserves autoplay intent across load-before-play ordering", async () => {
    enableWindowMetrics();
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = true;
    const firstTrack = makeTrack("advance-intent-1", {
        streamSource: "youtube",
        youtubeVideoId: "advance-intent-video-1",
    });
    const nextTrack = makeTrack("advance-intent-2", {
        streamSource: "youtube",
        youtubeVideoId: "advance-intent-video-2",
    });
    audioState.currentTrack = firstTrack;
    audioState.queue = [firstTrack, nextTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("play");
    await flushAsync();
    assert.equal(playbackMachine.state, "PLAYING");
    assert.equal(engine.preloadCalls.length, 0);

    engine.emit("end");
    await flushAsync();
    assert.equal(controlCalls.next, 1);
    assert.deepEqual(engine.preloadCalls, [
        {
            url: "https://stream.test/yt/advance-intent-video-2",
            format: "mp4",
        },
    ]);

    audioState.currentTrack = nextTrack;
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync();

    const pauseCallsBeforeLoad = engine.pauseCalls;
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    rerenderOrchestrator();
    await flushAsync();

    assert.equal(engine.pauseCalls, pauseCallsBeforeLoad);
    assert.equal(playbackState.isPlaying, true);
    engine.emit("play");
    engine.currentTime = 0.4;
    engine.playing = true;
    engine.emit("timeupdate", { timeSec: 0.4 });
    await flushAsync();
    assert.equal(playbackMachine.state, "PLAYING");
    const advanceDecision = getServerSignalEvents(
        "player.load_autoplay_decision",
    ).find(
        (event) =>
            (event.fields as Record<string, unknown> | undefined)?.loadId === 2,
    );
    const advanceDecisionFields = advanceDecision?.fields as
        | Record<string, unknown>
        | undefined;
    assert.equal(advanceDecisionFields?.hasAdvancePlayIntent, true);
    assert.equal(advanceDecisionFields?.shouldAutoPlayOnLoad, true);
    const transitionGap = getServerSignalEvents("player.transition_gap");
    assert.equal(transitionGap.length, 1);
    assert.equal(
        (transitionGap[0]?.fields as Record<string, unknown> | undefined)
            ?.outcome,
        "audible",
    );
});

test("manual paused load lands ready without autoplay", async () => {
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = false;
    audioState.currentTrack = makeTrack("manual-paused-load");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls[0]?.args[1], false);

    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    assert.equal(playbackMachine.state, "READY");
    assert.equal(playbackState.isPlaying, false);
    assert.equal(engine.playCalls, 0);
});

test("play during an active paused load starts playback when that load completes", async () => {
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = false;
    audioState.currentTrack = makeTrack("play-during-paused-load");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls[0]?.args[1], false);

    playbackState.isPlaying = true;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    assert.equal(engine.playCalls, 1);
    assert.equal(playbackState.isPlaying, true);
});

test("play pause play during one load keeps the final play intent", async () => {
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = false;
    audioState.currentTrack = makeTrack("play-pause-play-during-load");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    for (const isPlaying of [true, false, true]) {
        playbackState.isPlaying = isPlaying;
        rerenderOrchestrator();
        await flushAsync();
    }
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    assert.equal(engine.playCalls, 1);
    assert.equal(playbackState.isPlaying, true);
});

test("a final pause during a previously rearmed load prevents autoplay", async () => {
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = false;
    audioState.currentTrack = makeTrack("final-pause-during-load");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    playbackState.isPlaying = true;
    rerenderOrchestrator();
    await flushAsync();
    playbackState.isPlaying = false;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    assert.equal(engine.playCalls, 0);
    assert.equal(playbackState.isPlaying, false);
});

test("a play intent from a replaced load cannot autoplay a newly paused track", async () => {
    mirrorMachineIntentToPlaybackState = true;
    const firstTrack = makeTrack("replaced-play-intent-first");
    const pausedReplacement = makeTrack("replaced-play-intent-second");
    playbackState.isPlaying = false;
    audioState.currentTrack = firstTrack;
    audioState.queue = [firstTrack, pausedReplacement];

    renderOrchestrator();
    await flushAsync();
    playbackState.isPlaying = true;
    rerenderOrchestrator();
    await flushAsync();

    playbackState.isPlaying = false;
    audioState.currentTrack = pausedReplacement;
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length, 2);
    assert.equal(engine.loadCalls.at(-1)?.args[1], false);

    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    assert.equal(engine.playCalls, 0);
    assert.equal(playbackState.isPlaying, false);
});

test("play during a listen-together follower load cannot arm local autoplay", async () => {
    mirrorMachineIntentToPlaybackState = true;
    listenTogetherSnapshot = {
        groupId: "lt-play-during-load-follower",
        isHost: false,
    };
    playbackState.isPlaying = false;
    audioState.currentTrack = makeTrack("lt-play-during-load");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    playbackState.isPlaying = true;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    assert.equal(engine.playCalls, 0);
    assert.equal(playbackState.isPlaying, false);
});

test("a continued solo occurrence seeks to the saved fractional position before autoplay", async () => {
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    const continued = makeTrack("continued-track");
    writePlaybackReplacementIntent(audioState.currentTrack?.id ?? null);
    audioState.currentTrack = continued;
    audioState.queue = [continued];
    audioState.localTrackPlaybackOccurrence = 1;
    audioState.localTrackStartPosition = {
        trackId: continued.id,
        seconds: 49.125,
    };
    rerenderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.at(-1)?.args[1], false);
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    assert.ok(engine.seekCalls.includes(49.125));
    assert.ok(engine.playCalls >= 1);
});

test("deferred autoplay seeks then reasserts play intent", async () => {
    enableWindowMetrics();
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = true;
    audioState.playbackType = "audiobook";
    audioState.currentTrack = null;
    audioState.currentAudiobook = {
        id: "deferred-audiobook",
        duration: 900,
        progress: { currentTime: 37 },
    };
    audioState.queue = [];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls[0]?.args[1], false);

    engine.emit("load", { durationSec: 900 });
    await flushAsync();
    rerenderOrchestrator();
    await flushAsync();

    assert.ok(engine.seekCalls.includes(37));
    assert.ok(engine.playCalls >= 1);
    assert.ok(playbackCalls.setIsPlaying.includes(true));
    assert.equal(playbackState.isPlaying, true);
    assert.equal(engine.pauseCalls, 0);
    engine.emit("play");
    await flushAsync();
    assert.equal(playbackMachine.state, "PLAYING");
    const [decision] = getServerSignalEvents("player.load_autoplay_decision");
    const decisionFields = decision?.fields as
        | Record<string, unknown>
        | undefined;
    assert.equal(decisionFields?.deferAutoplay, true);
    assert.equal(decisionFields?.shouldAutoPlayOnLoad, true);
    assert.equal(decisionFields?.startTime, 37);
});

test("user pause during autoplay loading clears the load play intent", async () => {
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("pause-during-load");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls[0]?.args[1], true);

    playbackState.isPlaying = false;
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    assert.equal(playbackMachine.state, "READY");
    assert.equal(playbackState.isPlaying, false);
    assert.equal(engine.playCalls, 0);
});

test("listen-together follower load never autoplays from local intent", async () => {
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = true;
    listenTogetherSnapshot = {
        groupId: "lt-load-follower",
        isHost: false,
    };
    audioState.currentTrack = makeTrack("lt-follower-load");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls[0]?.args[1], false);

    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    assert.equal(playbackMachine.state, "READY");
    assert.equal(playbackState.isPlaying, false);
    assert.equal(engine.playCalls, 0);
});

test("reports one server-visible autoplay decision per load", async () => {
    enableWindowMetrics();
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("autoplay-decision");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();

    const decisions = getServerSignalEvents("player.load_autoplay_decision");
    assert.equal(decisions.length, 1);
    const decisionSessionId = requireSignalSessionId(
        decisions[0]?.fields as Record<string, unknown> | undefined,
    );
    assert.deepEqual(decisions[0]?.fields, {
        engineMode: "howler",
        activeEngine: "howler",
        loadId: 1,
        shouldAutoPlayOnLoad: true,
        deferAutoplay: false,
        hasAdvancePlayIntent: false,
        wasPlayingBeforeLoad: true,
        startTime: 0,
        sessionId: decisionSessionId,
    });
});

test("reports an autoplay intent conflict before sync-pausing a playing engine", async () => {
    enableWindowMetrics();
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("autoplay-conflict");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.emit("play");
    await flushAsync();

    playbackState.isPlaying = false;
    rerenderOrchestrator();
    await flushAsync();

    const conflicts = getServerSignalEvents("player.autoplay_intent_conflict");
    assert.equal(conflicts.length, 1);
    const conflictSessionId = requireSignalSessionId(
        conflicts[0]?.fields as Record<string, unknown> | undefined,
    );
    assert.deepEqual(conflicts[0]?.fields, {
        engineMode: "howler",
        activeEngine: "howler",
        loadId: 1,
        sessionId: conflictSessionId,
    });
    assert.equal(engine.pauseCalls, 1);
});

test("loads direct track, applies output state, and syncs play/pause transitions", async () => {
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("direct-track", {
        filePath: "direct-track.flac",
    });
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();

    assert.equal(engine.loadCalls.length, 1);
    const [source, autoplay, format] = engine.loadCalls[0].args;
    assert.equal(source, "https://stream.test/direct/direct-track");
    assert.equal(autoplay, true);
    assert.equal(format, "flac");
    assert.ok(playbackCalls.setDuration.includes(210));
    assert.ok(
        playbackCalls.setStreamProfile.some((profile) =>
            Boolean(
                profile &&
                typeof profile === "object" &&
                "mode" in profile &&
                (profile as { mode: string }).mode === "direct",
            ),
        ),
    );

    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    assert.ok(engine.playCalls >= 1);
    assert.ok(engine.setVolumeCalls.length > 0);
    assert.ok(engine.setMutedCalls.length > 0);

    playbackState.isPlaying = false;
    rerenderOrchestrator();
    await flushAsync();
    assert.ok(engine.pauseCalls >= 1);

    playbackState.isPlaying = true;
    rerenderOrchestrator();
    await flushAsync();
    assert.ok(engine.playCalls >= 2);
});

test("native engine startup reaches the client-signal pipeline with neutral telemetry naming", async () => {
    enableWindowMetrics();
    runtimeEngineMode = "native";
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("native-startup");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.currentTime = 0.4;
    engine.playing = true;
    engine.emit("timeupdate", { timeSec: 0.4 });
    await flushAsync();

    const startupSignals = getServerSignalEvents("player.engine_startup");
    assert.equal(startupSignals.length, 1);
    const startupFields = startupSignals[0]?.fields as
        | Record<string, unknown>
        | undefined;
    assert.ok(startupFields);
    const durationMs = startupFields.durationMs;
    assert.equal(typeof durationMs, "number");
    assert.ok(typeof durationMs === "number" && Number.isFinite(durationMs));
    const sessionId = requireSignalSessionId(startupFields);
    assert.deepEqual(startupSignals[0]?.fields, {
        engineMode: "native",
        activeEngine: "native",
        durationMs,
        trackId: "native-startup",
        sourceType: "local",
        playbackType: "track",
        sessionId,
    });
    const audibleSignals = getServerSignalEvents("player.audible_start");
    assert.equal(audibleSignals.length, 1);
    assert.equal(
        (audibleSignals[0]?.fields as Record<string, unknown> | undefined)
            ?.outcome,
        "audible",
    );
    assert.equal(getServerSignalEvents("player.howler_startup").length, 0);
});

test("preempts in-flight load when track switches before initial load settles", async () => {
    playbackState.isPlaying = false;
    audioState.currentTrack = makeTrack("track-a");
    audioState.queue = [audioState.currentTrack, makeTrack("track-b")];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);

    audioState.currentTrack = makeTrack("track-b");
    audioState.queue = [audioState.currentTrack];
    rerenderOrchestrator();
    await flushAsync();

    assert.equal(engine.loadCalls.length, 2);
    const [secondSource] = engine.loadCalls[1].args;
    assert.equal(secondSource, "https://stream.test/direct/track-b");
    assert.ok(engine.stopCalls >= 1);
    assert.ok(engine.offCalls.some((call) => call.event === "load"));
    assert.ok(engine.offCalls.some((call) => call.event === "loaderror"));
    assert.ok(
        preemptChecks.some(
            (check) =>
                check.currentMediaId === "track-b" &&
                check.previousMediaId === "track-a" &&
                check.isLoading === true,
        ),
    );
});

test("preempts an in-flight load when a duplicate playlist occurrence is selected", async () => {
    playbackState.isPlaying = false;
    const firstOccurrence = makeTrack("duplicate-track", {
        playlistItemId: "playlist-item-a",
    });
    const secondOccurrence = makeTrack("duplicate-track", {
        playlistItemId: "playlist-item-b",
    });
    audioState.currentTrack = firstOccurrence;
    audioState.queue = [firstOccurrence, secondOccurrence];
    audioState.currentIndex = 0;

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);

    audioState.currentTrack = secondOccurrence;
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync();

    assert.equal(engine.loadCalls.length, 2);
    assert.equal(
        engine.loadCalls[1]?.args[0],
        "https://stream.test/direct/duplicate-track",
    );
    assert.ok(engine.stopCalls >= 1);
});

test("podcast cached seek falls back to reload when direct seek misses target", async () => {
    mock.timers.enable();

    audioState.playbackType = "podcast";
    audioState.currentTrack = null;
    audioState.currentPodcast = {
        id: "pod-1:ep-1",
        title: "Episode 1",
        duration: 1800,
        progress: { currentTime: 30 },
    };
    audioState.queue = [];
    playbackState.isPlaying = false;
    podcastCacheStatus = {
        cached: true,
        downloading: false,
        downloadProgress: null,
    };
    seekToleranceOverride = false;
    engine.playing = true;
    engine.currentTime = 0;
    engine.actualCurrentTime = 0;

    renderOrchestrator();
    await flushAsync(10);

    emitSeek(120);
    await flushAsync(10);
    assert.ok(engine.seekCalls.includes(120));

    mock.timers.tick(150);
    await flushAsync(8);
    assert.equal(engine.reloadCalls, 1);

    engine.emit("load", { durationSec: 1800 });
    await flushAsync(8);
    assert.ok(engine.seekCalls.filter((value) => value === 120).length >= 2);
    assert.ok(engine.playCalls >= 1);
    assert.ok(playbackCalls.setIsPlaying.includes(true));
});

test("unmount cleanup stops engine and detaches listeners", async () => {
    playbackState.isPlaying = false;
    audioState.currentTrack = makeTrack("cleanup-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();

    const onListenerCount = engine.onCalls.length;
    assert.ok(onListenerCount > 0);

    hookRuntime.unmount();

    assert.ok(engine.stopCalls >= 1);
    assert.ok(engine.offCalls.length > 0);
});

test("canonical retired provider is rejected before engine load or engagement", async () => {
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("canonical-retired-track", {
        filePath: undefined,
        streamSource: undefined,
        mediaSource: "tidal",
    });
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync(12);

    assert.equal(engine.loadCalls.length, 0);
    assert.equal(apiCalls.logPlay.length, 0);
    assert.equal(apiCalls.updatePlayEngagement.length, 0);
});

test("remote Wave completion sends one contextual engagement update", async () => {
    playbackState.isPlaying = true;
    audioState.vibeMode = true;
    audioState.waveMode = "new";
    audioState.currentTrack = makeTrack("yt:wave-track", {
        filePath: undefined,
        streamSource: "youtube",
        youtubeVideoId: "wave-track",
        artist: { name: "Artist" },
        album: { title: "Album" },
        duration: 100,
    });
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync(8);
    engine.emit("load", { durationSec: 100 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 0 });
    engine.emit("timeupdate", { timeSec: 5 });
    engine.emit("timeupdate", { timeSec: 10 });
    engine.emit("end");
    engine.emit("end");
    await flushAsync(12);

    assert.equal(apiCalls.logPlay.length, 1);
    assert.equal(apiCalls.logPlay[0]?.trackRef.youtubeVideoId, "wave-track");
    const loggedContext = apiCalls.logPlay[0]?.context;
    const recommendationSessionId = loggedContext?.recommendationSessionId;
    assert.ok(typeof recommendationSessionId === "string");
    assert.match(
        recommendationSessionId,
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.deepEqual(
        {
            playContext: loggedContext?.playContext,
            waveMode: loggedContext?.waveMode,
        },
        {
            playContext: "wave",
            waveMode: "new",
        },
    );
    assert.deepEqual(apiCalls.updatePlayEngagement, [
        {
            playId: "play-1",
            input: {
                listenedSeconds: 10,
                completionRatio: 1,
                outcome: "completed",
            },
        },
    ]);
});

test("remote track change finalizes an early listen as skipped once", async () => {
    playbackState.isPlaying = true;
    const first = makeTrack("yt:first-track", {
        filePath: undefined,
        streamSource: "youtube",
        youtubeVideoId: "first-track",
        artist: { name: "Artist" },
        album: { title: "Album" },
        duration: 200,
    });
    audioState.currentTrack = first;
    audioState.queue = [first];

    renderOrchestrator();
    await flushAsync(8);
    engine.emit("load", { durationSec: 200 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 0 });
    engine.emit("timeupdate", { timeSec: 8 });

    const second = makeTrack("yt:second-track", {
        filePath: undefined,
        streamSource: "youtube",
        youtubeVideoId: "second-track",
        artist: { name: "Artist" },
        album: { title: "Album" },
        duration: 200,
    });
    audioState.currentTrack = second;
    audioState.queue = [second];
    rerenderOrchestrator();
    await flushAsync(12);

    assert.deepEqual(apiCalls.updatePlayEngagement, [
        {
            playId: "play-1",
            input: {
                listenedSeconds: 8,
                completionRatio: 0.04,
                outcome: "skipped",
            },
        },
    ]);
});

test("adjacent duplicate remote occurrences create separate play sessions", async () => {
    playbackState.isPlaying = true;
    const duplicate = makeTrack("yt:duplicate-track", {
        filePath: undefined,
        streamSource: "youtube",
        youtubeVideoId: "duplicate-track",
        artist: { name: "Artist" },
        album: { title: "Album" },
        duration: 200,
    });
    audioState.currentTrack = duplicate;
    audioState.queue = [duplicate, { ...duplicate }];
    audioState.currentIndex = 0;
    audioState.localTrackPlaybackOccurrence = 1;

    renderOrchestrator();
    await flushAsync(8);
    engine.emit("load", { durationSec: 200 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 0 });
    engine.emit("timeupdate", { timeSec: 5 });

    audioState.currentTrack = { ...duplicate };
    audioState.currentIndex = 1;
    audioState.localTrackPlaybackOccurrence = 2;
    rerenderOrchestrator();
    await flushAsync(12);
    engine.emit("load", { durationSec: 200 });
    engine.playing = true;
    engine.emit("play");
    await flushAsync();

    assert.equal(apiCalls.logPlay.length, 2);
    assert.deepEqual(
        apiCalls.logPlay.map(({ trackRef }) => trackRef.youtubeVideoId),
        ["duplicate-track", "duplicate-track"],
    );
    assert.deepEqual(apiCalls.updatePlayEngagement, [
        {
            playId: "play-1",
            input: {
                listenedSeconds: 5,
                completionRatio: 0.025,
                outcome: "skipped",
            },
        },
    ]);
});

test("fatal remote playback error finalizes engagement as failed", async () => {
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("yt:failing-track", {
        filePath: undefined,
        streamSource: "youtube",
        youtubeVideoId: "failing-track",
        artist: { name: "Artist" },
        album: { title: "Album" },
        duration: 200,
    });
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync(8);
    engine.emit("load", { durationSec: 200 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 0 });
    engine.emit("timeupdate", { timeSec: 5 });
    engine.emit("playerror", {
        error: new Error("decoder rejected stream"),
        code: "3",
        recoverable: false,
    });
    await flushAsync(12);

    assert.deepEqual(apiCalls.updatePlayEngagement, [
        {
            playId: "play-1",
            input: {
                listenedSeconds: 5,
                completionRatio: 0.025,
                outcome: "failed",
            },
        },
    ]);
});

test("keeps track time snapshot id null when track playback has no active track", async () => {
    audioState.playbackType = "track";
    audioState.currentTrack = null;
    audioState.queue = [];
    playbackState.currentTime = 37;

    renderOrchestrator();
    await flushAsync(8);

    assert.equal(engine.loadCalls.length, 0);
    assert.ok(playbackCalls.setDuration.includes(0));
});

test("podcast progress save falls back to podcast duration when engine duration is zero", async () => {
    audioState.playbackType = "podcast";
    audioState.currentTrack = null;
    audioState.currentPodcast = {
        id: "podcast-9:episode-2",
        duration: 1800,
        progress: { currentTime: 15 },
    };
    audioState.queue = [];
    playbackState.isPlaying = false;
    playbackState.isBuffering = false;
    engine.currentTime = 42;
    engine.actualCurrentTime = 42;
    engine.duration = 0;

    renderOrchestrator();
    await flushAsync(12);

    assert.ok(apiCalls.updatePodcastProgress.length >= 1);
    const saveCall = apiCalls.updatePodcastProgress[0];
    assert.equal(saveCall.podcastId, "podcast-9");
    assert.equal(saveCall.episodeId, "episode-2");
    assert.equal(saveCall.positionSec, 42);
    assert.equal(saveCall.durationSec, 1800);
    assert.equal(saveCall.isFinished, false);
});

test("preempting an in-flight load clears seek-reload load listener", async () => {
    mock.timers.enable();

    audioState.playbackType = "podcast";
    audioState.currentTrack = null;
    audioState.currentPodcast = {
        id: "pod-preempt:ep-1",
        title: "Preempt Episode",
        duration: 1500,
        progress: { currentTime: 0 },
    };
    audioState.queue = [];
    playbackState.isPlaying = false;
    podcastCacheStatus = {
        cached: true,
        downloading: false,
        downloadProgress: null,
    };
    seekToleranceOverride = false;
    engine.playing = true;
    engine.currentTime = 0;
    engine.actualCurrentTime = 0;

    renderOrchestrator();
    await flushAsync(10);
    emitSeek(120);
    await flushAsync(10);
    mock.timers.tick(150);
    await flushAsync(8);
    assert.equal(engine.reloadCalls, 1);

    const loadOffBefore = engine.offCalls.filter(
        (call) => call.event === "load",
    ).length;

    audioState.playbackType = "track";
    audioState.currentPodcast = null;
    audioState.currentTrack = makeTrack("post-seek-track");
    audioState.queue = [audioState.currentTrack];
    rerenderOrchestrator();
    await flushAsync(12);

    const loadOffAfter = engine.offCalls.filter(
        (call) => call.event === "load",
    ).length;
    assert.ok(loadOffAfter - loadOffBefore >= 2);
});

test("startup watchdog reloads when the engine plays without any progress", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("frozen-startup-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    // Engine claims to play, but no timeupdate ever arrives: frozen time.
    engine.playing = true;
    assert.equal(engine.reloadCalls, 0);

    t.mock.timers.tick(1_400);
    await flushAsync();
    t.mock.timers.tick(900);
    await flushAsync();
    t.mock.timers.tick(900);
    await flushAsync();

    assert.equal(engine.reloadCalls, 1);
});

test("startup watchdog leaves healthy playback with real progress alone", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("healthy-startup-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    engine.playing = true;
    engine.currentTime = 0.6;
    engine.actualCurrentTime = 0.6;
    engine.emit("timeupdate", { timeSec: 0.6 });
    await flushAsync();
    engine.emit("timeupdate", { timeSec: 1.4 });
    await flushAsync();

    t.mock.timers.tick(1_400);
    await flushAsync();
    t.mock.timers.tick(900);
    await flushAsync();
    t.mock.timers.tick(900);
    await flushAsync();

    assert.equal(engine.reloadCalls, 0);
});

test("mid-track unexpected stop reloads the same recording at its saved position", async (t) => {
    enableWindowMetrics();
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("interrupted-mid-track");
    audioState.queue = [audioState.currentTrack];
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 240 });
    await flushAsync();
    engine.playing = true;
    engine.currentTime = engine.actualCurrentTime = 83;
    engine.emit("timeupdate", { timeSec: 83 });
    await flushAsync();
    assert.ok(publishProgressSnapshot);
    publishProgressSnapshot(83);
    t.mock.timers.tick(30_000);
    await flushAsync();
    engine.playing = false;
    heartbeatInstances[0].triggerUnexpectedStop();
    await flushAsync();
    assert.ok(
        apiCalls.reportPlaybackClientMetric.some((input) => {
            const fields = input.fields as Record<string, unknown>;
            return (
                input.event === "player.unexpected_stop" &&
                fields.currentTimeSec === 83 &&
                fields.enginePlaying === false &&
                fields.sourceType === "local"
            );
        }),
    );
    t.mock.timers.tick(450);
    await flushAsync();
    assert.equal(engine.reloadCalls, 1);
    assert.equal(playbackCalls.setIsPlaying.includes(false), false);
    engine.emit("load", { durationSec: 240 });
    await flushAsync();
    assert.ok(engine.seekCalls.includes(83));
    assert.equal(audioState.currentTrack.id, "interrupted-mid-track");
    assert.equal(getServerSignalEvents("player.recovery_attempt").length, 1);
    assert.equal(getServerSignalEvents("player.recovery_ready").length, 1);
    assert.equal(getServerSignalEvents("player.recovery_resumed").length, 0);
    engine.playing = true;
    engine.currentTime = engine.actualCurrentTime = 84;
    engine.emit("timeupdate", { timeSec: 84 });
    await flushAsync();
    assert.equal(getServerSignalEvents("player.recovery_resumed").length, 1);
    engine.emit("timeupdate", { timeSec: 85 });
    await flushAsync();
    assert.equal(getServerSignalEvents("player.recovery_resumed").length, 1);
});

test("native empty-buffer pause recovers without a DOM media element", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
    runtimeEngineMode = "native";
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("native-paused-mid-track");
    audioState.queue = [audioState.currentTrack];
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 240 });
    await flushAsync();
    engine.playing = true;
    engine.currentTime = engine.actualCurrentTime = 83;
    engine.emit("timeupdate", { timeSec: 83 });
    await flushAsync();
    assert.ok(publishProgressSnapshot);
    publishProgressSnapshot(83);
    t.mock.timers.tick(30_000);
    await flushAsync();
    assert.equal(typeof document, "undefined");
    engine.bufferedAheadSec = 0;
    engine.playing = false;
    engine.emit("pause");
    await flushAsync();
    t.mock.timers.tick(1_200);
    await flushAsync();
    t.mock.timers.tick(450);
    await flushAsync();
    assert.equal(engine.reloadCalls, 1);
    assert.equal(playbackCalls.setIsPlaying.includes(false), false);
    engine.emit("load", { durationSec: 240 });
    await flushAsync();
    assert.ok(engine.seekCalls.includes(83));
});

for (const [position, buffer] of [
    [0.35475, 8.24225],
    [86.728405, 49.478595],
    [83, 150],
]) {
    test(`hidden native buffered interruption recovers at ${position}s without foregrounding`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
        recordExplicitPlaybackResume();
        runtimeEngineMode = "native";
        const visibility = installVisibilityDocument();
        playbackState.isPlaying = true;
        audioState.currentTrack = makeTrack("buffered-background-interruption");
        audioState.queue = [audioState.currentTrack];
        renderOrchestrator();
        await flushAsync();
        engine.emit("load", { durationSec: 240 });
        engine.playing = true;
        engine.emit("play");
        engine.currentTime = engine.actualCurrentTime = position;
        engine.emit("timeupdate", { timeSec: position });
        await flushAsync();
        publishProgressSnapshot!(position);
        visibility.dispatchVisibility("hidden");
        engine.bufferedAheadSec = buffer;
        engine.playing = false;
        engine.emit("pause");
        t.mock.timers.tick(1_200);
        await flushAsync();
        t.mock.timers.tick(450);
        await flushAsync();
        assert.equal(engine.reloadCalls, 1);
        assert.equal(playbackCalls.setIsPlaying.includes(false), false);
        engine.emit("load", { durationSec: 240 });
        await flushAsync();
        assert.equal(engine.playing, true);
        assert.ok(engine.seekCalls.includes(position));
        assert.equal(controlCalls.next, 0);
    });
}

for (const action of ["pause", "seek", "follower", "breaker"] as const) {
    for (const stage of ["debounce", "reload-delay", "loaded"] as const) {
        test(`buffered background recovery cancels ${action} during ${stage} before React renders`, async (t) => {
            t.mock.timers.enable({
                apis: ["setTimeout", "Date"],
                now: 100_000,
            });
            runtimeEngineMode = "native";
            const visibility = installVisibilityDocument();
            playbackState.isPlaying = true;
            audioState.currentTrack = makeTrack("buffered-cancel");
            audioState.queue = [audioState.currentTrack];
            renderOrchestrator();
            await flushAsync();
            engine.emit("load", { durationSec: 240 });
            engine.playing = true;
            engine.emit("play");
            engine.currentTime = engine.actualCurrentTime = 83;
            engine.emit("timeupdate", { timeSec: 83 });
            await flushAsync();
            visibility.dispatchVisibility("hidden");
            engine.bufferedAheadSec = 150;
            engine.playing = false;
            engine.emit("pause");
            if (stage !== "debounce") {
                t.mock.timers.tick(1_200);
                await flushAsync();
            }
            if (stage === "loaded") {
                t.mock.timers.tick(450);
                await flushAsync();
            }
            const reloads = engine.reloadCalls;
            const plays = engine.playCalls;
            if (action === "pause") recordExplicitPlaybackPause();
            if (action === "seek") recordExplicitPlaybackSeek();
            if (action === "follower")
                listenTogetherSnapshot = { groupId: "joined", isHost: false };
            if (action === "breaker") setPlaybackAutoRestartSuppressed(true);
            t.mock.timers.tick(1_200);
            await flushAsync();
            t.mock.timers.tick(450);
            await flushAsync();
            engine.emit("load", { durationSec: 240 });
            await flushAsync();
            assert.equal(engine.reloadCalls, reloads);
            assert.equal(engine.playCalls, plays);
            assert.equal(controlCalls.next, 0);
        });
    }
}

for (const cancel of [
    "user_pause",
    "track_change",
    "buffered_audio",
    "unknown_buffer",
] as const) {
    test(`native interruption recovery respects ${cancel}`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
        runtimeEngineMode = "native";
        playbackState.isPlaying = true;
        audioState.currentTrack = makeTrack("native-recovery-guard");
        audioState.queue = [audioState.currentTrack];
        renderOrchestrator();
        await flushAsync();
        engine.emit("load", { durationSec: 240 });
        await flushAsync();
        engine.playing = true;
        engine.currentTime = engine.actualCurrentTime = 83;
        engine.emit("timeupdate", { timeSec: 83 });
        await flushAsync();
        t.mock.timers.tick(30_000);
        await flushAsync();
        engine.bufferedAheadSec =
            cancel === "buffered_audio"
                ? 30
                : cancel === "unknown_buffer"
                  ? null
                  : 0;
        engine.playing = false;
        engine.emit("pause");
        await flushAsync();
        if (cancel === "user_pause") {
            playbackState.isPlaying = false;
            renderOrchestrator();
        } else if (cancel === "track_change") {
            audioState.currentTrack = makeTrack("next-selected-track");
            audioState.queue = [audioState.currentTrack];
            renderOrchestrator();
        }
        await flushAsync();
        t.mock.timers.tick(1_200);
        await flushAsync();
        t.mock.timers.tick(450);
        await flushAsync();
        assert.equal(engine.reloadCalls, 0);
    });
}

test("early unexpected stop is suppressed and routed to startup recovery", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("early-stop-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    // No startup progress yet; the engine stops claiming playback.
    engine.playing = false;
    assert.equal(heartbeatInstances.length, 1);
    heartbeatInstances[0].triggerUnexpectedStop();
    await flushAsync();

    // Suppressed: play intent is preserved instead of being cleared.
    assert.equal(playbackCalls.setIsPlaying.includes(false), false);

    // The scheduled startup recovery reloads the frozen load.
    t.mock.timers.tick(1_400);
    await flushAsync();
    t.mock.timers.tick(900);
    await flushAsync();
    t.mock.timers.tick(900);
    await flushAsync();
    assert.equal(engine.reloadCalls, 1);
});

test("load timeout retries once and then fails playback", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("timeout-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);

    // First timeout: bounded retry re-issues the load.
    t.mock.timers.tick(20_000);
    await flushAsync();
    t.mock.timers.tick(350);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 2);

    // Second timeout: retry budget exhausted → explicit error state.
    t.mock.timers.tick(20_000);
    await flushAsync();
    assert.equal(playbackMachine.state, "ERROR");
    assert.ok(playbackCalls.setIsPlaying.includes(false));
    assert.ok(playbackCalls.setIsBuffering.includes(false));
});

test("multi-track load timeout skips the failed track after one retry", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    const failedTrack = makeTrack("timeout-queue-track");
    audioState.currentTrack = failedTrack;
    audioState.queue = [failedTrack, makeTrack("timeout-queue-next")];

    renderOrchestrator();
    await flushAsync();

    t.mock.timers.tick(20_000);
    await flushAsync();
    t.mock.timers.tick(350);
    await flushAsync();
    t.mock.timers.tick(20_000);
    await flushAsync();
    t.mock.timers.tick(1_201);
    await flushAsync();

    assert.equal(engine.loadCalls.length, 2);
    assert.equal(controlCalls.next, 1);
});

test("load timeout advances with the queue callback committed while loading", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    advanceQueueRequiresCapturedNext = true;
    playbackState.isPlaying = true;
    const failedTrack = makeTrack("timeout-live-queue-track");
    audioState.currentTrack = failedTrack;
    audioState.queue = [failedTrack];

    renderOrchestrator();
    await flushAsync();

    audioState.queue = [failedTrack, makeTrack("timeout-live-queue-next")];
    rerenderOrchestrator();
    await flushAsync();

    t.mock.timers.tick(20_000);
    await flushAsync();
    t.mock.timers.tick(350);
    await flushAsync();
    t.mock.timers.tick(20_000);
    await flushAsync();
    t.mock.timers.tick(1_201);
    await flushAsync();

    assert.equal(controlCalls.next, 1);
});

test("cold YouTube Music spools stop after one bounded 135-second load window", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    const failedTrack = makeTrack("provider-timeout-track", {
        streamSource: "youtube",
        youtubeVideoId: "kXYiU_JCYtU",
    });
    audioState.currentTrack = failedTrack;
    audioState.queue = [failedTrack, makeTrack("provider-timeout-next")];

    renderOrchestrator();
    await flushAsync();

    t.mock.timers.tick(20_000);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);
    assert.equal(engine.stopCalls, 0);

    t.mock.timers.tick(100_000);
    await flushAsync();
    assert.equal(engine.loadCalls.length, 1);
    assert.equal(engine.stopCalls, 0);

    t.mock.timers.tick(14_999);
    await flushAsync();
    assert.equal(engine.stopCalls, 0);

    t.mock.timers.tick(1);
    await flushAsync();
    assert.equal(engine.stopCalls, 1);

    const playCallsAfterTimeout = engine.playCalls;
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    assert.equal(engine.playCalls, playCallsAfterTimeout);

    t.mock.timers.tick(1_201);
    await flushAsync();
    assert.equal(controlCalls.next, 1);
});

test("engine-terminal network errors bypass outer transient recovery", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    const failedTrack = makeTrack("terminal-network-track");
    audioState.currentTrack = failedTrack;
    audioState.queue = [failedTrack, makeTrack("terminal-network-next")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    await flushAsync();

    engine.emit("playerror", {
        error: new Error("MEDIA_ERR_NETWORK"),
        code: "2",
        recoverable: false,
    });
    await flushAsync();
    t.mock.timers.tick(450);
    await flushAsync();
    assert.equal(engine.reloadCalls, 0);

    t.mock.timers.tick(751);
    await flushAsync();
    assert.equal(controlCalls.next, 1);
});

test("metadata load and play events do not reset transient retry budget", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    const failedTrack = makeTrack("flapping-stream-track");
    audioState.currentTrack = failedTrack;
    audioState.queue = [failedTrack, makeTrack("flapping-stream-next")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    await flushAsync();

    for (let attempt = 0; attempt < 4; attempt += 1) {
        engine.emit("playerror", {
            error: new Error("network connection reset"),
        });
        await flushAsync();
        t.mock.timers.tick(450);
        await flushAsync();
        engine.emit("load", { durationSec: 210 });
        engine.playing = true;
        engine.emit("play");
        await flushAsync();
    }

    engine.emit("playerror", {
        error: new Error("network connection reset"),
    });
    await flushAsync();
    t.mock.timers.tick(450);
    await flushAsync();
    assert.equal(engine.reloadCalls, 4);

    t.mock.timers.tick(751);
    await flushAsync();
    assert.equal(controlCalls.next, 1);
});

test("confirmed progress after a transient reload resets its retry budget", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    const recoveredTrack = makeTrack("recovered-stream-track");
    audioState.currentTrack = recoveredTrack;
    audioState.queue = [recoveredTrack, makeTrack("recovered-stream-next")];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 0 });
    engine.emit("timeupdate", { timeSec: 0.6 });
    await flushAsync();

    engine.emit("playerror", {
        error: new Error("network connection reset"),
    });
    await flushAsync();
    t.mock.timers.tick(450);
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 1 });
    engine.emit("timeupdate", { timeSec: 1.6 });
    await flushAsync();

    for (let attempt = 0; attempt < 4; attempt += 1) {
        engine.emit("playerror", {
            error: new Error("network connection reset"),
        });
        await flushAsync();
        t.mock.timers.tick(450);
        await flushAsync();
        engine.emit("load", { durationSec: 210 });
        engine.playing = true;
        engine.emit("play");
        await flushAsync();
    }

    assert.equal(engine.reloadCalls, 5);
    assert.equal(controlCalls.next, 0);
});

test("transient playback errors reload the current track and resume", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("transient-error-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    engine.emit("playerror", {
        error: new Error("network connection reset"),
    });
    await flushAsync();

    // Transient recovery holds the loading state rather than failing.
    assert.equal(playbackMachine.state, "LOADING");
    t.mock.timers.tick(450);
    await flushAsync();
    assert.equal(engine.reloadCalls, 1);

    // The reloaded source resumes playback via the correlated load handler.
    const playCallsBeforeResume = engine.playCalls;
    engine.playing = false;
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    assert.ok(engine.playCalls > playCallsBeforeResume);
});

test("transient YouTube errors retry the source before alternate lookup", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    const currentTrack = makeTrack("yt:transient01", {
        streamSource: "youtube",
        youtubeVideoId: "transient01",
    });
    audioState.currentTrack = currentTrack;
    audioState.queue = [currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    engine.emit("playerror", {
        error: new Error("network connection reset"),
    });
    await flushAsync();

    assert.equal(apiCalls.recoverUnavailableYtMusicTrack.length, 0);
    t.mock.timers.tick(450);
    await flushAsync();
    assert.equal(engine.reloadCalls, 1);
});

test("a filled audio buffer is recovered locally instead of replacing the recording on the server", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("yt:buffered001", {
        streamSource: "youtube",
        youtubeVideoId: "buffered001",
        duration: 210,
        artist: { name: "Artist" },
    });
    audioState.queue = [audioState.currentTrack];
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    engine.playing = true;
    engine.currentTime = engine.actualCurrentTime = 10;
    engine.emit("timeupdate", { timeSec: 10 });
    await flushAsync();
    engine.bufferedAheadSec = 195;
    heartbeatInstances[0].triggerStall();
    heartbeatInstances[0].triggerBufferTimeout();
    await flushAsync();
    assert.equal(apiCalls.resolveMusicSourceForRecovery.length, 0);
    assert.equal(apiCalls.recoverUnavailableYtMusicTrack.length, 0);
    t.mock.timers.tick(450);
    await flushAsync();
    assert.equal(engine.reloadCalls, 1);
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    assert.equal(engine.seekCalls.at(-1), 10);
});

for (const online of [true, false]) {
    test(`a downloaded native error retries the same file without network or revocation: online=${online}`, async (t) => {
        enableWindowMetrics();
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const track = makeTrack("yt:download001", {
            streamSource: "youtube",
            youtubeVideoId: "download001",
            duration: 210,
            artist: { name: "Artist" },
        });
        let releases = 0;
        const restore = installDeviceAudioVaultFactory(() =>
            fakeDeviceAudioVault(
                async ({ authGeneration }) =>
                    ({
                        ownerId: "user-1",
                        authGeneration,
                        storage: { kind: "desktop-directory", label: "Test" },
                        access: async () => ({
                            kind: "play",
                            url: "blob:https://soundspan.test/downloaded",
                            release: () => releases++,
                        }),
                    }) as unknown as DeviceAudioVaultSession,
            ),
        );
        t.after(restore);
        setDeviceOfflineRuntimeState("user-1", [
            managedReadyRecord(
                "user-1",
                "download-key",
                track,
                "fsa1:user:file" as DeviceAudioVaultRef,
            ),
        ]);
        audioState.currentTrack = track;
        audioState.queue = [track, makeTrack("next")];
        playbackState.isPlaying = true;
        renderOrchestrator();
        await flushAsync(30);
        assert.equal(
            engine.loadCalls.at(-1)?.args[0],
            "blob:https://soundspan.test/downloaded",
        );
        engine.emit("load", { durationSec: 210 });
        engine.playing = true;
        engine.emit("play");
        engine.currentTime = engine.actualCurrentTime = 0.3;
        engine.emit("timeupdate", { timeSec: 0.3 });
        await flushAsync();
        engine.currentTime = engine.actualCurrentTime = 35;
        engine.emit("timeupdate", { timeSec: 35 });
        await flushAsync();
        assert.ok(publishProgressSnapshot);
        publishProgressSnapshot(35);
        Object.defineProperty(navigator, "onLine", {
            configurable: true,
            value: online,
        });
        t.after(() => {
            Object.defineProperty(navigator, "onLine", {
                configurable: true,
                value: true,
            });
        });
        for (let i = 0; i < 3; i++)
            engine.emit("playerror", {
                error: new Error("Media source not supported"),
                code: "4",
                recoverable: false,
            });
        await flushAsync();
        assert.equal(releases, 0);
        assert.equal(apiCalls.resolveMusicSourceForRecovery.length, 0);
        assert.equal(apiCalls.recoverUnavailableYtMusicTrack.length, 0);
        t.mock.timers.tick(450);
        await flushAsync();
        assert.equal(engine.reloadCalls, 1);
        engine.emit("load", { durationSec: 210 });
        await flushAsync();
        assert.equal(engine.seekCalls.at(-1), 35);
        assert.equal(controlCalls.next, 0);
        assert.equal(audioState.currentTrack?.id, track.id);
        // A broken reload must consume the remaining retry budget rather
        // than leaving its load listener waiting forever. Duplicate error
        // events after exhaustion must not escape to provider fallback.
        for (let attempt = 0; attempt < 5; attempt++) {
            engine.emit("playerror", {
                error: new Error("Media source not supported"),
                code: "4",
                recoverable: false,
            });
            await flushAsync();
            t.mock.timers.tick(450);
            await flushAsync();
        }
        assert.equal(engine.reloadCalls, 4);
        assert.equal(playbackMachine.state, "ERROR");
        assert.equal(controlCalls.next, 0);
        assert.equal(apiCalls.resolveMusicSourceForRecovery.length, 0);
        assert.equal(apiCalls.recoverUnavailableYtMusicTrack.length, 0);
        assert.equal(releases, 0);
        playbackState.isPlaying = false;
        rerenderOrchestrator();
        await flushAsync();
        playbackState.isPlaying = true;
        rerenderOrchestrator();
        await flushAsync();
        assert.equal(engine.reloadCalls, 5);
        assert.equal(releases, 0);
        hookRuntime.unmount();
        assert.equal(releases, 1);
    });
}

test("heartbeat stall buffers and buffer timeout runs transient recovery", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("stall-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();
    engine.playing = true;
    engine.emit("timeupdate", { timeSec: 0.9 });
    await flushAsync();

    assert.equal(heartbeatInstances.length, 1);
    heartbeatInstances[0].triggerStall();
    await flushAsync();
    assert.equal(playbackMachine.state, "BUFFERING");
    assert.ok(playbackCalls.setIsBuffering.includes(true));

    // A buffer timeout is a hard connection failure, not a transient
    // stream error: playback fails explicitly instead of retrying.
    heartbeatInstances[0].triggerBufferTimeout();
    await flushAsync();
    assert.equal(engine.reloadCalls, 0);
    assert.equal(playbackMachine.state, "ERROR");
    assert.ok(playbackCalls.setIsPlaying.includes(false));
    assert.ok(playbackCalls.setIsBuffering.includes(false));
});

test("startup guard suppresses a second unexpected stop after progress begins", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("guarded-stop-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    // First stop with no progress arms the startup guard window.
    engine.playing = false;
    assert.equal(heartbeatInstances.length, 1);
    heartbeatInstances[0].triggerUnexpectedStop();
    await flushAsync();

    // Playback then makes real progress inside the guard window.
    engine.playing = true;
    engine.currentTime = 0.6;
    engine.actualCurrentTime = 0.6;
    engine.emit("timeupdate", { timeSec: 0.6 });
    await flushAsync();
    engine.emit("timeupdate", { timeSec: 1.4 });
    await flushAsync();

    // A second stop inside the 20s guard is suppressed: play intent
    // survives and the machine is not forced to READY.
    const machineStateBefore = playbackMachine.state;
    engine.playing = false;
    heartbeatInstances[0].triggerUnexpectedStop();
    await flushAsync();

    assert.equal(playbackCalls.setIsPlaying.includes(false), false);
    assert.equal(playbackMachine.state, machineStateBefore);
});

test("transient recovery anchors resume to zero before startup progress", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    playbackState.isPlaying = true;
    audioState.currentTrack = makeTrack("stale-resume-track");
    audioState.queue = [audioState.currentTrack];

    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    // The engine reports a stale position from a dying pipeline, but no
    // startup progress was ever observed for this track (no timeupdates).
    engine.currentTime = 12;
    engine.actualCurrentTime = 12;

    engine.emit("playerror", {
        error: new Error("network connection reset"),
    });
    await flushAsync();
    t.mock.timers.tick(450);
    await flushAsync();
    assert.equal(engine.reloadCalls, 1);

    // The recovered load must NOT seek back to the stale 12s position:
    // the startup guard forces the resume anchor to zero, and the
    // correlated-resume listener restarts playback.
    const playCallsBeforeRecoveredLoad = engine.playCalls;
    engine.playing = false;
    engine.emit("load", { durationSec: 210 });
    await flushAsync();

    assert.equal(engine.seekCalls.includes(12), false);
    assert.ok(engine.playCalls > playCallsBeforeRecoveredLoad);
});

test("late native metadata and progress cannot pause or rewrite a pending source recovery after manual resume", async () => {
    mirrorMachineIntentToPlaybackState = true;
    playbackState.isPlaying = true;
    const original = makeTrack("yt:late-source", {
        streamSource: "youtube",
        youtubeVideoId: "late-source",
        duration: 240,
        artist: { name: "Artist" },
    });
    audioState.currentTrack = original;
    audioState.queue = [original];
    renderOrchestrator();
    await flushAsync();
    engine.emit("load", { durationSec: 240 });
    engine.playing = true;
    engine.emit("play");
    playbackState.isPlaying = false;
    renderOrchestrator();
    await flushAsync();
    playbackState.isPlaying = true;
    renderOrchestrator();
    await flushAsync();
    engine.playing = true;
    engine.emit("play");
    engine.currentTime = engine.actualCurrentTime = 10.5;
    engine.emit("timeupdate", { timeSec: 10.5 });
    await flushAsync();
    let resolve!: (url: string) => void;
    musicRecoveryResponse = new Promise((r) => {
        resolve = r;
    });
    engine.emit("playerror", {
        error: new Error("MEDIA_ERR_NETWORK"),
        code: "2",
        recoverable: false,
    });
    await flushAsync();
    assert.equal(apiCalls.resolveMusicSourceForRecovery.length, 1);
    engine.emit("load", { durationSec: 240 });
    engine.emit("timeupdate", { timeSec: 100 });
    await flushAsync();
    assert.equal(playbackMachine.state, "LOADING");
    assert.equal(playbackState.isPlaying, true);
    assert.notEqual(playbackState.currentTime, 100);
    resolve(`/api/music-sources/leases/${"a".repeat(48)}/stream`);
    await flushAsync(30);
    engine.emit("load", { durationSec: 240 });
    await flushAsync(30);
    assert.equal(engine.seekCalls.at(-1), 10.5);
    assert.equal(engine.playing, true);
    assert.equal(playbackState.isPlaying, true);
});

for (const retry of [
    "single resume",
    "pause and resume before load",
    "seek during restore",
    "metadata timeout",
    "duration mismatch",
    "play rejection",
    "native play rejection event",
] as const) {
    test(`manual resume after cancelling a source replacement restores native position: ${retry}`, async (t) => {
        if (retry === "metadata timeout")
            t.mock.timers.enable({ apis: ["setTimeout"] });
        runtimeEngineMode = "native";
        playbackState.isPlaying = true;
        const original = makeTrack("yt:paused-recovery", {
            streamSource: "youtube",
            youtubeVideoId: "paused-recovery",
            duration: 240,
            artist: { name: "Artist" },
        });
        audioState.currentTrack = original;
        const queue = [original, makeTrack("next-song")];
        audioState.queue = queue;
        t.mock.method(engine, "stop", () => {
            engine.playing = false;
            engine.stopCalls += 1;
            engine.currentTime = engine.actualCurrentTime = 0;
        });
        t.mock.method(engine, "reload", () => {
            engine.reloadCalls += 1;
            engine.currentTime = engine.actualCurrentTime = 0;
        });
        renderOrchestrator();
        await flushAsync();
        engine.emit("load", { durationSec: 240 });
        engine.playing = true;
        engine.emit("play");
        engine.currentTime = engine.actualCurrentTime = 4.96;
        engine.emit("timeupdate", { timeSec: 4.96 });
        await flushAsync();
        let resolve!: (url: string) => void;
        musicRecoveryResponse = new Promise((r) => {
            resolve = r;
        });
        engine.emit("playerror", {
            error: new Error("MEDIA_ERR_NETWORK"),
            code: "2",
            recoverable: false,
        });
        await flushAsync(30);
        assert.equal(apiCalls.resolveMusicSourceForRecovery.length, 1);
        assert.equal(engine.actualCurrentTime, 0);
        recordExplicitPlaybackPause();
        playbackState.isPlaying = false;
        renderOrchestrator();
        await flushAsync(30);
        assert.equal(engine.playing, false);
        recordExplicitPlaybackResume();
        writePlaybackAdvanceOrigin("manual", original.id);
        playbackState.isPlaying = true;
        renderOrchestrator();
        await flushAsync(30);
        assert.equal(engine.reloadCalls, 1);
        if (retry === "metadata timeout") {
            t.mock.timers.tick(135_000);
            await flushAsync(30);
            assert.equal(
                playbackMachine.state,
                "ERROR",
                "metadata wait must end at the provider load deadline",
            );
            engine.emit("load", { durationSec: 240 });
            await flushAsync(30);
            assert.equal(
                engine.playing,
                false,
                "late metadata after timeout cannot resume",
            );
            recordExplicitPlaybackPause();
            playbackState.isPlaying = false;
            renderOrchestrator();
            await flushAsync(30);
            recordExplicitPlaybackResume();
            writePlaybackAdvanceOrigin("manual", original.id);
            playbackState.isPlaying = true;
            renderOrchestrator();
            await flushAsync(30);
        }
        if (retry === "pause and resume before load") {
            recordExplicitPlaybackPause();
            playbackState.isPlaying = false;
            renderOrchestrator();
            await flushAsync(30);
            assert.equal(engine.playing, false);
            recordExplicitPlaybackResume();
            writePlaybackAdvanceOrigin("manual", original.id);
            playbackState.isPlaying = true;
            renderOrchestrator();
            await flushAsync(30);
            assert.equal(
                engine.playing,
                false,
                "resume must await metadata and restore before playing",
            );
        }
        let completeSeek: (() => void) | undefined;
        if (
            retry === "duration mismatch" ||
            retry === "play rejection" ||
            retry === "native play rejection event"
        ) {
            const failedPlay =
                retry === "native play rejection event"
                    ? t.mock.method(engine, "play", () => undefined)
                    : retry === "play rejection"
                      ? t.mock.method(engine, "play", () =>
                            Promise.reject(
                                new Error("Synthetic play rejection"),
                            ),
                        )
                      : undefined;
            engine.emit("load", {
                durationSec: retry === "duration mismatch" ? 30 : 240,
            });
            await flushAsync(30);
            assert.equal(
                engine.playing,
                false,
                "invalid media or rejected play must stay paused",
            );
            if (retry === "native play rejection event")
                engine.emit("playerror", {
                    error: new Error("NotAllowedError"),
                    recoverable: true,
                });
            else assert.equal(playbackMachine.state, "ERROR");
            await flushAsync(30);
            failedPlay?.mock.restore();
            recordExplicitPlaybackPause();
            playbackState.isPlaying = false;
            renderOrchestrator();
            await flushAsync(30);
            recordExplicitPlaybackResume();
            writePlaybackAdvanceOrigin("manual", original.id);
            playbackState.isPlaying = true;
            renderOrchestrator();
            await flushAsync(30);
        }
        if (retry === "seek during restore") {
            const seek = engine.seek.bind(engine);
            t.mock.method(engine, "seek", (time: number) => {
                seek(time);
                if (time === 4.96)
                    return new Promise<void>((r) => {
                        completeSeek = r;
                    });
            });
        }
        engine.emit("load", { durationSec: 240 });
        await flushAsync(30);
        if (retry === "seek during restore") {
            assert.equal(engine.playing, false);
            assert.ok(completeSeek);
            for (const seek of seekSubscribers) await seek(43);
            completeSeek();
            await flushAsync(30);
        }
        assert.equal(
            engine.seekCalls.at(-1),
            retry === "seek during restore" ? 43 : 4.96,
        );
        assert.equal(
            engine.actualCurrentTime,
            retry === "seek during restore" ? 43 : 4.96,
        );
        assert.equal(engine.playing, true);
        const played = engine.playCalls;
        resolve(`/api/music-sources/leases/${"a".repeat(48)}/stream`);
        await flushAsync(30);
        assert.equal(
            engine.playCalls,
            played,
            "cancelled recovery cannot restart after manual resume",
        );
        assert.equal(audioState.currentTrack, original);
        assert.equal(audioState.queue, queue);
        assert.equal(controlCalls.next, 0);
    });
}

for (const trigger of ["terminal network error", "buffer timeout"] as const) {
    test(`mid-track ${trigger} replaces the server source at the confirmed position and preserves queue identity`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        playbackState.isPlaying = true;
        const original = makeTrack("yt:sourcefail1", {
            streamSource: "youtube",
            youtubeVideoId: "sourcefail1",
            duration: 240,
            artist: { name: "Artist" },
        });
        audioState.currentTrack = original;
        const queue = [original, makeTrack("next-song")];
        audioState.queue = queue;
        renderOrchestrator();
        await flushAsync();
        engine.emit("load", { durationSec: 240 });
        engine.playing = true;
        engine.emit("play");
        engine.currentTime = engine.actualCurrentTime = 10.5;
        engine.emit("timeupdate", { timeSec: 10.5 });
        await flushAsync();
        const error = {
            error: new Error("MEDIA_ERR_NETWORK"),
            code: "2",
            recoverable: false,
        };
        if (trigger === "buffer timeout")
            heartbeatInstances[0].triggerBufferTimeout();
        else engine.emit("playerror", error);
        await flushAsync(30);
        assert.equal(apiCalls.resolveMusicSourceForRecovery.length, 1);
        assert.equal(
            (
                apiCalls.resolveMusicSourceForRecovery[0] as {
                    youtubeVideoId?: string;
                }
            ).youtubeVideoId,
            original.youtubeVideoId,
        );
        assert.equal(engine.loadCalls.length, 2);
        const replacement = engine.loadCalls.at(-1)?.args;
        assert.equal(
            (replacement?.[1] as { autoplay: boolean }).autoplay,
            false,
        );
        assert.equal(
            (replacement?.[0] as { trackId: string }).trackId,
            original.id,
        );
        engine.emit("load", { durationSec: 240 });
        await flushAsync(30);
        assert.equal(engine.seekCalls.at(-1), 10.5);
        assert.equal(engine.playing, true);
        assert.equal(audioState.currentTrack, original);
        assert.equal(audioState.queue, queue);
        assert.equal(controlCalls.next, 0);
        assert.equal(apiCalls.recoverUnavailableYtMusicTrack.length, 0);
        // Native pause() is a no-op in its terminal error state, while the
        // browser may still drain buffered bytes or finish an earlier play().
        t.mock.method(engine, "pause", () => {});
        engine.emit("playerror", error);
        await flushAsync(30);
        t.mock.timers.tick(5_000);
        await flushAsync(30);
        assert.equal(apiCalls.resolveMusicSourceForRecovery.length, 1);
        assert.equal(controlCalls.next, 0);
        assert.equal(playbackState.isPlaying, false);
        assert.equal(engine.playing, false);
        assert.equal(audioState.queue, queue);
    });
}

test("adversarial: late failed AutoMatch must not pause same-occurrence manual replay", async () => {
    runtimeEngineMode = "native";
    playbackState.isPlaying = true;
    const seed = makeTrack("manual-replay-seed", { duration: 9 });
    audioState.queue = [seed];
    audioState.currentTrack = seed;
    audioState.currentIndex = 0;
    let resolveVibe!: (result: {
        success: boolean;
        trackCount: number;
    }) => void;
    startVibeModeImpl = () =>
        new Promise((resolve) => {
            resolveVibe = resolve;
        });
    renderOrchestrator();
    await flushAsync();
    engine.duration = 9;
    engine.emit("load", { durationSec: 9 });
    engine.currentTime = engine.actualCurrentTime = 9;
    engine.trackEnded = true;
    engine.playing = false;
    engine.emit("end");
    await flushAsync();
    assert.equal(controlCalls.next, 0);
    // User seeks back and resumes the exact same queue occurrence while matching waits.
    recordExplicitPlaybackResume();
    engine.trackEnded = false;
    for (const seek of seekSubscribers) await seek(0);
    engine.playing = true;
    engine.currentTime = engine.actualCurrentTime = 4;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 4 });
    await flushAsync();
    const advancesBeforeCompletion = controlCalls.next;
    resolveVibe({ success: false, trackCount: 0 });
    await flushAsync();
    assert.equal(
        controlCalls.next,
        advancesBeforeCompletion,
        "the retired natural end must not call advanceQueue(null), which now pauses a final track",
    );
});

test("a station metadata change retires a pending natural end before the new origin renders", async () => {
    runtimeEngineMode = "native";
    playbackState.isPlaying = true;
    const seed = makeTrack("station-fence-seed", { duration: 9 });
    audioState.queue = [seed];
    audioState.currentTrack = seed;
    audioState.currentIndex = 0;
    let resolveVibe!: (result: VibeModeStartResult) => void;
    startVibeModeImpl = () =>
        new Promise((resolve) => {
            resolveVibe = resolve;
        });
    renderOrchestrator();
    await flushAsync();
    engine.duration = 9;
    engine.emit("load", { durationSec: 9 });
    engine.currentTime = engine.actualCurrentTime = 9;
    engine.trackEnded = true;
    engine.playing = false;
    engine.emit("end");
    await flushAsync();
    assert.equal(controlCalls.next, 0);
    recordQueueContextChange();
    // Metadata setters have been dispatched; no new origin has rendered yet.
    resolveVibe({ success: false, trackCount: 0 });
    await flushAsync();
    assert.equal(controlCalls.next, 0);
});

for (const manualAction of ["replay", "pause"] as const) {
    test(`adversarial: late successful AutoMatch cannot override manual ${manualAction}`, async () => {
        runtimeEngineMode = "native";
        playbackState.isPlaying = true;
        const seed = makeTrack("manual-action-seed", { duration: 9 });
        audioState.queue = [seed];
        audioState.currentTrack = seed;
        audioState.currentIndex = 0;
        let resolveVibe!: (result: {
            success: boolean;
            trackCount: number;
        }) => void;
        let commit!: () => void;
        startVibeModeImpl = (options) =>
            new Promise((resolve) => {
                resolveVibe = resolve;
                commit = () =>
                    options?.onLocalQueueCommit?.({
                        token: options.queueCommitToken!,
                        mutation: "append",
                    });
            });
        renderOrchestrator();
        await flushAsync();
        engine.duration = 9;
        engine.emit("load", { durationSec: 9 });
        engine.currentTime = engine.actualCurrentTime = 9;
        engine.trackEnded = true;
        engine.playing = false;
        engine.emit("end");
        await flushAsync();
        assert.equal(controlCalls.next, 0);
        if (manualAction === "replay") {
            recordExplicitPlaybackResume();
            engine.trackEnded = false;
            for (const seek of seekSubscribers) await seek(0);
            engine.playing = true;
            engine.currentTime = engine.actualCurrentTime = 4;
            engine.emit("play");
            engine.emit("timeupdate", { timeSec: 4 });
        } else {
            recordExplicitPlaybackPause();
            playbackState.isPlaying = false;
            rerenderOrchestrator();
        }
        await flushAsync();
        commit();
        audioState.queue = [
            ...audioState.queue,
            makeTrack("new-recommendation"),
        ];
        rerenderOrchestrator();
        await flushAsync();
        resolveVibe({ success: true, trackCount: 1 });
        await flushAsync();
        assert.equal(
            controlCalls.next,
            0,
            "manual action must retire the old ended continuation",
        );
    });
}

for (const [progressBeforeEnd, useSeek] of [
    [true, true],
    [false, true],
    [false, false],
]) {
    test(`adversarial: replay of completed source handles a later lost native end, progressBeforeEnd=${progressBeforeEnd}, useSeek=${useSeek}`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
        runtimeEngineMode = "native";
        playbackState.isPlaying = true;
        const seed = makeTrack("replay-lost-end-seed", { duration: 9 });
        audioState.queue = [seed];
        audioState.currentTrack = seed;
        audioState.currentIndex = 0;
        let resolveVibe!: (result: {
            success: boolean;
            trackCount: number;
        }) => void;
        startVibeModeImpl = () =>
            new Promise((resolve) => {
                resolveVibe = resolve;
            });
        renderOrchestrator();
        await flushAsync();
        engine.duration = 9;
        engine.emit("load", { durationSec: 9 });
        engine.currentTime = engine.actualCurrentTime = 9;
        engine.trackEnded = true;
        engine.playing = false;
        engine.emit("end");
        await flushAsync();
        resolveVibe({ success: false, trackCount: 0 });
        await flushAsync();
        assert.equal(controlCalls.next, 1);
        playbackState.isPlaying = false;
        rerenderOrchestrator();
        await flushAsync();
        recordExplicitPlaybackResume();
        engine.trackEnded = false;
        if (useSeek) {
            for (const seek of seekSubscribers) await seek(0);
        } else {
            // Native play() on an ended element restarts from zero itself.
            engine.currentTime = engine.actualCurrentTime = 0;
        }
        playbackState.isPlaying = true;
        rerenderOrchestrator();
        await flushAsync();
        engine.playing = true;
        engine.emit("play");
        engine.currentTime = engine.actualCurrentTime = 4;
        if (progressBeforeEnd) engine.emit("timeupdate", { timeSec: 4 });
        await flushAsync();
        t.mock.timers.tick(30_000);
        await flushAsync();
        engine.currentTime = engine.actualCurrentTime = 8.8;
        if (progressBeforeEnd) engine.emit("timeupdate", { timeSec: 8.8 });
        engine.currentTime = engine.actualCurrentTime = 9;
        engine.trackEnded = true;
        engine.playing = false;
        if (!progressBeforeEnd) engine.emit("timeupdate", { timeSec: 9 });
        t.mock.timers.tick(2_000);
        await flushAsync();
        resolveVibe({ success: false, trackCount: 0 });
        await flushAsync();
        assert.equal(
            controlCalls.next,
            2,
            "the second completed play needs its own end handling",
        );
    });
}

test("a new end after replay requests its own continuation while the old request remains pending", async () => {
    runtimeEngineMode = "native";
    playbackState.isPlaying = true;
    const seed = makeTrack("replayed-pending-seed", { duration: 9 });
    audioState.queue = [seed];
    audioState.currentTrack = seed;
    const requests: Array<
        (result: { success: boolean; trackCount: number }) => void
    > = [];
    startVibeModeImpl = () => new Promise((resolve) => requests.push(resolve));
    renderOrchestrator();
    await flushAsync();
    engine.duration = 9;
    engine.emit("load", { durationSec: 9 });
    engine.currentTime = engine.actualCurrentTime = 9;
    engine.trackEnded = true;
    engine.playing = false;
    engine.emit("end");
    await flushAsync();
    recordExplicitPlaybackResume();
    engine.trackEnded = false;
    for (const seek of seekSubscribers) await seek(0);
    engine.playing = true;
    engine.currentTime = engine.actualCurrentTime = 4;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 4 });
    await flushAsync();
    engine.currentTime = engine.actualCurrentTime = 9;
    engine.trackEnded = true;
    engine.playing = false;
    engine.emit("end");
    await flushAsync();

    assert.equal(requests.length, 2);
    requests[0]({ success: false, trackCount: 0 });
    await flushAsync();
    assert.equal(controlCalls.next, 0);
    requests[1]({ success: false, trackCount: 0 });
    await flushAsync();
    assert.equal(controlCalls.next, 1);
});

test("remote history requires a current engine play instead of UI intent or a stale play event", async () => {
    playbackState.isPlaying = true;
    const track = makeTrack("yt:confirmed-history", {
        filePath: undefined,
        streamSource: "youtube",
        youtubeVideoId: "confirmed-history",
        artist: { name: "Artist" },
        album: { title: "Album" },
        duration: 100,
    });
    audioState.currentTrack = track;
    audioState.queue = [track];
    renderOrchestrator();
    await flushAsync(8);
    assert.equal(
        apiCalls.logPlay.length,
        0,
        "UI intent is not a confirmed run",
    );
    engine.emit("play");
    await flushAsync();
    assert.equal(
        apiCalls.logPlay.length,
        0,
        "an unready source cannot confirm a run",
    );
    engine.emit("load", { durationSec: 100 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 4 });
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 1);
    assert.equal(
        apiCalls.logPlay[0].trackRef.youtubeVideoId,
        "confirmed-history",
    );
});

test("a prior source play during the next load cannot create the next occurrence history", async () => {
    playbackState.isPlaying = true;
    const first = makeTrack("yt:history-old-source", {
        filePath: undefined,
        streamSource: "youtube",
        youtubeVideoId: "history-old-source",
        artist: { name: "Artist" },
        album: { title: "Album" },
        duration: 100,
    });
    const second = {
        ...first,
        id: "yt:history-new-source",
        youtubeVideoId: "history-new-source",
    };
    audioState.currentTrack = first;
    audioState.queue = [first, second];
    renderOrchestrator();
    await flushAsync(8);
    engine.emit("load", { durationSec: 100 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 4 });
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 1);
    audioState.currentTrack = second;
    audioState.currentIndex = 1;
    rerenderOrchestrator();
    await flushAsync(8);
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 0.1 });
    await flushAsync();
    assert.equal(
        apiCalls.logPlay.length,
        1,
        "the loading occurrence has no confirmed engine yet",
    );
    engine.emit("load", { durationSec: 100 });
    engine.emit("play");
    await flushAsync();
    assert.deepEqual(
        apiCalls.logPlay.map((row) => row.trackRef.youtubeVideoId),
        ["history-old-source", "history-new-source"],
    );
});

test("real progress can confirm remote history when the play event precedes load readiness", async () => {
    playbackState.isPlaying = true;
    const track = makeTrack("yt:history-progress-first", {
        filePath: undefined,
        streamSource: "youtube",
        youtubeVideoId: "history-progress-first",
        artist: { name: "Artist" },
        album: { title: "Album" },
        duration: 100,
    });
    audioState.currentTrack = track;
    audioState.queue = [track];
    renderOrchestrator();
    await flushAsync(8);
    engine.playing = true;
    engine.emit("play");
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 0);
    engine.currentTime = engine.actualCurrentTime = 2.4;
    engine.emit("timeupdate", { timeSec: 2.4 });
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 1);
    engine.emit("playerror", {
        error: new Error("decoder failed"),
        code: "3",
        recoverable: false,
    });
    await flushAsync(12);
    assert.equal(apiCalls.updatePlayEngagement[0]?.input.outcome, "failed");
    assert.equal(apiCalls.updatePlayEngagement[0]?.input.listenedSeconds, 2.4);
});

test("pause and seek keep the existing remote history run and exclude seek distance", async () => {
    playbackState.isPlaying = true;
    const track = makeTrack("yt:history-seek", {
        filePath: undefined,
        streamSource: "youtube",
        youtubeVideoId: "history-seek",
        artist: { name: "Artist" },
        album: { title: "Album" },
        duration: 100,
    });
    audioState.currentTrack = track;
    audioState.queue = [track];
    renderOrchestrator();
    await flushAsync(8);
    engine.emit("load", { durationSec: 100 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 8 });
    recordExplicitPlaybackPause();
    playbackState.isPlaying = false;
    engine.playing = false;
    engine.emit("pause");
    rerenderOrchestrator();
    await flushAsync();
    recordExplicitPlaybackSeek();
    engine.currentTime = engine.actualCurrentTime = 60;
    engine.emit("seek", { timeSec: 60 });
    recordExplicitPlaybackResume();
    playbackState.isPlaying = true;
    engine.playing = true;
    rerenderOrchestrator();
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 60 });
    engine.emit("timeupdate", { timeSec: 64 });
    engine.emit("end");
    await flushAsync(12);
    assert.equal(apiCalls.logPlay.length, 1);
    assert.deepEqual(
        apiCalls.updatePlayEngagement.map((row) => row.input),
        [{ listenedSeconds: 12, completionRatio: 1, outcome: "completed" }],
    );
});

test("metadata refresh on the loaded remote occurrence does not create another listening run", async () => {
    playbackState.isPlaying = true;
    const track = makeTrack("yt:history-metadata", {
        filePath: undefined,
        streamSource: "youtube",
        youtubeVideoId: "history-metadata",
        artist: { name: "Artist" },
        album: { title: "Album" },
        duration: 100,
    });
    audioState.currentTrack = track;
    audioState.queue = [track];
    renderOrchestrator();
    await flushAsync(8);
    engine.emit("load", { durationSec: 100 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 4 });
    await flushAsync();
    const loads = engine.loadCalls.length;
    audioState.currentTrack = {
        ...track,
        title: "Updated display title",
        artist: { name: "Corrected artist" },
    };
    audioState.queue = [audioState.currentTrack];
    rerenderOrchestrator();
    await flushAsync();
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 8 });
    await flushAsync();
    assert.equal(engine.loadCalls.length, loads);
    assert.equal(apiCalls.logPlay.length, 1);
    assert.equal(apiCalls.updatePlayEngagement.length, 0);
});

test("a completed repeat-one playback creates a new confirmed history run", async () => {
    playbackState.isPlaying = true;
    audioState.repeatMode = "one";
    const track = makeTrack("yt:history-repeat", {
        filePath: undefined,
        streamSource: "youtube",
        youtubeVideoId: "history-repeat",
        artist: { name: "Artist" },
        album: { title: "Album" },
        duration: 10,
    });
    audioState.currentTrack = track;
    audioState.queue = [track];
    renderOrchestrator();
    await flushAsync(8);
    engine.duration = 10;
    engine.emit("load", { durationSec: 10 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 10 });
    engine.trackEnded = true;
    engine.playing = false;
    engine.emit("end");
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 1);
    engine.trackEnded = false;
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 5 });
    engine.emit("timeupdate", { timeSec: 10 });
    engine.trackEnded = true;
    engine.playing = false;
    engine.emit("end");
    await flushAsync(12);
    assert.equal(apiCalls.logPlay.length, 2);
    assert.deepEqual(
        apiCalls.updatePlayEngagement.map((row) => row.input),
        [
            { listenedSeconds: 10, completionRatio: 1, outcome: "completed" },
            { listenedSeconds: 10, completionRatio: 1, outcome: "completed" },
        ],
    );
});

test("removing a past queue row preserves the playing run, progress and engine source", async () => {
    playbackState.isPlaying = true;
    const track = makeTrack("yt:history-remap", {
        filePath: undefined,
        streamSource: "youtube",
        youtubeVideoId: "history-remap",
        artist: { name: "Artist" },
        album: { title: "Album" },
        duration: 100,
    });
    audioState.currentTrack = track;
    audioState.queue = [makeTrack("past-row"), track, makeTrack("future-row")];
    audioState.currentIndex = 1;
    audioState.localTrackPlaybackOccurrence = 1;
    renderOrchestrator();
    await flushAsync(8);
    engine.emit("load", { durationSec: 100 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 5 });
    await flushAsync();
    const loads = engine.loadCalls.length;
    audioState.queue = audioState.queue.slice(1);
    audioState.currentIndex = 0;
    rerenderOrchestrator();
    await flushAsync(8);
    engine.emit("timeupdate", { timeSec: 9 });
    await flushAsync();
    assert.equal(engine.loadCalls.length, loads);
    assert.equal(apiCalls.logPlay.length, 1);
    assert.equal(apiCalls.updatePlayEngagement.length, 0);
    engine.emit("end");
    await flushAsync(12);
    assert.deepEqual(
        apiCalls.updatePlayEngagement.map((row) => row.input),
        [{ listenedSeconds: 9, completionRatio: 1, outcome: "completed" }],
    );
});

test("an explicit new occurrence of the same object and index reloads before confirming another run", async () => {
    playbackState.isPlaying = true;
    const track = makeTrack("yt:history-same-object", {
        filePath: undefined,
        streamSource: "youtube",
        youtubeVideoId: "history-same-object",
        artist: { name: "Artist" },
        album: { title: "Album" },
        duration: 100,
    });
    audioState.currentTrack = track;
    audioState.queue = [track];
    audioState.localTrackPlaybackOccurrence = 1;
    renderOrchestrator();
    await flushAsync(8);
    engine.emit("load", { durationSec: 100 });
    engine.playing = true;
    engine.emit("play");
    engine.emit("timeupdate", { timeSec: 8 });
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 1);
    const loads = engine.loadCalls.length;
    audioState.localTrackPlaybackOccurrence++;
    rerenderOrchestrator();
    await flushAsync(8);
    assert.equal(engine.loadCalls.length, loads + 1);
    assert.equal(
        apiCalls.logPlay.length,
        1,
        "new selection must wait for its own engine readiness",
    );
    engine.playing = true;
    engine.emit("play");
    await flushAsync();
    assert.equal(
        apiCalls.logPlay.length,
        1,
        "the old loading source cannot confirm the new selection",
    );
    engine.emit("load", { durationSec: 100 });
    engine.playing = true;
    engine.emit("play");
    await flushAsync();
    assert.equal(apiCalls.logPlay.length, 2);
    assert.deepEqual(
        apiCalls.updatePlayEngagement.map((row) => row.input),
        [{ listenedSeconds: 8, completionRatio: 0.08, outcome: "skipped" }],
    );
});
