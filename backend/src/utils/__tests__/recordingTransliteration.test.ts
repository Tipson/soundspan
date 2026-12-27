import { matchesRecordingText } from "../recordingTransliteration";

describe("recording transliteration", () => {
    it.each([
        ["ламбада", "lambada"],
        ["агата кристи", "agata kristi"],
        ["ночь", "noch"],
        ["жёлтый", "zheltyy"],
        ["нужен xanax", "nuzhen xanax"],
    ])("matches %s and %s in both directions", (left, right) => {
        expect(matchesRecordingText(left, right)).toBe(true);
        expect(matchesRecordingText(right, left)).toBe(true);
    });

    it.each([
        ["брат", "брать"],
        ["ніч", "nich"],
        ["n1nt3nd0", "n1nt3ndo"],
        ["ь", ""],
    ])("keeps %s distinct from %s", (left, right) => {
        expect(matchesRecordingText(left, right)).toBe(false);
        expect(matchesRecordingText(right, left)).toBe(false);
    });
});
