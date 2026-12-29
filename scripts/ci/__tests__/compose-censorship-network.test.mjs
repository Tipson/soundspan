import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const base = "docker-compose.yml";
const analyzer = "censorship-analyzer";
const network = "censorship-internal";
const optIn = "docker-compose.censorship.yml";
const singleHost = "docker-compose.single-host.yml";
const singleHostOptIn = "docker-compose.censorship.single-host.yml";

function renderCompose(files, { worker = false, detection = false } = {}) {
    // CI uses the Docker plugin; a standalone Compose binary can also render
    // these same files without a daemon. Ignore the project's local .env.
    const composeBin = process.env.COMPOSE_CONFIG_BIN;
    const result = spawnSync(
        composeBin || "docker",
        [
            ...(composeBin ? [] : ["compose"]),
            "--env-file",
            "/dev/null",
            ...(worker ? ["--profile", "worker"] : []),
            ...files.flatMap((file) => ["-f", file]),
            "config",
            "--format",
            "json",
        ],
        {
            cwd: repoRoot,
            encoding: "utf8",
            env: {
                PATH: process.env.PATH,
                DOCKER_HOST: "unix:///dev/null",
                ANALYSIS_SPOOL_PATH: "/synthetic/analysis-spool",
                ...(worker ? { BACKEND_PROCESS_ROLE: "api" } : {}),
                ...(detection
                    ? {
                          CENSORSHIP_DETECTION_ENABLED: "true",
                          CENSORSHIP_ANALYZER_URL: `http://${analyzer}:8000`,
                      }
                    : {}),
                INTERNAL_API_SECRET: "compose-check-internal-api-secret",
                MUSIC_PATH: "/synthetic/library",
                MUSIC_VOLUME_MARKER_PATH: "/synthetic/.music-volume",
                POSTGRES_PASSWORD: "compose-check-postgres-password",
                SESSION_SECRET: "compose-check-session-secret",
                SETTINGS_ENCRYPTION_KEY: "compose-check-settings-key",
                SOUNDSPAN_BIND_IP: "192.0.2.10",
                SOUNDSPAN_IMAGE_TAG: "main-deadbee",
                YTMUSIC_DATA_PATH: "/synthetic/ytmusic",
            },
        },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
}

function networkOptions(networks) {
    // Compose can render an unconfigured attachment as either null or {}.
    return Object.fromEntries(
        Object.entries(networks).map(([name, options]) => [
            name,
            options ?? {},
        ]),
    );
}

const layouts = [
    { name: "combined split", files: [base] },
    { name: "separate split worker", files: [base], worker: true },
    {
        name: "single-host split",
        files: [base, singleHost],
        worker: true,
        hardened: true,
    },
    {
        name: "single-host split with prebuilt app images",
        files: [base, "docker-compose.images.yml", singleHost],
        worker: true,
        hardened: true,
    },
];

for (const { name, files, worker, hardened } of layouts) {
    test(`${name}: opt-in analyzer shares only a dedicated internal network with its callers`, () => {
        const original = renderCompose(files, { worker });
        const config = renderCompose(
            [...files, optIn, ...(hardened ? [singleHostOptIn] : [])],
            { worker, detection: true },
        );
        const sidecar = config.services[analyzer];
        assert.deepEqual(Object.keys(sidecar.networks), [network]);
        assert.equal(config.networks[network].internal, true);
        assert.notEqual(config.networks[network].external, true);
        assert.deepEqual(sidecar.ports ?? [], []);
        assert.equal(
            sidecar.volumes.find(({ target }) => target === "/music").read_only,
            true,
        );
        assert.deepEqual(
            Object.keys(config.services).sort(),
            [...Object.keys(original.services), analyzer].sort(),
        );

        const callers = worker ? ["backend", "backend-worker"] : ["backend"];
        assert.deepEqual(
            Object.entries(config.services)
                .filter(([, service]) =>
                    Object.hasOwn(service.networks, network),
                )
                .map(([service]) => service)
                .sort(),
            [...callers, analyzer].sort(),
        );
        for (const caller of callers) {
            const { [network]: _, ...existing } =
                config.services[caller].networks;
            assert.deepEqual(
                networkOptions(existing),
                networkOptions(original.services[caller].networks),
            );
            const env = config.services[caller].environment;
            assert.equal(env.CENSORSHIP_DETECTION_ENABLED, "true");
            assert.equal(env.CENSORSHIP_AUTOSCAN_ENABLED, "false");
            assert.equal(
                env.CENSORSHIP_ANALYZER_URL,
                `http://${analyzer}:8000`,
            );
        }

        if (hardened) {
            const apiDraftMount = config.services.backend.volumes.find(
                ({ target }) => target === "/music/.track-audio",
            );
            assert.equal(apiDraftMount.source, "track_audio");
            assert.notEqual(apiDraftMount.read_only, true);
            for (const caller of ["backend-worker", analyzer]) {
                const draftMount = config.services[caller].volumes.find(
                    ({ target }) => target === "/music/.track-audio",
                );
                assert.equal(draftMount.source, "track_audio");
                assert.equal(draftMount.read_only, true);
            }
        }
    });
}

test("base split and AIO omit the analyzer and keep both flags off", () => {
    for (const [file, worker, callers] of [
        [base, true, ["backend", "backend-worker"]],
        ["docker-compose.aio.yml", false, ["soundspan"]],
    ]) {
        const config = renderCompose([file], { worker });
        assert.equal(config.services[analyzer], undefined);
        assert.equal(config.networks[network], undefined);
        for (const caller of callers) {
            const env = config.services[caller].environment;
            assert.equal(env.CENSORSHIP_DETECTION_ENABLED, "false");
            assert.equal(env.CENSORSHIP_AUTOSCAN_ENABLED, "false");
        }
    }
});
