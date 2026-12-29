import { createHash } from "node:crypto";
import type { AnalyzerResult } from "./censorshipAnalyzerClient";
import {
    CENSORSHIP_RULES_VERSION,
    scoreCensorshipEvidence,
    type CensorshipCoverage,
    type CensorshipEventInput,
    type CensorshipSignal,
} from "./censorshipEvidence/scoring";
import type {
    CensorshipFinishEvent,
    CensorshipFinishReference,
    CensorshipFinishResult,
} from "./censorshipRuns/types";

type Quick = Extract<AnalyzerResult, { stage: "quick" }>;
type Compare = Extract<AnalyzerResult, { stage: "compare" }>;
type TextCoverage = NonNullable<CensorshipCoverage["text"]> & {
    asrAnalyzedMs?: number;
    expectedTokenCount?: number;
    matchedExpectedTokens?: number;
    reliableAnchorCount?: number;
};

/** Analyzed inputs only; references are canonical path-free rows in analyzer index order. */
export interface CensorshipRunResultInput {
    audioRevision: string;
    durationMs: number;
    /** Measured ASR duration, whether or not a text reference was available. */
    asrAnalyzedMs?: number | null;
    quick?: Quick | null;
    compare?: Compare | null;
    references?: readonly CensorshipFinishReference[];
    /** External verification by index, independent of the analyzer's acoustic fit. */
    verifiedFullVersions?: readonly boolean[];
    text?: {
        events: CensorshipEventInput[];
        coverage?: TextCoverage | null;
        reasons?: string[];
        versionConflict?: boolean;
    } | null;
    reasonCodes?: readonly string[];
    profile?: string;
    modelVersion?: string | null;
}

type Scalar = number | boolean | string | null;
type Metrics = Record<string, Scalar>;
type Kind = CensorshipFinishEvent["kind"];
type Pair = Required<
    Pick<
        CensorshipFinishEvent,
        "referenceIndex" | "referenceStartMs" | "referenceEndMs"
    >
>;
type Candidate = CensorshipEventInput & {
    kind: Kind;
    metrics: Metrics;
    pair?: Pair;
};
type Occurrence = ReturnType<
    typeof scoreCensorshipEvidence
>["clusters"][number]["occurrences"][number];

const schemaVersion = 1;
const code = /^[A-Z][A-Z_0-9]{0,80}$/;
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$/;
const quickMetrics = [
    "frequencyHz",
    "bandEnergyFraction",
    "repeatPeriodMs",
    "dropDb",
    "midBandDropDb",
    "flux",
];
const pairedMetrics = ["levelDeltaDb", "bandDeltaDb", "offsetJumpMs"];
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function key(...parts: Array<string | number>): string {
    return createHash("sha256")
        .update(JSON.stringify([CENSORSHIP_RULES_VERSION, ...parts]))
        .digest("hex");
}

function validWindow(start: number, end: number, duration: number): boolean {
    return (
        Number.isSafeInteger(start) &&
        Number.isSafeInteger(end) &&
        start >= 0 &&
        start < end &&
        end <= duration
    );
}

function measured(
    value: number | undefined,
    maximum = Number.MAX_SAFE_INTEGER,
): number | null {
    return value !== undefined &&
        Number.isSafeInteger(value) &&
        value >= 0 &&
        value <= maximum
        ? value
        : null;
}

function readMetrics(
    input: Record<string, unknown>,
    fields: string[],
): Metrics {
    const metrics: Metrics = {};
    for (const field of fields) {
        const value = input[field];
        if (typeof value === "number" && Number.isFinite(value))
            metrics[field] = value;
    }
    return metrics;
}

function acousticEvents(input: Quick | null, durationMs: number): Candidate[] {
    if (!input) return [];
    const fragments = input.events
        .filter((event) => validWindow(event.startMs, event.endMs, durationMs))
        .sort(
            (a, b) =>
                compareText(a.kind, b.kind) ||
                a.startMs - b.startMs ||
                a.endMs - b.endMs ||
                compareText(a.reasonCode, b.reasonCode),
        );
    const events: Candidate[] = [];
    for (const fragment of fragments) {
        const { kind, startMs, endMs, uncertaintyMs, reasonCode } = fragment;
        const periodic = reasonCode === "PERIODIC_TONE";
        // An uncorroborated vocal/mix change or transition is ambiguous; use weak evidence.
        const strength =
            periodic ||
            kind === "MASK_OR_VOCAL_MUTE" ||
            kind === "CUT_OR_INSERT"
                ? 0.5
                : fragment.strength;
        const metrics = readMetrics(fragment.measurements, quickMetrics);
        const A = { value: strength, source: "dsp", reason: reasonCode };
        const C = periodic
            ? { value: 0.5 as const, source: "dsp", reason: "PERIODIC_TONE" }
            : null;
        const previous = events.at(-1);
        if (previous?.kind === kind && startMs <= previous.endMs + 60) {
            previous.endMs = Math.max(previous.endMs, endMs);
            previous.timeUncertaintyMs = Math.max(
                previous.timeUncertaintyMs,
                uncertaintyMs,
            );
            previous.metrics = { ...metrics, ...previous.metrics };
            if ((previous.A?.value ?? 0) < strength) previous.A = A;
            if (C) previous.C = C;
        } else {
            events.push({
                id: "",
                kind,
                startMs,
                endMs,
                timeUncertaintyMs: uncertaintyMs,
                A,
                C,
                metrics,
            });
        }
    }
    return events.map((event) => ({
        ...event,
        id: key("dsp", event.kind, event.startMs, event.endMs),
    }));
}

function textEvents(input: CensorshipRunResultInput): Candidate[] {
    return (input.text?.events ?? []).flatMap((event, index) => {
        if (
            !validWindow(event.startMs, event.endMs, input.durationMs) ||
            measured(event.timeUncertaintyMs) === null
        )
            return [];
        const kind = event.kind === "REVOICED" ? "REVOICED" : "TEXT_DIFFERENCE";
        // Text analysis is not the source of acoustic evidence or a directed audio comparison.
        return [
            {
                id: key("text", kind, event.startMs, event.endMs, index),
                kind,
                startMs: event.startMs,
                endMs: event.endMs,
                timeUncertaintyMs: event.timeUncertaintyMs,
                independenceKey: event.independenceKey
                    ? key("independent-text", event.independenceKey)
                    : undefined,
                T: event.T,
                C: event.C,
                resolved: event.resolved,
                metrics: {},
            },
        ];
    });
}

function referenceEvents(input: CensorshipRunResultInput) {
    const events: Candidate[] = [];
    const reasons: string[] = [];
    const corroborated = new Set<number>();
    let pairedAlignedMs: number | null = null;
    let alignedCoverage = 0;
    let verifiedAlignedCoverage = 0;
    const { compare, durationMs, references, verifiedFullVersions } = input;
    if (!compare || compare.durationMs !== durationMs) {
        return {
            events,
            reasons,
            corroborated,
            pairedAlignedMs,
            coverage: null,
        };
    }
    for (const row of compare.comparisons) {
        const index = row.referenceIndex;
        const reference = references?.[index];
        if (
            reference?.kind !== "AUDIO_LIBRARY" &&
            reference?.kind !== "AUDIO_DRAFT"
        ) {
            reasons.push("UNBOUND_COMPARISON");
            continue;
        }
        pairedAlignedMs ??= 0;
        const referenceDuration = row.referenceDurationMs;
        const anchors = row.anchors.filter(
            (anchor) =>
                anchor.targetMs < durationMs &&
                anchor.referenceMs < referenceDuration,
        );
        const regions = new Set(
            anchors.map((anchor) =>
                Math.floor((3 * anchor.targetMs) / durationMs),
            ),
        );
        const fit =
            row.identity === "corroborated_audio" &&
            regions.size === 3 &&
            row.drift !== null &&
            Math.abs(row.drift - 1) <= 0.0200001 &&
            row.offsetMs !== null &&
            row.medianErrorMs !== null &&
            row.medianErrorMs <= 120;
        const fitDuration = Math.min(durationMs, referenceDuration);
        if (
            !fit ||
            row.alignedMs < 0.8 * fitDuration ||
            row.alignedMs > fitDuration
        ) {
            reasons.push("INSUFFICIENT_ALIGNMENT");
            continue;
        }
        pairedAlignedMs = Math.max(pairedAlignedMs, row.alignedMs);
        corroborated.add(index);
        const targetCoverage = row.alignedMs / durationMs;
        alignedCoverage = Math.max(alignedCoverage, targetCoverage);
        if (verifiedFullVersions?.[index] === true) {
            verifiedAlignedCoverage = Math.max(
                verifiedAlignedCoverage,
                targetCoverage,
            );
        }
        for (const event of row.events) {
            if (
                !validWindow(event.startMs, event.endMs, durationMs) ||
                !validWindow(
                    event.referenceStartMs,
                    event.referenceEndMs,
                    referenceDuration,
                ) ||
                !anchors.some(
                    (anchor) =>
                        anchor.targetMs <= event.startMs &&
                        anchor.referenceMs <= event.referenceStartMs,
                ) ||
                !anchors.some(
                    (anchor) =>
                        anchor.targetMs >= event.endMs &&
                        anchor.referenceMs >= event.referenceEndMs,
                )
            ) {
                reasons.push("UNCONFIRMED_COMPARISON_WINDOW");
                continue;
            }
            const {
                kind,
                startMs,
                endMs,
                referenceStartMs,
                referenceEndMs,
                uncertaintyMs,
            } = event;
            events.push({
                id: key(
                    "compare",
                    index,
                    kind,
                    startMs,
                    endMs,
                    referenceStartMs,
                    referenceEndMs,
                ),
                kind,
                startMs,
                endMs,
                timeUncertaintyMs: uncertaintyMs,
                R: {
                    value: 0.25,
                    source: "audio_compare",
                    reason: "UNDIRECTED_VERSION_DIFFERENCE",
                },
                pair: {
                    referenceIndex: index,
                    referenceStartMs,
                    referenceEndMs,
                },
                metrics: {
                    ...readMetrics(event.measurements, pairedMetrics),
                    comparisonReason: event.reasonCode,
                    comparisonAnchors: anchors.length,
                    alignedMs: row.alignedMs,
                    drift: row.drift,
                    offsetMs: row.offsetMs,
                    medianErrorMs: row.medianErrorMs,
                },
            });
        }
    }
    return {
        events,
        reasons,
        corroborated,
        pairedAlignedMs,
        coverage:
            pairedAlignedMs === null
                ? null
                : {
                      verifiedFullVersion: verifiedAlignedCoverage > 0,
                      alignedCoverage:
                          verifiedAlignedCoverage || alignedCoverage,
                  },
    };
}

function overlap(a: CensorshipEventInput, b: CensorshipEventInput): boolean {
    return a.startMs < b.endMs && b.startMs < a.endMs;
}

function forScoring(
    events: Candidate[],
    coverage: CensorshipCoverage,
): CensorshipEventInput[] {
    const known = events.filter((event) => event.independenceKey);
    // Otherwise an unidentified repeat could become an independent second score. Attach it
    // to the strongest known cluster, unless local overlap already assigns it to a cluster.
    const knownById = new Map(known.map((event) => [event.id, event]));
    const strongest = known.length
        ? scoreCensorshipEvidence({ events, coverage }).clusters.find(
              (cluster) =>
                  cluster.occurrences.some((window) =>
                      window.eventIds.some((id) => knownById.has(id)),
                  ),
          )
        : undefined;
    const fallback =
        strongest?.occurrences
            .flatMap((window) => window.eventIds)
            .map((id) => knownById.get(id)?.independenceKey)
            .find(Boolean) ?? key("unknown-independence");
    return events.map((event) =>
        event.independenceKey ||
        known.some((candidate) => overlap(event, candidate))
            ? event
            : { ...event, independenceKey: fallback },
    );
}

function signalMetrics(name: string, signal: CensorshipSignal | null): Metrics {
    return {
        [name]: signal?.value ?? null,
        [`${name}Source`]:
            signal && safeId.test(signal.source) ? signal.source : null,
        [`${name}Reason`]:
            signal && code.test(signal.reason) ? signal.reason : null,
    };
}

function makeRows(
    window: Occurrence,
    clusterKey: string,
    candidates: Map<string, Candidate>,
): CensorshipFinishEvent[] {
    const members = window.eventIds.flatMap((id) => {
        const event = candidates.get(id);
        return event ? [event] : [];
    });
    const paired = members.filter((candidate) => candidate.pair);
    const display = paired.length
        ? paired
        : [members.find((candidate) => candidate.A) ?? members[0]];
    const { T, A, R, C } = window.evidence;
    const commonMetrics = Object.assign(
        {},
        ...members
            .filter((member) => !member.pair)
            .map((member) => member.metrics),
    ) as Metrics;
    return display.map(({ kind, pair, metrics, startMs, endMs }) => {
        const start = pair ? startMs : window.startMs;
        const end = pair ? endMs : window.endMs;
        return {
            stableKey: key(
                "event",
                clusterKey,
                kind,
                start,
                end,
                pair?.referenceIndex ?? -1,
                pair?.referenceStartMs ?? -1,
                pair?.referenceEndMs ?? -1,
            ),
            clusterKey,
            kind,
            isControl: false,
            startMs: start,
            endMs: end,
            uncertaintyMs: window.timeUncertaintyMs,
            eventScore: Math.round(window.eventScore),
            ...pair,
            evidence: {
                schemaVersion,
                ...commonMetrics,
                ...metrics,
                ...signalMetrics("T", T),
                ...signalMetrics("A", A),
                ...signalMetrics("R", R),
                resolved: window.resolved,
            },
            counterEvidence: { schemaVersion, ...signalMetrics("C", C) },
        };
    });
}

function controlRows(durationMs: number): CensorshipFinishEvent[] {
    if (durationMs <= 0) return [];
    return [25, 50, 75].map((position) => {
        const center = Math.floor((durationMs * position) / 100);
        const stableKey = key("control", position);
        return {
            stableKey,
            clusterKey: stableKey,
            kind: "TEXT_DIFFERENCE",
            isControl: true,
            startMs: Math.max(0, center - 500),
            endMs: Math.min(durationMs, center + 500),
            uncertaintyMs: 0,
            eventScore: 0,
            evidence: { schemaVersion, positionPercent: position },
        };
    });
}

/** Assemble deterministic scored events, measurement coverage and control windows for durable completion. */
export function foldCensorshipRunResult(
    input: CensorshipRunResultInput,
): CensorshipFinishResult {
    const {
        durationMs,
        audioRevision,
        references,
        text,
        profile,
        modelVersion,
    } = input;
    const quick = input.quick?.durationMs === durationMs ? input.quick : null;
    const paired = referenceEvents(input);
    const raw = [
        ...acousticEvents(quick, durationMs),
        ...textEvents(input),
        ...paired.events,
    ];
    const byId = new Map(raw.map((event) => [event.id, event]));
    const coverage: CensorshipCoverage = {
        dspCompleted: quick !== null,
        text: text?.coverage ?? null,
        reference: paired.coverage,
    };
    const score = scoreCensorshipEvidence({
        events: forScoring([...byId.values()], coverage),
        coverage,
        versionConflict: text?.versionConflict,
    });
    const events = new Map<string, CensorshipFinishEvent>();
    const checked = new Set<string>();
    const candidates = new Set<string>();
    for (const cluster of score.clusters) {
        const clusterKey = key("cluster", cluster.id);
        for (const window of cluster.occurrences) {
            const coordinate = `${window.startMs}:${window.endMs}`;
            candidates.add(coordinate);
            if (window.evidence.R || window.evidence.T || window.evidence.C)
                checked.add(coordinate);
            for (const event of makeRows(window, clusterKey, byId)) {
                // The same paired window can participate in more than one overlapping subset.
                const prior = events.get(event.stableKey);
                if (!prior || prior.eventScore < event.eventScore)
                    events.set(event.stableKey, event);
            }
        }
    }
    const reasons = [
        ...score.reasons,
        ...(input.reasonCodes ?? []),
        ...(text?.reasons ?? []),
        ...paired.reasons,
        ...((input.quick && !quick) ||
        (input.compare && input.compare.durationMs !== durationMs)
            ? ["ANALYZER_DURATION_MISMATCH"]
            : []),
    ];
    return {
        audioRevision,
        priority: score.priority,
        machineDecision: score.decision,
        reasonCodes: [
            ...new Set(reasons.filter((reason) => code.test(reason))),
        ],
        coverage: {
            schemaVersion,
            audioDurationMs: durationMs,
            dspAnalyzedMs: quick ? durationMs : null,
            asrAnalyzedMs: measured(
                input.asrAnalyzedMs === undefined
                    ? text?.coverage?.asrAnalyzedMs
                    : (input.asrAnalyzedMs ?? undefined),
                durationMs,
            ),
            expectedTokenCount: measured(text?.coverage?.expectedTokenCount),
            matchedExpectedTokens: measured(
                text?.coverage?.matchedExpectedTokens,
                text?.coverage?.expectedTokenCount,
            ),
            reliableAnchorCount: measured(
                text?.coverage?.reliableAnchorCount ??
                    text?.coverage?.independentAnchorCount,
            ),
            pairedAlignedMs: paired.pairedAlignedMs,
            checkedWindows:
                text || paired.pairedAlignedMs !== null ? checked.size : null,
            candidateWindows:
                quick || text || paired.pairedAlignedMs !== null
                    ? candidates.size
                    : null,
            profile: profile && safeId.test(profile) ? profile : null,
            modelVersion:
                modelVersion && safeId.test(modelVersion) ? modelVersion : null,
            missingSources: score.missingSources,
        },
        references:
            references?.map((reference, index) =>
                paired.corroborated.has(index) &&
                reference.quality !== "reviewer_verified"
                    ? { ...reference, quality: "corroborated_audio" }
                    : reference,
            ) ?? [],
        events: [...events.values(), ...controlRows(durationMs)].sort(
            (a, b) =>
                a.startMs - b.startMs ||
                a.endMs - b.endMs ||
                compareText(a.stableKey, b.stableKey),
        ),
    };
}
