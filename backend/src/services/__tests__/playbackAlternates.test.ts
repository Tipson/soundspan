import { musicSourceResolver } from "../musicSources/runtime";
import {
    resolvePlaybackAlternates,
    sefonPlayback,
} from "../musicSources/playbackAlternates";

jest.mock("../musicSources/runtime", () => ({
    musicSourceResolver: { resolve: jest.fn(), discardLease: jest.fn() },
}));
jest.mock("../musicSources/sefonPlayback", () => ({
    createSefonPlayback: () => ({ resolve: jest.fn(), discard: jest.fn() }),
}));

const catalog = jest.mocked(musicSourceResolver);
const sefon = jest.mocked(sefonPlayback);
const wanted = {
    title: "Test recording",
    artists: ["Test artist"],
    duration: 180,
    contentVersion: "unknown" as const,
};
const catalogLease = {
    provider: "vk" as const,
    leaseId: "catalog",
    streamPath: "/api/music-sources/leases/catalog/stream",
    expiresAt: 1000,
};
const sefonLease = {
    ...catalogLease,
    provider: "sefon" as const,
    leaseId: "sefon",
};

it("returns Sefon when the direct catalogs cannot choose a recording", async () => {
    catalog.resolve.mockResolvedValueOnce(null);
    sefon.resolve.mockResolvedValueOnce(sefonLease);
    const request = { range: "bytes=0-4095" };
    await expect(
        resolvePlaybackAlternates(
            "listener",
            wanted,
            new AbortController().signal,
            request,
        ),
    ).resolves.toBe(sefonLease);
    const attempt = catalog.resolve.mock.calls[0][2];
    expect(catalog.resolve).toHaveBeenCalledWith(
        "listener",
        wanted,
        attempt,
        undefined,
        undefined,
        request,
    );
    expect(sefon.resolve).toHaveBeenCalledWith("listener", wanted, attempt);
    expect(attempt.aborted).toBe(true);
    expect(sefon.discard).not.toHaveBeenCalled();
});

it("discards a response created after a competing lease wins", async () => {
    let finish!: (value: typeof sefonLease) => void;
    sefon.resolve.mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                finish = resolve;
            }),
    );
    catalog.resolve.mockResolvedValueOnce(catalogLease);
    await expect(
        resolvePlaybackAlternates(
            "listener",
            wanted,
            new AbortController().signal,
        ),
    ).resolves.toBe(catalogLease);
    finish(sefonLease);
    await Promise.resolve();
    expect(sefon.discard).toHaveBeenCalledWith("listener", "sefon");
    expect(catalog.discardLease).toHaveBeenCalledWith("listener", "sefon");
});

it("returns no candidate when both sources fail or decline", async () => {
    catalog.resolve.mockRejectedValueOnce(new Error("provider offline"));
    sefon.resolve.mockResolvedValueOnce(null);
    await expect(
        resolvePlaybackAlternates(
            "listener",
            wanted,
            new AbortController().signal,
        ),
    ).resolves.toBeNull();
});

it("preserves listener cancellation and discards a late lease", async () => {
    const controller = new AbortController();
    const reason = new Error("listener left");
    let finish!: (value: typeof catalogLease) => void;
    catalog.resolve.mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                finish = resolve;
            }),
    );
    sefon.resolve.mockResolvedValueOnce(null);
    const pending = resolvePlaybackAlternates(
        "listener",
        wanted,
        controller.signal,
    );
    controller.abort(reason);
    finish(catalogLease);
    await expect(pending).rejects.toBe(reason);
    expect(catalog.discardLease).toHaveBeenCalledWith("listener", "catalog");
    expect(sefon.discard).toHaveBeenCalledWith("listener", "catalog");
});
