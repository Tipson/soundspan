import type { RecordingRequest } from "./types";
import { prisma } from "../../utils/db";

/** Read the authoritative lead artist and duration for a YouTube recording. */
export async function readYouTubeRecoveryRecording(videoId: string) {
    const track = await prisma.trackYtMusic.findUnique({
        where: { videoId },
        select: { title: true, artist: true, duration: true },
    });
    return track && track.duration > 0
        ? {
              title: track.title,
              artists: [track.artist],
              artistCredit: "primary" as const,
              duration: track.duration,
              contentVersion: "unknown" as const,
          }
        : null;
}

/** Recognize a stored lead-artist credit for clients that predate recovery video IDs. */
export async function readLegacyYouTubeRecoveryRecording(
    recording: RecordingRequest,
): Promise<RecordingRequest> {
    if (
        recording.contentVersion !== "unknown" ||
        recording.isrc ||
        recording.artists.length !== 1 ||
        !Number.isInteger(recording.duration)
    )
        return recording;
    const known = await prisma.trackYtMusic.findFirst({
        where: {
            title: recording.title,
            artist: recording.artists[0],
            duration: recording.duration,
        },
        select: { id: true },
    });
    return known ? { ...recording, artistCredit: "primary" } : recording;
}
