import { createPlaybackDiagnosticJournal } from "../playbackDiagnosticJournal";

jest.mock("../playbackDiagnosticJournal", () => ({
    createPlaybackDiagnosticJournal: jest.fn(),
}));

describe("preload local diagnostic", () => {
    it("writes only validated bounded metadata and ignores malformed data", async () => {
        const append = jest.fn().mockResolvedValue(undefined);
        jest.mocked(createPlaybackDiagnosticJournal).mockReturnValue({
            append,
        });
        jest.resetModules();
        const journal = jest.requireMock("../playbackDiagnosticJournal");
        journal.createPlaybackDiagnosticJournal.mockReturnValue({ append });
        const service = await import("../preloadFailure");
        const details = {
            phase: "prefix" as const,
            source: "vk" as const,
            reason: "http" as const,
            httpStatus: 503,
            elapsedMs: 214,
            correlation: "123e4567-e89b-42d3-b456-426614174001",
        };
        service.logPreloadFailure(
            "web",
            details,
            Date.parse("2026-01-01T11:59:00Z"),
        );
        expect(append).toHaveBeenCalledWith({
            occurredAt: "2026-01-01T11:59:00.000Z",
            origin: "web",
            ...details,
        });
        service.logPreloadFailure(
            "web",
            {
                ...details,
                url: "https://private.test/?token=secret",
            } as typeof details,
            Date.now(),
        );
        expect(append).toHaveBeenCalledTimes(1);
    });
});
