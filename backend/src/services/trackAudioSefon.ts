import type { IncomingMessage } from "node:http";
import { Agent, get } from "node:https";
import { z } from "zod";
import { config } from "../config";
import { normalizeForFuzzyMatch } from "../utils/artistNormalization";
import { matchesRecordingText } from "../utils/recordingTransliteration";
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
const maxConcurrentSearches = 2;
const maxCandidates = 8;
let activeImports = 0;
let activeSearches = 0;
const proxyAgent = new Agent({
    proxyEnv: config.sefonHttpsProxy
        ? { HTTPS_PROXY: config.sefonHttpsProxy }
        : {},
});
type SefonHost = "sefon.pro" | "cdn1.sefon.pro" | "cdn2.sefon.pro";
type Destination = { hostname: SefonHost; path: string };
type SearchQuery = { title: string; artist: string; duration: number };
type SearchCandidate = Omit<SearchQuery, "duration"> & {
    url: string;
    duration: number | null;
};
const metadataText = z.string().min(1).max(300);
const editionLabel =
    /^(?:uncensored(?: version)?|explicit(?: version)?|full version|original(?: version| mix)?|extended mix|remix|(?:\d{4} )?remaster(?:ed)?(?: \d{4})?|без цензуры|нецензурная версия|полная версия|оригинал|оригинальная версия|ремикс)$/u;
const namedEntities: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: '"',
};

/** Accept a Sefon track page URL, excluding artist pages and media links. */
export const sefonTrackPageSchema = z.string().trim().max(512).regex(trackPage);

function attributes(tag: string): Map<string, string> {
    return new Map(
        Array.from(
            tag.matchAll(/\s([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g),
            ([, name, double, single]) => [
                name.toLowerCase(),
                double ?? single,
            ],
        ),
    );
}

function hasClass(attrs: Map<string, string>, name: string): boolean {
    return attrs.get("class")?.split(/\s+/).includes(name) ?? false;
}

function plainText(html: string): string {
    // Collect text from the original markup before decoding character references.
    const text = Array.from(
        html.matchAll(/<\/?[a-z](?:[^<>"']|"[^"]*"|'[^']*')*>|([^<]+|<)/gi),
        ([, chunk]) => chunk ?? "",
    ).join("");
    return text
        .replace(
            /&(?:#(\d{1,7})|#x([a-f0-9]{1,6})|(amp|apos|gt|lt|nbsp|quot));/gi,
            (entity, decimal?: string, hex?: string, named?: string) => {
                if (named) return namedEntities[named.toLowerCase()];
                const code = decimal
                    ? Number(decimal)
                    : Number.parseInt(hex ?? "", 16);
                return code > 0 &&
                    code <= 0x10ffff &&
                    !(code >= 0xd800 && code <= 0xdfff)
                    ? String.fromCodePoint(code)
                    : entity;
            },
        )
        .replace(/\s+/g, " ")
        .trim();
}

function readElement(
    html: string,
    element: "div" | "span",
    name: string,
): string {
    for (const tag of html.matchAll(/<(div|span)\b[^<>]*>/gi)) {
        if (
            tag[1].toLowerCase() !== element ||
            !hasClass(attributes(tag[0]), name)
        )
            continue;
        const start = tag.index + tag[0].length;
        const end = html.indexOf(`</${element}>`, start);
        return end < 0 ? "" : html.slice(start, end);
    }
    return "";
}

function readCandidate(html: string, rowId: string): SearchCandidate | null {
    const artist = metadataText.safeParse(
        plainText(readElement(html, "div", "artist_name")),
    );
    const song = readElement(html, "div", "song_name");
    const anchor = /<a\b[^<>]*>/i.exec(song);
    const title = metadataText.safeParse(plainText(song));
    if (!artist.success || !title.success || !anchor) return null;
    const href = attributes(anchor[0]).get("href") ?? "";
    const url = href.startsWith("/mp3/") ? `${origin}${href}` : href;
    const validated = trackPage.exec(url);
    if (validated?.[2] !== rowId) return null;

    const time = /^(\d{1,2}):([0-5]\d)$/.exec(
        plainText(readElement(html, "span", "value")),
    );
    const seconds = time ? Number(time[1]) * 60 + Number(time[2]) : 0;
    const path = validated[1].endsWith("/") ? validated[1] : `${validated[1]}/`;
    return {
        url: `${origin}${path}`,
        title: title.data,
        artist: artist.data,
        duration: seconds > 0 && seconds <= 3_600 ? seconds : null,
    };
}

function editionOf(title: string, base: string): boolean {
    return (
        title.startsWith(`${base} `) &&
        editionLabel.test(title.slice(base.length + 1))
    );
}

function performerCredits(value: string): string {
    return value.replace(/\s+(?:and|feat|ft|featuring)\s+/gu, "|");
}

function readSearchCandidates(
    html: string,
    query: SearchQuery,
): SearchCandidate[] {
    const markup = html.replace(
        /<!--[\s\S]*?(?:-->|$)|<(script|style|template)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,
        "",
    );
    const candidates = new Map<string, SearchCandidate>();
    let hasList = false;
    let encounteredRows = false;
    let depth = 0;
    let listDepth = 0;
    let row: { id: string; start: number; depth: number } | null = null;
    for (const tag of markup.matchAll(/<\/?div\b[^<>]*>/gi)) {
        if (tag[0].startsWith("</")) {
            if (row?.depth === depth) {
                const candidate = readCandidate(
                    markup.slice(row.start, tag.index),
                    row.id,
                );
                if (candidate && !candidates.has(row.id))
                    candidates.set(row.id, candidate);
                row = null;
            }
            if (listDepth === depth) listDepth = 0;
            depth = Math.max(0, depth - 1);
            continue;
        }
        depth++;
        if (row) continue;
        const attrs = attributes(tag[0]);
        if (
            !listDepth &&
            hasClass(attrs, "b_list_mp3s") &&
            !hasClass(attrs, "song_page") &&
            attrs.has("data-empty_msg")
        ) {
            listDepth = depth;
            hasList = true;
        } else if (listDepth && hasClass(attrs, "mp3")) {
            encounteredRows = true;
            const id = attrs.get("data-mp3_id") ?? "";
            if (/^[1-9]\d{0,14}$/.test(id)) {
                row = { id, start: tag.index + tag[0].length, depth };
            }
        }
    }
    if (!hasList || (encounteredRows && candidates.size === 0))
        throw new TrackAudioError("sefon_unavailable");

    const expectedArtist = normalizeForFuzzyMatch(query.artist);
    const expectedTitle = normalizeForFuzzyMatch(query.title);
    if (!expectedArtist || !expectedTitle) return [];
    const expectedCredits = performerCredits(expectedArtist);
    return [...candidates.values()]
        .flatMap((candidate) => {
            const artist = normalizeForFuzzyMatch(candidate.artist);
            const title = normalizeForFuzzyMatch(candidate.title);
            const matchesArtist = matchesRecordingText(artist, expectedArtist);
            const matchesTitle = matchesRecordingText(title, expectedTitle);
            if (
                (!matchesArtist &&
                    !`|${performerCredits(artist)}|`.includes(
                        `|${expectedCredits}|`,
                    )) ||
                (!matchesTitle &&
                    !editionOf(title, expectedTitle) &&
                    !editionOf(expectedTitle, title))
            ) {
                return [];
            }
            return [
                {
                    candidate,
                    exact: matchesArtist && matchesTitle,
                    distance:
                        candidate.duration === null
                            ? Number.MAX_SAFE_INTEGER
                            : Math.abs(candidate.duration - query.duration),
                },
            ];
        })
        .sort(
            (left, right) =>
                Number(right.exact) - Number(left.exact) ||
                left.distance - right.distance,
        )
        .slice(0, maxCandidates)
        .map(({ candidate }) => candidate);
}

function readDownloadPath(html: string, trackId: string): string {
    const allowedPath =
        /^\/api\/mp3_download\/direct\/([1-9]\d{0,14})\/[A-Za-z0-9_-]{1,512}\/$/;
    const matches = new Set<string>();
    for (const [anchor] of html.matchAll(/<a\s[^<>]*>/gi)) {
        const attrs = attributes(anchor);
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
        if (allowedPath.exec(href)?.[1] === trackId) matches.add(href);
    }
    if (matches.size !== 1) throw new TrackAudioError("sefon_unavailable");
    const [download] = matches;
    return download;
}

function readCdnDestination(location: unknown): Destination {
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
    const hostname =
        cdn.hostname === "cdn1.sefon.pro"
            ? "cdn1.sefon.pro"
            : cdn.hostname === "cdn2.sefon.pro"
              ? "cdn2.sefon.pro"
              : undefined;
    if (
        cdn.protocol !== "https:" ||
        !hostname ||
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
    return { hostname, path: cdn.pathname };
}

async function readSefonResponse(
    { hostname, path }: Destination,
    signal: AbortSignal,
    kind: "page" | "download" | "cdn",
    pageUrl?: string,
): Promise<Buffer> {
    const releaseGuard = retainOutboundLookupGuard(`https://${hostname}`);
    try {
        const response = await new Promise<IncomingMessage>(
            (resolve, reject) => {
                get(
                    {
                        hostname,
                        port: 443,
                        path,
                        headers: {
                            "Accept-Encoding": "identity",
                            ...(pageUrl ? { Referer: pageUrl } : {}),
                        },
                        signal,
                        agent: proxyAgent,
                    },
                    resolve,
                ).once("error", reject);
            },
        );
        try {
            if (kind === "download" && response.statusCode === 302) {
                const cdn = readCdnDestination(response.headers.location);
                response.destroy();
                return await readSefonResponse(cdn, signal, "cdn");
            }
            const type = String(response.headers["content-type"] ?? "")
                .split(";")[0]
                .toLowerCase();
            const audio = kind !== "page";
            const allowedTypes = audio
                ? ["audio/mpeg", "audio/mp3", "application/octet-stream"]
                : ["text/html"];
            if (response.statusCode !== 200 || !allowedTypes.includes(type))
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
            for await (const chunk of response) {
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
            response.destroy();
        }
    } finally {
        releaseGuard();
    }
}

/** Read public Sefon result metadata without resolving media or creating a draft. */
export async function searchSefonTrackAudioCandidates(
    query: SearchQuery,
    signal: AbortSignal,
): Promise<SearchCandidate[]> {
    signal.throwIfAborted();
    if (activeSearches >= maxConcurrentSearches)
        throw new TrackAudioError("import_busy");
    activeSearches++;
    try {
        const params = new URLSearchParams({
            q: `${query.artist} ${query.title}`,
        });
        const page = await readSefonResponse(
            { hostname: "sefon.pro", path: `/search/?${params}` },
            signal,
            "page",
        );
        return readSearchCandidates(page.toString("utf8"), query);
    } catch (error) {
        signal.throwIfAborted();
        if (error instanceof TrackAudioError) throw error;
        throw new TrackAudioError("sefon_unavailable");
    } finally {
        activeSearches--;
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
        const pagePath = path.endsWith("/") ? path : `${path}/`;
        const html = (
            await readSefonResponse(
                { hostname: "sefon.pro", path: pagePath },
                signal,
                "page",
            )
        ).toString("utf8");
        const download = readDownloadPath(html, trackId);
        return await readSefonResponse(
            { hostname: "sefon.pro", path: download },
            signal,
            "download",
            `${origin}${pagePath}`,
        );
    } catch (error) {
        signal.throwIfAborted();
        if (error instanceof TrackAudioError) throw error;
        throw new TrackAudioError("sefon_unavailable");
    } finally {
        activeImports--;
    }
}
