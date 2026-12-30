import {
    foldCensorshipRunResult,
    type CensorshipRunResultInput,
} from "../censorshipRunResult";

const durationMs = 20_000;
const audioRevision = `sha256:${"a".repeat(64)}`;
const tone = {
    kind: "BLEEP" as const,
    startMs: 2000,
    endMs: 2200,
    uncertaintyMs: 40,
    strength: 1 as const,
    reasonCode: "NARROWBAND_TONE",
    measurements: {
        frequencyHz: 900,
        private: "/library/do-not-persist",
        filePath: 2,
    },
};
const quick = {
    stage: "quick",
    schemaVersion: 1,
    durationMs,
    events: [tone],
} as const;
const textEvent = {
    id: "raw words or /private/path",
    startMs: 2050,
    endMs: 2250,
    timeUncertaintyMs: 100,
    T: {
        value: 1 as const,
        source: "provided-a",
        reason: "LOCAL_SUBSTITUTION",
    },
};
const base = { durationMs, audioRevision };
const reference = {
    kind: "AUDIO_LIBRARY" as const,
    locator: { trackId: "ref", audioRevision },
};
const comparison = {
    referenceIndex: 1,
    referenceDurationMs: durationMs,
    identity: "corroborated_audio" as const,
    alignedMs: 18_000,
    drift: 1,
    offsetMs: 250,
    medianErrorMs: 10,
    anchors: [500, 3000, 9000, 16000, 18500].map((targetMs) => ({
        targetMs,
        referenceMs: targetMs + 250,
        similarity: 0.98,
    })),
    mapping: [{ startMs: 0, endMs: durationMs, drift: 1, offsetMs: 250 }],
    events: [
        {
            kind: "VERSION_DIFFERENCE" as const,
            startMs: 2010,
            endMs: 2200,
            referenceStartMs: 2260,
            referenceEndMs: 2450,
            uncertaintyMs: 100,
            strength: 1 as const,
            reasonCode: "LOCAL_ACOUSTIC_DIFFERENCE",
            measurements: { levelDeltaDb: 20 },
        },
    ],
};
const compare = {
    stage: "compare",
    schemaVersion: 1,
    durationMs,
    comparisons: [comparison],
} satisfies NonNullable<CensorshipRunResultInput["compare"]>;
const runQuick = { ...quick, events: [tone] };

it("merges local corroboration, emits stable controls and persists only scalar admitted evidence", () => {
    const input = { ...base, quick: runQuick, text: { events: [textEvent] } };
    const result = foldCensorshipRunResult(input);
    expect(result).toMatchObject({
        audioRevision,
        priority: 60,
        machineDecision: "SUSPECTED",
    });
    const events = result.events ?? [];
    expect(events.filter((event) => !event.isControl)).toMatchObject([
        {
            startMs: 2050,
            endMs: 2200,
            uncertaintyMs: 100,
            eventScore: 60,
            evidence: { T: 1, A: 1, frequencyHz: 900, TSource: "provided-a" },
        },
    ]);
    const controls = events.filter((event) => event.isControl);
    expect(controls.map((event) => (event.startMs + event.endMs) / 2)).toEqual([
        5000, 10000, 15000,
    ]);
    expect(controls.every((event) => event.eventScore === 0)).toBe(true);
    expect(new Set(controls.map((event) => event.stableKey)).size).toBe(3);
    expect(JSON.stringify(result)).not.toMatch(
        /do-not-persist|raw words|filePath|\/private\//,
    );
    expect(foldCensorshipRunResult(input)).toEqual(result);
});

it("keeps unresolved differences undirected on both timelines with the actual reference index", () => {
    const result = foldCensorshipRunResult({
        ...base,
        quick: runQuick,
        compare,
        references: [reference, reference],
    });
    expect(result).toMatchObject({
        priority: 36,
        machineDecision: "INSUFFICIENT",
    });
    expect(result.events?.filter((event) => !event.isControl)).toMatchObject([
        {
            kind: "VERSION_DIFFERENCE",
            referenceIndex: 1,
            startMs: 2010,
            endMs: 2200,
            referenceStartMs: 2260,
            referenceEndMs: 2450,
            evidence: { R: 0.25, A: 1 },
        },
    ]);
    expect(result.references).toEqual([
        reference,
        { ...reference, quality: "corroborated_audio" },
    ]);
});

it("gives coverage credit only to the independently verified, successfully aligned reference", () => {
    const input = {
        ...base,
        references: [reference, reference],
        compare: {
            ...compare,
            comparisons: [{ ...comparison, events: [] }],
        },
    };
    expect(
        foldCensorshipRunResult({
            ...input,
            verifiedFullVersions: [true, false],
        }).machineDecision,
    ).toBe("INSUFFICIENT");
    expect(
        foldCensorshipRunResult({
            ...input,
            verifiedFullVersions: [false, true],
        }),
    ).toMatchObject({
        priority: 0,
        machineDecision: "NO_FINDINGS",
        coverage: { pairedAlignedMs: 18_000 },
    });
    expect(
        foldCensorshipRunResult({
            ...input,
            compare: {
                ...compare,
                comparisons: [{ ...comparison, identity: "metadata_only" }],
            },
            verifiedFullVersions: [true, true],
        }),
    ).toMatchObject({
        priority: 0,
        machineDecision: "INSUFFICIENT",
        events: expect.not.arrayContaining([
            expect.objectContaining({
                kind: "VERSION_DIFFERENCE",
                isControl: false,
            }),
        ]),
    });
});

it("coalesces fragments within 60 ms and does not count unproven repeats as independent", () => {
    const result = foldCensorshipRunResult({
        ...base,
        quick: {
            ...runQuick,
            events: [
                tone,
                { ...tone, startMs: 2260, endMs: 2350 },
                { ...tone, startMs: 7000, endMs: 7200 },
            ],
        },
    });
    const events = result.events?.filter((event) => !event.isControl) ?? [];
    expect(result.priority).toBe(25);
    expect(events).toMatchObject([
        { startMs: 2000, endMs: 2350 },
        { startMs: 7000, endMs: 7200 },
    ]);
    expect(events[0].clusterKey).toBe(events[1].clusterKey);
});

it("does not give a periodic tone strong acoustic weight and honors explicit version conflicts", () => {
    const result = foldCensorshipRunResult({
        ...base,
        quick: {
            ...runQuick,
            events: [{ ...tone, reasonCode: "PERIODIC_TONE" }],
        },
        text: {
            events: [textEvent],
            versionConflict: true,
            reasons: ["WEAK_ANCHORS", "/not/a/reason"],
        },
    });
    expect(result).toMatchObject({
        priority: 33,
        machineDecision: "INSUFFICIENT",
    });
    expect(result.reasonCodes).toEqual(
        expect.arrayContaining(["VERSION_CONFLICT", "WEAK_ANCHORS"]),
    );
    expect(result.reasonCodes).not.toContain("/not/a/reason");
});

it("keeps independent stage coverage distinct from zero or absent event evidence", () => {
    expect(
        foldCensorshipRunResult({
            ...base,
            asrAnalyzedMs: durationMs,
            quick: { ...runQuick, events: [] },
        }),
    ).toMatchObject({
        machineDecision: "INSUFFICIENT",
        coverage: {
            asrAnalyzedMs: durationMs,
            dspAnalyzedMs: durationMs,
            expectedTokenCount: null,
            missingSources: ["T", "R", "M", "C"],
        },
    });
    expect(
        foldCensorshipRunResult({ ...base, asrAnalyzedMs: durationMs + 1 })
            .coverage,
    ).toMatchObject({ asrAnalyzedMs: null });
    expect(
        foldCensorshipRunResult({
            ...base,
            text: {
                events: [],
                coverage: {
                    reliable: true,
                    informativeTokenCoverage: 0.9,
                    independentAnchorCount: 3,
                    reliableAnchorCount: 7,
                },
            },
        }).coverage,
    ).toMatchObject({ reliableAnchorCount: 7 });
});

it("keeps text without a suitable reference insufficient despite full measured ASR and DSP", () => {
    const result = foldCensorshipRunResult({
        ...base,
        quick: { ...runQuick, events: [] },
        asrAnalyzedMs: durationMs,
        text: null,
        reasonCodes: ["LYRICS_UNAVAILABLE", "LYRICS_UNAVAILABLE"],
    });
    expect(result).toMatchObject({
        priority: 0,
        machineDecision: "INSUFFICIENT",
        reasonCodes: ["INCOMPLETE_COVERAGE", "LYRICS_UNAVAILABLE"],
        coverage: {
            dspAnalyzedMs: durationMs,
            asrAnalyzedMs: durationMs,
            expectedTokenCount: null,
            matchedExpectedTokens: null,
            checkedWindows: null,
            candidateWindows: 0,
            missingSources: ["T", "R", "M", "C"],
        },
    });
    expect(result.events?.map(({ isControl }) => isControl)).toEqual([
        true,
        true,
        true,
    ]);
});

it("clips all three controls to a short recording without giving them any evidence weight", () => {
    const result = foldCensorshipRunResult({ ...base, durationMs: 300 });
    expect(result).toMatchObject({
        priority: 0,
        machineDecision: "INSUFFICIENT",
        coverage: { candidateWindows: null, checkedWindows: null },
    });
    const controls = result.events ?? [];
    expect(
        controls.map(({ evidence }) => evidence.positionPercent).sort(),
    ).toEqual([25, 50, 75]);
    expect(controls).toMatchObject(
        Array.from({ length: 3 }, () => ({
            isControl: true,
            startMs: 0,
            endMs: 300,
            eventScore: 0,
        })),
    );
    const normalControls = foldCensorshipRunResult(base).events ?? [];
    expect(new Set(controls.map(({ stableKey }) => stableKey))).toEqual(
        new Set(normalControls.map(({ stableKey }) => stableKey)),
    );
});

it("credits a second known context but not an unclassified repeat attached to the strongest cluster", () => {
    const input = {
        ...base,
        quick: {
            ...runQuick,
            events: [tone, { ...tone, startMs: 9000, endMs: 9200 }],
        },
        text: {
            events: [
                { ...textEvent, independenceKey: "fixture-one" },
                {
                    ...textEvent,
                    independenceKey: "fixture-two",
                    startMs: 6000,
                    endMs: 6200,
                    T: { ...textEvent.T, value: 0.5 as const },
                },
            ],
        },
    };
    const result = foldCensorshipRunResult(input);
    expect(result).toMatchObject({
        priority: 63,
        machineDecision: "SUSPECTED",
    });
    const events = result.events?.filter(({ isControl }) => !isControl) ?? [];
    expect(events).toMatchObject([
        { startMs: 2050, endMs: 2200, eventScore: 60 },
        { startMs: 6000, endMs: 6200, eventScore: 18 },
        { startMs: 9000, endMs: 9200, eventScore: 25 },
    ]);
    expect(events[2].clusterKey).toBe(events[0].clusterKey);
    expect(events[1].clusterKey).not.toBe(events[0].clusterKey);

    const touching = foldCensorshipRunResult({
        ...base,
        quick: runQuick,
        text: {
            events: [
                { ...textEvent, startMs: 2200, independenceKey: "fixture-one" },
            ],
        },
    });
    expect(touching).toMatchObject({
        priority: 35,
        machineDecision: "INSUFFICIENT",
    });
    expect(
        touching.events?.filter(({ isControl }) => !isControl),
    ).toMatchObject([
        { startMs: 2000, endMs: 2200, evidence: { T: null, A: 1 } },
        { startMs: 2200, endMs: 2250, evidence: { T: 1, A: null } },
    ]);
});

it("persists only the strongest local agreement when one paired window spans disjoint signals", () => {
    const pairedEvent = {
        ...comparison.events[0],
        startMs: 1800,
        endMs: 3000,
        referenceStartMs: 2050,
        referenceEndMs: 3250,
    };
    const result = foldCensorshipRunResult({
        ...base,
        references: [reference, reference],
        quick: runQuick,
        compare: {
            ...compare,
            comparisons: [{ ...comparison, events: [pairedEvent] }],
        },
        text: { events: [{ ...textEvent, startMs: 2400, endMs: 2600 }] },
    });
    expect(result).toMatchObject({
        priority: 46,
        machineDecision: "INSUFFICIENT",
    });
    expect(result.events?.filter(({ isControl }) => !isControl)).toMatchObject([
        {
            kind: "VERSION_DIFFERENCE",
            startMs: 1800,
            endMs: 3000,
            referenceIndex: 1,
            referenceStartMs: 2050,
            referenceEndMs: 3250,
            eventScore: 46,
            evidence: { T: 1, A: null, R: 0.25, comparisonAnchors: 5 },
        },
    ]);
});

it("invalidates evidence and coverage from stale-duration analyzer results", () => {
    const result = foldCensorshipRunResult({
        ...base,
        quick: { ...runQuick, durationMs: durationMs + 1 },
        compare: { ...compare, durationMs: durationMs - 1 },
        references: [reference, reference],
        verifiedFullVersions: [true, true],
        text: {
            events: [
                { ...textEvent, endMs: durationMs + 1 },
                { ...textEvent, timeUncertaintyMs: -1 },
            ],
        },
    });
    expect(result).toMatchObject({
        priority: 0,
        machineDecision: "INSUFFICIENT",
        reasonCodes: ["INCOMPLETE_COVERAGE", "ANALYZER_DURATION_MISMATCH"],
        coverage: {
            dspAnalyzedMs: null,
            pairedAlignedMs: null,
            checkedWindows: 0,
        },
        references: [reference, reference],
    });
    expect(result.events?.filter(({ isControl }) => !isControl)).toEqual([]);
});

it("does not bind audio differences to a non-audio reference or to windows without bracketing anchors", () => {
    const textReference = {
        kind: "LYRICS_PROVIDED" as const,
        locator: { id: "fixture" },
    };
    const verified = { ...reference, quality: "reviewer_verified" };
    const pair = comparison.events[0];
    const result = foldCensorshipRunResult({
        ...base,
        references: [textReference, verified],
        compare: {
            ...compare,
            comparisons: [
                { ...comparison, referenceIndex: 0 },
                {
                    ...comparison,
                    events: [
                        {
                            ...pair,
                            startMs: 0,
                            endMs: 100,
                            referenceStartMs: 250,
                            referenceEndMs: 350,
                        },
                        {
                            ...pair,
                            startMs: 18600,
                            endMs: 18800,
                            referenceStartMs: 18850,
                            referenceEndMs: 19050,
                        },
                        { ...pair, referenceEndMs: durationMs + 1 },
                    ],
                },
            ],
        },
    });
    expect(result).toMatchObject({
        priority: 0,
        machineDecision: "INSUFFICIENT",
        reasonCodes: [
            "INCOMPLETE_COVERAGE",
            "UNBOUND_COMPARISON",
            "UNCONFIRMED_COMPARISON_WINDOW",
        ],
        coverage: {
            pairedAlignedMs: comparison.alignedMs,
            checkedWindows: 0,
            candidateWindows: 0,
        },
        references: [textReference, verified],
    });
    expect(result.events?.filter(({ isControl }) => !isControl)).toEqual([]);
});
