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
import { TrackAudioSefonSearch } from "./TrackAudioSefonSearch";

interface Props {
    target: TrackAudioTarget;
    trackName: string;
    trackArtist: string;
    trackDuration: number;
    onClose(): void;
    /** In this administrative mode lookup is metadata-only; audio comes from an uploaded file. */
    localDraftOnly?: boolean;
    onCompareDraft?(versionId: string, signal: AbortSignal): Promise<void>;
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
        return "Результат Sefon устарел. Откройте редактор заново и выберите запись.";
    if (hasApiErrorStatus(error, 409))
        return "Черновик уже изменился. Откройте окно заново и проверьте его.";
    if (hasApiErrorStatus(error, 422))
        return "Запись не подошла по формату, размеру или длительности.";
    if (hasApiErrorStatus(error, 429))
        return "Подождите, пока закончится подготовка другого черновика, и повторите попытку.";
    return "Не удалось получить запись с Sefon. Повторите попытку или выберите другую запись.";
}

function TrackAudioVersionHistory({
    source,
    trackId,
    disabled,
    onRestore,
}: TrackAudioTarget & {
    disabled: boolean;
    onRestore(versionId: string): void;
}) {
    const [opened, setOpened] = useState(false);
    const [retry, setRetry] = useState(0);
    const [state, setState] = useState<
        | { kind: "loading" | "error" }
        | { kind: "loaded"; versions: { id: string; archivedAt: string }[] }
    >({ kind: "loading" });
    const [confirmId, setConfirmId] = useState<string | null>(null);
    useEffect(() => {
        if (!opened) return;
        const controller = new AbortController();
        void api
            .getTrackAudioHistory({ source, trackId }, controller.signal)
            .then(
                ({ versions }) => {
                    if (!controller.signal.aborted)
                        setState({ kind: "loaded", versions });
                },
                () => {
                    if (!controller.signal.aborted) setState({ kind: "error" });
                },
            );
        return () => controller.abort();
    }, [opened, retry, source, trackId]);

    return (
        <section className="space-y-2" aria-label="История публикаций">
            <Button
                type="button"
                variant="ghost"
                aria-expanded={opened}
                onClick={() => {
                    setOpened(!opened);
                    setConfirmId(null);
                    setState({ kind: "loading" });
                }}
            >
                {opened ? "Скрыть историю версий" : "Показать историю версий"}
            </Button>
            {opened && state.kind === "loading" && (
                <p role="status">Проверяем историю публикаций…</p>
            )}
            {opened && state.kind === "error" && (
                <>
                    <p role="alert">Не удалось загрузить историю публикаций.</p>
                    <Button
                        type="button"
                        onClick={() => {
                            setState({ kind: "loading" });
                            setRetry((value) => value + 1);
                        }}
                    >
                        Повторить загрузку истории
                    </Button>
                </>
            )}
            {opened &&
                state.kind === "loaded" &&
                (state.versions.length === 0 ? (
                    <p>Сохранённых предыдущих публикаций нет.</p>
                ) : (
                    <ul className="space-y-3">
                        {state.versions.map(({ id, archivedAt }) => (
                            <li key={id} className="space-y-2">
                                <p>
                                    Архивировано:{" "}
                                    <time dateTime={archivedAt}>
                                        {new Date(archivedAt).toLocaleString(
                                            "ru-RU",
                                        )}
                                    </time>
                                </p>
                                <audio
                                    className="w-full"
                                    controls
                                    preload="none"
                                    src={trackAudioStreamUrl(id) ?? undefined}
                                    aria-label="Прослушать архивную версию"
                                />
                                {confirmId === id ? (
                                    <>
                                        <p>
                                            Архивная версия станет доступна
                                            всем. Текущая публикация, если она
                                            есть, останется в истории.
                                        </p>
                                        <Button
                                            type="button"
                                            disabled={disabled}
                                            onClick={() => {
                                                setConfirmId(null);
                                                onRestore(id);
                                            }}
                                        >
                                            Подтвердить публикацию
                                        </Button>
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            onClick={() => setConfirmId(null)}
                                        >
                                            Отмена
                                        </Button>
                                    </>
                                ) : (
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        disabled={disabled}
                                        onClick={() => setConfirmId(id)}
                                    >
                                        Восстановить версию
                                    </Button>
                                )}
                            </li>
                        ))}
                    </ul>
                ))}
        </section>
    );
}

/** Manage one alternate recording without changing the selected catalog row. */
export function TrackAudioVersionModal({
    target,
    trackName,
    trackArtist,
    trackDuration,
    onClose,
    localDraftOnly = false,
    onCompareDraft,
}: Props) {
    const signal = useRef<AbortController | null>(null);
    const saving = useRef<AbortSignal | null>(null);
    const fileInput = useRef<HTMLInputElement>(null);
    const draftPreview = useRef<HTMLAudioElement>(null);
    const focusNewDraft = useRef(false);
    const fileId = useId();
    const { source, trackId } = target;
    const candidateQuery = {
        title: trackName.trim(),
        artist: trackArtist.trim(),
        duration: trackDuration,
    };
    const candidateKey = JSON.stringify([source, trackId, candidateQuery]);
    const canSearchSefon =
        candidateQuery.title.length > 0 &&
        candidateQuery.title.length <= 300 &&
        candidateQuery.artist.length > 0 &&
        candidateQuery.artist.length <= 300 &&
        trackDuration > 0 &&
        trackDuration <= 3600;
    const [versions, setVersions] = useState<TrackAudioVersions | null>(null);
    const [file, setFile] = useState<File | null>(null);
    const [operation, setOperation] = useState<
        "youtube" | "sefon" | "save" | null
    >(null);
    const busy = operation !== null;
    const [error, setError] = useState("");
    const [sefonError, setSefonError] = useState("");
    const [loadRevision, setLoadRevision] = useState(0);
    const [showSefon, setShowSefon] = useState(false);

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
        setSefonError("");
        try {
            const result = await operation(current);
            if (!current.aborted) {
                setVersions(result);
                options.onSuccess?.();
            }
        } catch (error) {
            if (!current.aborted)
                (options.kind === "sefon" ? setSefonError : setError)(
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
                {localDraftOnly && (
                    <p className="text-sm text-content-muted">
                        Поиск показывает только сведения о записях. Загрузите
                        MP3, который у вас есть право предоставить.
                    </p>
                )}
                {versions && localDraftOnly && canSearchSefon && !showSefon && (
                    <Button
                        type="button"
                        variant="secondary"
                        onClick={() => setShowSefon(true)}
                    >
                        Найти сведения на Sefon
                    </Button>
                )}
                {versions &&
                    canSearchSefon &&
                    (!localDraftOnly || showSefon) && (
                        <TrackAudioSefonSearch
                            key={candidateKey}
                            target={target}
                            query={candidateQuery}
                            saveDisabled={busy || file !== null}
                            hasDraft={versions.draftId !== null}
                            importing={operation === "sefon"}
                            importError={sefonError}
                            onSelect={
                                localDraftOnly
                                    ? undefined
                                    : (url) => {
                                          if (file !== null) return;
                                          void update(
                                              (signal) =>
                                                  api.importSefonTrackAudio(
                                                      target,
                                                      {
                                                          url,
                                                          duration:
                                                              trackDuration,
                                                          expectedDraftId:
                                                              versions.draftId,
                                                      },
                                                      signal,
                                                  ),
                                              sefonImportError,
                                              {
                                                  kind: "sefon",
                                                  onSuccess: () => {
                                                      focusNewDraft.current = true;
                                                  },
                                              },
                                          );
                                      }
                            }
                        />
                    )}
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
                        onSaveYouTube={
                            localDraftOnly
                                ? undefined
                                : (videoId) => {
                                      if (file !== null) return;
                                      void update(
                                          (signal) =>
                                              api.importYouTubeTrackAudio(
                                                  target,
                                                  {
                                                      videoId,
                                                      duration: trackDuration,
                                                      expectedDraftId:
                                                          versions.draftId,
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
                                  }
                        }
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
                        {onCompareDraft && (
                            <Button
                                type="button"
                                variant="secondary"
                                disabled={busy || file !== null}
                                onClick={() => {
                                    const draftId = versions.draftId;
                                    if (!draftId) return;
                                    void update(
                                        async (signal) => {
                                            await onCompareDraft(
                                                draftId,
                                                signal,
                                            );
                                            return versions;
                                        },
                                        (error) =>
                                            hasApiErrorStatus(error, 409)
                                                ? "Исходник или черновик изменился. Откройте карточку заново."
                                                : "Не удалось сравнить с черновиком. Проверьте, что он доступен, и повторите попытку.",
                                    );
                                }}
                            >
                                Сравнить с черновиком
                            </Button>
                        )}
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
                {versions && (
                    <TrackAudioVersionHistory
                        key={JSON.stringify([
                            source,
                            trackId,
                            versions.publishedId,
                        ])}
                        source={source}
                        trackId={trackId}
                        disabled={busy || file !== null}
                        onRestore={(id) =>
                            void update(
                                (signal) =>
                                    api.restoreTrackAudioHistory(
                                        target,
                                        id,
                                        versions.publishedId,
                                        signal,
                                    ),
                                (error) =>
                                    hasApiErrorStatus(error, 409)
                                        ? "Публикация уже изменилась. Откройте редактор заново."
                                        : "Не удалось восстановить архивную версию. Файл может быть недоступен.",
                            )
                        }
                    />
                )}
                {busy && operation !== "sefon" && (
                    <p role="status">
                        {operation === "youtube"
                            ? "Готовим черновик из записи YouTube…"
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
