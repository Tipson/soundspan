import { Readable } from "node:stream";
import { createMusicSourceResolver } from "../musicSources/resolver";
import { MusicSourceError } from "../musicSources/types";
import type {
    MusicSourceAdapter,
    MusicSourceTrack,
} from "../musicSources/types";

it("coalesces exact preload probes without sharing an open stream or making foreground wait", async () => {
    const track: MusicSourceTrack = {
        provider: "vk",
        id: "1_2",
        title: "Synthetic",
        artists: ["Fixture"],
        duration: 10,
        contentVersion: "unknown",
        preview: false,
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const source: MusicSourceAdapter = {
        provider: "vk",
        version: 1,
        enabled: true,
        search: jest.fn(async () => [track]),
        lookup: jest.fn(async () => {
            await gate;
            return track;
        }),
        open: jest.fn(async () => ({
            status: 206,
            headers: { etag: '"fixture"', "content-range": "bytes 0-0/5" },
            data: Readable.from([Buffer.from("x")]),
        })),
    };
    const resolver = createMusicSourceResolver({
        connections: async () => [source],
    });
    const first = resolver.preload(
        "owner",
        "vk",
        "1_2",
        new AbortController().signal,
    );
    const second = resolver.preload(
        "owner",
        "vk",
        "1_2",
        new AbortController().signal,
    );
    const foreground = resolver.resolve(
        "owner",
        null,
        new AbortController().signal,
        "vk",
        "1_2",
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(source.lookup).toHaveBeenCalledTimes(2);
    release();
    const [a, b, c] = await Promise.all([first, second, foreground]);
    expect(a?.leaseId).toBe(b?.leaseId);
    expect(a).not.toBe(b);
    expect(c?.leaseId).not.toBe(a?.leaseId);
    expect(source.open).toHaveBeenCalledTimes(2);
});

it("isolates speculative failures and restricts readiness streams", async () => {
    const track: MusicSourceTrack = {
        provider: "vk",
        id: "1_2",
        title: "Synthetic",
        artists: ["Fixture"],
        duration: 10,
        contentVersion: "unknown",
        preview: false,
    };
    let fail = true;
    const source: MusicSourceAdapter = {
        provider: "vk",
        version: 1,
        enabled: true,
        search: jest.fn(async () => [track]),
        lookup: jest.fn(async () => {
            if (fail) throw new MusicSourceError("rate_limit");
            return track;
        }),
        open: jest.fn(async (_id, request) => ({
            status: 206,
            headers: {
                etag: '"fixture"',
                "content-range":
                    request.range === "bytes=0-0"
                        ? "bytes 0-0/100000"
                        : "bytes 0-65535/100000",
            },
            data: Readable.from([Buffer.from("x")]),
        })),
    };
    const resolver = createMusicSourceResolver({
        connections: async () => [source],
        maxStreams: 1,
    });
    const before = resolver.health().usage.providers.vk;
    expect(
        await resolver.preload(
            "owner",
            "vk",
            "1_2",
            new AbortController().signal,
        ),
    ).toBeNull();
    expect(resolver.health().usage.providers.vk).toEqual(before);
    fail = false;
    const warm = await resolver.preload(
        "owner",
        "vk",
        "1_2",
        new AbortController().signal,
    );
    expect(warm).not.toBeNull();
    const cold = await resolver.resolve(
        "owner",
        null,
        new AbortController().signal,
        "vk",
        "1_2",
    );
    expect(cold).not.toBeNull();
    expect(resolver.health().leases).toBe(1);
    expect(warm!.expiresAt - Date.now()).toBeLessThanOrEqual(30_000);
    await expect(
        resolver.open("owner", warm!.leaseId, {}, new AbortController().signal),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
        resolver.open(
            "owner",
            warm!.leaseId,
            { range: "bytes=0-65536" },
            new AbortController().signal,
        ),
    ).rejects.toMatchObject({ code: "invalid_request" });
    const usageBeforeStream = resolver.health().usage.providers.vk;
    await expect(
        resolver.open(
            "other",
            warm!.leaseId,
            { range: "bytes=0-65535" },
            new AbortController().signal,
        ),
    ).rejects.toMatchObject({ code: "not_found" });
    const response = await resolver.open(
        "owner",
        warm!.leaseId,
        { range: "bytes=0-65535" },
        new AbortController().signal,
    );
    response.data.on("error", () => {});
    response.data.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(resolver.health().usage.providers.vk).toEqual(usageBeforeStream);
});

it("rejects an untrusted full response, bounds bytes and separates open budgets", async () => {
    const track: MusicSourceTrack = {
        provider: "vk",
        id: "1_2",
        title: "Synthetic",
        artists: ["Fixture"],
        duration: 10,
        contentVersion: "unknown",
        preview: false,
    };
    let mode = "probe";
    let upstream!: Readable;
    const source: MusicSourceAdapter = {
        provider: "vk",
        version: 1,
        enabled: true,
        search: async () => [track],
        lookup: async () => track,
        open: async (_id, req): ReturnType<MusicSourceAdapter["open"]> => {
            if (req.range === "bytes=0-0")
                return {
                    status: 206,
                    headers: {
                        etag: '"v"',
                        "content-range": "bytes 0-0/100000",
                    },
                    data: Readable.from([Buffer.from("x")]),
                };
            if (mode === "full")
                return {
                    status: 200,
                    headers: { etag: '"v"', "content-length": "100000" },
                    data: Readable.from([Buffer.alloc(100000)]),
                };
            upstream = Readable.from([Buffer.alloc(100000)]);
            return {
                status: 206,
                headers: {
                    etag: '"v"',
                    "content-range": "bytes 0-65535/100000",
                },
                data: upstream,
            };
        },
    };
    const resolver = createMusicSourceResolver({
        connections: async () => [source],
        maxStreams: 1,
    });
    const warm = (await resolver.preload(
        "owner",
        "vk",
        "1_2",
        new AbortController().signal,
    ))!;
    const cold = (await resolver.resolve(
        "owner",
        null,
        new AbortController().signal,
        "vk",
        "1_2",
    ))!;
    mode = "full";
    const usageBeforeFailure = resolver.health().usage.providers.vk;
    await expect(
        resolver.open(
            "owner",
            warm.leaseId,
            { range: "bytes=0-65535" },
            new AbortController().signal,
        ),
    ).rejects.toMatchObject({ code: "unsupported_stream" });
    expect(resolver.health().usage.providers.vk).toEqual(usageBeforeFailure);
    mode = "bounded";
    const held = await resolver.open(
        "owner",
        cold.leaseId,
        { range: "bytes=0-65535" },
        new AbortController().signal,
    );
    const response = await resolver.open(
        "owner",
        warm.leaseId,
        { range: "bytes=0-65535" },
        new AbortController().signal,
    );
    let size = 0;
    for await (const chunk of response.data) size += chunk.length;
    expect(size).toBe(65536);
    expect(upstream.destroyed).toBe(true);
    held.data.destroy();
});

it("rechecks revoked owner after an asynchronous lookup", async () => {
    const track: MusicSourceTrack = {
        provider: "vk",
        id: "1_2",
        title: "Synthetic",
        artists: ["Fixture"],
        duration: 10,
        contentVersion: "unknown",
        preview: false,
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const source: MusicSourceAdapter = {
        provider: "vk",
        version: 1,
        enabled: true,
        search: async () => [track],
        lookup: async () => {
            await gate;
            return track;
        },
        open: async () => ({
            status: 206,
            headers: { etag: '"v"', "content-range": "bytes 0-0/5" },
            data: Readable.from([Buffer.from("x")]),
        }),
    };
    const resolver = createMusicSourceResolver({
        connections: async () => [source],
    });
    const pending = resolver.preload(
        "owner",
        "vk",
        "1_2",
        new AbortController().signal,
    );
    const other = resolver.preload(
        "other",
        "vk",
        "1_2",
        new AbortController().signal,
    );
    await new Promise((resolve) => setImmediate(resolve));
    resolver.revokeUser("owner");
    expect(() =>
        resolver.preload("owner", "vk", "1_2", new AbortController().signal),
    ).toThrow("lease_expired");
    release();
    await expect(pending).rejects.toMatchObject({ code: "lease_expired" });
    expect(await other).not.toBeNull();
    await new Promise((resolve) => setImmediate(resolve));
    expect(
        await resolver.preload(
            "owner",
            "vk",
            "1_2",
            new AbortController().signal,
        ),
    ).not.toBeNull();
});

it("rejects a provider revision while lookup is pending", async () => {
    const track: MusicSourceTrack = {
        provider: "vk",
        id: "1_2",
        title: "Synthetic",
        artists: ["Fixture"],
        duration: 10,
        contentVersion: "unknown",
        preview: false,
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const source: MusicSourceAdapter = {
        provider: "vk",
        version: 1,
        enabled: true,
        search: async () => [track],
        lookup: async () => {
            await gate;
            return track;
        },
        open: async () => ({
            status: 206,
            headers: { etag: '"v"', "content-range": "bytes 0-0/5" },
            data: Readable.from([Buffer.from("x")]),
        }),
    };
    const resolver = createMusicSourceResolver({
        connections: async () => [source],
    });
    const pending = resolver.preload(
        "owner",
        "vk",
        "1_2",
        new AbortController().signal,
    );
    await new Promise((resolve) => setImmediate(resolve));
    resolver.revokeProvider("vk");
    release();
    await expect(pending).rejects.toMatchObject({ code: "lease_expired" });
});

it("retains cancelled probe capacity until an uncooperative lookup settles", async () => {
    const track: MusicSourceTrack = {
        provider: "vk",
        id: "1_2",
        title: "Synthetic",
        artists: ["Fixture"],
        duration: 10,
        contentVersion: "unknown",
        preview: false,
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const lookup = jest.fn(async () => {
        await gate;
        return track;
    });
    const source: MusicSourceAdapter = {
        provider: "vk",
        version: 1,
        enabled: true,
        search: async () => [track],
        lookup,
        open: async () => ({
            status: 206,
            headers: { etag: '"v"', "content-range": "bytes 0-0/5" },
            data: Readable.from([Buffer.from("x")]),
        }),
    };
    const resolver = createMusicSourceResolver({
        connections: async () => [source],
        preloadSlots: 1,
    });
    const owner = new AbortController();
    const pending = resolver.preload("owner", "vk", "1_2", owner.signal);
    const rejected = expect(pending).rejects.toBeDefined();
    await new Promise((resolve) => setImmediate(resolve));
    owner.abort();
    await rejected;
    await expect(
        resolver.preload("owner", "vk", "1_2", new AbortController().signal),
    ).rejects.toMatchObject({ code: "busy" });
    await expect(
        resolver.preload("other", "vk", "1_2", new AbortController().signal),
    ).rejects.toMatchObject({ code: "busy" });
    expect(lookup).toHaveBeenCalledTimes(1);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(
        await resolver.preload(
            "other",
            "vk",
            "1_2",
            new AbortController().signal,
        ),
    ).not.toBeNull();
});
