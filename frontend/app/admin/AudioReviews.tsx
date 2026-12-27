"use client";

import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { AudioReview } from "@/lib/api/media";
import { TrackAudioVersionModal } from "@/components/ui/TrackAudioVersionModal";

const labels = {
    PENDING: "На проверке",
    CENSORED: "Цензура подтверждена",
    DISMISSED: "Отклонено",
};
const button =
    "min-h-11 rounded-lg border border-line px-3 text-sm disabled:opacity-50";

/** Review reported recordings independently of the manual draft/publication workflow. */
export function AudioReviews() {
    const [page, setPage] = useState(0);
    const [editor, setEditor] = useState<AudioReview | null>(null);
    const { data, isError, refetch, isFetching } = useQuery({
        queryKey: ["admin", "audio-reviews", page],
        queryFn: ({ signal }) => api.getAudioReviews(page, signal),
        gcTime: 0,
    });
    const decision = useMutation({
        mutationFn: ({
            id,
            status,
        }: {
            id: string;
            status: "CENSORED" | "DISMISSED";
        }) => api.decideAudioReview(id, status),
        onSuccess: async () => {
            await refetch();
        },
    });
    const busy = decision.isPending || isFetching;
    return (
        <section className="space-y-3 py-4" aria-label="Жалобы на версии">
            <h3 className="font-semibold">Цензурные и обрезанные версии</h3>
            {isError && (
                <p role="alert">
                    Не удалось загрузить очередь.{" "}
                    <button
                        type="button"
                        className={button}
                        onClick={() => void refetch()}
                    >
                        Повторить
                    </button>
                </p>
            )}
            {decision.isError && (
                <p role="alert">Не удалось сохранить решение.</p>
            )}
            {!data && !isError && <p role="status">Загрузка…</p>}
            {data && (
                <>
                    <p>
                        Прослушиваний подтверждённых версий:{" "}
                        <strong>{data.confirmedPlays}</strong>
                    </p>
                    <p className="text-sm">
                        Учитываются только распознанные веб-прослушивания.
                        Сначала проверьте Sefon. Если подходящей записи нет,
                        загрузите оригинал вручную.
                    </p>
                    {!data.items.length && <p>На этой странице жалоб нет.</p>}
                    {data.items.map((item) => (
                        <article
                            key={item.id}
                            className="space-y-2 break-words border-t border-line pt-3"
                        >
                            <h4>
                                {item.artist} — {item.title}
                            </h4>
                            <p className="text-sm">
                                {item.source}:{item.trackId} ·{" "}
                                {item.version === "standard"
                                    ? "Стандартный поток"
                                    : item.version}{" "}
                                · {labels[item.status]}
                            </p>
                            <p>
                                Жалоб: {item.reports} · Прослушиваний:{" "}
                                {item.plays}
                            </p>
                            <div className="flex flex-wrap gap-2">
                                <button
                                    className={button}
                                    type="button"
                                    disabled={
                                        busy || item.status === "CENSORED"
                                    }
                                    onClick={() =>
                                        decision.mutate({
                                            id: item.id,
                                            status: "CENSORED",
                                        })
                                    }
                                >
                                    Подтвердить цензуру
                                </button>
                                <button
                                    className={button}
                                    type="button"
                                    disabled={
                                        busy || item.status === "DISMISSED"
                                    }
                                    onClick={() =>
                                        decision.mutate({
                                            id: item.id,
                                            status: "DISMISSED",
                                        })
                                    }
                                >
                                    Отклонить
                                </button>
                                <button
                                    className={button}
                                    type="button"
                                    onClick={() => setEditor(item)}
                                >
                                    Sefon и загрузка оригинала
                                </button>
                            </div>
                        </article>
                    ))}
                    {(page > 0 || data.hasNext) && (
                        <div className="flex gap-2">
                            <button
                                className={button}
                                type="button"
                                disabled={busy || page === 0}
                                onClick={() => setPage(page - 1)}
                            >
                                Назад
                            </button>
                            <button
                                className={button}
                                type="button"
                                disabled={busy || !data.hasNext}
                                onClick={() => setPage(page + 1)}
                            >
                                Далее
                            </button>
                        </div>
                    )}
                </>
            )}
            {editor && (
                <TrackAudioVersionModal
                    target={{ source: editor.source, trackId: editor.trackId }}
                    trackName={editor.title}
                    trackArtist={editor.artist}
                    trackDuration={editor.duration}
                    onClose={() => setEditor(null)}
                />
            )}
        </section>
    );
}
