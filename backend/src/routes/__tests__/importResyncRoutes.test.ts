import type { NextFunction, Request, Response } from "express";
import request from "supertest";

const AUTH_HEADER = "x-test-auth";
const AUTH_VALUE = "ok";

jest.mock("../../middleware/auth", () => ({
    requireAuth: (req: Request, res: Response, next: NextFunction) => {
        if (req.header(AUTH_HEADER) !== AUTH_VALUE) {
            return res.status(401).json({ error: "Not authenticated" });
        }
        req.user = { id: "user-1", username: "tester", role: "user" };
        next();
    },
}));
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
jest.mock("../../services/playlistImportService", () => ({
    playlistImportService: {
        parseSourceUrl: jest.fn(),
        previewImport: jest.fn(),
        previewM3UImport: jest.fn(),
        importPlaylist: jest.fn(),
    },
}));
jest.mock("../../services/importJobStore", () => ({
    importJobStore: {
        createJob: jest.fn(),
        claimJob: jest.fn(),
        getJob: jest.fn(),
        listJobsForUser: jest.fn(),
        findActiveJobForSource: jest.fn(),
        requestCancellation: jest.fn(),
        requestResolutionRetry: jest.fn(),
        updateJob: jest.fn(),
    },
}));
jest.mock("../../services/genericImportJobRunner", () => ({
    genericImportJobRunner: { enqueue: jest.fn() },
}));
const mockSetResyncSettings = jest.fn();
const mockRequestManualRun = jest.fn();
jest.mock("../../services/importResyncService", () => ({
    IMPORT_RESYNC_MIN_INTERVAL_HOURS: 1,
    IMPORT_RESYNC_MAX_INTERVAL_HOURS: 168,
    importResyncService: {
        setResyncSettings: mockSetResyncSettings,
        requestManualRun: mockRequestManualRun,
    },
}));

import router from "../playlistImport";
import { createRouteTestApp } from "./helpers/createRouteTestApp";

const app = createRouteTestApp("/api/import", router);

describe("import resync routes", () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it("enables resync for an owned completed import with a bounded interval", async () => {
        mockSetResyncSettings.mockResolvedValue({
            outcome: "updated",
            job: { id: "job-1", resyncEnabled: true, resyncIntervalHours: 12 },
        });

        const res = await request(app)
            .put("/api/import/jobs/job-1/resync")
            .set(AUTH_HEADER, AUTH_VALUE)
            .send({ enabled: true, intervalHours: 12 });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            job: { id: "job-1", resyncEnabled: true, resyncIntervalHours: 12 },
        });
        expect(mockSetResyncSettings).toHaveBeenCalledWith("user-1", "job-1", {
            enabled: true,
            intervalHours: 12,
        });
    });

    it("rejects an out-of-range or malformed interval without calling the service", async () => {
        for (const body of [
            { enabled: true, intervalHours: 0 },
            { enabled: true, intervalHours: 169 },
            { enabled: true, intervalHours: 1.5 },
            { enabled: "yes" },
            { enabled: true, unexpected: true },
        ]) {
            const res = await request(app)
                .put("/api/import/jobs/job-1/resync")
                .set(AUTH_HEADER, AUTH_VALUE)
                .send(body);
            expect(res.status).toBe(400);
        }
        expect(mockSetResyncSettings).not.toHaveBeenCalled();
    });

    it("maps ownership, missing job and unsupported-job outcomes", async () => {
        mockSetResyncSettings.mockResolvedValueOnce({
            outcome: "not_found",
            job: null,
        });
        expect(
            (
                await request(app)
                    .put("/api/import/jobs/missing/resync")
                    .set(AUTH_HEADER, AUTH_VALUE)
                    .send({ enabled: true })
            ).status,
        ).toBe(404);

        mockSetResyncSettings.mockResolvedValueOnce({
            outcome: "forbidden",
            job: null,
        });
        expect(
            (
                await request(app)
                    .put("/api/import/jobs/other/resync")
                    .set(AUTH_HEADER, AUTH_VALUE)
                    .send({ enabled: true })
            ).status,
        ).toBe(403);

        mockSetResyncSettings.mockResolvedValueOnce({
            outcome: "unsupported",
            job: null,
        });
        expect(
            (
                await request(app)
                    .put("/api/import/jobs/draft/resync")
                    .set(AUTH_HEADER, AUTH_VALUE)
                    .send({ enabled: true })
            ).status,
        ).toBe(409);
    });

    it("requires authentication", async () => {
        const res = await request(app)
            .put("/api/import/jobs/job-1/resync")
            .send({ enabled: true });
        expect(res.status).toBe(401);
        expect(mockSetResyncSettings).not.toHaveBeenCalled();
    });

    it("queues one immediate resync only for an opted-in owned job", async () => {
        mockRequestManualRun.mockResolvedValueOnce({ outcome: "queued" });
        const queued = await request(app)
            .post("/api/import/jobs/job-1/resync/run")
            .set(AUTH_HEADER, AUTH_VALUE);
        expect(queued.status).toBe(202);
        expect(queued.body).toEqual({ queued: true });

        for (const [outcome, status] of [
            ["not_enabled", 409],
            ["ineligible", 409],
            ["not_found", 404],
            ["forbidden", 403],
        ] as const) {
            mockRequestManualRun.mockResolvedValueOnce({
                outcome,
                job: null,
            });
            const res = await request(app)
                .post("/api/import/jobs/job-1/resync/run")
                .set(AUTH_HEADER, AUTH_VALUE);
            expect(res.status).toBe(status);
        }
    });
});
