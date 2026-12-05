"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "@/lib/api";
import { hasApiErrorStatus } from "@/lib/api/core";
import type { TrackAudioVersions } from "@/lib/api/media";
import {
    trackAudioStreamUrl,
    type TrackAudioTarget,
} from "@/lib/audio/trackAudioVersions";
import { Button } from "./Button";
import { Modal } from "./Modal";
import { TrackAudioCandidateSearch } from "./TrackAudioCandidateSearch";

interface Props {
    target: TrackAudioTarget;
    trackName: string;
    trackArtist: string;
    trackDuration: number;
    onClose(): void;
}

function youtubeImportError(error: unknown) {
    if (hasApiErrorStatus(error, 409))
        return "Черновик уже изменился. Откройте окно заново и выберите запись.";
    if (hasApiErrorStatus(error, 422))
        return "Запись не подошла по формату, размеру или длительности. Выберите другой результат.";
    if (hasApiErrorStatus(error, 429))
        return "Подождите, пока закончится подготовка другого черновика, и повторите попытку.";
    if (hasApiErrorStatus(error, 504))
        return "Сервер не успел подготовить запись с YouTube. Повторите попытку.";
    return "Не удалось сохранить запись с YouTube. Повторите попытку или выберите другой результат.";
}

function sefonImportError(error: unknown) {
    if (hasApiErrorStatus(error, 400))
        return "Вставьте HTTPS-ссылку на страницу трека на sefon.pro.";
    if (hasApiErrorStatus(error, 409))
        return "Черновик уже изменился. Откройте окно заново и проверьте его.";
    if (hasApiErrorStatus(error, 422))
        return "Запись не подошла по формату, размеру или длительности.";
    if (hasApiErrorStatus(error, 429))
        return "Подождите, пока закончится подготовка другого черновика, и повторите попытку.";
    return "Не удалось получить MP3 с Sefon. Проверьте ссылку и повторите попытку.";
}

/** Manage one alternate recording without changing the selected catalog row. */
export function TrackAudioVersionModal({
    target,
    trackName,
    trackArtist,
    trackDuration,
    onClose,
}: Props) {
    const signal = useRef<AbortController | null>(null);
    const saving = useRef<AbortSignal | null>(null);
    const fileInput = useRef<HTMLInputElement>(null);
    const draftPreview = useRef<HTMLAudioElement>(null);
    const focusNewDraft = useRef(false);
    const fileId = useId();
    const sefonUrlId = useId();
    const { source, trackId } = target;
    const [versions, setVersions] = useState<TrackAudioVersions | null>(null);
    const [file, setFile] = useState<File | null>(null);
    const [operation, setOperation] = useState<
        "youtube" | "sefon" | "save" | null
    >(null);
    const busy = operation !== null;
    const [error, setError] = useState("");
    const [loadRevision, setLoadRevision] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        signal.current = controller;
        void api
            .getTrackAudioVersions({ source, trackId }, controller.signal)
            .then(
                (result) => {
                    if (!controller.signal.aborted) setVersions(result);
                },
                () => {
                    if (!controller.signal.aborted)
                        setError("Не удалось проверить версии трека.");
                },
            );
        return () => {
            controller.abort();
            signal.current = null;
        };
    }, [source, trackId, loadRevision]);

    async function update(
        operation: (signal: AbortSignal) => Promise<TrackAudioVersions>,
        failure: string | ((error: unknown) => string),
        options: { onSuccess?(): void; kind?: "youtube" | "sefon" } = {},
    ) {
        const current = signal.current?.signal;
        if (!current || current.aborted || saving.current === current) return;
        saving.current = current;
        setOperation(options.kind ?? "save");
        setError("");
        try {
            const result = await operation(current);
            if (!current.aborted) {
                setVersions(result);
                options.onSuccess?.();
            }
        } catch (error) {
            if (!current.aborted)
                setError(
                    typeof failure === "string" ? failure : failure(error),
                );
        } finally {
            if (saving.current === current) saving.current = null;
            if (!current.aborted) setOperation(null);
        }
    }

    function clearFile() {
        if (fileInput.current) fileInput.current.value = "";
        setFile(null);
    }

    const draft = trackAudioStreamUrl(versions?.draftId);
    const published = trackAudioStreamUrl(versions?.publishedId);
    useEffect(() => {
        if (focusNewDraft.current && draft) {
            focusNewDraft.current = false;
            draftPreview.current?.focus();
        }
    }, [draft]);
    if (typeof document === "undefined") return null;

    // The glass player dock creates a containing block for fixed descendants.
    const dialog = (
        <Modal isOpen onClose={onClose} title="Полная версия трека">
            <div className="space-y-4">
                <p className="break-words font-semibold">{trackName}</p>
                {versions && (
                    <form
                        className="space-y-2"
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (!file) return;
                            if (
                                file.size === 0 ||
                                file.size > 16 * 1024 * 1024
                            ) {
                                setError(
                                    "Выберите непустой MP3 размером до 16 МиБ.",
                                );
                                return;
                            }
                            void update(
                                (signal) =>
                                    api.uploadTrackAudio(target, file, signal),
                                "Не удалось загрузить. Проверьте файл и повторите попытку.",
                                { onSuccess: clearFile },
                            );
                        }}
                    >
                        <label htmlFor={fileId} className="block">
                            Аудиофайл MP3 до 16 МиБ
                        </label>
                        <input
                            ref={fileInput}
                            id={fileId}
                            className="block max-w-full"
                            type="file"
                            accept=".mp3,audio/mpeg"
                            disabled={busy}
                            onChange={(event) =>
                                setFile(event.target.files?.[0] ?? null)
                            }
                        />
                        <Button type="submit" disabled={busy || !file}>
                            Загрузить черновик
                        </Button>
                        {file && (
                            <Button
                                type="button"
                                variant="ghost"
                                disabled={busy}
                                onClick={clearFile}
                            >
                                Сбросить выбор файла
                            </Button>
                        )}
                    </form>
                )}
                {versions && trackDuration > 0 && trackDuration <= 3600 && (
                    <form
                        className="space-y-2"
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (file !== null) return;
                            const form = event.currentTarget;
                            const url = new FormData(form).get("sefonUrl");
                            if (typeof url !== "string" || !url.trim()) return;
                            void update(
                                (signal) =>
                                    api.importSefonTrackAudio(
                                        target,
                                        {
                                            url: url.trim(),
                                            duration: trackDuration,
                                            expectedDraftId: versions.draftId,
                                        },
                                        signal,
                                    ),
                                sefonImportError,
                                {
                                    kind: "sefon",
                                    onSuccess: () => {
                                        form.reset();
                                        focusNewDraft.current = true;
                                    },
                                },
                            );
                        }}
                    >
                        <label htmlFor={sefonUrlId} className="block">
                            Ссылка на трек в Sefon
                        </label>
                        <input
                            id={sefonUrlId}
                            name="sefonUrl"
                            type="url"
                            required
                            maxLength={512}
                            disabled={busy || file !== null}
                            className="block w-full min-w-0 rounded-lg border border-line-strong bg-surface px-3 py-2 text-content"
                        />
                        <Button type="submit" disabled={busy || file !== null}>
                            {versions.draftId
                                ? "Заменить черновик из Sefon"
                                : "Импортировать из Sefon"}
                        </Button>
                    </form>
                )}
                {versions && (
                    <TrackAudioCandidateSearch
                        key={JSON.stringify([
                            source,
                            trackId,
                            trackName,
                            trackArtist,
                            trackDuration,
                        ])}
                        target={target}
                        query={{
                            title: trackName,
                            artist: trackArtist,
                            duration: trackDuration,
                        }}
                        saveDisabled={busy || file !== null}
                        hasDraft={versions.draftId !== null}
                        onSaveYouTube={(videoId) => {
                            if (file !== null) return;
                            void update(
                                (signal) =>
                                    api.importYouTubeTrackAudio(
                                        target,
                                        {
                                            videoId,
                                            duration: trackDuration,
                                            expectedDraftId: versions.draftId,
                                        },
                                        signal,
                                    ),
                                youtubeImportError,
                                {
                                    kind: "youtube",
                                    onSuccess: () => {
                                        focusNewDraft.current = true;
                                    },
                                },
                            );
                        }}
                    />
                )}
                {draft && versions?.draftId && (
                    <section className="space-y-2" aria-label="Черновик">
                        <p>Черновик</p>
                        <audio
                            ref={draftPreview}
                            className="w-full"
                            controls
                            preload="none"
                            src={draft}
                            tabIndex={0}
                            aria-label="Прослушать черновик"
                        />
                        <Button
                            type="button"
                            disabled={busy || file !== null}
                            onClick={() => {
                                const id = versions.draftId!;
                                void update(
                                    (signal) =>
                                        api.publishTrackAudio(
                                            target,
                                            id,
                                            signal,
                                        ),
                                    "Не удалось опубликовать. Откройте окно заново. Если черновик недоступен, загрузите MP3 заново.",
                                );
                            }}
                        >
                            Опубликовать для всех
                        </Button>
                    </section>
                )}
                {published && versions?.publishedId && (
                    <section
                        className="space-y-2"
                        aria-label="Опубликованная версия"
                    >
                        <p>Без цензуры · опубликовано</p>
                        <audio
                            className="w-full"
                            controls
                            preload="none"
                            src={published}
                            aria-label="Прослушать опубликованную версию"
                        />
                        <Button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                                const id = versions.publishedId!;
                                void update(
                                    (signal) =>
                                        api.withdrawTrackAudio(
                                            target,
                                            id,
                                            signal,
                                        ),
                                    "Не удалось снять с публикации. Откройте окно заново и повторите попытку.",
                                );
                            }}
                        >
                            Снять с публикации
                        </Button>
                    </section>
                )}
                {busy && (
                    <p role="status">
                        {operation === "youtube"
                            ? "Готовим черновик из записи YouTube…"
                            : operation === "sefon"
                              ? "Получаем запись с Sefon…"
                              : "Сохраняем изменения…"}
                    </p>
                )}
                {!versions && !error && <p role="status">Проверяем версии…</p>}
                {error && <p role="alert">{error}</p>}
                {!versions && error && (
                    <Button
                        type="button"
                        onClick={() => {
                            setError("");
                            setLoadRevision((value) => value + 1);
                        }}
                    >
                        Повторить
                    </Button>
                )}
            </div>
        </Modal>
    );
    return createPortal(dialog, document.body);
}
