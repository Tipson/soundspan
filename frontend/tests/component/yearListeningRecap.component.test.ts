import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React, { act } from "react";

const readRecap = mock.fn(async (year: number) => ({
    year,
    playCount: 3,
    measuredPlayCount: 2,
    listenedSeconds: 3700,
    topArtists: [{ name: "Группа", plays: 3 }],
    topTracks: [{ title: "Трек", artist: "Группа", plays: 2 }],
    sources: [{ source: "youtube", plays: 3, listenedSeconds: 3700 }],
}));

mock.module("@/lib/api", {
    namedExports: { api: { getYearListeningRecap: readRecap } },
});

before(() => {
    GlobalRegistrator.register();
    (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
});
after(() => GlobalRegistrator.unregister());

test("loads the recap on demand and labels missing-time coverage and provider totals", async () => {
    const { YearListeningRecap } =
        await import("../../features/history/components/YearListeningRecap");
    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
        await act(async () =>
            root.render(React.createElement(YearListeningRecap)),
        );
        assert.equal(readRecap.mock.callCount(), 0);
        const toggle = host.querySelector("button");
        assert.ok(toggle);
        assert.match(toggle.textContent ?? "", /Итоги года/);
        await act(async () => toggle.click());
        assert.equal(readRecap.mock.callCount(), 1);
        const dialog = host.querySelector("dialog");
        assert.ok(dialog?.open);
        const click = async (label: string) => {
            const button = dialog.querySelector<HTMLButtonElement>(
                `button[aria-label="${label}"]`,
            );
            assert.ok(button);
            await act(async () => button.click());
        };
        assert.match(dialog.textContent ?? "", /3 прослушивания/);
        await act(async () => {
            dialog.dispatchEvent(
                new KeyboardEvent("keydown", {
                    key: "ArrowRight",
                    bubbles: true,
                }),
            );
        });
        assert.match(dialog.textContent ?? "", /1 ч 1 мин/);
        assert.match(dialog.textContent ?? "", /Время записано для 2 из 3/);
        await click("Следующий слайд");
        assert.match(dialog.textContent ?? "", /Группа/);
        await click("Следующий слайд");
        assert.match(dialog.textContent ?? "", /Трек/);
        await click("Следующий слайд");
        assert.match(dialog.textContent ?? "", /YouTube/);
        await click("Следующий слайд");
        await click("Смотреть сначала");
        assert.match(dialog.textContent ?? "", /3 прослушивания/);
        const select = dialog.querySelector("select");
        assert.ok(select);
        const priorYear = String(new Date().getUTCFullYear() - 1);
        await act(async () => {
            select.value = priorYear;
            select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        assert.equal(readRecap.mock.calls[1]?.arguments[0], Number(priorYear));
        await click("Закрыть итоги");
        assert.equal(dialog.open, false);
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
});

test("retries a failed request and keeps the year selector available for empty results", async () => {
    const { YearListeningRecap } =
        await import("../../features/history/components/YearListeningRecap");
    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    readRecap.mock.mockImplementationOnce(async () => {
        throw new Error("offline");
    });
    readRecap.mock.mockImplementationOnce(
        async (year: number) => ({
            year,
            playCount: 0,
            measuredPlayCount: 0,
            listenedSeconds: 0,
            topArtists: [],
            topTracks: [],
            sources: [],
        }),
        readRecap.mock.callCount() + 1,
    );
    try {
        await act(async () =>
            root.render(React.createElement(YearListeningRecap)),
        );
        await act(async () => host.querySelector("button")?.click());
        const alert = host.querySelector('[role="alert"]');
        assert.match(alert?.textContent ?? "", /Не удалось загрузить итоги/);
        await act(async () => alert?.querySelector("button")?.click());
        const dialog = host.querySelector("dialog");
        assert.match(dialog?.textContent ?? "", /история прослушиваний пуста/);
        assert.ok(dialog?.querySelector("select"));
        assert.equal(
            dialog?.querySelector('[aria-label="Следующий слайд"]'),
            null,
        );
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
});
