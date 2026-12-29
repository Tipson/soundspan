import dictionaryV1 from "./dictionary.v1.json";
import type { CensorshipEventInput } from "./scoring";
import {
    alignCensorshipTokens,
    fingerprintCensorshipTokens as fingerprint,
    selectCensorshipAnchors,
    tokenizeCensorshipText,
    type CensorshipAnchor,
    type CensorshipTextLexicon,
    type CensorshipTextStep,
    type CensorshipToken,
} from "./textAlignment";
import {
    matchCensorshipDictionary,
    type CensorshipDictionaryRule,
} from "./textDictionary";

export {
    CENSORSHIP_TEXT_NORMALIZATION_VERSION,
    tokenizeCensorshipText,
} from "./textAlignment";
/** Starter category hints; dictionaries do not raise a misheard word to proof. */
export const CENSORSHIP_DICTIONARY_VERSION = "dictionary-v1";

/** Internal ASR token on the original timeline, with its source segment quality. */
export interface CensorshipWhisperWord {
    text: string;
    startMs: number;
    endMs: number;
    probability?: number | null;
    segmentAvgLogprob?: number | null;
    vocalConfirmed?: boolean;
}

/** Material already authorized for internal processing, never an API DTO. */
export interface CensorshipTextReference {
    id: string;
    familyId: string;
    quality: "strict" | "weak_length_match" | "provided";
    plainLyrics?: string | null;
    syncedLyrics?: string | null;
}

/** Pure stage input; an independent verification window is not a Whisper retry. */
export interface CensorshipTextInput {
    durationMs: number;
    words: readonly CensorshipWhisperWord[];
    references: readonly CensorshipTextReference[];
    dictionary?: readonly CensorshipDictionaryRule[];
    lexicon?: CensorshipTextLexicon;
    independentlyVerifiedWindows?: ReadonlyArray<{
        startMs: number;
        endMs: number;
    }>;
}

/** Sanitized local evidence ready for scoring; no reference text or ASR words. */
export interface CensorshipTextEvent extends CensorshipEventInput {
    kind: "TEXT_DIFFERENCE";
    operation: CensorshipTextStep["kind"];
    referenceId: string;
    categoryIds: string[];
    dictionaryRuleIds: string[];
    localization: "WORD_WINDOW" | "LINE_ONLY" | "WEAK_ANCHORS";
}

/** Auditable reliability and coverage for one authorized text edition. */
export interface CensorshipTextCoverage {
    reliable: boolean;
    informativeTokenCoverage: number;
    independentAnchorCount: number;
    expectedTokenCount: number;
    matchedExpectedTokens: number;
    reliableAnchorCount: number;
}

/** Text stage result; includes fingerprints and timings, never text or words. */
export interface CensorshipTextResult {
    events: CensorshipTextEvent[];
    coverage: CensorshipTextCoverage;
    versionConflict: boolean;
    reasons: string[];
    referenceAssessments: Array<
        CensorshipTextCoverage & {
            id: string;
            familyId: string;
            fingerprint: string;
            quality: CensorshipTextReference["quality"];
            lrc: {
                offsetMs: number;
                drift: number;
                medianErrorMs: number;
            } | null;
        }
    >;
}

const MAX_WORKING_TOKENS = 6_000;
const MAX_REFERENCE_CHARACTERS = 96_000;
const MAX_EDIT_WINDOW_TOKENS = 200;
const STOP_WORDS = new Set(
    "в во и а но я ты мы вы он она не на с со к по для у за про о об от the a an i of to in on and you me my or is".split(
        " ",
    ),
);
const median = (input: number[]) => {
    const values = [...input].sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    return values.length % 2
        ? values[middle]
        : ((values[middle - 1] ?? 0) + (values[middle] ?? 0)) / 2;
};
const informative = (token: CensorshipToken) =>
    !token.masked &&
    /\p{L}/u.test(token.normalized) &&
    !STOP_WORDS.has(token.normalized);
const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

type Observed = CensorshipToken & CensorshipWhisperWord;
type Analyzed = ReturnType<typeof analyzeReference>;
type Window = {
    startMs: number;
    endMs: number;
    timeUncertaintyMs: number;
    localization: CensorshipTextEvent["localization"];
};
type Edit = {
    expected: number[];
    observed: number[];
    left: CensorshipAnchor | null;
    right: CensorshipAnchor | null;
    previousObserved: number | null;
    nextObserved: number | null;
};

function observedTokens(input: CensorshipTextInput): Observed[] {
    return input.words
        .slice(0, MAX_WORKING_TOKENS)
        .flatMap((word) => {
            if (
                !Number.isSafeInteger(word.startMs) ||
                !Number.isSafeInteger(word.endMs) ||
                word.startMs < 0 ||
                word.endMs <= word.startMs ||
                word.endMs > input.durationMs ||
                word.text.length > 256
            )
                return [];
            return tokenizeCensorshipText(word.text).map((token) => ({
                ...token,
                ...word,
            }));
        })
        .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
        .slice(0, MAX_WORKING_TOKENS);
}

function reliableAudio(words: readonly Observed[]) {
    return (
        words.length > 0 &&
        words.every(
            (word) =>
                word.vocalConfirmed &&
                Number.isFinite(word.segmentAvgLogprob) &&
                word.segmentAvgLogprob! >= -1,
        ) &&
        median(
            words.map((word) =>
                typeof word.probability === "number" && word.probability <= 1
                    ? word.probability
                    : 0,
            ),
        ) >= 0.6
    );
}

function fitLrc(
    expected: CensorshipToken[],
    observed: Observed[],
    anchors: CensorshipAnchor[],
) {
    const byLine = new Map<number, number>();
    for (const anchor of anchors) {
        for (let offset = 0; offset < anchor.length; offset++) {
            const referenceMs = expected[anchor.expectedStart + offset].lineMs;
            const subjectMs = observed[anchor.observedStart + offset].startMs;
            if (
                referenceMs !== null &&
                (!byLine.has(referenceMs) ||
                    byLine.get(referenceMs)! > subjectMs)
            )
                byLine.set(referenceMs, subjectMs);
        }
    }
    const points = [...byLine].sort((a, b) => a[0] - b[0]);
    if (points.length < 3) return null;
    const sample = points.filter(
        (_, index) => index % Math.ceil(points.length / 60) === 0,
    );
    const slopes = sample.flatMap(([lrc, audio], index) =>
        sample
            .slice(index + 1)
            .flatMap(([laterLrc, laterAudio]) =>
                laterLrc - lrc >= 1500
                    ? [(laterAudio - audio) / (laterLrc - lrc)]
                    : [],
            ),
    );
    if (slopes.length < 2) return null;
    const drift = median(slopes);
    if (Math.abs(drift - 1) > 0.02) return null;
    const offsetMs = median(points.map(([lrc, audio]) => audio - lrc * drift));
    const medianErrorMs = Math.round(
        median(
            points.map(([lrc, audio]) =>
                Math.abs(audio - offsetMs - lrc * drift),
            ),
        ),
    );
    if (medianErrorMs > 1250) return null;
    return {
        offsetMs: Math.round(offsetMs),
        drift: Math.round(drift * 1e6) / 1e6,
        medianErrorMs,
    };
}

function gaps(
    expected: CensorshipToken[],
    observed: Observed[],
    anchors: CensorshipAnchor[],
    lexicon: CensorshipTextLexicon,
) {
    const matches = new Map<number, number>();
    const edits: Edit[] = [];
    let truncated = false;
    for (let index = 0; index <= anchors.length; index++) {
        const left = anchors[index - 1] ?? null;
        const right = anchors[index] ?? null;
        const startExpected = left ? left.expectedStart + left.length : 0;
        const startObserved = left ? left.observedStart + left.length : 0;
        if (left) {
            for (let token = 0; token < left.length; token++)
                matches.set(
                    left.expectedStart + token,
                    left.observedStart + token,
                );
        }
        const localExpected = expected.slice(
            startExpected,
            right?.expectedStart,
        );
        const localObserved = observed.slice(
            startObserved,
            right?.observedStart,
        );
        if (
            localExpected.length > MAX_EDIT_WINDOW_TOKENS ||
            localObserved.length > MAX_EDIT_WINDOW_TOKENS
        ) {
            truncated = true;
            continue;
        }
        const { steps } = alignCensorshipTokens(
            localExpected,
            localObserved,
            lexicon,
        );
        let open: Edit | null = null;
        let lastObserved = left ? startObserved - 1 : null;
        for (const step of steps) {
            const ei =
                step.expectedIndex === null
                    ? null
                    : startExpected + step.expectedIndex;
            const oi =
                step.observedIndex === null
                    ? null
                    : startObserved + step.observedIndex;
            if (step.kind === "MATCH") {
                if (open) {
                    open.nextObserved = oi;
                    edits.push(open);
                    open = null;
                }
                if (
                    ei !== null &&
                    oi !== null &&
                    step.cost <= 0.2 &&
                    reliableAudio([observed[oi]])
                )
                    matches.set(ei, oi);
            } else {
                open ??= {
                    expected: [],
                    observed: [],
                    left,
                    right,
                    previousObserved: lastObserved,
                    nextObserved: right?.observedStart ?? null,
                };
                if (ei !== null) open.expected.push(ei);
                if (oi !== null) open.observed.push(oi);
            }
            if (oi !== null) lastObserved = oi;
        }
        if (open) edits.push(open);
    }
    return { matches, edits, truncated };
}

function wordWindow(
    edit: Edit,
    expected: CensorshipToken[],
    observed: Observed[],
    lrc: ReturnType<typeof fitLrc>,
    durationMs: number,
): Window | null {
    const heard = edit.observed.map((index) => observed[index]);
    const previous =
        edit.previousObserved === null ? null : observed[edit.previousObserved];
    const next =
        edit.nextObserved === null ? null : observed[edit.nextObserved];
    if (heard.length && ((edit.left && edit.right) || reliableAudio(heard))) {
        return {
            startMs: heard[0].startMs,
            endMs: Math.max(...heard.map((word) => word.endMs)),
            timeUncertaintyMs:
                edit.left && edit.right && reliableAudio(heard) ? 250 : 1600,
            localization:
                edit.left && edit.right && reliableAudio(heard)
                    ? "WORD_WINDOW"
                    : "WEAK_ANCHORS",
        };
    }
    if (
        previous &&
        next &&
        next.startMs > previous.endMs &&
        edit.left &&
        edit.right
    ) {
        const uncertainty = Math.ceil((next.startMs - previous.endMs) / 2);
        return {
            startMs: previous.endMs,
            endMs: next.startMs,
            timeUncertaintyMs: uncertainty,
            localization: uncertainty <= 1500 ? "WORD_WINDOW" : "WEAK_ANCHORS",
        };
    }
    const lineMs = expected[edit.expected[0]]?.lineMs;
    if (lineMs != null && lrc) {
        const nextLine = expected
            .slice(edit.expected[0] + 1)
            .find(
                (token) => token.lineMs !== null && token.lineMs > lineMs,
            )?.lineMs;
        const startMs = Math.max(
            0,
            Math.round(lineMs * lrc.drift + lrc.offsetMs),
        );
        const endMs = Math.min(
            durationMs,
            nextLine !== undefined && nextLine !== null
                ? Math.round(nextLine * lrc.drift + lrc.offsetMs)
                : startMs + 4000,
        );
        if (endMs > startMs)
            return {
                startMs,
                endMs,
                timeUncertaintyMs: Math.max(
                    1501,
                    endMs - startMs + lrc.medianErrorMs,
                ),
                localization: "LINE_ONLY",
            };
    }
    return null;
}

function analyzeReference(
    input: CensorshipTextInput,
    ref: CensorshipTextReference,
    expected: CensorshipToken[],
    observed: Observed[],
) {
    const lexicon = input.lexicon ?? {};
    const anchors = selectCensorshipAnchors(
        expected,
        observed,
        (window) =>
            reliableAudio(window) &&
            window.every(
                (word, index) =>
                    index === 0 ||
                    word.startMs - window[index - 1].endMs <= 1500,
            ),
    );
    const lrc = fitLrc(expected, observed, anchors);
    const independentAnchorCount = new Set(
        anchors.map((anchor) => {
            const first = observed[anchor.observedStart];
            return Math.min(
                2,
                Math.floor((3 * first.startMs) / input.durationMs),
            );
        }),
    ).size;
    const { matches, edits, truncated } = gaps(
        expected,
        observed,
        anchors,
        lexicon,
    );
    const expectedTokenCount = expected.filter(informative).length;
    const matchedExpectedTokens = [...matches].filter(
        ([index, word]) =>
            informative(expected[index]) && reliableAudio([observed[word]]),
    ).length;
    const informativeTokenCoverage = expectedTokenCount
        ? matchedExpectedTokens / expectedTokenCount
        : 0;
    const measurable = edits.flatMap((edit) => {
        const window = wordWindow(
            edit,
            expected,
            observed,
            lrc,
            input.durationMs,
        );
        return window ? [{ edit, window }] : [];
    });
    const localized = measurable.filter(
        ({ edit, window }) =>
            edit.left &&
            edit.right &&
            edit.expected.length <= 4 &&
            edit.observed.length <= 4 &&
            window.endMs - window.startMs <= 4500,
    );
    const excluded = localized.reduce(
        (sum, { edit }) =>
            sum +
            edit.expected.filter((index) => informative(expected[index]))
                .length,
        0,
    );
    const outside = Math.max(1, expectedTokenCount - excluded);
    const reliable =
        !truncated &&
        independentAnchorCount >= 3 &&
        matchedExpectedTokens / outside >= 0.7 &&
        informativeTokenCoverage >= 0.5;
    const dictionary = matchCensorshipDictionary(
        expected,
        input.dictionary ?? dictionaryV1,
        lexicon,
    );
    const events: CensorshipTextEvent[] = [];
    const isLongDisagreement = measurable.some(
        ({ edit }) =>
            edit.left &&
            edit.right &&
            edit.expected.length >= 12 &&
            edit.observed.length >= 8 &&
            reliableAudio(edit.observed.map((index) => observed[index])),
    );
    for (const { edit, window } of measurable) {
        if (edit.expected.length > 4 || edit.observed.length > 4) continue;
        const operation =
            edit.expected.length === 0
                ? "INSERT"
                : edit.observed.length === 0
                  ? "DELETE"
                  : "SUBSTITUTE";
        const masked = edit.expected.some((index) => expected[index].masked);
        const independentlyChecked =
            input.independentlyVerifiedWindows?.some(
                (check) =>
                    check.startMs <= window.startMs &&
                    check.endMs >= window.endMs,
            ) ?? false;
        const strong =
            reliable &&
            window.localization === "WORD_WINDOW" &&
            !masked &&
            operation !== "INSERT" &&
            (operation === "SUBSTITUTE"
                ? reliableAudio(edit.observed.map((index) => observed[index]))
                : independentlyChecked);
        const reason = strong
            ? "RELIABLE_LOCAL_DIFFERENCE"
            : masked
              ? "MASKED_REFERENCE"
              : window.localization !== "WORD_WINDOW"
                ? window.localization
                : operation === "DELETE" && !independentlyChecked
                  ? "UNVERIFIED_ASR_DELETION"
                  : "WEAK_TEXT_DIFFERENCE";
        const symbols = dictionary.filter((hit) =>
            edit.expected.some(
                (index) => index >= hit.start && index < hit.end,
            ),
        );
        const start =
            edit.expected[0] ??
            (edit.left ? edit.left.expectedStart + edit.left.length : 0);
        const end = edit.expected.at(-1) ?? start;
        // Phrase, operation and local context identify repeats, not a single word alone.
        const independenceKey = `text:${operation}:${fingerprint(expected.slice(Math.max(0, start - 2), end + 3))}`;
        events.push({
            ...window,
            id: `text:${ref.id}:${operation}:${window.startMs}:${window.endMs}`,
            kind: "TEXT_DIFFERENCE",
            operation,
            referenceId: ref.id,
            independenceKey,
            T: { value: strong ? 1 : 0.5, source: ref.id, reason },
            categoryIds: [...new Set(symbols.map((hit) => hit.category))].sort(
                compareIds,
            ),
            dictionaryRuleIds: [
                ...new Set(symbols.map((hit) => hit.ruleId)),
            ].sort(compareIds),
        });
    }
    if (reliable) {
        for (const hit of dictionary) {
            const heard = expected
                .slice(hit.start, hit.end)
                .flatMap((token, offset) => {
                    const word = matches.get(hit.start + offset);
                    return word !== undefined &&
                        token.normalized === observed[word].normalized &&
                        reliableAudio([observed[word]])
                        ? [observed[word]]
                        : [];
                });
            if (heard.length !== hit.end - hit.start) continue;
            const startMs = heard[0].startMs;
            const endMs = Math.max(...heard.map((word) => word.endMs));
            events.push({
                id: `text:${ref.id}:heard:${hit.ruleId}:${startMs}:${endMs}`,
                kind: "TEXT_DIFFERENCE",
                operation: "MATCH",
                startMs,
                endMs,
                timeUncertaintyMs: 250,
                localization: "WORD_WINDOW",
                referenceId: ref.id,
                T: { value: 0, source: ref.id, reason: "MATCHED_TEXT" },
                C: {
                    value: 1,
                    source: ref.id,
                    reason: "EXPECTED_WORD_PRESENT",
                },
                categoryIds: [hit.category],
                dictionaryRuleIds: [hit.ruleId],
            });
        }
    }
    return {
        ref,
        expected,
        events,
        matches,
        isLongDisagreement,
        truncated,
        assessment: {
            id: ref.id,
            familyId: ref.familyId,
            fingerprint: fingerprint(expected),
            quality: ref.quality,
            reliable,
            informativeTokenCoverage,
            independentAnchorCount,
            expectedTokenCount,
            matchedExpectedTokens,
            reliableAnchorCount: anchors.length,
            lrc,
        },
    };
}

function overlaps(
    left: { startMs: number; endMs: number },
    right: { startMs: number; endMs: number },
) {
    return left.startMs < right.endMs && right.startMs < left.endMs;
}

function conflictingEdition(
    event: CensorshipTextEvent,
    current: Analyzed,
    others: Analyzed[],
    observed: Observed[],
) {
    return (
        event.operation !== "MATCH" &&
        current.assessment.reliable &&
        others.some((other) => {
            if (
                other === current ||
                other.ref.familyId === current.ref.familyId ||
                !other.assessment.reliable
            )
                return false;
            const matched = new Set(other.matches.values());
            const inWindow = observed.flatMap((word, index) =>
                overlaps(event, word) ? [index] : [],
            );
            if (
                inWindow.length &&
                inWindow.every((index) => matched.has(index))
            ) {
                return !other.events.some(
                    (candidate) =>
                        candidate.operation !== "MATCH" &&
                        overlaps(candidate, event),
                );
            }
            if (!inWindow.length && event.operation === "DELETE") {
                let before = observed.length - 1;
                while (before >= 0 && observed[before].endMs > event.startMs)
                    before--;
                const after = observed.findIndex(
                    (word) => word.startMs >= event.endMs,
                );
                const aligned = [...other.matches.entries()];
                const left = aligned.find(([, index]) => index === before)?.[0];
                const right = aligned.find(([, index]) => index === after)?.[0];
                return left !== undefined && right === left + 1;
            }
            return false;
        })
    );
}

/** Identify local text differences and coverage using authorized material only. */
export function analyzeCensorshipText(
    input: CensorshipTextInput,
): CensorshipTextResult {
    const observed = observedTokens(input);
    const seen = new Set<string>();
    const references = input.references
        .slice(0, 30)
        .flatMap((ref) => {
            const raw =
                ref.syncedLyrics?.trim() || ref.plainLyrics?.trim() || "";
            if (!raw || raw.length > MAX_REFERENCE_CHARACTERS) return [];
            const tokens = tokenizeCensorshipText(raw);
            if (!tokens.length || tokens.length > MAX_WORKING_TOKENS) return [];
            const hash = fingerprint(tokens);
            if (seen.has(hash)) return [];
            seen.add(hash);
            return [{ ref, tokens }];
        })
        .slice(0, 3);
    const analyses = references.map(({ ref, tokens }) =>
        analyzeReference(input, ref, tokens, observed),
    );
    analyses.sort(
        (a, b) =>
            Number(b.assessment.reliable) - Number(a.assessment.reliable) ||
            b.assessment.informativeTokenCoverage -
                a.assessment.informativeTokenCoverage ||
            compareIds(a.ref.id, b.ref.id),
    );
    const coverage: CensorshipTextCoverage = analyses[0]?.assessment ?? {
        reliable: false,
        informativeTokenCoverage: 0,
        independentAnchorCount: 0,
        expectedTokenCount: 0,
        matchedExpectedTokens: 0,
        reliableAnchorCount: 0,
    };
    let versionConflict = analyses.some(
        ({ isLongDisagreement }) => isLongDisagreement,
    );
    const events = analyses.flatMap((analysis) =>
        analysis.events.map((event) => {
            if (!conflictingEdition(event, analysis, analyses, observed))
                return event;
            versionConflict = true;
            return {
                ...event,
                T: {
                    value: 0.5 as const,
                    source: event.referenceId,
                    reason: "VERSION_CONFLICT",
                },
                C: {
                    value: 0.5 as const,
                    source: event.referenceId,
                    reason: "VERSION_CONFLICT",
                },
            };
        }),
    );
    events.sort((a, b) => a.startMs - b.startMs || compareIds(a.id, b.id));
    return {
        events,
        coverage: {
            reliable: coverage.reliable,
            informativeTokenCoverage: coverage.informativeTokenCoverage,
            independentAnchorCount: coverage.independentAnchorCount,
            expectedTokenCount: coverage.expectedTokenCount,
            matchedExpectedTokens: coverage.matchedExpectedTokens,
            reliableAnchorCount: coverage.reliableAnchorCount,
        },
        referenceAssessments: analyses.map(({ assessment }) => assessment),
        versionConflict,
        reasons: [
            ...(!references.length ? ["NO_AUTHORIZED_TEXT"] : []),
            ...(!observed.some((word) => reliableAudio([word]))
                ? ["LOW_ASR_QUALITY"]
                : []),
            ...(references.length && !coverage.reliable
                ? ["WEAK_ANCHORS"]
                : []),
            ...(analyses.some((entry) => entry.truncated)
                ? ["TEXT_ALIGNMENT_LIMIT"]
                : []),
            ...(versionConflict ? ["VERSION_CONFLICT"] : []),
        ],
    };
}
