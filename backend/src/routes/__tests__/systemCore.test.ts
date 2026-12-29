import type { NextFunction, Request, Response } from "express";
import request from "supertest";

const AUTH_HEADER = "x-test-auth";
const AUTH_VALUE = "ok";

jest.mock("../../middleware/auth", () => ({
    requireAuth: (req: Request, res: Response, next: NextFunction) => {
        if (req.header(AUTH_HEADER) !== AUTH_VALUE) {
            return res.status(401).json({ error: "Not authenticated" });
        }

        req.user = {
            id: "user-1",
            username: "tester",
            role: "user",
        };
        next();
    },
}));

const mockLoggerError = jest.fn();

jest.mock("../../utils/logger", () => ({
    logger: {
        child: jest.fn(() => ({ warn: jest.fn() })),
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: (...args: unknown[]) => mockLoggerError(...args),
    },
}));

jest.mock("../../services/featureDetection", () => ({
    featureDetection: {
        getFeatures: jest.fn(),
    },
}));

jest.mock("../../utils/db", () => ({
    prisma: {
        user: {
            findUniqueOrThrow: jest
                .fn()
                .mockResolvedValue({ playHistoryEpoch: 0 }),
        },
        systemSettings: {
            findUnique: jest.fn(),
        },
    },
}));

jest.mock("../../config", () => ({
    config: {
        recommendations: { waveSequenceEnabled: false },
        playCreation: { newCreationsEnabled: false, replaySupported: false },
        censorship: { enabled: false, analyzerUrl: "http://analyzer:8000" },
        loudnessTargetLufs: -18,
        features: {
            audioAnalysis: true,
            discovery: false,
            autoPlaylists: true,
            federation: true,
            audius: true,
        },
    },
}));

import { featureDetection } from "../../services/featureDetection";
import { prisma } from "../../utils/db";
import { config } from "../../config";
import router from "../system";
import { createRouteTestApp } from "./helpers/createRouteTestApp";

const app = createRouteTestApp("/api/system", router);

describe("system routes integration", () => {
    const mockGetFeatures = featureDetection.getFeatures as jest.Mock;
    const mockSystemSettingsFindUnique = prisma.systemSettings
        .findUnique as unknown as jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();
        config.recommendations.waveSequenceEnabled = false;
        Object.assign(config, {
            censorship: { enabled: false, analyzerUrl: "http://analyzer:8000" },
        });
    });

    it("advertises only the configured censorship flag, not analyzer configuration", async () => {
        mockGetFeatures.mockResolvedValue({});
        Object.assign(config, {
            censorship: { enabled: true, analyzerUrl: "http://analyzer:8000" },
        });
        const res = await request(app)
            .get("/api/system/features")
            .set(AUTH_HEADER, AUTH_VALUE);
        expect(res.status).toBe(200);
        expect(res.body.censorshipDetection).toBe(true);
        expect(res.text).not.toContain("http://analyzer:8000");
    });

    it("advertises ordered Wave version1 only when enabled and never caches capability", async () => {
        mockGetFeatures.mockResolvedValue({ clapAvailable: true });
        const read = () =>
            request(app)
                .get("/api/system/features")
                .set(AUTH_HEADER, AUTH_VALUE);
        const off = await read();
        expect(off.status).toBe(200);
        expect(off.body).not.toHaveProperty("orderedWave");
        config.recommendations.waveSequenceEnabled = true;
        const on = await read();
        expect(on.status).toBe(200);
        expect(on.body.orderedWave).toEqual({ version: 1 });
        expect(on.headers["cache-control"]).toBe("private, no-store");
    });

    it.each(["/api/system/features", "/api/system/ui-settings"])(
        "requires auth for GET %s",
        async (path) => {
            const res = await request(app).get(path);

            expect(res.status).toBe(401);
            expect(res.body).toEqual({ error: "Not authenticated" });
        },
    );

    it("GET /api/system/features calls featureDetection.getFeatures and returns result", async () => {
        const features = {
            clapAvailable: true,
            tidalAvailable: false,
            allAvailable: false,
            vibe: {
                provider: {
                    configured: true,
                    reachable: true,
                    checkedAt: "2026-08-17T12:00:00.000Z",
                    fresh: true,
                },
                activeSpace: { id: "space-active", family: "teacher" },
                migration: {
                    spaceId: "space-migrating",
                    family: "student",
                    coverage: { embedded: 80, pending: 20, failed: 2 },
                    cutoverThreshold: 0.95,
                },
            },
        };
        mockGetFeatures.mockResolvedValueOnce(features);

        const res = await request(app)
            .get("/api/system/features")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            ...features,
            audioAnalysis: true,
            discovery: false,
            autoPlaylists: true,
            federation: true,
            loudnessTargetLufs: -18,
            audius: true,
            censorshipDetection: false,
            importDrafts: { version: 1 },
            playCreation: expect.objectContaining({
                version: 1,
                ownerHistoryEpoch: 0,
                newCreationsEnabled: false,
                replaySupported: false,
            }),
        });
        expect(mockGetFeatures).toHaveBeenCalledTimes(1);
    });

    it("GET /api/system/features includes configured feature flags", async () => {
        mockGetFeatures.mockResolvedValueOnce({
            musicCNN: true,
            vibeEmbeddings: true,
        });

        const res = await request(app)
            .get("/api/system/features")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            audioAnalysis: true,
            discovery: false,
            autoPlaylists: true,
            federation: true,
            loudnessTargetLufs: -18,
        });
    });

    it("GET /api/system/features handles errors gracefully", async () => {
        const error = new Error("probe failed");
        mockGetFeatures.mockRejectedValueOnce(error);

        const res = await request(app)
            .get("/api/system/features")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: "Failed to detect features" });
        expect(mockLoggerError).toHaveBeenCalledWith(
            "Feature detection error:",
            error,
        );
    });

    it("GET /api/system/ui-settings returns showVersion from system settings", async () => {
        mockSystemSettingsFindUnique.mockResolvedValueOnce({
            showVersion: true,
        });

        const res = await request(app)
            .get("/api/system/ui-settings")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ showVersion: true });
        expect(mockSystemSettingsFindUnique).toHaveBeenCalledWith({
            where: { id: "default" },
            select: { showVersion: true },
        });
    });

    it("GET /api/system/ui-settings returns false as default when no settings exist", async () => {
        mockSystemSettingsFindUnique.mockResolvedValueOnce(null);

        const res = await request(app)
            .get("/api/system/ui-settings")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ showVersion: false });
    });

    it("GET /api/system/ui-settings handles database errors gracefully", async () => {
        const error = new Error("database unavailable");
        mockSystemSettingsFindUnique.mockRejectedValueOnce(error);

        const res = await request(app)
            .get("/api/system/ui-settings")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: "Failed to get UI settings" });
        expect(mockLoggerError).toHaveBeenCalledWith(
            "UI settings error:",
            error,
        );
    });
});
