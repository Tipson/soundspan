import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
    evaluateChangelogChange,
    hasAddedChangelogBullet,
    isBehaviorPath,
} from "../check-changelog.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const checker = path.join(repoRoot, "scripts/ci/check-changelog.mjs");

function sanitizedGitEnvironment() {
    const environment = { ...process.env };
    for (const key of Object.keys(environment)) {
        if (/^GIT_/.test(key)) {
            delete environment[key];
        }
    }
    environment.GIT_CONFIG_GLOBAL = "/dev/null";
    environment.GIT_CONFIG_SYSTEM = "/dev/null";
    return environment;
}

function runGit(root, args) {
    const result = spawnSync("git", args, {
        cwd: root,
        encoding: "utf8",
        env: sanitizedGitEnvironment(),
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout.trim();
}

function commit(root, message) {
    runGit(root, [
        "-c",
        "user.name=Soundspan Changelog Test",
        "-c",
        "user.email=changelog-test@soundspan.invalid",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "-m",
        message,
    ]);
    return runGit(root, ["rev-parse", "HEAD"]);
}

test("identifies behavior-visible paths but not tests, docs or tooling", () => {
    assert.equal(isBehaviorPath("backend/src/services/music.ts"), true);
    assert.equal(isBehaviorPath("frontend/features/player/view.tsx"), true);
    assert.equal(isBehaviorPath("mobile/lib/player.dart"), true);
    assert.equal(isBehaviorPath("services/ytmusic-streamer/app.py"), true);
    assert.equal(
        isBehaviorPath("backend/src/services/__tests__/music.test.ts"),
        false,
    );
    assert.equal(
        isBehaviorPath("services/ytmusic-streamer/tests/test_app.py"),
        false,
    );
    assert.equal(isBehaviorPath("frontend/tests/e2e/player.spec.ts"), false);
    assert.equal(isBehaviorPath("frontend/features/README.md"), false);
    assert.equal(isBehaviorPath("docs/knowledge/STATE.md"), false);
    assert.equal(
        isBehaviorPath("scripts/docs/generate-project-status.mjs"),
        false,
    );
    assert.equal(isBehaviorPath(".forgejo/workflows/soundspan-ci.yml"), false);
});

test("accepts only an added changelog entry for a behavior change", () => {
    const changedFiles = ["backend/src/services/music.ts"];
    assert.deepEqual(evaluateChangelogChange(changedFiles, ""), {
        ok: false,
        behaviorFiles: changedFiles,
    });
    assert.deepEqual(
        evaluateChangelogChange(changedFiles, "+- Clear change entry"),
        {
            ok: true,
            behaviorFiles: changedFiles,
        },
    );
    assert.equal(hasAddedChangelogBullet("+++ b/CHANGELOG.md\n"), false);
    assert.equal(
        hasAddedChangelogBullet(
            "+- Existing entry moved\n+- New visible entry",
        ),
        true,
    );
    assert.deepEqual(evaluateChangelogChange(["docs/KNOWLEDGE.md"], ""), {
        ok: true,
        behaviorFiles: [],
    });
});

test("fails a runtime change without a changelog entry and passes after one is added", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "changelog-check-"));
    try {
        runGit(root, ["init", "--initial-branch=dev"]);
        fs.mkdirSync(path.join(root, "backend/src"), { recursive: true });
        fs.writeFileSync(
            path.join(root, "CHANGELOG.md"),
            "# Changelog\n\n## Unreleased\n\n- Existing entry.\n",
        );
        fs.writeFileSync(
            path.join(root, "backend/src/example.ts"),
            "export const value = 1;\n",
        );
        runGit(root, ["add", "CHANGELOG.md", "backend/src/example.ts"]);
        const base = commit(root, "fixture base");

        fs.writeFileSync(
            path.join(root, "backend/src/example.ts"),
            "export const value = 2;\n",
        );
        runGit(root, ["add", "backend/src/example.ts"]);
        const runtimeOnly = commit(root, "runtime change without changelog");
        const failed = spawnSync(
            process.execPath,
            [checker, "--base", base, "--head", runtimeOnly],
            {
                cwd: root,
                encoding: "utf8",
                env: sanitizedGitEnvironment(),
            },
        );
        assert.equal(failed.status, 1);
        assert.match(failed.stderr, /backend\/src\/example\.ts/);
        assert.match(failed.stderr, /CHANGELOG\.md/);

        fs.writeFileSync(
            path.join(root, "CHANGELOG.md"),
            "# Changelog\n\n## Unreleased\n\n- Existing entry.\n- Make the example visible.\n",
        );
        runGit(root, ["add", "CHANGELOG.md"]);
        const withChangelog = commit(root, "add changelog entry");
        const passed = spawnSync(
            process.execPath,
            [checker, "--base", base, "--head", withChangelog],
            {
                cwd: root,
                encoding: "utf8",
                env: sanitizedGitEnvironment(),
            },
        );
        assert.equal(passed.status, 0, passed.stderr);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
