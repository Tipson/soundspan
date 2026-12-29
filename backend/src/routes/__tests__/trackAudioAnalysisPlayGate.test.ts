import express from "express";
import request from "supertest";
import { trackAudioAnalysisPlayedHandler } from "../../services/trackAudioAnalysisPlayGate";
import { prisma } from "../../utils/db";

jest.mock("../../utils/db", () => ({
    prisma: {
        track: { findMany: jest.fn() },
        trackYtMusic: { findMany: jest.fn() },
        trackMusicSource: { findMany: jest.fn() },
    },
}));
jest.mock("../../config", () => ({ config: { music: { musicPath: "" } } }));
jest.mock("../../services/musicSources/connections", () => ({
    loadMusicSourceAdapters: jest.fn(),
}));
jest.mock("../../services/youtubeDownload", () => ({
    youtubeDownloadService: { getVideoInfo: jest.fn() },
}));
jest.mock("music-metadata", () => ({ parseFile: jest.fn() }), {
    virtual: true,
});

const library = jest.mocked(prisma.track.findMany);
const youtube = jest.mocked(prisma.trackYtMusic.findMany);
const remote = jest.mocked(prisma.trackMusicSource.findMany);
const path = "/api/track-audio/analyses/played";
const app = express();
app.use(express.json());
app.post(path, trackAudioAnalysisPlayedHandler);

beforeEach(() => {
    jest.resetAllMocks();
    library.mockResolvedValue([]);
    youtube.mockResolvedValue([]);
    remote.mockResolvedValue([]);
});

test("returns only positive relation counts for exact target pairs, without duplicates or playback details", async () => {
    const shared = "12345678901";
    library.mockResolvedValue([
        { id: shared, _count: { plays: 4 } },
        { id: "known-without-a-play", _count: { plays: 0 } },
    ] as never);
    youtube.mockResolvedValue([
        { videoId: shared, _count: { plays: 2 } },
    ] as never);
    remote.mockResolvedValue([
        { provider: "vk", providerTrackId: "-123_42", _count: { plays: 8 } },
        { provider: "yandex", providerTrackId: shared, _count: { plays: 1 } },
    ] as never);

    const targets = [
        { source: "library", trackId: shared },
        { source: "youtube", trackId: shared },
        { source: "vk", trackId: "-123_42" },
        { source: "yandex", trackId: shared },
        { source: "library", trackId: "known-without-a-play" },
        { source: "library", trackId: "not-in-catalog" },
        { source: "library", trackId: shared },
    ];
    await request(app)
        .post(path)
        .send({ targets })
        .expect(200, {
            played: [
                { ...targets[0], playCount: 4 },
                { ...targets[1], playCount: 2 },
                { ...targets[2], playCount: 8 },
                { ...targets[3], playCount: 1 },
            ],
        });

    const _count = { select: { plays: true } };
    expect(library).toHaveBeenCalledTimes(1);
    expect(youtube).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(library).toHaveBeenCalledWith({
        where: {
            id: { in: [shared, "known-without-a-play", "not-in-catalog"] },
        },
        select: { id: true, _count },
    });
    expect(youtube).toHaveBeenCalledWith({
        where: { videoId: { in: [shared] } },
        select: { videoId: true, _count },
    });
    expect(remote).toHaveBeenCalledWith({
        where: {
            OR: [
                { provider: "vk", providerTrackId: { in: ["-123_42"] } },
                { provider: "yandex", providerTrackId: { in: [shared] } },
            ],
        },
        select: { provider: true, providerTrackId: true, _count },
    });
});

test("accepts an empty batch without querying the database", async () => {
    await request(app)
        .post(path)
        .send({ targets: [] })
        .expect(200, { played: [] });
    expect(library).not.toHaveBeenCalled();
    expect(youtube).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
});

test("accepts 80 refs but rejects 81 even when every ref is a duplicate", async () => {
    const targets = Array.from({ length: 80 }, (_, i) => ({
        source: "library",
        trackId: `local-${i}`,
    }));
    await request(app).post(path).send({ targets }).expect(200, { played: [] });
    await request(app)
        .post(path)
        .send({ targets: Array(81).fill(targets[0]) })
        .expect(400);
    expect(library).toHaveBeenCalledTimes(1);
    expect(youtube).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
});

test.each([
    {},
    { targets: null },
    { targets: [], limit: 1 },
    { targets: [{ source: "library" }] },
    { targets: [{ source: "library", trackId: "" }] },
    { targets: [{ source: "library", trackId: "a".repeat(257) }] },
    { targets: [{ source: "library", trackId: "local-1", title: "extra" }] },
    { targets: [{ source: "youtube", trackId: "youtube:12345678901" }] },
    { targets: [{ source: "vk", trackId: "12345678901" }] },
    { targets: [{ source: "yandex", trackId: "-123_42" }] },
    { targets: [{ source: "yandex", trackId: 123 }] },
    { targets: [{ source: "tidal", trackId: "123" }] },
])("rejects malformed or inexact refs without querying: %j", async (body) => {
    await request(app)
        .post(path)
        .send(body)
        .expect(400, { error: "Invalid played targets" });
    expect(library).not.toHaveBeenCalled();
    expect(youtube).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
});
