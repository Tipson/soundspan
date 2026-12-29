"use client";

import { useCallback, useState } from "react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { fieldClass } from "./presentation";
import { useCensorshipResource } from "./useCensorshipRequests";

interface CatalogTrack {
    id: string;
    title: string;
    source?: "local" | "federated" | null;
    album?: { title?: string; artist?: { name?: string } };
}

/** Use the existing local-only catalog search to choose an exact reference track. */
export function LocalReferencePicker({
    trackId,
    disabled,
    onSelect,
}: {
    trackId: string;
    disabled: boolean;
    onSelect(trackId: string): void;
}) {
    const [input, setInput] = useState("");
    const [query, setQuery] = useState("");
    const load = useCallback(
        async (signal: AbortSignal) => {
            const { tracks }: { tracks: CatalogTrack[] } = await api.search(
                query,
                "tracks",
                12,
                signal,
                "local",
            );
            return tracks.filter(
                (item) => item.source !== "federated" && item.id !== trackId,
            );
        },
        [query, trackId],
    );
    const results = useCensorshipResource(query ? load : null);
    return (
        <div className="space-y-2">
            <form
                className="flex flex-wrap gap-2"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (input.trim() === query) void results.refresh(true);
                    else setQuery(input.trim());
                }}
            >
                <input
                    className={fieldClass}
                    value={input}
                    maxLength={100}
                    onChange={(event) => setInput(event.target.value)}
                    aria-label="Поиск эталона в медиатеке"
                    placeholder="Исполнитель или название"
                />
                <Button
                    type="submit"
                    variant="secondary"
                    disabled={!input.trim() || results.pending || disabled}
                >
                    Поиск эталона
                </Button>
            </form>
            {results.pending && (
                <p role="status">Ищем в локальной медиатеке…</p>
            )}
            {results.error != null && (
                <p role="alert">Не удалось выполнить поиск.</p>
            )}
            {results.value?.length === 0 && (
                <p>Другие локальные записи не найдены.</p>
            )}
            {Boolean(results.value?.length) && (
                <ul className="space-y-1">
                    {results.value?.map(({ id, title, album }) => (
                        <li key={id}>
                            <Button
                                type="button"
                                variant="secondary"
                                className="h-auto whitespace-normal break-words text-left"
                                disabled={disabled || results.pending}
                                onClick={() => onSelect(id)}
                            >
                                {title}
                                {album?.artist?.name
                                    ? ` — ${album.artist.name}`
                                    : ""}
                            </Button>
                            {album?.title && (
                                <span className="ml-2 text-sm text-content-muted">
                                    {album.title}
                                </span>
                            )}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}
