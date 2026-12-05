import type { Readable } from "node:stream";
import axios from "axios";
import { z } from "zod";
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

/** Accept a Sefon track page URL, excluding artist pages and media links. */
export const sefonTrackPageSchema = z.string().trim().max(512).regex(trackPage);

async function readSefonResponse(
    url: string,
    signal: AbortSignal,
    pageUrl?: string,
): Promise<Buffer> {
    const releaseGuard = retainOutboundLookupGuard(url);
    try {
        const response = await axios.request<Readable>({
            url,
            headers: pageUrl ? { Referer: pageUrl } : undefined,
            signal,
            proxy: false,
            maxRedirects: 0,
            responseType: "stream",
            validateStatus: () => true,
        });
        const input = response.data;
        try {
            const type = String(response.headers["content-type"] ?? "")
                .split(";")[0]
                .toLowerCase();
            const allowedTypes = pageUrl
                ? ["audio/mpeg", "audio/mp3", "application/octet-stream"]
                : ["text/html"];
            if (response.status !== 200 || !allowedTypes.includes(type))
                throw new TrackAudioError("sefon_unavailable");
            const limit = pageUrl ? MAX_TRACK_AUDIO_DRAFT_BYTES : maxPageBytes;
            const tooLarge = () =>
                new TrackAudioError(
                    pageUrl ? "audio_too_large" : "sefon_unavailable",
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
        const html = (await readSefonResponse(pageUrl, signal)).toString(
            "utf8",
        );
        const downloadPath = new RegExp(
            `^/api/mp3_download/direct/${trackId}/[A-Za-z0-9_-]{1,512}/$`,
        );
        const matches = new Set(
            Array.from(
                html.matchAll(/\shref\s*=\s*["']([^"'<>]+)["']/gi),
                ([, href]) =>
                    href.startsWith(`${origin}/`)
                        ? href.slice(origin.length)
                        : href,
            ).filter((href) => downloadPath.test(href)),
        );
        const [download] = matches;
        if (matches.size !== 1) throw new TrackAudioError("sefon_unavailable");
        return await readSefonResponse(`${origin}${download}`, signal, pageUrl);
    } catch (error) {
        signal.throwIfAborted();
        if (error instanceof TrackAudioError) throw error;
        throw new TrackAudioError("sefon_unavailable");
    } finally {
        activeImports--;
    }
}
