import type { CensorshipScan, Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../utils/db";
import { sameCensorshipInput } from "../censorshipLocalInput";
import {
    activeConsumerWhere,
    activeRunWhere,
    activeScanWhere,
    clearLease,
    defaultSnapshot,
    digest,
    eligibleTrackSelect,
    eligibleTrackWhere,
    enqueueRun,
    isCurrentDraft,
    lockTrackSources,
    MAX_DISCOVERY_ACTIVE_RUNS,
    MAX_DISCOVERY_PAGE_SIZE,
    readEligibleTrack,
    serializable,
    settleScans,
    snapshotSubject,
    type EligibleTrack,
} from "./store";
import {
    CensorshipStoreError,
    censorshipComparePinsSchema,
    censorshipInputStampSchema,
    censorshipSourceSnapshotSchema,
    type CensorshipCompareAdmission,
    type CensorshipCompareInput,
    type CensorshipScanInput,
    type CensorshipScanPage,
    type CensorshipScanReceipt,
    type CensorshipScanStatus,
    type CensorshipSourceSnapshot,
} from "./types";

type ScanReader = Pick<Prisma.TransactionClient, "censorshipScan">;
const baseObservations = z.object({ subject: censorshipInputStampSchema });

async function existingScan(
    db: ScanReader,
    actorUserId: string,
    requestKey: string,
    requestHash: string,
): Promise<CensorshipScan | null> {
    const scan = await db.censorshipScan.findUnique({
        where: { actorUserId_requestKey: { actorUserId, requestKey } },
    });
    if (scan && scan.requestHash !== requestHash)
        throw new CensorshipStoreError("IDEMPOTENCY_CONFLICT");
    return scan;
}

function scanReceipt(scan: CensorshipScan): CensorshipScanReceipt {
    return { scanId: scan.id, state: scan.state };
}

async function associateTracks(
    tx: Prisma.TransactionClient,
    scan: CensorshipScan,
    trackIds: readonly string[],
    eligible: EligibleTrack[],
): Promise<void> {
    const tracks = new Map(eligible.map((track) => [track.id, track]));
    const items: Prisma.CensorshipScanItemCreateManyInput[] = [];
    for (const trackId of trackIds) {
        const track = tracks.get(trackId);
        if (track) {
            items.push({
                scanId: scan.id,
                trackId,
                runId: await enqueueRun(
                    tx,
                    defaultSnapshot(track),
                    scan.mode,
                    scan.actorUserId,
                ),
            });
        } else {
            items.push({
                scanId: scan.id,
                trackId,
                skippedReason: "TRACK_NOT_ELIGIBLE",
            });
        }
    }
    await tx.censorshipScanItem.createMany({ data: items });
}

/** Persist a scan and its initial work (IDs) or its fixed discovery boundary (library). */
export async function createCensorshipScan(
    actorId: string,
    requestKey: string,
    input: CensorshipScanInput,
): Promise<CensorshipScanReceipt> {
    const trackIds =
        input.scope === "ids" ? [...new Set(input.trackIds)].sort() : [];
    if (
        input.scope === "ids" &&
        (input.trackIds.length > MAX_DISCOVERY_PAGE_SIZE ||
            trackIds.length === 0 ||
            trackIds.some((id) => !id))
    ) {
        throw new CensorshipStoreError("UNSUPPORTED_INPUT");
    }
    const requestHash = digest({
        scope: input.scope,
        mode: input.mode,
        trackIds,
    });
    return serializable(async (tx) => {
        const existing = await existingScan(
            tx,
            actorId,
            requestKey,
            requestHash,
        );
        if (existing) return scanReceipt(existing);
        const mode = input.mode === "force" ? "FORCE" : "IF_CHANGED";
        if (input.scope === "library") {
            await settleScans(tx, new Date());
            if (
                await tx.censorshipScan.findFirst({
                    where: { scope: "LIBRARY", ...activeScanWhere },
                    select: { id: true },
                })
            ) {
                throw new CensorshipStoreError("ACTIVE_LIBRARY_SCAN");
            }
            const upper = await tx.track.findFirst({
                where: eligibleTrackWhere,
                orderBy: { id: "desc" },
                select: { id: true },
            });
            const scan = await tx.censorshipScan.create({
                data: {
                    actorUserId: actorId,
                    requestKey,
                    requestHash,
                    scope: "LIBRARY",
                    mode,
                    upperTrackId: upper?.id ?? null,
                    ...(upper
                        ? {}
                        : {
                              state: "COMPLETED",
                              discoveryComplete: true,
                              finishedAt: new Date(),
                          }),
                },
            });
            return scanReceipt(scan);
        }

        const knownCount = await tx.track.count({
            where: { id: { in: trackIds } },
        });
        if (knownCount !== trackIds.length)
            throw new CensorshipStoreError("NOT_FOUND");
        const eligible = await tx.track.findMany({
            where: { ...eligibleTrackWhere, id: { in: trackIds } },
            select: eligibleTrackSelect,
        });
        const scan = await tx.censorshipScan.create({
            data: {
                actorUserId: actorId,
                requestKey,
                requestHash,
                scope: "IDS",
                mode,
                discoveryComplete: true,
            },
        });
        await associateTracks(tx, scan, trackIds, eligible);
        await settleScans(tx, new Date(), [scan.id]);
        return scanReceipt(
            await tx.censorshipScan.findUniqueOrThrow({
                where: { id: scan.id },
            }),
        );
    });
}

/** Discover at most one library page, respecting both the high-water ID and active-work cap. */
export async function planCensorshipScanPage(): Promise<CensorshipScanPage | null> {
    return serializable(async (tx) => {
        const scan = await tx.censorshipScan.findFirst({
            where: {
                scope: "LIBRARY",
                ...activeScanWhere,
                discoveryComplete: false,
            },
            orderBy: { createdAt: "asc" },
        });
        if (!scan || scan.upperTrackId === null) return null;
        const activeCount = await tx.censorshipRun.count({
            where: activeRunWhere,
        });
        const capacity = Math.min(
            MAX_DISCOVERY_PAGE_SIZE,
            MAX_DISCOVERY_ACTIVE_RUNS - activeCount,
        );
        if (capacity <= 0) return null;
        const candidates = await tx.track.findMany({
            where: {
                ...eligibleTrackWhere,
                id: {
                    ...(scan.cursor === null ? {} : { gt: scan.cursor }),
                    lte: scan.upperTrackId,
                },
            },
            orderBy: { id: "asc" },
            take: capacity + 1,
            select: eligibleTrackSelect,
        });
        const page = candidates.slice(0, capacity);
        await associateTracks(
            tx,
            scan,
            page.map(({ id }) => id),
            page,
        );
        const discoveryComplete = candidates.length <= capacity;
        await tx.censorshipScan.update({
            where: { id: scan.id },
            data: {
                state: "RUNNING",
                cursor: page.at(-1)?.id ?? scan.cursor,
                discoveryComplete,
            },
        });
        await settleScans(tx, new Date(), [scan.id]);
        return { scanId: scan.id, discovered: page.length, discoveryComplete };
    });
}

/** Read exact progress without hydrating a full library's item rows. */
export async function getCensorshipScan(
    scanId: string,
): Promise<CensorshipScanStatus | null> {
    return serializable(async (tx) => {
        await settleScans(tx, new Date(), [scanId]);
        const scan = await tx.censorshipScan.findUnique({
            where: { id: scanId },
        });
        if (!scan) return null;
        const count = (where: Prisma.CensorshipScanItemWhereInput) =>
            tx.censorshipScanItem.count({ where: { scanId, ...where } });
        const [discovered, queued, running, completed, failed] =
            await Promise.all([
                count({}),
                count({ run: { state: { in: ["QUEUED", "RETRY_WAIT"] } } }),
                count({ run: { state: "RUNNING" } }),
                count({ run: { state: "COMPLETED" } }),
                count({ run: { state: "FAILED" } }),
            ]);
        return {
            scope: scan.scope,
            state: scan.state,
            discoveryComplete: scan.discoveryComplete,
            createdAt: scan.createdAt,
            finishedAt: scan.finishedAt,
            counts: {
                discovered,
                queued,
                running,
                completed,
                failed,
                skipped: discovered - queued - running - completed - failed,
            },
        };
    });
}

/** Cancel the batch and fence only the runs that no other active batch consumes. */
export async function cancelCensorshipScan(
    scanId: string,
): Promise<CensorshipScanReceipt | null> {
    return serializable(async (tx) => {
        const scan = await tx.censorshipScan.findUnique({
            where: { id: scanId },
        });
        if (!scan) return null;
        if (scan.state === "CANCELLED" || scan.state === "COMPLETED")
            return scanReceipt(scan);
        const now = new Date();
        const cancelled = await tx.censorshipScan.update({
            where: { id: scanId },
            data: { state: "CANCELLED", finishedAt: now },
        });
        await tx.censorshipRun.updateMany({
            where: {
                ...activeRunWhere,
                scanItems: { some: { scanId }, none: activeConsumerWhere },
            },
            data: { ...clearLease, state: "CANCELLED", finishedAt: now },
        });
        return scanReceipt(cancelled);
    });
}

async function comparisonReceipt(
    tx: Prisma.TransactionClient,
    scan: CensorshipScan,
): Promise<{ runId: string }> {
    const item = await tx.censorshipScanItem.findFirst({
        where: { scanId: scan.id },
        select: { runId: true },
    });
    if (!item?.runId) throw new CensorshipStoreError("NOT_FOUND");
    return { runId: item.runId };
}

function matchesAudio(
    base: CensorshipSourceSnapshot["subject"],
    current: CensorshipSourceSnapshot["subject"],
    audioRevision: string,
): boolean {
    if (current.audioRevision) return current.audioRevision === audioRevision;
    return (
        base.audioRevision === null &&
        current.fileModified === base.fileModified &&
        current.fileSize === base.fileSize &&
        current.pathFingerprint === base.pathFingerprint
    );
}

/** Pin both files for a new compare request; replays bypass physical admission. */
export async function enqueueCensorshipComparison(
    actorId: string,
    requestKey: string,
    trackId: string,
    input: CensorshipCompareInput,
    validateNew: () => Promise<CensorshipCompareAdmission>,
): Promise<{ runId: string }> {
    const requestHash = digest({ scope: "compare", trackId, ...input });
    let admission: CensorshipCompareAdmission | null = null;
    if (!(await existingScan(prisma, actorId, requestKey, requestHash))) {
        try {
            admission = await validateNew();
        } catch (error) {
            // A concurrent request may have committed the receipt while this
            // request was inspecting files that are no longer available.
            if (!(await existingScan(prisma, actorId, requestKey, requestHash)))
                throw error;
        }
    }
    return serializable(async (tx) => {
        const existing = await existingScan(
            tx,
            actorId,
            requestKey,
            requestHash,
        );
        if (existing) return comparisonReceipt(tx, existing);
        if (!admission) throw new CensorshipStoreError("STALE_INPUT");
        await lockTrackSources(
            tx,
            input.reference.kind === "library"
                ? [trackId, input.reference.trackId]
                : [trackId],
        );
        const track = await readEligibleTrack(tx, trackId);
        if (!track) throw new CensorshipStoreError("NOT_FOUND");
        const target = await tx.censorshipTarget.findUnique({
            where: { trackId },
        });
        const base =
            target?.resultRunId === input.baseRunId
                ? await tx.censorshipRun.findUnique({
                      where: { id: input.baseRunId },
                  })
                : null;
        if (
            base?.trackId !== trackId ||
            base.state !== "COMPLETED" ||
            !base.audioRevision
        )
            throw new CensorshipStoreError("STALE_INPUT");
        const subject = snapshotSubject(track);
        const original = censorshipSourceSnapshotSchema.safeParse(
            base.sourceSnapshot,
        );
        const observed = baseObservations.safeParse(base.observedInputs);
        const pins = censorshipComparePinsSchema.safeParse({
            subject: admission.subject.stamp,
            reference: admission.reference.stamp,
        });
        if (
            !original.success ||
            original.data.subject.trackId !== trackId ||
            (original.data.expectedAudioRevision !== null &&
                original.data.expectedAudioRevision !== base.audioRevision) ||
            !matchesAudio(original.data.subject, subject, base.audioRevision) ||
            !observed.success ||
            !pins.success ||
            !sameCensorshipInput(observed.data.subject, pins.data.subject) ||
            admission.subject.pathFingerprint !== digest(track.filePath)
        )
            throw new CensorshipStoreError("STALE_INPUT");
        let reference: NonNullable<CensorshipSourceSnapshot["reference"]>;
        if (input.reference.kind === "library") {
            if (input.reference.trackId === trackId)
                throw new CensorshipStoreError("UNSUPPORTED_INPUT");
            const otherTrack = await readEligibleTrack(
                tx,
                input.reference.trackId,
            );
            if (!otherTrack) throw new CensorshipStoreError("NOT_FOUND");
            if (
                admission.reference.pathFingerprint !==
                digest(otherTrack.filePath)
            )
                throw new CensorshipStoreError("STALE_INPUT");
            const otherSubject = snapshotSubject(otherTrack);
            if (otherSubject.audioRevision === base.audioRevision)
                throw new CensorshipStoreError("UNSUPPORTED_INPUT");
            reference = {
                kind: "library",
                trackId: otherTrack.id,
                subject: otherSubject,
            };
        } else {
            if (!(await isCurrentDraft(tx, trackId, input.reference.versionId)))
                throw new CensorshipStoreError("STALE_INPUT");
            reference = {
                kind: "draft",
                trackId,
                versionId: input.reference.versionId,
            };
        }
        const snapshot: CensorshipSourceSnapshot = {
            schemaVersion: 1,
            subject,
            expectedAudioRevision: base.audioRevision,
            comparePins: pins.data,
            reference,
        };
        const scan = await tx.censorshipScan.create({
            data: {
                actorUserId: actorId,
                requestKey,
                requestHash,
                scope: "COMPARE",
                mode: "FORCE",
                discoveryComplete: true,
            },
        });
        const runId = await enqueueRun(
            tx,
            snapshot,
            scan.mode,
            scan.actorUserId,
        );
        await tx.censorshipScanItem.create({
            data: { scanId: scan.id, trackId, runId },
        });
        return { runId };
    });
}
