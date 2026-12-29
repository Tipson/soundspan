"use client";

import { useState, type FormEvent } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { AudioReview, AudioReviewFilters } from "@/lib/api/media";
import { TrackAudioVersionModal } from "@/components/ui/TrackAudioVersionModal";
import { audioReviewsRu as copy } from "@/lib/i18n/audioReviewsRu";
import { queryKeys } from "@/lib/queryKeys";
import { AudioAnalysisReview } from "./AudioAnalysisReview";
import { useAudioAnalysisPlayback } from "./useAudioAnalysisPlayback";

const button =
    "min-h-11 rounded-lg border border-line px-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-light disabled:opacity-50";
const input = "min-h-11 w-full rounded-lg border border-line bg-surface px-3";
const HIGH_PRIORITY = 75;
const MAX_PLAYS = 2_147_483_647;

/** Review complaints and local analyses independently of publication. */
export function AudioReviews() {
    const [{ page, filters }, setRequest] = useState<{
        page: number;
        filters: AudioReviewFilters;
    }>({ page: 0, filters: {} });
    const [editor, setEditor] = useState<AudioReview | null>(null);
    const playback = useAudioAnalysisPlayback();
    const client = useQueryClient();
    const refresh = () =>
        client.invalidateQueries({ queryKey: queryKeys.audioReviewsAll() });
    const { data, isError, refetch, isFetching } = useQuery({
        queryKey: queryKeys.audioReviews(page, filters),
        queryFn: ({ signal }) => api.getAudioReviews(page, signal, filters),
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
        onSuccess: refresh,
    });
    const busy = decision.isPending || isFetching;

    function applyFilters(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        playback.stop();
        const values = new FormData(event.currentTarget);
        const q = String(values.get("q") ?? "").trim();
        const minPlays = Number(values.get("minPlays"));
        setRequest({
            page: 0,
            filters: {
                ...(q ? { q } : {}),
                ...(Number.isInteger(minPlays) &&
                minPlays > 0 &&
                minPlays <= MAX_PLAYS
                    ? { minPlays }
                    : {}),
                ...(values.has("minPriority")
                    ? { minPriority: HIGH_PRIORITY }
                    : {}),
                ...(values.has("unreplaced") ? { unreplaced: true } : {}),
            },
        });
    }

    return (
        <section className="space-y-3 py-4" aria-label={copy.section}>
            <h3 className="font-semibold">{copy.title}</h3>
            <form
                onSubmit={applyFilters}
                onReset={() => {
                    playback.stop();
                    setRequest({ page: 0, filters: {} });
                }}
            >
                <fieldset className="space-y-2">
                    <legend className="mb-1 text-sm font-semibold">
                        {copy.filters}
                    </legend>
                    <div className="grid gap-2 sm:grid-cols-2">
                        <label className="space-y-1 text-sm">
                            <span>{copy.search}</span>
                            <input
                                className={input}
                                name="q"
                                type="search"
                                maxLength={300}
                            />
                        </label>
                        <label className="space-y-1 text-sm">
                            <span>{copy.minPlays}</span>
                            <input
                                className={input}
                                name="minPlays"
                                type="number"
                                min={0}
                                max={MAX_PLAYS}
                                step={1}
                            />
                        </label>
                        <label className="flex min-h-11 items-center gap-2 text-sm">
                            <input name="minPriority" type="checkbox" />
                            {copy.highPriority}
                        </label>
                        <label className="flex min-h-11 items-center gap-2 text-sm">
                            <input name="unreplaced" type="checkbox" />
                            {copy.unreplaced}
                        </label>
                    </div>
                    <div className="flex flex-wrap gap-2">
                        <button className={button} type="submit">
                            {copy.apply}
                        </button>
                        <button className={button} type="reset">
                            {copy.reset}
                        </button>
                    </div>
                </fieldset>
            </form>
            {isError && (
                <p role="alert">
                    {copy.queueError}{" "}
                    <button
                        type="button"
                        className={button}
                        onClick={() => void refetch()}
                    >
                        {copy.retry}
                    </button>
                </p>
            )}
            {decision.isError && <p role="alert">{copy.decisionError}</p>}
            {!data && !isError && <p role="status">{copy.loading}</p>}
            {data && (
                <>
                    <p>
                        {copy.confirmedPlays}{" "}
                        <strong>{data.confirmedPlays}</strong>
                    </p>
                    <p className="text-sm">{copy.countHint}</p>
                    {!data.items.length && <p role="status">{copy.empty}</p>}
                    {data.items.map((item) => (
                        <article
                            key={item.id}
                            className="space-y-2 break-words border-t border-line pt-3"
                        >
                            <h4 className="font-medium">
                                {item.artist} — {item.title}
                            </h4>
                            <p className="text-sm">
                                {item.source}:{item.trackId} ·{" "}
                                {item.status ? (
                                    <>
                                        {item.version === "standard"
                                            ? copy.standard
                                            : item.version}{" "}
                                        · {copy.status[item.status]}
                                    </>
                                ) : (
                                    copy.noReport
                                )}
                            </p>
                            {typeof item.replaced === "boolean" && (
                                <p className="text-sm">
                                    {item.replaced
                                        ? copy.replaced
                                        : copy.notReplaced}
                                </p>
                            )}
                            {typeof item.playCount === "number" && (
                                <p>
                                    {copy.plays} {item.playCount}
                                </p>
                            )}
                            {item.status && (
                                <p>
                                    {copy.reports} {item.reports} ·{" "}
                                    {copy.versionPlays} {item.plays}
                                </p>
                            )}
                            {item.analysis && (
                                <AudioAnalysisReview
                                    key={item.analysis.id}
                                    analysis={item.analysis}
                                    playback={playback}
                                    refresh={refresh}
                                    buttonClassName={button}
                                />
                            )}
                            <div className="flex flex-wrap gap-2">
                                {item.status && item.reports > 0 && (
                                    <>
                                        <button
                                            className={button}
                                            type="button"
                                            disabled={
                                                busy ||
                                                item.status === "CENSORED"
                                            }
                                            onClick={() =>
                                                decision.mutate({
                                                    id: item.id,
                                                    status: "CENSORED",
                                                })
                                            }
                                        >
                                            {copy.confirm}
                                        </button>
                                        <button
                                            className={button}
                                            type="button"
                                            disabled={
                                                busy ||
                                                item.status === "DISMISSED"
                                            }
                                            onClick={() =>
                                                decision.mutate({
                                                    id: item.id,
                                                    status: "DISMISSED",
                                                })
                                            }
                                        >
                                            {copy.dismiss}
                                        </button>
                                    </>
                                )}
                                <button
                                    className={button}
                                    type="button"
                                    onClick={() => {
                                        playback.stop();
                                        setEditor(item);
                                    }}
                                >
                                    {copy.editor}
                                </button>
                            </div>
                        </article>
                    ))}
                </>
            )}
            {(page > 0 || data?.hasNext) && (
                <nav className="flex gap-2" aria-label={copy.pagination}>
                    <button
                        className={button}
                        type="button"
                        disabled={busy || page === 0}
                        onClick={() => {
                            playback.stop();
                            setRequest({ page: page - 1, filters });
                        }}
                    >
                        {copy.previous}
                    </button>
                    <button
                        className={button}
                        type="button"
                        disabled={busy || !data?.hasNext}
                        onClick={() => {
                            playback.stop();
                            setRequest({ page: page + 1, filters });
                        }}
                    >
                        {copy.next}
                    </button>
                </nav>
            )}
            {editor && (
                <TrackAudioVersionModal
                    target={{ source: editor.source, trackId: editor.trackId }}
                    trackName={editor.title}
                    trackArtist={editor.artist}
                    trackDuration={editor.duration}
                    onClose={() => {
                        setEditor(null);
                        void refresh();
                    }}
                />
            )}
        </section>
    );
}
