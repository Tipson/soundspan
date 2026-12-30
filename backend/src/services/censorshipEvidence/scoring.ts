/** Uncalibrated, deterministic rules used to prioritize human review. */
export const CENSORSHIP_RULES_VERSION = "rules-v1";

/** Strength, provenance and machine-readable reason; null means not measured. */
export interface CensorshipSignal {
    value: 0 | 0.25 | 0.5 | 1;
    source: string;
    reason: string;
}

/** Admitted feature evidence on the target's half-open millisecond timeline. */
export interface CensorshipEventInput {
    id: string;
    startMs: number;
    endMs: number;
    timeUncertaintyMs: number;
    kind?: string;
    /** Same contextual phrase/effect across repeats, not a detector name. */
    independenceKey?: string;
    T?: CensorshipSignal | null;
    A?: CensorshipSignal | null;
    R?: CensorshipSignal | null;
    C?: CensorshipSignal | null;
    reference?: {
        alignedBefore: boolean;
        alignedAfter: boolean;
        directionEstablished: boolean;
    };
    /** Only for an independently explained cluster, never for missing sources. */
    resolved?: boolean;
}

/** Track-level measurement coverage, independently of event strengths. */
export interface CensorshipCoverage {
    dspCompleted: boolean;
    text?: {
        reliable: boolean;
        informativeTokenCoverage: number;
        independentAnchorCount: number;
    } | null;
    reference?: {
        verifiedFullVersion: boolean;
        alignedCoverage: number;
    } | null;
}

/** Input to the rules-v1 priority calculation; these are not probabilities. */
export interface CensorshipScoreInput {
    events: readonly CensorshipEventInput[];
    metadata?: CensorshipSignal | null;
    coverage: CensorshipCoverage;
    versionConflict?: boolean;
}

const EVENT_FIELDS = ["T", "A", "R", "C"] as const;
type EventField = (typeof EVENT_FIELDS)[number];
type Evidence = Record<EventField, CensorshipSignal | null>;

/** Cluster display: repeated occurrences stay separate on the target timeline. */
export interface CensorshipScoredCluster {
    id: string;
    eventScore: number;
    occurrences: Array<{
        eventIds: string[];
        startMs: number;
        endMs: number;
        timeUncertaintyMs: number;
        eventScore: number;
        evidence: Evidence;
        resolved: boolean;
    }>;
}

/** Prioritization, evidence coverage and the uncalibrated machine decision. */
export interface CensorshipScoreResult {
    rulesVersion: typeof CENSORSHIP_RULES_VERSION;
    decision: "SUSPECTED" | "NO_FINDINGS" | "INSUFFICIENT";
    priority: number;
    pCensored: null;
    clusters: CensorshipScoredCluster[];
    coverage: CensorshipCoverage;
    missingSources: Array<EventField | "M">;
    reasons: string[];
}

const strength = (signal: CensorshipSignal | null | undefined) =>
    signal?.value ?? 0;
const clamp = (value: number) => Math.min(100, Math.max(0, value));
const compareIds = (left: string, right: string) =>
    left < right ? -1 : left > right ? 1 : 0;

function isAdmissible(event: CensorshipEventInput): boolean {
    return (
        Number.isSafeInteger(event.startMs) &&
        event.startMs >= 0 &&
        Number.isSafeInteger(event.endMs) &&
        event.endMs > event.startMs &&
        Number.isSafeInteger(event.timeUncertaintyMs) &&
        event.timeUncertaintyMs >= 0
    );
}

function directionEstablished(event: CensorshipEventInput): boolean {
    return (
        event.reference?.alignedBefore === true &&
        event.reference.alignedAfter &&
        event.reference.directionEstablished
    );
}

function effectiveSignal(event: CensorshipEventInput, field: EventField) {
    const signal = event[field] ?? null;
    if (field !== "R" || !signal || directionEstablished(event)) return signal;
    if (event.kind === "VERSION_DIFFERENCE" && signal.value > 0.25) {
        return {
            ...signal,
            value: 0.25 as const,
            reason: "UNDIRECTED_VERSION_DIFFERENCE",
        };
    }
    return signal.value === 1
        ? {
              ...signal,
              value: 0.5 as const,
              reason: "UNCONFIRMED_REFERENCE_DIRECTION",
          }
        : signal;
}

function measureOccurrence(events: CensorshipEventInput[]) {
    const evidence: Evidence = { T: null, A: null, R: null, C: null };
    let directed = false;
    for (const event of events) {
        for (const field of EVENT_FIELDS) {
            const signal = effectiveSignal(event, field);
            if (
                signal &&
                (!evidence[field] || signal.value > strength(evidence[field]))
            ) {
                evidence[field] = signal;
            }
        }
        directed ||=
            event.R?.value === 1 &&
            directionEstablished(event) &&
            !event.resolved;
    }
    const { T, A, R, C } = evidence;
    const contributing = events.filter((event) =>
        ["T", "A", "R"].some(
            (field) => strength(event[field as EventField]) > 0,
        ),
    );
    const timeUncertaintyMs = Math.max(
        ...(contributing.length ? contributing : events).map(
            (event) => event.timeUncertaintyMs,
        ),
    );
    const resolved = (contributing.length ? contributing : events).every(
        (event) => event.resolved === true,
    );

    return {
        eventIds: events.map((event) => event.id).sort(compareIds),
        startMs: Math.max(...events.map((event) => event.startMs)),
        endMs: Math.min(...events.map((event) => event.endMs)),
        timeUncertaintyMs,
        eventScore: clamp(
            35 * strength(T) +
                25 * strength(A) +
                45 * strength(R) -
                30 * strength(C),
        ),
        evidence,
        resolved,
        suspected:
            !resolved &&
            timeUncertaintyMs <= 1500 &&
            strength(C) < 1 &&
            (directed ||
                [T, A, R].filter((signal) => strength(signal) >= 0.5).length >=
                    2),
        directed,
    };
}

function buildClusters(events: CensorshipEventInput[]) {
    type Group = {
        occurrences: ReturnType<typeof measureOccurrence>[];
        keys: Set<string>;
    };
    const localGroups: Group[] = [];
    let group: Group | undefined;
    let active: CensorshipEventInput[] = [];
    for (let index = 0; index < events.length; ) {
        const start = events[index].startMs;
        active = active.filter((event) => event.endMs > start);
        if (!group || !active.length) {
            group = { keys: new Set(), occurrences: [] };
            localGroups.push(group);
        }
        while (index < events.length && events[index].startMs === start) {
            const event = events[index++];
            active.push(event);
            if (event.independenceKey) group.keys.add(event.independenceKey);
        }
        // Sample each overlapping set, not its entire transitive union: a long
        // weak bridge must not combine distant evidence into a local agreement.
        const occurrence = measureOccurrence(active);
        const previous = group.occurrences.at(-1);
        if (
            previous &&
            previous.eventIds.every((id) => occurrence.eventIds.includes(id))
        ) {
            group.occurrences.pop();
        }
        group.occurrences.push(occurrence);
    }

    const independent: Group[] = [];
    for (const local of localGroups) {
        const toMerge = independent.filter((existing) =>
            [...existing.keys].some((key) => local.keys.has(key)),
        );
        for (const neighbor of toMerge) {
            local.occurrences.push(...neighbor.occurrences);
            for (const key of neighbor.keys) local.keys.add(key);
            independent.splice(independent.indexOf(neighbor), 1);
        }
        independent.push(local);
    }
    return independent
        .map(({ occurrences }) => {
            occurrences.sort(
                (a, b) =>
                    a.startMs - b.startMs ||
                    compareIds(a.eventIds[0], b.eventIds[0]),
            );
            return {
                id: occurrences[0].eventIds[0],
                eventScore: Math.max(
                    ...occurrences.map((entry) => entry.eventScore),
                ),
                occurrences,
            };
        })
        .sort((a, b) => b.eventScore - a.eventScore || compareIds(a.id, b.id));
}

/** Score corroborated local events and keep missing inputs distinct from zero. */
export function scoreCensorshipEvidence(
    input: CensorshipScoreInput,
): CensorshipScoreResult {
    const events = input.events
        .filter(isAdmissible)
        .sort((a, b) => a.startMs - b.startMs || compareIds(a.id, b.id));
    const clusters = buildClusters(events);
    const priority = clamp(
        Math.round(
            (clusters[0]?.eventScore ?? 0) +
                0.15 * (clusters[1]?.eventScore ?? 0) +
                10 * strength(input.metadata),
        ),
    );
    const { dspCompleted, text, reference } = input.coverage;
    const missingSources = (["T", "A", "R", "M", "C"] as const).filter(
        (field) => {
            if (field === "M") return input.metadata == null;
            if (
                (field === "A" && dspCompleted) ||
                (field === "T" && text?.reliable) ||
                (field === "R" && (reference?.alignedCoverage ?? 0) > 0)
            )
                return false;
            return events.every((event) => event[field] == null);
        },
    );
    const adequateCoverage =
        (reference?.verifiedFullVersion === true &&
            reference.alignedCoverage >= 0.8) ||
        (dspCompleted &&
            text?.reliable === true &&
            text.informativeTokenCoverage >= 0.75 &&
            text.independentAnchorCount >= 3);
    const occurrences = clusters.flatMap((cluster) => cluster.occurrences);
    const unexplained = occurrences.some(
        (event) => event.eventScore >= 25 && !event.resolved,
    );
    const suspected = occurrences.some(
        (event) =>
            event.suspected &&
            (event.directed || (priority >= 55 && event.eventScore > 0)),
    );
    const decision = input.versionConflict
        ? "INSUFFICIENT"
        : suspected
          ? "SUSPECTED"
          : adequateCoverage && !unexplained
            ? "NO_FINDINGS"
            : "INSUFFICIENT";
    const reasons = input.versionConflict
        ? ["VERSION_CONFLICT"]
        : decision === "SUSPECTED"
          ? ["LOCAL_CORROBORATION"]
          : decision === "NO_FINDINGS"
            ? ["ADEQUATE_CHECKED_COVERAGE"]
            : [
                  ...(!adequateCoverage ? ["INCOMPLETE_COVERAGE"] : []),
                  ...(unexplained ? ["UNRESOLVED_CLUSTER"] : []),
              ];
    return {
        rulesVersion: CENSORSHIP_RULES_VERSION,
        decision,
        priority,
        pCensored: null,
        clusters: clusters.map((cluster) => ({
            ...cluster,
            occurrences: cluster.occurrences.map(
                ({ suspected: _s, directed: _d, ...rest }) => rest,
            ),
        })),
        coverage: input.coverage,
        missingSources,
        reasons,
    };
}
