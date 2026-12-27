import { createMusicSourceFallback } from "../musicSources/fallback";
const recording = {
    title: "Synthetic",
    artists: ["Fixture"],
    duration: 10,
    contentVersion: "unknown" as const,
};
const request = () => ({
    userId: "principal",
    videoId: "aaaaaaaaaaa",
    sessionId: "11111111-1111-4111-8111-111111111111",
    signal: new AbortController().signal,
    original: async () => {
        throw { response: { status: 503 } };
    },
});

it("reports only exhausted terminal fallback without awaiting alert delivery", async () => {
    const exhausted = jest.fn(() => new Promise<void>(() => {}));
    const fallback = createMusicSourceFallback({
        recording: async () => recording,
        resolve: async () => null,
        exhausted,
    });
    await expect(fallback.acquire(request())).rejects.toEqual({
        response: { status: 503 },
    });
    expect(exhausted).toHaveBeenCalledWith(
        "principal",
        "11111111-1111-4111-8111-111111111111",
        "aaaaaaaaaaa",
        {
            httpStatus: 503,
            reason: "no_playable_match",
            title: "Synthetic",
            artist: "Fixture",
            elapsedMs: expect.any(Number),
        },
    );
});

it("keeps network codes without forwarding the exception or requiring metadata", async () => {
    const exhausted = jest.fn();
    const error = Object.assign(new Error("private"), { code: "ECONNRESET" });
    const fallback = createMusicSourceFallback({
        recording: async () => null,
        resolve: async () => null,
        exhausted,
    });
    await expect(
        fallback.acquire({
            ...request(),
            original: async () => {
                throw error;
            },
        }),
    ).rejects.toBe(error);
    expect(exhausted.mock.calls[0][3]).toEqual({
        reason: "missing_metadata",
        errorCode: "ECONNRESET",
        elapsedMs: expect.any(Number),
    });
});

it("does not report a successful recovery or restricted primary", async () => {
    const exhausted = jest.fn();
    const fallback = createMusicSourceFallback({
        recording: async () => recording,
        resolve: async () => ({ streamPath: "/lease" }),
        exhausted,
    });
    await expect(fallback.acquire(request())).resolves.toEqual({
        redirect: "/lease",
    });
    const restricted = createMusicSourceFallback({
        recording: async () => recording,
        resolve: async () => null,
        exhausted,
    });
    await expect(
        restricted.acquire({
            ...request(),
            original: async () => {
                throw { response: { status: 403 } };
            },
        }),
    ).rejects.toBeDefined();
    expect(exhausted).not.toHaveBeenCalled();
});
