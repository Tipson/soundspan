import { spawn } from "node:child_process";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import axios from "axios";
import { config } from "../config";
import { resolveFfmpegBinaryPath } from "../utils/configValidator";
import { getSystemSettings } from "../utils/systemSettings";
import {
    MAX_TRACK_AUDIO_DRAFT_BYTES,
    TrackAudioError,
} from "./trackAudioVersions";
import { ytMusicService } from "./youtubeMusic";

const maxInputBytes = 48 * 1024 * 1024;
const maxConcurrentImports = 2;
let activeImports = 0;

async function convertToMp3(
    input: Readable,
    signal: AbortSignal,
): Promise<Buffer> {
    const child = spawn(
        resolveFfmpegBinaryPath(config.streaming.ffmpegPathOverride),
        [
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-protocol_whitelist",
            "pipe",
            "-i",
            "pipe:0",
            "-map",
            "0:a:0",
            "-map_metadata",
            "-1",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "128k",
            "-write_xing",
            "0",
            "-f",
            "mp3",
            "pipe:1",
        ],
        { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, signal },
    );
    const closed = new Promise<number | null>((resolve) =>
        child.once("close", resolve),
    );
    const finished = new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        void closed.then((code) => {
            if (code === 0) resolve();
            else reject(new TrackAudioError("invalid_audio"));
        });
    });
    let inputBytes = 0;
    let outputBytes = 0;
    const chunks: Buffer[] = [];
    const inputLimit = new Transform({
        transform(chunk: Buffer, _encoding, done) {
            inputBytes += chunk.length;
            if (inputBytes > maxInputBytes)
                return done(new TrackAudioError("audio_too_large"));
            return done(null, chunk);
        },
    });
    const output = new Writable({
        write(chunk: Buffer, _encoding, done) {
            outputBytes += chunk.length;
            if (outputBytes > MAX_TRACK_AUDIO_DRAFT_BYTES)
                return done(new TrackAudioError("audio_too_large"));
            chunks.push(chunk);
            return done();
        },
    });
    try {
        await Promise.all([
            pipeline(input, inputLimit, child.stdin, { signal }),
            pipeline(child.stdout, output, { signal }),
            finished,
        ]);
        return Buffer.concat(chunks, outputBytes);
    } finally {
        if (child.pid && child.exitCode === null && child.signalCode === null)
            child.kill("SIGKILL");
        await closed;
    }
}

/** Convert a YouTube ID with the existing server media proxy for a private draft. */
export async function loadYouTubeDraftMp3(
    videoId: string,
    signal: AbortSignal,
): Promise<Buffer> {
    if (activeImports >= maxConcurrentImports)
        throw new TrackAudioError("import_busy");
    activeImports++;
    let input: Readable | undefined;
    try {
        const settings = await getSystemSettings();
        signal.throwIfAborted();
        if (!settings?.ytMusicEnabled)
            throw new TrackAudioError("youtube_unavailable");
        const response = await ytMusicService.getStreamProxy(
            "__public__",
            videoId,
            "high",
            undefined,
            { signal, timeoutMs: 60_000, purpose: "analysis" },
        );
        if (!(response.data instanceof Readable))
            throw new TrackAudioError("youtube_unavailable");
        input = response.data;
        signal.throwIfAborted();
        if (Number(response.headers["content-length"]) > maxInputBytes)
            throw new TrackAudioError("audio_too_large");
        return await convertToMp3(input, signal);
    } catch (error) {
        if (
            axios.isAxiosError(error) &&
            error.response?.data instanceof Readable
        )
            error.response.data.destroy();
        signal.throwIfAborted();
        if (error instanceof TrackAudioError) throw error;
        throw new TrackAudioError("youtube_unavailable");
    } finally {
        input?.destroy();
        activeImports--;
    }
}
