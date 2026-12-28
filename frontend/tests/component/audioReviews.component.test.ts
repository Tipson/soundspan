import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React from "react";
import type { AudioAnalysisDecision } from "../../lib/api/media";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(() => GlobalRegistrator.unregister());

const candidate = {
    id: "analysis-only-1",
    source: "youtube",
    trackId: "fixture-id1",
    artist: "Тестовый исполнитель",
    title: "Тестовый трек",
    duration: 123,
    version: "standard",
    status: null,
    reports: 0,
    plays: 0,
    playCount: 327,
    replaced: false,
    analysis: {
        id: "analysis-1",
        createdAt: "2026-12-28T00:00:00Z",
        candidateLibraryTrackId: "local-cut",
        referenceTrackId: "local-track",
        source: "youtube",
        sourceVersion: "sample-v1",
        analyzerVersion: "detector-v2",
        match: "same_recording",
        priority: 86,
        probability: null,
        events: [
            {
                startMs: 12560,
                endMs: 13000,
                referenceStartMs: 14100,
                referenceEndMs: 14540,
                kind: "tone",
            },
        ],
    },
};
const report = {
    ...candidate,
    id: "review-1",
    title: "Жалоба на версию",
    status: "PENDING",
    reports: 2,
    plays: 17,
    playCount: 42,
    replaced: true,
    analysis: null,
};

let decision: AudioAnalysisDecision | null;
let candidateLibraryTrackId: string | null;
const load = mock.fn(
    async (page: number, _signal: AbortSignal, filters?: unknown) => {
        const analyzed = {
            ...candidate,
            analysis: {
                ...candidate.analysis,
                candidateLibraryTrackId,
                decision,
                decisionAt: decision ? "2026-12-28T00:01:00Z" : null,
            },
        };
        return {
            items:
                filters && Object.keys(filters).length
                    ? [analyzed]
                    : [analyzed, report],
            confirmedPlays: 8,
            hasNext: page === 0 && (!filters || !Object.keys(filters).length),
        };
    },
);
const decide = mock.fn(async (_id: string, _status: string) => undefined);
const decideAnalysis = mock.fn(
    async (id: string, value: AudioAnalysisDecision) => {
        decision = value;
        return { id, decision, decisionAt: "2026-12-28T00:01:00Z" };
    },
);
const readLyrics = mock.fn(async (_id: string, _signal: AbortSignal) => ({
    plainLyrics: "Синтетический текст",
    syncedLyrics: null,
}));
const getAudioUrl = mock.fn(
    (id: string, side: string) =>
        `/api/track-audio/analyses/${id}/audio/${side}`,
);
const probeAudio = mock.fn(
    async (_id: string, _side: string, _signal: AbortSignal) => 404,
);
const openEditor = mock.fn();

mock.module("@/lib/api", {
    namedExports: {
        api: {
            getAudioReviews: load,
            decideAudioReview: decide,
            decideAudioAnalysis: decideAnalysis,
            getAudioAnalysisLyrics: readLyrics,
            getAudioAnalysisUrl: getAudioUrl,
            probeAudioAnalysis: probeAudio,
        },
    },
});
mock.module("@/components/ui/TrackAudioVersionModal", {
    namedExports: {
        TrackAudioVersionModal: (props: { onClose(): void }) => {
            openEditor(props);
            return React.createElement(
                "button",
                { onClick: props.onClose },
                "Закрыть редактор",
            );
        },
    },
});

beforeEach(() => {
    decision = null;
    candidateLibraryTrackId = candidate.analysis.candidateLibraryTrackId;
    load.mock.resetCalls();
    decide.mock.resetCalls();
    decideAnalysis.mock.resetCalls();
    readLyrics.mock.resetCalls();
    getAudioUrl.mock.resetCalls();
    probeAudio.mock.resetCalls();
    openEditor.mock.resetCalls();
});

async function waitFor(predicate: () => boolean) {
    for (let attempt = 0; attempt < 50 && !predicate(); attempt++) {
        await React.act(
            async () => new Promise((resolve) => setTimeout(resolve, 5)),
        );
    }
    assert.ok(predicate(), "expected the UI to settle");
}

async function render(t: TestContext) {
    const { createRoot } = await import("react-dom/client");
    const { AudioReviews } = await import("../../app/admin/AudioReviews");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    t.after(async () => {
        await React.act(async () => root.unmount());
        client.clear();
        container.remove();
    });
    await React.act(async () => {
        root.render(
            React.createElement(
                QueryClientProvider,
                { client },
                React.createElement(AudioReviews),
            ),
        );
    });
    await waitFor(() => container.querySelectorAll("article").length === 2);
    return container;
}

function button(container: ParentNode, text: string) {
    const result = Array.from(container.querySelectorAll("button")).find(
        (node) => node.textContent === text,
    );
    assert.ok(result, text);
    return result;
}

test("labeled filters apply on submit, reset to the first page, and can be cleared", async (t) => {
    const dom = await render(t);
    await React.act(async () => button(dom, "Далее").click());
    await waitFor(
        () =>
            load.mock.callCount() === 2 &&
            dom.querySelectorAll("article").length === 2,
    );
    assert.equal(load.mock.calls[1]?.arguments[0], 1);

    const labeled = (text: string) => {
        const label = Array.from(dom.querySelectorAll("label")).find((node) =>
            node.textContent?.includes(text),
        );
        assert.ok(label, text);
        const input = label.control;
        assert.ok(input instanceof HTMLInputElement);
        return input;
    };
    const search = labeled("Исполнитель или трек");
    assert.equal(search.type, "search");
    search.value = "  Тест & трек  ";
    labeled("Минимум прослушиваний").value = "30";
    const priority = labeled("Высокий приоритет");
    const unreplaced = labeled("Только без замены");
    await React.act(async () => {
        priority.click();
        unreplaced.click();
    });
    assert.equal(load.mock.callCount(), 2);
    await React.act(async () => button(dom, "Применить фильтры").click());
    await waitFor(
        () =>
            load.mock.callCount() === 3 &&
            dom.querySelectorAll("article").length === 1,
    );
    const request = load.mock.calls[2]?.arguments;
    assert.equal(request?.[0], 0);
    assert.deepEqual(request?.[2], {
        q: "Тест & трек",
        minPlays: 30,
        minPriority: 75,
        unreplaced: true,
    });
    assert.doesNotMatch(dom.textContent ?? "", /Жалоба на версию/);

    await React.act(async () => button(dom, "Сбросить фильтры").click());
    await waitFor(
        () =>
            load.mock.callCount() === 4 &&
            dom.querySelectorAll("article").length === 2,
    );
    assert.equal(load.mock.calls[3]?.arguments[0], 0);
    assert.deepEqual(load.mock.calls[3]?.arguments[2], {});
    assert.equal(search.value, "");
    assert.equal(priority.checked, false);
    assert.equal(unreplaced.checked, false);
});

test("analysis shows evidence with no playback and loads stored lyrics only on explicit request", async (t) => {
    const dom = await render(t);
    const item = dom.querySelector("article");
    assert.ok(item);
    assert.match(
        item.textContent ?? "",
        /Тестовый исполнитель — Тестовый трек/,
    );
    assert.match(item.textContent ?? "", /Прослушиваний: 327/);
    assert.match(item.textContent ?? "", /Нет опубликованной замены/);
    assert.match(item.textContent ?? "", /Приоритет проверки: 86/);
    assert.doesNotMatch(item.textContent ?? "", /86\s*%|Подтвердить цензуру/);
    assert.match(item.textContent ?? "", /Решение по анализу: не принято/);
    assert.equal(readLyrics.mock.callCount(), 0);
    assert.equal(getAudioUrl.mock.callCount(), 0);
    const details = item.querySelector("details");
    assert.ok(details);
    assert.equal(details.open, false);
    const summary = details.querySelector("summary");
    assert.ok(summary);
    assert.equal(summary.textContent, "Объяснение и таймкоды");
    await React.act(async () => summary.click());
    assert.match(details.textContent ?? "", /youtube · sample-v1/);
    assert.match(details.textContent ?? "", /detector-v2/);
    assert.match(details.textContent ?? "", /Не доказательство цензуры/);
    assert.match(details.textContent ?? "", /00:12\.560–00:13\.000/);
    assert.match(details.textContent ?? "", /00:14\.100–00:14\.540/);
    assert.equal(dom.querySelector("audio, iframe"), null);
    assert.equal(readLyrics.mock.callCount(), 0);
    assert.equal(getAudioUrl.mock.callCount(), 0);
    assert.equal(decide.mock.callCount(), 0);
    assert.equal(openEditor.mock.callCount(), 0);
    assert.equal(load.mock.callCount(), 1);
    await React.act(async () =>
        button(details, "Показать локальный текст").click(),
    );
    await waitFor(
        () => details.textContent?.includes("Синтетический текст") === true,
    );
    assert.equal(readLyrics.mock.callCount(), 1);
    assert.equal(readLyrics.mock.calls[0]?.arguments[0], "analysis-1");
    assert.equal(getAudioUrl.mock.callCount(), 0);
});

test("analysis-only row saves a separate decision and never changes the complaint or opens the version editor", async (t) => {
    const dom = await render(t);
    const [item, complaint] = dom.querySelectorAll("article");
    await React.act(async () => button(item, "Недостаточно данных").click());
    await waitFor(
        () =>
            item.textContent?.includes(
                "Решение по анализу: недостаточно данных",
            ) === true,
    );
    assert.deepEqual(decideAnalysis.mock.calls[0]?.arguments, [
        "analysis-1",
        "uncertain",
    ]);
    assert.equal(decide.mock.callCount(), 0);
    assert.equal(openEditor.mock.callCount(), 0);
    assert.equal(button(item, "Недостаточно данных").disabled, true);
    assert.equal(button(complaint, "Подтвердить цензуру").disabled, false);
});

const currentTimeButton = "Образец: 00:12.560–00:13.000";
const referenceTimeButton = "Эталон: 00:14.100–00:14.540";

function stubMedia(t: TestContext) {
    const played: {
        element: HTMLMediaElement;
        src: string | null;
        time: number;
    }[] = [];
    const paused: HTMLMediaElement[] = [];
    t.mock.method(
        HTMLMediaElement.prototype,
        "play",
        async function (this: HTMLMediaElement) {
            played.push({
                element: this,
                src: this.getAttribute("src"),
                time: this.currentTime,
            });
        },
    );
    t.mock.method(
        HTMLMediaElement.prototype,
        "pause",
        function (this: HTMLMediaElement) {
            paused.push(this);
        },
    );
    t.mock.method(HTMLMediaElement.prototype, "load", () => undefined);
    return { played, paused };
}

test("each A/B timecode seeks its own local side, and changing side or page releases the prior audio", async (t) => {
    const { played, paused } = stubMedia(t);
    const dom = await render(t);
    const details = dom.querySelector("details");
    assert.ok(details);
    await React.act(async () => details.querySelector("summary")?.click());
    assert.equal(played.length, 0);
    await React.act(async () => button(details, currentTimeButton).click());
    await React.act(async () => button(details, referenceTimeButton).click());
    assert.deepEqual(
        played.map(({ src, time }) => [src, time]),
        [
            ["/api/track-audio/analyses/analysis-1/audio/current", 12.56],
            ["/api/track-audio/analyses/analysis-1/audio/reference", 14.1],
        ],
    );
    assert.ok(paused.includes(played[0].element));
    assert.equal(played[0].element.getAttribute("src"), null);
    await React.act(async () => button(dom, "Далее").click());
    assert.ok(paused.includes(played[1].element));
    assert.equal(played[1].element.getAttribute("src"), null);
    assert.equal(probeAudio.mock.callCount(), 0);
});

test("provider row without a local current snapshot does not request or substitute audio", async (t) => {
    candidateLibraryTrackId = null;
    const dom = await render(t);
    const details = dom.querySelector("details");
    assert.ok(details);
    await React.act(async () => details.querySelector("summary")?.click());
    assert.equal(button(details, currentTimeButton).disabled, true);
    assert.equal(button(details, referenceTimeButton).disabled, false);
    assert.match(details.textContent ?? "", /Нет локального снимка образца/);
    await React.act(async () => button(details, currentTimeButton).click());
    assert.equal(getAudioUrl.mock.callCount(), 0);
});

test("an unavailable or changed snapshot reports its error without choosing another recording", async (t) => {
    const { played } = stubMedia(t);
    probeAudio.mock.mockImplementation(async (_id, side) =>
        side === "current" ? 404 : 409,
    );
    const dom = await render(t);
    const details = dom.querySelector("details");
    assert.ok(details);
    await React.act(async () => details.querySelector("summary")?.click());

    await React.act(async () => button(details, currentTimeButton).click());
    await React.act(async () =>
        played[0].element.dispatchEvent(new Event("error")),
    );
    await waitFor(
        () =>
            details.textContent?.includes("Локальный снимок не найден") ===
            true,
    );
    assert.equal(played.length, 1);
    await React.act(async () => button(details, referenceTimeButton).click());
    await React.act(async () =>
        played[1].element.dispatchEvent(new Event("error")),
    );
    await waitFor(
        () =>
            details.textContent?.includes("Локальный снимок изменился") ===
            true,
    );
    assert.deepEqual(
        getAudioUrl.mock.calls.map(({ arguments: args }) => args),
        [
            ["analysis-1", "current"],
            ["analysis-1", "reference"],
        ],
    );
    probeAudio.mock.restore();
});

test("switching sides aborts the old failure probe and closing the details stops playback", async (t) => {
    const { played, paused } = stubMedia(t);
    const stale = Promise.withResolvers<number>();
    probeAudio.mock.mockImplementationOnce(() => stale.promise);
    const dom = await render(t);
    const details = dom.querySelector("details");
    const summary = details?.querySelector("summary");
    assert.ok(details && summary);
    await React.act(async () => summary.click());
    await React.act(async () => button(details, currentTimeButton).click());
    await React.act(async () =>
        played[0].element.dispatchEvent(new Event("error")),
    );
    const signal = probeAudio.mock.calls[0]?.arguments[2];
    assert.equal(signal?.aborted, false);

    await React.act(async () => button(details, referenceTimeButton).click());
    assert.equal(signal?.aborted, true);
    await React.act(async () => stale.resolve(409));
    assert.match(details.textContent ?? "", /Играет эталон/);
    assert.doesNotMatch(
        details.textContent ?? "",
        /Локальный снимок изменился/,
    );
    await React.act(async () => summary.click());
    await waitFor(() => paused.includes(played[1].element));
    assert.equal(played[1].element.getAttribute("src"), null);
});

test("a report still has manual review, and the explicit version editor refreshes replacement status on close", async (t) => {
    const dom = await render(t);
    const [, item] = dom.querySelectorAll("article");
    assert.ok(item);
    assert.match(item.textContent ?? "", /Прослушиваний: 42/);
    assert.match(item.textContent ?? "", /Этой версии: 17/);
    assert.match(item.textContent ?? "", /Замена опубликована/);

    await React.act(async () => button(item, "Подтвердить цензуру").click());
    await waitFor(() => load.mock.callCount() === 2);
    assert.deepEqual(decide.mock.calls[0]?.arguments, ["review-1", "CENSORED"]);
    assert.equal(openEditor.mock.callCount(), 0);

    await React.act(async () =>
        button(item, "Версии: Sefon и загрузка MP3").click(),
    );
    assert.equal(openEditor.mock.callCount(), 1);
    assert.deepEqual(openEditor.mock.calls[0]?.arguments[0].target, {
        source: "youtube",
        trackId: "fixture-id1",
    });
    await React.act(async () => button(dom, "Закрыть редактор").click());
    await waitFor(() => load.mock.callCount() === 3);
    assert.equal(decide.mock.callCount(), 1);
});
