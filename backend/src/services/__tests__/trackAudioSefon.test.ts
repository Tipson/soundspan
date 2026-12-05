import { Readable } from "node:stream";
import axios from "axios";
import { loadSefonDraftMp3, sefonTrackPageSchema } from "../trackAudioSefon";

jest.mock("axios", () => ({
    __esModule: true,
    default: { request: jest.fn() },
}));
jest.mock("../outboundUrlSafety", () => ({
    retainOutboundLookupGuard: () => () => undefined,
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
const signal = new AbortController().signal;

function upstream(
    status: number,
    type: string,
    value: string,
    length?: number,
) {
    jest.mocked(axios.request).mockResolvedValueOnce({
        status,
        headers: { "content-type": type, "content-length": length },
        data: Readable.from([Buffer.from(value)]),
    });
}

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
        expect(axios.request).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ url: page, maxRedirects: 0, signal }),
        );
        expect(axios.request).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                url: `https://sefon.pro${file}`,
                maxRedirects: 0,
                signal,
            }),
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
    expect(axios.request).not.toHaveBeenCalled();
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
    expect(axios.request).toHaveBeenCalledTimes(1);
});

test("fails safely when Sefon redirects the download", async () => {
    upstream(200, "text/html", `<a href="${file}">Скачать</a>`);
    upstream(302, "text/html", "redirect");
    await expect(loadSefonDraftMp3(page, signal)).rejects.toMatchObject({
        kind: "sefon_unavailable",
    });
    expect(axios.request).toHaveBeenCalledTimes(2);
});

test("rejects an oversized download before staging", async () => {
    upstream(200, "text/html", `<a href="${file}">Скачать</a>`);
    upstream(200, "audio/mpeg", "sample-mp3", 16 * 1024 * 1024 + 1);
    await expect(loadSefonDraftMp3(page, signal)).rejects.toMatchObject({
        kind: "audio_too_large",
    });
});
