import { Readable } from "node:stream";
import { createServer, request as localRequest } from "node:http";
import type { AddressInfo } from "node:net";
import axios from "axios";
import { lookup } from "node:dns/promises";
import { createMusicSourceAdapter } from "../musicSources/adapters";
import { musicSourceHttp } from "../musicSources/transport";

jest.mock("axios", () => ({
    __esModule: true,
    default: { request: jest.fn() },
}));
jest.mock("node:dns/promises", () => ({ lookup: jest.fn() }));
const request = axios.request as jest.Mock;
const dns = lookup as jest.Mock;
const signal = () => new AbortController().signal;
const url = "https://cdn.userapi.com/song.mp3?signed=private";
function response(
    status = 206,
    headers: Record<string, string | undefined> = {},
) {
    return {
        status,
        headers: {
            "content-type": "audio/mpeg",
            "content-length": "3",
            "content-range": "bytes 0-2/3",
            etag: '"one"',
            ...headers,
        },
        data: Readable.from([Buffer.from("abc")]),
    };
}
beforeEach(() => {
    dns.mockReset().mockResolvedValue([{ address: "1.1.1.1", family: 4 }]);
    request.mockReset();
});

describe("music source transport", () => {
    it.each(["audio", "metadata"])(
        "uses separate body limits for %s through real Axios",
        async (kind) => {
            const audio = Buffer.alloc(3 * 1024 * 1024, 42);
            const server = createServer((_req, res) => {
                res.writeHead(200, {
                    "content-type": "audio/mpeg",
                    "content-length": String(audio.length),
                });
                res.end(audio);
            });
            await new Promise<void>((resolve) =>
                server.listen(0, "127.0.0.1", resolve),
            );
            const port = (server.address() as AddressInfo).port;
            const realAxios = jest.requireActual<{ default: typeof axios }>(
                "axios",
            ).default;
            // Replace only the network destination; retain Axios's actual stream handling.
            request.mockImplementation((options) =>
                realAxios.request({
                    ...options,
                    transport: {
                        request: (
                            _options: unknown,
                            callback: Parameters<typeof localRequest>[1],
                        ) =>
                            localRequest(
                                `http://127.0.0.1:${port}/audio`,
                                callback,
                            ),
                    },
                }),
            );
            try {
                if (kind === "metadata") {
                    await expect(
                        musicSourceHttp.json(
                            "https://api.music.yandex.net/search",
                            {},
                            signal(),
                        ),
                    ).rejects.toMatchObject({ code: "unavailable" });
                    return;
                }
                const result = await musicSourceHttp.stream(
                    url,
                    "vk",
                    {},
                    signal(),
                );
                const chunks: Buffer[] = [];
                for await (const chunk of result.data)
                    chunks.push(Buffer.from(chunk));
                expect(Buffer.concat(chunks)).toEqual(audio);
            } finally {
                server.closeAllConnections();
                await new Promise<void>((resolve) =>
                    server.close(() => resolve()),
                );
            }
        },
    );
    it.each([
        "127.0.0.1",
        "10.1.1.1",
        "169.254.169.254",
        "::ffff:127.0.0.1",
        "::1",
    ])("blocks private DNS answer %s before HTTP", async (address) => {
        dns.mockResolvedValue([
            { address, family: address.includes(":") ? 6 : 4 },
        ]);
        await expect(
            musicSourceHttp.stream(url, "vk", {}, signal()),
        ).rejects.toMatchObject({ code: "unsupported_stream" });
        expect(request).not.toHaveBeenCalled();
    });
    it("pins the checked DNS address and never forwards credentials to a media redirect", async () => {
        const redirect = response(302, {
            location: "https://other.userapi.com/media",
        });
        request
            .mockResolvedValueOnce(redirect)
            .mockResolvedValueOnce(response());
        const result = await musicSourceHttp.stream(
            url,
            "vk",
            { range: "bytes=0-2" },
            signal(),
        );
        const chunks = [];
        for await (const chunk of result.data) chunks.push(chunk);
        expect(Buffer.concat(chunks).toString()).toBe("abc");
        for (const [options] of request.mock.calls) {
            expect(options).toMatchObject({
                maxRedirects: 0,
                proxy: false,
                headers: { "Accept-Encoding": "identity", Range: "bytes=0-2" },
            });
            expect(options.headers.Authorization).toBeUndefined();
            await new Promise<void>((resolve) =>
                options.httpsAgent.options.lookup(
                    "other.example",
                    { family: 4 },
                    (_err: unknown, address: string) => {
                        expect(address).toBe("1.1.1.1");
                        resolve();
                    },
                ),
            );
        }
        expect(dns).toHaveBeenCalledTimes(2);
        expect(redirect.data.destroyed).toBe(true);
    });
    it("does not follow a media redirect to an arbitrary host", async () => {
        request.mockResolvedValue(
            response(302, { location: "https://evil.example/" }),
        );
        await expect(
            musicSourceHttp.stream(url, "vk", {}, signal()),
        ).rejects.toMatchObject({ code: "unsupported_stream" });
        expect(request).toHaveBeenCalledTimes(1);
    });
    it.each(["strm.yandex.net", "node.strm.yandex.net"])(
        "follows a Yandex 308 to %s with a pinned, ranged request",
        async (host) => {
            const origin = "https://storage.mds.yandex.net/audio";
            const target = `https://${host}/audio`;
            const redirect = response(308, { location: target });
            request.mockResolvedValueOnce(redirect).mockResolvedValueOnce(response());
            const result = await musicSourceHttp.stream(
                origin,
                "yandex",
                { range: "bytes=0-2" },
                signal(),
            );
            const chunks = [];
            for await (const chunk of result.data) chunks.push(chunk);
            expect(Buffer.concat(chunks).toString()).toBe("abc");
            expect(result.status).toBe(206);
            expect(redirect.data.destroyed).toBe(true);
            expect(dns.mock.calls).toEqual([
                ["storage.mds.yandex.net", { all: true }],
                [host, { all: true }],
            ]);
            expect(request).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    url: target,
                    maxRedirects: 0,
                    headers: { "Accept-Encoding": "identity", Range: "bytes=0-2" },
                }),
            );
        },
    );
    it.each([
        "https://evil-strm.yandex.net/audio",
        "https://strm.yandex.net.evil/audio",
        "http://node.strm.yandex.net/audio",
        "https://node.strm.yandex.net:444/audio",
    ])("refuses an unsafe Yandex redirect to %s before DNS", async (target) => {
        request.mockResolvedValueOnce(response(308, { location: target }));
        await expect(
            musicSourceHttp.stream("https://storage.mds.yandex.net/audio", "yandex", {}, signal()),
        ).rejects.toMatchObject({ code: "unsupported_stream" });
        expect(request).toHaveBeenCalledTimes(1);
        expect(dns).toHaveBeenCalledTimes(1);
    });
    it("checks DNS for the Yandex CDN and refuses private answers", async () => {
        const host = "node.strm.yandex.net";
        request.mockResolvedValueOnce(response(308, { location: `https://${host}/audio` }));
        dns.mockResolvedValueOnce([{ address: "1.1.1.1", family: 4 }])
            .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
        await expect(
            musicSourceHttp.stream("https://storage.mds.yandex.net/audio", "yandex", {}, signal()),
        ).rejects.toMatchObject({ code: "unsupported_stream" });
        expect(dns).toHaveBeenLastCalledWith(host, { all: true });
        expect(request).toHaveBeenCalledTimes(1);
    });
    it.each([
        ["application/octet-stream", undefined, true],
        ["audio/mpeg", "gzip", false],
    ])("tries the next full Yandex MP3 only for a MIME rejection (%s, %s)", async (mime, encoding, retries) => {
        const cdn = "https://storage.mds.yandex.net";
        const result = [
            [192, "mp3", false],
            [320, "mp3", false],
            [256, "mp3", true],
            [512, "aac", false],
        ].map(([bitrateInKbps, codec, preview]) => ({
            bitrateInKbps, codec, preview, downloadInfoUrl: `${cdn}/info-${bitrateInKbps}`,
        }));
        const xml = (bitrate: number) => ({
            status: 200,
            data: `<download-info><host>storage.mds.yandex.net</host><path>/${bitrate}</path><ts>123</ts><s>xyz</s></download-info>`,
        });
        const rejected = response(206, { "content-type": mime, "content-encoding": encoding });
        request.mockResolvedValueOnce({ status: 200, data: { result } })
            .mockResolvedValueOnce(xml(320)).mockResolvedValueOnce(rejected)
            .mockResolvedValueOnce(xml(192)).mockResolvedValueOnce(response());
        const source = createMusicSourceAdapter("yandex", "fixture", 1);
        const opened = source.open("123", { range: "bytes=0-2", ifRange: '"one"' }, signal());
        if (retries) {
            const accepted = await opened;
            accepted.data.destroy();
            expect(accepted.status).toBe(206);
            expect(accepted.headers["content-type"]).toBe("audio/mpeg");
        } else {
            await expect(opened).rejects.toMatchObject({ code: "unsupported_stream" });
        }
        expect(rejected.data.destroyed).toBe(true);
        expect(request.mock.calls.slice(1).map(([options]) => options.url.replace(/\/get-mp3\/[^/]+\/123/, ""))).toEqual(
            retries ? [`${cdn}/info-320`, `${cdn}/320`, `${cdn}/info-192`, `${cdn}/192`] : [`${cdn}/info-320`, `${cdn}/320`],
        );
        for (const [options] of request.mock.calls.filter(([options]) => options.responseType === "stream")) {
            expect(options.headers).toEqual({ "Accept-Encoding": "identity", Range: "bytes=0-2", "If-Range": '"one"' });
        }
    });
    it.each([
        { "content-range": "bytes 2-1/3" },
        { "content-range": "bytes 0-3/3", "content-length": "4" },
        { "content-range": "bytes 1-2/3", "content-length": "2" },
        { "content-range": "bytes 0-2/3", "content-length": "99" },
        { "content-range": "bytes 0-2/999999999999999999999" },
        { "content-length": "-1" },
        { "content-length": "134217729" },
        { "content-type": "text/html" },
        { "content-type": "application/octet-stream" },
        { "content-encoding": "gzip" },
    ])(
        "rejects malformed or incompatible media headers %j",
        async (headers) => {
            const upstream = response(206, headers);
            request.mockResolvedValue(upstream);
            await expect(
                musicSourceHttp.stream(
                    url,
                    "vk",
                    { range: "bytes=0-2" },
                    signal(),
                ),
            ).rejects.toMatchObject({ code: "unsupported_stream" });
            expect(upstream.data.destroyed).toBe(true);
        },
    );
    it("reports an incomplete body as an error instead of successful EOF", async () => {
        const upstream = response(200, { "content-length": "5" });
        request.mockResolvedValue(upstream);
        const result = await musicSourceHttp.stream(url, "vk", {}, signal());
        await expect(
            (async () => {
                for await (const _chunk of result.data) {
                    /* drain */
                }
            })(),
        ).rejects.toMatchObject({ code: "unavailable" });
    });
    it("preserves a valid unsatisfiable range without forwarding its body", async () => {
        request.mockResolvedValue(
            response(416, { "content-range": "bytes */3" }),
        );
        const result = await musicSourceHttp.stream(
            url,
            "vk",
            { range: "bytes=50-" },
            signal(),
        );
        expect(result.status).toBe(416);
        expect(result.headers).toEqual({
            "content-range": "bytes */3",
            "content-length": "0",
        });
    });
    it("sends VK credentials as a POST form and refuses API redirects", async () => {
        request.mockResolvedValue({
            status: 200,
            headers: {},
            data: { response: [] },
        });
        await musicSourceHttp.json(
            "https://api.vk.com/method/audio.search?v=5.199",
            {},
            signal(),
            { access_token: "secret" },
        );
        const options = request.mock.calls[0][0];
        expect(options.method).toBe("POST");
        expect(options.data.get("access_token")).toBe("secret");
        expect(options.url).not.toContain("secret");
        request.mockResolvedValue({
            status: 302,
            headers: { location: "https://evil.example" },
        });
        await expect(
            musicSourceHttp.json(
                "https://api.music.yandex.net/search",
                { Authorization: "OAuth secret" },
                signal(),
            ),
        ).rejects.toMatchObject({ code: "unavailable" });
        expect(request).toHaveBeenCalledTimes(2);
    });
});
