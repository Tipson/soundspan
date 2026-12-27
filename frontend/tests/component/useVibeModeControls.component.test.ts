import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import ReactDefault from "react";
import { readFileSync } from "node:fs";
import {
    readOrderedWavePage,
    orderedWaveQueueCheckpoints,
} from "../../lib/audio/orderedWaveSequence";
import { toProviderPlaybackTrack } from "../../lib/audio/providerRadioContinuation";
import {
    recordExplicitPlaybackPause,
    recordExplicitPlaybackResume,
    reservePlaybackIntent,
    writePlaybackAdvanceOrigin,
} from "../../lib/audio-engine/playbackAdvanceOrigin";
import { audioSeekEmitter } from "../../lib/audio-seek-emitter";
import { RecommendationQueueFeedback } from "../../lib/audio/recommendationQueueFeedback";
import { getRecommendationSessionId } from "../../lib/recommendationSession";
import { RecommendationQueueAdmissionPolicy } from "../../lib/audio/recommendationQueueAdmissionPolicy";
import type {
    FiniteQueueAdmissionReference,
    RecommendationQueueAdmissionResult,
} from "../../lib/audio/recommendationQueueAdmission";
import type { Track } from "../../lib/audio-state-context";

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((done, fail) => {
        resolve = done;
        reject = fail;
    });
    return { promise, resolve, reject };
}

type Effect = () => void | (() => void);

class HookLifecycleHarness {
    private hookIndex = 0;
    private readonly refs: Array<{ current: unknown }> = [];
    private pendingLayoutEffects: Effect[] = [];
    private pendingPassiveEffects: Effect[] = [];

    beginRender() {
        this.hookIndex = 0;
        this.pendingLayoutEffects = [];
        this.pendingPassiveEffects = [];
    }

    commitRender() {
        activeHarness = null;
        const effects = this.pendingLayoutEffects;
        this.pendingLayoutEffects = [];
        effects.forEach((effect) => effect());
    }

    flushPassiveEffects() {
        const effects = this.pendingPassiveEffects;
        this.pendingPassiveEffects = [];
        effects.forEach((effect) => effect());
    }

    useRef<T>(initialValue: T): { current: T } {
        const index = this.hookIndex++;
        this.refs[index] ??= { current: initialValue };
        return this.refs[index] as { current: T };
    }

    useLayoutEffect(effect: Effect) {
        this.hookIndex++;
        this.pendingLayoutEffects.push(effect);
    }

    useEffect(effect: Effect) {
        this.hookIndex++;
        this.pendingPassiveEffects.push(effect);
    }

    useCallback<T>(callback: T): T {
        this.hookIndex++;
        return callback;
    }
}

let activeHarness: HookLifecycleHarness | null = null;

function requireActiveHarness(): HookLifecycleHarness {
    assert.ok(activeHarness, "hook rendered outside its lifecycle harness");
    return activeHarness;
}

mock.module("react", {
    defaultExport: ReactDefault,
    namedExports: {
        useCallback: <T>(callback: T) =>
            requireActiveHarness().useCallback(callback),
        useEffect: (effect: Effect) => requireActiveHarness().useEffect(effect),
        useLayoutEffect: (effect: Effect) =>
            requireActiveHarness().useLayoutEffect(effect),
        useRef: <T>(initialValue: T) =>
            requireActiveHarness().useRef(initialValue),
    },
});

const feedRequests: Array<Deferred<Record<string, unknown>>> = [];
const vibeRequests: Array<Deferred<Record<string, unknown>>> = [];
const feedRequestPaths: string[] = [];
const feedRequestOptions: Array<
    { timeoutMs?: number; retryOnTimeout?: boolean } | undefined
> = [];
let sessionGeneration = 0;
let orderedWaveCapabilities: (() => Promise<unknown>) | undefined;

function captureRequest(
    path: string,
    options?: { timeoutMs?: number; retryOnTimeout?: boolean },
) {
    const request = deferred<Record<string, unknown>>();
    feedRequests.push(request);
    feedRequestPaths.push(path);
    feedRequestOptions.push(options);
    return request.promise;
}

mock.module("@/lib/api", {
    namedExports: {
        api: {
            get getFeatures() {
                return orderedWaveCapabilities;
            },
            getSessionGeneration: () => sessionGeneration,
            getRadioContinuation: (input: {
                origin: {
                    kind: string;
                    source: string;
                    id?: string;
                    name?: string;
                };
                cursor: number;
                sessionId: string;
            }) => {
                const type =
                    input.origin.kind === "artist"
                        ? input.origin.source === "library"
                            ? "artist"
                            : "artist-name"
                        : input.origin.source === "youtube"
                          ? "youtube"
                          : "vibe";
                const params = new URLSearchParams({
                    type,
                    value: input.origin.id ?? input.origin.name ?? "",
                    cursor: String(input.cursor),
                    sessionId: input.sessionId,
                });
                return captureRequest(`/personalized/radio?${params}`, {
                    timeoutMs: 17000,
                    retryOnTimeout: false,
                });
            },
            request: (
                path: string,
                options?: { timeoutMs?: number; retryOnTimeout?: boolean },
            ) => {
                const request = deferred<Record<string, unknown>>();
                feedRequests.push(request);
                feedRequestPaths.push(path);
                feedRequestOptions.push(options);
                return request.promise;
            },
            getVibeSimilarTracks: () => {
                const request = deferred<Record<string, unknown>>();
                vibeRequests.push(request);
                return request.promise;
            },
        },
    },
});

mock.module("@/lib/listen-together-socket", {
    namedExports: {
        listenTogetherSocket: {
            addToQueue: async () => ({
                acceptedCount: 0,
                skippedCount: 0,
                truncated: false,
            }),
        },
    },
});

mock.module("@/lib/logger", {
    namedExports: {
        frontendLogger: { error: () => undefined },
    },
});

mock.module("sonner", {
    namedExports: {
        toast: { info: () => undefined, error: () => undefined },
    },
});

beforeEach(() => {
    feedRequests.length = 0;
    vibeRequests.length = 0;
    feedRequestPaths.length = 0;
    feedRequestOptions.length = 0;
    activeHarness = null;
    sessionGeneration = 0;
    orderedWaveCapabilities = undefined;
    recordExplicitPlaybackResume();
});

test("one refill shares one reset budget across an empty reset page", async () => {
    const { useVibeModeControls } =
        await import("../../lib/audio/useVibeModeControls");
    const fixture = JSON.parse(
        readFileSync(
            new URL("../../../fixtures/ordered-wave-v1.json", import.meta.url),
            "utf8",
        ),
    );
    const first = readOrderedWavePage({
        orderedWave: fixture.cases[0].orderedWave,
    })!;
    const queue = first.items.map((row) => toProviderPlaybackTrack(row.track));
    const audio = makeAudioState(
        queue.at(-1)! as never,
        queue as never,
        5,
        true,
    );
    audio.state.waveLanguage = "any";
    const owner = {
        authGeneration: sessionGeneration,
        sessionId: getRecommendationSessionId(),
        intent: JSON.stringify(["for-you", null, "any"]),
    };
    assert.equal(orderedWaveQueueCheckpoints.commit(queue, first, owner), true);
    orderedWaveCapabilities = async () => ({ orderedWave: { version: 1 } });
    const published: Track[][] = [];
    audio.state.setQueue = ((value: Track[] | ((q: Track[]) => Track[])) =>
        published.push(
            typeof value === "function" ? value(queue) : value,
        )) as never;
    const harness = new HookLifecycleHarness();
    harness.beginRender();
    activeHarness = harness;
    const controls = useVibeModeControls({
        state: audio.state as never,
        getActiveListenTogetherSession: () => null,
        showQueueMutationToasts: () => {},
    });
    harness.commitRender();
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    const resetError = () =>
        Object.assign(new Error("reset"), {
            status: 409,
            data: { code: "WAVE_SEQUENCE_RESET" },
        });
    const empty = {
        shelves: { listenAgain: [], quickPicks: [], discovery: [] },
        generationId: "empty-reset",
        nextCursor: 0,
        orderedWave: {
            version: 1,
            sequenceId: "22222222-2222-4222-8222-222222222222",
            startPosition: 0,
            items: [],
            nextCursor: "ZW1wdHk",
            tail: [],
        },
    };
    const pending = controls.startVibeMode();
    await tick();
    feedRequests[0].reject(resetError());
    await tick();
    feedRequests[1].resolve(empty);
    await tick();
    feedRequests[2].reject(resetError());
    await tick();
    if (feedRequests[3]) feedRequests[3].resolve(empty);
    await pending;
    assert.equal(
        feedRequestPaths.filter(
            (path) =>
                !new URL(path, "https://test").searchParams.has(
                    "waveSequenceCursor",
                ),
        ).length,
        1,
    );
    assert.equal(feedRequests.length, 3);
    assert.deepEqual(published, []);
    assert.equal(audio.state.currentIndex, 5);
    assert.equal(audio.state.currentTrack, queue.at(-1));
});

test("ordered Wave appends the exact next server page and retains current/history", async () => {
    const { useVibeModeControls } =
        await import("../../lib/audio/useVibeModeControls");
    const fixture = JSON.parse(
        readFileSync(
            new URL("../../../fixtures/ordered-wave-v1.json", import.meta.url),
            "utf8",
        ),
    );
    const first = readOrderedWavePage({
        orderedWave: fixture.cases[0].orderedWave,
    })!;
    const queue = first.items.map((row) => toProviderPlaybackTrack(row.track));
    const audio = makeAudioState(
        queue.at(-1)! as never,
        queue as never,
        5,
        true,
    );
    audio.state.waveLanguage = "any";
    const owner = {
        authGeneration: sessionGeneration,
        sessionId: getRecommendationSessionId(),
        intent: JSON.stringify(["for-you", null, "any"]),
    };
    assert.equal(orderedWaveQueueCheckpoints.commit(queue, first, owner), true);
    const published: Track[][] = [];
    audio.state.setQueue = ((value: Track[] | ((queue: Track[]) => Track[])) =>
        published.push(
            typeof value === "function" ? value(queue) : value,
        )) as never;
    const harness = new HookLifecycleHarness();
    harness.beginRender();
    activeHarness = harness;
    const controls = useVibeModeControls({
        state: audio.state as never,
        getActiveListenTogetherSession: () => null,
        showQueueMutationToasts: () => {},
    });
    harness.commitRender();
    const pending = controls.startVibeMode();
    assert.equal(
        new URL(feedRequestPaths[0], "https://test").searchParams.get(
            "waveSequenceVersion",
        ),
        "1",
    );
    const next = structuredClone(fixture.cases[1].orderedWave);
    next.startPosition = 6;
    next.items.forEach(
        (row: { position: number }, index: number) =>
            (row.position = 6 + index),
    );
    next.tail.forEach(
        (row: { position: number }, index: number) =>
            (row.position = 7 + index),
    );
    feedRequests[0].resolve({
        shelves: { listenAgain: [], quickPicks: [], discovery: [] },
        orderedWave: next,
        generationId: "next-generation",
        nextCursor: 8,
    });
    assert.deepEqual(await pending, { success: true, trackCount: 3 });
    assert.equal(published.length, 1);
    assert.deepEqual(published[0].slice(0, queue.length), queue);
    assert.deepEqual(
        published[0].slice(queue.length).map((row) => row.id),
        next.items.map((row: { track: { id: string } }) => row.track.id),
    );
    assert.equal(
        orderedWaveQueueCheckpoints.capture(published[0], owner)?.nextPosition,
        9,
    );
    assert.equal(audio.mutations.includes("track"), false);
    assert.equal(audio.mutations.includes("index"), false);
});

test("ordered replace-upcoming rejects a page after manual reorder even with unchanged tail", async () => {
    const { useVibeModeControls } =
        await import("../../lib/audio/useVibeModeControls");
    const fixture = JSON.parse(
        readFileSync(
            new URL("../../../fixtures/ordered-wave-v1.json", import.meta.url),
            "utf8",
        ),
    );
    const first = readOrderedWavePage({
        orderedWave: fixture.cases[0].orderedWave,
    })!;
    const queue = first.items.map((row) => toProviderPlaybackTrack(row.track));
    const audio = makeAudioState(queue[0] as never, queue as never, 0, true);
    audio.state.waveLanguage = "any";
    orderedWaveCapabilities = async () => ({ orderedWave: { version: 1 } });
    const harness = new HookLifecycleHarness();
    const useRenderedControls = () => {
        harness.beginRender();
        activeHarness = harness;
        const controls = useVibeModeControls({
            state: audio.state as never,
            getActiveListenTogetherSession: () => null,
            showQueueMutationToasts: () => {},
        });
        harness.commitRender();
        return controls;
    };
    const pending = useRenderedControls().startVibeMode({
        queueStrategy: "replace-upcoming",
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(feedRequests.length, 1);
    [queue[1], queue[2]] = [queue[2], queue[1]];
    audio.state.queue = [...queue] as never;
    useRenderedControls();
    const next = structuredClone(fixture.cases[1].orderedWave);
    next.startPosition = 0;
    next.items.forEach(
        (row: { position: number }, index: number) => (row.position = index),
    );
    next.tail.forEach(
        (row: { position: number }, index: number) =>
            (row.position = 1 + index),
    );
    feedRequests[0].resolve({
        shelves: { listenAgain: [], quickPicks: [], discovery: [] },
        orderedWave: next,
        generationId: "late-generation",
    });
    assert.deepEqual(await pending, { success: false, trackCount: 0 });
    assert.deepEqual(audio.mutations, []);
});

test("explicit station continuation uses the original seed rather than the current provider track", async () => {
    const { useVibeModeControls } =
        await import("../../lib/audio/useVibeModeControls");
    const harness = new HookLifecycleHarness();
    const origin = {
        kind: "track",
        source: "youtube",
        id: "AAAAAAAAAAA",
    } as const;
    const seed = { ...makeProviderTrack("BBBBBBBBBBB"), radioOrigin: origin };
    const audio = makeAudioState(seed);
    let committed: unknown[] = [];
    audio.state.setQueue = ((
        value:
            | typeof audio.state.queue
            | ((queue: typeof audio.state.queue) => typeof audio.state.queue),
    ) => {
        committed =
            typeof value === "function" ? value(audio.state.queue) : value;
    }) as typeof audio.state.setQueue;
    harness.beginRender();
    activeHarness = harness;
    const controls = useVibeModeControls({
        state: audio.state as never,
        getActiveListenTogetherSession: () => null,
        showQueueMutationToasts: () => undefined,
    });
    harness.commitRender();
    const pending = controls.startVibeMode();
    assert.equal(
        new URL(feedRequestPaths[0], "https://fixture.test").pathname,
        "/personalized/radio",
    );
    assert.equal(
        new URL(feedRequestPaths[0], "https://fixture.test").searchParams.get(
            "value",
        ),
        origin.id,
    );
    feedRequests[0].resolve({
        tracks: [{ ...makeProviderTrack("CCCCCCCCCCC"), source: "youtube" }],
        radioOrigin: origin,
        generationId: "generation-1",
        nextCursor: 1,
    });
    assert.deepEqual(await pending, { success: true, trackCount: 1 });
    assert.equal(
        (committed[1] as { radioOrigin: { id: string } }).radioOrigin.id,
        origin.id,
    );
});

for (const initialOrigin of [
    undefined,
    { kind: "track", source: "youtube", id: "AAAAAAAAAAA" },
] as const) {
    test(`late ${initialOrigin ? "station" : "Wave"} response cannot commit after same-ID station metadata changes`, async () => {
        const { useVibeModeControls } =
            await import("../../lib/audio/useVibeModeControls");
        const harness = new HookLifecycleHarness();
        const seed = {
            ...makeProviderTrack("BBBBBBBBBBB"),
            radioOrigin: initialOrigin,
        };
        const audio = makeAudioState(seed);
        const origin = {
            kind: "artist",
            source: "discovery",
            name: "Other Artist",
        } as const;
        const commits: unknown[] = [];
        function RenderControls(state: typeof audio.state) {
            harness.beginRender();
            activeHarness = harness;
            const controls = useVibeModeControls({
                state: state as never,
                getActiveListenTogetherSession: () => null,
                showQueueMutationToasts: () => undefined,
            });
            harness.commitRender();
            return controls;
        }
        const pending = RenderControls(audio.state).startVibeMode({
            queueCommitToken: {},
            onLocalQueueCommit: (commit) => commits.push(commit),
        });
        RenderControls({
            ...audio.state,
            currentTrack: { ...seed, radioOrigin: origin },
        } as typeof audio.state);
        feedRequests[0].resolve(
            initialOrigin
                ? {
                      tracks: [
                          {
                              ...makeProviderTrack("CCCCCCCCCCC"),
                              source: "youtube",
                          },
                      ],
                      radioOrigin: initialOrigin,
                      generationId: "generation-1",
                      nextCursor: 1,
                  }
                : {
                      shelves: {
                          discovery: [makeProviderTrack("CCCCCCCCCCC")],
                          quickPicks: [],
                          listenAgain: [],
                      },
                  },
        );
        assert.deepEqual(await pending, { success: false, trackCount: 0 });
        assert.deepEqual(audio.mutations, []);
        assert.deepEqual(commits, []);
    });
}

function makeProviderTrack(videoId: string) {
    return {
        id: `yt:${videoId}`,
        title: `Track ${videoId}`,
        duration: 180,
        artist: { id: null, name: "Artist" },
        album: { id: null, title: "Album" },
        streamSource: "youtube" as const,
        youtubeVideoId: videoId,
        provider: { source: "youtube" as const, youtubeVideoId: videoId },
    };
}

function makeAudioState(
    track: ReturnType<typeof makeProviderTrack>,
    queue: ReturnType<typeof makeProviderTrack>[] = [track],
    currentIndex = 0,
    vibeMode = false,
    waveMode: "for-you" | "new" | "familiar" = "for-you",
    waveMood:
        | "calm"
        | "energetic"
        | "focus"
        | "workout"
        | "favorites"
        | "forgotten"
        | null = null,
) {
    const mutations: string[] = [];
    const feedback = new RecommendationQueueFeedback();
    return {
        state: {
            currentTrack: track,
            currentIndex,
            queue,
            vibeMode,
            waveMode,
            waveMood,
            waveLanguage: "ru",
            recommendationFeedback: {
                allows: feedback.allows.bind(feedback),
                reset: feedback.reset.bind(feedback),
                revision: 0,
            },
            setIsShuffle: () => mutations.push("shuffle"),
            setShuffleIndices: () => mutations.push("shuffle-indices"),
            setVibeMode: () => mutations.push("vibe-mode"),
            setWaveMood: () => mutations.push("wave-mood"),
            setVibeSourceFeatures: () => mutations.push("vibe-features"),
            setVibeQueueIds: (_ids: string[]) => mutations.push("vibe-ids"),
            setQueue: () => mutations.push("queue"),
            setCurrentIndex: () => mutations.push("index"),
            setCurrentTrack: () => mutations.push("track"),
        },
        mutations,
        feedback,
    };
}

for (const station of [
    { kind: "track", source: "library", id: "original-local" },
    { kind: "artist", source: "library", id: "original-artist" },
    { kind: "artist", source: "discovery", name: "Original Artist" },
] as const) {
    test(`${station.kind}/${station.source} continuation appends without changing selection or enabling Vibe`, async () => {
        const { useVibeModeControls } =
            await import("../../lib/audio/useVibeModeControls");
        const harness = new HookLifecycleHarness();
        const playing = {
            id: "current-local",
            title: "Current",
            duration: 180,
            artist: { id: "current-artist", name: "Current Artist" },
            album: { id: "album-1", title: "Album" },
            radioOrigin: station,
        };
        const audio = makeAudioState(makeProviderTrack("AAAAAAAAAAA"));
        const committed: { queue: unknown[] } = { queue: [] };
        const state = {
            ...audio.state,
            currentTrack: playing,
            queue: [playing],
            setQueue: (queue: unknown[]) => {
                committed.queue = queue;
            },
        };
        harness.beginRender();
        activeHarness = harness;
        const controls = useVibeModeControls({
            state: state as never,
            getActiveListenTogetherSession: () => null,
            showQueueMutationToasts: () => undefined,
        });
        harness.commitRender();
        const pending = controls.startVibeMode();
        assert.equal(vibeRequests.length, 0);
        assert.equal(
            new URL(feedRequestPaths[0], "https://fixture.test").pathname,
            "/personalized/radio",
        );
        feedRequests[0].resolve({
            radioOrigin: station,
            tracks: [
                {
                    id: "fresh-local",
                    title: "Fresh",
                    duration: 180,
                    source: "library",
                    provider: { youtubeVideoId: null, tidalTrackId: null },
                    artist: { name: "Fresh Artist" },
                    album: { title: "Fresh Album" },
                },
            ],
            generationId: "generation-1",
            nextCursor: 1,
        });
        assert.deepEqual(await pending, { success: true, trackCount: 1 });
        assert.equal(committed.queue[0], playing);
        assert.deepEqual(
            (committed.queue[1] as { radioOrigin: unknown }).radioOrigin,
            station,
        );
        assert.deepEqual(audio.mutations, []);
    });
}

test("artist continuation keeps its cursor while Vibe stays disabled and resets on a new station", async () => {
    const { useVibeModeControls } =
        await import("../../lib/audio/useVibeModeControls");
    const harness = new HookLifecycleHarness();
    const first = {
        kind: "artist",
        source: "library",
        id: "artist-1",
    } as const;
    const second = {
        kind: "artist",
        source: "library",
        id: "artist-2",
    } as const;
    const base = makeProviderTrack("AAAAAAAAAAA");
    const audio = makeAudioState(base);
    function RenderControls(origin: typeof first | typeof second) {
        const track = { ...base, radioOrigin: origin };
        harness.beginRender();
        activeHarness = harness;
        const controls = useVibeModeControls({
            state: {
                ...audio.state,
                currentTrack: track,
                queue: [track],
            } as never,
            getActiveListenTogetherSession: () => null,
            showQueueMutationToasts: () => undefined,
        });
        harness.commitRender();
        return controls;
    }
    for (const [index, origin, cursor, next] of [
        [0, first, 0, 7],
        [1, first, 7, 8],
        [2, second, 0, 1],
    ] as const) {
        const pending = RenderControls(origin).startVibeMode();
        assert.equal(
            new URL(
                feedRequestPaths[index],
                "https://fixture.test",
            ).searchParams.get("cursor"),
            String(cursor),
        );
        feedRequests[index].resolve({
            radioOrigin: origin,
            tracks: [
                { ...makeProviderTrack("BBBBBBBBBBB"), source: "youtube" },
            ],
            generationId: "generation-1",
            nextCursor: next,
        });
        assert.deepEqual(await pending, { success: true, trackCount: 1 });
    }
    assert.equal(audio.mutations.includes("vibe-mode"), false);
});

for (const action of [
    "pause",
    "seek",
    "replacement",
    "auth",
    "group",
    "shuffle",
    "stop",
    "clear origin",
] as const) {
    test(`original station response cannot commit after ${action}`, async () => {
        const { useVibeModeControls } =
            await import("../../lib/audio/useVibeModeControls");
        const harness = new HookLifecycleHarness();
        const origin = {
            kind: "track",
            source: "youtube",
            id: "AAAAAAAAAAA",
        } as const;
        const seed = {
            ...makeProviderTrack("BBBBBBBBBBB"),
            radioOrigin: origin,
        };
        const audio = makeAudioState(seed);
        const initial = { ...audio.state, isShuffle: false };
        let groupId: string | null = null;
        function RenderControls(state: typeof initial) {
            harness.beginRender();
            activeHarness = harness;
            const controls = useVibeModeControls({
                state: state as never,
                getActiveListenTogetherSession: () =>
                    groupId ? ({ groupId } as never) : null,
                showQueueMutationToasts: () => undefined,
            });
            harness.commitRender();
            return controls;
        }
        const controls = RenderControls(initial);
        const commits: unknown[] = [];
        const pending = controls.startVibeMode({
            queueCommitToken: {},
            onLocalQueueCommit: (commit) => commits.push(commit),
        });
        if (action === "pause") recordExplicitPlaybackPause();
        if (action === "seek") audioSeekEmitter.emit(20);
        if (action === "replacement") reservePlaybackIntent();
        if (action === "auth") sessionGeneration++;
        if (action === "group") groupId = "new-group";
        if (action === "shuffle")
            RenderControls({ ...initial, isShuffle: true });
        if (action === "stop") {
            controls.stopVibeMode();
            audio.mutations.length = 0;
        }
        if (action === "clear origin")
            RenderControls({
                ...initial,
                currentTrack: { ...seed, radioOrigin: undefined },
            } as typeof initial);
        feedRequests[0].resolve({
            radioOrigin: origin,
            tracks: [
                { ...makeProviderTrack("CCCCCCCCCCC"), source: "youtube" },
            ],
            generationId: "generation-1",
            nextCursor: 1,
        });
        assert.deepEqual(await pending, { success: false, trackCount: 0 });
        assert.deepEqual(commits, []);
        assert.deepEqual(audio.mutations, []);
        assert.equal(feedRequests.length, 1);
    });
}

test("an exhausted original station finishes after two pages without Home or DNA fallback", async () => {
    const { useVibeModeControls } =
        await import("../../lib/audio/useVibeModeControls");
    const harness = new HookLifecycleHarness();
    const origin = {
        kind: "track",
        source: "youtube",
        id: "AAAAAAAAAAA",
    } as const;
    const seed = { ...makeProviderTrack("BBBBBBBBBBB"), radioOrigin: origin };
    const audio = makeAudioState(seed);
    harness.beginRender();
    activeHarness = harness;
    const controls = useVibeModeControls({
        state: audio.state as never,
        getActiveListenTogetherSession: () => null,
        showQueueMutationToasts: () => undefined,
    });
    harness.commitRender();
    const pending = controls.startVibeMode();
    feedRequests[0].resolve({ radioOrigin: origin, tracks: [], nextCursor: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(feedRequests.length, 2);
    feedRequests[1].resolve({ radioOrigin: origin, tracks: [], nextCursor: 2 });
    assert.deepEqual(await pending, { success: false, trackCount: 0 });
    assert.ok(
        feedRequestPaths.every(
            (path) =>
                new URL(path, "https://fixture.test").pathname ===
                "/personalized/radio",
        ),
    );
    assert.equal(vibeRequests.length, 0);
    assert.deepEqual(audio.mutations, []);
});

test("provider continuation keeps the active Wave mood outside the Vibe route", async () => {
    const { useVibeModeControls } =
        await import("../../lib/audio/useVibeModeControls");
    const harness = new HookLifecycleHarness();
    const seed = makeProviderTrack("AAAAAAAAAAA");
    const audio = makeAudioState(seed, [seed], 0, true, "new", "workout");

    harness.beginRender();
    activeHarness = harness;
    const controls = useVibeModeControls({
        state: audio.state as never,
        getActiveListenTogetherSession: () => null,
        showQueueMutationToasts: () => undefined,
    });
    harness.commitRender();

    const result = controls.startVibeMode();
    await Promise.resolve();
    const requestUrl = new URL(feedRequestPaths[0], "https://soundspan.test");
    assert.equal(requestUrl.searchParams.get("mode"), "new");
    assert.equal(requestUrl.searchParams.get("mood"), "workout");
    assert.equal(requestUrl.searchParams.get("language"), "ru");

    feedRequests[0].resolve({
        shelves: {
            discovery: [makeProviderTrack("BBBBBBBBBBB")],
            quickPicks: [],
            listenAgain: [],
        },
        degraded: false,
        reason: null,
        seedCount: 1,
        nextCursor: 1,
    });
    assert.deepEqual(await result, { success: true, trackCount: 1 });
});

test("provider radio advances its cursor and sends the bounded queue exclusions on continuation", async () => {
    const { useVibeModeControls } =
        await import("../../lib/audio/useVibeModeControls");
    const harness = new HookLifecycleHarness();
    const seed = makeProviderTrack("AAAAAAAAAAA");
    const firstFresh = makeProviderTrack("BBBBBBBBBBB");
    const initial = makeAudioState(seed, [seed], 0, false, "familiar");
    const continued = makeAudioState(
        seed,
        [seed, firstFresh],
        0,
        true,
        "familiar",
    );

    function HookProbe(audioState: typeof initial.state) {
        harness.beginRender();
        activeHarness = harness;
        const controls = useVibeModeControls({
            state: audioState as never,
            getActiveListenTogetherSession: () => null,
            showQueueMutationToasts: () => undefined,
        });
        harness.commitRender();
        return controls;
    }

    const initialControls = HookProbe(initial.state);
    const firstResult = initialControls.startVibeMode();
    await Promise.resolve();
    feedRequests[0].resolve({
        shelves: {
            discovery: [makeProviderTrack("discovery-decoy")],
            quickPicks: [],
            listenAgain: [firstFresh],
        },
        degraded: false,
        reason: null,
        seedCount: 1,
        nextCursor: 4,
    });
    assert.deepEqual(await firstResult, { success: true, trackCount: 1 });

    let waveIds: string[] = [];
    const continuedControls = HookProbe({
        ...continued.state,
        setVibeQueueIds: (ids: string[]) => {
            waveIds = ids;
            return continued.state.setVibeQueueIds(ids);
        },
    });
    const secondResult = continuedControls.startVibeMode();
    await Promise.resolve();
    const secondUrl = new URL(feedRequestPaths[1], "https://soundspan.test");
    assert.equal(secondUrl.searchParams.get("cursor"), "4");
    assert.equal(secondUrl.searchParams.get("mode"), "familiar");
    assert.deepEqual(secondUrl.searchParams.get("exclude")?.split(","), [
        "AAAAAAAAAAA",
        "BBBBBBBBBBB",
    ]);

    feedRequests[1].resolve({
        shelves: {
            discovery: [makeProviderTrack("another-discovery-decoy")],
            quickPicks: [],
            listenAgain: [makeProviderTrack("CCCCCCCCCCC")],
        },
        degraded: false,
        reason: null,
        seedCount: 1,
        nextCursor: 5,
    });
    assert.deepEqual(await secondResult, { success: true, trackCount: 1 });
    assert.deepEqual(waveIds, [
        seed.id,
        firstFresh.id,
        makeProviderTrack("CCCCCCCCCCC").id,
    ]);
});

test("provider radio advances to another seed page when the first continuation only repeats queued tracks", async () => {
    const { useVibeModeControls } =
        await import("../../lib/audio/useVibeModeControls");
    const harness = new HookLifecycleHarness();
    const seed = makeProviderTrack("AAAAAAAAAAA");
    const audio = makeAudioState(seed, [seed], 0, true);

    harness.beginRender();
    activeHarness = harness;
    const controls = useVibeModeControls({
        state: audio.state as never,
        getActiveListenTogetherSession: () => null,
        showQueueMutationToasts: () => undefined,
    });
    harness.commitRender();

    const result = controls.startVibeMode();
    await Promise.resolve();
    feedRequests[0].resolve({
        shelves: {
            discovery: [seed],
            quickPicks: [],
            listenAgain: [],
        },
        degraded: false,
        reason: null,
        seedCount: 1,
        nextCursor: 1,
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(feedRequests.length, 2);
    assert.deepEqual(feedRequestOptions, [
        { timeoutMs: 17_000, retryOnTimeout: false },
        { timeoutMs: 17_000, retryOnTimeout: false },
    ]);
    assert.equal(
        new URL(feedRequestPaths[1], "https://soundspan.test").searchParams.get(
            "cursor",
        ),
        "1",
    );
    feedRequests[1].resolve({
        shelves: {
            discovery: [makeProviderTrack("BBBBBBBBBBB")],
            quickPicks: [],
            listenAgain: [],
        },
        degraded: false,
        reason: null,
        seedCount: 1,
        nextCursor: 2,
    });

    assert.deepEqual(await result, { success: true, trackCount: 1 });
});

for (const allRejected of [false, true]) {
    test(`late provider refill applies the live negative mask and consumes bounded pages: allRejected=${allRejected}`, async () => {
        const { useVibeModeControls } =
            await import("../../lib/audio/useVibeModeControls");
        const harness = new HookLifecycleHarness();
        const seed = makeProviderTrack("AAAAAAAAAAA");
        const blocked = makeProviderTrack("BBBBBBBBBBB");
        const allowed = makeProviderTrack("CCCCCCCCCCC");
        const audio = makeAudioState(seed, [seed], 0, true);
        let committed = audio.state.queue;
        audio.state.setQueue = (value?: unknown) => {
            committed = typeof value === "function" ? value(committed) : value;
            return audio.mutations.push("queue");
        };
        harness.beginRender();
        activeHarness = harness;
        const controls = useVibeModeControls({
            state: audio.state as never,
            getActiveListenTogetherSession: () => null,
            showQueueMutationToasts: () => undefined,
        });
        harness.commitRender();
        const pending = controls.startVibeMode();
        await Promise.resolve();
        audio.feedback.begin({
            trackId: blocked.id,
            signal: "thumbs_down",
            scope: `session:${getRecommendationSessionId()}`,
        });
        feedRequests[0].resolve({
            shelves: { discovery: [blocked], quickPicks: [], listenAgain: [] },
            nextCursor: 7,
        });
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(feedRequests.length, 2);
        assert.equal(
            new URL(
                feedRequestPaths[1],
                "https://soundspan.test",
            ).searchParams.get("cursor"),
            "7",
        );
        feedRequests[1].resolve({
            shelves: {
                discovery: [allRejected ? blocked : allowed],
                quickPicks: [],
                listenAgain: [],
            },
            nextCursor: 8,
        });
        assert.deepEqual(await pending, {
            success: !allRejected,
            trackCount: allRejected ? 0 : 1,
        });
        assert.deepEqual(
            committed.map((track) => track.id),
            allRejected ? [seed.id] : [seed.id, allowed.id],
        );
        assert.equal(feedRequests.length, 2);
    });
}

test("manual duplicate selection is committed before a matching Vibe token can escape", async () => {
    const { useVibeModeControls } =
        await import("../../lib/audio/useVibeModeControls");
    const harness = new HookLifecycleHarness();
    const earlierDuplicate = makeProviderTrack("AAAAAAAAAAA");
    const endingDuplicate = makeProviderTrack("AAAAAAAAAAA");
    const middle = makeProviderTrack("CCCCCCCCCCC");
    const original = makeAudioState(
        endingDuplicate,
        [earlierDuplicate, middle, endingDuplicate],
        2,
    );
    const manuallySelected = makeAudioState(
        earlierDuplicate,
        [earlierDuplicate, middle, endingDuplicate],
        0,
    );

    function HookProbe(audioState: typeof original.state) {
        harness.beginRender();
        activeHarness = harness;
        const controls = useVibeModeControls({
            state: audioState as never,
            getActiveListenTogetherSession: () => null,
            showQueueMutationToasts: () => undefined,
        });
        harness.commitRender();
        return controls;
    }

    const initialControls = HookProbe(original.state);
    harness.flushPassiveEffects();

    const queueCommitToken = {};
    const queueCommits: unknown[] = [];
    const pendingResult = initialControls.startVibeMode({
        queueCommitToken,
        onLocalQueueCommit: (commit) => queueCommits.push(commit),
    });
    await Promise.resolve();
    assert.equal(feedRequests.length, 1);

    HookProbe(manuallySelected.state);
    // Resolve in the post-commit/pre-passive gap. Only a layout-synchronous
    // playback-context fence can reject this otherwise-valid request token.
    feedRequests[0].resolve({
        shelves: {
            discovery: [makeProviderTrack("BBBBBBBBBBB")],
            quickPicks: [],
            listenAgain: [],
        },
        degraded: false,
        reason: null,
        seedCount: 1,
    });
    const result = await pendingResult;

    assert.deepEqual(result, { success: false, trackCount: 0 });
    assert.deepEqual(queueCommits, []);
    assert.deepEqual(original.mutations, []);
    assert.deepEqual(manuallySelected.mutations, []);
});

test("an in-flight continuation cannot append tracks after language changes", async () => {
    const { useVibeModeControls } =
        await import("../../lib/audio/useVibeModeControls");
    const harness = new HookLifecycleHarness();
    const track = makeProviderTrack("AAAAAAAAAAA");
    const initial = makeAudioState(track, [track], 0, true);
    function HookProbe(state: typeof initial.state) {
        harness.beginRender();
        activeHarness = harness;
        const controls = useVibeModeControls({
            state: state as never,
            getActiveListenTogetherSession: () => null,
            showQueueMutationToasts: () => undefined,
        });
        harness.commitRender();
        return controls;
    }
    const pending = HookProbe(initial.state).startVibeMode();
    HookProbe({ ...initial.state, waveLanguage: "foreign" });
    feedRequests[0].resolve({
        shelves: {
            discovery: [makeProviderTrack("BBBBBBBBBBB")],
            quickPicks: [],
            listenAgain: [],
        },
    });
    assert.deepEqual(await pending, { success: false, trackCount: 0 });
    assert.deepEqual(initial.mutations, []);
});

test("late provider radio response is ignored after the active track changes", async () => {
    const { useVibeModeControls } =
        await import("../../lib/audio/useVibeModeControls");
    const harness = new HookLifecycleHarness();
    const first = makeAudioState(makeProviderTrack("AAAAAAAAAAA"));
    const second = makeAudioState(makeProviderTrack("CCCCCCCCCCC"));

    function HookProbe(audioState: typeof first.state) {
        harness.beginRender();
        activeHarness = harness;
        const controls = useVibeModeControls({
            state: audioState as never,
            getActiveListenTogetherSession: () => null,
            showQueueMutationToasts: () => undefined,
        });
        harness.commitRender();
        return controls;
    }

    const initialControls = HookProbe(first.state);
    harness.flushPassiveEffects();
    const pendingResult = initialControls.startVibeMode();
    await Promise.resolve();
    assert.equal(feedRequests.length, 1);

    HookProbe(second.state);
    harness.flushPassiveEffects();
    feedRequests[0].resolve({
        shelves: {
            discovery: [makeProviderTrack("BBBBBBBBBBB")],
            quickPicks: [],
            listenAgain: [],
        },
        degraded: false,
        reason: null,
        seedCount: 1,
    });
    const result = await pendingResult;

    assert.deepEqual(result, { success: false, trackCount: 0 });
    assert.deepEqual(first.mutations, []);
    assert.deepEqual(second.mutations, []);
});

for (const origin of [
    undefined,
    { kind: "track", source: "youtube", id: "ZZZZZZZZZZZ" } as const,
]) {
    test(`adaptive provider refresh ${origin ? "escapes the rejected original station and" : ""} replaces only the tail after the latest selection is paused`, async () => {
        const { useVibeModeControls } =
            await import("../../lib/audio/useVibeModeControls");
        const harness = new HookLifecycleHarness();
        const first = {
            ...makeProviderTrack("AAAAAAAAAAA"),
            radioOrigin: origin,
        };
        const second = {
            ...makeProviderTrack("BBBBBBBBBBB"),
            radioOrigin: origin,
        };
        const stale = makeProviderTrack("CCCCCCCCCCC");
        const freshOne = makeProviderTrack("DDDDDDDDDDD");
        const freshTwo = makeProviderTrack("EEEEEEEEEEE");
        const queue = [first, second, stale];
        const committed: {
            queue: ReturnType<typeof makeProviderTrack>[] | null;
            currentTrack: ReturnType<typeof makeProviderTrack> | null;
            currentIndex: number | null;
            mutation: string | null;
        } = {
            queue: null,
            currentTrack: null,
            currentIndex: null,
            mutation: null,
        };
        const sharedSetters = {
            setIsShuffle: () => undefined,
            setShuffleIndices: () => undefined,
            setVibeMode: () => undefined,
            setVibeSourceFeatures: () => undefined,
            setVibeQueueIds: () => undefined,
            setQueue: (
                value:
                    | typeof queue
                    | ((previous: typeof queue) => typeof queue),
            ) => {
                committed.queue =
                    typeof value === "function" ? value(queue) : value;
            },
            setCurrentIndex: (value: number) => {
                committed.currentIndex = value;
            },
            setCurrentTrack: (value: typeof first) => {
                committed.currentTrack = value;
            },
            setCurrentAudiobook: () => undefined,
            setCurrentPodcast: () => undefined,
            setPlaybackType: () => undefined,
        };

        const initialState = {
            currentTrack: first,
            currentIndex: 0,
            queue,
            vibeMode: true,
            waveMode: "for-you" as const,
            waveMood: null,
            isShuffle: false,
            recommendationFeedback:
                makeAudioState(first).state.recommendationFeedback,
            ...sharedSetters,
        };
        const advancedState = {
            ...initialState,
            currentTrack: second,
            currentIndex: 1,
        };

        function HookProbe(audioState: typeof initialState) {
            harness.beginRender();
            activeHarness = harness;
            const controls = useVibeModeControls({
                state: audioState as never,
                getActiveListenTogetherSession: () => null,
                showQueueMutationToasts: () => undefined,
            });
            harness.commitRender();
            return controls;
        }

        const initialControls = HookProbe(initialState);
        const queueCommitToken = {};
        const pendingResult = initialControls.startVibeMode({
            queueStrategy: "replace-upcoming",
            queueCommitToken,
            onLocalQueueCommit: (commit) => {
                committed.mutation = commit.mutation;
            },
        });
        await Promise.resolve();

        assert.equal(
            new URL(feedRequestPaths[0], "https://fixture.test").pathname,
            "/personalized/home",
        );

        recordExplicitPlaybackPause();
        HookProbe(advancedState);
        feedRequests[0].resolve({
            shelves: {
                discovery: [freshOne, freshTwo],
                quickPicks: [],
                listenAgain: [],
            },
            degraded: false,
            reason: null,
            seedCount: 1,
            nextCursor: 2,
        });

        assert.deepEqual(await pendingResult, { success: true, trackCount: 2 });
        assert.deepEqual(
            committed.queue?.map((track) => track.id),
            [first.id, second.id, freshOne.id, freshTwo.id],
        );
        // A late recommendation response must not replace the user's selection.
        assert.equal(committed.currentTrack, null);
        assert.equal(committed.currentIndex, null);
        assert.equal(committed.mutation, "replace-upcoming");
    });
}

for (const continuation of ["provider append", "Audio-DNA replace"] as const) {
    for (const action of [
        "pause",
        "resume",
        "seek",
        "automatic advance",
    ] as const) {
        test(`${continuation} response respects a later ${action} on the same queue occurrence`, async () => {
            const { useVibeModeControls } =
                await import("../../lib/audio/useVibeModeControls");
            const harness = new HookLifecycleHarness();
            const providerSeed = makeProviderTrack("AAAAAAAAAAA");
            const audio = makeAudioState(providerSeed);
            const seed =
                continuation === "provider append"
                    ? providerSeed
                    : {
                          id: "local-audio-dna-seed",
                          title: "Local seed",
                          duration: 180,
                          artist: { id: "artist-local", name: "Artist" },
                          album: { id: "album-local", title: "Album" },
                      };
            const state = { ...audio.state, currentTrack: seed, queue: [seed] };
            harness.beginRender();
            activeHarness = harness;
            const controls = useVibeModeControls({
                state: state as never,
                getActiveListenTogetherSession: () => null,
                showQueueMutationToasts: () => undefined,
            });
            harness.commitRender();
            const commits: Array<{ token: object; mutation: string }> = [];
            const queueCommitToken = {};
            const pending = controls.startVibeMode({
                queueCommitToken,
                onLocalQueueCommit: (commit) => commits.push(commit),
            });
            await Promise.resolve();
            assert.equal(
                continuation === "provider append"
                    ? feedRequests.length
                    : vibeRequests.length,
                1,
            );

            // Pause, replay and seek need not change the queue object, index,
            // track ID or trigger a React render before the response arrives.
            if (action === "pause") recordExplicitPlaybackPause();
            else if (action === "resume") recordExplicitPlaybackResume();
            else if (action === "seek") audioSeekEmitter.emit(4);
            else writePlaybackAdvanceOrigin(null, seed.id);

            if (continuation === "provider append") {
                feedRequests[0].resolve({
                    shelves: {
                        discovery: [makeProviderTrack("BBBBBBBBBBB")],
                        quickPicks: [],
                        listenAgain: [],
                    },
                    degraded: false,
                    seedCount: 1,
                });
            } else {
                vibeRequests[0].resolve({
                    tracks: [
                        {
                            id: "local-audio-dna-next",
                            title: "Matched track",
                            duration: 200,
                            artist: { id: "artist-next", name: "Next artist" },
                            album: { id: "album-next", title: "Next album" },
                        },
                    ],
                    sourceFeatures: null,
                });
            }

            if (action === "automatic advance") {
                assert.deepEqual(await pending, {
                    success: true,
                    trackCount: 1,
                });
                assert.equal(audio.mutations.includes("queue"), true);
                assert.deepEqual(commits, [
                    {
                        token: queueCommitToken,
                        mutation:
                            continuation === "provider append"
                                ? "append"
                                : "replace",
                    },
                ]);
            } else {
                assert.deepEqual(await pending, {
                    success: false,
                    trackCount: 0,
                });
                assert.deepEqual(commits, []);
                assert.deepEqual(audio.mutations, []);
            }
        });
    }
}

test("local Audio-DNA continuation carries recommendation scope and filters a late dislike", async () => {
    const { useVibeModeControls } =
        await import("../../lib/audio/useVibeModeControls");
    const harness = new HookLifecycleHarness();
    const audio = makeAudioState(makeProviderTrack("AAAAAAAAAAA"));
    const seed = {
        id: "local-seed",
        title: "Seed",
        duration: 180,
        artist: { id: "artist-seed", name: "Seed artist" },
        album: { id: "album-seed", title: "Seed album" },
    };
    let committed: Array<{ id: string; recommendationSessionId?: string }> = [
        seed,
    ];
    let selected: { id: string; recommendationSessionId?: string } = seed;
    const state = {
        ...audio.state,
        currentTrack: seed,
        queue: [seed],
        setQueue: (
            value:
                | typeof committed
                | ((previous: typeof committed) => typeof committed),
        ) => {
            committed = typeof value === "function" ? value(committed) : value;
        },
        setCurrentTrack: (value: typeof selected) => {
            selected = value;
        },
    };
    harness.beginRender();
    activeHarness = harness;
    const controls = useVibeModeControls({
        state: state as never,
        getActiveListenTogetherSession: () => null,
        showQueueMutationToasts: () => undefined,
    });
    harness.commitRender();
    const pending = controls.startVibeMode();
    await Promise.resolve();
    audio.feedback.begin({
        trackId: "local-blocked",
        signal: "thumbs_down",
        scope: `session:${getRecommendationSessionId()}`,
    });
    vibeRequests[0].resolve({
        tracks: ["local-blocked", "local-allowed"].map((id) => ({
            ...seed,
            id,
        })),
        sourceFeatures: null,
    });
    assert.deepEqual(await pending, { success: true, trackCount: 1 });
    assert.deepEqual(
        committed.map((track) => track.id),
        [seed.id, "local-allowed"],
    );
    assert.equal(selected.id, seed.id);
    assert.equal(
        selected.recommendationSessionId,
        getRecommendationSessionId(),
    );
    assert.equal(
        committed[1].recommendationSessionId,
        selected.recommendationSessionId,
    );
});

for (const kind of [
    "station append",
    "Wave append",
    "Wave replace-upcoming",
    "Audio-DNA replace",
] as const) {
    async function admissionRefill() {
        const { useVibeModeControls } =
            await import("../../lib/audio/useVibeModeControls");
        const harness = new HookLifecycleHarness();
        const audio = makeAudioState(makeProviderTrack("AAAAAAAAAAA"));
        const origin = {
            kind: "track",
            source: "youtube",
            id: "ZZZZZZZZZZZ",
        } as const;
        const playbackTrack = (id: string): Track => ({
            ...makeProviderTrack(id),
            artist: { name: "Artist" },
            album: { title: "Album" },
        });
        const seed: Track =
            kind === "Audio-DNA replace"
                ? {
                      id: "local-seed",
                      title: "Seed",
                      duration: 180,
                      artist: { id: "artist-seed", name: "Seed artist" },
                      album: { id: "album-seed", title: "Seed album" },
                  }
                : {
                      ...playbackTrack("AAAAAAAAAAA"),
                      ...(kind === "station append"
                          ? { radioOrigin: origin }
                          : {}),
                  };
        const history = playbackTrack("HHHHHHHHHHH");
        const oldTail = playbackTrack("TTTTTTTTTTT");
        const initialQueue: Track[] = [history, seed, oldTail];
        const published: Track[][] = [];
        const selected: Track[] = [];
        const requests: Array<{
            references: readonly FiniteQueueAdmissionReference[];
            reply: Deferred<RecommendationQueueAdmissionResult>;
        }> = [];
        const policy = new RecommendationQueueAdmissionPolicy((references) => {
            const reply = deferred<RecommendationQueueAdmissionResult>();
            requests.push({ references, reply });
            return reply.promise;
        }, {});
        Object.assign(audio.state.recommendationFeedback, {
            allows: (track: Track) =>
                audio.feedback.allows(track) && policy.allows(track),
            readyFor: (track: Track) =>
                audio.feedback.allows(track) && policy.readyFor(track),
            prepareTracks: (tracks: readonly Track[]) => policy.prepare(tracks),
            captureAdmission: () => policy.coordinator.capture(),
            isAdmissionCurrent: (
                capture: ReturnType<typeof policy.coordinator.capture>,
            ) => policy.coordinator.isCurrent(capture),
        });
        const state = {
            ...audio.state,
            currentTrack: seed,
            currentIndex: 1,
            queue: initialQueue,
            vibeMode: kind !== "Audio-DNA replace",
            setQueue: (value: Track[] | ((previous: Track[]) => Track[])) => {
                published.push(
                    typeof value === "function" ? value(initialQueue) : value,
                );
            },
            setCurrentTrack: (value: Track) => selected.push(value),
        };
        function RenderAdmissionControls() {
            harness.beginRender();
            activeHarness = harness;
            const controls = useVibeModeControls({
                state: state as never,
                getActiveListenTogetherSession: () => null,
                showQueueMutationToasts: () => undefined,
            });
            harness.commitRender();
            return controls;
        }
        const controls = RenderAdmissionControls();
        const pending = controls.startVibeMode(
            kind === "Wave replace-upcoming"
                ? { queueStrategy: "replace-upcoming" }
                : undefined,
        );
        const replyPage = () => {
            const candidates = ["BBBBBBBBBBB", "CCCCCCCCCCC", "DDDDDDDDDDD"];
            if (kind === "Audio-DNA replace") {
                vibeRequests[0].resolve({
                    tracks: candidates.map((id) => ({
                        ...seed,
                        id: `local-${id}`,
                    })),
                    sourceFeatures: null,
                });
            } else if (kind === "station append") {
                feedRequests[0].resolve({
                    radioOrigin: origin,
                    tracks: candidates.map((id) => ({
                        ...makeProviderTrack(id),
                        source: "youtube",
                    })),
                    generationId: "refill-generation",
                    nextCursor: 1,
                });
            } else {
                feedRequests[0].resolve({
                    shelves: {
                        discovery: candidates.map(makeProviderTrack),
                        quickPicks: [],
                        listenAgain: [],
                    },
                    generationId: "refill-generation",
                    nextCursor: 1,
                });
            }
        };
        const replyAdmission = () => {
            const { references, reply } = requests[0];
            reply.resolve({
                status: "ready",
                response: {
                    version: 1,
                    appliesTo: "recommended_future",
                    decisions: references.map((reference, index) => ({
                        source: reference.source,
                        id: reference.id,
                        state: (["denied", "unavailable", "allowed"] as const)[
                            index
                        ],
                    })),
                },
            });
        };
        return {
            audio,
            policy,
            pending,
            published,
            selected,
            requests,
            replyPage,
            replyAdmission,
        };
    }

    test(`${kind} rejects a delayed page after preference intent before publishing any recommendation`, async () => {
        const refill = await admissionRefill();
        const mutation = refill.policy.beginMutation();
        refill.policy.settleMutation(mutation);
        refill.replyPage();
        assert.deepEqual(await refill.pending, {
            success: false,
            trackCount: 0,
        });
        assert.deepEqual(refill.published, []);
        assert.deepEqual(refill.selected, []);
        assert.deepEqual(refill.requests, []);
    });

    test(`${kind} publishes only the admitted row from a mixed finite batch`, async () => {
        const refill = await admissionRefill();
        refill.replyPage();
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(
            refill.published.length,
            0,
            "a server page is not admission evidence",
        );
        assert.equal(refill.requests.length, 1);
        assert.equal(refill.requests[0].references.length, 3);
        refill.replyAdmission();
        assert.deepEqual(await refill.pending, {
            success: true,
            trackCount: 1,
        });
        const allowed =
            kind === "Audio-DNA replace"
                ? "local-DDDDDDDDDDD"
                : "yt:DDDDDDDDDDD";
        const expected =
            kind === "Audio-DNA replace"
                ? ["local-seed", allowed]
                : kind === "Wave replace-upcoming"
                  ? ["yt:HHHHHHHHHHH", "yt:AAAAAAAAAAA", allowed]
                  : [
                        "yt:HHHHHHHHHHH",
                        "yt:AAAAAAAAAAA",
                        "yt:TTTTTTTTTTT",
                        allowed,
                    ];
        assert.deepEqual(
            refill.published.map((queue) => queue.map((track) => track.id)),
            [expected],
        );
        assert.deepEqual(
            refill.selected.map((track) => track.id),
            kind === "Audio-DNA replace" ? ["local-seed"] : [],
        );
        assert.deepEqual(refill.audio.feedback.toCheckpoint().exclusions, []);
    });

    test(`${kind} cannot overwrite a manual queue replacement while admission is pending`, async () => {
        const refill = await admissionRefill();
        refill.replyPage();
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(refill.requests.length, 1);
        reservePlaybackIntent();
        refill.policy.replaceQueue();
        refill.replyAdmission();
        assert.deepEqual(await refill.pending, {
            success: false,
            trackCount: 0,
        });
        assert.deepEqual(refill.published, []);
        assert.deepEqual(refill.selected, []);
    });
}
