import type {
    CensorshipEvent,
    CensorshipReference,
    CensorshipRun,
} from "@prisma/client";
import type { TrackDetail } from "./contracts";
import type { LocalTrack } from "./model";

const code = /^[A-Z][A-Z_0-9]{0,80}$/;
const referenceIdentifier =
    /^(?:(?:library|library-lrc|embedded|lrclib|text):)?[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/;
const calibrationIdentifier = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,127}$/;
const signalSource =
    /^(?:dsp|audio_compare|(?:library-lrc|embedded|lrclib):[A-Za-z0-9][A-Za-z0-9_-]{0,255})$/;
const metricKeys = [
    "schemaVersion",
    "T",
    "A",
    "R",
    "C",
    "resolved",
    "positionPercent",
    "frequencyHz",
    "bandEnergyFraction",
    "repeatPeriodMs",
    "dropDb",
    "midBandDropDb",
    "flux",
    "levelDeltaDb",
    "bandDeltaDb",
    "offsetJumpMs",
    "comparisonAnchors",
    "alignedMs",
    "drift",
    "offsetMs",
    "medianErrorMs",
] as const;
const profiles = ["cpu-small-int8", "gpu-medium-fp16"] as const;
const missingSignalKinds = ["T", "A", "R", "M", "C"] as const;
const referenceQualities = [
    "metadata_only",
    "corroborated_audio",
    "reviewer_verified",
    "strict",
    "weak_length_match",
    "provided",
] as const;

function safeCode(value: unknown): string | null {
    return typeof value === "string" && code.test(value) ? value : null;
}

function safeCodes(value: unknown): string[] {
    return Array.isArray(value)
        ? value.slice(0, 100).flatMap((entry) => safeCode(entry) ?? [])
        : [];
}

function safeIdentifier(value: unknown, pattern: RegExp): string | null {
    return typeof value === "string" && pattern.test(value) ? value : null;
}

/** No probability leaves the catalog unless its displayable calibration ID is valid. */
export function calibratedProbability(
    run: Pick<CensorshipRun, "calibrationId" | "pCensored"> | null,
) {
    const calibrationId = safeIdentifier(
        run?.calibrationId,
        calibrationIdentifier,
    );
    const pCensored = run?.pCensored;
    return {
        calibrationId,
        pCensored:
            calibrationId &&
            pCensored != null &&
            Number.isFinite(pCensored) &&
            pCensored >= 0 &&
            pCensored <= 1
                ? pCensored
                : null,
    };
}

function object(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

const coverageNumbers = [
    "audioDurationMs",
    "dspAnalyzedMs",
    "asrAnalyzedMs",
    "expectedTokenCount",
    "matchedExpectedTokens",
    "reliableAnchorCount",
    "pairedAlignedMs",
    "checkedWindows",
    "candidateWindows",
] as const;
function nonnegative(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? value
        : null;
}

/** Coverage is an explicitly projected summary, never an analyzer artifact. */
export function coverageDto(input: unknown) {
    if (input == null) return null;
    const data = object(input);
    return {
        schemaVersion: 1,
        audioDurationMs: nonnegative(data.audioDurationMs),
        dspAnalyzedMs: nonnegative(data.dspAnalyzedMs),
        asrAnalyzedMs: nonnegative(data.asrAnalyzedMs),
        expectedTokenCount: nonnegative(data.expectedTokenCount),
        matchedExpectedTokens: nonnegative(data.matchedExpectedTokens),
        reliableAnchorCount: nonnegative(data.reliableAnchorCount),
        pairedAlignedMs: nonnegative(data.pairedAlignedMs),
        checkedWindows: nonnegative(data.checkedWindows),
        candidateWindows: nonnegative(data.candidateWindows),
        profile: profiles.find((profile) => profile === data.profile) ?? null,
        missingSources: missingSignalKinds.filter(
            (kind) =>
                Array.isArray(data.missingSources) &&
                data.missingSources.includes(kind),
        ),
    } satisfies Record<
        | (typeof coverageNumbers)[number]
        | "schemaVersion"
        | "profile"
        | "missingSources",
        unknown
    >;
}

function safeMeasurements(input: unknown): Record<string, number | boolean> {
    const data = object(input);
    const result: Record<string, number | boolean> = {};
    for (const key of metricKeys) {
        const value = data[key];
        if (
            typeof value === "boolean" ||
            (typeof value === "number" && Number.isFinite(value))
        )
            result[key] = value;
    }
    return result;
}

function safeEvidence(input: unknown): unknown {
    if (Array.isArray(input))
        return input.slice(0, 24).map((value) => evidenceEntry(value));
    return evidenceEntry(input);
}

function evidenceEntry(input: unknown) {
    const data = object(input);
    const result: Record<string, unknown> = safeMeasurements(data);
    for (const key of [
        "reasonCode",
        "comparisonReason",
        "TReason",
        "AReason",
        "RReason",
        "CReason",
    ] as const) {
        const safe = safeCode(data[key]);
        if (safe) result[key] = safe;
    }
    for (const key of ["TSource", "ASource", "RSource", "CSource"] as const) {
        const safe = safeIdentifier(data[key], signalSource);
        if (safe) result[key] = safe;
    }
    if (Array.isArray(data.reasonCodes))
        result.reasonCodes = safeCodes(data.reasonCodes);
    for (const key of [
        "measurements",
        "alignment",
        "numericMeasurements",
    ] as const) {
        if (data[key]) result[key] = safeMeasurements(data[key]);
    }
    return result;
}

/** Safe admin projection of the track and its human-readable metadata. */
export function targetDto(track: LocalTrack): TrackDetail["target"] {
    return {
        source: "library",
        trackId: track.id,
        title: track.displayTitle || track.title,
        artist: track.album.artist.name,
        album: track.album.title,
        durationMs: track.duration * 1000,
    };
}

/** Safe job projection: omits snapshots, lease tokens, locators, and actor IDs. */
export function runDto(run: CensorshipRun | null): TrackDetail["resultRun"] {
    if (!run) return null;
    return {
        id: run.id,
        state: run.state,
        stage: run.stage,
        priority: run.priority,
        ...calibratedProbability(run),
        machineDecision: run.machineDecision,
        coverage: coverageDto(run.coverage),
        reasonCodes: safeCodes(run.reasonCodes),
        lastErrorCode: safeCode(run.lastErrorCode),
        createdAt: run.createdAt,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
    };
}

/** Only displayable references; locators, hashes, and raw provenance stay internal. */
export function referenceDto(
    reference: CensorshipReference,
): TrackDetail["references"][number] {
    return {
        id: reference.id,
        kind: reference.kind,
        sourceId: safeIdentifier(reference.sourceId, referenceIdentifier),
        familyId: safeIdentifier(reference.familyId, referenceIdentifier),
        quality:
            referenceQualities.find(
                (quality) => quality === reference.quality,
            ) ?? null,
        fetchedAt: reference.fetchedAt,
    };
}

/** Numeric/controlled event evidence only. No raw text, transcript, or paths. */
export function eventDto(
    event: CensorshipEvent,
    label: TrackDetail["events"][number]["reviewLabel"],
): TrackDetail["events"][number] {
    return {
        id: event.id,
        kind: event.kind,
        isControl: event.isControl,
        startMs: event.startMs,
        endMs: event.endMs,
        uncertaintyMs: event.uncertaintyMs,
        referenceId: event.referenceId,
        referenceStartMs: event.referenceStartMs,
        referenceEndMs: event.referenceEndMs,
        eventScore: event.eventScore,
        evidence: safeEvidence(event.evidence),
        counterEvidence: safeEvidence(event.counterEvidence),
        reviewLabel: label,
    };
}
