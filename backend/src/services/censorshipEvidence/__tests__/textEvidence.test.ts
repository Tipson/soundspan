import {
    analyzeCensorshipText,
    tokenizeCensorshipText,
    type CensorshipWhisperWord,
    type CensorshipTextReference,
} from "../textEvidence";
import { alignCensorshipTokens } from "../textAlignment";

const before = "медный круг ловит отражение";
const middle = "старый компас держит направление";
const after = "синий парус ждёт рассвет";
const expected = `${before} маяк ${middle} ${after}`;
const observed = `${before} сигнал ${middle} ${after}`;
const dictionary = [
    {
        id: "fixture-word",
        lang: "ru",
        category: "FIXTURE",
        forms: ["маяк"],
        lemmas: [],
        phrases: ["яркий маяк"],
        exclusions: ["рисунок маяк"],
    },
];

function words(sentence: string): CensorshipWhisperWord[] {
    return sentence.split(" ").map((text, index) => {
        const startMs =
            index * 480 + (index >= 9 ? 6500 : index >= 5 ? 2900 : 0);
        return {
            text,
            startMs,
            endMs: startMs + 300,
            probability: 0.94,
            segmentAvgLogprob: -0.3,
            vocalConfirmed: true,
        };
    });
}
const reference = (
    plainLyrics: string,
    patch: Partial<CensorshipTextReference> = {},
): CensorshipTextReference => ({
    id: "provided-a",
    familyId: "provided",
    quality: "provided",
    plainLyrics,
    ...patch,
});

describe("censorship text evidence", () => {
    it("tokenizes Unicode without losing original positions, masks, or structures", () => {
        const raw = "[Припев]\nЁлка‑мед нeбо сл＊＊＊ Ｔｅｓｔ й и";
        const result = tokenizeCensorshipText(raw);
        expect(
            result.map((token) => [
                token.normalized,
                token.masked,
                raw.slice(token.start, token.end),
            ]),
        ).toEqual([
            ["елка", false, "Ёлка"],
            ["мед", false, "мед"],
            ["небо", false, "нeбо"],
            ["сл***", true, "сл＊＊＊"],
            ["test", false, "Ｔｅｓｔ"],
            ["й", false, "й"],
            ["и", false, "и"],
        ]);
    });

    it("recovers deterministic weighted edit paths with controlled alternatives", () => {
        const expected = tokenizeCensorshipText("ветер компаса парус рассвет");
        const actual = tokenizeCensorshipText(
            "ветер компас парус разсвет звук",
        );
        const result = alignCensorshipTokens(expected, actual, {
            lemmas: { компаса: "компас", компас: "компас" },
            phonetics: { рассвет: "расвет", разсвет: "расвет" },
        });
        expect(result.cost).toBeCloseTo(1.7);
        expect(result.steps.map(({ kind, cost }) => [kind, cost])).toEqual([
            ["MATCH", 0],
            ["MATCH", 0.2],
            ["MATCH", 0],
            ["MATCH", 0.5],
            ["INSERT", 1],
        ]);
    });

    it("localizes a bracketed replacement with category without returning lyrics or ASR words", () => {
        const result = analyzeCensorshipText({
            durationMs: 15000,
            words: words(observed),
            references: [reference(expected)],
            dictionary,
        });
        expect(result.coverage).toMatchObject({
            reliable: true,
            informativeTokenCoverage: 12 / 13,
            independentAnchorCount: 3,
            expectedTokenCount: 13,
            matchedExpectedTokens: 12,
        });
        expect(result.events).toEqual([
            expect.objectContaining({
                kind: "TEXT_DIFFERENCE",
                operation: "SUBSTITUTE",
                startMs: 1920,
                endMs: 2220,
                categoryIds: ["FIXTURE"],
                dictionaryRuleIds: ["fixture-word"],
                T: expect.objectContaining({ value: 1 }),
            }),
        ]);
        expect(JSON.stringify(result)).not.toMatch(/маяк|медный|сигнал/u);
    });

    it("caps an unverified single-word deletion and marks strong heard expected words as counter-evidence", () => {
        const missing = words(observed).filter(({ text }) => text !== "сигнал");
        expect(
            analyzeCensorshipText({
                durationMs: 15000,
                words: missing,
                references: [reference(expected)],
            }).events,
        ).toEqual([
            expect.objectContaining({
                operation: "DELETE",
                T: expect.objectContaining({ value: 0.5 }),
            }),
        ]);
        expect(
            analyzeCensorshipText({
                durationMs: 15000,
                words: words(expected),
                references: [reference(expected)],
                dictionary,
            }).events,
        ).toEqual([
            expect.objectContaining({
                operation: "MATCH",
                C: {
                    value: 1,
                    source: "provided-a",
                    reason: "EXPECTED_WORD_PRESENT",
                },
            }),
        ]);
    });

    it("does not give strong weight to an ASR failure or unanchored lines", () => {
        const transcript = words(observed).map((word) =>
            word.text === "сигнал"
                ? { ...word, vocalConfirmed: false, segmentAvgLogprob: -2 }
                : word,
        );
        expect(
            analyzeCensorshipText({
                durationMs: 15000,
                words: transcript,
                references: [reference(expected)],
            }).events[0],
        ).toMatchObject({ T: { value: 0.5 } });
        const lrc = `[00:01.00]${before}\n[00:04.00]маяк ${middle}\n[00:09.00]${after}`;
        const result = analyzeCensorshipText({
            durationMs: 15000,
            words: words(observed).map((word) => ({
                ...word,
                probability: 0.3,
            })),
            references: [reference("", { syncedLyrics: lrc })],
        });
        expect(result.coverage.reliable).toBe(false);
        expect(result.events.every((event) => event.T?.value !== 1)).toBe(true);
        expect(result.reasons).toContain("WEAK_ANCHORS");
    });

    it("deduplicates mirror transcripts and reports an independently plausible conflicting edition", () => {
        const result = analyzeCensorshipText({
            durationMs: 15000,
            words: words(observed),
            references: [
                reference(expected),
                reference(expected.toUpperCase(), {
                    id: "mirror",
                    familyId: "mirror",
                }),
                reference(observed, {
                    id: "other-edition",
                    familyId: "other-edition",
                }),
            ],
        });
        expect(result.referenceAssessments).toHaveLength(2);
        expect(result).toMatchObject({
            versionConflict: true,
            reasons: ["VERSION_CONFLICT"],
        });
        expect(result.events[0]).toMatchObject({
            T: { value: 0.5 },
            C: { value: 0.5, reason: "VERSION_CONFLICT" },
        });
    });

    it("counts an empty ASR gap as a conflict only when an independent edition matches across it", () => {
        const heard = `${before} ${middle} ${after}`;
        const transcript = words(observed)
            .map((word, index) =>
                index === 3 ? { ...word, startMs: 2500, endMs: 2800 } : word,
            )
            .filter(({ text }) => text !== "сигнал");
        const input = {
            durationMs: 15000,
            words: transcript,
            independentlyVerifiedWindows: [{ startMs: 2800, endMs: 5300 }],
        };
        const localEdition = reference(heard, { id: "local-mirror" });
        expect(
            analyzeCensorshipText({
                ...input,
                references: [reference(expected), localEdition],
            }),
        ).toMatchObject({
            versionConflict: false,
            reasons: [],
            events: [
                {
                    operation: "DELETE",
                    startMs: 2800,
                    endMs: 5300,
                    T: { value: 1, reason: "RELIABLE_LOCAL_DIFFERENCE" },
                },
            ],
        });
        expect(
            analyzeCensorshipText({
                ...input,
                references: [
                    reference(expected),
                    { ...localEdition, id: "edition-b", familyId: "other" },
                ],
            }),
        ).toMatchObject({
            versionConflict: true,
            reasons: ["VERSION_CONFLICT"],
            events: [
                {
                    operation: "DELETE",
                    startMs: 2800,
                    endMs: 5300,
                    T: { value: 0.5, reason: "VERSION_CONFLICT" },
                    C: { value: 0.5, reason: "VERSION_CONFLICT" },
                },
            ],
        });
    });

    it("treats a long bracketed divergence as version uncertainty only with reliable ASR", () => {
        const variant = Array.from({ length: 12 }, (_, i) => `флюм${i}`);
        const input = {
            durationMs: 15000,
            references: [
                reference(
                    `${before} ${variant.map((_, i) => `кварц${i}`).join(" ")} ${middle} ${after}`,
                ),
            ],
        };
        const transcript = (vocalConfirmed: boolean) =>
            words(observed).flatMap((word) =>
                word.text === "сигнал"
                    ? variant.map((text, i) => ({
                          ...word,
                          text,
                          startMs: word.startMs + 160 * i,
                          endMs: word.startMs + 160 * i + 100,
                          vocalConfirmed,
                      }))
                    : [word],
            );
        expect(
            analyzeCensorshipText({ ...input, words: transcript(true) }),
        ).toMatchObject({
            versionConflict: true,
            reasons: ["WEAK_ANCHORS", "VERSION_CONFLICT"],
            events: [],
        });
        expect(
            analyzeCensorshipText({ ...input, words: transcript(false) }),
        ).toMatchObject({
            versionConflict: false,
            reasons: ["WEAK_ANCHORS"],
            events: [],
        });
    });

    it("fits LRC against three timed anchor regions but keeps unbracketed deletions line-only", () => {
        const transcript = words(observed).map((word) => ({
            ...word,
            startMs: word.startMs + 500,
            endMs: word.endMs + 500,
        }));
        const lrc = (second: string, third: string) =>
            `[00:00.000]шунт\n[00:01.000]${before} маяк\n[${second}]${middle}\n[${third}]${after}\n[00:14.000]кварц`;
        const analyze = (syncedLyrics: string) =>
            analyzeCensorshipText({
                durationMs: 16000,
                words: transcript,
                references: [reference("", { syncedLyrics })],
            });
        expect(analyze(lrc("00:06.300", "00:11.820"))).toMatchObject({
            coverage: { reliable: true, independentAnchorCount: 3 },
            referenceAssessments: [
                { lrc: { offsetMs: -500, drift: 1, medianErrorMs: 0 } },
            ],
            events: [
                {
                    operation: "DELETE",
                    startMs: 0,
                    endMs: 500,
                    timeUncertaintyMs: 1501,
                    localization: "LINE_ONLY",
                    T: { value: 0.5, reason: "LINE_ONLY" },
                },
                { operation: "SUBSTITUTE", localization: "WORD_WINDOW" },
                {
                    operation: "DELETE",
                    startMs: 13500,
                    endMs: 16000,
                    timeUncertaintyMs: 2500,
                    localization: "LINE_ONLY",
                    T: { value: 0.5, reason: "LINE_ONLY" },
                },
            ],
        });
        const partlyMistimed = lrc("00:06.300", "00:11.820").replace(
            "держит направление",
            "\n[00:08.060]держит направление",
        );
        expect(analyze(partlyMistimed)).toMatchObject({
            referenceAssessments: [
                { lrc: { offsetMs: -500, drift: 1, medianErrorMs: 0 } },
            ],
        });
        for (const [second, third] of [
            ["00:05.300", "00:09.820"], // Large drift.
            ["00:01.100", "00:01.200"], // No sufficiently spaced timing pairs.
        ]) {
            expect(analyze(lrc(second, third))).toMatchObject({
                coverage: { reliable: true },
                referenceAssessments: [{ lrc: null }],
                events: [
                    { operation: "SUBSTITUTE", localization: "WORD_WINDOW" },
                ],
            });
        }
    });

    it("keeps invalid ASR times and low-quality expected words out of coverage and counter-evidence", () => {
        const transcript = words(expected);
        const result = analyzeCensorshipText({
            durationMs: 15000,
            words: [
                ...transcript
                    .map((word) =>
                        word.text === "маяк"
                            ? { ...word, probability: 1.1 }
                            : word,
                    )
                    .reverse(),
                { ...transcript[4], startMs: -1 },
                { ...transcript[4], endMs: 15001 },
            ],
            references: [reference(expected)],
            dictionary,
        });
        expect(result).toMatchObject({
            coverage: {
                reliable: true,
                independentAnchorCount: 3,
                expectedTokenCount: 13,
                matchedExpectedTokens: 12,
            },
            reasons: [],
            events: [],
        });
        expect(
            analyzeCensorshipText({
                durationMs: 15000,
                words: transcript.map((word) => ({
                    ...word,
                    segmentAvgLogprob: Number.NaN,
                })),
                references: [reference(expected)],
                dictionary,
            }),
        ).toMatchObject({
            coverage: { reliable: false, matchedExpectedTokens: 0 },
            reasons: ["LOW_ASR_QUALITY", "WEAK_ANCHORS"],
            events: [],
        });
    });

    it("keeps reliable ASR distinct from usable reference text and bounds unanchored alignment", () => {
        const input = { durationMs: 15000, words: words(observed) };
        expect(
            analyzeCensorshipText({
                ...input,
                references: [reference("  \n "), reference("[00:04.00]")],
            }),
        ).toEqual({
            coverage: {
                reliable: false,
                informativeTokenCoverage: 0,
                independentAnchorCount: 0,
                expectedTokenCount: 0,
                matchedExpectedTokens: 0,
                reliableAnchorCount: 0,
            },
            reasons: ["NO_AUTHORIZED_TEXT"],
            referenceAssessments: [],
            events: [],
            versionConflict: false,
        });
        const unanchored = "флюмар ".repeat(201);
        expect(
            analyzeCensorshipText({
                ...input,
                references: [reference(unanchored)],
            }),
        ).toMatchObject({
            coverage: { reliable: false, expectedTokenCount: 201 },
            reasons: ["WEAK_ANCHORS", "TEXT_ALIGNMENT_LIMIT"],
            events: [],
        });
        const oversized = tokenizeCensorshipText("флюмар ".repeat(256));
        expect(() => alignCensorshipTokens(oversized, oversized)).toThrow(
            RangeError,
        );
    });

    it("uses deterministic reference rankings and leaves insertions and masked variants weak", () => {
        const result = analyzeCensorshipText({
            durationMs: 15000,
            words: words(observed),
            references: [
                reference(expected, { id: "b" }),
                reference(`${before} ма** ${middle} ${after}`, { id: "a" }),
                reference(`${before} ${middle} ${after}`, { id: "c" }),
            ],
        });
        expect(result.referenceAssessments.map(({ id }) => id)).toEqual([
            "a",
            "c",
            "b",
        ]);
        expect(result.versionConflict).toBe(false);
        expect(result.events).toMatchObject([
            {
                referenceId: "a",
                operation: "SUBSTITUTE",
                T: { value: 0.5, reason: "MASKED_REFERENCE" },
            },
            { referenceId: "b", operation: "SUBSTITUTE", T: { value: 1 } },
            { referenceId: "c", operation: "INSERT", T: { value: 0.5 } },
        ]);
    });
});
