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
jest.mock("../../config", () => ({
    config: { ytmusicStreamer: { url: "http://streamer.private-marker:8585" } },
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
        open: jest.fn(() => null),
        resolve: async () => null,
        discard: jest.fn(),
    }),
}));
import router from "../musicSources";
import { saveMusicSourceConnection } from "../../services/musicSources/connections";
const app = express();
app.use(express.json());
app.use("/api/music-sources", router);
describe("music sources HTTP boundary", () => {
    it("returns only bounded passive transport observations to admins", async () => {
        const snapshot = async () => {
            const result = await request(app)
                .get("/api/music-sources/connections")
                .set("x-user", "operator")
                .set("x-role", "admin")
                .expect("Cache-Control", "no-store")
                .expect(200);
            expect(result.text).not.toContain("private-marker");
            return result.body.health.sources;
        };
        const start = (host: string) => {
            const req = Object.assign(new EventEmitter(), {
                getHeader: () => host,
                path: "/?key=private-marker",
            });
            channel("http.client.request.created").publish({ request: req });
            return req;
        };
        const reply = (host: string, statusCode: number) => {
            channel("http.client.response.finish").publish({
                request: start(host),
                response: { statusCode },
            });
        };
        const initial = await snapshot();
        expect(initial).toHaveLength(12);
        expect(
            initial.every(
                (s: { checkedAt: number | null }) => s.checkedAt === null,
            ),
        ).toBe(true);
        reply("ws.audioscrobbler.com", 403);
        const streamer = express();
        streamer.get("/", (_req, res) => res.sendStatus(200));
        // Set Host at construction like Axios; Supertest overrides it later.
        const server = streamer.listen(0, "127.0.0.1");
        try {
            await new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.once("listening", () => {
                    const { port } = server.address() as { port: number };
                    get(
                        {
                            host: "127.0.0.1",
                            port,
                            headers: { Host: "streamer.private-marker:8585" },
                        },
                        (response) => {
                            response.once("end", resolve);
                            response.resume();
                        },
                    ).once("error", reject);
                });
            });
        } finally {
            server.close();
        }
        reply("ws.audioscrobbler.com.evil.example", 200);
        reply("musicbrainz.org", 503);
        reply("musicbrainz.org", 200);
        reply("lrclib.net", 404);
        start("coverartarchive.org").emit("timeout");
        for (const [host, code] of [
            ["api.listenbrainz.org", "ECONNRESET"],
            ["api.deezer.com", "private-marker"],
        ]) {
            channel("http.client.request.error").publish({
                request: start(host),
                error: { code, message: "private-marker" },
            });
        }
        const sources = await snapshot();
        expect(sources).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    name: "YouTube Music",
                    available: true,
                }),
                expect.objectContaining({
                    name: "Last.fm",
                    lastError: "HTTP 403",
                    available: false,
                    latencyMs: expect.any(Number),
                    checkedAt: expect.any(Number),
                }),
                expect.objectContaining({
                    name: "MusicBrainz",
                    lastError: "HTTP 503",
                    available: true,
                    errors: 1,
                }),
                expect.objectContaining({
                    name: "ListenBrainz",
                    lastError: "ECONNRESET",
                }),
                expect.objectContaining({
                    name: "Cover Art Archive",
                    lastError: "TIMEOUT",
                }),
                expect.objectContaining({
                    name: "LRCLIB",
                    available: true,
                    errors: 0,
                }),
            ]),
        );
        expect(await snapshot()).toEqual(sources);
    });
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
    it("returns an approved lease without waiting for metadata search", async () => {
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
            .mockImplementation(() => new Promise(() => {}));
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
            expect(spy.mock.calls[0][2].aborted).toBe(true);
        } finally {
            spy.mockRestore();
        }
    });
    it("returns the catalog lease and cancels a stalled approval", async () => {
        const playback = {
            provider: "vk" as const,
            leaseId: "d".repeat(48),
            streamPath: "/fast",
            expiresAt: 123,
        };
        const approval = jest.mocked(resolveApprovedYouTubePlayback);
        approval.mockImplementationOnce(() => new Promise(() => {}));
        const spy = jest
            .spyOn(musicSourceResolver, "resolve")
            .mockResolvedValueOnce(playback);
        try {
            const response = await request(app)
                .post("/api/music-sources/resolve")
                .set("x-user", "recover")
                .send({
                    title: "Song",
                    artists: ["Artist"],
                    duration: 180,
                    contentVersion: "unknown",
                })
                .expect(200);
            expect(response.body.playback).toEqual(playback);
            expect(approval.mock.calls.at(-1)?.[2].aborted).toBe(true);
        } finally {
            spy.mockRestore();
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
