import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../config";
import { resolveApprovedYouTubePlayback } from "../musicSources/approvedYouTubePlayback";
import { musicSourceResolver } from "../musicSources/runtime";

jest.mock("../../config", () => ({ config: { music: { musicPath: "" } } }));
jest.mock("../musicSources/runtime", () => ({
    musicSourceResolver: { resolve: jest.fn() },
}));

const videoId = "jNQXAC9IVRw";
const root = () => config.music.musicPath;
const wanted = {
    title: "Song",
    artists: ["Artist"],
    duration: 180,
    contentVersion: "unknown" as const,
};
const native = {
    provider: "vk" as const,
    id: "123_456",
    title: "Song (EDIT)",
    artists: ["Artist & Guest"],
    duration: 180,
    contentVersion: "unknown" as const,
};
const approved = {
    youtube: {
        videoId,
        title: wanted.title,
        artist: wanted.artists[0],
        duration: wanted.duration,
    },
    native,
};
const signal = () => new AbortController().signal;
const setApprovals = async (value: unknown) =>
    writeFile(
        join(root(), ".track-audio", "approved-youtube-playback.json"),
        JSON.stringify(value),
    );

beforeEach(async () => {
    config.music.musicPath = await mkdtemp(
        join(tmpdir(), "soundspan-approved-"),
    );
    await mkdir(join(root(), ".track-audio"));
});
afterEach(async () => {
    await rm(root(), { recursive: true, force: true });
});

it("resolves the selected provider recording from an initial video ID or a fresh recovery request", async () => {
    await setApprovals([approved]);
    const lease = {
        provider: "vk" as const,
        leaseId: "a".repeat(48),
        streamPath: "/lease",
        expiresAt: 123,
    };
    jest.mocked(musicSourceResolver.resolve).mockResolvedValue(lease);
    for (const original of [{ videoId }, wanted]) {
        await expect(
            resolveApprovedYouTubePlayback("user", original, signal()),
        ).resolves.toEqual(lease);
    }
    const { provider, id, ...recording } = native;
    expect(musicSourceResolver.resolve).toHaveBeenCalledWith(
        "user",
        recording,
        expect.any(AbortSignal),
        provider,
        id,
    );
});

it("ignores absent, malformed, conflicting or mismatched approvals", async () => {
    const resolveFor = (original = wanted) =>
        resolveApprovedYouTubePlayback("user", original, signal());
    await expect(resolveFor()).resolves.toBeNull();
    await setApprovals([
        { ...approved, native: { ...native, id: "not-an-id" } },
    ]);
    await expect(resolveFor()).resolves.toBeNull();
    await setApprovals([approved, approved]);
    await expect(resolveFor()).resolves.toBeNull();
    await setApprovals([approved]);
    await expect(resolveFor({ ...wanted, duration: 181 })).resolves.toBeNull();
    expect(musicSourceResolver.resolve).not.toHaveBeenCalled();
});
