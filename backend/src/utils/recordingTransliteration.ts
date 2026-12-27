const russianLetters: Record<string, string> = {
    а: "a",
    б: "b",
    в: "v",
    г: "g",
    д: "d",
    е: "e",
    ё: "e",
    ж: "zh",
    з: "z",
    и: "i",
    й: "y",
    к: "k",
    л: "l",
    м: "m",
    н: "n",
    о: "o",
    п: "p",
    р: "r",
    с: "s",
    т: "t",
    у: "u",
    ф: "f",
    х: "kh",
    ц: "ts",
    ч: "ch",
    ш: "sh",
    щ: "shch",
    ъ: "",
    ы: "y",
    ь: "",
    э: "e",
    ю: "yu",
    я: "ya",
};

const transliterate = (value: string) =>
    value.replace(/[а-яё]/gu, (letter) => russianLetters[letter]);

/** Compare already normalized metadata, allowing one side to use Russian transliteration. */
export function matchesRecordingText(left: string, right: string): boolean {
    // Do not collapse distinct Cyrillic spellings to the same Latin key.
    return (
        left === right ||
        Boolean(
            left &&
            right &&
            (transliterate(left) === right || left === transliterate(right)),
        )
    );
}
