import { randomInt, randomUUID } from "node:crypto";
import type { CensorshipRun, Prisma } from "@prisma/client";
import { prisma } from "../../../utils/db";
import {
    advanceCensorshipRunStage,
    claimCensorshipRun,
    failCensorshipRun,
    findDispatchable,
    finishCensorshipRun,
    renewCensorshipRun,
} from "../lifecycle";
import {
    currentSnapshot,
    digest,
    enqueueRun,
    inputRevision,
    runScanIds,
    serializable,
    settleScans,
} from "../store";
import {
    CensorshipStoreError,
    type CensorshipDelivery,
    type CensorshipFinishEvent,
    type CensorshipFinishResult,
    type CensorshipSourceSnapshot,
} from "../types";

jest.mock("node:crypto", () => ({
    randomInt: jest.fn(),
    randomUUID: jest.fn(),
}));
jest.mock("../../../utils/db", () => ({
    prisma: { censorshipRun: { findMany: jest.fn(), updateMany: jest.fn() } },
}));
jest.mock("../store", () => ({
    activeConsumerWhere: { scan: { state: { in: ["QUEUED", "RUNNING"] } } },
    clearLease: { leaseToken: null, leaseUntil: null },
    currentSnapshot: jest.fn(),
    digest: jest.fn(),
    enqueueRun: jest.fn(),
    inputRevision: jest.fn(),
    runScanIds: jest.fn(),
    serializable: jest.fn(),
    settleScans: jest.fn(),
}));

const now = new Date("2026-12-29T12:00:00Z");
const at = (deltaMs: number) => new Date(now.getTime() + deltaMs);
const audioRevision = `sha256:${"a".repeat(64)}`;
const newLeaseToken = "00000000-0000-4000-8000-000000000001";
const lease = {
    runId: "run-1",
    generation: 7,
    inputRevision: "input-1",
    leaseToken: "lease-1",
};
const delivery: CensorshipDelivery = {
    runId: lease.runId,
    generation: lease.generation,
    stage: "ASR",
    deliverySeq: 4,
};
const snapshot: CensorshipSourceSnapshot = {
    schemaVersion: 1,
    subject: {
        trackId: "track-1",
        title: "Synthetic subject",
        artist: "Fixture",
        album: "Fixture",
        durationMs: 2000,
        recordingMbid: null,
        isrc: null,
        audioRevision,
        fileModified: null,
        fileSize: null,
        pathFingerprint: null,
    },
    expectedAudioRevision: audioRevision,
    reference: null,
};
const run: CensorshipRun = {
    id: lease.runId,
    trackId: snapshot.subject.trackId,
    generation: lease.generation,
    connectorSource: "library",
    state: "RUNNING",
    stage: delivery.stage,
    inputRevision: lease.inputRevision,
    audioRevision: null,
    referenceSetHash: null,
    pipelineVersion: "censorship-v1",
    rulesVersion: "rules-v1",
    dictionaryVersion: "dictionary-v1",
    modelVersion: null,
    calibrationId: null,
    sourceSnapshot: snapshot,
    observedInputs: null,
    attempts: 1,
    deliverySeq: delivery.deliverySeq,
    availableAt: at(-300_000),
    dispatchedAt: at(-1000),
    leaseUntil: at(30_000),
    leaseToken: lease.leaseToken,
    priority: null,
    pCensored: null,
    machineDecision: null,
    coverage: null,
    reasonCodes: [],
    lastErrorCode: null,
    requestedById: null,
    createdAt: at(-300_000),
    startedAt: at(-25_000),
    finishedAt: null,
};
const activeScan = {
    scanItems: { some: { scan: { state: { in: ["QUEUED", "RUNNING"] } } } },
};
const currentTarget = {
    target: { latestRunId: lease.runId, generation: lease.generation },
};
const leaseWhere = {
    id: lease.runId,
    generation: lease.generation,
    state: "RUNNING",
    inputRevision: lease.inputRevision,
    leaseToken: lease.leaseToken,
    leaseUntil: { gt: now },
    ...currentTarget,
    ...activeScan,
};
const eligibleWhere = {
    OR: [
        { state: { in: ["QUEUED", "RETRY_WAIT"] }, availableAt: { lte: now } },
        { state: "RUNNING", leaseUntil: { lte: now } },
    ],
};
const deliveryWhere = {
    ...eligibleWhere,
    id: delivery.runId,
    generation: delivery.generation,
    stage: delivery.stage,
    deliverySeq: delivery.deliverySeq,
    ...currentTarget,
    ...activeScan,
};
const scanIds = ["scan-1", "scan-2"];
const released = { leaseToken: null, leaseUntil: null };
const tx = {
    censorshipRun: {
        findFirst: jest.fn(),
        updateMany: jest.fn(),
        update: jest.fn(),
    },
    censorshipScan: { updateMany: jest.fn() },
    censorshipReference: { create: jest.fn() },
    censorshipEvent: { createMany: jest.fn() },
    censorshipTarget: { update: jest.fn() },
};
const dbRun = jest.mocked(prisma.censorshipRun);
const stamp = {
    size: 64,
    modifiedNs: "4",
    changedNs: "5",
    device: "6",
    inode: "7",
};
const result: CensorshipFinishResult = {
    audioRevision,
    priority: 71,
    machineDecision: "SUSPECTED",
    reasonCodes: ["TEST_FIXTURE"],
};
const event: CensorshipFinishEvent = {
    stableKey: "event-1",
    clusterKey: "cluster-1",
    kind: "BLEEP",
    startMs: 100,
    endMs: 400,
    uncertaintyMs: 15,
    eventScore: 82.6,
    evidence: { band: "mid" },
};

beforeEach(() => {
    jest.resetAllMocks();
    jest.mocked(serializable).mockImplementation((operation) =>
        operation(tx as unknown as Prisma.TransactionClient),
    );
    jest.mocked(currentSnapshot).mockResolvedValue(snapshot);
    jest.mocked(inputRevision).mockReturnValue(lease.inputRevision);
    jest.mocked(runScanIds).mockResolvedValue(scanIds);
    jest.mocked(randomUUID).mockReturnValue(newLeaseToken);
    jest.mocked(
        randomInt as (min: number, max: number) => number,
    ).mockReturnValue(321);
    tx.censorshipRun.findFirst.mockResolvedValue(run);
    tx.censorshipRun.updateMany.mockResolvedValue({ count: 1 });
});

function expectSettled() {
    expect(runScanIds).toHaveBeenCalledWith(tx, run.id);
    expect(settleScans).toHaveBeenCalledWith(tx, now, scanIds);
}

function expectNoResultWrites() {
    expect(tx.censorshipReference.create).not.toHaveBeenCalled();
    expect(tx.censorshipEvent.createMany).not.toHaveBeenCalled();
    expect(tx.censorshipRun.update).not.toHaveBeenCalled();
    expect(tx.censorshipTarget.update).not.toHaveBeenCalled();
}

describe("dispatch and claim", () => {
    it.each([0, -1, 1.5, Infinity])(
        "does not query for an invalid batch limit (%s)",
        async (limit) => {
            await expect(findDispatchable(limit, now)).resolves.toEqual([]);
            expect(dbRun.findMany).not.toHaveBeenCalled();
        },
    );

    it("only emits a new sequence for the candidate whose reservation CAS wins", async () => {
        const lost = {
            ...run,
            id: "run-lost",
            stage: "COMPARE" as const,
            generation: 3,
            deliverySeq: 8,
        };
        dbRun.findMany.mockResolvedValue([lost, run]);
        dbRun.updateMany
            .mockResolvedValueOnce({ count: 0 })
            .mockResolvedValueOnce({ count: 1 });
        const due = {
            AND: [
                eligibleWhere,
                {
                    OR: [
                        { dispatchedAt: null },
                        { dispatchedAt: { lte: at(-120_000) } },
                    ],
                },
                activeScan,
            ],
        };
        await expect(findDispatchable(120, now)).resolves.toEqual([
            { ...delivery, deliverySeq: delivery.deliverySeq + 1 },
        ]);
        expect(dbRun.findMany).toHaveBeenCalledWith({
            where: due,
            select: {
                id: true,
                stage: true,
                generation: true,
                deliverySeq: true,
            },
            orderBy: [{ availableAt: "asc" }, { id: "asc" }],
            take: 100,
        });
        expect(dbRun.updateMany.mock.calls).toEqual(
            [lost, run].map(({ id, stage, generation, deliverySeq }) => [
                {
                    where: { ...due, id, stage, generation, deliverySeq },
                    data: { dispatchedAt: now, deliverySeq: { increment: 1 } },
                },
            ]),
        );
    });

    it("reclaims an expired delivery from PREPARE without resetting its original start time", async () => {
        const expired = { ...run, leaseUntil: at(-1) };
        tx.censorshipRun.findFirst.mockResolvedValue(expired);
        const freshLease = {
            state: "RUNNING",
            stage: "PREPARE",
            leaseToken: newLeaseToken,
            leaseUntil: at(120_000),
            startedAt: run.startedAt,
        };
        await expect(claimCensorshipRun(delivery, now)).resolves.toEqual({
            ...expired,
            ...freshLease,
            attempts: 2,
            sourceSnapshot: snapshot,
        });
        expect(tx.censorshipRun.findFirst).toHaveBeenCalledWith({
            where: deliveryWhere,
        });
        expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
            where: deliveryWhere,
            data: { ...freshLease, attempts: { increment: 1 } },
        });
        expect(tx.censorshipScan.updateMany).toHaveBeenCalledWith({
            where: { state: "QUEUED", items: { some: { runId: run.id } } },
            data: { state: "RUNNING" },
        });
    });

    it("rejects an unreserved delivery before opening a transaction", async () => {
        await expect(
            claimCensorshipRun({ ...delivery, deliverySeq: 0 }, now),
        ).resolves.toBeNull();
        expect(serializable).not.toHaveBeenCalled();
    });

    it.each([
        ["stage", { stage: "QUICK" }],
        ["generation", { generation: 6 }],
        ["sequence", { deliverySeq: 3 }],
    ] satisfies [string, Partial<CensorshipDelivery>][])(
        "rejects a stale delivery %s",
        async (_label, drift) => {
            const old = { ...delivery, ...drift };
            tx.censorshipRun.findFirst.mockResolvedValue(null);
            await expect(claimCensorshipRun(old, now)).resolves.toBeNull();
            expect(tx.censorshipRun.findFirst).toHaveBeenCalledWith({
                where: {
                    ...deliveryWhere,
                    stage: old.stage,
                    generation: old.generation,
                    deliverySeq: old.deliverySeq,
                    target: {
                        latestRunId: old.runId,
                        generation: old.generation,
                    },
                },
            });
            expect(currentSnapshot).not.toHaveBeenCalled();
            expect(tx.censorshipRun.updateMany).not.toHaveBeenCalled();
        },
    );

    it("does not start any scans when a first claim loses its CAS", async () => {
        tx.censorshipRun.findFirst.mockResolvedValue({
            ...run,
            attempts: 0,
            startedAt: null,
            state: "QUEUED",
        });
        tx.censorshipRun.updateMany.mockResolvedValue({ count: 0 });
        await expect(claimCensorshipRun(delivery, now)).resolves.toBeNull();
        expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
            where: deliveryWhere,
            data: expect.objectContaining({ startedAt: now }),
        });
        expect(tx.censorshipScan.updateMany).not.toHaveBeenCalled();
    });

    it("fails a due run that has already spent all its attempts and settles its scans", async () => {
        tx.censorshipRun.findFirst.mockResolvedValue({
            ...run,
            attempts: 4,
            leaseUntil: at(-1),
        });
        await expect(claimCensorshipRun(delivery, now)).resolves.toBeNull();
        expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
            where: deliveryWhere,
            data: {
                ...released,
                state: "FAILED",
                finishedAt: now,
                lastErrorCode: "LEASE_EXPIRED",
            },
        });
        expect(randomUUID).not.toHaveBeenCalled();
        expectSettled();
    });
});

describe("lease and input fences", () => {
    it("renews and advances only under the same live lease and target generation, never regressing the stage", async () => {
        await expect(renewCensorshipRun(lease, now)).resolves.toBe(true);
        await expect(
            advanceCensorshipRunStage(lease, "COMPARE", now),
        ).resolves.toBe(true);
        tx.censorshipRun.findFirst.mockResolvedValueOnce({
            ...run,
            stage: "COMPARE",
        });
        await expect(
            advanceCensorshipRunStage(lease, "ASR", now),
        ).resolves.toBe(false);
        expect(tx.censorshipRun.findFirst.mock.calls).toEqual(
            Array.from({ length: 3 }, () => [{ where: leaseWhere }]),
        );
        expect(tx.censorshipRun.updateMany.mock.calls).toEqual([
            [{ where: leaseWhere, data: { leaseUntil: at(120_000) } }],
            [{ where: leaseWhere, data: { stage: "COMPARE" } }],
        ]);
        expect(currentSnapshot).toHaveBeenCalledWith(tx, run);
        expect(inputRevision).toHaveBeenCalledWith(snapshot, run);
    });

    it("stops advancing if the lease is lost between lookup and CAS", async () => {
        tx.censorshipRun.updateMany.mockResolvedValue({ count: 0 });
        await expect(
            advanceCensorshipRunStage(lease, "COMPARE", now),
        ).resolves.toBe(false);
        expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
            where: leaseWhere,
            data: { stage: "COMPARE" },
        });
    });

    it("does not renew a replaced lease token", async () => {
        const replaced = { ...run, leaseToken: newLeaseToken };
        tx.censorshipRun.findFirst.mockImplementation(async ({ where }) =>
            where.leaseToken === replaced.leaseToken ? replaced : null,
        );
        await expect(renewCensorshipRun(lease, now)).resolves.toBe(false);
        expect(tx.censorshipRun.findFirst).toHaveBeenCalledWith({
            where: leaseWhere,
        });
        expect(currentSnapshot).not.toHaveBeenCalled();
        expect(tx.censorshipRun.updateMany).not.toHaveBeenCalled();
    });

    it("stops all worker writes after cancellation removes the last active consumer", async () => {
        tx.censorshipRun.findFirst.mockResolvedValue(null);
        await expect(renewCensorshipRun(lease, now)).resolves.toBe(false);
        await expect(finishCensorshipRun(lease, result, now)).resolves.toBe(
            "LOST_LEASE",
        );
        await expect(
            failCensorshipRun(
                lease,
                { code: "CANCELLED", retryable: false },
                now,
            ),
        ).resolves.toBe("LOST_LEASE");
        expect(tx.censorshipRun.findFirst.mock.calls).toEqual(
            Array.from({ length: 3 }, () => [{ where: leaseWhere }]),
        );
        expect(currentSnapshot).not.toHaveBeenCalled();
        expect(tx.censorshipRun.updateMany).not.toHaveBeenCalled();
        expect(settleScans).not.toHaveBeenCalled();
        expectNoResultWrites();
    });

    it("requeues ordinary analysis when its catalog snapshot changes before claim", async () => {
        const changed = {
            ...snapshot,
            subject: { ...snapshot.subject, title: "Updated catalog title" },
        };
        tx.censorshipRun.findFirst.mockResolvedValue({
            ...run,
            state: "QUEUED",
        });
        jest.mocked(currentSnapshot).mockResolvedValue(changed);
        jest.mocked(inputRevision).mockReturnValue("input-2");
        await expect(claimCensorshipRun(delivery, now)).resolves.toBeNull();
        expect(tx.censorshipRun.updateMany).toHaveBeenCalledTimes(1);
        expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
            where: deliveryWhere,
            data: {
                ...released,
                state: "SUPERSEDED",
                finishedAt: now,
                lastErrorCode: "INPUT_CHANGED",
            },
        });
        expect(enqueueRun).toHaveBeenCalledWith(
            tx,
            changed,
            "IF_CHANGED",
            null,
            now,
        );
        expectSettled();
    });

    it("does not requeue an exact comparison on input drift", async () => {
        jest.mocked(currentSnapshot).mockResolvedValue({
            ...snapshot,
            reference: {
                kind: "draft",
                trackId: run.trackId,
                versionId: "draft-1",
            },
        });
        jest.mocked(inputRevision).mockReturnValue("input-2");
        await expect(renewCensorshipRun(lease, now)).resolves.toBe(false);
        expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
            where: leaseWhere,
            data: {
                ...released,
                state: "SUPERSEDED",
                finishedAt: now,
                lastErrorCode: "INPUT_CHANGED",
            },
        });
        expect(enqueueRun).not.toHaveBeenCalled();
        expectSettled();
    });

    it("does not retry the same catalog revision when the worker observes changed bytes", async () => {
        await expect(
            failCensorshipRun(
                lease,
                { code: "INPUT_CHANGED", retryable: true },
                now,
            ),
        ).resolves.toBe("SUPERSEDED");
        expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
            where: leaseWhere,
            data: {
                ...released,
                state: "SUPERSEDED",
                finishedAt: now,
                lastErrorCode: "INPUT_CHANGED",
            },
        });
        expect(enqueueRun).not.toHaveBeenCalled();
        expect(randomInt).not.toHaveBeenCalled();
        expectSettled();
    });
});

describe("failure and backoff", () => {
    it.each([
        [1, undefined, 60_321],
        [2, 900, 900_000],
        [3, -10, 1_200_321],
    ])(
        "schedules attempt %i using local backoff, jitter and Retry-After",
        async (attempts, retryAfterSeconds, delay) => {
            tx.censorshipRun.findFirst.mockResolvedValue({ ...run, attempts });
            await expect(
                failCensorshipRun(
                    lease,
                    {
                        code: "ANALYZER_BUSY",
                        retryable: true,
                        retryAfterSeconds,
                    },
                    now,
                ),
            ).resolves.toBe("RETRY_WAIT");
            expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
                where: leaseWhere,
                data: {
                    ...released,
                    state: "RETRY_WAIT",
                    stage: "PREPARE",
                    availableAt: at(delay),
                    dispatchedAt: null,
                    lastErrorCode: "ANALYZER_BUSY",
                },
            });
            expect(settleScans).not.toHaveBeenCalled();
        },
    );

    it.each([
        {
            attempts: 4,
            retryable: true,
            code: "ANALYZER_BUSY",
            savedCode: "ANALYZER_BUSY",
        },
        {
            attempts: 1,
            retryable: false,
            code: "network failed: private diagnostic text",
            savedCode: "ANALYSIS_FAILED",
        },
    ])(
        "stops after $attempts attempt(s) with a safe code ($savedCode)",
        async ({ attempts, retryable, code, savedCode }) => {
            tx.censorshipRun.findFirst.mockResolvedValue({ ...run, attempts });
            await expect(
                failCensorshipRun(lease, { code, retryable }, now),
            ).resolves.toBe("FAILED");
            expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
                where: leaseWhere,
                data: {
                    ...released,
                    state: "FAILED",
                    finishedAt: now,
                    lastErrorCode: savedCode,
                },
            });
            expect(randomInt).not.toHaveBeenCalled();
            expectSettled();
        },
    );

    it.each([true, false])(
        "reports lost lease when a failure CAS does not win (retryable=%s)",
        async (retryable) => {
            tx.censorshipRun.updateMany.mockResolvedValue({ count: 0 });
            await expect(
                failCensorshipRun(
                    lease,
                    { code: "ANALYZER_BUSY", retryable },
                    now,
                ),
            ).resolves.toBe("LOST_LEASE");
            expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
                where: leaseWhere,
                data: expect.objectContaining({
                    state: retryable ? "RETRY_WAIT" : "FAILED",
                }),
            });
            expect(settleScans).not.toHaveBeenCalled();
        },
    );
});

describe("result and evidence commit", () => {
    const referenceRevision = `sha256:${"b".repeat(64)}`;
    const libraryIdentity = {
        schemaVersion: 1,
        trackId: "reference-track",
        audioRevision: referenceRevision,
    };
    const draftIdentity = {
        schemaVersion: 1,
        targetTrackId: run.trackId,
        draftId: "draft-1",
        audioRevision: referenceRevision,
    };
    const lyricsIdentity = { schemaVersion: 1, lyricsId: "lyrics-1" };
    const references = [
        {
            kind: "AUDIO_LIBRARY",
            sourceId: "lib-1",
            contentHash: referenceRevision,
            locator: {
                trackId: "reference-track",
                observedInput: stamp,
                durationMs: 2500,
            },
            provenance: { schemaVersion: 9, provider: "library" },
        },
        {
            kind: "AUDIO_DRAFT",
            sourceId: "draft-1",
            contentHash: referenceRevision,
            locator: {
                targetTrackId: run.trackId,
                draftId: "draft-1",
                audioRevision: referenceRevision,
            },
        },
        {
            kind: "LYRICS_LRCLIB",
            sourceId: "lyrics-1",
            locator: { lyricsId: "lyrics-1" },
        },
    ] as const;
    const linked = {
        ...event,
        referenceIndex: 1,
        referenceStartMs: 150,
        referenceEndMs: 450,
        endMs: 2400,
    };
    const observed = {
        subject: stamp,
        references: [{ index: 0, stat: stamp }],
    };
    const coverage = {
        audioDurationMs: 2450,
        windows: 3,
        modelVersion: "small-int8:fixture",
    };

    it("writes the fenced result, normalized evidence and result pointer in one transaction", async () => {
        const control = {
            ...event,
            stableKey: "control-1",
            isControl: true,
            eventScore: 12.2,
            counterEvidence: { agreement: true },
        };
        tx.censorshipReference.create
            .mockResolvedValueOnce({ id: "ref-lib" })
            .mockResolvedValueOnce({ id: "ref-draft" })
            .mockResolvedValueOnce({ id: "ref-lyrics" });
        jest.mocked(digest)
            .mockReturnValueOnce("key-b")
            .mockReturnValueOnce("key-c")
            .mockReturnValueOnce("key-a")
            .mockReturnValueOnce("reference-set-hash");
        await expect(
            finishCensorshipRun(
                lease,
                {
                    ...result,
                    observedInputs: observed,
                    coverage,
                    references,
                    events: [linked, control],
                },
                now,
            ),
        ).resolves.toBe("COMPLETED");
        expect(serializable).toHaveBeenCalledTimes(1);
        expect(dbRun.updateMany).not.toHaveBeenCalled();
        expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
            where: leaseWhere,
            data: {
                ...released,
                ...result,
                state: "COMPLETED",
                stage: "FINALIZE",
                finishedAt: now,
                lastErrorCode: null,
                pCensored: null,
                calibrationId: null,
                modelVersion: coverage.modelVersion,
                coverage: { ...coverage, schemaVersion: 1 },
                observedInputs: { ...observed, schemaVersion: 1 },
            },
        });
        const identities = [libraryIdentity, draftIdentity, lyricsIdentity];
        expect(tx.censorshipReference.create.mock.calls).toEqual(
            references.map((reference, index) => [
                {
                    data: {
                        ...reference,
                        runId: run.id,
                        locator:
                            index === 0
                                ? {
                                      ...libraryIdentity,
                                      observedInput: stamp,
                                      durationMs: 2500,
                                  }
                                : identities[index],
                        provenance:
                            index === 0
                                ? { provider: "library", schemaVersion: 1 }
                                : { schemaVersion: 1 },
                    },
                    select: { id: true },
                },
            ]),
        );
        expect(jest.mocked(digest).mock.calls).toEqual([
            ...references.map((ref, i) => [
                {
                    kind: ref.kind,
                    sourceId: ref.sourceId,
                    contentHash:
                        "contentHash" in ref ? ref.contentHash : undefined,
                    locator: identities[i],
                },
            ]),
            [["key-a", "key-b", "key-c"]],
        ]);
        const { referenceIndex: _index, ...linkedInterval } = linked;
        expect(tx.censorshipEvent.createMany).toHaveBeenCalledWith({
            data: [
                {
                    ...linkedInterval,
                    runId: run.id,
                    referenceId: "ref-draft",
                    eventScore: 83,
                    evidence: { band: "mid", schemaVersion: 1 },
                    counterEvidence: { schemaVersion: 1 },
                },
                {
                    ...control,
                    runId: run.id,
                    referenceId: null,
                    eventScore: 12,
                    evidence: { band: "mid", schemaVersion: 1 },
                    counterEvidence: { agreement: true, schemaVersion: 1 },
                },
            ],
        });
        expect(tx.censorshipRun.update).toHaveBeenCalledWith({
            where: { id: run.id },
            data: { referenceSetHash: "reference-set-hash" },
        });
        expect(tx.censorshipTarget.update).toHaveBeenCalledWith({
            where: { trackId: run.trackId },
            data: { resultRunId: run.id },
        });
        expectSettled();
        const writes = [
            tx.censorshipRun.updateMany,
            tx.censorshipReference.create,
            tx.censorshipEvent.createMany,
            tx.censorshipRun.update,
            tx.censorshipTarget.update,
            jest.mocked(settleScans),
        ];
        const order = writes.flatMap((write) => write.mock.invocationCallOrder);
        expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    it("does not write evidence or the result pointer on a lost completion CAS", async () => {
        tx.censorshipRun.updateMany.mockResolvedValue({ count: 0 });
        await expect(
            finishCensorshipRun(lease, { ...result, references }, now),
        ).resolves.toBe("LOST_LEASE");
        expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
            where: leaseWhere,
            data: expect.objectContaining({ state: "COMPLETED" }),
        });
        expectNoResultWrites();
        expect(settleScans).not.toHaveBeenCalled();
    });

    it("supersedes a result that describes a different audio revision without promoting it", async () => {
        await expect(
            finishCensorshipRun(
                lease,
                { ...result, audioRevision: referenceRevision },
                now,
            ),
        ).resolves.toBe("SUPERSEDED");
        expect(tx.censorshipRun.updateMany).toHaveBeenCalledWith({
            where: leaseWhere,
            data: {
                ...released,
                state: "SUPERSEDED",
                finishedAt: now,
                lastErrorCode: "INPUT_CHANGED",
            },
        });
        expectNoResultWrites();
        expect(enqueueRun).not.toHaveBeenCalled();
        expectSettled();
    });

    it.each([
        ["out-of-range priority", { priority: 101 }],
        [
            "invalid observed input stamp",
            { observedInputs: { subject: { ...stamp, size: 0 } } },
        ],
        [
            "interval beyond the snapshot duration",
            { events: [{ ...event, endMs: 2001 }] },
        ],
        ["duplicate event key", { events: [event, event] }],
        [
            "missing referenced row",
            { events: [{ ...event, referenceIndex: 3 }], references },
        ],
        [
            "half-specified reference interval",
            {
                events: [{ ...event, referenceIndex: 0, referenceStartMs: 20 }],
                references,
            },
        ],
    ] satisfies [string, Partial<CensorshipFinishResult>][])(
        "rejects %s before the result CAS",
        async (_label, invalid) => {
            await expect(
                finishCensorshipRun(lease, { ...result, ...invalid }, now),
            ).rejects.toMatchObject({
                name: CensorshipStoreError.name,
                code: "UNSUPPORTED_INPUT",
            });
            expect(tx.censorshipRun.updateMany).not.toHaveBeenCalled();
            expectNoResultWrites();
            expect(settleScans).not.toHaveBeenCalled();
        },
    );

    it("propagates evidence write failure out of the transaction without promoting the pointer", async () => {
        const error = new Error("fixture evidence insert failed");
        tx.censorshipReference.create.mockRejectedValueOnce(error);
        await expect(
            finishCensorshipRun(lease, { ...result, references }, now),
        ).rejects.toBe(error);
        expect(serializable).toHaveBeenCalledTimes(1);
        expect(tx.censorshipRun.updateMany).toHaveBeenCalledTimes(1);
        expect(tx.censorshipReference.create).toHaveBeenCalledTimes(1);
        expect(tx.censorshipEvent.createMany).not.toHaveBeenCalled();
        expect(tx.censorshipRun.update).not.toHaveBeenCalled();
        expect(tx.censorshipTarget.update).not.toHaveBeenCalled();
        expect(settleScans).not.toHaveBeenCalled();
    });
});
