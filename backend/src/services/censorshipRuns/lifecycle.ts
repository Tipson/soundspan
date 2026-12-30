import { randomInt, randomUUID } from "node:crypto";
import type { CensorshipRun, CensorshipStage, Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../utils/db";
import {
    activeConsumerWhere,
    clearLease,
    currentSnapshot,
    digest,
    enqueueRun,
    inputRevision,
    runScanIds,
    serializable,
    settleScans,
} from "./store";
import {
    CensorshipStoreError,
    type CensorshipDelivery,
    type CensorshipFailOutcome,
    type CensorshipFinishOutcome,
    type CensorshipFinishReference,
    type CensorshipFinishResult,
    type CensorshipLease,
    type CensorshipRunFailure,
    type CensorshipSourceSnapshot,
    type ClaimedCensorshipRun,
} from "./types";

const LEASE_MS = 120_000;
const DISPATCH_EXPIRATION_MS = 120_000;
const RETRY_DELAY_MS = [60_000, 300_000, 1_200_000];
const MAX_ATTEMPTS = RETRY_DELAY_MS.length + 1;
const STAGES: CensorshipStage[] = [
    "PREPARE",
    "QUICK",
    "ASR",
    "COMPARE",
    "FINALIZE",
];
const AUDIO_REVISION = /^sha256:[a-f0-9]{64}$/;
const physicalStamp = z.object({
    size: z.number().int().positive(),
    modifiedNs: z.string().regex(/^-?\d{1,32}$/),
    changedNs: z.string().regex(/^-?\d{1,32}$/),
    device: z.string().regex(/^\d{1,32}$/),
    inode: z.string().regex(/^\d{1,32}$/),
});
const observedInputs = z.object({
    subject: physicalStamp,
    references: z
        .array(
            z.object({
                index: z.number().int().nonnegative(),
                stat: physicalStamp,
            }),
        )
        .optional(),
});

function eligibleDelivery(now: Date): Prisma.CensorshipRunWhereInput {
    return {
        OR: [
            {
                state: { in: ["QUEUED", "RETRY_WAIT"] },
                availableAt: { lte: now },
            },
            { state: "RUNNING", leaseUntil: { lte: now } },
        ],
    };
}

/** Reserve the next SQL delivery sequence. Missing Bull wakeups are recoverable after expiration. */
export async function findDispatchable(
    limit = 100,
    now = new Date(),
): Promise<CensorshipDelivery[]> {
    const take = Number.isSafeInteger(limit)
        ? Math.min(100, Math.max(0, limit))
        : 0;
    if (!take) return [];
    const due: Prisma.CensorshipRunWhereInput = {
        AND: [
            eligibleDelivery(now),
            {
                OR: [
                    { dispatchedAt: null },
                    {
                        dispatchedAt: {
                            lte: new Date(
                                now.getTime() - DISPATCH_EXPIRATION_MS,
                            ),
                        },
                    },
                ],
            },
            { scanItems: { some: activeConsumerWhere } },
        ],
    };
    // Selecting candidates does not lock the entire batch. The CAS below serializes only winners.
    const rows = await prisma.censorshipRun.findMany({
        where: due,
        select: { id: true, stage: true, generation: true, deliverySeq: true },
        orderBy: [{ availableAt: "asc" }, { id: "asc" }],
        take,
    });
    const deliveries: CensorshipDelivery[] = [];
    for (const row of rows) {
        const { count } = await prisma.censorshipRun.updateMany({
            where: {
                ...due,
                id: row.id,
                generation: row.generation,
                deliverySeq: row.deliverySeq,
                stage: row.stage,
            },
            data: { dispatchedAt: now, deliverySeq: { increment: 1 } },
        });
        if (count)
            deliveries.push({
                runId: row.id,
                generation: row.generation,
                stage: row.stage,
                deliverySeq: row.deliverySeq + 1,
            });
    }
    return deliveries;
}

function fence(
    lease: CensorshipLease,
    now: Date,
): Prisma.CensorshipRunWhereInput {
    return {
        id: lease.runId,
        generation: lease.generation,
        state: "RUNNING",
        inputRevision: lease.inputRevision,
        leaseToken: lease.leaseToken,
        leaseUntil: { gt: now },
        target: { latestRunId: lease.runId, generation: lease.generation },
        scanItems: { some: activeConsumerWhere },
    };
}

async function supersede(
    tx: Prisma.TransactionClient,
    run: CensorshipRun,
    where: Prisma.CensorshipRunWhereInput,
    snapshot: CensorshipSourceSnapshot | null,
    now: Date,
): Promise<void> {
    const { count } = await tx.censorshipRun.updateMany({
        where,
        data: {
            ...clearLease,
            state: "SUPERSEDED",
            finishedAt: now,
            lastErrorCode: "INPUT_CHANGED",
        },
    });
    if (!count) return;
    const scanIds = await runScanIds(tx, run.id);
    // An ordinary analysis follows a changed catalog revision. Do not silently substitute an
    // exact manual reference or retry forever with the same stale DB snapshot and changed bytes.
    if (
        scanIds.length &&
        snapshot?.reference === null &&
        inputRevision(snapshot, run) !== run.inputRevision
    ) {
        await enqueueRun(tx, snapshot, "IF_CHANGED", null, now);
    }
    await settleScans(tx, now, scanIds);
}

/** Conditionally claim exactly one authorized delivery and take a fresh lease. */
export async function claimCensorshipRun(
    delivery: CensorshipDelivery,
    now = new Date(),
): Promise<ClaimedCensorshipRun | null> {
    if (delivery.deliverySeq < 1) return null;
    return serializable(async (tx) => {
        const where: Prisma.CensorshipRunWhereInput = {
            ...eligibleDelivery(now),
            id: delivery.runId,
            generation: delivery.generation,
            stage: delivery.stage,
            deliverySeq: delivery.deliverySeq,
            target: {
                latestRunId: delivery.runId,
                generation: delivery.generation,
            },
            scanItems: { some: activeConsumerWhere },
        };
        const run = await tx.censorshipRun.findFirst({ where });
        if (!run) return null;
        const snapshot = await currentSnapshot(tx, run);
        if (!snapshot || inputRevision(snapshot, run) !== run.inputRevision) {
            await supersede(tx, run, where, snapshot, now);
            return null;
        }
        if (run.attempts >= MAX_ATTEMPTS) {
            await tx.censorshipRun.updateMany({
                where,
                data: {
                    ...clearLease,
                    state: "FAILED",
                    finishedAt: now,
                    lastErrorCode: "LEASE_EXPIRED",
                },
            });
            await settleScans(tx, now, await runScanIds(tx, run.id));
            return null;
        }
        const leaseToken = randomUUID();
        const leaseUntil = new Date(now.getTime() + LEASE_MS);
        const startedAt = run.startedAt ?? now;
        const { count } = await tx.censorshipRun.updateMany({
            where,
            data: {
                state: "RUNNING",
                stage: "PREPARE",
                leaseToken,
                leaseUntil,
                startedAt,
                attempts: { increment: 1 },
            },
        });
        if (!count) return null;
        await tx.censorshipScan.updateMany({
            where: { state: "QUEUED", items: { some: { runId: run.id } } },
            data: { state: "RUNNING" },
        });
        return {
            ...run,
            attempts: run.attempts + 1,
            state: "RUNNING",
            stage: "PREPARE",
            sourceSnapshot: snapshot,
            leaseToken,
            leaseUntil,
            startedAt,
        };
    });
}

async function renewOrAdvance(
    lease: CensorshipLease,
    now: Date,
    stage?: CensorshipStage,
): Promise<boolean> {
    return serializable(async (tx) => {
        const where = fence(lease, now);
        const run = await tx.censorshipRun.findFirst({ where });
        if (!run) return false;
        const snapshot = await currentSnapshot(tx, run);
        if (!snapshot || inputRevision(snapshot, run) !== run.inputRevision) {
            await supersede(tx, run, where, snapshot, now);
            return false;
        }
        if (
            stage !== undefined &&
            STAGES.indexOf(stage) < STAGES.indexOf(run.stage)
        )
            return false;
        const data =
            stage !== undefined
                ? { stage }
                : { leaseUntil: new Date(now.getTime() + LEASE_MS) };
        const { count } = await tx.censorshipRun.updateMany({ where, data });
        return count === 1;
    });
}

/** Extend only a live, unchanged lease; false means stop work. */
export function renewCensorshipRun(
    lease: CensorshipLease,
    now = new Date(),
): Promise<boolean> {
    return renewOrAdvance(lease, now);
}

/** Persist one monotonic worker stage under the same lease and input fence. */
export function advanceCensorshipRunStage(
    lease: CensorshipLease,
    stage: CensorshipStage,
    now = new Date(),
): Promise<boolean> {
    return renewOrAdvance(lease, now, stage);
}

function versioned(obj?: Prisma.InputJsonObject): Prisma.InputJsonObject {
    return { ...obj, schemaVersion: 1 };
}

function referenceLocator(ref: CensorshipFinishReference): {
    locator: Prisma.InputJsonObject;
    identity: Prisma.InputJsonObject;
} {
    const { locator, kind } = ref;
    if (kind !== "AUDIO_LIBRARY" && kind !== "AUDIO_DRAFT")
        return { locator: versioned(locator), identity: versioned(locator) };
    const audioRevision = locator.audioRevision ?? ref.contentHash;
    const validHash =
        typeof audioRevision === "string" &&
        AUDIO_REVISION.test(audioRevision) &&
        (!ref.contentHash || audioRevision === ref.contentHash);
    const observed = physicalStamp.optional().safeParse(locator.observedInput);
    if (!observed.success) throw new CensorshipStoreError("UNSUPPORTED_INPUT");
    const duration = z
        .number()
        .int()
        .positive()
        .max(1_800_000)
        .optional()
        .safeParse(locator.durationMs);
    if (!duration.success) throw new CensorshipStoreError("UNSUPPORTED_INPUT");
    const playback = {
        ...(observed.data ? { observedInput: observed.data } : {}),
        ...(duration.data === undefined ? {} : { durationMs: duration.data }),
    };
    if (
        kind === "AUDIO_LIBRARY" &&
        typeof locator.trackId === "string" &&
        validHash
    ) {
        const identity = versioned({ trackId: locator.trackId, audioRevision });
        return { locator: { ...identity, ...playback }, identity };
    }
    if (
        kind === "AUDIO_DRAFT" &&
        typeof locator.targetTrackId === "string" &&
        typeof locator.draftId === "string" &&
        validHash
    ) {
        const identity = versioned({
            targetTrackId: locator.targetTrackId,
            draftId: locator.draftId,
            audioRevision,
        });
        return { locator: { ...identity, ...playback }, identity };
    }
    throw new CensorshipStoreError("UNSUPPORTED_INPUT");
}

function validateResult(
    result: CensorshipFinishResult,
    snapshot: CensorshipSourceSnapshot,
): void {
    if (
        !AUDIO_REVISION.test(result.audioRevision) ||
        !Number.isInteger(result.priority) ||
        result.priority < 0 ||
        result.priority > 100
    ) {
        throw new CensorshipStoreError("UNSUPPORTED_INPUT");
    }
    const measured = result.coverage?.audioDurationMs;
    const durationMs =
        typeof measured === "number" &&
        Number.isSafeInteger(measured) &&
        measured > 0
            ? measured
            : snapshot.subject.durationMs;
    const keys = new Set<string>();
    for (const event of result.events ?? []) {
        if (
            !event.stableKey ||
            !event.clusterKey ||
            keys.has(event.stableKey) ||
            !Number.isSafeInteger(event.startMs) ||
            !Number.isSafeInteger(event.endMs) ||
            !Number.isSafeInteger(event.uncertaintyMs) ||
            event.startMs < 0 ||
            event.endMs <= event.startMs ||
            event.endMs > durationMs ||
            event.uncertaintyMs < 0 ||
            !Number.isFinite(event.eventScore) ||
            event.eventScore < 0 ||
            event.eventScore > 100 ||
            (event.referenceIndex !== undefined &&
                (!Number.isSafeInteger(event.referenceIndex) ||
                    !result.references?.[event.referenceIndex]))
        ) {
            throw new CensorshipStoreError("UNSUPPORTED_INPUT");
        }
        if (
            event.referenceStartMs !== undefined ||
            event.referenceEndMs !== undefined
        ) {
            if (
                event.referenceIndex === undefined ||
                event.referenceStartMs === undefined ||
                event.referenceEndMs === undefined ||
                !Number.isSafeInteger(event.referenceStartMs) ||
                !Number.isSafeInteger(event.referenceEndMs) ||
                event.referenceStartMs < 0 ||
                event.referenceEndMs <= event.referenceStartMs
            ) {
                throw new CensorshipStoreError("UNSUPPORTED_INPUT");
            }
        }
        keys.add(event.stableKey);
    }
}

async function saveEvidence(
    tx: Prisma.TransactionClient,
    runId: string,
    result: CensorshipFinishResult,
): Promise<string> {
    const referenceIds: string[] = [];
    const keys: string[] = [];
    for (const reference of result.references ?? []) {
        const { provenance, ...rest } = reference;
        const { locator, identity } = referenceLocator(reference);
        const saved = await tx.censorshipReference.create({
            data: {
                ...rest,
                locator,
                provenance: versioned(provenance),
                runId,
            },
            select: { id: true },
        });
        referenceIds.push(saved.id);
        keys.push(
            digest({
                kind: reference.kind,
                sourceId: reference.sourceId,
                locator: identity,
                contentHash: reference.contentHash,
            }),
        );
    }
    if (result.events?.length) {
        await tx.censorshipEvent.createMany({
            data: result.events.map(
                ({
                    referenceIndex,
                    evidence,
                    counterEvidence,
                    eventScore,
                    ...event
                }) => ({
                    ...event,
                    runId,
                    eventScore: Math.round(eventScore),
                    referenceId:
                        referenceIndex === undefined
                            ? null
                            : referenceIds[referenceIndex],
                    evidence: versioned(evidence),
                    counterEvidence: versioned(counterEvidence),
                }),
            ),
        });
    }
    return digest(keys.sort());
}

/** Atomically commit immutable evidence, final state and the target's latest result pointer. */
export async function finishCensorshipRun(
    lease: CensorshipLease,
    result: CensorshipFinishResult,
    now = new Date(),
): Promise<CensorshipFinishOutcome> {
    return serializable(async (tx) => {
        const where = fence(lease, now);
        const run = await tx.censorshipRun.findFirst({ where });
        if (!run) return "LOST_LEASE";
        const snapshot = await currentSnapshot(tx, run);
        if (
            !snapshot ||
            inputRevision(snapshot, run) !== lease.inputRevision ||
            (snapshot.expectedAudioRevision &&
                snapshot.expectedAudioRevision !== result.audioRevision)
        ) {
            await supersede(tx, run, where, snapshot, now);
            return "SUPERSEDED";
        }
        validateResult(result, snapshot);
        const observed = observedInputs
            .optional()
            .safeParse(result.observedInputs);
        if (!observed.success)
            throw new CensorshipStoreError("UNSUPPORTED_INPUT");
        const modelVersion = result.coverage?.modelVersion;
        // CAS before evidence prevents a duplicate worker from ever creating partial rows.
        const written = await tx.censorshipRun.updateMany({
            where,
            data: {
                ...clearLease,
                state: "COMPLETED",
                stage: "FINALIZE",
                finishedAt: now,
                lastErrorCode: null,
                audioRevision: result.audioRevision,
                machineDecision: result.machineDecision,
                priority: result.priority,
                pCensored: null,
                calibrationId: null,
                ...(typeof modelVersion === "string" &&
                /^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$/.test(modelVersion)
                    ? { modelVersion }
                    : {}),
                reasonCodes: [...result.reasonCodes],
                ...(result.coverage
                    ? { coverage: versioned(result.coverage) }
                    : {}),
                ...(observed.data
                    ? { observedInputs: versioned(observed.data) }
                    : {}),
            },
        });
        if (!written.count) return "LOST_LEASE";
        const referenceSetHash = await saveEvidence(tx, run.id, result);
        await tx.censorshipRun.update({
            where: { id: run.id },
            data: { referenceSetHash },
        });
        await tx.censorshipTarget.update({
            where: { trackId: run.trackId },
            data: { resultRunId: run.id },
        });
        await settleScans(tx, now, await runScanIds(tx, run.id));
        return "COMPLETED";
    });
}

/** Delay transient failures with bounded local backoff, honoring a longer Retry-After. */
export async function failCensorshipRun(
    lease: CensorshipLease,
    failure: CensorshipRunFailure,
    now = new Date(),
): Promise<CensorshipFailOutcome> {
    return serializable(async (tx) => {
        const where = fence(lease, now);
        const run = await tx.censorshipRun.findFirst({ where });
        if (!run) return "LOST_LEASE";
        const snapshot = await currentSnapshot(tx, run);
        if (
            !snapshot ||
            inputRevision(snapshot, run) !== lease.inputRevision ||
            failure.code === "INPUT_CHANGED"
        ) {
            await supersede(tx, run, where, snapshot, now);
            return "SUPERSEDED";
        }
        const lastErrorCode = /^[A-Z0-9_]{1,80}$/.test(failure.code)
            ? failure.code
            : "ANALYSIS_FAILED";
        const retryDelay = RETRY_DELAY_MS[run.attempts - 1];
        if (failure.retryable && retryDelay !== undefined) {
            const requestedDelay = Number.isSafeInteger(
                failure.retryAfterSeconds,
            )
                ? Math.max(0, failure.retryAfterSeconds ?? 0) * 1000
                : 0;
            const delay = Math.min(
                8.64e15 - now.getTime(),
                Math.max(
                    retryDelay + randomInt(0, retryDelay / 10 + 1),
                    requestedDelay,
                ),
            );
            const { count } = await tx.censorshipRun.updateMany({
                where,
                data: {
                    ...clearLease,
                    state: "RETRY_WAIT",
                    stage: "PREPARE",
                    availableAt: new Date(now.getTime() + delay),
                    dispatchedAt: null,
                    lastErrorCode,
                },
            });
            return count ? "RETRY_WAIT" : "LOST_LEASE";
        }
        const { count } = await tx.censorshipRun.updateMany({
            where,
            data: {
                ...clearLease,
                state: "FAILED",
                finishedAt: now,
                lastErrorCode,
            },
        });
        if (!count) return "LOST_LEASE";
        await settleScans(tx, now, await runScanIds(tx, run.id));
        return "FAILED";
    });
}
