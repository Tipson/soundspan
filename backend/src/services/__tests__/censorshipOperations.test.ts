import {
    censorshipAnalyzerJobId,
    type AnalyzerJobInput,
} from "../censorshipAnalyzerClient";
import { runCensorshipAnalyzerStage } from "../censorshipOperations";

const job: AnalyzerJobInput & { stage: "prepare" } = {
    runId: "run-1",
    leaseToken: "lease-1",
    stage: "prepare",
    algorithmVersion: "rules-v1",
    subject: {
        root: "library",
        relativePath: "fixtures/tone.wav",
        audioRevision: null,
    },
    references: [],
    settings: {},
};
const jobId = censorshipAnalyzerJobId(job.runId, job.stage, job.leaseToken);

test("waits through the sidecar queue for the exact typed terminal stage", async () => {
    const result = {
        schemaVersion: 1,
        stage: "prepare",
        durationMs: 2000,
        audioRevision: `sha256:${"a".repeat(64)}`,
    } as const;
    const transport = {
        submit: jest.fn().mockResolvedValue(jobId),
        state: jest
            .fn()
            .mockResolvedValueOnce({ jobId, state: "queued" })
            .mockResolvedValueOnce({ jobId, state: "done", result }),
        cancel: jest.fn().mockResolvedValue(undefined),
    };
    await expect(
        runCensorshipAnalyzerStage(transport, job, {
            pollMs: 1,
            timeoutMs: 300,
        }),
    ).resolves.toEqual(result);
    expect(transport.cancel).not.toHaveBeenCalled();
});

test("refuses an aliased job ID or a result from another stage", async () => {
    const transport = {
        submit: jest
            .fn()
            .mockResolvedValueOnce("unrelated-id")
            .mockResolvedValueOnce(jobId),
        state: jest.fn().mockResolvedValue({
            jobId,
            state: "done",
            result: {
                schemaVersion: 1,
                stage: "quick",
                durationMs: 2000,
                events: [],
            },
        }),
        cancel: jest.fn().mockResolvedValue(undefined),
    };
    await expect(
        runCensorshipAnalyzerStage(transport, job),
    ).rejects.toMatchObject({ code: "ANALYZER_PROTOCOL" });
    expect(transport.state).not.toHaveBeenCalled();
    await expect(
        runCensorshipAnalyzerStage(transport, job),
    ).rejects.toMatchObject({ code: "ANALYZER_PROTOCOL" });
});

test("lease loss stops polling and requests bounded cancellation", async () => {
    const controller = new AbortController();
    const transport = {
        submit: jest.fn().mockResolvedValue(jobId),
        state: jest.fn().mockImplementation(async () => {
            controller.abort();
            return { jobId, state: "running" };
        }),
        cancel: jest.fn().mockResolvedValue(undefined),
    };
    await expect(
        runCensorshipAnalyzerStage(transport, job, {
            signal: controller.signal,
            pollMs: 1,
        }),
    ).rejects.toMatchObject({ code: "ANALYZER_UNAVAILABLE" });
    expect(transport.cancel).toHaveBeenCalledWith(
        jobId,
        expect.any(AbortSignal),
    );
    expect(transport.state).toHaveBeenCalledTimes(1);
});
