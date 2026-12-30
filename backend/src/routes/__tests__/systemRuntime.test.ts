jest.mock("../../middleware/auth", () => ({
    requireAuth: (_req: any, _res: any, next: () => void) => next(),
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        child: jest.fn(() => ({ warn: jest.fn() })),
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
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
        censorship: { enabled: false },
        loudnessTargetLufs: -18,
        features: {
            audioAnalysis: true,
            discovery: true,
            autoPlaylists: true,
        },
    },
}));

import router from "../system";
import { config } from "../../config";
import { featureDetection } from "../../services/featureDetection";

const mockGetFeatures = featureDetection.getFeatures as jest.Mock;

function getHandler(path: string, method: "get") {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.[method],
    );

    if (!layer) {
        throw new Error(`Route not found: ${method.toUpperCase()} ${path}`);
    }

    return layer.route.stack[layer.route.stack.length - 1].handle;
}

function createRes() {
    const res: any = {
        statusCode: 200,
        body: undefined as unknown,
        setHeader: jest.fn(),
        status: jest.fn(function (code: number) {
            res.statusCode = code;
            return res;
        }),
        json: jest.fn(function (payload: unknown) {
            res.body = payload;
            return res;
        }),
    };

    return res;
}

describe("system routes runtime", () => {
    const getFeatures = getHandler("/features", "get");

    beforeEach(() => {
        jest.clearAllMocks();
        config.features.audius = false;
        Object.assign(config.features, { audiusPreviewUserId: undefined });
    });

    it("advertises Audius privately to the configured preview account", async () => {
        Object.assign(config.features, { audiusPreviewUserId: "preview-1" });
        mockGetFeatures.mockResolvedValue({});
        for (const [id, audius] of [
            ["other", false],
            ["preview-1", true],
        ] as const) {
            const res = createRes();
            await getFeatures({ user: { id } } as any, res);
            expect(res.body.audius).toBe(audius);
            expect(res.setHeader).toHaveBeenCalledWith(
                "Cache-Control",
                "private, no-store",
            );
        }
    });

    it("returns detected features", async () => {
        mockGetFeatures.mockResolvedValue({
            clapAvailable: true,
            allAvailable: true,
        });

        const req = { user: { id: "u1" } } as any;
        const res = createRes();

        await getFeatures(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            clapAvailable: true,
            allAvailable: true,
            audioAnalysis: true,
            discovery: true,
            autoPlaylists: true,
            loudnessTargetLufs: -18,
            audius: false,
            censorshipDetection: false,
            importDrafts: { version: 1 },
            playCreation: expect.objectContaining({
                version: 1,
                ownerHistoryEpoch: 0,
                newCreationsEnabled: false,
                replaySupported: false,
            }),
        });
    });

    it("advertises revision-bound file drafts through the private existing feature response", async () => {
        mockGetFeatures.mockResolvedValue({ importDrafts: { version: 999 } });
        const res = createRes();
        await getFeatures({ user: { id: "u1" } } as any, res);
        expect(res.body.importDrafts).toEqual({ version: 1 });
        expect(res.setHeader).toHaveBeenCalledWith(
            "Cache-Control",
            "private, no-store",
        );
    });

    it("returns cached vibe provider and migration state", async () => {
        mockGetFeatures.mockResolvedValue({
            musicCNN: true,
            vibeEmbeddings: true,
            vibe: {
                provider: {
                    configured: true,
                    reachable: false,
                    checkedAt: "2026-08-17T12:00:00.000Z",
                    fresh: true,
                },
                activeSpace: { id: "space-active", family: "teacher" },
                migration: {
                    spaceId: "space-migrating",
                    family: "student",
                    coverage: { embedded: 80, pending: 20, failed: 3 },
                    cutoverThreshold: 0.95,
                },
            },
        });
        const res = createRes();

        await getFeatures({ user: { id: "u1" } } as any, res);

        expect(res.body.vibe).toEqual({
            provider: {
                configured: true,
                reachable: false,
                checkedAt: "2026-08-17T12:00:00.000Z",
                fresh: true,
            },
            activeSpace: { id: "space-active", family: "teacher" },
            migration: {
                spaceId: "space-migrating",
                family: "student",
                coverage: { embedded: 80, pending: 20, failed: 3 },
                cutoverThreshold: 0.95,
            },
        });
    });

    it("returns 500 when feature detection fails", async () => {
        mockGetFeatures.mockRejectedValueOnce(new Error("probe failed"));
        const req = { user: { id: "u1" } } as any;
        const res = createRes();

        await getFeatures(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to detect features" });
    });
});
