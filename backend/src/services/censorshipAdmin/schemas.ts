import { z } from "zod";

/** Exact IDs; never normalize a catalog identifier or treat it as a locator. */
export const exactId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
/** Idempotency namespace shared by planner and API, canonicalized as a UUID. */
export const requestKeySchema = z.uuid().transform((key) => key.toLowerCase());

const mode = z.enum(["if_changed", "force"]);
/** Scan request contract. A repeated ID isn't a different catalog input. */
export const scanInputSchema = z.discriminatedUnion("scope", [
    z.strictObject({
        scope: z.literal("ids"),
        trackIds: z
            .array(exactId)
            .min(1)
            .max(100)
            .refine((ids) => new Set(ids).size === ids.length),
        mode,
    }),
    z.strictObject({ scope: z.literal("library"), mode }),
]);

/** Only local catalog files or current drafts can be explicitly compared. */
export const comparisonSchema = z.strictObject({
    baseRunId: exactId,
    reference: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("library"), trackId: exactId }),
        z.strictObject({ kind: z.literal("draft"), versionId: z.uuidv4() }),
    ]),
});

/** Independent hand-applied label enums (track verdicts and event labels). */
export const trackLabel = z.enum([
    "CENSORED",
    "NO_CENSORSHIP",
    "DIFFERENT_VERSION",
    "UNDETERMINED",
]);
export const eventLabel = z.enum([
    "MUTED",
    "BLEEPED",
    "REVOICED",
    "CUT",
    "MASKED",
    "WORD_PRESENT",
    "ARTISTIC_EFFECT",
    "DIFFERENT_VERSION",
    "UNCLEAR",
]);
const reviewFields = {
    runId: exactId,
    note: z.string().max(500).optional(),
    expectedReviewRevision: z.int().min(0).max(2_147_483_646),
};
/** A track verdict never carries an event ID, and an event review requires it. */
export const reviewSchema = z.discriminatedUnion("scope", [
    z.strictObject({
        ...reviewFields,
        scope: z.literal("TRACK"),
        label: trackLabel,
    }),
    z.strictObject({
        ...reviewFields,
        scope: z.literal("EVENT"),
        eventId: exactId,
        label: eventLabel,
    }),
]);

/** Machine output states and signal kinds accepted as list filters. */
export const jobState = z.enum([
    "QUEUED",
    "RUNNING",
    "RETRY_WAIT",
    "COMPLETED",
    "FAILED",
    "SUPERSEDED",
    "CANCELLED",
]);
export const machineDecision = z.enum([
    "SUSPECTED",
    "NO_FINDINGS",
    "INSUFFICIENT",
]);
export const eventKind = z.enum([
    "BLEEP",
    "MUTE_MIX",
    "MASK_OR_VOCAL_MUTE",
    "CUT_OR_INSERT",
    "REVOICED",
    "TEXT_DIFFERENCE",
    "VERSION_DIFFERENCE",
]);
export const reviewState = z.enum(["UNREVIEWED", "REVIEWED"]);
export const listSort = z.enum([
    "priority_desc",
    "probability_desc",
    "updated_desc",
]);

const requestInt = z
    .string()
    .regex(/^(?:0|[1-9]\d{0,2})$/)
    .transform(Number);
const requestProbability = z
    .string()
    .regex(/^(?:0|1)(?:\.\d{1,15})?$/)
    .transform(Number)
    .pipe(z.number().min(0).max(1));

/** Strict query decoding: arrays, partial numbers, empty limits, and unknown keys fail. */
export const listSchema = z.strictObject({
    q: z
        .string()
        .max(100)
        .transform((value) => value.trim())
        .optional(),
    jobState: jobState.optional(),
    decision: machineDecision.optional(),
    reviewState: reviewState.optional(),
    kind: eventKind.optional(),
    minPriority: requestInt.pipe(z.number().min(0).max(100)).optional(),
    minProbability: requestProbability.optional(),
    sort: listSort.default("priority_desc"),
    limit: requestInt.pipe(z.number().min(1).max(100)).default(30),
    cursor: z
        .string()
        .min(1)
        .max(1024)
        .regex(/^[A-Za-z0-9_-]+$/)
        .optional(),
});

/** Preview side is the only supported parameter on preview endpoints. */
export const previewSchema = z.strictObject({
    side: z.enum(["target", "reference"]),
});
