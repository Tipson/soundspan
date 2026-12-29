import type { CensorshipRun, Prisma } from "@prisma/client";
import { TRACK_VISIBLE_WHERE } from "../../utils/librarySorting";

/** Exact, locally owned, tracker-visible catalog entries. */
export const visibleLocalTrack = {
    ...TRACK_VISIBLE_WHERE,
    origin: "LOCAL",
    filePath: { not: null },
    NOT: { filePath: "" },
} as const satisfies Prisma.TrackWhereInput;

/** Private catalog projection, including current generation and scanner evidence. */
export const trackSelect = {
    id: true,
    title: true,
    displayTitle: true,
    duration: true,
    filePath: true,
    fileModified: true,
    fileSize: true,
    audioHash: true,
    audioHashedAt: true,
    updatedAt: true,
    album: { select: { title: true, artist: { select: { name: true } } } },
    censorshipTarget: {
        select: {
            generation: true,
            latestRunId: true,
            resultRunId: true,
            reviewRevision: true,
            updatedAt: true,
        },
    },
} satisfies Prisma.TrackSelect;

/** Catalog types shared by keyset listing, authorization, and reviews. */
export type LocalTrack = Prisma.TrackGetPayload<{ select: typeof trackSelect }>;
export type CatalogTx = Pick<
    Prisma.TransactionClient,
    | "track"
    | "trackAudioVersion"
    | "censorshipTarget"
    | "censorshipRun"
    | "censorshipEvent"
    | "censorshipReference"
    | "censorshipReview"
>;

/** Reads the exact active local track; physical verification is separate. */
export function findLocalTrack(db: CatalogTx, trackId: string) {
    return db.track.findFirst({
        where: { ...visibleLocalTrack, id: trackId },
        select: trackSelect,
    });
}

/** Load only explicitly referenced runs for this exact track. */
export async function runsForTracks(
    db: CatalogTx,
    tracks: readonly LocalTrack[],
    explicitRunId?: string,
) {
    const ids = [
        ...new Set(
            tracks.flatMap(({ censorshipTarget }) =>
                [
                    censorshipTarget?.latestRunId,
                    censorshipTarget?.resultRunId,
                    explicitRunId,
                ].filter((id): id is string => !!id),
            ),
        ),
    ];
    if (!ids.length) return new Map<string, CensorshipRun>();
    const runs = await db.censorshipRun.findMany({
        where: {
            connectorSource: "library",
            id: { in: ids },
            trackId: { in: tracks.map((track) => track.id) },
        },
    });
    return new Map(runs.map((run) => [run.id, run]));
}

/** Defensive ownership check of any run represented by a SQL pointer. */
export function ownedRun(
    runs: ReadonlyMap<string, CensorshipRun>,
    trackId: string,
    runId?: string | null,
) {
    const value = runId && runs.get(runId);
    return value &&
        value.trackId === trackId &&
        value.connectorSource === "library"
        ? value
        : null;
}
