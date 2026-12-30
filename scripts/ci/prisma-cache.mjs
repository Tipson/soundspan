import { createHash } from "node:crypto";
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const version = "e922089b7d7502aff4249d5da3420f6fa55fc6ad";
const target = "debian-openssl-3.0.x";
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

export async function prepareCache({
    lockPath,
    lockHash,
    cache,
    version,
    target,
    gzipHash,
    rawHash,
    eligible,
    download,
}) {
    if (!eligible || sha256(readFileSync(lockPath)) !== lockHash)
        return "skipped";
    const temporary = mkdtempSync(join(cache, "prisma-prep-"));
    try {
        const compressed = join(temporary, "engine.gz");
        await download(compressed);
        const gzip = readFileSync(compressed);
        if (sha256(gzip) !== gzipHash)
            throw new Error("gzip checksum mismatch");
        const raw = gunzipSync(gzip, { maxOutputLength: 150 * 1024 * 1024 });
        if (sha256(raw) !== rawHash)
            throw new Error("engine checksum mismatch");
        const destination = join(cache, "prisma", "master", version, target);
        mkdirSync(destination, { recursive: true, mode: 0o700 });
        const engine = join(temporary, "schema-engine");
        writeFileSync(engine, raw, { mode: 0o700 });
        chmodSync(engine, 0o700);
        writeFileSync(join(temporary, "schema-engine.sha256"), rawHash, {
            mode: 0o600,
        });
        writeFileSync(join(temporary, "schema-engine.gz.sha256"), gzipHash, {
            mode: 0o600,
        });
        for (const name of [
            "schema-engine.sha256",
            "schema-engine.gz.sha256",
            "schema-engine",
        ]) {
            renameSync(join(temporary, name), join(destination, name));
        }
        return "prepared";
    } finally {
        rmSync(temporary, { recursive: true, force: true });
    }
}

export function eligiblePlatform({
    platform,
    arch,
    glibc,
    os,
    names,
    overrides,
}) {
    return (
        platform === "linux" &&
        arch === "x64" &&
        Boolean(glibc) &&
        !overrides &&
        /^ID="?(debian|ubuntu)"?$/m.test(os) &&
        names.find(
            (name) =>
                name.startsWith("libssl.so.") &&
                !name.startsWith("libssl.so.0"),
        ) === "libssl.so.3"
    );
}

function eligibleHost() {
    try {
        const os = readFileSync("/etc/os-release", "utf8");
        const names = readdirSync("/usr/lib/x86_64-linux-gnu");
        return eligiblePlatform({
            platform: process.platform,
            arch: process.arch,
            glibc: process.report.getReport().header.glibcVersionRuntime,
            os,
            names,
            overrides: Boolean(
                process.env.PRISMA_CLI_BINARY_TARGETS ||
                process.env.BINARY_DOWNLOAD_VERSION ||
                process.env.PRISMA_SCHEMA_ENGINE_BINARY,
            ),
        });
    } catch {
        return false;
    }
}

async function main() {
    const cache = process.env.XDG_CACHE_HOME;
    if (!cache) throw new Error("missing private cache");
    const result = await prepareCache({
        lockPath: "backend/package-lock.json",
        lockHash:
            "c91c8946cd787af456c0436ac3851a14ca9bd13387b2a6454c6546e60fb4519e",
        cache,
        version,
        target,
        eligible: eligibleHost(),
        gzipHash:
            "13ecc9972c01ea556112bb9feeace849e56bd7e74386510fc2ddd3105064e154",
        rawHash:
            "6a516632d085842ec5a31a6a9e81f39feea3963ec4574f54f62886e4403f6b53",
        download: async (path) => {
            const url = `https://binaries.prisma.sh/all_commits/${version}/${target}/schema-engine.gz`;
            const result = spawnSync(
                "curl",
                [
                    "--disable",
                    "--fail",
                    "--silent",
                    "--show-error",
                    "--proto",
                    "=https",
                    "--connect-timeout",
                    "20",
                    "--max-time",
                    "180",
                    "--retry",
                    "2",
                    "--retry-delay",
                    "2",
                    "--retry-max-time",
                    "240",
                    "--max-filesize",
                    "100M",
                    "--output",
                    path,
                    url,
                ],
                { stdio: "ignore", timeout: 250000 },
            );
            if (result.status !== 0) throw new Error("download failed");
        },
    });
    console.log(`Setup: prisma-cache ${result}`);
}

if (
    process.argv[1] &&
    resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
    main().catch(() => {
        console.error("Setup: prisma-cache failed");
        process.exitCode = 1;
    });
}
