const mockPrisma: any = {
    importJob: {
        updateMany: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        findFirst: jest.fn(),
        count: jest.fn(),
        update: jest.fn(),
    },
    playlist: {
        findFirst: jest.fn(),
    },
    playlistItem: {
        findMany: jest.fn(),
        aggregate: jest.fn(),
        create: jest.fn(),
    },
    $transaction: jest.fn(),
};
const mockGetSystemSettings = jest.fn();
const mockPrepareImport = jest.fn();
const mockResolvePreparedImport = jest.fn();
const mockQueueAdd = jest.fn();
const mockTakePlaylistLock = jest.fn();
const mockCreateMapping = jest.fn();
const mockGetJob = jest.fn();

jest.mock("../../utils/db", () => ({ prisma: mockPrisma }));
jest.mock("../../utils/logger", () => {
    const logger = {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn(),
    };
    logger.child.mockReturnValue(logger);
    return { logger };
});
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: mockGetSystemSettings,
}));
jest.mock("../playlistImportService", () => ({
    playlistImportService: {
        prepareImport: mockPrepareImport,
        resolvePreparedImport: mockResolvePreparedImport,
    },
}));
jest.mock("../playlistMutationLock", () => ({
    takePlaylistLock: mockTakePlaylistLock,
}));
jest.mock("../trackMappingService", () => ({
    trackMappingService: { createMapping: mockCreateMapping },
}));
jest.mock("../importJobStore", () => ({
    importJobStore: { getJob: mockGetJob },
}));
jest.mock("../../workers/queues", () => ({
    genericImportQueue: { add: mockQueueAdd },
}));

import {
    buildImportSourceTrackKey,
    IMPORT_RESYNC_JOB_NAME,
    IMPORT_RESYNC_MAX_NEW_TRACKS_PER_RUN,
    importResyncService,
} from "../importResyncService";

const baseJob = (overrides: Record<string, unknown> = {}) => ({
    id: "job-1",
    userId: "user-1",
    sourceType: "spotify",
    sourceUrl: "https://open.spotify.com/playlist/abc",
    status: "completed",
    createdPlaylistId: "playlist-1",
    resyncEnabled: true,
    resyncIntervalHours: null,
    resyncNextRunAt: null,
    resyncLastAttemptAt: null,
    resyncLastSuccessAt: null,
    resyncLastError: null,
    resyncFailureCount: 0,
    resyncLeaseUntil: null,
    resyncSnapshot: null,
    ...overrides,
});

const sourceTrack = (
    title: string,
    overrides: Record<string, unknown> = {},
) => ({
    index: 0,
    artist: "Artist",
    title,
    source: "unresolved",
    confidence: 0,
    isrc: `ISRC${title.toUpperCase().replace(/[^A-Z0-9]/g, "")}`,
    ...overrides,
});

function track(key: string) {
    return sourceTrack(key, { isrc: `ISRC-${key}` });
}

function resolvedYoutube(title: string, id: string) {
    return {
        index: 0,
        artist: "Artist",
        title,
        source: "youtube",
        confidence: 85,
        trackYtMusicId: id,
    };
}

function setupHappyTransaction() {
    mockPrisma.$transaction.mockImplementation(async (operation: any) =>
        operation(mockPrisma),
    );
    mockTakePlaylistLock.mockResolvedValue({
        id: "playlist-1",
        userId: "user-1",
        mixId: "generic-import:job-1",
    });
    mockPrisma.playlistItem.findMany.mockResolvedValue([]);
    mockPrisma.playlistItem.aggregate.mockResolvedValue({
        _max: { sort: 2 },
    });
    mockPrisma.playlistItem.create.mockResolvedValue({ id: "item-new" });
    mockPrisma.playlist.update = jest.fn().mockResolvedValue({});
}

describe("import resync service", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockPrisma.importJob.updateMany.mockImplementation(async (args: any) => {
            if (args?.data && "resyncSnapshot" in args.data) {
                return { count: 1 };
            }
            return { count: 1 };
        });
        mockPrisma.importJob.update.mockResolvedValue({});
        mockPrisma.playlist.findFirst.mockResolvedValue({ id: "playlist-1" });
        mockGetSystemSettings.mockResolvedValue({
            importResyncEnabled: true,
            importResyncIntervalHours: 24,
        });
        mockPrisma.importJob.findUnique.mockResolvedValue(baseJob());
        setupHappyTransaction();
        mockCreateMapping.mockResolvedValue({});
        mockQueueAdd.mockResolvedValue({});
    });

    describe("source track keys", () => {
        it("normalizes ISRC and metadata text so a refresh matches the same position", () => {
            const first = buildImportSourceTrackKey({
                artist: "  Daft  Punk ",
                title: "One More Time",
                isrc: "gb-upq-01-00001",
            });
            const second = buildImportSourceTrackKey({
                artist: "daft punk",
                title: "one more time",
                isrc: "GBUPQ0100001",
            });
            expect(first).toBe(second);
            expect(first.startsWith("isrc:GBUPQ0100001:")).toBe(true);
        });

        it("prefers a native YouTube id and otherwise keeps duration in the metadata key", () => {
            expect(
                buildImportSourceTrackKey({
                    artist: "A",
                    title: "B",
                    videoId: "abc123",
                }),
            ).toBe("yt:abc123");
            expect(
                buildImportSourceTrackKey({
                    artist: "A",
                    title: "B",
                    duration: 123.4,
                }),
            ).toBe("meta:a|b:123");
        });
    });

    describe("resyncJob", () => {
        it("records a baseline on the first run without touching the playlist", async () => {
            mockPrepareImport.mockResolvedValue({
                playlistName: "Mix",
                resolved: [sourceTrack("New"), sourceTrack("Old")],
                summary: { total: 2, local: 0, youtube: 0, tidal: 0, unresolved: 2 },
            });

            const result = await importResyncService.resyncJob("job-1");

            expect(result).toEqual({
                outcome: "baseline",
                jobId: "job-1",
                sourceKeys: 2,
            });
            expect(mockPrisma.playlistItem.create).not.toHaveBeenCalled();
            expect(mockResolvePreparedImport).not.toHaveBeenCalled();
            expect(mockPrisma.importJob.updateMany).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        resyncSnapshot: {
                            version: 1,
                            knownSourceKeys: [expect.any(String), expect.any(String)],
                        },
                        resyncLastError: null,
                        resyncFailureCount: 0,
                    }),
                }),
            );
        });

        it("appends only new source positions after the baseline", async () => {
            const known = buildImportSourceTrackKey(sourceTrack("Old"));
            mockPrisma.importJob.findUnique.mockResolvedValue(
                baseJob({
                    resyncSnapshot: {
                        version: 1,
                        knownSourceKeys: [known],
                    },
                }),
            );
            mockPrepareImport.mockResolvedValue({
                playlistName: "Mix",
                resolved: [sourceTrack("Old"), sourceTrack("New")],
                summary: { total: 2, local: 0, youtube: 0, tidal: 0, unresolved: 2 },
            });
            mockResolvePreparedImport.mockResolvedValue({
                playlistName: "Mix",
                resolved: [resolvedYoutube("New", "yt-new")],
                summary: { total: 1, local: 0, youtube: 1, tidal: 0, unresolved: 0 },
            });

            const result = await importResyncService.resyncJob("job-1");

            const requestedSubset = mockResolvePreparedImport.mock.calls[0][1];
            expect(requestedSubset.resolved).toHaveLength(1);
            expect(requestedSubset.resolved[0].title).toBe("New");
            expect(mockPrisma.playlistItem.create).toHaveBeenCalledWith({
                data: {
                    playlistId: "playlist-1",
                    trackId: null,
                    trackYtMusicId: "yt-new",
                    sort: 3,
                },
            });
            expect(mockPrisma.importJob.updateMany).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        resyncSnapshot: {
                            version: 1,
                            knownSourceKeys: [
                                known,
                                buildImportSourceTrackKey(sourceTrack("New")),
                            ],
                        },
                        resyncLastSuccessAt: expect.any(Date),
                        resyncNextRunAt: expect.any(Date),
                        resyncLeaseUntil: null,
                    }),
                }),
            );
            expect(mockCreateMapping).toHaveBeenCalledWith({
                trackId: undefined,
                trackYtMusicId: "yt-new",
                confidence: 0.85,
                source: "import-match",
            });
            expect(result).toMatchObject({
                outcome: "updated",
                added: 1,
                skippedDuplicates: 0,
            });
        });

        it("never deletes, reorders or re-adds a source position missing from the playlist", async () => {
            const removed = buildImportSourceTrackKey(sourceTrack("Removed"));
            mockPrisma.importJob.findUnique.mockResolvedValue(
                baseJob({
                    resyncSnapshot: {
                        version: 1,
                        knownSourceKeys: [removed],
                    },
                }),
            );
            mockPrepareImport.mockResolvedValue({
                playlistName: "Mix",
                resolved: [sourceTrack("Removed"), sourceTrack("New")],
                summary: { total: 2, local: 0, youtube: 0, tidal: 0, unresolved: 2 },
            });
            mockResolvePreparedImport.mockResolvedValue({
                playlistName: "Mix",
                resolved: [resolvedYoutube("New", "yt-new")],
                summary: { total: 1, local: 0, youtube: 1, tidal: 0, unresolved: 0 },
            });

            await importResyncService.resyncJob("job-1");

            expect(mockPrisma.playlistItem.delete).toBeUndefined();
            expect(mockPrisma.playlistItem.update).toBeUndefined();
            expect(mockPrisma.playlistItem.create).toHaveBeenCalledTimes(1);
            expect(mockPrisma.playlistItem.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({ trackYtMusicId: "yt-new" }),
                }),
            );
        });

        it("skips a new source position that resolves to a track already in the playlist", async () => {
            mockPrisma.importJob.findUnique.mockResolvedValue(
                baseJob({
                    resyncSnapshot: { version: 1, knownSourceKeys: [] },
                }),
            );
            mockPrepareImport.mockResolvedValue({
                playlistName: "Mix",
                resolved: [sourceTrack("New")],
                summary: { total: 1, local: 0, youtube: 0, tidal: 0, unresolved: 1 },
            });
            mockPrisma.playlistItem.findMany.mockResolvedValue([
                { trackId: null, trackYtMusicId: "yt-new" },
            ]);
            mockResolvePreparedImport.mockResolvedValue({
                playlistName: "Mix",
                resolved: [resolvedYoutube("New", "yt-new")],
                summary: { total: 1, local: 0, youtube: 1, tidal: 0, unresolved: 0 },
            });

            const result = await importResyncService.resyncJob("job-1");

            expect(mockPrisma.playlistItem.create).not.toHaveBeenCalled();
            expect(result).toMatchObject({
                outcome: "updated",
                added: 0,
                skippedDuplicates: 1,
            });
        });

        it("bounds one run's new positions and leaves the rest unknown for the next run", async () => {
            const total = IMPORT_RESYNC_MAX_NEW_TRACKS_PER_RUN + 20;
            mockPrisma.importJob.findUnique.mockResolvedValue(
                baseJob({
                    resyncSnapshot: { version: 1, knownSourceKeys: [] },
                }),
            );
            mockPrepareImport.mockResolvedValue({
                playlistName: "Mix",
                resolved: Array.from({ length: total }, (_, index) =>
                    sourceTrack(`Track ${index}`),
                ),
                summary: {
                    total,
                    local: 0,
                    youtube: 0,
                    tidal: 0,
                    unresolved: total,
                },
            });
            mockResolvePreparedImport.mockResolvedValue({
                playlistName: "Mix",
                resolved: [],
                summary: {
                    total: IMPORT_RESYNC_MAX_NEW_TRACKS_PER_RUN,
                    local: 0,
                    youtube: 0,
                    tidal: 0,
                    unresolved: IMPORT_RESYNC_MAX_NEW_TRACKS_PER_RUN,
                },
            });

            await importResyncService.resyncJob("job-1");

            const subset = mockResolvePreparedImport.mock.calls[0][1];
            expect(subset.resolved).toHaveLength(
                IMPORT_RESYNC_MAX_NEW_TRACKS_PER_RUN,
            );
            const persistedSnapshot =
                mockPrisma.importJob.updateMany.mock.calls.find(
                    (call: any[]) => call[0]?.data?.resyncSnapshot,
                )?.[0].data.resyncSnapshot;
            expect(persistedSnapshot.knownSourceKeys).toHaveLength(
                IMPORT_RESYNC_MAX_NEW_TRACKS_PER_RUN,
            );
        });

        it("disables resync permanently when the created playlist is gone", async () => {
            mockPrisma.playlist.findFirst.mockResolvedValue(null);

            const result = await importResyncService.resyncJob("job-1");

            expect(result).toEqual({
                outcome: "failed",
                jobId: "job-1",
                code: "playlist_missing",
                permanent: true,
            });
            const failureUpdate = mockPrisma.importJob.updateMany.mock.calls
                .map((call: any[]) => call[0])
                .find(
                    (args: any) =>
                        args?.data?.resyncLastError === "playlist_missing",
                );
            expect(failureUpdate.data).toMatchObject({
                resyncEnabled: false,
                resyncNextRunAt: null,
                resyncFailureCount: { increment: 1 },
                resyncLeaseUntil: null,
            });
        });

        it("disables resync permanently when the source exceeds the bounded size", async () => {
            mockPrepareImport.mockResolvedValue({
                playlistName: "Mix",
                resolved: Array.from({ length: 2001 }, (_, index) =>
                    sourceTrack(`Track ${index}`),
                ),
                summary: {
                    total: 2001,
                    local: 0,
                    youtube: 0,
                    tidal: 0,
                    unresolved: 2001,
                },
            });

            const result = await importResyncService.resyncJob("job-1");

            expect(result).toMatchObject({
                outcome: "failed",
                code: "source_too_large",
                permanent: true,
            });
        });

        it("keeps the job enabled with a backoff after a transient provider failure", async () => {
            mockPrepareImport.mockRejectedValue(new Error("provider timeout"));

            const result = await importResyncService.resyncJob("job-1");

            expect(result).toMatchObject({
                outcome: "failed",
                code: "resync_failed",
                permanent: false,
            });
            const failureUpdate = mockPrisma.importJob.updateMany.mock.calls
                .map((call: any[]) => call[0])
                .find(
                    (args: any) =>
                        args?.data?.resyncLastError === "resync_failed",
                );
            expect(failureUpdate.data.resyncEnabled).toBeUndefined();
            expect(failureUpdate.data.resyncNextRunAt).toBeInstanceOf(Date);
        });

        it("does not run when another worker holds the lease", async () => {
            mockPrisma.importJob.updateMany.mockResolvedValueOnce({ count: 0 });

            const result = await importResyncService.resyncJob("job-1");

            expect(result).toEqual({
                outcome: "skipped",
                reason: "not_eligible",
            });
            expect(mockPrepareImport).not.toHaveBeenCalled();
        });
    });

    describe("sweepDueJobs", () => {
        it("does nothing while the global admin switch is off", async () => {
            mockGetSystemSettings.mockResolvedValue({
                importResyncEnabled: false,
                importResyncIntervalHours: 24,
            });

            const result = await importResyncService.sweepDueJobs();

            expect(result).toEqual({
                enabled: false,
                due: 0,
                enqueued: 0,
                enqueueFailed: 0,
            });
            expect(mockPrisma.importJob.findMany).not.toHaveBeenCalled();
            expect(mockQueueAdd).not.toHaveBeenCalled();
        });

        it("reserves due jobs and enqueues one resync job per reservation", async () => {
            mockPrisma.importJob.findMany.mockResolvedValue([
                { id: "job-1" },
                { id: "job-2" },
            ]);
            mockPrisma.importJob.updateMany.mockResolvedValue({ count: 1 });
            mockQueueAdd.mockResolvedValue({});

            const result = await importResyncService.sweepDueJobs(
                new Date("2026-12-27T12:00:00.000Z"),
            );

            expect(result).toEqual({
                enabled: true,
                due: 2,
                enqueued: 2,
                enqueueFailed: 0,
            });
            expect(mockQueueAdd).toHaveBeenCalledWith(
                IMPORT_RESYNC_JOB_NAME,
                { jobId: "job-1" },
                expect.objectContaining({ attempts: 1 }),
            );
        });

        it("reverts the reservation when the queue enqueue fails", async () => {
            mockPrisma.importJob.findMany.mockResolvedValue([{ id: "job-1" }]);
            mockPrisma.importJob.updateMany.mockResolvedValue({ count: 1 });
            mockQueueAdd.mockRejectedValueOnce(new Error("redis down"));

            const result = await importResyncService.sweepDueJobs();

            expect(result.enqueueFailed).toBe(1);
            expect(mockPrisma.importJob.updateMany).toHaveBeenCalledTimes(2);
            expect(
                mockPrisma.importJob.updateMany.mock.calls[1][0].data,
            ).toEqual({ resyncNextRunAt: expect.any(Date) });
        });
    });

    describe("owner and admin controls", () => {
        it("rejects ownership mismatch and ineligible jobs when enabling resync", async () => {
            mockPrisma.importJob.findUnique.mockResolvedValueOnce(
                baseJob({ userId: "someone-else" }),
            );
            await expect(
                importResyncService.setResyncSettings("user-1", "job-1", {
                    enabled: true,
                }),
            ).resolves.toEqual({ outcome: "forbidden", job: null });

            mockPrisma.importJob.findUnique.mockResolvedValueOnce(
                baseJob({ status: "failed" }),
            );
            await expect(
                importResyncService.setResyncSettings("user-1", "job-1", {
                    enabled: true,
                }),
            ).resolves.toEqual({ outcome: "unsupported", job: null });
        });

        it("enables resync immediately due and returns the stored job", async () => {
            mockPrisma.playlist.findFirst.mockResolvedValue({ id: "playlist-1" });
            mockGetJob.mockResolvedValue({ id: "job-1", resyncEnabled: true });

            const result = await importResyncService.setResyncSettings(
                "user-1",
                "job-1",
                { enabled: true, intervalHours: 12 },
            );

            expect(mockPrisma.importJob.update).toHaveBeenCalledWith({
                where: { id: "job-1" },
                data: expect.objectContaining({
                    resyncEnabled: true,
                    resyncIntervalHours: 12,
                    resyncNextRunAt: expect.any(Date),
                    resyncLastError: null,
                    resyncFailureCount: 0,
                }),
            });
            expect(result).toEqual({
                outcome: "updated",
                job: { id: "job-1", resyncEnabled: true },
            });
        });

        it("requires opt-in before queueing an immediate run", async () => {
            mockPrisma.importJob.findUnique.mockResolvedValueOnce(
                baseJob({ resyncEnabled: false }),
            );
            await expect(
                importResyncService.requestManualRun("user-1", "job-1"),
            ).resolves.toEqual({ outcome: "not_enabled", job: null });
            expect(mockQueueAdd).not.toHaveBeenCalled();

            mockPrisma.importJob.findUnique.mockResolvedValueOnce(baseJob());
            await expect(
                importResyncService.requestManualRun("user-1", "job-1"),
            ).resolves.toEqual({ outcome: "queued" });
            expect(mockQueueAdd).toHaveBeenCalledWith(
                IMPORT_RESYNC_JOB_NAME,
                { jobId: "job-1" },
            );
        });

        it("reports the admin switch, due count and safe failure codes", async () => {
            mockPrisma.importJob.count
                .mockResolvedValueOnce(4)
                .mockResolvedValueOnce(2);
            mockPrisma.importJob.findFirst.mockResolvedValue({
                resyncLastSuccessAt: new Date("2026-12-27T10:00:00.000Z"),
            });
            mockPrisma.importJob.findMany.mockResolvedValue([
                {
                    id: "job-1",
                    sourceType: "spotify",
                    resyncLastError: "resync_failed",
                    resyncFailureCount: 3,
                    resyncEnabled: true,
                    resyncLastAttemptAt: new Date("2026-12-27T11:00:00.000Z"),
                    resyncLastSuccessAt: null,
                },
            ]);

            const status = await importResyncService.getAdminStatus();

            expect(status).toMatchObject({
                enabled: true,
                intervalHours: 24,
                enabledJobs: 4,
                dueJobs: 2,
                recentFailures: [
                    expect.objectContaining({
                        jobId: "job-1",
                        error: "resync_failed",
                        failureCount: 3,
                    }),
                ],
            });
            expect(status.recentFailures[0]).not.toHaveProperty("sourceUrl");
        });
    });
});
