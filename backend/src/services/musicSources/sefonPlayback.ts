import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { normalizeForFuzzyMatch } from "../../utils/artistNormalization";
import { parseRangeHeader } from "../../utils/rangeParser";
import { matchesRecordingText } from "../../utils/recordingTransliteration";
import { fitsTrackAudioDuration } from "../trackAudioDuration";
import type {
    MusicSourceStream,
    MusicStreamRequest,
    RecordingRequest,
} from "./types";

const leaseTtlMs = 10 * 60_000;
const maxLeases = 4;
const singleRange = /^bytes=(?:\d+-\d*|-\d+)$/;

/** Resolve bounded Sefon audio and keep one stable representation per owned lease. */
export function createSefonPlayback() {
    const leases = new Map<
        string,
        { userId: string; bytes: Buffer; etag: string; expiresAt: number }
    >();
    let active = 0;
    async function discover(
        userId: string,
        wanted: RecordingRequest,
        signal: AbortSignal,
    ) {
        signal.throwIfAborted();
        if (
            wanted.isrc ||
            wanted.artists.length !== 1 ||
            wanted.contentVersion !== "unknown"
        )
            return null;
        for (const [id, lease] of leases)
            if (lease.expiresAt <= Date.now()) leases.delete(id);
        if (leases.size >= maxLeases) return null;
        try {
            const { loadSefonDraftMp3, searchSefonTrackAudioCandidates } =
                await import("../trackAudioSefon");
            signal.throwIfAborted();
            const [artist] = wanted.artists;
            const candidates = await searchSefonTrackAudioCandidates(
                { title: wanted.title, artist, duration: wanted.duration },
                signal,
            );
            signal.throwIfAborted();
            const titleKey = normalizeForFuzzyMatch(wanted.title);
            const artistKey = normalizeForFuzzyMatch(artist);
            const exact = candidates.filter(
                (entry) =>
                    matchesRecordingText(
                        normalizeForFuzzyMatch(entry.title),
                        titleKey,
                    ) &&
                    matchesRecordingText(
                        normalizeForFuzzyMatch(entry.artist),
                        artistKey,
                    ) &&
                    entry.duration !== null &&
                    fitsTrackAudioDuration(wanted.duration, entry.duration),
            );
            const distance = (entry: (typeof exact)[number]) =>
                Math.abs((entry.duration ?? Infinity) - wanted.duration);
            exact.sort((a, b) => distance(a) - distance(b));
            if (
                !exact[0] ||
                (exact[1] && distance(exact[0]) === distance(exact[1]))
            )
                return null;
            const bytes = await loadSefonDraftMp3(exact[0].url, signal);
            signal.throwIfAborted();
            const { parseBuffer } = await import("music-metadata");
            const { format } = await parseBuffer(bytes, "audio/mpeg", {
                duration: true,
                skipCovers: true,
            });
            signal.throwIfAborted();
            if (
                leases.size >= maxLeases ||
                format.container !== "MPEG" ||
                !format.codec?.endsWith("Layer 3") ||
                !fitsTrackAudioDuration(wanted.duration, format.duration ?? NaN)
            )
                return null;
            const leaseId = randomBytes(24).toString("hex");
            const expiresAt = Date.now() + leaseTtlMs;
            const etag =
                '"' + createHash("sha256").update(bytes).digest("hex") + '"';
            leases.set(leaseId, { userId, bytes, etag, expiresAt });
            return {
                leaseId,
                expiresAt,
                provider: "sefon" as const,
                streamPath: `/api/music-sources/leases/${leaseId}/stream`,
            };
        } catch {
            signal.throwIfAborted();
            return null;
        }
    }
    return {
        async resolve(
            userId: string,
            wanted: RecordingRequest,
            signal: AbortSignal,
        ) {
            signal.throwIfAborted();
            if (active >= 2) return null;
            const timeout = new AbortController();
            const attempt = AbortSignal.any([signal, timeout.signal]);
            let stop!: () => void;
            const cancelled = new Promise<null>((resolve) => {
                stop = () => resolve(null);
                attempt.addEventListener("abort", stop, { once: true });
            });
            const timer = setTimeout(() => timeout.abort(), 4000).unref();
            // Release capacity only after the actual work settles, even if a
            // dependency ignores cancellation while parsing a large buffer.
            active++;
            const work = discover(userId, wanted, attempt).finally(() => {
                active--;
            });
            try {
                const result = await Promise.race([work, cancelled]);
                signal.throwIfAborted();
                return result;
            } finally {
                clearTimeout(timer);
                attempt.removeEventListener("abort", stop);
            }
        },
        open(
            userId: string,
            id: string,
            request: MusicStreamRequest,
        ): MusicSourceStream | null {
            const lease = leases.get(id);
            if (
                !lease ||
                lease.userId !== userId ||
                lease.expiresAt <= Date.now()
            )
                return null;
            const size = lease.bytes.length;
            const headers: Record<string, string> = {
                "content-type": "audio/mpeg",
                "accept-ranges": "bytes",
                etag: lease.etag,
            };
            const range =
                !request.ifRange || request.ifRange === lease.etag
                    ? request.range
                    : undefined;
            let data = lease.bytes;
            if (range) {
                const parsed = singleRange.test(range)
                    ? parseRangeHeader(range, size)
                    : null;
                if (!parsed?.ok)
                    return {
                        status: 416,
                        headers: {
                            ...headers,
                            "content-range": `bytes */${size}`,
                        },
                        data: Readable.from([]),
                    };
                data = data.subarray(parsed.start, parsed.end + 1);
                headers["content-range"] =
                    `bytes ${parsed.start}-${parsed.end}/${size}`;
            }
            headers["content-length"] = String(data.length);
            return {
                status: range ? 206 : 200,
                headers,
                data: Readable.from(request.head ? [] : [data]),
            };
        },
        discard(userId: string, id: string) {
            if (leases.get(id)?.userId === userId) leases.delete(id);
        },
    };
}
