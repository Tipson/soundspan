import { z } from "zod";
import { prisma } from "../utils/db";
import { readVerifiedMusicSourceRecording } from "./musicSources/verifiedMetadata";

const PAGE_SIZE = 25;
const TARGET_BATCH_SIZE = 200;
const wholeNumber = (maximum: number) =>
    z
        .string()
        .regex(/^\d{1,10}$/)
        .transform(Number)
        .pipe(z.number().max(maximum));

/** Administrative disposition of one immutable imported analysis, null resets to pending. */
export const trackAudioAnalysisDecisionInput = z.strictObject({
    decision: z.enum(["confirmed", "dismissed", "uncertain"]).nullable(),
});

/** Save a decision by exact evidence ID without changing a complaint, Play or publication. */
export async function saveTrackAudioAnalysisDecision(
    id: string,
    decision: z.infer<typeof trackAudioAnalysisDecisionInput>["decision"],
) {
    try {
        return await prisma.trackAudioAnalysis.update({
            where: { id },
            data: { decision, decisionAt: new Date() },
            select: { id: true, decision: true, decisionAt: true },
        });
    } catch (error) {
        if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "P2025"
        )
            return null;
        throw error;
    }
}

/** Review filters, applied over the combined queue before taking a page. */
export const trackAudioReviewQuery = z.object({
    page: wholeNumber(100_000)
        .optional()
        .transform((page) => page ?? 0),
    q: z.string().trim().max(300).optional(),
    minPlays: wholeNumber(2_147_483_647).optional(),
    minPriority: wholeNumber(100).optional(),
    unreplaced: z
        .enum(["true", "false"])
        .optional()
        .transform((value) => value === "true"),
});

type Target = { source: string; trackId: string };
type Metadata = { title: string; artist: string; duration: number };
type TargetFacts = { playCount: number; metadata?: Metadata };
type ReviewCandidate = Target & {
    id: string;
    status: "PENDING" | "DISMISSED" | "CENSORED" | null;
    version: string;
    plays: number;
    reports: number;
    report?: Metadata;
    evidence?: { id: string; priority: number | null };
};

const key = ({ source, trackId }: Target) => `${source}:${trackId}`;
const countPlays = { select: { plays: true } } as const;

async function readTargetFacts(targets: Target[]) {
    const groups = new Map<string, Set<string>>();
    for (const { source, trackId } of targets) {
        const ids = groups.get(source) ?? new Set<string>();
        ids.add(trackId);
        groups.set(source, ids);
    }
    const idsFor = (source: string) => [...(groups.get(source) ?? [])];
    const libraryIds = idsFor("library");
    const youtubeIds = idsFor("youtube");
    const remoteIds = ["vk", "yandex"]
        .filter((provider) => groups.has(provider))
        .map((provider) => ({
            provider,
            providerTrackId: { in: idsFor(provider) },
        }));

    const [library, youtube, remote, publications] = await Promise.all([
        libraryIds.length
            ? prisma.track.findMany({
                  where: { id: { in: libraryIds } },
                  select: {
                      id: true,
                      title: true,
                      displayTitle: true,
                      duration: true,
                      album: { select: { artist: { select: { name: true } } } },
                      _count: countPlays,
                  },
              })
            : [],
        youtubeIds.length
            ? prisma.trackYtMusic.findMany({
                  where: { videoId: { in: youtubeIds } },
                  select: {
                      videoId: true,
                      title: true,
                      artist: true,
                      duration: true,
                      _count: countPlays,
                  },
              })
            : [],
        remoteIds.length
            ? prisma.trackMusicSource.findMany({
                  where: { OR: remoteIds },
                  select: {
                      provider: true,
                      providerTrackId: true,
                      verifiedMetadata: true,
                      metadataObservedAt: true,
                      metadataConnectionVersion: true,
                      _count: countPlays,
                  },
              })
            : [],
        prisma.trackAudioVersion.findMany({
            where: {
                publishedId: { not: null },
                OR: Array.from(groups, ([source, ids]) => ({
                    source,
                    trackId: { in: [...ids] },
                })),
            },
            select: { source: true, trackId: true, publishedId: true },
        }),
    ]);

    const facts = new Map<string, TargetFacts>();
    for (const row of library) {
        facts.set(key({ source: "library", trackId: row.id }), {
            playCount: row._count.plays,
            metadata: {
                title: row.displayTitle ?? row.title,
                artist: row.album.artist.name,
                duration: row.duration,
            },
        });
    }
    for (const { videoId, title, artist, duration, _count } of youtube) {
        facts.set(key({ source: "youtube", trackId: videoId }), {
            playCount: _count.plays,
            metadata: { title, artist, duration },
        });
    }
    for (const row of remote) {
        const verified = readVerifiedMusicSourceRecording(row);
        facts.set(key({ source: row.provider, trackId: row.providerTrackId }), {
            playCount: row._count.plays,
            metadata: verified
                ? {
                      title: verified.title,
                      artist: verified.artists.join(", "),
                      duration: verified.duration,
                  }
                : undefined,
        });
    }
    const replaced = new Set(
        publications.filter(({ publishedId }) => publishedId !== null).map(key),
    );
    return { facts, replaced };
}

const matchesQuery = (needle: string, value: Metadata | undefined) =>
    value !== undefined &&
    `${value.artist} ${value.title}`.toLowerCase().includes(needle);

/** List reported revisions and latest imported evidence, without attributing evidence to Play bytes. */
export async function listTrackAudioReviews({
    page,
    q,
    minPlays,
    minPriority,
    unreplaced,
}: z.infer<typeof trackAudioReviewQuery>) {
    const [confirmedPlays, revisions, analyses] = await Promise.all([
        prisma.play.count({ where: { audioRevision: { status: "CENSORED" } } }),
        prisma.trackAudioRevision.findMany({
            where: { reports: { some: {} } },
            orderBy: [{ status: "asc" }, { id: "desc" }],
            select: {
                id: true,
                source: true,
                trackId: true,
                status: true,
                version: true,
                _count: { select: { reports: true, plays: true } },
                reports: {
                    take: 1,
                    orderBy: [{ createdAt: "desc" }, { userId: "desc" }],
                    select: { title: true, artist: true, duration: true },
                },
            },
        }),
        // Fetch only keys/priority across the queue; read event bodies after pagination.
        prisma.trackAudioAnalysis.findMany({
            distinct: ["source", "trackId"],
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: { source: true, trackId: true, id: true, priority: true },
        }),
    ]);

    const remaining = new Map(
        analyses.map((analysis) => [key(analysis), analysis]),
    );
    const queue: ReviewCandidate[] = revisions.map(
        ({ reports, _count, ...revision }) => {
            // A catalog snapshot can appear alongside a standard review, but cannot label a
            // published revision or assert which bytes were heard on any Play.
            const evidence =
                revision.version === "standard"
                    ? remaining.get(key(revision))
                    : undefined;
            if (evidence) remaining.delete(key(revision));
            return { ...revision, ..._count, report: reports[0], evidence };
        },
    );
    for (const evidence of remaining.values()) {
        const { source, trackId } = evidence;
        queue.push({
            source,
            trackId,
            id: `analysis:${key(evidence)}`,
            version: "standard",
            status: null,
            reports: 0,
            plays: 0,
            evidence,
        });
    }
    const candidates =
        minPriority === undefined
            ? queue
            : queue.filter(
                  ({ evidence }) =>
                      evidence?.priority != null &&
                      evidence.priority >= minPriority,
              );

    const offset = page * PAGE_SIZE;
    const needle = q?.toLowerCase();
    const items = [];
    let skipped = 0;
    for (
        let start = 0;
        start < candidates.length && items.length <= PAGE_SIZE;
        start += TARGET_BATCH_SIZE
    ) {
        const batch = candidates.slice(start, start + TARGET_BATCH_SIZE);
        const { facts, replaced } = await readTargetFacts(batch);
        for (const { evidence, report, ...row } of batch) {
            const target = key(row);
            const catalog = facts.get(target);
            const playCount = catalog?.playCount ?? 0;
            const isReplaced = replaced.has(target);
            if (
                (minPlays !== undefined && playCount < minPlays) ||
                (unreplaced && isReplaced)
            )
                continue;
            if (
                needle &&
                !row.trackId.toLowerCase().includes(needle) &&
                !matchesQuery(needle, report) &&
                !matchesQuery(needle, catalog?.metadata)
            )
                continue;
            if (skipped < offset) {
                skipped++;
                continue;
            }
            const metadata = report ??
                catalog?.metadata ?? {
                    title: row.trackId,
                    artist: "",
                    duration: 0,
                };
            items.push({
                ...row,
                ...metadata,
                playCount,
                replaced: isReplaced,
                evidenceId: evidence?.id,
            });
            if (items.length > PAGE_SIZE) break;
        }
    }

    const visible = items.slice(0, PAGE_SIZE);
    const ids = visible.flatMap(({ evidenceId }) =>
        evidenceId ? [evidenceId] : [],
    );
    const details = ids.length
        ? await prisma.trackAudioAnalysis.findMany({
              where: { id: { in: ids } },
          })
        : [];
    const byId = new Map(details.map((analysis) => [analysis.id, analysis]));
    return {
        confirmedPlays,
        hasNext: items.length > PAGE_SIZE,
        items: visible.map(({ evidenceId, ...row }) => ({
            ...row,
            analysis: evidenceId ? (byId.get(evidenceId) ?? null) : null,
        })),
    };
}
