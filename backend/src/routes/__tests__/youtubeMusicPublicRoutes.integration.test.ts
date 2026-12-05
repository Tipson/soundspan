import { PassThrough } from "stream";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";

const AUTH_HEADER = "x-test-auth";
const AUTH_VALUE = "ok";

jest.mock("../../middleware/auth", () => ({
    requireAuth: (req: Request, res: Response, next: NextFunction) => {
        if (req.header(AUTH_HEADER) !== AUTH_VALUE) {
            return res.status(401).json({ error: "Not authenticated" });
        }
        req.user = {
            id: "user-1",
            username: "tester",
            role: "user",
        };
        next();
    },
    requireAuthOrToken: (req: Request, res: Response, next: NextFunction) => {
        if (req.header(AUTH_HEADER) !== AUTH_VALUE) {
            return res.status(401).json({ error: "Not authenticated" });
        }
        req.user = {
            id: "user-1",
            username: "tester",
            role: "user",
        };
        next();
    },
}));

jest.mock("../../middleware/rateLimiter", () => ({
    ytMusicSearchLimiter: (_req: Request, _res: Response, next: NextFunction) =>
        next(),
    ytMusicStreamLimiter: (_req: Request, _res: Response, next: NextFunction) =>
        next(),
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn(() => ({ debug: jest.fn(), warn: jest.fn() })),
    },
}));

jest.mock("../../services/youtubeMusic", () => ({
    ytMusicService: {
        isAvailable: jest.fn(),
        getAuthStatus: jest.fn(),
        restoreOAuthWithCredentials: jest.fn(),
        initiateDeviceAuth: jest.fn(),
        pollDeviceAuth: jest.fn(),
        clearAuth: jest.fn(),
        searchCanonical: jest.fn(),
        getAlbum: jest.fn(),
        getArtist: jest.fn(),
        getSong: jest.fn(),
        getStreamInfo: jest.fn(),
        getStreamProxy: jest.fn(),
        reconcileTailWarmup: jest.fn(),
        getLibrarySongs: jest.fn(),
        getLibraryAlbums: jest.fn(),
        findMatchForTrack: jest.fn(),
        findMatchesForAlbum: jest.fn(),
    },
    normalizeYtMusicStreamQuality: jest.fn(
        (quality: string) => `norm:${quality}`,
    ),
}));

jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
}));

jest.mock("../../utils/db", () => ({
    prisma: {
        userSettings: {
            findUnique: jest.fn(),
            upsert: jest.fn(),
        },
        musicSourceConnection: { count: jest.fn().mockResolvedValue(0) },
    },
}));

jest.mock("../../services/trackMappingService", () => ({
    trackMappingService: {
        upsertTrackYtMusic: jest.fn(),
    },
}));

jest.mock("../../services/ytMusicUnavailableRecovery", () => ({
    ytMusicUnavailableRecoveryService: {
        recover: jest.fn(),
    },
}));

jest.mock("../../services/musicSources/verifiedYouTubeRecovery", () => ({
    resolveVerifiedYouTubeRecovery: jest.fn(),
}));

jest.mock("../../services/trackAudioVersions", () => ({
    canStreamTrackAudio: jest.fn(),
    trackAudioDirectory: jest.fn(),
}));

jest.mock("../../utils/encryption", () => ({
    encrypt: jest.fn((value: string) => `enc:${value}`),
    decrypt: jest.fn((value: string) => value.replace(/^enc:/, "")),
}));

import {
    normalizeYtMusicStreamQuality,
    ytMusicService,
} from "../../services/youtubeMusic";
import { getSystemSettings } from "../../utils/systemSettings";
import { ytMusicUnavailableRecoveryService } from "../../services/ytMusicUnavailableRecovery";
import { resolveVerifiedYouTubeRecovery } from "../../services/musicSources/verifiedYouTubeRecovery";
import {
    canStreamTrackAudio,
    trackAudioDirectory,
} from "../../services/trackAudioVersions";
jest.mock("../../config", () => ({ config: { nodeEnv: "test" } }));
import router from "../youtubeMusic";
import { createRouteTestApp } from "./helpers/createRouteTestApp";

const app = createRouteTestApp("/api/ytmusic", router);

describe("youtube music public stream routes integration", () => {
    const mockGetSystemSettings = getSystemSettings as jest.Mock;
    const mockNormalizeQuality =
        normalizeYtMusicStreamQuality as unknown as jest.Mock;
    const mockGetStreamInfo = ytMusicService.getStreamInfo as jest.Mock;
    const mockGetStreamProxy = ytMusicService.getStreamProxy as jest.Mock;
    const mockReconcileTailWarmup =
        ytMusicService.reconcileTailWarmup as jest.Mock;
    const mockRecoverUnavailable =
        ytMusicUnavailableRecoveryService.recover as jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();
        mockGetSystemSettings.mockResolvedValue({ ytMusicEnabled: true });
    });

    it("namespaces and forwards an authenticated tail warmup reconcile", async () => {
        mockReconcileTailWarmup.mockResolvedValueOnce({
            ownerId: "user-1:player-1",
            generation: 3,
            accepted: true,
            items: [
                { videoId: "next0000001", quality: "HIGH", status: "queued" },
            ],
        });
        const res = await request(app)
            .post("/api/ytmusic/tail-warmup/reconcile")
            .set(AUTH_HEADER, AUTH_VALUE)
            .send({
                ownerId: "player-1",
                generation: 3,
                quality: "high",
                current: "curr0000001",
                immediate: "next0000001",
                tail: ["tail0000001", "tail0000002"],
            });

        expect(res.status).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                generation: 3,
                items: expect.any(Array),
            }),
        );
        expect(mockReconcileTailWarmup).toHaveBeenCalledWith(
            {
                ownerId: "user-1:player-1",
                generation: 3,
                quality: "NORM:HIGH",
                current: "curr0000001",
                immediate: "next0000001",
                tail: ["tail0000001", "tail0000002"],
            },
            { signal: expect.any(AbortSignal) },
        );
    });

    it("rejects an oversized tail warmup plan before reaching the sidecar", async () => {
        const res = await request(app)
            .post("/api/ytmusic/tail-warmup/reconcile")
            .set(AUTH_HEADER, AUTH_VALUE)
            .send({
                ownerId: "player-1",
                generation: 4,
                current: null,
                immediate: null,
                tail: ["a", "b", "c", "d", "e"],
            });
        expect(res.status).toBe(400);
        expect(mockReconcileTailWarmup).not.toHaveBeenCalled();
    });

    it("requires auth for /api/ytmusic/stream-info-public/:videoId", async () => {
        const res = await request(app).get(
            "/api/ytmusic/stream-info-public/video-1",
        );

        expect(res.status).toBe(401);
        expect(res.body).toEqual(
            expect.objectContaining({ error: expect.any(String) }),
        );
    });

    it("returns 403 when ytmusic is disabled", async () => {
        mockGetSystemSettings.mockResolvedValueOnce({ ytMusicEnabled: false });

        const res = await request(app)
            .get("/api/ytmusic/stream-info-public/video-1")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(403);
        expect(res.body).toEqual(
            expect.objectContaining({
                error: expect.stringContaining("not enabled"),
            }),
        );
        expect(mockGetStreamInfo).not.toHaveBeenCalled();
    });

    it("forwards passive quality reads without enabling provider retries", async () => {
        mockGetStreamInfo.mockResolvedValueOnce({ videoId: "video-1", abr: 0 });
        const res = await request(app)
            .get("/api/ytmusic/stream-info-public/video-1?cachedOnly=true")
            .set(AUTH_HEADER, AUTH_VALUE);
        expect(res.status).toBe(200);
        expect(mockGetStreamInfo).toHaveBeenCalledWith(
            "__public__",
            "video-1",
            "norm:HIGH",
            { cachedOnly: true, maxRetries: 0, timeoutMs: 5_000 },
        );
    });

    it("uses __public__ sentinel user for stream-info-public", async () => {
        mockGetStreamInfo.mockResolvedValueOnce({
            videoId: "video-1",
            abr: 192,
            acodec: "opus",
            duration: 203,
            content_type: "audio/webm",
            ignored_field: "not returned",
        });

        const res = await request(app)
            .get("/api/ytmusic/stream-info-public/video-1?quality=low")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            videoId: "video-1",
            abr: 192,
            acodec: "opus",
            duration: 203,
            content_type: "audio/webm",
        });
        expect(mockNormalizeQuality).toHaveBeenCalledWith("low");
        expect(mockGetStreamInfo).toHaveBeenCalledWith(
            "__public__",
            "video-1",
            "norm:low",
        );
    });

    it("forwards a bounded unavailable-track recovery request for the authenticated user", async () => {
        mockRecoverUnavailable.mockResolvedValueOnce({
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

        const body = {
            originalVideoId: "z0NfI2NeDHI",
            artist: "Rammstein",
            title: "Radio (Official Video)",
            albumTitle: "Rammstein",
            duration: 275,
            excludedVideoIds: ["z0NfI2NeDHI"],
            playlistItemId: "playlist-item-1",
            expectedTrackYtMusicId: "yt-row-original",
        };
        const res = await request(app)
            .post("/api/ytmusic/recover-unavailable")
            .set(AUTH_HEADER, AUTH_VALUE)
            .send(body);

        expect(res.status).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                status: "replaced",
                originalVideoId: "z0NfI2NeDHI",
                persisted: true,
            }),
        );
        expect(mockRecoverUnavailable).toHaveBeenCalledWith("user-1", body);
    });

    it("rejects malformed or partially correlated recovery requests", async () => {
        const res = await request(app)
            .post("/api/ytmusic/recover-unavailable")
            .set(AUTH_HEADER, AUTH_VALUE)
            .send({
                originalVideoId: "not-a-video-id",
                artist: "Rammstein",
                title: "Radio",
                playlistItemId: "playlist-item-1",
            });

        expect(res.status).toBe(400);
        expect(mockRecoverUnavailable).not.toHaveBeenCalled();
    });

    it("maps stream-info-public missing content to 404", async () => {
        mockGetStreamInfo.mockRejectedValueOnce({
            response: { status: 404 },
        });

        const res = await request(app)
            .get("/api/ytmusic/stream-info-public/missing-video")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: "Stream not found" });
    });

    it("proxies /stream-public with sentinel user, default quality, and range header", async () => {
        const upstream = new PassThrough();
        mockGetStreamProxy.mockResolvedValueOnce({
            status: 206,
            headers: {
                "content-type": "audio/webm",
                "content-length": "10",
                "content-range": "bytes 0-9/100",
                "accept-ranges": "bytes",
            },
            data: upstream,
        });

        const responsePromise = request(app)
            .get("/api/ytmusic/stream-public/video-2")
            .set(AUTH_HEADER, AUTH_VALUE)
            .set("Range", "bytes=0-9");

        upstream.end("0123456789");
        const res = await responsePromise;

        expect(res.status).toBe(206);
        expect(res.headers["content-type"]).toContain("audio/webm");
        expect(res.headers["content-range"]).toBe("bytes 0-9/100");
        expect(res.headers["accept-ranges"]).toBe("bytes");
        expect(mockNormalizeQuality).toHaveBeenCalledWith("HIGH");
        expect(mockGetStreamProxy).toHaveBeenCalledWith(
            "__public__",
            "video-2",
            "norm:HIGH",
            "bytes=0-9",
            {
                signal: expect.any(AbortSignal),
                purpose: "interactive",
            },
        );
    });

    it("serves published audio on the original authenticated route for both ranges after a 404", async () => {
        const directory = await mkdtemp(
            join(tmpdir(), "soundspan-verified-audio-"),
        );
        const publishedAudioId = "1ac07ed3-8dec-4eab-8c11-b9379e3e3db9";
        try {
            await writeFile(
                join(directory, `${publishedAudioId}.mp3`),
                "01234567",
            );
            jest.mocked(trackAudioDirectory).mockReturnValue(directory);
            jest.mocked(canStreamTrackAudio).mockResolvedValue(true);
            jest.mocked(resolveVerifiedYouTubeRecovery).mockImplementationOnce(
                async function* () {
                    yield { publishedAudioId };
                },
            );
            mockGetStreamProxy.mockRejectedValueOnce({
                response: { status: 404 },
            });

            const route =
                "/api/ytmusic/stream-public/phlYc_LMyAY?playbackSession=12345678-1000-4321-8000-0123456789ab";
            for (const [range, contentRange] of [
                ["bytes=0-3", "bytes 0-3/8"],
                ["bytes=4-7", "bytes 4-7/8"],
            ]) {
                const res = await request(app)
                    .get(route)
                    .set(AUTH_HEADER, AUTH_VALUE)
                    .set("Range", range);
                expect(res.status).toBe(206);
                expect(res.headers["content-type"]).toMatch(/^audio\/mpeg/);
                expect(res.headers["content-range"]).toBe(contentRange);
                expect(res.headers.etag).toBe(`"${publishedAudioId}"`);
                expect(res.headers.location).toBeUndefined();
            }
            expect(mockGetStreamProxy).toHaveBeenCalledTimes(1);
            expect(canStreamTrackAudio).toHaveBeenNthCalledWith(
                2,
                publishedAudioId,
                false,
            );

            const invalidRange = await request(app)
                .get(route)
                .set(AUTH_HEADER, AUTH_VALUE)
                .set("Range", "bytes=50-60");
            expect(invalidRange.status).toBe(416);

            jest.mocked(canStreamTrackAudio).mockResolvedValueOnce(false);
            const withdrawn = await request(app)
                .get(route)
                .set(AUTH_HEADER, AUTH_VALUE)
                .set("Range", "bytes=4-7");
            expect(withdrawn.status).toBe(404);

            await rm(join(directory, `${publishedAudioId}.mp3`));
            const missingFile = await request(app)
                .get(route)
                .set(AUTH_HEADER, AUTH_VALUE)
                .set("Range", "bytes=4-7");
            expect(missingFile.status).toBe(404);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it("does not recover a passive preload after an upstream 404", async () => {
        mockGetStreamProxy.mockRejectedValueOnce({ response: { status: 404 } });

        const res = await request(app)
            .get(
                "/api/ytmusic/stream-public/phlYc_LMyAY?purpose=preload&playbackSession=12345678-1000-4321-8000-0123456789ab",
            )
            .set(AUTH_HEADER, AUTH_VALUE)
            .set("Range", "bytes=0-3");

        expect(res.status).toBe(404);
        expect(resolveVerifiedYouTubeRecovery).not.toHaveBeenCalled();
        expect(canStreamTrackAudio).not.toHaveBeenCalled();
    });
});
