import { createHash } from "node:crypto";
import { z } from "zod";
import { prisma } from "../utils/db";
import { sanitizePlaybackDiagnosticFields } from "./playbackDiagnostics";

/** Manual incident reasons accepted by the player and the admin notification queue. */
export const playbackFeedbackSchema = z.object({
    reason: z.enum([
        "wrong_version",
        "broken",
        "censored",
        "other",
        "no_sound",
        "interruption",
    ]),
    reportTrackId: z.string().regex(/^[a-zA-Z0-9_:-]{1,128}$/),
});
/** Localized reasons for both the shared queue and individual inboxes. */
export const playbackReportLabels = {
    wrong_version: "Не та версия записи",
    broken: "Битый трек",
    censored: "Цензура",
    other: "Другое",
    no_sound: "Нет звука",
    interruption: "Музыка прервалась",
};

/** Persist the shared report and private admin notifications atomically before acknowledgement. */
export async function recordPlaybackFeedback(
    userId: string,
    eventId: string,
    observedAtMs: number,
    input: Record<string, unknown>,
): Promise<"throttled" | void> {
    const report = playbackFeedbackSchema.parse(input);
    const fields = sanitizePlaybackDiagnosticFields(input);
    const text = (key: string) =>
        typeof fields[key] === "string" ? fields[key] : null;
    const number = (key: string) =>
        typeof fields[key] === "number" ? fields[key] : null;
    return prisma.$transaction(
        async (tx) => {
            // Use server time. Concurrent serialization conflicts can retry via the client outbox.
            const recent = {
                userId,
                createdAt: { gte: new Date(Date.now() - 600_000) },
            };
            if (
                await tx.playbackReport.findFirst({
                    where: {
                        userId,
                        OR: [
                            { eventId },
                            {
                                trackId: report.reportTrackId,
                                reason: report.reason,
                                createdAt: recent.createdAt,
                            },
                        ],
                    },
                    select: { id: true },
                })
            )
                return;
            if ((await tx.playbackReport.count({ where: recent })) >= 10)
                return "throttled" as const;
            const saved = await tx.playbackReport.createMany({
                skipDuplicates: true,
                data: {
                    userId,
                    eventId,
                    trackId: report.reportTrackId,
                    reason: report.reason,
                    observedAt: new Date(observedAtMs),
                    title: text("reportTitle"),
                    artist: text("reportArtist"),
                    source: text("reportSource"),
                    sourceId: text("reportSourceId"),
                    sourceKind: text("sourceKind") ?? text("sourceType"),
                    position: number("currentTimeSec"),
                    duration: number("reportDuration") || number("durationSec"),
                },
            });
            if (!saved.count) return;
            const [admins, sender] = await Promise.all([
                tx.user.findMany({
                    where: { role: "admin" },
                    select: { id: true },
                    take: 50,
                }),
                tx.user.findUnique({
                    where: { id: userId },
                    select: { username: true },
                }),
            ]);
            if (!admins.length) throw new Error("No administrator available");
            await tx.notification.createMany({
                skipDuplicates: true,
                data: admins.map((admin) => ({
                    id: `playback-report-${createHash("sha256")
                        .update(JSON.stringify([userId, eventId, admin.id]))
                        .digest("hex")}`,
                    userId: admin.id,
                    type: "playback_report",
                    title: playbackReportLabels[report.reason],
                    message: `${sender?.username ?? "Пользователь"}: ${fields.reportArtist ? `${fields.reportArtist} — ` : ""}${fields.reportTitle ?? report.reportTrackId}`,
                    metadata: {
                        reporterId: userId,
                        eventId,
                        observedAtMs,
                        fields,
                    },
                })),
            });
        },
        { isolationLevel: "Serializable" },
    );
}
