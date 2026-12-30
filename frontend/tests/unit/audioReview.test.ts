import { test } from "node:test";
import assert from "node:assert/strict";
import {
    captureAudioListen,
    currentAudioListen,
} from "../../lib/audio/audioReview";

const target = { source: "youtube" as const, trackId: "abcdefghijk" };
test("absolute URLs retain the version and unsupported transports stay unknown", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const save = async (_play: string, version: string | null) => {
        assert.equal(version, id);
    };
    await captureAudioListen(
        target,
        `https://example.test/api/track-audio/versions/${id}/stream?cache=1`,
        save,
    )?.("play");
    assert.equal(currentAudioListen(target), "play");
    for (const url of [
        "data:audio/mp3;base64,abc",
        "/api/track-audio/versions/invalid/stream",
        "/__offline/audio/1",
    ])
        assert.equal(captureAudioListen(target, url, save), null);
});
test("attributes actual immutable file, ignores offline audio and stale play receipts", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const calls: unknown[] = [];
    const save = async (playId: string, version: string | null) => {
        calls.push([playId, version]);
    };
    const old = captureAudioListen(
        target,
        `/api/track-audio/versions/${id}/stream`,
        save,
    );
    const next = captureAudioListen(target, "/api/youtube/stream", save);
    await next?.("p2");
    await old?.("p1");
    assert.deepEqual(calls, [
        ["p2", null],
        ["p1", id],
    ]);
    assert.equal(currentAudioListen(target), "p2");
    assert.equal(currentAudioListen({ ...target, trackId: "different" }), null);
    assert.equal(captureAudioListen(target, "blob:offline", save), null);
    assert.equal(currentAudioListen(target), null);
});
