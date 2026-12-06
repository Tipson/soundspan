import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React from "react";

import { AdminLayout } from "../../app/admin/AdminLayout";
import { getPersonalStreamingAdminSidebarItems } from "../../features/settings/personalStreamingAdminSections";

GlobalRegistrator.register({ url: "https://soundspan.test/admin" });
(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

after(() => GlobalRegistrator.unregister());

async function openAdmin(t: TestContext, path: string, federation = false) {
    window.history.replaceState(null, "", path);
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("main");
    document.body.append(container);
    const root = createRoot(container);
    const items = getPersonalStreamingAdminSidebarItems(federation);
    const sections = Object.fromEntries(
        items.map(({ id }) => [
            id,
            React.createElement("input", { "aria-label": id }),
        ]),
    );
    t.after(async () => {
        await React.act(async () => root.unmount());
        container.remove();
    });
    await React.act(async () =>
        root.render(
            React.createElement(AdminLayout, {
                items,
                sections,
                saveDock: React.createElement("button", null, "Сохранить"),
            }),
        ),
    );
    return container;
}

function findLink(container: HTMLElement, label: string) {
    const link = Array.from(container.querySelectorAll("a")).find((item) =>
        item.textContent?.trim().startsWith(label),
    );
    assert.ok(link, label);
    return link;
}

function visibleInput(container: HTMLElement) {
    return Array.from(container.querySelectorAll("input")).find(
        (input) => !input.closest("[hidden]"),
    );
}

test("admin opens a legacy deep link and preserves which section is in history", async (t) => {
    const container = await openAdmin(
        t,
        "/admin?from=settings#test-applications",
    );
    assert.equal(
        container
            .querySelector(
                'nav[aria-label="Группы администрирования"] [aria-current="page"]',
            )
            ?.getAttribute("href"),
        "#users",
    );
    assert.equal(
        visibleInput(container)?.getAttribute("aria-label"),
        "test-applications",
    );

    await React.act(async () => findLink(container, "Диагностика").click());
    assert.equal(window.location.search, "?from=settings");
    assert.equal(window.location.hash, "#queue-dashboard");
    assert.equal(
        visibleInput(container)?.getAttribute("aria-label"),
        "queue-dashboard",
    );

    await React.act(async () => {
        window.history.replaceState(
            null,
            "",
            "/admin?from=settings#test-applications",
        );
        window.dispatchEvent(new PopStateEvent("popstate"));
    });
    assert.equal(
        visibleInput(container)?.getAttribute("aria-label"),
        "test-applications",
    );
});

test("returning to a visited admin section retains input and save action", async (t) => {
    const container = await openAdmin(t, "/admin#library-safety");
    const input = visibleInput(container);
    assert.ok(input);
    input.value = "unsaved draft";
    await React.act(async () => findLink(container, "Диагностика").click());
    assert.notEqual(visibleInput(container), input);
    assert.equal(container.querySelector("button")?.textContent, "Сохранить");

    await React.act(async () => findLink(container, "Медиатека").click());
    assert.equal(visibleInput(container), input);
    assert.equal(input.value, "unsaved draft");
    await React.act(async () => findLink(container, "Все разделы").click());
    assert.equal(window.location.hash, "");
});

test("disabled federation links fall back without mounting their settings", async (t) => {
    const container = await openAdmin(t, "/admin#federation");
    assert.equal(
        visibleInput(container)?.getAttribute("aria-label"),
        "playback-sources",
    );
    assert.equal(container.querySelector('a[href="#federation"]'), null);
});
