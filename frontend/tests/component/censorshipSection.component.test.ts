import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React from "react";
import type { CensorshipTrack } from "../../lib/api/censorship";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(() => GlobalRegistrator.unregister());

const report: CensorshipTrack = {
    target: {
        source: "library",
        trackId: "track-a",
        title: "Крыши",
        artist: "Группа",
        album: "Издание",
        durationMs: 180_000,
    },
    latestRun: null,
    resultRun: {
        id: "run-a",
        state: "COMPLETED",
        machineDecision: "INSUFFICIENT",
        priority: 25,
        pCensored: null,
        calibrationId: null,
        coverage: null,
        reasonCodes: [],
    },
    stale: false,
    staleReasons: [],
    reviewRevision: 7,
    trackVerdict: null,
    events: [
        {
            id: "event-a",
            kind: "BLEEP",
            isControl: false,
            startMs: 10_400,
            endMs: 10_900,
            uncertaintyMs: 100,
            eventScore: 25,
            referenceId: "ref-a",
            referenceStartMs: 13_400,
            referenceEndMs: 13_900,
            evidence: { code: "BLEEP" },
            counterEvidence: [],
            reviewLabel: null,
        },
    ],
    references: [],
};
let detail: CensorshipTrack;
let cancelled: boolean;
let clipMissing: boolean;
const conflict = (code: string, status = 409) =>
    Object.assign(new Error(code), { data: { code }, status });
const list = mock.fn(async (_query: unknown) => ({
    items: [
        {
            trackId: "track-a",
            title: "Крыши",
            artist: "Группа",
            album: "Издание",
            jobState: "COMPLETED",
            machineDecision: "INSUFFICIENT",
            priority: 25,
            pCensored: null,
            firstEventMs: 10_400,
            checkedWindows: 1,
            candidateWindows: 2,
            reviewState: "UNREVIEWED",
            stale: false,
        },
    ],
    nextCursor: null,
}));
const start = mock.fn(async (_body: unknown, _key: string) => ({
    scanId: "batch-a",
    state: "QUEUED",
}));
const progress = mock.fn(async () => ({
    discoveryComplete: true,
    state: cancelled ? "CANCELLED" : "RUNNING",
    counts: {
        discovered: 4,
        completed: 2,
        failed: 1,
        queued: 0,
        running: 1,
        skipped: 0,
    },
}));
const cancel = mock.fn(async (_id: string) => {
    cancelled = true;
    return { scanId: "batch-a", state: "CANCELLED" };
});
const review = mock.fn(async (_track: string, _body: unknown, _key: string) => {
    const revision = detail.reviewRevision;
    detail = { ...detail, reviewRevision: 8 };
    if (revision === 7) throw conflict("STALE_REVIEW");
    detail.events = [{ ...detail.events[0], reviewLabel: "BLEEPED" }];
    return { reviewId: "review-a", reviewRevision: 9 };
});
const compare = mock.fn(
    async (_track: string, _run: string, _ref: unknown) => ({ runId: "run-b" }),
);
const preview = mock.fn(
    async (_run: string, _eventId: string, _side: string) => {
        if (clipMissing) throw conflict("PREVIEW_NOT_READY", 404);
        return new Blob(["fixture"], { type: "audio/mpeg" });
    },
);
const prepare = mock.fn(async () => {
    clipMissing = false;
    return { state: "ready" };
});
const search = mock.fn(async () => ({
    tracks: [
        { source: "local", id: "track-a", title: "Крыши" },
        {
            source: "local",
            id: "track-b",
            title: "Другая запись",
            album: { title: "Альбом", artist: { name: "Группа" } },
        },
    ],
}));
mock.module("@/lib/api", {
    namedExports: {
        api: {
            listCensorshipTracks: list,
            startCensorshipScan: start,
            getCensorshipScan: progress,
            cancelCensorshipScan: cancel,
            getCensorshipTrack: async () => detail,
            saveCensorshipReview: review,
            compareCensorshipTrack: compare,
            getCensorshipPreview: preview,
            prepareCensorshipPreview: prepare,
            search,
        },
    },
});

beforeEach(() => {
    detail = structuredClone(report);
    cancelled = false;
    clipMissing = false;
    for (const fn of [
        list,
        start,
        progress,
        cancel,
        review,
        compare,
        preview,
        prepare,
        search,
    ])
        fn.mock.resetCalls();
    Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
    });
});

async function mount(t: TestContext) {
    const { CensorshipSection } =
        await import("../../features/censorship/CensorshipSection");
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    t.after(async () => {
        await React.act(async () => root.unmount());
        container.remove();
    });
    const render = async (active = true) =>
        React.act(async () =>
            root.render(React.createElement(CensorshipSection, { active })),
        );
    await render();
    const button = (text: string) => {
        const element = Array.from(container.querySelectorAll("button")).find(
            (item) => item.textContent?.trim() === text,
        );
        assert.ok(element, `missing button: ${text}`);
        return element;
    };
    const click = async (text: string) =>
        React.act(async () => button(text).click());
    function setValue(
        element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
        value: string,
    ) {
        const native = Object.getOwnPropertyDescriptor(
            Object.getPrototypeOf(element),
            "value",
        );
        native?.set?.call(element, value);
        element.dispatchEvent(
            new Event(element.tagName === "SELECT" ? "change" : "input", {
                bubbles: true,
            }),
        );
    }
    return { container, click, button, render, setValue };
}

test("priority is not a probability; selected batch reports counts and can be cancelled", async (t) => {
    const { container, click } = await mount(t);
    assert.match(container.textContent ?? "", /Приоритет проверки: 25/);
    assert.equal(
        container.querySelector('[title="Оценка ещё не откалибрована"]')
            ?.textContent,
        "—",
    );
    const select = container.querySelector<HTMLInputElement>(
        'input[type="checkbox"]',
    );
    assert.ok(select);
    await React.act(async () => select.click());
    await click("Проверить выбранные");
    assert.deepEqual(start.mock.calls[0].arguments[0], {
        scope: "ids",
        trackIds: ["track-a"],
        mode: "if_changed",
    });
    assert.match(container.textContent ?? "", /Завершено: 2/);
    await click("Отменить пакет");
    assert.deepEqual(cancel.mock.calls[0].arguments.slice(0, 1), ["batch-a"]);
    await click("Проверить медиатеку");
    await click("Запустить полный проход");
    assert.deepEqual(start.mock.calls[1].arguments[0], {
        scope: "library",
        mode: "if_changed",
    });
});

test("event conflict reloads revision and keeps the unsaved note for explicit resubmission", async (t) => {
    const { container, click, setValue } = await mount(t);
    await click("Крыши");
    const form = container.querySelector('form[aria-label="Разметка участка"]');
    assert.ok(form);
    const select = form.querySelector("select")!;
    const note = form.querySelector("textarea")!;
    await React.act(async () => {
        setValue(select, "BLEEPED");
        setValue(note, "Переслушать переход");
    });
    await click("Сохранить разметку участка");
    assert.equal(note.value, "Переслушать переход");
    assert.match(container.textContent ?? "", /Ревизия изменилась/);
    await click("Сохранить разметку участка");
    assert.equal(review.mock.callCount(), 2);
    assert.deepEqual(
        review.mock.calls.map(
            (call) =>
                (call.arguments[1] as { expectedReviewRevision: number })
                    .expectedReviewRevision,
        ),
        [7, 8],
    );
    assert.notEqual(
        review.mock.calls[0].arguments[2],
        review.mock.calls[1].arguments[2],
    );
});

test("rebuilds missing clip, switches A/B timecodes, releases URLs, and chooses a local reference", async (t) => {
    clipMissing = true;
    const createUrl = t.mock.method(
        URL,
        "createObjectURL",
        () => "blob:preview",
    );
    const revokeUrl = t.mock.method(URL, "revokeObjectURL", () => undefined);
    const { container, click, setValue } = await mount(t);
    await click("Крыши");
    assert.match(container.textContent ?? "", /0:10\.400–0:10\.900/);
    assert.match(container.textContent ?? "", /0:13\.400–0:13\.900/);
    await click("A · Исходник");
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(createUrl.mock.callCount(), 1);
    await click("B · Эталон");
    assert.equal(container.querySelectorAll("audio").length, 1);
    assert.deepEqual(preview.mock.calls.at(-1)?.arguments.slice(0, 3), [
        "run-a",
        "event-a",
        "reference",
    ]);
    assert.equal(revokeUrl.mock.callCount(), 1);
    await click("Выбрать локальный эталон");
    const localQuery = container.querySelector<HTMLInputElement>(
        'input[aria-label="Поиск эталона в медиатеке"]',
    )!;
    await React.act(async () => setValue(localQuery, "другая"));
    await click("Поиск эталона");
    await click("Другая запись — Группа");
    assert.deepEqual(compare.mock.calls[0].arguments.slice(0, 3), [
        "track-a",
        "run-a",
        { kind: "library", trackId: "track-b" },
    ]);
    await click("Закрыть карточку");
    assert.equal(revokeUrl.mock.callCount(), 2);
});

test("stale reports keep their reasons visible, with retry but no preview or review submission", async (t) => {
    detail = {
        ...detail,
        stale: true,
        staleReasons: ["REFERENCE_INPUT_CHANGED"],
    };
    const { container, click, button } = await mount(t);
    await click("Крыши");
    assert.match(
        container.textContent ?? "",
        /Устарело: локальный эталон изменился или исчез/,
    );
    assert.doesNotMatch(
        container.textContent ?? "",
        /Закрыть фрагмент|Выбрать локальный эталон/,
    );
    assert.equal(button("Сохранить вердикт по треку").disabled, true);
    const focus = container.querySelector<HTMLInputElement>(
        'form[aria-label="Вердикт по треку"] textarea',
    );
    assert.ok(focus);
    await click("Повторить анализ");
    assert.deepEqual(start.mock.calls[0].arguments[0], {
        scope: "ids",
        trackIds: ["track-a"],
        mode: "force",
    });
    assert.equal(review.mock.callCount(), 0);
    assert.equal(preview.mock.callCount(), 0);
});

test("track verdict is independent of events; Escape restores the opener", async (t) => {
    detail = { ...detail, reviewRevision: 8 };
    const { container, click, button, setValue } = await mount(t);
    await click("Крыши");
    const heading = container.querySelector("h3[tabindex='-1']")!;
    assert.equal(document.activeElement, heading);
    const form = container.querySelector(
        'form[aria-label="Вердикт по треку"]',
    )!;
    await React.act(async () =>
        setValue(form.querySelector("select")!, "NO_CENSORSHIP"),
    );
    assert.match(form.textContent ?? "", /Одного участка недостаточно/);
    await click("Сохранить вердикт по треку");
    assert.deepEqual(review.mock.calls[0].arguments[1], {
        scope: "TRACK",
        label: "NO_CENSORSHIP",
        note: undefined,
        runId: "run-a",
        expectedReviewRevision: 8,
    });
    await React.act(async () =>
        heading.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        ),
    );
    assert.equal(
        container.querySelector('[aria-label="Карточка проверки"]'),
        null,
    );
    assert.equal(document.activeElement, button("Крыши"));
});

test("passes explicit filters and sorting; hidden admin section does not poll progress", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const { container, click, render, setValue } = await mount(t);
    const filter = container.querySelector<HTMLSelectElement>(
        'select[name="sort"]',
    )!;
    const status = container.querySelector<HTMLSelectElement>(
        'select[name="jobState"]',
    )!;
    const probability = container.querySelector<HTMLInputElement>(
        'input[name="minProbability"]',
    )!;
    await React.act(async () => {
        setValue(filter, "probability_desc");
        setValue(status, "FAILED");
        setValue(probability, "12.3");
    });
    await click("Применить фильтры");
    assert.deepEqual(list.mock.calls.at(-1)?.arguments[0], {
        cursor: undefined,
        decision: undefined,
        jobState: "FAILED",
        kind: undefined,
        minPriority: undefined,
        minProbability: 0.123,
        q: undefined,
        reviewState: undefined,
        sort: "probability_desc",
    });
    await React.act(async () =>
        container
            .querySelector<HTMLInputElement>('input[type="checkbox"]')!
            .click(),
    );
    await click("Проверить выбранные");
    assert.equal(progress.mock.callCount(), 1);
    await render(false);
    await React.act(async () => {
        t.mock.timers.tick(12_000);
    });
    assert.equal(progress.mock.callCount(), 1);
    await render();
    assert.equal(progress.mock.callCount(), 2);
});
