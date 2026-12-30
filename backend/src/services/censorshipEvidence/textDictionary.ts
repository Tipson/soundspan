import {
    tokenizeCensorshipText,
    type CensorshipTextLexicon,
    type CensorshipToken,
} from "./textAlignment";

/** Versioned lexical hints, never a conclusion about intent or legality. */
export interface CensorshipDictionaryRule {
    id: string;
    lang: string;
    category: string;
    forms: readonly string[];
    lemmas: readonly string[];
    phrases: readonly string[];
    exclusions: readonly string[];
}

const normalizedWords = (text: string) =>
    tokenizeCensorshipText(text).map(({ normalized }) => normalized);
const matchesAt = (
    tokens: readonly CensorshipToken[],
    start: number,
    words: readonly string[],
) =>
    words.length > 0 &&
    words.every((word, index) => tokens[start + index]?.normalized === word);

/** Return rule IDs and covered token ranges; never return the dictionary strings. */
export function matchCensorshipDictionary(
    tokens: readonly CensorshipToken[],
    rules: readonly CensorshipDictionaryRule[],
    lexicon: CensorshipTextLexicon,
) {
    const found: Array<{
        start: number;
        end: number;
        ruleId: string;
        category: string;
    }> = [];
    const prepared = rules.map((rule) => ({
        rule,
        forms: rule.forms
            .map(normalizedWords)
            .filter((words) => words.length === 1)
            .map(([word]) => word),
        lemmas: new Set(rule.lemmas.flatMap(normalizedWords)),
        phrases: rule.phrases
            .map(normalizedWords)
            .filter((words) => words.length > 1)
            .sort((a, b) => b.length - a.length),
        exclusions: rule.exclusions
            .map(normalizedWords)
            .filter((words) => words.length > 0),
    }));
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        const candidates = prepared.flatMap(
            ({ rule, forms, lemmas, phrases, exclusions }) => {
                // Avoid treating cross-language substring similarities as full tokens.
                if (
                    (rule.lang === "ru" &&
                        !/\p{Script=Cyrillic}/u.test(token.normalized)) ||
                    (rule.lang === "en" &&
                        !/\p{Script=Latin}/u.test(token.normalized))
                )
                    return [];
                const phrase = phrases.find((words) =>
                    matchesAt(tokens, index, words),
                );
                if (phrase)
                    return [
                        {
                            rule,
                            rank: 100 + phrase.length,
                            size: phrase.length,
                        },
                    ];
                const excluded = exclusions.some((words) => {
                    for (
                        let start = Math.max(0, index - words.length + 1);
                        start <= index;
                        start++
                    ) {
                        if (matchesAt(tokens, start, words)) return true;
                    }
                    return false;
                });
                if (excluded) return [];
                if (forms.includes(token.normalized))
                    return [{ rule, rank: 4, size: 1 }];
                const lemma = lexicon.lemmas?.[token.normalized];
                if (lemma && lemmas.has(lemma))
                    return [{ rule, rank: 3, size: 1 }];
                const sound = lexicon.phonetics?.[token.normalized];
                if (
                    sound &&
                    forms.some((form) => lexicon.phonetics?.[form] === sound)
                )
                    return [{ rule, rank: 2, size: 1 }];
                if (
                    token.masked &&
                    /^[\p{L}]{2,}\*{2,}$/u.test(token.normalized) &&
                    forms.some(
                        (form) =>
                            form.length >= token.normalized.length &&
                            form.startsWith(token.normalized.split("*")[0]),
                    )
                ) {
                    return [{ rule, rank: 1, size: 1 }];
                }
                return [];
            },
        );
        const rank = Math.max(
            0,
            ...candidates.map((candidate) => candidate.rank),
        );
        for (const { rule, size } of candidates.filter(
            (candidate) => candidate.rank === rank,
        )) {
            found.push({
                start: index,
                end: index + size,
                ruleId: rule.id,
                category: rule.category,
            });
        }
        if (rank > 100) index += rank - 101;
    }
    return found;
}
