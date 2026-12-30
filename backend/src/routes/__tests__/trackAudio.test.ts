import express from "express";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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
    ytMusicService: {
        searchCanonical: jest.fn(),
        getStreamProxy: jest.fn(),
    },
}));
jest.mock("../../services/trackAudioYoutube", () => ({
    loadYouTubeDraftMp3: jest.fn(),
}));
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
        track: {
            findFirst: jest.fn(),
            findUnique: jest.fn(),
            findMany: jest.fn(),
        },
        trackYtMusic: { findUnique: jest.fn(), findMany: jest.fn() },
        trackMusicSource: { findUnique: jest.fn(), findMany: jest.fn() },
        play: { findFirst: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
        trackAudioRevision: {
            upsert: jest.fn(),
            findMany: jest.fn(),
            updateMany: jest.fn(),
        },
        trackAudioReport: { upsert: jest.fn() },
        playbackReport: { findMany: jest.fn(), updateMany: jest.fn() },
        trackAudioAnalysis: {
            createMany: jest.fn(),
            findUnique: jest.fn(),
            findUniqueOrThrow: jest.fn(),
            findMany: jest.fn(),
        },
        trackAudioVersion: {
            findUnique: jest.fn(),
            findFirst: jest.fn(),
            findMany: jest.fn(),
            upsert: jest.fn(),
            update: jest.fn(),
        },
        trackAudioArchivedVersion: {
            create: jest.fn(),
            findUnique: jest.fn(),
            findMany: jest.fn(),
            delete: jest.fn(),
        },
        $transaction: jest.fn(),
    },
}));

const app = express();
app.use(express.json());
app.use("/api/track-audio", router);
const base = "/api/track-audio/library/track-1";
const candidateSearch = { artist: "Группа", title: "Пример", duration: 180 };
const file = Buffer.from("synthetic-audio-data");
let root: string;
let record: { draftId: string | null; publishedId: string | null } | null;
type ArchivedVersion = {
    id: string;
    source: string;
    trackId: string;
    archivedAt: Date;
};
let archive: Map<string, ArchivedVersion>;
const stream = (id: string) => `/api/track-audio/versions/${id}/stream`;
const draft = () =>
    request(app)
        .put(`${base}/draft`)
        .set("Content-Type", "audio/mpeg")
        .send(file);
const publish = (id: string) =>
    request(app)
        .post(`${base}/publish`)
        .set("x-user", "admin")
        .send({ versionId: id });
const history = (target = base) => request(app).get(`${target}/history`);
const restore = (
    id: string,
    body: { expectedPublishedId?: string | null },
    target = base,
) => request(app).post(`${target}/history/${id}/restore`).send(body);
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
    archive = new Map();
    jest.mocked(prisma.track.findUnique).mockResolvedValue({
        id: "track-1",
    } as never);
    jest.mocked(prisma.track.findFirst).mockResolvedValue({
        id: "original-1",
    } as never);
    jest.mocked(prisma.track.findMany).mockResolvedValue([]);
    jest.mocked(prisma.trackYtMusic.findUnique).mockResolvedValue(null);
    jest.mocked(prisma.trackYtMusic.findMany).mockResolvedValue([]);
    jest.mocked(prisma.trackMusicSource.findUnique).mockResolvedValue(null);
    jest.mocked(prisma.trackMusicSource.findMany).mockResolvedValue([]);
    jest.mocked(prisma.trackAudioAnalysis.createMany).mockReset();
    jest.mocked(prisma.trackAudioAnalysis.findUnique).mockResolvedValue(null);
    jest.mocked(prisma.trackAudioAnalysis.findUniqueOrThrow).mockReset();
    jest.mocked(prisma.trackAudioAnalysis.findMany).mockResolvedValue([]);
    jest.mocked(prisma.trackAudioVersion.findMany).mockResolvedValue([]);
    jest.mocked(parseFile).mockResolvedValue({
        format: { container: "MPEG", codec: "MPEG 1 Layer 3", duration: 13 },
    } as never);
    jest.mocked(prisma.$transaction).mockImplementation(async (action) => {
        const previousRecord = record;
        const previousArchive = new Map(archive);
        try {
            return await (action as (tx: typeof prisma) => Promise<unknown>)(
                prisma,
            );
        } catch (error) {
            record = previousRecord;
            archive = previousArchive;
            throw error;
        }
    });
    const archived = jest.mocked(prisma.trackAudioArchivedVersion);
    archived.create.mockImplementation(({ data }) => {
        if (archive.has(data.id)) throw new Error("Archive ID already exists");
        const row = { ...data, archivedAt: new Date() };
        archive.set(data.id, row);
        return Promise.resolve(row) as never;
    });
    archived.findUnique.mockImplementation(({ where }) => {
        const row = archive.get(where.id ?? "");
        return Promise.resolve(
            row &&
                (where.source === undefined || row.source === where.source) &&
                (where.trackId === undefined || row.trackId === where.trackId)
                ? row
                : null,
        ) as never;
    });
    archived.findMany.mockImplementation(
        ({ where, take } = {}) =>
            Promise.resolve(
                [...archive.values()]
                    .filter(
                        ({ source, trackId }) =>
                            source === where?.source &&
                            trackId === where?.trackId,
                    )
                    .sort(
                        (a, b) =>
                            b.archivedAt.getTime() - a.archivedAt.getTime(),
                    )
                    .slice(0, take ?? archive.size)
                    .map(({ id, archivedAt }) => ({ id, archivedAt })),
            ) as never,
    );
    archived.delete.mockImplementation(({ where }) => {
        const row = archive.get(where.id ?? "");
        if (!row) throw new Error("Archive ID not found");
        archive.delete(row.id);
        return Promise.resolve(row) as never;
    });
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
    expect(ytMusicService.getStreamProxy).not.toHaveBeenCalled();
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
    expect(await readdir(join(root, ".track-audio"))).toEqual([`${id}.mp3`]);
    await request(app).get(stream(id)).set("x-user", "listener").expect(404);
    await request(app)
        .get(stream(id))
        .set("x-user", "admin")
        .expect(200)
        .expect(({ body }) => expect(body).toEqual(file));
    await request(app)
        .get(base)
        .set("x-user", "listener")
        .expect(200, { publishedId: null });
});

test("archive history is private; an exact-state restore swaps versions and keeps the existing draft", async () => {
    const first = (await draft().set("x-user", "admin").expect(201)).body
        .draftId;
    await publish(first).expect(200);
    const second = (await draft().set("x-user", "admin").expect(201)).body
        .draftId;
    await publish(second).expect(200);
    await publish(second).expect(200);
    const staged = (await draft().set("x-user", "admin").expect(201)).body
        .draftId;

    await history().expect(401);
    await history().set("x-user", "listener").expect(403);
    await history()
        .set("x-user", "admin")
        .expect("Cache-Control", "private, no-store")
        .expect(200)
        .expect(({ body }) =>
            expect(body.versions).toEqual([
                { id: first, archivedAt: expect.any(String) },
            ]),
        );
    await history("/api/track-audio/library/another-track")
        .set("x-user", "admin")
        .expect(200, { versions: [] });
    await request(app)
        .head(stream(first))
        .set("x-user", "listener")
        .expect(404);
    await request(app).get(stream(first)).set("x-user", "admin").expect(200);

    await restore(first, { expectedPublishedId: second }).expect(401);
    await restore(first, { expectedPublishedId: second })
        .set("x-user", "listener")
        .expect(403);
    await restore(first, {}).set("x-user", "admin").expect(400);
    await restore(
        first,
        { expectedPublishedId: second },
        "/api/track-audio/library/another-track",
    )
        .set("x-user", "admin")
        .expect(404);
    await restore(first, { expectedPublishedId: null })
        .set("x-user", "admin")
        .expect(409, { error: "version_changed" });
    await restore(first, { expectedPublishedId: second })
        .set("x-user", "admin")
        .expect(200, { draftId: staged, publishedId: first });
    await history()
        .set("x-user", "admin")
        .expect(200)
        .expect(({ body }) =>
            expect(body.versions).toEqual([
                { id: second, archivedAt: expect.any(String) },
            ]),
        );
    await request(app)
        .get(stream(second))
        .set("x-user", "listener")
        .expect(404);
    await request(app).get(stream(first)).set("x-user", "listener").expect(200);
    expect((await readdir(join(root, ".track-audio"))).sort()).toEqual(
        [first, second, staged].map((id) => `${id}.mp3`).sort(),
    );
});

test("archived files can restore a withdrawal, but missing files never fall back or displace a publication", async () => {
    const id = (await draft().set("x-user", "admin").expect(201)).body.draftId;
    await publish(id).expect(200);
    const withdraw = () =>
        request(app).delete(`${base}/published/${id}`).set("x-user", "admin");
    await withdraw().expect(200);
    await restore(id, { expectedPublishedId: null })
        .set("x-user", "admin")
        .expect(200, { draftId: null, publishedId: id });
    await withdraw().expect(200);
    const current = (await draft().set("x-user", "admin").expect(201)).body
        .draftId;
    await publish(current).expect(200);
    await rm(join(root, ".track-audio", `${id}.mp3`));

    await history().set("x-user", "admin").expect(200, { versions: [] });
    await request(app).get(stream(id)).set("x-user", "admin").expect(404);
    await restore(id, { expectedPublishedId: current })
        .set("x-user", "admin")
        .expect(404, { error: "version_file_missing" });
    await request(app)
        .get(base)
        .set("x-user", "listener")
        .expect(200, { publishedId: current });
    expect(youtubeDownloadService.getVideoInfo).not.toHaveBeenCalled();
    expect(loadYouTubeDraftMp3).not.toHaveBeenCalled();
    expect(musicSourceCatalog.search).not.toHaveBeenCalled();
});

test("a failed publication update leaves the archive and active file unchanged", async () => {
    const first = (await draft().set("x-user", "admin").expect(201)).body
        .draftId;
    await publish(first).expect(200);
    const second = (await draft().set("x-user", "admin").expect(201)).body
        .draftId;
    await publish(second).expect(200);

    jest.mocked(prisma.trackAudioVersion.update).mockRejectedValueOnce(
        new TrackAudioError("version_changed"),
    );
    await restore(first, { expectedPublishedId: second })
        .set("x-user", "admin")
        .expect(409);
    await history()
        .set("x-user", "admin")
        .expect(200)
        .expect(({ body }) =>
            expect(body.versions.map(({ id }: ArchivedVersion) => id)).toEqual([
                first,
            ]),
        );
    await request(app)
        .get(base)
        .set("x-user", "listener")
        .expect(200, { publishedId: second });
});

test("history returns only the 50 newest archived versions for the exact target", async () => {
    const directory = join(root, ".track-audio");
    await mkdir(directory);
    const insert = async (archiveIndex: number, trackId: string) => {
        const id = randomUUID();
        archive.set(id, {
            id,
            archivedAt: new Date(archiveIndex * 1_000),
            source: "library",
            trackId,
        });
        await writeFile(join(directory, `${id}.mp3`), file);
        return id;
    };
    const ids = await Promise.all(
        Array.from({ length: 52 }, (_, index) => insert(index, "track-1")),
    );
    await insert(53, "another-track");
    await history()
        .set("x-user", "admin")
        .expect(200)
        .expect(({ body }) =>
            expect(body.versions.map(({ id }: ArchivedVersion) => id)).toEqual(
                ids.slice(2).reverse(),
            ),
        );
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
    db.play.findFirst.mockResolvedValueOnce({
        audioRevisionId: "old",
    } as never);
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

describe("legacy playback report moderation", () => {
    const url = "/api/track-audio/reports";
    const db = (
        prisma as unknown as {
            playbackReport: {
                findMany: jest.Mock;
                updateMany: jest.Mock;
            };
        }
    ).playbackReport;

    it.each([
        ["GET", undefined, 401],
        ["GET", "listener", 403],
        ["PATCH", undefined, 401],
        ["PATCH", "listener", 403],
    ] as const)(
        "protects %s reports for user %s",
        async (method, user, status) => {
            const call =
                method === "GET"
                    ? request(app).get(url)
                    : request(app)
                          .patch(`${url}/report-1`)
                          .send({ status: "resolved" });
            if (user) call.set("x-user", user);
            await call.expect(status);
            expect(db.findMany).not.toHaveBeenCalled();
            expect(db.updateMany).not.toHaveBeenCalled();
        },
    );

    it.each(["open", "resolved", "dismissed"])(
        "lists %s reports with legacy labels and target data",
        async (status) => {
            db.findMany.mockResolvedValueOnce([
                {
                    id: "report-1",
                    reason: "broken",
                    trackId: "yt:example",
                    artist: "Example artist",
                    title: "Example title",
                    source: "youtube",
                    sourceId: "sameid00001",
                    sourceKind: "youtube",
                    position: 15,
                    duration: 180,
                    observedAt: new Date("2026-01-01T12:00:00Z"),
                    user: { username: "listener" },
                },
            ]);
            const response = await request(app)
                .get(url)
                .query({ status, cursor: "previous-report" })
                .set("x-user", "admin")
                .expect(200);
            expect(response.body).toEqual({
                items: [
                    {
                        id: "report-1",
                        reason: "Битый трек",
                        trackId: "yt:example",
                        artist: "Example artist",
                        title: "Example title",
                        source: "youtube",
                        sourceKind: "youtube",
                        position: 15,
                        duration: 180,
                        observedAt: "2026-01-01T12:00:00.000Z",
                        user: { username: "listener" },
                        target: { source: "youtube", trackId: "sameid00001" },
                    },
                ],
                next: null,
            });
            expect(db.findMany).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { status },
                    cursor: { id: "previous-report" },
                    skip: 1,
                    take: 26,
                    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                }),
            );
        },
    );

    it("defaults to open, pages 25 records, and rejects invalid filters", async () => {
        db.findMany.mockResolvedValueOnce(
            Array.from({ length: 26 }, (_, index) => ({
                id: `report-${index}`,
                reason: "other",
                source: "unknown",
                sourceId: "unknown",
            })),
        );
        const response = await request(app)
            .get(url)
            .set("x-user", "admin")
            .expect(200);
        expect(response.body.items).toHaveLength(25);
        expect(response.body.items[0]).toMatchObject({
            reason: "Другое",
            target: null,
        });
        expect(response.body.next).toBe("report-24");
        expect(db.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { status: "open" } }),
        );
        await request(app)
            .get(url)
            .query({ status: "invalid" })
            .set("x-user", "admin")
            .expect(400, { error: "Invalid report filter" });
        await request(app)
            .get(url)
            .query({ cursor: "bad.cursor" })
            .set("x-user", "admin")
            .expect(400, { error: "Invalid report filter" });
        expect(db.findMany).toHaveBeenCalledTimes(1);
    });

    it.each(["open", "resolved", "dismissed"])(
        "updates moderation status to %s",
        async (status) => {
            db.updateMany.mockResolvedValueOnce({ count: 1 });
            await request(app)
                .patch(`${url}/report-1`)
                .set("x-user", "admin")
                .send({ status })
                .expect(200, { status });
            expect(db.updateMany).toHaveBeenCalledWith({
                where: { id: "report-1" },
                data: { status },
            });
        },
    );

    it("returns the explicit not-found error for an unknown report", async () => {
        db.updateMany.mockResolvedValueOnce({ count: 0 });
        await request(app)
            .patch(`${url}/missing`)
            .set("x-user", "admin")
            .send({ status: "resolved" })
            .expect(404, { error: "Report not found" });
        expect(db.updateMany).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["bad.id", { status: "resolved" }],
        ["report-1", { status: "invalid" }],
        ["report-1", { status: "open", extra: true }],
    ])("rejects invalid moderation request %s %p", async (id, body) => {
        await request(app)
            .patch(`${url}/${id}`)
            .set("x-user", "admin")
            .send(body)
            .expect(400, { error: "Invalid report update" });
        expect(db.updateMany).not.toHaveBeenCalled();
    });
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

const analysisInput = {
    source: "library",
    trackId: "track-1",
    referenceTrackId: "original-1",
    sourceVersion: "snapshot-1",
    analyzerVersion: "1.0",
    currentSha256: "a".repeat(64),
    referenceSha256: "b".repeat(64),
    match: "same_recording",
    priority: 72,
    probability: null,
    events: [
        {
            startMs: 120,
            endMs: 280,
            referenceStartMs: 124,
            referenceEndMs: 290,
            kind: "tone",
        },
    ],
} as const;
const importAnalysis = (body: object = analysisInput) =>
    request(app).post("/api/track-audio/analyses").send(body);
const reviewQueue = () =>
    request(app).get("/api/track-audio/reviews").set("x-user", "admin");

test("analysis import is admin-only and an immutable, idempotent evidence write", async () => {
    const db = jest.mocked(prisma);
    const createdAt = new Date("2026-12-28T12:00:00Z");
    db.trackAudioAnalysis.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ ...analysisInput, id: "a1", createdAt } as never);
    db.trackAudioAnalysis.findUniqueOrThrow.mockResolvedValue({
        ...analysisInput,
        id: "a1",
        createdAt,
    } as never);
    db.trackAudioAnalysis.createMany.mockResolvedValue({ count: 1 });
    await importAnalysis().expect(401);
    await importAnalysis().set("x-user", "listener").expect(403);
    expect(db.trackAudioAnalysis.findUnique).not.toHaveBeenCalled();
    await importAnalysis({ ...analysisInput, currentSha256: "A".repeat(64) })
        .set("x-user", "admin")
        .expect(200, { id: "a1" });
    await importAnalysis().set("x-user", "admin").expect(200, { id: "a1" });
    await importAnalysis({ ...analysisInput, priority: 99 })
        .set("x-user", "admin")
        .expect(409);
    expect(db.trackAudioAnalysis.createMany).toHaveBeenCalledTimes(1);
    expect(db.trackAudioAnalysis.createMany).toHaveBeenCalledWith({
        data: analysisInput,
        skipDuplicates: true,
    });
    expect(db.trackAudioAnalysis.findUnique).toHaveBeenCalledWith({
        where: {
            input: {
                source: analysisInput.source,
                trackId: analysisInput.trackId,
                referenceTrackId: analysisInput.referenceTrackId,
                sourceVersion: analysisInput.sourceVersion,
                analyzerVersion: analysisInput.analyzerVersion,
                currentSha256: analysisInput.currentSha256,
                referenceSha256: analysisInput.referenceSha256,
            },
        },
    });
    expect(db.trackAudioRevision.upsert).not.toHaveBeenCalled();
    expect(db.trackAudioRevision.updateMany).not.toHaveBeenCalled();
    expect(db.trackAudioVersion.upsert).not.toHaveBeenCalled();
    expect(db.trackAudioVersion.update).not.toHaveBeenCalled();
});

test.each([
    { source: "tidal" },
    { source: "youtube", trackId: "bad-id" },
    { referenceTrackId: "../track" },
    { currentSha256: "abc" },
    { sourceVersion: "https://example.net" },
    { analyzerVersion: "" },
    { match: "censored" },
    { priority: 101 },
    { probability: 0.9 },
    { status: "CENSORED" },
    { events: [{ ...analysisInput.events[0], endMs: 119 }] },
    { events: [{ ...analysisInput.events[0], referenceStartMs: 292 }] },
    { events: [{ ...analysisInput.events[0], kind: "censorship" }] },
    { events: Array.from({ length: 251 }, () => analysisInput.events[0]) },
])("rejects malformed or out-of-stage analysis data %p", async (patch) => {
    await importAnalysis({ ...analysisInput, ...patch })
        .set("x-user", "admin")
        .expect(400);
    expect(prisma.trackAudioAnalysis.createMany).not.toHaveBeenCalled();
});

test.each([
    ["uncertain", 90, []],
    ["uncertain", null, analysisInput.events],
    ["different_recording", 90, []],
    ["different_recording", null, analysisInput.events],
] as const)(
    "rejects priority and events for a %s match",
    async (match, priority, events) => {
        const body = { ...analysisInput, match, priority, events };
        jest.mocked(prisma.trackAudioAnalysis.findUnique).mockResolvedValue({
            ...body,
            id: "bad-evidence",
            createdAt: new Date("2026-12-28T12:00:00Z"),
        } as never);
        await importAnalysis(body).set("x-user", "admin").expect(400);
        expect(prisma.trackAudioAnalysis.findUnique).not.toHaveBeenCalled();
        expect(prisma.trackAudioAnalysis.createMany).not.toHaveBeenCalled();
    },
);

test("analysis import never resolves an unknown target through a provider", async () => {
    await importAnalysis({
        ...analysisInput,
        source: "youtube",
        trackId: "sameid00001",
    })
        .set("x-user", "admin")
        .expect(404);
    await importAnalysis({ ...analysisInput, source: "vk", trackId: "-1_2" })
        .set("x-user", "admin")
        .expect(404);
    jest.mocked(prisma.track.findUnique).mockResolvedValue(null);
    await importAnalysis().set("x-user", "admin").expect(404);
    jest.mocked(prisma.track.findUnique).mockResolvedValue({
        id: "track-1",
    } as never);
    jest.mocked(prisma.track.findFirst).mockResolvedValue(null);
    await importAnalysis().set("x-user", "admin").expect(404);
    expect(youtubeDownloadService.getVideoInfo).not.toHaveBeenCalled();
    expect(musicSourceCatalog.search).not.toHaveBeenCalled();
    expect(prisma.trackAudioAnalysis.createMany).not.toHaveBeenCalled();
});

test("a concurrent replay uses the stored result, while different input identities remain separate", async () => {
    const db = jest.mocked(prisma);
    db.trackYtMusic.findUnique.mockResolvedValue({
        id: "local-youtube-row",
    } as never);
    const current = {
        ...analysisInput,
        source: "youtube",
        trackId: "sameid00001",
        match: "uncertain",
        priority: null,
        events: [],
    };
    const next = {
        ...current,
        currentSha256: "c".repeat(64),
        sourceVersion: "snapshot-2",
    };
    const createdAt = new Date("2026-12-28T12:00:00Z");
    db.trackAudioAnalysis.createMany
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 1 });
    db.trackAudioAnalysis.findUniqueOrThrow
        .mockResolvedValueOnce({ ...current, id: "a1", createdAt } as never)
        .mockResolvedValueOnce({ ...next, id: "a2", createdAt } as never);
    await importAnalysis(current)
        .set("x-user", "admin")
        .expect(200, { id: "a1" });
    await importAnalysis(next).set("x-user", "admin").expect(200, { id: "a2" });
    expect(db.trackAudioAnalysis.createMany).toHaveBeenNthCalledWith(2, {
        data: next,
        skipDuplicates: true,
    });
    expect(db.trackYtMusic.findUnique).toHaveBeenCalledWith({
        where: { videoId: "sameid00001" },
        select: { id: true },
    });
    expect(db.track.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
            where: expect.objectContaining({
                id: "original-1",
                origin: "LOCAL",
                removedAt: null,
                filePath: { not: null },
            }),
        }),
    );
    expect(youtubeDownloadService.getVideoInfo).not.toHaveBeenCalled();
});

test("reviews expose offline evidence without claims about the audio of a Play or a publication", async () => {
    const db = jest.mocked(prisma);
    const imported = {
        ...analysisInput,
        id: "a1",
        createdAt: new Date("2026-12-28T12:00:00Z"),
    };
    db.trackAudioAnalysis.findMany.mockResolvedValue([imported] as never);
    db.trackAudioRevision.findMany.mockResolvedValue([
        {
            source: "library",
            trackId: "track-1",
            version: "published-file",
            id: "r1",
            status: "CENSORED",
            reports: [candidateSearch],
            _count: { reports: 1, plays: 2 },
        },
    ] as never);
    db.track.findMany.mockResolvedValue([
        {
            id: "track-1",
            title: "Local title",
            duration: 180,
            album: { artist: { name: "Local artist" } },
            _count: { plays: 11 },
        },
    ] as never);
    await reviewQueue()
        .expect(200)
        .expect(({ body }) => {
            expect(body.items).toMatchObject([
                {
                    id: "r1",
                    version: "published-file",
                    status: "CENSORED",
                    plays: 2,
                    playCount: 11,
                    reports: 1,
                    analysis: null,
                },
                {
                    status: null,
                    version: "standard",
                    plays: 0,
                    playCount: 11,
                    reports: 0,
                    replaced: false,
                    title: "Local title",
                    analysis: { ...analysisInput, id: "a1" },
                },
            ]);
        });
    await request(app)
        .patch("/api/track-audio/reviews/analysis:library:track-1")
        .set("x-user", "admin")
        .send({ status: "CENSORED" })
        .expect(404);
    expect(db.trackAudioRevision.updateMany).not.toHaveBeenCalled();
});

test("reviews count provider Plays by exact catalog IDs, not user-supplied hints", async () => {
    const db = jest.mocked(prisma);
    const createdAt = new Date("2026-12-28T12:00:00Z");
    db.play.count.mockResolvedValue(8);
    db.trackAudioRevision.findMany.mockResolvedValue([]);
    db.trackAudioAnalysis.findMany.mockResolvedValue([
        {
            ...analysisInput,
            source: "vk",
            trackId: "-1_2",
            id: "a-vk",
            createdAt,
        },
        {
            ...analysisInput,
            source: "yandex",
            trackId: "120",
            id: "a-ya",
            createdAt,
        },
        {
            ...analysisInput,
            source: "youtube",
            trackId: "sameid00001",
            id: "a-yt",
            createdAt,
        },
    ] as never);
    db.trackMusicSource.findMany.mockResolvedValue([
        {
            provider: "vk",
            providerTrackId: "-1_2",
            metadataObservedAt: createdAt,
            metadataConnectionVersion: 1,
            verifiedMetadata: {
                provider: "vk",
                id: "-1_2",
                title: "VK title",
                artists: ["Band"],
                duration: 180,
                contentVersion: "unknown",
                preview: false,
            },
            _count: { plays: 24 },
        },
        {
            provider: "yandex",
            providerTrackId: "120",
            verifiedMetadata: null,
            _count: { plays: 16 },
        },
    ] as never);
    db.trackYtMusic.findMany.mockResolvedValue([
        {
            videoId: "sameid00001",
            title: "YT title",
            artist: "Band",
            duration: 180,
            _count: { plays: 12 },
        },
    ] as never);
    await reviewQueue()
        .query({ minPlays: 13 })
        .expect(200)
        .expect(({ body }) => {
            expect(body.confirmedPlays).toBe(8);
            expect(body.items).toMatchObject([
                {
                    source: "vk",
                    trackId: "-1_2",
                    title: "VK title",
                    playCount: 24,
                },
                {
                    source: "yandex",
                    trackId: "120",
                    title: "120",
                    playCount: 16,
                },
            ]);
        });
    expect(db.trackMusicSource.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
            where: {
                OR: [
                    { provider: "vk", providerTrackId: { in: ["-1_2"] } },
                    { provider: "yandex", providerTrackId: { in: ["120"] } },
                ],
            },
        }),
    );
});

test("filters use full-track Play counts and publication state before global pagination", async () => {
    const db = jest.mocked(prisma);
    const evidence = Array.from({ length: 31 }, (_, index) => ({
        ...analysisInput,
        trackId: `eligible-${index}`,
        id: `a-${index}`,
        createdAt: new Date(2026, 11, 28, 12, 0, 0, 100 - index),
        priority: index === 3 ? null : index === 4 ? 20 : 80,
    }));
    db.trackAudioAnalysis.findMany.mockImplementation(({ where } = {}) => {
        const ids =
            where?.id && typeof where.id === "object" ? where.id.in : null;
        return Promise.resolve(
            Array.isArray(ids)
                ? evidence.filter((e) => ids.includes(e.id))
                : evidence,
        ) as never;
    });
    db.trackAudioRevision.findMany.mockResolvedValue([
        {
            source: "library",
            trackId: "eligible-5",
            version: "standard",
            id: "r1",
            status: "PENDING",
            reports: [{ ...candidateSearch, title: "Жалоба МОСТ" }],
            _count: { reports: 1, plays: 1 },
        },
    ] as never);
    db.track.findMany.mockResolvedValue(
        evidence.map(({ trackId }, index) => ({
            id: trackId,
            title: index === 0 ? "No match" : "Каменный мост",
            duration: 180,
            album: { artist: { name: "Artist" } },
            _count: { plays: index === 1 ? 2 : 40 },
        })) as never,
    );
    db.trackAudioVersion.findMany.mockResolvedValue([
        { source: "library", trackId: "eligible-2", publishedId: "published" },
        {
            source: "library",
            trackId: "eligible-6",
            draftId: "draft",
            publishedId: null,
        },
    ] as never);
    const filters = {
        q: "МОСТ",
        minPlays: 10,
        minPriority: 75,
        unreplaced: true,
    };
    const first = await reviewQueue().query(filters).expect(200);
    const second = await reviewQueue()
        .query({ ...filters, page: 1 })
        .expect(200);
    expect(first.body.hasNext).toBe(true);
    expect(second.body.hasNext).toBe(false);
    expect(first.body.items[0]).toMatchObject({
        id: "r1",
        status: "PENDING",
        plays: 1,
        playCount: 40,
        reports: 1,
        analysis: { id: "a-5" },
    });
    expect(first.body.items).toHaveLength(25);
    expect(
        second.body.items.map((row: { trackId: string }) => row.trackId),
    ).toEqual(["eligible-30"]);
    expect(
        first.body.items.map((row: { trackId: string }) => row.trackId),
    ).toEqual(evidence.slice(5, 30).map(({ trackId }) => trackId));
});

test.each([
    { minPlays: "-1" },
    { minPriority: "101" },
    { unreplaced: "yes" },
    { page: "1e2" },
    { q: "a".repeat(301) },
])("rejects invalid review filters %p", async (query) => {
    await reviewQueue().query(query).expect(400);
    expect(prisma.trackAudioRevision.findMany).not.toHaveBeenCalled();
});
