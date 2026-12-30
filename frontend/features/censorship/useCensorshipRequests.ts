"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { hasApiErrorStatus } from "@/lib/api/core";

type Resource<T> = { value: T | null; pending: boolean; error: unknown };

/** Load private data with cancellation, no overlapping background reads, and errors without losing a current form. */
export function useCensorshipResource<T>(
    load: ((signal: AbortSignal) => Promise<T>) | null,
) {
    const [snapshot, setSnapshot] = useState<Resource<T>>({
        value: null,
        pending: Boolean(load),
        error: null,
    });
    const current = useRef<AbortController | null>(null);
    const refresh = useCallback(
        async (replace = false) => {
            if (!load || (current.current && !replace)) return;
            current.current?.abort();
            const request = new AbortController();
            current.current = request;
            setSnapshot((previous) => ({
                ...previous,
                pending: true,
                error: null,
            }));
            try {
                const value = await load(request.signal);
                if (!request.signal.aborted)
                    setSnapshot({ value, pending: false, error: null });
            } catch (error) {
                if (!request.signal.aborted)
                    setSnapshot((previous) => ({
                        value:
                            hasApiErrorStatus(error, 404) ||
                            hasApiErrorStatus(error, 403)
                                ? null
                                : previous.value,
                        pending: false,
                        error,
                    }));
            } finally {
                if (current.current === request) current.current = null;
            }
        },
        [load],
    );

    useEffect(() => {
        setSnapshot({ value: null, pending: Boolean(load), error: null });
        void refresh();
        return () => {
            current.current?.abort();
            current.current = null;
        };
    }, [load, refresh]);

    return { ...snapshot, refresh };
}

/** Use the same key on retry of an identical ambiguous request, not a changed decision. */
export function useCensorshipCommand() {
    const current = useRef<AbortController | null>(null);
    const keys = useRef(new Map<string, string>());
    const [pending, setPending] = useState(false);
    useEffect(
        () => () => {
            current.current?.abort();
            current.current = null;
        },
        [],
    );

    async function run<T>(
        input: object,
        send: (key: string, signal: AbortSignal) => Promise<T>,
        onSuccess: (result: T) => void,
        onError: (error: unknown) => void,
    ) {
        if (current.current) return;
        const request = new AbortController();
        current.current = request;
        setPending(true);
        const signature = JSON.stringify(input);
        try {
            const key = keys.current.get(signature) ?? crypto.randomUUID();
            if (keys.current.size >= 32) keys.current.clear();
            keys.current.set(signature, key);
            const response = await send(key, request.signal);
            if (!request.signal.aborted) {
                keys.current.delete(signature);
                onSuccess(response);
            }
        } catch (error) {
            if (!request.signal.aborted) {
                if (
                    [400, 403, 404, 409, 422].some((status) =>
                        hasApiErrorStatus(error, status),
                    )
                )
                    keys.current.delete(signature);
                onError(error);
            }
        } finally {
            if (current.current === request) {
                current.current = null;
                setPending(false);
            }
        }
    }
    return { pending, run };
}
