import {
    scoreCensorshipEvidence,
    type CensorshipEventInput,
    type CensorshipSignal,
} from "../scoring";

const signal = (value: CensorshipSignal["value"]) => ({
    value,
    source: "synthetic",
    reason: "TEST_SIGNAL",
});
const event = (
    id: string,
    extra: Partial<CensorshipEventInput> = {},
): CensorshipEventInput => ({
    id,
    startMs: 1000,
    endMs: 1400,
    timeUncertaintyMs: 250,
    ...extra,
});
const coverage = { dspCompleted: true };
const text = {
    reliable: true,
    informativeTokenCoverage: 0.75,
    independentAnchorCount: 3,
};

describe("censorship scoring rules-v1", () => {
    it("coalesces overlapping detectors but does not count a repeated phrase twice", () => {
        const events = [
            event("text", { T: signal(1), independenceKey: "chorus" }),
            event("audio", { A: signal(1), startMs: 1100, endMs: 1500 }),
            event("chorus-2", {
                T: signal(1),
                A: signal(1),
                independenceKey: "chorus",
                startMs: 4000,
                endMs: 4400,
            }),
            event("other", { A: signal(1), startMs: 8000, endMs: 8400 }),
        ];
        const result = scoreCensorshipEvidence({ events, coverage });
        expect(result).toMatchObject({
            priority: 64,
            pCensored: null,
            decision: "SUSPECTED",
            missingSources: ["R", "M", "C"],
        });
        expect(result.clusters.map((cluster) => cluster.eventScore)).toEqual([
            60, 25,
        ]);
        expect(
            scoreCensorshipEvidence({
                events: [...events].reverse(),
                coverage,
            }),
        ).toEqual(result);
    });

    it("does not combine signals at disjoint repeats to manufacture agreement", () => {
        expect(
            scoreCensorshipEvidence({
                events: [
                    event("text", { T: signal(1), independenceKey: "chorus" }),
                    event("audio", {
                        A: signal(1),
                        independenceKey: "chorus",
                        startMs: 3000,
                        endMs: 4000,
                    }),
                ],
                metadata: signal(1),
                coverage,
            }),
        ).toMatchObject({ priority: 45, decision: "INSUFFICIENT" });
    });

    it("measures weak and missing evidence separately and limits metadata alone", () => {
        expect(
            scoreCensorshipEvidence({
                events: [event("weak", { T: signal(0.5), A: signal(0) })],
                metadata: signal(1),
                coverage,
            }),
        ).toMatchObject({
            priority: 28,
            missingSources: ["R", "C"],
            decision: "INSUFFICIENT",
        });
        expect(
            scoreCensorshipEvidence({
                events: [],
                metadata: signal(1),
                coverage,
            }).priority,
        ).toBe(10);
    });

    it("requires aligned, locally directed comparison and downgrades undirected version differences", () => {
        const reference = {
            alignedBefore: true,
            alignedAfter: true,
            directionEstablished: true,
        };
        expect(
            scoreCensorshipEvidence({
                events: [event("paired", { R: signal(1), reference })],
                coverage,
            }),
        ).toMatchObject({ priority: 45, decision: "SUSPECTED" });
        expect(
            scoreCensorshipEvidence({
                events: [
                    event("version", {
                        R: signal(1),
                        kind: "VERSION_DIFFERENCE",
                        reference: {
                            ...reference,
                            directionEstablished: false,
                        },
                    }),
                ],
                coverage,
            }),
        ).toMatchObject({ priority: 11, decision: "INSUFFICIENT" });
        expect(
            scoreCensorshipEvidence({
                events: [
                    event("unlocalized", {
                        T: signal(1),
                        A: signal(1),
                        timeUncertaintyMs: 1501,
                    }),
                ],
                coverage,
            }).decision,
        ).toBe("INSUFFICIENT");
    });

    it("does not report suspected or no findings when editions conflict", () => {
        const input = {
            events: [event("x", { T: signal(1), A: signal(1) })],
            coverage: { ...coverage, text },
        };
        expect(
            scoreCensorshipEvidence({ ...input, versionConflict: true }),
        ).toMatchObject({
            priority: 60,
            decision: "INSUFFICIENT",
            reasons: ["VERSION_CONFLICT"],
        });
    });

    it("deducts local counterevidence and requires real coverage for negatives", () => {
        expect(
            scoreCensorshipEvidence({
                events: [event("single", { A: signal(1) })],
                coverage: { ...coverage, text },
            }).decision,
        ).toBe("INSUFFICIENT");
        expect(
            scoreCensorshipEvidence({
                events: [
                    event("signal", { T: signal(0.5), A: signal(1) }),
                    event("counter", { C: signal(1) }),
                ],
                coverage: { ...coverage, text },
            }),
        ).toMatchObject({ priority: 13, decision: "NO_FINDINGS" });
        expect(scoreCensorshipEvidence({ events: [], coverage }).decision).toBe(
            "INSUFFICIENT",
        );
        expect(
            scoreCensorshipEvidence({
                events: [],
                coverage: { dspCompleted: false, text },
            }).decision,
        ).toBe("INSUFFICIENT");
        expect(
            scoreCensorshipEvidence({
                events: [],
                coverage: {
                    dspCompleted: false,
                    reference: {
                        verifiedFullVersion: true,
                        alignedCoverage: 0.8,
                    },
                },
            }).decision,
        ).toBe("NO_FINDINGS");
    });
});
