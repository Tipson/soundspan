import type { VerifiedStreamRecovery } from "../musicSources/fallback";
import type { RecordingRequest } from "../musicSources/types";

const mockFindMappings = jest.fn();
const mockFindCanonicals = jest.fn();
const mockReadPublishedAudio = jest.fn();
const mockReadUnavailableIds = jest.fn();
const mockResolveNative = jest.fn();
const mockDiscard = jest.fn();

jest.mock("../../utils/db", () => ({
    prisma: {
        trackMapping: { findMany: mockFindMappings },
        canonicalRecording: { findMany: mockFindCanonicals },
    },
}));
jest.mock("../trackAudioVersions", () => ({
    readPublishedTrackAudio: mockReadPublishedAudio,
}));
jest.mock("../youtubePlaybackAvailability", () => ({
    unavailablePublicYouTubeIds: mockReadUnavailableIds,
}));
jest.mock("../musicSources/runtime", () => ({
    musicSourceResolver: {
        resolve: mockResolveNative,
        discardLease: mockDiscard,
    },
}));

import {
    readVerifiedYouTubeAliases,
    resolveVerifiedYouTubeRecovery,
} from "../musicSources/verifiedYouTubeRecovery";

const videoId = "phlYc_LMyAY";
const unavailableId = "qixOvRQvIi0";
const alternateId = "H2kP0ftLrZs";
const secondAlternateId = "x5ek4G6q6nU";
const thirdAlternateId = "eZFfNna9sSw";
const userId = "listener";
const recording = {
    title: "Test Recording",
    artists: ["Test Artist"],
    duration: 183,
    contentVersion: "unknown",
} satisfies RecordingRequest;
const facts = {
    title: recording.title,
    artist: recording.artists[0],
    duration: recording.duration,
};

function canonical(isrc = "USAAA2600001") {
    return {
        id: isrc,
        canonicalKey: `isrc:${isrc}`,
        mergedIntoId: null,
        identitySource: "tidal-isrc",
        recordingMbid: null,
        isrc,
        ...facts,
    };
}

function youtubeMapping(
    id: string,
    identity = canonical(),
    options: { source?: string; title?: string } = {},
) {
    return {
        source: options.source ?? "manual",
        confidence: 1,
        canonicalRecording: identity,
        trackYtMusic: {
            ...facts,
            videoId: id,
            title: options.title ?? facts.title,
        },
        trackTidal: { ...facts, tidalId: 123, isrc: identity.isrc },
        track: null,
        trackMusicSource: null,
    };
}

function nativeMapping(provider: "vk" | "yandex", id: string) {
    const identity = canonical();
    return {
        source: "verified-source",
        confidence: 1,
        canonicalRecording: identity,
        trackYtMusic: null,
        trackTidal: null,
        track: null,
        trackMusicSource: {
            provider,
            providerTrackId: id,
            verifiedMetadata: {
                ...recording,
                provider,
                id,
                isrc: identity.isrc,
                preview: false,
            },
            metadataObservedAt: new Date("2026-01-02T03:04:05Z"),
            metadataConnectionVersion: 1,
        },
    };
}

type Mapping =
    | ReturnType<typeof youtubeMapping>
    | ReturnType<typeof nativeMapping>;

function seedAliases(...aliases: Mapping[]) {
    const original = youtubeMapping(videoId);
    const mappings = [original, ...aliases];
    mockFindMappings
        .mockResolvedValueOnce([original])
        .mockResolvedValueOnce(mappings)
        .mockResolvedValueOnce(mappings);
    mockFindCanonicals
        .mockResolvedValueOnce([original.canonicalRecording])
        .mockResolvedValueOnce([]);
}

describe("verified YouTube recovery", () => {
    const readRecording = jest.fn<Promise<RecordingRequest | null>, [string]>();
    async function recover(
        signal = new AbortController().signal,
        id = videoId,
    ) {
        const recoveries: VerifiedStreamRecovery[] = [];
        for await (const recovery of resolveVerifiedYouTubeRecovery(
            userId,
            id,
            signal,
            readRecording,
        )) {
            recoveries.push(recovery);
        }
        return recoveries;
    }

    beforeEach(() => {
        jest.resetAllMocks();
        mockReadPublishedAudio.mockResolvedValue(null);
        mockReadUnavailableIds.mockResolvedValue(new Set());
        mockFindMappings.mockResolvedValue([]);
        readRecording.mockResolvedValue(recording);
    });

    it("uses the current publication for the exact YouTube target before reading aliases", async () => {
        const publishedAudioId = "0ea603f6-50c5-4715-a1e8-76dac59c5e40";
        mockReadPublishedAudio.mockResolvedValue(publishedAudioId);

        await expect(recover()).resolves.toEqual([{ publishedAudioId }]);
        expect(mockReadPublishedAudio).toHaveBeenCalledWith({
            source: "youtube",
            trackId: videoId,
        });
        expect(mockFindMappings).not.toHaveBeenCalled();
        expect(mockResolveNative).not.toHaveBeenCalled();
    });

    it("rejects malformed video identifiers before looking up publications or evidence", async () => {
        const signal = new AbortController().signal;
        const invalidId = "bad-id";

        await expect(recover(signal, invalidId)).resolves.toEqual([]);
        await expect(
            readVerifiedYouTubeAliases(invalidId, signal),
        ).resolves.toEqual([]);
        expect(mockReadPublishedAudio).not.toHaveBeenCalled();
        expect(mockFindMappings).not.toHaveBeenCalled();
    });

    it.each(["missing", "metadata-only", "ambiguous"] as const)(
        "keeps the original unavailable when exact canonical evidence is %s",
        async (evidence) => {
            if (evidence === "metadata-only") {
                mockFindMappings.mockResolvedValue([
                    youtubeMapping(videoId, canonical(), {
                        source: "metadata",
                    }),
                ]);
            } else if (evidence === "ambiguous") {
                mockFindMappings.mockResolvedValue([
                    youtubeMapping(videoId),
                    youtubeMapping(videoId, canonical("USAAA2600002")),
                ]);
            }

            await expect(recover()).resolves.toEqual([]);
            expect(mockFindCanonicals).not.toHaveBeenCalled();
            expect(mockReadUnavailableIds).not.toHaveBeenCalled();
            expect(mockResolveNative).not.toHaveBeenCalled();
        },
    );

    it("returns no alternate when the canonical recording disappears before alias verification", async () => {
        mockFindMappings.mockResolvedValueOnce([youtubeMapping(videoId)]);
        mockFindCanonicals.mockResolvedValueOnce([]);

        await expect(recover()).resolves.toEqual([]);
        expect(mockReadUnavailableIds).not.toHaveBeenCalled();
        expect(mockResolveNative).not.toHaveBeenCalled();
    });

    it("skips a verified video marked unavailable and a different recording even if its title is similar", async () => {
        const liveId = "RmoY4j82MqI";
        seedAliases(
            youtubeMapping(unavailableId),
            youtubeMapping(liveId, canonical(), {
                title: "Test Recording (Live)",
            }),
            youtubeMapping(alternateId),
            youtubeMapping(secondAlternateId),
            youtubeMapping(thirdAlternateId),
        );
        mockReadUnavailableIds.mockResolvedValue(new Set([unavailableId]));

        await expect(recover()).resolves.toEqual([
            { youtubeVideoId: alternateId },
            { youtubeVideoId: secondAlternateId },
        ]);
        expect(mockReadUnavailableIds).toHaveBeenCalledWith([
            unavailableId,
            alternateId,
            secondAlternateId,
            thirdAlternateId,
        ]);
        expect(mockResolveNative).not.toHaveBeenCalled();
    });

    it("selects a fast second native alias and releases the late lease", async () => {
        seedAliases(
            nativeMapping("vk", "-12345_67890"),
            nativeMapping("yandex", "119428527"),
        );
        let finish!: (value: unknown) => void;
        mockResolveNative
            .mockReturnValueOnce(
                new Promise((resolve) => {
                    finish = resolve;
                }),
            )
            .mockResolvedValueOnce({ streamPath: "/ready", leaseId: "fast" });
        const pending = recover();
        await new Promise((resolve) => setImmediate(resolve));
        expect(mockResolveNative).toHaveBeenCalledTimes(2);
        await expect(pending).resolves.toEqual([
            { redirect: "/ready", leaseId: "fast" },
        ]);
        expect(mockResolveNative.mock.calls[0][2].aborted).toBe(true);
        finish({ streamPath: "/late", leaseId: "slow" });
        await new Promise((resolve) => setImmediate(resolve));
        expect(mockDiscard).toHaveBeenCalledWith(userId, "slow");
    });

    it.each(["no lease", "lookup failed"])(
        "keeps checking native bindings if the first exact provider cannot stream (%s)",
        async (result) => {
            const signal = new AbortController().signal;
            const vkId = "-12345_67890";
            const yandexId = "119428527";
            const streamPath = `/api/music-sources/leases/${"a".repeat(48)}/stream`;
            seedAliases(
                nativeMapping("vk", vkId),
                nativeMapping("yandex", yandexId),
            );
            if (result === "no lease")
                mockResolveNative.mockResolvedValueOnce(null);
            else
                mockResolveNative.mockRejectedValueOnce(
                    new Error("provider unavailable"),
                );
            mockResolveNative.mockResolvedValueOnce({ streamPath });

            await expect(recover(signal)).resolves.toEqual([
                { redirect: streamPath },
            ]);
            expect(readRecording).toHaveBeenCalledWith(videoId);
            expect(mockResolveNative.mock.calls).toEqual([
                [userId, recording, expect.any(AbortSignal), "vk", vkId],
                [
                    userId,
                    recording,
                    expect.any(AbortSignal),
                    "yandex",
                    yandexId,
                ],
            ]);
        },
    );

    it("does not resolve a native binding if the original track has no stored recording metadata", async () => {
        seedAliases(nativeMapping("vk", "-12345_67890"));
        readRecording.mockResolvedValue(null);

        await expect(recover()).resolves.toEqual([]);
        expect(mockResolveNative).not.toHaveBeenCalled();
    });

    it("does not yield a selected provider result or try another after cancellation", async () => {
        const controller = new AbortController();
        const reason = new Error("listening stopped");
        seedAliases(
            nativeMapping("vk", "-12345_67890"),
            nativeMapping("yandex", "119428527"),
        );
        mockResolveNative.mockImplementation(async () => {
            controller.abort(reason);
            return {
                streamPath: `/api/music-sources/leases/${"a".repeat(48)}/stream`,
            };
        });

        await expect(recover(controller.signal)).rejects.toBe(reason);
        expect(mockResolveNative).toHaveBeenCalledTimes(1);
    });
});
