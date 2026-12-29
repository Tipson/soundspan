import type { CensorshipRun, PrismaClient } from "@prisma/client";
import type { AdminCensorshipCatalog, TrackDetail } from "./contracts";
import { CensorshipAdminError } from "./errors";
import { findLocalTrack, type CatalogTx } from "./model";
import { verifyResultInputs } from "./revisions";
import { eventLabel, trackLabel } from "./schemas";

type ReviewWrite = Parameters<AdminCensorshipCatalog["review"]>[0];
type EventLabel = NonNullable<TrackDetail["events"][number]["reviewLabel"]>;

/** Effective review labels are scoped to one track, its audio revision, and exact reference set. */
export async function effectiveReviews(
    db: CatalogTx,
    run: CensorshipRun | null,
    eventStableKeys: ReadonlySet<string>,
) {
    let verdict: TrackDetail["trackVerdict"] = null;
    const events = new Map<string, EventLabel>();
    if (
        run?.audioRevision &&
        run.referenceSetHash &&
        run.state === "COMPLETED"
    ) {
        const binding = {
            trackId: run.trackId,
            audioRevision: run.audioRevision,
            referenceSetHash: run.referenceSetHash,
        };
        const [latestTrack, eventRows] = await Promise.all([
            db.censorshipReview.findFirst({
                where: { ...binding, scope: "TRACK", eventId: null },
                orderBy: { reviewRevision: "desc" },
                select: { label: true },
            }),
            eventStableKeys.size
                ? db.censorshipReview.findMany({
                      where: {
                          ...binding,
                          scope: "EVENT",
                          event: { stableKey: { in: [...eventStableKeys] } },
                      },
                      orderBy: { reviewRevision: "desc" },
                      select: {
                          label: true,
                          event: { select: { stableKey: true } },
                      },
                      distinct: ["eventId"],
                  })
                : [],
        ]);
        const parsed = trackLabel.safeParse(latestTrack?.label);
        if (parsed.success) verdict = parsed.data;
        for (const row of eventRows) {
            const key = row.event?.stableKey;
            const label = eventLabel.safeParse(row.label);
            if (key && !events.has(key) && label.success)
                events.set(key, label.data);
        }
    }
    return { verdict, events };
}

async function writeOnce(db: CatalogTx, musicPath: string, input: ReviewWrite) {
    const previous = await db.censorshipReview.findUnique({
        where: {
            actorUserId_requestKey: {
                actorUserId: input.actorUserId,
                requestKey: input.requestKey,
            },
        },
        select: {
            id: true,
            trackId: true,
            runId: true,
            scope: true,
            eventId: true,
            label: true,
            note: true,
            reviewRevision: true,
        },
    });
    const eventId = input.scope === "EVENT" ? input.eventId : null;
    const note = input.note ?? null;
    const track = await findLocalTrack(db, input.trackId);
    if (!track || track.id !== input.trackId)
        throw new CensorshipAdminError("NOT_FOUND");
    if (previous) {
        if (
            previous.trackId !== input.trackId ||
            previous.runId !== input.runId ||
            previous.scope !== input.scope ||
            previous.eventId !== eventId ||
            previous.label !== input.label ||
            previous.note !== note ||
            previous.reviewRevision !== input.expectedReviewRevision + 1
        ) {
            throw new CensorshipAdminError("IDEMPOTENCY_CONFLICT");
        }
        return {
            reviewId: previous.id,
            reviewRevision: previous.reviewRevision,
        };
    }

    const run = await db.censorshipRun.findFirst({
        where: {
            id: input.runId,
            trackId: input.trackId,
            connectorSource: "library",
        },
    });
    if (
        run?.trackId !== track.id ||
        run.id !== input.runId ||
        run.connectorSource !== "library"
    )
        throw new CensorshipAdminError("NOT_FOUND");
    if (eventId !== null) {
        const event = await db.censorshipEvent.findUnique({
            where: { runId_id: { runId: run.id, id: eventId } },
            select: { id: true, runId: true },
        });
        if (event?.runId !== run.id || event.id !== eventId)
            throw new CensorshipAdminError("NOT_FOUND");
    }
    const target = track.censorshipTarget;
    if (
        target?.resultRunId !== run.id ||
        target.reviewRevision !== input.expectedReviewRevision ||
        run.state !== "COMPLETED"
    )
        throw new CensorshipAdminError("STALE_REVIEW");
    const refs = await db.censorshipReference.findMany({
        where: { runId: run.id },
    });
    const verified = await verifyResultInputs(
        db,
        musicPath,
        track,
        run,
        refs.filter((ref) => ref.runId === run.id),
    );
    if (
        !verified.subject ||
        !run.audioRevision ||
        !run.referenceSetHash ||
        verified.staleReasons.length
    )
        throw new CensorshipAdminError("STALE_INPUT");

    // The target CAS serializes competing writers; the insert and increment commit together.
    const changed = await db.censorshipTarget.updateMany({
        where: {
            trackId: track.id,
            resultRunId: run.id,
            reviewRevision: input.expectedReviewRevision,
            track: {
                removedAt: null,
                origin: "LOCAL",
                filePath: track.filePath,
                fileModified: track.fileModified,
                fileSize: track.fileSize,
            },
        },
        data: { reviewRevision: { increment: 1 } },
    });
    if (changed.count !== 1) throw new CensorshipAdminError("STALE_REVIEW");
    const created = await db.censorshipReview.create({
        data: {
            trackId: track.id,
            runId: run.id,
            eventId,
            actorUserId: input.actorUserId,
            audioRevision: run.audioRevision,
            referenceSetHash: run.referenceSetHash,
            scope: input.scope,
            label: input.label,
            note,
            requestKey: input.requestKey,
            reviewRevision: input.expectedReviewRevision + 1,
        },
        select: { id: true, reviewRevision: true },
    });
    return { reviewId: created.id, reviewRevision: created.reviewRevision };
}

/** Replay first, then append under an atomic result/review revision fence. */
export async function writeReview(
    db: PrismaClient,
    musicPath: string,
    input: ReviewWrite,
) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await db.$transaction(
                (tx) => writeOnce(tx, musicPath, input),
                { isolationLevel: "Serializable" },
            );
        } catch (error) {
            const code =
                error !== null && typeof error === "object" && "code" in error
                    ? error.code
                    : null;
            if (code !== "P2034" && code !== "P2002") throw error;
            // Re-read the idempotency key and target after a concurrent commit.
            if (attempt === 3) throw new CensorshipAdminError("STALE_REVIEW");
        }
    }
}
