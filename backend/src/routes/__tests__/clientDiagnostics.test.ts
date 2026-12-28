import express, { RequestHandler } from "express";
import request from "supertest";
import { createMobileDiagnosticsRouter } from "../clientDiagnostics";
import { logPreloadFailure } from "../../services/preloadFailure";

jest.mock("../../config", () => ({ config: {} }));

jest.mock("../../services/preloadFailure", () => ({
    ...jest.requireActual("../../services/preloadFailure"),
    logPreloadFailure: jest.fn(),
}));

const now = Date.parse("2026-01-01T12:00:00.000Z");
const event = {
    v: 1,
    eventId: "123e4567-e89b-42d3-a456-426614174000",
    kind: "flutter_error",
    code: "FLUTTER_FRAMEWORK",
    occurredAt: "2026-01-01T11:59:00.000Z",
    stage: "render",
    appVersion: "1.2.3+42",
};

function setup(options: { enabled?: boolean; limit?: number } = {}) {
    const send = jest.fn().mockResolvedValue("sent");
    const auth: RequestHandler = (req, res, next) => {
        const id = req.get("x-test-user");
        if (!id) {
            res.status(401).end();
            return;
        }
        req.user = { id, username: "private-name", role: "user" };
        next();
    };
    const app = express();
    app.use(
        "/api/client-diagnostics",
        createMobileDiagnosticsRouter({
            requireAuth: auth,
            sendDiagnosticAlert: send,
            enabled: options.enabled ?? true,
            now: () => now,
            rateLimitMax: options.limit ?? 100,
        }),
    );
    app.use(express.json({ limit: "1mb" }));
    app.post("/other", (req, res) => res.json(req.body));
    return { app, send };
}
const post = (app: express.Express) =>
    request(app)
        .post("/api/client-diagnostics/mobile-error")
        .set("x-test-user", "principal-a");

describe("mobile diagnostics boundary", () => {
    it("only accepts closed preload fields and projects the correlation", async () => {
        const { app, send } = setup();
        const preload = {
            source: "vk",
            phase: "prefix",
            reason: "http",
            httpStatus: 503,
            elapsedMs: 214,
            correlation: "123e4567-e89b-42d3-b456-426614174001",
        };
        const body = {
            ...event,
            kind: "preload_failure",
            code: "PRELOAD_FAILED",
            stage: "playback",
            preload,
        };
        await post(app).send(body).expect(202);
        expect(send.mock.calls[0][0].preload).toEqual(preload);
        await post(app)
            .send({ ...body, kind: "web_preload_failure" })
            .expect(202);
        expect(logPreloadFailure).toHaveBeenCalledWith(
            "web",
            preload,
            Date.parse(event.occurredAt),
        );
        for (const extra of [
            { url: "private" },
            { reason: "private" },
            { source: "private" },
            { httpStatus: 700 },
            { elapsedMs: -5 },
            { correlation: "private" },
        ]) {
            await post(app)
                .send({ ...body, preload: { ...preload, ...extra } })
                .expect(400);
        }
        await post(app)
            .send({ ...event, preload })
            .expect(400);
        expect(send).toHaveBeenCalledTimes(1);
    });

    it("authenticates and projects the event independently of the principal and wire id", async () => {
        const { app, send } = setup();
        await request(app)
            .post("/api/client-diagnostics/mobile-error")
            .send(event)
            .expect(401);
        await post(app).send(event).expect(202);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(
            {
                v: 1,
                kind: event.kind,
                code: event.code,
                occurredAt: event.occurredAt,
                stage: event.stage,
                appVersion: event.appVersion,
            },
            { principalKey: "principal-a", dedupeKey: event.eventId },
        );
    });
    it.each([
        { ...event, exception: "private stack" },
        { ...event, kind: "platform_error" },
        { ...event, eventId: "123e4567-e89b-12d3-a456-426614174000" },
        { ...event, occurredAt: "2026-02-31T12:00:00.000Z" },
        { ...event, occurredAt: "2026-01-01T12:10:01.000Z" },
        { ...event, occurredAt: "2025-11-30T12:00:00.000Z" },
        { ...event, appVersion: "1.2.3-user@example.com" },
        { ...event, stage: "private" },
        { ...event, v: "1" },
    ])("rejects unsafe or invalid wire data", async (body) => {
        const { app, send } = setup();
        await post(app).send(body).expect(400);
        expect(send).not.toHaveBeenCalled();
    });
    it("canonicalizes valid UTC times before the sender", async () => {
        const { app, send } = setup();
        await post(app)
            .send({ ...event, occurredAt: "2026-01-01T11:59:00Z" })
            .expect(202);
        expect(send.mock.calls[0][0].occurredAt).toBe(
            "2026-01-01T11:59:00.000Z",
        );
    });
    it("supports all three matched kinds and optional fields", async () => {
        const { app, send } = setup();
        for (const [kind, code] of [
            ["flutter_error", "FLUTTER_FRAMEWORK"],
            ["platform_error", "PLATFORM_RUNTIME"],
            ["playback_failure", "PLAYBACK_TERMINAL"],
        ]) {
            await post(app)
                .send({
                    v: 1,
                    eventId: event.eventId,
                    kind,
                    code,
                    occurredAt: event.occurredAt,
                })
                .expect(202);
        }
        expect(send).toHaveBeenCalledTimes(3);
    });
    it("limits raw bytes before the common parser without affecting other routes", async () => {
        const { app, send } = setup();
        const oversized = JSON.stringify({ ...event, extra: "x".repeat(8192) });
        await post(app)
            .set("Content-Type", "application/json")
            .send(oversized)
            .expect(413);
        await request(app)
            .post("/other")
            .send({ text: "x".repeat(9000) })
            .expect(200);
        expect(send).not.toHaveBeenCalled();
    });
    it("rejects non-JSON, malformed JSON and compressed input", async () => {
        const { app, send } = setup();
        await post(app)
            .set("Content-Type", "text/plain")
            .send(JSON.stringify(event))
            .expect(415);
        await post(app)
            .set("Content-Type", "application/json")
            .send("{")
            .expect(400);
        await post(app)
            .set("Content-Type", "application/json")
            .set("Content-Encoding", "gzip")
            .send("bad")
            .expect(415);
        expect(send).not.toHaveBeenCalled();
    });
    it("never forwards an unexpected parser error containing raw body to the shared handler", async () => {
        const send = jest.fn();
        const app = express();
        const auth: RequestHandler = (req, _res, next) => {
            req.user = { id: "principal-a", username: "private", role: "user" };
            next();
        };
        const router = createMobileDiagnosticsRouter({
            requireAuth: auth,
            sendDiagnosticAlert: send,
            enabled: true,
        });
        const layers = (router as any).stack[0].route.stack;
        const parserIndex = layers.findIndex(
            (layer: any) => layer.handle.name === "jsonParser",
        );
        expect(parserIndex).toBeGreaterThan(-1);
        layers[parserIndex].handle = (
            _req: unknown,
            _res: unknown,
            next: (error: Error) => void,
        ) => {
            next(
                Object.assign(new Error("private stack"), {
                    type: "unexpected",
                    body: "private raw body",
                }),
            );
        };
        app.use("/api/client-diagnostics", router);
        const sharedError = jest.fn(
            (
                _err: unknown,
                _req: express.Request,
                res: express.Response,
                _next: express.NextFunction,
            ) => res.status(500).end(),
        );
        app.use(sharedError);
        const response = await post(app).send(event).expect(400);
        expect(JSON.stringify(response.body)).not.toContain("private");
        expect(sharedError).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
    });
    it("has a separate per-principal rate limit with Retry-After", async () => {
        const { app, send } = setup({ limit: 1 });
        await post(app).send(event).expect(202);
        const limited = await post(app).send(event).expect(429);
        expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
        await request(app)
            .post("/api/client-diagnostics/mobile-error")
            .set("x-test-user", "principal-b")
            .send(event)
            .expect(202);
        expect(send).toHaveBeenCalledTimes(2);
    });
    it.each([
        ["sent", 202],
        ["duplicate", 202],
        ["disabled", 202],
        ["rate_limited", 429],
        ["retryable", 503],
    ] as const)("maps sender %s to %s", async (result, status) => {
        const { app, send } = setup();
        send.mockResolvedValue(result);
        const response = await post(app).send(event).expect(status);
        if (status === 429)
            expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
    });
    it("returns 503 without leaking sender errors", async () => {
        const { app, send } = setup();
        send.mockRejectedValue(new Error("private stack"));
        const response = await post(app).send(event).expect(503);
        expect(JSON.stringify(response.body)).not.toContain("private");
    });
    it("does not call sender when disabled, but still validates and authenticates", async () => {
        const { app, send } = setup({ enabled: false });
        await request(app)
            .post("/api/client-diagnostics/mobile-error")
            .send(event)
            .expect(401);
        await post(app).send(event).expect(202);
        await post(app)
            .send({ ...event, stack: "private" })
            .expect(400);
        expect(send).not.toHaveBeenCalled();
    });
    it("uses the actual requireAuth middleware with mocked account storage", async () => {
        // Fully synthetic environment: do not inherit credentials from the host.
        const env = jest.replaceProperty(process, "env", {
            NODE_ENV: "test",
            JWT_SECRET: "synthetic-test-secret",
        });
        jest.resetModules();
        const findUnique = jest.fn().mockResolvedValue(null);
        jest.doMock("../../utils/db", () => ({
            prisma: { user: { findUnique } },
        }));
        jest.doMock("../../utils/logger", () => ({
            logger: { debug: jest.fn(), warn: jest.fn() },
        }));
        jest.doMock("../../utils/apiKeyHash", () => ({
            findApiKeyRecord: jest.fn(),
            isApiKeyExpired: jest.fn(),
        }));
        const { requireAuth, generateToken } =
            await import("../../middleware/auth");
        env.restore();
        const send = jest.fn().mockResolvedValue("sent");
        const app = express();
        app.use(
            "/api/client-diagnostics",
            createMobileDiagnosticsRouter({
                requireAuth,
                sendDiagnosticAlert: send,
                enabled: true,
                now: () => now,
            }),
        );
        app.use(express.json({ limit: "1mb" }));
        await request(app)
            .post("/api/client-diagnostics/mobile-error")
            .send(event)
            .expect(401);
        const token = generateToken({
            id: "real-user-id",
            username: "private",
            role: "user",
            tokenVersion: 1,
        });
        await request(app)
            .post("/api/client-diagnostics/mobile-error")
            .set("Authorization", `Bearer ${token}`)
            .send(event)
            .expect(401);
        findUnique.mockResolvedValue({
            id: "real-user-id",
            username: "private",
            role: "user",
            tokenVersion: 1,
        });
        await request(app)
            .post("/api/client-diagnostics/mobile-error")
            .set("Authorization", `Bearer ${token}`)
            .send(event)
            .expect(202);
        expect(send.mock.calls[0][1].principalKey).toBe("real-user-id");
    });
    it("delegates dedupe using principal plus canonical event id", async () => {
        const { app, send } = setup();
        await post(app)
            .send({ ...event, eventId: event.eventId.toUpperCase() })
            .expect(202);
        await request(app)
            .post("/api/client-diagnostics/mobile-error")
            .set("x-test-user", "principal-b")
            .send(event)
            .expect(202);
        expect(send.mock.calls.map((call) => call[1])).toEqual([
            { principalKey: "principal-a", dedupeKey: event.eventId },
            { principalKey: "principal-b", dedupeKey: event.eventId },
        ]);
    });
});

it("projects terminal evidence and deduplicates repeated failures", async () => {
    const { app, send } = setup();
    const incident = {
        source: "ytmusic",
        videoId: "abcdefghijk",
        network: "wifi",
        errorCode: "http_error",
        httpStatus: 503,
        recoveryAttempts: 1,
    };
    const body = {
        ...event,
        kind: "playback_failure",
        code: "PLAYBACK_TERMINAL",
        stage: "playback",
        incident,
    };
    await post(app).send(body).expect(202);
    await post(app)
        .send({ ...body, eventId: "123e4567-e89b-42d3-a456-426614174001" })
        .expect(202);
    expect(send.mock.calls[0][1]).toEqual(send.mock.calls[1][1]);
    const { buildDiagnosticAlertDocument } =
        await import("../../services/diagnosticAlertSender");
    const { diagnosticCaption } =
        await import("../../services/playbackDiagnosticContext");
    const caption = diagnosticCaption(
        buildDiagnosticAlertDocument(send.mock.calls[0][0])!,
    );
    for (const value of [
        "abcdefghijk",
        "HTTP 503",
        "wifi",
        "ytmusic",
        "http_error",
        "повторов: 1",
        "1.2.3+42",
        "14:59:00",
    ])
        expect(caption).toContain(value);
    for (const extra of [
        { url: "private" },
        { videoId: "https://private" },
        { network: "private" },
        { errorCode: "private" },
        { httpStatus: 600 },
        { recoveryAttempts: -1 },
    ])
        await post(app)
            .send({ ...body, incident: { ...incident, ...extra } })
            .expect(400);
    await post(app)
        .send({
            ...body,
            incident: {
                source: "wave",
                network: "unknown",
                errorCode: "wave_request_timeout",
                httpStatus: 504,
            },
        })
        .expect(202);
    expect(
        diagnosticCaption(buildDiagnosticAlertDocument(send.mock.calls[2][0])!),
    ).toContain("Волна");
});
