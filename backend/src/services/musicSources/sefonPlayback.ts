import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { normalizeForFuzzyMatch } from "../../utils/artistNormalization";
import { parseRangeHeader } from "../../utils/rangeParser";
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
    return {
        async resolve(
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
                const [artist] = wanted.artists;
                const candidates = await searchSefonTrackAudioCandidates(
                    { title: wanted.title, artist, duration: wanted.duration },
                    signal,
                );
                const exact = candidates.filter(
                    (entry) =>
                        normalizeForFuzzyMatch(entry.title) ===
                            normalizeForFuzzyMatch(wanted.title) &&
                        normalizeForFuzzyMatch(entry.artist) ===
                            normalizeForFuzzyMatch(artist) &&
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
                    !fitsTrackAudioDuration(
                        wanted.duration,
                        format.duration ?? NaN,
                    )
                )
                    return null;
                const leaseId = randomBytes(24).toString("hex");
                const expiresAt = Date.now() + leaseTtlMs;
                const etag =
                    '"' +
                    createHash("sha256").update(bytes).digest("hex") +
                    '"';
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
