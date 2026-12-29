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
});
