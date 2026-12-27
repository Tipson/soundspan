import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { getSystemSettings } from "../utils/systemSettings";
import {
    playlistImportService,
    type PlaylistImportPreparedData,
    type ResolvedTrack,
} from "./playlistImportService";
import { takePlaylistLock } from "./playlistMutationLock";
import { importJobStore, type StoredImportJob } from "./importJobStore";
import { trackMappingService } from "./trackMappingService";

const log = logger.child("ImportResyncService");

/** Bull queue job name that runs one owner-opted import resync. */
export const IMPORT_RESYNC_JOB_NAME = "generic-import-resync";

/** Import sources whose durable job keeps a refreshable provider URL. */
export const IMPORT_RESYNC_SUPPORTED_SOURCES = [
    "spotify",
    "yandex",
    "youtube",
    "deezer",
] as const;

/** Fallback interval when neither the job nor SystemSettings sets one. */
export const IMPORT_RESYNC_DEFAULT_INTERVAL_HOURS = 24;
/** Lower bound accepted for a per-job or global resync interval. */
export const IMPORT_RESYNC_MIN_INTERVAL_HOURS = 1;
/** Upper bound accepted for a per-job or global resync interval. */
export const IMPORT_RESYNC_MAX_INTERVAL_HOURS = 168;
/** Maximum source playlist positions inspected in one resync. */
export const IMPORT_RESYNC_MAX_SOURCE_TRACKS = 2_000;
/** Maximum new source positions appended in one resync run. */
export const IMPORT_RESYNC_MAX_NEW_TRACKS_PER_RUN = 100;
/** Maximum remembered source keys before the job stops refreshing. */
export const IMPORT_RESYNC_MAX_KNOWN_KEYS = 5_000;
/** Time a claimed resync may hold its lease before a retry can take it. */
export const IMPORT_RESYNC_LEASE_MS = 15 * 60_000;
/** Reservation window for a due job handed to the import queue. */
const RESYNC_RESERVATION_MS = 10 * 60_000;
/** Backoff for transient failures; permanent failures disable the job. */
const RESYNC_RETRY_BACKOFF_MS = 60 * 60_000;
/** Bounded number of jobs enqueued by one scheduler sweep. */
const RESYNC_SWEEP_BATCH_SIZE = 25;
const RESYNC_ADMIN_FAILURE_LIMIT = 20;
const SOURCE_KEY_MAX_LENGTH = 256;

/** Versioned baseline stored on the import job for idempotent append-only sync. */
export interface ImportResyncSnapshot {
    version: 1;
    knownSourceKeys: string[];
}

/** Result of one resync attempt executed against an owner import job. */
export type ImportResyncResult =
    | { outcome: "skipped"; reason: "not_eligible" | "lease_held" }
    | {
          outcome: "baseline";
          jobId: string;
          sourceKeys: number;
      }
    | {
          outcome: "noop";
          jobId: string;
          newSourceKeys: number;
          unresolved: number;
      }
    | {
          outcome: "updated";
          jobId: string;
          added: number;
          skippedDuplicates: number;
          unresolved: number;
      }
    | {
          outcome: "failed";
          jobId: string;
          code: string;
          permanent: boolean;
      };

/** Owner-facing settings result for one import job. */
export type SetImportResyncSettingsResult =
    | { outcome: "updated"; job: StoredImportJob }
    | { outcome: "not_found" | "forbidden" | "unsupported"; job: null };

/** Result of an owner-requested immediate resync enqueue. */
export type RequestImportResyncRunResult =
    | { outcome: "queued" }
    | { outcome: "not_found" | "forbidden"; job: null }
    | { outcome: "not_enabled" | "ineligible"; job: null };

type ImportResyncJobRecord = {
    id: string;
    userId: string;
    sourceType: string;
    sourceUrl: string;
    status: string;
    createdPlaylistId: string | null;
    resyncEnabled: boolean;
    resyncIntervalHours: number | null;
    resyncNextRunAt: Date | null;
    resyncLastAttemptAt: Date | null;
    resyncLastSuccessAt: Date | null;
    resyncLastError: string | null;
    resyncFailureCount: number;
    resyncLeaseUntil: Date | null;
    resyncSnapshot: Prisma.JsonValue | null;
};

/** Error whose bounded code is safe to persist in admin-visible job status. */
class ImportResyncError extends Error {
    constructor(
        readonly code: string,
        readonly permanent: boolean,
    ) {
        super(code);
        this.name = "ImportResyncError";
    }
}

function isSupportedSource(sourceType: string): boolean {
    return (IMPORT_RESYNC_SUPPORTED_SOURCES as readonly string[]).includes(
        sourceType,
    );
}

function clampIntervalHours(value: unknown): number {
    if (typeof value !== "number" || !Number.isInteger(value)) {
        return IMPORT_RESYNC_DEFAULT_INTERVAL_HOURS;
    }
    return Math.min(
        Math.max(value, IMPORT_RESYNC_MIN_INTERVAL_HOURS),
        IMPORT_RESYNC_MAX_INTERVAL_HOURS,
    );
}

function normalizeKeyText(value: string): string {
    return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Stable identity for one source playlist position across refresh runs.
 * Preference order is ISRC, native YouTube id, native provider id, then
 * normalized artist/title with duration. Long keys are hashed so persisted
 * baselines stay bounded.
 */
export function buildImportSourceTrackKey(track: {
    artist: string;
    title: string;
    duration?: number;
    isrc?: string;
    videoId?: string;
    tidalId?: number;
}): string {
    const artist = normalizeKeyText(track.artist);
    const title = normalizeKeyText(track.title);
    const isrc = (track.isrc ?? "")
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "");
    let key: string;
    if (isrc) {
        key = `isrc:${isrc}:${artist}|${title}`;
    } else if (track.videoId && track.videoId.trim()) {
        key = `yt:${track.videoId.trim()}`;
    } else if (
        track.tidalId !== undefined &&
        track.tidalId !== null &&
        Number.isFinite(track.tidalId)
    ) {
        key = `tidal:${track.tidalId}`;
    } else {
        const duration =
            track.duration !== undefined && Number.isFinite(track.duration)
                ? `:${Math.round(track.duration)}`
                : "";
        key = `meta:${artist}|${title}${duration}`;
    }
    if (key.length > SOURCE_KEY_MAX_LENGTH) {
        return `h:${createHash("sha256").update(key).digest("hex")}`;
    }
    return key;
}

function parseSnapshot(
    value: Prisma.JsonValue | null | undefined,
): ImportResyncSnapshot | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return null;
    }
    const record = value as Record<string, unknown>;
    if (record.version !== 1 || !Array.isArray(record.knownSourceKeys)) {
        return null;
    }
    const keys: string[] = [];
    for (const candidate of record.knownSourceKeys) {
        if (
            typeof candidate !== "string" ||
            candidate.length === 0 ||
            candidate.length > SOURCE_KEY_MAX_LENGTH
        ) {
            return null;
        }
        keys.push(candidate);
    }
    return { version: 1, knownSourceKeys: [...new Set(keys)] };
}

function snapshotJson(keys: string[]): Prisma.InputJsonValue {
    return { version: 1, knownSourceKeys: keys };
}

function isEligibleJob(
    job: Pick<
        ImportResyncJobRecord,
        "status" | "createdPlaylistId" | "sourceType"
    >,
): boolean {
    return (
        job.status === "completed" &&
        job.createdPlaylistId !== null &&
        isSupportedSource(job.sourceType)
    );
}

function nextRunFor(now: Date, intervalHours: number): Date {
    return new Date(now.getTime() + intervalHours * 3_600_000);
}

function safeErrorCode(error: unknown): {
    code: string;
    permanent: boolean;
} {
    if (error instanceof ImportResyncError) {
        return { code: error.code, permanent: error.permanent };
    }
    return { code: "resync_failed", permanent: false };
}

class ImportResyncService {
    /**
     * Enqueues bounded due jobs when the global auto-resync switch is on.
     * The reservation prevents another sweep from enqueueing the same job
     * before the worker takes its lease.
     */
    async sweepDueJobs(now = new Date()): Promise<{
        enabled: boolean;
        due: number;
        enqueued: number;
        enqueueFailed: number;
    }> {
        const settings = await getSystemSettings();
        if (!settings || settings.importResyncEnabled !== true) {
            return { enabled: false, due: 0, enqueued: 0, enqueueFailed: 0 };
        }
        // Load the queue lazily so route modules and tests that only validate
        // resync settings never pull worker environment configuration.
        const { genericImportQueue } = await import("../workers/queues");

        const dueWhere: Prisma.ImportJobWhereInput = {
            resyncEnabled: true,
            status: "completed",
            createdPlaylistId: { not: null },
            sourceType: { in: [...IMPORT_RESYNC_SUPPORTED_SOURCES] },
            OR: [{ resyncNextRunAt: null }, { resyncNextRunAt: { lte: now } }],
            AND: [
                {
                    OR: [
                        { resyncLeaseUntil: null },
                        { resyncLeaseUntil: { lt: now } },
                    ],
                },
            ],
        };
        const dueJobs = await prisma.importJob.findMany({
            where: dueWhere,
            orderBy: [{ resyncNextRunAt: "asc" }, { id: "asc" }],
            take: RESYNC_SWEEP_BATCH_SIZE,
            select: { id: true },
        });

        let enqueued = 0;
        let enqueueFailed = 0;
        for (const dueJob of dueJobs) {
            const reservation = new Date(now.getTime() + RESYNC_RESERVATION_MS);
            let reserved = false;
            try {
                const claim = await prisma.importJob.updateMany({
                    where: { id: dueJob.id, ...dueWhere },
                    data: { resyncNextRunAt: reservation },
                });
                if (claim.count === 0) continue;
                reserved = true;
                await genericImportQueue.add(
                    IMPORT_RESYNC_JOB_NAME,
                    { jobId: dueJob.id },
                    {
                        attempts: 1,
                        removeOnComplete: true,
                        removeOnFail: 50,
                    },
                );
                enqueued += 1;
            } catch (error) {
                enqueueFailed += 1;
                if (reserved) {
                    await prisma.importJob
                        .updateMany({
                            where: {
                                id: dueJob.id,
                                resyncNextRunAt: reservation,
                            },
                            data: { resyncNextRunAt: now },
                        })
                        .catch((revertError: unknown) => {
                            log.warn(
                                "Import resync reservation revert failed",
                                {
                                    jobId: dueJob.id,
                                    error: revertError,
                                },
                            );
                        });
                }
                log.warn("Import resync enqueue failed", {
                    jobId: dueJob.id,
                    error,
                });
            }
        }

        if (enqueued > 0 || enqueueFailed > 0) {
            log.info("Import resync sweep enqueued due jobs", {
                due: dueJobs.length,
                enqueued,
                enqueueFailed,
            });
        }
        return {
            enabled: true,
            due: dueJobs.length,
            enqueued,
            enqueueFailed,
        };
    }

    /**
     * Runs one append-only refresh for a persisted import job.
     * The first successful run records a baseline and never edits the playlist.
     */
    async resyncJob(jobId: string): Promise<ImportResyncResult> {
        const now = new Date();
        const leaseUntil = new Date(now.getTime() + IMPORT_RESYNC_LEASE_MS);
        const claim = await prisma.importJob.updateMany({
            where: {
                id: jobId,
                resyncEnabled: true,
                status: "completed",
                createdPlaylistId: { not: null },
                sourceType: { in: [...IMPORT_RESYNC_SUPPORTED_SOURCES] },
                OR: [
                    { resyncLeaseUntil: null },
                    { resyncLeaseUntil: { lt: now } },
                ],
            },
            data: { resyncLeaseUntil: leaseUntil, resyncLastAttemptAt: now },
        });
        if (claim.count === 0) {
            return { outcome: "skipped", reason: "not_eligible" };
        }

        const job = (await prisma.importJob.findUnique({
            where: { id: jobId },
        })) as ImportResyncJobRecord | null;
        if (!job || !job.createdPlaylistId) {
            await this.recordFailure(
                jobId,
                leaseUntil,
                new ImportResyncError("job_missing", true),
            );
            return {
                outcome: "failed",
                jobId,
                code: "job_missing",
                permanent: true,
            };
        }

        try {
            return await this.performResync(job, leaseUntil, now);
        } catch (error) {
            const { code, permanent } = safeErrorCode(error);
            log.warn("Import resync failed", {
                jobId,
                sourceType: job.sourceType,
                code,
                permanent,
                error,
            });
            await this.recordFailure(jobId, leaseUntil, error);
            return { outcome: "failed", jobId, code, permanent };
        }
    }

    private async performResync(
        job: ImportResyncJobRecord,
        leaseUntil: Date,
        now: Date,
    ): Promise<ImportResyncResult> {
        const playlistId = job.createdPlaylistId;
        if (!playlistId) {
            throw new ImportResyncError("playlist_missing", true);
        }
        const playlist = await prisma.playlist.findFirst({
            where: { id: playlistId, userId: job.userId },
            select: { id: true },
        });
        if (!playlist) {
            throw new ImportResyncError("playlist_missing", true);
        }

        const settings = await getSystemSettings();
        const intervalHours = clampIntervalHours(
            job.resyncIntervalHours ??
                settings?.importResyncIntervalHours ??
                IMPORT_RESYNC_DEFAULT_INTERVAL_HOURS,
        );
        const nextRunAt = nextRunFor(now, intervalHours);

        const source = await playlistImportService.prepareImport(
            job.userId,
            job.sourceUrl,
        );
        if (source.resolved.length > IMPORT_RESYNC_MAX_SOURCE_TRACKS) {
            throw new ImportResyncError("source_too_large", true);
        }

        const sourceByKey = new Map<string, ResolvedTrack>();
        const currentKeys: string[] = [];
        for (const track of source.resolved) {
            const key = buildImportSourceTrackKey(track);
            if (sourceByKey.has(key)) continue;
            sourceByKey.set(key, track);
            currentKeys.push(key);
        }
        if (currentKeys.length > IMPORT_RESYNC_MAX_SOURCE_TRACKS) {
            throw new ImportResyncError("source_too_large", true);
        }

        const previous = parseSnapshot(job.resyncSnapshot);
        if (!previous) {
            await this.persistSuccess({
                jobId: job.id,
                leaseUntil,
                snapshotKeys: currentKeys,
                now,
                nextRunAt,
            });
            log.info("Import resync baseline recorded", {
                jobId: job.id,
                sourceKeys: currentKeys.length,
            });
            return {
                outcome: "baseline",
                jobId: job.id,
                sourceKeys: currentKeys.length,
            };
        }

        const known = new Set(previous.knownSourceKeys);
        const newKeys = currentKeys.filter((key) => !known.has(key));
        if (newKeys.length === 0) {
            await this.persistSuccess({
                jobId: job.id,
                leaseUntil,
                snapshotKeys: [...known],
                now,
                nextRunAt,
            });
            return {
                outcome: "noop",
                jobId: job.id,
                newSourceKeys: 0,
                unresolved: 0,
            };
        }

        const batchKeys = newKeys.slice(
            0,
            IMPORT_RESYNC_MAX_NEW_TRACKS_PER_RUN,
        );
        const snapshotKeys = [...known, ...batchKeys];
        if (snapshotKeys.length > IMPORT_RESYNC_MAX_KNOWN_KEYS) {
            throw new ImportResyncError("resync_history_limit", true);
        }

        const batchTracks = batchKeys.map((key) => sourceByKey.get(key)!);
        const subset: PlaylistImportPreparedData = {
            playlistName: source.playlistName,
            resolved: batchTracks.map((track, index) => ({
                ...track,
                index,
            })),
            summary: {
                total: batchTracks.length,
                local: 0,
                youtube: 0,
                tidal: 0,
                unresolved: batchTracks.length,
            },
        };
        const resolved = await playlistImportService.resolvePreparedImport(
            job.userId,
            subset,
        );
        const importable = resolved.resolved.filter(
            (track) =>
                (track.source === "local" && Boolean(track.trackId)) ||
                (track.source === "youtube" && Boolean(track.trackYtMusicId)),
        );
        const unresolved = resolved.resolved.length - importable.length;

        const applied = await this.appendAndPersist({
            job,
            playlistId,
            importable,
            snapshotKeys,
            leaseUntil,
            now,
            nextRunAt,
        });
        await this.persistMappings(importable, job.id);

        log.info("Import resync completed", {
            jobId: job.id,
            sourceType: job.sourceType,
            added: applied.added,
            skippedDuplicates: applied.skippedDuplicates,
            unresolved,
            attemptedNewKeys: batchKeys.length,
            remainingNewKeys: newKeys.length - batchKeys.length,
        });
        if (
            applied.added === 0 &&
            unresolved === 0 &&
            applied.skippedDuplicates === 0
        ) {
            return {
                outcome: "noop",
                jobId: job.id,
                newSourceKeys: newKeys.length,
                unresolved,
            };
        }
        return {
            outcome: "updated",
            jobId: job.id,
            added: applied.added,
            skippedDuplicates: applied.skippedDuplicates,
            unresolved,
        };
    }

    private async appendAndPersist(input: {
        job: ImportResyncJobRecord;
        playlistId: string;
        importable: ResolvedTrack[];
        snapshotKeys: string[];
        leaseUntil: Date;
        now: Date;
        nextRunAt: Date;
    }): Promise<{ added: number; skippedDuplicates: number }> {
        const {
            job,
            playlistId,
            importable,
            snapshotKeys,
            leaseUntil,
            now,
            nextRunAt,
        } = input;
        return prisma.$transaction(async (tx) => {
            const lock = await takePlaylistLock(tx, playlistId, job.userId);
            if (!lock) {
                throw new ImportResyncError("playlist_missing", true);
            }
            const existing = await tx.playlistItem.findMany({
                where: { playlistId },
                select: { trackId: true, trackYtMusicId: true },
            });
            const localIds = new Set(
                existing
                    .map((item) => item.trackId)
                    .filter((id): id is string => Boolean(id)),
            );
            const ytMusicIds = new Set(
                existing
                    .map((item) => item.trackYtMusicId)
                    .filter((id): id is string => Boolean(id)),
            );
            const maximum = await tx.playlistItem.aggregate({
                where: { playlistId },
                _max: { sort: true },
            });
            let sort = (maximum._max.sort ?? 0) + 1;
            let added = 0;
            let skippedDuplicates = 0;
            for (const track of importable) {
                if (
                    (track.trackId && localIds.has(track.trackId)) ||
                    (track.trackYtMusicId &&
                        ytMusicIds.has(track.trackYtMusicId))
                ) {
                    skippedDuplicates += 1;
                    continue;
                }
                await tx.playlistItem.create({
                    data: {
                        playlistId,
                        trackId: track.trackId ?? null,
                        trackYtMusicId: track.trackYtMusicId ?? null,
                        sort,
                    },
                });
                sort += 1;
                added += 1;
                if (track.trackId) localIds.add(track.trackId);
                if (track.trackYtMusicId) ytMusicIds.add(track.trackYtMusicId);
            }
            if (added > 0) {
                await tx.playlist.update({
                    where: { id: playlistId },
                    data: { updatedAt: now },
                });
            }
            const persisted = await tx.importJob.updateMany({
                where: { id: job.id, resyncLeaseUntil: leaseUntil },
                data: {
                    resyncSnapshot: snapshotJson(snapshotKeys),
                    resyncLastError: null,
                    resyncLastSuccessAt: now,
                    resyncFailureCount: 0,
                    resyncNextRunAt: nextRunAt,
                    resyncLeaseUntil: null,
                },
            });
            if (persisted.count !== 1) {
                // The lease moved to another run; discard this append.
                throw new ImportResyncError("lease_lost", false);
            }
            return { added, skippedDuplicates };
        });
    }

    private async persistSuccess(input: {
        jobId: string;
        leaseUntil: Date;
        snapshotKeys: string[];
        now: Date;
        nextRunAt: Date;
    }): Promise<void> {
        const persisted = await prisma.importJob.updateMany({
            where: { id: input.jobId, resyncLeaseUntil: input.leaseUntil },
            data: {
                resyncSnapshot: snapshotJson(input.snapshotKeys),
                resyncLastError: null,
                resyncLastSuccessAt: input.now,
                resyncFailureCount: 0,
                resyncNextRunAt: input.nextRunAt,
                resyncLeaseUntil: null,
            },
        });
        if (persisted.count !== 1) {
            throw new ImportResyncError("lease_lost", false);
        }
    }

    private async recordFailure(
        jobId: string,
        leaseUntil: Date,
        error: unknown,
    ): Promise<void> {
        const { code, permanent } = safeErrorCode(error);
        const now = new Date();
        await prisma.importJob.updateMany({
            where: { id: jobId, resyncLeaseUntil: leaseUntil },
            data: {
                resyncLastError: code,
                resyncLastAttemptAt: now,
                resyncFailureCount: { increment: 1 },
                resyncLeaseUntil: null,
                resyncNextRunAt: permanent
                    ? null
                    : new Date(now.getTime() + RESYNC_RETRY_BACKOFF_MS),
                ...(permanent ? { resyncEnabled: false } : {}),
            },
        });
    }

    private async persistMappings(
        tracks: ResolvedTrack[],
        jobId: string,
    ): Promise<void> {
        for (const track of tracks) {
            try {
                await trackMappingService.createMapping({
                    trackId: track.trackId,
                    trackYtMusicId: track.trackYtMusicId,
                    confidence: track.confidence / 100,
                    source: "import-match",
                });
            } catch (error) {
                log.warn("Import resync mapping creation failed", {
                    jobId,
                    error,
                });
            }
        }
    }

    /**
     * Sets owner opt-in and optional interval for one completed URL import.
     */
    async setResyncSettings(
        userId: string,
        jobId: string,
        input: { enabled: boolean; intervalHours?: number },
    ): Promise<SetImportResyncSettingsResult> {
        const existing = (await prisma.importJob.findUnique({
            where: { id: jobId },
        })) as ImportResyncJobRecord | null;
        if (!existing) return { outcome: "not_found", job: null };
        if (existing.userId !== userId) {
            return { outcome: "forbidden", job: null };
        }
        if (input.enabled) {
            if (!isEligibleJob(existing)) {
                return { outcome: "unsupported", job: null };
            }
            const playlist = await prisma.playlist.findFirst({
                where: {
                    id: existing.createdPlaylistId!,
                    userId: existing.userId,
                },
                select: { id: true },
            });
            if (!playlist) return { outcome: "unsupported", job: null };
        }
        await prisma.importJob.update({
            where: { id: jobId },
            data: {
                resyncEnabled: input.enabled,
                ...(input.intervalHours !== undefined
                    ? { resyncIntervalHours: input.intervalHours }
                    : {}),
                resyncNextRunAt: input.enabled ? new Date() : null,
                ...(input.enabled
                    ? { resyncLastError: null, resyncFailureCount: 0 }
                    : {}),
            },
        });
        const job = await importJobStore.getJob(jobId);
        if (!job) return { outcome: "not_found", job: null };
        return { outcome: "updated", job };
    }

    /**
     * Enqueues an immediate resync for an opted-in owned import job.
     */
    async requestManualRun(
        userId: string,
        jobId: string,
    ): Promise<RequestImportResyncRunResult> {
        const existing = (await prisma.importJob.findUnique({
            where: { id: jobId },
        })) as ImportResyncJobRecord | null;
        if (!existing) {
            return { outcome: "not_found", job: null };
        }
        if (existing.userId !== userId) {
            return { outcome: "forbidden", job: null };
        }
        if (!existing.resyncEnabled) {
            return { outcome: "not_enabled", job: null };
        }
        if (!isEligibleJob(existing)) {
            return { outcome: "ineligible", job: null };
        }
        const { genericImportQueue } = await import("../workers/queues");
        await genericImportQueue.add(IMPORT_RESYNC_JOB_NAME, { jobId });
        return { outcome: "queued" };
    }

    /**
     * Bounded admin status for the resync feature and recent safe failures.
     */
    async getAdminStatus(): Promise<{
        enabled: boolean;
        intervalHours: number;
        supportedSources: string[];
        enabledJobs: number;
        dueJobs: number;
        lastSuccessAt: Date | null;
        recentFailures: Array<{
            jobId: string;
            sourceType: string;
            error: string;
            failureCount: number;
            resyncEnabled: boolean;
            lastAttemptAt: Date | null;
            lastSuccessAt: Date | null;
        }>;
    }> {
        const settings = await getSystemSettings();
        const now = new Date();
        const eligibleWhere: Prisma.ImportJobWhereInput = {
            resyncEnabled: true,
            status: "completed",
            createdPlaylistId: { not: null },
            sourceType: { in: [...IMPORT_RESYNC_SUPPORTED_SOURCES] },
        };
        const [enabledJobs, dueJobs, lastSuccess, recentFailures] =
            await Promise.all([
                prisma.importJob.count({ where: eligibleWhere }),
                prisma.importJob.count({
                    where: {
                        ...eligibleWhere,
                        OR: [
                            { resyncNextRunAt: null },
                            { resyncNextRunAt: { lte: now } },
                        ],
                        AND: [
                            {
                                OR: [
                                    { resyncLeaseUntil: null },
                                    { resyncLeaseUntil: { lt: now } },
                                ],
                            },
                        ],
                    },
                }),
                prisma.importJob.findFirst({
                    where: { resyncLastSuccessAt: { not: null } },
                    orderBy: { resyncLastSuccessAt: "desc" },
                    select: { resyncLastSuccessAt: true },
                }),
                prisma.importJob.findMany({
                    where: { resyncLastError: { not: null } },
                    orderBy: { resyncLastAttemptAt: "desc" },
                    take: RESYNC_ADMIN_FAILURE_LIMIT,
                    select: {
                        id: true,
                        sourceType: true,
                        resyncLastError: true,
                        resyncFailureCount: true,
                        resyncEnabled: true,
                        resyncLastAttemptAt: true,
                        resyncLastSuccessAt: true,
                    },
                }),
            ]);
        return {
            enabled: settings?.importResyncEnabled === true,
            intervalHours: clampIntervalHours(
                settings?.importResyncIntervalHours ??
                    IMPORT_RESYNC_DEFAULT_INTERVAL_HOURS,
            ),
            supportedSources: [...IMPORT_RESYNC_SUPPORTED_SOURCES],
            enabledJobs,
            dueJobs,
            lastSuccessAt: lastSuccess?.resyncLastSuccessAt ?? null,
            recentFailures: recentFailures.flatMap((row) =>
                typeof row.resyncLastError === "string"
                    ? [
                          {
                              jobId: row.id,
                              sourceType: row.sourceType,
                              error: row.resyncLastError,
                              failureCount: row.resyncFailureCount,
                              resyncEnabled: row.resyncEnabled,
                              lastAttemptAt: row.resyncLastAttemptAt,
                              lastSuccessAt: row.resyncLastSuccessAt,
                          },
                      ]
                    : [],
            ),
        };
    }
}

/** Shared import resync service. */
export const importResyncService = new ImportResyncService();
