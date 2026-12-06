import { expect, type Page } from "@playwright/test";
import { CORE_ORIGIN } from "../../../playwright.core.config";
import {
    createSyntheticWav,
    fulfillAudioRange,
} from "../fixtures/syntheticAudio";
import { expectPlaying, login, readAudio, test, TRACKS } from "./fixture";

const VERSION_ID = "7ced2bb5-2299-43f9-b036-587cd5b50f27";
const TARGET_PATH = `/api/track-audio/library/${TRACKS[0].id}`;
const VERSION_PATH = `/api/track-audio/versions/${VERSION_ID}/stream`;
const CANDIDATE_URL = "https://www.youtube.com/watch?v=a1B2c3D4efG";
const SEFON_URL = "https://sefon.pro/mp3/125-test-recording/";
const SEFON_VERSION = "19b2ace6-d28a-4d70-9cb5-44fce755a86e";
const SEFON_STREAM = `/api/track-audio/versions/${SEFON_VERSION}/stream`;
const CANDIDATE_TITLE =
    "Длинное название концертной записи на русском языке с уточнением исходной версии";
const at = (path: string) => (url: URL) =>
    url.origin === CORE_ORIGIN && url.pathname === path;

async function disableDownloads(page: Page) {
    await page.route(at("/api/downloads"), (route) =>
        route.fulfill({ json: [] }),
    );
    await page.route(at("/api/downloads/availability"), (route) =>
        route.fulfill({
            json: {
                enabled: false,
                lidarr: false,
                soulseek: false,
                tidal: false,
                youtube: false,
            },
        }),
    );
}

async function modelCandidateSearch(page: Page, title = TRACKS[0].title) {
    let requests = 0;
    await page.route(at(`${TARGET_PATH}/candidates`), async (route) => {
        requests += 1;
        const request = route.request();
        expect(request.method()).toBe("GET");
        expect(request.headers().authorization).toBe(
            "Bearer core-regression-token",
        );
        expect(Object.fromEntries(new URL(request.url()).searchParams)).toEqual(
            {
                title,
                artist: TRACKS[0].artist.name,
                duration: String(TRACKS[0].duration),
            },
        );
        await route.fulfill({
            json: {
                candidates: [
                    {
                        source: "youtube",
                        trackId: "a1B2c3D4efG",
                        title: CANDIDATE_TITLE,
                        artist: TRACKS[0].artist.name,
                        duration: TRACKS[0].duration,
                        hint: "uncensored_title",
                        uploadDate: "2023-11-26",
                    },
                ],
                unavailable: ["vk"],
            },
        });
    });
    return () => requests;
}

test("published track audio plays by default and an ordinary account cannot manage it", async ({
    page,
    app,
}) => {
    await page.route(at(TARGET_PATH), async (route) => {
        expect(route.request().method()).toBe("GET");
        await route.fulfill({ json: { publishedId: VERSION_ID } });
    });
    const audio = createSyntheticWav(45);
    await page.route(at(VERSION_PATH), (route) =>
        fulfillAudioRange(route, audio),
    );
    await login(page);
    await page
        .locator('[data-home-made-card="core-mix-a"]')
        .getByRole("button")
        .click();
    await expectPlaying(page, VERSION_PATH);
    await page
        .getByRole("button", { name: "Открыть плеер", exact: true })
        .click();
    await page
        .getByRole("button", { name: "Действия с треком", exact: true })
        .last()
        .click();
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(
        page.getByRole("menuitem", { name: "Полная версия трека" }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page
        .getByRole("button", { name: "Следующий трек", exact: true })
        .last()
        .click();
    await expectPlaying(page, TRACKS[1].id);
    expect(app.requests).not.toContainEqual({
        method: "GET",
        path: `/api/library/tracks/${TRACKS[0].id}/stream`,
        search: "",
    });
});

test("a full version withdrawn during startup falls back to the original recording", async ({
    page,
}) => {
    let lookups = 0;
    let versionReads = 0;
    await page.route(at(TARGET_PATH), async (route) => {
        lookups += 1;
        await route.fulfill({
            json: { publishedId: versionReads === 0 ? VERSION_ID : null },
        });
    });
    await page.route(at(VERSION_PATH), async (route) => {
        versionReads += 1;
        await route.fulfill({
            status: 404,
            json: { error: "Audio version not found" },
        });
    });
    await login(page);
    await page
        .locator('[data-home-made-card="core-mix-a"]')
        .getByRole("button")
        .click();
    await expectPlaying(page, `/api/library/tracks/${TRACKS[0].id}/stream`);
    expect(lookups).toBe(1);
    expect(versionReads).toBe(1);
});

test("pausing while a full version loads also pauses the fallback recording", async ({
    page,
}) => {
    let withdraw!: () => void;
    const withdrawal = new Promise<void>((resolve) => {
        withdraw = resolve;
    });
    await page.route(at(TARGET_PATH), (route) =>
        route.fulfill({ json: { publishedId: VERSION_ID } }),
    );
    await page.route(at(VERSION_PATH), async (route) => {
        await withdrawal;
        await route.fulfill({ status: 404 });
    });
    const original = `/api/library/tracks/${TRACKS[0].id}/stream`;
    try {
        await login(page);
        const versionRequested = page.waitForRequest(
            CORE_ORIGIN + VERSION_PATH,
        );
        await page
            .locator('[data-home-made-card="core-mix-a"]')
            .getByRole("button")
            .click();
        await versionRequested;
        await page
            .getByRole("button", { name: "Открыть плеер", exact: true })
            .click();
        await page
            .getByRole("button", { name: "Пауза", exact: true })
            .last()
            .click();
        withdraw();
        await expect
            .poll(async () => {
                const audio = await readAudio(page, original);
                return Boolean(audio && audio.readyState >= 2 && audio.paused);
            })
            .toBe(true);
        await page
            .getByRole("button", { name: "Воспроизвести", exact: true })
            .last()
            .click();
        await expectPlaying(page, original);
    } finally {
        withdraw();
    }
});

test("an administrator can stage and publish audio from the track menu", async ({
    page,
    app,
}) => {
    await page.setViewportSize({ width: 320, height: 568 });
    app.role = "admin";
    const upload = Buffer.from("core-fixture-track-audio");
    const originalTitle = "Опиум Для Никого";
    let writes = 0;
    let sefonSearches = 0;
    await disableDownloads(page);
    const candidateRequests = await modelCandidateSearch(page, originalTitle);
    await page.route(at(`${TARGET_PATH}/candidates/sefon`), async (route) => {
        sefonSearches += 1;
        const request = route.request();
        expect(request.method()).toBe("GET");
        expect(request.headers().authorization).toBe(
            "Bearer core-regression-token",
        );
        expect(Object.fromEntries(new URL(request.url()).searchParams)).toEqual(
            {
                title: TRACKS[0].title,
                artist: TRACKS[0].artist.name,
                duration: String(TRACKS[0].duration),
            },
        );
        await route.fulfill({
            json: {
                candidates: [
                    {
                        url: SEFON_URL,
                        title: "Тестовая запись Sefon",
                        artist: TRACKS[0].artist.name,
                        duration: TRACKS[0].duration,
                    },
                ],
            },
        });
    });
    await page.context().route(CANDIDATE_URL, (route) =>
        route.fulfill({
            contentType: "text/html",
            body: "<title>Источник для проверки</title>",
        }),
    );
    await page.route(at(`${TARGET_PATH}/manage`), async (route) => {
        expect(route.request().method()).toBe("GET");
        expect(route.request().headers().authorization).toBe(
            "Bearer core-regression-token",
        );
        await route.fulfill({ json: { draftId: null, publishedId: null } });
    });
    await page.route(at(`${TARGET_PATH}/draft`), async (route) => {
        writes += 1;
        expect(route.request().method()).toBe("PUT");
        expect(route.request().headers()["content-type"]).toBe("audio/mpeg");
        expect(route.request().postDataBuffer()).toEqual(upload);
        await route.fulfill({
            status: 201,
            json: { draftId: VERSION_ID, publishedId: null },
        });
    });
    await page.route(at(`${TARGET_PATH}/draft/sefon`), async (route) => {
        writes += 1;
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toEqual({
            url: SEFON_URL,
            duration: TRACKS[0].duration,
            expectedDraftId: VERSION_ID,
        });
        await route.fulfill({
            status: 201,
            json: { draftId: SEFON_VERSION, publishedId: null },
        });
    });
    const sefonAudio = createSyntheticWav(45);
    await page.route(at(SEFON_STREAM), (route) =>
        fulfillAudioRange(route, sefonAudio),
    );
    await page.route(at(`${TARGET_PATH}/publish`), async (route) => {
        writes += 1;
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toEqual({
            versionId: SEFON_VERSION,
        });
        await route.fulfill({
            json: { draftId: null, publishedId: SEFON_VERSION },
        });
    });
    await login(page);
    await page
        .locator('[data-home-made-card="core-mix-a"]')
        .getByRole("button")
        .click();
    await expectPlaying(page, TRACKS[0].id);
    await page
        .getByRole("button", { name: "Открыть плеер", exact: true })
        .tap({ position: { x: 24, y: 32 } });
    await page
        .getByRole("button", { name: "Действия с треком", exact: true })
        .last()
        .click();
    await page
        .getByRole("menuitem", { name: "Полная версия трека", exact: true })
        .click();
    const dialog = page.getByRole("dialog", { name: "Полная версия трека" });
    await expect(
        dialog.getByText(TRACKS[0].title, { exact: true }),
    ).toBeVisible();
    await expect(dialog.getByText("Тестовая запись Sefon")).toBeVisible();
    expect(sefonSearches).toBe(1);
    await expect(dialog.locator('input[type="url"]')).toHaveCount(0);
    await page.evaluate((id) => {
        const elements =
            (window as Window & { __coreAudio?: HTMLAudioElement[] })
                .__coreAudio ?? [];
        const playing = elements.find(
            (element) => !element.paused && element.src.includes(id),
        );
        if (!playing)
            throw new Error(
                "Expected the selected catalog recording to be playing",
            );
        playing.currentTime = playing.duration - 0.1;
    }, TRACKS[0].id);
    await expectPlaying(page, TRACKS[1].id);
    await expect(
        dialog.getByText(TRACKS[0].title, { exact: true }),
    ).toBeVisible();
    expect(candidateRequests()).toBe(0);
    const titleForSearch = dialog.getByLabel("Название для поиска");
    await expect(titleForSearch).toHaveValue(TRACKS[0].title);
    await titleForSearch.fill(originalTitle);
    expect(candidateRequests()).toBe(0);
    await dialog.getByRole("button", { name: "Найти оригинал" }).click();
    await expect(
        dialog.getByText(CANDIDATE_TITLE, { exact: true }),
    ).toBeVisible();
    await expect(dialog.getByText("Сейчас недоступны: VK.")).toBeVisible();
    const candidate = dialog.getByRole("link", { name: /^Открыть в YouTube/ });
    await expect(candidate).toHaveAttribute("href", CANDIDATE_URL);
    expect(
        await dialog.evaluate(
            (element) => element.scrollWidth <= element.clientWidth + 1,
        ),
    ).toBe(true);
    const opened = page.waitForEvent("popup");
    await candidate.click();
    const provider = await opened;
    await expect(provider).toHaveURL(CANDIDATE_URL);
    await provider.close();
    expect(candidateRequests()).toBe(1);
    expect(writes).toBe(0);
    await expect(dialog.getByLabel("Прослушать черновик")).toHaveCount(0);
    await dialog.getByLabel("Аудиофайл MP3 до 16 МиБ").setInputFiles({
        name: "full-version.mp3",
        mimeType: "audio/mpeg",
        buffer: upload,
    });
    await dialog.getByRole("button", { name: "Загрузить черновик" }).click();
    await expect(dialog.getByLabel("Прослушать черновик")).toHaveAttribute(
        "src",
        VERSION_PATH,
    );
    await dialog
        .getByRole("button", {
            name: /^Заменить черновик: Тестовая запись Sefon/,
        })
        .click();
    const preview = dialog.getByLabel("Прослушать черновик");
    await expect(preview).toHaveAttribute("src", SEFON_STREAM);
    await expect(preview).toBeFocused();
    await preview.evaluate((element: HTMLAudioElement) => element.play());
    await expect
        .poll(() =>
            preview.evaluate(
                (element: HTMLAudioElement) => element.currentTime,
            ),
        )
        .toBeGreaterThan(0.1);
    expect(writes).toBe(2);
    await dialog.getByRole("button", { name: "Опубликовать для всех" }).click();
    await expect(dialog.getByLabel("Прослушать черновик")).toHaveCount(0);
    await expect(
        dialog.getByLabel("Прослушать опубликованную версию"),
    ).toHaveAttribute("src", SEFON_STREAM);
    expect(writes).toBe(3);
    await dialog
        .getByRole("button", { name: "Закрыть", exact: true })
        .press("Space");
    await expect(dialog).toHaveCount(0);
});

test.describe("desktop player", () => {
    test.use({
        viewport: { width: 1440, height: 900 },
        isMobile: false,
        hasTouch: false,
    });

    test("the audio dialog opens above the dock and accepts clicks", async ({
        page,
        app,
    }) => {
        app.role = "admin";
        await disableDownloads(page);
        const candidateRequests = await modelCandidateSearch(page);
        await page.route(at("/api/social/profile-picture/core-user"), (route) =>
            route.fulfill({ status: 404 }),
        );
        await page.route(
            at(`/api/library/tracks/${TRACKS[0].id}/audio-info`),
            (route) =>
                route.fulfill({
                    json: {
                        codec: "pcm_s16le",
                        bitrate: null,
                        sampleRate: 8000,
                        bitDepth: 16,
                        lossless: true,
                        channels: 1,
                    },
                }),
        );
        await page.route(at(`${TARGET_PATH}/manage`), (route) =>
            route.fulfill({ json: { draftId: null, publishedId: null } }),
        );
        let imports = 0;
        await page.route(at(`${TARGET_PATH}/draft/youtube`), async (route) => {
            imports += 1;
            expect(route.request().method()).toBe("POST");
            expect(route.request().postDataJSON()).toEqual({
                videoId: new URL(CANDIDATE_URL).searchParams.get("v"),
                duration: TRACKS[0].duration,
                expectedDraftId: null,
            });
            await route.fulfill({
                status: 201,
                json: { draftId: VERSION_ID, publishedId: null },
            });
        });
        await login(page);
        await page
            .locator('[data-home-made-card="core-mix-a"]')
            .getByRole("button")
            .click();
        await expectPlaying(page, TRACKS[0].id);

        const trigger = page
            .locator('[data-player-surface="desktop"]')
            .getByRole("button", { name: "Действия с треком", exact: true });
        const dialog = page.getByRole("dialog", {
            name: "Полная версия трека",
        });
        const open = async () => {
            await trigger.click();
            await page
                .getByRole("menuitem", {
                    name: "Полная версия трека",
                    exact: true,
                })
                .click();
            await expect(dialog).toBeVisible();
        };

        await open();
        expect(await dialog.locator("..").boundingBox()).toEqual({
            x: 0,
            y: 0,
            width: 1440,
            height: 900,
        });
        await expect(
            dialog.getByLabel("Аудиофайл MP3 до 16 МиБ"),
        ).toBeVisible();
        expect(candidateRequests()).toBe(0);
        const search = dialog.getByRole("button", { name: "Найти оригинал" });
        await search.press("Enter");
        const result = dialog.getByRole("link", { name: /^Открыть в YouTube/ });
        const save = dialog.getByRole("button", {
            name: "Сохранить как черновик",
        });
        await expect(result).toBeVisible();
        await expect(search).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(save).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(result).toBeFocused();
        expect(candidateRequests()).toBe(1);
        expect(imports).toBe(0);
        await page.keyboard.press("Shift+Tab");
        await expect(save).toBeFocused();
        await page.keyboard.press("Enter");
        const preview = dialog.getByLabel("Прослушать черновик");
        await expect(preview).toHaveAttribute("src", VERSION_PATH);
        await expect(preview).toBeFocused();
        await expect(
            dialog.getByLabel("Прослушать опубликованную версию"),
        ).toHaveCount(0);
        expect(imports).toBe(1);
        await dialog
            .getByRole("button", { name: "Закрыть", exact: true })
            .click();
        await expect(dialog).toHaveCount(0);

        await open();
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await expect(trigger).toBeFocused();
    });
});
