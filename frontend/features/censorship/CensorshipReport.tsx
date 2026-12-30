"use client";

import {
    useCallback,
    useEffect,
    useRef,
    useState,
    type FormEvent,
} from "react";
import { Button } from "@/components/ui/Button";
import { TrackAudioVersionModal } from "@/components/ui/TrackAudioVersionModal";
import { useVisibilityGatedInterval } from "@/hooks/useVisibilityGatedInterval";
import { api } from "@/lib/api";
import { hasApiErrorStatus } from "@/lib/api/core";
import {
    censorshipErrorCode,
    type CensorshipEvent,
    type CensorshipPreviewSide,
    type CensorshipReferenceChoice,
    type CensorshipReview,
    type CensorshipTrack,
} from "@/lib/api/censorship";
import { CensorshipClip } from "./CensorshipClip";
import { LocalReferencePicker } from "./LocalReferencePicker";
import {
    eventLabels,
    fieldClass,
    isCensorshipActive,
    jobLabels,
    kindLabels,
    machineLabels,
    timecode,
    trackLabels,
} from "./presentation";
import {
    useCensorshipCommand,
    useCensorshipResource,
} from "./useCensorshipRequests";

type DecisionInput =
    | Pick<Extract<CensorshipReview, { scope: "TRACK" }>, "scope" | "label">
    | Pick<
          Extract<CensorshipReview, { scope: "EVENT" }>,
          "scope" | "label" | "eventId"
      >;

function VerdictForm({
    event,
    current,
    disabled,
    onSave,
}: {
    event?: CensorshipEvent;
    current: string | null;
    disabled: boolean;
    onSave(decision: DecisionInput, note: string): void;
}) {
    const [label, setLabel] = useState<string | null>(null);
    const [note, setNote] = useState("");
    const value = label ?? current ?? "";
    const labels = event ? eventLabels : trackLabels;
    const scope = event ? "Разметка участка" : "Вердикт по треку";
    function submit(e: FormEvent) {
        e.preventDefault();
        if (disabled) return;
        if (event && Object.hasOwn(eventLabels, value)) {
            onSave(
                {
                    scope: "EVENT",
                    eventId: event.id,
                    label: value as keyof typeof eventLabels,
                },
                note,
            );
        } else if (!event && Object.hasOwn(trackLabels, value)) {
            onSave(
                { scope: "TRACK", label: value as keyof typeof trackLabels },
                note,
            );
        }
    }
    return (
        <form aria-label={scope} className="space-y-2" onSubmit={submit}>
            <label className="block">
                {scope}
                <select
                    className={fieldClass}
                    value={value}
                    onChange={(e) => setLabel(e.target.value)}
                    disabled={disabled}
                >
                    <option value="">Выберите решение</option>
                    {Object.entries(labels).map(([key, text]) => (
                        <option key={key} value={key}>
                            {text}
                        </option>
                    ))}
                </select>
            </label>
            <label className="block">
                Комментарий
                <textarea
                    className={fieldClass}
                    maxLength={500}
                    rows={2}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    disabled={disabled}
                />
            </label>
            {!event && value === "NO_CENSORSHIP" && (
                <p className="text-sm text-content-muted">
                    Для отрицательного вердикта проверьте весь файл или
                    пригодность эталона. Одного участка недостаточно.
                </p>
            )}
            <Button
                type="submit"
                variant="secondary"
                disabled={disabled || !value}
            >
                {event
                    ? "Сохранить разметку участка"
                    : "Сохранить вердикт по треку"}
            </Button>
        </form>
    );
}

const referenceKinds = {
    AUDIO_LIBRARY: "Запись медиатеки",
    AUDIO_DRAFT: "Локальный черновик",
    LYRICS_LRCLIB: "Текст LRCLIB",
    LYRICS_EMBEDDED: "Встроенный текст",
    LYRICS_PROVIDED: "Предоставленный текст",
    REPORT_HINT: "Справочная подсказка",
};

const staleReasons: Record<string, string> = {
    AUDIO_REVISION_CHANGED: "локальный исходник изменился или исчез",
    REFERENCE_SET_UNAVAILABLE: "не удалось подтвердить набор эталонов",
    REFERENCE_INPUT_CHANGED: "локальный эталон изменился или исчез",
};

function EventTimeline({
    event,
    durationMs,
}: {
    event: CensorshipEvent;
    durationMs: number;
}) {
    if (durationMs <= 0) return null;
    const position = (ms: number) =>
        (100 * Math.min(durationMs, Math.max(0, ms))) / durationMs;
    const start = position(event.startMs);
    const end = position(event.endMs);
    return (
        <div
            aria-hidden="true"
            className="relative h-2 rounded-full bg-surface-elevated"
        >
            <span
                className="absolute inset-y-0 min-w-px rounded-full bg-brand"
                style={{ left: `${start}%`, width: `${end - start}%` }}
            />
        </div>
    );
}

function ReportSummary({ report }: { report: CensorshipTrack }) {
    const result = report.resultRun;
    const coverage = result?.coverage;
    const status = report.latestRun?.state;
    return (
        <div className="space-y-2 text-sm break-words">
            <p>
                {report.target.artist} · {report.target.album}
            </p>
            <p>
                Задание: {status ? jobLabels[status] : "Ещё не проверено"}
                {report.latestRun?.lastErrorCode
                    ? ` · ${report.latestRun.lastErrorCode}`
                    : ""}
            </p>
            {result && (
                <p>
                    Машинный итог:{" "}
                    {result.machineDecision
                        ? machineLabels[result.machineDecision]
                        : "—"}
                </p>
            )}
            {report.trackVerdict && (
                <p>Ручной вердикт: {trackLabels[report.trackVerdict]}</p>
            )}
            {result?.reasonCodes?.length ? (
                <p>Причины: {result.reasonCodes.join(", ")}</p>
            ) : null}
            {coverage ? (
                <ul
                    aria-label="Покрытие анализа"
                    className="space-y-1 text-content-secondary"
                >
                    <li>
                        Звуковой анализ:{" "}
                        {coverage.dspAnalyzedMs == null
                            ? "нет измерения"
                            : timecode(coverage.dspAnalyzedMs)}{" "}
                        /{" "}
                        {timecode(
                            coverage.audioDurationMs ??
                                report.target.durationMs,
                        )}
                    </li>
                    <li>
                        Распознавание:{" "}
                        {coverage.asrAnalyzedMs == null
                            ? "нет измерения"
                            : timecode(coverage.asrAnalyzedMs)}
                    </li>
                    <li>
                        Сопоставлено с эталоном:{" "}
                        {coverage.pairedAlignedMs == null
                            ? "нет измерения"
                            : timecode(coverage.pairedAlignedMs)}
                    </li>
                    <li>
                        Проверено участков: {coverage.checkedWindows ?? "—"} /{" "}
                        {coverage.candidateWindows ?? "—"}
                    </li>
                    {Boolean(coverage.missingSources?.length) && (
                        <li>
                            Не хватает источников:{" "}
                            {coverage.missingSources?.join(", ")}
                        </li>
                    )}
                </ul>
            ) : (
                <p>Покрытие ещё не измерено.</p>
            )}
            <h4 className="font-semibold">Источники сравнения</h4>
            {report.references.length ? (
                <ul className="space-y-1">
                    {report.references.map((reference) => (
                        <li key={reference.id}>
                            {referenceKinds[reference.kind] ?? reference.kind}
                            {reference.quality ? ` · ${reference.quality}` : ""}
                        </li>
                    ))}
                </ul>
            ) : (
                <p>Нет доступных источников сравнения.</p>
            )}
        </div>
    );
}

/** Inspect one exact local track, review its current inputs and start a local comparison. */
export function CensorshipReport({
    trackId,
    refreshVersion,
    onClose,
    onAnalyze,
    onChanged,
    analyzeDisabled,
}: {
    trackId: string;
    refreshVersion: number;
    onClose(): void;
    onAnalyze(trackId: string): void;
    onChanged(): void;
    analyzeDisabled: boolean;
}) {
    const load = useCallback(
        (signal: AbortSignal) => api.getCensorshipTrack(trackId, signal),
        [trackId],
    );
    const report = useCensorshipResource(load);
    const refreshReport = report.refresh;
    const [message, setMessage] = useState<{
        error: boolean;
        text: string;
    } | null>(null);
    const [selectedClip, setClip] = useState<{
        eventId: string;
        side: CensorshipPreviewSide;
    } | null>(null);
    const [staleRun, setStaleRun] = useState<string | null>(null);
    const [awaitingRun, setAwaitingRun] = useState<{
        id: string;
        previousId: string | null;
    } | null>(null);
    const [editor, setEditor] = useState(false);
    const [search, setSearch] = useState(false);
    const draftKeys = useRef<{ signature: string; key: string } | null>(null);
    const command = useCensorshipCommand();
    const heading = useRef<HTMLHeadingElement>(null);
    const resultRun = report.value?.resultRun;
    const latestRun = report.value?.latestRun;
    const latestActive = isCensorshipActive(latestRun?.state);
    const awaitingComparison = Boolean(
        awaitingRun &&
        awaitingRun.previousId === (latestRun?.id ?? null) &&
        awaitingRun.id !== latestRun?.id,
    );
    const comparisonPending = awaitingComparison || latestActive;
    const stale = Boolean(
        report.value?.stale || (resultRun && staleRun === resultRun.id),
    );
    const reviewDisabled =
        stale || report.error != null || report.pending || command.pending;

    useEffect(() => {
        heading.current?.focus();
    }, []);
    useEffect(() => {
        void refreshReport();
    }, [refreshVersion, refreshReport]);
    useVisibilityGatedInterval(
        () => {
            void refreshReport();
        },
        4000,
        { enabled: Boolean(report.value && comparisonPending) },
    );

    function inputChanged() {
        if (resultRun) setStaleRun(resultRun.id);
        setClip(null);
        setMessage({
            error: true,
            text: "Исходник или эталон изменился либо недоступен. Повторите анализ.",
        });
        void report.refresh(true);
    }

    function saveReview(decision: DecisionInput, note: string) {
        if (!resultRun || !report.value || reviewDisabled) return;
        const body = {
            ...decision,
            note: note.trim() || undefined,
            runId: resultRun.id,
            expectedReviewRevision: report.value.reviewRevision,
        };
        setMessage(null);
        void command.run(
            body,
            (key, signal) =>
                api.saveCensorshipReview(trackId, body, key, signal),
            () => {
                setMessage({ error: false, text: "Решение сохранено." });
                void report.refresh(true);
                onChanged();
            },
            (error) => {
                switch (censorshipErrorCode(error)) {
                    case "STALE_REVIEW":
                        setMessage({
                            error: true,
                            text: "Ревизия изменилась. Сверьте новое решение и подтвердите ещё раз. Комментарий оставлен в форме.",
                        });
                        void report.refresh(true);
                        break;
                    case "STALE_INPUT":
                        inputChanged();
                        break;
                    default:
                        setMessage({
                            error: true,
                            text: "Не удалось сохранить решение. Повторите попытку.",
                        });
                }
            },
        );
    }

    function compared(runId: string) {
        setClip(null);
        setEditor(false);
        setSearch(false);
        setAwaitingRun({ id: runId, previousId: latestRun?.id ?? null });
        setMessage({
            error: false,
            text: "Повторное сравнение поставлено в очередь.",
        });
        void report.refresh(true);
        onChanged();
    }

    function compareLibrary(reference: CensorshipReferenceChoice) {
        if (!resultRun || reviewDisabled || comparisonPending) return;
        setMessage(null);
        void command.run(
            { baseRunId: resultRun.id, reference },
            (key, signal) =>
                api.compareCensorshipTrack(
                    trackId,
                    resultRun.id,
                    reference,
                    key,
                    signal,
                ),
            ({ runId }) => compared(runId),
            (error) => {
                if (censorshipErrorCode(error) === "STALE_INPUT")
                    inputChanged();
                else
                    setMessage({
                        error: true,
                        text: "Не удалось сравнить. Проверьте доступность локальной записи.",
                    });
            },
        );
    }

    async function compareDraft(versionId: string, signal: AbortSignal) {
        if (!resultRun || stale) throw new Error("Current result required");
        const signature = JSON.stringify([resultRun.id, versionId]);
        const key =
            draftKeys.current?.signature === signature
                ? draftKeys.current.key
                : crypto.randomUUID();
        draftKeys.current = { signature, key };
        try {
            const { runId } = await api.compareCensorshipTrack(
                trackId,
                resultRun.id,
                { kind: "draft", versionId },
                key,
                signal,
            );
            if (signal.aborted) return;
            draftKeys.current = null;
            compared(runId);
        } catch (error) {
            if (censorshipErrorCode(error) === "STALE_INPUT" && !signal.aborted)
                inputChanged();
            throw error;
        }
    }

    const data = report.value;
    return (
        <section
            aria-label="Карточка проверки"
            className="space-y-4 rounded-xl border border-line p-3 sm:p-4"
            onKeyDown={(event) => {
                if (event.key === "Escape" && !editor) {
                    event.stopPropagation();
                    onClose();
                }
            }}
        >
            <div className="flex flex-wrap items-start justify-between gap-2">
                <h3
                    ref={heading}
                    tabIndex={-1}
                    className="text-lg font-semibold wrap-anywhere"
                >
                    {data?.target.title ?? "Карточка проверки"}
                </h3>
                <Button type="button" variant="secondary" onClick={onClose}>
                    Закрыть карточку
                </Button>
            </div>
            {!data && report.pending && (
                <p role="status">Загружаем результат…</p>
            )}
            {report.error != null && (
                <div>
                    <p role="alert">
                        {hasApiErrorStatus(report.error, 404)
                            ? "Запись недоступна или модуль отключён."
                            : "Не удалось обновить карточку."}
                    </p>
                    <Button
                        type="button"
                        variant="secondary"
                        onClick={() => void report.refresh(true)}
                    >
                        Обновить карточку
                    </Button>
                </div>
            )}
            {data && (
                <>
                    <ReportSummary report={data} />
                    {stale && (
                        <p role="alert">
                            Устарело:{" "}
                            {data.staleReasons.length
                                ? data.staleReasons
                                      .map((code) => staleReasons[code] ?? code)
                                      .join(", ")
                                : "изменились входные данные"}
                            . Старые фрагменты недоступны.
                        </p>
                    )}
                    {!resultRun && (
                        <p>Для этой записи пока нет результата анализа.</p>
                    )}
                    <div className="flex flex-wrap gap-2">
                        <Button
                            type="button"
                            variant="secondary"
                            disabled={analyzeDisabled}
                            onClick={() => onAnalyze(trackId)}
                        >
                            {latestRun || resultRun
                                ? "Повторить анализ"
                                : "Проверить этот трек"}
                        </Button>
                        <Button
                            type="button"
                            variant="secondary"
                            onClick={() => {
                                setClip(null);
                                setEditor(true);
                            }}
                        >
                            Найти полную версию
                        </Button>
                        {resultRun && !stale && (
                            <Button
                                type="button"
                                variant="secondary"
                                aria-expanded={search}
                                onClick={() => setSearch(!search)}
                            >
                                Выбрать локальный эталон
                            </Button>
                        )}
                    </div>
                    {search && !stale && (
                        <LocalReferencePicker
                            trackId={trackId}
                            disabled={reviewDisabled || comparisonPending}
                            onSelect={(id) =>
                                compareLibrary({ kind: "library", trackId: id })
                            }
                        />
                    )}
                    {message && (
                        <p role={message.error ? "alert" : "status"}>
                            {message.text}
                        </p>
                    )}
                    {command.pending && (
                        <p role="status">Сохраняем изменения…</p>
                    )}
                    {resultRun && (
                        <div key={resultRun.id} className="space-y-4">
                            {data.events.length === 0 && (
                                <p>Нет локализованных участков.</p>
                            )}
                            {data.events.map((event) => {
                                const hasReference =
                                    event.referenceStartMs != null &&
                                    event.referenceEndMs != null;
                                const activeSide =
                                    selectedClip?.eventId === event.id
                                        ? selectedClip.side
                                        : null;
                                return (
                                    <section
                                        key={event.id}
                                        className="space-y-2 rounded-lg border border-line p-3"
                                    >
                                        <h4 className="font-semibold">
                                            {event.isControl
                                                ? "Контрольный участок"
                                                : (kindLabels[event.kind] ??
                                                  event.kind)}
                                        </h4>
                                        <p>
                                            A · Исходник:{" "}
                                            {timecode(event.startMs, true)}–
                                            {timecode(event.endMs, true)} · ±
                                            {event.uncertaintyMs} мс
                                        </p>
                                        <EventTimeline
                                            event={event}
                                            durationMs={data.target.durationMs}
                                        />
                                        {hasReference && (
                                            <p>
                                                B · Эталон:{" "}
                                                {timecode(
                                                    event.referenceStartMs!,
                                                    true,
                                                )}
                                                –
                                                {timecode(
                                                    event.referenceEndMs!,
                                                    true,
                                                )}
                                            </p>
                                        )}
                                        {!hasReference && (
                                            <p>
                                                Эталон для этого участка
                                                недоступен.
                                            </p>
                                        )}
                                        {event.reviewLabel && (
                                            <p>
                                                Ручная метка:{" "}
                                                {eventLabels[event.reviewLabel]}
                                            </p>
                                        )}
                                        {!event.isControl && (
                                            <p>
                                                Балл участка: {event.eventScore}
                                            </p>
                                        )}
                                        <details className="text-sm">
                                            <summary className="cursor-pointer">
                                                Сигналы и контрпризнаки
                                            </summary>
                                            <pre className="whitespace-pre-wrap wrap-anywhere">
                                                {JSON.stringify(
                                                    event.evidence,
                                                    null,
                                                    2,
                                                )}
                                            </pre>
                                            <pre className="whitespace-pre-wrap wrap-anywhere">
                                                {JSON.stringify(
                                                    event.counterEvidence,
                                                    null,
                                                    2,
                                                )}
                                            </pre>
                                        </details>
                                        {!stale && report.error == null && (
                                            <div className="flex flex-wrap gap-2">
                                                <Button
                                                    type="button"
                                                    variant="secondary"
                                                    aria-pressed={
                                                        activeSide === "target"
                                                    }
                                                    onClick={() =>
                                                        setClip({
                                                            eventId: event.id,
                                                            side: "target",
                                                        })
                                                    }
                                                >
                                                    A · Исходник
                                                </Button>
                                                {hasReference && (
                                                    <Button
                                                        type="button"
                                                        variant="secondary"
                                                        aria-pressed={
                                                            activeSide ===
                                                            "reference"
                                                        }
                                                        onClick={() =>
                                                            setClip({
                                                                eventId:
                                                                    event.id,
                                                                side: "reference",
                                                            })
                                                        }
                                                    >
                                                        B · Эталон
                                                    </Button>
                                                )}
                                                {activeSide && (
                                                    <Button
                                                        type="button"
                                                        variant="secondary"
                                                        onClick={() =>
                                                            setClip(null)
                                                        }
                                                    >
                                                        Закрыть фрагмент
                                                    </Button>
                                                )}
                                            </div>
                                        )}
                                        {activeSide &&
                                            !stale &&
                                            report.error == null && (
                                                <CensorshipClip
                                                    key={`${event.id}:${activeSide}`}
                                                    runId={resultRun.id}
                                                    eventId={event.id}
                                                    side={activeSide}
                                                    onStale={inputChanged}
                                                />
                                            )}
                                        <VerdictForm
                                            key={event.id}
                                            event={event}
                                            current={event.reviewLabel}
                                            disabled={reviewDisabled}
                                            onSave={saveReview}
                                        />
                                    </section>
                                );
                            })}
                            <VerdictForm
                                current={data.trackVerdict}
                                disabled={reviewDisabled}
                                onSave={saveReview}
                            />
                        </div>
                    )}
                    {editor && (
                        <TrackAudioVersionModal
                            target={{ source: "library", trackId }}
                            trackName={data.target.title}
                            trackArtist={data.target.artist}
                            trackDuration={data.target.durationMs / 1000}
                            localDraftOnly
                            onClose={() => setEditor(false)}
                            onCompareDraft={
                                resultRun && !stale && !comparisonPending
                                    ? compareDraft
                                    : undefined
                            }
                        />
                    )}
                </>
            )}
        </section>
    );
}
