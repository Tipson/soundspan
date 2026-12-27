const mockDiagnosticAlerts = { enabled: false, botToken: "", chatId: "" };
const mockRedis = { isReady: false, sendCommand: jest.fn() };

jest.mock("../../config", () => ({
    config: {
        get diagnosticAlerts() {
            return mockDiagnosticAlerts;
        },
    },
}));
jest.mock("../../utils/redis", () => ({ redisClient: mockRedis }));

import {
    buildDiagnosticAlertDocument,
    createDiagnosticAlertSender,
    isValidBotToken,
    isValidChatId,
    sendDiagnosticAlert,
} from "../diagnosticAlertSender";
import type { DiagnosticAlert } from "../diagnosticAlertSender";

const VALID_TOKEN = "123456789:AAH0_fake-token-value-0000000000000";
const VALID_CHAT_ID = "123456789";

const event = {
    kind: "server_playback_failure" as const,
    code: "TRACK_FALLBACK_EXHAUSTED" as const,
    occurredAt: "2026-01-02T03:04:05.000Z",
};
const scope = { principalKey: "user-private", dedupeKey: "session-private" };

function fixture(overrides: Record<string, unknown> = {}) {
    const reserve = jest.fn(
        async (_scope: typeof scope, _attemptId: string) => "allowed" as const,
    );
    const transport = jest.fn(async (_document: string) => true);
    const confirm = jest.fn(
        async (_scope: typeof scope, _attemptId: string) => undefined,
    );
    const release = jest.fn(
        async (_scope: typeof scope, _attemptId: string) => undefined,
    );
    const send = createDiagnosticAlertSender({
        enabled: true,
        token: VALID_TOKEN,
        chatId: VALID_CHAT_ID,
        reserve,
        transport,
        confirm,
        release,
        ...overrides,
    });
    return { send, reserve, transport, confirm, release };
}

async function sentDocument(
    overrides: Record<string, unknown> = {},
    eventOverride: Partial<DiagnosticAlert> = {},
) {
    const { send, transport } = fixture(overrides);
    await send({ ...event, ...eventOverride }, scope);
    return JSON.parse(transport.mock.calls[0][0] as string) as DiagnosticAlert;
}

describe("authoritative validator (buildDiagnosticAlertDocument)", () => {
    it.each([
        "https://example.test",
        "me@example.test",
        "@someone",
        "Cookie: sid=private",
        "Bearer private",
        "line\nstack",
        "a".repeat(128),
        "example.com",
        "token private",
    ])("drops unsafe catalog data: %s", async (value) => {
        const unsafe = {
            title: value,
            artist: value,
            trackId: value,
            reason: value,
            source: value,
            correlation: value,
            httpStatus: 600,
            elapsedMs: -1,
            errorCode: value,
            platform: value,
            os: value,
        };
        expect(await sentDocument({}, unsafe)).toEqual(event);
        expect(
            await sentDocument(
                {},
                { ...unsafe, source: "ytmusic", trackId: "invalid" },
            ),
        ).toEqual({ ...event, source: "ytmusic" });
    });
    it("accepts the canonical kind/code pairs", () => {
        const pairs = {
            server_playback_failure: "TRACK_FALLBACK_EXHAUSTED",
            flutter_error: "FLUTTER_FRAMEWORK",
            platform_error: "PLATFORM_RUNTIME",
            playback_failure: "PLAYBACK_TERMINAL",
        } as const;
        for (const [kind, code] of Object.entries(pairs)) {
            const document = buildDiagnosticAlertDocument({
                kind: kind as keyof typeof pairs,
                code,
                occurredAt: "2026-01-02T03:04:05Z",
            });
            expect(document).not.toBeNull();
            expect(JSON.parse(document!)).toEqual({
                kind,
                code,
                occurredAt: "2026-01-02T03:04:05.000Z",
            });
        }
    });

    it("normalizes whole seconds and 1-3 digit fractions to milliseconds", () => {
        const cases: Array<[string, string]> = [
            ["2026-01-02T03:04:05Z", "2026-01-02T03:04:05.000Z"],
            ["2026-01-02T03:04:05.1Z", "2026-01-02T03:04:05.100Z"],
            ["2026-01-02T03:04:05.12Z", "2026-01-02T03:04:05.120Z"],
            ["2026-01-02T03:04:05.123Z", "2026-01-02T03:04:05.123Z"],
        ];
        for (const [input, expected] of cases) {
            const document = buildDiagnosticAlertDocument({
                ...event,
                occurredAt: input,
            });
            expect(document && JSON.parse(document).occurredAt).toBe(expected);
        }
    });

    it("accepts real leap days and round-trips them exactly", () => {
        const leapDay = buildDiagnosticAlertDocument({
            ...event,
            occurredAt: "2028-02-29T03:04:05Z",
        });
        expect(leapDay && JSON.parse(leapDay).occurredAt).toBe(
            "2028-02-29T03:04:05.000Z",
        );
        const centuryLeapDay = buildDiagnosticAlertDocument({
            ...event,
            occurredAt: "2000-02-29T03:04:05Z",
        });
        expect(centuryLeapDay).not.toBeNull();
    });

    it.each([
        "2026-01-02 03:04:05Z", // date/time separator
        "2026-01-02T03:04:05+00:00", // numeric offset
        "2026-01-02T03:04:05.1234Z", // over-precision fraction
        "2026-01-02T03:04:05", // zone missing
        "https://bad.example/token",
        "not-a-time",
    ])("rejects non-canonical timestamp shape %s", (occurredAt) => {
        expect(
            buildDiagnosticAlertDocument({ ...event, occurredAt }),
        ).toBeNull();
    });

    it.each([
        "2026-13-02T03:04:05Z", // invalid month
        "2026-00-02T03:04:05Z", // month zero
        "2026-01-00T03:04:05Z", // day zero
        "2026-01-32T03:04:05Z", // day overflow
        "2026-02-31T03:04:05Z", // Feb 31: Date.parse would roll into March
        "2026-04-31T03:04:05Z", // Apr 31: 30-day month
        "2026-06-31T03:04:05Z", // Jun 31: 30-day month
        "2026-02-29T03:04:05Z", // 2026 is not a leap year
        "1900-02-29T03:04:05Z", // divisible by 100, not by 400
        "2026-01-02T24:00:00Z", // hour overflow
        "2026-01-02T03:60:00Z", // minute overflow
        "2026-01-02T03:04:60Z", // second overflow
    ])("rejects nonexistent calendar date %s", (occurredAt) => {
        expect(
            buildDiagnosticAlertDocument({ ...event, occurredAt }),
        ).toBeNull();
    });

    it.each(["playback", "render", "runtime"])(
        "keeps mobile-parser stage %s",
        async (stage) => {
            const document = await sentDocument({}, { stage });
            expect(document.stage).toBe(stage);
        },
    );

    it("keeps the terminal stage only for server events", async () => {
        const serverDocument = await sentDocument({}, { stage: "terminal" });
        expect(serverDocument.stage).toBe("terminal");
        const mobileDocument = await sentDocument(
            {},
            {
                kind: "flutter_error",
                code: "FLUTTER_FRAMEWORK",
                stage: "terminal",
            },
        );
        expect(mobileDocument).not.toHaveProperty("stage");
    });

    it.each(["startup", "resolution", "framework", "platform", ""])(
        "drops non-canonical stage %j",
        async (stage) => {
            const document = await sentDocument({}, { stage });
            expect(document).not.toHaveProperty("stage");
        },
    );

    it.each([
        "1",
        "1.2",
        "1.2.3",
        "1.2.3.4",
        "0.0.1",
        "999999.999999.999999.999999", // four six-digit components
        "999999.999999.999999.999999+1234", // 32 characters
        "1.2.3+0",
        "1.2.3+45",
        "1.2.3.4+99",
        "1.2.3+123456789", // nine build digits
    ])("keeps route-canonical appVersion %s", async (appVersion) => {
        const document = await sentDocument({}, { appVersion });
        expect(document.appVersion).toBe(appVersion);
    });

    it.each([
        "01.2.3", // leading zero component
        "1.02.3", // leading zero component
        "1.2.3.4.5", // five components
        "1000000", // seven-digit component
        "1.1000000", // seven-digit later component
        "1.2.3+00", // leading zero build
        "1.2.3+012345678", // leading zero nine-digit build
        "999999.999999.999999.999999+12345", // 33 characters
        "1.2.3-beta", // non-numeric suffix
        "1.2.3+abc", // non-numeric build
        "1.2.3+1234567890", // ten build digits
        "111111.222222.333333.444444.55555.6", // 35 chars, over the 32 cap
        "v1.2.3", // prefix
        "",
    ])("drops non-canonical appVersion %j", async (appVersion) => {
        const document = await sentDocument({}, { appVersion });
        expect(document).not.toHaveProperty("appVersion");
    });

    it("rejects mismatched or unknown kind/code pairs", () => {
        expect(
            buildDiagnosticAlertDocument({
                ...event,
                kind: "platform_error",
            }),
        ).toBeNull();
        expect(
            buildDiagnosticAlertDocument({
                ...event,
                code: "OTHER_CODE" as DiagnosticAlert["code"],
            }),
        ).toBeNull();
        expect(
            buildDiagnosticAlertDocument({
                ...event,
                kind: "unknown_kind",
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
            } as any),
        ).toBeNull();
    });
});

describe("bot token and chat id validation", () => {
    it("accepts real-shape bot tokens", () => {
        expect(isValidBotToken(VALID_TOKEN)).toBe(true);
        expect(
            isValidBotToken("123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
        ).toBe(true);
    });

    it.each([
        "",
        "not-a-token",
        "123456789", // id only
        "123456789:short",
        "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA!", // invalid character
        "https://api.telegram.org/bot123456789:AAAA/sendDocument",
        "123456789:AAAA AAAA AAAA AAAA AAAA AAAA AAAA AAAA", // spaces
    ])("rejects malformed bot token %j", (token) => {
        expect(isValidBotToken(token)).toBe(false);
    });

    it("accepts numeric and @channel chat ids", () => {
        expect(isValidChatId("123456789")).toBe(true);
        expect(isValidChatId("-1001234567890")).toBe(true);
        expect(isValidChatId("@soundspan_alerts")).toBe(true);
    });

    it.each(["", "chat id", "12.5", "https://bad.example", "#channel"])(
        "rejects malformed chat id %j",
        (chatId) => {
            expect(isValidChatId(chatId)).toBe(false);
        },
    );
});

describe("diagnostic alert sender (injected dependencies only)", () => {
    it("reports disabled without touching store or transport unless fully configured", async () => {
        for (const overrides of [
            { enabled: false },
            { token: "" },
            { chatId: "" },
            { token: "not-a-token" },
            { chatId: "not-a-chat-id" },
        ]) {
            const { send, reserve, transport, confirm, release } =
                fixture(overrides);
            await expect(send(event, scope)).resolves.toBe("disabled");
            expect(reserve).not.toHaveBeenCalled();
            expect(transport).not.toHaveBeenCalled();
            expect(confirm).not.toHaveBeenCalled();
            expect(release).not.toHaveBeenCalled();
        }
    });

    it("projects only validated fields and never includes scopes, secrets or raw data", async () => {
        const { send, reserve, transport } = fixture();
        const unsafe = {
            ...event,
            stage: "https://bad.example/token",
            appVersion: "1.2.3",
            exception: "secret",
            accountId: "account-private",
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any;
        await expect(send(unsafe, scope)).resolves.toBe("sent");
        expect(reserve).toHaveBeenCalledTimes(1);
        const document = transport.mock.calls[0][0] as unknown as string;
        expect(JSON.parse(document)).toEqual({ ...event, appVersion: "1.2.3" });
        expect(Buffer.byteLength(document)).toBeLessThanOrEqual(4096);
        expect(document).not.toMatch(/private|secret|https:/);
    });

    it.each(["duplicate", "rate_limited"] as const)(
        "returns %s without transport",
        async (result) => {
            const { send, transport, confirm, release } = fixture({
                reserve: async () => result,
            });
            await expect(send(event, scope)).resolves.toBe(result);
            expect(transport).not.toHaveBeenCalled();
            expect(confirm).not.toHaveBeenCalled();
            expect(release).not.toHaveBeenCalled();
        },
    );

    it("treats an uncertain pending reservation as retryable without transport", async () => {
        const { send, transport } = fixture({ reserve: async () => "pending" });
        await expect(send(event, scope)).resolves.toBe("retryable");
        expect(transport).not.toHaveBeenCalled();
    });

    it("fails closed on store errors and never calls transport", async () => {
        const { send, transport } = fixture({
            reserve: async () => {
                throw new Error("private");
            },
        });
        await expect(send(event, scope)).resolves.toBe("retryable");
        expect(transport).not.toHaveBeenCalled();
    });

    it("rejects malformed scope without external calls", async () => {
        const { send, reserve, transport } = fixture();
        for (const bad of [
            null,
            undefined,
            {},
            { principalKey: "", dedupeKey: "x" },
            { principalKey: "x", dedupeKey: "" },
            { principalKey: 7, dedupeKey: "x" },
            { principalKey: "x", dedupeKey: 7 },
        ]) {
            await expect(send(event, bad as typeof scope)).resolves.toBe(
                "retryable",
            );
        }
        expect(reserve).not.toHaveBeenCalled();
        expect(transport).not.toHaveBeenCalled();
    });

    it("rejects malformed or mismatched events without external calls", async () => {
        const { send, reserve, transport } = fixture();
        for (const bad of [
            { ...event, kind: "platform_error" },
            { ...event, code: "secret" },
            { ...event, occurredAt: "https://bad.example/token" },
            { ...event, occurredAt: "2026-02-31T03:04:05Z" },
            null,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ] as any[]) {
            await expect(send(bad, scope)).resolves.toBe("retryable");
        }
        expect(reserve).not.toHaveBeenCalled();
        expect(transport).not.toHaveBeenCalled();
    });

    it("threads one unique per-attempt id through reserve and confirm", async () => {
        const { send, reserve, confirm } = fixture();
        await expect(send(event, scope)).resolves.toBe("sent");
        expect(reserve).toHaveBeenCalledWith(scope, expect.any(String));
        expect(confirm).toHaveBeenCalledWith(scope, expect.any(String));
        const attemptId = reserve.mock.calls[0][1] as string;
        expect(confirm.mock.calls[0][1]).toBe(attemptId);
        expect(attemptId).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        );
    });

    it("uses a different attempt id for every send", async () => {
        const { send, reserve } = fixture();
        await send(event, scope);
        await send(event, scope);
        expect(reserve.mock.calls[0][1]).not.toBe(reserve.mock.calls[1][1]);
    });

    it("confirms only after a successful transport and reports sent", async () => {
        const { send, confirm, release } = fixture();
        await expect(send(event, scope)).resolves.toBe("sent");
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(release).not.toHaveBeenCalled();
    });

    it("releases the reservation when the transport definitively fails", async () => {
        const { send, confirm, release } = fixture({
            transport: async () => false,
        });
        await expect(send(event, scope)).resolves.toBe("retryable");
        expect(confirm).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenCalledWith(scope, expect.any(String));
    });

    it("keeps the bounded pending mark when the transport outcome is uncertain", async () => {
        const { send, confirm, release } = fixture({
            transport: async () => {
                throw new Error("private");
            },
        });
        await expect(send(event, scope)).resolves.toBe("retryable");
        // Uncertain: the request may still land, so no reconciliation runs;
        // the pending mark expires on its own bounded TTL.
        expect(confirm).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
    });

    it.each([
        [
            "confirm",
            {
                confirm: async () => {
                    throw new Error("private");
                },
            },
            "sent",
        ],
        [
            "release",
            {
                release: async () => {
                    throw new Error("private");
                },
            },
            "retryable",
        ],
    ] as const)(
        "keeps the outcome when best-effort %s reconciliation fails",
        async (_name, overrides, outcome) => {
            const { send } = fixture({
                ...overrides,
                transport:
                    outcome === "sent" ? async () => true : async () => false,
            });
            await expect(send(event, scope)).resolves.toBe(outcome);
        },
    );

    it("treats an unknown reservation verdict as retryable", async () => {
        const { send, transport } = fixture({
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            reserve: async () => "surprise" as any,
        });
        await expect(send(event, scope)).resolves.toBe("retryable");
        expect(transport).not.toHaveBeenCalled();
    });
});

describe("sendDiagnosticAlert production adapter (mocked store and transport)", () => {
    const fetchMock = jest.fn();

    beforeEach(() => {
        jest.useRealTimers();
        mockRedis.isReady = true;
        mockRedis.sendCommand.mockReset();
        fetchMock.mockReset();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (global as any).fetch = fetchMock;
        mockDiagnosticAlerts.enabled = true;
        mockDiagnosticAlerts.botToken = VALID_TOKEN;
        mockDiagnosticAlerts.chatId = VALID_CHAT_ID;
    });

    afterEach(() => {
        mockDiagnosticAlerts.enabled = false;
        mockDiagnosticAlerts.botToken = "";
        mockDiagnosticAlerts.chatId = "";
        mockRedis.isReady = false;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        delete (global as any).fetch;
    });

    function reserveThen(result: unknown) {
        mockRedis.sendCommand
            .mockResolvedValueOnce(0) // reserve
            .mockResolvedValueOnce(result); // confirm/release
    }

    it.each([true, false])(
        "cancels the response body without changing verdict (ok=%s)",
        async (ok) => {
            reserveThen(0);
            const cancel = jest.fn().mockRejectedValue(new Error("private"));
            fetchMock.mockResolvedValueOnce({ ok, body: { cancel } });
            await expect(sendDiagnosticAlert(event, scope)).resolves.toBe(
                ok ? "sent" : "retryable",
            );
            expect(cancel).toHaveBeenCalledTimes(1);
        },
    );

    it("ignores a synchronous response body cancellation failure", async () => {
        reserveThen(0);
        const cancel = jest.fn(() => {
            throw new Error("private");
        });
        fetchMock.mockResolvedValueOnce({ ok: true, body: { cancel } });
        await expect(sendDiagnosticAlert(event, scope)).resolves.toBe("sent");
        expect(cancel).toHaveBeenCalledTimes(1);
    });

    it("summarizes opted-in preload details without accepting server fields", async () => {
        reserveThen(0);
        fetchMock.mockResolvedValue({ ok: true });
        expect(
            await sendDiagnosticAlert(
                {
                    ...event,
                    kind: "preload_failure",
                    code: "PRELOAD_FAILED",
                    stage: "playback",
                    source: "ytmusic",
                    title: "Private",
                    trackId: "Abc123_-XYZ",
                    platform: "server",
                    preload: {
                        phase: "probe",
                        source: "vk",
                        reason: "http",
                        httpStatus: 429,
                        elapsedMs: 50,
                        correlation: "11111111-1111-4111-8111-111111111111",
                    },
                },
                scope,
            ),
        ).toBe("sent");
        const form = fetchMock.mock.calls[0][1].body as FormData;
        expect(form.get("caption")).toContain("vk · playback · probe · 50 мс");
        expect(form.get("caption")).toContain("HTTP 429");
        for (const text of [
            form.get("caption"),
            await (form.get("document") as File).text(),
        ])
            expect(text).not.toMatch(/Private|Abc123|ytmusic|server/);
    });

    it("sends the canonical document to the fixed Telegram endpoint", async () => {
        reserveThen(0);
        fetchMock.mockResolvedValue({ ok: true });
        const details = {
            trackId: "Abc123_-XYZ",
            title: "Путь",
            artist: "Группа",
            source: "ytmusic",
            httpStatus: 503,
            reason: "no_playable_match",
            elapsedMs: 720,
            correlation: "1234567890abcdef",
            platform: "server",
            os: "linux",
        };

        const outcome = await sendDiagnosticAlert(
            {
                ...event,
                ...details,
                stage: "terminal",
                appVersion: "1.2.3.4+45",
            },
            scope,
        );

        expect(outcome).toBe("sent");
        expect(mockRedis.sendCommand).toHaveBeenCalledTimes(2);

        const reserveCall = mockRedis.sendCommand.mock.calls[0][0] as string[];
        expect(reserveCall[0]).toBe("EVAL");
        expect(reserveCall[2]).toBe("3");
        expect(reserveCall[3]).toMatch(
            /^diag:\{alert\}:dedupe:[a-f0-9]{64}:[a-f0-9]{64}$/,
        );
        expect(reserveCall[4]).toMatch(/^diag:\{alert\}:rate:[a-f0-9]{64}$/);
        expect(reserveCall[5]).toBe("diag:{alert}:rate:global");
        // All keys share the {alert} hash tag: single-slot on clustered
        // Redis, plain literal names on standalone.
        for (const key of reserveCall.slice(3, 6)) {
            expect(key).toContain("{alert}");
        }
        expect(reserveCall.join(" ")).not.toMatch(
            /user-private|session-private/,
        );

        const attemptId = reserveCall[6];
        expect(attemptId).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        );

        const confirmCall = mockRedis.sendCommand.mock.calls[1][0] as string[];
        expect(confirmCall[2]).toBe("1");
        expect(confirmCall[3]).toBe(reserveCall[3]);
        expect(confirmCall[4]).toBe(attemptId);
        expect(confirmCall[1]).toContain("GET', KEYS[1]) == ARGV[1]");
        expect(confirmCall[1]).toContain("'confirmed'");

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as [
            string,
            RequestInit & { redirect: string },
        ];
        expect(url).toBe(
            `https://api.telegram.org/bot${VALID_TOKEN}/sendDocument`,
        );
        expect(init.method).toBe("POST");
        expect(init.redirect).toBe("error");
        expect(init.signal).toBeInstanceOf(AbortSignal);

        const form = init.body as FormData;
        expect(form.get("chat_id")).toBe(VALID_CHAT_ID);
        const caption = form.get("caption") as string;
        for (const part of [
            "Группа — Путь",
            details.trackId,
            "ytmusic",
            "terminal",
            "HTTP 503",
            "нет подходящей записи",
            event.code,
        ])
            expect(caption).toContain(part);
        expect(caption.length).toBeLessThanOrEqual(1024);
        expect(caption).not.toMatch(/private|secret/);
        expect(form.has("parse_mode")).toBe(false);
        const file = form.get("document") as File;
        expect(file.name).toBe("diagnostic.json");
        const body = JSON.parse(await file.text()) as DiagnosticAlert;
        expect(body).toEqual({
            ...details,
            kind: event.kind,
            code: event.code,
            occurredAt: event.occurredAt,
            stage: "terminal",
            appVersion: "1.2.3.4+45",
        });
        expect(JSON.stringify(body)).not.toMatch(/private|secret/);
    });

    it("compare-and-sets confirm and release on the per-attempt id", async () => {
        reserveThen(0);
        fetchMock.mockResolvedValue({ ok: false });
        await expect(sendDiagnosticAlert(event, scope)).resolves.toBe(
            "retryable",
        );
        const releaseCall = mockRedis.sendCommand.mock.calls[1][0] as string[];
        const releaseScript = releaseCall[1];
        // The pending mark is deleted only when it still carries THIS
        // attempt's id, so a stale release cannot drop another attempt.
        expect(releaseScript).toContain("GET', KEYS[1]) == ARGV[1]");
        expect(releaseScript).toContain("DEL");
        const reserveCall = mockRedis.sendCommand.mock.calls[0][0] as string[];
        expect(releaseCall[3]).toBe(reserveCall[3]);
        expect(releaseCall[4]).toBe(reserveCall[6]);
        const reserveScript = reserveCall[1];
        expect(reserveScript).toContain("SET', KEYS[1], ARGV[1]");
        // A confirmed mark is the only duplicate signal.
        expect(reserveScript).toContain("'confirmed'");
    });

    it.each([
        [1, "duplicate"],
        [2, "rate_limited"],
        [3, "retryable"],
    ] as const)(
        "maps reserve result %i to %s without any transport call",
        async (result, outcome) => {
            mockRedis.sendCommand.mockResolvedValueOnce(result);
            await expect(sendDiagnosticAlert(event, scope)).resolves.toBe(
                outcome,
            );
            expect(mockRedis.sendCommand).toHaveBeenCalledTimes(1);
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );

    it("maps an unexpected reserve result to retryable without transport", async () => {
        mockRedis.sendCommand.mockResolvedValueOnce("bogus");
        await expect(sendDiagnosticAlert(event, scope)).resolves.toBe(
            "retryable",
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("fails closed when Redis is not ready", async () => {
        mockRedis.isReady = false;
        await expect(sendDiagnosticAlert(event, scope)).resolves.toBe(
            "retryable",
        );
        expect(mockRedis.sendCommand).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("fails closed when the store command rejects", async () => {
        mockRedis.sendCommand.mockRejectedValueOnce(new Error("private"));
        await expect(sendDiagnosticAlert(event, scope)).resolves.toBe(
            "retryable",
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("fails closed when the store command exceeds the timeout", async () => {
        jest.useFakeTimers();
        mockRedis.sendCommand.mockImplementationOnce(
            (_args: unknown[], _opts?: unknown) => new Promise(() => {}),
        );
        try {
            const pending = sendDiagnosticAlert(event, scope);
            for (
                let i = 0;
                i < 10 && !mockRedis.sendCommand.mock.calls.length;
                i++
            ) {
                await Promise.resolve();
            }
            expect(mockRedis.sendCommand).toHaveBeenCalledTimes(1);
            const options = mockRedis.sendCommand.mock.calls[0][1] as {
                abortSignal: AbortSignal;
            };
            const result = expect(pending).resolves.toBe("retryable");
            await jest.advanceTimersByTimeAsync(250);
            await result;
            expect(options.abortSignal.aborted).toBe(true);
            expect(fetchMock).not.toHaveBeenCalled();
        } finally {
            jest.useRealTimers();
        }
    });

    it("releases the pending mark only on a definitive non-ok response", async () => {
        reserveThen(0);
        fetchMock.mockResolvedValueOnce({ ok: false });
        await expect(sendDiagnosticAlert(event, scope)).resolves.toBe(
            "retryable",
        );
        expect(mockRedis.sendCommand).toHaveBeenCalledTimes(2);
        const releaseCall = mockRedis.sendCommand.mock.calls[1][0] as string[];
        expect(releaseCall[2]).toBe("1");
    });

    it("passes a three-second timeout signal to fetch and retains pending on timeout", async () => {
        jest.useFakeTimers();
        const controller = new AbortController();
        const timeout = jest
            .spyOn(AbortSignal, "timeout")
            .mockImplementation((ms) => {
                setTimeout(() => controller.abort(), ms);
                return controller.signal;
            });
        mockRedis.sendCommand.mockResolvedValueOnce(0);
        fetchMock.mockImplementationOnce(
            (_url: string, init: RequestInit) =>
                new Promise((_resolve, reject) => {
                    init.signal!.addEventListener("abort", () =>
                        reject(new Error("timeout")),
                    );
                }),
        );
        try {
            const pending = sendDiagnosticAlert(event, scope);
            for (let i = 0; i < 10 && !fetchMock.mock.calls.length; i++) {
                await Promise.resolve();
            }
            expect(fetchMock).toHaveBeenCalledTimes(1);
            const result = expect(pending).resolves.toBe("retryable");
            await jest.advanceTimersByTimeAsync(3000);
            await result;
            expect(timeout).toHaveBeenCalledWith(3000);
            expect(mockRedis.sendCommand).toHaveBeenCalledTimes(1);
        } finally {
            timeout.mockRestore();
            jest.useRealTimers();
        }
    });

    it("keeps the bounded pending mark when fetch rejects (uncertain outcome)", async () => {
        mockRedis.sendCommand.mockResolvedValueOnce(0); // reserve
        fetchMock.mockRejectedValueOnce(new Error("private"));
        await expect(sendDiagnosticAlert(event, scope)).resolves.toBe(
            "retryable",
        );
        // No reconciliation may run: the send may still land.
        expect(mockRedis.sendCommand).toHaveBeenCalledTimes(1);
    });

    it("stays disabled without touching store or transport when not configured", async () => {
        mockDiagnosticAlerts.enabled = false;
        await expect(sendDiagnosticAlert(event, scope)).resolves.toBe(
            "disabled",
        );
        mockDiagnosticAlerts.enabled = true;
        mockDiagnosticAlerts.botToken = "not-a-token";
        await expect(sendDiagnosticAlert(event, scope)).resolves.toBe(
            "disabled",
        );
        expect(mockRedis.sendCommand).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("still reports sent when confirm reconciliation fails after delivery", async () => {
        // reserve allows, confirm reconciliation fails, transport succeeded.
        mockRedis.sendCommand
            .mockResolvedValueOnce(0)
            .mockRejectedValueOnce(new Error("private"));
        fetchMock.mockResolvedValue({ ok: true });
        await expect(sendDiagnosticAlert(event, scope)).resolves.toBe("sent");
    });
});
