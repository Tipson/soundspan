"use client";

import { useCallback, useRef, useState, type FormEvent } from "react";
import { api } from "@/lib/api";
import {
    censorshipErrorCode,
    type CensorshipListItem,
    type CensorshipQuery,
    type CensorshipScanInput,
    type CensorshipScanReceipt,
} from "@/lib/api/censorship";
import { Button } from "@/components/ui/Button";
import { SettingsSection } from "@/features/settings/components/ui/SettingsSection";
import { useVisibilityGatedInterval } from "@/hooks/useVisibilityGatedInterval";
import { CensorshipReport } from "./CensorshipReport";
import {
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

function FilterSelect({
    name,
    label,
    options,
    initial,
}: {
    name: string;
    label: string;
    options: Record<string, string>;
    initial?: string;
}) {
    return (
        <label className="min-w-0">
            {label}
            <select
                name={name}
                defaultValue={initial ?? ""}
                className={fieldClass}
            >
                {!initial && <option value="">Все</option>}
                {Object.entries(options).map(([key, text]) => (
                    <option key={key} value={key}>
                        {text}
                    </option>
                ))}
            </select>
        </label>
    );
}

function Filters({ onFilter }: { onFilter(filters: CensorshipQuery): void }) {
    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const optional = (key: string) =>
            String(data.get(key) ?? "").trim() || undefined;
        const priority = optional("minPriority");
        const probability = optional("minProbability");
        onFilter({
            q: optional("q"),
            jobState: optional("jobState") as CensorshipQuery["jobState"],
            decision: optional("decision") as CensorshipQuery["decision"],
            reviewState: optional(
                "reviewState",
            ) as CensorshipQuery["reviewState"],
            kind: optional("kind") as CensorshipQuery["kind"],
            sort: optional("sort") as CensorshipQuery["sort"],
            minPriority: priority === undefined ? undefined : Number(priority),
            minProbability:
                probability === undefined
                    ? undefined
                    : Number((Number(probability) / 100).toFixed(15)),
        });
    }
    return (
        <form className="space-y-2" onSubmit={submit}>
            <label className="block">
                Поиск по медиатеке
                <input
                    name="q"
                    type="search"
                    maxLength={100}
                    className={fieldClass}
                />
            </label>
            <div className="grid gap-2 sm:grid-cols-2">
                <FilterSelect
                    name="jobState"
                    label="Состояние задания"
                    options={jobLabels}
                />
                <FilterSelect
                    name="decision"
                    label="Машинный итог"
                    options={machineLabels}
                />
                <FilterSelect
                    name="reviewState"
                    label="Ручная проверка"
                    options={{
                        UNREVIEWED: "Без решения",
                        REVIEWED: "Размечено",
                    }}
                />
                <FilterSelect
                    name="kind"
                    label="Тип сигнала"
                    options={kindLabels}
                />
                <label className="block">
                    Приоритет от
                    <input
                        type="number"
                        name="minPriority"
                        min={0}
                        max={100}
                        className={fieldClass}
                    />
                </label>
                <label className="block">
                    Вероятность от (%)
                    <input
                        type="number"
                        name="minProbability"
                        min={0}
                        max={100}
                        step="any"
                        className={fieldClass}
                    />
                </label>
            </div>
            <FilterSelect
                name="sort"
                label="Сортировка"
                initial="priority_desc"
                options={{
                    priority_desc: "Сначала высокий приоритет",
                    probability_desc: "Сначала высокая вероятность",
                    updated_desc: "Сначала обновлённые",
                }}
            />
            <Button type="submit" variant="secondary">
                Применить фильтры
            </Button>
        </form>
    );
}

function TrackRow({
    item,
    selected,
    disabled,
    onSelect,
    onOpen,
}: {
    item: CensorshipListItem;
    selected: boolean;
    disabled: boolean;
    onSelect(): void;
    onOpen(opener: HTMLButtonElement): void;
}) {
    return (
        <li className="space-y-2 rounded-lg border border-line p-3 wrap-anywhere">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                    type="button"
                    variant="secondary"
                    className="h-auto whitespace-normal break-words text-left"
                    onClick={(event) => onOpen(event.currentTarget)}
                >
                    {item.title}
                </Button>
                <label className="inline-flex min-h-11 items-center gap-2 text-sm">
                    <input
                        type="checkbox"
                        checked={selected}
                        onChange={onSelect}
                        disabled={disabled}
                        aria-label={`Выбрать: ${item.title} — ${item.artist}`}
                    />{" "}
                    Выбрать
                </label>
            </div>
            <p>
                {item.artist} · {item.album}
            </p>
            <div className="grid gap-x-3 gap-y-1 text-sm text-content-secondary sm:grid-cols-2">
                <p>
                    Задание:{" "}
                    {item.jobState == null
                        ? "Ещё не проверено"
                        : jobLabels[item.jobState]}
                </p>
                <p>Приоритет проверки: {item.priority ?? "—"}</p>
                <p>
                    Вероятность:{" "}
                    {item.pCensored == null ? (
                        <abbr title="Оценка ещё не откалибрована">—</abbr>
                    ) : (
                        new Intl.NumberFormat("ru-RU", {
                            style: "percent",
                            maximumFractionDigits: 1,
                        }).format(item.pCensored)
                    )}
                </p>
                <p>
                    Первый участок:{" "}
                    {item.firstEventMs == null
                        ? "—"
                        : timecode(item.firstEventMs, true)}
                </p>
                <p>
                    Проверено участков: {item.checkedWindows ?? "—"} /{" "}
                    {item.candidateWindows ?? "—"}
                </p>
                <p>
                    Машинный итог:{" "}
                    {item.machineDecision
                        ? machineLabels[item.machineDecision]
                        : "—"}
                </p>
                <p>
                    Ручной вердикт:{" "}
                    {item.trackVerdict ? trackLabels[item.trackVerdict] : "—"}
                </p>
                {item.stale && (
                    <p className="font-semibold">Результат устарел</p>
                )}
            </div>
        </li>
    );
}

/** Administration-only launch, progress, and manual review of censorship analyses. */
export function CensorshipSection({ active }: { active: boolean }) {
    const [query, setQuery] = useState<CensorshipQuery>({
        sort: "priority_desc",
    });
    const [cursor, setCursor] = useState<string>();
    const [selected, setSelected] = useState<Set<string>>(() => new Set());
    const [receipt, setReceipt] = useState<CensorshipScanReceipt | null>(null);
    const [detailId, setDetailId] = useState<string | null>(null);
    const [reportVersion, setReportVersion] = useState(0);
    const [confirmLibrary, setConfirmLibrary] = useState(false);
    const [status, setStatus] = useState<string | null>(null);
    const opener = useRef<HTMLButtonElement | null>(null);
    const fallbackFocus = useRef<HTMLDivElement>(null);
    const command = useCensorshipCommand();

    const loadTracks = useCallback(
        (signal: AbortSignal) =>
            api.listCensorshipTracks({ ...query, cursor }, signal),
        [query, cursor],
    );
    const list = useCensorshipResource(active ? loadTracks : null);
    const scanId = receipt?.scanId;
    const loadScan = useCallback(
        (signal: AbortSignal) =>
            scanId
                ? api.getCensorshipScan(scanId, signal)
                : Promise.reject(new Error("No active scan")),
        [scanId],
    );
    const progress = useCensorshipResource(active && scanId ? loadScan : null);
    const scanState = progress.value?.state ?? receipt?.state;
    const scanActive = isCensorshipActive(scanState);

    const refreshFirst = () => {
        if (cursor === undefined) void list.refresh();
        else setCursor(undefined);
    };
    useVisibilityGatedInterval(
        () => {
            void progress.refresh();
            refreshFirst();
            setReportVersion((value) => value + 1);
        },
        4000,
        { enabled: active && scanActive },
    );
    const cannotLaunch = command.pending || scanActive;

    function launch(body: CensorshipScanInput) {
        if (cannotLaunch) return;
        setStatus(null);
        void command.run(
            body,
            (key, signal) => api.startCensorshipScan(body, key, signal),
            (result) => {
                setReceipt(result);
                setConfirmLibrary(false);
                refreshFirst();
                setReportVersion((value) => value + 1);
            },
            (error) => {
                setStatus(
                    censorshipErrorCode(error) === "ACTIVE_LIBRARY_SCAN"
                        ? "Полная проверка уже выполняется."
                        : "Не удалось запустить проверку. Повторите попытку.",
                );
            },
        );
    }

    function cancel() {
        if (!scanId || !scanActive) return;
        setStatus(null);
        void command.run(
            { scanId },
            (_key, signal) => api.cancelCensorshipScan(scanId, signal),
            (result) => {
                setReceipt(result);
                void progress.refresh(true);
                refreshFirst();
                setReportVersion((value) => value + 1);
            },
            () => setStatus("Не удалось отменить пакет. Повторите попытку."),
        );
    }

    function closeReport() {
        setDetailId(null);
        (opener.current?.isConnected
            ? opener.current
            : fallbackFocus.current
        )?.focus();
        opener.current = null;
    }

    const counts = progress.value?.counts;
    return (
        <SettingsSection
            id="censorship"
            title="Проверка цензуры"
            description="Диагностика локальных записей. Балл определяет порядок проверки, а не вероятность цензуры."
        >
            <div className="space-y-4">
                <div className="flex flex-wrap gap-2">
                    <Button
                        type="button"
                        disabled={cannotLaunch || selected.size === 0}
                        onClick={() =>
                            launch({
                                scope: "ids",
                                trackIds: [...selected].sort(),
                                mode: "if_changed",
                            })
                        }
                    >
                        Проверить выбранные
                    </Button>
                    <Button
                        type="button"
                        variant="secondary"
                        disabled={cannotLaunch}
                        aria-expanded={confirmLibrary}
                        onClick={() => setConfirmLibrary(!confirmLibrary)}
                    >
                        Проверить медиатеку
                    </Button>
                </div>
                {selected.size > 0 && (
                    <p>
                        Выбрано: {selected.size} / 100. Выбор сохраняется при
                        фильтрации и переходе между страницами.
                    </p>
                )}
                {selected.size > 0 && (
                    <Button
                        type="button"
                        variant="secondary"
                        onClick={() => setSelected(new Set())}
                    >
                        Сбросить выбор
                    </Button>
                )}
                {confirmLibrary && (
                    <div className="space-y-2 rounded-lg border border-line p-3">
                        <p>
                            Будут проверены все подходящие локальные файлы.
                            Объём станет известен по мере обхода медиатеки.
                        </p>
                        <div className="flex flex-wrap gap-2">
                            <Button
                                type="button"
                                disabled={cannotLaunch}
                                onClick={() =>
                                    launch({
                                        scope: "library",
                                        mode: "if_changed",
                                    })
                                }
                            >
                                Запустить полный проход
                            </Button>
                            <Button
                                type="button"
                                variant="secondary"
                                onClick={() => setConfirmLibrary(false)}
                            >
                                Не запускать
                            </Button>
                        </div>
                    </div>
                )}
                {status && <p role="alert">{status}</p>}
                {command.pending && <p role="status">Отправляем запрос…</p>}
                {scanId && (
                    <div
                        className="space-y-2 rounded-lg border border-line p-3"
                        aria-label="Прогресс пакета"
                    >
                        <p role="status">
                            Пакет:{" "}
                            {scanState ? jobLabels[scanState] : "Загружаем"}
                            {progress.value?.discoveryComplete === false
                                ? " · Идёт поиск файлов"
                                : ""}
                        </p>
                        {counts && (
                            <ul className="grid gap-1 text-sm sm:grid-cols-2">
                                <li>Обнаружено: {counts.discovered}</li>
                                <li>
                                    В очереди (включая повторы): {counts.queued}
                                </li>
                                <li>В работе: {counts.running}</li>
                                <li>Завершено: {counts.completed}</li>
                                <li>Ошибок: {counts.failed}</li>
                                <li>Пропущено: {counts.skipped}</li>
                            </ul>
                        )}
                        {progress.error != null && (
                            <p role="alert">
                                Не удалось получить прогресс пакета.
                            </p>
                        )}
                        {scanActive && (
                            <Button
                                type="button"
                                variant="secondary"
                                disabled={command.pending}
                                onClick={cancel}
                            >
                                Отменить пакет
                            </Button>
                        )}
                    </div>
                )}
                {active && detailId && (
                    <CensorshipReport
                        key={detailId}
                        trackId={detailId}
                        refreshVersion={reportVersion}
                        onClose={closeReport}
                        onChanged={refreshFirst}
                        onAnalyze={(trackId) =>
                            launch({
                                scope: "ids",
                                trackIds: [trackId],
                                mode: "force",
                            })
                        }
                        analyzeDisabled={cannotLaunch}
                    />
                )}
                <div ref={fallbackFocus} tabIndex={-1}>
                    <Filters
                        onFilter={(filters) => {
                            setCursor(undefined);
                            setQuery(filters);
                        }}
                    />
                </div>
                {list.pending && !list.value && (
                    <p role="status">Загружаем записи…</p>
                )}
                {list.error != null && (
                    <div>
                        <p role="alert">
                            Не удалось загрузить список. Проверьте доступность
                            модуля.
                        </p>
                        <Button
                            type="button"
                            variant="secondary"
                            onClick={() => void list.refresh(true)}
                        >
                            Обновить список
                        </Button>
                    </div>
                )}
                {list.value?.items.length === 0 && (
                    <p>Нет записей по заданным фильтрам.</p>
                )}
                {Boolean(list.value?.items.length) && (
                    <ul className="space-y-2" aria-label="Результаты проверки">
                        {list.value?.items.map((item) => (
                            <TrackRow
                                key={item.trackId}
                                item={item}
                                selected={selected.has(item.trackId)}
                                disabled={
                                    selected.size >= 100 &&
                                    !selected.has(item.trackId)
                                }
                                onSelect={() =>
                                    setSelected((previous) => {
                                        const next = new Set(previous);
                                        if (next.has(item.trackId))
                                            next.delete(item.trackId);
                                        else if (next.size < 100)
                                            next.add(item.trackId);
                                        return next;
                                    })
                                }
                                onOpen={(button) => {
                                    opener.current = button;
                                    setDetailId(item.trackId);
                                }}
                            />
                        ))}
                    </ul>
                )}
                <div className="flex flex-wrap gap-2">
                    {cursor && (
                        <Button
                            type="button"
                            variant="secondary"
                            onClick={() => setCursor(undefined)}
                        >
                            Первая страница
                        </Button>
                    )}
                    {list.value?.nextCursor && (
                        <Button
                            type="button"
                            variant="secondary"
                            disabled={list.pending}
                            onClick={() =>
                                setCursor(list.value?.nextCursor ?? undefined)
                            }
                        >
                            Следующая страница
                        </Button>
                    )}
                </div>
            </div>
        </SettingsSection>
    );
}
