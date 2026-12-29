import { channel } from "node:diagnostics_channel";
import type { ClientRequest, IncomingMessage } from "node:http";
import { config } from "../config";

const hosts = new Map([
    ["api.music.yandex.net", "Яндекс Музыка"],
    ["api.vk.com", "VK Музыка"],
    ["sefon.pro", "Sefon"],
    ["api.audius.co", "Audius"],
    ["lrclib.net", "LRCLIB"],
    ["api.deezer.com", "Deezer"],
    ["itunes.apple.com", "iTunes"],
    ["ws.audioscrobbler.com", "Last.fm"],
    ["musicbrainz.org", "MusicBrainz"],
    ["api.listenbrainz.org", "ListenBrainz"],
    ["coverartarchive.org", "Cover Art Archive"],
]);
const streamer = URL.parse(config.ytmusicStreamer?.url ?? "")?.host;
const youtube = "YouTube Music";
const sources = [youtube, ...hosts.values()].map((name) => ({
    name,
    available: null as boolean | null,
    checkedAt: null as number | null,
    latencyMs: null as number | null,
    errors: 0,
    lastError: null as string | null,
}));

// Node HTTP client observations only. Keep neither the destination URL nor
// request headers, account details or raw errors in the recorded state.
const pending = new WeakMap<
    ClientRequest,
    { source: (typeof sources)[number]; start: number }
>();

function finish(request: ClientRequest, failure: string | null) {
    const sample = pending.get(request);
    if (!sample) return;
    pending.delete(request);
    const { source, start } = sample;
    source.checkedAt = Date.now();
    source.latencyMs = Math.round(performance.now() - start);
    source.available = failure === null;
    if (failure) {
        source.errors++;
        source.lastError = failure;
    }
}

// The API imports this module at router startup; snapshots do not subscribe,
// create HTTP traffic or run any periodic checks.
channel("http.client.request.created").subscribe((message) => {
    const { request } = message as { request: ClientRequest };
    const host = request.getHeader("host");
    if (typeof host !== "string") return;
    const name = host === streamer ? youtube : hosts.get(host);
    const source = sources.find((row) => row.name === name);
    if (!source) return;
    pending.set(request, { source, start: performance.now() });
    request.once("timeout", () => finish(request, "TIMEOUT"));
});

channel("http.client.response.finish").subscribe((message) => {
    const { request, response } = message as {
        request: ClientRequest;
        response: IncomingMessage;
    };
    const status = response.statusCode;
    // Missing lyrics, artwork or recordings do not mean a transport outage.
    if (
        status !== undefined &&
        Number.isInteger(status) &&
        status >= 100 &&
        status <= 999
    )
        finish(
            request,
            status >= 400 && status !== 404 ? `HTTP ${status}` : null,
        );
});

channel("http.client.request.error").subscribe((message) => {
    const { request, error } = message as {
        request: ClientRequest;
        error: NodeJS.ErrnoException;
    };
    if (!pending.has(request)) return;
    switch (error.code) {
        case "ABORT_ERR":
        case "ERR_CANCELED":
            pending.delete(request);
            return;
        case "ECONNABORTED":
        case "ETIMEDOUT":
            return finish(request, "TIMEOUT");
        case "ECONNRESET":
        case "ECONNREFUSED":
        case "ENOTFOUND":
        case "EAI_AGAIN":
            return finish(request, error.code);
        default:
            return finish(request, "NETWORK");
    }
});

/** Copy the last passive HTTP observation and cumulative failures per source in this API process. */
export function musicSourceHealthSnapshot() {
    return sources.map((source) => ({ ...source }));
}
