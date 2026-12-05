import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
    createServer,
    type ClientRequest,
    type Server,
    type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
    buildBackendProxyOptions,
    createBackendProxy,
    createFirstByteTimeoutProxyReqHandler,
    createProxyErrorHandler,
    prepareProxyAuthentication,
    resolveProxyTimeoutMs,
} from "../../server-proxy";

interface FakeLogger {
    errors: string[][];
    error(...args: string[]): void;
}

type FakeResponse = ServerResponse & {
    writeHeadCalls: Array<{ statusCode: number; headers: unknown }>;
    body: string | null;
    closeHandlers: Array<() => void>;
};

function createFakeLogger(): FakeLogger {
    return {
        errors: [],
        error(...args: string[]) {
            this.errors.push(args);
        },
    };
}

function createFakeResponse(headersSent = false): FakeResponse {
    const response = {
        headersSent,
        writeHeadCalls: [] as Array<{ statusCode: number; headers: unknown }>,
        body: null as string | null,
        closeHandlers: [] as Array<() => void>,
        writeHead(statusCode: number, headers: unknown) {
            this.headersSent = true;
            this.writeHeadCalls.push({ statusCode, headers });
        },
        end(body: string) {
            this.body = body;
        },
        on(event: string, handler: () => void) {
            if (event === "close") {
                this.closeHandlers.push(handler);
            }
        },
    };

    return response as unknown as FakeResponse;
}

function createFakeProxyReq(): ClientRequest & {
    destroyed: boolean;
    destroy: () => void;
} {
    const proxyReq = new EventEmitter() as EventEmitter & {
        destroyed: boolean;
        destroy: () => void;
    };
    proxyReq.destroyed = false;
    proxyReq.destroy = () => {
        proxyReq.destroyed = true;
    };
    return proxyReq as unknown as ClientRequest & {
        destroyed: boolean;
        destroy: () => void;
    };
}

async function listenOnLoopback(server: Server): Promise<number> {
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });
    return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
    });
}

test("buildBackendProxyOptions registers the error handler via the v3+ on.error API", () => {
    const logger = createFakeLogger();
    const options = buildBackendProxyOptions({
        name: "api-proxy",
        target: "http://127.0.0.1:3006",
        logger,
        errorMessage: "API backend unavailable",
        errorCode: "API_PROXY_UNAVAILABLE",
    });

    // http-proxy-middleware v3+ (incl. v4) only honors options.on.error;
    // the v2 onError/logLevel options are silently ignored (dead code).
    assert.equal(typeof options.on?.error, "function");
    assert.equal("onError" in options, false);
    assert.equal("logLevel" in options, false);
    assert.equal(options.target, "http://127.0.0.1:3006");
    assert.equal(options.ws, false);
    assert.equal(options.changeOrigin, true);
    assert.equal(options.xfwd, true);
    assert.equal("timeout" in options, false);
    assert.equal(options.proxyTimeout, 120000);
});

test("buildBackendProxyOptions enables websocket proxying when requested", () => {
    const options = buildBackendProxyOptions({
        name: "listen-together-proxy",
        target: "http://127.0.0.1:3006",
        ws: true,
        logger: createFakeLogger(),
        errorMessage: "Listen Together backend unavailable",
        errorCode: "LISTEN_TOGETHER_PROXY_UNAVAILABLE",
    });

    assert.equal(options.ws, true);
});

test("proxy error handler responds with the structured 503 JSON contract", () => {
    const logger = createFakeLogger();
    const handler = createProxyErrorHandler({
        name: "api-proxy",
        logger,
        errorMessage: "API backend unavailable",
        errorCode: "API_PROXY_UNAVAILABLE",
    });
    const res = createFakeResponse();

    handler(
        new Error("connect ECONNREFUSED"),
        { method: "GET", url: "/api/library" },
        res,
    );

    assert.equal(res.writeHeadCalls.length, 1);
    assert.equal(res.writeHeadCalls[0]?.statusCode, 503);
    assert.deepEqual(res.writeHeadCalls[0]?.headers, {
        "Content-Type": "application/json",
    });
    assert.deepEqual(JSON.parse(res.body ?? "null"), {
        error: "API backend unavailable",
        code: "API_PROXY_UNAVAILABLE",
    });
    assert.equal(logger.errors.length, 1);
    assert.match(
        logger.errors[0]?.[0] ?? "",
        /\[api-proxy\] GET \/api\/library failed:/,
    );
});

test("proxy error handler redacts query credentials from request and upstream error URLs", () => {
    const logger = createFakeLogger();
    const handler = createProxyErrorHandler({
        name: "api-proxy",
        logger,
        errorMessage: "API backend unavailable",
        errorCode: "API_PROXY_UNAVAILABLE",
    });
    const res = createFakeResponse();
    const accessToken = "header.payload.signature";

    handler(
        new Error(
            `fetch http://backend:3006/api/library/cover-art/album?size=320&token=${accessToken} failed`,
        ),
        {
            method: "GET",
            url: `/api/library/cover-art/album?size=320&token=${accessToken}`,
        },
        res,
    );

    const serializedLog = JSON.stringify(logger.errors);
    assert.doesNotMatch(serializedLog, new RegExp(accessToken));
    assert.match(serializedLog, /size=320/);
});

test("proxy authentication promotes the media cookie and removes it before forwarding", () => {
    const req: {
        url: string;
        method: string;
        headers: Record<string, string | string[] | undefined>;
    } = {
        url: "/api/library/cover-art/album?size=320",
        method: "GET",
        headers: {
            cookie: "theme=dark; soundspan_media_auth=header.payload.signature",
        },
    };

    prepareProxyAuthentication(req);

    assert.equal(req.headers.authorization, "Bearer header.payload.signature");
    assert.equal(req.headers.cookie, "theme=dark");
    assert.equal(req.url, "/api/library/cover-art/album?size=320");
});

test("the media cookie authenticates only the Audius stream read", () => {
    for (const [method, suffix, allowed] of [
        ["GET", "stream", true],
        ["HEAD", "stream", true],
        ["POST", "stream", false],
        ["GET", "playback", false],
    ] as const) {
        const req = {
            method,
            url: `/api/audius/tracks/7AlA9/${suffix}`,
            headers: {
                cookie: "theme=dark; soundspan_media_auth=header.payload.signature",
            } as Record<string, string>,
        };
        prepareProxyAuthentication(req);
        assert.equal(
            req.headers.authorization,
            allowed ? "Bearer header.payload.signature" : undefined,
        );
        assert.equal(req.headers.cookie, "theme=dark");
    }
});

test("proxy authentication keeps legacy query-token media URLs working without forwarding the secret URL", () => {
    const req: {
        url: string;
        method: string;
        headers: Record<string, string | string[] | undefined>;
    } = {
        url: "/api/browse/ytmusic/image?url=https%3A%2F%2Flh3.googleusercontent.com%2Fcover.jpg&token=query.jwt.signature",
        method: "GET",
        headers: {},
    };

    prepareProxyAuthentication(req);

    assert.equal(req.headers.authorization, "Bearer query.jwt.signature");
    assert.equal(
        req.url,
        "/api/browse/ytmusic/image?url=https%3A%2F%2Flh3.googleusercontent.com%2Fcover.jpg",
    );
});

test("media cookie and legacy query token cannot authenticate a non-media mutation", () => {
    const req: {
        url: string;
        method: string;
        headers: Record<string, string | string[] | undefined>;
    } = {
        url: "/api/settings?token=query.jwt.signature",
        method: "POST",
        headers: {
            cookie: "theme=dark; soundspan_media_auth=cookie.jwt.signature",
        },
    };

    prepareProxyAuthentication(req);

    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, "theme=dark");
    assert.equal(req.url, "/api/settings");
});

test("retired TIDAL routes cannot use media-cookie authentication", () => {
    const req: {
        url: string;
        method: string;
        headers: Record<string, string | string[] | undefined>;
    } = {
        url: "/api/tidal-streaming/stream/12345",
        method: "GET",
        headers: {
            cookie: "theme=dark; soundspan_media_auth=cookie.jwt.signature",
        },
    };

    prepareProxyAuthentication(req);

    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, "theme=dark");
});

test("proxy error handler does not write once headers were already sent", () => {
    const handler = createProxyErrorHandler({
        name: "api-proxy",
        logger: createFakeLogger(),
        errorMessage: "API backend unavailable",
        errorCode: "API_PROXY_UNAVAILABLE",
    });
    const res = createFakeResponse(true);

    handler(
        new Error("socket hang up"),
        { method: "GET", url: "/api/stream" },
        res,
    );

    assert.equal(res.writeHeadCalls.length, 0);
    assert.equal(res.body, null);
});

test("proxy error handler destroys socket-like responses from websocket upgrades", () => {
    const handler = createProxyErrorHandler({
        name: "listen-together-proxy",
        logger: createFakeLogger(),
        errorMessage: "Listen Together backend unavailable",
        errorCode: "LISTEN_TOGETHER_PROXY_UNAVAILABLE",
    });
    let destroyCalls = 0;
    const socketLike = {
        write() {
            // socket-like: write exists but writeHead does not
        },
        destroy() {
            destroyCalls += 1;
        },
    };

    handler(
        new Error("connect ECONNREFUSED"),
        { method: "GET", url: "/socket.io" },
        socketLike,
    );

    assert.equal(destroyCalls, 1);
});

test("createBackendProxy returns a middleware exposing websocket upgrade", () => {
    const proxy = createBackendProxy({
        name: "listen-together-proxy",
        target: "http://127.0.0.1:3006",
        ws: true,
        logger: createFakeLogger(),
        errorMessage: "Listen Together backend unavailable",
        errorCode: "LISTEN_TOGETHER_PROXY_UNAVAILABLE",
    });

    assert.equal(typeof proxy, "function");
    assert.equal(typeof proxy.upgrade, "function");
});

test("resolveProxyTimeoutMs applies route-specific first-byte defaults", () => {
    assert.equal(resolveProxyTimeoutMs("/api/library", {}), 20_000);
    assert.equal(
        resolveProxyTimeoutMs(
            "/api/track-audio/youtube/9ZgbzS3NdP0/draft/sefon",
            {},
        ),
        90_000,
    );
    assert.equal(resolveProxyTimeoutMs("/api/import/preview", {}), 150_000);
    assert.equal(resolveProxyTimeoutMs("/api/import/preview/", {}), 150_000);
    assert.equal(
        resolveProxyTimeoutMs("/api/import/preview/step", {}),
        150_000,
    );
    assert.equal(resolveProxyTimeoutMs("/API/Import/Preview", {}), 150_000);
    // Mount-stripped form (e.g. if the proxy is ever Express-mounted under
    // /api, req.url loses the prefix) keeps the import-preview budget.
    assert.equal(resolveProxyTimeoutMs("/import/preview", {}), 150_000);
    assert.equal(resolveProxyTimeoutMs("/import/preview/step", {}), 150_000);
    // Non-preview paths that merely share the prefix text are not special.
    assert.equal(resolveProxyTimeoutMs("/api/import/previews", {}), 20_000);
    assert.equal(resolveProxyTimeoutMs("/import/previews", {}), 20_000);

    for (const mediaPath of [
        "/api/ytmusic/stream-public/kXYiU_JCYtU",
        "/api/ytmusic/stream/kXYiU_JCYtU",
        "/api/youtube/stream/kXYiU_JCYtU",
        "/ytmusic/stream-public/kXYiU_JCYtU",
        "/youtube/stream/kXYiU_JCYtU",
        "/api/music-sources/leases/0123456789abcdef0123456789abcdef0123456789abcdef/stream",
        "/music-sources/leases/0123456789abcdef0123456789abcdef0123456789abcdef/stream",
    ]) {
        assert.equal(resolveProxyTimeoutMs(mediaPath, {}), 125_000);
    }
    assert.equal(
        resolveProxyTimeoutMs("/api/ytmusic/stream-info/kXYiU_JCYtU", {}),
        20_000,
    );
    assert.equal(
        resolveProxyTimeoutMs(
            "/api/ytmusic/stream-publications/kXYiU_JCYtU",
            {},
        ),
        20_000,
    );
    assert.equal(
        resolveProxyTimeoutMs("/api/ytmusic/recover-unavailable", {}),
        90_000,
    );
    assert.equal(
        resolveProxyTimeoutMs("/ytmusic/recover-unavailable", {}),
        90_000,
    );
    assert.equal(
        resolveProxyTimeoutMs("/api/ytmusic/recover-unavailable-extra", {}),
        20_000,
    );
});

test("resolveProxyTimeoutMs honors PROXY_REQUEST_TIMEOUT_MS and PROXY_IMPORT_PREVIEW_TIMEOUT_MS", () => {
    assert.equal(
        resolveProxyTimeoutMs("/api/library", {
            PROXY_REQUEST_TIMEOUT_MS: "5000",
        }),
        5_000,
    );
    assert.equal(
        resolveProxyTimeoutMs("/api/import/preview", {
            PROXY_IMPORT_PREVIEW_TIMEOUT_MS: "120000",
        }),
        120_000,
    );
    // A lower global timeout never shrinks the import-preview default…
    assert.equal(
        resolveProxyTimeoutMs("/api/import/preview", {
            PROXY_REQUEST_TIMEOUT_MS: "5000",
        }),
        150_000,
    );
    // …but a higher global raises it when no explicit preview override exists.
    assert.equal(
        resolveProxyTimeoutMs("/api/import/preview", {
            PROXY_REQUEST_TIMEOUT_MS: "200000",
        }),
        200_000,
    );
    // Invalid values fall back to the defaults.
    assert.equal(
        resolveProxyTimeoutMs("/api/library", {
            PROXY_REQUEST_TIMEOUT_MS: "not-a-number",
        }),
        20_000,
    );
    assert.equal(
        resolveProxyTimeoutMs("/api/library", {
            PROXY_REQUEST_TIMEOUT_MS: "-1",
        }),
        20_000,
    );
});

test("buildBackendProxyOptions registers the first-byte timeout handler when enabled", () => {
    const options = buildBackendProxyOptions({
        name: "api-proxy",
        target: "http://127.0.0.1:3006",
        logger: createFakeLogger(),
        errorMessage: "API backend unavailable",
        errorCode: "API_PROXY_UNAVAILABLE",
        firstByteTimeout: true,
        env: {},
    });

    assert.equal(typeof options.on?.proxyReq, "function");
    assert.equal("timeout" in options, false);
    assert.equal(options.proxyTimeout, 150000);
});

test("buildBackendProxyOptions widens only the upstream timeout for configured first-byte budgets", () => {
    const options = buildBackendProxyOptions({
        name: "api-proxy",
        target: "http://127.0.0.1:3006",
        logger: createFakeLogger(),
        errorMessage: "API backend unavailable",
        errorCode: "API_PROXY_UNAVAILABLE",
        firstByteTimeout: true,
        env: { PROXY_REQUEST_TIMEOUT_MS: "300000" },
    });

    assert.equal("timeout" in options, false);
    assert.equal(options.proxyTimeout, 300000);
});

test("buildBackendProxyOptions never lets a lower preview override cut off media", () => {
    const options = buildBackendProxyOptions({
        name: "api-proxy",
        target: "http://127.0.0.1:3006",
        logger: createFakeLogger(),
        errorMessage: "API backend unavailable",
        errorCode: "API_PROXY_UNAVAILABLE",
        firstByteTimeout: true,
        env: { PROXY_IMPORT_PREVIEW_TIMEOUT_MS: "120000" },
    });

    assert.equal(options.proxyTimeout, 125000);
});

test("first-byte timeout answers 504 UPSTREAM_TIMEOUT and aborts the upstream request", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const logger = createFakeLogger();
    const handler = createFirstByteTimeoutProxyReqHandler({
        name: "api-proxy",
        logger,
        env: {},
    });
    const proxyReq = createFakeProxyReq();
    const res = createFakeResponse();

    handler(proxyReq, { method: "GET", url: "/api/library" }, res);

    t.mock.timers.tick(19_999);
    assert.equal(res.writeHeadCalls.length, 0);
    assert.equal(proxyReq.destroyed, false);

    t.mock.timers.tick(1);
    assert.equal(res.writeHeadCalls.length, 1);
    assert.equal(res.writeHeadCalls[0]?.statusCode, 504);
    assert.deepEqual(res.writeHeadCalls[0]?.headers, {
        "Content-Type": "application/json",
    });
    assert.deepEqual(JSON.parse(res.body ?? "null"), {
        error: "Upstream request timed out",
        code: "UPSTREAM_TIMEOUT",
        description:
            "The frontend could not get a response from the backend in time.",
    });
    assert.equal(proxyReq.destroyed, true);
    assert.equal(logger.errors.length, 1);
    assert.match(
        logger.errors[0]?.[0] ?? "",
        /\[api-proxy\] GET \/api\/library timed out after 20000ms/,
    );
});

test("play proxy correlates bounded stages without recording body or URL secrets", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rows: Array<Record<string, unknown>> = [];
    const logger = {
        error: () => {},
        info: (_event: string, fields: Record<string, unknown>) =>
            rows.push(fields),
    };
    const handler = createFirstByteTimeoutProxyReqHandler({
        name: "api-proxy",
        logger,
        env: { STREAMING_TRACE_LOGS: "true" },
    });
    const proxyReq = createFakeProxyReq();
    const res = createFakeResponse();
    handler(
        proxyReq,
        {
            method: "POST",
            url: "/api/plays?token=never-log",
            headers: {
                "x-soundspan-playback-run": "run_1",
                "x-soundspan-play-attempt": "attempt_1",
                authorization: "Bearer never-log",
            },
        },
        res,
    );
    proxyReq.emit("response", {
        statusCode: 200,
        headers: { "x-soundspan-play-trace": "api_request_1" },
    });
    Object.defineProperty(res, "writableFinished", { value: true });
    for (const close of res.closeHandlers) close();
    assert.deepEqual(
        rows.map((row) => row.stage),
        ["dispatch", "upstream_headers", "response_close"],
    );
    assert.equal(rows[0].playbackRunId, "run_1");
    assert.equal(rows[1].apiRequestId, "api_request_1");
    assert.equal(rows[1].routeClass, "/api/plays");
    assert.doesNotMatch(JSON.stringify(rows), /never-log|token|authorization/);
});

test("play proxy timeout and late headers remain distinct with tracing disabled", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rows: Array<Record<string, unknown>> = [];
    const handler = createFirstByteTimeoutProxyReqHandler({
        name: "api-proxy",
        logger: {
            error: (_event: string, fields?: Record<string, unknown>) => {
                if (fields) rows.push(fields);
            },
        },
        env: {},
    });
    const proxyReq = createFakeProxyReq();
    const res = createFakeResponse();
    handler(
        proxyReq,
        {
            method: "PATCH",
            url: "/api/plays/private-play/engagement",
            headers: { "x-soundspan-playback-run": "x".repeat(500) },
        },
        res,
    );
    t.mock.timers.tick(20000);
    proxyReq.emit("response", { statusCode: 200, headers: {} });
    assert.deepEqual(
        rows.map((row) => row.outcome),
        ["timeout", "late_headers"],
    );
    assert.equal(rows[0].routeClass, "/api/plays/:playId/engagement");
    assert.equal(rows[0].playbackRunId, undefined);
    assert.doesNotMatch(JSON.stringify(rows), /private-play|xxxxx/);
});

test("authenticated API proxy streams image bytes while forwarding only header auth", async () => {
    let upstreamRequest:
        | {
              url: string;
              authorization: string | undefined;
              cookie: string | undefined;
          }
        | undefined;
    const backend = createServer((req, res) => {
        upstreamRequest = {
            url: req.url ?? "",
            authorization: req.headers.authorization,
            cookie: req.headers.cookie,
        };
        res.writeHead(200, { "Content-Type": "image/jpeg" });
        res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    });
    const backendPort = await listenOnLoopback(backend);
    const proxy = createBackendProxy({
        name: "api-proxy",
        target: `http://127.0.0.1:${backendPort}`,
        logger: createFakeLogger(),
        errorMessage: "API backend unavailable",
        errorCode: "API_PROXY_UNAVAILABLE",
        promoteAuthToken: true,
    });
    const frontend = createServer((req, res) => proxy(req, res));
    const frontendPort = await listenOnLoopback(frontend);

    try {
        const response = await fetch(
            `http://127.0.0.1:${frontendPort}/api/library/cover-art/album?size=320`,
            {
                headers: {
                    cookie: "theme=dark; soundspan_media_auth=cookie.jwt.signature",
                },
            },
        );

        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "image/jpeg");
        assert.deepEqual(
            Buffer.from(await response.arrayBuffer()),
            Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        );
        assert.deepEqual(upstreamRequest, {
            url: "/api/library/cover-art/album?size=320",
            authorization: "Bearer cookie.jwt.signature",
            cookie: "theme=dark",
        });
    } finally {
        await closeServer(frontend);
        await closeServer(backend);
    }
});

test("authenticated API proxy preserves Range and 206 audio semantics", async () => {
    const completeAudio = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    let upstreamRequest:
        | {
              url: string;
              authorization: string | undefined;
              cookie: string | undefined;
              range: string | undefined;
          }
        | undefined;
    const backend = createServer((req, res) => {
        upstreamRequest = {
            url: req.url ?? "",
            authorization: req.headers.authorization,
            cookie: req.headers.cookie,
            range: req.headers.range,
        };
        const body = completeAudio.subarray(2, 6);
        res.writeHead(206, {
            "Content-Type": "audio/mpeg",
            "Accept-Ranges": "bytes",
            "Content-Range": "bytes 2-5/10",
            "Content-Length": String(body.length),
        });
        res.end(body);
    });
    const backendPort = await listenOnLoopback(backend);
    const proxy = createBackendProxy({
        name: "api-proxy",
        target: `http://127.0.0.1:${backendPort}`,
        logger: createFakeLogger(),
        errorMessage: "API backend unavailable",
        errorCode: "API_PROXY_UNAVAILABLE",
        promoteAuthToken: true,
    });
    const frontend = createServer((req, res) => proxy(req, res));
    const frontendPort = await listenOnLoopback(frontend);

    try {
        const response = await fetch(
            `http://127.0.0.1:${frontendPort}/api/library/tracks/track-1/stream?quality=original`,
            {
                headers: {
                    cookie: "theme=dark; soundspan_media_auth=cookie.jwt.signature",
                    range: "bytes=2-5",
                },
            },
        );

        assert.equal(response.status, 206);
        assert.equal(response.headers.get("content-range"), "bytes 2-5/10");
        assert.equal(response.headers.get("content-length"), "4");
        assert.deepEqual(
            Buffer.from(await response.arrayBuffer()),
            completeAudio.subarray(2, 6),
        );
        assert.deepEqual(upstreamRequest, {
            url: "/api/library/tracks/track-1/stream?quality=original",
            authorization: "Bearer cookie.jwt.signature",
            cookie: "theme=dark",
            range: "bytes=2-5",
        });
    } finally {
        await closeServer(frontend);
        await closeServer(backend);
    }
});

test("custom proxy media cookie stays read-only and exact-path scoped", () => {
    const cases = [
        { method: "POST", url: "/api/library/tracks/t1/stream" },
        { method: "GET", url: "/api/library/tracks/t1/stream/delete" },
        { method: "GET", url: "/api/ytmusic/stream" },
    ];

    for (const item of cases) {
        const req: {
            url: string;
            method: string;
            headers: Record<string, string | string[] | undefined>;
        } = {
            ...item,
            headers: {
                cookie: "theme=dark; soundspan_media_auth=cookie.jwt.signature",
            },
        };

        prepareProxyAuthentication(req);

        assert.equal(req.headers.authorization, undefined);
        assert.equal(req.headers.cookie, "theme=dark");
    }
});

test("first-byte timeout never logs a query credential", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const logger = createFakeLogger();
    const handler = createFirstByteTimeoutProxyReqHandler({
        name: "api-proxy",
        logger,
        env: {},
    });
    const proxyReq = createFakeProxyReq();
    const res = createFakeResponse();
    const accessToken = "timeout.jwt.signature";

    handler(
        proxyReq,
        {
            method: "GET",
            url: `/api/library/cover-art/album?size=320&token=${accessToken}`,
        },
        res,
    );
    t.mock.timers.tick(20_000);

    const serializedLog = JSON.stringify(logger.errors);
    assert.doesNotMatch(serializedLog, new RegExp(accessToken));
    assert.match(serializedLog, /size=320/);
});

test("first-byte timeout uses the import-preview budget for import preview paths", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const handler = createFirstByteTimeoutProxyReqHandler({
        name: "api-proxy",
        logger: createFakeLogger(),
        env: {},
    });
    const proxyReq = createFakeProxyReq();
    const res = createFakeResponse();

    handler(
        proxyReq,
        { method: "POST", url: "/api/import/preview?src=x" },
        res,
    );

    t.mock.timers.tick(20_000);
    assert.equal(res.writeHeadCalls.length, 0);
    assert.equal(proxyReq.destroyed, false);

    t.mock.timers.tick(130_000);
    assert.equal(res.writeHeadCalls.length, 1);
    assert.equal(res.writeHeadCalls[0]?.statusCode, 504);
    assert.equal(proxyReq.destroyed, true);
});

test("first-byte timeout lets a YouTube media spool exceed the regular API budget", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const handler = createFirstByteTimeoutProxyReqHandler({
        name: "api-proxy",
        logger: createFakeLogger(),
        env: {},
    });
    const proxyReq = createFakeProxyReq();
    const res = createFakeResponse();

    handler(
        proxyReq,
        {
            method: "GET",
            url: "/api/ytmusic/stream-public/kXYiU_JCYtU?quality=high",
        },
        res,
    );

    t.mock.timers.tick(20_000);
    assert.equal(res.writeHeadCalls.length, 0);
    assert.equal(proxyReq.destroyed, false);

    t.mock.timers.tick(105_000);
    assert.equal(res.writeHeadCalls.length, 1);
    assert.equal(res.writeHeadCalls[0]?.statusCode, 504);
    assert.equal(proxyReq.destroyed, true);
});

test("first-byte timeout is cancelled once the upstream response starts streaming", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const handler = createFirstByteTimeoutProxyReqHandler({
        name: "api-proxy",
        logger: createFakeLogger(),
        env: {},
    });
    const proxyReq = createFakeProxyReq();
    const res = createFakeResponse();

    handler(proxyReq, { method: "GET", url: "/api/stream/track-1" }, res);
    proxyReq.emit("response");

    t.mock.timers.tick(600_000);
    assert.equal(res.writeHeadCalls.length, 0);
    assert.equal(res.body, null);
    assert.equal(proxyReq.destroyed, false);
});

test("first-byte timeout is cancelled when the client response closes first", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const handler = createFirstByteTimeoutProxyReqHandler({
        name: "api-proxy",
        logger: createFakeLogger(),
        env: {},
    });
    const proxyReq = createFakeProxyReq();
    const res = createFakeResponse();

    handler(proxyReq, { method: "GET", url: "/api/library" }, res);
    for (const close of res.closeHandlers) close();

    t.mock.timers.tick(600_000);
    assert.equal(res.writeHeadCalls.length, 0);
    assert.equal(proxyReq.destroyed, false);
});
