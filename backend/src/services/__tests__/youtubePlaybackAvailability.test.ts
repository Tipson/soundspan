const mockCache = {
    setEx: jest.fn(),
    del: jest.fn(),
    mGet: jest.fn(),
};

jest.mock("../../utils/redis", () => ({
    redisClient: { isReady: true, withCommandOptions: () => mockCache },
}));

import {
    observePublicYouTubeAudio,
    unavailablePublicYouTubeIds,
} from "../youtubePlaybackAvailability";

const videoId = "phlYc_LMyAY";
const cacheKey = `soundspan:ytmusic:stream-404:${videoId}`;

describe("public YouTube playback availability", () => {
    beforeEach(() => jest.clearAllMocks());

    it("records a confirmed missing stream and clears it when a range succeeds", async () => {
        const signal = new AbortController().signal;
        const missing = { response: { status: 404 } };
        await expect(
            observePublicYouTubeAudio(videoId, signal, async () => {
                throw missing;
            }),
        ).rejects.toBe(missing);
        expect(mockCache.setEx).toHaveBeenCalledWith(cacheKey, 900, "1");
        mockCache.mGet.mockResolvedValueOnce(["1"]);
        await expect(
            unavailablePublicYouTubeIds([videoId, videoId, "not-an-id"]),
        ).resolves.toEqual(new Set([videoId]));
        expect(mockCache.mGet).toHaveBeenCalledWith([cacheKey]);

        await expect(
            observePublicYouTubeAudio(videoId, signal, async () => ({
                status: 206,
            })),
        ).resolves.toEqual({ status: 206 });
        expect(mockCache.del).toHaveBeenCalledWith(cacheKey);
    });

    it.each([429, 451, 503])(
        "never marks upstream %s as unavailable",
        async (status) => {
            const error = { response: { status } };
            await expect(
                observePublicYouTubeAudio(
                    videoId,
                    new AbortController().signal,
                    async () => {
                        throw error;
                    },
                ),
            ).rejects.toBe(error);
            expect(mockCache.setEx).not.toHaveBeenCalled();
        },
    );

    it("returns the original result when Redis receives a command and does not answer", async () => {
        jest.useFakeTimers();
        try {
            mockCache.mGet.mockReturnValueOnce(new Promise(() => {}));
            mockCache.setEx.mockReturnValueOnce(new Promise(() => {}));
            const missing = { response: { status: 404 } };
            const pendingRead = expect(
                unavailablePublicYouTubeIds([videoId]),
            ).resolves.toEqual(new Set());
            const pendingWrite = expect(
                observePublicYouTubeAudio(
                    videoId,
                    new AbortController().signal,
                    async () => {
                        throw missing;
                    },
                ),
            ).rejects.toBe(missing);
            await jest.advanceTimersByTimeAsync(150);
            await Promise.all([pendingRead, pendingWrite]);
        } finally {
            jest.useRealTimers();
        }
    });

    it("keeps search and playback available when the cache rejects commands", async () => {
        mockCache.mGet.mockRejectedValueOnce(new Error("cache closed"));
        mockCache.setEx.mockRejectedValueOnce(new Error("cache closed"));
        const missing = { response: { status: 404 } };

        await expect(unavailablePublicYouTubeIds([videoId])).resolves.toEqual(
            new Set(),
        );
        await expect(
            observePublicYouTubeAudio(
                videoId,
                new AbortController().signal,
                async () => {
                    throw missing;
                },
            ),
        ).rejects.toBe(missing);
    });
});
