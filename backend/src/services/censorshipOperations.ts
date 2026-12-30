import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type {
    AdminCensorshipPreview,
    VerifiedLocalSource,
    VerifiedPreview,
} from "./censorshipAdmin/contracts";
import { CensorshipAdminError } from "./censorshipAdmin/errors";
import {
    CensorshipAnalyzerClient,
    CensorshipAnalyzerError,
    censorshipAnalyzerJobId,
    type AnalyzerJobInput,
    type AnalyzerResult,
    type AnalyzerStage,
} from "./censorshipAnalyzerClient";
import {
    inspectCensorshipInput,
    sameCensorshipInput,
} from "./censorshipLocalInput";

const stageTimeout: Record<AnalyzerStage, number> = {
    prepare: 100_000,
    quick: 120_000,
    asr: 930_000,
    compare: 180_000,
    preview: 20_000,
};
const staleJobCodes = new Set([
    "AUDIO_REVISION_CHANGED",
    "REVISION_MISMATCH",
    "STALE_INPUT",
    "INPUT_CHANGED",
]);

type JobTransport = Pick<
    CensorshipAnalyzerClient,
    "submit" | "state" | "cancel"
>;

/** A terminal code from a verified analyzer job, not its raw diagnostic output. */
export class CensorshipStageError extends Error {
    constructor(readonly code: string) {
        super(code);
    }
}

/** Submit, wait and release a single stage within both its runtime deadline and the caller's lease. */
export async function runCensorshipAnalyzerStage<S extends AnalyzerStage>(
    client: JobTransport,
    job: AnalyzerJobInput & { stage: S },
    options: { signal?: AbortSignal; timeoutMs?: number; pollMs?: number } = {},
): Promise<Extract<AnalyzerResult, { stage: S }>> {
    const deadline = AbortSignal.timeout(
        options.timeoutMs ?? stageTimeout[job.stage],
    );
    const signal = options.signal
        ? AbortSignal.any([options.signal, deadline])
        : deadline;
    const expectedId = censorshipAnalyzerJobId(
        job.runId,
        job.stage,
        job.leaseToken,
    );
    let active = false;
    try {
        signal.throwIfAborted();
        const jobId = await client.submit(job, signal);
        if (jobId !== expectedId)
            throw new CensorshipAnalyzerError("ANALYZER_PROTOCOL");
        active = true;
        for (;;) {
            signal.throwIfAborted();
            const state = await client.state(jobId, signal);
            if (!state)
                throw new CensorshipAnalyzerError("ANALYZER_UNAVAILABLE");
            if (state.state === "error") {
                active = false;
                throw new CensorshipStageError(
                    state.errorCode ?? "ANALYZER_JOB_FAILED",
                );
            }
            if (state.state === "done") {
                active = false;
                if (!state.result || state.result.stage !== job.stage)
                    throw new CensorshipAnalyzerError("ANALYZER_PROTOCOL");
                signal.throwIfAborted();
                return state.result as Extract<AnalyzerResult, { stage: S }>;
            }
            await sleep(options.pollMs ?? 250, undefined, { signal });
        }
    } catch (error) {
        if (signal.aborted)
            throw new CensorshipAnalyzerError("ANALYZER_UNAVAILABLE");
        throw error;
    } finally {
        if (active) {
            await client
                .cancel(expectedId, AbortSignal.timeout(1_000))
                .catch(() => undefined);
        }
    }
}

function submissionForPreview(
    input: VerifiedPreview,
): AnalyzerJobInput & { stage: "preview" } {
    if (input.endMs <= input.startMs || input.endMs - input.startMs > 30_000)
        throw new CensorshipAdminError("UNSUPPORTED_INPUT");
    const leaseToken = createHash("sha256")
        .update(
            JSON.stringify([
                "preview-v1",
                input.eventId,
                input.side,
                input.targetAudioRevision,
                input.referenceSetHash,
                input.source.root,
                input.source.relativePath,
                input.source.audioRevision,
                input.source.observedInput,
                input.startMs,
                input.endMs,
            ]),
        )
        .digest("hex");
    return {
        runId: input.runId,
        stage: "preview",
        algorithmVersion: "rules-v1",
        leaseToken,
        subject: {
            root: input.source.root,
            relativePath: input.source.relativePath,
            audioRevision: input.source.audioRevision,
        },
        references: [],
        settings: { startMs: input.startMs, endMs: input.endMs },
    };
}

/** Bridge the authorized exact event snapshot to the analyzer's bounded, stateless preview queue. */
export function createCensorshipPreview(
    client: Pick<CensorshipAnalyzerClient, "submit" | "state" | "media">,
    roots: { library: string; track_audio: string },
): AdminCensorshipPreview {
    async function verify(input: VerifiedLocalSource) {
        try {
            return sameCensorshipInput(
                input.observedInput,
                await inspectCensorshipInput(
                    roots[input.root],
                    input.relativePath,
                ),
            );
        } catch {
            return false;
        }
    }
    async function verified<T>(
        entry: VerifiedPreview,
        action: () => Promise<T>,
    ): Promise<T> {
        const check = () =>
            Promise.all([verify(entry.source), verify(entry.targetSource)]);
        if (!(await check()).every(Boolean))
            throw new CensorshipAdminError("STALE_INPUT");
        let value: T;
        try {
            value = await action();
        } catch (error) {
            if (error instanceof CensorshipAnalyzerError) {
                if (error.code === "ANALYZER_STALE")
                    throw new CensorshipAdminError("STALE_INPUT");
                if (error.retryAfterMs > 0)
                    throw new CensorshipAdminError(
                        "RATE_LIMITED",
                        error.retryAfterMs / 1000,
                    );
                throw new CensorshipAdminError("ANALYZER_UNAVAILABLE");
            }
            throw error;
        }
        if (!(await check()).every(Boolean))
            throw new CensorshipAdminError("STALE_INPUT");
        return value;
    }

    function inspectJob(
        id: string,
        state: Awaited<ReturnType<CensorshipAnalyzerClient["state"]>>,
    ) {
        if (state?.state === "done") {
            if (
                state.result?.stage !== "preview" ||
                state.result.mediaKey !== id
            ) {
                throw new CensorshipAdminError("ANALYZER_UNAVAILABLE");
            }
            return true;
        }
        if (state?.state === "error") {
            if (state.errorCode && staleJobCodes.has(state.errorCode))
                throw new CensorshipAdminError("STALE_INPUT");
            throw new CensorshipAdminError("ANALYZER_UNAVAILABLE");
        }
        return false;
    }

    return {
        get: (entry) =>
            verified(entry, async () => {
                const job = submissionForPreview(entry);
                const id = censorshipAnalyzerJobId(
                    job.runId,
                    job.stage,
                    job.leaseToken,
                );
                return inspectJob(id, await client.state(id))
                    ? client.media(id)
                    : null;
            }),
        enqueue: (entry) =>
            verified(entry, async () => {
                const job = submissionForPreview(entry);
                const id = censorshipAnalyzerJobId(
                    job.runId,
                    job.stage,
                    job.leaseToken,
                );
                const state = await client.state(id);
                if (inspectJob(id, state)) return { state: "ready" };
                if (!state && (await client.submit(job)) !== id)
                    throw new CensorshipAdminError("ANALYZER_UNAVAILABLE");
                return { state: "queued", retryAfterSeconds: 1 };
            }),
    };
}
