import { createHash } from "node:crypto";
import { z } from "zod";

const MAX_JSON = 4 * 1024 * 1024;
const MAX_CLIP = 2 * 1024 * 1024;
const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;
const operationTimeoutMs = 12_000;
const ms = z.number().int().min(0).max(3_600_000);
const finite = z.number().finite();
const ratio = finite.min(0).max(1);
const revision = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const code = z.string().regex(/^[A-Z][A-Z_0-9]{0,80}$/);
const stage = z.enum(["prepare", "quick", "asr", "compare", "preview"]);
const duration = ms.positive();

const signalFields = {
    startMs: ms,
    endMs: ms,
    uncertaintyMs: ms,
    strength: z.union([z.literal(0.5), z.literal(1)]),
    reasonCode: code,
    measurements: z.record(
        z.string().max(80),
        z.union([
            z.number().finite(),
            z.boolean(),
            z.string().max(100),
            z.null(),
        ]),
    ),
};
const quickEvent = z
    .object({
        ...signalFields,
        kind: z.enum([
            "BLEEP",
            "MUTE_MIX",
            "CUT_OR_INSERT",
            "MASK_OR_VOCAL_MUTE",
        ]),
    })
    .refine((value) => value.endMs > value.startMs);
const comparedEvent = z
    .object({
        ...signalFields,
        kind: z.literal("VERSION_DIFFERENCE"),
        referenceStartMs: ms,
        referenceEndMs: ms,
    })
    .refine(
        (value) =>
            value.endMs > value.startMs &&
            value.referenceEndMs > value.referenceStartMs,
    );

const version = { schemaVersion: z.literal(1) };
const resultSchema = z.discriminatedUnion("stage", [
    z.object({
        ...version,
        stage: z.literal("prepare"),
        audioRevision: revision,
        durationMs: duration,
    }),
    z.object({
        ...version,
        stage: z.literal("quick"),
        durationMs: duration,
        events: z.array(quickEvent).max(1000),
    }),
    z.object({
        ...version,
        stage: z.literal("compare"),
        durationMs: duration,
        comparisons: z
            .array(
                z.object({
                    referenceIndex: z.number().int().min(0).max(1),
                    referenceDurationMs: duration,
                    identity: z.enum(["metadata_only", "corroborated_audio"]),
                    alignedMs: ms,
                    anchors: z
                        .array(
                            z.object({
                                targetMs: ms,
                                referenceMs: ms,
                                similarity: ratio,
                            }),
                        )
                        .max(2_000),
                    drift: finite.nullable(),
                    offsetMs: finite.nullable(),
                    medianErrorMs: finite.nonnegative().nullable(),
                    mapping: z
                        .array(
                            z.object({
                                startMs: ms,
                                endMs: ms,
                                drift: finite,
                                offsetMs: finite,
                            }),
                        )
                        .max(40),
                    events: z.array(comparedEvent).max(1000),
                }),
            )
            .max(2),
    }),
    z.object({
        ...version,
        stage: z.literal("asr"),
        durationMs: duration.nullable(),
        status: z.enum(["ready", "deferred"]),
        reasonCode: code.nullable(),
        words: z
            .array(
                z.object({
                    startMs: ms,
                    endMs: ms,
                    text: z.string().max(200),
                    probability: ratio,
                    segmentIndex: z.number().int().nonnegative(),
                }),
            )
            .max(15_000),
        segments: z
            .array(
                z.object({
                    startMs: ms,
                    endMs: ms,
                    avgLogProb: finite,
                    medianWordProbability: ratio.nullable(),
                    reliable: z.boolean(),
                }),
            )
            .max(2_000),
        language: z.string().max(20).nullable(),
        languageProbability: ratio.nullable(),
        modelVersion: z.string().max(256).nullable(),
    }),
    z.object({
        ...version,
        stage: z.literal("preview"),
        startMs: ms,
        endMs: ms,
        mediaKey: z.string().regex(JOB_ID),
    }),
]);

const idSchema = z.object({ jobId: z.string().regex(JOB_ID) });
const jobSchema = idSchema
    .extend({
        state: z.enum(["queued", "running", "done", "error"]),
        result: resultSchema.nullish(),
        errorCode: code.nullish(),
    })
    .refine((value) => value.state !== "done" || value.result != null);

/** Local roots understood by the analyzer; file locations are derived from authorized database records. */
export interface AnalyzerLocator {
    root: "library" | "track_audio";
    relativePath: string;
    audioRevision: string | null;
}

/** Internal analysis stage with an independently validated input locator. */
export type AnalyzerStage = z.infer<typeof stage>;

/** Sent only to the configured analyzer, never through a public HTTP response. */
export interface AnalyzerJobInput {
    runId: string;
    stage: AnalyzerStage;
    algorithmVersion: string;
    leaseToken: string;
    subject: AnalyzerLocator;
    references: AnalyzerLocator[];
    settings: { startMs?: number; endMs?: number };
}

/** A bounded, runtime-validated analyzer result. */
export type AnalyzerResult = z.infer<typeof resultSchema>;

/** Stable transport or protocol failure without remote response bodies or paths. */
export class CensorshipAnalyzerError extends Error {
    constructor(
        readonly code:
            | "ANALYZER_PROTOCOL"
            | "ANALYZER_UNAVAILABLE"
            | "ANALYZER_STALE",
        readonly retryAfterMs = 0,
    ) {
        super(code);
    }
}

/** Rebuild the analyzer key for stateless lookup from a separately validated request. */
export function censorshipAnalyzerJobId(
    runId: string,
    operation: AnalyzerStage,
    leaseToken: string,
): string {
    return createHash("sha256")
        .update(JSON.stringify([runId, operation, leaseToken]))
        .digest("hex");
}

function parseRetryAfter(header: string | null): number {
    if (!header || header.length > 200) return 0;
    const durationMs = /^\d+$/.test(header)
        ? Number(header) * 1000
        : Date.parse(header) - Date.now();
    return Number.isFinite(durationMs)
        ? Math.min(7 * 24 * 3_600_000, Math.max(0, durationMs))
        : 0;
}

async function boundedBody(
    response: Response,
    maxBytes: number,
): Promise<Buffer> {
    const reader = response.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
        if (Number(response.headers.get("content-length")) > maxBytes) {
            throw new CensorshipAnalyzerError("ANALYZER_PROTOCOL");
        }
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done) return Buffer.concat(chunks, bytes);
            bytes += chunk.value.byteLength;
            if (bytes > maxBytes)
                throw new CensorshipAnalyzerError("ANALYZER_PROTOCOL");
            chunks.push(Buffer.from(chunk.value));
        }
    } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}

/** Narrow transport to one administrator-configured analyzer HTTP origin. */
export class CensorshipAnalyzerClient {
    private readonly origin: string;

    constructor(
        baseUrl: string,
        private readonly secret: string,
        private readonly fetcher: typeof fetch = fetch,
    ) {
        const url = new URL(baseUrl);
        if (
            (url.protocol !== "http:" && url.protocol !== "https:") ||
            url.pathname !== "/" ||
            url.search ||
            url.hash ||
            url.username ||
            url.password ||
            !secret ||
            !/^[\x21-\x7e]+$/.test(secret)
        )
            throw new CensorshipAnalyzerError("ANALYZER_PROTOCOL");
        this.origin = url.origin;
    }

    private jobPath(jobId: string): string {
        if (!JOB_ID.test(jobId))
            throw new CensorshipAnalyzerError("ANALYZER_PROTOCOL");
        return `/v1/jobs/${jobId}`;
    }

    private async request(
        path: string,
        method: string,
        signal?: AbortSignal,
        body?: AnalyzerJobInput,
    ) {
        const deadline = AbortSignal.timeout(operationTimeoutMs);
        try {
            return await this.fetcher(`${this.origin}${path}`, {
                method,
                redirect: "error",
                cache: "no-store",
                signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
                headers: {
                    "x-internal-secret": this.secret,
                    ...(body ? { "content-type": "application/json" } : {}),
                },
                ...(body ? { body: JSON.stringify(body) } : {}),
            });
        } catch {
            throw new CensorshipAnalyzerError("ANALYZER_UNAVAILABLE");
        }
    }

    private async checked(
        response: Response,
        accepted: number[],
    ): Promise<void> {
        if (accepted.includes(response.status)) return;
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 409)
            throw new CensorshipAnalyzerError("ANALYZER_STALE");
        if (response.status >= 500 || response.status === 429) {
            throw new CensorshipAnalyzerError(
                "ANALYZER_UNAVAILABLE",
                parseRetryAfter(response.headers.get("retry-after")),
            );
        }
        throw new CensorshipAnalyzerError("ANALYZER_PROTOCOL");
    }

    private async readJson<T>(
        response: Response,
        schema: z.ZodType<T>,
    ): Promise<T> {
        const data = await this.readBytes(response, MAX_JSON);
        try {
            return schema.parse(JSON.parse(data.toString("utf8")));
        } catch {
            throw new CensorshipAnalyzerError("ANALYZER_PROTOCOL");
        }
    }

    private async readBytes(response: Response, cap: number): Promise<Buffer> {
        try {
            return await boundedBody(response, cap);
        } catch (error) {
            if (error instanceof CensorshipAnalyzerError) throw error;
            throw new CensorshipAnalyzerError("ANALYZER_UNAVAILABLE");
        }
    }

    /** Admit or return an existing job for the exact internal key. */
    async submit(
        body: AnalyzerJobInput,
        signal?: AbortSignal,
    ): Promise<string> {
        const response = await this.request("/v1/jobs", "POST", signal, body);
        await this.checked(response, [200, 202]);
        return (await this.readJson(response, idSchema)).jobId;
    }

    /** Read one job; an evicted job returns null. */
    async state(jobId: string, signal?: AbortSignal) {
        const response = await this.request(this.jobPath(jobId), "GET", signal);
        await this.checked(response, [200, 404]);
        if (response.status === 404) {
            await response.body?.cancel().catch(() => undefined);
            return null;
        }
        const state = await this.readJson(response, jobSchema);
        if (state.jobId !== jobId)
            throw new CensorshipAnalyzerError("ANALYZER_PROTOCOL");
        return state;
    }

    /** Request best-effort cancellation; there is no remote audio fallback. */
    async cancel(jobId: string, signal?: AbortSignal): Promise<void> {
        const response = await this.request(
            this.jobPath(jobId),
            "DELETE",
            signal,
        );
        await this.checked(response, [200, 202, 204, 404]);
        await response.body?.cancel().catch(() => undefined);
    }

    /** Read a ready bounded preview clip, or null when no exact clip exists. */
    async media(jobId: string, signal?: AbortSignal): Promise<Buffer | null> {
        const response = await this.request(
            `${this.jobPath(jobId)}/media`,
            "GET",
            signal,
        );
        await this.checked(response, [200, 404]);
        if (response.status === 404) {
            await response.body?.cancel().catch(() => undefined);
            return null;
        }
        if (
            response.headers.get("content-type")?.split(";")[0] !== "audio/mpeg"
        ) {
            await response.body?.cancel().catch(() => undefined);
            throw new CensorshipAnalyzerError("ANALYZER_PROTOCOL");
        }
        const bytes = await this.readBytes(response, MAX_CLIP);
        if (!bytes.length)
            throw new CensorshipAnalyzerError("ANALYZER_PROTOCOL");
        return bytes;
    }
}
