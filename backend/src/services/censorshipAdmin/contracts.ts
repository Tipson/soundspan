import type { z } from "zod";
import type { CensorshipInputStamp } from "../censorshipLocalInput";
import type {
    comparisonSchema,
    eventKind,
    eventLabel,
    jobState,
    listSchema,
    machineDecision,
    previewSchema,
    reviewSchema,
    reviewState,
    scanInputSchema,
    trackLabel,
} from "./schemas";

/** Validated route inputs and result DTOs, with no private file locators. */
export type ScanInput = z.infer<typeof scanInputSchema>;
export type ComparisonInput = z.infer<typeof comparisonSchema>;
export type ListInput = z.infer<typeof listSchema>;
export type ReviewInput = z.infer<typeof reviewSchema>;
export type PreviewSide = z.infer<typeof previewSchema>["side"];

type ActorKey = { actorUserId: string; requestKey: string };
type ScanMutationResult = { scanId: string; state: string };
type ScanProgress = {
    state: string;
    scope: string;
    discoveryComplete: boolean;
    counts: Record<
        | "discovered"
        | "queued"
        | "running"
        | "completed"
        | "failed"
        | "skipped",
        number
    >;
    createdAt: Date;
    finishedAt: Date | null;
};

/** Existing run-store operations; the admin router never persists jobs. */
export interface AdminCensorshipScans {
    createScan(input: ActorKey & ScanInput): Promise<ScanMutationResult>;
    getScan(scanId: string): Promise<ScanProgress | null>;
    cancelScan(scanId: string): Promise<ScanMutationResult | null>;
    compare(
        input: ActorKey & ComparisonInput & { trackId: string },
    ): Promise<{ runId: string }>;
}

type TrackLabel = z.infer<typeof trackLabel>;
type EventLabel = z.infer<typeof eventLabel>;
type JobState = z.infer<typeof jobState>;
type Decision = z.infer<typeof machineDecision>;
type TargetDto = {
    source: "library";
    trackId: string;
    title: string;
    artist: string;
    album: string;
    durationMs: number;
};
type RunDto = {
    id: string;
    state: JobState;
    stage: string;
    priority: number | null;
    pCensored: number | null;
    machineDecision: Decision | null;
    calibrationId: string | null;
    coverage: unknown;
    reasonCodes: string[];
    lastErrorCode: string | null;
    createdAt: Date;
    startedAt: Date | null;
    finishedAt: Date | null;
};
type ReferenceDto = {
    id: string;
    kind: string;
    sourceId: string | null;
    familyId: string | null;
    quality: string | null;
    fetchedAt: Date | null;
};
type EventDto = {
    id: string;
    kind: z.infer<typeof eventKind>;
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
    reviewLabel: EventLabel | null;
};

/** Public representation of a detector target and one result (possibly historical). */
export type TrackDetail = {
    target: TargetDto;
    latestRun: RunDto | null;
    resultRun: RunDto | null;
    stale: boolean;
    staleReasons: string[];
    reviewRevision: number;
    trackVerdict: TrackLabel | null;
    events: EventDto[];
    references: ReferenceDto[];
};

/** One result row for the chosen catalog filters and sort. */
export type TrackListItem = Omit<TargetDto, "source" | "durationMs"> & {
    jobState: JobState | null;
    machineDecision: Decision | null;
    priority: number | null;
    pCensored: number | null;
    calibrationId: string | null;
    checkedWindows: number | null;
    candidateWindows: number | null;
    firstEventMs: number | null;
    reviewState: z.infer<typeof reviewState>;
    trackVerdict: TrackLabel | null;
    stale: boolean;
};

/** Internal media locator. Relative path is resolved from the API-approved root only. */
export type VerifiedLocalSource = {
    root: "library" | "track_audio";
    relativePath: string;
    audioRevision: string;
    observedInput: CensorshipInputStamp;
};

/** Internal preview handoff. Never serialize this to a route response. */
export type VerifiedPreview = {
    runId: string;
    eventId: string;
    side: PreviewSide;
    source: VerifiedLocalSource;
    targetSource: VerifiedLocalSource;
    startMs: number;
    endMs: number;
    targetAudioRevision: string;
    referenceSetHash: string;
};

/** Catalog enforces ownership and current revision independent of transport. */
export interface AdminCensorshipCatalog {
    list(
        input: ListInput,
    ): Promise<{ items: TrackListItem[]; nextCursor: string | null }>;
    detail(trackId: string, runId?: string): Promise<TrackDetail | null>;
    review(
        input: ActorKey & ReviewInput & { trackId: string },
    ): Promise<{ reviewId: string; reviewRevision: number }>;
    authorizePreview(
        runId: string,
        eventId: string,
        side: PreviewSide,
    ): Promise<VerifiedPreview>;
}

/** Local, authenticated preview queue/cache only; it must recheck the file revision when generating. */
export interface AdminCensorshipPreview {
    get(input: VerifiedPreview): Promise<Buffer | null>;
    enqueue(
        input: VerifiedPreview,
    ): Promise<
        { state: "queued"; retryAfterSeconds: number } | { state: "ready" }
    >;
}
