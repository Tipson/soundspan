import axios from "axios";
import { musicBrainzService } from "../musicbrainz";
import { logger } from "../../utils/logger";
import { redisClient } from "../../utils/redis";
import { rateLimiter } from "../rateLimiter";
import { runMusicBrainzRequest } from "../musicbrainzRequestGate";

jest.mock("../musicbrainzRequestGate", () => ({
    runMusicBrainzRequest: jest.fn(async (request: () => Promise<unknown>) =>
        request(),
    ),
}));

jest.mock("axios");

jest.mock("../../utils/redis", () => ({
    redisClient: {
        get: jest.fn(),
        setEx: jest.fn(),
        del: jest.fn(),
        keys: jest.fn(),
        ttl: jest.fn().mockResolvedValue(3600),
    },
}));

jest.mock("../rateLimiter", () => ({
    rateLimiter: {
        execute: jest.fn(
            async (_bucket: string, requestFn: () => Promise<unknown>) =>
                requestFn(),
        ),
    },
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

const mockAxiosCreate = axios.create as jest.Mock;
const mockRedisGet = redisClient.get as jest.Mock;
const mockRedisSetEx = redisClient.setEx as jest.Mock;
const mockRedisDel = redisClient.del as jest.Mock;
const mockRedisKeys = redisClient.keys as jest.Mock;
const mockRateLimiterExecute = rateLimiter.execute as jest.Mock;
const mockLoggerWarn = logger.warn as jest.Mock;
const mockLoggerError = logger.error as jest.Mock;
const VALID_ARTIST_MBID = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";
const VALID_RELEASE_GROUP_MBID = "6b9a9e04-abd7-4666-86ba-bb220ef4c3b2";
const VALID_RELEASE_MBID = "189002e7-3285-4e2e-92a3-7f6c30d407a2";
const VALID_RECORDING_MBID = "b9991644-7275-44db-bc43-fff6c6b4ce69";

describe("musicBrainzService", () => {
    let mockHttpGet: jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();

        mockHttpGet = jest.fn(() => {
            throw new Error("Unexpected HTTP call");
        });

        mockAxiosCreate.mockReturnValue({ get: mockHttpGet });
        (musicBrainzService as any).client = { get: mockHttpGet };

        mockRedisGet.mockResolvedValue(null);
        mockRedisSetEx.mockResolvedValue("OK");
        mockRedisDel.mockResolvedValue(1);
        mockRedisKeys.mockResolvedValue([]);
        mockRateLimiterExecute.mockImplementation(
            async (_bucket: string, requestFn: () => Promise<unknown>) =>
                requestFn(),
        );
    });

    it("keeps identity-search misses short and propagates outages without negative poisoning", async () => {
        mockHttpGet.mockResolvedValueOnce({ data: { "release-groups": [] } });
        await expect(
            musicBrainzService.searchReleaseGroupsForAlbumIdentity(
                "Album",
                "Artist",
            ),
        ).resolves.toEqual([]);
        expect(mockRedisSetEx).toHaveBeenLastCalledWith(
            expect.stringContaining("mb:album-identity:v1:"),
            3600,
            "[]",
        );
        mockRedisSetEx.mockClear();
        mockHttpGet.mockRejectedValueOnce({ response: { status: 503 } });
        await expect(
            musicBrainzService.searchReleaseGroupsForAlbumIdentity(
                "Other",
                "Artist",
            ),
        ).rejects.toEqual({ response: { status: 503 } });
        expect(mockRedisSetEx).not.toHaveBeenCalled();
        expect(mockRateLimiterExecute).toHaveBeenLastCalledWith(
            "musicbrainz",
            expect.any(Function),
            { priority: -1, skipRetry: true },
        );
    });

    it("rejects malformed identity search responses and oversized request inputs", async () => {
        mockHttpGet.mockResolvedValueOnce({ data: {} });
        await expect(
            musicBrainzService.searchReleaseGroupsForAlbumIdentity(
                "Album",
                "Artist",
            ),
        ).rejects.toThrow("Invalid MusicBrainz");
        expect(mockRedisSetEx).not.toHaveBeenCalled();
        await expect(
            musicBrainzService.searchReleaseGroupsForAlbumIdentity(
                "x".repeat(501),
                "Artist",
            ),
        ).rejects.toThrow();
    });
    it("does not cache malformed artist credits as a canonical identity candidate", async () => {
        mockHttpGet.mockResolvedValueOnce({
            data: {
                "release-groups": [
                    {
                        id: VALID_RELEASE_GROUP_MBID,
                        title: "Album",
                        "primary-type": "Album",
                        "artist-credit": [{ artist: { name: 42 } }],
                    },
                ],
            },
        });
        await expect(
            musicBrainzService.searchReleaseGroupsForAlbumIdentity(
                "Album",
                "Artist",
            ),
        ).rejects.toThrow("Invalid MusicBrainz");
        expect(mockRedisSetEx).not.toHaveBeenCalled();
    });

    it.each([
        "not-a-number",
        "",
        " ",
        "Infinity",
        "NaN",
        null,
        false,
        {},
        Number.NaN,
        Infinity,
        -1,
        101,
    ])(
        "rejects malformed identity confidence %j before cache",
        async (score) => {
            mockHttpGet.mockResolvedValueOnce({
                data: {
                    "release-groups": [
                        {
                            id: VALID_RELEASE_GROUP_MBID,
                            title: "Album",
                            "primary-type": "Album",
                            "artist-credit": [
                                {
                                    artist: {
                                        id: VALID_ARTIST_MBID,
                                        name: "Artist",
                                    },
                                },
                            ],
                            score,
                        },
                    ],
                },
            });
            await expect(
                musicBrainzService.searchReleaseGroupsForAlbumIdentity(
                    "Album",
                    "Artist",
                ),
            ).rejects.toThrow("Invalid MusicBrainz");
            expect(mockRedisSetEx).not.toHaveBeenCalled();
        },
    );

    it.each([undefined, 0, 100, 90.5, "0", "100", "90.5"])(
        "accepts supported finite identity confidence %j",
        async (score) => {
            const groups = [
                {
                    id: VALID_RELEASE_GROUP_MBID,
                    title: "Album",
                    "primary-type": "Album",
                    "artist-credit": [
                        { artist: { id: VALID_ARTIST_MBID, name: "Artist" } },
                    ],
                    score,
                },
            ];
            mockHttpGet.mockResolvedValueOnce({
                data: { "release-groups": groups },
            });
            await expect(
                musicBrainzService.searchReleaseGroupsForAlbumIdentity(
                    "Album",
                    "Artist",
                ),
            ).resolves.toEqual(groups);
        },
    );

    it("invalidates a legacy malformed confidence cache instead of trusting it as a miss", async () => {
        mockRedisGet.mockResolvedValueOnce(
            JSON.stringify([
                {
                    id: VALID_RELEASE_GROUP_MBID,
                    title: "Album",
                    "primary-type": "Album",
                    "artist-credit": [
                        { artist: { id: VALID_ARTIST_MBID, name: "Artist" } },
                    ],
                    score: "not-a-number",
                },
            ]),
        );
        mockHttpGet.mockRejectedValueOnce(
            new Error("fixture provider unavailable"),
        );
        await expect(
            musicBrainzService.searchReleaseGroupsForAlbumIdentity(
                "Album",
                "Artist",
            ),
        ).rejects.toThrow("fixture provider unavailable");
        expect(mockHttpGet).toHaveBeenCalledTimes(1);
        expect(mockRedisSetEx).not.toHaveBeenCalled();
    });

    it("paces every HTTP attempt including fallback searches within one cache lookup", async () => {
        mockHttpGet.mockResolvedValue({ data: { recordings: [] } });
        await musicBrainzService.searchRecording(
            "Missing. Song",
            "Test Artist",
        );
        expect(mockHttpGet.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(runMusicBrainzRequest).toHaveBeenCalledTimes(
            mockHttpGet.mock.calls.length,
        );
    });

    it("does not cache provider failures as an hour-long negative album or recording match", async () => {
        mockHttpGet.mockRejectedValue({
            response: { status: 503 },
            message: "unavailable",
        });
        await expect(
            musicBrainzService.searchAlbum("Missing Album", "Test Artist"),
        ).resolves.toBeNull();
        await expect(
            musicBrainzService.searchRecording("Missing Song", "Test Artist"),
        ).resolves.toBeNull();
        expect(mockRedisSetEx.mock.calls).toEqual([
            ["mb:search:album:Test Artist:Missing Album", 120, "null"],
            ["mb:search:recording:Test Artist:Missing Song", 120, "null"],
        ]);
    });

    it("returns cached artist search results without touching HTTP/rate limiter", async () => {
        const cached = [{ id: "artist-1", name: "Cached Artist" }];
        mockRedisGet.mockResolvedValueOnce(JSON.stringify(cached));

        const result = await musicBrainzService.searchArtist(
            "Cached Artist",
            3,
        );

        expect(result).toEqual(cached);
        expect(mockRateLimiterExecute).not.toHaveBeenCalled();
        expect(mockHttpGet).not.toHaveBeenCalled();
    });

    it("executes uncached artist search and stores it in Redis", async () => {
        const artists = [{ id: "artist-2", name: "Radiohead" }];
        mockHttpGet.mockResolvedValueOnce({ data: { artists } });

        const result = await musicBrainzService.searchArtist("Radiohead", 5);

        expect(result).toEqual(artists);
        expect(mockRateLimiterExecute).toHaveBeenCalledWith(
            "musicbrainz",
            expect.any(Function),
        );
        expect(mockHttpGet).toHaveBeenCalledWith("/artist", {
            params: {
                query: "Radiohead",
                limit: 5,
                fmt: "json",
            },
        });
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "mb:search:artist:Radiohead:5",
            2592000,
            JSON.stringify(artists),
        );
    });

    it("resolves strict recording metadata and enriches it with one ISRC", async () => {
        mockHttpGet
            .mockResolvedValueOnce({
                data: {
                    count: 1,
                    recordings: [
                        {
                            id: VALID_RECORDING_MBID,
                            score: 100,
                            title: "Poker Face",
                            length: 214_000,
                            "artist-credit": [
                                { artist: { name: "Lady Gaga" } },
                            ],
                        },
                    ],
                },
            })
            .mockResolvedValueOnce({
                data: {
                    id: VALID_RECORDING_MBID,
                    isrcs: ["USUM70824408"],
                },
            });

        const result =
            await musicBrainzService.lookupRecordingIdentityByMetadata({
                title: "Poker Face (Official Music Video)",
                artist: "Lady Gaga",
                duration: 214,
            });

        expect(result).toEqual({
            recordingMbid: VALID_RECORDING_MBID,
            isrc: "USUM70824408",
            confidence: 0.96,
        });
        expect(mockHttpGet).toHaveBeenNthCalledWith(1, "/recording", {
            params: expect.objectContaining({
                query: 'recording:"Poker Face" AND artist:"Lady Gaga"',
                limit: 10,
                fmt: "json",
            }),
        });
        expect(mockHttpGet).toHaveBeenNthCalledWith(
            2,
            `/recording/${VALID_RECORDING_MBID}`,
            { params: { inc: "isrcs", fmt: "json" } },
        );
        expect(mockRateLimiterExecute).toHaveBeenCalledTimes(2);
    });

    it("defers failed background identity lookups instead of retrying ahead of interactive requests", async () => {
        mockHttpGet.mockRejectedValueOnce(new Error("upstream unavailable"));
        const result =
            await musicBrainzService.lookupRecordingIdentityByMetadata({
                artist: "Artist",
                title: "Optional",
                duration: 180,
            });
        expect(result).toBeNull();
        expect(mockRateLimiterExecute).toHaveBeenCalledWith(
            "musicbrainz",
            expect.any(Function),
            { priority: -1, skipRetry: true },
        );
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            'mb:identity:v2:["Artist","Optional",180]',
            120,
            "null",
        );
    });

    it("keeps free-text searches in Axios query params instead of the request path", async () => {
        const query = "../artist?fmt=xml & alias";
        mockHttpGet.mockResolvedValueOnce({ data: { artists: [] } });

        await musicBrainzService.searchArtist(query, 5);

        expect(mockHttpGet).toHaveBeenCalledWith("/artist", {
            params: {
                query,
                limit: 5,
                fmt: "json",
            },
        });
    });

    it("returns fallback [] on non-404 artist lookup failures and short-caches fallback", async () => {
        mockRateLimiterExecute.mockRejectedValueOnce(
            new Error("upstream timeout"),
        );

        const result = await musicBrainzService.searchArtist(
            "Broken Artist",
            8,
        );

        expect(result).toEqual([]);
        expect(mockLoggerWarn).toHaveBeenCalledWith(
            '[MusicBrainz] Request failed for key "mb:search:artist:Broken Artist:8": upstream timeout',
        );
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "mb:search:artist:Broken Artist:8",
            120,
            JSON.stringify([]),
        );
    });

    it("rethrows 404 artist lookup failures instead of using fallback", async () => {
        const notFoundError = Object.assign(new Error("not found"), {
            response: { status: 404 },
        });
        mockRateLimiterExecute.mockRejectedValueOnce(notFoundError);

        await expect(
            musicBrainzService.searchArtist("Missing Artist", 5),
        ).rejects.toBe(notFoundError);
        expect(mockLoggerWarn).toHaveBeenCalledWith(
            '[MusicBrainz] Request failed for key "mb:search:artist:Missing Artist:5": not found',
        );
        expect(mockRedisSetEx).not.toHaveBeenCalled();
    });

    it("continues when Redis get fails and still serves fresh data", async () => {
        mockRedisGet.mockRejectedValueOnce(new Error("redis read failed"));
        mockHttpGet.mockResolvedValueOnce({
            data: { artists: [{ id: "artist-3", name: "Fresh Artist" }] },
        });

        const result = await musicBrainzService.searchArtist("Fresh Artist");

        expect(result).toEqual([{ id: "artist-3", name: "Fresh Artist" }]);
        expect(mockLoggerWarn).toHaveBeenCalledWith(
            "Redis get error:",
            expect.any(Error),
        );
    });

    it("trims/escapes release-group search inputs and caches results", async () => {
        const releaseGroups = [{ id: "rg-1", title: "Album Name" }];
        mockHttpGet.mockResolvedValueOnce({
            data: { "release-groups": releaseGroups },
        });

        const result = await musicBrainzService.searchReleaseGroups(
            "  A+B  ",
            "  AC/DC  ",
            5,
        );

        expect(result).toEqual(releaseGroups);
        expect(mockHttpGet).toHaveBeenCalledWith("/release-group", {
            params: {
                query: 'releasegroup:"A\\+B" AND artist:"AC\\/DC"',
                limit: 5,
                fmt: "json",
            },
        });
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "mb:search:release-group:A+B:AC/DC:5",
            2592000,
            JSON.stringify(releaseGroups),
        );
    });

    it("caches successful null responses with 1-hour TTL", async () => {
        mockHttpGet.mockResolvedValueOnce({ data: null });

        const result = await musicBrainzService.getArtist(VALID_ARTIST_MBID);

        expect(result).toBeNull();
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            `mb:artist:${VALID_ARTIST_MBID}:url-rels,tags`,
            3600,
            "null",
        );
    });

    it("returns fallback null for non-404 getArtist errors and short-caches fallback", async () => {
        mockRateLimiterExecute.mockRejectedValueOnce(new Error("network down"));

        const result = await musicBrainzService.getArtist(VALID_ARTIST_MBID);

        expect(result).toBeNull();
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            `mb:artist:${VALID_ARTIST_MBID}:url-rels,tags`,
            120,
            "null",
        );
    });

    it("rethrows 404 getArtist errors even when fallback null exists", async () => {
        const notFoundError = Object.assign(new Error("not found"), {
            response: { status: 404 },
        });
        mockRateLimiterExecute.mockRejectedValueOnce(notFoundError);

        await expect(
            musicBrainzService.getArtist(VALID_ARTIST_MBID),
        ).rejects.toBe(notFoundError);
        expect(mockRedisSetEx).not.toHaveBeenCalled();
    });

    it("returns fallback [] when Redis fallback cache write fails", async () => {
        const upstreamError = new Error("upstream timeout");
        const fallbackWriteError = new Error("redis set failure");

        mockRateLimiterExecute.mockRejectedValueOnce(upstreamError);
        mockRedisSetEx.mockRejectedValueOnce(fallbackWriteError);

        const result = await musicBrainzService.searchArtist(
            "Erroring Artist",
            4,
        );

        expect(result).toEqual([]);
        expect(mockLoggerWarn).toHaveBeenCalledWith(
            '[MusicBrainz] Request failed for key "mb:search:artist:Erroring Artist:4": upstream timeout',
        );
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "mb:search:artist:Erroring Artist:4",
            120,
            JSON.stringify([]),
        );
        expect(mockLoggerWarn).toHaveBeenCalledWith(
            "Redis set fallback error:",
            expect.any(Error),
        );
    });

    it("defers an album lookup after admission failure with only a short negative cache", async () => {
        const upstreamError = new Error("search request failed");
        mockRateLimiterExecute.mockRejectedValueOnce(upstreamError);

        await expect(
            musicBrainzService.searchAlbum("Uncached Album", "Some Artist"),
        ).resolves.toBeNull();
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "mb:search:album:Some Artist:Uncached Album",
            120,
            "null",
        );
    });

    it("maps release-group/release wrapper methods to expected API params", async () => {
        mockHttpGet
            .mockResolvedValueOnce({
                data: { "release-groups": [{ id: "rg-a" }] },
            })
            .mockResolvedValueOnce({ data: { id: "rg-detail" } })
            .mockResolvedValueOnce({ data: { id: "rg-details" } })
            .mockResolvedValueOnce({ data: { id: "release-detail" } });

        const groups = await musicBrainzService.getReleaseGroups(
            VALID_ARTIST_MBID,
            ["album", "single"],
            25,
        );
        const group = await musicBrainzService.getReleaseGroup(
            VALID_RELEASE_GROUP_MBID,
        );
        const details = await musicBrainzService.getReleaseGroupDetails(
            VALID_RELEASE_GROUP_MBID,
        );
        const release = await musicBrainzService.getRelease(VALID_RELEASE_MBID);

        expect(groups).toEqual([{ id: "rg-a" }]);
        expect(group).toEqual({ id: "rg-detail" });
        expect(details).toEqual({ id: "rg-details" });
        expect(release).toEqual({ id: "release-detail" });
        expect(mockHttpGet).toHaveBeenNthCalledWith(1, "/release-group", {
            params: {
                artist: VALID_ARTIST_MBID,
                type: "album|single",
                limit: 25,
                fmt: "json",
            },
        });
        expect(mockHttpGet).toHaveBeenNthCalledWith(
            2,
            `/release-group/${VALID_RELEASE_GROUP_MBID}`,
            {
                params: {
                    inc: "artist-credits+releases",
                    fmt: "json",
                },
            },
        );
        expect(mockHttpGet).toHaveBeenNthCalledWith(
            3,
            `/release-group/${VALID_RELEASE_GROUP_MBID}`,
            {
                params: {
                    inc: "artist-credits+releases+labels",
                    fmt: "json",
                },
            },
        );
        expect(mockHttpGet).toHaveBeenNthCalledWith(
            4,
            `/release/${VALID_RELEASE_MBID}`,
            {
                params: {
                    inc: "recordings+artist-credits+labels",
                    fmt: "json",
                },
            },
        );
    });

    it("browses official release groups with artist credits under a versioned cache key", async () => {
        const releaseGroups = [
            {
                id: "rg-credits",
                title: "Credited Album",
                "artist-credit": [
                    { artist: { id: VALID_ARTIST_MBID, name: "Artist" } },
                ],
            },
        ];
        mockHttpGet.mockResolvedValueOnce({
            data: { "release-groups": releaseGroups },
        });

        const result = await musicBrainzService.getReleaseGroupsWithCredits(
            VALID_ARTIST_MBID,
            ["album", "ep"],
            25,
        );

        expect(result).toEqual(releaseGroups);
        expect(mockRedisGet).toHaveBeenCalledWith(
            `mb:rg:credits2:${VALID_ARTIST_MBID}:album,ep:25`,
        );
        expect(mockHttpGet).toHaveBeenCalledWith("/release-group", {
            params: {
                artist: VALID_ARTIST_MBID,
                type: "album|ep",
                limit: 25,
                inc: "artist-credits",
                "release-group-status": "website-default",
                fmt: "json",
            },
        });
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            `mb:rg:credits2:${VALID_ARTIST_MBID}:album,ep:25`,
            2592000,
            JSON.stringify(releaseGroups),
        );
    });

    it("propagates release-group browse failures without caching an empty discography", async () => {
        const error = new Error("MusicBrainz unavailable");
        mockRateLimiterExecute.mockRejectedValueOnce(error);

        await expect(
            musicBrainzService.getReleaseGroupsWithCredits(
                VALID_ARTIST_MBID,
                ["album", "ep"],
                100,
            ),
        ).rejects.toBe(error);

        expect(mockRedisSetEx).not.toHaveBeenCalled();
    });

    it("rejects a non-array release-groups payload", async () => {
        mockHttpGet.mockResolvedValueOnce({
            data: { "release-groups": { id: "not-an-array" } },
        });

        await expect(
            musicBrainzService.getReleaseGroupsWithCredits(VALID_ARTIST_MBID),
        ).rejects.toThrow("Invalid MusicBrainz release-groups response");

        expect(mockRedisSetEx).not.toHaveBeenCalled();
    });

    it("drops release-group entries missing string ids or titles", async () => {
        const validReleaseGroup = {
            id: "rg-valid",
            title: "Valid Album",
            "primary-type": "Album",
        };
        mockHttpGet.mockResolvedValueOnce({
            data: {
                "release-groups": [
                    validReleaseGroup,
                    { title: "Missing ID" },
                    { id: "rg-missing-title" },
                ],
            },
        });

        const result =
            await musicBrainzService.getReleaseGroupsWithCredits(
                VALID_ARTIST_MBID,
            );

        expect(result).toEqual([validReleaseGroup]);
        expect(mockLoggerWarn).toHaveBeenCalledWith(
            "MusicBrainz release-group response dropped malformed entries",
            { droppedCount: 2 },
        );
    });

    it.each([
        ["artist", () => musicBrainzService.getArtist("../artist")],
        [
            "artist browse",
            () => musicBrainzService.getReleaseGroups("artist?limit=100"),
        ],
        [
            "artist browse with credits",
            () =>
                musicBrainzService.getReleaseGroupsWithCredits(
                    "artist?limit=100",
                ),
        ],
        [
            "release group",
            () => musicBrainzService.getReleaseGroup("group?fmt=json"),
        ],
        [
            "release group details",
            () => musicBrainzService.getReleaseGroupDetails("../group"),
        ],
        ["release", () => musicBrainzService.getRelease("../release")],
        [
            "album tracks",
            () => musicBrainzService.getAlbumTracks("group?inc=releases"),
        ],
    ])(
        "rejects a malformed %s MBID before outbound work",
        async (_name, run) => {
            await expect(run()).rejects.toThrow(/Invalid .* MBID/);
            expect(mockRateLimiterExecute).not.toHaveBeenCalled();
            expect(mockHttpGet).not.toHaveBeenCalled();
        },
    );

    it("allows a valid UUID MBID through to the fixed MusicBrainz origin", async () => {
        mockHttpGet.mockResolvedValueOnce({ data: { id: VALID_ARTIST_MBID } });

        await expect(
            musicBrainzService.getArtist(VALID_ARTIST_MBID),
        ).resolves.toEqual({ id: VALID_ARTIST_MBID });
        expect(mockHttpGet).toHaveBeenCalledWith(
            `/artist/${VALID_ARTIST_MBID}`,
            expect.any(Object),
        );
    });

    it("returns first-hit result from searchAlbum strategy 1", async () => {
        mockHttpGet.mockResolvedValueOnce({
            data: {
                "release-groups": [{ id: "rg-first", title: "Kid A" }],
            },
        });

        const result = await musicBrainzService.searchAlbum(
            "Kid A",
            "Radiohead",
        );

        expect(result).toEqual({ id: "rg-first", title: "Kid A" });
        expect(mockHttpGet).toHaveBeenCalledTimes(1);
        expect(mockHttpGet).toHaveBeenCalledWith("/release-group", {
            params: {
                query: 'releasegroup:"Kid A" AND artist:"Radiohead"',
                limit: 5,
                fmt: "json",
            },
        });
    });

    it("falls through searchAlbum strategy 1 error and succeeds with normalized strategy 2", async () => {
        mockHttpGet
            .mockRejectedValueOnce(new Error("strategy-1 failed"))
            .mockResolvedValueOnce({
                data: {
                    "release-groups": [{ id: "rg-norm", title: "Album" }],
                },
            });

        const result = await musicBrainzService.searchAlbum(
            "Album - 2011 Remaster",
            "The Artist",
        );

        expect(result).toEqual({ id: "rg-norm", title: "Album" });
        expect(mockHttpGet).toHaveBeenNthCalledWith(1, "/release-group", {
            params: {
                query: 'releasegroup:"Album \\- 2011 Remaster" AND artist:"The Artist"',
                limit: 5,
                fmt: "json",
            },
        });
        expect(mockHttpGet).toHaveBeenNthCalledWith(2, "/release-group", {
            params: {
                query: 'releasegroup:"Album" AND artist:"The Artist"',
                limit: 5,
                fmt: "json",
            },
        });
    });

    it("returns null from searchAlbum when all strategies miss and caches null with short TTL", async () => {
        mockHttpGet
            .mockResolvedValueOnce({ data: { "release-groups": [] } })
            .mockResolvedValueOnce({ data: { "release-groups": [] } })
            .mockResolvedValueOnce({
                data: {
                    "release-groups": [
                        {
                            id: "rg-nope",
                            title: "Wrong Album",
                            "artist-credit": [{ name: "Unrelated Artist" }],
                        },
                    ],
                },
            });

        const result = await musicBrainzService.searchAlbum(
            "Album - 2011 Remaster",
            "Some Artist",
        );

        expect(result).toBeNull();
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "mb:search:album:Some Artist:Album - 2011 Remaster",
            3600,
            "null",
        );
    });

    it("returns best studio-album match from searchRecording", async () => {
        mockHttpGet.mockResolvedValueOnce({
            data: {
                recordings: [
                    {
                        id: "track-1",
                        title: "Song A",
                        "artist-credit": [
                            {
                                name: "Artist One",
                                artist: { id: "artist-1", name: "Artist One" },
                            },
                        ],
                        releases: [
                            {
                                status: "Official",
                                "release-group": {
                                    id: "rg-live",
                                    title: "Live at 2018",
                                    "primary-type": "Album",
                                    "secondary-types": ["Live"],
                                },
                            },
                            {
                                status: "Official",
                                "release-group": {
                                    id: "rg-main",
                                    title: "Main Album",
                                    "primary-type": "Album",
                                    "secondary-types": [],
                                },
                            },
                        ],
                    },
                ],
            },
        });

        const result = await musicBrainzService.searchRecording(
            "Song A",
            "Artist One",
        );

        expect(result).toEqual({
            albumName: "Main Album",
            albumMbid: "rg-main",
            artistMbid: "artist-1",
            trackMbid: "track-1",
        });
    });

    it("uses fuzzy recording search when all initial results are filtered out", async () => {
        mockHttpGet
            .mockResolvedValueOnce({
                data: {
                    recordings: [
                        {
                            id: "live-1",
                            disambiguation: "live, 2001-01-01",
                        },
                    ],
                },
            })
            .mockResolvedValueOnce({
                data: {
                    recordings: [
                        {
                            id: "track-fuzzy",
                            "artist-credit": [
                                {
                                    name: "Alpha",
                                    artist: {
                                        id: "artist-2",
                                        name: "Alpha Beta",
                                    },
                                },
                            ],
                            releases: [
                                {
                                    status: "Official",
                                    "release-group": {
                                        id: "rg-fuzzy",
                                        title: "Fuzzy Album",
                                        "primary-type": "Album",
                                        "secondary-types": [],
                                    },
                                },
                            ],
                        },
                    ],
                },
            });

        const result = await musicBrainzService.searchRecording(
            "Rare Song",
            "Alpha Beta",
        );

        expect(result).toEqual({
            albumName: "Fuzzy Album",
            albumMbid: "rg-fuzzy",
            artistMbid: "artist-2",
            trackMbid: "track-fuzzy",
        });
        expect(mockHttpGet).toHaveBeenCalledTimes(2);
    });

    it("uses punctuation-stripped fallback for recordings like title??", async () => {
        mockHttpGet
            .mockResolvedValueOnce({ data: { recordings: [] } })
            .mockResolvedValueOnce({
                data: {
                    recordings: [
                        {
                            id: "track-no-match",
                            "artist-credit": [{ name: "Not The Artist" }],
                            releases: [],
                        },
                    ],
                },
            })
            .mockResolvedValueOnce({
                data: {
                    recordings: [
                        {
                            id: "track-strip",
                            "artist-credit": [
                                {
                                    name: "The Flaming Lips",
                                    artist: {
                                        id: "artist-strip",
                                        name: "The Flaming Lips",
                                    },
                                },
                            ],
                            releases: [
                                {
                                    status: "Official",
                                    "release-group": {
                                        id: "rg-strip",
                                        title: "Yoshimi Battles the Pink Robots",
                                        "primary-type": "Album",
                                        "secondary-types": [],
                                    },
                                },
                            ],
                        },
                    ],
                },
            });

        const result = await musicBrainzService.searchRecording(
            "Do You Realize??",
            "The Flaming Lips",
        );

        expect(result).toEqual({
            albumName: "Yoshimi Battles the Pink Robots",
            albumMbid: "rg-strip",
            artistMbid: "artist-strip",
            trackMbid: "track-strip",
        });
        expect(mockHttpGet).toHaveBeenNthCalledWith(3, "/recording", {
            params: {
                query: "Do You Realize AND artist:The Flaming Lips",
                limit: 10,
                fmt: "json",
                inc: "releases+release-groups+artists",
            },
        });
    });

    it("falls back to singles/EPs when no album passes strict scoring", async () => {
        mockHttpGet.mockResolvedValueOnce({
            data: {
                recordings: [
                    {
                        id: "track-single",
                        "artist-credit": [
                            {
                                name: "Solo Artist",
                                artist: { id: "solo-1", name: "Solo Artist" },
                            },
                        ],
                        releases: [
                            {
                                status: "Official",
                                "release-group": {
                                    id: "rg-single",
                                    title: "Single Release",
                                    "primary-type": "Single",
                                    "secondary-types": [],
                                },
                            },
                        ],
                    },
                ],
            },
        });

        const result = await musicBrainzService.searchRecording(
            "Single Song",
            "Solo Artist",
        );

        expect(result).toEqual({
            albumName: "Single Release",
            albumMbid: "rg-single",
            artistMbid: "solo-1",
            trackMbid: "track-single",
        });
    });

    it("returns null when recording search throws, without throwing to callers", async () => {
        mockHttpGet.mockRejectedValueOnce(new Error("recording lookup failed"));

        const result = await musicBrainzService.searchRecording(
            "Broken Song",
            "Broken Artist",
        );

        expect(result).toBeNull();
        expect(mockLoggerError).toHaveBeenCalledWith(
            "MusicBrainz recording search error:",
            "recording lookup failed",
        );
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "mb:search:recording:Broken Artist:Broken Song",
            120,
            "null",
        );
    });

    it("extractPrimaryArtist handles missing, name, and nested artist name paths", () => {
        expect(musicBrainzService.extractPrimaryArtist([])).toBe(
            "Unknown Artist",
        );
        expect(
            musicBrainzService.extractPrimaryArtist([{ name: "Top Name" }]),
        ).toBe("Top Name");
        expect(
            musicBrainzService.extractPrimaryArtist([
                { artist: { name: "Nested Name" } },
            ]),
        ).toBe("Nested Name");
    });

    it("returns null from extractAlbumFromRecording when the highest scoring release has no release-group id", () => {
        const service = musicBrainzService as any;

        const result = service.extractAlbumFromRecording({
            id: "track-missing-id",
            "artist-credit": [
                { artist: { id: "artist-1", name: "Artist Name" } },
            ],
            releases: [
                {
                    status: "Official",
                    "release-group": {
                        title: "Missing MBID Album",
                        "primary-type": "Album",
                        "secondary-types": [],
                    },
                },
            ],
        });

        expect(result).toBeNull();
    });

    it("returns null from extractAlbumFromRecording when release primary type is unknown", () => {
        const service = musicBrainzService as any;

        const result = service.extractAlbumFromRecording({
            id: "track-unknown-primary",
            "artist-credit": [
                { artist: { id: "artist-1", name: "Artist Name" } },
            ],
            releases: [
                {
                    status: "Official",
                    "release-group": {
                        id: "rg-unknown",
                        title: "Unknown Primary Type",
                        "primary-type": "Broadcast",
                        "secondary-types": [],
                    },
                },
            ],
        });

        expect(result).toBeNull();
    });

    it("returns null from extractAlbumFromRecording when secondary-type penalties drop score below threshold", () => {
        const service = musicBrainzService as any;

        const result = service.extractAlbumFromRecording({
            id: "track-secondary-penalty",
            "artist-credit": [
                { artist: { id: "artist-2", name: "Artist Name" } },
            ],
            releases: [
                {
                    status: "Official",
                    "release-group": {
                        id: "rg-live",
                        title: "Live Sessions",
                        "primary-type": "Album",
                        "secondary-types": ["Live"],
                    },
                },
            ],
        });

        expect(result).toBeNull();
    });

    it("returns null from extractAlbumFromRecording when title penalties dominate album scoring", () => {
        const service = musicBrainzService as any;

        const result = service.extractAlbumFromRecording({
            id: "track-title-penalty",
            "artist-credit": [
                { artist: { id: "artist-3", name: "Artist Name" } },
            ],
            releases: [
                {
                    status: "Official",
                    "release-group": {
                        id: "rg-best-of",
                        title: "Greatest Hits",
                        "primary-type": "Album",
                        "secondary-types": [],
                    },
                },
            ],
        });

        expect(result).toBeNull();
    });

    it("requires strict album threshold and allows singles only when allowSingles is true", () => {
        const service = musicBrainzService as any;

        const recording = {
            id: "track-single",
            "artist-credit": [
                { artist: { id: "artist-2", name: "Artist Name" } },
            ],
            releases: [
                {
                    status: "Official",
                    "release-group": {
                        id: "rg-single",
                        title: "Single Hit",
                        "primary-type": "Single",
                        "secondary-types": [],
                    },
                },
            ],
        };

        expect(service.extractAlbumFromRecording(recording)).toBeNull();
        expect(service.extractAlbumFromRecording(recording, true)).toEqual({
            albumName: "Single Hit",
            albumMbid: "rg-single",
            artistMbid: "artist-2",
            trackMbid: "track-single",
        });
    });

    it("returns null from searchRecording when best-scoring candidate has no release-group MBID and no candidate passes thresholds", async () => {
        mockHttpGet.mockResolvedValueOnce({
            data: {
                recordings: [
                    {
                        id: "track-missing-id",
                        "artist-credit": [
                            {
                                artist: {
                                    id: "artist-4",
                                    name: "Artist Name",
                                },
                            },
                        ],
                        releases: [
                            {
                                status: "Official",
                                "release-group": {
                                    title: "Official Album Without MBID",
                                    "primary-type": "Album",
                                    "secondary-types": [],
                                },
                            },
                            {
                                status: "Official",
                                "release-group": {
                                    id: "rg-weak",
                                    title: "Unknown Release Type",
                                    "primary-type": "Broadcast",
                                    "secondary-types": ["Compilation"],
                                },
                            },
                        ],
                    },
                ],
            },
        });

        const result = await musicBrainzService.searchRecording(
            "Some Track",
            "Artist Name",
        );

        expect(result).toBeNull();
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "mb:search:recording:Artist Name:Some Track",
            3600,
            "null",
        );
    });

    it("clears single recording cache entries and handles Redis failures", async () => {
        const success = await musicBrainzService.clearRecordingCache(
            "Track",
            "Artist",
        );
        expect(success).toBe(true);
        expect(mockRedisDel).toHaveBeenCalledWith(
            "mb:search:recording:Artist:Track",
        );

        mockRedisDel.mockRejectedValueOnce(new Error("redis del failed"));
        const failed = await musicBrainzService.clearRecordingCache(
            "Track 2",
            "Artist 2",
        );
        expect(failed).toBe(false);
        expect(mockLoggerWarn).toHaveBeenCalledWith(
            "Redis del error:",
            expect.any(Error),
        );
    });

    it("clears stale null recording caches and counts removed keys", async () => {
        mockRedisKeys.mockResolvedValueOnce([
            "mb:search:recording:a",
            "mb:search:recording:b",
            "mb:search:recording:c",
        ]);
        mockRedisGet
            .mockResolvedValueOnce("null")
            .mockResolvedValueOnce('{"ok":true}')
            .mockResolvedValueOnce("null");

        const cleared = await musicBrainzService.clearStaleRecordingCaches();

        expect(cleared).toBe(2);
        expect(mockRedisDel).toHaveBeenCalledTimes(2);
        expect(mockRedisDel).toHaveBeenNthCalledWith(
            1,
            "mb:search:recording:a",
        );
        expect(mockRedisDel).toHaveBeenNthCalledWith(
            2,
            "mb:search:recording:c",
        );
    });

    it("returns 0 when clearing stale recording caches fails", async () => {
        mockRedisKeys.mockRejectedValueOnce(new Error("scan failed"));

        const cleared = await musicBrainzService.clearStaleRecordingCaches();

        expect(cleared).toBe(0);
        expect(mockLoggerError).toHaveBeenCalledWith(
            "Error clearing stale caches:",
            expect.any(Error),
        );
    });

    it("returns the minimum summed track count across official releases", async () => {
        mockHttpGet.mockResolvedValueOnce({
            data: {
                releases: [
                    {
                        id: VALID_RELEASE_MBID,
                        status: "Official",
                        media: [{ "track-count": 7 }, { "track-count": 7 }],
                    },
                    {
                        id: "f76a9ff8-b3f7-421e-a209-7551c3d249fa",
                        status: "Official",
                        media: [{ "track-count": 20 }],
                    },
                    {
                        id: "b1bca73f-238f-4d95-849c-31ca7a4f4991",
                        status: "Bootleg",
                        media: [{ "track-count": 5 }],
                    },
                ],
            },
        });

        await expect(
            musicBrainzService.getExpectedTrackCount(VALID_RELEASE_GROUP_MBID),
        ).resolves.toBe(14);
        expect(mockHttpGet).toHaveBeenCalledWith("/release", {
            params: {
                "release-group": VALID_RELEASE_GROUP_MBID,
                inc: "media",
                limit: 100,
                offset: 0,
                fmt: "json",
            },
        });
    });

    it.each([
        {
            name: "standard release before deluxe release",
            releases: [
                {
                    id: VALID_RELEASE_MBID,
                    status: "Official",
                    media: [{ "track-count": 10 }],
                },
                {
                    id: "f76a9ff8-b3f7-421e-a209-7551c3d249fa",
                    status: "Official",
                    media: [{ "track-count": 16 }],
                },
            ],
        },
        {
            name: "deluxe release before standard release",
            releases: [
                {
                    id: "f76a9ff8-b3f7-421e-a209-7551c3d249fa",
                    status: "Official",
                    media: [{ "track-count": 16 }],
                },
                {
                    id: VALID_RELEASE_MBID,
                    status: "Official",
                    media: [{ "track-count": 10 }],
                },
            ],
        },
    ])("uses the standard-edition minimum with $name", async ({ releases }) => {
        mockHttpGet.mockResolvedValueOnce({ data: { releases } });

        await expect(
            musicBrainzService.getExpectedTrackCount(VALID_RELEASE_GROUP_MBID),
        ).resolves.toBe(10);
    });

    it("falls back to the minimum across all releases when none are official", async () => {
        mockHttpGet.mockResolvedValueOnce({
            data: {
                releases: [
                    {
                        id: VALID_RELEASE_MBID,
                        status: "Promotion",
                        media: [{ "track-count": 12 }],
                    },
                    {
                        id: "f76a9ff8-b3f7-421e-a209-7551c3d249fa",
                        status: "Bootleg",
                        media: [{ "track-count": 9 }],
                    },
                ],
            },
        });

        await expect(
            musicBrainzService.getExpectedTrackCount(VALID_RELEASE_GROUP_MBID),
        ).resolves.toBe(9);
    });

    it("pages every release using the returned page length as the offset", async () => {
        mockHttpGet
            .mockResolvedValueOnce({
                data: {
                    "release-count": 2,
                    releases: [
                        {
                            id: VALID_RELEASE_MBID,
                            status: "Official",
                            media: [{ "track-count": 16 }],
                        },
                    ],
                },
            })
            .mockResolvedValueOnce({
                data: {
                    "release-count": 2,
                    releases: [
                        {
                            id: "f76a9ff8-b3f7-421e-a209-7551c3d249fa",
                            status: "Official",
                            media: [{ "track-count": 10 }],
                        },
                    ],
                },
            });

        await expect(
            musicBrainzService.getExpectedTrackCount(VALID_RELEASE_GROUP_MBID),
        ).resolves.toBe(10);
        expect(mockHttpGet).toHaveBeenNthCalledWith(2, "/release", {
            params: {
                "release-group": VALID_RELEASE_GROUP_MBID,
                inc: "media",
                limit: 100,
                offset: 1,
                fmt: "json",
            },
        });
    });

    it("collects album tracks from the first official release", async () => {
        mockHttpGet
            .mockResolvedValueOnce({
                data: {
                    releases: [
                        {
                            id: "f76a9ff8-b3f7-421e-a209-7551c3d249fa",
                            status: "Bootleg",
                            media: [{ "track-count": 2 }],
                        },
                        {
                            id: VALID_RELEASE_MBID,
                            status: "Official",
                            media: [{ "track-count": 2 }],
                        },
                    ],
                },
            })
            .mockResolvedValueOnce({
                data: {
                    media: [
                        {
                            tracks: [
                                {
                                    title: "Track 1",
                                    position: 1,
                                    length: 180000,
                                },
                                {
                                    recording: {
                                        title: "Track 2",
                                        length: 200000,
                                    },
                                    position: 2,
                                },
                            ],
                        },
                    ],
                },
            });

        const result = await musicBrainzService.getAlbumTracks(
            VALID_RELEASE_GROUP_MBID,
        );

        expect(result).toEqual([
            { title: "Track 1", position: 1, duration: 180000 },
            { title: "Track 2", position: 2, duration: 200000 },
        ]);
        expect(mockHttpGet).toHaveBeenNthCalledWith(1, "/release", {
            params: {
                "release-group": VALID_RELEASE_GROUP_MBID,
                inc: "media",
                limit: 100,
                offset: 0,
                fmt: "json",
            },
        });
        expect(mockHttpGet).toHaveBeenNthCalledWith(
            2,
            `/release/${VALID_RELEASE_MBID}`,
            {
                params: {
                    inc: "recordings",
                    fmt: "json",
                },
            },
        );
    });

    it("reuses cached release pages between expected-count and track-list reads", async () => {
        const cache = new Map<string, string>();
        mockRedisGet.mockImplementation(async (key: string) => cache.get(key));
        mockRedisSetEx.mockImplementation(
            async (key: string, _ttl: number, value: string) => {
                cache.set(key, value);
                return "OK";
            },
        );
        mockHttpGet
            .mockResolvedValueOnce({
                data: {
                    "release-count": 1,
                    releases: [
                        {
                            id: VALID_RELEASE_MBID,
                            status: "Official",
                            media: [{ "track-count": 1 }],
                        },
                    ],
                },
            })
            .mockResolvedValueOnce({
                data: {
                    media: [{ tracks: [{ title: "Track 1", position: 1 }] }],
                },
            });

        await expect(
            musicBrainzService.getExpectedTrackCount(VALID_RELEASE_GROUP_MBID),
        ).resolves.toBe(1);
        await expect(
            musicBrainzService.getAlbumTracks(VALID_RELEASE_GROUP_MBID),
        ).resolves.toEqual([
            {
                title: "Track 1",
                position: 1,
                duration: undefined,
            },
        ]);
        expect(
            mockHttpGet.mock.calls.filter(([path]) => path === "/release"),
        ).toHaveLength(1);
    });

    it("returns [] for albums with no releases and short-caches transient errors", async () => {
        mockHttpGet.mockResolvedValueOnce({ data: { releases: [] } });

        const noReleaseTracks = await musicBrainzService.getAlbumTracks(
            VALID_RELEASE_GROUP_MBID,
        );
        expect(noReleaseTracks).toEqual([]);

        mockRedisSetEx.mockClear();
        mockHttpGet.mockRejectedValueOnce(new Error("album tracks failed"));
        const errorTracks = await musicBrainzService.getAlbumTracks(
            VALID_RELEASE_GROUP_MBID,
        );
        expect(errorTracks).toEqual([]);
        expect(mockRedisSetEx).toHaveBeenLastCalledWith(
            `mb:album-releases:${VALID_RELEASE_GROUP_MBID}:0`,
            120,
            JSON.stringify(null),
        );
        expect(mockRedisSetEx).not.toHaveBeenCalledWith(
            `mb:album-releases:${VALID_RELEASE_GROUP_MBID}:0`,
            2592000,
            JSON.stringify([]),
        );
    });

    it("retries request when cached JSON is malformed and still returns fresh data", async () => {
        mockRedisGet.mockResolvedValueOnce("{bad-json");
        mockHttpGet.mockResolvedValueOnce({
            data: { artists: [{ id: "artist-4", name: "Sanitized Artist" }] },
        });

        const result = await musicBrainzService.searchArtist("Malformed Cache");

        expect(result).toEqual([{ id: "artist-4", name: "Sanitized Artist" }]);
        expect(mockLoggerWarn).toHaveBeenCalledWith(
            "Redis get error:",
            expect.any(Error),
        );
        expect(mockRateLimiterExecute).toHaveBeenCalledWith(
            "musicbrainz",
            expect.any(Function),
        );
    });

    it("rethrows errors when no fallback value exists in cachedRequest", async () => {
        const noFallbackError = new Error("no fallback path");

        await expect(
            (musicBrainzService as any).cachedRequest(
                "mb:no-fallback:unit",
                async () => {
                    throw noFallbackError;
                },
            ),
        ).rejects.toBe(noFallbackError);

        expect(mockLoggerWarn).toHaveBeenCalledWith(
            `[MusicBrainz] Request failed for key "mb:no-fallback:unit": ${noFallbackError.message}`,
        );
        expect(mockRedisSetEx).not.toHaveBeenCalled();
    });

    it("skips normalized strategy when album search inputs are already normalized", async () => {
        mockHttpGet
            .mockResolvedValueOnce({ data: { "release-groups": [] } })
            .mockResolvedValueOnce({
                data: {
                    "release-groups": [
                        {
                            id: "rg-fallback",
                            title: "Fuzzy Album",
                            "artist-credit": [{ name: "Artist" }],
                        },
                    ],
                },
            });

        const result = await musicBrainzService.searchAlbum("Album", "Artist");

        expect(result).toEqual({ id: "rg-fallback", title: "Fuzzy Album" });
        expect(mockHttpGet).toHaveBeenCalledTimes(2);
        expect(mockHttpGet).toHaveBeenNthCalledWith(2, "/release-group", {
            params: {
                query: "Album AND artist:Artist",
                limit: 10,
                fmt: "json",
            },
        });
    });

    it("ignores non-null stale recording caches when clearing stale entries", async () => {
        mockRedisKeys.mockResolvedValueOnce(["mb:search:recording:new"]);
        mockRedisGet.mockResolvedValueOnce(JSON.stringify({ not: "null" }));

        const cleared = await musicBrainzService.clearStaleRecordingCaches();

        expect(cleared).toBe(0);
        expect(mockRedisDel).not.toHaveBeenCalled();
        expect(mockLoggerError).not.toHaveBeenCalled();
    });
});
