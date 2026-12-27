type Attempt = {
    current: number;
    target: number;
    occurrence: number;
    item: object;
    state: "pending" | "ready" | "failed";
};
const attempts = new WeakMap<readonly object[], Attempt>();
/** Match the current playback traversal, not just a reusable catalog ID. */
export function preloadState(
    queue: readonly object[],
    current: number,
    target: number,
    occurrence: number,
) {
    const a = attempts.get(queue);
    return a &&
        a.current === current &&
        a.target === target &&
        a.occurrence === occurrence &&
        a.item === queue[target]
        ? a.state
        : null;
}
/** Retire late responses when a new attempt supersedes the pending one. */
export function beginPreload(
    queue: readonly object[],
    current: number,
    target: number,
    occurrence: number,
) {
    const a: Attempt = {
        current,
        target,
        occurrence,
        item: queue[target],
        state: "pending",
    };
    attempts.set(queue, a);
    const live = () =>
        attempts.get(queue) === a &&
        a.state === "pending" &&
        a.item === queue[target] &&
        target !== current &&
        !!a.item;
    return {
        fail() {
            if (!live()) return false;
            a.state = "failed";
            return true;
        },
        ready() {
            if (live()) a.state = "ready";
        },
        cancel() {
            if (live()) attempts.delete(queue);
        },
    };
}
/** Consume exactly once, also invalidating outstanding work on navigation. */
export function takeFailedPreload(
    queue: readonly object[],
    current: number,
    occurrence: number,
) {
    const a = attempts.get(queue);
    const failed =
        a && preloadState(queue, current, a.target, occurrence) === "failed"
            ? a.target
            : null;
    attempts.delete(queue);
    return failed;
}
