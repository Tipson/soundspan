import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { prisma } from "../utils/db";
import {
    LOCAL_AUDIO_ANALYSIS_TRACK_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import { trackAudioTargetSchema } from "./trackAudioVersions";

const localTrackId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);

/** Use this catalog predicate for explicit local snapshot bindings only. */
export const trackAudioLocalSnapshotWhere = {
    ...TRACK_VISIBLE_WHERE,
    ...LOCAL_AUDIO_ANALYSIS_TRACK_WHERE,
};

const version = z.string().regex(/^[A-Za-z0-9._:+-]{1,96}$/);
const sha256 = z
    .string()
    .regex(/^[a-fA-F0-9]{64}$/)
    .transform((value) => value.toLowerCase());
const timestamp = z
    .number()
    .int()
    .min(0)
    .max(3_600_000)
    .transform((value) => value || 0);
const event = z
    .strictObject({
        startMs: timestamp,
        endMs: timestamp,
        referenceStartMs: timestamp,
        referenceEndMs: timestamp,
        kind: z.enum(["tone", "silence", "other"]),
    })
    .refine(
        ({ startMs, endMs, referenceStartMs, referenceEndMs }) =>
            endMs > startMs && referenceEndMs > referenceStartMs,
    );

/** Local analyzer evidence for two byte snapshots; no URLs, verdicts or publication commands. */
export const trackAudioAnalysisInput = z
    .strictObject({
        ...trackAudioTargetSchema.shape,
        referenceTrackId: localTrackId,
        candidateLibraryTrackId: localTrackId.nullable().optional(),
        sourceVersion: version,
        analyzerVersion: version,
        currentSha256: sha256,
        referenceSha256: sha256,
        match: z.enum(["same_recording", "uncertain", "different_recording"]),
        priority: z.number().int().min(0).max(100).nullable(),
        probability: z.null(),
        events: z.array(event).max(250),
    })
    .refine(
        ({ source, trackId }) =>
            trackAudioTargetSchema.safeParse({ source, trackId }).success,
    )
    .refine(
        ({ source, candidateLibraryTrackId }) =>
            source !== "library" || candidateLibraryTrackId == null,
    )
    .refine(
        ({ match, priority, events }) =>
            match === "same_recording" ||
            (priority === null && events.length === 0),
    );

type Analysis = z.infer<typeof trackAudioAnalysisInput>;

async function targetKnown({ source, trackId }: Analysis): Promise<boolean> {
    if (source === "library") {
        return Boolean(
            await prisma.track.findUnique({
                where: { id: trackId, ...TRACK_VISIBLE_WHERE },
                select: { id: true },
            }),
        );
    }
    if (source === "youtube") {
        return Boolean(
            await prisma.trackYtMusic.findUnique({
                where: { videoId: trackId },
                select: { id: true },
            }),
        );
    }
    const target = await prisma.trackMusicSource.findUnique({
        where: {
            provider_providerTrackId: {
                provider: source,
                providerTrackId: trackId,
            },
        },
        select: { verifiedMetadata: true },
    });
    return Boolean(target?.verifiedMetadata);
}

/** Persist one immutable result, resolving concurrent replays by the database input key. */
export async function importTrackAudioAnalysis(data: Analysis) {
    const {
        match,
        priority,
        probability,
        events,
        candidateLibraryTrackId,
        ...input
    } = data;
    const where = { input };
    let stored = await prisma.trackAudioAnalysis.findUnique({ where });
    if (!stored) {
        const knownLocal = (id: string) =>
            prisma.track.findFirst({
                where: { id, ...trackAudioLocalSnapshotWhere },
                select: { id: true },
            });
        const [target, reference, candidate] = await Promise.all([
            targetKnown(data),
            knownLocal(input.referenceTrackId),
            candidateLibraryTrackId == null
                ? true
                : knownLocal(candidateLibraryTrackId),
        ]);
        if (!target || !reference || !candidate)
            return { error: "track_not_found" } as const;
        await prisma.trackAudioAnalysis.createMany({
            data,
            skipDuplicates: true,
        });
        stored = await prisma.trackAudioAnalysis.findUniqueOrThrow({ where });
    }
    if (
        (stored.candidateLibraryTrackId ?? null) !==
            (candidateLibraryTrackId ?? null) ||
        stored.match !== match ||
        stored.priority !== priority ||
        stored.probability !== probability ||
        !isDeepStrictEqual(stored.events, events)
    )
        return { error: "analysis_conflict" } as const;
    return { id: stored.id } as const;
}
