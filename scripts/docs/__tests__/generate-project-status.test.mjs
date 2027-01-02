import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
    generateProjectStatus,
    validateProjectMap,
} from "../generate-project-status.mjs";

function createFixture(overrides = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-status-"));
    for (const directory of [
        "backend",
        "docs/knowledge",
        "frontend",
        "mobile",
        "packages/example-contract",
        "services/example-service",
    ]) {
        fs.mkdirSync(path.join(root, directory), { recursive: true });
    }

    const projectMap = {
        schemaVersion: 1,
        components: [
            {
                id: "web",
                name: "Web-клиент",
                kind: "application",
                path: "frontend",
                responsibility: "Интерфейс",
            },
            {
                id: "api",
                name: "Backend API",
                kind: "service",
                path: "backend",
                responsibility: "API",
            },
            {
                id: "mobile-app",
                name: "Android-клиент",
                kind: "application",
                path: "mobile",
                responsibility: "Мобильный клиент",
            },
            {
                id: "example-service",
                name: "Example sidecar",
                kind: "service",
                path: "services/example-service",
                responsibility: "Пример sidecar",
            },
            {
                id: "example-contract",
                name: "Example contract",
                kind: "package",
                path: "packages/example-contract",
                responsibility: "Общий пакет",
            },
            {
                id: "external-api",
                name: "External API",
                kind: "external",
                responsibility: "Внешний сервис",
            },
        ],
        dependencies: [
            {
                from: "web",
                to: "api",
                kind: "http+websocket",
                source: "architecture",
                note: "Проксирование API",
            },
            {
                from: "example-service",
                to: "external-api",
                kind: "optional-http",
                source: "owner",
                note: "Необязательный резерв",
            },
            {
                from: "api",
                to: "example-contract",
                kind: "package",
                source: "code",
            },
        ],
        ...overrides,
    };
    fs.writeFileSync(
        path.join(root, "docs/knowledge/project-map.json"),
        `${JSON.stringify(projectMap, null, 4)}\n`,
    );
    return { root, projectMap };
}

function cleanup(root) {
    fs.rmSync(root, { recursive: true, force: true });
}

test("Python bytecode caches are not repository components", () => {
    const { root, projectMap } = createFixture();
    try {
        fs.mkdirSync(path.join(root, "services/__pycache__"));
        assert.deepEqual(validateProjectMap(root, projectMap), []);
    } finally {
        cleanup(root);
    }
});

test("renders the generated status from the project registry", () => {
    const { root } = createFixture();
    try {
        fs.mkdirSync(path.join(root, "docs/knowledge"), { recursive: true });
        const output = generateProjectStatus(root);

        assert.match(output, /^# Статус проекта$/m);
        assert.match(
            output,
            /Сгенерировано из `docs\/knowledge\/project-map\.json`/,
        );
        assert.match(
            output,
            /\| `web` \| Web-клиент \| приложение \| `frontend` \| Интерфейс \|/,
        );
        assert.match(output, /```mermaid\nflowchart LR\n/);
        assert.match(output, /c0 -->\|"HTTP \+ WebSocket"\| c1/);
        assert.match(output, /c3 -\.->\|"HTTP \(опционально\)"\| c5/);
        assert.match(output, /Необязательный резерв/);
        assert.match(output, /\| владелец \|/);
        assert.match(output, /STATE\.md/);
        assert.match(output, /npm run project:status/);
        assert.equal(output.includes("\r\n"), false);
    } finally {
        cleanup(root);
    }
});

test("rejects missing paths, duplicate ids and unresolved dependencies", () => {
    const { root, projectMap } = createFixture();
    try {
        const invalid = {
            ...projectMap,
            components: [
                ...projectMap.components,
                {
                    id: "api",
                    name: "Duplicate API",
                    kind: "service",
                    path: "backend",
                    responsibility: "Дубль",
                },
                {
                    id: "broken",
                    name: "Broken service",
                    kind: "service",
                    path: "services/does-not-exist",
                    responsibility: "Нет пути",
                },
            ],
            dependencies: [
                ...projectMap.dependencies,
                {
                    from: "web",
                    to: "missing-component",
                    kind: "http",
                },
            ],
        };

        const errors = validateProjectMap(root, invalid);

        assert.ok(errors.some((message) => message.includes("Duplicate id")));
        assert.ok(
            errors.some((message) =>
                message.includes("services/does-not-exist"),
            ),
        );
        assert.ok(
            errors.some((message) => message.includes("missing-component")),
        );
    } finally {
        cleanup(root);
    }
});

test("fails when a repository area is not represented in the registry", () => {
    const { root, projectMap } = createFixture();
    try {
        fs.mkdirSync(path.join(root, "services/unlisted-service"), {
            recursive: true,
        });

        const errors = validateProjectMap(root, projectMap);

        assert.ok(
            errors.some((message) =>
                message.includes("services/unlisted-service"),
            ),
        );
    } finally {
        cleanup(root);
    }
});
