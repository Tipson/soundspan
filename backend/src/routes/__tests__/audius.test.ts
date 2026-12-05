import type { NextFunction, Request, Response } from "express";
import express from "express";
import request from "supertest";
import { Readable } from "node:stream";

const mockSearch = jest.fn();
const mockResolveStream = jest.fn();
const mockAssertStreamable = jest.fn();
const mockOpenMedia = jest.fn();
jest.mock("../../services/audius", () => ({
    ...jest.requireActual("../../services/audius"),
    audiusService: {
        search: mockSearch,
        resolveStream: mockResolveStream,
        assertStreamable: mockAssertStreamable,
    },
}));
jest.mock("../../services/audiusStream", () => ({
    ...jest.requireActual("../../services/audiusStream"),
    openAudiusProxyMedia: mockOpenMedia,
}));
jest.mock("../../config", () => ({ config: { features: { audius: false } } }));
jest.mock("../../middleware/auth", () => ({
    requireAuth: (req: Request, res: Response, next: NextFunction) => {
        const account =
            req.headers.authorization === "Bearer private-fixture"
                ? "user-1"
                : req.headers.authorization === "Bearer other-fixture"
                  ? "user-2"
                  : undefined;
        if (!account)
            return res.status(401).json({ error: "Not authenticated" });
        req.user = { id: account, username: "fixture", role: "user" };
        next();
    },
}));
jest.mock("../../utils/logger", () => ({
    logger: { child: () => ({ warn: jest.fn(), error: jest.fn() }) },
}));

import router from "../audius";
import { config } from "../../config";
import { AudiusError } from "../../services/audius";

const app = express();
app.use("/api/audius", router);

describe("opt-in authenticated Audius API", () => {
    beforeEach(() => {
        jest.resetAllMocks();
        config.features.audius = true;
        config.audiusHttpsProxy = undefined;
        Object.assign(config.features, { audiusPreviewUserId: undefined });
    });

    it("proxies only the preview account's public track and preserves its requested range", async () => {
        config.features.audius = false;
        Object.assign(config.features, { audiusPreviewUserId: "user-1" });
        config.audiusHttpsProxy = "http://proxy.test:8080";
        const path = "/api/audius/tracks/7AlA9/stream";
        const playback = await request(app)
            .get("/api/audius/tracks/7AlA9/playback")
            .set("Authorization", "Bearer private-fixture");
        expect(playback.body.streamUrl).toBe(path);
        const denied = await request(app)
            .get(path)
            .set("Authorization", "Bearer other-fixture");
        expect(denied.status).toBe(404);
        const invalid = await request(app)
            .get(path)
            .set("Authorization", "Bearer private-fixture")
            .set("Range", "bytes=0-1,4-5");
        expect(invalid.status).toBe(416);
        expect(mockOpenMedia).not.toHaveBeenCalled();
        const location = "https://creatornode.audius.co/media";
        mockResolveStream.mockResolvedValueOnce(location);
        mockOpenMedia.mockResolvedValueOnce({
            status: 206,
            headers: {
                "content-type": "audio/mpeg",
                "content-range": "bytes 0-2/9",
                "content-length": "3",
            },
            body: Readable.from([Buffer.from([1, 2, 3])]),
        });
        const received = await request(app)
            .get(path)
            .set("Authorization", "Bearer private-fixture")
            .set("Range", "bytes=0-2");
        expect(received.status).toBe(206);
        expect(received.headers["content-range"]).toBe("bytes 0-2/9");
        expect(received.headers["content-length"]).toBe("3");
        expect(received.headers.location).toBeUndefined();
        expect(mockResolveStream).toHaveBeenCalledWith(
            "7AlA9",
            expect.any(AbortSignal),
        );
        expect(mockOpenMedia).toHaveBeenCalledWith(
            location,
            "bytes=0-2",
            expect.any(AbortSignal),
        );
    });

    it("admits only the configured preview account when global access is off", async () => {
        config.features.audius = false;
        Object.assign(config.features, { audiusPreviewUserId: "user-1" });
        mockSearch.mockResolvedValueOnce([]);
        mockResolveStream.mockResolvedValueOnce(
            "https://creatornode.audius.co/media",
        );
        for (const path of ["search?query=RAC", "tracks/7AlA9/playback"]) {
            expect(
                (
                    await request(app)
                        .get(`/api/audius/${path}`)
                        .set("Authorization", "Bearer other-fixture")
                ).status,
            ).toBe(404);
            expect(
                (
                    await request(app)
                        .get(`/api/audius/${path}`)
                        .set("Authorization", "Bearer private-fixture")
                ).status,
            ).toBe(200);
        }
        expect(mockSearch).toHaveBeenCalledTimes(1);
        expect(mockResolveStream).toHaveBeenCalledTimes(1);
    });

    it("requires authentication and returns disabled without calling the provider", async () => {
        expect(
            (await request(app).get("/api/audius/search?query=RAC")).status,
        ).toBe(401);
        config.features.audius = false;
        const response = await request(app)
            .get("/api/audius/search?query=RAC")
            .set("Authorization", "Bearer private-fixture");
        expect(response.status).toBe(404);
        expect(mockSearch).not.toHaveBeenCalled();
    });

    it("validates query shape before metadata I/O and returns source-labelled results", async () => {
        for (const query of [
            "",
            "query=RAC&limit=1oops",
            "query=RAC&query=Other",
            "query=RAC&limit=21",
        ]) {
            const response = await request(app)
                .get(`/api/audius/search?${query}`)
                .set("Authorization", "Bearer private-fixture");
            expect(response.status).toBe(400);
        }
        expect(mockSearch).not.toHaveBeenCalled();
        mockSearch.mockResolvedValueOnce([
            { source: "audius", id: "7AlA9", title: "Sinners" },
        ]);
        const response = await request(app)
            .get("/api/audius/search?query=RAC&limit=3")
            .set("Authorization", "Bearer private-fixture");
        expect(response.status).toBe(200);
        expect(response.body).toEqual({
            source: "audius",
            tracks: [{ source: "audius", id: "7AlA9", title: "Sinners" }],
        });
        expect(mockSearch).toHaveBeenCalledWith(
            "RAC",
            3,
            expect.any(AbortSignal),
        );
    });

    it("returns public playback URL as JSON without forwarding credentials in a redirect", async () => {
        const streamUrl =
            "https://api.audius.co/v1/tracks/7AlA9/stream?app_name=Soundspan";
        mockResolveStream.mockResolvedValueOnce(streamUrl);
        const response = await request(app)
            .get("/api/audius/tracks/7AlA9/playback")
            .set("Authorization", "Bearer private-fixture");
        expect(response.status).toBe(200);
        expect(response.body).toEqual({
            source: "audius",
            trackId: "7AlA9",
            streamUrl,
        });
        expect(response.headers.location).toBeUndefined();
        expect(response.headers["cache-control"]).toBe("private, no-store");
        expect(JSON.stringify(response.body)).not.toContain("private-fixture");
        expect(mockResolveStream).toHaveBeenCalledWith(
            "7AlA9",
            expect.any(AbortSignal),
        );
    });

    it("returns sanitized access failures and never falls back to another track", async () => {
        mockResolveStream.mockRejectedValueOnce(
            new AudiusError(
                "Audius full stream is not available for this track",
                422,
            ),
        );
        const response = await request(app)
            .get("/api/audius/tracks/7AlA9/playback")
            .set("Authorization", "Bearer private-fixture");
        expect(response.status).toBe(422);
        expect(response.body).toEqual({
            error: "Audius full stream is not available for this track",
        });
        mockSearch.mockRejectedValueOnce(new Error("provider token=private"));
        const failure = await request(app)
            .get("/api/audius/search?query=RAC")
            .set("Authorization", "Bearer private-fixture");
        expect(failure.status).toBe(502);
        expect(JSON.stringify(failure.body)).not.toContain("private");
    });
});
