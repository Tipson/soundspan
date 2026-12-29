import type { CensorshipScan, Prisma } from "@prisma/client";
import express from "express";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import type { EligibleTrack } from "../censorshipRuns/store";
import type { CensorshipCompareInput } from "../censorshipRuns/types";

// Jest's resolver does not support this dependency's ESM-only module-sync export.
// Load the real decoder via Node; the configured router only uses trackAudioDirectory.
jest.mock(
    "music-metadata",
    () =>
        process.getBuiltinModule("module")!.createRequire(__filename)(
            "music-metadata",
        ),
    { virtual: true },
);

const mockDb = {
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    user: { findUnique: jest.fn() },
    track: {
        findMany: jest.fn<
            Promise<{ id: string; filePath: string }[]>,
            [Prisma.TrackFindManyArgs?]
        >(),
        findFirst: jest.fn<
            Promise<(Partial<EligibleTrack> & { id: string }) | null>,
            [Prisma.TrackFindFirstArgs?]
        >(),
    },
    trackAudioVersion: { findUnique: jest.fn() },
    censorshipTarget: {
        findUnique: jest.fn(),
        upsert: jest.fn(),
        update: jest.fn(),
    },
    censorshipRun: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        updateMany: jest.fn(),
    },
    censorshipScan: {
        findUnique: jest.fn<
            Promise<CensorshipScan | null>,
            [Prisma.CensorshipScanFindUniqueArgs]
        >(),
        findFirst: jest.fn(),
        create: jest.fn<
            Promise<CensorshipScan>,
            [{ data: Prisma.CensorshipScanUncheckedCreateInput }]
        >(),
        update: jest.fn<
            Promise<CensorshipScan>,
            [Prisma.CensorshipScanUpdateArgs]
        >(),
        updateMany: jest.fn(),
    },
    censorshipScanItem: {
        create: jest.fn<
            Promise<unknown>,
            [{ data: Prisma.CensorshipScanItemUncheckedCreateInput }]
        >(),
        findFirst: jest.fn<
            Promise<{ runId: string | null } | null>,
            [Prisma.CensorshipScanItemFindFirstArgs?]
        >(),
        count: jest.fn(),
    },
    censorshipEvent: { findUnique: jest.fn() },
    censorshipReference: { findMany: jest.fn() },
};
jest.mock("../../utils/db", () => ({ prisma: mockDb }));

// Load actual application config and auth against fixture-only environment values.
Object.assign(process.env, {
    DATABASE_URL: "postgresql://test:test@localhost:5432/test",
    REDIS_URL: "redis://localhost:6379",
    SESSION_SECRET: "censorship-test-session-not-a-real-secret",
    JWT_SECRET: "censorship-test-jwt-not-a-real-secret",
    SETTINGS_ENCRYPTION_KEY: "censorship-tests-only-encryption-key",
    INTERNAL_API_SECRET: "censorship-tests-only-sidecar-secret",
    MUSIC_PATH: "/unused-test-music",
    BACKEND_PROCESS_ROLE: "api",
    CENSORSHIP_DETECTION_ENABLED: "false",
    CENSORSHIP_ANALYZER_URL: "",
});

import { config } from "../../config";
import { generateToken } from "../../middleware/auth";
import { createConfiguredCensorshipRouter } from "../censorshipAdminRuntime";
import { defaultSnapshot, eligibleTrackWhere } from "../censorshipRuns/store";

const db = mockDb;
const api = "/api/admin/censorship";
const admin = {
    id: "actor",
    username: "admin",
    role: "admin",
    tokenVersion: 1,
};
const origin = "http://analyzer.test:8765";
const versionId = "1cf9d2d3-9140-48f4-9f8a-116e0d7dcddb";
const draftFile = `.track-audio/${versionId}.mp3`;
const libraryCompare = {
    baseRunId: "base",
    reference: { kind: "library", trackId: "reference" },
} satisfies CensorshipCompareInput;
const draftCompare = {
    baseRunId: "base",
    reference: { kind: "draft", versionId },
} satisfies CensorshipCompareInput;
const eventPath = `${api}/runs/base/events/event/preview`;
let root: string;
let transport: jest.SpyInstance<
    ReturnType<typeof fetch>,
    Parameters<typeof fetch>
>;

beforeEach(async () => {
    jest.resetAllMocks();
    root = await mkdtemp(join(tmpdir(), "ss-censorship-runtime-"));
    jest.replaceProperty(config.music, "musicPath", root);
    transport = jest
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Unexpected analyzer request"));
    // The test double executes callbacks using the same Prisma boundary delegates.
    db.$transaction.mockImplementation((operation) => operation(db));
    db.user.findUnique.mockResolvedValue(admin);
});

afterEach(async () => {
    jest.restoreAllMocks();
    await rm(root, { force: true, recursive: true });
});

function client({
    enabled = true,
    analyzerUrl,
}: { enabled?: boolean; analyzerUrl?: string } = {}) {
    jest.replaceProperty(config.censorship, "enabled", enabled);
    jest.replaceProperty(config.censorship, "analyzerUrl", analyzerUrl);
    const app = express();
    app.use(express.json());
    app.use(api, createConfiguredCensorshipRouter());
    return request(app);
}

const auth = `Bearer ${generateToken(admin)}`;
function compare(
    http: ReturnType<typeof client>,
    body: CensorshipCompareInput,
    key = randomUUID(),
) {
    return http
        .post(`${api}/tracks/subject/compare`)
        .set("Authorization", auth)
        .set("Idempotency-Key", key)
        .send(body);
}

const audioRevision = (bytes: string) =>
    `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
async function fileStamp(file: string) {
    const s = await stat(join(root, file), { bigint: true });
    return {
        size: Number(s.size),
        modifiedNs: String(s.mtimeNs),
        changedNs: String(s.ctimeNs),
        device: String(s.dev),
        inode: String(s.ino),
    };
}

async function track(id: string) {
    const filePath = `${id}.mp3`;
    const bytes = `synthetic fixture ${id}`;
    await writeFile(join(root, filePath), bytes);
    const file = await stat(join(root, filePath));
    return {
        id,
        title: id,
        displayTitle: null,
        duration: 60,
        filePath,
        fileSize: file.size,
        fileModified: file.mtime,
        audioHashedAt: file.mtime,
        audioHash: audioRevision(bytes),
        isrc: null,
        recordingMbid: null,
        updatedAt: file.mtime,
        album: { title: "Album", artist: { name: "Artist" } },
    } satisfies EligibleTrack & { updatedAt: Date };
}

async function fixture() {
    const subject = await track("subject");
    const reference = await track("reference");
    await mkdir(join(root, ".track-audio"));
    await writeFile(join(root, draftFile), "synthetic draft bytes");
    const target = {
        trackId: subject.id,
        generation: 1,
        latestRunId: "base",
        resultRunId: "base",
        reviewRevision: 0,
        updatedAt: subject.updatedAt,
    };
    const run = {
        id: "base",
        trackId: subject.id,
        state: "COMPLETED" as const,
        connectorSource: "library",
        audioRevision: subject.audioHash,
        referenceSetHash: "verified-reference-set",
        sourceSnapshot: defaultSnapshot(subject),
        observedInputs: { subject: await fileStamp(subject.filePath) },
    };
    const tracks = [
        { ...subject, censorshipTarget: target },
        { ...reference, censorshipTarget: null },
    ];
    const scans = new Map<string, CensorshipScan>();
    const items = new Map<string, { runId: string | null }>();
    db.track.findMany.mockImplementation(async ({ where } = {}) => {
        const ids = typeof where?.id === "object" ? where.id.in : undefined;
        return tracks.filter(
            ({ id }) => Array.isArray(ids) && ids.includes(id),
        );
    });
    db.track.findFirst.mockImplementation(
        async ({ where } = {}) =>
            tracks.find(({ id }) => id === where?.id) ?? null,
    );
    db.censorshipRun.findUnique.mockImplementation(async ({ where: { id } }) =>
        id === run.id ? run : null,
    );
    db.censorshipRun.findFirst.mockResolvedValue(run);
    db.censorshipTarget.findUnique.mockResolvedValue(target);
    db.censorshipTarget.upsert.mockResolvedValue(target);
    db.$queryRaw.mockResolvedValue([]);
    db.censorshipScan.findUnique.mockImplementation(
        async ({ where }) =>
            [...scans.values()].find(
                (scan) =>
                    where.id === scan.id ||
                    (where.actorUserId_requestKey?.actorUserId ===
                        scan.actorUserId &&
                        where.actorUserId_requestKey.requestKey ===
                            scan.requestKey),
            ) ?? null,
    );
    db.censorshipScan.create.mockImplementation(async ({ data }) => {
        const scan: CensorshipScan = {
            ...data,
            id: `scan-${scans.size + 1}`,
            state: "QUEUED",
            actorUserId: data.actorUserId ?? null,
            automatic: false,
            cursor: null,
            upperTrackId: data.upperTrackId ?? null,
            discoveryComplete: data.discoveryComplete ?? false,
            createdAt: new Date(),
            finishedAt: null,
        };
        scans.set(scan.id, scan);
        return scan;
    });
    db.censorshipRun.create.mockResolvedValue({ id: "comparison" });
    db.censorshipScanItem.create.mockImplementation(async ({ data }) => {
        items.set(data.scanId, { runId: data.runId ?? null });
        return data;
    });
    db.censorshipScanItem.findFirst.mockImplementation(
        async ({ where } = {}) =>
            typeof where?.scanId === "string"
                ? (items.get(where.scanId) ?? null)
                : null,
    );
    return { subject, reference, run, tracks, scans };
}

it("creates an exact library comparison with two pinned files and replays its saved receipt after the files disappear", async () => {
    const { subject, reference } = await fixture();
    const http = client();
    const key = randomUUID();
    await compare(http, libraryCompare, key).expect(202, {
        runId: "comparison",
    });
    expect(db.track.findMany).toHaveBeenCalledWith({
        where: {
            ...eligibleTrackWhere,
            id: { in: [subject.id, reference.id] },
        },
        select: { id: true, filePath: true },
    });
    expect(db.censorshipRun.create).toHaveBeenCalledWith(
        expect.objectContaining({
            data: expect.objectContaining({
                trackId: subject.id,
                generation: 2,
                requestedById: admin.id,
                sourceSnapshot: {
                    ...defaultSnapshot(subject),
                    comparePins: {
                        subject: await fileStamp(subject.filePath),
                        reference: await fileStamp(reference.filePath),
                    },
                    reference: {
                        kind: "library",
                        trackId: reference.id,
                        subject: defaultSnapshot(reference).subject,
                    },
                },
            }),
        }),
    );
    expect(db.censorshipScanItem.create).toHaveBeenCalledWith({
        data: { scanId: "scan-1", trackId: subject.id, runId: "comparison" },
    });

    await rm(join(root, subject.filePath));
    await rm(join(root, reference.filePath));
    await compare(http, libraryCompare, key).expect(202, {
        runId: "comparison",
    });
    await compare(http, draftCompare, key)
        .expect(409)
        .expect(({ body }) => expect(body.code).toBe("IDEMPOTENCY_CONFLICT"));
    expect(db.track.findMany).toHaveBeenCalledTimes(1);
    expect(db.censorshipRun.create).toHaveBeenCalledTimes(1);
    expect(db.censorshipScan.create).toHaveBeenCalledTimes(1);
    await compare(http, libraryCompare)
        .expect(409)
        .expect(({ body }) => expect(body.code).toBe("STALE_INPUT"));
    expect(db.censorshipRun.create).toHaveBeenCalledTimes(1);
});

it("pins a draft only after checking the exact version for the subject; a foreign or replaced draft gets no receipt", async () => {
    const { subject } = await fixture();
    const http = client();
    db.$queryRaw
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ draftId: randomUUID() }]);
    await compare(http, draftCompare)
        .expect(409)
        .expect(({ body }) => expect(body.code).toBe("STALE_INPUT"));
    expect(db.censorshipScan.create).not.toHaveBeenCalled();
    expect(db.censorshipRun.create).not.toHaveBeenCalled();
    expect(db.track.findMany).toHaveBeenCalledWith({
        where: { ...eligibleTrackWhere, id: { in: [subject.id] } },
        select: { id: true, filePath: true },
    });
    expect(db.$queryRaw).toHaveBeenLastCalledWith(
        expect.any(Array),
        subject.id,
    );

    db.$queryRaw
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ draftId: versionId }]);
    await compare(http, draftCompare).expect(202, { runId: "comparison" });
    expect(db.censorshipRun.create).toHaveBeenCalledWith(
        expect.objectContaining({
            data: expect.objectContaining({
                sourceSnapshot: {
                    ...defaultSnapshot(subject),
                    comparePins: {
                        subject: await fileStamp(subject.filePath),
                        reference: await fileStamp(draftFile),
                    },
                    reference: {
                        kind: "draft",
                        trackId: subject.id,
                        versionId,
                    },
                },
            }),
        }),
    );
});

it("rejects ineligible library rows, a draft disguised as a library file, and catalog path drift before storing compare", async () => {
    const { subject, reference, tracks } = await fixture();
    const http = client();
    db.track.findMany.mockResolvedValueOnce([subject]);
    await compare(http, libraryCompare)
        .expect(409)
        .expect(({ body }) => expect(body.code).toBe("STALE_INPUT"));
    expect(db.$queryRaw).not.toHaveBeenCalled();
    tracks[1].filePath = draftFile;
    await compare(http, libraryCompare)
        .expect(409)
        .expect(({ body }) => expect(body.code).toBe("STALE_INPUT"));
    expect(db.$queryRaw).not.toHaveBeenCalled();
    tracks[1].filePath = reference.filePath;

    // Before the transaction the path was valid; after locking the catalog row
    // its pointer has changed despite the same audio hash and track identity.
    db.track.findFirst.mockResolvedValueOnce(subject).mockResolvedValueOnce({
        ...reference,
        filePath: "changed.mp3",
    });
    await compare(http, libraryCompare)
        .expect(409)
        .expect(({ body }) => {
            expect(body.code).toBe("STALE_INPUT");
            expect(JSON.stringify(body)).not.toContain("changed.mp3");
        });
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.censorshipScan.create).not.toHaveBeenCalled();
    expect(db.censorshipRun.create).not.toHaveBeenCalled();
});

it("uses the SQL scan service for create, status and cancellation through a configured router", async () => {
    const { scans } = await fixture();
    const http = client();
    db.track.findFirst.mockResolvedValueOnce({ id: "upper" });
    db.censorshipScan.findFirst.mockResolvedValue(null);
    db.censorshipScanItem.count.mockResolvedValue(0);
    db.censorshipScan.update.mockImplementation(async ({ where, data }) => {
        const scan = scans.get(where.id!)!;
        Object.assign(scan, data);
        return scan;
    });
    await http
        .post(`${api}/scans`)
        .set("Authorization", auth)
        .set("Idempotency-Key", randomUUID())
        .send({ scope: "library", mode: "force" })
        .expect(202, { scanId: "scan-1", state: "QUEUED" });
    expect(scans.get("scan-1")).toMatchObject({
        actorUserId: admin.id,
        mode: "FORCE",
        scope: "LIBRARY",
        upperTrackId: "upper",
    });
    await http
        .get(`${api}/scans/scan-1`)
        .set("Authorization", auth)
        .expect(200)
        .expect(({ body }) => {
            expect(body).toMatchObject({
                state: "QUEUED",
                scope: "LIBRARY",
                counts: { discovered: 0, queued: 0 },
            });
        });
    await http
        .delete(`${api}/scans/scan-1`)
        .set("Authorization", auth)
        .expect(202, { scanId: "scan-1", state: "CANCELLED" });
    await http
        .get(`${api}/scans/scan-1`)
        .set("Authorization", auth)
        .expect(200)
        .expect(({ body }) => expect(body.state).toBe("CANCELLED"));
    expect(transport).not.toHaveBeenCalled();
});

async function previewFixture() {
    const { subject, run } = await fixture();
    const draftRevision = audioRevision("synthetic draft bytes");
    db.censorshipEvent.findUnique.mockResolvedValue({
        id: "event",
        runId: run.id,
        referenceId: "draft",
        startMs: 5000,
        endMs: 6000,
        referenceStartMs: 9000,
        referenceEndMs: 10000,
    });
    db.censorshipReference.findMany.mockResolvedValue([
        {
            id: "draft",
            runId: run.id,
            kind: "AUDIO_DRAFT",
            contentHash: draftRevision,
            locator: {
                targetTrackId: subject.id,
                draftId: versionId,
                audioRevision: draftRevision,
                observedInput: await fileStamp(draftFile),
                durationMs: 12_000,
            },
        },
    ]);
    db.trackAudioVersion.findUnique.mockResolvedValue({
        source: "library",
        trackId: subject.id,
        draftId: versionId,
    });
    return { subject, draftRevision };
}

const enqueuePreview = (http: ReturnType<typeof client>) =>
    http.post(eventPath).set("Authorization", auth).send({ side: "reference" });

it("sends an authorized draft preview to the configured analyzer origin and withholds clips for changed files", async () => {
    const { subject, draftRevision } = await previewFixture();
    const http = client({ analyzerUrl: origin });
    let jobId = "";
    transport
        .mockImplementationOnce(async (input) => {
            jobId = new URL(String(input)).pathname.split("/").at(-1)!;
            return new Response(null, { status: 404 });
        })
        .mockImplementationOnce(async () =>
            Response.json({ jobId }, { status: 202 }),
        );
    await enqueuePreview(http).expect(202, {
        state: "queued",
        retryAfterSeconds: 1,
    });
    expect(jobId).toMatch(/^[a-f0-9]{64}$/);
    expect(transport).toHaveBeenNthCalledWith(
        1,
        `${origin}/v1/jobs/${jobId}`,
        expect.objectContaining({ method: "GET" }),
    );
    expect(transport).toHaveBeenNthCalledWith(
        2,
        `${origin}/v1/jobs`,
        expect.objectContaining({
            method: "POST",
            redirect: "error",
            headers: {
                "x-internal-secret": config.internalApiSecret,
                "content-type": "application/json",
            },
        }),
    );
    expect(JSON.parse(String(transport.mock.calls[1][1]?.body))).toEqual({
        runId: "base",
        stage: "preview",
        leaseToken: expect.stringMatching(/^[a-f0-9]{64}$/),
        algorithmVersion: "rules-v1",
        subject: {
            root: "track_audio",
            relativePath: `${versionId}.mp3`,
            audioRevision: draftRevision,
        },
        references: [],
        settings: { startMs: 6000, endMs: 12000 },
    });
    const clip = Buffer.from([1, 2, 3, 4]);
    const ready = () =>
        Response.json({
            jobId,
            state: "done",
            result: {
                schemaVersion: 1,
                stage: "preview",
                startMs: 6000,
                endMs: 12000,
                mediaKey: jobId,
            },
        });
    transport
        .mockImplementationOnce(async () => ready())
        .mockImplementationOnce(
            async () =>
                new Response(new Uint8Array(clip), {
                    headers: { "content-type": "audio/mpeg" },
                }),
        );
    const getClip = () =>
        http
            .get(eventPath)
            .set("Authorization", auth)
            .query({ side: "reference" });
    await getClip()
        .expect(200)
        .expect("Content-Type", "audio/mpeg")
        .expect("Content-Length", "4");
    expect(transport).toHaveBeenNthCalledWith(
        4,
        `${origin}/v1/jobs/${jobId}/media`,
        expect.objectContaining({ method: "GET" }),
    );

    transport
        .mockImplementationOnce(async () => ready())
        .mockImplementationOnce(async () => {
            // The authorized target changes while the sidecar serves an already cached draft clip.
            await writeFile(
                join(root, "replacement.mp3"),
                "fresh replacement bytes",
            );
            await rename(
                join(root, "replacement.mp3"),
                join(root, subject.filePath),
            );
            return new Response(new Uint8Array(clip), {
                headers: { "content-type": "audio/mpeg" },
            });
        });
    await getClip()
        .expect(409)
        .expect(({ body }) => expect(body.code).toBe("STALE_INPUT"));
    expect(transport).toHaveBeenCalledTimes(6);
    await getClip()
        .expect(409)
        .expect(({ body }) => expect(body.code).toBe("STALE_INPUT"));
    expect(transport).toHaveBeenCalledTimes(6);
});

it("mounts the feature gate and keeps preview optional without bypassing catalog authorization", async () => {
    const disabled = client({ enabled: false });
    await disabled
        .get(`${api}/tracks`)
        .expect(404)
        .expect("Cache-Control", "private, no-store");
    expect(db.user.findUnique).not.toHaveBeenCalled();
    await previewFixture();
    const http = client();
    await enqueuePreview(http)
        .expect(503)
        .expect(({ body }) => expect(body.code).toBe("ANALYZER_UNAVAILABLE"));
    db.censorshipEvent.findUnique.mockResolvedValueOnce({
        id: "event",
        runId: "foreign",
        referenceId: "draft",
    });
    await enqueuePreview(http)
        .expect(404)
        .expect(({ body }) => expect(body.code).toBe("NOT_FOUND"));
    expect(transport).not.toHaveBeenCalled();
});
