import axios from "axios";

const mockCacheGet = jest.fn();
const mockCacheSet = jest.fn();
const mockFindLyrics = jest.fn();
jest.mock("axios");
jest.mock("../../../utils/db", () => ({
    prisma: { trackLyrics: { findUnique: mockFindLyrics } },
}));
jest.mock("../../../utils/redis", () => ({
    redisClient: { get: mockCacheGet, setEx: mockCacheSet },
}));
jest.mock("../../../utils/logger", () => ({
    logger: { warn: jest.fn(), debug: jest.fn() },
}));

import { getCensorshipLyricsCandidates } from "../../lyrics";

const get = jest.mocked(axios.get);
const context = {
    artistName: "Тестовая Группа",
    trackName: "Пробный Трек",
    albumName: "Испытание",
    duration: 100,
};
const provider = (id: number, patch: Record<string, unknown> = {}) => ({
    id,
    artistName: context.artistName,
    trackName: context.trackName,
    albumName: context.albumName,
    duration: context.duration,
    plainLyrics: `синтетический образец номер ${id}`,
    syncedLyrics: null,
    instrumental: false,
    ...patch,
});
const http = (status: number, headers: Record<string, string> = {}) => ({
    response: { status, headers },
});
const external = { approvedSourceIds: [1, 2, 3, 5] };
const isCandidateCache = (key: string) => key.startsWith("lyrics:censorship:");
const cachedCandidate = (id: number, fetchedAt: number) => ({
    id: `lrclib:${id}`,
    kind: "lrclib",
    quality: "strict",
    plainLyrics: `образец флюмар ${id}`,
    fetchedAt,
});

beforeEach(() => {
    jest.resetAllMocks();
    mockCacheGet.mockResolvedValue(null);
    mockCacheSet.mockResolvedValue("OK");
    mockFindLyrics.mockResolvedValue(null);
});

describe("detector-only LRCLIB adapter", () => {
    it("works on authorized local material without network and deduplicates mirrors", async () => {
        const result = await getCensorshipLyricsCandidates(context, {
            authorizedReferences: [
                {
                    id: "local-tag",
                    kind: "embedded",
                    plainLyrics: "Синтетический образец",
                    fetchedAt: 123,
                },
                {
                    id: "approved-copy",
                    kind: "provided",
                    syncedLyrics: "[00:04.00]синтетический образец",
                },
                {
                    id: "second",
                    kind: "provided",
                    plainLyrics: "Другой синтетический образец",
                },
            ],
        });
        expect(result).toMatchObject({
            status: "found",
            externalStatus: "unavailable",
            candidates: [
                {
                    id: "local-tag",
                    kind: "embedded",
                    fetchedAt: 123,
                    fingerprint: expect.any(String),
                    familyId: expect.any(String),
                    quality: "strict",
                },
                { id: "second", kind: "provided", quality: "provided" },
            ],
        });
        expect(get).not.toHaveBeenCalled();
        expect(mockCacheGet).not.toHaveBeenCalled();
        expect(mockFindLyrics).not.toHaveBeenCalled();
    });

    it("keeps usable plain material when its synchronized variant has no text", async () => {
        const result = await getCensorshipLyricsCandidates(context, {
            authorizedReferences: [
                {
                    id: "local-tag",
                    kind: "embedded",
                    plainLyrics: "Синтетический образец",
                    syncedLyrics: "[00:04.00]",
                },
            ],
        });
        expect(result).toMatchObject({
            status: "found",
            candidates: [
                {
                    id: "local-tag",
                    plainLyrics: "Синтетический образец",
                    syncedLyrics: null,
                },
            ],
        });
        expect(get).not.toHaveBeenCalled();
    });

    it("filters exact names, allowed IDs, valid duration and caches strict candidates seven days", async () => {
        get.mockResolvedValue({
            data: [
                provider(1, { duration: 104 }),
                provider(2, { duration: 105 }),
                provider(3, { trackName: "Пробный трек remix" }),
                provider(4),
                provider(5, { duration: 0 }),
            ],
        });
        const result = await getCensorshipLyricsCandidates(context, {
            external,
        });
        expect(result).toMatchObject({
            status: "found",
            externalStatus: "found",
            candidates: [
                {
                    id: "lrclib:1",
                    kind: "lrclib",
                    quality: "strict",
                    fetchedAt: expect.any(Number),
                },
            ],
        });
        expect(get).toHaveBeenCalledTimes(1);
        expect(get).toHaveBeenCalledWith(
            "https://lrclib.net/api/search",
            expect.objectContaining({
                maxRedirects: 0,
                headers: { "User-Agent": expect.any(String) },
            }),
        );
        expect(mockCacheSet).toHaveBeenCalledWith(
            expect.stringContaining("lyrics:censorship:"),
            604800,
            expect.stringContaining("lrclib:1"),
        );
        expect(JSON.stringify(mockCacheSet.mock.calls)).not.toContain(
            "образец номер 4",
        );
    });

    it("admits up to 12 seconds only as weak edition context with one search", async () => {
        get.mockResolvedValue({
            data: [
                provider(2, { duration: 112 }),
                provider(3, { duration: 113 }),
            ],
        });
        const result = await getCensorshipLyricsCandidates(context, {
            external,
        });
        expect(result).toMatchObject({
            status: "found",
            candidates: [{ id: "lrclib:2", quality: "weak_length_match" }],
        });
        expect(get).toHaveBeenCalledTimes(1);
    });

    it("keeps Unicode and mode in detector cache and never negative-caches a failed request", async () => {
        get.mockRejectedValueOnce(http(404));
        expect(
            await getCensorshipLyricsCandidates(context, { external }),
        ).toMatchObject({ status: "no_match" });
        const [strictKey, seconds] = mockCacheSet.mock.calls[0];
        expect(strictKey).toContain("тестовая группа");
        expect(seconds).toBe(86400);
        mockCacheSet.mockClear();
        get.mockRejectedValueOnce({ code: "ECONNABORTED" });
        expect(
            await getCensorshipLyricsCandidates(context, {
                external,
                mode: "compare_editions",
            }),
        ).toMatchObject({ status: "deferred", reason: "LRCLIB_TIMEOUT" });
        expect(
            mockCacheGet.mock.calls.some(
                ([key]) =>
                    key !== strictKey && key.includes("compare_editions"),
            ),
        ).toBe(true);
        expect(
            mockCacheSet.mock.calls.every(([key]) => key.includes("backoff")),
        ).toBe(true);
    });

    it("defers 429 and honors both detector and shared cooldown without second request", async () => {
        const cache = new Map<string, string>();
        mockCacheGet.mockImplementation(
            async (key: string) => cache.get(key) ?? null,
        );
        mockCacheSet.mockImplementation(
            async (key: string, _ttl: number, value: string) => {
                cache.set(key, value);
                return "OK";
            },
        );
        get.mockRejectedValueOnce(http(429, { "retry-after": "43" }));
        expect(
            await getCensorshipLyricsCandidates(context, { external }),
        ).toMatchObject({
            status: "deferred",
            reason: "LRCLIB_RATE_LIMIT",
            retryAfterSeconds: 43,
        });
        expect(
            await getCensorshipLyricsCandidates(context, { external }),
        ).toMatchObject({ status: "deferred", reason: "LRCLIB_COOLDOWN" });
        expect(get).toHaveBeenCalledTimes(1);
        expect(
            mockCacheSet.mock.calls.every(([key]) => key.includes("backoff")),
        ).toBe(true);
    });

    it("distinguishes malformed payloads and blocked providers from confirmed misses", async () => {
        get.mockResolvedValueOnce({
            data: { bogus: true },
        }).mockRejectedValueOnce(http(403));
        expect(
            await getCensorshipLyricsCandidates(context, { external }),
        ).toMatchObject({
            status: "unavailable",
            reason: "LRCLIB_INVALID_RESPONSE",
        });
        expect(
            await getCensorshipLyricsCandidates(context, { external }),
        ).toMatchObject({
            status: "unavailable",
            reason: "LRCLIB_UNAVAILABLE",
        });
        expect(mockCacheSet).not.toHaveBeenCalled();
    });

    it("revalidates cached candidates against authorization, source kind and age before reuse", async () => {
        const now = Date.now();
        const entries = [
            cachedCandidate(1, now - 60_000),
            cachedCandidate(2, now - 8 * 86400_000),
            cachedCandidate(4, now),
            { ...cachedCandidate(3, now), kind: "provided" },
        ];
        mockCacheGet.mockImplementation(async (key: string) =>
            isCandidateCache(key)
                ? JSON.stringify({ status: "found", candidates: entries })
                : null,
        );
        const result = await getCensorshipLyricsCandidates(context, {
            external,
        });
        expect(result).toMatchObject({
            status: "found",
            externalStatus: "found",
            candidates: [
                { id: "lrclib:1", quality: "strict", fetchedAt: now - 60_000 },
            ],
        });
        expect(get).not.toHaveBeenCalled();
        expect(mockCacheSet).not.toHaveBeenCalled();
    });

    it("refreshes a stale positive cache and reuses only the confirmed negative lookup", async () => {
        let cached = JSON.stringify({
            status: "found",
            candidates: [cachedCandidate(1, Date.now() - 8 * 86400_000)],
        });
        mockCacheGet.mockImplementation(async (key: string) =>
            isCandidateCache(key) ? cached : null,
        );
        mockCacheSet.mockImplementation(
            async (key: string, _ttl: number, entry: string) => {
                if (isCandidateCache(key)) cached = entry;
                return "OK";
            },
        );
        get.mockResolvedValue({ data: [provider(1, { duration: 113 })] });
        for (let attempt = 0; attempt < 2; attempt++) {
            expect(
                await getCensorshipLyricsCandidates(context, { external }),
            ).toEqual({
                status: "no_match",
                externalStatus: "no_match",
                candidates: [],
            });
        }
        expect(get).toHaveBeenCalledTimes(1);
        expect(mockCacheSet).toHaveBeenCalledWith(
            expect.stringMatching(/^lyrics:censorship:/),
            86400,
            JSON.stringify({ status: "no_match", candidates: [] }),
        );
    });

    it("keeps authorized local text usable through a hard external error without caching a miss", async () => {
        get.mockRejectedValueOnce(http(403));
        const result = await getCensorshipLyricsCandidates(context, {
            external,
            mode: "compare_editions",
            authorizedReferences: [
                { id: "empty", kind: "embedded", syncedLyrics: "[00:04.00]" },
                {
                    id: "local-tag",
                    kind: "embedded",
                    plainLyrics: "флюмар кварц",
                },
            ],
        });
        expect(result).toMatchObject({
            status: "found",
            externalStatus: "unavailable",
            reason: "LRCLIB_UNAVAILABLE",
            candidates: [{ id: "local-tag", quality: "strict" }],
        });
        expect(get).toHaveBeenCalledTimes(1);
        expect(mockCacheSet).not.toHaveBeenCalled();
    });

    it("continues with live mock results when the detector cache cannot be read or written", async () => {
        mockCacheGet.mockImplementation(async (key: string) => {
            if (isCandidateCache(key))
                throw new Error("fixture cache read failure");
            return null;
        });
        mockCacheSet.mockRejectedValue(
            new Error("fixture cache write failure"),
        );
        get.mockResolvedValue({ data: [provider(1)] });
        expect(
            await getCensorshipLyricsCandidates(context, { external }),
        ).toMatchObject({
            status: "found",
            externalStatus: "found",
            candidates: [{ id: "lrclib:1" }],
        });
        expect(get).toHaveBeenCalledTimes(1);
        expect(mockCacheSet).toHaveBeenCalledTimes(1);
    });
});
