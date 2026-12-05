import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { getSystemSettings } from "../../utils/systemSettings";
import { loadYouTubeDraftMp3 } from "../trackAudioYoutube";
import { ytMusicService } from "../youtubeMusic";

jest.mock("node:child_process", () => ({ spawn: jest.fn() }));
jest.mock("../../config", () => ({ config: { streaming: {} } }));
jest.mock("../../utils/configValidator", () => ({
    resolveFfmpegBinaryPath: jest.fn(),
}));
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
}));
jest.mock("../trackAudioVersions", () => ({
    MAX_TRACK_AUDIO_DRAFT_BYTES: 16 * 1024 * 1024,
    TrackAudioError: class extends Error {
        constructor(readonly kind: string) {
            super(kind);
        }
    },
}));
jest.mock("../youtubeMusic", () => ({
    ytMusicService: { getStreamProxy: jest.fn() },
}));

const candidate = "9ZgbzS3NdP0";
const provider = jest.mocked(ytMusicService.getStreamProxy);

beforeEach(() => {
    provider.mockReset();
    jest.mocked(getSystemSettings).mockResolvedValue({
        ytMusicEnabled: true,
    } as never);
});

test("uses public YouTube playback and closes an oversized source without converting it", async () => {
    const input = Readable.from([]);
    const signal = new AbortController().signal;
    provider.mockResolvedValue({
        data: input,
        headers: { "content-length": String(48 * 1024 * 1024 + 1) },
    } as never);
    await expect(loadYouTubeDraftMp3(candidate, signal)).rejects.toMatchObject({
        kind: "audio_too_large",
    });
    expect(provider).toHaveBeenCalledWith(
        "__public__",
        candidate,
        "high",
        undefined,
        expect.objectContaining({ signal, purpose: "analysis" }),
    );
    expect(input.destroyed).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
});

test("skips the provider when YouTube Music is disabled", async () => {
    jest.mocked(getSystemSettings).mockResolvedValue({
        ytMusicEnabled: false,
    } as never);
    await expect(
        loadYouTubeDraftMp3(candidate, new AbortController().signal),
    ).rejects.toMatchObject({ kind: "youtube_unavailable" });
    expect(provider).not.toHaveBeenCalled();
});

test("two pending downloads limit admissions and cancellation releases their slots", async () => {
    provider.mockImplementation(
        async (_owner, _id, _quality, _range, options) =>
            new Promise<never>((_resolve, reject) => {
                const signal = options!.signal!;
                signal.addEventListener("abort", () => reject(signal.reason), {
                    once: true,
                });
            }),
    );
    const first = new AbortController();
    const second = new AbortController();
    const inFlight = [
        loadYouTubeDraftMp3(candidate, first.signal),
        loadYouTubeDraftMp3(candidate, second.signal),
    ];
    const cancelled = Promise.allSettled(inFlight);
    try {
        await expect(
            loadYouTubeDraftMp3(candidate, new AbortController().signal),
        ).rejects.toMatchObject({ kind: "import_busy" });
        expect(provider).toHaveBeenCalledTimes(2);
    } finally {
        first.abort();
        second.abort();
        await cancelled;
    }
    expect(await cancelled).toEqual([
        { status: "rejected", reason: first.signal.reason },
        { status: "rejected", reason: second.signal.reason },
    ]);
    provider.mockRejectedValueOnce(new Error("stream unavailable"));
    await expect(
        loadYouTubeDraftMp3(candidate, new AbortController().signal),
    ).rejects.toMatchObject({ kind: "youtube_unavailable" });
    expect(provider).toHaveBeenCalledTimes(3);
});
