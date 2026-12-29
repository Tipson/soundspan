import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const root = process.argv[2];

try {
    if (!root || process.platform !== "linux")
        throw new Error("unsupported platform");
    const lock = JSON.parse(
        readFileSync(join(root, "package-lock.json"), "utf8"),
    );
    const name = `@typescript/typescript-linux-${process.arch}`;
    const typescript = lock.packages?.["node_modules/typescript"];
    const entry = lock.packages?.[`node_modules/${name}`];
    if (
        ![2, 3].includes(lock.lockfileVersion) ||
        !entry ||
        entry.optional !== true ||
        !entry.os?.includes("linux") ||
        !entry.cpu?.includes(process.arch) ||
        typeof entry.version !== "string" ||
        typescript?.optionalDependencies?.[name] !== entry.version ||
        typeof entry.integrity !== "string" ||
        !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity) ||
        Buffer.from(entry.integrity.slice(7), "base64").toString("base64") !==
            entry.integrity.slice(7) ||
        typeof entry.resolved !== "string" ||
        !entry.resolved.startsWith("https://")
    )
        throw new Error("native package is not pinned for this platform");

    function installed() {
        let manifest;
        try {
            manifest = JSON.parse(
                readFileSync(
                    join(root, "node_modules", name, "package.json"),
                    "utf8",
                ),
            );
        } catch (error) {
            if (error.code === "ENOENT") return false;
            throw error;
        }
        if (manifest.name !== name || manifest.version !== entry.version)
            throw new Error("native manifest mismatch");
        return true;
    }

    if (!installed()) {
        console.log("Setup: contract-native recovery=attempt");
        const result = spawnSync(
            "npm",
            ["--prefix", root, "ci", "--include=optional", "--prefer-online"],
            { stdio: "ignore", timeout: 420000 },
        );
        if (result.status !== 0 || !installed())
            throw new Error("native recovery failed");
        console.log("Setup: contract-native recovery=restored");
    }
} catch {
    console.error("Setup: contract native check failed");
    process.exitCode = 1;
}
