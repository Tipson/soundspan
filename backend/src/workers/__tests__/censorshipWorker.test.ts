import { config } from "../../config";
import { CensorshipStageError } from "../../services/censorshipOperations";
import {
    claimCensorshipRun,
    failCensorshipRun,
    findDispatchable,
    planCensorshipAutoscanTick,
    planCensorshipScanPage,
    type ClaimedCensorshipRun,
} from "../../services/censorshipRuns";
import { computeCensorshipRun } from "../censorshipPipeline";
import {
    startCensorshipWorker,
    stopCensorshipWorker,
} from "../censorshipWorker";
import { censorshipQueue } from "../queues";

jest.mock("../../config", () => ({
    config: {
        internalApiSecret: "stub-internal-secret",
        censorship: {
            enabled: true,
            autoscanEnabled: false,
            analyzerUrl: "http://127.0.0.1:8000",
            workerConcurrency: 1,
        },
    },
}));
jest.mock("../../services/censorshipRuns", () => ({
    claimCensorshipRun: jest.fn(),
    failCensorshipRun: jest.fn().mockResolvedValue("FAILED"),
    planCensorshipAutoscanTick: jest.fn().mockResolvedValue(undefined),
    planCensorshipScanPage: jest.fn().mockResolvedValue(undefined),
    findDispatchable: jest.fn().mockResolvedValue([]),
}));
jest.mock("../censorshipPipeline", () => ({ computeCensorshipRun: jest.fn() }));
jest.mock("../queueEvents", () => ({
    registerQueueProcessorEvents: jest.fn(),
}));
jest.mock("../queues", () => ({
    censorshipQueue: {
        client: { status: "ready" },
        process: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
        removeAllListeners: jest.fn(),
    },
}));

afterEach(() => {
    config.censorship.enabled = true;
    config.censorship.autoscanEnabled = false;
    censorshipQueue!.client.status = "ready";
    jest.clearAllMocks();
});

it("keeps manual scans running when autoscan is off", async () => {
    startCensorshipWorker();
    await new Promise<void>((done) => setImmediate(done));
    await stopCensorshipWorker();
    expect(planCensorshipScanPage).toHaveBeenCalledTimes(1);
    expect(planCensorshipAutoscanTick).not.toHaveBeenCalled();
    expect(findDispatchable).toHaveBeenCalledWith(16);
});

it("runs both planners independently and keeps the dispatch next", async () => {
    config.censorship.autoscanEnabled = true;
    jest.mocked(planCensorshipScanPage).mockRejectedValueOnce(
        new Error("temporary manual planner outage"),
    );
    startCensorshipWorker();
    await new Promise<void>((done) => setImmediate(done));
    await stopCensorshipWorker();
    expect(planCensorshipAutoscanTick).toHaveBeenCalledTimes(1);
    expect(
        jest.mocked(planCensorshipAutoscanTick).mock.invocationCallOrder[0],
    ).toBeLessThan(jest.mocked(findDispatchable).mock.invocationCallOrder[0]);
});

it("does not consume SQL dispatch reservations while Redis is offline", async () => {
    censorshipQueue!.client.status = "reconnecting";
    config.censorship.autoscanEnabled = true;
    startCensorshipWorker();
    await new Promise<void>((done) => setImmediate(done));
    await stopCensorshipWorker();
    expect(planCensorshipScanPage).toHaveBeenCalledTimes(1);
    expect(planCensorshipAutoscanTick).toHaveBeenCalledTimes(1);
    expect(findDispatchable).not.toHaveBeenCalled();
});

it("does not start any consumers or planners when the feature is off", async () => {
    config.censorship.enabled = false;
    config.censorship.autoscanEnabled = true;
    startCensorshipWorker();
    await new Promise<void>((done) => setImmediate(done));
    expect(censorshipQueue!.process).not.toHaveBeenCalled();
    expect(planCensorshipScanPage).not.toHaveBeenCalled();
    expect(planCensorshipAutoscanTick).not.toHaveBeenCalled();
});

it.each([
    ["STALE_INPUT", "INPUT_CHANGED", false],
    ["DECODE_TIMEOUT", "DECODE_TIMEOUT", true],
    ["ASR_TIMEOUT", "ASR_TIMEOUT", true],
    ["COMPARE_TIMEOUT", "COMPARE_TIMEOUT", true],
    ["COMPUTE_ERROR", "COMPUTE_ERROR", true],
    ["DURATION_LIMIT", "DURATION_LIMIT", false],
])(
    "classifies a real analyzer terminal code %s for SQL",
    async (code, sqlCode, retryable) => {
        const lease = {
            runId: "run",
            generation: 1,
            inputRevision: "rev",
            leaseToken: "lease",
        };
        const claimed = {
            id: lease.runId,
            generation: lease.generation,
            inputRevision: lease.inputRevision,
            leaseToken: lease.leaseToken,
        } satisfies Pick<
            ClaimedCensorshipRun,
            "id" | "generation" | "inputRevision" | "leaseToken"
        >;
        jest.mocked(claimCensorshipRun).mockResolvedValueOnce(
            claimed as unknown as ClaimedCensorshipRun,
        );
        jest.mocked(computeCensorshipRun).mockRejectedValueOnce(
            new CensorshipStageError(code),
        );
        startCensorshipWorker();
        const [[, , processor]] = (censorshipQueue!.process as jest.Mock).mock
            .calls as [
            [string, number, (job: { data: unknown }) => Promise<string>],
        ];
        try {
            await processor({
                data: {
                    runId: "run",
                    generation: 1,
                    stage: "PREPARE",
                    deliverySeq: 1,
                },
            });
            expect(failCensorshipRun).toHaveBeenCalledWith(lease, {
                code: sqlCode,
                retryable,
            });
        } finally {
            await stopCensorshipWorker();
        }
    },
);
