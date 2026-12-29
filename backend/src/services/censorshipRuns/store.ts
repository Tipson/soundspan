import { createHash, randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
    Prisma,
    type CensorshipRun,
    type CensorshipScanMode,
} from "@prisma/client";
import { prisma } from "../../utils/db";
import {
    LOCAL_AUDIO_ANALYSIS_TRACK_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";
import {
    censorshipSourceSnapshotSchema,
    type CensorshipSourceSnapshot,
} from "./types";

export const activeRunStates = ["QUEUED", "RETRY_WAIT", "RUNNING"] as const;
export const activeScanStates = ["QUEUED", "RUNNING"] as const;
export const activeRunWhere: Prisma.CensorshipRunWhereInput = {
    state: { in: [...activeRunStates] },
};
export const activeScanWhere: Prisma.CensorshipScanWhereInput = {
    state: { in: [...activeScanStates] },
};
export const activeConsumerWhere: Prisma.CensorshipScanItemWhereInput = {
    scan: activeScanWhere,
};
export const eligibleTrackWhere = {
    ...LOCAL_AUDIO_ANALYSIS_TRACK_WHERE,
    ...TRACK_VISIBLE_WHERE,
} satisfies Prisma.TrackWhereInput;
/** Limits shared by administrative full discovery and automatic discovery. */
export const MAX_DISCOVERY_PAGE_SIZE = 100;
export const MAX_DISCOVERY_ACTIVE_RUNS = 500;

export const pipelineVersions = {
    pipelineVersion: "censorship-v1",
    rulesVersion: "rules-v1",
    dictionaryVersion: "dictionary-v1",
} as const;
const sha256Pattern = /^sha256:[a-f0-9]{64}$/;

/** Retry only rolled-back serialization/initial unique-key races, never a partial commit. */
export async function serializable<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await prisma.$transaction(operation, {
                isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
                timeout: 15_000,
            });
        } catch (error) {
            if (
                !(error instanceof Prisma.PrismaClientKnownRequestError) ||
                !["P2034", "P2002"].includes(error.code) ||
                attempt >= 5
            )
                throw error;
            await sleep(randomInt(5, 15) * (attempt + 1));
        }
    }
}

/** Sort object keys recursively so PostgreSQL's JSONB key ordering is irrelevant. */
function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (
        value !== null &&
        typeof value === "object" &&
        !(value instanceof Date)
    ) {
        return Object.fromEntries(
            Object.entries(value)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([key, child]) => [key, canonicalize(child)]),
        );
    }
    return value;
}

/** Domain hashes identify requests, snapshots and reference sets, not audio bytes. */
export function digest(value: unknown): string {
    return `sha256:${createHash("sha256")
        .update(JSON.stringify(canonicalize(value)))
        .digest("hex")}`;
}

export const eligibleTrackSelect = {
    id: true,
    title: true,
    displayTitle: true,
    duration: true,
    audioHash: true,
    audioHashedAt: true,
    fileModified: true,
    fileSize: true,
    filePath: true,
    isrc: true,
    recordingMbid: true,
    album: { select: { title: true, artist: { select: { name: true } } } },
} satisfies Prisma.TrackSelect;

export type EligibleTrack = Prisma.TrackGetPayload<{
    select: typeof eligibleTrackSelect;
}>;

export function snapshotSubject(
    track: EligibleTrack,
): CensorshipSourceSnapshot["subject"] {
    const audioRevision =
        track.audioHash &&
        sha256Pattern.test(track.audioHash) &&
        track.audioHashedAt &&
        track.audioHashedAt >= track.fileModified
            ? track.audioHash
            : null;
    return {
        trackId: track.id,
        title: track.displayTitle ?? track.title,
        artist: track.album.artist.name,
        album: track.album.title,
        durationMs: Math.max(0, track.duration * 1000),
        recordingMbid: track.recordingMbid,
        isrc: track.isrc,
        audioRevision,
        // A packet hash does not identify the physical file. Use the existing v1
        // fields so older hash-only snapshots get a new revision on recheck.
        fileModified: track.fileModified.toISOString(),
        fileSize: track.fileSize,
        pathFingerprint: digest(track.filePath),
    };
}

export function inputRevision(
    snapshot: CensorshipSourceSnapshot,
    versions:
        | typeof pipelineVersions
        | Pick<CensorshipRun, keyof typeof pipelineVersions> = pipelineVersions,
): string {
    const { comparePins, ...declaredInputs } = snapshot;
    return digest({
        pipelineVersion: versions.pipelineVersion,
        rulesVersion: versions.rulesVersion,
        dictionaryVersion: versions.dictionaryVersion,
        mode: snapshot.reference ? "compare" : "scan",
        // Autoscan can project a manual compare to the equivalent subject-only scan.
        snapshot: snapshot.reference
            ? { ...declaredInputs, comparePins }
            : declaredInputs,
    });
}

export async function readEligibleTrack(
    tx: Prisma.TransactionClient,
    trackId: string,
): Promise<EligibleTrack | null> {
    return tx.track.findFirst({
        where: { ...eligibleTrackWhere, id: trackId },
        select: eligibleTrackSelect,
    });
}

/** Hold declared source identity steady against concurrent scanner/metadata writers until commit. */
export async function lockTrackSources(
    tx: Prisma.TransactionClient,
    trackIds: readonly string[],
): Promise<void> {
    await tx.$queryRaw`SELECT t.id FROM "Track" t
        JOIN "Album" a ON a.id = t."albumId"
        JOIN "Artist" ar ON ar.id = a."artistId"
        WHERE t.id IN (${Prisma.join([...new Set(trackIds)])}) ORDER BY t.id FOR SHARE OF t, a, ar`;
}

/** Read exact catalog/draft identities again in the same transaction as the fenced write. */
export async function currentSnapshot(
    tx: Prisma.TransactionClient,
    run: CensorshipRun,
): Promise<CensorshipSourceSnapshot | null> {
    const parsed = censorshipSourceSnapshotSchema.safeParse(run.sourceSnapshot);
    if (!parsed.success) return null;
    const original = parsed.data;
    await lockTrackSources(
        tx,
        original.reference?.kind === "library"
            ? [run.trackId, original.reference.trackId]
            : [run.trackId],
    );
    const track = await readEligibleTrack(tx, run.trackId);
    if (!track) return null;
    const subject = snapshotSubject(track);
    let reference = original.reference;
    if (reference?.kind === "library") {
        const existing = await readEligibleTrack(tx, reference.trackId);
        if (!existing) return null;
        reference = { ...reference, subject: snapshotSubject(existing) };
    } else if (reference?.kind === "draft") {
        if (
            reference.trackId !== run.trackId ||
            !(await isCurrentDraft(tx, reference.trackId, reference.versionId))
        )
            return null;
    }
    return {
        ...original,
        subject,
        reference,
        expectedAudioRevision: reference
            ? original.expectedAudioRevision
            : subject.audioRevision,
    };
}

export async function isCurrentDraft(
    tx: Prisma.TransactionClient,
    trackId: string,
    versionId: string,
): Promise<boolean> {
    const [draft] = await tx.$queryRaw<
        Array<{ draftId: string | null }>
    >`SELECT "draftId" FROM "TrackAudioVersion"
        WHERE "source" = 'library' AND "trackId" = ${trackId} FOR SHARE`;
    return draft?.draftId === versionId;
}

export function defaultSnapshot(
    track: EligibleTrack,
): CensorshipSourceSnapshot {
    const subject = snapshotSubject(track);
    return {
        schemaVersion: 1,
        subject,
        expectedAudioRevision: subject.audioRevision,
        reference: null,
    };
}

export const clearLease = { leaseToken: null, leaseUntil: null } as const;

/** A generation is never reused for different inputs; even FORCE shares equivalent in-flight work. */
export async function enqueueRun(
    tx: Prisma.TransactionClient,
    snapshot: CensorshipSourceSnapshot,
    mode: CensorshipScanMode,
    actorUserId: string | null,
    now = new Date(),
): Promise<string> {
    const trackId = snapshot.subject.trackId;
    const revision = inputRevision(snapshot);
    const target = await tx.censorshipTarget.upsert({
        where: { trackId },
        create: { trackId },
        update: {},
    });
    const latest =
        target.latestRunId &&
        (await tx.censorshipRun.findUnique({
            where: { id: target.latestRunId },
        }));
    if (
        latest &&
        latest.inputRevision === revision &&
        (activeRunStates.some((state) => state === latest.state) ||
            (mode === "IF_CHANGED" && latest.state === "COMPLETED"))
    )
        return latest.id;

    const generation = target.generation + 1;
    const run = await tx.censorshipRun.create({
        data: {
            trackId,
            generation,
            inputRevision: revision,
            sourceSnapshot: snapshot,
            ...pipelineVersions,
            requestedById: actorUserId,
            availableAt: now,
        },
        select: { id: true },
    });
    await tx.censorshipTarget.update({
        where: { trackId },
        data: { generation, latestRunId: run.id },
    });
    if (latest) {
        await tx.censorshipRun.updateMany({
            where: { id: latest.id, ...activeRunWhere },
            data: {
                ...clearLease,
                state: "SUPERSEDED",
                finishedAt: now,
                lastErrorCode: "INPUT_CHANGED",
            },
        });
        // A FORCE rerun of unchanged input must not restart other scans' finished items.
        const prior = censorshipSourceSnapshotSchema.safeParse(
            latest.sourceSnapshot,
        );
        if (
            latest.inputRevision !== revision &&
            snapshot.reference === null &&
            prior.success &&
            prior.data.reference === null
        ) {
            await tx.censorshipScanItem.updateMany({
                where: { runId: latest.id, ...activeConsumerWhere },
                data: { runId: run.id },
            });
        }
    }
    return run.id;
}

/** Finalize only discovered scans that have no running or deliverable item. */
export async function settleScans(
    tx: Prisma.TransactionClient,
    now: Date,
    scanIds?: string[],
): Promise<void> {
    await tx.censorshipScan.updateMany({
        where: {
            ...(scanIds === undefined ? {} : { id: { in: scanIds } }),
            ...activeScanWhere,
            discoveryComplete: true,
            items: { none: { run: activeRunWhere } },
        },
        data: { state: "COMPLETED", finishedAt: now },
    });
}

export async function runScanIds(
    tx: Prisma.TransactionClient,
    runId: string,
): Promise<string[]> {
    const items = await tx.censorshipScanItem.findMany({
        where: { runId, ...activeConsumerWhere },
        select: { scanId: true },
    });
    return items.map(({ scanId }) => scanId);
}
