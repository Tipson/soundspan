"use client";

import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/Button";
import { api } from "@/lib/api";
import type { YearListeningRecap as Report } from "@/lib/api/plays";
import { pluralRu } from "@/lib/i18n/ru";

const providerName: Record<Report["sources"][number]["source"], string> = {
    library: "Медиатека",
    federated: "Подключённые серверы",
    tidal: "TIDAL",
    youtube: "YouTube",
    vk: "VK",
    yandex: "Яндекс Музыка",
};

const number = new Intl.NumberFormat("ru-RU");

function formatTime(seconds: number) {
    if (seconds > 0 && seconds < 60) return String(Math.ceil(seconds)) + " с";
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    return hours > 0
        ? number.format(hours) + " ч " + (minutes % 60) + " мин"
        : minutes + " мин";
}

function playLabel(plays: number) {
    return (
        number.format(plays) +
        " " +
        pluralRu(plays, ["прослушивание", "прослушивания", "прослушиваний"])
    );
}

/** Show private listening highlights on demand from the history page. */
export function YearListeningRecap() {
    const currentYear = new Date().getUTCFullYear();
    const [year, setYear] = useState(currentYear);
    const [expanded, setExpanded] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [report, setReport] = useState<Report | null>(null);
    const [error, setError] = useState(false);
    const panelId = useId();

    useEffect(() => {
        if (!expanded) return;
        const request = new AbortController();
        void api.getYearListeningRecap(year, request.signal).then(
            (data) => {
                if (!request.signal.aborted) setReport(data);
            },
            () => {
                if (!request.signal.aborted) setError(true);
            },
        );
        return () => request.abort();
    }, [expanded, year, attempt]);

    function resetResult() {
        setReport(null);
        setError(false);
    }

    return (
        <section className="space-y-4">
            <Button
                variant="secondary"
                aria-expanded={expanded}
                aria-controls={panelId}
                onClick={() => {
                    resetResult();
                    setExpanded(!expanded);
                }}
            >
                Итоги года
            </Button>
            <div id={panelId} hidden={!expanded}>
                {expanded && (
                    <div className="space-y-5">
                        <label className="flex items-center gap-3 text-sm text-content-muted">
                            Год
                            <select
                                className="min-h-11 rounded-lg border border-line bg-surface-elevated px-3 text-content"
                                value={year}
                                onChange={(event) => {
                                    resetResult();
                                    setYear(Number(event.target.value));
                                }}
                            >
                                {Array.from(
                                    { length: currentYear - 1999 },
                                    (_, index) => currentYear - index,
                                ).map((option) => (
                                    <option key={option} value={option}>
                                        {option}
                                    </option>
                                ))}
                            </select>
                        </label>
                        {error ? (
                            <div role="alert" className="space-y-2">
                                <p>Не удалось загрузить итоги за {year} год.</p>
                                <Button
                                    variant="secondary"
                                    onClick={() => {
                                        resetResult();
                                        setAttempt((value) => value + 1);
                                    }}
                                >
                                    Повторить
                                </Button>
                            </div>
                        ) : report === null ? (
                            <p role="status">Считаем прослушивания…</p>
                        ) : report.playCount === 0 ? (
                            <p role="status">
                                За {year} год история прослушиваний пуста.
                            </p>
                        ) : (
                            <>
                                <div className="space-y-2 rounded-xl border border-line bg-surface-elevated p-5">
                                    <h2 className="text-xl font-semibold">
                                        Прослушивания за {report.year} год
                                    </h2>
                                    <p className="text-3xl font-bold tabular-nums">
                                        {playLabel(report.playCount)}
                                    </p>
                                    <p>
                                        {report.measuredPlayCount
                                            ? "Время прослушивания · " +
                                              formatTime(report.listenedSeconds)
                                            : "Время прослушивания не записано."}
                                    </p>
                                    {report.measuredPlayCount > 0 &&
                                        report.measuredPlayCount <
                                            report.playCount && (
                                            <p className="text-sm text-content-muted">
                                                Время записано для{" "}
                                                {number.format(
                                                    report.measuredPlayCount,
                                                )}{" "}
                                                из{" "}
                                                {number.format(
                                                    report.playCount,
                                                )}{" "}
                                                прослушиваний.
                                            </p>
                                        )}
                                </div>
                                <div className="grid gap-4 md:grid-cols-3">
                                    {report.topArtists.length > 0 && (
                                        <section className="space-y-3 rounded-xl border border-line p-4">
                                            <h3 className="font-semibold">
                                                Топ исполнителей
                                            </h3>
                                            <ol className="list-decimal space-y-3 pl-5">
                                                {report.topArtists.map(
                                                    (artist) => (
                                                        <li
                                                            key={artist.name}
                                                            className="wrap-anywhere"
                                                        >
                                                            <p>{artist.name}</p>
                                                            <p className="text-sm text-content-muted">
                                                                {playLabel(
                                                                    artist.plays,
                                                                )}
                                                            </p>
                                                        </li>
                                                    ),
                                                )}
                                            </ol>
                                        </section>
                                    )}
                                    {report.topTracks.length > 0 && (
                                        <section className="space-y-3 rounded-xl border border-line p-4">
                                            <h3 className="font-semibold">
                                                Топ треков
                                            </h3>
                                            <ol className="list-decimal space-y-3 pl-5">
                                                {report.topTracks.map(
                                                    (track, index) => (
                                                        <li
                                                            key={index}
                                                            className="wrap-anywhere"
                                                        >
                                                            <p>{track.title}</p>
                                                            <p className="text-sm text-content-muted">
                                                                {track.artist} ·{" "}
                                                                {playLabel(
                                                                    track.plays,
                                                                )}
                                                            </p>
                                                        </li>
                                                    ),
                                                )}
                                            </ol>
                                        </section>
                                    )}
                                    <section className="space-y-3 rounded-xl border border-line p-4">
                                        <h3 className="font-semibold">
                                            Где слушали
                                        </h3>
                                        <ul className="space-y-3">
                                            {report.sources.map((row) => (
                                                <li key={row.source}>
                                                    <p>
                                                        {
                                                            providerName[
                                                                row.source
                                                            ]
                                                        }
                                                    </p>
                                                    <p className="text-sm text-content-muted">
                                                        {playLabel(row.plays)}
                                                        {row.listenedSeconds > 0
                                                            ? " · " +
                                                              formatTime(
                                                                  row.listenedSeconds,
                                                              )
                                                            : ""}
                                                    </p>
                                                </li>
                                            ))}
                                        </ul>
                                    </section>
                                </div>
                            </>
                        )}
                        <p className="text-xs text-content-muted">
                            Календарный год по UTC.
                        </p>
                    </div>
                )}
            </div>
        </section>
    );
}
