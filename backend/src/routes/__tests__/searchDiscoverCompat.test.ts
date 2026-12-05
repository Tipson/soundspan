import { Request, Response } from "express";

jest.mock("../../middleware/auth", () => ({
    requireAuth: (_req: Request, _res: Response, next: () => void) => next(),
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

jest.mock("../../utils/db", () => ({
    prisma: {
        artist: {
            findMany: jest.fn(),
        },
        genre: {
            findMany: jest.fn(),
        },
    },
}));

jest.mock("../../utils/redis", () => ({
    redisClient: {
        get: jest.fn(),
        setEx: jest.fn(),
    },
}));

jest.mock("../../services/lastfm", () => ({
    lastFmService: {
        isConfigured: jest.fn(),
        getArtistCorrection: jest.fn(),
        searchArtists: jest.fn(),
        searchTracks: jest.fn(),
    },
}));

jest.mock("../../services/youtubeMusic", () => ({
    ytMusicService: {
        searchCanonical: jest.fn(),
    },
}));

jest.mock("../../services/ytMusicDiscoveryCatalog", () => ({
    searchYtMusicDiscoveryCatalog: jest.fn(),
}));

jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
}));

jest.mock("../../services/search", () => ({
    searchService: {
        searchAll: jest.fn(),
        searchByType: jest.fn(),
    },
    normalizeCacheQuery: (query: string) => query.trim().toLowerCase(),
}));

import router from "../search";
import { prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import { lastFmService } from "../../services/lastfm";
import { ytMusicService } from "../../services/youtubeMusic";
import { searchYtMusicDiscoveryCatalog } from "../../services/ytMusicDiscoveryCatalog";
import { getSystemSettings } from "../../utils/systemSettings";

const mockArtistFindMany = prisma.artist.findMany as jest.Mock;
const mockRedisGet = redisClient.get as jest.Mock;
const mockRedisSetEx = redisClient.setEx as jest.Mock;
const mockLastFmIsConfigured = lastFmService.isConfigured as jest.Mock;
const mockGetArtistCorrection = lastFmService.getArtistCorrection as jest.Mock;
const mockSearchArtists = lastFmService.searchArtists as jest.Mock;
const mockSearchTracks = lastFmService.searchTracks as jest.Mock;
const mockYtMusicSearch = ytMusicService.searchCanonical as jest.Mock;
const mockYtMusicDiscoverySearch = searchYtMusicDiscoveryCatalog as jest.Mock;
const mockGetSystemSettings = getSystemSettings as jest.Mock;

function getGetHandler(path: string) {
    const layer = (router as any).stack.find(
        (entry: any) => entry.route?.path === path && entry.route?.methods?.get,
    );
    if (!layer) {
        throw new Error(`Route not found: ${path}`);
    }
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

function createRes() {
    const res: any = {
        statusCode: 200,
        body: undefined as unknown,
        status: jest.fn(function (code: number) {
            res.statusCode = code;
            return res;
        }),
        json: jest.fn(function (payload: unknown) {
            res.body = payload;
            return res;
        }),
    };
    return res;
}

describe("search discover compatibility", () => {
    const discoverHandler = getGetHandler("/discover");

    beforeEach(() => {
        jest.clearAllMocks();
        mockRedisGet.mockResolvedValue(null);
        mockRedisSetEx.mockResolvedValue("OK");
        mockLastFmIsConfigured.mockResolvedValue(true);
        mockGetArtistCorrection.mockResolvedValue(null);
        mockSearchTracks.mockResolvedValue([]);
        mockYtMusicSearch.mockResolvedValue({
            query: "",
            filter: "songs",
            total: 0,
            results: [],
        });
        mockYtMusicDiscoverySearch.mockResolvedValue({
            tracks: [],
            albums: [],
            artists: [],
            failedFilters: [],
        });
        mockGetSystemSettings.mockResolvedValue({ ytMusicEnabled: true });
        mockArtistFindMany.mockResolvedValue([]);
    });

    it("filters artist discover results already in local library", async () => {
        mockSearchArtists.mockResolvedValue([
            {
                type: "music",
                id: "artist-radiohead",
                name: "Radiohead",
                mbid: "mbid-radiohead",
            },
            {
                type: "music",
                id: "artist-boc",
                name: "Boards of Canada",
                mbid: "mbid-boc",
            },
        ]);
        mockArtistFindMany.mockResolvedValue([{ name: "radiohead" }]);

        const req = {
            query: { q: "radiohead", type: "music", limit: "20" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await discoverHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                aliasInfo: null,
                results: [
                    expect.objectContaining({
                        name: "Boards of Canada",
                    }),
                ],
            }),
        );
        expect(mockArtistFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    OR: expect.arrayContaining([
                        {
                            name: {
                                equals: "Radiohead",
                                mode: "insensitive",
                            },
                        },
                        {
                            name: {
                                equals: "Boards of Canada",
                                mode: "insensitive",
                            },
                        },
                    ]),
                },
            }),
        );
    });

    it("treats unknown source configuration as partial and does not reuse a disabled-source cache", async () => {
        mockGetSystemSettings.mockRejectedValueOnce(
            new Error("settings unavailable"),
        );
        mockSearchArtists.mockResolvedValue([]);
        mockSearchTracks.mockResolvedValue([
            {
                type: "track",
                id: "metadata",
                name: "Heat Waves",
                artist: "Glass Animals",
            },
        ]);
        mockRedisGet.mockResolvedValueOnce(
            JSON.stringify({ results: [], aliasInfo: null }),
        );
        const first = createRes();
        await discoverHandler(
            { query: { q: "Glass Animals", type: "music" } } as any,
            first,
        );
        expect(first.body.partialFailure).toBe(true);
        expect(first.body.results).toHaveLength(1);
        expect(mockRedisGet).not.toHaveBeenCalled();
        expect(mockRedisSetEx).not.toHaveBeenCalled();
        mockRedisGet.mockReset().mockResolvedValue(null);
        const second = createRes();
        await discoverHandler(
            { query: { q: "Glass Animals", type: "music" } } as any,
            second,
        );
        expect(second.body.partialFailure).toBeUndefined();
        expect(mockYtMusicDiscoverySearch).toHaveBeenCalledTimes(1);
        expect(mockRedisSetEx).toHaveBeenCalledTimes(1);
    });

    it("skips library artist lookup when discover artist list is empty", async () => {
        mockSearchArtists.mockResolvedValue([]);
        mockSearchTracks.mockResolvedValue([
            {
                type: "track",
                id: "track-1",
                name: "Paranoid Android",
                artist: "Radiohead",
            },
        ]);

        const req = {
            query: { q: "radiohead", type: "music", limit: "20" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await discoverHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.results).toEqual([
            expect.objectContaining({
                type: "track",
                name: "Paranoid Android",
            }),
        ]);
        expect(mockArtistFindMany).not.toHaveBeenCalled();
    });

    it("uses one bounded catalog batch for each of two concurrent user searches", async () => {
        const releases: Array<() => void> = [];
        mockLastFmIsConfigured.mockResolvedValue(false);
        mockYtMusicDiscoverySearch.mockImplementation(
            () =>
                new Promise((resolve) => {
                    releases.push(() =>
                        resolve({
                            tracks: [],
                            albums: [],
                            artists: [],
                            failedFilters: [],
                        }),
                    );
                }),
        );

        const firstRes = createRes();
        const secondRes = createRes();
        const first = discoverHandler(
            {
                query: { q: "radiohead", type: "music", limit: "20" },
                user: { id: "user-1" },
            } as any,
            firstRes,
        );
        const second = discoverHandler(
            {
                query: { q: "massive attack", type: "music", limit: "20" },
                user: { id: "user-2" },
            } as any,
            secondRes,
        );

        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(mockYtMusicDiscoverySearch).toHaveBeenCalledTimes(2);
        expect(mockYtMusicDiscoverySearch).toHaveBeenNthCalledWith(
            1,
            ytMusicService,
            "__public__",
            "radiohead",
            20,
            expect.objectContaining({
                timeoutMs: 8_000,
                maxRetries: 0,
                signal: expect.any(Object),
            }),
        );
        expect(mockYtMusicDiscoverySearch).toHaveBeenNthCalledWith(
            2,
            ytMusicService,
            "__public__",
            "massive attack",
            20,
            expect.objectContaining({
                timeoutMs: 8_000,
                maxRetries: 0,
                signal: expect.any(Object),
            }),
        );
        expect(mockYtMusicSearch).not.toHaveBeenCalled();

        releases.forEach((release) => release());
        await Promise.all([first, second]);
        expect(firstRes.statusCode).toBe(200);
        expect(secondRes.statusCode).toBe(200);
    });

    it("keeps Last.fm and successful batch rows when one catalog category fails", async () => {
        mockSearchTracks.mockResolvedValueOnce([
            {
                type: "track",
                id: "lastfm-track",
                name: "Metadata result",
                artist: "Metadata artist",
            },
        ]);
        mockYtMusicDiscoverySearch.mockResolvedValueOnce({
            tracks: [
                {
                    source: "youtube",
                    provider: "ytmusic",
                    providerTrackId: "youtube001",
                    title: "Playable result",
                    artistName: "Provider artist",
                    albumTitle: null,
                    durationSec: 180,
                    thumbnailUrl: null,
                    raw: {},
                },
            ],
            albums: [],
            artists: [],
            failedFilters: ["albums"],
        });
        const res = createRes();

        await discoverHandler(
            {
                query: { q: "partial", type: "music", limit: "20" },
                user: { id: "user-1" },
            } as any,
            res,
        );

        expect(res.statusCode).toBe(200);
        expect(res.body.results).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ id: "lastfm-track" }),
                expect.objectContaining({ youtubeVideoId: "youtube001" }),
            ]),
        );
        expect(res.body.partialFailure).toBe(true);
        expect(mockRedisSetEx).not.toHaveBeenCalled();
    });

    it("marks metadata-only provider failure and recovers exact IDs on the next search", async () => {
        mockSearchArtists.mockResolvedValue([]);
        mockSearchTracks.mockResolvedValue([
            {
                type: "track",
                id: "metadata",
                name: "Heat Waves",
                artist: "Glass Animals",
            },
        ]);
        mockYtMusicDiscoverySearch.mockRejectedValueOnce(
            new Error("provider unavailable"),
        );
        const first = createRes();
        await discoverHandler(
            { query: { q: "Glass Animals", type: "music" } } as any,
            first,
        );
        expect(first.body.partialFailure).toBe(true);
        expect(first.body.results).toEqual([
            expect.objectContaining({ id: "metadata" }),
        ]);
        expect(first.body.results[0].youtubeVideoId).toBeUndefined();
        expect(mockRedisSetEx).not.toHaveBeenCalled();
        mockYtMusicDiscoverySearch.mockResolvedValueOnce({
            tracks: [
                {
                    source: "youtube",
                    provider: "ytmusic",
                    providerTrackId: "mRD0-GxqHVo",
                    title: "Heat Waves",
                    artistName: "Glass Animals",
                    albumTitle: null,
                    durationSec: 180,
                    thumbnailUrl: null,
                    raw: {},
                },
            ],
            albums: [],
            artists: [],
            failedFilters: [],
        });
        const second = createRes();
        await discoverHandler(
            { query: { q: "Glass Animals", type: "music" } } as any,
            second,
        );
        expect(second.body.partialFailure).toBeUndefined();
        expect(second.body.results).toEqual([
            expect.objectContaining({ youtubeVideoId: "mRD0-GxqHVo" }),
        ]);
        expect(mockRedisSetEx).toHaveBeenCalledTimes(1);
    });

    it("serves track view from the playable catalog without waiting for Last.fm metadata", async () => {
        mockYtMusicDiscoverySearch.mockResolvedValueOnce({
            tracks: [
                {
                    source: "youtube",
                    provider: "ytmusic",
                    providerTrackId: "zombie-video",
                    title: "Zombie",
                    artistName: "The Cranberries",
                    albumTitle: "No Need to Argue",
                    durationSec: 306,
                    thumbnailUrl: "https://img/zombie.jpg",
                    raw: {},
                },
            ],
            albums: [],
            artists: [],
            failedFilters: [],
        });
        const res = createRes();

        await discoverHandler(
            {
                query: {
                    q: "The Cranberries",
                    type: "music",
                    limit: "50",
                    scope: "tracks",
                },
                user: { id: "user-1" },
            } as any,
            res,
        );

        expect(res.statusCode).toBe(200);
        expect(res.body.results).toEqual([
            expect.objectContaining({
                youtubeVideoId: "zombie-video",
                name: "Zombie",
            }),
        ]);
        expect(mockGetArtistCorrection).not.toHaveBeenCalled();
        expect(mockSearchArtists).not.toHaveBeenCalled();
        expect(mockSearchTracks).not.toHaveBeenCalled();
        expect(mockYtMusicDiscoverySearch).toHaveBeenCalledWith(
            ytMusicService,
            "__public__",
            "The Cranberries",
            50,
            expect.objectContaining({
                timeoutMs: 8_000,
                maxRetries: 0,
                signal: expect.any(Object),
            }),
            ["songs"],
        );
    });
});
