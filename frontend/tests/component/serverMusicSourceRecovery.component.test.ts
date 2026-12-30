import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Track } from "../../lib/audio-state-context";
import type { AudioEngineErrorPayload } from "../../lib/audio-engine/types";
import type { ServerSourceRecoveryOutcome } from "../../lib/audio/serverMusicSourceRecovery";
import { audioSeekEmitter } from "../../lib/audio-seek-emitter";
import { advanceAuthRuntimeGeneration } from "../../lib/auth-runtime-generation";
import {
    captureAudioListen,
    clearAudioListen,
    currentAudioListen,
} from "../../lib/audio/audioReview";
import { createPlayEngagementTracker } from "../../components/player/hooks/playEngagementSession";
import { toPlayTrackRef } from "../../lib/playTrackRef";

GlobalRegistrator.register();
(
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const listeners = new Map<string, Set<(payload: unknown) => void>>();
const actions: unknown[][] = [];
const metrics: Array<{ event: string; fields: Record<string, unknown> }> = [];
let trustedPosition = 73.5;
let nativePosition = 73.5;
const audioEngine = {
    load: (...args: unknown[]) => {
        actions.push(["load", ...args]);
    },
    stop: () => {
        actions.push(["stop"]);
        nativePosition = 0;
    },
    pause: () => {
        actions.push(["pause"]);
    },
    play: () => {
        actions.push(["play"]);
    },
    seek: (value: number) => {
        actions.push(["seek", value]);
        nativePosition = value;
    },
    getCurrentTime: () => nativePosition,
    getActualCurrentTime: () => nativePosition,
    isPlaying: () => false,
    hasTrackEnded: () => false,
    on: (event: string, cb: (payload: unknown) => void) => {
        const list = listeners.get(event) ?? new Set();
        list.add(cb);
        listeners.set(event, list);
    },
    off: (event: string, cb: (payload: unknown) => void) => {
        listeners.get(event)?.delete(cb);
    },
};
let resolveRequest!: (value: string | null) => void;
let requestSignal: AbortSignal | undefined;
const request = mock.fn((_recording: unknown, signal: AbortSignal) => {
    requestSignal = signal;
    return new Promise<string | null>((resolve) => {
        resolveRequest = resolve;
    });
});
mock.module("@/lib/api", {
    namedExports: { api: { resolveMusicSourceForRecovery: request } },
});
mock.module("@/lib/audio-engine/audioPlaybackOrchestratorRuntime", {
    namedExports: {
        audioEngine,
        logPlaybackClientMetric: (
            event: string,
            fields: Record<string, unknown>,
        ) => {
            metrics.push({ event, fields });
        },
    },
});
let listenTogether = false;
mock.module("@/lib/listen-together-session", {
    namedExports: { isListenTogetherActiveOrPending: () => listenTogether },
});
const track: Track = {
    id: "yt:original001",
    title: "Recording",
    artist: { name: "Artist" },
    album: { title: "Album" },
    duration: 240,
    streamSource: "youtube",
    youtubeVideoId: "original001",
    playlistItemId: "entry-1",
};
let selected = track,
    playing = true,
    progress = true;
let attempt!: (
    payload: AudioEngineErrorPayload,
) => Promise<ServerSourceRecoveryOutcome>;
let savedPosition = 0;
let playbackSourceUrl = "/api/ytmusic/stream/original001";
let recoveryHoldsEvents!: () => boolean;
let hook: typeof import("../../components/player/hooks/useServerMusicSourceRecovery");
let refsHook: typeof import("../../components/player/hooks/usePlaybackOrchestratorRefs");
let helpersHook: typeof import("../../components/player/hooks/usePlaybackRecoveryHelpers");
const failed: AudioEngineErrorPayload = {
    error: new Error("MEDIA_ERR_NETWORK"),
    code: "2",
    recoverable: false,
};
function Probe() {
    const refs = refsHook.usePlaybackOrchestratorRefs({
        currentTrack: selected,
        playbackType: "track",
        queueLength: 2,
        isPlaying: playing,
        volume: 1,
        isMuted: false,
    });
    React.useLayoutEffect(() => {
        refs.currentTrackRef.current = selected;
        refs.lastPlayingStateRef.current = playing;
        refs.loadIdRef.current = selected === track ? 1 : 2;
        refs.activeEngineTrackIdRef.current = selected.id;
        refs.currentTimeSnapshotRef.current = trustedPosition;
        refs.currentTimeSnapshotTrackIdRef.current = selected.id;
        refs.startupStabilityRef.current = {
            trackId: selected.id,
            firstProgressAtMs: progress ? 1 : null,
            lastObservedProgressSec: progress ? trustedPosition : 0,
        };
    });
    const helpers = helpersHook.usePlaybackRecoveryHelpers({ refs });
    const recovery = hook.useServerMusicSourceRecovery({
        refs,
        currentTrack: selected,
        playbackType: "track",
        isPlaying: playing,
        playbackRecoveryHelpers: helpers,
        setCurrentTime: (value) => {
            savedPosition = value;
        },
        setIsBuffering: () => {},
        applyCurrentOutputState: () => {},
        releasePlaybackSource: () => {},
        getPlaybackSourceUrl: () => playbackSourceUrl,
    });
    React.useLayoutEffect(() => {
        attempt = recovery;
        recoveryHoldsEvents = () =>
            refs.serverSourceRecoveryLoadIdRef.current !== null;
    });
    return null;
}
async function mount() {
    hook =
        await import("../../components/player/hooks/useServerMusicSourceRecovery");
    refsHook =
        await import("../../components/player/hooks/usePlaybackOrchestratorRefs");
    helpersHook =
        await import("../../components/player/hooks/usePlaybackRecoveryHelpers");
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const render = async () => {
        await React.act(async () => {
            root.render(React.createElement(Probe));
        });
    };
    await render();
    return {
        render,
        unmount: async () => {
            await React.act(async () => root.unmount());
            container.remove();
        },
    };
}
beforeEach(() => {
    clearAudioListen();
    selected = track;
    playing = true;
    progress = true;
    listenTogether = false;
    savedPosition = 0;
    playbackSourceUrl = "/api/ytmusic/stream/original001";
    actions.length = 0;
    metrics.length = 0;
    trustedPosition = nativePosition = 73.5;
    listeners.clear();
    request.mock.resetCalls();
});
after(() => GlobalRegistrator.unregister());
const path = `/api/music-sources/leases/${"a".repeat(48)}/stream`;
const target = { source: "youtube" as const, trackId: "original001" };
const publishedId = "00000000-0000-4000-8000-000000000001";
const publishedPath = `/api/track-audio/versions/${publishedId}/stream`;

for (const timing of [
    "settled",
    "Play pending",
    "attribution pending",
    "standard",
] as const) {
    test(`recovery in the same occurrence respects audio attribution (${timing})`, async (t) => {
        const standard = timing === "standard";
        if (!standard) playbackSourceUrl = publishedPath;
        const view = await mount();
        t.after(view.unmount);

        const created = Promise.withResolvers<{ id: string }>();
        const attributed = Promise.withResolvers<void>();
        const logPlay = mock.fn(() => created.promise);
        logPlay.mock.mockImplementationOnce(
            async () => ({ id: "next-play" }),
            1,
        );
        const save = mock.fn(
            (_play: string, _version: string | null) => attributed.promise,
        );
        const tracker = createPlayEngagementTracker({
            logPlay,
            updatePlayEngagement: async () => ({ success: true }),
        });
        const captureListen = mock.fn(() =>
            captureAudioListen(target, playbackSourceUrl, save),
        );
        const occurrence = {
            key: "same-occurrence",
            play: toPlayTrackRef(track),
            durationSeconds: track.duration,
            captureListen,
        };
        tracker.start(occurrence);
        if (timing !== "Play pending") created.resolve({ id: "first-play" });
        if (timing !== "attribution pending") attributed.resolve();
        await React.act(async () => {});
        if (timing === "settled" || standard)
            assert.equal(currentAudioListen(target), "first-play");
        if (timing === "attribution pending")
            assert.deepEqual(save.mock.calls[0]?.arguments, [
                "first-play",
                publishedId,
            ]);

        const pending = attempt(failed);
        await React.act(async () => {});
        resolveRequest(path);
        await React.act(async () => {});
        assert.ok(actions.some(([action]) => action === "load"));
        if (timing === "settled")
            assert.equal(currentAudioListen(target), null);
        for (const cb of listeners.get("load") ?? []) cb({ durationSec: 240 });
        assert.equal(await pending, "recovered");
        playbackSourceUrl = path;

        tracker.start(occurrence);
        created.resolve({ id: "first-play" });
        attributed.resolve();
        await React.act(async () => {});
        assert.equal(logPlay.mock.callCount(), 1);
        assert.equal(captureListen.mock.callCount(), 1);
        assert.deepEqual(
            save.mock.calls.map(({ arguments: args }) => args),
            timing === "Play pending"
                ? []
                : [["first-play", standard ? null : publishedId]],
        );
        assert.equal(
            currentAudioListen(target),
            standard ? "first-play" : null,
        );

        tracker.start({ ...occurrence, key: "next-occurrence" });
        await React.act(async () => {});
        assert.equal(logPlay.mock.callCount(), 2);
        assert.deepEqual(save.mock.calls.at(-1)?.arguments, [
            "next-play",
            null,
        ]);
        assert.equal(currentAudioListen(target), "next-play");
    });
}

test("a failed early replacement reports its trusted position after stop resets the native clock", async () => {
    trustedPosition = nativePosition = 4.96;
    const view = await mount();
    try {
        const pending = attempt(failed);
        await Promise.resolve();
        resolveRequest(null);
        assert.equal(await pending, "no_candidate");
        assert.equal(nativePosition, 0);
        const metric = metrics.find(
            (m) => m.fields.reason === "server_source_recovery",
        );
        assert.equal(metric?.fields.outcome, "no_candidate");
        assert.equal(metric?.fields.resumeAtSec, 4.96);
        assert.equal(
            actions.some((a) => a[0] === "play"),
            false,
        );
    } finally {
        await view.unmount();
    }
});
test("a downloaded YouTube recording cannot be stopped or replaced by server recovery", async () => {
    playbackSourceUrl = "blob:https://soundspan.test/downloaded";
    const view = await mount();
    try {
        const outcome = attempt(failed);
        await React.act(async () => {
            await Promise.resolve();
        });
        assert.equal(request.mock.callCount(), 0);
        assert.deepEqual(actions, []);
        assert.equal(await outcome, "not_applicable");
    } finally {
        await view.unmount();
    }
});
test("a played YouTube track recovers through a server source at the same position without changing its queue identity", async () => {
    const view = await mount();
    const pending = attempt(failed);
    await React.act(async () => {
        await Promise.resolve();
    });
    resolveRequest(path);
    await React.act(async () => {
        await Promise.resolve();
    });
    for (const cb of listeners.get("load") ?? []) cb({ durationSec: 240 });
    assert.equal(await pending, "recovered");
    assert.equal(savedPosition, 73.5);
    assert.equal(selected, track);
    assert.deepEqual(
        actions.filter((a) => a[0] === "seek" || a[0] === "play"),
        [["seek", 73.5], ["play"]],
    );
    assert.equal(await attempt(failed), "exhausted");
    assert.equal(request.mock.callCount(), 1);
    await view.unmount();
});
test("pause aborts a pending resolution and its late result cannot restart playback", async () => {
    const view = await mount();
    const pending = attempt(failed);
    playing = false;
    await view.render();
    assert.equal(await pending, "stale");
    assert.equal(requestSignal?.aborted, true);
    resolveRequest(path);
    await Promise.resolve();
    assert.equal(
        actions.some((a) => a[0] === "load" || a[0] === "play"),
        false,
    );
    await view.unmount();
});
test("selection of another queue entry cancels the old recovery", async () => {
    playbackSourceUrl = publishedPath;
    const view = await mount();
    const pending = attempt(failed);
    selected = { ...track, playlistItemId: "entry-2" };
    await view.render();
    const save = mock.fn(async () => {});
    await captureAudioListen(target, publishedPath, save)?.("next-play");
    resolveRequest(path);
    assert.equal(await pending, "stale");
    assert.equal(currentAudioListen(target), "next-play");
    assert.equal(
        actions.some((a) => a[0] === "load"),
        false,
    );
    await view.unmount();
});

test("session revocation releases the old event guard without applying a late source", async () => {
    const view = await mount();
    const pending = attempt(failed);
    await Promise.resolve();
    assert.equal(recoveryHoldsEvents(), true);
    advanceAuthRuntimeGeneration();
    assert.equal(await pending, "stale");
    assert.equal(recoveryHoldsEvents(), false);
    resolveRequest(path);
    await Promise.resolve();
    assert.equal(
        actions.some((a) => a[0] === "load" || a[0] === "play"),
        false,
    );
    await view.unmount();
});
test("startup without confirmed progress and Listen Together do not start independent replacement", async () => {
    progress = false;
    const view = await mount();
    assert.equal(await attempt(failed), "not_applicable");
    progress = true;
    listenTogether = true;
    await view.render();
    assert.equal(await attempt(failed), "not_applicable");
    assert.equal(request.mock.callCount(), 0);
    await view.unmount();
});
test("a user seek during source resolution becomes the replacement position", async () => {
    const view = await mount();
    const pending = attempt(failed);
    await React.act(async () => {
        await Promise.resolve();
    });
    audioSeekEmitter.emit(120);
    resolveRequest(path);
    await React.act(async () => {
        await Promise.resolve();
    });
    for (const cb of listeners.get("load") ?? []) cb({ durationSec: 240 });
    assert.equal(await pending, "recovered");
    assert.equal(savedPosition, 120);
    const metric = metrics.find(
        (m) => m.fields.reason === "server_source_recovery",
    );
    assert.equal(metric?.fields.resumeAtSec, 120);
    assert.deepEqual(
        actions.filter((a) => a[0] === "seek" || a[0] === "play"),
        [["seek", 120], ["play"]],
    );
    await view.unmount();
});
