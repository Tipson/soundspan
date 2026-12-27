import {
    isTrackAudioStreamUrl,
    type TrackAudioTarget,
} from "./trackAudioVersions";

let generation = 0;
let active: { target: TrackAudioTarget; playId: string } | null = null;

/** Retire a handle even if the previous Play receipt arrives later. */
export function clearAudioListen() {
    generation++;
    active = null;
}

/** Only offer a report for the exact recording with a successful attribution. */
export function currentAudioListen(target: TrackAudioTarget) {
    return active?.target.source === target.source &&
        active.target.trackId === target.trackId
        ? active.playId
        : null;
}

/** Capture the transport at play start, not at delivery time. Never send the URL. */
export function captureAudioListen(
    target: TrackAudioTarget | null,
    url: string | null,
    save: (playId: string, publishedId: string | null) => Promise<void>,
) {
    clearAudioListen();
    if (!target || !url) return null;
    let path: string;
    try {
        const parsed = new URL(url, "https://soundspan.invalid");
        if (!["http:", "https:"].includes(parsed.protocol)) return null;
        path = parsed.pathname;
    } catch {
        return null;
    }
    if (path.includes("/__offline/audio/")) return null;
    const published = isTrackAudioStreamUrl(path);
    if (!published && path.includes("/track-audio/")) return null;
    const version = published ? path.split("/").at(-2)! : null;
    const token = generation;
    return async (playId: string) => {
        await save(playId, version);
        if (token === generation) active = { target, playId };
    };
}
