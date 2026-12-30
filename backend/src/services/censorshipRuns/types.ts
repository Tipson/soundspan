import type {
    CensorshipEventKind,
    CensorshipMachineDecision,
    CensorshipReferenceKind,
    CensorshipRun,
    CensorshipScanScope,
    CensorshipScanState,
    CensorshipStage,
    Prisma,
} from "@prisma/client";
import { z } from "zod";
import type { CensorshipInputStamp } from "../censorshipLocalInput";

/** A bounded administrative request; IDs are treated as an unordered set. */
export type CensorshipScanInput =
    | {
          scope: "ids";
          trackIds: readonly string[];
          mode: "if_changed" | "force";
      }
    | { scope: "library"; mode: "if_changed" | "force" };

/** Exact comparison selection against the current completed result. */
export type CensorshipCompareInput = {
    baseRunId: string;
    reference:
        | { kind: "library"; trackId: string }
        | { kind: "draft"; versionId: string };
};

/** Observations captured before the compare transaction; path digests are for admission only. */
export type CensorshipCompareAdmission = {
    subject: { stamp: CensorshipInputStamp; pathFingerprint: string };
    reference: { stamp: CensorshipInputStamp; pathFingerprint?: string };
};

/** Safe failure codes suitable for the administrative router. */
export type CensorshipStoreErrorCode =
    | "IDEMPOTENCY_CONFLICT"
    | "ACTIVE_LIBRARY_SCAN"
    | "NOT_FOUND"
    | "STALE_INPUT"
    | "UNSUPPORTED_INPUT";

/** Boundary error with no paths, query internals or evidence. */
export class CensorshipStoreError extends Error {
    constructor(public readonly code: CensorshipStoreErrorCode) {
        super(code);
        this.name = "CensorshipStoreError";
    }
}

/** Identity and persisted batch state returned by create/cancel. */
export type CensorshipScanReceipt = {
    scanId: string;
    state: CensorshipScanState;
};

/** Exact counts derived from item membership and run states. */
export type CensorshipScanCounts = {
    discovered: number;
    queued: number;
    running: number;
    completed: number;
    failed: number;
    skipped: number;
};

/** Administrative progress projection, with no worker-only fields. */
export type CensorshipScanStatus = {
    state: CensorshipScanState;
    scope: CensorshipScanScope;
    discoveryComplete: boolean;
    counts: CensorshipScanCounts;
    createdAt: Date;
    finishedAt: Date | null;
};

/** Progress of a single committed discovery page. */
export type CensorshipScanPage = {
    scanId: string;
    discovered: number;
    discoveryComplete: boolean;
};

/** Minimal Bull payload. Sequence fences an older delivery after SQL redelivery. */
export type CensorshipDelivery = {
    runId: string;
    generation: number;
    stage: CensorshipStage;
    deliverySeq: number;
};

/** Opaque fencing coordinates returned by a successful claim. */
export type CensorshipLease = {
    runId: string;
    generation: number;
    inputRevision: string;
    leaseToken: string;
};

const audioRevision = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const censorshipInputStampSchema = z.object({
    size: z.number().int().positive(),
    modifiedNs: z.string().regex(/^-?\d{1,32}$/),
    changedNs: z.string().regex(/^-?\d{1,32}$/),
    device: z.string().regex(/^\d{1,32}$/),
    inode: z.string().regex(/^\d{1,32}$/),
});
export const censorshipComparePinsSchema = z.strictObject({
    subject: censorshipInputStampSchema,
    reference: censorshipInputStampSchema,
});
const subjectSchema = z.strictObject({
    trackId: z.string(),
    title: z.string(),
    artist: z.string(),
    album: z.string(),
    durationMs: z.number().int().nonnegative(),
    recordingMbid: z.string().nullable(),
    isrc: z.string().nullable(),
    audioRevision: audioRevision.nullable(),
    fileModified: z.string().nullable(),
    fileSize: z.number().int().nullable(),
    pathFingerprint: z.string().nullable(),
});

/** Versioned, path-free SQL snapshot covering an exact declared input set. */
export const censorshipSourceSnapshotSchema = z.strictObject({
    schemaVersion: z.literal(1),
    subject: subjectSchema,
    expectedAudioRevision: audioRevision.nullable(),
    // Older compare receipts may be replayed, but only pinned inputs can be analyzed.
    comparePins: censorshipComparePinsSchema.optional(),
    reference: z
        .discriminatedUnion("kind", [
            z.strictObject({
                kind: z.literal("library"),
                trackId: z.string(),
                subject: subjectSchema,
            }),
            z.strictObject({
                kind: z.literal("draft"),
                trackId: z.string(),
                versionId: z.string(),
            }),
        ])
        .nullable(),
});

/** Runtime-safe shape of `CensorshipRun.sourceSnapshot`. */
export type CensorshipSourceSnapshot = z.infer<
    typeof censorshipSourceSnapshotSchema
>;

/** Durable run plus its newly acquired lease and parsed input snapshot. */
export type ClaimedCensorshipRun = Omit<
    CensorshipRun,
    "leaseToken" | "leaseUntil" | "sourceSnapshot"
> & {
    leaseToken: string;
    leaseUntil: Date;
    sourceSnapshot: CensorshipSourceSnapshot;
};

/** Version and artifact identity of one reference used for a result. */
export type CensorshipFinishReference = {
    kind: CensorshipReferenceKind;
    sourceId?: string;
    locator: Prisma.InputJsonObject;
    contentHash?: string;
    familyId?: string;
    quality?: string;
    fetchedAt?: Date;
    provenance?: Prisma.InputJsonObject;
};

/** Final localized immutable evidence with an index into this result's references. */
export type CensorshipFinishEvent = {
    stableKey: string;
    clusterKey: string;
    kind: CensorshipEventKind;
    isControl?: boolean;
    startMs: number;
    endMs: number;
    uncertaintyMs: number;
    eventScore: number;
    referenceIndex?: number;
    referenceStartMs?: number;
    referenceEndMs?: number;
    evidence: Prisma.InputJsonObject;
    counterEvidence?: Prisma.InputJsonObject;
};

/** Successful analysis. There is deliberately no probability or calibration input. */
export type CensorshipFinishResult = {
    audioRevision: string;
    observedInputs?: Prisma.InputJsonObject;
    priority: number;
    machineDecision: CensorshipMachineDecision;
    reasonCodes: readonly string[];
    coverage?: Prisma.InputJsonObject;
    references?: readonly CensorshipFinishReference[];
    events?: readonly CensorshipFinishEvent[];
};

/** A stable error code and optional external admission deadline for a failed attempt. */
export type CensorshipRunFailure = {
    code: string;
    retryable: boolean;
    retryAfterSeconds?: number;
};

/** An atomic terminal result, changed input, or a stale/duplicate worker. */
export type CensorshipFinishOutcome = "COMPLETED" | "SUPERSEDED" | "LOST_LEASE";

/** An atomic failure result, delayed retry, changed input, or stale/duplicate worker. */
export type CensorshipFailOutcome =
    | "FAILED"
    | "RETRY_WAIT"
    | "SUPERSEDED"
    | "LOST_LEASE";
