import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resolveProxyTimeoutMs } from "../../lib/apiProxy";
import customProxy from "../../server-proxy";

describe("resolveProxyTimeoutMs", () => {
    test("both proxies reserve time for bounded draft writes", () => {
        for (const timeout of [
            resolveProxyTimeoutMs,
            customProxy.resolveProxyTimeoutMs,
        ]) {
            assert.equal(
                timeout("/api/track-audio/library/track-1/draft", {}),
                90_000,
            );
            assert.equal(
                timeout("/api/track-audio/yandex/42/draft/youtube", {}),
                90_000,
            );
            assert.equal(
                timeout("/api/track-audio/yandex/42/draft/youtube/other", {}),
                20_000,
            );
            assert.equal(
                timeout("/api/track-audio/library/track-1/manage", {}),
                20_000,
            );
            assert.equal(
                timeout("/api/track-audio/library/track-1/draft/other", {}),
                20_000,
            );
        }
    });
    test("allows music source streams the same media header deadline", () => {
        assert.equal(
            resolveProxyTimeoutMs("api/music-sources/leases/abc/stream", {}),
            125_000,
        );
    });
    test("uses default timeout for non-import requests", () => {
        const timeoutMs = resolveProxyTimeoutMs("api/library", {});
        assert.equal(timeoutMs, 20_000);
    });

    test("respects global proxy timeout override for non-import requests", () => {
        const timeoutMs = resolveProxyTimeoutMs("api/library", {
            PROXY_REQUEST_TIMEOUT_MS: "35000",
        });
        assert.equal(timeoutMs, 35_000);
    });

    test("uses longer default timeout for import preview route", () => {
        const timeoutMs = resolveProxyTimeoutMs("api/import/preview", {});
        assert.equal(timeoutMs, 150_000);
    });

    test("allows cold personal mixes to finish bounded catalog and radio probes", () => {
        assert.equal(
            resolveProxyTimeoutMs("api/personalized/daily-mixes", {}),
            65_000,
        );
        assert.equal(
            resolveProxyTimeoutMs("api/personalized/daily-mixes-extra", {}),
            20_000,
        );
    });

    test("keeps media streams alive beyond the backend 120-second budget", () => {
        assert.equal(
            resolveProxyTimeoutMs("api/ytmusic/stream-public/kXYiU_JCYtU", {}),
            125_000,
        );
        assert.equal(
            resolveProxyTimeoutMs("api/ytmusic/stream/kXYiU_JCYtU", {}),
            125_000,
        );
        assert.equal(
            resolveProxyTimeoutMs("api/youtube/stream/kXYiU_JCYtU", {}),
            125_000,
        );
    });

    test("lets unavailable-track recovery finish its bounded alternate probes", () => {
        assert.equal(
            resolveProxyTimeoutMs("api/ytmusic/recover-unavailable", {}),
            90_000,
        );
        assert.equal(
            resolveProxyTimeoutMs("/API/YTMusic/Recover-Unavailable/", {}),
            90_000,
        );
        assert.equal(
            resolveProxyTimeoutMs("api/ytmusic/recover-unavailable-extra", {}),
            20_000,
        );
    });

    test("respects import preview specific timeout override", () => {
        const timeoutMs = resolveProxyTimeoutMs("/api/import/preview", {
            PROXY_REQUEST_TIMEOUT_MS: "20000",
            PROXY_IMPORT_PREVIEW_TIMEOUT_MS: "120000",
        });
        assert.equal(timeoutMs, 120_000);
    });

    test("uses import preview timeout when route has trailing slash", () => {
        const timeoutMs = resolveProxyTimeoutMs("/api/import/preview/", {});
        assert.equal(timeoutMs, 150_000);
    });

    test("falls back to defaults when env timeout values are invalid", () => {
        const timeoutMs = resolveProxyTimeoutMs("api/library", {
            PROXY_REQUEST_TIMEOUT_MS: "invalid",
        });
        assert.equal(timeoutMs, 20_000);
    });

    test("falls back to max(global, import default) when import override is invalid", () => {
        const timeoutMs = resolveProxyTimeoutMs("api/import/preview", {
            PROXY_REQUEST_TIMEOUT_MS: "120000",
            PROXY_IMPORT_PREVIEW_TIMEOUT_MS: "invalid",
        });
        assert.equal(timeoutMs, 150_000);
    });
});
