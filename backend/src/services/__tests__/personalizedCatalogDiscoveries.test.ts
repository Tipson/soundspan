jest.mock("../youtubeMusic", () => ({ ytMusicService: {} }));
jest.mock("../../utils/db", () => ({ prisma: {} }));
jest.mock("../recommendations/listenBrainzAdapter", () => ({
    listenBrainzRecommendationAdapter: {},
}));

import {
    PersonalizedCatalogService,
    type PersonalizedCatalogSignals,
} from "../personalizedCatalog";
import { createRadioRequestExecution } from "../recommendations/radioRequestExecution";
import { cachedSingleflight } from "../../utils/singleflight";

function track(videoId: string, artist = `Artist ${videoId}`) {
    return {
        id: `row-${videoId}`,
        videoId,
        title: `Song ${videoId}`,
        artist,
        album: "Album",
        duration: 180,
        thumbnailUrl: null,
    };
}

function service(includeFresh: boolean) {
    const likedTracks = Array.from({ length: 4 }, (_, i) =>
        track(`liked-${i}`),
    );
    const signals: PersonalizedCatalogSignals = {
        recentPlays: [],
        likedTracks,
        playlistTracks: [],
        dislikedEntityIds: [],
    };
    return new PersonalizedCatalogService({
        loadSignals: async () => signals,
        loadDislikedEntityIds: async () => [],
        getRadio: jest.fn().mockResolvedValue({
            tracks: [
                likedTracks[3],
                ...(includeFresh
                    ? [track("unheard", likedTracks[0].artist)]
                    : []),
            ],
        }),
        getListenBrainzCandidates: async () => [],
    });
}

it("keeps a ready Wave seed when another radio fill stalls", async () => {
    jest.useFakeTimers();
    const execution = createRadioRequestExecution();
    try {
        const fill = jest.fn(async () => {
            await new Promise((resolve) => setTimeout(resolve, 14_000));
            return { tracks: [track("late")] };
        });
        const shared = cachedSingleflight(fill, 60_000);
        const getRadio = jest
            .fn()
            .mockResolvedValueOnce({ tracks: [track("fresh")] })
            .mockImplementation(shared);
        const catalog = new PersonalizedCatalogService({
            loadSignals: async () => ({
                recentPlays: [],
                likedTracks: [track("one"), track("two"), track("three")],
                playlistTracks: [],
                dislikedEntityIds: [],
            }),
            loadDislikedEntityIds: async () => [],
            getRadio,
            getListenBrainzCandidates: async () => [],
        });
        const pending = execution.run(() =>
            catalog.getHomeFeed("listener", 3, { surface: "wave", execution }),
        );
        const ready = jest.fn();
        void pending.then(ready, ready);
        await jest.advanceTimersByTimeAsync(6_499);
        expect(ready).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        expect(ready).toHaveBeenCalledTimes(1);
        expect(ready.mock.calls[0][0]).toMatchObject({
            shelves: { discovery: [{ youtubeVideoId: "fresh" }] },
            degradedSources: ["youtube-radio"],
        });
        execution.dispose();
        const otherListener = shared();
        await jest.advanceTimersByTimeAsync(7_500);
        await expect(otherListener).resolves.toEqual({ tracks: [track("late")] });
        expect(await shared()).toBe(await otherListener);
        expect(fill).toHaveBeenCalledTimes(1);
    } finally {
        execution.dispose();
        jest.useRealTimers();
    }
});

describe("Discoveries never backfills with a known recording", () => {
    it("supports 40 internal weekly discoveries while keeping the home limit at 25", async () => {
        const catalog = new PersonalizedCatalogService({
            loadSignals: async () => ({
                recentPlays: [],
                likedTracks: [track("seed")],
                playlistTracks: [],
                dislikedEntityIds: [],
            }),
            loadDislikedEntityIds: async () => [],
            getRadio: async () => ({
                playlistId: null,
                seedVideoId: "seed",
                tracks: Array.from({ length: 50 }, (_, i) => ({
                    ...track(`fresh-${i}`, `Artist ${Math.floor(i / 2)}`),
                    artists: [],
                })),
            }),
            getListenBrainzCandidates: async () => [],
        });
        expect(
            (
                await catalog.getHomeFeed("listener", 40, {
                    mode: "new",
                    surface: "weekly",
                })
            ).shelves.discovery,
        ).toHaveLength(40);
        await expect(
            catalog.getHomeFeed("listener", 40, {
                mode: "new",
                surface: "home",
            }),
        ).rejects.toThrow(RangeError);
    });
    it("allows an unheard song by a saved artist, but not another saved song", async () => {
        const result = await service(true).getHomeFeed("listener", 2, {
            mode: "new",
        });
        expect(result.shelves.discovery.map((t) => t.youtubeVideoId)).toEqual([
            "unheard",
        ]);
    });

    it("ranks new songs by a repeatedly skipped artist after neutral candidates", async () => {
        const catalog = new PersonalizedCatalogService({
            loadSignals: async () => ({
                recentPlays: [],
                likedTracks: [track("liked-seed", "Liked Artist")],
                playlistTracks: [],
                dislikedEntityIds: [],
                playbackSignals: [
                    {
                        track: track("skipped", "Rejected Artist"),
                        outcome: "skipped",
                        listenedSeconds: 5,
                        completionRatio: 0.03,
                        playedAt: new Date("2026-10-13T10:00:00Z"),
                        waveMode: "new",
                    },
                ],
            }),
            loadDislikedEntityIds: async () => [],
            getRadio: async () => ({
                playlistId: null,
                seedVideoId: "liked-seed",
                tracks: [
                    {
                        ...track("rejected-new", "Rejected Artist"),
                        artists: [],
                    },
                    { ...track("neutral-new", "Neutral Artist"), artists: [] },
                ],
            }),
            getListenBrainzCandidates: async () => [],
        });
        const result = await catalog.getHomeFeed("listener", 2, {
            mode: "new",
        });
        expect(result.shelves.discovery.map((t) => t.youtubeVideoId)).toEqual([
            "neutral-new",
            "rejected-new",
        ]);
    });

    it("returns an empty discovery lane when the provider only has known songs", async () => {
        const result = await service(false).getHomeFeed("listener", 2, {
            mode: "new",
        });
        expect(result.shelves.discovery).toEqual([]);
    });

    it("preserves known recordings in Familiar mode", async () => {
        const result = await service(false).getHomeFeed("listener", 2, {
            mode: "familiar",
        });
        expect(result.shelves.discovery.map((t) => t.youtubeVideoId)).toEqual([
            "liked-3",
        ]);
    });
});
