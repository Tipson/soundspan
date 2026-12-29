import { toSearchParams, type ApiClientConstructor } from "./core";

/** Durable analysis job states. */
export type CensorshipJobState =
    | "QUEUED"
    | "RUNNING"
    | "RETRY_WAIT"
    | "COMPLETED"
    | "FAILED"
    | "SUPERSEDED"
    | "CANCELLED";
/** Automated outcome; independent of manual verification. */
export type CensorshipDecision = "SUSPECTED" | "NO_FINDINGS" | "INSUFFICIENT";
/** Manual track-wide verdicts. */
export type CensorshipTrackLabel =
    | "CENSORED"
    | "NO_CENSORSHIP"
    | "DIFFERENT_VERSION"
    | "UNDETERMINED";
/** Manual labels for individual events, not the overall track. */
export type CensorshipEventLabel =
    | "MUTED"
    | "BLEEPED"
    | "REVOICED"
    | "CUT"
    | "MASKED"
    | "WORD_PRESENT"
    | "ARTISTIC_EFFECT"
    | "DIFFERENT_VERSION"
    | "UNCLEAR";
/** Types of automated signals. */
export type CensorshipKind =
    | "BLEEP"
    | "MUTE_MIX"
    | "MASK_OR_VOCAL_MUTE"
    | "CUT_OR_INSERT"
    | "REVOICED"
    | "TEXT_DIFFERENCE"
    | "VERSION_DIFFERENCE";
/** Selection scope, with a separate command for the entire library. */
export type CensorshipScanInput = (
    | { scope: "ids"; trackIds: readonly string[] }
    | { scope: "library" }
) & { mode: "if_changed" | "force" };
/** State and discovery progress of an analysis batch. */
export interface CensorshipScan {
    state: CensorshipJobState;
    scope: "IDS" | "LIBRARY" | "COMPARE";
    discoveryComplete: boolean;
    counts: {
        discovered: number;
        queued: number;
        running: number;
        completed: number;
        failed: number;
        skipped: number;
    };
    createdAt: string;
    finishedAt: string | null;
}
/** Acknowledgment for creating or cancelling a batch. */
export interface CensorshipScanReceipt {
    scanId: string;
    state: CensorshipJobState;
}
/** Server filter for manual review state. */
export type CensorshipReviewState = "UNREVIEWED" | "REVIEWED";
/** Supported server-side ordering of the results page. */
export type CensorshipSort =
    | "priority_desc"
    | "probability_desc"
    | "updated_desc";
/** Filters and opaque cursor for the admin track list. */
export interface CensorshipQuery {
    q?: string;
    jobState?: CensorshipJobState;
    decision?: CensorshipDecision;
    reviewState?: CensorshipReviewState;
    kind?: CensorshipKind;
    minPriority?: number;
    minProbability?: number;
    sort?: CensorshipSort;
    limit?: number;
    cursor?: string;
}
/** Summary of one local track and its latest result. */
export interface CensorshipListItem {
    trackId: string;
    title: string;
    artist: string;
    album: string;
    jobState: CensorshipJobState | null;
    machineDecision: CensorshipDecision | null;
    priority: number | null;
    pCensored: number | null;
    calibrationId: string | null;
    checkedWindows: number | null;
    candidateWindows: number | null;
    firstEventMs: number | null;
    reviewState: CensorshipReviewState;
    trackVerdict: CensorshipTrackLabel | null;
    stale: boolean;
}
/** Cursor page returned by the administrative listing. */
export interface CensorshipPage {
    items: CensorshipListItem[];
    nextCursor: string | null;
}
/** Optional stage measurements, in the units reported by the server. */
export interface CensorshipCoverage {
    audioDurationMs?: number | null;
    dspAnalyzedMs?: number | null;
    asrAnalyzedMs?: number | null;
    expectedTokenCount?: number | null;
    matchedExpectedTokens?: number | null;
    reliableAnchorCount?: number | null;
    pairedAlignedMs?: number | null;
    checkedWindows?: number | null;
    candidateWindows?: number | null;
    profile?: string | null;
    missingSources?: string[];
}
/** The safe subset of job metadata needed by the detail view. */
export interface CensorshipRun {
    id: string;
    state: CensorshipJobState;
    stage?: string | null;
    machineDecision: CensorshipDecision | null;
    priority: number | null;
    pCensored: number | null;
    calibrationId: string | null;
    coverage: CensorshipCoverage | null;
    reasonCodes: string[];
    lastErrorCode?: string | null;
}
/** A diagnostic interval; target and reference times are independent. */
export interface CensorshipEvent {
    id: string;
    kind: CensorshipKind;
    isControl: boolean;
    startMs: number;
    endMs: number;
    uncertaintyMs: number;
    referenceId: string | null;
    referenceStartMs: number | null;
    referenceEndMs: number | null;
    eventScore: number;
    evidence: unknown;
    counterEvidence: unknown;
    reviewLabel: CensorshipEventLabel | null;
}
/** Source record without paths or external audio addresses. */
export interface CensorshipReference {
    id: string;
    kind:
        | "AUDIO_LIBRARY"
        | "AUDIO_DRAFT"
        | "LYRICS_LRCLIB"
        | "LYRICS_EMBEDDED"
        | "LYRICS_PROVIDED"
        | "REPORT_HINT";
    sourceId?: string | null;
    familyId?: string | null;
    quality?: string | null;
    fetchedAt?: string | null;
}
/** Detail view for an exact local track. */
export interface CensorshipTrack {
    target: {
        source: "library";
        trackId: string;
        title: string;
        artist: string;
        album: string;
        durationMs: number;
    };
    latestRun: CensorshipRun | null;
    resultRun: CensorshipRun | null;
    stale: boolean;
    staleReasons: string[];
    reviewRevision: number;
    trackVerdict: CensorshipTrackLabel | null;
    events: CensorshipEvent[];
    references: CensorshipReference[];
}
/** A revision-checked, scope-specific review mutation. */
export type CensorshipReview = (
    | { scope: "TRACK"; label: CensorshipTrackLabel }
    | { scope: "EVENT"; eventId: string; label: CensorshipEventLabel }
) & { runId: string; expectedReviewRevision: number; note?: string };
/** A local reference identified by a catalog ID or an exact draft UUID. */
export type CensorshipReferenceChoice =
    | { kind: "library"; trackId: string }
    | { kind: "draft"; versionId: string };
/** The two clip sources known to the server. */
export type CensorshipPreviewSide = "target" | "reference";
/** Status after the request to prepare a short preview. */
export type CensorshipPreviewReceipt =
    | { state: "queued"; retryAfterSeconds: number }
    | { state: "ready" };

const root = "/admin/censorship";
const readOptions = {
    cache: "no-store",
    retryOnTimeout: false,
    silent404: true,
} as const;
function exactId(value: string) {
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(value))
        throw new Error("Invalid censorship identifier");
    return value;
}
const trackPath = (trackId: string) => `${root}/tracks/${exactId(trackId)}`;
const previewPath = (runId: string, eventId: string) =>
    `${root}/runs/${exactId(runId)}/events/${exactId(eventId)}/preview`;
const mutation = (body: object, key?: string, signal?: AbortSignal) => ({
    ...readOptions,
    method: "POST",
    body: JSON.stringify(body),
    headers: key ? { "Idempotency-Key": key } : undefined,
    signal,
});

/** Read the stable code in the standard JSON error envelope. */
export function censorshipErrorCode(error: unknown): string | undefined {
    if (!(error instanceof Error) || !("data" in error)) return;
    const data = error.data;
    if (
        data &&
        typeof data === "object" &&
        "code" in data &&
        typeof data.code === "string"
    )
        return data.code;
}

/** Add private censorship analysis, review, and preview operations. */
export function WithCensorship<TBase extends ApiClientConstructor>(
    Base: TBase,
) {
    abstract class CensorshipApi extends Base {
        /** Launch analysis; the caller owns the idempotency key. */
        startCensorshipScan(
            body: CensorshipScanInput,
            key: string,
            signal?: AbortSignal,
        ) {
            return this.request<CensorshipScanReceipt>(
                `${root}/scans`,
                mutation(body, key, signal),
            );
        }
        /** Count progress for one scan. */
        getCensorshipScan(scanId: string, signal?: AbortSignal) {
            return this.request<CensorshipScan>(
                `${root}/scans/${exactId(scanId)}`,
                { ...readOptions, signal },
            );
        }
        /** Cancel an analysis batch, leaving other consumers to the server. */
        cancelCensorshipScan(scanId: string, signal?: AbortSignal) {
            return this.request<CensorshipScanReceipt>(
                `${root}/scans/${exactId(scanId)}`,
                { ...readOptions, method: "DELETE", signal },
            );
        }
        /** List results without caching editor data. */
        listCensorshipTracks(query: CensorshipQuery, signal?: AbortSignal) {
            const minProbability = query.minProbability
                ?.toFixed(15)
                .replace(/\.?0+$/, "");
            return this.request<CensorshipPage>(
                `${root}/tracks?${toSearchParams({ ...query, minProbability })}`,
                { ...readOptions, signal },
            );
        }
        /** Read the current report for an exact track ID. */
        getCensorshipTrack(trackId: string, signal?: AbortSignal) {
            return this.request<CensorshipTrack>(trackPath(trackId), {
                ...readOptions,
                signal,
            });
        }
        /** Save either a track verdict or an event label. */
        saveCensorshipReview(
            trackId: string,
            review: CensorshipReview,
            key: string,
            signal?: AbortSignal,
        ) {
            return this.request<{ reviewId: string; reviewRevision: number }>(
                `${trackPath(trackId)}/reviews`,
                mutation(review, key, signal),
            );
        }
        /** Recompare against a selected local track or draft. */
        compareCensorshipTrack(
            trackId: string,
            baseRunId: string,
            reference: CensorshipReferenceChoice,
            key: string,
            signal?: AbortSignal,
        ) {
            return this.request<{ runId: string }>(
                `${trackPath(trackId)}/compare`,
                mutation({ baseRunId, reference }, key, signal),
            );
        }
        /** Fetch bounded MP3 bytes with interactive auth, not an audio URL. */
        getCensorshipPreview(
            runId: string,
            eventId: string,
            side: CensorshipPreviewSide,
            signal?: AbortSignal,
        ) {
            return this.requestBlob(
                `${previewPath(runId, eventId)}?${toSearchParams({ side })}`,
                "audio/mpeg",
                2 * 1024 * 1024,
                signal,
            );
        }
        /** Ask the server to prepare a preview once when it is missing. */
        prepareCensorshipPreview(
            runId: string,
            eventId: string,
            side: CensorshipPreviewSide,
            signal?: AbortSignal,
        ) {
            return this.request<CensorshipPreviewReceipt>(
                previewPath(runId, eventId),
                mutation({ side }, undefined, signal),
            );
        }
    }
    return CensorshipApi;
}
