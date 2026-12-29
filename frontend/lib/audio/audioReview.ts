import {
    isTrackAudioStreamUrl,
    type TrackAudioTarget,
} from "./trackAudioVersions";

interface AudioListenCapture {
    target: TrackAudioTarget;
    publishedId: string | null;
    playId: string | null;
    invalidated: boolean;
}

let current: AudioListenCapture | null = null;

/** Retire a handle even if the previous Play receipt arrives later. */
export function clearAudioListen() {
    current = null;
}

/** Only offer a report for the exact recording with a successful attribution. */
export function currentAudioListen(target: TrackAudioTarget) {
    return current?.target.source === target.source &&
        current.target.trackId === target.trackId
        ? current.playId
        : null;
}

/** A standard recovery stream makes a published listen mixed within the same Play. */
export function invalidatePublishedAudioListen(
    target: TrackAudioTarget | null,
) {
    if (
        target &&
        current?.publishedId &&
        current.target.source === target.source &&
        current.target.trackId === target.trackId
    ) {
        current.invalidated = true;
        clearAudioListen();
    }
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
    const capture: AudioListenCapture = {
        target,
        publishedId: published ? path.split("/").at(-2)! : null,
        playId: null,
        invalidated: false,
    };
    current = capture;
    return async (playId: string) => {
        // A replaced transport invalidates pending delivery, unlike an ordinary
        // occurrence change where historical attribution can still be saved.
        if (capture.invalidated) return;
        await save(playId, capture.publishedId);
        if (capture === current) capture.playId = playId;
    };
}
