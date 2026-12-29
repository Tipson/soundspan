import {
    CensorshipAnalyzerClient,
    censorshipAnalyzerJobId,
    type AnalyzerJobInput,
    type AnalyzerResult,
} from "../../services/censorshipAnalyzerClient";
import type {
    CensorshipInputObservation,
    CensorshipInputStamp,
} from "../../services/censorshipLocalInput";
import type { ClaimedCensorshipRun } from "../../services/censorshipRuns";
import {
    inputRevision,
    pipelineVersions,
    snapshotSubject,
    type EligibleTrack,
} from "../../services/censorshipRuns/store";
import { computeCensorshipRun } from "../censorshipPipeline";

const mockFindTrack = jest.fn<
    Promise<EligibleTrack | null>,
    [{ where: { id: string } }]
>();
const mockFindCandidates = jest.fn<Promise<EligibleTrack[]>, []>();
const mockObservations = new Map<string, CensorshipInputStamp>();

jest.mock("../../utils/db", () => ({
    prisma: {
        track: {
            findFirst: (query: { where: { id: string } }) =>
                mockFindTrack(query),
            findMany: () => mockFindCandidates(),
        },
        trackLyrics: { findUnique: jest.fn().mockResolvedValue(null) },
    },
}));
jest.mock("../../config", () => ({
    config: {
        music: { musicPath: "/fixture-library" },
        censorship: { asrProfile: "cpu" },
    },
}));
jest.mock("../../services/censorshipRuns", () => ({
    advanceCensorshipRunStage: jest.fn().mockResolvedValue(true),
}));
jest.mock("../../services/trackAudioVersions", () => ({}));
jest.mock("../../services/lyrics", () => ({
    getCensorshipLyricsCandidates: jest.fn().mockResolvedValue({
        status: "unavailable",
        externalStatus: "unavailable",
        candidates: [],
    }),
}));
jest.mock("../../services/censorshipLocalInput", () => ({
    ...jest.requireActual("../../services/censorshipLocalInput"),
    inspectCensorshipInput: async (
        _root: string,
        relativePath: string,
    ): Promise<CensorshipInputObservation> => {
        const stamp = mockObservations.get(relativePath);
        if (!stamp) throw new Error("Unexpected input path");
        return { relativePath, ...stamp };
    },
    readLocalCensorshipLyrics: jest.fn().mockResolvedValue(null),
}));

const now = new Date(1000);
const durationMs = 20_000;
const measuredAsrMs = 18_000;
const subject = {
    id: "target",
    title: "Synthetic track",
    displayTitle: null,
    duration: durationMs / 1000,
    audioHash: `sha256:${"a".repeat(64)}`,
    audioHashedAt: now,
    fileModified: now,
    fileSize: 128,
    filePath: "fixtures/target.wav",
    recordingMbid: "6d15e595-427c-4c8f-bcf3-e685c6ca46a5",
    isrc: "USAAA1200001",
    album: { title: "Synthetic album", artist: { name: "Synthetic artist" } },
} satisfies EligibleTrack;
const candidate = {
    ...subject,
    id: "candidate",
    title: "Another edition",
    filePath: "fixtures/candidate.wav",
    audioHash: `sha256:${"b".repeat(64)}`,
} satisfies EligibleTrack;

const subjectStamp: CensorshipInputStamp = {
    size: subject.fileSize,
    modifiedNs: "1000000000",
    changedNs: "1000000000",
    device: "1",
    inode: "1",
};
const referenceStamp: CensorshipInputStamp = { ...subjectStamp, inode: "2" };
const comparePins = { subject: subjectStamp, reference: referenceStamp };

function claimedRun(
    reference: ClaimedCensorshipRun["sourceSnapshot"]["reference"] = null,
): ClaimedCensorshipRun {
    const sourceSnapshot = {
        schemaVersion: 1 as const,
        subject: snapshotSubject(subject),
        expectedAudioRevision: subject.audioHash,
        reference,
        ...(reference ? { comparePins } : {}),
    };
    return {
        id: "run-1",
        trackId: subject.id,
        generation: 1,
        connectorSource: "library",
        state: "RUNNING",
        stage: "PREPARE",
        inputRevision: inputRevision(sourceSnapshot),
        ...pipelineVersions,
        sourceSnapshot,
        audioRevision: null,
        referenceSetHash: null,
        modelVersion: null,
        calibrationId: null,
        observedInputs: null,
        attempts: 4,
        deliverySeq: 1,
        availableAt: now,
        dispatchedAt: now,
        leaseUntil: new Date(61_000),
        leaseToken: "lease-1",
        priority: null,
        pCensored: null,
        machineDecision: null,
        coverage: null,
        reasonCodes: [],
        lastErrorCode: null,
        requestedById: null,
        createdAt: now,
        startedAt: now,
        finishedAt: null,
    };
}

function claimedComparison() {
    return claimedRun({
        kind: "library",
        trackId: candidate.id,
        subject: snapshotSubject(candidate),
    });
}

const comparison = {
    schemaVersion: 1,
    stage: "compare",
    durationMs,
    comparisons: [
        {
            referenceIndex: 0,
            referenceDurationMs: durationMs,
            identity: "corroborated_audio",
            alignedMs: 18_000,
            drift: 1,
            offsetMs: 250,
            medianErrorMs: 10,
            anchors: [1000, 8000, 15_000].map((targetMs) => ({
                targetMs,
                referenceMs: targetMs + 250,
                similarity: 0.98,
            })),
            mapping: [
                { startMs: 0, endMs: durationMs, drift: 1, offsetMs: 250 },
            ],
            events: [
                {
                    kind: "VERSION_DIFFERENCE",
                    startMs: 6000,
                    endMs: 6500,
                    referenceStartMs: 6250,
                    referenceEndMs: 6750,
                    uncertaintyMs: 30,
                    strength: 1,
                    reasonCode: "LOCAL_ACOUSTIC_DIFFERENCE",
                    measurements: {},
                },
            ],
        },
    ],
} satisfies Extract<AnalyzerResult, { stage: "compare" }>;

const readyAsr = {
    stage: "asr",
    schemaVersion: 1,
    durationMs: measuredAsrMs,
    status: "ready",
    reasonCode: null,
    words: [],
    segments: [],
    language: null,
    languageProbability: null,
    modelVersion: "synthetic-model",
} satisfies AnalyzerResult;
const deferredAsr = {
    ...readyAsr,
    status: "deferred",
    durationMs: null,
    reasonCode: "MODEL_UNAVAILABLE",
    modelVersion: null,
} satisfies AnalyzerResult;

function analyzer(
    asr:
        | Extract<AnalyzerResult, { stage: "asr" }>
        | { errorCode: string }
        | null,
    compare: Extract<AnalyzerResult, { stage: "compare" }> = comparison,
    referencePrepare?: { errorCode: string } | { audioRevision: string },
) {
    const jobs: AnalyzerJobInput[] = [];
    type ResponseResult = AnalyzerResult | { errorCode: string } | null;
    const accepted = new Map<string, ResponseResult>();
    function resultFor(job: AnalyzerJobInput): ResponseResult {
        switch (job.stage) {
            case "prepare": {
                const input = [subject, candidate].find(
                    ({ filePath }) => filePath === job.subject.relativePath,
                );
                if (!input) throw new Error("Unexpected prepare input");
                if (input.id === candidate.id && referencePrepare) {
                    if ("errorCode" in referencePrepare)
                        return referencePrepare;
                    return {
                        schemaVersion: 1,
                        stage: job.stage,
                        durationMs,
                        audioRevision: referencePrepare.audioRevision,
                    };
                }
                return {
                    schemaVersion: 1,
                    stage: job.stage,
                    durationMs,
                    audioRevision: input.audioHash,
                };
            }
            case "quick":
                return {
                    schemaVersion: 1,
                    stage: job.stage,
                    durationMs,
                    events: [],
                };
            case "compare":
                return compare;
            case "asr":
                return asr;
            default:
                throw new Error(`Unexpected analyzer stage: ${job.stage}`);
        }
    }
    const client = new CensorshipAnalyzerClient(
        "http://analyzer.invalid",
        "fixture-secret",
        async (url, init) => {
            const path = new URL(String(url)).pathname;
            if (init?.method === "POST" && path === "/v1/jobs") {
                const job = JSON.parse(String(init.body)) as AnalyzerJobInput;
                const jobId = censorshipAnalyzerJobId(
                    job.runId,
                    job.stage,
                    job.leaseToken,
                );
                jobs.push(job);
                accepted.set(jobId, resultFor(job));
                return Response.json({ jobId }, { status: 202 });
            }
            const jobId = path.slice("/v1/jobs/".length);
            if (path === `/v1/jobs/${jobId}` && accepted.has(jobId)) {
                if (init?.method === "DELETE")
                    return new Response(null, { status: 204 });
                if (init?.method === "GET") {
                    const result = accepted.get(jobId);
                    if (result && "errorCode" in result)
                        return Response.json({
                            jobId,
                            state: "error",
                            errorCode: result.errorCode,
                        });
                    return result
                        ? Response.json({ jobId, state: "done", result })
                        : new Response(null, { status: 404 });
                }
            }
            throw new Error(
                `Unexpected analyzer request: ${init?.method} ${path}`,
            );
        },
    );
    return { client, jobs };
}

function compute(run: ClaimedCensorshipRun, client: CensorshipAnalyzerClient) {
    return computeCensorshipRun(
        run,
        {
            runId: run.id,
            generation: run.generation,
            inputRevision: run.inputRevision,
            leaseToken: run.leaseToken,
        },
        client,
        new AbortController().signal,
    );
}

beforeEach(() => {
    mockObservations.clear();
    mockObservations.set(subject.filePath, subjectStamp);
    mockObservations.set(candidate.filePath, referenceStamp);
    mockFindTrack.mockImplementation(
        async ({ where: { id } }) =>
            [subject, candidate].find((track) => track.id === id) ?? null,
    );
    mockFindCandidates.mockResolvedValue([]);
});

test.each(["MBID", "ISRC"] as const)(
    "does not prepare or compare audio for an unapproved matching %s candidate",
    async (identity) => {
        mockFindCandidates.mockResolvedValue([
            {
                ...candidate,
                recordingMbid:
                    identity === "MBID" ? subject.recordingMbid : null,
                isrc: identity === "ISRC" ? subject.isrc : null,
            },
        ]);
        const { client, jobs } = analyzer(deferredAsr);

        await compute(claimedRun(), client);

        expect(mockFindCandidates).toHaveBeenCalled();
        expect(
            jobs
                .filter(
                    ({ stage, subject: input }) =>
                        stage === "compare" ||
                        (stage === "prepare" &&
                            input.relativePath === candidate.filePath),
                )
                .map(({ stage, subject: input }) => [
                    stage,
                    input.relativePath,
                ]),
        ).toEqual([]);
    },
);

test("records the measured ready ASR duration even without text references", async () => {
    const { client } = analyzer(readyAsr);
    const result = await compute(claimedRun(), client);

    expect(result.reasonCodes).toContain("LYRICS_UNAVAILABLE");
    expect(result.coverage).toMatchObject({
        dspAnalyzedMs: durationMs,
        asrAnalyzedMs: measuredAsrMs,
        expectedTokenCount: null,
    });
});

test.each([
    ["1000744000", 1001, true],
    ["1000524000", 1001, true],
    ["1001744000", 1001, false],
    // At this epoch, converting the whole ns value to Number can round .49985 ms to .5 ms.
    ["1800000000000499850", 1_800_000_000_000, true],
    ["1800000000000500850", 1_800_000_000_000, false],
    ["-1000500000", -1000, true],
] as const)(
    "matches scanner Date against fractional mtime %s",
    async (modifiedNs, scannerTime, matches) => {
        const run = claimedRun();
        run.sourceSnapshot.subject.fileModified = new Date(
            scannerTime,
        ).toISOString();
        mockObservations.set(subject.filePath, { ...subjectStamp, modifiedNs });
        const { client } = analyzer(deferredAsr);

        if (matches) {
            await expect(compute(run, client)).resolves.toBeDefined();
        } else {
            await expect(compute(run, client)).rejects.toMatchObject({
                code: "INPUT_CHANGED",
            });
        }
    },
);

test.each(["ASR_TIMEOUT", "MODEL_ERROR", "COMPUTE_ERROR"])(
    "retries an optional %s then preserves measured DSP after the final attempt",
    async (errorCode) => {
        const { client } = analyzer({ errorCode });
        await expect(
            compute({ ...claimedRun(), attempts: 1 }, client),
        ).rejects.toMatchObject({ code: errorCode });
        const result = await compute(claimedRun(), client);
        expect(result.reasonCodes).toContain(errorCode);
        expect(result.coverage).toMatchObject({
            dspAnalyzedMs: durationMs,
            asrAnalyzedMs: null,
        });
    },
);

test("does not downgrade stale input to optional ASR failure on the final attempt", async () => {
    const { client, jobs } = analyzer({ errorCode: "STALE_INPUT" });
    await expect(compute(claimedComparison(), client)).rejects.toMatchObject({
        code: "STALE_INPUT",
    });
    expect(jobs.map(({ stage }) => stage)).toEqual(["prepare", "quick", "asr"]);
});

test.each([
    ["absent", null, "ASR_ANALYZER_UNAVAILABLE"],
    ["deferred", deferredAsr, "MODEL_UNAVAILABLE"],
    [
        "deferred with a duration",
        { ...deferredAsr, durationMs: measuredAsrMs },
        "MODEL_UNAVAILABLE",
    ],
] as const)("keeps ASR coverage null when %s", async (_status, asr, reason) => {
    const { client } = analyzer(asr);
    const result = await compute(claimedRun(), client);

    expect(result.reasonCodes).toContain(reason);
    expect(result.coverage).toMatchObject({
        dspAnalyzedMs: durationMs,
        asrAnalyzedMs: null,
    });
});

test("compares an explicit library reference and keeps the difference undirected", async () => {
    const { client, jobs } = analyzer(deferredAsr);

    const result = await compute(claimedComparison(), client);

    expect(jobs.filter(({ stage }) => stage === "compare")).toMatchObject([
        {
            subject: {
                relativePath: subject.filePath,
                audioRevision: subject.audioHash,
            },
            references: [
                {
                    root: "library",
                    relativePath: candidate.filePath,
                    audioRevision: candidate.audioHash,
                },
            ],
        },
    ]);
    expect(result.references).toMatchObject([
        {
            kind: "AUDIO_LIBRARY",
            sourceId: candidate.id,
            quality: "corroborated_audio",
            provenance: { identitySource: "admin_selected" },
        },
    ]);
    expect(result.machineDecision).toBe("INSUFFICIENT");
    expect(result.events?.filter(({ isControl }) => !isControl)).toMatchObject([
        {
            kind: "VERSION_DIFFERENCE",
            referenceIndex: 0,
            evidence: { R: 0.25, RReason: "UNDIRECTED_VERSION_DIFFERENCE" },
        },
    ]);
});

test("rejects an explicit reference with the same measured audio hash", async () => {
    const run = claimedComparison();
    if (run.sourceSnapshot.reference?.kind !== "library")
        throw new Error("Expected a library reference");
    run.sourceSnapshot.reference.subject.audioRevision = null;
    const { client, jobs } = analyzer(deferredAsr, comparison, {
        audioRevision: subject.audioHash,
    });

    await expect(compute(run, client)).rejects.toMatchObject({
        code: "DUPLICATE_REFERENCE_AUDIO",
    });
    expect(jobs.filter(({ stage }) => stage === "compare")).toHaveLength(0);
});

test.each(["DURATION_LIMIT", "STALE_INPUT", "DECODE_TIMEOUT"])(
    "propagates %s preparing an explicit reference",
    async (errorCode) => {
        const { client, jobs } = analyzer(deferredAsr, comparison, {
            errorCode,
        });

        await expect(
            compute(claimedComparison(), client),
        ).rejects.toMatchObject({ code: errorCode });
        expect(jobs.filter(({ stage }) => stage === "compare")).toHaveLength(0);
    },
);

test("rejects a missing explicitly selected library reference", async () => {
    mockFindTrack.mockImplementation(async ({ where: { id } }) =>
        id === subject.id ? subject : null,
    );
    const { client, jobs } = analyzer(deferredAsr);

    await expect(compute(claimedComparison(), client)).rejects.toMatchObject({
        code: "INPUT_CHANGED",
    });
    expect(jobs.filter(({ stage }) => stage === "compare")).toHaveLength(0);
});

test("rejects a measured reference hash that differs from its snapshot", async () => {
    const { client, jobs } = analyzer(deferredAsr, comparison, {
        audioRevision: `sha256:${"c".repeat(64)}`,
    });

    await expect(compute(claimedComparison(), client)).rejects.toMatchObject({
        code: "INPUT_CHANGED",
    });
    expect(jobs.filter(({ stage }) => stage === "compare")).toHaveLength(0);
});

test("rejects an explicit library reference to the subject itself", async () => {
    const run = claimedRun({
        kind: "library",
        trackId: subject.id,
        subject: snapshotSubject(subject),
    });
    const { client, jobs } = analyzer(deferredAsr);

    await expect(compute(run, client)).rejects.toMatchObject({
        code: "INPUT_CHANGED",
    });
    expect(jobs.filter(({ stage }) => stage === "compare")).toHaveLength(0);
});

test("rejects an explicit reference without pinned inputs", async () => {
    const run = claimedComparison();
    delete run.sourceSnapshot.comparePins;
    const { client, jobs } = analyzer(deferredAsr);

    await expect(compute(run, client)).rejects.toMatchObject({
        code: "INPUT_CHANGED",
    });
    expect(jobs).toHaveLength(0);
});

const alignedRow = comparison.comparisons[0];
test.each([
    ["only two anchor zones", { anchors: alignedRow.anchors.slice(0, 2) }],
    ["under 80% aligned", { alignedMs: durationMs * 0.8 - 1 }],
] as const)(
    "keeps durable reference quality metadata_only with %s",
    async (_condition, override) => {
        const { client } = analyzer(deferredAsr, {
            ...comparison,
            comparisons: [{ ...alignedRow, ...override }],
        });

        const result = await compute(claimedComparison(), client);

        expect(result.reasonCodes).toContain("INSUFFICIENT_ALIGNMENT");
        expect(result.references).toMatchObject([
            {
                kind: "AUDIO_LIBRARY",
                sourceId: candidate.id,
                quality: "metadata_only",
            },
        ]);
    },
);

test.each([
    ["subject", subject.filePath, subjectStamp],
    ["reference", candidate.filePath, referenceStamp],
] as const)(
    "rejects a replaced %s at the same path before submitting it",
    async (_side, path, stamp) => {
        const run = claimedComparison();
        mockObservations.set(path, {
            ...stamp,
            changedNs: "2000000000",
            inode: "3",
        });
        const { client, jobs } = analyzer(deferredAsr);

        const error: unknown = await compute(run, client).then(
            () => null,
            (rejected: unknown) => rejected,
        );

        expect({
            error,
            submittedStages: jobs
                .filter(({ subject: input, references }) =>
                    [input, ...references].some(
                        ({ relativePath }) => relativePath === path,
                    ),
                )
                .map(({ stage }) => stage),
        }).toEqual({
            error: expect.objectContaining({ code: "INPUT_CHANGED" }),
            submittedStages: [],
        });
    },
);

test("rejects a compare pin changed by one nanosecond within the same scanner millisecond", async () => {
    mockObservations.set(subject.filePath, {
        ...subjectStamp,
        modifiedNs: "1000000001",
    });
    const { client, jobs } = analyzer(deferredAsr);

    await expect(compute(claimedComparison(), client)).rejects.toMatchObject({
        code: "INPUT_CHANGED",
    });
    expect(jobs).toHaveLength(0);
});
