import type { Job } from "bull";
import { z } from "zod";
import { genericImportJobRunner } from "../../services/genericImportJobRunner";

const RUN_JOB_NAME = "generic-import-run";
const RECOVERY_JOB_NAME = "generic-import-recover";
const RESYNC_JOB_NAME = "generic-import-resync";
const runPayloadSchema = z
    .object({
        jobId: z.string().trim().min(1).max(128),
        draftFence: z
            .object({
                version: z.literal(1),
                revision: z.number().int().min(1).max(2_147_483_646),
                attempt: z.number().int().min(1).max(2_147_483_646),
            })
            .strict()
            .optional(),
    })
    .strict();
const recoveryPayloadSchema = z
    .object({
        trigger: z.enum(["startup", "repeat"]),
    })
    .strict();
const resyncPayloadSchema = z
    .object({
        jobId: z.string().trim().min(1).max(128),
    })
    .strict();

/** Maximum number of generic imports claimed concurrently by one worker. */
export const GENERIC_IMPORT_WORKER_CONCURRENCY = 2;

function isFinalAttempt(job: Job<unknown>): boolean {
    const configuredAttempts = Math.max(1, job.opts.attempts ?? 1);
    return job.attemptsMade + 1 >= configuredAttempts;
}

async function processRunJob(job: Job<unknown>): Promise<void> {
    const parsed = runPayloadSchema.safeParse(job.data);
    if (!parsed.success) {
        throw new Error("Invalid generic import queue payload");
    }
    await genericImportJobRunner.runJob(parsed.data.jobId, {
        retryFailures: true,
        finalAttempt: isFinalAttempt(job),
        ...(parsed.data.draftFence
            ? { draftFence: parsed.data.draftFence }
            : {}),
    });
}

async function processRecoveryJob(job: Job<unknown>): Promise<void> {
    const parsed = recoveryPayloadSchema.safeParse(job.data);
    if (!parsed.success) {
        throw new Error("Invalid generic import recovery payload");
    }
    await genericImportJobRunner.recoverActiveJobs();
}

async function processResyncJob(job: Job<unknown>): Promise<void> {
    const parsed = resyncPayloadSchema.safeParse(job.data);
    if (!parsed.success) {
        throw new Error("Invalid generic import resync payload");
    }
    const { importResyncService } =
        await import("../../services/importResyncService");
    await importResyncService.resyncJob(parsed.data.jobId);
}

/**
 * Validates and executes one generic-import queue operation.
 */
export async function processGenericImport(job: Job<unknown>): Promise<void> {
    await job.progress(0);
    if (job.name === RUN_JOB_NAME) {
        await processRunJob(job);
    } else if (job.name === RECOVERY_JOB_NAME) {
        await processRecoveryJob(job);
    } else if (job.name === RESYNC_JOB_NAME) {
        await processResyncJob(job);
    } else {
        throw new Error(`Unsupported generic import queue job "${job.name}"`);
    }
    await job.progress(100);
}

/**
 * Finalizes persisted state after Bull exhausts retry and stalled-job recovery.
 */
export async function finalizeGenericImportQueueFailure(
    job: Job<unknown>,
    error: unknown,
): Promise<void> {
    if (job.name !== RUN_JOB_NAME) {
        return;
    }
    const parsed = runPayloadSchema.safeParse(job.data);
    if (!parsed.success || (await job.getState()) !== "failed") {
        return;
    }
    if (parsed.data.draftFence)
        await genericImportJobRunner.finalizeQueueFailure(
            parsed.data.jobId,
            error,
            parsed.data.draftFence,
        );
    else
        await genericImportJobRunner.finalizeQueueFailure(
            parsed.data.jobId,
            error,
        );
}
