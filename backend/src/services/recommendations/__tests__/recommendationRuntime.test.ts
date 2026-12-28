const mockGetHomeFeed = jest.fn();
const mockFindMatchForTrack = jest.fn();
const mockGetRadio = jest.fn();
const mockResolveCanonical = jest.fn();
const mockFindMapped = jest.fn();
const mockEnrichCandidates = jest.fn();
const mockLoadRecent = jest.fn();
const mockLoadDislikedCanonicalKeys = jest.fn();
const mockLoadDislikeAdmission = jest.fn();
const mockLoadSavedCanonicalKeys = jest.fn();
const mockLoadTasteContext = jest.fn();
const mockLoadSeedEmbedding = jest.fn();
const mockLoadMood = jest.fn();
const mockRecordGeneration = jest.fn();
const mockScheduleHotSet = jest.fn();
const mockLoadRadioCandidates = jest.fn();
const mockLoadVerifiedRepeats = jest.fn();
const mockLoadWaveSequenceGeneration = jest.fn();
const mockWarn = jest.fn();
const mockTraceFlag: { value: boolean | undefined } = { value: undefined };
let capturedDependencies: Record<string, any>;

jest.mock("../../../config", () => ({
    config: {
        recommendations: {
            get traceEnabled() {
                return mockTraceFlag.value;
            },
            waveSequenceEnabled: false,
            mode: "shadow",
            hybridRolloutPercent: 0,
            explorationRate: 0.1,
        },
    },
}));
jest.mock("../../../metrics", () => ({
    recordRecommendationGenerationMetrics: jest.fn(),
}));
jest.mock("../../../utils/db", () => ({
    prisma: new Proxy(
        {},
        {
            get() {
                throw new Error(
                    "Runtime flag test must not query production persistence",
                );
            },
        },
    ),
}));
jest.mock("../../../utils/logger", () => ({
    logger: { child: () => ({ warn: mockWarn }) },
}));
jest.mock("../../personalizedCatalog", () => ({
    personalizedCatalogService: { getHomeFeed: mockGetHomeFeed },
}));
jest.mock("../../youtubeMusic", () => ({
    ytMusicService: {
        findMatchForTrack: mockFindMatchForTrack,
        getRadio: mockGetRadio,
    },
}));
jest.mock("../canonicalIdentity", () => ({
    buildCanonicalRecordingKey: jest.fn(
        (candidate: { title: string }) => `canonical:${candidate.title}`,
    ),
    canonicalIdentityResolver: { resolve: mockResolveCanonical },
    findMappedCanonicalCandidates: (...args: unknown[]) =>
        mockFindMapped(...args),
}));
jest.mock("../exposureStore", () => ({
    recommendationExposureStore: {
        loadRecent: mockLoadRecent,
        record: mockRecordGeneration,
    },
}));
jest.mock("../featureStore", () => ({
    loadCurrentDislikeAdmission: mockLoadDislikeAdmission,
    recommendationFeatureStore: {
        enrichCandidates: mockEnrichCandidates,
        loadDislikedCanonicalKeys: mockLoadDislikedCanonicalKeys,
        loadTasteContext: mockLoadTasteContext,
        loadSeedEmbedding: mockLoadSeedEmbedding,
    },
}));
jest.mock("../moodEmbedding", () => ({
    recommendationMoodEmbeddingStore: { load: mockLoadMood },
}));
jest.mock("../savedRecordings", () => ({
    loadSavedCanonicalKeys: mockLoadSavedCanonicalKeys,
}));
jest.mock("../remoteAnalysisHotSet", () => ({
    remoteAnalysisHotSetScheduler: { schedule: mockScheduleHotSet },
}));
jest.mock("../radioContinuationRuntime", () => ({
    loadRadioContinuationCandidates: (...args: unknown[]) =>
        mockLoadRadioCandidates(...args),
}));
jest.mock("../verifiedSourceRepeats", () => ({
    loadVerifiedSourceRepeatExclusions: (...args: unknown[]) =>
        mockLoadVerifiedRepeats(...args),
}));
jest.mock("../waveSequenceStore", () => ({
    loadWaveSequenceGeneration: (...args: unknown[]) =>
        mockLoadWaveSequenceGeneration(...args),
}));
jest.mock("../recommendationService", () => ({
    UnifiedRecommendationService: class {
        constructor(dependencies: Record<string, any>) {
            capturedDependencies = dependencies;
        }
    },
}));

import { unifiedRecommendationService } from "../recommendationRuntime";
import type { RecommendRequest } from "../types";
import type { UnifiedRecommendationDependencies } from "../recommendationService";

function request(overrides: Partial<RecommendRequest> = {}): RecommendRequest {
    return {
        userId: "user-1",
        sessionId: "session-1",
        limit: 4,
        cursor: 0,
        intent: { surface: "similar-tracks", direction: "for-you" },
        seed: { id: "yt:seed" },
        ...overrides,
    };
}

describe("recommendation runtime adapters", () => {
    it.each([undefined, false, true])(
        "forwards recommendation tracing %s through runtime and the actual facade engine",
        async (traceEnabled) => {
            const previous = capturedDependencies;
            try {
                mockTraceFlag.value = traceEnabled;
                jest.isolateModules(() => {
                    require("../recommendationRuntime");
                });
                expect(capturedDependencies.traceEnabled).toBe(traceEnabled);
                const { UnifiedRecommendationService } = jest.requireActual<
                    typeof import("../recommendationService")
                >("../recommendationService");
                const recordGeneration = jest
                    .fn()
                    .mockResolvedValue("trace-generation");
                const service = new UnifiedRecommendationService({
                    ...(capturedDependencies as UnifiedRecommendationDependencies),
                    mode: "baseline",
                    hybridRolloutPercent: 0,
                    explorationRate: 0,
                    loadPersonalizedFeed: async () => ({
                        shelves: {
                            listenAgain: [],
                            quickPicks: [],
                            discovery: [],
                        },
                        degraded: false,
                        reason: null,
                        seedCount: 0,
                        nextCursor: 1,
                    }),
                    loadRecentExposures: async () => [],
                    loadDislikeAdmission: undefined,
                    loadDislikedCanonicalKeys: async () => new Set(),
                    loadTasteContext: async () => ({
                        positiveCentroids: [],
                        negativeCentroids: [],
                    }),
                    loadVerifiedRepeatExclusions: async () => ({
                        ids: new Set(),
                        hardIds: new Set(),
                    }),
                    recordGeneration,
                    scheduleHotSet: async () => {},
                    now: () => new Date("2026-11-17T12:00:00.000Z"),
                });
                await service.getPersonalizedFeed({
                    userId: "user-1",
                    sessionId: "session-1",
                    surface: "wave",
                    direction: "for-you",
                    mood: null,
                    limit: 4,
                    cursor: 0,
                    excludeVideoIds: [],
                });
                expect(recordGeneration).toHaveBeenCalledTimes(1);
                expect(
                    recordGeneration.mock.calls[0][0].context
                        .recommendationTrace !== undefined,
                ).toBe(traceEnabled === true);
            } finally {
                mockTraceFlag.value = undefined;
                capturedDependencies = previous;
            }
        },
    );

    it("binds the default-off sequence capability and its owned generation lookup", async () => {
        const row = { id: "g1", userId: "alice", sessionId: "tab" };
        mockLoadWaveSequenceGeneration.mockResolvedValueOnce(row);
        expect(capturedDependencies.waveSequenceEnabled).toBe(false);
        await expect(
            capturedDependencies.loadWaveSequenceGeneration(
                "g1",
                "alice",
                "tab",
            ),
        ).resolves.toBe(row);
        expect(mockLoadWaveSequenceGeneration).toHaveBeenCalledWith(
            "g1",
            "alice",
            "tab",
        );
    });
    beforeEach(() => {
        mockGetHomeFeed.mockResolvedValue({ shelves: {} });
        mockFindMatchForTrack.mockReset();
        mockGetRadio.mockReset();
        mockResolveCanonical.mockReset();
        mockFindMapped.mockReset();
        mockEnrichCandidates.mockReset();
        mockLoadRecent.mockReset();
        mockLoadDislikedCanonicalKeys.mockReset();
        mockLoadSavedCanonicalKeys.mockReset();
        mockLoadTasteContext.mockReset();
        mockLoadSeedEmbedding.mockReset();
        mockLoadMood.mockReset();
        mockRecordGeneration.mockReset();
        mockScheduleHotSet.mockReset();
        mockLoadRadioCandidates.mockReset();
        mockLoadVerifiedRepeats.mockReset();
        mockWarn.mockReset();
    });

    it("shares only identical in-flight YouTube mappings and retries after failure", async () => {
        const candidate = {
            source: "youtube",
            provider: { youtubeVideoId: "same" },
            title: "Title",
            artist: { name: "Artist" },
            album: { title: "Album" },
            duration: 180,
        };
        const resolve = capturedDependencies.resolveCanonical;
        mockResolveCanonical.mockRejectedValueOnce(new Error("conflict"));
        const results = await Promise.allSettled([
            resolve(candidate),
            resolve({ ...candidate, lane: "quickPicks" }),
            resolve({ ...candidate, isrc: "different" }),
        ]);
        expect(results.map((result) => result.status)).toEqual([
            "rejected",
            "rejected",
            "fulfilled",
        ]);
        expect(mockResolveCanonical).toHaveBeenCalledTimes(2);
        await resolve(candidate);
        await resolve(candidate);
        expect(mockResolveCanonical).toHaveBeenCalledTimes(4);
    });

    it("connects the runtime service to its backing stores", async () => {
        expect(unifiedRecommendationService).toBeDefined();
        await capturedDependencies.loadPersonalizedFeed("user-1", 8, {
            cursor: 2,
        });
        expect(mockGetHomeFeed).toHaveBeenCalledWith("user-1", 8, {
            cursor: 2,
        });

        const candidate = { id: "candidate" };
        await capturedDependencies.resolveCanonical(candidate);
        await capturedDependencies.enrichCandidates([candidate]);
        const now = new Date("2026-09-01T12:00:00Z");
        await capturedDependencies.loadRecentExposures("user-1", now);
        const check = jest.fn();
        await capturedDependencies.loadVerifiedRepeatExclusions(
            "user-1",
            now,
            check,
        );
        await capturedDependencies.loadDislikedCanonicalKeys("user-1");
        await capturedDependencies.loadDislikedCanonicalKeys("user-1", [
            candidate,
        ]);
        await capturedDependencies.loadSavedCanonicalKeys("user-1", [
            candidate,
        ]);
        await capturedDependencies.loadDislikeAdmission("user-1", [candidate]);
        await capturedDependencies.recordGeneration({ id: "generation" });
        await capturedDependencies.scheduleHotSet({ id: "candidate" });

        expect(mockResolveCanonical).toHaveBeenCalledWith(candidate);
        expect(mockEnrichCandidates).toHaveBeenCalledWith([candidate]);
        expect(mockLoadRecent).toHaveBeenCalledWith("user-1", now);
        expect(mockLoadVerifiedRepeats).toHaveBeenCalledWith(
            "user-1",
            now,
            check,
        );
        expect(mockLoadDislikedCanonicalKeys).toHaveBeenCalledWith("user-1");
        expect(mockLoadDislikeAdmission).toHaveBeenCalledWith("user-1", [
            candidate,
        ]);
        expect(mockLoadDislikedCanonicalKeys).toHaveBeenCalledWith("user-1", [
            candidate,
        ]);
        expect(mockLoadSavedCanonicalKeys).toHaveBeenCalledWith("user-1", [
            candidate,
        ]);
        expect(mockRecordGeneration).toHaveBeenCalledWith({ id: "generation" });
        expect(mockScheduleHotSet).toHaveBeenCalledWith({ id: "candidate" });
        expect(capturedDependencies.now()).toBeInstanceOf(Date);
    });

    it.each(["vk", "yandex"])(
        "binds %s recommendation identity only to read-only mapping",
        async (source) => {
            const candidate = { id: `${source}:1`, source };
            mockFindMapped.mockResolvedValue([null]);
            expect(
                await capturedDependencies.resolveCanonical(candidate),
            ).toBeNull();
            expect(mockFindMapped).toHaveBeenCalledWith([candidate]);
            expect(mockResolveCanonical).not.toHaveBeenCalled();
            mockFindMapped.mockResolvedValue([
                { id: "known", canonicalKey: "exact" },
            ]);
            expect(
                await capturedDependencies.resolveCanonical(candidate),
            ).toEqual({ id: "known", canonicalKey: "exact" });
            mockFindMapped.mockRejectedValue(new Error("database unavailable"));
            await expect(
                capturedDependencies.resolveCanonical(candidate),
            ).rejects.toThrow("database unavailable");
            expect(mockResolveCanonical).not.toHaveBeenCalled();
        },
    );
    it("connects original-station continuation without replacing its owner or policy time", async () => {
        const origin = { kind: "track", source: "youtube", id: "seedVideo01" };
        const input = {
            userId: "alice",
            sessionId: "station",
            radioOrigin: origin,
            cursor: 3,
            limit: 25,
            exclude: [],
        };
        const now = new Date("2026-10-08T00:20:00Z");
        mockLoadRadioCandidates.mockResolvedValue({
            candidates: [],
            nextCursor: 4,
            degradedSources: [],
        });
        expect(
            await capturedDependencies.loadRadioCandidates(input, now),
        ).toEqual({ candidates: [], nextCursor: 4, degradedSources: [] });
        expect(mockLoadRadioCandidates).toHaveBeenCalledWith(input, now);
    });

    it.each(["yt:seed", "related-yt-seed", "youtube:seed"])(
        "loads, normalizes and rotates YouTube radio for %s",
        async (seedId) => {
            mockGetRadio.mockResolvedValue({
                tracks: [
                    {
                        videoId: "seed",
                        title: "Seed",
                        artist: "Artist",
                        artists: ["Artist"],
                        album: "Album",
                        duration: 180,
                        thumbnailUrl: null,
                    },
                    {
                        videoId: "next-1",
                        title: "Next One",
                        artist: "Artist",
                        artists: ["Artist"],
                        artistId: "artist-1",
                        album: "Album",
                        albumId: "album-1",
                        duration: 180.6,
                        thumbnailUrl: "https://example.test/cover.jpg",
                    },
                    {
                        videoId: "next-2",
                        title: "Next Two",
                        artist: "Artist",
                        artists: ["Artist"],
                        album: "",
                        duration: -5,
                        thumbnailUrl: null,
                    },
                    {
                        videoId: "next-1",
                        title: "Duplicate",
                        artist: "Artist",
                        artists: ["Artist"],
                        album: "Album",
                        duration: 180,
                        thumbnailUrl: null,
                    },
                    {
                        videoId: "",
                        title: "Invalid",
                        artist: "Artist",
                        artists: ["Artist"],
                        album: "Album",
                        duration: 180,
                        thumbnailUrl: null,
                    },
                ],
            });

            const result = await capturedDependencies.loadSimilarCandidates(
                request({ seed: { id: seedId }, cursor: 1 }),
            );

            expect(mockGetRadio).toHaveBeenCalledWith("seed", 13);
            expect(result).toEqual({
                candidates: [
                    expect.objectContaining({
                        id: "yt:next-2",
                        canonicalKey: "canonical:Next Two",
                        duration: 0,
                        artist: { id: null, name: "Artist" },
                        album: expect.objectContaining({
                            id: null,
                            title: "Single",
                            coverArt:
                                "https://i.ytimg.com/vi/next-2/hqdefault.jpg",
                        }),
                    }),
                    expect.objectContaining({
                        id: "yt:next-1",
                        duration: 181,
                        artist: { id: "artist-1", name: "Artist" },
                        album: expect.objectContaining({
                            id: "album-1",
                            title: "Album",
                            coverArt: "https://example.test/cover.jpg",
                        }),
                    }),
                ],
                nextCursor: 2,
                degradedSources: [],
            });
        },
    );

    it("resolves a metadata-only seed and wraps a very large cursor", async () => {
        mockFindMatchForTrack.mockResolvedValue({ videoId: "matched" });
        mockGetRadio.mockResolvedValue({
            tracks: [
                {
                    videoId: "next",
                    title: "Next",
                    artist: "Artist",
                    artists: ["Artist"],
                    album: "Album",
                    duration: 180,
                    thumbnailUrl: null,
                },
            ],
        });

        const result = await capturedDependencies.loadSimilarCandidates(
            request({
                limit: 30,
                cursor: 1_000_000,
                seed: { artist: "Artist", title: "Seed" },
            }),
        );

        expect(mockFindMatchForTrack).toHaveBeenCalledWith(
            "user-1",
            "Artist",
            "Seed",
        );
        expect(mockGetRadio).toHaveBeenCalledWith("matched", 51);
        expect(result.nextCursor).toBe(0);
    });

    it.each([
        [{ id: "unknown:seed" }, 7],
        [{ artist: "Artist", title: "Seed" }, 0],
        [undefined, 0],
    ])(
        "degrades cleanly when no playable seed exists",
        async (seed, cursor) => {
            mockFindMatchForTrack.mockResolvedValue(null);

            await expect(
                capturedDependencies.loadSimilarCandidates(
                    request({ seed, cursor }),
                ),
            ).resolves.toEqual({
                candidates: [],
                nextCursor: cursor,
                degradedSources: ["youtube-seed"],
            });
        },
    );

    it("isolates a failed YouTube radio provider", async () => {
        mockGetRadio.mockRejectedValue(new Error("provider down"));

        await expect(
            capturedDependencies.loadSimilarCandidates(
                request({ cursor: undefined }),
            ),
        ).resolves.toEqual({
            candidates: [],
            nextCursor: 0,
            degradedSources: ["youtube"],
        });
        expect(mockWarn).toHaveBeenCalledWith(
            "Similar-track provider adapter degraded",
            expect.objectContaining({ userId: "user-1", seed: "yt:seed" }),
        );
    });

    it("rejects an empty prefixed seed and handles an empty radio queue", async () => {
        await expect(
            capturedDependencies.loadSimilarCandidates(
                request({ seed: { id: "yt:" }, cursor: undefined }),
            ),
        ).resolves.toEqual({
            candidates: [],
            nextCursor: 0,
            degradedSources: ["youtube-seed"],
        });

        mockGetRadio.mockResolvedValue({ tracks: [] });
        await expect(
            capturedDependencies.loadSimilarCandidates(
                request({ seed: { id: "yt:seed" }, cursor: undefined }),
            ),
        ).resolves.toEqual({
            candidates: [],
            nextCursor: 1,
            degradedSources: [],
        });
    });

    it("builds taste context with mood degradation and a Similar Tracks seed", async () => {
        mockLoadTasteContext.mockResolvedValue({
            positiveCentroids: [
                [0, 1],
                [1, 0],
                [0.5, 0.5],
                [0.2, 0.8],
                [0.8, 0.2],
            ],
            negativeCentroids: [],
        });
        mockLoadMood.mockResolvedValue({
            embedding: [0.4, 0.6],
            degraded: true,
        });
        mockLoadSeedEmbedding.mockResolvedValue([1, 1]);

        const result = await capturedDependencies.loadTasteContext(
            "user-1",
            request({
                intent: {
                    surface: "similar-tracks",
                    direction: "for-you",
                    mood: "focus",
                },
            }),
        );

        expect(mockLoadMood).toHaveBeenCalledWith("focus");
        expect(mockLoadSeedEmbedding).toHaveBeenCalledWith("yt:seed");
        expect(result).toEqual(
            expect.objectContaining({
                positiveCentroids: [
                    [1, 1],
                    [0, 1],
                    [1, 0],
                    [0.5, 0.5],
                    [0.2, 0.8],
                ],
                moodEmbedding: [0.4, 0.6],
                degradedSources: ["dclap-mood"],
            }),
        );
    });

    it.each([
        ["home", undefined],
        ["similar-tracks", undefined],
        ["similar-tracks", "yt:seed"],
    ])(
        "keeps neutral taste for %s without an available seed embedding",
        async (surface, seedId) => {
            mockLoadTasteContext.mockResolvedValue({
                positiveCentroids: [[0, 1]],
                negativeCentroids: [],
            });
            mockLoadMood.mockResolvedValue({
                embedding: null,
                degraded: false,
            });
            mockLoadSeedEmbedding.mockResolvedValue(null);

            const result = await capturedDependencies.loadTasteContext(
                "user-1",
                request({
                    intent: {
                        surface:
                            surface as RecommendRequest["intent"]["surface"],
                        direction: "for-you",
                    },
                    seed: seedId ? { id: seedId } : undefined,
                }),
            );

            expect(result).toEqual(
                expect.objectContaining({
                    positiveCentroids: [[0, 1]],
                    moodEmbedding: null,
                    degradedSources: [],
                }),
            );
        },
    );
});
