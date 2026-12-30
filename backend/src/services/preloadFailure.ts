import path from "node:path";
import { z } from "zod";
import { createPlaybackDiagnosticJournal } from "./playbackDiagnosticJournal";

/** Ephemeral per-attempt ID, never a recording or principal identifier. */
export const preloadCorrelation = z
    .string()
    .regex(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

/** Closed legacy diagnostic projection, without URLs, credentials or recording IDs. */
export const preloadFailure = z
    .object({
        phase: z.enum(["probe", "resolve", "prefix", "engine"]),
        source: z.enum(["vk", "yandex", "library", "ytmusic"]),
        reason: z.enum([
            "timeout",
            "unavailable",
            "http",
            "invalid",
            "network",
        ]),
        httpStatus: z.number().int().min(100).max(599).optional(),
        elapsedMs: z.number().int().min(0).max(600000),
        correlation: preloadCorrelation,
    })
    .strict();

/** Validated diagnostic payload; excludes arbitrary strings. */
export type PreloadFailure = z.infer<typeof preloadFailure>;

const journal = createPlaybackDiagnosticJournal({
    directory: path.join(process.cwd(), "logs", "preload-failures"),
    maxFileBytes: 65536,
    maxFiles: 3,
});

/** Record safe metadata best-effort without delaying or failing playback. */
export function logPreloadFailure(
    origin: "web" | "mobile",
    details: PreloadFailure,
    time: number,
) {
    const parsed = preloadFailure.safeParse(details);
    if (parsed.success)
        void journal
            .append({
                occurredAt: new Date(time).toISOString(),
                origin,
                ...parsed.data,
            })
            .catch(() => {});
}
