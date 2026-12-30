import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import {
    eligiblePlatform,
    prepareCache,
} from "../../../backend/scripts/prisma-cache.mjs";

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
    mkdirSync(join(cache, "prisma/master/fixture-version/fixture-target"), {
        recursive: true,
    });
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

function seedCachedArtifacts(f, { raw, gzip, executable = true } = {}) {
    const rawBytes = raw ?? Buffer.from("synthetic schema engine");
    const gzipBytes = gzip ?? gzipSync(rawBytes);
    writeFileSync(f.target, rawBytes, { mode: executable ? 0o700 : 0o600 });
    writeFileSync(`${f.target}.sha256`, digest(rawBytes));
    writeFileSync(`${f.target}.gz.sha256`, digest(gzipBytes));
    return { rawBytes, gzipBytes };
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

test("preparation stages beside the engine and removes its temporary directory", async (t) => {
    const f = fixture(t);
    let temporary;
    f.options.download = async (path) => {
        temporary = dirname(path);
        writeFileSync(path, gzipSync(Buffer.from("synthetic schema engine")));
    };

    assert.equal(await prepareCache(f.options), "prepared");
    assert.equal(dirname(temporary), dirname(f.target));
    assert.match(basename(temporary), /^\.prisma-prep-/);
    assert.equal(existsSync(temporary), false);
});

test("bad compressed or raw hash never publishes an engine", async (t) => {
    for (const field of ["gzipHash", "rawHash"]) {
        const f = fixture(t);
        f.options[field] = "0".repeat(64);
        await assert.rejects(prepareCache(f.options));
        assert.equal(existsSync(f.target), false);
    }
});

test("verified cached engine and sidecars skip download", async (t) => {
    const f = fixture(t);
    seedCachedArtifacts(f);

    assert.equal(await prepareCache(f.options), "cached");
    assert.equal(f.downloads(), 0);
});

test("corrupt cache artifacts resume preparation and publish verified files", async (t) => {
    for (const corruption of [
        "binary",
        "missing-raw-checksum",
        "noncanonical-raw-checksum",
        "bad-gzip-checksum",
        "not-executable",
    ]) {
        const f = fixture(t);
        const { rawBytes, gzipBytes } = seedCachedArtifacts(f);
        if (corruption === "binary") writeFileSync(f.target, "corrupt engine");
        if (corruption === "missing-raw-checksum") rmSync(`${f.target}.sha256`);
        if (corruption === "noncanonical-raw-checksum")
            writeFileSync(`${f.target}.sha256`, `${f.options.rawHash}\n`);
        if (corruption === "bad-gzip-checksum")
            writeFileSync(`${f.target}.gz.sha256`, "0".repeat(64));
        if (corruption === "not-executable") chmodSync(f.target, 0o600);

        assert.equal(await prepareCache(f.options), "prepared", corruption);
        assert.equal(f.downloads(), 1, corruption);
        assert.deepEqual(readFileSync(f.target), rawBytes, corruption);
        assert.equal(
            readFileSync(`${f.target}.sha256`, "utf8"),
            digest(rawBytes),
            corruption,
        );
        assert.equal(
            readFileSync(`${f.target}.gz.sha256`, "utf8"),
            digest(gzipBytes),
            corruption,
        );
        assert.ok(statSync(f.target).mode & 0o111, corruption);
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
