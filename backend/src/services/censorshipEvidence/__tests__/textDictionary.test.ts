import { tokenizeCensorshipText } from "../textAlignment";
import {
    matchCensorshipDictionary,
    type CensorshipDictionaryRule,
} from "../textDictionary";

const rule = (
    id: string,
    patch: Partial<CensorshipDictionaryRule>,
): CensorshipDictionaryRule => ({
    id,
    lang: "ru",
    category: "FIXTURE",
    forms: [],
    lemmas: [],
    phrases: [],
    exclusions: [],
    ...patch,
});

it("keeps the longest overlapping phrase and applies exclusions to token matches", () => {
    const tokens = tokenizeCensorshipText(
        "кварц медь шунт красный маяк маячок маяк",
    );
    const rules = [
        rule("single", { forms: ["кварц", "медь", "шунт"] }),
        rule("short", { phrases: ["кварц медь"] }),
        rule("long", { phrases: ["кварц медь шунт"] }),
        rule("local-context", {
            forms: ["маяк"],
            exclusions: ["красный маяк"],
        }),
        rule("wrong-script", { lang: "en", forms: ["маяк"] }),
    ];
    expect(matchCensorshipDictionary(tokens, rules, {})).toEqual([
        { start: 0, end: 3, ruleId: "long", category: "FIXTURE" },
        { start: 6, end: 7, ruleId: "local-context", category: "FIXTURE" },
    ]);
});

it("ranks full forms above controlled lemma/phonetic matches and recognizes only a compatible mask", () => {
    const tokens = tokenizeCensorshipText(
        "шпунта фарз фaрз фа*** ф*** фа********",
    );
    const rules = [
        rule("lemma", { lemmas: ["шпунт", "фарз"] }),
        rule("incompatible-script", { lang: "en", lemmas: ["шпунт"] }),
        rule("controlled-sound", { forms: ["фарс"] }),
        rule("exact", { forms: ["фарз"] }),
        rule("prefix", { forms: ["фазлер"] }),
    ];
    const phonetics = { фарз: "fars", фарс: "fars" };
    expect(
        matchCensorshipDictionary(tokens, rules, {
            lemmas: { шпунта: "шпунт", фарз: "фарз" },
            phonetics,
        }).map(({ start, ruleId }) => [start, ruleId]),
    ).toEqual([
        [0, "lemma"],
        [1, "exact"],
        [2, "exact"],
        [3, "prefix"],
    ]);
    expect(
        matchCensorshipDictionary(tokens.slice(1, 2), rules.slice(0, 3), {
            phonetics,
        }),
    ).toEqual([
        { start: 0, end: 1, ruleId: "controlled-sound", category: "FIXTURE" },
    ]);
});
