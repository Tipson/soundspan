import type { PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";
import {
    mkdir,
    mkdtemp,
    rename,
    rm,
    stat,
    symlink,
    utimes,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectCensorshipInput } from "../../censorshipLocalInput";
import { createAdminCensorshipCatalog } from "../catalog";
import { decodeListCursor, encodeListCursor } from "../cursor";
import { listSchema } from "../schemas";

const revision = `sha256:${"a".repeat(64)}`;
const referenceRevision = `sha256:${"b".repeat(64)}`;
const draftId = "1cf9d2d3-9140-48f4-9f8a-116e0d7dcddb";
const hash = (value: string) =>
    createHash("sha256").update(value).digest("hex");
const reviewInput = {
    actorUserId: "user",
    requestKey: "key",
    trackId: "t1",
    runId: "r1",
    scope: "EVENT",
    eventId: "e1",
    label: "MUTED",
    expectedReviewRevision: 0,
} as const;
let root: string;

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "soundspan-admin-censorship-"));
});
afterEach(async () => {
    await rm(root, { force: true, recursive: true });
});

async function fixture() {
    await writeFile(join(root, "song.mp3"), Buffer.from([1, 2, 3, 4]));
    const file = await stat(join(root, "song.mp3"));
    const target = {
        trackId: "t1",
        reviewRevision: 0,
        generation: 1,
        latestRunId: "r1",
        resultRunId: "r1",
        updatedAt: new Date(),
    };
    const track = {
        id: "t1",
        duration: 60,
        title: "Synthetic",
        displayTitle: null,
        filePath: "song.mp3",
        fileModified: file.mtime,
        fileSize: file.size,
        audioHash: revision,
        audioHashedAt: file.mtime,
        updatedAt: file.mtime,
        removedAt: null,
        origin: "LOCAL",
        album: { title: "Fixture", artist: { name: "Fixture Artist" } },
        censorshipTarget: target,
    };
    const run = {
        id: "r1",
        trackId: "t1",
        state: "COMPLETED",
        stage: "FINALIZE",
        connectorSource: "library",
        audioRevision: revision,
        referenceSetHash: "set",
        priority: 60,
        pCensored: null,
        calibrationId: null,
        machineDecision: "SUSPECTED",
        coverage: {
            schemaVersion: 1,
            checkedWindows: 2,
            text: "private-transcript",
        },
        observedInputs: {
            subject: await inspectCensorshipInput(root, "song.mp3"),
        },
        reasonCodes: ["TEST"],
        lastErrorCode: null,
        createdAt: new Date(),
        startedAt: null,
        finishedAt: new Date(),
        sourceSnapshot: {
            schemaVersion: 1,
            expectedAudioRevision: revision,
            reference: null,
            subject: {
                trackId: "t1",
                title: track.title,
                artist: track.album.artist.name,
                album: track.album.title,
                durationMs: 60000,
                recordingMbid: null,
                isrc: null,
                audioRevision: revision,
                fileModified: file.mtime.toISOString(),
                fileSize: file.size,
                pathFingerprint: hash("song.mp3"),
            },
        },
    };
    const event = {
        id: "e1",
        runId: "r1",
        stableKey: "stable",
        clusterKey: "cluster",
        kind: "BLEEP",
        isControl: false,
        startMs: 4000,
        endMs: 5000,
        uncertaintyMs: 70,
        referenceId: null as string | null,
        referenceStartMs: null as number | null,
        referenceEndMs: null as number | null,
        eventScore: 60,
        evidence: {
            T: 1,
            lyrics: "private-transcript",
            path: "/private/sample",
        },
        counterEvidence: {},
    };
    const db = {
        track: {
            findFirst: jest.fn().mockResolvedValue(track),
            findMany: jest.fn(),
        },
        trackAudioVersion: { findUnique: jest.fn().mockResolvedValue(null) },
        censorshipTarget: {
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            findMany: jest.fn(),
        },
        censorshipRun: {
            findFirst: jest.fn().mockResolvedValue(run),
            findMany: jest.fn().mockResolvedValue([run]),
        },
        censorshipEvent: {
            findUnique: jest.fn().mockResolvedValue(event),
            findMany: jest.fn().mockResolvedValue([event]),
        },
        censorshipReference: { findMany: jest.fn().mockResolvedValue([]) },
        censorshipReview: {
            findFirst: jest.fn().mockResolvedValue(null),
            findMany: jest.fn().mockResolvedValue([]),
            findUnique: jest.fn().mockResolvedValue(null),
            create: jest
                .fn()
                .mockImplementation(({ data }) => ({ ...data, id: "review" })),
        },
        $transaction: jest.fn(),
    };
    db.$transaction.mockImplementation((fn) => fn(db));
    return {
        db,
        track,
        target,
        run,
        event,
        catalog: createAdminCensorshipCatalog({
            db: db as unknown as PrismaClient,
            musicPath: root,
        }),
    };
}

it("keeps unscanned tracks visible and rejects cross-track history", async () => {
    const { db, catalog } = await fixture();
    db.censorshipRun.findMany.mockResolvedValue([]);
    await expect(catalog.detail("t1")).resolves.toMatchObject({
        resultRun: null,
        events: [],
        references: [],
        stale: false,
    });
    db.censorshipRun.findMany.mockResolvedValue([{ id: "r2", trackId: "t2" }]);
    await expect(catalog.detail("t1", "r2")).resolves.toBeNull();
});

it("does not disclose internal snapshots or raw evidence; exposes stale cards without clips", async () => {
    const { catalog } = await fixture();
    const detail = await catalog.detail("t1");
    expect(detail).toMatchObject({
        stale: false,
        events: [{ id: "e1", evidence: { T: 1 } }],
        resultRun: { coverage: { checkedWindows: 2 } },
    });
    expect(JSON.stringify(detail)).not.toMatch(
        /private-transcript|private\/sample|sourceSnapshot|pathFingerprint/,
    );
    await writeFile(join(root, "song.mp3"), "different-size");
    await expect(catalog.detail("t1")).resolves.toMatchObject({
        stale: true,
        staleReasons: ["AUDIO_REVISION_CHANGED"],
    });
    await expect(
        catalog.authorizePreview("r1", "e1", "target"),
    ).rejects.toMatchObject({ code: "STALE_INPUT" });
    await expect(catalog.review(reviewInput)).rejects.toMatchObject({
        code: "STALE_INPUT",
    });
});

it("projects only controlled evidence fields and suppresses unsafe calibration IDs in both views", async () => {
    const { catalog, run, event, db, track, target } = await fixture();
    Object.assign(run, {
        pCensored: 0.9,
        calibrationId: "/private/model.config",
    });
    Object.assign(event.evidence, {
        frequencyHz: 900,
        A: 1,
        ASource: "dsp",
        AReason: "NARROWBAND_TONE",
        source: "private-transcript",
        rawToken: 17,
        relativePath: "cache.mp3",
        measurements: { frequencyHz: 900, privateTranscript: 123 },
    });
    db.censorshipTarget.findMany.mockResolvedValue([{ ...target, track }]);
    db.track.findMany.mockResolvedValue([]);
    const detail = await catalog.detail("t1");
    expect(detail).toMatchObject({
        resultRun: { calibrationId: null, pCensored: null },
        events: [
            {
                evidence: {
                    frequencyHz: 900,
                    A: 1,
                    ASource: "dsp",
                    AReason: "NARROWBAND_TONE",
                    measurements: { frequencyHz: 900 },
                },
            },
        ],
    });
    expect(JSON.stringify(detail)).not.toMatch(
        /privateTranscript|private-transcript|rawToken|relativePath|model\.config|cache\.mp3/,
    );
    const page = await catalog.list(listSchema.parse({ sort: "updated_desc" }));
    expect(page.items).toMatchObject([
        { calibrationId: null, pCensored: null },
    ]);
});

it("fails closed without an observed stat and after same-size replacement with restored mtime", async () => {
    const { run, catalog } = await fixture();
    const subject = run.observedInputs.subject;
    Object.assign(run, {
        observedInputs: {
            subject: { size: subject.size, modifiedNs: subject.modifiedNs },
        },
    });
    await expect(
        catalog.authorizePreview("r1", "e1", "target"),
    ).rejects.toMatchObject({ code: "STALE_INPUT" });
    run.observedInputs = { subject };
    const path = join(root, "song.mp3");
    const prior = await stat(path);
    const replacement = join(root, "replacement.mp3");
    await writeFile(replacement, Buffer.from([4, 3, 2, 1]));
    await utimes(replacement, prior.atime, prior.mtime);
    await rename(replacement, path);
    await expect(
        catalog.authorizePreview("r1", "e1", "target"),
    ).rejects.toMatchObject({ code: "STALE_INPUT" });
});

it("checks event ownership, clamps clip windows, and refuses symlink escapes", async () => {
    const { db, catalog } = await fixture();
    db.censorshipEvent.findUnique.mockResolvedValueOnce({
        id: "e2",
        runId: "another-run",
    });
    await expect(
        catalog.authorizePreview("r1", "e2", "target"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
        catalog.authorizePreview("r1", "e1", "target"),
    ).resolves.toMatchObject({
        startMs: 1000,
        endMs: 8000,
        source: {
            root: "library",
            relativePath: "song.mp3",
            audioRevision: revision,
        },
    });
    await rm(join(root, "song.mp3"));
    await symlink("/dev/null", join(root, "song.mp3"));
    await expect(
        catalog.authorizePreview("r1", "e1", "target"),
    ).rejects.toMatchObject({ code: "STALE_INPUT" });
});

it("clamps draft reference padding at EOF, and rejects a replaced or foreign draft UUID", async () => {
    const { db, event, catalog } = await fixture();
    await mkdir(join(root, ".track-audio"));
    const path = join(root, ".track-audio", `${draftId}.mp3`);
    await writeFile(path, "synthetic");
    event.referenceId = "ref1";
    event.referenceStartMs = 16_000;
    event.referenceEndMs = 17_000;
    db.censorshipReference.findMany.mockResolvedValue([
        {
            id: "ref1",
            runId: "r1",
            kind: "AUDIO_DRAFT",
            contentHash: referenceRevision,
            locator: {
                targetTrackId: "t1",
                draftId,
                audioRevision: referenceRevision,
                durationMs: 18_000,
                observedInput: await inspectCensorshipInput(
                    root,
                    `.track-audio/${draftId}.mp3`,
                ),
            },
        },
    ]);
    db.trackAudioVersion.findUnique.mockResolvedValueOnce({
        source: "library",
        trackId: "t2",
        draftId,
    });
    await expect(
        catalog.authorizePreview("r1", "e1", "reference"),
    ).rejects.toMatchObject({ code: "STALE_INPUT" });
    db.trackAudioVersion.findUnique.mockResolvedValue({
        source: "library",
        trackId: "t1",
        draftId,
    });
    await expect(
        catalog.authorizePreview("r1", "e1", "reference"),
    ).resolves.toMatchObject({
        startMs: 13_000,
        endMs: 18_000,
        source: {
            root: "track_audio",
            relativePath: `${draftId}.mp3`,
            audioRevision: referenceRevision,
        },
    });
    db.trackAudioVersion.findUnique.mockResolvedValue({
        source: "library",
        trackId: "t1",
        draftId: null,
    });
    await expect(
        catalog.authorizePreview("r1", "e1", "reference"),
    ).rejects.toMatchObject({ code: "STALE_INPUT" });
});

it("uses only valid measured library reference bounds for preview", async () => {
    const { db, track, event, catalog } = await fixture();
    await writeFile(join(root, "reference.mp3"), "synthetic reference");
    db.track.findFirst.mockImplementation(async ({ where }) =>
        where.id === "t1"
            ? track
            : {
                  ...track,
                  id: "t2",
                  filePath: "reference.mp3",
                  duration: 30,
                  censorshipTarget: null,
              },
    );
    event.referenceId = "ref1";
    event.referenceStartMs = 16_000;
    event.referenceEndMs = 18_000;
    const reference = {
        id: "ref1",
        runId: "r1",
        kind: "AUDIO_LIBRARY",
        contentHash: referenceRevision,
        locator: {
            trackId: "t2",
            audioRevision: referenceRevision,
            observedInput: await inspectCensorshipInput(root, "reference.mp3"),
        },
    };
    db.censorshipReference.findMany.mockResolvedValue([
        { ...reference, locator: { ...reference.locator, durationMs: 18_000 } },
    ]);
    await expect(
        catalog.authorizePreview("r1", "e1", "reference"),
    ).resolves.toMatchObject({
        startMs: 13_000,
        endMs: 18_000,
        source: { root: "library", relativePath: "reference.mp3" },
    });
    event.referenceEndMs = 18_001;
    await expect(
        catalog.authorizePreview("r1", "e1", "reference"),
    ).rejects.toMatchObject({ code: "STALE_INPUT" });
    event.referenceEndMs = 17_000;
    db.censorshipReference.findMany.mockResolvedValueOnce([reference]);
    await expect(
        catalog.authorizePreview("r1", "e1", "reference"),
    ).rejects.toMatchObject({ code: "STALE_INPUT" });
    db.censorshipReference.findMany.mockResolvedValueOnce([
        {
            ...reference,
            locator: { ...reference.locator, durationMs: 18_000.5 },
        },
    ]);
    await expect(
        catalog.authorizePreview("r1", "e1", "reference"),
    ).rejects.toMatchObject({ code: "STALE_INPUT" });
    db.censorshipReference.findMany.mockResolvedValue([reference]);
    await expect(
        catalog.authorizePreview("r1", "e1", "target"),
    ).resolves.toMatchObject({ startMs: 1000, endMs: 8000 });
});

it("uses a revision CAS before append; only one competing review writes", async () => {
    const { db, catalog } = await fixture();
    db.censorshipTarget.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
    const results = await Promise.allSettled([
        catalog.review(reviewInput),
        catalog.review({ ...reviewInput, requestKey: "other" }),
    ]);
    expect(results).toEqual(
        expect.arrayContaining([
            {
                status: "fulfilled",
                value: { reviewId: "review", reviewRevision: 1 },
            },
            {
                status: "rejected",
                reason: expect.objectContaining({ code: "STALE_REVIEW" }),
            },
        ]),
    );
    expect(db.censorshipReview.create).toHaveBeenCalledTimes(1);
    expect(db.censorshipTarget.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
            where: expect.objectContaining({
                trackId: "t1",
                resultRunId: "r1",
                reviewRevision: 0,
            }),
        }),
    );
});

it("replays a same-key review before new-write validation; conflicts on a changed payload", async () => {
    const { catalog, db } = await fixture();
    db.censorshipReview.findUnique.mockResolvedValue({
        ...reviewInput,
        note: null,
        id: "previous",
        reviewRevision: 1,
    });
    await expect(catalog.review(reviewInput)).resolves.toEqual({
        reviewId: "previous",
        reviewRevision: 1,
    });
    await expect(
        catalog.review({ ...reviewInput, note: "new" }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(db.censorshipTarget.updateMany).not.toHaveBeenCalled();
});

it("cursor encodes the sort tuple, including null, and binds it to the same filters", () => {
    const input = listSchema.parse({ q: "test", sort: "probability_desc" });
    const cursor = encodeListCursor(input, { trackId: "t1", value: null });
    expect(decodeListCursor({ ...input, limit: 5, cursor })).toEqual({
        trackId: "t1",
        value: null,
    });
    expect(() => decodeListCursor({ ...input, q: "other", cursor })).toThrow(
        expect.objectContaining({ code: "INVALID_QUERY" }),
    );
    expect(() =>
        decodeListCursor({ ...input, cursor: "eyJleHRyYSI6MX0" }),
    ).toThrow(expect.objectContaining({ code: "INVALID_QUERY" }));
});

it("keeps exact metric results, drops historical ranking rows, and paginates null ratings last", async () => {
    const { db, track, run, catalog } = await fixture();
    const unscanned = { ...track, id: "t2", censorshipTarget: null };
    db.censorshipRun.findMany.mockImplementation(({ where }) =>
        Promise.resolve(
            where.priority
                ? [
                      { ...run, id: "old", priority: 99, target: { track } },
                      { ...run, target: { track } },
                  ]
                : [run],
        ),
    );
    db.track.findMany.mockResolvedValue([track, unscanned]);
    const input = listSchema.parse({
        q: "Fixture",
        sort: "priority_desc",
        limit: "1",
    });
    const first = await catalog.list(input);
    expect(first.items).toMatchObject([
        {
            trackId: "t1",
            priority: 60,
            checkedWindows: 2,
            reviewState: "UNREVIEWED",
        },
    ]);
    expect(first.nextCursor).toBeTruthy();

    db.censorshipRun.findMany.mockImplementation(({ where }) =>
        Promise.resolve(where.priority ? [] : [run]),
    );
    const second = await catalog.list({ ...input, cursor: first.nextCursor! });
    expect(second).toMatchObject({
        items: [{ trackId: "t2", priority: null, jobState: null }],
        nextCursor: null,
    });
});
