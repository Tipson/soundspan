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

it("keeps explicit comparison anchors and both measured durations from the wire", async () => {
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
        events: [],
    };
    const result = {
        schemaVersion: 1,
        stage: "compare",
        durationMs: 7612,
        comparisons: [comparison],
    };
    const fetcher = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValue(json({ jobId: "job-1", state: "done", result }));
    const client = new CensorshipAnalyzerClient(
        "http://analyzer:8000",
        "local-test",
        fetcher,
    );
    await expect(client.state("job-1")).resolves.toMatchObject({ result });
});
