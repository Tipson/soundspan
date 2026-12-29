import express from "express";
import { createHash } from "node:crypto";
import {
    mkdir,
    mkdtemp,
    rm,
    symlink,
    truncate,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { config } from "../../config";
import { prisma } from "../../utils/db";
import { youtubeDownloadService } from "../../services/youtubeDownload";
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
        trackAudioAnalysis: {
            createMany: jest.fn(),
            findUnique: jest.fn(),
            findUniqueOrThrow: jest.fn(),
            findMany: jest.fn(),
            update: jest.fn(),
        },
        trackLyrics: { findUnique: jest.fn() },
        trackAudioVersion: {
            findUnique: jest.fn(),
            findFirst: jest.fn(),
            findMany: jest.fn(),
            upsert: jest.fn(),
            update: jest.fn(),
        },
        $transaction: jest.fn(),
    },
}));

const app = express();
app.use(express.json());
app.use("/api/track-audio", router);

let root: string;

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "soundspan-analysis-review-"));
    config.music.musicPath = root;
    jest.resetAllMocks();
    jest.mocked(prisma.track.findMany).mockResolvedValue([]);
    jest.mocked(prisma.trackAudioVersion.findMany).mockResolvedValue([]);
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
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

const analysisUrl = "/api/track-audio/analyses/a1";

test("analysis decisions address the exact snapshot and never change reports, Plays or publication", async () => {
    const db = jest.mocked(prisma);
    const first = {
        ...analysisInput,
        id: "a1",
        decision: null,
        decisionAt: null,
        candidateLibraryTrackId: null,
    };
    const next = { ...first, id: "a2", sourceVersion: "snapshot-2" };
    let stored = first as Omit<typeof first, "decision" | "decisionAt"> & {
        decision: string | null;
        decisionAt: Date | null;
    };
    db.trackAudioAnalysis.update.mockImplementation(({ where, data }) => {
        if (where.id !== "a1")
            return Promise.reject({ code: "P2025" }) as never;
        stored = { ...stored, ...data } as typeof stored;
        return Promise.resolve({
            id: stored.id,
            decision: stored.decision,
            decisionAt: stored.decisionAt,
        }) as never;
    });
    db.trackAudioAnalysis.findMany.mockImplementation(
        ({ where } = {}) =>
            Promise.resolve(where ? [stored] : [first]) as never,
    );
    db.trackAudioRevision.findMany.mockResolvedValue([]);
    db.play.count.mockResolvedValue(0);
    const patch = (body: object, url = analysisUrl) =>
        request(app).patch(`${url}/review`).send(body);
    await patch({ decision: "confirmed" }).expect(401);
    await patch({ decision: "confirmed" })
        .set("x-user", "listener")
        .expect(403);
    await patch({ decision: "pending" }).set("x-user", "admin").expect(400);
    await patch({ decision: "confirmed", status: "CENSORED" })
        .set("x-user", "admin")
        .expect(400);
    await patch({}).set("x-user", "admin").expect(400);
    await patch({ decision: "confirmed" }, "/api/track-audio/analyses/missing")
        .set("x-user", "admin")
        .expect(404);
    for (const decision of ["confirmed", "dismissed", "uncertain", null]) {
        const { body } = await patch({ decision })
            .set("x-user", "admin")
            .expect(200);
        expect(body).toEqual({
            id: "a1",
            decision,
            decisionAt: expect.any(String),
        });
        expect(Number.isFinite(Date.parse(body.decisionAt))).toBe(true);
        await reviewQueue()
            .expect(200)
            .expect((result) => {
                expect(result.body.confirmedPlays).toBe(0);
                expect(result.body.items[0]).toMatchObject({
                    status: null,
                    analysis: {
                        id: "a1",
                        decision,
                        decisionAt: body.decisionAt,
                        candidateLibraryTrackId: null,
                    },
                });
            });
    }
    db.trackAudioAnalysis.findMany.mockResolvedValue([next] as never);
    await reviewQueue()
        .expect(200)
        .expect((result) => {
            expect(result.body.items[0].analysis).toMatchObject({
                id: "a2",
                decision: null,
                decisionAt: null,
            });
        });
    expect(db.trackAudioRevision.updateMany).not.toHaveBeenCalled();
    expect(db.trackAudioReport.upsert).not.toHaveBeenCalled();
    expect(db.play.updateMany).not.toHaveBeenCalled();
    expect(db.trackAudioVersion.update).not.toHaveBeenCalled();
});

test("provider evidence can bind only an explicit existing local candidate and replays cannot change the binding", async () => {
    const db = jest.mocked(prisma);
    const remote = {
        ...analysisInput,
        source: "youtube",
        trackId: "sameid00001",
        candidateLibraryTrackId: "local-current",
    };
    await importAnalysis({
        ...analysisInput,
        candidateLibraryTrackId: "local-current",
    })
        .set("x-user", "admin")
        .expect(400);
    db.trackYtMusic.findUnique.mockResolvedValue({
        id: "remote-target",
    } as never);
    db.track.findFirst.mockImplementation(
        ({ where } = {}) =>
            Promise.resolve(
                where?.id === "original-1" && where?.origin === "LOCAL"
                    ? { id: "original-1" }
                    : null,
            ) as never,
    );
    await importAnalysis(remote).set("x-user", "admin").expect(404);
    expect(db.trackAudioAnalysis.createMany).not.toHaveBeenCalled();
    db.track.findFirst.mockImplementation(
        ({ where } = {}) =>
            Promise.resolve(
                where?.origin === "LOCAL" &&
                    where?.removedAt === null &&
                    where?.filePath &&
                    typeof where.id === "string"
                    ? { id: where.id }
                    : null,
            ) as never,
    );
    db.trackAudioAnalysis.findUniqueOrThrow.mockResolvedValue({
        ...remote,
        id: "a1",
    } as never);
    await importAnalysis(remote)
        .set("x-user", "admin")
        .expect(200, { id: "a1" });
    expect(db.trackAudioAnalysis.createMany).toHaveBeenCalledWith({
        data: remote,
        skipDuplicates: true,
    });
    db.trackAudioAnalysis.findUnique.mockResolvedValue({
        ...remote,
        id: "a1",
        decision: "confirmed",
    } as never);
    await importAnalysis(remote)
        .set("x-user", "admin")
        .expect(200, { id: "a1" });
    await importAnalysis({ ...remote, candidateLibraryTrackId: null })
        .set("x-user", "admin")
        .expect(409);
    await importAnalysis({ ...remote, candidateLibraryTrackId: "another" })
        .set("x-user", "admin")
        .expect(409);
    expect(db.trackAudioAnalysis.createMany).toHaveBeenCalledTimes(1);
    expect(db.trackAudioAnalysis.update).not.toHaveBeenCalled();
});

const sha256 = (bytes: Buffer) =>
    createHash("sha256").update(bytes).digest("hex");
const currentBytes = Buffer.from("synthetic-current");
const referenceBytes = Buffer.from("synthetic-reference");
const audio = (side: string) =>
    request(app).get(`${analysisUrl}/audio/${side}`);
const lyrics = () => request(app).get(`${analysisUrl}/lyrics`);

async function localSnapshots({
    source = "library",
    candidateLibraryTrackId = null,
}: {
    source?: string;
    candidateLibraryTrackId?: string | null;
} = {}) {
    const db = jest.mocked(prisma);
    const stored = {
        ...analysisInput,
        id: "a1",
        source,
        trackId: source === "library" ? "track-1" : "sameid00001",
        candidateLibraryTrackId,
        currentSha256: sha256(currentBytes),
        referenceSha256: sha256(referenceBytes),
    };
    db.trackAudioAnalysis.findUnique.mockResolvedValue(stored as never);
    db.track.findFirst.mockImplementation(({ where } = {}) => {
        if (
            where?.origin !== "LOCAL" ||
            where.removedAt !== null ||
            !where.filePath
        )
            return Promise.resolve(null) as never;
        if (where.id === "original-1")
            return Promise.resolve({ filePath: "reference.mp3" }) as never;
        if (where.id === (candidateLibraryTrackId ?? "track-1"))
            return Promise.resolve({ filePath: "current.mp3" }) as never;
        return Promise.resolve(null) as never;
    });
    await writeFile(join(root, "current.mp3"), currentBytes);
    await writeFile(join(root, "reference.mp3"), referenceBytes);
    return stored;
}

test("local A/B is admin-only and returns only hash-verified full or ranged bytes", async () => {
    await localSnapshots();
    await audio("current").expect(401);
    await audio("current").set("x-user", "listener").expect(403);
    await audio("other").set("x-user", "admin").expect(400);
    expect(prisma.trackAudioAnalysis.findUnique).not.toHaveBeenCalled();
    const current = await audio("current")
        .set("x-user", "admin")
        .expect(200)
        .expect("Cache-Control", "private, no-store")
        .expect("Content-Type", "audio/mpeg")
        .expect("Accept-Ranges", "bytes");
    expect(current.body).toEqual(currentBytes);
    const partial = await audio("reference")
        .set("x-user", "admin")
        .set("Range", "bytes=1-3")
        .expect(206)
        .expect("Content-Range", `bytes 1-3/${referenceBytes.length}`);
    expect(partial.body).toEqual(referenceBytes.subarray(1, 4));
    await audio("reference")
        .set("x-user", "admin")
        .set("Range", "bytes=1000-")
        .expect(416)
        .expect("Content-Range", `bytes */${referenceBytes.length}`);
    await audio("reference")
        .set("x-user", "admin")
        .set("Range", "bytes=0-1,4-5")
        .expect(416);
    await request(app)
        .head(`${analysisUrl}/audio/reference`)
        .set("x-user", "admin")
        .expect(200)
        .expect("Content-Length", String(referenceBytes.length));
    expect(prisma.trackAudioVersion.findFirst).not.toHaveBeenCalled();
    expect(prisma.play.findFirst).not.toHaveBeenCalled();
});

test("preview capacity is shared with lyrics and restored after requests finish", async () => {
    const stored = await localSnapshots();
    const lookup = jest.mocked(prisma.trackAudioAnalysis.findUnique);
    let active = 0;
    let started!: () => void;
    const admitted = new Promise<void>((resolve) => {
        started = resolve;
    });
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
        release = resolve;
    });
    const hold = () => {
        if (++active === 2) started();
        return wait.then(() => stored) as never;
    };
    lookup.mockImplementationOnce(hold).mockImplementationOnce(hold);
    const first = audio("current")
        .set("x-user", "admin")
        .then((response) => response);
    const second = audio("reference")
        .set("x-user", "admin")
        .then((response) => response);
    try {
        expect(
            await Promise.race([
                admitted.then(() => true),
                first.then(() => false),
                second.then(() => false),
            ]),
        ).toBe(true);
        await lyrics()
            .set("x-user", "admin")
            .expect(429, { error: "analysis_preview_busy" });
        expect(lookup).toHaveBeenCalledTimes(2);
    } finally {
        release();
        const responses = await Promise.all([first, second]);
        expect(responses.map(({ status }) => status)).toEqual([200, 200]);
    }
    await audio("reference").set("x-user", "admin").expect(200);
});

test("provider A/B never guesses local current IDs and checks the explicit candidate hash", async () => {
    await localSnapshots({ source: "youtube" });
    await audio("current").set("x-user", "admin").expect(404);
    expect(prisma.track.findFirst).not.toHaveBeenCalled();
    await localSnapshots({
        source: "youtube",
        candidateLibraryTrackId: "local-current",
    });
    expect(
        (await audio("current").set("x-user", "admin").expect(200)).body,
    ).toEqual(currentBytes);
    await writeFile(join(root, "current.mp3"), referenceBytes);
    await audio("current")
        .set("x-user", "admin")
        .expect(409, { error: "analysis_audio_conflict" });
    await rm(join(root, "reference.mp3"));
    await audio("reference").set("x-user", "admin").expect(404);
    expect(youtubeDownloadService.getVideoInfo).not.toHaveBeenCalled();
    expect(prisma.trackAudioVersion.findFirst).not.toHaveBeenCalled();
});

test("A/B rejects changed bytes, outside paths, symlink escapes, non-files and files over 32 MiB", async () => {
    await localSnapshots();
    await writeFile(join(root, "reference.mp3"), currentBytes);
    await audio("reference")
        .set("x-user", "admin")
        .set("Range", "bytes=0-0")
        .expect(409, { error: "analysis_audio_conflict" });
    await request(app)
        .head(`${analysisUrl}/audio/reference`)
        .set("x-user", "admin")
        .expect(409);
    await truncate(join(root, "reference.mp3"), 32 * 1024 * 1024 + 1);
    await audio("reference").set("x-user", "admin").expect(409);
    const outside = await mkdtemp(join(tmpdir(), "soundspan-outside-"));
    try {
        const outsideFile = join(outside, "reference.mp3");
        await writeFile(outsideFile, referenceBytes);
        await rm(join(root, "reference.mp3"));
        await symlink(outsideFile, join(root, "reference.mp3"));
        await audio("reference").set("x-user", "admin").expect(409);
        await rm(join(root, "reference.mp3"));
        await mkdir(join(root, "reference.mp3"));
        await audio("reference").set("x-user", "admin").expect(409);
        await symlink(outside, join(root, "linked"));
        for (const filePath of [
            outsideFile,
            `../${outside.split("/").at(-1)}/reference.mp3`,
            "linked/reference.mp3",
        ]) {
            jest.mocked(prisma.track.findFirst).mockResolvedValueOnce({
                filePath,
            } as never);
            await audio("reference").set("x-user", "admin").expect(409);
        }
    } finally {
        await rm(outside, { recursive: true });
    }
});

test("lyrics use only the verified original's local cache or bounded sidecar", async () => {
    await localSnapshots();
    const db = jest.mocked(prisma);
    const empty = { plainLyrics: null, syncedLyrics: null };
    await lyrics().expect(401);
    await lyrics().set("x-user", "listener").expect(403);
    expect(db.trackAudioAnalysis.findUnique).not.toHaveBeenCalled();
    const cached = {
        plainLyrics: "synthetic embedded lyric",
        syncedLyrics: null,
        source: "embedded",
        updatedAt: new Date(),
    };
    db.trackLyrics.findUnique.mockResolvedValue(cached as never);
    await lyrics()
        .set("x-user", "admin")
        .expect("Cache-Control", "private, no-store")
        .expect(200, { plainLyrics: cached.plainLyrics, syncedLyrics: null });
    expect(db.trackLyrics.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { trackId: "original-1" } }),
    );
    const sidecar = "[00:02.30] Синтетическая строка\n";
    await writeFile(join(root, "reference.lrc"), sidecar);
    for (const change of [
        { source: "lrclib:v2" },
        { source: "lrclib" },
        { source: "unknown" },
        { updatedAt: new Date(0) },
    ]) {
        db.trackLyrics.findUnique.mockResolvedValue({
            ...cached,
            ...change,
        } as never);
        await lyrics()
            .set("x-user", "admin")
            .expect(200, { plainLyrics: null, syncedLyrics: sidecar });
    }
    await truncate(join(root, "reference.lrc"), 256 * 1024 + 1);
    await lyrics().set("x-user", "admin").expect(200, empty);
    await rm(join(root, "reference.lrc"));
    const outside = await mkdtemp(join(tmpdir(), "soundspan-lyrics-outside-"));
    try {
        await writeFile(join(outside, "reference.lrc"), sidecar);
        await symlink(
            join(outside, "reference.lrc"),
            join(root, "reference.lrc"),
        );
        await lyrics().set("x-user", "admin").expect(200, empty);
    } finally {
        await rm(outside, { recursive: true });
    }
    await writeFile(join(root, "reference.mp3"), currentBytes);
    db.trackLyrics.findUnique.mockResolvedValue(cached as never);
    await lyrics().set("x-user", "admin").expect(200, empty);
});
