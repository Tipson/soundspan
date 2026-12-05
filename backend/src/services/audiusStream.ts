import axios, {
    type AxiosResponseHeaders,
    type RawAxiosResponseHeaders,
} from "axios";
import { Agent } from "node:https";
import { Readable } from "node:stream";
import {
    isAllowedAudiusContentNodeUrl,
    isAllowedAudiusCdnUrl,
    isAllowedAudiusStreamUrl,
} from "@soundspan/media-metadata-contract";
import { config } from "../config";
import {
    resolveSafeOutboundUrl,
    resolveSafeOutboundRedirectTarget,
} from "./outboundUrlSafety";

/** Use a dedicated authenticated HTTPS tunnel only for validated Audius destinations. */
export const audiusHttpsAgent = config.audiusHttpsProxy
    ? new Agent({
          keepAlive: true,
          proxyEnv: { HTTPS_PROXY: config.audiusHttpsProxy },
      })
    : undefined;

/** Sanitized unsupported transport result; never contains signed URLs or raw headers. */
export class AudiusStreamUnavailableError extends Error {
    constructor(readonly status = 422) {
        super("Audius media node is unavailable or unsupported");
    }
}

const MAX_MEDIA_BYTES = 128 * 1024 * 1024;

function verifiedMediaHeaders(
    status: number,
    upstream: AxiosResponseHeaders | RawAxiosResponseHeaders,
    requestedRange?: string,
): Record<string, string> | null {
    const type = String(upstream["content-type"] ?? "");
    const length = String(upstream["content-length"] ?? "");
    const count = Number(length);
    const validSize = (value: string) =>
        /^\d+$/.test(value) && Number(value) <= MAX_MEDIA_BYTES;
    if (
        !/^audio\/[a-z\d.+-]+$/i.test(type) ||
        !validSize(length) ||
        count === 0 ||
        (upstream["content-encoding"] &&
            upstream["content-encoding"] !== "identity")
    )
        return null;
    const headers: Record<string, string> = {
        "content-type": type,
        "content-length": length,
        "accept-ranges": "bytes",
    };
    if (status === 200 && !requestedRange) return headers;
    if (status !== 206 || !requestedRange) return null;
    const actual = String(upstream["content-range"] ?? "");
    const received = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(actual);
    const requested = /^bytes=(\d*)-(\d*)$/.exec(requestedRange);
    if (
        !received ||
        !requested ||
        received.slice(1).some((value) => !validSize(value))
    )
        return null;
    const [, start, end, size] = received.map(Number);
    const first = requested[1]
        ? Number(requested[1])
        : Math.max(0, size - Number(requested[2]));
    const last =
        requested[1] && requested[2]
            ? Math.min(size - 1, Number(requested[2]))
            : size - 1;
    if (start !== first || end > last || count !== end - start + 1) return null;
    return { ...headers, "content-range": actual };
}

/** Fetch only approved terminal media through the Audius proxy, with bounded byte ranges. */
export async function openAudiusProxyMedia(
    url: string,
    range: string | undefined,
    signal: AbortSignal,
) {
    if (!audiusHttpsAgent || !isAllowedAudiusStreamUrl(url))
        throw new AudiusStreamUnavailableError();
    const target = await awaitAudiusDeadline(
        resolveSafeOutboundUrl(url),
        signal,
    );
    if (!target) throw new AudiusStreamUnavailableError();
    const response = await axios.get<Readable>(target, {
        timeout: 8000,
        signal,
        proxy: false,
        httpsAgent: audiusHttpsAgent,
        maxRedirects: 0,
        responseType: "stream",
        decompress: false,
        headers: {
            Accept: "audio/*",
            "Accept-Encoding": "identity",
            ...(range ? { Range: range } : {}),
        },
        validateStatus: () => true,
    });
    const headers = verifiedMediaHeaders(
        response.status,
        response.headers,
        range,
    );
    if (headers)
        return { status: response.status, headers, body: response.data };
    response.data.destroy();
    if (response.status === 416) throw new AudiusStreamUnavailableError(416);
    if (response.status === 429) throw new AudiusStreamUnavailableError(429);
    throw new AudiusStreamUnavailableError();
}

/** Await DNS validation within the caller's shared deadline without retaining abort listeners. */
export function awaitAudiusDeadline<T>(
    work: Promise<T>,
    signal: AbortSignal,
): Promise<T> {
    return new Promise((resolve, reject) => {
        const abort = () => reject(new Error("Audius request cancelled"));
        if (signal.aborted) {
            void work.then(
                () => {},
                () => {},
            );
            abort();
            return;
        }
        signal.addEventListener("abort", abort, { once: true });
        work.then(resolve, reject).finally(() =>
            signal.removeEventListener("abort", abort),
        );
    });
}

/** Inspect official → content node → optional exact CDN with at most three GETs. */
export async function resolveAudiusStreamRedirect(
    path: string,
    signal: AbortSignal,
): Promise<string> {
    if (!/^\/tracks\/[A-Za-z0-9]{3,32}\/stream\?app_name=Soundspan$/.test(path))
        throw new Error("Invalid Audius stream path");
    const current = await awaitAudiusDeadline(
        resolveSafeOutboundUrl(`https://api.audius.co/v1${path}`),
        signal,
    );
    if (!current) throw new AudiusStreamUnavailableError();
    signal.throwIfAborted();
    const options = {
        signal,
        timeout: 8000,
        proxy: false as const,
        httpsAgent: audiusHttpsAgent,
        maxRedirects: 0,
        maxContentLength: 4096,
        headers: { Accept: "audio/*" },
        validateStatus: () => true,
    };
    const response = await axios.get(current, {
        ...options,
        responseType: "stream",
    });
    // The official endpoint must redirect. Destroy even unexpected status bodies immediately.
    response.data?.destroy();
    const location: unknown = response.headers.location;
    if (response.status === 429) throw new AudiusStreamUnavailableError(429);
    if (response.status !== 302 || !isAllowedAudiusContentNodeUrl(location))
        throw new AudiusStreamUnavailableError();
    const target = await awaitAudiusDeadline(
        resolveSafeOutboundRedirectTarget(location, current),
        signal,
    );
    if (!target) throw new AudiusStreamUnavailableError();
    signal.throwIfAborted();
    // GET signatures may not authorize HEAD. Range qualification also verifies seek transport.
    let candidate = target;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        signal.throwIfAborted();
        const terminal = await axios.get(candidate, {
            ...options,
            responseType: "stream",
            headers: { Accept: "audio/*", Range: "bytes=0-0" },
        });
        // Headers-only: never read or buffer an upstream media body, even if Range was ignored.
        terminal.data?.destroy();
        if (terminal.status === 429)
            throw new AudiusStreamUnavailableError(429);
        if (
            terminal.status === 206 &&
            /^audio\//i.test(String(terminal.headers["content-type"] ?? "")) &&
            /^bytes 0-0\/[1-9]\d*$/.test(
                String(terminal.headers["content-range"] ?? ""),
            )
        )
            return candidate;
        const next: unknown = terminal.headers.location;
        if (
            attempt !== 0 ||
            (terminal.status !== 302 && terminal.status !== 307) ||
            !isAllowedAudiusCdnUrl(next) ||
            new URL(next).pathname.split("/").at(-1) !==
                new URL(target).pathname.split("/").at(-1)
        )
            throw new AudiusStreamUnavailableError();
        const safe = await awaitAudiusDeadline(
            resolveSafeOutboundRedirectTarget(next, candidate),
            signal,
        );
        if (!safe) throw new AudiusStreamUnavailableError();
        candidate = safe;
    }
    throw new AudiusStreamUnavailableError();
}
