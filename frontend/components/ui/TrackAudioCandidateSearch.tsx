"use client";

import { useEffect, useId, useRef, useState } from "react";
import { api } from "@/lib/api";
import type {
    TrackAudioCandidateQuery,
    TrackAudioCandidates,
} from "@/lib/api/media";
import type { TrackAudioTarget } from "@/lib/audio/trackAudioVersions";
import { formatTime } from "@/utils/formatTime";
import { Button } from "./Button";

const sources = { youtube: "YouTube", vk: "VK", yandex: "Яндекс Музыка" };
const hints = {
    explicit: "Пометка Explicit в каталоге",
    uncensored_title: "По названию: возможно без цензуры",
    unmarked: "Нет пометки о версии",
};

type SearchState =
    | { status: "idle" | "loading" | "error" }
    | { status: "ready"; result: TrackAudioCandidates };

function candidateLink({
    source,
    trackId,
}: TrackAudioCandidates["candidates"][number]): string | null {
    if (source === "youtube" && /^[A-Za-z0-9_-]{11}$/.test(trackId))
        return `https://www.youtube.com/watch?v=${trackId}`;
    if (source === "yandex" && /^\d{1,20}$/.test(trackId))
        return `https://music.yandex.ru/track/${trackId}`;
    return null;
}

/** Present matches and let the administrator choose which YouTube result to stage. */
export function TrackAudioCandidateSearch({
    target,
    query,
    saveDisabled,
    hasDraft,
    onSaveYouTube,
}: {
    target: TrackAudioTarget;
    query: TrackAudioCandidateQuery;
    saveDisabled: boolean;
    hasDraft: boolean;
    onSaveYouTube?(videoId: string): void;
}) {
    const titleId = useId();
    const [title, setTitle] = useState(query.title);
    const [state, setState] = useState<SearchState>({ status: "idle" });
    const pending = useRef<AbortController | null>(null);
    const searchTitle = title.trim();
    const artistLength = query.artist.trim().length;
    const hasNames =
        searchTitle.length > 0 &&
        searchTitle.length <= 300 &&
        artistLength > 0 &&
        artistLength <= 300;
    const hasDuration = query.duration > 0 && query.duration <= 3_600;
    const canSearch = hasNames && hasDuration;
    useEffect(() => () => pending.current?.abort(), []);

    async function search() {
        if (!canSearch || pending.current) return;
        const controller = new AbortController();
        pending.current = controller;
        setState({ status: "loading" });
        try {
            const result = await api.searchTrackAudioCandidates(
                target,
                { ...query, title: searchTitle },
                controller.signal,
            );
            if (!controller.signal.aborted)
                setState({ status: "ready", result });
        } catch {
            if (!controller.signal.aborted) setState({ status: "error" });
        } finally {
            pending.current = null;
        }
    }

    return (
        <section aria-label="Поиск оригинала" className="space-y-2">
            <form
                className="space-y-2"
                onSubmit={(event) => {
                    event.preventDefault();
                    void search();
                }}
            >
                <label htmlFor={titleId} className="block">
                    Название для поиска
                </label>
                <input
                    id={titleId}
                    type="text"
                    maxLength={300}
                    value={title}
                    onChange={(event) => {
                        setTitle(event.target.value);
                        setState({ status: "idle" });
                    }}
                    readOnly={state.status === "loading"}
                    className="min-h-11 w-full rounded-xl border border-line bg-surface-elevated px-3 py-2 text-base focus-visible:outline-2 focus-visible:outline-brand"
                />
                <Button
                    type="submit"
                    disabled={!canSearch}
                    aria-disabled={state.status === "loading"}
                    className="aria-disabled:cursor-not-allowed aria-disabled:opacity-45"
                >
                    Найти оригинал
                </Button>
            </form>
            {!hasNames && (
                <p className="text-sm text-content-muted">
                    Для поиска нужны название и исполнитель, до 300 символов
                    каждый.
                </p>
            )}
            {!hasDuration && (
                <p className="text-sm text-content-muted">
                    Для поиска нужна известная длительность трека до одного
                    часа.
                </p>
            )}
            {state.status === "loading" && <p role="status">Ищем записи…</p>}
            {state.status === "error" && (
                <p role="alert">Не удалось найти записи. Повторите поиск.</p>
            )}
            {state.status === "ready" && (
                <>
                    {state.result.unavailable.length > 0 && (
                        <p role="status" className="text-sm text-content-muted">
                            Сейчас недоступны:{" "}
                            {state.result.unavailable
                                .map((source) => sources[source])
                                .join(", ")}
                            .
                        </p>
                    )}
                    {state.result.candidates.length === 0 ? (
                        <p role="status">
                            Варианты не найдены
                            {state.result.unavailable.length > 0
                                ? " в доступных каталогах."
                                : "."}
                        </p>
                    ) : (
                        <>
                            <p className="text-sm text-content-muted">
                                Проверьте запись на сайте источника.
                            </p>
                            <ul className="divide-y divide-line rounded-xl border border-line">
                                {state.result.candidates
                                    .slice(0, 12)
                                    .map((candidate) => {
                                        const href = candidateLink(candidate);
                                        const source =
                                            sources[candidate.source];
                                        return (
                                            <li
                                                key={`${candidate.source}:${candidate.trackId}`}
                                                className="space-y-1 p-3 wrap-anywhere"
                                            >
                                                <p className="font-medium">
                                                    {candidate.title}
                                                </p>
                                                <p className="text-sm text-content-secondary">
                                                    {candidate.artist}
                                                </p>
                                                <p className="text-sm text-content-muted">
                                                    {source} ·{" "}
                                                    {formatTime(
                                                        candidate.duration,
                                                    )}
                                                    {candidate.uploadDate && (
                                                        <>
                                                            {" "}
                                                            · загружено{" "}
                                                            <time
                                                                dateTime={
                                                                    candidate.uploadDate
                                                                }
                                                            >
                                                                {candidate.uploadDate
                                                                    .split("-")
                                                                    .reverse()
                                                                    .join(".")}
                                                            </time>
                                                        </>
                                                    )}
                                                </p>
                                                <p className="text-sm text-content-muted">
                                                    {hints[candidate.hint]}
                                                </p>
                                                {href && (
                                                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                                        {onSaveYouTube &&
                                                            candidate.source ===
                                                                "youtube" && (
                                                                <Button
                                                                    type="button"
                                                                    disabled={
                                                                        saveDisabled
                                                                    }
                                                                    onClick={() =>
                                                                        onSaveYouTube(
                                                                            candidate.trackId,
                                                                        )
                                                                    }
                                                                >
                                                                    {hasDraft
                                                                        ? "Заменить черновик"
                                                                        : "Сохранить как черновик"}
                                                                </Button>
                                                            )}
                                                        <a
                                                            href={href}
                                                            target="_blank"
                                                            rel="noreferrer"
                                                            aria-label={`Открыть в ${source}: ${candidate.title} (новая вкладка)`}
                                                            className="inline-flex min-h-11 items-center rounded-md text-sm font-medium text-brand underline focus-visible:outline-2 focus-visible:outline-brand"
                                                        >
                                                            Открыть в {source}
                                                        </a>
                                                    </div>
                                                )}
                                            </li>
                                        );
                                    })}
                            </ul>
                        </>
                    )}
                </>
            )}
        </section>
    );
}
