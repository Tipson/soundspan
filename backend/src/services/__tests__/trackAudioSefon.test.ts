import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import { get, type RequestOptions } from "node:https";
import { Readable } from "node:stream";
import {
    loadSefonDraftMp3,
    searchSefonTrackAudioCandidates,
    sefonTrackPageSchema,
} from "../trackAudioSefon";

jest.mock("node:https", () => ({
    ...jest.requireActual("node:https"),
    get: jest.fn(),
}));
jest.mock("../outboundUrlSafety", () => ({
    retainOutboundLookupGuard: () => () => undefined,
}));
jest.mock("../../config", () => ({
    config: { sefonHttpsProxy: "http://proxy.test:8080" },
}));
jest.mock("../trackAudioVersions", () => ({
    MAX_TRACK_AUDIO_DRAFT_BYTES: 16 * 1024 * 1024,
    TrackAudioError: class extends Error {
        constructor(readonly kind: string) {
            super(kind);
        }
    },
}));

const page = "https://sefon.pro/mp3/12345-example-track/";
const file = "/api/mp3_download/direct/12345/sample-key/";
const cdn =
    "https://cdn2.sefon.pro/download/sample-signature/1796546631/639/sample.mp3";
const signal = new AbortController().signal;
const searchQuery = {
    title: "Нужен Xanax",
    artist: "Паша Техник",
    duration: 230,
};
const request = jest.mocked(
    get as (
        options: RequestOptions,
        listener: (response: IncomingMessage) => void,
    ) => ClientRequest,
);

beforeEach(() => request.mockReset());

function upstream(
    status: number,
    type: string,
    value: string,
    length?: number,
    location?: string,
) {
    request.mockImplementationOnce((_options, listener) => {
        if (typeof listener !== "function")
            throw new Error("Missing HTTPS response listener");
        const response = Object.assign(Readable.from([Buffer.from(value)]), {
            statusCode: status,
            headers: {
                "content-type": type,
                "content-length": length,
                location,
            },
        });
        queueMicrotask(() => listener(response as unknown as IncomingMessage));
        return new EventEmitter() as ClientRequest;
    });
}

// Structure of the provider's observed first-party song-list rows, reduced to
// the public metadata. Related navigation and playback controls are irrelevant.
function searchRow(
    id: number,
    title: string,
    {
        duration = "03:50",
        path = `/mp3/${id}-recording/`,
        artist = '<a href="/artist/90627-pasha-tehnik/">Паша Техник</a>',
    } = {},
) {
    return `<div class="mp3" data-mp3_id="${id}">
        <div class="title">
            <div class="artist_name">${artist}</div>
            <div class="song_name"><a href="${path}">${title}</a></div>
        </div>
        <div class="duration"><div class="actions"></div><span class="value">${duration}</span></div>
    </div>`;
}

const searchPage = (rows: string) =>
    `<form action="/search/" method="GET"><input name="q" value="Паша Техник Нужен Xanax"></form>
     <div class="b_list_mp3s" data-empty_msg="Пусто"><div class="empty_msg"><p></p></div>${rows}</div>`;

test("reads exact candidate pages, decoded names and duration from Sefon's public HTML", async () => {
    upstream(
        200,
        "text/html",
        searchPage(
            [
                searchRow(55, "Другой трек", { artist: "Другой исполнитель" }),
                searchRow(1621018, "Нужен Xanax", {
                    path: "/mp3/1621018-pasha-tehnik-nuzhen-xanax/",
                }),
                searchRow(1621018, "Нужен Xanax", {
                    path: "/mp3/1621018-pasha-tehnik-nuzhen-xanax/",
                }),
                searchRow(77, "Нужен Xanax (Без цензуры)", {
                    artist: '<a href="/artist/90627-pasha-tehnik/">Паша Техник</a> &amp; <a href="/artist/99-someone/">Другой</a>',
                    duration: "N/A",
                }),
                searchRow(99, "Подмена домена", {
                    path: "https://sefon.pro.example/mp3/99-recording/",
                }),
                searchRow(88, "Подмена ID", { path: "/mp3/11-not-the-row/" }),
            ].join(""),
        ),
    );
    await expect(
        searchSefonTrackAudioCandidates(searchQuery, signal),
    ).resolves.toEqual([
        {
            url: "https://sefon.pro/mp3/1621018-pasha-tehnik-nuzhen-xanax/",
            title: "Нужен Xanax",
            artist: "Паша Техник",
            duration: 230,
        },
        {
            url: "https://sefon.pro/mp3/77-recording/",
            title: "Нужен Xanax (Без цензуры)",
            artist: "Паша Техник & Другой",
            duration: null,
        },
    ]);
    expect(get).toHaveBeenCalledTimes(1);
});

test("reads Sefon metadata through inline markup with a quoted angle bracket", async () => {
    upstream(
        200,
        "text/html",
        searchPage(searchRow(42, '<strong title="a > b">Нужен</strong> Xanax')),
    );
    await expect(
        searchSefonTrackAudioCandidates(searchQuery, signal),
    ).resolves.toEqual([
        {
            url: "https://sefon.pro/mp3/42-recording/",
            ...searchQuery,
        },
    ]);
});

test("filters unrelated titles and artists even when durations match", async () => {
    upstream(
        200,
        "text/html",
        searchPage(
            [
                searchRow(12, "Нужен Xanax", { artist: "Паша Техник Младший" }),
                searchRow(13, "Другой трек"),
                searchRow(14, "Нужен Xanax &amp; ещё"),
            ].join(""),
        ),
    );
    await expect(
        searchSefonTrackAudioCandidates(searchQuery, signal),
    ).resolves.toEqual([]);
});

test("keeps cross-script Sefon results and filters unrelated tracks", async () => {
    upstream(
        200,
        "text/html",
        searchPage(
            [
                searchRow(12, "Ламбада", { artist: "Агата Кристи" }),
                searchRow(13, "Ламбада", { artist: "Другая группа" }),
                searchRow(14, "Другой трек", { artist: "Агата Кристи" }),
            ].join(""),
        ),
    );
    await expect(
        searchSefonTrackAudioCandidates(
            { title: "Lambada", artist: "Agata Kristi", duration: 230 },
            signal,
        ),
    ).resolves.toEqual([
        {
            url: "https://sefon.pro/mp3/12-recording/",
            title: "Ламбада",
            artist: "Агата Кристи",
            duration: 230,
        },
    ]);
});

test("caps the number of Sefon candidates returned to the editor", async () => {
    upstream(
        200,
        "text/html",
        searchPage(
            Array.from({ length: 10 }, (_, index) =>
                searchRow(index + 1, searchQuery.title),
            ).join(""),
        ),
    );
    await expect(
        searchSefonTrackAudioCandidates(searchQuery, signal),
    ).resolves.toHaveLength(8);
});

test("recognizes an empty results page without treating unrelated HTML as empty", async () => {
    upstream(200, "text/html", searchPage(""));
    await expect(
        searchSefonTrackAudioCandidates(searchQuery, signal),
    ).resolves.toEqual([]);
    upstream(
        200,
        "text/html",
        "<title>Welcome</title><p>Please verify that you're human.</p>",
    );
    await expect(
        searchSefonTrackAudioCandidates(searchQuery, signal),
    ).rejects.toMatchObject({
        kind: "sefon_unavailable",
    });
});

test("rejects a provider song page returned in place of search results", async () => {
    upstream(
        200,
        "text/html",
        searchPage(searchRow(42, "Другой трек")).replace(
            'class="b_list_mp3s"',
            'class="b_list_mp3s _ song_page"',
        ),
    );
    await expect(
        searchSefonTrackAudioCandidates(searchQuery, signal),
    ).rejects.toMatchObject({
        kind: "sefon_unavailable",
    });
});

test("rejects a search page that exceeds the existing response budget", async () => {
    const body =
        searchPage(searchRow(12345, "Пример")) + "x".repeat(512 * 1024);
    upstream(200, "text/html", body);
    await expect(
        searchSefonTrackAudioCandidates(searchQuery, signal),
    ).rejects.toMatchObject({
        kind: "sefon_unavailable",
    });
});

test("encodes search metadata in one owned URL and does not follow a search redirect", async () => {
    const query = {
        title: "Нужен Xanax & ещё",
        artist: "Группа",
        duration: 183,
    };
    upstream(302, "text/html", "", undefined, "https://elsewhere.example/");
    await expect(
        searchSefonTrackAudioCandidates(query, signal),
    ).rejects.toMatchObject({
        kind: "sefon_unavailable",
    });
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(
        expect.objectContaining({
            hostname: "sefon.pro",
            port: 443,
            path: `/search/?${new URLSearchParams({ q: `${query.artist} ${query.title}` })}`,
            agent: expect.anything(),
            signal,
        }),
        expect.any(Function),
    );
});

test("does not fetch Sefon search when its caller already disconnected", async () => {
    const aborted = AbortSignal.abort();
    await expect(
        searchSefonTrackAudioCandidates(
            { title: "Пример", artist: "Группа", duration: 180 },
            aborted,
        ),
    ).rejects.toBe(aborted.reason);
    expect(get).not.toHaveBeenCalled();
});

test("reads the browser's download link and follows the exact provider CDN once", async () => {
    const key = "1234567890";
    const encoded = Array.from(key).reduce(
        (value, digit) => value.split(digit).reverse().join(digit),
        Buffer.from(file).toString("base64"),
    );
    upstream(
        200,
        "text/html",
        `<a class="download url_protected" data-mp3_id="12345" data-key="${key}" href="#${encoded}">Download</a>`,
    );
    upstream(302, "text/html", "", undefined, cdn);
    upstream(200, "application/octet-stream", "sample-mp3");
    await expect(loadSefonDraftMp3(page, signal)).resolves.toEqual(
        Buffer.from("sample-mp3"),
    );
    expect(get).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({
            hostname: "cdn2.sefon.pro",
            path: new URL(cdn).pathname,
            port: 443,
            agent: expect.anything(),
        }),
        expect.any(Function),
    );
});

test("rejects a redirect outside the provider CDN", async () => {
    upstream(200, "text/html", `<a href="${file}">Download</a>`);
    upstream(
        302,
        "text/html",
        "",
        undefined,
        cdn.replace("cdn2.sefon.pro", "unrelated.example"),
    );
    await expect(loadSefonDraftMp3(page, signal)).rejects.toMatchObject({
        kind: "sefon_unavailable",
    });
    expect(get).toHaveBeenCalledTimes(2);
});

test.each([file, `https://sefon.pro${file}`])(
    "reads the exact page and its same-track download link %s",
    async (href) => {
        upstream(
            200,
            "text/html; charset=utf-8",
            `<a href="${href}">Скачать</a>`,
        );
        upstream(200, "audio/mpeg", "sample-mp3");
        await expect(
            loadSefonDraftMp3(`${page}?utm_source=test`, signal),
        ).resolves.toEqual(Buffer.from("sample-mp3"));
        expect(get).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                hostname: "sefon.pro",
                path: new URL(page).pathname,
                port: 443,
                signal,
            }),
            expect.any(Function),
        );
        expect(get).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                hostname: "sefon.pro",
                path: file,
                port: 443,
                signal,
            }),
            expect.any(Function),
        );
    },
);

test.each([
    "https://sefon.pro.evil.example/mp3/12345-example-track/",
    "http://sefon.pro/mp3/12345-example-track/",
    "https://sefon.pro/artist/12345-example-artist/",
    `https://sefon.pro${file}`,
])("rejects an unsupported page URL %s", (url) => {
    expect(sefonTrackPageSchema.safeParse(url).success).toBe(false);
    expect(get).not.toHaveBeenCalled();
});

test.each([
    `<a href="https://elsewhere.example${file}">Скачать</a>`,
    '<a href="/api/mp3_download/direct/22222/sample-key/">Скачать</a>',
    `<a href="${file}">Скачать</a><a href="${file.replace("sample-key", "different-key")}">Скачать</a>`,
])("does not download an untrusted or ambiguous page link", async (html) => {
    upstream(200, "text/html", html);
    await expect(loadSefonDraftMp3(page, signal)).rejects.toMatchObject({
        kind: "sefon_unavailable",
    });
    expect(get).toHaveBeenCalledTimes(1);
});

test("fails safely when Sefon redirects the download", async () => {
    upstream(200, "text/html", `<a href="${file}">Скачать</a>`);
    upstream(302, "text/html", "redirect");
    await expect(loadSefonDraftMp3(page, signal)).rejects.toMatchObject({
        kind: "sefon_unavailable",
    });
    expect(get).toHaveBeenCalledTimes(2);
});

test("rejects an oversized download before staging", async () => {
    upstream(200, "text/html", `<a href="${file}">Скачать</a>`);
    upstream(200, "audio/mpeg", "sample-mp3", 16 * 1024 * 1024 + 1);
    await expect(loadSefonDraftMp3(page, signal)).rejects.toMatchObject({
        kind: "audio_too_large",
    });
});
