import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { config } from "../config";
import { prisma } from "../utils/db";
import { trackAudioLocalSnapshotWhere } from "./trackAudioAnalyses";

const MAX_AUDIO_BYTES = 32 * 1024 * 1024;
const MAX_LYRICS_BYTES = 256 * 1024;
const DIRECTORY_FLAGS =
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE_FLAGS =
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
const audioTypes = new Map([
    [".aac", "audio/aac"],
    [".aif", "audio/aiff"],
    [".aiff", "audio/aiff"],
    [".alac", "audio/mp4"],
    [".flac", "audio/flac"],
    [".m4a", "audio/mp4"],
    [".mka", "audio/x-matroska"],
    [".mp3", "audio/mpeg"],
    [".mp4", "audio/mp4"],
    [".oga", "audio/ogg"],
    [".ogg", "audio/ogg"],
    [".opus", "audio/ogg"],
    [".wav", "audio/wav"],
    [".webm", "audio/webm"],
    [".wma", "audio/x-ms-wma"],
]);

const notFound = { error: "analysis_audio_not_found", status: 404 } as const;
const conflict = { error: "analysis_audio_conflict", status: 409 } as const;
const noLyrics = { plainLyrics: null, syncedLyrics: null };

type MediaError = typeof notFound | typeof conflict;
type LocalBytes = { bytes: Buffer; modifiedMs: number };
type Snapshot = LocalBytes & { trackId: string; filePath: string };
type AnalysisMissing = typeof notFound & { analysisMissing: true };

async function readBoundedLocalFile(
    catalogPath: string,
    limit: number,
): Promise<LocalBytes | MediaError> {
    const root = resolve(config.music.musicPath);
    const name = relative(root, resolve(root, catalogPath));
    if (
        !name ||
        name === ".." ||
        name.startsWith(`..${sep}`) ||
        isAbsolute(name)
    )
        return conflict;

    try {
        const canonicalRoot = await realpath(root);
        const segments = name.split(sep);
        const filename = segments.pop()!;
        // Pin each directory while opening its child. On the backend's Linux
        // runtime this is a descriptor-relative walk without following catalog
        // symlinks, including if a parent is swapped during the read.
        let directory = await open(canonicalRoot, DIRECTORY_FLAGS);
        try {
            for (const segment of segments) {
                const next = await open(
                    `/proc/self/fd/${directory.fd}/${segment}`,
                    DIRECTORY_FLAGS,
                );
                const previous = directory;
                directory = next;
                await previous.close();
            }
            const pathname = `/proc/self/fd/${directory.fd}/${filename}`;
            if (!(await lstat(pathname)).isFile()) return conflict;
            const file = await open(pathname, FILE_FLAGS);
            try {
                const stat = await file.stat();
                if (
                    !stat.isFile() ||
                    stat.size === 0 ||
                    stat.size > limit ||
                    (await realpath(`/proc/self/fd/${file.fd}`)) !==
                        join(canonicalRoot, name)
                )
                    return conflict;

                // One extra byte detects growth; never allocate using a later size.
                const buffer = Buffer.allocUnsafe(stat.size + 1);
                let offset = 0;
                while (offset < buffer.length) {
                    const { bytesRead } = await file.read(
                        buffer,
                        offset,
                        buffer.length - offset,
                        offset,
                    );
                    if (bytesRead === 0) break;
                    offset += bytesRead;
                }
                if (offset !== stat.size) return conflict;
                return {
                    bytes: buffer.subarray(0, offset),
                    modifiedMs: stat.mtimeMs,
                };
            } finally {
                await file.close();
            }
        } finally {
            await directory.close();
        }
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT"
            ? notFound
            : conflict;
    }
}

async function readSnapshot(
    id: string,
    side: "current" | "reference",
): Promise<Snapshot | MediaError | AnalysisMissing> {
    const analysis = await prisma.trackAudioAnalysis.findUnique({
        where: { id },
        select: {
            source: true,
            trackId: true,
            referenceTrackId: true,
            candidateLibraryTrackId: true,
            currentSha256: true,
            referenceSha256: true,
        },
    });
    if (!analysis) return { ...notFound, analysisMissing: true as const };
    const trackId =
        side === "reference"
            ? analysis.referenceTrackId
            : analysis.source === "library"
              ? analysis.trackId
              : analysis.candidateLibraryTrackId;
    if (!trackId) return notFound;
    const track = await prisma.track.findFirst({
        where: { id: trackId, ...trackAudioLocalSnapshotWhere },
        select: { filePath: true },
    });
    if (!track?.filePath) return notFound;
    const file = await readBoundedLocalFile(track.filePath, MAX_AUDIO_BYTES);
    if ("error" in file) return file;
    const expected =
        side === "reference"
            ? analysis.referenceSha256
            : analysis.currentSha256;
    if (createHash("sha256").update(file.bytes).digest("hex") !== expected)
        return conflict;
    return { ...file, trackId, filePath: track.filePath };
}

/** Load the precise local side of an analysis, or a sanitized not-found/conflict result. */
export async function readTrackAudioAnalysisPreview(
    id: string,
    side: "current" | "reference",
): Promise<{ bytes: Buffer; contentType: string } | MediaError> {
    const snapshot = await readSnapshot(id, side);
    if ("error" in snapshot) return snapshot;
    return {
        bytes: snapshot.bytes,
        contentType:
            audioTypes.get(extname(snapshot.filePath).toLowerCase()) ??
            "application/octet-stream",
    };
}

/** Read only existing local text for the byte-verified reference, never a provider cache. */
export async function readTrackAudioAnalysisLyrics(
    id: string,
): Promise<
    | { plainLyrics: string | null; syncedLyrics: string | null }
    | typeof notFound
> {
    const snapshot = await readSnapshot(id, "reference");
    if ("error" in snapshot)
        return "analysisMissing" in snapshot ? notFound : noLyrics;
    const cached = await prisma.trackLyrics.findUnique({
        where: { trackId: snapshot.trackId },
        select: {
            source: true,
            plainLyrics: true,
            syncedLyrics: true,
            updatedAt: true,
        },
    });
    if (
        cached?.source === "embedded" &&
        cached.updatedAt.getTime() >= Math.trunc(snapshot.modifiedMs)
    ) {
        const { plainLyrics, syncedLyrics } = cached;
        const size =
            Buffer.byteLength(plainLyrics ?? "") +
            Buffer.byteLength(syncedLyrics ?? "");
        if (size > 0 && size <= MAX_LYRICS_BYTES)
            return { plainLyrics, syncedLyrics };
    }

    const extension = extname(snapshot.filePath);
    const stem = snapshot.filePath.slice(
        0,
        snapshot.filePath.length - extension.length,
    );
    const sidecar = await readBoundedLocalFile(`${stem}.lrc`, MAX_LYRICS_BYTES);
    if ("error" in sidecar) return noLyrics;
    try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(
            sidecar.bytes,
        );
        if (!text.trim()) return noLyrics;
        return /^\s*\[\d+:\d{2}(?:[.:]\d{1,3})?\]/m.test(text)
            ? { plainLyrics: null, syncedLyrics: text }
            : { plainLyrics: text, syncedLyrics: null };
    } catch {
        return noLyrics;
    }
}
