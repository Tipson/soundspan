import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiClientCore } from "../../lib/api/core";
import { WithAudiobooks } from "../../lib/api/audiobooks";
import { WithMedia } from "../../lib/api/media";
import { WithPodcasts } from "../../lib/api/podcasts";
import { WithSettings } from "../../lib/api/settings";
import { WithYouTube } from "../../lib/api/youtube";
import { WithYtMusic } from "../../lib/api/ytmusic";
import {
    prepareFetchProxyAuthentication,
    prepareProxyAuthentication,
    readMediaAuthCookie,
} from "../../lib/media-auth";
import { AUTH_SESSION_CHANGE_KEY } from "../../lib/auth-offline-session";

GlobalRegistrator.register({ url: "https://soundspan.test/api/test" });

const MEDIA_AUTH_COOKIE_NAME = "soundspan_media_auth";
const ACCESS_TOKEN = "header.payload.signature";

class MediaClient extends WithMedia(ApiClientCore) {}
class SettingsClient extends WithSettings(ApiClientCore) {}
class AudioClient extends WithPodcasts(
    WithAudiobooks(WithYouTube(WithYtMusic(WithMedia(ApiClientCore)))),
) {}

function clearMediaAuthCookie(): void {
    document.cookie = `${MEDIA_AUTH_COOKIE_NAME}=; Path=/api; Max-Age=0; SameSite=Strict; Secure`;
}

beforeEach(() => {
    localStorage.clear();
    clearMediaAuthCookie();
});

after(async () => {
    clearMediaAuthCookie();
    await GlobalRegistrator.unregister();
});

test("access-token rotation mirrors only the current access token into the media cookie", () => {
    const client = new MediaClient("https://api.soundspan.test");

    client.setToken(ACCESS_TOKEN, "refresh-secret");
    assert.match(
        document.cookie,
        new RegExp(`${MEDIA_AUTH_COOKIE_NAME}=header\\.payload\\.signature`),
    );
    assert.doesNotMatch(document.cookie, /refresh-secret/);

    client.setToken("rotated.payload.signature", "refresh-rotated");
    assert.match(document.cookie, /rotated\.payload\.signature/);
    assert.doesNotMatch(document.cookie, /header\.payload\.signature/);

    client.clearToken();
    assert.equal(readMediaAuthCookie(document.cookie), null);
});

test("login and logout publish opaque cross-tab generations", () => {
    const client = new MediaClient("https://api.soundspan.test");

    client.setToken(ACCESS_TOKEN, "refresh-secret");
    const loginGeneration = localStorage.getItem(AUTH_SESSION_CHANGE_KEY);
    assert.ok(loginGeneration);
    assert.doesNotMatch(loginGeneration, /header|payload|signature|refresh/);

    client.clearToken();
    const logoutGeneration = localStorage.getItem(AUTH_SESSION_CHANGE_KEY);
    assert.ok(logoutGeneration);
    assert.notEqual(logoutGeneration, loginGeneration);
    assert.doesNotMatch(logoutGeneration, /header|payload|signature|refresh/);
});

test("a stored access token is mirrored into the media cookie when a browser session initializes", () => {
    localStorage.setItem("auth_token", ACCESS_TOKEN);

    const client = new MediaClient("https://api.soundspan.test");

    assert.equal(client.getToken(), ACCESS_TOKEN);
    assert.match(
        document.cookie,
        /soundspan_media_auth=header\.payload\.signature/,
    );
    client.clearToken();
});

test("YouTube draft import sends the selected recording to the existing track as an authenticated write", async (t) => {
    const client = new MediaClient("https://api.soundspan.test");
    client.setToken(ACCESS_TOKEN);
    const result = {
        draftId: "7ced2bb5-2299-43f9-b036-587cd5b50f27",
        publishedId: null,
    };
    const wire = t.mock.method(globalThis, "fetch", async () =>
        Response.json(result, { status: 201 }),
    );
    const selection = {
        videoId: "a1B2c3D4efG",
        duration: 225,
        expectedDraftId: null,
    };
    assert.deepEqual(
        await client.importYouTubeTrackAudio(
            { source: "yandex", trackId: "123" },
            selection,
            new AbortController().signal,
        ),
        result,
    );
    assert.equal(wire.mock.callCount(), 1);
    const [url, init] = wire.mock.calls[0]?.arguments ?? [];
    assert.equal(
        url,
        "https://api.soundspan.test/api/track-audio/yandex/123/draft/youtube",
    );
    assert.equal(init?.method, "POST");
    assert.equal(
        new Headers(init?.headers).get("authorization"),
        `Bearer ${ACCESS_TOKEN}`,
    );
    assert.equal(
        new Headers(init?.headers).get("content-type"),
        "application/json",
    );
    assert.deepEqual(JSON.parse(String(init?.body)), selection);
});

test("audio review filters are encoded on the authenticated admin list request", async (t) => {
    const client = new MediaClient("https://api.soundspan.test");
    client.setToken(ACCESS_TOKEN);
    const result = { items: [], confirmedPlays: 8, hasNext: false };
    const wire = t.mock.method(globalThis, "fetch", async () =>
        Response.json(result),
    );
    const signal = new AbortController().signal;

    assert.deepEqual(
        await client.getAudioReviews(2, signal, {
            q: "Трек & имя + 100%",
            minPlays: 30,
            minPriority: 75,
            unreplaced: true,
        }),
        result,
    );
    assert.deepEqual(await client.getAudioReviews(0, signal), result);
    assert.equal(wire.mock.callCount(), 2);

    const [url, init] = wire.mock.calls[0]?.arguments ?? [];
    const request = new URL(String(url));
    assert.equal(request.pathname, "/api/track-audio/reviews");
    assert.deepEqual(Object.fromEntries(request.searchParams), {
        page: "2",
        q: "Трек & имя + 100%",
        minPlays: "30",
        minPriority: "75",
        unreplaced: "true",
    });
    assert.equal(
        new Headers(init?.headers).get("authorization"),
        `Bearer ${ACCESS_TOKEN}`,
    );
    assert.equal(init?.cache, "no-store");
    assert.deepEqual(
        Object.fromEntries(
            new URL(String(wire.mock.calls[1]?.arguments[0])).searchParams,
        ),
        { page: "0" },
    );
});

test("version history uses a separate read and explicitly restores one archived version", async (t) => {
    const client = new MediaClient("https://api.soundspan.test");
    client.setToken(ACCESS_TOKEN);
    const history = {
        versions: [{ id: "old-1", archivedAt: "2026-12-28T00:00:00Z" }],
    };
    const state = { draftId: null, publishedId: "old-1" };
    const wire = t.mock.method(
        globalThis,
        "fetch",
        async (_url: RequestInfo | URL, init?: RequestInit) =>
            Response.json(init?.method === "POST" ? state : history),
    );
    const signal = new AbortController().signal;
    const target = { source: "library", trackId: "local-1" } as const;
    assert.deepEqual(
        await client.getTrackAudioHistory(target, signal),
        history,
    );
    assert.deepEqual(
        await client.restoreTrackAudioHistory(
            target,
            "old-1",
            "current-1",
            signal,
        ),
        state,
    );
    const base =
        "https://api.soundspan.test/api/track-audio/library/local-1/history";
    assert.equal(wire.mock.calls[0]?.arguments[0], base);
    assert.equal(wire.mock.calls[0]?.arguments[1]?.cache, "no-store");
    assert.equal(wire.mock.calls[1]?.arguments[0], `${base}/old-1/restore`);
    assert.equal(wire.mock.calls[1]?.arguments[1]?.method, "POST");
    assert.deepEqual(
        JSON.parse(String(wire.mock.calls[1]?.arguments[1]?.body)),
        { expectedPublishedId: "current-1" },
    );
});

test("analysis decisions and stored lyrics use their own authenticated endpoints", async (t) => {
    const client = new MediaClient("https://api.soundspan.test");
    client.setToken(ACCESS_TOKEN);
    const review = {
        id: "analysis-1",
        decision: "uncertain",
        decisionAt: "2026-12-28T00:00:00Z",
    };
    const lyrics = { plainLyrics: "Синтетический текст", syncedLyrics: null };
    const wire = t.mock.method(
        globalThis,
        "fetch",
        async (_url: RequestInfo | URL, init?: RequestInit) =>
            Response.json(init?.method === "PATCH" ? review : lyrics),
    );

    assert.deepEqual(
        await client.decideAudioAnalysis("analysis-1", "uncertain"),
        review,
    );
    assert.deepEqual(
        await client.getAudioAnalysisLyrics(
            "analysis-1",
            new AbortController().signal,
        ),
        lyrics,
    );
    assert.deepEqual(
        wire.mock.calls.map(({ arguments: [url] }) => String(url)),
        [
            "https://api.soundspan.test/api/track-audio/analyses/analysis-1/review",
            "https://api.soundspan.test/api/track-audio/analyses/analysis-1/lyrics",
        ],
    );
    assert.equal(wire.mock.calls[0]?.arguments[1]?.method, "PATCH");
    assert.deepEqual(
        JSON.parse(String(wire.mock.calls[0]?.arguments[1]?.body)),
        {
            decision: "uncertain",
        },
    );
    for (const {
        arguments: [, init],
    } of wire.mock.calls) {
        assert.equal(
            new Headers(init?.headers).get("authorization"),
            `Bearer ${ACCESS_TOKEN}`,
        );
    }
    assert.equal(wire.mock.calls[1]?.arguments[1]?.cache, "no-store");
});

test("analysis preview and its status probe use only the exact same-origin snapshot route", async (t) => {
    const client = new MediaClient("https://api.soundspan.test");
    client.setToken(ACCESS_TOKEN);
    const path = "/api/track-audio/analyses/analysis-1/audio/reference";
    const wire = t.mock.method(
        globalThis,
        "fetch",
        async () => new Response(null, { status: 409 }),
    );
    assert.equal(client.getAudioAnalysisUrl("analysis-1", "reference"), path);
    assert.equal(wire.mock.callCount(), 0);
    const signal = new AbortController().signal;
    assert.equal(
        await client.probeAudioAnalysis("analysis-1", "reference", signal),
        409,
    );
    assert.equal(wire.mock.callCount(), 1);
    const [url, init] = wire.mock.calls[0]?.arguments ?? [];
    assert.equal(url, path);
    assert.equal(init?.method, "HEAD");
    assert.equal(init?.credentials, "same-origin");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.cache, "no-store");
});

test("proxy media cookie is accepted only for GET/HEAD of either exact analysis audio side", () => {
    const base = "/api/track-audio/analyses/analysis-1";
    for (const [method, path, allowed] of [
        ["GET", `${base}/audio/current`, true],
        ["HEAD", `${base}/audio/reference`, true],
        ["POST", `${base}/audio/current`, false],
        ["GET", `${base}/audio/preview`, false],
        ["GET", `${base}/audio/reference/extra`, false],
        ["GET", `${base}/lyrics`, false],
        ["PATCH", `${base}/review`, false],
        [
            "GET",
            `/api/track-audio/analyses/${"a".repeat(129)}/audio/current`,
            false,
        ],
    ] as const) {
        const cookie = `other=kept; ${MEDIA_AUTH_COOKIE_NAME}=${ACCESS_TOKEN}`;
        const headers = new Headers({
            cookie,
        });
        const auth = allowed ? `Bearer ${ACCESS_TOKEN}` : null;
        prepareFetchProxyAuthentication(path, headers, method);
        assert.equal(headers.get("authorization"), auth, `${method} ${path}`);
        assert.equal(headers.get("cookie"), "other=kept");
        const proxyHeaders: Record<string, string> = { cookie };
        prepareProxyAuthentication({
            url: path,
            method,
            headers: proxyHeaders,
        });
        assert.equal(
            proxyHeaders.authorization ?? null,
            auth,
            `${method} ${path}`,
        );
        assert.equal(proxyHeaders.cookie, "other=kept");
    }
});

test("cross-tab storage reload replaces and revokes an in-memory credential", () => {
    const client = new MediaClient("https://api.soundspan.test");
    client.setToken(ACCESS_TOKEN, "refresh-secret");

    localStorage.setItem("auth_token", "other-user.payload.signature");
    assert.equal(
        client.reloadTokenFromStorage(),
        "other-user.payload.signature",
    );
    assert.equal(client.getToken(), "other-user.payload.signature");
    assert.match(document.cookie, /other-user\.payload\.signature/);

    localStorage.removeItem("auth_token");
    localStorage.removeItem("refresh_token");
    assert.equal(client.reloadTokenFromStorage(), null);
    assert.equal(client.getToken(), null);
    assert.equal(readMediaAuthCookie(document.cookie), null);
});

test("cover-art and browse-image URLs stay same-origin and never embed the access token", () => {
    const client = new MediaClient("https://api.soundspan.test");
    client.setToken(ACCESS_TOKEN, "refresh-secret");

    const coverUrl = client.getCoverArtUrl(
        "https://images.example.test/cover.jpg",
        320,
    );
    const browseUrl = client.getBrowseImageUrl(
        "https://lh3.googleusercontent.com/cover.jpg",
    );

    assert.equal(coverUrl.startsWith("/api/library/cover-art?"), true);
    assert.equal(browseUrl.startsWith("/api/browse/ytmusic/image?"), true);
    assert.equal(
        new URL(coverUrl, window.location.origin).searchParams.has("token"),
        false,
    );
    assert.equal(
        new URL(browseUrl, window.location.origin).searchParams.has("token"),
        false,
    );
    assert.doesNotMatch(coverUrl, new RegExp(ACCESS_TOKEN));
    assert.doesNotMatch(browseUrl, new RegExp(ACCESS_TOKEN));
    client.clearToken();
});

test("cover-art URLs request the wide YouTube thumbnail without embedded letterbox bars", () => {
    const client = new MediaClient("https://api.soundspan.test");

    const coverUrl = client.getCoverArtUrl(
        "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
        520,
    );
    const proxiedSource = new URL(
        coverUrl,
        window.location.origin,
    ).searchParams.get("url");

    assert.equal(
        proxiedSource,
        "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg",
    );
});

test("profile-picture image URLs use the same clean authenticated proxy path", () => {
    const client = new SettingsClient("https://api.soundspan.test");
    client.setToken(ACCESS_TOKEN, "refresh-secret");

    const profileUrl = client.getProfilePictureUrl("user/with spaces");

    assert.equal(
        profileUrl,
        "/api/social/profile-picture/user%2Fwith%20spaces",
    );
    assert.doesNotMatch(profileUrl, new RegExp(ACCESS_TOKEN));
    client.clearToken();
});

test("all browser audio stream URLs stay same-origin and never embed access credentials", () => {
    const client = new AudioClient("https://api.soundspan.test");
    client.setToken(ACCESS_TOKEN, "refresh-secret");

    const urls = [
        client.getStreamUrl("track/with spaces"),
        client.getPreviewStreamUrl("preview/with spaces"),
        client.getYtMusicStreamUrl("yt/with spaces", "HIGH"),
        client.getYtMusicStreamUrl("public-video", "LOW", true),
        client.getYtMusicStreamUrl("preload-video", undefined, true, "preload"),
        client.getYouTubeStreamUrl("youtube/with spaces", "HIGH"),
        client.getAudiobookStreamUrl("book/with spaces"),
        client.getPodcastEpisodeStreamUrl(
            "podcast/with spaces",
            "episode/with spaces",
        ),
    ];

    for (const url of urls) {
        assert.equal(url.startsWith("/api/"), true, url);
        assert.equal(
            new URL(url, window.location.origin).searchParams.has("token"),
            false,
            url,
        );
        assert.doesNotMatch(url, new RegExp(ACCESS_TOKEN));
        assert.doesNotMatch(url, /refresh-secret/);
    }

    assert.equal(
        new URL(urls[2], window.location.origin).searchParams.get("quality"),
        "HIGH",
    );
    assert.equal(
        new URL(urls[4], window.location.origin).searchParams.get("purpose"),
        "preload",
    );
    client.clearToken();
});

test("public preload reuse is isolated by client and credential generation", () => {
    const client = new AudioClient();
    const getScope = (purpose: "interactive" | "preload" = "interactive") =>
        new URL(
            client.getYtMusicStreamUrl("dQw4w9WgXcQ", "HIGH", true, purpose),
            window.location.origin,
        ).searchParams.get("preloadSession");
    assert.equal(
        getScope(),
        null,
        "anonymous streams cannot reuse session bytes",
    );
    client.setToken(ACCESS_TOKEN);
    const initial = getScope();
    assert.match(initial ?? "", /^[0-9a-f-]{36}:\d+$/i);
    assert.equal(getScope("preload"), initial);
    assert.equal(getScope(), initial);
    const otherClient = new AudioClient();
    assert.notEqual(
        new URL(
            otherClient.getYtMusicStreamUrl("dQw4w9WgXcQ", "HIGH", true),
            window.location.origin,
        ).searchParams.get("preloadSession"),
        initial,
    );
    client.setToken("other-user.payload.signature");
    assert.notEqual(getScope(), initial);
    const rotated = getScope();
    client.reloadTokenFromStorage();
    assert.notEqual(getScope(), rotated);
    assert.equal(
        new URL(
            client.getYtMusicStreamUrl("dQw4w9WgXcQ"),
            window.location.origin,
        ).searchParams.has("preloadSession"),
        false,
    );
    client.clearToken();
    otherClient.clearToken();
    assert.equal(getScope(), null);
});

test("each audio load has a non-secret playback session for byte representation isolation", () => {
    const client = new AudioClient();
    const first = new URL(
        client.getYtMusicStreamUrl("jNQXAC9IVRw"),
        window.location.origin,
    );
    const second = new URL(
        client.getYtMusicStreamUrl("jNQXAC9IVRw"),
        window.location.origin,
    );
    assert.match(
        first.searchParams.get("playbackSession") ?? "",
        /^[0-9a-f-]{36}$/i,
    );
    assert.notEqual(
        first.searchParams.get("playbackSession"),
        second.searchParams.get("playbackSession"),
    );
});
test("speculative YouTube URLs stay stable so repeated progress ticks honor preload ownership and cooldown", () => {
    const client = new AudioClient();
    client.setToken(ACCESS_TOKEN);
    const first = client.getYtMusicStreamUrl(
        "jNQXAC9IVRw",
        undefined,
        true,
        "preload",
    );
    const second = client.getYtMusicStreamUrl(
        "jNQXAC9IVRw",
        undefined,
        true,
        "preload",
    );
    assert.equal(first, second);
    assert.equal(
        new URL(first, window.location.origin).searchParams.has(
            "playbackSession",
        ),
        false,
    );
    client.setToken("other-user.payload.signature");
    assert.notEqual(
        client.getYtMusicStreamUrl("jNQXAC9IVRw", undefined, true, "preload"),
        first,
    );
    client.clearToken();
});

test("credential updates revoke the controlling worker's completed preload bytes", () => {
    const original = Object.getOwnPropertyDescriptor(
        navigator,
        "serviceWorker",
    );
    const messages: unknown[] = [];
    Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: {
            controller: {
                postMessage: (message: unknown) => messages.push(message),
            },
        },
    });
    try {
        const client = new MediaClient();
        messages.length = 0;
        client.setToken(ACCESS_TOKEN);
        client.reloadTokenFromStorage();
        client.clearToken();
        assert.deepEqual(
            messages,
            Array.from({ length: 3 }, () => ({
                type: "CLEAR_STREAM_PRELOAD_CACHE",
            })),
        );
        assert.doesNotMatch(JSON.stringify(messages), /payload|signature/);
    } finally {
        if (original)
            Object.defineProperty(navigator, "serviceWorker", original);
        else Reflect.deleteProperty(navigator, "serviceWorker");
    }
});
