import { z } from "zod";
import { asyncHandler } from "../middleware/asyncHandler";
import { prisma } from "../utils/db";
import { sendRouteError } from "../utils/routeErrorResponse";
import { trackAudioTargetSchema } from "./trackAudioVersions";

const target = z
    .strictObject(trackAudioTargetSchema.shape)
    .refine((value) => trackAudioTargetSchema.safeParse(value).success);
const input = z.strictObject({ targets: z.array(target).max(80) });
type Target = z.infer<typeof target>;

function identity(source: string, trackId: string): string {
    return `${source}:${trackId}`;
}

async function listPlayed(targets: Target[]) {
    const unique = new Map<string, Target>();
    const bySource: Record<Target["source"], string[]> = {
        library: [],
        youtube: [],
        vk: [],
        yandex: [],
    };
    for (const ref of targets) {
        const key = identity(ref.source, ref.trackId);
        if (unique.has(key)) continue;
        unique.set(key, ref);
        bySource[ref.source].push(ref.trackId);
    }

    const providers = (["vk", "yandex"] as const)
        .filter((provider) => bySource[provider].length > 0)
        .map((provider) => ({
            provider,
            providerTrackId: { in: bySource[provider] },
        }));
    const _count = { select: { plays: true } } as const;
    const [library, youtube, remote] = await Promise.all([
        bySource.library.length
            ? prisma.track.findMany({
                  where: { id: { in: bySource.library } },
                  select: { id: true, _count },
              })
            : [],
        bySource.youtube.length
            ? prisma.trackYtMusic.findMany({
                  where: { videoId: { in: bySource.youtube } },
                  select: { videoId: true, _count },
              })
            : [],
        providers.length
            ? prisma.trackMusicSource.findMany({
                  where: { OR: providers },
                  select: { provider: true, providerTrackId: true, _count },
              })
            : [],
    ]);

    const counts = new Map<string, number>();
    for (const row of library)
        counts.set(identity("library", row.id), row._count.plays);
    for (const row of youtube)
        counts.set(identity("youtube", row.videoId), row._count.plays);
    for (const row of remote)
        counts.set(
            identity(row.provider, row.providerTrackId),
            row._count.plays,
        );

    return Array.from(unique).flatMap(([key, ref]) => {
        const playCount = counts.get(key) ?? 0;
        return playCount > 0 ? [{ ...ref, playCount }] : [];
    });
}

/** Batch exact historical Play counts; mount after rate limiting and administrator authorization. */
export const trackAudioAnalysisPlayedHandler = asyncHandler(
    async (req, res) => {
        const parsed = input.safeParse(req.body);
        if (!parsed.success)
            return sendRouteError(res, 400, "Invalid played targets");
        return res.json({ played: await listPlayed(parsed.data.targets) });
    },
);
