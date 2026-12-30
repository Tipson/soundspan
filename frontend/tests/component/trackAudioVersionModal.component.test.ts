import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React from "react";
import type { TrackAudioTarget } from "../../lib/audio/trackAudioVersions";
import type {
    TrackAudioCandidateQuery,
    TrackAudioCandidates,
    TrackAudioVersions,
} from "../../lib/api/media";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(() => GlobalRegistrator.unregister());

const first = "7ced2bb5-2299-43f9-b036-587cd5b50f27";
const second = "19b2ace6-d28a-4d70-9cb5-44fce755a86e";
const previous = "bac1c194-f116-4aeb-ad23-617b527a3211";
const uploads: File[] = [];
const publications: string[] = [];
const readsHistory = mock.fn(
    (_target: TrackAudioTarget, _signal: AbortSignal) =>
        Promise.resolve({
            versions: [{ id: previous, archivedAt: "2026-12-27T09:30:00Z" }],
        }),
);
const restoresHistory = mock.fn(
    (
        _target: TrackAudioTarget,
        id: string,
        _expectedPublishedId: string | null,
        _signal: AbortSignal,
    ): Promise<TrackAudioVersions> =>
        Promise.resolve({ draftId: first, publishedId: id }),
);
const searchSefon = mock.fn(
    (
        _target: TrackAudioTarget,
        _query: TrackAudioCandidateQuery,
        _signal: AbortSignal,
    ): Promise<{
        candidates: {
            url: string;
            title: string;
            artist: string;
            duration: number | null;
        }[];
    }> => Promise.resolve({ candidates: [] }),
);
const importSefon = mock.fn(
    (
        _target: TrackAudioTarget,
        _input: {
            url: string;
            duration: number;
            expectedDraftId: string | null;
        },
        _signal: AbortSignal,
    ): Promise<TrackAudioVersions> =>
        Promise.resolve({ draftId: second, publishedId: null }),
);
const searchCandidates = mock.fn(
    (
        _target: TrackAudioTarget,
        _query: TrackAudioCandidateQuery,
        _signal: AbortSignal,
    ): Promise<TrackAudioCandidates> =>
        Promise.resolve({ candidates: [], unavailable: [] }),
);
const importCandidate = mock.fn(
    (
        _target: TrackAudioTarget,
        _input: {
            videoId: string;
            duration: number;
            expectedDraftId: string | null;
        },
        _signal: AbortSignal,
    ): Promise<TrackAudioVersions> =>
        Promise.resolve({ draftId: second, publishedId: null }),
);
beforeEach(() => {
    searchSefon.mock.resetCalls();
    searchCandidates.mock.resetCalls();
    importCandidate.mock.resetCalls();
    importSefon.mock.resetCalls();
    readsHistory.mock.resetCalls();
    restoresHistory.mock.resetCalls();
});

mock.module("@/lib/api", {
    namedExports: {
        api: {
            getTrackAudioVersions: async () => ({
                draftId: first,
                publishedId: null,
            }),
            searchTrackAudioCandidates: searchCandidates,
            searchSefonTrackAudioCandidates: searchSefon,
            getTrackAudioHistory: readsHistory,
            restoreTrackAudioHistory: restoresHistory,
            importYouTubeTrackAudio: importCandidate,
            importSefonTrackAudio: importSefon,
            uploadTrackAudio: async (_target: TrackAudioTarget, file: File) => {
                uploads.push(file);
                return { draftId: second, publishedId: null };
            },
            publishTrackAudio: async (
                _target: TrackAudioTarget,
                id: string,
            ) => {
                publications.push(id);
                return { draftId: null, publishedId: id };
            },
        },
    },
});

test("detector editor compares the exact local draft without acquiring or publishing audio", async (t) => {
    searchCandidates.mock.mockImplementationOnce(async () => ({
        candidates: [
            {
                source: "youtube",
                trackId: "a1B2c3D4efG",
                title: "Сведения YouTube",
                artist: "Исполнитель",
                duration: 225,
                hint: "uncensored_title",
                uploadDate: null,
            },
        ],
        unavailable: [],
    }));
    searchSefon.mock.mockImplementationOnce(async () => ({
        candidates: [
            {
                url: "https://sefon.pro/mp3/133-other-version/",
                title: "Сведения Sefon",
                artist: "Исполнитель",
                duration: 225,
            },
        ],
    }));
    const { createRoot } = await import("react-dom/client");
    const { TrackAudioVersionModal } =
        await import("../../components/ui/TrackAudioVersionModal");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    t.after(async () => {
        await React.act(async () => root.unmount());
        container.remove();
    });
    const onCompareDraft = mock.fn(
        async (_id: string, _signal: AbortSignal) => {},
    );
    await React.act(async () =>
        root.render(
            React.createElement(TrackAudioVersionModal, {
                target: { source: "library", trackId: "track-1" },
                trackName: "Трек",
                trackArtist: "Исполнитель",
                trackDuration: 225,
                onClose: () => undefined,
                localDraftOnly: true,
                onCompareDraft,
            }),
        ),
    );
    const dialog = document.body.querySelector('[role="dialog"]')!;
    const buttonByText = (text: string) =>
        Array.from(dialog.querySelectorAll("button")).find(
            (button) => button.textContent?.trim() === text,
        );
    assert.ok(buttonByText("Загрузить черновик"));
    assert.ok(buttonByText("Опубликовать для всех"));
    assert.equal(searchSefon.mock.callCount(), 0);
    const metadataSearch = dialog.querySelector<HTMLButtonElement>(
        'section[aria-label="Поиск оригинала"] button',
    )!;
    await React.act(async () => metadataSearch.click());
    await React.act(async () =>
        buttonByText("Найти сведения на Sefon")!.click(),
    );
    assert.match(dialog.textContent ?? "", /Сведения YouTube/);
    assert.match(dialog.textContent ?? "", /Сведения Sefon/);
    assert.doesNotMatch(
        dialog.textContent ?? "",
        /Заменить черновик|Сохранить в черновик/,
    );
    assert.ok(
        Array.from(dialog.querySelectorAll("audio, iframe")).every((node) =>
            node.getAttribute("src")?.startsWith("/api/track-audio/versions/"),
        ),
    );
    const uploadInput =
        dialog.querySelector<HTMLInputElement>('input[type="file"]')!;
    const mp3 = new File(["fixture MP3"], "owned.mp3", { type: "audio/mpeg" });
    Object.defineProperty(uploadInput, "files", {
        configurable: true,
        value: [mp3],
    });
    await React.act(async () =>
        uploadInput.dispatchEvent(new Event("change", { bubbles: true })),
    );
    const publishBefore = publications.length;
    await React.act(async () => buttonByText("Загрузить черновик")!.click());
    await React.act(async () => buttonByText("Сравнить с черновиком")!.click());
    assert.deepEqual(
        onCompareDraft.mock.calls.map(({ arguments: args }) => args[0]),
        [second],
    );
    assert.equal(publications.length, publishBefore);
    assert.equal(importCandidate.mock.callCount(), 0);
    assert.equal(importSefon.mock.callCount(), 0);
    await React.act(async () => buttonByText("Опубликовать для всех")!.click());
    assert.deepEqual(publications.splice(publishBefore), [second]);
    uploads.pop();
});

test("the audio dialog escapes the clipped player surface", async (t) => {
    const { createRoot } = await import("react-dom/client");
    const { TrackAudioVersionModal } =
        await import("../../components/ui/TrackAudioVersionModal");
    const player = document.createElement("div");
    player.style.backdropFilter = "blur(16px)";
    player.style.overflow = "hidden";
    document.body.append(player);
    const root = createRoot(player);
    t.after(async () => {
        await React.act(async () => root.unmount());
        player.remove();
    });

    const onClose = mock.fn();
    await React.act(async () => {
        root.render(
            React.createElement(TrackAudioVersionModal, {
                target: { source: "library", trackId: "track-1" },
                trackName: "Трек",
                trackArtist: "Исполнитель",
                trackDuration: 225,
                onClose,
            }),
        );
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    assert.ok(dialog);
    assert.equal(player.contains(dialog), false);
    const close = dialog.querySelector<HTMLButtonElement>(
        'button[aria-label="Закрыть"]',
    );
    assert.ok(close);
    await React.act(async () => close.click());
    assert.equal(onClose.mock.callCount(), 1);
});

test("a newly picked MP3 must be staged or discarded before publishing an older draft", async (t) => {
    const { createRoot } = await import("react-dom/client");
    const { TrackAudioVersionModal } =
        await import("../../components/ui/TrackAudioVersionModal");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    t.after(async () => {
        await React.act(async () => root.unmount());
        container.remove();
    });

    await React.act(async () => {
        root.render(
            React.createElement(TrackAudioVersionModal, {
                target: { source: "library", trackId: "track-1" },
                trackName: "Трек",
                trackArtist: "Исполнитель",
                trackDuration: 225,
                onClose: () => undefined,
            }),
        );
    });

    const button = (label: string) => {
        const result = Array.from(document.querySelectorAll("button")).find(
            (element) => element.textContent === label,
        );
        assert.ok(result, label);
        return result;
    };
    const input =
        document.querySelector<HTMLInputElement>('input[type="file"]');
    assert.ok(input);
    const file = new File(["sample"], "full.mp3", { type: "audio/mpeg" });
    const choose = () =>
        React.act(async () => {
            Object.defineProperty(input, "files", {
                configurable: true,
                value: [file],
            });
            input.dispatchEvent(new Event("change", { bubbles: true }));
        });

    assert.equal(button("Опубликовать для всех").disabled, false);
    await choose();
    assert.equal(button("Опубликовать для всех").disabled, true);
    await React.act(async () => button("Сбросить выбор файла").click());
    assert.equal(button("Опубликовать для всех").disabled, false);
    await choose();
    await React.act(async () => button("Загрузить черновик").click());
    assert.deepEqual(uploads, [file]);
    assert.deepEqual(publications, []);
    assert.equal(button("Опубликовать для всех").disabled, false);
    const draft = document.querySelector('[aria-label="Прослушать черновик"]');
    assert.equal(
        draft?.getAttribute("src"),
        `/api/track-audio/versions/${second}/stream`,
    );
    await React.act(async () => button("Опубликовать для всех").click());
    assert.deepEqual(publications, [second]);
});

const searchTarget = { source: "library", trackId: "track-1" } as const;
const metadata = {
    trackName: "Песня & версия",
    trackArtist: "Исполнитель",
    trackDuration: 225,
};

test("the editor searches Sefon automatically and stages only the chosen recording", async (t) => {
    const url = "https://sefon.pro/mp3/12345-example-track/";
    searchSefon.mock.mockImplementationOnce(async () => ({
        candidates: [
            {
                url: "https://sefon.pro/mp3/133-other-version/",
                title: "Другая запись",
                artist: "Исполнитель",
                duration: 230,
            },
            {
                url,
                title: "Песня с Sefon",
                artist: "Исполнитель",
                duration: 227,
            },
        ],
    }));
    await mountCandidateSearch(t);
    const publishCount = publications.length;
    assert.equal(searchSefon.mock.callCount(), 1);
    assert.deepEqual(searchSefon.mock.calls[0].arguments.slice(0, 2), [
        searchTarget,
        {
            title: metadata.trackName,
            artist: metadata.trackArtist,
            duration: 225,
        },
    ]);
    const sefon = document.querySelector('section[aria-label="Sefon"]');
    assert.ok(sefon);
    assert.match(sefon.textContent ?? "", /Песня с Sefon/);
    assert.match(sefon.textContent ?? "", /Исполнитель · 3:47/);
    assert.equal(document.querySelector('input[type="url"]'), null);
    assert.equal(importSefon.mock.callCount(), 0);
    const selection = sefon.querySelector<HTMLButtonElement>(
        'button[aria-label="Заменить черновик: Песня с Sefon, Исполнитель"]',
    );
    assert.ok(selection);
    await React.act(async () => {
        selection.click();
    });
    assert.equal(importSefon.mock.callCount(), 1);
    assert.deepEqual(importSefon.mock.calls[0].arguments.slice(0, 2), [
        searchTarget,
        { url, duration: 225, expectedDraftId: first },
    ]);
    assert.equal(
        document
            .querySelector('[aria-label="Прослушать черновик"]')
            ?.getAttribute("src"),
        `/api/track-audio/versions/${second}/stream`,
    );
    assert.equal(publications.length, publishCount);
});

test("a failed Sefon selection announces the error next to the results", async (t) => {
    searchSefon.mock.mockImplementationOnce(async () => ({
        candidates: [
            {
                url: "https://sefon.pro/mp3/133-other-version/",
                title: "Другая запись",
                artist: "Исполнитель",
                duration: 230,
            },
        ],
    }));
    importSefon.mock.mockImplementationOnce(async () => {
        throw Object.assign(new Error("version_changed"), { status: 409 });
    });
    await mountCandidateSearch(t);
    const sefon = document.querySelector('section[aria-label="Sefon"]');
    assert.ok(sefon);
    await React.act(async () =>
        buttonByText("Заменить черновик", sefon).click(),
    );
    const alert = sefon.querySelector('[role="alert"]');
    assert.match(alert?.textContent ?? "", /Черновик уже изменился/);
    assert.equal(document.activeElement, alert);
    assert.equal(
        document
            .querySelector('[aria-label="Прослушать черновик"]')
            ?.getAttribute("src"),
        `/api/track-audio/versions/${first}/stream`,
    );
});

test("Sefon search distinguishes a temporary outage from empty results", async (t) => {
    searchSefon.mock.mockImplementationOnce(async () => {
        throw new Error("catalog unavailable");
    });
    await mountCandidateSearch(t);
    const sefon = document.querySelector('section[aria-label="Sefon"]');
    assert.ok(sefon);
    assert.match(
        sefon.querySelector('[role="alert"]')?.textContent ?? "",
        /Sefon/,
    );
    await React.act(async () => buttonByText("Повторить поиск", sefon).click());
    assert.equal(searchSefon.mock.callCount(), 2);
    assert.match(
        sefon.querySelector('[role="status"]')?.textContent ?? "",
        /Записи не найдены/,
    );
    assert.equal(importSefon.mock.callCount(), 0);
});

test("closing the editor cancels an in-flight Sefon search", async (t) => {
    const response = Promise.withResolvers<{ candidates: [] }>();
    searchSefon.mock.mockImplementationOnce(() => response.promise);
    const { close } = await mountCandidateSearch(t);
    const request = searchSefon.mock.calls[0]?.arguments[2];
    assert.ok(request);
    assert.equal(request.aborted, false);
    await close();
    assert.equal(request.aborted, true);
    await React.act(async () => response.resolve({ candidates: [] }));
    assert.equal(importSefon.mock.callCount(), 0);
});

async function mountCandidateSearch(
    t: TestContext,
    overrides?: Partial<typeof metadata>,
) {
    const { createRoot } = await import("react-dom/client");
    const { TrackAudioVersionModal } =
        await import("../../components/ui/TrackAudioVersionModal");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const close = async () => {
        if (!host.isConnected) return;
        await React.act(async () => root.unmount());
        host.remove();
    };
    t.after(close);
    await React.act(async () => {
        root.render(
            React.createElement(TrackAudioVersionModal, {
                target: searchTarget,
                ...metadata,
                ...overrides,
                onClose: () => undefined,
            }),
        );
    });
    const section = document.querySelector<HTMLElement>(
        'section[aria-label="Поиск оригинала"]',
    );
    assert.ok(section);
    const search = section.querySelector("button");
    assert.ok(search);
    return { close, section, search };
}

test("archive requests and publication require separate administrator actions", async (t) => {
    await mountCandidateSearch(t);
    assert.equal(readsHistory.mock.callCount(), 0);
    await React.act(async () =>
        buttonByText("Показать историю версий").click(),
    );
    assert.deepEqual(readsHistory.mock.calls[0]?.arguments[0], searchTarget);
    const history = document.querySelector<HTMLElement>(
        'section[aria-label="История публикаций"]',
    );
    assert.ok(history);
    assert.equal(
        history.querySelector("audio")?.getAttribute("src"),
        `/api/track-audio/versions/${previous}/stream`,
    );
    await React.act(async () =>
        buttonByText("Восстановить версию", history).click(),
    );
    assert.equal(restoresHistory.mock.callCount(), 0);
    const publishCount = publications.length;
    await React.act(async () =>
        buttonByText("Подтвердить публикацию", history).click(),
    );
    assert.deepEqual(restoresHistory.mock.calls[0]?.arguments.slice(0, 3), [
        searchTarget,
        previous,
        null,
    ]);
    assert.equal(publications.length, publishCount);
    assert.equal(
        document
            .querySelector('[aria-label="Прослушать опубликованную версию"]')
            ?.getAttribute("src"),
        `/api/track-audio/versions/${previous}/stream`,
    );
});

test("candidate search runs only on request and keeps partial results separate from draft actions", async (t) => {
    searchCandidates.mock.mockImplementationOnce(async () => ({
        candidates: [
            {
                source: "youtube",
                trackId: "a1B2c3D4efG",
                title: "Возможный оригинал",
                artist: "Исполнитель",
                duration: 225,
                hint: "uncensored_title",
                uploadDate: "2024-03-07",
            },
            {
                source: "yandex",
                trackId: "00042",
                title: "Другая запись",
                artist: "Исполнитель",
                duration: 227,
                hint: "explicit",
                uploadDate: null,
            },
            {
                source: "youtube",
                trackId: "../external",
                title: "Недопустимая ссылка",
                artist: "Исполнитель",
                duration: 220,
                hint: "unmarked",
                uploadDate: null,
            },
        ],
        unavailable: ["vk"],
    }));
    const { section, search } = await mountCandidateSearch(t);
    assert.equal(searchCandidates.mock.callCount(), 0);
    const uploadCount = uploads.length;
    const publishCount = publications.length;
    await React.act(async () => search.click());

    const call = searchCandidates.mock.calls[0];
    assert.ok(call);
    assert.deepEqual(call.arguments.slice(0, 2), [
        searchTarget,
        {
            title: metadata.trackName,
            artist: metadata.trackArtist,
            duration: metadata.trackDuration,
        },
    ]);
    assert.match(section.textContent ?? "", /Возможный оригинал/);
    assert.match(section.textContent ?? "", /3:45/);
    assert.equal(section.querySelector("time")?.dateTime, "2024-03-07");
    assert.match(section.textContent ?? "", /По названию/);
    assert.match(section.textContent ?? "", /Пометка Explicit/);
    assert.match(section.textContent ?? "", /Сейчас недоступны: VK/);
    assert.deepEqual(
        Array.from(section.querySelectorAll("a"), (link) => link.href),
        [
            "https://www.youtube.com/watch?v=a1B2c3D4efG",
            "https://music.yandex.ru/track/00042",
        ],
    );
    assert.equal(section.querySelector("a")?.rel, "noreferrer");
    assert.deepEqual(
        Array.from(
            section.querySelectorAll("li button"),
            (button) => button.textContent,
        ),
        ["Заменить черновик"],
    );
    assert.equal(importCandidate.mock.callCount(), 0);
    assert.equal(uploads.length, uploadCount);
    assert.equal(publications.length, publishCount);
    assert.ok(document.querySelector('[aria-label="Прослушать черновик"]'));
});

function setYouTubeCandidate() {
    searchCandidates.mock.mockImplementationOnce(async () => ({
        candidates: [
            {
                source: "youtube",
                trackId: "a1B2c3D4efG",
                title: "Возможный оригинал",
                artist: "Исполнитель",
                duration: 227,
                hint: "uncensored_title",
                uploadDate: null,
            },
        ],
        unavailable: [],
    }));
}

function buttonByText(label: string, within: ParentNode = document) {
    const button = Array.from(within.querySelectorAll("button")).find(
        (element) => element.textContent === label,
    );
    assert.ok(button, label);
    return button;
}

test("YouTube import stages the selected result and only publishes via the draft action", async (t) => {
    setYouTubeCandidate();
    const receipt = Promise.withResolvers<TrackAudioVersions>();
    importCandidate.mock.mockImplementationOnce(() => receipt.promise);
    const { search, section } = await mountCandidateSearch(t);
    const publishCount = publications.length;
    await React.act(async () => search.click());
    const useCandidate = buttonByText("Заменить черновик", section);
    const input =
        document.querySelector<HTMLInputElement>('input[type="file"]');
    assert.ok(input);
    const local = new File(["sample"], "local.mp3", { type: "audio/mpeg" });
    await React.act(async () => {
        Object.defineProperty(input, "files", {
            configurable: true,
            value: [local],
        });
        input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    assert.equal(useCandidate.disabled, true);
    await React.act(async () => useCandidate.click());
    assert.equal(importCandidate.mock.callCount(), 0);
    await React.act(async () => buttonByText("Сбросить выбор файла").click());
    assert.equal(useCandidate.disabled, false);
    await React.act(async () => useCandidate.click());
    assert.deepEqual(importCandidate.mock.calls[0]?.arguments.slice(0, 2), [
        searchTarget,
        { videoId: "a1B2c3D4efG", duration: 225, expectedDraftId: first },
    ]);
    assert.equal(input.disabled, true);
    assert.equal(useCandidate.disabled, true);
    assert.equal(buttonByText("Опубликовать для всех").disabled, true);
    assert.ok(
        Array.from(document.querySelectorAll('[role="status"]')).some(
            (status) =>
                status.textContent?.includes(
                    "Готовим черновик из записи YouTube",
                ),
        ),
    );

    await React.act(async () =>
        receipt.resolve({ draftId: second, publishedId: null }),
    );
    assert.equal(publications.length, publishCount);
    const preview = document.querySelector(
        '[aria-label="Прослушать черновик"]',
    );
    assert.equal(
        preview?.getAttribute("src"),
        `/api/track-audio/versions/${second}/stream`,
    );
    assert.equal(document.activeElement === preview, true);
    await React.act(async () => buttonByText("Опубликовать для всех").click());
    assert.deepEqual(publications.slice(publishCount), [second]);
});

test("a stale YouTube import keeps the preview and reports that the draft changed", async (t) => {
    setYouTubeCandidate();
    importCandidate.mock.mockImplementationOnce(async () => {
        throw Object.assign(new Error("version_changed"), { status: 409 });
    });
    const { search, section } = await mountCandidateSearch(t);
    await React.act(async () => search.click());
    await React.act(async () =>
        buttonByText("Заменить черновик", section).click(),
    );
    assert.match(
        document.querySelector('[role="alert"]')?.textContent ?? "",
        /Черновик уже изменился/,
    );
    assert.equal(
        document
            .querySelector('[aria-label="Прослушать черновик"]')
            ?.getAttribute("src"),
        `/api/track-audio/versions/${first}/stream`,
    );
});

test("closing the dialog aborts an in-flight YouTube import", async (t) => {
    setYouTubeCandidate();
    importCandidate.mock.mockImplementationOnce(
        () => new Promise(() => undefined),
    );
    const { close, search, section } = await mountCandidateSearch(t);
    await React.act(async () => search.click());
    await React.act(async () =>
        buttonByText("Заменить черновик", section).click(),
    );
    const signal = importCandidate.mock.calls[0]?.arguments[2];
    assert.equal(signal?.aborted, false);
    await close();
    assert.equal(signal?.aborted, true);
});

test("candidate search reports errors and empty results and aborts on close", async (t) => {
    searchCandidates.mock.mockImplementationOnce(async () => {
        throw new Error("temporary");
    });
    searchCandidates.mock.mockImplementationOnce(
        async () => ({
            candidates: [],
            unavailable: [],
        }),
        1,
    );
    searchCandidates.mock.mockImplementationOnce(
        () => new Promise(() => undefined),
        2,
    );
    const { close, section, search } = await mountCandidateSearch(t);
    await React.act(async () => search.click());
    assert.match(
        section.querySelector('[role="alert"]')?.textContent ?? "",
        /Не удалось/,
    );
    await React.act(async () => search.click());
    assert.match(section.textContent ?? "", /Варианты не найдены/);
    await React.act(async () => search.click());
    assert.equal(search.getAttribute("aria-disabled"), "true");
    assert.match(
        section.querySelector('[role="status"]')?.textContent ?? "",
        /Ищем/,
    );
    const signal = searchCandidates.mock.calls[2]?.arguments[2];
    assert.equal(signal?.aborted, false);
    await close();
    assert.equal(signal?.aborted, true);
});

test("an administrator can try an original title without changing the track target", async (t) => {
    const { section, search } = await mountCandidateSearch(t);
    const label = Array.from(section.querySelectorAll("label")).find(
        (item) => item.textContent === "Название для поиска",
    );
    const field = label?.control as HTMLInputElement | null | undefined;
    assert.ok(field);
    assert.equal(field.value, metadata.trackName);
    await React.act(async () => {
        Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
        )?.set?.call(field, "Опиум Для Никого");
        field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(searchCandidates.mock.callCount(), 0);
    await React.act(async () => search.click());
    assert.deepEqual(searchCandidates.mock.calls[0]?.arguments.slice(0, 2), [
        searchTarget,
        {
            title: "Опиум Для Никого",
            artist: metadata.trackArtist,
            duration: metadata.trackDuration,
        },
    ]);
});

test("an unknown track duration leaves MP3 upload available and prevents a catalog request", async (t) => {
    const { section, search } = await mountCandidateSearch(t, {
        trackDuration: 0,
    });
    assert.equal(search.disabled, true);
    assert.match(section.textContent ?? "", /длительность трека/);
    await React.act(async () => search.click());
    assert.equal(searchCandidates.mock.callCount(), 0);
    assert.ok(document.querySelector('input[type="file"]'));
});
