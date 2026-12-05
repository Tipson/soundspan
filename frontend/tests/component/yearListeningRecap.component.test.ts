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
        assert.equal(toggle.textContent, "Итоги года");
        await act(async () => toggle.click());
        assert.equal(readRecap.mock.callCount(), 1);
        assert.match(host.textContent ?? "", /1 ч 1 мин/);
        assert.match(host.textContent ?? "", /Время записано для 2 из 3/);
        assert.match(host.textContent ?? "", /Трек/);
        assert.match(host.textContent ?? "", /Группа/);
        assert.match(host.textContent ?? "", /YouTube/);
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
});
