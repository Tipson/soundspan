import {
    expect,
    type Locator,
    type Page,
    type Request,
} from "@playwright/test";
import type {
    CensorshipListItem,
    CensorshipPreviewSide,
    CensorshipRun,
    CensorshipTrack,
} from "../../../lib/api/censorship";
import type { SystemFeatures } from "../../../lib/api/settings";
import { CORE_ORIGIN } from "../../../playwright.core.config";
import { login, test } from "./fixture";

// Core browser coverage with intercepted HTTP, not backend/sidecar acceptance.
const ROOT = "/api/admin/censorship";
const LIST = `${ROOT}/tracks`;
const TRACK_ID = "core-speech-target";
const REFERENCE_ID = "core-speech-reference";
const TITLE = "Синтетическая запись с длинным названием для проверки отчёта";
const REFERENCE_TITLE = "Синтетическая эталонная запись";
const RUN_ID = "core-censorship-run";
const EVENT_ID = "core-censorship-event";
const DETAIL = `${LIST}/${TRACK_ID}`;
const PREVIEW = `${ROOT}/runs/${RUN_ID}/events/${EVENT_ID}/preview`;
const FEATURES = "/api/system/features";
const at = (path: string) => (url: URL) =>
    url.origin === CORE_ORIGIN && url.pathname === path;

// Flite's synthetic speech “Test.”, encoded as MP3 with LAME. No music, no
// external assets, and no encoder dependency when the test runs. Both HTTP
// fixtures use these bytes: this test checks transport and UI, not acoustics.
const SPEECH_MP3 = Buffer.from(
    [
        "//MYxAAFIDIwADGGAAhyYWTJwAQW4uIAQD5AQOkNv//5dQUH//MYxAIFeDJY8DCEAOfGwgSEN4Sx",
        "LD11ft3bv27P/yvUC7h///MYxAMFODZIAEpGBLhMg6j7DFolIx2eyX//+7k12wPXEFuA//MYxAUF",
        "eDpIAEpGCFlr2umNQOwcAEtds//r7+cWASku32v2//MYxAYGKAKCWAiGAJ1Unk5yr3KXqs2rp/qa",
        "27p1aUURSMMq//MYxAQFsDZIAGJECNE7D3vtkcVUVJDziFPV7f6v/6ECh+JB//MYxAQF6FJEAGJG",
        "BCPHZ6NlEHwfaPRwkGHNq/7v6f9KPLCw//MYxAMFAEJMAUkAAK9JiTKdKD9pyzrSVen////r6qI8",
        "30J+//MYxAYGcJaYAYIoAAgmP/w+gZ+QDD/oPif+XBA5/7ReLMRo//MYxAMFIAK4AcAQAASnQGJR",
        "YO5H/a3MM/6/thEoyqEIcGLD//MYxAUFcFbAAAiGALoEEIHCIjgbiwfEEm0n/9g6XTwPpie8//MY",
        "xAYGQGbMAAGSDFROg7HSEjl2AkRNKW30yEPCU+h4iAvy//MYxAQFmF7UyABSAGvqv9IndCE3Xb1B",
        "yHO7y8nMqbUpxq9S//MYxAQEuG7YAAHEFBoMYVZ4UfDytNFl88Cr1CjUE3H9CdhC//MYxAgE+NrU",
        "AAHEGEGlBnZs3f/14XjU0+5bFdsi0HVUJKtF//MYxAsEkF7QAUoQAM8tRb/eWqqVwWgj7wwNm4K/",
        "j6gWpEJm//MYxA8ISFrEAYlIAOzISFipgXMeDcqcpRhr+Kv1dCrCnRya//MYxAQEuA6wAcIAAAsR",
        "ce23/+hxf//6iho31xsxwY5GWMry//MYxAgFEB6kAAiCANXLD2//6Vf/qfDpGtUMuJ0HFQctC02e",
        "//MYxAoEuBaoyDDAAL/r+3S7//6qEhoABBIgDRUFQVkf/w7+//MYxA4FIAKtuUEAACVzOp4iURoD",
        "bZSPw/M0dIFyxvZm0FGS//MYxBAImGpUAYwQAOziHGcoaevzZmj//kDRxHd4YVXkFaLj//MYxAQG",
        "AaKoAYEQAEPbOpdVdv21/2/+3//ST6m/tv+JEoIx//MYxAMEiCZ0AcYAAGspPAdL+qeEo0WDvHIK",
        "zCpNcPqM42g+//MYxAcFGLJcAEhEdDOmZLNTwcBChMPXYPNVAYLiIo0bDMnt//MYxAkFCDZQAEpC",
        "CEXqYAzburJRYkNMqqLAIQCBoCkgVBXl//MYxAsD+BY4ADCGAHlXeCsjTEFNRTMuMTAwVVVVVVVV",
        "VVVV//MYxBIAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV",
    ].join(""),
    "base64",
);

const resultRun: CensorshipRun = {
    id: RUN_ID,
    state: "COMPLETED",
    machineDecision: "INSUFFICIENT",
    priority: 31,
    pCensored: null,
    calibrationId: null,
    coverage: { checkedWindows: 1, candidateWindows: 3 },
    reasonCodes: [],
};

function makeReport(): CensorshipTrack {
    return {
        target: {
            source: "library",
            trackId: TRACK_ID,
            title: TITLE,
            artist: "Синтетическая речь",
            album: "Контрольные записи",
            durationMs: 30_000,
        },
        latestRun: resultRun,
        resultRun,
        stale: false,
        staleReasons: [],
        reviewRevision: 7,
        trackVerdict: null,
        events: [
            {
                id: EVENT_ID,
                kind: "MUTE_MIX",
                isControl: false,
                startMs: 10_400,
                endMs: 10_900,
                uncertaintyMs: 100,
                referenceId: "core-reference-record",
                referenceStartMs: 13_400,
                referenceEndMs: 13_900,
                eventScore: 31,
                evidence: [],
                counterEvidence: [],
                reviewLabel: null,
            },
        ],
        references: [
            {
                id: "core-reference-record",
                kind: "AUDIO_LIBRARY",
                sourceId: REFERENCE_ID,
            },
        ],
    };
}

function expectAuthenticated(request: Request, method: "GET" | "POST") {
    expect(request.method()).toBe(method);
    expect(request.headers().authorization).toBe(
        "Bearer core-regression-token",
    );
}

function expectCommand(request: Request, body: object) {
    expectAuthenticated(request, "POST");
    expect(request.headers()["idempotency-key"]).toMatch(/^[a-f0-9-]{36}$/i);
    expect(request.postDataJSON()).toEqual(body);
}

async function loginWithFlag(page: Page, enabled: boolean, admin = false) {
    await page.route(at(FEATURES), async (route) => {
        expectAuthenticated(route.request(), "GET");
        await route.fulfill({
            json: {
                censorshipDetection: enabled,
                musicCNN: false,
                vibeEmbeddings: false,
                audioAnalysis: true,
                discovery: false,
                autoPlaylists: false,
                federation: false,
                vibe: {
                    provider: {
                        configured: false,
                        reachable: null,
                        checkedAt: null,
                        fresh: false,
                    },
                    activeSpace: null,
                    migration: null,
                },
            } satisfies SystemFeatures,
        });
    });
    if (admin) {
        await page.route(at("/api/system-settings"), async (route) => {
            expectAuthenticated(route.request(), "GET");
            await route.fulfill({
                json: {
                    libraryDeletionEnabled: false,
                    playbackSourceOrder: "library,peers,ytmusic",
                },
            });
        });
        await page.route(
            at("/api/music-sources/connections"),
            async (route) => {
                expectAuthenticated(route.request(), "GET");
                await route.fulfill({
                    json: { connections: [], health: null },
                });
            },
        );
    }
    const [features] = await Promise.all([
        page.waitForResponse((response) =>
            at(FEATURES)(new URL(response.url())),
        ),
        login(page),
    ]);
    expect(features.ok()).toBe(true);
}

async function modelCensorshipApi(page: Page) {
    const report = makeReport();
    const sides: CensorshipPreviewSide[] = [];
    await page.route(at(LIST), async (route) => {
        expectAuthenticated(route.request(), "GET");
        const row: CensorshipListItem = {
            trackId: TRACK_ID,
            title: TITLE,
            artist: report.target.artist,
            album: report.target.album,
            jobState: report.latestRun?.state ?? null,
            machineDecision: resultRun.machineDecision,
            priority: resultRun.priority,
            pCensored: null,
            calibrationId: null,
            checkedWindows: 1,
            candidateWindows: 3,
            firstEventMs: report.events[0].startMs,
            reviewState: report.events[0].reviewLabel
                ? "REVIEWED"
                : "UNREVIEWED",
            trackVerdict: report.trackVerdict,
            stale: false,
        };
        await route.fulfill({ json: { items: [row], nextCursor: null } });
    });
    await page.route(at(DETAIL), async (route) => {
        expectAuthenticated(route.request(), "GET");
        await route.fulfill({ json: report });
    });
    await page.route(at(PREVIEW), async (route) => {
        const request = route.request();
        expectAuthenticated(request, "GET");
        expect(request.resourceType()).toBe("fetch");
        expect(request.headers().accept).toBe("audio/mpeg");
        const side = new URL(request.url()).searchParams.get("side");
        if (side !== "target" && side !== "reference") {
            throw new Error("Missing or invalid diagnostic clip side");
        }
        sides.push(side);
        await route.fulfill({
            contentType: "audio/mpeg",
            headers: { "Cache-Control": "private, no-store" },
            body: SPEECH_MP3,
        });
    });
    await page.route(at(`${DETAIL}/reviews`), async (route) => {
        expectCommand(route.request(), {
            scope: "EVENT",
            eventId: EVENT_ID,
            runId: RUN_ID,
            expectedReviewRevision: 7,
            label: "MUTED",
        });
        report.reviewRevision = 8;
        report.events[0].reviewLabel = "MUTED";
        await route.fulfill({
            status: 201,
            json: { reviewId: "core-review", reviewRevision: 8 },
        });
    });
    await page.route(at("/api/search"), async (route) => {
        const request = route.request();
        expectAuthenticated(request, "GET");
        const params = new URL(request.url()).searchParams;
        expect(Object.fromEntries(params)).toMatchObject({
            q: "эталон",
            source: "local",
            type: "tracks",
        });
        await route.fulfill({
            json: {
                tracks: [
                    {
                        id: REFERENCE_ID,
                        source: "local",
                        title: REFERENCE_TITLE,
                    },
                ],
            },
        });
    });
    await page.route(at(`${DETAIL}/compare`), async (route) => {
        expectCommand(route.request(), {
            baseRunId: RUN_ID,
            reference: { kind: "library", trackId: REFERENCE_ID },
        });
        const runId = "core-censorship-compare";
        report.latestRun = {
            ...resultRun,
            id: runId,
            state: "QUEUED",
            machineDecision: null,
        };
        await route.fulfill({ status: 202, json: { runId } });
    });
    return sides;
}

async function loadedClip(audio: Locator, label: string) {
    await expect(audio).toHaveAttribute("aria-label", `Прослушать: ${label}`);
    await expect(audio).toHaveAttribute("src", /^blob:/);
    // Metadata can load; never activate the native player controls.
    await expect
        .poll(() => audio.evaluate((el: HTMLAudioElement) => el.readyState))
        .toBeGreaterThanOrEqual(1);
    await expect(audio).toHaveJSProperty("paused", true);
    await expect(audio).toHaveJSProperty("currentTime", 0);
    await expect(audio).toHaveJSProperty("autoplay", false);
    return audio.evaluate((el: HTMLAudioElement) => el.src);
}

async function canReadBlob(page: Page, url: string) {
    return page.evaluate(async (source) => {
        try {
            return (await fetch(source)).ok;
        } catch {
            return false;
        }
    }, url);
}

test.use({ viewport: { width: 320, height: 720 } });

test("an administrator cannot open censorship when the feature flag is off", async ({
    page,
    app,
}) => {
    app.role = "admin";
    await loginWithFlag(page, false, true);
    await page.goto("/admin#censorship");
    await page.getByRole("link", { name: /^Медиатека/ }).press("Enter");
    await expect(
        page.getByRole("navigation", { name: "Подразделы администрирования" }),
    ).toBeVisible();
    await expect(
        page.getByRole("link", { name: "Проверка цензуры" }),
    ).toHaveCount(0);
    await expect(
        page.getByRole("heading", { name: "Проверка цензуры" }),
    ).toHaveCount(0);
    expect(app.requests.filter(({ path }) => path.startsWith(ROOT))).toEqual(
        [],
    );
});

test("a listener is redirected from censorship even when the flag is on", async ({
    page,
    app,
}) => {
    await loginWithFlag(page, true);
    await page.goto("/admin#censorship");
    await expect(page).toHaveURL(/\/settings$/);
    await expect(
        page.getByRole("navigation", { name: "Разделы настроек" }),
    ).toBeVisible();
    expect(
        app.requests.filter(
            ({ path }) =>
                path === "/api/system-settings" || path.startsWith(ROOT),
        ),
    ).toEqual([]);
});

test("admin reviews a narrow report, switches protected clips without Play and compares a local reference", async ({
    page,
    app,
}) => {
    app.role = "admin";
    const sides = await modelCensorshipApi(page);
    await loginWithFlag(page, true, true);
    await page.goto("/admin");
    await page.getByRole("link", { name: /^Медиатека/ }).press("Enter");
    await page
        .getByRole("link", { name: "Проверка цензуры", exact: true })
        .press("Enter");
    await expect(page).toHaveURL(/\/admin#censorship$/);
    const results = page.getByRole("list", { name: "Результаты проверки" });
    await expect(results.getByText("Приоритет проверки: 31")).toBeVisible();
    await expect(results.getByTitle("Оценка ещё не откалибрована")).toHaveText(
        "—",
    );
    const opener = results.getByRole("button", { name: TITLE, exact: true });
    const report = page.getByRole("region", { name: "Карточка проверки" });
    const heading = report.getByRole("heading", { name: TITLE, exact: true });
    await opener.press("Enter");
    await expect(heading).toBeFocused();
    await expect(
        report.getByText(/A · Исходник: 0:10\.400–0:10\.900/),
    ).toBeVisible();
    await expect(
        report.getByText(/B · Эталон: 0:13\.400–0:13\.900/),
    ).toBeVisible();
    expect(sides).toEqual([]);

    const audio = report.locator("audio");
    await expect(audio).toHaveCount(0);
    const clipButton = (label: string) =>
        report.getByRole("button", { name: label, exact: true });
    await clipButton("A · Исходник").press("Enter");
    const a = await loadedClip(audio, "A · Исходник");
    expect(await canReadBlob(page, a)).toBe(true);
    await clipButton("B · Эталон").press("Enter");
    const b = await loadedClip(audio, "B · Эталон");
    expect(b).not.toBe(a);
    await expect(audio).toHaveCount(1);
    expect(sides).toEqual(["target", "reference"]);
    await expect.poll(() => canReadBlob(page, a)).toBe(false);
    expect(await canReadBlob(page, b)).toBe(true);
    const layout = await report.evaluate((el) => {
        const viewport = document.documentElement.clientWidth;
        const { left, right } = el.getBoundingClientRect();
        return {
            viewport,
            fits:
                left >= 0 &&
                right <= viewport &&
                el.scrollWidth <= el.clientWidth,
        };
    });
    expect(layout).toEqual({ viewport: 320, fits: true });

    await page.keyboard.press("Escape");
    await expect(report).toHaveCount(0);
    await expect(opener).toBeFocused();
    await expect.poll(() => canReadBlob(page, b)).toBe(false);
    expect(app.requests.filter(({ path }) => path.endsWith("/stream"))).toEqual(
        [],
    );

    await opener.press("Enter");
    const review = report.getByRole("form", { name: "Разметка участка" });
    await review.getByRole("combobox").selectOption("MUTED");
    await review
        .getByRole("button", { name: "Сохранить разметку участка" })
        .press("Enter");
    await expect(report.getByText("Ручная метка: Приглушено")).toBeVisible();
    await expect(
        report.getByText("Машинный итог: Недостаточно данных"),
    ).toBeVisible();

    await report
        .getByRole("button", { name: "Выбрать локальный эталон" })
        .press("Enter");
    const search = report.getByRole("textbox", {
        name: "Поиск эталона в медиатеке",
    });
    await search.fill("эталон");
    await search.press("Enter");
    await report
        .getByRole("button", { name: REFERENCE_TITLE, exact: true })
        .press("Enter");
    await expect(
        report.getByText("Повторное сравнение поставлено в очередь."),
    ).toBeVisible();
    await expect(
        report.getByText("Задание: В очереди", { exact: true }),
    ).toBeVisible();
});
