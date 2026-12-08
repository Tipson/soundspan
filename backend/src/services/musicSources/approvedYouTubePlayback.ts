import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { config } from "../../config";
import { logger } from "../../utils/logger";
import { musicSourceResolver } from "./runtime";
import type { MusicStreamRequest, RecordingRequest } from "./types";

const log = logger.child("ApprovedYouTubePlayback");
const maxFileBytes = 64 * 1024;
const artist = z.string().trim().min(1).max(100);
const title = z.string().trim().min(1).max(200);
const duration = z.number().positive().max(3600);
const native = z.discriminatedUnion("provider", [
    z.object({
        provider: z.literal("vk"),
        id: z.string().regex(/^-?\d{1,20}_\d{1,20}$/),
    }),
    z.object({
        provider: z.literal("yandex"),
        id: z.string().regex(/^\d{1,20}$/),
    }),
]);
const approvals = z
    .array(
        z.object({
            youtube: z.object({
                videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
                title,
                artist,
                duration,
            }),
            native: native.and(
                z.object({
                    title,
                    artists: z.array(artist).min(1).max(10),
                    duration,
                    contentVersion: z.enum(["explicit", "clean", "unknown"]),
                }),
            ),
        }),
    )
    .max(100);

async function readApprovals() {
    try {
        const path = resolve(
            config.music.musicPath,
            ".track-audio",
            "approved-youtube-playback.json",
        );
        const file = await open(path, "r");
        try {
            const info = await file.stat();
            if (!info.isFile() || info.size > maxFileBytes) return [];
            const contents = Buffer.alloc(maxFileBytes + 1);
            const { bytesRead } = await file.read(
                contents,
                0,
                contents.length,
                0,
            );
            if (bytesRead > maxFileBytes) return [];
            return approvals.parse(
                JSON.parse(contents.toString("utf8", 0, bytesRead)),
            );
        } finally {
            await file.close();
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            log.warn("Could not read approved YouTube playback configuration");
        return [];
    }
}

/** Open an operator-approved equivalent, revalidating its provider identity and metadata. */
export async function resolveApprovedYouTubePlayback(
    userId: string,
    original: { videoId: string } | RecordingRequest,
    signal: AbortSignal,
    initialRequest?: MusicStreamRequest,
) {
    signal.throwIfAborted();
    const matches = (await readApprovals()).filter(({ youtube }) =>
        "videoId" in original
            ? youtube.videoId === original.videoId
            : original.contentVersion === "unknown" &&
              !original.isrc &&
              original.artists.length === 1 &&
              youtube.artist === original.artists[0] &&
              youtube.title === original.title &&
              youtube.duration === original.duration,
    );
    signal.throwIfAborted();
    if (matches.length !== 1) return null;
    const { provider, id, ...recording } = matches[0].native;
    try {
        return await musicSourceResolver.resolve(
            userId,
            recording,
            AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
            provider,
            id,
            ...((initialRequest ? [initialRequest] : []) as [
                MusicStreamRequest?,
            ]),
        );
    } catch {
        signal.throwIfAborted();
        return null;
    }
}
