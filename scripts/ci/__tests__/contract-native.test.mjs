import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import {
    mkdtempSync,
    mkdirSync,
    writeFileSync,
    readFileSync,
    rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const helper = resolve("scripts/ci/contract-native.mjs");
const name = `@typescript/typescript-linux-${process.arch}`;
const test = (title, fn) =>
    nodeTest(title, { skip: process.platform !== "linux" }, fn);

function fixture(
    t,
    {
        present = false,
        restore = true,
        invalid = false,
        unpinned = false,
        corrupt = false,
    } = {},
) {
    const root = mkdtempSync(join(tmpdir(), "contract-native-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const entry = {
        version: "7.0.2",
        optional: true,
        os: ["linux"],
        cpu: [process.arch],
        integrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
        resolved: "https://registry.npmjs.org/fixture.tgz",
    };
    const packages = {
        "node_modules/typescript": {
            version: "7.0.2",
            optionalDependencies: { [name]: "7.0.2" },
        },
        [`node_modules/${name}`]: entry,
    };
    if (invalid) entry.cpu = ["not-this-arch"];
    if (corrupt) entry.integrity = "sha512-broken";
    if (unpinned)
        delete packages["node_modules/typescript"].optionalDependencies[name];
    writeFileSync(
        join(root, "package-lock.json"),
        JSON.stringify({ lockfileVersion: 3, packages }),
    );
    const nativeDir = join(root, "node_modules", name);
    if (present) {
        mkdirSync(nativeDir, { recursive: true });
        writeFileSync(
            join(nativeDir, "package.json"),
            JSON.stringify({ name, version: "7.0.2" }),
        );
    }
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
        join(bin, "npm"),
        `#!/bin/sh\nprintf '%s\n' "$*" >> "$FIXTURE_CALLS"\n${restore ? 'mkdir -p "$FIXTURE_NATIVE"; printf \'%s\' "$FIXTURE_MANIFEST" > "$FIXTURE_NATIVE/package.json"' : ":"}\n`,
        { mode: 0o755 },
    );
    const calls = join(root, "calls");
    const run = () =>
        spawnSync(process.execPath, [helper, root], {
            encoding: "utf8",
            env: {
                ...process.env,
                PATH: `${bin}:${process.env.PATH}`,
                FIXTURE_CALLS: calls,
                FIXTURE_NATIVE: nativeDir,
                FIXTURE_MANIFEST: JSON.stringify({ name, version: "7.0.2" }),
            },
        });
    return { run, calls };
}

test("missing native is restored by exactly one lockfile install", (t) => {
    const f = fixture(t);
    const result = f.run();
    assert.equal(result.status, 0);
    assert.match(result.stdout, /contract-native recovery=attempt/);
    assert.match(result.stdout, /contract-native recovery=restored/);
    assert.match(
        readFileSync(f.calls, "utf8"),
        /^--prefix .* ci --include=optional --prefer-online\n$/,
    );
});

test("present native does not install again", (t) => {
    const f = fixture(t, { present: true });
    assert.equal(f.run().status, 0);
    assert.throws(() => readFileSync(f.calls));
});

test("still missing after one install fails", (t) => {
    const f = fixture(t, { restore: false });
    assert.notEqual(f.run().status, 0);
    assert.equal(readFileSync(f.calls, "utf8").trim().split("\n").length, 1);
});

test("incompatible lock entry fails without install", (t) => {
    const f = fixture(t, { invalid: true });
    assert.notEqual(f.run().status, 0);
    assert.throws(() => readFileSync(f.calls));
});

test("unreferenced lock entry fails without install", (t) => {
    const f = fixture(t, { unpinned: true });
    assert.notEqual(f.run().status, 0);
    assert.throws(() => readFileSync(f.calls));
});

test("corrupt integrity fails without install", (t) => {
    const f = fixture(t, { corrupt: true });
    assert.notEqual(f.run().status, 0);
    assert.throws(() => readFileSync(f.calls));
});
