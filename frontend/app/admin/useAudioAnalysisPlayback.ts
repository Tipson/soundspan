import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import type { AudioAnalysisSide } from "@/lib/api/media";
import { audioReviewsRu as copy } from "@/lib/i18n/audioReviewsRu";

type PlaybackNotice = {
    id: string;
    side: AudioAnalysisSide;
} & ({ state: "loading" | "playing" } | { state: "error"; message: string });

/** Owns one disposable preview for the review queue, separate from the music player. */
export function useAudioAnalysisPlayback() {
    const active = useRef<{
        id: string;
        audio: HTMLAudioElement;
        controller: AbortController;
    } | null>(null);
    const [notice, setNotice] = useState<PlaybackNotice | null>(null);

    const release = useCallback((id?: string) => {
        const attempt = active.current;
        if (!attempt || (id && attempt.id !== id)) return;
        active.current = null;
        attempt.controller.abort();
        attempt.audio.pause();
        attempt.audio.removeAttribute("src");
        attempt.audio.load();
    }, []);

    const stop = useCallback(
        (id?: string) => {
            release(id);
            setNotice((current) =>
                !id || current?.id === id ? null : current,
            );
        },
        [release],
    );

    useEffect(() => () => release(), [release]);

    function play(id: string, side: AudioAnalysisSide, startMs = 0) {
        stop();
        const audio = new Audio();
        const controller = new AbortController();
        const { signal } = controller;
        active.current = { id, audio, controller };
        setNotice({ id, side, state: "loading" });
        let checking = false;

        const onError = async () => {
            if (signal.aborted || checking) return;
            checking = true;
            // MediaError does not reveal the HTTP status. Probe only the same side.
            const status = await api
                .probeAudioAnalysis(id, side, signal)
                .catch(() => null);
            if (signal.aborted) return;
            release(id);
            setNotice({
                id,
                side,
                state: "error",
                message:
                    status === 404
                        ? copy.audioMissing
                        : status === 409
                          ? copy.audioChanged
                          : copy.audioError,
            });
        };
        audio.addEventListener("error", () => void onError(), { signal });
        audio.addEventListener("ended", () => stop(id), { signal });
        audio.src = api.getAudioAnalysisUrl(id, side);
        audio.currentTime = startMs / 1000;
        // Call play within the click gesture; do not await a network request first.
        void audio.play().then(
            () => {
                if (!signal.aborted && !checking)
                    setNotice({ id, side, state: "playing" });
            },
            () => void onError(),
        );
    }

    return { notice, play, stop };
}
