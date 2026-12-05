import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import { get, type RequestOptions } from "node:https";
import { Readable } from "node:stream";
import { loadSefonDraftMp3, sefonTrackPageSchema } from "../trackAudioSefon";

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
const request = jest.mocked(
    get as (
        options: RequestOptions,
        listener: (response: IncomingMessage) => void,
    ) => ClientRequest,
);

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
