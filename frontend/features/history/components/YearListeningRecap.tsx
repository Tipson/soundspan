"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
    ArrowDownRight,
    ArrowLeft,
    ArrowRight,
    RotateCcw,
    X,
} from "lucide-react";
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
const control =
    "inline-flex min-h-11 min-w-11 items-center justify-center rounded-full border border-white/30 bg-slate-950/60 p-2 text-white transition-colors hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:opacity-40";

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

function Ranking({
    rows,
    numbered = true,
}: {
    rows: { label: string; detail: string }[];
    numbered?: boolean;
}) {
    const List = numbered ? "ol" : "ul";
    return (
        <List className="mt-4 max-w-xl divide-y divide-white/20 border-y border-white/20">
            {rows.map(({ label, detail }, index) => (
                <li key={index} className="flex items-start gap-4 py-2.5">
                    {numbered && (
                        <span
                            aria-hidden="true"
                            className="w-6 shrink-0 pt-0.5 text-sm font-bold tabular-nums text-lime-300"
                        >
                            {String(index + 1).padStart(2, "0")}
                        </span>
                    )}
                    <div className="min-w-0 wrap-anywhere">
                        <p className="font-bold leading-tight text-white sm:text-lg">
                            {label}
                        </p>
                        <p className="mt-1 text-sm text-indigo-100">{detail}</p>
                    </div>
                </li>
            ))}
        </List>
    );
}

interface Slide {
    label: string;
    title: string;
    color: string;
    backdrop: string;
    shape: string;
    content: ReactNode;
}

function recapSlides(report: Report): Slide[] {
    const slides: Slide[] = [
        {
            label: "Итоги года",
            title: "Твой год в музыке",
            color: "text-lime-300",
            backdrop: "from-slate-950 via-indigo-950 to-violet-900",
            shape: "rounded-[36%] border-indigo-500/35 ring-indigo-400/15",
            content: (
                <p className="text-xl font-semibold text-indigo-100">
                    {playLabel(report.playCount)}
                </p>
            ),
        },
        {
            label: "Время прослушивания",
            title: report.measuredPlayCount
                ? formatTime(report.listenedSeconds)
                : "Время не записано",
            color: "text-orange-300",
            backdrop: "from-slate-950 via-emerald-950 to-teal-900",
            shape: "rounded-full border-lime-500/25 ring-lime-300/10",
            content:
                report.measuredPlayCount > 0 &&
                report.measuredPlayCount < report.playCount ? (
                    <p className="text-base text-indigo-100">
                        Время записано для{" "}
                        {number.format(report.measuredPlayCount)} из{" "}
                        {number.format(report.playCount)} прослушиваний.
                    </p>
                ) : null,
        },
    ];
    if (report.topArtists.length) {
        slides.push({
            label: "Топ исполнителей",
            title: report.topArtists[0].name,
            color: "text-lime-300",
            backdrop: "from-slate-950 via-fuchsia-950 to-violet-900",
            shape: "rounded-[42%] border-fuchsia-400/25 ring-fuchsia-300/10",
            content: (
                <Ranking
                    rows={report.topArtists.map((artist) => ({
                        label: artist.name,
                        detail: playLabel(artist.plays),
                    }))}
                />
            ),
        });
    }
    if (report.topTracks.length) {
        slides.push({
            label: "Топ треков",
            title: report.topTracks[0].title,
            color: "text-orange-300",
            backdrop: "from-slate-950 via-rose-950 to-red-900",
            shape: "rounded-[24%] border-rose-400/25 ring-rose-300/10",
            content: (
                <Ranking
                    rows={report.topTracks.map((track) => ({
                        label: track.title,
                        detail: track.artist + " · " + playLabel(track.plays),
                    }))}
                />
            ),
        });
    }
    if (report.sources.length) {
        slides.push({
            label: "Источники",
            title: "Где слушали",
            color: "text-lime-300",
            backdrop: "from-slate-950 via-cyan-950 to-blue-900",
            shape: "rounded-full border-cyan-300/25 ring-cyan-300/10",
            content: (
                <Ranking
                    numbered={false}
                    rows={report.sources.map((row) => ({
                        label: providerName[row.source],
                        detail:
                            playLabel(row.plays) +
                            (row.listenedSeconds > 0
                                ? " · " + formatTime(row.listenedSeconds)
                                : ""),
                    }))}
                />
            ),
        });
    }
    slides.push({
        label: "Итоги года",
        title: "До встречи в следующем треке",
        color: "text-orange-300",
        backdrop: "from-slate-950 via-indigo-950 to-fuchsia-900",
        shape: "rounded-[30%] border-orange-400/25 ring-orange-300/10",
        content: (
            <p className="text-xl font-semibold text-indigo-100">
                {playLabel(report.playCount)}
            </p>
        ),
    });
    return slides;
}

/** Open the signed-in listener’s private annual recap as a silent interactive story. */
export function YearListeningRecap() {
    const currentYear = new Date().getUTCFullYear();
    const [year, setYear] = useState(currentYear);
    const [expanded, setExpanded] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [report, setReport] = useState<Report | null>(null);
    const [error, setError] = useState(false);
    const [index, setIndex] = useState(0);
    const dialog = useRef<HTMLDialogElement>(null);
    const closeButton = useRef<HTMLButtonElement>(null);
    const content = useRef<HTMLDivElement>(null);
    const touchStart = useRef<{ x: number; y: number } | null>(null);
    const titleId = useId();
    const slides = report?.playCount ? recapSlides(report) : [];
    const slide = slides[index];

    useEffect(() => {
        if (!expanded) return;
        dialog.current?.showModal();
        closeButton.current?.focus();
    }, [expanded]);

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
        setIndex(0);
    }

    function navigate(next: number) {
        if (next < 0 || next >= slides.length) return;
        setIndex(next);
        if (content.current) content.current.scrollTop = 0;
    }

    return (
        <>
            <button
                type="button"
                aria-haspopup="dialog"
                className="group relative isolate flex w-full items-center justify-between gap-4 overflow-hidden rounded-2xl border border-indigo-400/40 bg-indigo-950 px-5 py-5 text-left text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime-300 sm:px-7"
                onClick={() => {
                    resetResult();
                    setExpanded(true);
                }}
            >
                <span
                    aria-hidden="true"
                    className="pointer-events-none absolute -right-8 -top-20 -z-10 size-64 rounded-full border-[34px] border-indigo-500/60 bg-violet-500/15 transition-transform motion-safe:group-hover:scale-110"
                />
                <span>
                    <span className="block text-xs font-bold tracking-widest text-lime-300">
                        SOUNDSPAN · {currentYear}
                    </span>
                    <span className="mt-1 block text-2xl font-black tracking-tight sm:text-3xl">
                        Итоги года
                    </span>
                    <span className="mt-1 block text-sm text-indigo-100">
                        Твои треки, исполнители и время в музыке
                    </span>
                </span>
                <ArrowDownRight
                    aria-hidden="true"
                    className="size-11 shrink-0 rounded-full bg-lime-300 p-2.5 text-slate-950 transition-transform motion-safe:group-hover:rotate-[-12deg]"
                />
            </button>
            <dialog
                ref={dialog}
                aria-labelledby={titleId}
                className="fixed inset-0 m-auto h-dvh max-h-dvh w-full max-w-[62rem] overflow-hidden border-0 bg-slate-950 p-0 text-white backdrop:bg-slate-950/85 sm:h-[min(48rem,calc(100dvh-3rem))] sm:rounded-3xl sm:border sm:border-indigo-400/40"
                onClose={() => {
                    touchStart.current = null;
                    setExpanded(false);
                    resetResult();
                }}
                onKeyDown={(event) => {
                    if (
                        event.target instanceof HTMLSelectElement ||
                        event.altKey ||
                        event.ctrlKey ||
                        event.metaKey
                    )
                        return;
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
                        return;
                    event.preventDefault();
                    navigate(index + (event.key === "ArrowRight" ? 1 : -1));
                }}
            >
                {expanded && (
                    <div
                        className={`relative isolate flex h-full flex-col overflow-hidden bg-linear-to-br ${slide?.backdrop ?? "from-slate-950 via-indigo-950 to-violet-900"}`}
                    >
                        <div
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
                        >
                            <div
                                key={index}
                                className={`absolute -bottom-36 -right-44 size-[30rem] rotate-[-18deg] border-[3rem] bg-white/5 ring-[3rem] motion-safe:animate-[spin_70s_linear_infinite] sm:-bottom-44 sm:-right-48 sm:size-[42rem] ${slide?.shape ?? "rounded-[36%] border-indigo-500/35 ring-indigo-400/15"}`}
                            />
                            <div className="absolute bottom-28 right-4 select-none text-[clamp(5rem,19vw,12rem)] sm:right-10 font-black leading-none tracking-tighter text-white/5">
                                {year}
                            </div>
                        </div>
                        <h2 id={titleId} className="sr-only">
                            Итоги года
                        </h2>
                        <header className="px-5 pt-4 sm:px-10 sm:pt-6">
                            {slides.length > 0 && (
                                <nav
                                    aria-label="Слайды итогов года"
                                    className="flex gap-1"
                                >
                                    {slides.map(({ label }, position) => (
                                        <button
                                            key={position}
                                            type="button"
                                            aria-label={`Слайд ${position + 1}. ${label}`}
                                            aria-current={
                                                position === index
                                                    ? "step"
                                                    : undefined
                                            }
                                            onClick={() => navigate(position)}
                                            className="group flex min-h-6 flex-1 items-center px-0.5 focus-visible:outline-2 focus-visible:outline-white"
                                        >
                                            <span
                                                className={`h-1 w-full rounded-full group-hover:bg-white ${position <= index ? "bg-lime-300" : "bg-white/30"}`}
                                            />
                                        </button>
                                    ))}
                                </nav>
                            )}
                            <div className="flex items-center justify-between gap-4">
                                <label className="flex items-center gap-2 text-xs font-semibold text-indigo-100">
                                    Год (UTC)
                                    <select
                                        className="min-h-11 rounded-full border border-white/30 bg-slate-950 px-3 text-sm font-bold text-white focus-visible:outline-2 focus-visible:outline-white"
                                        value={year}
                                        onChange={(event) => {
                                            resetResult();
                                            setYear(Number(event.target.value));
                                        }}
                                    >
                                        {Array.from(
                                            { length: currentYear - 1999 },
                                            (_, position) =>
                                                currentYear - position,
                                        ).map((option) => (
                                            <option key={option} value={option}>
                                                {option}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <button
                                    type="button"
                                    ref={closeButton}
                                    aria-label="Закрыть итоги"
                                    className={control}
                                    onClick={() => dialog.current?.close()}
                                >
                                    <X aria-hidden="true" className="size-5" />
                                </button>
                            </div>
                        </header>

                        <div
                            ref={content}
                            aria-live="polite"
                            className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain px-5 py-6 sm:px-10 sm:py-10"
                            onTouchStart={(event) => {
                                const touch = event.touches[0];
                                touchStart.current =
                                    event.touches.length === 1
                                        ? { x: touch.clientX, y: touch.clientY }
                                        : null;
                            }}
                            onTouchCancel={() => {
                                touchStart.current = null;
                            }}
                            onTouchEnd={(event) => {
                                const start = touchStart.current;
                                touchStart.current = null;
                                if (!start || event.touches.length > 0) return;
                                const touch = event.changedTouches[0];
                                const dx = touch.clientX - start.x;
                                if (
                                    Math.abs(dx) >= 48 &&
                                    Math.abs(dx) >
                                        Math.abs(touch.clientY - start.y)
                                ) {
                                    navigate(index + (dx < 0 ? 1 : -1));
                                }
                            }}
                        >
                            {slide ? (
                                <article
                                    key={index}
                                    className="min-w-0 motion-safe:animate-[fade-in_220ms_ease-out_both]"
                                >
                                    <p
                                        className={`text-xs font-black uppercase tracking-widest sm:text-sm ${slide.color}`}
                                    >
                                        {slide.label}
                                    </p>
                                    <h3
                                        className={`mt-2 max-w-3xl wrap-anywhere font-black leading-[1.05] tracking-[-0.045em] text-balance ${slide.title.length > 30 ? "text-[1.625rem] sm:text-5xl" : "text-[clamp(2rem,10vw,3rem)] sm:text-[clamp(3.75rem,7vw,5.75rem)]"}`}
                                    >
                                        {slide.title}
                                    </h3>
                                    <div className="mt-4">{slide.content}</div>
                                </article>
                            ) : error ? (
                                <div role="alert" className="space-y-4">
                                    <p className="text-xl font-bold">
                                        Не удалось загрузить итоги за {year}{" "}
                                        год.
                                    </p>
                                    <button
                                        type="button"
                                        className={`${control} px-4`}
                                        onClick={() => {
                                            resetResult();
                                            setAttempt((value) => value + 1);
                                        }}
                                    >
                                        Повторить
                                    </button>
                                </div>
                            ) : (
                                <p role="status" className="text-xl font-bold">
                                    {report
                                        ? `За ${year} год история прослушиваний пуста.`
                                        : "Считаем прослушивания…"}
                                </p>
                            )}
                        </div>

                        {slide && (
                            <footer className="flex items-center justify-between gap-3 border-t border-white/20 px-5 py-4 sm:px-10">
                                <span className="text-sm font-bold tabular-nums text-indigo-100">
                                    {index + 1} / {slides.length}
                                </span>
                                <div className="flex gap-2">
                                    <button
                                        type="button"
                                        aria-label="Предыдущий слайд"
                                        className={control}
                                        disabled={index === 0}
                                        onClick={() => navigate(index - 1)}
                                    >
                                        <ArrowLeft
                                            aria-hidden="true"
                                            className="size-5"
                                        />
                                    </button>
                                    {index === slides.length - 1 ? (
                                        <button
                                            type="button"
                                            aria-label="Смотреть сначала"
                                            className={`${control} gap-2 px-4`}
                                            onClick={() => navigate(0)}
                                        >
                                            <RotateCcw
                                                aria-hidden="true"
                                                className="size-4"
                                            />
                                            Сначала
                                        </button>
                                    ) : (
                                        <button
                                            type="button"
                                            aria-label="Следующий слайд"
                                            className={control}
                                            onClick={() => navigate(index + 1)}
                                        >
                                            <ArrowRight
                                                aria-hidden="true"
                                                className="size-5"
                                            />
                                        </button>
                                    )}
                                </div>
                            </footer>
                        )}
                    </div>
                )}
            </dialog>
        </>
    );
}
