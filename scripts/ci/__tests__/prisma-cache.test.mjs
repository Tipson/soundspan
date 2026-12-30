import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { eligiblePlatform, prepareCache } from "../prisma-cache.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), "prisma-cache-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const lock = Buffer.from('{"synthetic":true}');
    const archive = gzipSync(Buffer.from("synthetic schema engine"));
    const cache = join(root, "cache");
    mkdirSync(cache);
    const lockPath = join(root, "package-lock.json");
    writeFileSync(lockPath, lock);
    const target = join(
        cache,
        "prisma/master/fixture-version/fixture-target/schema-engine",
    );
    let downloads = 0;
    const options = {
        lockPath,
        cache,
        lockHash: digest(lock),
        version: "fixture-version",
        target: "fixture-target",
        gzipHash: digest(archive),
        rawHash: digest(Buffer.from("synthetic schema engine")),
        eligible: true,
        download: async (path) => {
            downloads++;
            writeFileSync(path, archive);
        },
    };
    return { options, target, downloads: () => downloads };
}

test("verified engine and hashes are published in standard cache", async (t) => {
    const f = fixture(t);
    assert.equal(await prepareCache(f.options), "prepared");
    assert.equal(readFileSync(f.target, "utf8"), "synthetic schema engine");
    assert.equal(readFileSync(`${f.target}.sha256`, "utf8"), f.options.rawHash);
    assert.equal(
        readFileSync(`${f.target}.gz.sha256`, "utf8"),
        f.options.gzipHash,
    );
    assert.ok(statSync(f.target).mode & 0o111);
    assert.equal(f.downloads(), 1);
});

test("bad compressed or raw hash never publishes an engine", async (t) => {
    for (const field of ["gzipHash", "rawHash"]) {
        const f = fixture(t);
        f.options[field] = "0".repeat(64);
        await assert.rejects(prepareCache(f.options));
        assert.equal(existsSync(f.target), false);
    }
});

test("different lock or platform leaves normal install unchanged", async (t) => {
    for (const mismatch of ["lock", "platform"]) {
        const f = fixture(t);
        if (mismatch === "lock") f.options.lockHash = "0".repeat(64);
        else f.options.eligible = false;
        assert.equal(await prepareCache(f.options), "skipped");
        assert.equal(f.downloads(), 0);
        assert.equal(existsSync(f.target), false);
    }
});

test("platform classifier rejects other ABI, distro and overrides", () => {
    const host = {
        platform: "linux",
        arch: "x64",
        glibc: "2.36",
        os: "ID=debian\n",
        names: ["libssl.so.3"],
        overrides: false,
    };
    assert.equal(eligiblePlatform(host), true);
    for (const change of [
        { arch: "arm64" },
        { platform: "darwin" },
        { glibc: undefined },
        { os: "ID=alpine\n" },
        { names: ["libssl.so.1.1"] },
        { overrides: true },
    ]) {
        assert.equal(eligiblePlatform({ ...host, ...change }), false);
    }
});
