import { config } from "../../config";
import { CensorshipAnalyzerError } from "../../services/censorshipAnalyzerClient";
import { CensorshipStageError } from "../../services/censorshipOperations";
import {
    claimCensorshipRun,
    failCensorshipRun,
    findDispatchable,
    finishCensorshipRun,
    planCensorshipAutoscanTick,
    planCensorshipScanPage,
    renewCensorshipRun,
    type CensorshipDelivery,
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
    finishCensorshipRun: jest.fn().mockResolvedValue("COMPLETED"),
    renewCensorshipRun: jest.fn(),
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
        add: jest.fn().mockResolvedValue(undefined),
        process: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
        removeAllListeners: jest.fn(),
    },
}));

const delivery: CensorshipDelivery = {
    runId: "run",
    generation: 1,
    stage: "PREPARE",
    deliverySeq: 1,
};
const lease = {
    runId: delivery.runId,
    generation: 1,
    inputRevision: "rev",
    leaseToken: "lease",
};
const result = {
    audioRevision: `sha256:${"a".repeat(64)}`,
    priority: 0,
    machineDecision: "INSUFFICIENT" as const,
    reasonCodes: [],
};

function deferredResult() {
    let resolve!: (value: typeof result) => void;
    const promise = new Promise<typeof result>((complete) => {
        resolve = complete;
    });
    return { promise, resolve };
}

function mockClaim() {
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
}

function startProcessor() {
    startCensorshipWorker();
    const [[, , processor]] = (censorshipQueue!.process as jest.Mock).mock
        .calls as [
        [string, number, (job: { data: unknown }) => Promise<string>],
    ];
    return (data: unknown = delivery) => processor({ data });
}

afterEach(() => {
    config.censorship.enabled = true;
    config.censorship.autoscanEnabled = false;
    censorshipQueue!.client.status = "ready";
    jest.useRealTimers();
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
        mockClaim();
        jest.mocked(computeCensorshipRun).mockRejectedValueOnce(
            new CensorshipStageError(code),
        );
        const process = startProcessor();
        try {
            await process();
            expect(failCensorshipRun).toHaveBeenCalledWith(lease, {
                code: sqlCode,
                retryable,
            });
        } finally {
            await stopCensorshipWorker();
        }
    },
);

it("rejects malformed or superseded deliveries without starting compute", async () => {
    jest.mocked(claimCensorshipRun).mockResolvedValueOnce(null);
    const process = startProcessor();
    try {
        await expect(
            process({ ...delivery, relativePath: "private.wav" }),
        ).resolves.toBe("REJECTED");
        expect(claimCensorshipRun).not.toHaveBeenCalled();
        await expect(process()).resolves.toBe("LOST_LEASE");
        expect(claimCensorshipRun).toHaveBeenCalledWith(delivery);
        expect(computeCensorshipRun).not.toHaveBeenCalled();
        expect(failCensorshipRun).not.toHaveBeenCalled();
    } finally {
        await stopCensorshipWorker();
    }
});

it("publishes the minimal durable receipt and finishes only with the acquired lease", async () => {
    jest.mocked(findDispatchable).mockResolvedValueOnce([delivery]);
    mockClaim();
    jest.mocked(computeCensorshipRun).mockResolvedValueOnce(result);
    const process = startProcessor();
    try {
        await expect(process()).resolves.toBe("COMPLETED");
        expect(censorshipQueue!.add).toHaveBeenCalledWith("analyze", delivery, {
            jobId: "censor-run-1",
        });
        expect(finishCensorshipRun).toHaveBeenCalledWith(lease, result);
    } finally {
        await stopCensorshipWorker();
    }
});

it.each(["lost", "db-error"])(
    "fences late output when a heartbeat reports %s",
    async (reason) => {
        jest.useFakeTimers();
        mockClaim();
        const blocked = deferredResult();
        jest.mocked(computeCensorshipRun).mockReturnValueOnce(blocked.promise);
        const renew = jest.mocked(renewCensorshipRun);
        if (reason === "lost") renew.mockResolvedValueOnce(false);
        else renew.mockRejectedValueOnce(new Error("unavailable"));
        const process = startProcessor();
        try {
            const running = process();
            await jest.advanceTimersByTimeAsync(29_999);
            expect(renew).not.toHaveBeenCalled();
            await jest.advanceTimersByTimeAsync(1);
            expect(renew).toHaveBeenCalledWith(lease);
            expect(
                jest.mocked(computeCensorshipRun).mock.calls[0][3].aborted,
            ).toBe(true);
            blocked.resolve(result);
            await expect(running).resolves.toBe("LOST_LEASE");
            expect(failCensorshipRun).not.toHaveBeenCalled();
            expect(finishCensorshipRun).not.toHaveBeenCalled();
        } finally {
            blocked.resolve(result);
            await stopCensorshipWorker();
        }
    },
);

it("defers a stopped worker's attempt rather than persisting late compute output", async () => {
    mockClaim();
    const blocked = deferredResult();
    jest.mocked(computeCensorshipRun).mockReturnValueOnce(blocked.promise);
    const process = startProcessor();
    const running = process();
    await new Promise<void>((done) => setImmediate(done));
    const stopped = stopCensorshipWorker();
    blocked.resolve(result);
    await running;
    await stopped;
    expect(failCensorshipRun).toHaveBeenCalledWith(lease, {
        code: "WORKER_STOPPED",
        retryable: true,
    });
    expect(finishCensorshipRun).not.toHaveBeenCalled();
    await expect(process()).resolves.toBe("REJECTED");
});

it("persists Retry-After from the transport as seconds on the SQL failure contract", async () => {
    mockClaim();
    jest.mocked(computeCensorshipRun).mockRejectedValueOnce(
        new CensorshipAnalyzerError("ANALYZER_UNAVAILABLE", 2500),
    );
    const process = startProcessor();
    try {
        await process();
        expect(failCensorshipRun).toHaveBeenCalledWith(lease, {
            code: "ANALYZER_UNAVAILABLE",
            retryable: true,
            retryAfterSeconds: 3,
        });
    } finally {
        await stopCensorshipWorker();
    }
});
