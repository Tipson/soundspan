#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const PROJECT_MAP_PATH = "docs/knowledge/project-map.json";
export const PROJECT_STATUS_PATH = "docs/knowledge/PROJECT_STATUS.md";

const COMPONENT_KINDS = new Set([
    "application",
    "service",
    "datastore",
    "package",
    "external",
]);
const DEPENDENCY_SOURCES = new Set(["architecture", "code", "owner"]);
const COMPONENT_KIND_LABELS = {
    application: "приложение",
    service: "сервис",
    datastore: "хранилище",
    package: "пакет",
    external: "внешний",
};
const DEPENDENCY_KIND_LABELS = {
    http: "HTTP",
    "http+websocket": "HTTP + WebSocket",
    https: "HTTPS",
    database: "база данных",
    "cache-queue": "кэш и очереди",
    queue: "очередь",
    "optional-http": "HTTP (опционально)",
    package: "пакет",
};
const DEPENDENCY_SOURCE_LABELS = {
    architecture: "архитектура",
    code: "код",
    owner: "владелец",
};

function normalizePath(value) {
    return value
        .split(path.sep)
        .join("/")
        .replace(/^\.\//, "")
        .replace(/\/$/, "");
}

function escapeTableCell(value) {
    return String(value).replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ");
}

function escapeMermaidText(value) {
    return String(value)
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll(/\r?\n/g, " ");
}

export function loadProjectMap(repoRoot) {
    const mapPath = path.join(repoRoot, PROJECT_MAP_PATH);
    let content;
    try {
        content = fs.readFileSync(mapPath, "utf8");
    } catch (error) {
        throw new Error(
            `Не удалось прочитать ${PROJECT_MAP_PATH}: ${error.message}`,
        );
    }
    try {
        return JSON.parse(content);
    } catch (error) {
        throw new Error(
            `Повреждён JSON в ${PROJECT_MAP_PATH}: ${error.message}`,
        );
    }
}

export function requiredComponentPaths(repoRoot) {
    const required = [];
    for (const root of ["backend", "frontend", "mobile"]) {
        if (fs.existsSync(path.join(repoRoot, root))) {
            required.push(root);
        }
    }
    for (const group of ["services", "packages"]) {
        const directory = path.join(repoRoot, group);
        if (!fs.existsSync(directory)) {
            continue;
        }
        for (const entry of fs.readdirSync(directory, {
            withFileTypes: true,
        })) {
            if (
                entry.isDirectory() &&
                !entry.name.startsWith(".") &&
                entry.name !== "__pycache__"
            ) {
                required.push(`${group}/${entry.name}`);
            }
        }
    }
    return required.sort();
}

export function validateProjectMap(repoRoot, projectMap) {
    const errors = [];
    if (!projectMap || typeof projectMap !== "object") {
        return ["project-map.json должен содержать JSON-объект."];
    }
    if (projectMap.schemaVersion !== 1) {
        errors.push("schemaVersion должен быть равен 1.");
    }
    if (!Array.isArray(projectMap.components)) {
        errors.push("components должен быть массивом.");
    }
    if (!Array.isArray(projectMap.dependencies)) {
        errors.push("dependencies должен быть массивом.");
    }
    if (errors.length > 0) {
        return errors;
    }

    const componentIds = new Set();
    const componentPaths = new Set();
    for (const [index, component] of projectMap.components.entries()) {
        const label = `components[${index}]`;
        if (!component || typeof component !== "object") {
            errors.push(`${label}: ожидается объект.`);
            continue;
        }
        for (const field of ["id", "name", "kind", "responsibility"]) {
            if (
                typeof component[field] !== "string" ||
                component[field].trim().length === 0
            ) {
                errors.push(`${label}: поле ${field} обязательно.`);
            }
        }
        if (typeof component.id === "string") {
            if (!/^[a-z0-9][a-z0-9-]*$/.test(component.id)) {
                errors.push(
                    `${label}: id должен состоять из строчных латинских букв, цифр и дефиса.`,
                );
            }
            if (componentIds.has(component.id)) {
                errors.push(`Duplicate id: ${component.id}`);
            }
            componentIds.add(component.id);
        }
        if (component.kind && !COMPONENT_KINDS.has(component.kind)) {
            errors.push(`${label}: неизвестный kind ${component.kind}.`);
        }
        if (component.path !== undefined && component.path !== null) {
            if (
                typeof component.path !== "string" ||
                component.path.trim().length === 0
            ) {
                errors.push(`${label}: path должен быть непустой строкой.`);
                continue;
            }
            const normalizedPath = normalizePath(component.path);
            const resolvedPath = path.resolve(repoRoot, normalizedPath);
            const relativePath = path.relative(repoRoot, resolvedPath);
            if (
                relativePath.startsWith("..") ||
                path.isAbsolute(relativePath)
            ) {
                errors.push(
                    `${label}: path выходит за пределы репозитория: ${component.path}.`,
                );
                continue;
            }
            if (!fs.existsSync(resolvedPath)) {
                errors.push(`${label}: path does not exist: ${component.path}`);
            }
            if (componentPaths.has(normalizedPath)) {
                errors.push(
                    `${label}: path уже используется другим компонентом: ${component.path}.`,
                );
            }
            componentPaths.add(normalizedPath);
        } else if (
            typeof component.kind === "string" &&
            ["application", "service", "package"].includes(component.kind)
        ) {
            errors.push(
                `${label}: внутренний компонент должен указывать path.`,
            );
        }
    }

    for (const requiredPath of requiredComponentPaths(repoRoot)) {
        if (!componentPaths.has(requiredPath)) {
            errors.push(
                `Область репозитория "${requiredPath}" не описана в project-map.json; добавьте компонент с таким path.`,
            );
        }
    }

    for (const [index, dependency] of projectMap.dependencies.entries()) {
        const label = `dependencies[${index}]`;
        if (!dependency || typeof dependency !== "object") {
            errors.push(`${label}: ожидается объект.`);
            continue;
        }
        for (const field of ["from", "to", "kind"]) {
            if (
                typeof dependency[field] !== "string" ||
                dependency[field].trim().length === 0
            ) {
                errors.push(`${label}: поле ${field} обязательно.`);
            }
        }
        if (
            typeof dependency.from === "string" &&
            !componentIds.has(dependency.from)
        ) {
            errors.push(`${label}: unknown source "${dependency.from}"`);
        }
        if (
            typeof dependency.to === "string" &&
            !componentIds.has(dependency.to)
        ) {
            errors.push(`${label}: unknown target "${dependency.to}"`);
        }
        if (
            typeof dependency.from === "string" &&
            dependency.from === dependency.to
        ) {
            errors.push(`${label}: компонент не может зависеть от себя.`);
        }
        if (
            dependency.source !== undefined &&
            !DEPENDENCY_SOURCES.has(dependency.source)
        ) {
            errors.push(
                `${label}: неизвестный source ${dependency.source}; допустимы architecture, code или owner.`,
            );
        }
    }
    return errors;
}

export function renderProjectStatus(projectMap) {
    const componentOrder = new Map(
        projectMap.components.map((component, index) => [component.id, index]),
    );
    const sortedDependencies = [...projectMap.dependencies].sort(
        (left, right) =>
            (componentOrder.get(left.from) ?? 0) -
                (componentOrder.get(right.from) ?? 0) ||
            (componentOrder.get(left.to) ?? 0) -
                (componentOrder.get(right.to) ?? 0) ||
            left.kind.localeCompare(right.kind),
    );

    const lines = [
        "# Статус проекта",
        "",
        "<!-- Сгенерировано из `docs/knowledge/project-map.json` командой `npm run project:status`. Не редактировать вручную. -->",
        "",
        "Страница собирает компоненты и зафиксированные зависимости проекта.",
        "Факты о текущем выпуске, проверке и работе сервера остаются в",
        "[STATE](STATE.md) и датированных [release notes](../release-notes/).",
        "",
        "## Компоненты",
        "",
        "| ID | Компонент | Тип | Где | Ответственность |",
        "| --- | --- | --- | --- | --- |",
    ];
    for (const component of projectMap.components) {
        const where =
            component.path === undefined || component.path === null
                ? "—"
                : `\`${normalizePath(component.path)}\``;
        lines.push(
            `| \`${escapeTableCell(component.id)}\` | ${escapeTableCell(component.name)} | ${escapeTableCell(COMPONENT_KIND_LABELS[component.kind] ?? component.kind)} | ${where} | ${escapeTableCell(component.responsibility)} |`,
        );
    }

    lines.push("", "## Зависимости", "", "```mermaid", "flowchart LR");
    for (const [index, component] of projectMap.components.entries()) {
        lines.push(`    c${index}["${escapeMermaidText(component.name)}"]`);
    }
    for (const dependency of sortedDependencies) {
        const fromIndex = componentOrder.get(dependency.from);
        const toIndex = componentOrder.get(dependency.to);
        const connector = dependency.kind === "optional-http" ? "-.->" : "-->";
        const kindLabel =
            DEPENDENCY_KIND_LABELS[dependency.kind] ?? dependency.kind;
        lines.push(
            `    c${fromIndex} ${connector}|"${escapeMermaidText(kindLabel)}"| c${toIndex}`,
        );
    }
    lines.push(
        "```",
        "",
        "| От | К | Тип | Основание | Пояснение |",
        "| --- | --- | --- | --- | --- |",
    );
    for (const dependency of sortedDependencies) {
        const fromName =
            projectMap.components.find(
                (component) => component.id === dependency.from,
            )?.name ?? dependency.from;
        const toName =
            projectMap.components.find(
                (component) => component.id === dependency.to,
            )?.name ?? dependency.to;
        const sourceLabel = dependency.source
            ? (DEPENDENCY_SOURCE_LABELS[dependency.source] ?? dependency.source)
            : "—";
        lines.push(
            `| ${escapeTableCell(fromName)} | ${escapeTableCell(toName)} | ${escapeTableCell(DEPENDENCY_KIND_LABELS[dependency.kind] ?? dependency.kind)} | ${escapeTableCell(sourceLabel)} | ${escapeTableCell(dependency.note ?? "—")} |`,
        );
    }

    lines.push(
        "",
        "## Как обновлять",
        "",
        "- Изменились компонент или зависимость — правьте `docs/knowledge/project-map.json` и запустите `npm run project:status`.",
        '- Если владелец сказал, что что-то зависит от чего-то, добавьте ребро `from → to` с `"source": "owner"`; если это меняет архитектурное решение, обновите [DECISIONS](DECISIONS.md).',
        "- `npm run project:status:check` запускается в CI и падает, если этот файл разошёлся с реестром.",
        "- Живое состояние и границы проверки: [STATE](STATE.md), [CHANGELOG](../../CHANGELOG.md), [Архитектура](../ARCHITECTURE.md), [Release notes](../release-notes/).",
        "",
    );
    return `${lines.join("\n").trimEnd()}\n`;
}

export function generateProjectStatus(repoRoot) {
    const projectMap = loadProjectMap(repoRoot);
    const errors = validateProjectMap(repoRoot, projectMap);
    if (errors.length > 0) {
        throw new Error(errors.join("\n"));
    }
    return renderProjectStatus(projectMap);
}

function parseArguments(argv) {
    let check = false;
    let root = process.cwd();
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (argument === "--check") {
            check = true;
            continue;
        }
        if (argument === "--root") {
            const value = argv[index + 1];
            if (!value || value.startsWith("--")) {
                throw new Error("Для --root нужен путь к репозиторию.");
            }
            root = path.resolve(value);
            index += 1;
            continue;
        }
        throw new Error(`Неизвестный аргумент: ${argument}`);
    }
    return { check, root };
}

function runCli() {
    let options;
    try {
        options = parseArguments(process.argv.slice(2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
        return;
    }
    try {
        const output = generateProjectStatus(options.root);
        const statusPath = path.join(options.root, PROJECT_STATUS_PATH);
        if (options.check) {
            const current = fs.existsSync(statusPath)
                ? fs.readFileSync(statusPath, "utf8")
                : null;
            if (current !== output) {
                console.error(
                    "Project status is stale. Run `npm run project:status` and commit the result.",
                );
                process.exitCode = 1;
                return;
            }
            console.log(`${PROJECT_STATUS_PATH} is up to date.`);
            return;
        }
        fs.mkdirSync(path.dirname(statusPath), { recursive: true });
        fs.writeFileSync(statusPath, output, "utf8");
        console.log(`Wrote ${PROJECT_STATUS_PATH}.`);
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    runCli();
}
