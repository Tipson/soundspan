"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import {
    censorshipErrorCode,
    type CensorshipPreviewSide,
} from "@/lib/api/censorship";
import { useVisibilityGatedInterval } from "@/hooks/useVisibilityGatedInterval";
import { Button } from "@/components/ui/Button";

type ClipState =
    | { state: "loading" | "queued" | "error" }
    | { state: "ready"; url: string };

/** Load exactly one bounded diagnostic clip without involving the music player. */
export function CensorshipClip({
    runId,
    eventId,
    side,
    onStale,
}: {
    runId: string;
    eventId: string;
    side: CensorshipPreviewSide;
    onStale(): void;
}) {
    const [state, setState] = useState<ClipState>({ state: "loading" });
    const [attempt, setAttempt] = useState(0);
    const effects = useRef<{ poll(): void } | null>(null);
    const audio = useRef<HTMLAudioElement>(null);
    const onStaleRef = useRef(onStale);

    useEffect(() => {
        onStaleRef.current = onStale;
    }, [onStale]);
    useEffect(() => {
        const request = new AbortController();
        const { signal } = request;
        let url: string | null = null;
        let retryAt = 0;
        let retries = 0;
        let running = false;
        const fail = (error: unknown) => {
            if (signal.aborted) return;
            setState({ state: "error" });
            if (censorshipErrorCode(error) === "STALE_INPUT")
                onStaleRef.current();
        };
        async function read(prepare: boolean) {
            if (running || signal.aborted) return;
            running = true;
            const receive = async () => {
                const blob = await api.getCensorshipPreview(
                    runId,
                    eventId,
                    side,
                    signal,
                );
                if (!signal.aborted) {
                    url = URL.createObjectURL(blob);
                    setState({ state: "ready", url });
                }
            };
            try {
                await receive();
            } catch (error) {
                if (signal.aborted) return;
                if (censorshipErrorCode(error) !== "PREVIEW_NOT_READY") {
                    fail(error);
                    return;
                }
                try {
                    if (prepare) {
                        const result = await api.prepareCensorshipPreview(
                            runId,
                            eventId,
                            side,
                            signal,
                        );
                        if (signal.aborted) return;
                        if (result.state === "ready") {
                            await receive();
                            return;
                        }
                        retryAt =
                            Date.now() +
                            Math.max(1000, result.retryAfterSeconds * 1000);
                    }
                    setState({ state: retries >= 5 ? "error" : "queued" });
                } catch (error) {
                    fail(error);
                }
            } finally {
                running = false;
            }
        }
        effects.current = {
            poll() {
                if (running || Date.now() < retryAt) return;
                retries += 1;
                void read(false);
            },
        };
        void read(true);
        return () => {
            request.abort();
            effects.current = null;
            if (url) URL.revokeObjectURL(url);
        };
    }, [runId, eventId, side, attempt]);
    useVisibilityGatedInterval(() => effects.current?.poll(), 4000, {
        enabled: state.state === "queued",
    });

    const label = side === "target" ? "A · Исходник" : "B · Эталон";
    return (
        <div className="space-y-2">
            {state.state === "loading" && (
                <p role="status">Загружаем фрагмент: {label}…</p>
            )}
            {state.state === "queued" && (
                <p role="status">Готовим фрагмент: {label}…</p>
            )}
            {state.state === "ready" && (
                <>
                    <p>{label} · диагностический фрагмент</p>
                    <audio
                        ref={audio}
                        className="w-full max-w-full"
                        controls
                        controlsList="nodownload"
                        preload="metadata"
                        src={state.url}
                        aria-label={`Прослушать: ${label}`}
                        onError={() => setState({ state: "error" })}
                    />
                </>
            )}
            {state.state === "error" && (
                <>
                    <p role="alert">
                        Фрагмент недоступен. Его можно запросить заново.
                    </p>
                    <Button
                        type="button"
                        variant="secondary"
                        onClick={() => {
                            setState({ state: "loading" });
                            setAttempt((value) => value + 1);
                        }}
                    >
                        Повторить запрос фрагмента
                    </Button>
                </>
            )}
        </div>
    );
}
