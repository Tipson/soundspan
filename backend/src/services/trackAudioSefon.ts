import type { Readable } from "node:stream";
import { Agent } from "node:https";
import axios from "axios";
import { z } from "zod";
import { config } from "../config";
import { retainOutboundLookupGuard } from "./outboundUrlSafety";
import {
    MAX_TRACK_AUDIO_DRAFT_BYTES,
    TrackAudioError,
} from "./trackAudioVersions";

const origin = "https://sefon.pro";
const trackPage =
    /^https:\/\/sefon\.pro(\/mp3\/([1-9]\d{0,14})-[a-z0-9-]{1,240}\/?)(?:[?#]\S*)?$/;
const maxPageBytes = 512 * 1024;
const maxConcurrentImports = 2;
let activeImports = 0;
const proxyAgent = config.sefonHttpsProxy
    ? new Agent({ proxyEnv: { HTTPS_PROXY: config.sefonHttpsProxy } })
    : undefined;
const cdnHosts = new Set(["cdn1.sefon.pro", "cdn2.sefon.pro"]);

/** Accept a Sefon track page URL, excluding artist pages and media links. */
export const sefonTrackPageSchema = z.string().trim().max(512).regex(trackPage);

function readDownloadPath(html: string, trackId: string): string {
    const allowedPath = new RegExp(
        `^/api/mp3_download/direct/${trackId}/[A-Za-z0-9_-]{1,512}/$`,
    );
    const matches = new Set<string>();
    for (const [anchor] of html.matchAll(/<a\s[^<>]*>/gi)) {
        const attrs = new Map(
            Array.from(
                anchor.matchAll(/\s([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g),
                ([, name, double, single]) => [
                    name.toLowerCase(),
                    double ?? single,
                ],
            ),
        );
        let href = attrs.get("href") ?? "";
        const key = attrs.get("data-key") ?? "";
        if (
            attrs.get("data-mp3_id") === trackId &&
            attrs.get("class")?.split(/\s+/).includes("url_protected") &&
            /^\d{1,12}$/.test(key) &&
            /^#[A-Za-z0-9+/=]{1,1024}$/.test(href)
        ) {
            // Decode the public download anchor supplied with this page.
            const encoded = Array.from(key)
                .reverse()
                .reduce(
                    (value, digit) => value.split(digit).reverse().join(digit),
                    href.slice(1),
                );
            href = Buffer.from(encoded, "base64").toString("utf8");
        }
        if (href.startsWith(`${origin}/`)) href = href.slice(origin.length);
        if (allowedPath.test(href)) matches.add(href);
    }
    if (matches.size !== 1) throw new TrackAudioError("sefon_unavailable");
    const [download] = matches;
    return download;
}

function readCdnUrl(location: unknown): string {
    if (
        typeof location !== "string" ||
        location.length > 1500 ||
        /[\r\n\t\\]/.test(location)
    )
        throw new TrackAudioError("sefon_unavailable");
    // Node exposes raw UTF-8 header bytes as Latin-1. Normalize Unicode filenames.
    const utf8 = Buffer.from(location, "latin1").toString("utf8");
    const cdn = new URL(
        !/[^\u0000-\u00ff]/.test(location) && !utf8.includes("\ufffd")
            ? utf8
            : location,
    );
    if (
        cdn.protocol !== "https:" ||
        !cdnHosts.has(cdn.hostname) ||
        cdn.username ||
        cdn.password ||
        cdn.port ||
        cdn.search ||
        cdn.hash ||
        !/^\/download\/[A-Za-z0-9_-]{1,128}\/\d{1,12}\/\d{1,8}\/[^/]+\.mp3$/i.test(
            cdn.pathname,
        ) ||
        /%(?:2f|5c|00)/i.test(cdn.pathname)
    )
        throw new TrackAudioError("sefon_unavailable");
    return cdn.href;
}

async function readSefonResponse(
    url: string,
    signal: AbortSignal,
    kind: "page" | "download" | "cdn",
    pageUrl?: string,
): Promise<Buffer> {
    const releaseGuard = retainOutboundLookupGuard(url);
    try {
        const response = await axios.request<Readable>({
            url,
            headers: pageUrl ? { Referer: pageUrl } : undefined,
            signal,
            proxy: false,
            httpsAgent: proxyAgent,
            maxRedirects: 0,
            responseType: "stream",
            validateStatus: () => true,
        });
        const input = response.data;
        try {
            if (kind === "download" && response.status === 302) {
                const cdnUrl = readCdnUrl(response.headers.location);
                input.destroy();
                return await readSefonResponse(cdnUrl, signal, "cdn");
            }
            const type = String(response.headers["content-type"] ?? "")
                .split(";")[0]
                .toLowerCase();
            const audio = kind !== "page";
            const allowedTypes = audio
                ? ["audio/mpeg", "audio/mp3", "application/octet-stream"]
                : ["text/html"];
            if (response.status !== 200 || !allowedTypes.includes(type))
                throw new TrackAudioError("sefon_unavailable");
            const limit = audio ? MAX_TRACK_AUDIO_DRAFT_BYTES : maxPageBytes;
            const tooLarge = () =>
                new TrackAudioError(
                    audio ? "audio_too_large" : "sefon_unavailable",
                );
            if (Number(response.headers["content-length"]) > limit)
                throw tooLarge();
            const chunks: Buffer[] = [];
            let size = 0;
            for await (const chunk of input) {
                signal.throwIfAborted();
                const bytes = Buffer.isBuffer(chunk)
                    ? chunk
                    : Buffer.from(chunk);
                size += bytes.length;
                if (size > limit) throw tooLarge();
                chunks.push(bytes);
            }
            return Buffer.concat(chunks, size);
        } finally {
            input.destroy();
        }
    } finally {
        releaseGuard();
    }
}

/** Read the MP3 linked by the exact Sefon recording page, with bounded I/O. */
export async function loadSefonDraftMp3(
    url: string,
    signal: AbortSignal,
): Promise<Buffer> {
    signal.throwIfAborted();
    const match = trackPage.exec(url);
    if (!match) throw new TrackAudioError("sefon_unavailable");
    if (activeImports >= maxConcurrentImports)
        throw new TrackAudioError("import_busy");
    activeImports++;
    try {
        const [, path, trackId] = match;
        const pageUrl = `${origin}${path.endsWith("/") ? path : `${path}/`}`;
        const html = (
            await readSefonResponse(pageUrl, signal, "page")
        ).toString("utf8");
        const download = readDownloadPath(html, trackId);
        return await readSefonResponse(
            `${origin}${download}`,
            signal,
            "download",
            pageUrl,
        );
    } catch (error) {
        signal.throwIfAborted();
        if (error instanceof TrackAudioError) throw error;
        throw new TrackAudioError("sefon_unavailable");
    } finally {
        activeImports--;
    }
}
