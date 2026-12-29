import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type {
    AudioAnalysisDecision,
    AudioReviewAnalysis,
} from "@/lib/api/media";
import { audioReviewsRu as copy } from "@/lib/i18n/audioReviewsRu";
import { queryKeys } from "@/lib/queryKeys";
import type { useAudioAnalysisPlayback } from "./useAudioAnalysisPlayback";

const decisions = ["confirmed", "dismissed", "uncertain"] as const;

function formatTime(ms: number) {
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.floor(ms / 1_000) % 60;
    return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(ms % 1_000).padStart(3, "0")}`;
}

function AnalysisLyrics({ id }: { id: string }) {
    const { data, isPending, isError } = useQuery({
        queryKey: queryKeys.audioAnalysisLyrics(id),
        queryFn: ({ signal }) => api.getAudioAnalysisLyrics(id, signal),
        retry: false,
        gcTime: 0,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
    });
    if (isPending) return <p role="status">{copy.loadingLyrics}</p>;
    if (isError) return <p role="alert">{copy.lyricsError}</p>;
    const text = data.syncedLyrics?.trim() || data.plainLyrics?.trim();
    return text ? (
        <p className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-line p-3">
            {text}
        </p>
    ) : (
        <p role="status">{copy.lyricsMissing}</p>
    );
}

/** Show local evidence and save an analysis decision without updating publication. */
export function AudioAnalysisReview({
    analysis,
    playback: { notice, play, stop },
    refresh,
    buttonClassName,
}: {
    analysis: AudioReviewAnalysis;
    playback: ReturnType<typeof useAudioAnalysisPlayback>;
    refresh: () => Promise<void>;
    buttonClassName: string;
}) {
    const [showLyrics, setShowLyrics] = useState(false);
    const { id } = analysis;
    const outcome = useMutation({
        mutationFn: (decision: AudioAnalysisDecision) =>
            api.decideAudioAnalysis(id, decision),
        onSuccess: refresh,
    });
    useEffect(() => () => stop(id), [id, stop]);

    const hasCurrent =
        analysis.source === "library" ||
        Boolean(analysis.candidateLibraryTrackId);
    const hasReference = Boolean(analysis.referenceTrackId);
    const currentNotice = notice?.id === id ? notice : null;

    return (
        <>
            <p>
                {copy.priority} {analysis.priority ?? copy.noPriority}
            </p>
            <p role="status">
                {copy.analysisDecision}{" "}
                {analysis.decision
                    ? copy.analysisDecisions[analysis.decision]
                    : copy.noAnalysisDecision}
            </p>
            <div
                className="flex flex-wrap gap-2"
                role="group"
                aria-label={copy.analysisDecision}
            >
                {decisions.map((value) => (
                    <button
                        key={value}
                        type="button"
                        className={buttonClassName}
                        disabled={
                            outcome.isPending || analysis.decision === value
                        }
                        onClick={() => outcome.mutate(value)}
                    >
                        {copy.analysisActions[value]}
                    </button>
                ))}
            </div>
            {outcome.isError && (
                <p role="alert">{copy.analysisDecisionError}</p>
            )}
            <details
                className="space-y-2 text-sm"
                onToggle={(event) => {
                    if (!event.currentTarget.open) {
                        stop(id);
                        setShowLyrics(false);
                    } else if (notice && notice.id !== id) {
                        stop(notice.id);
                    }
                }}
            >
                <summary className="cursor-pointer rounded-lg py-3 focus-visible:outline-2 focus-visible:outline-brand-light">
                    {copy.evidence}
                </summary>
                <p>{copy.caveat}</p>
                <p>
                    {copy.analyzedSource} {analysis.source} ·{" "}
                    {analysis.sourceVersion}
                </p>
                <p>
                    {copy.reference} {analysis.referenceTrackId} ·{" "}
                    {copy.analyzer} {analysis.analyzerVersion}
                </p>
                <p>{copy.match[analysis.match]}</p>
                <div
                    className="flex flex-wrap gap-2"
                    role="group"
                    aria-label={copy.comparison}
                >
                    <button
                        type="button"
                        className={buttonClassName}
                        disabled={!hasCurrent}
                        onClick={() => play(id, "current")}
                    >
                        {copy.playSample}
                    </button>
                    <button
                        type="button"
                        className={buttonClassName}
                        disabled={!hasReference}
                        onClick={() => play(id, "reference")}
                    >
                        {copy.playReference}
                    </button>
                    {currentNotice && currentNotice.state !== "error" && (
                        <button
                            type="button"
                            className={buttonClassName}
                            onClick={() => stop(id)}
                        >
                            {copy.stopAudio}
                        </button>
                    )}
                </div>
                {!hasCurrent && <p>{copy.missingSample}</p>}
                {!hasReference && <p>{copy.missingReference}</p>}
                {currentNotice && (
                    <p
                        role={
                            currentNotice.state === "error" ? "alert" : "status"
                        }
                    >
                        {currentNotice.state === "error"
                            ? currentNotice.message
                            : (currentNotice.state === "loading"
                                  ? copy.openingAudio
                                  : copy.playingAudio)[currentNotice.side]}
                    </p>
                )}
                {analysis.events.length ? (
                    <ol className="list-decimal space-y-3 pl-5">
                        {analysis.events.map((event, index) => (
                            <li key={index}>
                                <p>{copy.event[event.kind]}</p>
                                <div className="mt-1 flex flex-wrap gap-2">
                                    <button
                                        type="button"
                                        className={buttonClassName}
                                        disabled={!hasCurrent}
                                        onClick={() =>
                                            play(id, "current", event.startMs)
                                        }
                                    >
                                        {copy.sampleTime}{" "}
                                        {formatTime(event.startMs)}–
                                        {formatTime(event.endMs)}
                                    </button>
                                    <button
                                        type="button"
                                        className={buttonClassName}
                                        disabled={!hasReference}
                                        onClick={() =>
                                            play(
                                                id,
                                                "reference",
                                                event.referenceStartMs,
                                            )
                                        }
                                    >
                                        {copy.reference}{" "}
                                        {formatTime(event.referenceStartMs)}–
                                        {formatTime(event.referenceEndMs)}
                                    </button>
                                </div>
                            </li>
                        ))}
                    </ol>
                ) : (
                    <p>{copy.noEvents}</p>
                )}
                {showLyrics ? (
                    <AnalysisLyrics id={id} />
                ) : (
                    <button
                        type="button"
                        className={buttonClassName}
                        onClick={() => setShowLyrics(true)}
                    >
                        {copy.showLyrics}
                    </button>
                )}
            </details>
        </>
    );
}
