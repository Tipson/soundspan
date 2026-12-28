import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React from "react";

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

const load = mock.fn(
    async (page: number, _signal: AbortSignal, filters?: unknown) => ({
        items:
            filters && Object.keys(filters).length
                ? [candidate]
                : [candidate, report],
        confirmedPlays: 8,
        hasNext: page === 0 && (!filters || !Object.keys(filters).length),
    }),
);
const decide = mock.fn(async (_id: string, _status: string) => undefined);
const openEditor = mock.fn();

mock.module("@/lib/api", {
    namedExports: { api: { getAudioReviews: load, decideAudioReview: decide } },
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
    load.mock.resetCalls();
    decide.mock.resetCalls();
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

test("analysis shows its evidence under a spoiler without inventing a verdict, playback, or requests", async (t) => {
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
    assert.doesNotMatch(
        item.textContent ?? "",
        /86\s*%|Подтвердить цензуру|Отклонить/,
    );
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
    assert.equal(decide.mock.callCount(), 0);
    assert.equal(openEditor.mock.callCount(), 0);
    assert.equal(load.mock.callCount(), 1);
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
