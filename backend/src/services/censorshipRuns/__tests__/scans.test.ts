import { Prisma, type CensorshipScan } from "@prisma/client";
import { prisma } from "../../../utils/db";
import {
    cancelCensorshipScan,
    createCensorshipScan,
    enqueueCensorshipComparison,
    getCensorshipScan,
    planCensorshipScanPage,
} from "../scans";
import { defaultSnapshot, digest, type EligibleTrack } from "../store";
import type {
    CensorshipCompareAdmission,
    CensorshipCompareInput,
} from "../types";

jest.mock("../../../utils/db", () => ({
    prisma: {
        $transaction: jest.fn(),
        censorshipScan: { findUnique: jest.fn() },
    },
}));

const transaction = jest.mocked(prisma.$transaction);
const findReceipt = jest.mocked(prisma.censorshipScan.findUnique);
const tx = {
    $queryRaw: jest.fn(),
    track: { count: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
    censorshipScan: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
    },
    censorshipScanItem: {
        count: jest.fn(),
        create: jest.fn(),
        createMany: jest.fn(),
        findFirst: jest.fn(),
    },
    censorshipTarget: {
        findUnique: jest.fn(),
        upsert: jest.fn(),
        update: jest.fn(),
    },
    censorshipRun: {
        findUnique: jest.fn(),
        create: jest.fn(),
        count: jest.fn(),
        updateMany: jest.fn(),
    },
};

const actor = "admin-1";
const key = "9bfc2699-c610-473a-8ab6-dcb6f4a9eaed";
const scansId = "scan-1";
const runId = "run-1";
const modified = new Date("2026-03-01T00:00:00.000Z");
const audioRevision = `sha256:${"a".repeat(64)}`;
const referenceRevision = `sha256:${"b".repeat(64)}`;
const activeRuns = ["QUEUED", "RETRY_WAIT", "RUNNING"];
const activeScans = ["QUEUED", "RUNNING"];

function track(id: string, audioHash = audioRevision): EligibleTrack {
    return {
        id,
        title: "Imported title",
        displayTitle: "Display title",
        duration: 123,
        audioHash,
        audioHashedAt: modified,
        fileModified: modified,
        fileSize: 64,
        filePath: `local/${id}.wav`,
        isrc: null,
        recordingMbid: null,
        album: { title: "Fixture album", artist: { name: "Fixture artist" } },
    };
}

function scan(overrides: Partial<CensorshipScan> = {}): CensorshipScan {
    return {
        id: scansId,
        actorUserId: actor,
        automatic: false,
        requestKey: key,
        requestHash: "unused",
        scope: "IDS",
        mode: "IF_CHANGED",
        state: "QUEUED",
        cursor: null,
        upperTrackId: null,
        discoveryComplete: false,
        createdAt: modified,
        finishedAt: null,
        ...overrides,
    };
}

const subject = track("track-a");
const other = track("track-b", referenceRevision);
const subjectStamp = {
    size: 64,
    modifiedNs: "42",
    changedNs: "43",
    device: "7",
    inode: "11",
};
const referenceStamp = { ...subjectStamp, inode: "12" };
const versionId = "16a4e562-9561-490c-8af1-f0c9d68ea819";
const replacementId = "16a4e562-9561-490c-8af1-f0c9d68ea818";
const draftInput = {
    baseRunId: "completed-base",
    reference: { kind: "draft", versionId },
} as const;
const libraryInput = {
    ...draftInput,
    reference: { kind: "library", trackId: other.id },
} as const;
const draftAdmission: CensorshipCompareAdmission = {
    subject: { stamp: subjectStamp, pathFingerprint: digest(subject.filePath) },
    reference: { stamp: referenceStamp },
};
const libraryAdmission: CensorshipCompareAdmission = {
    ...draftAdmission,
    reference: {
        stamp: referenceStamp,
        pathFingerprint: digest(other.filePath),
    },
};

function createComparison(
    input: CensorshipCompareInput,
    validateNew: () => Promise<CensorshipCompareAdmission>,
) {
    return enqueueCensorshipComparison(
        actor,
        key,
        subject.id,
        input,
        validateNew,
    );
}

function comparisonReceipt(input: CensorshipCompareInput) {
    return scan({
        scope: "COMPARE",
        mode: "FORCE",
        discoveryComplete: true,
        requestHash: digest({
            scope: "compare",
            trackId: subject.id,
            ...input,
        }),
    });
}

function baseRun(currentSubject = subject) {
    return {
        id: draftInput.baseRunId,
        state: "COMPLETED",
        trackId: currentSubject.id,
        sourceSnapshot: defaultSnapshot(currentSubject),
        observedInputs: { subject: subjectStamp },
        audioRevision,
    };
}

function seedComparison({
    currentSubject = subject,
    base = baseRun(currentSubject),
    resultRunId = draftInput.baseRunId,
    draftId = versionId,
}: {
    currentSubject?: typeof subject;
    base?: ReturnType<typeof baseRun>;
    resultRunId?: string;
    draftId?: string;
} = {}) {
    tx.track.findFirst.mockResolvedValueOnce(currentSubject);
    tx.censorshipTarget.findUnique.mockResolvedValue({
        resultRunId,
    });
    tx.censorshipRun.findUnique.mockResolvedValueOnce(base);
    tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ draftId }]);
}

beforeEach(() => {
    jest.resetAllMocks();
    transaction.mockImplementation(async (operation) => {
        if (typeof operation !== "function")
            throw new Error("Expected interactive transaction");
        return operation(tx as unknown as Prisma.TransactionClient);
    });
    findReceipt.mockResolvedValue(null);
    tx.censorshipScan.findUnique.mockResolvedValue(null);
    tx.censorshipScan.findFirst.mockResolvedValue(null);
    tx.censorshipScan.create.mockImplementation(async ({ data }) => scan(data));
    tx.censorshipTarget.upsert.mockResolvedValue({
        generation: 0,
        latestRunId: null,
    });
    tx.censorshipRun.create.mockResolvedValue({ id: runId });
    tx.$queryRaw.mockResolvedValue([]);
});

describe("compare admission", () => {
    it("returns the durable receipt before physical validation, and rejects key reuse with another reference", async () => {
        const existing = comparisonReceipt(draftInput);
        findReceipt.mockResolvedValue(existing);
        tx.censorshipScan.findUnique.mockResolvedValue(existing);
        tx.censorshipScanItem.findFirst.mockResolvedValue({ runId });
        const validate = jest
            .fn()
            .mockRejectedValue(new Error("Original file removed"));

        await expect(createComparison(draftInput, validate)).resolves.toEqual({
            runId,
        });
        expect(findReceipt).toHaveBeenCalledWith({
            where: {
                actorUserId_requestKey: { actorUserId: actor, requestKey: key },
            },
        });
        expect(tx.censorshipScanItem.findFirst).toHaveBeenCalledWith({
            where: { scanId: existing.id },
            select: { runId: true },
        });
        await expect(
            createComparison(libraryInput, validate),
        ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
        expect(validate).not.toHaveBeenCalled();
        expect(tx.$queryRaw).not.toHaveBeenCalled();
        expect(tx.censorshipScan.create).not.toHaveBeenCalled();
    });

    it("replays a receipt committed by a concurrent request while physical validation fails", async () => {
        const existing = comparisonReceipt(draftInput);
        findReceipt.mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
        tx.censorshipScan.findUnique.mockResolvedValue(existing);
        tx.censorshipScanItem.findFirst.mockResolvedValue({ runId });
        const validate = jest
            .fn()
            .mockRejectedValue(new Error("File disappeared"));

        await expect(createComparison(draftInput, validate)).resolves.toEqual({
            runId,
        });
        expect(validate).toHaveBeenCalledTimes(1);
        expect(findReceipt).toHaveBeenCalledTimes(2);
        expect(tx.censorshipRun.create).not.toHaveBeenCalled();
    });

    it("propagates physical validation failure when nobody committed a replay", async () => {
        const failure = new Error("File disappeared");
        await expect(
            createComparison(draftInput, async () => {
                throw failure;
            }),
        ).rejects.toBe(failure);
        expect(transaction).not.toHaveBeenCalled();
    });

    it("does not enqueue fresh work if a replay's original run no longer exists", async () => {
        const existing = comparisonReceipt(draftInput);
        findReceipt.mockResolvedValue(existing);
        tx.censorshipScan.findUnique.mockResolvedValue(existing);
        tx.censorshipScanItem.findFirst.mockResolvedValue({ runId: null });
        const validate = jest.fn();

        await expect(
            createComparison(draftInput, validate),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(validate).not.toHaveBeenCalled();
        expect(tx.censorshipRun.create).not.toHaveBeenCalled();
    });

    it("pins the admitted observations and the exact current draft UUID in a path-free FORCE run", async () => {
        seedComparison();
        const validate = jest.fn().mockResolvedValue(draftAdmission);

        await expect(createComparison(draftInput, validate)).resolves.toEqual({
            runId,
        });
        expect(validate).toHaveBeenCalledTimes(1);
        expect(tx.$queryRaw.mock.calls[1]?.slice(1)).toEqual([subject.id]);
        expect(tx.censorshipTarget.findUnique).toHaveBeenCalledWith({
            where: { trackId: subject.id },
        });
        expect(tx.censorshipRun.findUnique).toHaveBeenCalledWith({
            where: { id: draftInput.baseRunId },
        });
        expect(tx.censorshipScan.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                scope: "COMPARE",
                mode: "FORCE",
                discoveryComplete: true,
                requestKey: key,
            }),
        });
        const snapshot =
            tx.censorshipRun.create.mock.calls[0]?.[0].data.sourceSnapshot;
        expect(snapshot).toEqual({
            schemaVersion: 1,
            subject: {
                ...defaultSnapshot(subject).subject,
                fileModified: modified.toISOString(),
                fileSize: subject.fileSize,
                pathFingerprint: digest(subject.filePath),
            },
            expectedAudioRevision: audioRevision,
            comparePins: { subject: subjectStamp, reference: referenceStamp },
            reference: { kind: "draft", trackId: subject.id, versionId },
        });
        expect(JSON.stringify(snapshot)).not.toContain(subject.filePath);
        expect(tx.censorshipScanItem.create).toHaveBeenCalledWith({
            data: { scanId: scansId, trackId: subject.id, runId },
        });
    });

    it("pins a different eligible library track and preserves the base revision for an unhashed subject", async () => {
        const unhashed = { ...subject, audioHash: null, audioHashedAt: null };
        seedComparison({ currentSubject: unhashed });
        tx.track.findFirst.mockResolvedValueOnce(other);

        await expect(
            createComparison(libraryInput, async () => libraryAdmission),
        ).resolves.toEqual({ runId });
        expect(tx.$queryRaw.mock.calls[0]?.[1]).toMatchObject({
            values: [subject.id, other.id],
        });
        expect(tx.censorshipRun.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                sourceSnapshot: {
                    schemaVersion: 1,
                    subject: expect.objectContaining({
                        trackId: subject.id,
                        audioRevision: null,
                        fileSize: 64,
                        fileModified: modified.toISOString(),
                        pathFingerprint: digest(unhashed.filePath),
                    }),
                    expectedAudioRevision: audioRevision,
                    comparePins: {
                        subject: subjectStamp,
                        reference: referenceStamp,
                    },
                    reference: {
                        kind: "library",
                        trackId: other.id,
                        subject: defaultSnapshot(other).subject,
                    },
                },
            }),
            select: { id: true },
        });
    });

    it.each([
        [
            "the target no longer points at the base result",
            { resultRunId: "new-result" },
        ],
        [
            "the base run's observed inode differs",
            {
                base: {
                    ...baseRun(),
                    observedInputs: {
                        subject: { ...subjectStamp, inode: "13" },
                    },
                },
            },
        ],
        [
            "the current catalog binding differs despite the same audio hash",
            {
                currentSubject: { ...subject, filePath: "local/rebound.wav" },
                base: baseRun(),
            },
        ],
        ["the current draft is a different UUID", { draftId: replacementId }],
    ] as const)(
        "rejects stale input before persisting a batch when %s",
        async (_case, fixtures) => {
            seedComparison(fixtures);

            await expect(
                createComparison(draftInput, async () => draftAdmission),
            ).rejects.toMatchObject({ code: "STALE_INPUT" });
            expect(tx.censorshipScan.create).not.toHaveBeenCalled();
            expect(tx.censorshipTarget.upsert).not.toHaveBeenCalled();
            expect(tx.censorshipRun.create).not.toHaveBeenCalled();
        },
    );

    it.each([
        ["the reference is no longer eligible", null, "NOT_FOUND"],
        [
            "the admitted path has changed",
            { ...other, filePath: "local/rebound.wav" },
            "STALE_INPUT",
        ],
        [
            "the reference has the same audio revision",
            { ...other, audioHash: audioRevision },
            "UNSUPPORTED_INPUT",
        ],
    ] as const)(
        "does not enqueue a library compare when %s",
        async (_case, currentReference, code) => {
            seedComparison();
            tx.track.findFirst.mockResolvedValueOnce(currentReference);

            await expect(
                createComparison(libraryInput, async () => libraryAdmission),
            ).rejects.toMatchObject({ code });
            expect(tx.censorshipScan.create).not.toHaveBeenCalled();
            expect(tx.censorshipRun.create).not.toHaveBeenCalled();
        },
    );

    it("re-reads a concurrently inserted receipt after a rolled-back unique-key race, without validating again", async () => {
        seedComparison();
        tx.censorshipScan.create.mockRejectedValueOnce(
            new Prisma.PrismaClientKnownRequestError("Concurrent key", {
                code: "P2002",
                clientVersion: "test",
            }),
        );
        tx.censorshipScan.findUnique
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(comparisonReceipt(draftInput));
        tx.censorshipScanItem.findFirst.mockResolvedValue({ runId });
        const validate = jest.fn().mockResolvedValue(draftAdmission);

        await expect(createComparison(draftInput, validate)).resolves.toEqual({
            runId,
        });
        expect(transaction).toHaveBeenCalledTimes(2);
        expect(tx.censorshipScan.create).toHaveBeenCalledTimes(1);
        expect(transaction).toHaveBeenLastCalledWith(
            expect.any(Function),
            expect.objectContaining({ isolationLevel: "Serializable" }),
        );
        expect(validate).toHaveBeenCalledTimes(1);
        expect(tx.censorshipRun.create).not.toHaveBeenCalled();
    });
});

describe("scan creation and bounded library discovery", () => {
    it("deduplicates ID requests, schedules eligible tracks and records known ineligible tracks as skipped", async () => {
        tx.track.count.mockResolvedValue(2);
        tx.track.findMany.mockResolvedValue([subject]);
        tx.censorshipScan.findUniqueOrThrow.mockResolvedValue(
            scan({ discoveryComplete: true }),
        );
        const input = {
            scope: "ids",
            mode: "if_changed",
            trackIds: [other.id, subject.id, other.id],
        } as const;

        await expect(createCensorshipScan(actor, key, input)).resolves.toEqual({
            scanId: scansId,
            state: "QUEUED",
        });
        expect(tx.track.count).toHaveBeenCalledWith({
            where: { id: { in: [subject.id, other.id] } },
        });
        expect(tx.track.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: { in: [subject.id, other.id] },
                    origin: "LOCAL",
                    removedAt: null,
                    NOT: { filePath: "" },
                }),
            }),
        );
        expect(tx.censorshipScanItem.createMany).toHaveBeenCalledWith({
            data: [
                { scanId: scansId, trackId: subject.id, runId },
                {
                    scanId: scansId,
                    trackId: other.id,
                    skippedReason: "TRACK_NOT_ELIGIBLE",
                },
            ],
        });
        const [{ data }] = tx.censorshipScan.create.mock.calls[0];
        expect(data).toMatchObject({
            scope: "IDS",
            mode: "IF_CHANGED",
            discoveryComplete: true,
        });
        tx.censorshipScan.findUnique.mockResolvedValue(
            scan({ requestHash: data.requestHash }),
        );

        await expect(
            createCensorshipScan(actor, key, {
                ...input,
                trackIds: [subject.id, other.id],
            }),
        ).resolves.toEqual({ scanId: scansId, state: "QUEUED" });
        expect(tx.track.count).toHaveBeenCalledTimes(1);
        expect(tx.censorshipRun.create).toHaveBeenCalledTimes(1);
        await expect(
            createCensorshipScan(actor, key, { ...input, mode: "force" }),
        ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
        expect(tx.censorshipScan.create).toHaveBeenCalledTimes(1);
    });

    it("rejects unknown IDs without creating a partial batch", async () => {
        tx.track.count.mockResolvedValue(1);
        await expect(
            createCensorshipScan(actor, key, {
                scope: "ids",
                mode: "force",
                trackIds: [subject.id, other.id],
            }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(tx.censorshipScan.create).not.toHaveBeenCalled();
        expect(tx.censorshipRun.create).not.toHaveBeenCalled();
    });

    it.each(
        [[], [""], Array.from({ length: 101 }, () => subject.id)].map(
            (trackIds) => ({ trackIds }),
        ),
    )(
        "rejects invalid ID sets before a transaction: %j",
        async ({ trackIds }) => {
            await expect(
                createCensorshipScan(actor, key, {
                    scope: "ids",
                    mode: "force",
                    trackIds,
                }),
            ).rejects.toMatchObject({ code: "UNSUPPORTED_INPUT" });
            expect(transaction).not.toHaveBeenCalled();
        },
    );

    it("settles ended scans first and saves a high-water ID without enqueueing library items", async () => {
        tx.track.findFirst.mockResolvedValue({ id: other.id });
        await expect(
            createCensorshipScan(actor, key, {
                scope: "library",
                mode: "force",
            }),
        ).resolves.toEqual({ scanId: scansId, state: "QUEUED" });
        expect(
            tx.censorshipScan.updateMany.mock.invocationCallOrder[0],
        ).toBeLessThan(tx.censorshipScan.findFirst.mock.invocationCallOrder[0]);
        expect(tx.censorshipScan.findFirst).toHaveBeenCalledWith({
            where: { scope: "LIBRARY", state: { in: activeScans } },
            select: { id: true },
        });
        expect(tx.track.findFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                orderBy: { id: "desc" },
                select: { id: true },
            }),
        );
        expect(tx.censorshipScan.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                scope: "LIBRARY",
                upperTrackId: other.id,
                mode: "FORCE",
            }),
        });
        expect(tx.censorshipScanItem.createMany).not.toHaveBeenCalled();
    });

    it("rejects a second active library batch without reading a new upper bound", async () => {
        tx.censorshipScan.findFirst.mockResolvedValue({ id: "active-library" });
        await expect(
            createCensorshipScan(actor, key, {
                scope: "library",
                mode: "force",
            }),
        ).rejects.toMatchObject({ code: "ACTIVE_LIBRARY_SCAN" });
        expect(tx.track.findFirst).not.toHaveBeenCalled();
        expect(tx.censorshipScan.create).not.toHaveBeenCalled();
    });

    it("marks an empty library scan discovered and completed immediately", async () => {
        tx.track.findFirst.mockResolvedValue(null);
        await expect(
            createCensorshipScan(actor, key, {
                scope: "library",
                mode: "if_changed",
            }),
        ).resolves.toEqual({ scanId: scansId, state: "COMPLETED" });
        expect(tx.censorshipScan.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                upperTrackId: null,
                discoveryComplete: true,
                finishedAt: expect.any(Date),
            }),
        });
        expect(tx.censorshipRun.create).not.toHaveBeenCalled();
    });

    it("uses one lookahead track without consuming it, then finishes on the next page", async () => {
        const library = scan({ scope: "LIBRARY", upperTrackId: other.id });
        tx.censorshipScan.findFirst
            .mockResolvedValueOnce(library)
            .mockResolvedValueOnce({ ...library, cursor: subject.id });
        tx.censorshipRun.count.mockResolvedValue(499);
        tx.track.findMany
            .mockResolvedValueOnce([subject, other])
            .mockResolvedValueOnce([other]);
        tx.censorshipRun.create
            .mockResolvedValueOnce({ id: runId })
            .mockResolvedValueOnce({ id: "run-2" });

        await expect(planCensorshipScanPage()).resolves.toEqual({
            scanId: scansId,
            discovered: 1,
            discoveryComplete: false,
        });
        expect(tx.track.findMany).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                where: expect.objectContaining({ id: { lte: other.id } }),
                orderBy: { id: "asc" },
                take: 2,
            }),
        );
        expect(tx.censorshipScanItem.createMany).toHaveBeenNthCalledWith(1, {
            data: [{ scanId: scansId, trackId: subject.id, runId }],
        });
        expect(tx.censorshipScan.update).toHaveBeenNthCalledWith(1, {
            where: { id: scansId },
            data: {
                state: "RUNNING",
                cursor: subject.id,
                discoveryComplete: false,
            },
        });

        await expect(planCensorshipScanPage()).resolves.toEqual({
            scanId: scansId,
            discovered: 1,
            discoveryComplete: true,
        });
        expect(tx.track.findMany).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                where: expect.objectContaining({
                    id: { gt: subject.id, lte: other.id },
                }),
                take: 2,
            }),
        );
        expect(tx.censorshipScanItem.createMany).toHaveBeenNthCalledWith(2, {
            data: [{ scanId: scansId, trackId: other.id, runId: "run-2" }],
        });
        expect(tx.censorshipScan.update).toHaveBeenNthCalledWith(2, {
            where: { id: scansId },
            data: {
                state: "RUNNING",
                cursor: other.id,
                discoveryComplete: true,
            },
        });
        expect(tx.censorshipRun.count).toHaveBeenCalledWith({
            where: { state: { in: activeRuns } },
        });
    });

    it("does not consume any candidates while all active-work slots are full", async () => {
        tx.censorshipScan.findFirst.mockResolvedValue(
            scan({ scope: "LIBRARY", upperTrackId: other.id }),
        );
        tx.censorshipRun.count.mockResolvedValue(500);

        await expect(planCensorshipScanPage()).resolves.toBeNull();
        expect(tx.track.findMany).not.toHaveBeenCalled();
        expect(tx.censorshipScan.update).not.toHaveBeenCalled();
    });

    it("caps the query even with an empty queue, and preserves the cursor if remaining tracks disappeared", async () => {
        tx.censorshipScan.findFirst.mockResolvedValue(
            scan({
                scope: "LIBRARY",
                cursor: subject.id,
                upperTrackId: other.id,
            }),
        );
        tx.censorshipRun.count.mockResolvedValue(0);
        tx.track.findMany.mockResolvedValue([]);

        await expect(planCensorshipScanPage()).resolves.toEqual({
            scanId: scansId,
            discovered: 0,
            discoveryComplete: true,
        });
        expect(tx.track.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ take: 101 }),
        );
        expect(tx.censorshipScan.update).toHaveBeenCalledWith({
            where: { id: scansId },
            data: {
                state: "RUNNING",
                cursor: subject.id,
                discoveryComplete: true,
            },
        });
        expect(tx.censorshipRun.create).not.toHaveBeenCalled();
    });
});

describe("scan progress and cancellation", () => {
    it("reads status after scoped settlement and counts retrying jobs as queued, other terminal items as skipped", async () => {
        const finishedAt = new Date("2026-03-02T00:00:00.000Z");
        tx.censorshipScan.findUnique.mockResolvedValue(
            scan({ state: "COMPLETED", discoveryComplete: true, finishedAt }),
        );
        tx.censorshipScanItem.count
            .mockResolvedValueOnce(9)
            .mockResolvedValueOnce(0)
            .mockResolvedValueOnce(0)
            .mockResolvedValueOnce(5)
            .mockResolvedValueOnce(2);

        await expect(getCensorshipScan(scansId)).resolves.toEqual({
            scope: "IDS",
            state: "COMPLETED",
            discoveryComplete: true,
            createdAt: modified,
            finishedAt,
            counts: {
                discovered: 9,
                queued: 0,
                running: 0,
                completed: 5,
                failed: 2,
                skipped: 2,
            },
        });
        expect(
            tx.censorshipScan.updateMany.mock.invocationCallOrder[0],
        ).toBeLessThan(
            tx.censorshipScan.findUnique.mock.invocationCallOrder[0],
        );
        expect(tx.censorshipScan.updateMany).toHaveBeenCalledWith({
            where: {
                id: { in: [scansId] },
                state: { in: activeScans },
                discoveryComplete: true,
                items: { none: { run: { state: { in: activeRuns } } } },
            },
            data: { state: "COMPLETED", finishedAt: expect.any(Date) },
        });
        expect(
            tx.censorshipScanItem.count.mock.calls.map(([args]) => args.where),
        ).toEqual([
            { scanId: scansId },
            {
                scanId: scansId,
                run: { state: { in: ["QUEUED", "RETRY_WAIT"] } },
            },
            { scanId: scansId, run: { state: "RUNNING" } },
            { scanId: scansId, run: { state: "COMPLETED" } },
            { scanId: scansId, run: { state: "FAILED" } },
        ]);
    });

    it("returns no status or cancellation receipt for a missing batch", async () => {
        await expect(getCensorshipScan("missing")).resolves.toBeNull();
        await expect(cancelCensorshipScan("missing")).resolves.toBeNull();
        expect(tx.censorshipScanItem.count).not.toHaveBeenCalled();
        expect(tx.censorshipRun.updateMany).not.toHaveBeenCalled();
    });

    it("cancels the scan before fencing only jobs without another active consumer", async () => {
        tx.censorshipScan.findUnique.mockResolvedValue(
            scan({ state: "RUNNING" }),
        );
        tx.censorshipScan.update.mockImplementation(async ({ data }) =>
            scan(data),
        );

        await expect(cancelCensorshipScan(scansId)).resolves.toEqual({
            scanId: scansId,
            state: "CANCELLED",
        });
        const [{ data }] = tx.censorshipScan.update.mock.calls[0];
        expect(data).toEqual({
            state: "CANCELLED",
            finishedAt: expect.any(Date),
        });
        expect(
            tx.censorshipScan.update.mock.invocationCallOrder[0],
        ).toBeLessThan(tx.censorshipRun.updateMany.mock.invocationCallOrder[0]);
        expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
            where: {
                state: { in: activeRuns },
                scanItems: {
                    some: { scanId: scansId },
                    none: { scan: { state: { in: activeScans } } },
                },
            },
            data: {
                state: "CANCELLED",
                leaseToken: null,
                leaseUntil: null,
                finishedAt: data.finishedAt,
            },
        });
    });

    it.each(["CANCELLED", "COMPLETED"] as const)(
        "does not change jobs or timestamps when cancelling a %s scan",
        async (state) => {
            tx.censorshipScan.findUnique.mockResolvedValue(scan({ state }));
            await expect(cancelCensorshipScan(scansId)).resolves.toEqual({
                scanId: scansId,
                state,
            });
            expect(tx.censorshipScan.update).not.toHaveBeenCalled();
            expect(tx.censorshipRun.updateMany).not.toHaveBeenCalled();
        },
    );
});
