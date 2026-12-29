import express from "express";
import request from "supertest";
import { PassThrough } from "node:stream";
import { get } from "node:http";
import { channel } from "node:diagnostics_channel";
import { EventEmitter } from "node:events";
import {
    musicSourceResolver,
    musicSourceCatalog,
} from "../../services/musicSources/runtime";
import { MusicSourceError } from "../../services/musicSources/types";
import { sefonPlayback } from "../../services/musicSources/playbackAlternates";
jest.mock("../../config", () => ({
    config: {
        ytmusicStreamer: {
            url: "http://private-user:private-pass@streamer.test:8585/private-path?private-query",
        },
    },
}));
jest.mock("../../middleware/auth", () => ({
    requireAuth: (req: any, res: any, next: any) => {
        if (!req.headers["x-user"]) return res.sendStatus(401);
        req.user = {
            id: req.headers["x-user"],
            role: req.headers["x-role"] ?? "user",
        };
        next();
    },
    requireAuthOrToken: (req: any, res: any, next: any) => {
        if (!req.headers["x-user"]) return res.sendStatus(401);
        req.user = {
            id: req.headers["x-user"],
            role: req.headers["x-role"] ?? "user",
        };
        next();
    },
    requireAdmin: (req: any, res: any, next: any) =>
        req.user.role === "admin" ? next() : res.sendStatus(403),
}));
jest.mock("../../services/musicSources/connections", () => ({
    listMusicSourceConnections: jest.fn(async () => []),
    saveMusicSourceConnection: jest.fn(),
    loadMusicSourceAdapters: jest.fn(async () => []),
}));
jest.mock("../../services/musicSources/approvedYouTubePlayback", () => ({
    resolveApprovedYouTubePlayback: jest.fn(async () => null),
}));
import { resolveApprovedYouTubePlayback } from "../../services/musicSources/approvedYouTubePlayback";
jest.mock("../../services/musicSources/youtubeRecoveryRecording", () => ({
    readYouTubeRecoveryRecording: jest.fn(async () => null),
    readLegacyYouTubeRecoveryRecording: jest.fn(async (recording) => recording),
}));
import { readYouTubeRecoveryRecording } from "../../services/musicSources/youtubeRecoveryRecording";
jest.mock("../../services/musicSources/sefonPlayback", () => ({
    createSefonPlayback: () => ({
        resolve: jest.fn(async () => null),
        open: jest.fn(() => null),
        discard: jest.fn(),
    }),
}));
import router from "../musicSources";
import { saveMusicSourceConnection } from "../../services/musicSources/connections";
const app = express();
app.use(express.json());
app.use("/api/music-sources", router);

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((settle) => {
        resolve = settle;
    });
    return { promise, resolve };
}

const sourceHealth = () =>
    request(app)
        .get("/api/music-sources/connections")
        .set("x-user", "private-principal")
        .set("x-role", "admin")
        .expect(200)
        .expect("Cache-Control", "no-store");

function beginObservedRequest(host: string) {
    const outgoing = Object.assign(new EventEmitter(), {
        path: "/private-path?private-query",
        getHeader: (name: string) =>
            name === "host" ? host : "private-header",
    });
    channel("http.client.request.created").publish({ request: outgoing });
    return outgoing;
}

function finishObservedRequest(outgoing: EventEmitter, statusCode: number) {
    channel("http.client.response.finish").publish({
        request: outgoing,
        response: { statusCode },
    });
}

function failObservedRequest(outgoing: EventEmitter, code: string) {
    channel("http.client.request.error").publish({
        request: outgoing,
        error: { code, message: "private-error" },
    });
}

describe("music sources HTTP boundary", () => {
    it("renews a stable recording stream through a private owned lease", async () => {
        const leaseId = "b".repeat(48);
        const spy = jest
            .spyOn(musicSourceResolver, "resolve")
            .mockResolvedValue({
                provider: "vk",
                leaseId,
                expiresAt: Date.now() + 60_000,
                streamPath: `/api/music-sources/leases/${leaseId}/stream`,
            });
        try {
            await request(app)
                .get("/api/music-sources/recordings/vk/1_2/stream")
                .expect(401);
            const response = await request(app)
                .get("/api/music-sources/recordings/vk/1_2/stream")
                .set("x-user", "stable-recording")
                .expect(307);
            expect(response.headers.location).toBe(
                `/api/music-sources/leases/${leaseId}/stream`,
            );
            expect(spy).toHaveBeenCalledWith(
                "stable-recording",
                null,
                expect.any(AbortSignal),
                "vk",
                "1_2",
            );
            await request(app)
                .get("/api/music-sources/recordings/yandex/1_2/stream")
                .set("x-user", "stable-recording")
                .expect(400);
        } finally {
            spy.mockRestore();
        }
    });
    it("allows authenticated catalog exploration without granting connection access", async () => {
        const spy = jest
            .spyOn(musicSourceCatalog, "search")
            .mockResolvedValue({ tracks: [], unavailable: ["vk"] });
        try {
            await request(app)
                .get("/api/music-sources/catalog?query=Song")
                .expect(401);
            const response = await request(app)
                .get("/api/music-sources/catalog?query=Song")
                .set("x-user", "catalog-user")
                .expect(200);
            expect(response.body).toEqual({ tracks: [], unavailable: ["vk"] });
            expect(spy).toHaveBeenCalledWith("Song", expect.any(AbortSignal));
            await request(app)
                .get("/api/music-sources/connections")
                .set("x-user", "catalog-user")
                .expect(403);
            await request(app)
                .get("/api/music-sources/catalog?query=")
                .set("x-user", "catalog-user")
                .expect(400);
        } finally {
            spy.mockRestore();
        }
    });
    it("returns an approved lease when no other recovery candidate wins", async () => {
        const playback = {
            provider: "vk" as const,
            leaseId: "c".repeat(48),
            streamPath: "/lease",
            expiresAt: 123,
        };
        jest.mocked(resolveApprovedYouTubePlayback).mockResolvedValueOnce(
            playback,
        );
        const wanted = {
            title: "Song",
            artists: ["Artist"],
            duration: 180,
            contentVersion: "unknown",
        };
        const spy = jest
            .spyOn(musicSourceResolver, "resolve")
            .mockResolvedValue(null);
        try {
            const response = await request(app)
                .post("/api/music-sources/resolve")
                .set("x-user", "recover")
                .send(wanted)
                .expect(200);
            expect(response.body.playback).toEqual(playback);
            expect(resolveApprovedYouTubePlayback).toHaveBeenCalledWith(
                "recover",
                wanted,
                expect.any(AbortSignal),
            );
        } finally {
            spy.mockRestore();
        }
    });
    it("returns the catalog winner before the legacy approved lookup settles and discards a late lease", async () => {
        const wanted = {
            title: "Song",
            artists: ["Artist"],
            duration: 180,
            contentVersion: "unknown",
        };
        const winner = {
            provider: "yandex" as const,
            leaseId: "e".repeat(48),
            streamPath: "/catalog-lease",
            expiresAt: 123,
        };
        const loser = {
            provider: "vk" as const,
            leaseId: "f".repeat(48),
            streamPath: "/approved-lease",
            expiresAt: 123,
        };
        const approvedStarted = deferred<AbortSignal>();
        const approvedResult = deferred<typeof loser>();
        const discarded = deferred<void>();
        jest.mocked(resolveApprovedYouTubePlayback).mockImplementationOnce(
            (_userId, _recording, signal) => {
                approvedStarted.resolve(signal);
                return approvedResult.promise;
            },
        );
        const catalog = jest
            .spyOn(musicSourceResolver, "resolve")
            .mockResolvedValue(winner);
        const discard = jest
            .spyOn(musicSourceResolver, "discardLease")
            .mockImplementation(() => discarded.resolve());
        const response = request(app)
            .post("/api/music-sources/resolve")
            .set("x-user", "legacy-race")
            .send(wanted)
            .expect(200)
            .then((result) => result);
        try {
            const attempt = await approvedStarted.promise;
            expect(catalog).toHaveBeenCalledWith(
                "legacy-race",
                wanted,
                attempt,
                undefined,
                undefined,
                undefined,
            );
            expect(sefonPlayback.resolve).toHaveBeenCalledWith(
                "legacy-race",
                wanted,
                attempt,
            );
            expect((await response).body.playback).toEqual(winner);
            expect(attempt.aborted).toBe(true);
            expect(discard).not.toHaveBeenCalled();

            approvedResult.resolve(loser);
            await discarded.promise;
            expect(discard).toHaveBeenCalledTimes(1);
            expect(discard).toHaveBeenCalledWith("legacy-race", loser.leaseId);
        } finally {
            approvedResult.resolve(loser);
            await response;
            discard.mockRestore();
            catalog.mockRestore();
        }
    });
    it("tries an approved video ID even when no server recording can seed a catalog search", async () => {
        const videoId = "jNQXAC9IVRw";
        const playback = {
            provider: "vk" as const,
            leaseId: "c".repeat(48),
            streamPath: "/approved-lease",
            expiresAt: 123,
        };
        jest.mocked(readYouTubeRecoveryRecording).mockResolvedValueOnce(null);
        const approved = jest.mocked(resolveApprovedYouTubePlayback);
        approved.mockResolvedValueOnce(playback);
        const catalog = jest
            .spyOn(musicSourceResolver, "resolve")
            .mockResolvedValue(null);
        try {
            const response = await request(app)
                .post("/api/music-sources/resolve")
                .set("x-user", "id-only")
                .send({
                    title: "Display title",
                    artists: ["Display artist"],
                    duration: 180,
                    contentVersion: "unknown",
                    youtubeVideoId: videoId,
                })
                .expect(200);
            expect(response.body.playback).toEqual(playback);
            expect(approved).toHaveBeenCalledWith(
                "id-only",
                { videoId },
                expect.any(AbortSignal),
            );
            expect(catalog).not.toHaveBeenCalled();
            expect(sefonPlayback.resolve).not.toHaveBeenCalled();
        } finally {
            approved.mockReset().mockResolvedValue(null);
            catalog.mockRestore();
        }
    });
    it("uses the server YouTube metadata to find a replacement after a stream failure", async () => {
        const recording = {
            title: "Catalog title",
            artists: ["Lead"],
            duration: 180,
            contentVersion: "unknown" as const,
            artistCredit: "primary" as const,
        };
        jest.mocked(readYouTubeRecoveryRecording).mockResolvedValueOnce(
            recording,
        );
        const spy = jest
            .spyOn(musicSourceResolver, "resolve")
            .mockResolvedValue(null);
        try {
            await request(app)
                .post("/api/music-sources/resolve")
                .set("x-user", "recover")
                .send({
                    title: "Display title",
                    artists: ["Display artist"],
                    duration: 180,
                    contentVersion: "unknown",
                    youtubeVideoId: "jNQXAC9IVRw",
                })
                .expect(200);
            expect(readYouTubeRecoveryRecording).toHaveBeenCalledWith(
                "jNQXAC9IVRw",
            );
            expect(spy).toHaveBeenCalledWith(
                "recover",
                recording,
                expect.any(AbortSignal),
                undefined,
                undefined,
                undefined,
            );
        } finally {
            spy.mockRestore();
        }
    });
    it("passes a selected provider identity to the resolver", async () => {
        const spy = jest
            .spyOn(musicSourceResolver, "resolve")
            .mockResolvedValue(null);
        try {
            await request(app)
                .post("/api/music-sources/resolve")
                .set("x-user", "selection")
                .send({
                    provider: "vk",
                    providerTrackId: "1_2",
                    title: "Song",
                    artists: ["Artist"],
                    duration: 180,
                    contentVersion: "explicit",
                })
                .expect(200);
            expect(spy).toHaveBeenCalledWith(
                "selection",
                expect.objectContaining({ title: "Song" }),
                expect.any(AbortSignal),
                "vk",
                "1_2",
            );
        } finally {
            spy.mockRestore();
        }
    });
    it.each([
        ["vk", "1_2"],
        ["yandex", "123"],
    ])(
        "accepts legacy %s preload correlation without changing the resolver",
        async (provider, providerTrackId) => {
            const playback = {
                provider: provider as "vk" | "yandex",
                leaseId: "d".repeat(48),
                streamPath: "/lease",
                expiresAt: 123,
            };
            const preloadSpy = jest
                .spyOn(musicSourceResolver, "preload")
                .mockResolvedValue(playback);
            const resolveSpy = jest
                .spyOn(musicSourceResolver, "resolve")
                .mockResolvedValue(playback);
            const body = {
                provider,
                providerTrackId,
                title: "Song",
                artists: ["Artist"],
                duration: 180,
                contentVersion: "unknown",
                correlation: "123e4567-e89b-42d3-a456-426614174000",
            };
            try {
                await request(app)
                    .post("/api/music-sources/resolve")
                    .send(body)
                    .expect(401);
                const response = await request(app)
                    .post("/api/music-sources/resolve")
                    .set("x-user", "legacy")
                    .send({ ...body, purpose: "preload" })
                    .expect(200);
                expect(response.body.playback).toEqual(playback);
                expect(preloadSpy).toHaveBeenCalledWith(
                    "legacy",
                    provider,
                    providerTrackId,
                    expect.any(AbortSignal),
                );
                await request(app)
                    .post("/api/music-sources/resolve")
                    .set("x-user", "legacy")
                    .send(body)
                    .expect(200);
                expect(resolveSpy).toHaveBeenCalledWith(
                    "legacy",
                    {
                        title: "Song",
                        artists: ["Artist"],
                        duration: 180,
                        contentVersion: "unknown",
                    },
                    expect.any(AbortSignal),
                    provider,
                    providerTrackId,
                );
                preloadSpy.mockClear();
                resolveSpy.mockClear();
                for (const invalid of [
                    "bad",
                    "123e4567-e89b-12d3-a456-426614174000",
                ]) {
                    await request(app)
                        .post("/api/music-sources/resolve")
                        .set("x-user", "legacy")
                        .send({
                            ...body,
                            purpose: "preload",
                            correlation: invalid,
                        })
                        .expect(400);
                }
                await request(app)
                    .post("/api/music-sources/resolve")
                    .set("x-user", "legacy")
                    .send({
                        ...body,
                        url: "https://private.test/?token=secret",
                    })
                    .expect(400);
                expect(preloadSpy).not.toHaveBeenCalled();
                expect(resolveSpy).not.toHaveBeenCalled();
            } finally {
                preloadSpy.mockRestore();
                resolveSpy.mockRestore();
            }
        },
    );
    it("routes a marked warmup preload to the speculative probe path", async () => {
        const spy = jest
            .spyOn(musicSourceResolver, "preload")
            .mockResolvedValue({
                provider: "vk",
                leaseId: "d".repeat(48),
                streamPath: "/lease",
                expiresAt: 123,
            });
        const resolveSpy = jest.spyOn(musicSourceResolver, "resolve");
        try {
            const response = await request(app)
                .post("/api/music-sources/resolve")
                .set("x-user", "warmup")
                .send({
                    provider: "vk",
                    providerTrackId: "1_2",
                    title: "Song",
                    artists: ["Artist"],
                    duration: 180,
                    contentVersion: "explicit",
                    purpose: "preload",
                })
                .expect(200);
            expect(response.body.playback).toEqual({
                provider: "vk",
                leaseId: "d".repeat(48),
                streamPath: "/lease",
                expiresAt: 123,
            });
            expect(spy).toHaveBeenCalledWith(
                "warmup",
                "vk",
                "1_2",
                expect.any(AbortSignal),
            );
            expect(resolveSpy).not.toHaveBeenCalled();
        } finally {
            resolveSpy.mockRestore();
            spy.mockRestore();
        }
    });
    it.each([{}, { provider: "vk" }, { youtubeVideoId: "jNQXAC9IVRw" }])(
        "rejects preload without an exact provider identity",
        async (identity) => {
            const resolveSpy = jest.spyOn(musicSourceResolver, "resolve");
            const approvedSpy = jest.mocked(resolveApprovedYouTubePlayback);
            approvedSpy.mockClear();
            try {
                await request(app)
                    .post("/api/music-sources/resolve")
                    .set("x-user", "warmup")
                    .send({
                        ...identity,
                        title: "Song",
                        artists: ["Artist"],
                        duration: 180,
                        contentVersion: "unknown",
                        purpose: "preload",
                    })
                    .expect(400);
                expect(resolveSpy).not.toHaveBeenCalled();
                expect(approvedSpy).not.toHaveBeenCalled();
            } finally {
                resolveSpy.mockRestore();
            }
        },
    );
    it.each([
        { providerTrackId: "1_2" },
        { provider: "yandex", providerTrackId: "1_2" },
        { provider: "vk", providerTrackId: "https://internal/" },
    ])("rejects an invalid selected identity", async (identity) => {
        await request(app)
            .post("/api/music-sources/resolve")
            .set("x-user", "invalid-selection")
            .send({
                ...identity,
                title: "Song",
                artists: ["Artist"],
                duration: 180,
                contentVersion: "unknown",
            })
            .expect(400);
    });
    it("requires authentication and admin privileges to configure a shared account", async () => {
        await request(app).get("/api/music-sources/connections").expect(401);
        await request(app)
            .get("/api/music-sources/connections")
            .set("x-user", "a")
            .expect(403);
        await request(app)
            .put("/api/music-sources/connections/vk")
            .set("x-user", "a")
            .send({ token: "secret", enabled: true })
            .expect(403);
        expect(saveMusicSourceConnection).not.toHaveBeenCalled();
    });
    it("keeps the legacy admin diagnostics panel populated before any observations", async () => {
        const { body } = await sourceHealth();
        expect(body.connections).toEqual([]);
        expect(body.health).toEqual(
            expect.objectContaining({
                activeStreams: expect.any(Object),
                circuits: expect.any(Array),
                sources: expect.arrayContaining([
                    {
                        name: "YouTube Music",
                        available: null,
                        checkedAt: null,
                        latencyMs: null,
                        errors: 0,
                        lastError: null,
                    },
                ]),
            }),
        );
    });
    it("reports only passive, sanitized observations for allowlisted sources", async () => {
        const yandex = beginObservedRequest("api.music.yandex.net");
        const listeners = yandex.listenerCount("timeout");
        finishObservedRequest(yandex, 503);
        finishObservedRequest(yandex, 503);
        finishObservedRequest(
            beginObservedRequest("api.music.yandex.net"),
            404,
        );

        const vk = beginObservedRequest("api.vk.com");
        vk.emit("timeout");
        failObservedRequest(vk, "ETIMEDOUT");

        failObservedRequest(beginObservedRequest("sefon.pro"), "ABORT_ERR");
        failObservedRequest(beginObservedRequest("lrclib.net"), "private-code");
        finishObservedRequest(beginObservedRequest("streamer.test:8585"), 200);

        for (const host of [
            "api.vk.com.untrusted.test",
            "streamer.test:8586",
        ]) {
            const ignored = beginObservedRequest(host);
            expect(ignored.listenerCount("timeout")).toBe(0);
            finishObservedRequest(ignored, 500);
        }

        const { body } = await sourceHealth();
        const observed = {
            checkedAt: expect.any(Number),
            latencyMs: expect.any(Number),
        };
        expect(body.health.sources).toEqual(
            expect.arrayContaining([
                {
                    name: "YouTube Music",
                    available: true,
                    ...observed,
                    errors: 0,
                    lastError: null,
                },
                {
                    name: "Яндекс Музыка",
                    available: true,
                    ...observed,
                    errors: 1,
                    lastError: "HTTP 503",
                },
                {
                    name: "VK Музыка",
                    available: false,
                    ...observed,
                    errors: 1,
                    lastError: "TIMEOUT",
                },
                {
                    name: "LRCLIB",
                    available: false,
                    ...observed,
                    errors: 1,
                    lastError: "NETWORK",
                },
                {
                    name: "Sefon",
                    available: null,
                    checkedAt: null,
                    latencyMs: null,
                    errors: 0,
                    lastError: null,
                },
            ]),
        );
        expect(listeners).toBe(1);
        expect(JSON.stringify(body)).not.toMatch(
            /private-|streamer\.test|untrusted\.test|api\.vk\.com/,
        );
        expect((await sourceHealth()).body.health.sources).toEqual(
            body.health.sources,
        );
    });
    it("accepts an admin update without returning secrets", async () => {
        const r = await request(app)
            .put("/api/music-sources/connections/vk")
            .set("x-user", "a")
            .set("x-role", "admin")
            .send({ token: "own-service-token", enabled: false })
            .expect(200);
        expect(r.body).toEqual({ saved: true });
        expect(saveMusicSourceConnection).toHaveBeenCalledWith("vk", {
            token: "own-service-token",
            enabled: false,
        });
    });
    it("rejects arbitrary providers, raw URLs and malformed recordings", async () => {
        await request(app)
            .put("/api/music-sources/connections/evil")
            .set("x-user", "a")
            .set("x-role", "admin")
            .send({ token: "secret", enabled: true })
            .expect(400);
        await request(app)
            .post("/api/music-sources/resolve")
            .set("x-user", "a")
            .send({ url: "https://127.0.0.1" })
            .expect(400);
        await request(app)
            .get("/api/music-sources/leases/abc/stream")
            .set("x-user", "a")
            .expect(404);
    });
    it("returns no candidate when no service accounts are enabled", async () => {
        const r = await request(app)
            .post("/api/music-sources/resolve")
            .set("x-user", "a")
            .send({
                title: "Song",
                artists: ["Artist"],
                duration: 180,
                contentVersion: "unknown",
            })
            .expect(200);
        expect(r.body).toEqual({ playback: null });
    });
    it.each(["error", "close"])(
        "closes a started stream after upstream %s without replacing sent headers",
        async (mode) => {
            const stream = new PassThrough();
            const spy = jest
                .spyOn(musicSourceResolver, "open")
                .mockResolvedValue({
                    status: 200,
                    headers: {
                        "content-type": "audio/mpeg",
                        "content-length": "100",
                    },
                    data: stream,
                });
            const server = app.listen(0, "127.0.0.1");
            await new Promise<void>((resolve) =>
                server.once("listening", resolve),
            );
            let handlerError: unknown;
            try {
                await new Promise<void>((resolve, reject) => {
                    const address = server.address() as { port: number };
                    const client = get(
                        `http://127.0.0.1:${address.port}/api/music-sources/leases/${"a".repeat(48)}/stream`,
                        { headers: { "x-user": "a" } },
                        (res) => {
                            res.once("data", () => {
                                const deadline = setTimeout(() => {
                                    handlerError = new Error(
                                        "HTTP response stayed open after upstream closed",
                                    );
                                    client.destroy();
                                }, 200);
                                res.once("close", () => clearTimeout(deadline));
                                try {
                                    if (mode === "close") stream.destroy();
                                    else
                                        stream.emit(
                                            "error",
                                            new MusicSourceError("unavailable"),
                                        );
                                } catch (error) {
                                    handlerError = error;
                                    client.destroy();
                                }
                            });
                            res.on("error", () => {});
                            res.once("close", resolve);
                        },
                    );
                    client.on("error", reject);
                    setTimeout(() => stream.write(Buffer.from("abc")), 20);
                });
                expect(handlerError).toBeUndefined();
            } finally {
                stream.destroy();
                spy.mockRestore();
                await new Promise<void>((resolve) =>
                    server.close(() => resolve()),
                );
            }
        },
    );
});
