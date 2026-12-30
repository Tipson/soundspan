import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { api } from "../../lib/api";

test("scans carry a UUID header and explicit track IDs in the request body", async (t) => {
    const request = t.mock.method(api, "request", async () => ({
        scanId: "batch",
        state: "QUEUED",
    }));
    const body = {
        scope: "ids",
        trackIds: ["local-a", "local-b"],
        mode: "if_changed",
    } as const;
    const key = "4161b0ea-f3c0-40e9-a89a-ecce77e154cd";
    await api.startCensorshipScan(body, key);
    const [url, options] = request.mock.calls[0].arguments;
    assert.equal(url, "/admin/censorship/scans");
    assert.equal(options?.method, "POST");
    assert.equal(new Headers(options?.headers).get("Idempotency-Key"), key);
    assert.deepEqual(JSON.parse(String(options?.body)), body);
    assert.equal(options?.cache, "no-store");
});

test("protected reference clips use the session, preserve bytes and parse JSON errors", async (t) => {
    const bytes = Uint8Array.of(0xff, 0xfe, 0x80, 0x01);
    api.setToken("fixture-session");
    t.after(() => api.clearToken());
    let response = new Response(bytes, {
        headers: { "Content-Type": "audio/mpeg" },
    });
    const fetch = mock.fn<typeof globalThis.fetch>(async () => response);
    t.mock.method(globalThis, "fetch", fetch);
    const clip = await api.getCensorshipPreview(
        "run-1",
        "event-1",
        "reference",
    );
    assert.deepEqual(new Uint8Array(await clip.arrayBuffer()), bytes);
    const [url, init] = fetch.mock.calls[0].arguments;
    assert.match(
        String(url),
        /\/api\/admin\/censorship\/runs\/run-1\/events\/event-1\/preview\?side=reference$/,
    );
    assert.equal(
        new Headers(init?.headers).get("Authorization"),
        "Bearer fixture-session",
    );
    assert.equal(init?.credentials, "include");
    assert.equal(init?.cache, "no-store");
    response = Response.json(
        { code: "PREVIEW_NOT_READY", error: "Not ready" },
        { status: 404 },
    );
    await assert.rejects(
        api.getCensorshipPreview("run-1", "event-1", "target"),
        {
            status: 404,
            data: { code: "PREVIEW_NOT_READY", error: "Not ready" },
        },
    );
    response = Response.json({ unexpected: "success" });
    await assert.rejects(
        api.getCensorshipPreview("run-1", "event-1", "target"),
        /media type/i,
    );
    response = new Response(new Uint8Array(2 * 1024 * 1024 + 1), {
        headers: { "Content-Type": "audio/mpeg" },
    });
    await assert.rejects(
        api.getCensorshipPreview("run-1", "event-1", "target"),
        /size limit/i,
    );
});

test("unsafe route segments do not reach the protected preview and track APIs", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({}),
    );
    await assert.rejects(
        async () => api.getCensorshipPreview("run-1", "..", "target"),
        /identifier/i,
    );
    await assert.rejects(
        async () => api.getCensorshipTrack("track/other"),
        /identifier/i,
    );
    assert.equal(fetch.mock.callCount(), 0);
});

test("probability filters are serialized as bounded decimal fractions accepted by the API", async (t) => {
    const request = t.mock.method(api, "request", async () => ({
        items: [],
        nextCursor: null,
    }));
    await api.listCensorshipTracks({ minProbability: 12.3 / 100 });
    await api.listCensorshipTracks({ minProbability: 0.0000001 });
    assert.deepEqual(
        request.mock.calls.map(({ arguments: [url] }) =>
            new URLSearchParams(url?.split("?")[1]).get("minProbability"),
        ),
        ["0.123", "0.0000001"],
    );
});
