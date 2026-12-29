import { createHash } from "node:crypto";

/** Working normalization/provenance fingerprint version. */
export const CENSORSHIP_TEXT_NORMALIZATION_VERSION = "text-v1";

/** A normalized working token and its original UTF-16 location (internal only). */
export interface CensorshipToken {
    normalized: string;
    start: number;
    end: number;
    masked: boolean;
    lineMs: number | null;
}

/** Content fingerprint shared by synchronized/plain transcriptions. */
export function fingerprintCensorshipTokens(
    tokens: readonly CensorshipToken[],
) {
    return createHash("sha256")
        .update(
            `${CENSORSHIP_TEXT_NORMALIZATION_VERSION}\0${tokens.map((token) => token.normalized).join(" ")}`,
        )
        .digest("hex");
}

/** Controlled, explicitly supplied alternatives; no open-ended fuzzy matching. */
export interface CensorshipTextLexicon {
    lemmas?: Readonly<Record<string, string>>;
    phonetics?: Readonly<Record<string, string>>;
}

/** Edit-path operations in reference-to-recognized order. */
export interface CensorshipTextStep {
    kind: "MATCH" | "DELETE" | "INSERT" | "SUBSTITUTE";
    expectedIndex: number | null;
    observedIndex: number | null;
    cost: number;
}

const LRC_STAMP = /\[(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?\]/gu;
const LRC_INFO = /^\s*\[(?:ar|al|ti|au|by|offset|re|ve|length):[^\]]*\]\s*$/iu;
const SECTION = /^\s*[[(](?:\s*[^\])[\]]*?\s*)[\])]\s*$/u;
const SECTION_NAMES =
    /^(?:(?:первый |второй )?(?:припев|куплет|интро|аутро|бридж|переход)|chorus|verse|intro|outro|bridge|hook|refrain)(?:\s+\d+|\s*[xх×]\s*\d+|\s*:[^[]*)?$/iu;
const CONFUSABLES: Readonly<Record<string, string>> = {
    a: "а",
    c: "с",
    e: "е",
    o: "о",
    p: "р",
    x: "х",
    y: "у",
    k: "к",
    h: "н",
    m: "м",
    t: "т",
    b: "в",
};

function normalizeMixedToken(token: string) {
    if (!/\p{Script=Cyrillic}/u.test(token) || !/\p{Script=Latin}/u.test(token))
        return token;
    if (
        [...token].some(
            (letter) =>
                /\p{Script=Latin}/u.test(letter) && !CONFUSABLES[letter],
        )
    )
        return token;
    return [...token].map((letter) => CONFUSABLES[letter] ?? letter).join("");
}

function workingCopy(line: string) {
    let normalized = "";
    const spans: Array<[number, number]> = [];
    for (const match of line.matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
        const piece = match[0]
            .normalize("NFKC")
            .toLowerCase()
            .replace(/ё/gu, "е");
        for (let index = 0; index < piece.length; index++)
            spans.push([match.index, match.index + match[0].length]);
        normalized += piece;
    }
    return { normalized, spans };
}

/** Tokenize reference/ASR input without changing position offsets or expanding a chorus. */
export function tokenizeCensorshipText(text: string): CensorshipToken[] {
    const lines: Array<{
        tokens: CensorshipToken[];
        stamp: number | null;
        order: number;
    }> = [];
    let offset = 0;
    for (const line of text.split(/(?<=\n)/u)) {
        const stamps = [...line.matchAll(LRC_STAMP)];
        // Only a prefix of LRC tags is structural; punctuation in lyrics stays tokenized.
        let prefixEnd = 0;
        const timings: Array<number | null> = [];
        for (const stamp of stamps) {
            if (line.slice(prefixEnd, stamp.index).trim()) break;
            prefixEnd = stamp.index + stamp[0].length;
            timings.push(
                60000 * Number(stamp[1]) +
                    1000 * Number(stamp[2]) +
                    Number((stamp[3] ?? "").padEnd(3, "0")),
            );
        }
        if (!timings.length) timings.push(null);
        const value = line.slice(prefixEnd);
        const label = value.trim();
        if (
            !LRC_INFO.test(label) &&
            !(
                SECTION.test(label) &&
                SECTION_NAMES.test(label.slice(1, -1).trim())
            )
        ) {
            const { normalized, spans } = workingCopy(value);
            for (const lineMs of timings) {
                const tokens: CensorshipToken[] = [];
                for (const match of normalized.matchAll(
                    /[\p{L}\p{N}\p{M}*]+/gu,
                )) {
                    const endIndex = match.index + match[0].length - 1;
                    if (!/[\p{L}\p{N}*]/u.test(match[0])) continue;
                    tokens.push({
                        normalized: normalizeMixedToken(match[0]),
                        start: offset + prefixEnd + spans[match.index][0],
                        end: offset + prefixEnd + spans[endIndex][1],
                        masked: match[0].includes("*"),
                        lineMs,
                    });
                }
                if (tokens.length)
                    lines.push({ tokens, stamp: lineMs, order: lines.length });
            }
        }
        offset += line.length;
    }
    if (lines.every((line) => line.stamp !== null)) {
        lines.sort((a, b) => a.stamp! - b.stamp! || a.order - b.order);
    }
    return lines.flatMap(({ tokens }) => tokens);
}

function matchingCost(
    a: CensorshipToken,
    b: CensorshipToken,
    lexicon: CensorshipTextLexicon,
): number {
    if (!a.masked && !b.masked) {
        if (a.normalized === b.normalized) return 0;
        const lemma = lexicon.lemmas?.[a.normalized];
        if (
            typeof lemma === "string" &&
            lemma &&
            lemma === lexicon.lemmas?.[b.normalized]
        )
            return 0.2;
        const sound = lexicon.phonetics?.[a.normalized];
        if (
            typeof sound === "string" &&
            sound &&
            sound === lexicon.phonetics?.[b.normalized]
        )
            return 0.5;
    }
    return 1;
}

/** Bounded local weighted Levenshtein, restoring a deterministic minimal edit path. */
export function alignCensorshipTokens(
    expected: readonly CensorshipToken[],
    observed: readonly CensorshipToken[],
    lexicon: CensorshipTextLexicon = {},
): { cost: number; steps: CensorshipTextStep[] } {
    const cols = observed.length + 1;
    const cells = (expected.length + 1) * cols;
    if (cells > 65_536)
        throw new RangeError("Text alignment window exceeds rules-v1 limits");
    const distance = new Uint32Array(cells);
    const choices = new Uint8Array(cells);
    for (let left = 0; left <= expected.length; left++) {
        for (let right = 0; right <= observed.length; right++) {
            const cell = left * cols + right;
            if (left === 0 || right === 0) {
                distance[cell] = (left + right) * 10;
                choices[cell] = left ? 1 : 2;
                continue;
            }
            const lexical =
                matchingCost(expected[left - 1], observed[right - 1], lexicon) *
                10;
            const diagonal = distance[cell - cols - 1] + lexical;
            const deletion = distance[cell - cols] + 10;
            const insertion = distance[cell - 1] + 10;
            distance[cell] = Math.min(diagonal, deletion, insertion);
            choices[cell] =
                diagonal === distance[cell]
                    ? 0
                    : deletion === distance[cell]
                      ? 1
                      : 2;
        }
    }
    const steps: CensorshipTextStep[] = [];
    let left = expected.length;
    let right = observed.length;
    while (left || right) {
        const decision = choices[left * cols + right];
        if (decision === 1)
            steps.push({
                kind: "DELETE",
                expectedIndex: --left,
                observedIndex: null,
                cost: 1,
            });
        else if (decision === 2)
            steps.push({
                kind: "INSERT",
                expectedIndex: null,
                observedIndex: --right,
                cost: 1,
            });
        else {
            const cost = matchingCost(
                expected[--left],
                observed[--right],
                lexicon,
            );
            steps.push({
                kind: cost < 1 ? "MATCH" : "SUBSTITUTE",
                expectedIndex: left,
                observedIndex: right,
                cost,
            });
        }
    }
    return { cost: distance[cells - 1] / 10, steps: steps.reverse() };
}

/** Monotone rare chain coordinates on the two token sequences. */
export interface CensorshipAnchor {
    expectedStart: number;
    observedStart: number;
    length: number;
}

function ngrams<T extends CensorshipToken>(
    tokens: readonly T[],
    length: number,
    qualifies: (window: T[]) => boolean,
) {
    const keys = new Map<string, number>();
    for (let start = 0; start + length <= tokens.length; start++) {
        const window = tokens.slice(start, start + length);
        if (window.some((token) => token.masked)) continue;
        const key = window.map((token) => token.normalized).join(" ");
        // Raw duplicates count even if the second copy has poor recognition quality.
        keys.set(key, keys.has(key) || !qualifies(window) ? -1 : start);
    }
    return keys;
}

/** Choose a maximal exact non-overlapping 3–5-token chain using sparse DP. */
export function selectCensorshipAnchors<T extends CensorshipToken>(
    expected: readonly CensorshipToken[],
    observed: readonly T[],
    reliable: (window: T[]) => boolean,
): CensorshipAnchor[] {
    const candidates: CensorshipAnchor[] = [];
    for (let length = 5; length >= 3; length--) {
        const left = ngrams(expected, length, () => true);
        const right = ngrams(observed, length, reliable);
        for (const [key, expectedStart] of left) {
            const observedStart = right.get(key) ?? -1;
            if (expectedStart >= 0 && observedStart >= 0)
                candidates.push({ expectedStart, observedStart, length });
        }
    }
    candidates.sort(
        (a, b) =>
            a.expectedStart - b.expectedStart ||
            a.observedStart - b.observedStart ||
            b.length - a.length,
    );
    const ends = candidates
        .map((anchor, index) => ({
            index,
            end: anchor.expectedStart + anchor.length,
        }))
        .sort((a, b) => a.end - b.end || a.index - b.index);
    const best = new Int32Array(observed.length + 2).fill(-1);
    const scores = new Int32Array(candidates.length);
    const previous = new Int32Array(candidates.length).fill(-1);
    const higher = (left: number, right: number) =>
        left >= 0 &&
        (right < 0 ||
            scores[left] > scores[right] ||
            (scores[left] === scores[right] && left < right));
    let eligible = 0;
    let winner = -1;
    for (const [index, anchor] of candidates.entries()) {
        while (
            eligible < ends.length &&
            ends[eligible].end <= anchor.expectedStart
        ) {
            const prior = ends[eligible++].index;
            const end =
                candidates[prior].observedStart + candidates[prior].length;
            for (let slot = end + 1; slot < best.length; slot += slot & -slot) {
                if (higher(prior, best[slot])) best[slot] = prior;
            }
        }
        for (
            let slot = anchor.observedStart + 1;
            slot > 0;
            slot -= slot & -slot
        ) {
            if (higher(best[slot], previous[index]))
                previous[index] = best[slot];
        }
        scores[index] =
            anchor.length + (previous[index] < 0 ? 0 : scores[previous[index]]);
        if (higher(index, winner)) winner = index;
    }
    const selected: CensorshipAnchor[] = [];
    for (; winner >= 0; winner = previous[winner])
        selected.push(candidates[winner]);
    return selected.reverse();
}
