import { z } from "zod";
import { config } from "../config";
import { logger } from "../utils/logger";
import {
    CensorshipAnalyzerClient,
    CensorshipAnalyzerError,
} from "../services/censorshipAnalyzerClient";
import { CensorshipLocalInputError } from "../services/censorshipLocalInput";
import { CensorshipStageError } from "../services/censorshipOperations";
import {
    claimCensorshipRun,
    failCensorshipRun,
    findDispatchable,
    finishCensorshipRun,
    planCensorshipAutoscanTick,
    planCensorshipScanPage,
    renewCensorshipRun,
    type CensorshipDelivery,
    type CensorshipLease,
    type CensorshipRunFailure,
} from "../services/censorshipRuns";
import {
    registerQueueProcessorEvents,
    type QueueProcessorEventHandlers,
} from "./queueEvents";
import { censorshipQueue } from "./queues";
import { dispatchCensorshipBatch } from "./censorshipDispatch";
import { computeCensorshipRun } from "./censorshipPipeline";

const log = logger.child("CensorshipWorker");
const deliverySchema = z.strictObject({
    runId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    generation: z.number().int().positive(),
    stage: z.enum(["PREPARE", "QUICK", "ASR", "COMPARE", "FINALIZE"]),
    deliverySeq: z.number().int().nonnegative(),
});

let controller: AbortController | undefined;
let dispatchTimer: ReturnType<typeof setInterval> | undefined;
let dispatchPending: Promise<void> | undefined;

const retryableComputeCodes = new Set([
    "DECODE_TIMEOUT",
    "ASR_TIMEOUT",
    "COMPARE_TIMEOUT",
    "COMPUTE_ERROR",
    "MODEL_ERROR",
]);

function failure(error: unknown): CensorshipRunFailure {
    if (
        error instanceof CensorshipStageError ||
        error instanceof CensorshipLocalInputError
    ) {
        return {
            code: error.code === "STALE_INPUT" ? "INPUT_CHANGED" : error.code,
            retryable: retryableComputeCodes.has(error.code),
        };
    }
    if (error instanceof CensorshipAnalyzerError) {
        return {
            code: error.code,
            retryable: error.code === "ANALYZER_UNAVAILABLE",
            retryAfterSeconds: Math.ceil(error.retryAfterMs / 1000),
        };
    }
    return { code: "ANALYSIS_FAILED", retryable: true };
}

async function processDelivery(
    client: CensorshipAnalyzerClient,
    raw: unknown,
    shutdown: AbortSignal,
) {
    const data = deliverySchema.safeParse(raw);
    if (!data.success || shutdown.aborted) return "REJECTED";
    const run = await claimCensorshipRun(data.data);
    if (!run) return "LOST_LEASE";
    const lease: CensorshipLease = {
        runId: run.id,
        generation: run.generation,
        inputRevision: run.inputRevision,
        leaseToken: run.leaseToken,
    };
    const leaseController = new AbortController();
    const signal = AbortSignal.any([shutdown, leaseController.signal]);
    let activeRenew: Promise<void> | undefined;
    const heartbeat = setInterval(() => {
        if (signal.aborted || activeRenew) return;
        activeRenew = renewCensorshipRun(lease)
            .then((stillOwner) => {
                if (!stillOwner) leaseController.abort();
            })
            .catch(() => leaseController.abort())
            .finally(() => {
                activeRenew = undefined;
            });
    }, 30_000);
    heartbeat.unref();
    try {
        const result = await computeCensorshipRun(run, lease, client, signal);
        signal.throwIfAborted();
        return await finishCensorshipRun(lease, result);
    } catch (error) {
        if (
            leaseController.signal.aborted ||
            (error instanceof CensorshipStageError &&
                error.code === "LEASE_LOST")
        )
            return "LOST_LEASE";
        const reason = shutdown.aborted
            ? { code: "WORKER_STOPPED", retryable: true }
            : failure(error);
        const outcome = await failCensorshipRun(lease, reason);
        log.warn("Analysis attempt ended without a result", {
            code: reason.code,
            outcome,
        });
        return outcome;
    } finally {
        clearInterval(heartbeat);
        await activeRenew;
    }
}

/** Start the optional SQL recovery dispatcher and the isolated analysis consumer. */
export function startCensorshipWorker(
    record?: QueueProcessorEventHandlers<CensorshipDelivery>["record"],
): void {
    if (
        controller ||
        !censorshipQueue ||
        !config.censorship?.enabled ||
        !config.censorship.analyzerUrl
    )
        return;
    const queue = censorshipQueue;
    const client = new CensorshipAnalyzerClient(
        config.censorship.analyzerUrl,
        config.internalApiSecret,
    );
    const local = new AbortController();
    controller = local;
    registerQueueProcessorEvents(queue, "censorship", { record });
    void queue
        .process("analyze", config.censorship.workerConcurrency, (job) =>
            processDelivery(client, job.data, local.signal),
        )
        .catch(() =>
            log.error("Unable to start the censorship queue consumer"),
        );
    const tick = () => {
        if (local.signal.aborted || dispatchPending) return;
        dispatchPending = dispatchCensorshipBatch({
            plan: planCensorshipScanPage,
            planAutoscan: config.censorship.autoscanEnabled
                ? () =>
                      local.signal.aborted
                          ? Promise.resolve()
                          : planCensorshipAutoscanTick()
                : undefined,
            reserve: (limit) =>
                local.signal.aborted || queue.client.status !== "ready"
                    ? Promise.resolve([])
                    : findDispatchable(limit),
            publish: (data, jobId) => {
                if (local.signal.aborted || queue.client.status !== "ready")
                    return Promise.reject(new Error("Broker not ready"));
                return queue.add("analyze", data, { jobId });
            },
            report: (code) =>
                log.warn("Censorship dispatch deferred", { code }),
        })
            .then(
                () => undefined,
                () => log.warn("Censorship SQL dispatcher unavailable"),
            )
            .finally(() => {
                dispatchPending = undefined;
            });
    };
    dispatchTimer = setInterval(tick, 5_000);
    dispatchTimer.unref();
    tick();
}

/** Stop the dispatcher before closing Redis; unfinished SQL leases can be recovered. */
export async function stopCensorshipWorker(): Promise<void> {
    if (dispatchTimer) clearInterval(dispatchTimer);
    dispatchTimer = undefined;
    controller?.abort();
    controller = undefined;
    await censorshipQueue?.close();
    await dispatchPending;
    censorshipQueue?.removeAllListeners();
}
