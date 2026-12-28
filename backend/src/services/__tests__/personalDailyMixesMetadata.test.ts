jest.mock("../youtubeMusic", () => ({ ytMusicService: {} }));
jest.mock("../lastfm", () => ({ lastFmService: {} }));
jest.mock("../../utils/db", () => ({
    prisma: {
        trackYtMusic: { createMany: jest.fn() },
        recommendationGeneration: { create: jest.fn() },
    },
}));
jest.mock("../../utils/logger", () => {
    const logger = { warn: jest.fn(), child: jest.fn() };
    logger.child.mockReturnValue(logger);
    return { logger };
});

import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import {
    PersonalDailyMixService,
    personalDailyMixService,
} from "../personalDailyMixes";

const insert = prisma.trackYtMusic.createMany as jest.Mock;
const generation = prisma.recommendationGeneration.create as jest.Mock;
const song = {
    videoId: "J8e6V6t9Fhw",
    title: "Андерграунд",
    artist: "Йорш",
    duration: 180,
    album: "Album",
    thumbnailUrl: "https://example.com/cover.jpg",
};

function service() {
    return new PersonalDailyMixService({
        ...personalDailyMixService["dependencies"],
        nativeCandidates: undefined,
        loadDislikeAdmission: undefined,
        loadDirections: async () => [
            { key: "rock", label: "Rock", query: "rock" },
        ],
        loadFamiliar: async () => [],
        loadRecentlyPlayed: async () => [],
        searchSongs: async () => [song],
        getRadio: async () =>
            Array.from({ length: 20 }, (_, i) => ({
                ...song,
                videoId: `short-${i}`,
            })),
        loadDislikedIds: async () => new Set(),
        loadDislikeState: async () => "none",
        loadSuppressedArtistKeys: async () => new Set(),
        now: () => new Date("2026-12-28T12:00:00Z"),
    });
}

beforeEach(() => {
    jest.clearAllMocks();
    generation.mockResolvedValue({ id: "generation" });
    insert.mockResolvedValue({ count: 1 });
});

it("waits for one insert-only metadata batch before serving the daily mix", async () => {
    let release!: () => void;
    insert.mockReturnValueOnce(
        new Promise<void>((resolve) => {
            release = resolve;
        }),
    );
    const served = jest.fn();
    const result = service().getMixes("account").then(served);
    await new Promise((resolve) => setImmediate(resolve));
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledWith({ data: [song], skipDuplicates: true });
    expect(served).not.toHaveBeenCalled();
    release();
    await result;
    expect(served).toHaveBeenCalledTimes(1);
});

it("keeps exposures on write failure and retries only valid unique YouTube tracks on cache hits", async () => {
    const daily = service();
    insert.mockRejectedValueOnce(new Error("unavailable"));
    const first = await daily.getMixes("account");
    const mix = first.mixes[0];
    expect(mix.generationId).toBe("generation");
    expect(generation.mock.calls[0][0].data.exposures.create).toHaveLength(21);
    expect(logger.warn).toHaveBeenCalled();
    const track = mix.tracks.find((row) => row.id === `yt:${song.videoId}`)!;
    // Exercise malformed and mixed-source entries at the cached response boundary.
    mix.tracks.push(
        track,
        {
            ...track,
            youtubeVideoId: "-2VOyo65N5U",
            title: "Second",
        } as typeof track,
        ...[
            { source: "vk" },
            { source: "yandex" },
            { title: " " },
            { artist: { name: "\t" } },
            { duration: 0 },
            { duration: NaN },
            { youtubeVideoId: "bad!bad!bad" },
        ].map(
            (fields, i) =>
                ({
                    ...track,
                    youtubeVideoId: `abcdefghij${i}`,
                    ...fields,
                }) as typeof track,
        ),
    );
    const cached = await daily.getMixes("account");
    expect(cached.mixes[0].generationId).toBe("generation");
    expect(generation).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledTimes(2);
    expect(insert).toHaveBeenLastCalledWith({
        data: [{ ...song, videoId: "-2VOyo65N5U", title: "Second" }, song],
        skipDuplicates: true,
    });
});
