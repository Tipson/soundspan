import type { Readable } from "node:stream";

/** Validate that an upstream response has audio bytes without consuming them. */
export function waitForInitialStreamAudio(
    body: Readable,
    signal: AbortSignal,
): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const cleanup = () => {
            body.off("readable", readable);
            body.off("end", failed);
            body.off("close", failed);
            body.off("error", failed);
            signal.removeEventListener("abort", aborted);
        };
        const failed = () => {
            cleanup();
            body.destroy();
            reject(
                Object.assign(
                    new Error("Upstream audio ended before its first bytes"),
                    {
                        response: { status: 502 },
                    },
                ),
            );
        };
        const readable = () => {
            const first = body.read(1);
            if (first === null) return;
            cleanup();
            body.unshift(first);
            resolve();
        };
        const aborted = () => {
            cleanup();
            body.destroy();
            reject(signal.reason);
        };
        if (signal.aborted) {
            aborted();
            return;
        }
        if (body.destroyed || body.readableEnded) {
            failed();
            return;
        }
        body.on("readable", readable)
            .once("end", failed)
            .once("close", failed)
            .once("error", failed);
        signal.addEventListener("abort", aborted, { once: true });
        readable();
    });
}
