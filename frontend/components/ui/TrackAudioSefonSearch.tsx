"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import type {
    SefonTrackAudioCandidates,
    TrackAudioCandidateQuery,
} from "@/lib/api/media";
import type { TrackAudioTarget } from "@/lib/audio/trackAudioVersions";
import { formatTime } from "@/utils/formatTime";
import { Button } from "./Button";

type SearchState =
    | { status: "loading" | "error" }
    | { status: "ready"; result: SefonTrackAudioCandidates };

/** Find Sefon recordings when the administrator opens an eligible track. */
export function TrackAudioSefonSearch({
    target: { source, trackId },
    query: { title, artist, duration },
    saveDisabled,
    hasDraft,
    importing,
    importError,
    onSelect,
}: {
    target: TrackAudioTarget;
    query: TrackAudioCandidateQuery;
    saveDisabled: boolean;
    hasDraft: boolean;
    importing: boolean;
    importError: string;
    onSelect?(url: string): void;
}) {
    const [state, setState] = useState<SearchState>({ status: "loading" });
    const [revision, setRevision] = useState(0);
    const alert = useRef<HTMLParagraphElement>(null);
    const stageLabel = hasDraft
        ? "Заменить черновик"
        : "Сохранить как черновик";

    useEffect(() => {
        if (importError) alert.current?.focus();
    }, [importError]);

    useEffect(() => {
        const request = new AbortController();
        // Let React finish a synchronous mount/cleanup before starting I/O.
        queueMicrotask(() => {
            if (request.signal.aborted) return;
            void api
                .searchSefonTrackAudioCandidates(
                    { source, trackId },
                    { title, artist, duration },
                    request.signal,
                )
                .then(
                    (result) => {
                        if (!request.signal.aborted)
                            setState({ status: "ready", result });
                    },
                    () => {
                        if (!request.signal.aborted)
                            setState({ status: "error" });
                    },
                );
        });
        return () => request.abort();
    }, [source, trackId, title, artist, duration, revision]);

    return (
        <section aria-label="Sefon" className="space-y-2">
            <h3 className="font-medium">Записи на Sefon</h3>
            {importing && <p role="status">Получаем запись с Sefon…</p>}
            {importError && (
                <p ref={alert} tabIndex={-1} role="alert">
                    {importError}
                </p>
            )}
            {state.status === "loading" && <p role="status">Ищем на Sefon…</p>}
            {state.status === "error" && (
                <>
                    <p role="alert">Не удалось получить результаты с Sefon.</p>
                    <Button
                        type="button"
                        variant="secondary"
                        onClick={() => {
                            setState({ status: "loading" });
                            setRevision((value) => value + 1);
                        }}
                    >
                        Повторить поиск
                    </Button>
                </>
            )}
            {state.status === "ready" &&
                (state.result.candidates.length === 0 ? (
                    <p role="status">Записи не найдены.</p>
                ) : (
                    <ul className="divide-y divide-line rounded-xl border border-line">
                        {state.result.candidates.map((candidate) => (
                            <li
                                key={candidate.url}
                                className="flex flex-wrap items-center justify-between gap-2 p-3"
                            >
                                <div className="min-w-0 wrap-anywhere">
                                    <p className="font-medium">
                                        {candidate.title}
                                    </p>
                                    <p className="text-sm text-content-muted">
                                        {candidate.artist}
                                        {candidate.duration !== null &&
                                            ` · ${formatTime(candidate.duration)}`}
                                    </p>
                                </div>
                                {onSelect && (
                                    <Button
                                        type="button"
                                        disabled={saveDisabled}
                                        aria-label={`${stageLabel}: ${candidate.title}, ${candidate.artist}`}
                                        onClick={() => onSelect(candidate.url)}
                                    >
                                        {stageLabel}
                                    </Button>
                                )}
                            </li>
                        ))}
                    </ul>
                ))}
        </section>
    );
}
