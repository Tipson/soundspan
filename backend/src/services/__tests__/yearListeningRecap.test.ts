import { getYearListeningRecap } from "../yearListeningRecap";
import { prisma } from "../../utils/db";

jest.mock("../../utils/db", () => ({
    prisma: { play: { findMany: jest.fn() } },
}));

const findMany = jest.mocked(prisma.play.findMany);
const firstDay = new Date("2026-01-01T00:00:00.000Z");
const beforeMidnight = new Date("2026-12-31T23:59:59.999Z");

beforeEach(() => findMany.mockReset());

function play(id: string, values: Record<string, unknown> = {}) {
    return {
        id,
        playedAt: firstDay,
        source: "LIBRARY",
        listenedSeconds: null,
        track: null,
        trackTidal: null,
        trackYtMusic: null,
        trackMusicSource: null,
        musicSourceRecording: null,
        ...values,
    };
}

test("aggregates an owner's whole calendar year, preserving measured-time coverage and source attribution", async () => {
    const track = {
        id: "local-track",
        title: "Трек",
        origin: "LOCAL",
        album: { artist: { name: "Группа" } },
    };
    findMany.mockResolvedValueOnce([
        play("local-a", { track, listenedSeconds: 30.5 }),
        play("local-b", { track, source: "DISCOVERY_KEPT" }),
        play("native", {
            source: "VK",
            listenedSeconds: 15.25,
            musicSourceRecording: {
                provider: "vk",
                id: "123_456",
                title: "Другая запись",
                artists: ["группа"],
                duration: 180,
                contentVersion: "unknown",
                preview: false,
            },
        }),
        play("youtube", {
            source: "YOUTUBE_MUSIC",
            listenedSeconds: 0,
            trackYtMusic: { id: "yt-track", title: "Видео", artist: "Солист" },
        }),
        play("lost", { source: "YANDEX", playedAt: beforeMidnight }),
    ] as never);

    const recap = await getYearListeningRecap("owner-id", 2026);

    expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
            where: {
                userId: "owner-id",
                playedAt: {
                    gte: firstDay,
                    lt: new Date("2027-01-01T00:00:00.000Z"),
                },
                OR: [{ outcome: null }, { outcome: { not: "failed" } }],
            },
            orderBy: [{ playedAt: "asc" }, { id: "asc" }],
        }),
    );
    expect(recap).toMatchObject({
        year: 2026,
        playCount: 5,
        measuredPlayCount: 3,
        listenedSeconds: 45.75,
        topArtists: [
            { name: "Группа", plays: 3 },
            { name: "Солист", plays: 1 },
        ],
        topTracks: [
            { title: "Трек", artist: "Группа", plays: 2 },
            { title: "Видео", artist: "Солист", plays: 1 },
            { title: "Другая запись", artist: "группа", plays: 1 },
        ],
        sources: [
            { source: "library", plays: 2, listenedSeconds: 30.5 },
            { source: "vk", plays: 1, listenedSeconds: 15.25 },
            { source: "yandex", plays: 1, listenedSeconds: 0 },
            { source: "youtube", plays: 1, listenedSeconds: 0 },
        ],
    });
});

test("continues after a full batch even when plays share a timestamp", async () => {
    const first = Array.from({ length: 500 }, (_, index) =>
        play(String(index).padStart(3, "0"), { playedAt: beforeMidnight }),
    );
    findMany
        .mockResolvedValueOnce(first as never)
        .mockResolvedValueOnce([
            play("500", { playedAt: beforeMidnight }),
        ] as never);

    expect(await getYearListeningRecap("owner-id", 2026)).toMatchObject({
        playCount: 501,
        measuredPlayCount: 0,
        listenedSeconds: 0,
        topTracks: [],
        topArtists: [],
    });
    expect(findMany.mock.calls[1][0]).toMatchObject({
        where: {
            AND: [
                {
                    OR: [
                        { playedAt: { gt: beforeMidnight } },
                        { playedAt: beforeMidnight, id: { gt: "499" } },
                    ],
                },
            ],
        },
    });
});

test("stops a disconnected request before processing another database page", async () => {
    const client = new AbortController();
    findMany.mockResolvedValueOnce(
        Array.from({ length: 500 }, (_, index) => play(String(index))) as never,
    );
    const pending = getYearListeningRecap("owner-id", 2026, client.signal);
    client.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(findMany).toHaveBeenCalledTimes(1);
});
