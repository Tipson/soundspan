import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiClientCore } from "../../lib/api/core";
import { WithMusicSources } from "../../lib/api/musicSources";

class Client extends WithMusicSources(ApiClientCore) {}
const recording = {
    title: "Track",
    artists: ["Artist"],
    duration: 240,
    contentVersion: "unknown" as const,
};
const leaseId = "a".repeat(48);
test("speculative exact recording resolves a private lease and reads only its bounded prefix", async (t) => {
    const calls: Array<{ url: string; options: RequestInit }> = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (url: unknown, options: RequestInit) => {
            calls.push({ url: String(url), options });
            if (calls.length === 1)
                return Response.json({
                    playback: {
                        leaseId,
                        provider: "vk",
                        streamPath: `/api/music-sources/leases/${leaseId}/stream`,
                    },
                });
            return new Response(new Uint8Array([1, 2, 3]), {
                status: 206,
                headers: { "Content-Range": "bytes 0-2/3" },
            });
        },
    );
    const signal = new AbortController().signal;
    await new Client("https://soundspan.test").preloadMusicSource(
        { ...recording, provider: "vk", id: "1_2", preview: false },
        signal,
    );
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.endsWith("/music-sources/resolve"));
    assert.deepEqual(JSON.parse(String(calls[0].options.body)), {
        ...recording,
        provider: "vk",
        providerTrackId: "1_2",
        purpose: "preload",
    });
    assert.equal(calls[1].url, `/api/music-sources/leases/${leaseId}/stream`);
    assert.equal(
        new Headers(calls[1].options.headers).get("Range"),
        "bytes=0-65535",
    );
    assert.equal(calls[1].options.signal, signal);
    assert.equal(calls[1].options.redirect, "error");
});

test("speculative lease validation refuses foreign paths and providers before GET", async (t) => {
    for (const playback of [
        {
            leaseId,
            provider: "yandex",
            streamPath: `/api/music-sources/leases/${leaseId}/stream`,
        },
        { leaseId, provider: "vk", streamPath: "https://external.test/stream" },
        {
            leaseId,
            provider: "vk",
            streamPath: `/api/music-sources/leases/${"b".repeat(48)}/stream`,
        },
    ]) {
        let count = 0;
        t.mock.method(globalThis, "fetch", async () => {
            count++;
            return Response.json({ playback });
        });
        await assert.rejects(
            new Client().preloadMusicSource(
                { ...recording, provider: "vk", id: "1_2", preview: false },
                new AbortController().signal,
            ),
        );
        assert.equal(count, 1);
        t.mock.restoreAll();
    }
});

test("speculative reads cancel unsafe responses and oversized bodies", async (t) => {
    for (const status of [200, 206]) {
        let cancelled = false;
        let call = 0;
        t.mock.method(globalThis, "fetch", async () => {
            if (++call === 1)
                return Response.json({
                    playback: {
                        leaseId,
                        provider: "vk",
                        streamPath: `/api/music-sources/leases/${leaseId}/stream`,
                    },
                });
            return new Response(
                new ReadableStream({
                    pull(controller) {
                        controller.enqueue(new Uint8Array(65537));
                    },
                    cancel() {
                        cancelled = true;
                    },
                }),
                { status, headers: { "Content-Range": "bytes 0-65535/65536" } },
            );
        });
        await assert.rejects(
            new Client().preloadMusicSource(
                { ...recording, provider: "vk", id: "1_2", preview: false },
                new AbortController().signal,
            ),
        );
        assert.equal(cancelled, true);
        t.mock.restoreAll();
    }
});

test("speculative read abort cancels the body", async (t) => {
    let cancelled = false;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => {
        started = resolve;
    });
    let call = 0;
    t.mock.method(globalThis, "fetch", async () => {
        if (++call === 1)
            return Response.json({
                playback: {
                    leaseId,
                    provider: "vk",
                    streamPath: `/api/music-sources/leases/${leaseId}/stream`,
                },
            });
        return new Response(
            new ReadableStream({
                pull() {
                    started();
                },
                cancel() {
                    cancelled = true;
                },
            }),
            { status: 206, headers: { "Content-Range": "bytes 0-2/3" } },
        );
    });
    const controller = new AbortController();
    const pending = new Client().preloadMusicSource(
        { ...recording, provider: "vk", id: "1_2", preview: false },
        controller.signal,
    );
    await reading;
    controller.abort();
    await assert.rejects(pending);
    assert.equal(cancelled, true);
});

test("catalog API encodes query and keeps only sanitized recording metadata", async (t) => {
    let requested = "";
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
        requested = String(url);
        return Response.json({
            tracks: [
                {
                    ...recording,
                    provider: "vk",
                    id: "1_2",
                    preview: false,
                    token: "secret",
                },
            ],
            unavailable: ["yandex"],
        });
    });
    const result = await new Client(
        "https://soundspan.test",
    ).searchMusicSourceCatalog("A & B");
    assert.ok(requested.includes("query=A+%26+B"));
    assert.equal(JSON.stringify(result).includes("secret"), false);
    assert.deepEqual(result.unavailable, ["yandex"]);
});
test("selected playback validates the provider and owned lease path", async (t) => {
    const candidate = {
        ...recording,
        provider: "vk" as const,
        id: "1_2",
        preview: false,
    };
    let body: unknown;
    t.mock.method(
        globalThis,
        "fetch",
        async (_url: unknown, options: RequestInit) => {
            body = JSON.parse(String(options.body));
            return Response.json({
                playback: {
                    leaseId,
                    provider: "vk",
                    streamPath: `/api/music-sources/leases/${leaseId}/stream`,
                },
            });
        },
    );
    assert.equal(
        await new Client().resolveMusicSourcePlayback(
            candidate,
            new AbortController().signal,
        ),
        `/api/music-sources/leases/${leaseId}/stream`,
    );
    assert.deepEqual(body, {
        ...recording,
        provider: "vk",
        providerTrackId: "1_2",
    });
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({
            playback: {
                leaseId,
                provider: "yandex",
                streamPath: `/api/music-sources/leases/${leaseId}/stream`,
            },
        }),
    );
    await assert.rejects(new Client().resolveMusicSourcePlayback(candidate));
});
test("catalog selection includes exact provider id in resolution", async (t) => {
    let body: unknown;
    t.mock.method(
        globalThis,
        "fetch",
        async (_url: unknown, options: RequestInit) => {
            body = JSON.parse(String(options.body));
            return Response.json({ playback: null });
        },
    );
    await new Client().resolveMusicSource({
        ...recording,
        provider: "vk",
        id: "1_2",
        preview: false,
    });
    assert.deepEqual(body, {
        ...recording,
        provider: "vk",
        providerTrackId: "1_2",
    });
});
test("recovery requests server selection with cancellation and validates a private stream path", async (t) => {
    const calls: RequestInit[] = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (_url: unknown, options: RequestInit) => {
            calls.push(options);
            return Response.json({
                playback: {
                    leaseId,
                    provider: "yandex",
                    streamPath: `/api/music-sources/leases/${leaseId}/stream`,
                },
            });
        },
    );
    const controller = new AbortController();
    const url = await new Client(
        "https://soundspan.test",
    ).resolveMusicSourceForRecovery(recording, controller.signal);
    assert.equal(url, `/api/music-sources/leases/${leaseId}/stream`);
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(String(calls[0].body)), recording);
    assert.ok(calls[0].signal);
});
test("recovery refuses external or mismatched lease URLs", async (t) => {
    for (const streamPath of [
        "https://external.test/audio.mp3",
        `/api/music-sources/leases/${"b".repeat(48)}/stream`,
        "/api/admin",
    ]) {
        t.mock.method(globalThis, "fetch", async () =>
            Response.json({
                playback: { leaseId, provider: "yandex", streamPath },
            }),
        );
        await assert.rejects(
            new Client().resolveMusicSourceForRecovery(recording),
        );
        t.mock.restoreAll();
    }
});
test("recovery preserves no-match as an explicit null result", async (t) => {
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({ playback: null }),
    );
    assert.equal(
        await new Client().resolveMusicSourceForRecovery(recording),
        null,
    );
});
