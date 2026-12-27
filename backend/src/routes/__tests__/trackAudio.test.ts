import express from "express";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { config } from "../../config";
import { parseFile } from "music-metadata";
import { prisma } from "../../utils/db";
import { getSystemSettings } from "../../utils/systemSettings";
import { musicSourceCatalog } from "../../services/musicSources/runtime";
import { youtubeDownloadService } from "../../services/youtubeDownload";
import { ytMusicService } from "../../services/youtubeMusic";
import { loadYouTubeDraftMp3 } from "../../services/trackAudioYoutube";
import {
    loadSefonDraftMp3,
    searchSefonTrackAudioCandidates,
} from "../../services/trackAudioSefon";
import { TrackAudioError } from "../../services/trackAudioVersions";
import router from "../trackAudio";

jest.mock("../../middleware/auth", () => ({
    requireAuth: authenticate,
    requireAuthOrToken: authenticate,
    requireAdmin: (
        req: express.Request,
        res: express.Response,
        next: express.NextFunction,
    ) => (req.header("x-user") === "admin" ? next() : res.sendStatus(403)),
}));

function authenticate(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
) {
    const user = req.header("x-user");
    if (!user) return res.sendStatus(401);
    req.user = {
        id: user,
        role: user === "admin" ? "admin" : "user",
    } as express.Request["user"];
    next();
}

jest.mock("../../config", () => ({ config: { music: { musicPath: "" } } }));
jest.mock("../../middleware/rateLimiter", () => ({
    apiLimiter: allow,
    adminSurfaceLimiter: allow,
    sefonSearchLimiter: allow,
    streamingLimiter: allow,
    ytMusicSearchLimiter: allow,
}));
function allow(
    _req: express.Request,
    _res: express.Response,
    next: express.NextFunction,
) {
    next();
}
jest.mock("../../services/musicSources/connections", () => ({
    loadMusicSourceAdapters: jest.fn(),
}));
jest.mock("../../services/youtubeDownload", () => ({
    youtubeDownloadService: { getVideoInfo: jest.fn() },
}));
jest.mock("../../services/youtubeMusic", () => ({
    ytMusicService: { searchCanonical: jest.fn() },
}));
jest.mock(
    "../../services/trackAudioYoutube",
    () => ({
        loadYouTubeDraftMp3: jest.fn(),
    }),
    { virtual: true },
);
jest.mock("../../services/musicSources/runtime", () => ({
    musicSourceCatalog: { search: jest.fn() },
}));
jest.mock("../../services/trackAudioSefon", () => ({
    ...jest.requireActual("../../services/trackAudioSefon"),
    loadSefonDraftMp3: jest.fn(),
    searchSefonTrackAudioCandidates: jest.fn(),
}));
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
}));
jest.mock("music-metadata", () => ({ parseFile: jest.fn() }), {
    virtual: true,
});
jest.mock("../../utils/db", () => ({
    prisma: {
        track: { findUnique: jest.fn() },
        playbackReport: { findMany: jest.fn(), updateMany: jest.fn() },
        play: { findFirst: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
        trackAudioRevision: {
            upsert: jest.fn(),
            findMany: jest.fn(),
            updateMany: jest.fn(),
        },
        trackAudioReport: { upsert: jest.fn() },
        trackAudioVersion: {
            findUnique: jest.fn(),
            findFirst: jest.fn(),
            upsert: jest.fn(),
            update: jest.fn(),
        },
        $transaction: jest.fn(),
    },
}));

const app = express();
app.use(express.json());
app.use("/api/track-audio", router);
const base = "/api/track-audio/library/track-1";
const reports = "/api/track-audio/reports";
test("only administrators can read or moderate playback reports", async () => {
    await request(app).get(reports).expect(401);
    await request(app).get(reports).set("x-user", "listener").expect(403);
    await request(app)
        .patch(`${reports}/abc`)
        .set("x-user", "listener")
        .expect(403);
    await request(app)
        .patch(`${reports}/abc`)
        .set("x-user", "admin")
        .send({ status: "unknown" })
        .expect(400);
    jest.mocked(prisma.playbackReport.updateMany).mockResolvedValueOnce({
        count: 1,
    });
    await request(app)
        .patch(`${reports}/abc`)
        .set("x-user", "admin")
        .send({ status: "resolved" })
        .expect(200);
    expect(prisma.playbackReport.updateMany).toHaveBeenCalledWith({
        where: { id: "abc" },
        data: { status: "resolved" },
    });
});

test("queue validates editor targets without guessing from titles", async () => {
    jest.mocked(prisma.playbackReport.findMany).mockResolvedValueOnce([
        { source: "vk", sourceId: "-12_34", reason: "broken" },
        { source: "youtube", sourceId: "bad", reason: "other" },
    ] as never);
    const { body } = await request(app)
        .get(reports)
        .set("x-user", "admin")
        .expect(200);
    expect(body.items[0].target).toEqual({ source: "vk", trackId: "-12_34" });
    expect(body.items[1].target).toBeNull();
});
const candidateSearch = { artist: "Группа", title: "Пример", duration: 180 };
const file = Buffer.from("synthetic-audio-data");
let root: string;
let record: { draftId: string | null; publishedId: string | null } | null;
const stream = (id: string) => `/api/track-audio/versions/${id}/stream`;
const draft = () =>
    request(app)
        .put(`${base}/draft`)
        .set("Content-Type", "audio/mpeg")
        .send(file);
const youtubeDraft = (body: Record<string, unknown> = {}) =>
    request(app)
        .post(`${base}/draft/youtube`)
        .send({
            videoId: "9ZgbzS3NdP0",
            duration: 13,
            expectedDraftId: null,
            ...body,
        });
const sefonUrl = "https://sefon.pro/mp3/12345-example-track/";
const sefonSearch = () =>
    request(app).get(`${base}/candidates/sefon`).query(candidateSearch);
const sefonDraft = (body: Record<string, unknown> = {}) =>
    request(app)
        .post(`${base}/draft/sefon`)
        .send({ url: sefonUrl, duration: 13, expectedDraftId: null, ...body });

test("only an administrator can search Sefon and valid results contain a track-page URL", async () => {
    const result = {
        url: sefonUrl,
        title: candidateSearch.title,
        artist: candidateSearch.artist,
        duration: null,
    };
    const search = jest.mocked(searchSefonTrackAudioCandidates);
    search.mockResolvedValue([result]);
    await sefonSearch().expect(401);
    await sefonSearch().set("x-user", "listener").expect(403);
    await sefonSearch()
        .query({ url: "https://sefon.pro/somewhere-else" })
        .set("x-user", "admin")
        .expect(400);
    expect(search).not.toHaveBeenCalled();
    await sefonSearch()
        .set("x-user", "admin")
        .expect("Cache-Control", "private, no-store")
        .expect(200, { candidates: [result] });
    expect(search).toHaveBeenCalledWith(
        candidateSearch,
        expect.any(AbortSignal),
    );
    expect(loadSefonDraftMp3).not.toHaveBeenCalled();
    expect(prisma.trackAudioVersion.upsert).not.toHaveBeenCalled();
});

test.each([
    ["sefon_unavailable", 502],
    ["import_busy", 429],
] as const)(
    "returns %s instead of an empty successful Sefon result",
    async (kind, status) => {
        jest.mocked(searchSefonTrackAudioCandidates).mockRejectedValue(
            new TrackAudioError(kind),
        );
        await sefonSearch()
            .set("x-user", "admin")
            .expect(status, { error: kind });
    },
);

test("distinguishes a Sefon search deadline from provider failure", async () => {
    const deadline = AbortSignal.abort(
        new DOMException("deadline", "TimeoutError"),
    );
    const timeout = jest
        .spyOn(AbortSignal, "timeout")
        .mockReturnValueOnce(deadline);
    jest.mocked(searchSefonTrackAudioCandidates).mockImplementationOnce(
        async (_query, signal) => {
            signal.throwIfAborted();
            return [];
        },
    );
    try {
        await sefonSearch()
            .set("x-user", "admin")
            .expect(504, { error: "sefon_search_timeout" });
    } finally {
        timeout.mockRestore();
    }
});

test("only administrators can stage a Sefon track and its preview stays private", async () => {
    jest.mocked(loadSefonDraftMp3).mockResolvedValue(file);
    await sefonDraft().expect(401);
    await sefonDraft().set("x-user", "listener").expect(403);
    await sefonDraft({ url: "https://example.com/mp3/12345-example-track/" })
        .set("x-user", "admin")
        .expect(400);
    expect(loadSefonDraftMp3).not.toHaveBeenCalled();
    const staged = await sefonDraft().set("x-user", "admin").expect(201);
    expect(staged.body).toEqual({
        draftId: expect.any(String),
        publishedId: null,
    });
    await request(app)
        .get(base)
        .set("x-user", "listener")
        .expect(200, { publishedId: null });
    await request(app)
        .get(stream(staged.body.draftId))
        .set("x-user", "listener")
        .expect(404);
    const preview = await request(app)
        .get(stream(staged.body.draftId))
        .set("x-user", "admin")
        .expect(200);
    expect(preview.body).toEqual(file);
});

test("a stale Sefon import leaves the existing draft in place without fetching", async () => {
    jest.mocked(loadSefonDraftMp3).mockClear();
    const previous = await draft().set("x-user", "admin").expect(201);
    await sefonDraft().set("x-user", "admin").expect(409);
    expect(loadSefonDraftMp3).not.toHaveBeenCalled();
    await request(app)
        .get(`${base}/manage`)
        .set("x-user", "admin")
        .expect(200, previous.body);
});

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "soundspan-track-audio-"));
    config.music.musicPath = root;
    record = null;
    jest.mocked(prisma.track.findUnique).mockResolvedValue({
        id: "track-1",
    } as never);
    jest.mocked(parseFile).mockResolvedValue({
        format: { container: "MPEG", codec: "MPEG 1 Layer 3", duration: 13 },
    } as never);
    jest.mocked(prisma.$transaction).mockImplementation((action) =>
        (action as (transaction: typeof prisma) => Promise<unknown>)(prisma),
    );
    jest.mocked(prisma.trackAudioVersion.findUnique).mockImplementation(
        () => Promise.resolve(record) as never,
    );
    jest.mocked(prisma.trackAudioVersion.findFirst).mockImplementation(
        ({ where } = {}) => {
            if (
                record &&
                (where?.OR ?? [where]).some(
                    (clause) =>
                        (typeof clause?.publishedId === "string" &&
                            clause.publishedId === record?.publishedId) ||
                        (typeof clause?.draftId === "string" &&
                            clause.draftId === record?.draftId),
                )
            ) {
                return Promise.resolve({
                    ...record,
                    source: "library",
                    trackId: "track-1",
                }) as never;
            }
            return Promise.resolve(null) as never;
        },
    );
    jest.mocked(prisma.trackAudioVersion.upsert).mockImplementation(
        ({ create, update }) => {
            record = {
                publishedId: record?.publishedId ?? null,
                draftId: (record ? update.draftId : create.draftId) as string,
            };
            return Promise.resolve(record) as never;
        },
    );
    jest.mocked(prisma.trackAudioVersion.update).mockImplementation(
        ({ data }) => {
            record = {
                draftId:
                    data.draftId === null ? null : (record?.draftId ?? null),
                publishedId: data.publishedId as string | null,
            };
            return Promise.resolve(record) as never;
        },
    );
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

test("only an authenticated admin can search for the selected recording", async () => {
    const lookup = () =>
        request(app).get(`${base}/candidates`).query(candidateSearch);
    await lookup().expect(401);
    await lookup().set("x-user", "listener").expect(403);
    await request(app)
        .get(`${base}/candidates`)
        .query({ ...candidateSearch, duration: 0 })
        .set("x-user", "admin")
        .expect(400);
    expect(ytMusicService.searchCanonical).not.toHaveBeenCalled();
    expect(musicSourceCatalog.search).not.toHaveBeenCalled();
});

test("returns full-length versions of the same recording, ranked by hints and known upload dates", async () => {
    jest.mocked(getSystemSettings).mockResolvedValue({
        ytMusicEnabled: true,
    } as never);
    const video = (
        providerTrackId: string,
        title: string,
        artistName: string,
        durationSec = 180,
    ) => ({ providerTrackId, title, artistName, durationSec, raw: {} });
    let activeSearches = 0;
    let maxSearches = 0;
    jest.mocked(ytMusicService.searchCanonical).mockImplementation(
        async (_userId, _query, filter) => {
            maxSearches = Math.max(maxSearches, ++activeSearches);
            await new Promise<void>((resolve) => setImmediate(resolve));
            activeSearches -= 1;
            return {
                results:
                    filter === "videos"
                        ? [
                              video(
                                  "newer000001",
                                  "Группа – Пример (без цензуры)",
                                  "Перезалив",
                              ),
                              video(
                                  "older000001",
                                  "Группа – Пример (uncensored)",
                                  "Архив",
                              ),
                              video(
                                  "cover000001",
                                  "Группа – Пример (cover)",
                                  "Архив",
                              ),
                              video(
                                  "clips000001",
                                  "Группа – Пример (без цензуры)",
                                  "Архив",
                                  30,
                              ),
                              video(
                                  "wrong000001",
                                  "Другая группа – Пример (без цензуры)",
                                  "Архив",
                              ),
                          ]
                        : [video("sameid00001", "Пример", "Группа")],
            } as never;
        },
    );
    jest.mocked(musicSourceCatalog.search).mockResolvedValue({
        tracks: [
            {
                provider: "vk",
                id: "1_2",
                title: "Пример",
                artists: ["Группа"],
                duration: 180,
                contentVersion: "explicit",
                preview: false,
            },
            {
                provider: "vk",
                id: "1_3",
                title: "Пример (Clean)",
                artists: ["Группа"],
                duration: 180,
                contentVersion: "explicit",
                preview: false,
            },
        ],
        unavailable: ["yandex"],
    });
    jest.mocked(youtubeDownloadService.getVideoInfo).mockImplementation(
        async (url) => {
            const videoId = new URL(url).searchParams.get("v");
            return {
                videoId,
                duration: 180,
                uploadDate: videoId === "older000001" ? "20240102" : "20261010",
            } as never;
        },
    );

    const response = await request(app)
        .get("/api/track-audio/youtube/sameid00001/candidates")
        .query({ ...candidateSearch, title: "Пример (Clean)" })
        .set("x-user", "admin")
        .expect(200);
    expect(response.body).toEqual({
        unavailable: [],
        candidates: [
            expect.objectContaining({
                source: "youtube",
                trackId: "older000001",
                hint: "uncensored_title",
                uploadDate: "2024-01-02",
            }),
            expect.objectContaining({
                source: "youtube",
                trackId: "newer000001",
                hint: "uncensored_title",
                uploadDate: "2026-10-10",
            }),
        ],
    });
    expect(musicSourceCatalog.search).not.toHaveBeenCalled();
    expect(ytMusicService.searchCanonical).toHaveBeenCalledWith(
        "admin",
        "Группа Пример без цензуры",
        "videos",
        12,
        expect.objectContaining({ maxRetries: 0 }),
    );
    expect(youtubeDownloadService.getVideoInfo).toHaveBeenCalledTimes(2);
    expect(maxSearches).toBeLessThanOrEqual(2);
});

test("a failed YouTube search does not fall back to the original track's catalog", async () => {
    jest.mocked(getSystemSettings).mockResolvedValue({
        ytMusicEnabled: true,
    } as never);
    jest.mocked(ytMusicService.searchCanonical).mockRejectedValue(
        new Error("source offline"),
    );
    jest.mocked(musicSourceCatalog.search).mockResolvedValue({
        tracks: [
            {
                provider: "yandex",
                id: "124",
                title: "Пример",
                artists: ["Группа"],
                duration: 181,
                contentVersion: "unknown",
                preview: false,
            },
        ],
        unavailable: [],
    });
    const response = await request(app)
        .get("/api/track-audio/yandex/123/candidates")
        .query(candidateSearch)
        .set("x-user", "admin")
        .expect(200);
    expect(response.body).toEqual({
        unavailable: ["youtube"],
        candidates: [],
    });
    expect(musicSourceCatalog.search).not.toHaveBeenCalled();
});

test("an older unmarked video is considered, and a confirmed clip is excluded", async () => {
    jest.mocked(getSystemSettings).mockResolvedValue({
        ytMusicEnabled: true,
    } as never);
    jest.mocked(musicSourceCatalog.search).mockResolvedValue({
        tracks: [],
        unavailable: [],
    });
    jest.mocked(ytMusicService.searchCanonical).mockImplementation(
        async (_userId, query, filter) =>
            ({
                results:
                    filter === "songs"
                        ? []
                        : (query.endsWith("без цензуры")
                              ? [
                                    {
                                        providerTrackId: "taggd000001",
                                        title: "Группа - Пример БЕЗ   ЦЕНЗУРЫ",
                                    },
                                    {
                                        providerTrackId: "short000001",
                                        title: "Группа - Пример (explicit)",
                                    },
                                ]
                              : [
                                    {
                                        providerTrackId: "plain000001",
                                        title: "Группа - Пример",
                                    },
                                ]
                          ).map((row) => ({
                              ...row,
                              artistName: "Архив",
                              durationSec: 180,
                              raw: {},
                          })),
            }) as never,
    );
    jest.mocked(youtubeDownloadService.getVideoInfo).mockImplementation(
        async (url) => {
            const videoId = new URL(url).searchParams.get("v");
            return {
                videoId,
                duration: videoId === "short000001" ? 30 : 180,
                uploadDate: videoId === "plain000001" ? "20200229" : "20261129",
            } as never;
        },
    );

    const response = await request(app)
        .get(`${base}/candidates`)
        .query(candidateSearch)
        .set("x-user", "admin")
        .expect(200);
    expect(response.body.candidates).toEqual([
        expect.objectContaining({
            trackId: "taggd000001",
            hint: "uncensored_title",
            uploadDate: "2026-11-29",
        }),
        expect.objectContaining({
            trackId: "plain000001",
            hint: "unmarked",
            uploadDate: "2020-02-29",
        }),
    ]);
});

test.each([
    ["vk", "1_2"],
    ["yandex", "123"],
])(
    "a corrected search title for %s finds a YouTube reupload with the artist after the title",
    async (source, trackId) => {
        jest.mocked(getSystemSettings).mockResolvedValue({
            ytMusicEnabled: true,
        } as never);
        jest.mocked(musicSourceCatalog.search).mockResolvedValue({
            tracks: [],
            unavailable: [],
        });
        jest.mocked(ytMusicService.searchCanonical).mockResolvedValue({
            results: [
                {
                    providerTrackId: "9ZgbzS3NdP0",
                    title: "Опиум для никого-Агата Кристи (без цензуры)",
                    artistName: "Hehehe",
                    durationSec: null,
                    raw: {},
                },
            ],
        } as never);
        jest.mocked(youtubeDownloadService.getVideoInfo).mockResolvedValue({
            videoId: "9ZgbzS3NdP0",
            duration: 237,
            uploadDate: "20260428",
        } as never);
        const response = await request(app)
            .get(`/api/track-audio/${source}/${trackId}/candidates`)
            .query({
                title: "Опиум для никого",
                artist: "Агата Кристи",
                duration: 236,
            })
            .set("x-user", "admin")
            .expect(200);
        expect(response.body.candidates).toEqual([
            expect.objectContaining({
                source: "youtube",
                trackId: "9ZgbzS3NdP0",
                hint: "uncensored_title",
            }),
        ]);
        expect(musicSourceCatalog.search).not.toHaveBeenCalled();
    },
);

test("an admin stages, previews and publishes an immutable version for all users", async () => {
    await draft().expect(401);
    await draft().set("x-user", "listener").expect(403);
    await request(app)
        .get(base)
        .set("x-user", "listener")
        .expect(200, { publishedId: null });
    const staged = await draft().set("x-user", "admin").expect(201);
    const id: string = staged.body.draftId;
    await request(app)
        .get(base)
        .set("x-user", "listener")
        .expect(200, { publishedId: null });
    await request(app).get(stream(id)).set("x-user", "listener").expect(404);
    await request(app)
        .get(stream(id))
        .set("x-user", "admin")
        .set("Range", "bytes=0-3")
        .expect(206)
        .expect("Content-Range", `bytes 0-3/${file.length}`);
    await request(app)
        .post(`${base}/publish`)
        .set("x-user", "listener")
        .send({ versionId: id })
        .expect(403);
    await request(app)
        .post(`${base}/publish`)
        .set("x-user", "admin")
        .send({ versionId: id })
        .expect(200, { draftId: null, publishedId: id });
    await request(app)
        .get(base)
        .set("x-user", "another-listener")
        .expect(200, { publishedId: id });
    await request(app)
        .head(stream(id))
        .set("x-user", "listener")
        .expect(200)
        .expect("Cache-Control", "private, no-store")
        .expect("ETag", `"${id}"`);
    await request(app)
        .delete(`${base}/published/${id}`)
        .set("x-user", "admin")
        .expect(200);
    await request(app).get(stream(id)).set("x-user", "listener").expect(404);
    await request(app)
        .get(base)
        .set("x-user", "listener")
        .expect(200, { publishedId: null });
});

test("an administrator imports selected YouTube audio as a private draft before publishing it", async () => {
    jest.mocked(loadYouTubeDraftMp3).mockResolvedValueOnce(file);
    await youtubeDraft().expect(401);
    await youtubeDraft().set("x-user", "listener").expect(403);
    await youtubeDraft({ videoId: "https://example.com/audio" })
        .set("x-user", "admin")
        .expect(400);
    jest.mocked(prisma.track.findUnique).mockResolvedValueOnce(null);
    await youtubeDraft().set("x-user", "admin").expect(404);
    expect(loadYouTubeDraftMp3).not.toHaveBeenCalled();
    const { body } = await youtubeDraft().set("x-user", "admin").expect(201);
    expect(body).toEqual({ draftId: expect.any(String), publishedId: null });
    expect(loadYouTubeDraftMp3).toHaveBeenCalledWith(
        "9ZgbzS3NdP0",
        expect.any(AbortSignal),
    );
    await request(app)
        .get(stream(body.draftId))
        .set("x-user", "listener")
        .expect(404);
    await request(app)
        .get(stream(body.draftId))
        .set("x-user", "admin")
        .expect(200);
    await request(app)
        .post(`${base}/publish`)
        .set("x-user", "admin")
        .send({ versionId: body.draftId })
        .expect(200, { draftId: null, publishedId: body.draftId });
    await request(app)
        .head(stream(body.draftId))
        .set("x-user", "listener")
        .expect(200);
});

test("an import without binary audio cannot create a draft", async () => {
    jest.mocked(loadYouTubeDraftMp3).mockResolvedValueOnce(
        "not binary" as never,
    );
    await youtubeDraft()
        .set("x-user", "admin")
        .expect(422, { error: "invalid_audio" });
    expect(await readdir(root)).toEqual([]);
});

test("a clipped import leaves a previous publication and draft intact", async () => {
    const published = (await draft().set("x-user", "admin").expect(201)).body
        .draftId;
    await request(app)
        .post(`${base}/publish`)
        .set("x-user", "admin")
        .send({ versionId: published })
        .expect(200);
    const previous = (await draft().set("x-user", "admin").expect(201)).body
        .draftId;
    jest.mocked(loadYouTubeDraftMp3).mockResolvedValueOnce(file);
    await youtubeDraft({ duration: 30, expectedDraftId: previous })
        .set("x-user", "admin")
        .expect(422, { error: "duration_mismatch" });
    await request(app)
        .get(`${base}/manage`)
        .set("x-user", "admin")
        .expect(200, { draftId: previous, publishedId: published });
    expect((await readdir(join(root, ".track-audio"))).sort()).toEqual(
        [`${previous}.mp3`, `${published}.mp3`].sort(),
    );
});

test("an import in progress cannot replace another administrator's newer draft", async () => {
    let complete!: (value: Buffer) => void;
    let started!: () => void;
    const importing = new Promise<void>((resolve) => {
        started = resolve;
    });
    jest.mocked(loadYouTubeDraftMp3).mockImplementationOnce(
        () =>
            new Promise<Buffer>((resolve) => {
                complete = resolve;
                started();
            }),
    );
    const pending = youtubeDraft()
        .set("x-user", "admin")
        .then((result) => result);
    await Promise.race([
        importing,
        pending.then(() => {
            throw new Error("Import returned before downloading");
        }),
    ]);
    try {
        const current = (await draft().set("x-user", "admin").expect(201)).body
            .draftId;
        complete(file);
        const result = await pending;
        expect(result.status).toBe(409);
        expect(result.body).toEqual({ error: "version_changed" });
        await request(app)
            .get(`${base}/manage`)
            .set("x-user", "admin")
            .expect(200, { draftId: current, publishedId: null });
        expect(await readdir(join(root, ".track-audio"))).toEqual([
            `${current}.mp3`,
        ]);
    } finally {
        complete(file);
        await pending;
    }
});

test("replacing a draft rejects stale approval and never replaces the published bytes", async () => {
    const first = (await draft().set("x-user", "admin").expect(201)).body
        .draftId;
    await request(app)
        .post(`${base}/publish`)
        .set("x-user", "admin")
        .send({ versionId: first })
        .expect(200);
    const old = (await draft().set("x-user", "admin").expect(201)).body.draftId;
    const current = (await draft().set("x-user", "admin").expect(201)).body
        .draftId;
    await request(app)
        .post(`${base}/publish`)
        .set("x-user", "admin")
        .send({ versionId: old })
        .expect(409);
    await request(app)
        .get(base)
        .set("x-user", "listener")
        .expect(200, { publishedId: first });
    await request(app).get(stream(old)).set("x-user", "admin").expect(404);
    expect((await readdir(join(root, ".track-audio"))).sort()).toEqual(
        [`${first}.mp3`, `${current}.mp3`].sort(),
    );
});

test("invalid audio leaves the published version intact and unknown tracks reject uploads", async () => {
    jest.mocked(prisma.track.findUnique).mockResolvedValueOnce(null);
    await draft().set("x-user", "admin").expect(404);
    jest.mocked(parseFile).mockRejectedValueOnce(new Error("invalid audio"));
    await draft().set("x-user", "admin").expect(422);
    expect(await readdir(join(root, ".track-audio"))).toEqual([]);
});

test("a missing draft file cannot replace a playable publication", async () => {
    const first = (await draft().set("x-user", "admin").expect(201)).body
        .draftId;
    await request(app)
        .post(`${base}/publish`)
        .set("x-user", "admin")
        .send({ versionId: first })
        .expect(200);
    const missing = (await draft().set("x-user", "admin").expect(201)).body
        .draftId;
    await rm(join(root, ".track-audio", `${missing}.mp3`));
    await request(app)
        .post(`${base}/publish`)
        .set("x-user", "admin")
        .send({ versionId: missing })
        .expect(409, { error: "version_file_missing" });
    await request(app)
        .get(base)
        .set("x-user", "listener")
        .expect(200, { publishedId: first });
    await request(app)
        .head(stream(first))
        .set("x-user", "listener")
        .expect(200);
});

test("a missing published file leaves standard playback available and stays visible to the admin", async () => {
    const id = (await draft().set("x-user", "admin").expect(201)).body.draftId;
    await request(app)
        .post(`${base}/publish`)
        .set("x-user", "admin")
        .send({ versionId: id })
        .expect(200);
    await rm(join(root, ".track-audio", `${id}.mp3`));
    await request(app)
        .get(base)
        .set("x-user", "listener")
        .expect(200, { publishedId: null });
    await request(app)
        .get(`${base}/manage`)
        .set("x-user", "admin")
        .expect(200, { draftId: null, publishedId: id });
});

test("audio attribution requires an owned matching play, never changes an assigned revision", async () => {
    const listen = () =>
        request(app)
            .post(`${base}/listen`)
            .set("x-user", "alice")
            .send({ playId: "p", publishedId: null });
    const db = jest.mocked(prisma);
    db.play.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ audioRevisionId: null } as never);
    await listen().expect(404);
    expect(db.play.findFirst.mock.calls[0][0]?.where).toMatchObject({
        userId: "alice",
        id: "p",
        trackId: "track-1",
    });
    db.trackAudioRevision.upsert.mockResolvedValue({ id: "r" } as never);
    db.play.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
    await listen().expect(204);
    expect(db.play.updateMany).toHaveBeenCalledWith({
        where: { id: "p", userId: "alice", audioRevisionId: null },
        data: { audioRevisionId: "r" },
    });
    await listen().expect(409);
});

test("report binds to the heard revision even after replacement and deduplicates per listener", async () => {
    const db = jest.mocked(prisma);
    db.play.findFirst.mockResolvedValueOnce({ audioRevisionId: "old" } as never);
    await request(app)
        .post(`${base}/report`)
        .set("x-user", "alice")
        .send({ playId: "p", ...candidateSearch })
        .expect(204);
    expect(db.trackAudioReport.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
            where: {
                revisionId_userId: { revisionId: "old", userId: "alice" },
            },
            update: {},
        }),
    );
    expect(db.trackAudioVersion.update).not.toHaveBeenCalled();
});

test("only admins review and totals count confirmed plays, not reports", async () => {
    const url = "/api/track-audio/reviews";
    await request(app).get(url).expect(401);
    await request(app).get(url).set("x-user", "listener").expect(403);
    await request(app)
        .patch(`${url}/r`)
        .set("x-user", "listener")
        .send({ status: "CENSORED" })
        .expect(403);
    const db = jest.mocked(prisma);
    db.trackAudioRevision.findMany.mockResolvedValue([]);
    db.play.count.mockResolvedValue(8);
    await request(app)
        .get(url)
        .set("x-user", "admin")
        .expect(200)
        .expect(({ body }) => expect(body.confirmedPlays).toBe(8));
    expect(db.play.count).toHaveBeenCalledWith({
        where: { audioRevision: { status: "CENSORED" } },
    });
    await request(app)
        .patch(`${url}/r`)
        .set("x-user", "admin")
        .send({ status: "invalid" })
        .expect(400);
    db.trackAudioRevision.updateMany.mockResolvedValue({ count: 1 });
    await request(app)
        .patch(`${url}/r`)
        .set("x-user", "admin")
        .send({ status: "CENSORED" })
        .expect(204);
});
