import {
    mkdir,
    mkdtemp,
    rename,
    rm,
    stat,
    utimes,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
    VerifiedLocalSource,
    VerifiedPreview,
} from "../censorshipAdmin/contracts";
import {
    CensorshipAnalyzerError,
    censorshipAnalyzerJobId,
    type AnalyzerJobInput,
} from "../censorshipAnalyzerClient";
import { inspectCensorshipInput } from "../censorshipLocalInput";
import {
    createCensorshipPreview,
    runCensorshipAnalyzerStage,
} from "../censorshipOperations";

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

test.each([
    ["INVALID_MEDIA", "INVALID_MEDIA"],
    [undefined, "ANALYZER_JOB_FAILED"],
])(
    "returns terminal stage error %s without cancellation",
    async (errorCode, code) => {
        const transport = {
            submit: jest.fn().mockResolvedValue(jobId),
            state: jest
                .fn()
                .mockResolvedValue({ jobId, state: "error", errorCode }),
            cancel: jest.fn(),
        };
        await expect(
            runCensorshipAnalyzerStage(transport, job),
        ).rejects.toMatchObject({ code });
        expect(transport.state).toHaveBeenCalledWith(
            jobId,
            expect.any(AbortSignal),
        );
        expect(transport.cancel).not.toHaveBeenCalled();
    },
);

test("does not retry or cancel an unadmitted job, preserving its retry delay", async () => {
    const overloaded = new CensorshipAnalyzerError(
        "ANALYZER_UNAVAILABLE",
        4_000,
    );
    const transport = {
        submit: jest.fn().mockRejectedValue(overloaded),
        state: jest.fn(),
        cancel: jest.fn(),
    };
    await expect(runCensorshipAnalyzerStage(transport, job)).rejects.toBe(
        overloaded,
    );
    expect(transport.submit).toHaveBeenCalledTimes(1);
    expect(transport.state).not.toHaveBeenCalled();
    expect(transport.cancel).not.toHaveBeenCalled();
});

test("an admitted job missing from status is unavailable and is canceled", async () => {
    const transport = {
        submit: jest.fn().mockResolvedValue(jobId),
        state: jest.fn().mockResolvedValue(null),
        cancel: jest.fn().mockResolvedValue(undefined),
    };
    await expect(
        runCensorshipAnalyzerStage(transport, job),
    ).rejects.toMatchObject({
        code: "ANALYZER_UNAVAILABLE",
    });
    expect(transport.cancel).toHaveBeenCalledTimes(1);
    expect(transport.cancel).toHaveBeenCalledWith(
        jobId,
        expect.any(AbortSignal),
    );
});

test("deadline interrupts the polling delay; cancellation failure cannot mask it", async () => {
    let cleanupStartedAborted: boolean | undefined;
    const transport = {
        submit: jest.fn().mockResolvedValue(jobId),
        state: jest.fn().mockResolvedValue({ jobId, state: "running" }),
        cancel: jest.fn(async (_id: string, signal?: AbortSignal) => {
            cleanupStartedAborted = signal?.aborted;
            throw new CensorshipAnalyzerError("ANALYZER_PROTOCOL");
        }),
    };
    await expect(
        runCensorshipAnalyzerStage(transport, job, {
            timeoutMs: 20,
            pollMs: 60_000,
        }),
    ).rejects.toMatchObject({ code: "ANALYZER_UNAVAILABLE" });
    expect(transport.state).toHaveBeenCalledTimes(1);
    expect(transport.cancel).toHaveBeenCalledWith(
        jobId,
        expect.any(AbortSignal),
    );
    expect(cleanupStartedAborted).toBe(false);
});

const audioRevision = `sha256:${"a".repeat(64)}`;
const referenceRevision = `sha256:${"b".repeat(64)}`;

function readyPreview(id: string) {
    return {
        jobId: id,
        state: "done",
        result: {
            schemaVersion: 1,
            stage: "preview",
            startMs: 13_000,
            endMs: 18_000,
            mediaKey: id,
        },
    } as const;
}

describe("authorized preview transport", () => {
    let root: string;
    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "soundspan-preview-"));
    });
    afterEach(async () => {
        await rm(root, { force: true, recursive: true });
    });

    async function fixture() {
        const roots = { library: root, track_audio: join(root, "drafts") };
        await mkdir(roots.track_audio);
        async function createSource(
            sourceRoot: VerifiedLocalSource["root"],
            name: string,
            revision: string,
        ): Promise<VerifiedLocalSource> {
            await writeFile(join(roots[sourceRoot], name), "test");
            const { relativePath, ...observedInput } =
                await inspectCensorshipInput(roots[sourceRoot], name);
            return {
                root: sourceRoot,
                relativePath,
                audioRevision: revision,
                observedInput,
            };
        }
        const entry: VerifiedPreview = {
            runId: job.runId,
            eventId: "event-1",
            side: "reference",
            source: await createSource(
                "track_audio",
                "draft.wav",
                referenceRevision,
            ),
            targetSource: await createSource(
                "library",
                "target.wav",
                audioRevision,
            ),
            targetAudioRevision: audioRevision,
            referenceSetHash: "set-1",
            startMs: 13_000,
            endMs: 18_000,
        };
        const transport = {
            submit: jest.fn(async (submission: AnalyzerJobInput) =>
                censorshipAnalyzerJobId(
                    submission.runId,
                    submission.stage,
                    submission.leaseToken,
                ),
            ),
            state: jest.fn().mockResolvedValue(null),
            media: jest.fn(),
        };
        return {
            roots,
            entry,
            transport,
            preview: createCensorshipPreview(transport, roots),
        };
    }

    test("submits exact local bounds, reuses active work and only reads ready matching media", async () => {
        const { entry, preview, transport } = await fixture();
        await expect(preview.get(entry)).resolves.toBeNull();
        expect(transport.media).not.toHaveBeenCalled();
        expect(transport.submit).not.toHaveBeenCalled();

        await expect(preview.enqueue(entry)).resolves.toEqual({
            state: "queued",
            retryAfterSeconds: 1,
        });
        expect(transport.submit).toHaveBeenCalledWith({
            runId: entry.runId,
            stage: "preview",
            algorithmVersion: job.algorithmVersion,
            leaseToken: expect.stringMatching(/^[a-f0-9]{64}$/),
            subject: {
                root: "track_audio",
                relativePath: "draft.wav",
                audioRevision: referenceRevision,
            },
            references: [],
            settings: { startMs: 13_000, endMs: 18_000 },
        });
        const { runId, stage, leaseToken } = transport.submit.mock.calls[0][0];
        const id = censorshipAnalyzerJobId(runId, stage, leaseToken);
        transport.state.mockResolvedValue({ jobId: id, state: "running" });
        await expect(preview.enqueue(entry)).resolves.toEqual({
            state: "queued",
            retryAfterSeconds: 1,
        });
        expect(transport.submit).toHaveBeenCalledTimes(1);
        expect(transport.state.mock.calls).toEqual([[id], [id], [id]]);

        transport.state.mockResolvedValue(readyPreview(id));
        await expect(preview.enqueue(entry)).resolves.toEqual({
            state: "ready",
        });
        expect(transport.media).not.toHaveBeenCalled();
        const clip = Buffer.from([0x49, 0x44, 0x33]);
        transport.media.mockResolvedValueOnce(clip).mockResolvedValueOnce(null);
        await expect(preview.get(entry)).resolves.toEqual(clip);
        await expect(preview.get(entry)).resolves.toBeNull();
        expect(transport.media.mock.calls).toEqual([[id], [id]]);
        expect(transport.submit).toHaveBeenCalledTimes(1);
    });

    test("rejects an aliased submission or completion instead of serving media", async () => {
        const { entry, preview, transport } = await fixture();
        transport.submit.mockResolvedValueOnce("unrelated-id");
        await expect(preview.enqueue(entry)).rejects.toMatchObject({
            code: "ANALYZER_UNAVAILABLE",
        });
        transport.state.mockImplementation(async (id: string) => {
            const ready = readyPreview(id);
            return {
                ...ready,
                result: { ...ready.result, mediaKey: "unrelated-id" },
            };
        });
        await expect(preview.get(entry)).rejects.toMatchObject({
            code: "ANALYZER_UNAVAILABLE",
        });
        expect(transport.media).not.toHaveBeenCalled();
    });

    test.each([
        ["REVISION_MISMATCH", "STALE_INPUT"],
        ["INVALID_MEDIA", "ANALYZER_UNAVAILABLE"],
    ])(
        "maps terminal preview status %s without fetching media",
        async (errorCode, code) => {
            const { entry, preview, transport } = await fixture();
            transport.state.mockImplementation(async (id: string) => ({
                jobId: id,
                state: "error",
                errorCode,
            }));
            await expect(preview.get(entry)).rejects.toMatchObject({ code });
            expect(transport.media).not.toHaveBeenCalled();
        },
    );

    test.each([
        [
            new CensorshipAnalyzerError("ANALYZER_STALE"),
            { code: "STALE_INPUT" },
        ],
        [
            new CensorshipAnalyzerError("ANALYZER_UNAVAILABLE", 2_500),
            { code: "RATE_LIMITED", retryAfterSeconds: 2.5 },
        ],
        [
            new CensorshipAnalyzerError("ANALYZER_UNAVAILABLE"),
            { code: "ANALYZER_UNAVAILABLE" },
        ],
    ] as const)(
        "maps preview transport failure %s to a safe admin error",
        async (error, expected) => {
            const { entry, preview, transport } = await fixture();
            transport.state.mockRejectedValueOnce(error);
            await expect(preview.enqueue(entry)).rejects.toMatchObject(
                expected,
            );
            expect(transport.submit).not.toHaveBeenCalled();
        },
    );

    test("missing reference blocks preview before contacting the analyzer", async () => {
        const { entry, roots, preview, transport } = await fixture();
        await rm(join(roots.track_audio, entry.source.relativePath));
        await expect(preview.get(entry)).rejects.toMatchObject({
            code: "STALE_INPUT",
        });
        expect(transport.state).not.toHaveBeenCalled();
        expect(transport.media).not.toHaveBeenCalled();
    });

    test("discards ready bytes after a same-size target replacement during the media read", async () => {
        const { entry, roots, preview, transport } = await fixture();
        const path = join(roots.library, entry.targetSource.relativePath);
        const original = await stat(path);
        const replacement = join(roots.library, "replacement.wav");
        transport.state.mockImplementation(async (id: string) =>
            readyPreview(id),
        );
        transport.media.mockImplementation(async () => {
            await writeFile(replacement, "swap");
            await utimes(replacement, original.atime, original.mtime);
            await rename(replacement, path);
            return Buffer.from([0x49, 0x44, 0x33]);
        });
        await expect(preview.get(entry)).rejects.toMatchObject({
            code: "STALE_INPUT",
        });
        expect(transport.media).toHaveBeenCalledTimes(1);
    });

    test.each([0, 30_001])(
        "rejects a %d ms window without sidecar work",
        async (lengthMs) => {
            const { entry, preview, transport } = await fixture();
            await expect(
                preview.enqueue({ ...entry, endMs: entry.startMs + lengthMs }),
            ).rejects.toMatchObject({ code: "UNSUPPORTED_INPUT" });
            expect(transport.state).not.toHaveBeenCalled();
            expect(transport.submit).not.toHaveBeenCalled();
        },
    );
});
