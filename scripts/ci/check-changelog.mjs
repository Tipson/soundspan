#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const BEHAVIOR_PREFIXES = [
    "backend/src/",
    "frontend/app/",
    "frontend/components/",
    "frontend/features/",
    "frontend/lib/",
    "frontend/hooks/",
    "mobile/lib/",
    "services/",
];
const BEHAVIOR_FILES = new Set([
    "frontend/server.js",
    "frontend/server-proxy.js",
    "frontend/next.config.js",
    "frontend/next.config.mjs",
    "frontend/next.config.ts",
    "frontend/middleware.ts",
]);
const TEST_PATH_PATTERNS = [
    /(^|\/)__tests__\//,
    /(^|\/)tests?\//,
    /(^|\/)test_[^/]+\.py$/,
    /\.(test|spec)\.(?:[cm]?[jt]sx?)$/,
    /_test\.dart$/,
];

function normalizeRepoPath(filePath) {
    return filePath.split("\\").join("/").replace(/^\.\//, "");
}

export function isBehaviorPath(filePath) {
    const normalized = normalizeRepoPath(filePath);
    if (!normalized || /\.(md|mdx)$/i.test(normalized)) {
        return false;
    }
    if (TEST_PATH_PATTERNS.some((pattern) => pattern.test(normalized))) {
        return false;
    }
    if (BEHAVIOR_FILES.has(normalized)) {
        return true;
    }
    return BEHAVIOR_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function hasAddedChangelogBullet(changelogDiff) {
    return changelogDiff
        .split(/\r?\n/)
        .some(
            (line) =>
                !line.startsWith("+++") &&
                /^\+[ \t]*(?:[-*]|\d+\.)[ \t]+\S/.test(line),
        );
}

export function evaluateChangelogChange(changedFiles, changelogDiff = "") {
    const behaviorFiles = changedFiles
        .map(normalizeRepoPath)
        .filter(isBehaviorPath)
        .sort();
    if (behaviorFiles.length === 0) {
        return { ok: true, behaviorFiles };
    }
    return {
        ok: hasAddedChangelogBullet(changelogDiff),
        behaviorFiles,
    };
}

function runGit(args) {
    const result = spawnSync("git", args, {
        cwd: process.cwd(),
        encoding: "utf8",
    });
    if (result.error) {
        throw new Error(`Failed to run git: ${result.error.message}`);
    }
    if (result.status !== 0) {
        throw new Error(
            (result.stderr ?? "").trim() ||
                `git ${args.join(" ")} failed with exit ${result.status}`,
        );
    }
    return result.stdout ?? "";
}

function parseArguments(argv) {
    const options = { head: "HEAD" };
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (argument !== "--base" && argument !== "--head") {
            throw new Error(`Unknown argument: ${argument}`);
        }
        const value = argv[index + 1];
        if (!value || value.startsWith("--")) {
            throw new Error(`Missing value for ${argument}.`);
        }
        options[argument.slice(2)] = value;
        index += 1;
    }
    if (!options.base) {
        throw new Error(
            "Usage: node scripts/ci/check-changelog.mjs --base <git-ref> [--head <git-ref>]",
        );
    }
    return options;
}

function runCli() {
    try {
        const { base, head } = parseArguments(process.argv.slice(2));
        const changedFiles = runGit([
            "diff",
            "--name-only",
            "--diff-filter=ACDMRTUXB",
            base,
            head,
        ])
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
        const behaviorFiles = changedFiles.filter(isBehaviorPath);
        let changelogDiff = "";
        if (behaviorFiles.length > 0) {
            changelogDiff = runGit([
                "diff",
                "--unified=0",
                "--no-color",
                base,
                head,
                "--",
                "CHANGELOG.md",
            ]);
        }
        const result = evaluateChangelogChange(changedFiles, changelogDiff);
        if (result.ok) {
            console.log(
                result.behaviorFiles.length === 0
                    ? "Changelog check passed: no behavior-visible files changed."
                    : "Changelog check passed.",
            );
            return;
        }
        console.error(
            "Changelog check failed: behavior-visible files changed without a new entry in CHANGELOG.md:",
        );
        for (const file of result.behaviorFiles.slice(0, 20)) {
            console.error(`  ${file}`);
        }
        if (result.behaviorFiles.length > 20) {
            console.error(`  ...and ${result.behaviorFiles.length - 20} more`);
        }
        console.error(
            "Add a clear user-visible entry to CHANGELOG.md in the same change.",
        );
        process.exitCode = 1;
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
