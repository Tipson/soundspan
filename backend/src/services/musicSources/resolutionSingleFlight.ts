import { MusicSourceError } from "./types";

/** The complete, authenticated identity of one immutable resolution. */
export interface ResolutionIdentity {
    principal: string;
    source: string;
    representation: string;
    range?: string;
    ifRange?: string;
}

/** Coalesce pending immutable work, retaining independent waiter cancellation. */
export function createResolutionSingleFlight<T>(capacity: number) {
    type Entry = {
        controller: AbortController;
        waiters: Set<(result: { value: T } | { error: unknown }) => void>;
    };
    const entries = new Map<string, Entry>();
    return {
        run(
            identity: ResolutionIdentity,
            signal: AbortSignal,
            work: (signal: AbortSignal) => Promise<T>,
        ): Promise<T> {
            if (signal.aborted) return Promise.reject(signal.reason);
            const key = JSON.stringify([
                identity.principal,
                identity.source,
                identity.representation,
                identity.range ?? null,
                identity.ifRange ?? null,
            ]);
            let entry = entries.get(key);
            if (entry?.controller.signal.aborted)
                return Promise.reject(new MusicSourceError("busy", 5));
            if (!entry) {
                if (entries.size >= capacity)
                    return Promise.reject(new MusicSourceError("busy", 5));
                const created: Entry = {
                    controller: new AbortController(),
                    waiters: new Set(),
                };
                entries.set(key, created);
                entry = created;
                const finish = (result: { value: T } | { error: unknown }) => {
                    if (entries.get(key) === created) entries.delete(key);
                    for (const waiter of created.waiters) waiter(result);
                    created.waiters.clear();
                };
                void Promise.resolve()
                    .then(() => {
                        created.controller.signal.throwIfAborted();
                        return work(created.controller.signal);
                    })
                    .then(
                        (value) => finish({ value }),
                        (error: unknown) => finish({ error }),
                    );
            }
            const current = entry;
            return new Promise<T>((resolve, reject) => {
                const abort = () => {
                    current.waiters.delete(settle);
                    signal.removeEventListener("abort", abort);
                    if (!current.waiters.size) {
                        current.controller.abort(signal.reason);
                    }
                    reject(signal.reason);
                };
                const settle = (result: { value: T } | { error: unknown }) => {
                    signal.removeEventListener("abort", abort);
                    if (signal.aborted) reject(signal.reason);
                    else if ("error" in result) reject(result.error);
                    else resolve(result.value);
                };
                current.waiters.add(settle);
                signal.addEventListener("abort", abort, { once: true });
                if (signal.aborted) abort();
            });
        },
    };
}
