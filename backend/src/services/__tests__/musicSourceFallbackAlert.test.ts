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
    );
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
