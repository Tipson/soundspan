const mockDefaultGetRadio = jest.fn();
const mockDefaultSearch = jest.fn();
const mockPrisma = {
    trackYtMusic: { findMany: jest.fn() },
    play: { findMany: jest.fn() },
    likedRemoteTrack: { findMany: jest.fn() },
    playlistItem: { findMany: jest.fn() },
    dislikedEntity: { findMany: jest.fn() },
    scrobbleConnection: { findUnique: jest.fn() },
    userSettings: { findUnique: jest.fn() },
};

jest.mock("../youtubeMusic", () => ({
    ytMusicService: {
        getRadio: mockDefaultGetRadio,
        search: mockDefaultSearch,
    },
}));

jest.mock("../../utils/db", () => ({ prisma: mockPrisma }));

jest.mock("../../utils/logger", () => {
    const logger = {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn(),
    };
    logger.child.mockReturnValue(logger);
    return { logger };
});

import {
    PersonalizedCatalogService,
    personalizedCatalogService,
    type PersonalizedCatalogDependencies,
    type PersonalizedPlaybackSignal,
    type PersonalizedCatalogSignals,
} from "../personalizedCatalog";
import { createRadioRequestExecution } from "../recommendations/radioRequestExecution";

type StoredYoutubeTrack = PersonalizedCatalogSignals["recentPlays"][number];

function storedTrack(
    videoId: string,
    overrides: Partial<StoredYoutubeTrack> = {},
): StoredYoutubeTrack {
    return {
        id: `row-${videoId}`,
        videoId,
        title: `Title ${videoId}`,
        artist: `Artist ${videoId}`,
        album: `Album ${videoId}`,
        duration: 180,
        thumbnailUrl: `https://img.example/${videoId}.jpg`,
        artistId: null,
        albumId: null,
        ...overrides,
    };
}

function radioTrack(videoId: string, overrides: Record<string, unknown> = {}) {
    return {
        videoId,
        title: `Radio ${videoId}`,
        artist: `Radio Artist ${videoId}`,
        artists: [`Radio Artist ${videoId}`],
        album: `Radio Album ${videoId}`,
        duration: 200,
        thumbnailUrl: `https://img.example/${videoId}.jpg`,
        ...overrides,
    };
}

const emptySignals = (): PersonalizedCatalogSignals => ({
    recentPlays: [],
    likedTracks: [],
    playlistTracks: [],
    dislikedEntityIds: [],
});

function playbackSignal(
    videoId: string,
    outcome: PersonalizedPlaybackSignal["outcome"],
    overrides: Partial<PersonalizedPlaybackSignal> = {},
): PersonalizedPlaybackSignal {
    return {
        track: storedTrack(videoId),
        listenedSeconds:
            outcome === "completed" ? 180 : outcome === "skipped" ? 8 : 100,
        completionRatio:
            outcome === "completed" ? 1 : outcome === "skipped" ? 0.04 : 0.56,
        outcome,
        playedAt: new Date("2026-08-29T08:00:00.000Z"),
        waveMode: null,
        ...overrides,
    };
}

function createService(
    dependencies: Pick<
        PersonalizedCatalogDependencies,
        "loadSignals" | "getRadio"
    > &
        Partial<
            Pick<
                PersonalizedCatalogDependencies,
                "loadDislikedEntityIds" | "getListenBrainzCandidates" | "now"
            >
        >,
): PersonalizedCatalogService {
    return new PersonalizedCatalogService({
        loadDislikedEntityIds: async () => [],
        getListenBrainzCandidates: async () => [],
        ...dependencies,
    });
}

describe("PersonalizedCatalogService", () => {
    it("favors actual listening in the matching local part of the day", async () => {
        const evening = storedTrack("evening-song");
        const morning = storedTrack("morning-song");
        const service = createService({
            loadSignals: async () => ({
                ...emptySignals(),
                likedTracks: [evening, morning],
                playbackSignals: [
                    playbackSignal("evening-song", "completed", {
                        track: evening,
                        playedAt: new Date("2026-09-01T17:00:00Z"),
                    }),
                    playbackSignal("morning-song", "completed", {
                        track: morning,
                        playedAt: new Date("2026-09-02T05:00:00Z"),
                    }),
                ],
            }),
            getRadio: async (seedVideoId) => ({
                seedVideoId,
                playlistId: null,
                tracks: [],
            }),
        });

        const morningMix = await service.getHomeFeed("user-1", 2, {
            surface: "made-for-you",
            listeningContext: { localHour: 8, timezoneOffsetMinutes: 180 },
        });
        const eveningMix = await service.getHomeFeed("user-1", 2, {
            surface: "made-for-you",
            listeningContext: { localHour: 20, timezoneOffsetMinutes: 180 },
        });
        expect(morningMix.shelves.quickPicks[0].youtubeVideoId).toBe(
            "morning-song",
        );
        expect(eveningMix.shelves.quickPicks[0].youtubeVideoId).toBe(
            "evening-song",
        );
    });
    it("does not amplify taste when the same song is copied into multiple playlists", async () => {
        const playlistTrack = storedTrack("playlist-song");
        const build = (copies: number) =>
            createService({
                loadSignals: async () => ({
                    ...emptySignals(),
                    likedTracks: [storedTrack("liked-song")],
                    playlistTracks: Array.from(
                        { length: copies },
                        () => playlistTrack,
                    ),
                }),
                getRadio: async (seedVideoId) => ({
                    seedVideoId,
                    playlistId: null,
                    tracks: [],
                }),
            }).getHomeFeed("user-1", 12);
        const [one, many] = await Promise.all([build(1), build(10)]);
        expect(many.shelves.quickPicks.map((track) => track.id)).toEqual(
            one.shelves.quickPicks.map((track) => track.id),
        );
    });

    it("keeps equal-strength Wave likes independent of bulk import order", async () => {
        const likes = Array.from({ length: 343 }, (_, i) =>
            storedTrack(`like-${i}`),
        );
        const build = (likedTracks: StoredYoutubeTrack[]) =>
            createService({
                loadSignals: async () => ({ ...emptySignals(), likedTracks }),
                getRadio: async (seedVideoId) => ({
                    seedVideoId,
                    playlistId: null,
                    tracks: [radioTrack("fresh")],
                }),
            }).getHomeFeed("user-1", 12, { surface: "wave" });
        const [forward, reverse] = await Promise.all([
            build(likes),
            build([...likes].reverse()),
        ]);
        expect(forward.shelves.quickPicks.map((track) => track.id)).toEqual(
            reverse.shelves.quickPicks.map((track) => track.id),
        );
    });
    it("does not resurrect listened tracks in any Wave lane after a new session", async () => {
        const recent = storedTrack("heard");
        const service = createService({
            loadSignals: async () => ({
                ...emptySignals(),
                recentPlays: [recent],
                likedTracks: [recent, storedTrack("seed")],
                playbackSignals: [
                    playbackSignal("heard", "completed", {
                        playedAt: new Date(),
                    }),
                ],
            }),
            getRadio: async (seedVideoId) => ({
                playlistId: null,
                seedVideoId,
                tracks: [radioTrack("heard"), radioTrack("fresh")],
            }),
        });
        const wave = await service.getHomeFeed("user-1", 12, {
            surface: "wave",
        });
        expect(
            Object.values(wave.shelves)
                .flat()
                .map((track) => track.youtubeVideoId),
        ).not.toContain("heard");
        const home = await service.getHomeFeed("user-1", 12);
        expect(
            home.shelves.listenAgain.map((track) => track.youtubeVideoId),
        ).toContain("heard");
    });

    it("allows an older liked song and a failed start, but excludes a recent skip across Wave lanes", async () => {
        const now = new Date("2026-09-07T22:00:00Z");
        const service = createService({
            now: () => now,
            loadSignals: async () => ({
                ...emptySignals(),
                likedTracks: [
                    storedTrack("yesterday"),
                    storedTrack("failed"),
                    storedTrack("skipped"),
                ],
                recentPlays: [
                    storedTrack("yesterday"),
                    storedTrack("failed"),
                    storedTrack("skipped"),
                ],
                playbackSignals: [
                    playbackSignal("yesterday", "completed", {
                        playedAt: new Date("2026-08-30T21:00:00Z"),
                    }),
                    playbackSignal("failed", "failed", { playedAt: now }),
                    playbackSignal("skipped", "skipped", { playedAt: now }),
                ],
            }),
            getRadio: async (seedVideoId) => ({
                seedVideoId,
                playlistId: null,
                tracks: [radioTrack("fresh")],
            }),
        });
        const result = await service.getHomeFeed("user-1", 12, {
            surface: "wave",
        });
        const ids = Object.values(result.shelves)
            .flat()
            .map((track) => track.youtubeVideoId);
        expect(ids).toContain("yesterday");
        expect(ids).toContain("failed");
        expect(ids).not.toContain("skipped");
        expect(new Set(ids).size).toBe(ids.length);
    });

    it("keeps recently heard songs out of automatic feeds across video versions", async () => {
        const now = new Date("2026-09-27T12:00:00Z");
        const heard = storedTrack("heard-video", {
            title: "Sleepwalking",
            artist: "Bring Me The Horizon",
            duration: 237,
        });
        const alternate = storedTrack("alternate-video", {
            title: "Sleepwalking",
            artist: "Bring Me The Horizon",
            duration: 231,
        });
        const service = createService({
            now: () => now,
            loadSignals: async () => ({
                ...emptySignals(),
                recentPlays: [heard],
                likedTracks: [alternate, storedTrack("fresh-like")],
                playbackSignals: [
                    playbackSignal("heard-video", "completed", {
                        track: heard,
                        playedAt: new Date("2026-09-26T01:26:14Z"),
                    }),
                ],
            }),
            getRadio: async (seedVideoId) => ({
                seedVideoId,
                playlistId: null,
                tracks: [
                    radioTrack("third-video", {
                        title: "Sleepwalking",
                        artist: "Bring Me The Horizon",
                    }),
                    radioTrack("fresh-radio"),
                ],
            }),
        });
        for (const surface of ["wave", "made-for-you"] as const) {
            const feed = await service.getHomeFeed("user-1", 12, { surface });
            const tracks = Object.values(feed.shelves).flat();
            expect(
                tracks.some(
                    (track) =>
                        track.artist.name === "Bring Me The Horizon" &&
                        track.title === "Sleepwalking",
                ),
            ).toBe(false);
            expect(
                tracks.some((track) => track.youtubeVideoId === "fresh-radio"),
            ).toBe(true);
        }
        const home = await service.getHomeFeed("user-1", 12);
        expect(
            home.shelves.listenAgain.map((track) => track.youtubeVideoId),
        ).toContain("heard-video");
    });

    it("uses an older familiar song only when a Wave has no fresh alternatives", async () => {
        const now = new Date("2026-09-27T12:00:00Z");
        const recentlyHeard = storedTrack("recently-heard");
        const justHeard = storedTrack("just-heard");
        const service = createService({
            now: () => now,
            loadSignals: async () => ({
                ...emptySignals(),
                recentPlays: [justHeard, recentlyHeard],
                likedTracks: [justHeard, recentlyHeard],
                playbackSignals: [
                    playbackSignal("just-heard", "completed", {
                        playedAt: new Date("2026-09-27T11:00:00Z"),
                    }),
                    playbackSignal("recently-heard", "completed", {
                        playedAt: new Date("2026-09-24T11:00:00Z"),
                    }),
                ],
            }),
            getRadio: async (seedVideoId) => ({
                seedVideoId,
                playlistId: null,
                tracks: [],
            }),
        });
        const feed = await service.getHomeFeed("user-1", 12, {
            surface: "wave",
        });
        expect(
            Object.values(feed.shelves)
                .flat()
                .map((track) => track.youtubeVideoId),
        ).toEqual(["recently-heard"]);
    });

    it("uses at most three different seed artists even when all four signal sources exist", async () => {
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [radioTrack("fresh")],
        }));
        const signals = {
            ...emptySignals(),
            recentPlays: [storedTrack("a1", { artist: "A" })],
            likedTracks: [
                storedTrack("a2", { artist: "A" }),
                storedTrack("b", { artist: "B" }),
            ],
            playlistTracks: [
                storedTrack("a3", { artist: "A" }),
                storedTrack("c", { artist: "C" }),
            ],
            tasteSeedTracks: [storedTrack("d", { artist: "D" })],
        };
        await createService({
            loadSignals: async () => signals,
            getRadio,
        }).getHomeFeed("user-1", 12, { surface: "wave" });
        const artists = new Map(
            [
                ...signals.recentPlays,
                ...signals.likedTracks,
                ...signals.playlistTracks,
                ...signals.tasteSeedTracks,
            ].map((track) => [track.videoId, track.artist]),
        );
        expect(getRadio).toHaveBeenCalledTimes(3);
        expect(
            new Set(getRadio.mock.calls.map(([id]) => artists.get(id))).size,
        ).toBe(3);
    });

    it("reads older likes beyond a bulk-imported hundred instead of truncating the taste profile", async () => {
        const rows = Array.from({ length: 343 }, (_, i) => ({
            trackYtMusicId: `row-like-${i}`,
        }));
        mockPrisma.play.findMany.mockResolvedValue([]);
        mockPrisma.likedRemoteTrack.findMany.mockImplementation(
            async ({ take }: { take: number }) => rows.slice(0, take),
        );
        mockPrisma.playlistItem.findMany.mockResolvedValue([]);
        mockPrisma.trackYtMusic.findMany.mockResolvedValue(
            Array.from({ length: 343 }, (_, i) => storedTrack(`like-${i}`)),
        );
        mockPrisma.userSettings.findUnique.mockResolvedValue(null);
        mockPrisma.dislikedEntity.findMany.mockResolvedValue([]);
        mockPrisma.scrobbleConnection.findUnique.mockResolvedValue(null);
        mockDefaultGetRadio.mockResolvedValue({
            tracks: [radioTrack("fresh")],
            playlistId: null,
        });
        await personalizedCatalogService.getHomeFeed("collection-user", 12);
        expect(mockPrisma.dislikedEntity.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    userId: "collection-user",
                    entityId: { in: expect.arrayContaining(["yt:like-342"]) },
                }),
            }),
        );
        mockPrisma.likedRemoteTrack.findMany.mockReset();
        mockDefaultGetRadio.mockClear();
    });
    it("builds a playable remote-only home feed from plays, likes, playlists, and provider radio", async () => {
        const loadSignals = jest.fn(async () => ({
            recentPlays: [storedTrack("played")],
            likedTracks: [storedTrack("liked")],
            playlistTracks: [storedTrack("playlist")],
            dislikedEntityIds: [],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: `RDAMVM${seedVideoId}`,
            seedVideoId,
            tracks: [radioTrack("radio-1")],
        }));
        const service = createService({
            loadSignals,
            getRadio,
        });

        const result = await service.getHomeFeed("user-1", 12);

        expect(loadSignals).toHaveBeenCalledWith("user-1");
        expect(result.shelves.listenAgain.map((track) => track.id)).toEqual([
            "yt:played",
        ]);
        expect(result.shelves.quickPicks.map((track) => track.id)).toEqual([
            "yt:liked",
            "yt:playlist",
        ]);
        expect(result.shelves.discovery.map((track) => track.id)).toEqual([
            "yt:radio-1",
        ]);
        expect(result.seedCount).toBe(3);
        expect(result).toEqual(
            expect.objectContaining({
                degraded: false,
                reason: null,
                nextCursor: 1,
            }),
        );

        for (const track of Object.values(result.shelves).flat()) {
            expect(track).toEqual(
                expect.objectContaining({
                    id: expect.stringMatching(/^yt:/),
                    source: "youtube",
                    streamSource: "youtube",
                    youtubeVideoId: expect.any(String),
                    title: expect.any(String),
                    duration: expect.any(Number),
                    artist: expect.objectContaining({
                        name: expect.any(String),
                    }),
                    album: expect.objectContaining({
                        title: expect.any(String),
                        coverArt: expect.any(String),
                    }),
                    provider: {
                        tidalTrackId: null,
                        youtubeVideoId: expect.any(String),
                    },
                }),
            );
        }
    });

    it("deduplicates shelves and excludes disliked, recent, and seed tracks from discovery", async () => {
        const loadSignals = jest.fn(async () => ({
            recentPlays: [storedTrack("recent"), storedTrack("recent")],
            likedTracks: [storedTrack("seed"), storedTrack("recent")],
            playlistTracks: [
                storedTrack("seed"),
                storedTrack("playlist-only"),
                storedTrack("disliked"),
            ],
            dislikedEntityIds: ["yt:disliked"],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [
                radioTrack(seedVideoId),
                radioTrack("recent"),
                radioTrack("disliked"),
                radioTrack("playlist-only"),
                radioTrack("new-1"),
                radioTrack("new-1"),
                radioTrack("new-2"),
            ],
        }));
        const service = createService({
            loadSignals,
            getRadio,
        });

        const result = await service.getHomeFeed("user-1", 12);

        expect(result.shelves.listenAgain.map((track) => track.id)).toEqual([
            "yt:recent",
        ]);
        expect(result.shelves.quickPicks.map((track) => track.id)).toEqual([
            "yt:seed",
            "yt:playlist-only",
        ]);
        expect(result.shelves.discovery.map((track) => track.id)).toEqual([
            "yt:new-1",
            "yt:new-2",
        ]);
        const allIds = Object.values(result.shelves)
            .flat()
            .map((track) => track.id);
        expect(new Set(allIds).size).toBe(allIds.length);
        expect(allIds).not.toContain("yt:disliked");
    });

    it("does not fill a made-for-you discovery queue with four songs by one artist", async () => {
        const service = createService({
            loadSignals: async () => ({
                ...emptySignals(),
                likedTracks: [storedTrack("seed", { artist: "Seed Artist" })],
            }),
            getRadio: async (seedVideoId) => ({
                seedVideoId,
                playlistId: null,
                tracks: Array.from({ length: 8 }, (_, index) => [
                    radioTrack(`flood-${index}`, { artist: "Flood Artist" }),
                    radioTrack(`other-${index}`, { artist: `Other ${index}` }),
                ]).flat(),
            }),
        });

        const result = await service.getHomeFeed("user-1", 12, {
            surface: "made-for-you",
        });
        expect(
            result.shelves.discovery.filter(
                (track) => track.artist.name === "Flood Artist",
            ),
        ).toHaveLength(2);
        expect(result.shelves.discovery.length).toBeGreaterThanOrEqual(10);
    });

    it("keeps an artist-focused Wave playable when only that artist is available", async () => {
        const service = createService({
            loadSignals: async () => ({
                ...emptySignals(),
                likedTracks: [storedTrack("seed", { artist: "Seed Artist" })],
            }),
            getRadio: async (seedVideoId) => ({
                seedVideoId,
                playlistId: null,
                tracks: Array.from({ length: 5 }, (_, index) =>
                    radioTrack(`artist-${index}`, { artist: "One Artist" }),
                ),
            }),
        });

        const result = await service.getHomeFeed("user-1", 12, {
            surface: "wave",
        });
        expect(result.shelves.discovery).toHaveLength(5);
    });

    it("stops recommending an artist after dislikes of two different recordings", async () => {
        const service = createService({
            loadSignals: async () => ({
                ...emptySignals(),
                likedTracks: [storedTrack("seed", { artist: "Seed Artist" })],
                dislikedTracks: [
                    storedTrack("disliked-1", { artist: "Flood Artist" }),
                    storedTrack("disliked-2", { artist: "Flood Artist" }),
                ],
            }),
            getRadio: async (seedVideoId) => ({
                seedVideoId,
                playlistId: null,
                tracks: [
                    radioTrack("another-by-flood", {
                        artist: "Flood Artist",
                    }),
                    radioTrack("other", { artist: "Other Artist" }),
                ],
            }),
        });

        const result = await service.getHomeFeed("user-1", 12, {
            surface: "made-for-you",
        });
        expect(
            result.shelves.discovery.map((track) => track.youtubeVideoId),
        ).toEqual(["other"]);
    });

    it.each(["for-you", "new", "familiar"] as const)(
        "lets one explicit dislike override positive history and seed selection in %s",
        async (mode) => {
            const rejected = storedTrack("rejected", {
                artist: "Rejected Artist",
            });
            const getRadio = jest.fn(async (seedVideoId: string) => ({
                seedVideoId,
                playlistId: null,
                tracks: [
                    radioTrack("another-rejected", {
                        artist: "Rejected Artist",
                    }),
                    radioTrack("neutral", { artist: "Neutral Artist" }),
                ],
            }));
            const service = createService({
                loadSignals: async () => ({
                    ...emptySignals(),
                    recentPlays: [rejected],
                    likedTracks: [rejected, storedTrack("accepted")],
                    playlistTracks: [rejected],
                    dislikedTracks: [rejected],
                    playbackSignals: [
                        playbackSignal("rejected", "completed", {
                            track: rejected,
                        }),
                    ],
                }),
                getRadio,
            });
            const result = await service.getHomeFeed("user-1", 12, {
                surface: "wave",
                mode,
            });
            expect(getRadio.mock.calls.map(([id]) => id)).not.toContain(
                "rejected",
            );
            expect(
                Object.values(result.shelves)
                    .flat()
                    .map((track) => track.id),
            ).not.toContain("yt:rejected");
            expect(result.shelves.discovery.map((track) => track.id)).toEqual([
                "yt:neutral",
                "yt:another-rejected",
            ]);
        },
    );

    it("keeps fulfilled radio results and reports a partial provider failure", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            likedTracks: [storedTrack("seed-a"), storedTrack("seed-b")],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => {
            if (seedVideoId === "seed-a") {
                throw new Error("provider timeout");
            }
            return {
                playlistId: null,
                seedVideoId,
                tracks: [radioTrack("survivor")],
            };
        });
        const service = createService({
            loadSignals,
            getRadio,
        });

        const result = await service.getHomeFeed("user-1", 12);

        expect(result.shelves.discovery.map((track) => track.id)).toEqual([
            "yt:survivor",
        ]);
        expect(result.degraded).toBe(true);
        expect(result.reason).toBe("provider_partial_failure");
        expect(result.seedCount).toBe(2);
    });

    it("returns a degraded Wave with fast candidates when one radio seed hangs", async () => {
        jest.useFakeTimers();
        const execution = createRadioRequestExecution();
        let release!: (queue: {
            seedVideoId: string;
            playlistId: null;
            tracks: ReturnType<typeof radioTrack>[];
        }) => void;
        const hung = new Promise<{
            seedVideoId: string;
            playlistId: null;
            tracks: ReturnType<typeof radioTrack>[];
        }>((resolve) => {
            release = resolve;
        });
        const getRadio = jest.fn((seedVideoId: string) =>
            seedVideoId === "seed-a"
                ? hung
                : Promise.resolve({
                      seedVideoId,
                      playlistId: null,
                      tracks: [radioTrack("survivor")],
                  }),
        );
        const service = createService({
            loadSignals: async () => ({
                ...emptySignals(),
                likedTracks: [storedTrack("seed-a"), storedTrack("seed-b")],
            }),
            getRadio,
            getListenBrainzCandidates: async () => [storedTrack("external")],
        });
        let result: Awaited<ReturnType<typeof service.getHomeFeed>> | undefined;
        const pending = execution.run(() =>
            service.getHomeFeed("user-1", 12, { surface: "wave", execution }),
        );
        void pending.then((value) => {
            result = value;
        });
        try {
            await jest.advanceTimersByTimeAsync(6_499);
            expect(getRadio).toHaveBeenCalledTimes(2);
            expect(result).toBeUndefined();
            await jest.advanceTimersByTimeAsync(2);
            expect(result).toEqual(
                expect.objectContaining({
                    degraded: true,
                    reason: "provider_partial_failure",
                    degradedSources: ["youtube-radio"],
                    seedCount: 2,
                }),
            );
            expect(result!.shelves.discovery.map((track) => track.id)).toEqual(
                expect.arrayContaining(["yt:survivor", "yt:external"]),
            );
        } finally {
            release({ seedVideoId: "seed-a", playlistId: null, tracks: [] });
            await pending.catch(() => {});
            execution.dispose();
            jest.useRealTimers();
        }
    });

    it("returns existing shelves and reports provider unavailable when every radio call fails", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            recentPlays: [storedTrack("recent")],
        }));
        const getRadio = jest.fn(async () => {
            throw new Error("provider offline");
        });
        const service = createService({
            loadSignals,
            getRadio,
        });

        const result = await service.getHomeFeed("user-1", 12);

        expect(result.shelves.listenAgain).toHaveLength(1);
        expect(result.shelves.discovery).toEqual([]);
        expect(result.degraded).toBe(true);
        expect(result.reason).toBe("provider_unavailable");
        expect(result.seedCount).toBe(1);
    });

    it("reports provider unavailable when every radio queue is genuinely empty", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            likedTracks: [storedTrack("seed")],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [],
        }));
        const service = createService({ loadSignals, getRadio });

        const result = await service.getHomeFeed("user-1", 12);

        expect(result.shelves.discovery).toEqual([]);
        expect(result.degraded).toBe(true);
        expect(result.reason).toBe("provider_unavailable");
        expect(result.seedCount).toBe(1);
    });

    it("returns insufficient_signals without calling the provider when the user has no remote signals", async () => {
        const loadSignals = jest.fn(async () => emptySignals());
        const getRadio = jest.fn();
        const service = createService({
            loadSignals,
            getRadio,
        });

        const result = await service.getHomeFeed("user-1", 12);

        expect(getRadio).not.toHaveBeenCalled();
        expect(result).toEqual({
            shelves: { listenAgain: [], quickPicks: [], discovery: [] },
            degraded: false,
            reason: "insufficient_signals",
            seedCount: 0,
            nextCursor: 1,
            degradedSources: [],
        });
    });

    it("does not seed recommendations from a persisted canonical remote dislike", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            likedTracks: [storedTrack("excluded-seed")],
        }));
        const getRadio = jest.fn();
        const loadDislikedEntityIds = jest.fn(async () => ["yt:excluded-seed"]);
        const service = createService({
            loadSignals,
            getRadio,
            loadDislikedEntityIds,
        });

        const result = await service.getHomeFeed("user-1", 12);

        expect(result.shelves.quickPicks).toEqual([]);
        expect(result.shelves.discovery).toEqual([]);
        expect(result.reason).toBe("insufficient_signals");
        expect(getRadio).not.toHaveBeenCalled();
        expect(loadDislikedEntityIds).toHaveBeenCalledWith("user-1", [
            "yt:excluded-seed",
        ]);
    });

    it("checks exact provider candidates so an older persisted dislike cannot reappear", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            likedTracks: [storedTrack("seed")],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [radioTrack("older-dislike"), radioTrack("allowed")],
        }));
        const loadDislikedEntityIds = jest.fn(
            async (_userId: string, canonicalIds: string[]) =>
                canonicalIds.includes("yt:older-dislike")
                    ? ["yt:older-dislike"]
                    : [],
        );
        const service = createService({
            loadSignals,
            getRadio,
            loadDislikedEntityIds,
        });

        const result = await service.getHomeFeed("user-1", 12);

        expect(result.shelves.discovery.map((track) => track.id)).toEqual([
            "yt:allowed",
        ]);
        expect(loadDislikedEntityIds).toHaveBeenCalledWith(
            "user-1",
            expect.arrayContaining(["yt:older-dislike", "yt:allowed"]),
        );
    });

    it("keeps concurrent user feeds isolated and forwards each user id to the signal source", async () => {
        const loadSignals = jest.fn(async (userId: string) => ({
            ...emptySignals(),
            likedTracks: [storedTrack(`${userId}-seed`)],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [radioTrack(`${seedVideoId}-discovery`)],
        }));
        const service = createService({
            loadSignals,
            getRadio,
        });

        const [first, second] = await Promise.all([
            service.getHomeFeed("alice", 12),
            service.getHomeFeed("bob", 12),
        ]);

        expect(loadSignals).toHaveBeenCalledWith("alice");
        expect(loadSignals).toHaveBeenCalledWith("bob");
        expect(first.shelves.quickPicks[0].id).toBe("yt:alice-seed");
        expect(first.shelves.discovery[0].id).toBe("yt:alice-seed-discovery");
        expect(second.shelves.quickPicks[0].id).toBe("yt:bob-seed");
        expect(second.shelves.discovery[0].id).toBe("yt:bob-seed-discovery");
    });

    it("scopes every persisted signal query to the requested user", async () => {
        mockPrisma.play.findMany.mockResolvedValueOnce([]);
        mockPrisma.likedRemoteTrack.findMany.mockResolvedValueOnce([
            { trackYtMusicId: "row-isolated-signal" },
        ]);
        mockPrisma.playlistItem.findMany.mockResolvedValueOnce([
            { trackYtMusicId: "row-isolated-signal" },
            { trackYtMusicId: "missing" },
            { trackYtMusicId: "" },
        ]);
        mockPrisma.trackYtMusic.findMany
            .mockReset()
            .mockResolvedValue([
                storedTrack("isolated-signal"),
                storedTrack("legacy-empty-id", { id: "" }),
            ]);
        mockPrisma.userSettings.findUnique.mockResolvedValueOnce({
            tasteProfile: {
                genres: ["Rock"],
                artists: ["Signal Artist", "Other Artist"],
                seedTracks: [storedTrack("profile-seed")],
            },
        });
        mockPrisma.dislikedEntity.findMany.mockResolvedValue([]);
        mockPrisma.scrobbleConnection.findUnique.mockResolvedValue(null);
        mockDefaultGetRadio.mockResolvedValue({
            playlistId: null,
            seedVideoId: "isolated-signal",
            tracks: [],
        });

        await personalizedCatalogService.getHomeFeed("isolated-user", 12, {
            mood: "focus",
            surface: "wave",
        });
        expect(mockDefaultSearch).not.toHaveBeenCalled();
        expect(mockPrisma.trackYtMusic.findMany).toHaveBeenCalledTimes(1);
        expect(mockPrisma.trackYtMusic.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: { in: ["row-isolated-signal", "missing", ""] } },
            }),
        );

        expect(mockPrisma.play.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ userId: "isolated-user" }),
            }),
        );
        expect(mockPrisma.likedRemoteTrack.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ userId: "isolated-user" }),
            }),
        );
        expect(mockPrisma.playlistItem.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    playlist: { is: { userId: "isolated-user" } },
                }),
            }),
        );
        expect(mockPrisma.userSettings.findUnique).toHaveBeenCalledWith({
            where: { userId: "isolated-user" },
            select: { tasteProfile: true },
        });
        expect(mockPrisma.dislikedEntity.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    userId: "isolated-user",
                    entityType: "track",
                    entityId: {
                        in: expect.arrayContaining([
                            "yt:isolated-signal",
                            "yt:legacy-empty-id",
                            "yt:profile-seed",
                        ]),
                    },
                }),
            }),
        );
        expect(mockDefaultGetRadio).toHaveBeenCalledWith("isolated-signal", 36);
    });

    it("uses safe metadata defaults while preserving a canonical playable YouTube identity", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            likedTracks: [storedTrack("seed")],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [
                radioTrack("sparse", {
                    title: " ",
                    artist: " ",
                    artists: [],
                    album: " ",
                    duration: Number.NaN,
                    thumbnailUrl: null,
                }),
            ],
        }));
        const service = createService({
            loadSignals,
            getRadio,
        });

        const result = await service.getHomeFeed("user-1", 12);

        expect(result.shelves.discovery[0]).toEqual(
            expect.objectContaining({
                id: "yt:sparse",
                title: "Unknown Track",
                duration: 0,
                streamSource: "youtube",
                youtubeVideoId: "sparse",
                artist: { id: null, name: "Unknown Artist" },
                album: expect.objectContaining({
                    title: "Single",
                    coverArt: "https://i.ytimg.com/vi/sparse/hqdefault.jpg",
                }),
                provider: { tidalTrackId: null, youtubeVideoId: "sparse" },
            }),
        );
    });

    it("skips malformed provider rows without discarding valid radio tracks", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            likedTracks: [storedTrack("seed")],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [
                null as unknown as ReturnType<typeof radioTrack>,
                radioTrack("valid"),
            ],
        }));
        const service = createService({
            loadSignals,
            getRadio,
        });

        const result = await service.getHomeFeed("user-1", 12);

        expect(result.shelves.discovery.map((track) => track.id)).toEqual([
            "yt:valid",
        ]);
    });

    it("enforces the requested provider result bound even if the provider returns extra rows", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            likedTracks: [storedTrack("seed")],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [
                ...Array.from(
                    { length: 12 },
                    () => null as unknown as ReturnType<typeof radioTrack>,
                ),
                radioTrack("outside-requested-bound"),
            ],
        }));
        const service = createService({
            loadSignals,
            getRadio,
        });

        const result = await service.getHomeFeed("user-1", 1);

        expect(getRadio).toHaveBeenCalledWith("seed", 12);
        expect(result.shelves.discovery).toEqual([]);
    });

    it("launches at most three distinct radio seeds", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            likedTracks: Array.from({ length: 8 }, (_, index) =>
                storedTrack(`seed-${index}`),
            ),
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [],
        }));
        const service = createService({
            loadSignals,
            getRadio,
        });

        const result = await service.getHomeFeed("user-1", 12);

        expect(getRadio).toHaveBeenCalledTimes(3);
        expect(result.seedCount).toBe(3);
    });

    it("selects one eligible seed per signal source before filling remaining slots", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            recentPlays: [storedTrack("recent")],
            likedTracks: [
                storedTrack("recent"),
                storedTrack("disliked"),
                ...Array.from({ length: 61 }, (_, index) =>
                    storedTrack(`liked-${index}`),
                ),
            ],
            playlistTracks: [storedTrack("playlist")],
            dislikedEntityIds: ["yt:disliked"],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [],
        }));
        const service = createService({ loadSignals, getRadio });

        await service.getHomeFeed("user-1", 12);

        expect(getRadio.mock.calls.map(([seedVideoId]) => seedVideoId)).toEqual(
            ["recent", "liked-0", "playlist"],
        );
    });

    it("rotates provider seeds and excludes the already queued tracks from every returned shelf", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            likedTracks: [storedTrack("liked-0"), storedTrack("liked-1")],
            recentPlays: [storedTrack("recent-0"), storedTrack("recent-1")],
            playlistTracks: [
                storedTrack("playlist-0"),
                storedTrack("playlist-1"),
            ],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [radioTrack("queued"), radioTrack(`${seedVideoId}-fresh`)],
        }));
        const service = createService({ loadSignals, getRadio });

        const result = await service.getHomeFeed("user-1", 12, {
            cursor: 1,
            excludeVideoIds: ["liked-1", "recent-1", "playlist-1", "queued"],
        });

        expect(getRadio.mock.calls.map(([seedVideoId]) => seedVideoId)).toEqual(
            ["recent-1", "liked-1", "playlist-1"],
        );
        expect(result.nextCursor).toBe(2);
        expect(result.shelves.listenAgain).not.toEqual(
            expect.arrayContaining([
                expect.objectContaining({ youtubeVideoId: "recent-1" }),
            ]),
        );
        expect(result.shelves.quickPicks).not.toEqual(
            expect.arrayContaining([
                expect.objectContaining({ youtubeVideoId: "liked-1" }),
                expect.objectContaining({ youtubeVideoId: "playlist-1" }),
            ]),
        );
        expect(
            Object.values(result.shelves)
                .flat()
                .map((track) => track.youtubeVideoId),
        ).not.toContain("queued");
        expect(result.shelves.discovery.map((track) => track.id)).toEqual([
            "yt:recent-1-fresh",
            "yt:liked-1-fresh",
            "yt:playlist-1-fresh",
        ]);
    });

    it("interleaves radio queues for a playlist-only profile before applying the discovery limit", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            playlistTracks: [
                storedTrack("spotify-seed-1"),
                storedTrack("spotify-seed-2"),
                storedTrack("spotify-seed-3"),
            ],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: Array.from({ length: 6 }, (_, index) =>
                radioTrack(`${seedVideoId}-radio-${index}`),
            ),
        }));
        const service = createService({ loadSignals, getRadio });

        const result = await service.getHomeFeed("user-1", 6);

        expect(result.shelves.discovery.map((track) => track.id)).toEqual([
            "yt:spotify-seed-1-radio-0",
            "yt:spotify-seed-2-radio-0",
            "yt:spotify-seed-3-radio-0",
            "yt:spotify-seed-1-radio-1",
            "yt:spotify-seed-2-radio-1",
            "yt:spotify-seed-3-radio-1",
        ]);
    });

    it("advances each radio queue to its next globally eligible track before yielding the turn", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            playlistTracks: [
                storedTrack("spotify-seed-1"),
                storedTrack("spotify-seed-2"),
                storedTrack("spotify-seed-3"),
            ],
        }));
        const sharedTracks = Array.from({ length: 6 }, (_, index) =>
            radioTrack(`shared-${index + 1}`),
        );
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks:
                seedVideoId === "spotify-seed-1"
                    ? [radioTrack(seedVideoId), ...sharedTracks]
                    : [
                          radioTrack(seedVideoId),
                          ...sharedTracks.slice(0, 5),
                          radioTrack(`${seedVideoId}-unique`),
                      ],
        }));
        const service = createService({ loadSignals, getRadio });

        const result = await service.getHomeFeed("user-1", 6);

        expect(result.shelves.discovery.map((track) => track.id)).toEqual([
            "yt:shared-1",
            "yt:shared-2",
            "yt:shared-3",
            "yt:shared-4",
            "yt:shared-5",
            "yt:spotify-seed-3-unique",
        ]);
    });

    it("does not seed Wave from an early skip unless a stronger positive signal exists", async () => {
        const skippedTrack = storedTrack("skipped-seed");
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            recentPlays: [skippedTrack],
            playbackSignals: [
                playbackSignal("skipped-seed", "skipped", {
                    track: skippedTrack,
                }),
            ],
        }));
        const getRadio = jest.fn();
        const service = createService({ loadSignals, getRadio });

        const result = await service.getHomeFeed("user-1", 12);

        expect(getRadio).not.toHaveBeenCalled();
        expect(result.reason).toBe("insufficient_signals");
        expect(result.shelves.listenAgain).toEqual([]);
    });

    it.each([
        [null, null],
        [null, 100],
        [0.6, null],
    ])(
        "does not invent an early skip from ratio=%s seconds=%s",
        async (completionRatio, listenedSeconds) => {
            const track = storedTrack("playlist-seed");
            const getRadio = jest.fn(async (seedVideoId: string) => ({
                playlistId: null,
                seedVideoId,
                tracks: [],
            }));
            const service = createService({
                loadSignals: async () => ({
                    ...emptySignals(),
                    playlistTracks: [track],
                    playbackSignals: [
                        playbackSignal(track.videoId, "skipped", {
                            track,
                            completionRatio,
                            listenedSeconds,
                        }),
                    ],
                }),
                getRadio,
            });
            await service.getHomeFeed("user-1", 12);
            expect(getRadio).toHaveBeenCalledWith(
                track.videoId,
                expect.any(Number),
            );
        },
    );

    it("treats a measured near-complete skip as positive listening", async () => {
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [],
        }));
        const service = createService({
            loadSignals: async () => ({
                ...emptySignals(),
                recentPlays: [storedTrack("finished")],
                playbackSignals: [
                    playbackSignal("finished", "skipped", {
                        completionRatio: 0.95,
                        listenedSeconds: 171,
                    }),
                ],
            }),
            getRadio,
        });
        await service.getHomeFeed("user-1", 12);
        expect(getRadio).toHaveBeenCalledWith("finished", expect.any(Number));
    });

    it("does not treat a provider playback failure as evidence of user taste", async () => {
        const failedTrack = storedTrack("failed-start");
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            recentPlays: [failedTrack],
            playbackSignals: [
                playbackSignal("failed-start", "failed", {
                    track: failedTrack,
                    listenedSeconds: 180,
                    completionRatio: 1,
                }),
            ],
        }));
        const getRadio = jest.fn();
        const service = createService({ loadSignals, getRadio });

        const result = await service.getHomeFeed("user-1", 12);

        expect(getRadio).not.toHaveBeenCalled();
        expect(result.shelves.listenAgain).toEqual([]);
    });

    it("uses completions and repeats to rank stronger radio seeds first", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            recentPlays: [storedTrack("legacy"), storedTrack("repeat")],
            playbackSignals: [
                playbackSignal("repeat", "completed"),
                playbackSignal("repeat", "completed", {
                    playedAt: new Date("2026-08-29T09:00:00.000Z"),
                }),
            ],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [radioTrack(`${seedVideoId}-candidate`)],
        }));
        const service = createService({ loadSignals, getRadio });

        await service.getHomeFeed("user-1", 12);

        expect(getRadio.mock.calls[0][0]).toBe("repeat");
    });

    it("keeps unheard songs by liked artists eligible without an unknown-artist bonus", async () => {
        const affinityTrack = storedTrack("affinity-seed", {
            artist: "Affinity Artist",
        });
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            recentPlays: [affinityTrack],
            likedTracks: [affinityTrack],
            playbackSignals: [
                playbackSignal("affinity-seed", "completed", {
                    track: affinityTrack,
                }),
            ],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [
                radioTrack("unseen", { artist: "Unseen Artist" }),
                radioTrack("familiar", { artist: "Affinity Artist" }),
            ],
        }));
        const service = createService({ loadSignals, getRadio });

        const [forYou, fresh, familiar] = await Promise.all([
            service.getHomeFeed("user-1", 12, { mode: "for-you" }),
            service.getHomeFeed("user-1", 12, { mode: "new" }),
            service.getHomeFeed("user-1", 12, { mode: "familiar" }),
        ]);

        expect(forYou.shelves.discovery[0].id).toBe("yt:familiar");
        expect(fresh.shelves.discovery.map((track) => track.id)).toEqual([
            "yt:familiar",
            "yt:unseen",
        ]);
        expect(familiar.shelves.discovery[0].id).toBe("yt:familiar");
    });

    it("keeps mood candidates personalized instead of inserting generic mood search results", async () => {
        const affinityTrack = storedTrack("affinity-seed", {
            artist: "Affinity Artist",
        });
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            likedTracks: [affinityTrack],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [
                radioTrack("familiar", { artist: "Affinity Artist" }),
                radioTrack("unseen", { artist: "Unseen Artist" }),
            ],
        }));
        const service = createService({
            loadSignals,
            getRadio,
        });

        const result = await service.getHomeFeed("user-1", 12, {
            mode: "new",
            mood: "focus",
        });

        expect(result.shelves.discovery.map((track) => track.id)).toEqual([
            "yt:familiar",
            "yt:unseen",
        ]);
    });

    it("uses different personal seed priorities for Favorites and Forgotten", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            recentPlays: [storedTrack("recent")],
            likedTracks: [storedTrack("liked")],
            playlistTracks: [storedTrack("playlist")],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [radioTrack(`${seedVideoId}-candidate`)],
        }));
        const service = createService({ loadSignals, getRadio });

        const favorites = await service.getHomeFeed("user-1", 12, {
            mood: "favorites",
        });
        const forgotten = await service.getHomeFeed("user-1", 12, {
            mood: "forgotten",
        });

        expect(favorites.shelves.discovery[0].id).toBe("yt:liked-candidate");
        expect(forgotten.shelves.discovery[0].id).toBe("yt:playlist-candidate");
    });

    it("does not treat an artist known only from an explicit skip as familiar", async () => {
        const skippedTrack = storedTrack("skipped-seed", {
            artist: "Skipped Artist",
        });
        const positiveSeed = storedTrack("positive-seed", {
            artist: "Positive Artist",
        });
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            recentPlays: [skippedTrack],
            likedTracks: [positiveSeed],
            playbackSignals: [
                playbackSignal("skipped-seed", "skipped", {
                    track: skippedTrack,
                }),
            ],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [
                radioTrack("skipped-artist-candidate", {
                    artist: "Skipped Artist",
                }),
                radioTrack("unseen-artist-candidate", {
                    artist: "Unseen Artist",
                }),
            ],
        }));
        const service = createService({ loadSignals, getRadio });

        const result = await service.getHomeFeed("user-1", 12, {
            mode: "familiar",
        });

        expect(result.shelves.discovery[0].id).toBe(
            "yt:unseen-artist-candidate",
        );
    });

    it("keeps one artist from monopolizing the beginning of a Wave", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            likedTracks: [storedTrack("seed")],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [
                radioTrack("same-1", { artist: "Same Artist" }),
                radioTrack("same-2", { artist: "Same Artist" }),
                radioTrack("same-3", { artist: "Same Artist" }),
                radioTrack("other", { artist: "Other Artist" }),
            ],
        }));
        const service = createService({ loadSignals, getRadio });

        const result = await service.getHomeFeed("user-1", 4);

        expect(
            result.shelves.discovery
                .slice(0, 2)
                .map((track) => track.artist.name),
        ).toEqual(["Same Artist", "Other Artist"]);
    });

    it("isolates optional ListenBrainz failures from the base YouTube Music Wave", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            likedTracks: [storedTrack("seed")],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [radioTrack("youtube-candidate")],
        }));
        const getListenBrainzCandidates = jest.fn(async () => {
            throw new Error("ListenBrainz unavailable");
        });
        const service = createService({
            loadSignals,
            getRadio,
            getListenBrainzCandidates,
        });

        const result = await service.getHomeFeed("user-1", 12);

        expect(result.shelves.discovery.map((track) => track.id)).toEqual([
            "yt:youtube-candidate",
        ]);
        expect(result.degraded).toBe(true);
        expect(result.reason).toBe("provider_partial_failure");
        expect(result.degradedSources).toEqual(["listenbrainz"]);
    });

    it("blends playable optional ListenBrainz candidates into provider discovery", async () => {
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            likedTracks: [storedTrack("seed")],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [radioTrack("youtube-candidate")],
        }));
        const getListenBrainzCandidates = jest.fn(async () => [
            storedTrack("listenbrainz-candidate", {
                artist: "External Artist",
            }),
        ]);
        const service = createService({
            loadSignals,
            getRadio,
            getListenBrainzCandidates,
        });

        const result = await service.getHomeFeed("user-1", 12);

        expect(result.shelves.discovery.map((track) => track.id)).toEqual(
            expect.arrayContaining([
                "yt:youtube-candidate",
                "yt:listenbrainz-candidate",
            ]),
        );
        expect(getListenBrainzCandidates).toHaveBeenCalledWith("user-1", 12, 0);
    });

    it("uses taste seeds as moderate Quick Pick and radio signals without pretending they were played or liked", async () => {
        const tasteSeed = storedTrack("taste-seed", {
            artist: "Chosen Artist",
        });
        const loadSignals = jest.fn(async () => ({
            ...emptySignals(),
            tasteSeedTracks: [tasteSeed],
        }));
        const getRadio = jest.fn(async (seedVideoId: string) => ({
            playlistId: null,
            seedVideoId,
            tracks: [radioTrack("taste-discovery")],
        }));
        const service = createService({ loadSignals, getRadio });

        const result = await service.getHomeFeed("new-account", 12);

        expect(result.shelves.listenAgain).toEqual([]);
        expect(result.shelves.quickPicks.map((track) => track.id)).toEqual([
            "yt:taste-seed",
        ]);
        expect(result.shelves.discovery.map((track) => track.id)).toEqual([
            "yt:taste-discovery",
        ]);
        expect(getRadio).toHaveBeenCalledWith("taste-seed", 36);
    });

    it("loads recent persisted dislikes so another song by that artist is excluded", async () => {
        const seed = storedTrack("seed", { artist: "Seed Artist" });
        const disliked = [
            storedTrack("disliked-1", { artist: "Flood Artist" }),
            storedTrack("disliked-2", { artist: "Flood Artist" }),
        ];
        mockPrisma.play.findMany.mockReset().mockResolvedValue([]);
        mockPrisma.likedRemoteTrack.findMany
            .mockReset()
            .mockResolvedValue([{ trackYtMusicId: seed.id }]);
        mockPrisma.playlistItem.findMany.mockReset().mockResolvedValue([]);
        mockPrisma.userSettings.findUnique.mockReset().mockResolvedValue(null);
        mockPrisma.trackYtMusic.findMany
            .mockReset()
            .mockImplementation(
                async ({ where }: { where: Record<string, unknown> }) =>
                    where.videoId ? disliked : [seed],
            );
        mockPrisma.dislikedEntity.findMany
            .mockReset()
            .mockImplementation(
                async ({ where }: { where: Record<string, unknown> }) =>
                    where.dislikedAt
                        ? disliked.map((track) => ({
                              entityId: `yt:${track.videoId}`,
                          }))
                        : [],
            );
        mockPrisma.scrobbleConnection.findUnique.mockResolvedValue(null);
        mockDefaultGetRadio.mockReset().mockResolvedValue({
            playlistId: null,
            seedVideoId: "seed",
            tracks: [
                radioTrack("another-by-flood", { artist: "Flood Artist" }),
                radioTrack("other", { artist: "Other Artist" }),
            ],
        });

        const result = await personalizedCatalogService.getHomeFeed(
            "listener-with-dislikes",
            12,
            { surface: "made-for-you" },
        );
        expect(
            result.shelves.discovery.map((track) => track.youtubeVideoId),
        ).toEqual(["other"]);
    });

    it("uses the first persisted dislike to demote another recording without an artist-wide ban", async () => {
        const seed = storedTrack("seed", { artist: "Seed Artist" });
        const rejected = storedTrack("rejected", { artist: "Rejected Artist" });
        mockPrisma.play.findMany.mockReset().mockResolvedValue([]);
        mockPrisma.likedRemoteTrack.findMany
            .mockReset()
            .mockResolvedValue([{ trackYtMusicId: seed.id }]);
        mockPrisma.playlistItem.findMany.mockReset().mockResolvedValue([]);
        mockPrisma.userSettings.findUnique.mockReset().mockResolvedValue(null);
        mockPrisma.trackYtMusic.findMany
            .mockReset()
            .mockImplementation(
                async ({ where }: { where: Record<string, unknown> }) =>
                    where.videoId ? [rejected] : [seed],
            );
        mockPrisma.dislikedEntity.findMany
            .mockReset()
            .mockImplementation(
                async ({ where }: { where: Record<string, unknown> }) =>
                    where.dislikedAt ? [{ entityId: "yt:rejected" }] : [],
            );
        mockPrisma.scrobbleConnection.findUnique.mockResolvedValue(null);
        mockDefaultGetRadio.mockReset().mockResolvedValue({
            playlistId: null,
            seedVideoId: "seed",
            tracks: [
                radioTrack("another-rejected", { artist: "Rejected Artist" }),
                radioTrack("neutral", { artist: "Neutral Artist" }),
            ],
        });
        const result = await personalizedCatalogService.getHomeFeed(
            "first-dislike-owner",
            12,
            { surface: "wave" },
        );
        expect(result.shelves.discovery.map((track) => track.id)).toEqual([
            "yt:neutral",
            "yt:another-rejected",
        ]);
    });
});
