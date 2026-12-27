"use client";

import { useState } from "react";
import { TrackAudioVersionModal } from "@/components/ui/TrackAudioVersionModal";
import { api } from "@/lib/api";
import type { PlaybackReportRow, ReportStatus } from "@/lib/api/media";

const folders = {
    open: "Открытые",
    resolved: "Исправленные",
    dismissed: "Отклонённые",
};
const action =
    "min-h-11 rounded-xl bg-surface-hover px-3 text-sm disabled:opacity-50";

/** Shared inbox; browsing it never changes the publication or report status. */
export function PlaybackReportQueue() {
    const [status, setStatus] = useState<ReportStatus>("open");
    const [rows, setRows] = useState<PlaybackReportRow[] | null>(null);
    const [next, setNext] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [editing, setEditing] = useState<PlaybackReportRow | null>(null);

    async function load(folder: ReportStatus, cursor?: string) {
        setBusy(true);
        setError("");
        try {
            const page = await api.getPlaybackReports(folder, cursor);
            setRows((previous) =>
                cursor ? [...(previous ?? []), ...page.items] : page.items,
            );
            setNext(page.next);
            setStatus(folder);
        } catch {
            setError("Не удалось загрузить жалобы. Повторите попытку.");
        } finally {
            setBusy(false);
        }
    }

    async function moderate(id: string, destination: ReportStatus) {
        setBusy(true);
        setError("");
        try {
            await api.setPlaybackReportStatus(id, destination);
            setRows(
                (previous) => previous?.filter((row) => row.id !== id) ?? null,
            );
        } catch {
            setError(
                "Не удалось изменить статус. Обновите список и повторите попытку.",
            );
        } finally {
            setBusy(false);
        }
    }

    return (
        <details
            className="mt-4 border-t border-line py-3"
            onToggle={(event) => {
                if (event.currentTarget.open && !busy) void load(status);
            }}
        >
            <summary className="cursor-pointer py-2 font-semibold">
                Жалобы на треки
            </summary>
            <fieldset
                disabled={busy}
                aria-busy={busy}
                className="min-w-0 space-y-3"
            >
                <div className="flex flex-wrap gap-2">
                    <select
                        aria-label="Статус жалобы"
                        value={status}
                        className="min-h-11 rounded-xl bg-surface px-2"
                        onChange={(event) =>
                            void load(event.target.value as ReportStatus)
                        }
                    >
                        {Object.entries(folders).map(([key, label]) => (
                            <option key={key} value={key}>
                                {label}
                            </option>
                        ))}
                    </select>
                    <button
                        type="button"
                        className={action}
                        onClick={() => void load(status)}
                    >
                        Обновить
                    </button>
                </div>
                {error && <p role="alert">{error}</p>}
                {busy && <p role="status">Загрузка…</p>}
                {!busy && !error && rows?.length === 0 && !next && (
                    <p>Жалоб нет.</p>
                )}
                {rows?.map((row) => (
                    <article
                        key={row.id}
                        className="space-y-2 break-words border-t border-line pt-3 text-sm"
                    >
                        <strong>
                            {row.reason} ·{" "}
                            {[row.artist, row.title]
                                .filter(Boolean)
                                .join(" — ") || row.trackId}
                        </strong>
                        <p>
                            {row.user.username} ·{" "}
                            {new Date(row.observedAt).toLocaleString("ru-RU")} ·{" "}
                            {row.position === null
                                ? "Позиция неизвестна"
                                : `${Math.floor(row.position)} с`}
                        </p>
                        <p>
                            {row.target
                                ? `${row.target.source}: ${row.target.trackId}`
                                : [row.source, row.trackId]
                                      .filter(Boolean)
                                      .join(": ")}{" "}
                            ·{" "}
                            {row.sourceKind === "network"
                                ? "Сеть"
                                : row.sourceKind === "device_file"
                                  ? "Файл на устройстве"
                                  : "Источник неизвестен"}
                        </p>
                        <div className="flex flex-wrap gap-2">
                            {row.target && (
                                <button
                                    type="button"
                                    className={action}
                                    onClick={() => setEditing(row)}
                                >
                                    Заменить аудио
                                </button>
                            )}
                            {status === "open" ? (
                                <>
                                    <button
                                        type="button"
                                        className={action}
                                        onClick={() =>
                                            void moderate(row.id, "resolved")
                                        }
                                    >
                                        Исправлено
                                    </button>
                                    <button
                                        type="button"
                                        className={action}
                                        onClick={() =>
                                            void moderate(row.id, "dismissed")
                                        }
                                    >
                                        Отклонить
                                    </button>
                                </>
                            ) : (
                                <button
                                    type="button"
                                    className={action}
                                    onClick={() =>
                                        void moderate(row.id, "open")
                                    }
                                >
                                    Открыть снова
                                </button>
                            )}
                        </div>
                    </article>
                ))}
                {next && (
                    <button
                        type="button"
                        className={action}
                        onClick={() => void load(status, next)}
                    >
                        Показать ещё
                    </button>
                )}
            </fieldset>
            {editing?.target && (
                <TrackAudioVersionModal
                    target={editing.target}
                    trackName={editing.title ?? ""}
                    trackArtist={editing.artist ?? ""}
                    trackDuration={editing.duration ?? 0}
                    onClose={() => setEditing(null)}
                />
            )}
        </details>
    );
}
