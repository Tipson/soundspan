import { parseBuffer } from "music-metadata";
import {
    loadSefonDraftMp3,
    searchSefonTrackAudioCandidates,
} from "../trackAudioSefon";
import { createSefonPlayback } from "../musicSources/sefonPlayback";

jest.mock("music-metadata", () => ({ parseBuffer: jest.fn() }), {
    virtual: true,
});
jest.mock("../trackAudioSefon", () => ({
    loadSefonDraftMp3: jest.fn(),
    searchSefonTrackAudioCandidates: jest.fn(),
}));

const recording = {
    title: "Зеркало",
    artists: ["kizaru"],
    duration: 152,
    contentVersion: "unknown" as const,
};
const signal = new AbortController().signal;
const result = {
    title: "Зеркало",
    artist: "Kizaru",
    duration: 152,
    url: "https://sefon.pro/track",
};
const search = jest.mocked(searchSefonTrackAudioCandidates);
const load = jest.mocked(loadSefonDraftMp3);
const parse = jest.mocked(parseBuffer);

it("bounds simultaneous Sefon searches and stops waiting for stalled providers", async () => {
    jest.useFakeTimers();
    try {
        const sefon = createSefonPlayback();
        search.mockImplementation(() => new Promise(() => {}));
        const attempts = Array.from({ length: 3 }, () =>
            sefon.resolve("a", recording, signal),
        );
        await jest.advanceTimersByTimeAsync(0);
        expect(search).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(4000);
        expect(search.mock.calls[0][1]?.aborted).toBe(true);
        await expect(Promise.all(attempts)).resolves.toEqual([
            null,
            null,
            null,
        ]);
    } finally {
        jest.useRealTimers();
    }
});

it("uses the nearest exact Sefon entry and serves a private stable byte range", async () => {
    search.mockResolvedValue([
        { ...result, title: "Зеркало (Remix)" },
        result,
        { ...result, url: "other", duration: 154 },
    ]);
    load.mockResolvedValue(Buffer.from("123456"));
    parse.mockResolvedValue({
        format: { container: "MPEG", codec: "MPEG 1 Layer 3", duration: 152 },
    } as never);
    const sefon = createSefonPlayback();
    const lease = await sefon.resolve("a", recording, signal);
    expect(load).toHaveBeenCalledWith(result.url, search.mock.calls[0][1]);
    expect(sefon.open("b", lease!.leaseId, {})).toBeNull();
    const stream = sefon.open("a", lease!.leaseId, { range: "bytes=1-3" });
    expect(stream).toMatchObject({
        status: 206,
        headers: { "content-range": "bytes 1-3/6" },
    });
    const chunks: Buffer[] = [];
    for await (const chunk of stream!.data) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe("234");
    expect(
        sefon.open("a", lease!.leaseId, { range: "bytes=6-9" }),
    ).toMatchObject({
        status: 416,
        headers: { "content-range": "bytes */6" },
    });
    expect(
        sefon.open("a", lease!.leaseId, {
            range: "bytes=1-3",
            ifRange: '"other-representation"',
            head: true,
        }),
    ).toMatchObject({ status: 200, headers: { "content-length": "6" } });
    sefon.discard("b", lease!.leaseId);
    expect(sefon.open("a", lease!.leaseId, {})).not.toBeNull();
    sefon.discard("a", lease!.leaseId);
    expect(sefon.open("a", lease!.leaseId, {})).toBeNull();
});

it("rejects equally ranked Sefon versions and invalid audio", async () => {
    const sefon = createSefonPlayback();
    search.mockResolvedValueOnce([result, { ...result, url: "other" }]);
    await expect(sefon.resolve("a", recording, signal)).resolves.toBeNull();
    expect(load).not.toHaveBeenCalled();
    search.mockResolvedValueOnce([result]);
    load.mockResolvedValue(Buffer.from("invalid"));
    parse.mockRejectedValue(new Error("not audio"));
    await expect(sefon.resolve("a", recording, signal)).resolves.toBeNull();
});

it("resolves cross-script metadata but skips a remix, wrong artist and wrong duration", async () => {
    const copy = { ...result, title: "Ламбада", artist: "Агата Кристи" };
    search.mockResolvedValue([
        { ...copy, url: "remix", title: "Ламбада (Ремикс)" },
        { ...copy, url: "wrong-artist", artist: "Другая группа" },
        { ...copy, url: "wrong-duration", duration: 200 },
        copy,
    ]);
    load.mockResolvedValue(Buffer.from("123456"));
    parse.mockResolvedValue({
        format: { container: "MPEG", codec: "MPEG 1 Layer 3", duration: 152 },
    } as never);
    const sefon = createSefonPlayback();
    await expect(
        sefon.resolve(
            "a",
            { ...recording, title: "Lambada", artists: ["Agata Kristi"] },
            signal,
        ),
    ).resolves.toMatchObject({ provider: "sefon" });
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(copy.url, search.mock.calls[0][1]);
});
