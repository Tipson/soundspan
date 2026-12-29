import { createHash } from "node:crypto";
import {
    CensorshipAnalyzerClient,
    censorshipAnalyzerJobId,
    type AnalyzerJobInput,
} from "../censorshipAnalyzerClient";

const job: AnalyzerJobInput = {
    runId: "run-1",
    stage: "prepare",
    leaseToken: "lease-1",
    algorithmVersion: "rules-v1",
    subject: {
        root: "library",
        relativePath: "fixtures/tone.wav",
        audioRevision: null,
    },
    references: [],
    settings: {},
};

const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
    new Response(JSON.stringify(body), { status, headers });

function mockedClient(...responses: Response[]) {
    const fetcher = jest.fn<
        ReturnType<typeof fetch>,
        Parameters<typeof fetch>
    >();
    for (const response of responses) fetcher.mockResolvedValueOnce(response);
    return {
        client: new CensorshipAnalyzerClient(
            "http://analyzer:8000",
            "local-test",
            fetcher,
        ),
        fetcher,
    };
}

const signalEvent = {
    startMs: 1000,
    endMs: 1100,
    uncertaintyMs: 50,
    strength: 1,
    reasonCode: "TEST_SIGNAL",
    measurements: { score: 0.9 },
} as const;

it("contacts only the configured origin without following redirects", async () => {
    const fetcher = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValue(json({ jobId: "job-1" }, 202));
    const client = new CensorshipAnalyzerClient(
        "http://analyzer.internal:8000",
        "local-test",
        fetcher,
    );
    await expect(client.submit(job)).resolves.toBe("job-1");
    expect(fetcher).toHaveBeenCalledWith(
        "http://analyzer.internal:8000/v1/jobs",
        expect.objectContaining({
            method: "POST",
            redirect: "error",
            headers: {
                "x-internal-secret": "local-test",
                "content-type": "application/json",
            },
            body: JSON.stringify(job),
        }),
    );
    expect(
        () =>
            new CensorshipAnalyzerClient(
                "https://user:pass@example.org",
                "local-test",
                fetcher,
            ),
    ).toThrow();
    expect(
        () =>
            new CensorshipAnalyzerClient(
                "https://example.org/subpath",
                "local-test",
                fetcher,
            ),
    ).toThrow();
    await expect(client.state("../another-route")).rejects.toMatchObject({
        code: "ANALYZER_PROTOCOL",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
});

it("validates typed state and refuses obviously invalid analyzer data", async () => {
    const payload = {
        schemaVersion: 1,
        stage: "prepare",
        audioRevision: `sha256:${"a".repeat(64)}`,
        durationMs: 1200,
    };
    const fetcher = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValueOnce(
            json({ jobId: "job-1", state: "done", result: payload }),
        )
        .mockResolvedValueOnce(
            json({
                jobId: "job-1",
                state: "done",
                result: { ...payload, audioRevision: "not-a-hash" },
            }),
        )
        .mockResolvedValueOnce(
            json({ jobId: "different-job", state: "running" }),
        );
    const client = new CensorshipAnalyzerClient(
        "http://analyzer:8000",
        "local-test",
        fetcher,
    );
    await expect(client.state("job-1")).resolves.toMatchObject({
        result: payload,
    });
    await expect(client.state("job-1")).rejects.toMatchObject({
        code: "ANALYZER_PROTOCOL",
    });
    await expect(client.state("job-1")).rejects.toMatchObject({
        code: "ANALYZER_PROTOCOL",
    });
});

it("normalizes throttling and never returns remote errors with internal details", async () => {
    const fetcher = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValueOnce(
            json({ error: "private path" }, 429, { "retry-after": "120" }),
        )
        .mockRejectedValueOnce(new Error("private path"));
    const client = new CensorshipAnalyzerClient(
        "http://analyzer:8000",
        "local-test",
        fetcher,
    );
    await expect(client.submit(job)).rejects.toMatchObject({
        code: "ANALYZER_UNAVAILABLE",
        retryAfterMs: 120_000,
        message: "ANALYZER_UNAVAILABLE",
    });
    await expect(client.submit(job)).rejects.toMatchObject({
        code: "ANALYZER_UNAVAILABLE",
        message: "ANALYZER_UNAVAILABLE",
    });
});

it("bounds preview bytes and handles an evicted clip without falling back", async () => {
    const fetcher = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(
            new Response(new Uint8Array([0x49, 0x44, 0x33]), {
                headers: { "content-type": "audio/mpeg" },
            }),
        )
        .mockResolvedValueOnce(
            new Response(new Uint8Array(2 * 1024 * 1024 + 1), {
                headers: { "content-type": "audio/mpeg" },
            }),
        );
    const client = new CensorshipAnalyzerClient(
        "http://analyzer:8000",
        "local-test",
        fetcher,
    );
    await expect(client.media("job-1")).resolves.toBeNull();
    await expect(client.media("job-1")).resolves.toEqual(
        Buffer.from([0x49, 0x44, 0x33]),
    );
    await expect(client.media("job-1")).rejects.toMatchObject({
        code: "ANALYZER_PROTOCOL",
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
});

it("derives stable job IDs for stateless preview lookups", () => {
    const expected = createHash("sha256")
        .update('["run-1","preview","lease-1"]')
        .digest("hex");
    expect(censorshipAnalyzerJobId("run-1", "preview", "lease-1")).toBe(
        expected,
    );
});

it("keeps explicit comparison anchors and rejects inverted reference event bounds", async () => {
    const pairedEvent = {
        ...signalEvent,
        kind: "VERSION_DIFFERENCE",
        referenceStartMs: 1200,
        referenceEndMs: 1300,
    };
    const comparison = {
        referenceIndex: 0,
        referenceDurationMs: 7600,
        identity: "corroborated_audio",
        alignedMs: 7560,
        anchors: [{ targetMs: 1500, referenceMs: 1512, similarity: 0.96 }],
        offsetMs: 12,
        drift: 0.001,
        medianErrorMs: 8,
        mapping: [{ startMs: 0, endMs: 7510, drift: 0.001, offsetMs: 12 }],
        events: [pairedEvent],
    };
    const result = {
        schemaVersion: 1,
        stage: "compare",
        durationMs: 7612,
        comparisons: [comparison],
    };
    const invalid = {
        ...result,
        comparisons: [
            {
                ...comparison,
                events: [{ ...pairedEvent, referenceEndMs: 1199 }],
            },
        ],
    };
    const { client } = mockedClient(
        json({ jobId: "job-1", state: "done", result }),
        json({ jobId: "job-1", state: "done", result: invalid }),
    );
    await expect(client.state("job-1")).resolves.toMatchObject({ result });
    await expect(client.state("job-1")).rejects.toMatchObject({
        code: "ANALYZER_PROTOCOL",
    });
});

it("validates quick event bounds and requires a result for a completed job", async () => {
    const event = { ...signalEvent, kind: "BLEEP" };
    const result = {
        schemaVersion: 1,
        stage: "quick",
        durationMs: 2000,
        events: [event],
    };
    const { client } = mockedClient(
        json({ jobId: "job-1", state: "done", result }),
        json({
            jobId: "job-1",
            state: "done",
            result: { ...result, events: [{ ...event, endMs: event.startMs }] },
        }),
        json({ jobId: "job-1", state: "done" }),
    );
    await expect(client.state("job-1")).resolves.toMatchObject({ result });
    await expect(client.state("job-1")).rejects.toMatchObject({
        code: "ANALYZER_PROTOCOL",
    });
    await expect(client.state("job-1")).rejects.toMatchObject({
        code: "ANALYZER_PROTOCOL",
    });
});

it("reads evicted status as missing and sends only bounded DELETE for cancellation", async () => {
    const missingStatus = new Response("synthetic status", { status: 404 });
    const canceled = new Response("synthetic ack", { status: 202 });
    const missingCancel = new Response("synthetic missing", { status: 404 });
    const { client, fetcher } = mockedClient(
        missingStatus,
        canceled,
        missingCancel,
    );
    await expect(client.state("job-1")).resolves.toBeNull();
    await expect(client.cancel("job-1")).resolves.toBeUndefined();
    await expect(client.cancel("job-1")).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [index, method] of ["GET", "DELETE", "DELETE"].entries()) {
        expect(fetcher).toHaveBeenNthCalledWith(
            index + 1,
            "http://analyzer:8000/v1/jobs/job-1",
            {
                method,
                redirect: "error",
                cache: "no-store",
                headers: { "x-internal-secret": "local-test" },
                signal: expect.any(AbortSignal),
            },
        );
    }
    expect(
        [missingStatus, canceled, missingCancel].every(
            (response) => response.bodyUsed,
        ),
    ).toBe(true);
});

it("forwards caller abort to the scoped fetch without leaking the underlying reason", async () => {
    const controller = new AbortController();
    const abortReason = new Error("synthetic internal details");
    const fetcher = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(
        async (_url, init) => {
            controller.abort(abortReason);
            init?.signal?.throwIfAborted();
            return json({ jobId: "job-1", state: "running" });
        },
    );
    const client = new CensorshipAnalyzerClient(
        "http://analyzer:8000",
        "local-test",
        fetcher,
    );
    await expect(
        client.state("job-1", controller.signal),
    ).rejects.toMatchObject({
        code: "ANALYZER_UNAVAILABLE",
        message: "ANALYZER_UNAVAILABLE",
    });
    const requestSignal = fetcher.mock.calls[0][1]?.signal;
    expect(requestSignal).not.toBe(controller.signal);
    expect(requestSignal?.reason).toBe(abortReason);
});

it.each([
    [409, "ANALYZER_STALE"],
    [401, "ANALYZER_PROTOCOL"],
    [503, "ANALYZER_UNAVAILABLE"],
])("sanitizes and discards error response %d", async (status, code) => {
    const errorResponse = json({ message: "synthetic private detail" }, status);
    const { client } = mockedClient(errorResponse);
    await expect(client.submit(job)).rejects.toMatchObject({
        code,
        message: code,
        retryAfterMs: 0,
    });
    expect(errorResponse.bodyUsed).toBe(true);
});

it("accepts HTTP-date retry hints, clamps long delays, and ignores invalid or expired hints", async () => {
    const now = Date.parse("2030-01-01T00:00:00Z");
    const clock = jest.spyOn(Date, "now").mockReturnValue(now);
    try {
        const { client } = mockedClient(
            ...[
                new Date(now + 3_000).toUTCString(),
                "999999999",
                "invalid date",
                new Date(now - 3_000).toUTCString(),
            ].map((hint) => json(null, 503, { "retry-after": hint })),
        );
        for (const retryAfterMs of [3_000, 604_800_000, 0, 0]) {
            await expect(client.submit(job)).rejects.toMatchObject({
                code: "ANALYZER_UNAVAILABLE",
                retryAfterMs,
            });
        }
    } finally {
        clock.mockRestore();
    }
});

it("rejects an oversized advertised JSON body before decoding it and releases the reader", async () => {
    const oversized = json({ jobId: "job-1" }, 202, {
        "content-length": String(4 * 1024 * 1024 + 1),
    });
    const { client } = mockedClient(oversized);
    await expect(client.submit(job)).rejects.toMatchObject({
        code: "ANALYZER_PROTOCOL",
    });
    expect(oversized.bodyUsed).toBe(true);
    expect(oversized.body?.locked).toBe(false);
});

it("refuses non-audio and empty clips, and sanitizes an interrupted audio body", async () => {
    const wrongType = json({ unexpected: "body" }, 200, {
        "content-type": "application/json",
    });
    const audio = { headers: { "content-type": "audio/mpeg" } };
    const interrupted = new Response(
        new ReadableStream({
            start(stream) {
                stream.error(new Error("synthetic body read error"));
            },
        }),
        audio,
    );
    const { client } = mockedClient(
        wrongType,
        new Response(null, audio),
        interrupted,
    );
    await expect(client.media("job-1")).rejects.toMatchObject({
        code: "ANALYZER_PROTOCOL",
    });
    expect(wrongType.bodyUsed).toBe(true);
    await expect(client.media("job-1")).rejects.toMatchObject({
        code: "ANALYZER_PROTOCOL",
    });
    await expect(client.media("job-1")).rejects.toMatchObject({
        code: "ANALYZER_UNAVAILABLE",
        message: "ANALYZER_UNAVAILABLE",
    });
    expect(interrupted.body?.locked).toBe(false);
});
