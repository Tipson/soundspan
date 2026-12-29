import type { CensorshipRun, Prisma } from "@prisma/client";
import {
    currentSnapshot,
    defaultSnapshot,
    enqueueRun,
    inputRevision,
    pipelineVersions,
    type EligibleTrack,
} from "../store";
import type { CensorshipSourceSnapshot } from "../types";

jest.mock("../../../utils/db", () => ({ prisma: {} }));

const now = new Date("2026-03-01T00:00:00.000Z");
const track: EligibleTrack = {
    id: "track-a",
    title: "Fixture track",
    displayTitle: null,
    duration: 123,
    audioHash: `sha256:${"a".repeat(64)}`,
    audioHashedAt: now,
    fileModified: now,
    fileSize: 64,
    filePath: "fixtures/track-a.wav",
    isrc: null,
    recordingMbid: null,
    album: { title: "Fixture album", artist: { name: "Fixture artist" } },
};
const versionId = "16a4e562-9561-490c-8af1-f0c9d68ea819";
const replacementId = "16a4e562-9561-490c-8af1-f0c9d68ea818";
const subjectStamp = {
    size: 64,
    modifiedNs: "42",
    changedNs: "43",
    device: "7",
    inode: "11",
};
const ordinary = defaultSnapshot(track);
const legacyHashed: CensorshipSourceSnapshot = {
    ...ordinary,
    subject: {
        ...ordinary.subject,
        fileModified: null,
        fileSize: null,
        pathFingerprint: null,
    },
};
const pinned: CensorshipSourceSnapshot = {
    ...ordinary,
    reference: { kind: "draft", trackId: track.id, versionId },
    comparePins: {
        subject: subjectStamp,
        reference: { ...subjectStamp, inode: "12" },
    },
};

function run(
    snapshot: CensorshipSourceSnapshot,
    state: CensorshipRun["state"],
): CensorshipRun {
    return {
        id: "prior-run",
        trackId: track.id,
        generation: 7,
        connectorSource: "library",
        state,
        stage: "PREPARE",
        inputRevision: inputRevision(snapshot),
        audioRevision: null,
        referenceSetHash: null,
        ...pipelineVersions,
        modelVersion: null,
        calibrationId: null,
        sourceSnapshot: snapshot,
        observedInputs: null,
        attempts: 1,
        deliverySeq: 1,
        availableAt: now,
        dispatchedAt: now,
        leaseUntil:
            state === "RUNNING" ? new Date(now.getTime() + 60_000) : null,
        leaseToken: state === "RUNNING" ? "worker-lease" : null,
        priority: null,
        pCensored: null,
        machineDecision: null,
        coverage: null,
        reasonCodes: [],
        lastErrorCode: null,
        requestedById: "admin-previous",
        createdAt: now,
        startedAt: now,
        finishedAt: state === "COMPLETED" ? now : null,
    };
}

const db = {
    $queryRaw: jest.fn(),
    track: { findFirst: jest.fn() },
    censorshipTarget: { upsert: jest.fn(), update: jest.fn() },
    censorshipRun: {
        findUnique: jest.fn(),
        create: jest.fn(),
        updateMany: jest.fn(),
    },
    censorshipScanItem: { updateMany: jest.fn() },
};
const tx = db as unknown as Prisma.TransactionClient;

beforeEach(() => {
    jest.resetAllMocks();
    db.$queryRaw.mockResolvedValue([]);
    db.track.findFirst.mockResolvedValue(track);
    db.censorshipTarget.upsert.mockResolvedValue({
        generation: 7,
        latestRunId: "prior-run",
    });
    db.censorshipRun.create.mockResolvedValue({ id: "next-run" });
});

describe("generation sharing and replacement", () => {
    it.each([
        ["path", { filePath: "fixtures/moved.wav" }],
        ["size", { fileSize: track.fileSize + 1 }],
        ["mtime", { fileModified: new Date(now.getTime() - 1) }],
    ] as const)(
        "starts a new IF_CHANGED run for a changed DB %s with the same current packet hash, then shares an unchanged repeat",
        async (_field, change) => {
            const previous = run(ordinary, "COMPLETED");
            db.censorshipRun.findUnique.mockResolvedValue(previous);
            const changedTrack = { ...track, ...change };
            const changed = defaultSnapshot(changedTrack);

            expect(changed.expectedAudioRevision).toBe(track.audioHash);
            await expect(
                enqueueRun(tx, changed, "IF_CHANGED", "admin-new", now),
            ).resolves.toBe("next-run");
            expect(db.censorshipRun.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        generation: 8,
                        inputRevision: inputRevision(changed),
                        sourceSnapshot: changed,
                    }),
                }),
            );
            expect(inputRevision(changed)).not.toBe(previous.inputRevision);

            db.censorshipTarget.upsert.mockResolvedValue({
                generation: 8,
                latestRunId: "next-run",
            });
            db.censorshipRun.findUnique.mockResolvedValue({
                ...run(changed, "COMPLETED"),
                id: "next-run",
                generation: 8,
            });
            await expect(
                enqueueRun(
                    tx,
                    defaultSnapshot({
                        ...changedTrack,
                        audioHashedAt: new Date(now.getTime() + 1),
                    }),
                    "IF_CHANGED",
                    "admin-new",
                    now,
                ),
            ).resolves.toBe("next-run");
            expect(db.censorshipRun.create).toHaveBeenCalledTimes(1);
        },
    );

    it.each([
        ["FORCE", "RUNNING"],
        ["FORCE", "RETRY_WAIT"],
        ["IF_CHANGED", "COMPLETED"],
    ] as const)(
        "shares identical work for %s with a %s run without advancing the generation",
        async (mode, state) => {
            const existing = run(ordinary, state);
            db.censorshipRun.findUnique.mockResolvedValue(existing);

            await expect(
                enqueueRun(tx, ordinary, mode, "admin-new", now),
            ).resolves.toBe(existing.id);
            expect(db.censorshipRun.create).not.toHaveBeenCalled();
            expect(db.censorshipRun.updateMany).not.toHaveBeenCalled();
            expect(db.censorshipTarget.update).not.toHaveBeenCalled();
        },
    );

    it.each(["COMPLETED", "FAILED"] as const)(
        "starts a FORCE rerun without rebinding other active scans' %s items for the same input",
        async (state) => {
            const existing = run(ordinary, state);
            db.censorshipRun.findUnique.mockResolvedValue(existing);

            await expect(
                enqueueRun(tx, ordinary, "FORCE", "admin-new", now),
            ).resolves.toBe("next-run");
            expect(db.censorshipRun.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        generation: 8,
                        inputRevision: existing.inputRevision,
                    }),
                }),
            );
            expect(db.censorshipScanItem.updateMany).not.toHaveBeenCalled();
        },
    );

    it("fences an older active job and redirects only active ordinary consumers when the ordinary input changes", async () => {
        const old = run(ordinary, "RUNNING");
        db.censorshipRun.findUnique.mockResolvedValue(old);
        const changed = defaultSnapshot({
            ...track,
            audioHash: `sha256:${"b".repeat(64)}`,
        });

        await expect(
            enqueueRun(tx, changed, "IF_CHANGED", "admin-new", now),
        ).resolves.toBe("next-run");
        expect(db.censorshipRun.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                trackId: track.id,
                generation: 8,
                sourceSnapshot: changed,
                requestedById: "admin-new",
                availableAt: now,
            }),
            select: { id: true },
        });
        expect(
            db.censorshipRun.create.mock.calls[0]?.[0].data.inputRevision,
        ).not.toBe(old.inputRevision);
        expect(db.censorshipTarget.update).toHaveBeenCalledWith({
            where: { trackId: track.id },
            data: { generation: 8, latestRunId: "next-run" },
        });
        expect(db.censorshipRun.updateMany).toHaveBeenCalledWith({
            where: {
                id: old.id,
                state: { in: ["QUEUED", "RETRY_WAIT", "RUNNING"] },
            },
            data: {
                state: "SUPERSEDED",
                finishedAt: now,
                lastErrorCode: "INPUT_CHANGED",
                leaseUntil: null,
                leaseToken: null,
            },
        });
        expect(db.censorshipScanItem.updateMany).toHaveBeenCalledWith({
            where: {
                runId: old.id,
                scan: { state: { in: ["QUEUED", "RUNNING"] } },
            },
            data: { runId: "next-run" },
        });
    });

    it("does not redirect a compare receipt when a new physical pin replaces the same UUID's bytes", async () => {
        const old = run(pinned, "RUNNING");
        db.censorshipRun.findUnique.mockResolvedValue(old);
        const replaced = {
            ...pinned,
            comparePins: {
                subject: subjectStamp,
                reference: { ...subjectStamp, inode: "13" },
            },
        };

        await expect(
            enqueueRun(tx, replaced, "FORCE", "admin-new", now),
        ).resolves.toBe("next-run");
        expect(db.censorshipRun.create).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    generation: 8,
                    sourceSnapshot: replaced,
                }),
            }),
        );
        expect(
            db.censorshipRun.create.mock.calls[0]?.[0].data.inputRevision,
        ).not.toBe(old.inputRevision);
        expect(db.censorshipRun.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ id: old.id }),
                data: expect.objectContaining({ state: "SUPERSEDED" }),
            }),
        );
        expect(db.censorshipScanItem.updateMany).not.toHaveBeenCalled();
    });

    it("keeps exact compare receipts pinned even when the next run is an ordinary scan", async () => {
        db.censorshipRun.findUnique.mockResolvedValue(run(pinned, "RUNNING"));

        await expect(
            enqueueRun(tx, ordinary, "FORCE", "admin-new", now),
        ).resolves.toBe("next-run");
        expect(db.censorshipRun.create).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ sourceSnapshot: ordinary }),
            }),
        );
        expect(db.censorshipScanItem.updateMany).not.toHaveBeenCalled();
    });
});

describe("current snapshot for fenced writes", () => {
    it("reads a queued v1 hashed snapshot without a DB stamp but gives it a new revision for replacement", async () => {
        const queued = run(legacyHashed, "QUEUED");
        const current = await currentSnapshot(tx, queued);

        expect(current).toEqual(ordinary);
        expect(current?.schemaVersion).toBe(1);
        expect(inputRevision(ordinary, queued)).not.toBe(queued.inputRevision);
    });

    it("keeps the existing v1 revision for a queued snapshot that already had all DB fields", async () => {
        const unhashed = { ...track, audioHashedAt: null };
        db.track.findFirst.mockResolvedValue(unhashed);
        const snapshot = defaultSnapshot(unhashed);
        const queued = run(snapshot, "QUEUED");

        expect(snapshot.expectedAudioRevision).toBeNull();
        await expect(currentSnapshot(tx, queued)).resolves.toEqual(snapshot);
    });

    it.each([replacementId, null])(
        "refuses an admitted comparison when the current draft is %s",
        async (draftId) => {
            db.$queryRaw
                .mockResolvedValueOnce([])
                .mockResolvedValueOnce([{ draftId }]);

            await expect(
                currentSnapshot(tx, run(pinned, "RUNNING")),
            ).resolves.toBeNull();
            expect(db.$queryRaw).toHaveBeenCalledTimes(2);
            expect(db.$queryRaw.mock.calls[1]?.slice(1)).toEqual([track.id]);
        },
    );

    it("preserves physical pins and expected audio revision when the exact draft is still current", async () => {
        db.$queryRaw
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([{ draftId: versionId }]);
        db.track.findFirst.mockResolvedValue({
            ...track,
            displayTitle: "Renamed title",
        });

        await expect(
            currentSnapshot(tx, run(pinned, "RUNNING")),
        ).resolves.toEqual({
            ...pinned,
            subject: { ...pinned.subject, title: "Renamed title" },
        });
    });

    it("re-reads both library identities and stops if the reference is no longer eligible", async () => {
        const reference = {
            ...track,
            id: "track-b",
            filePath: "fixtures/track-b.wav",
            audioHash: `sha256:${"b".repeat(64)}`,
        };
        const snapshot: CensorshipSourceSnapshot = {
            ...pinned,
            reference: {
                kind: "library",
                trackId: reference.id,
                subject: defaultSnapshot(reference).subject,
            },
        };
        const existing = run(snapshot, "RUNNING");
        const renamed = { ...reference, displayTitle: "Renamed reference" };
        db.track.findFirst
            .mockResolvedValueOnce(track)
            .mockResolvedValueOnce(renamed)
            .mockResolvedValueOnce(track)
            .mockResolvedValueOnce(null);

        await expect(currentSnapshot(tx, existing)).resolves.toEqual({
            ...snapshot,
            reference: {
                kind: "library",
                trackId: reference.id,
                subject: defaultSnapshot(renamed).subject,
            },
        });
        expect(db.$queryRaw.mock.calls[0]?.[1]).toMatchObject({
            values: [track.id, reference.id],
        });
        await expect(currentSnapshot(tx, existing)).resolves.toBeNull();
    });
});
