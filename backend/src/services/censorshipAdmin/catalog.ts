import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import type {
    AdminCensorshipCatalog,
    PreviewSide,
    VerifiedPreview,
} from "./contracts";
import { coverageDto, eventDto, referenceDto, runDto, targetDto } from "./dto";
import { CensorshipAdminError } from "./errors";
import { listTracks } from "./list";
import {
    findLocalTrack,
    runsForTracks,
    ownedRun,
    type CatalogTx,
} from "./model";
import { verifyResultInputs } from "./revisions";
import { effectiveReviews, writeReview } from "./reviews";

const referencePreviewLocator = z.object({ durationMs: z.int().positive() });

async function detail(
    db: CatalogTx,
    musicPath: string,
    trackId: string,
    runId?: string,
) {
    const track = await findLocalTrack(db, trackId);
    if (!track || track.id !== trackId) return null;
    const target = track.censorshipTarget;
    const runs = await runsForTracks(db, [track], runId);
    const latest = ownedRun(runs, trackId, target?.latestRunId);
    const result = ownedRun(runs, trackId, runId ?? target?.resultRunId);
    if (runId && !result) return null;
    const [events, references] = result
        ? await Promise.all([
              db.censorshipEvent
                  .findMany({
                      where: { runId: result.id },
                      orderBy: [{ startMs: "asc" }, { id: "asc" }],
                  })
                  .then((rows) =>
                      rows.filter((event) => event.runId === result.id),
                  ),
              db.censorshipReference
                  .findMany({
                      where: { runId: result.id },
                      orderBy: { id: "asc" },
                  })
                  .then((rows) =>
                      rows.filter((ref) => ref.runId === result.id),
                  ),
          ])
        : [[], []];
    const checked =
        result &&
        (await verifyResultInputs(db, musicPath, track, result, references));
    const staleReasons = checked?.staleReasons ?? [];
    if (result && target?.resultRunId !== result.id)
        staleReasons.push("HISTORICAL_RUN");
    const reviews = await effectiveReviews(
        db,
        result,
        new Set(events.map((event) => event.stableKey)),
    );
    return {
        target: targetDto(track),
        latestRun: runDto(latest),
        resultRun: runDto(result),
        stale: staleReasons.length !== 0,
        staleReasons,
        reviewRevision: target?.reviewRevision ?? 0,
        trackVerdict: reviews.verdict,
        events: events.map((event) =>
            eventDto(event, reviews.events.get(event.stableKey) ?? null),
        ),
        references: references.map(referenceDto),
    };
}

function paddedWindow(
    start: number | null,
    end: number | null,
    duration?: number,
) {
    if (
        start === null ||
        end === null ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end <= start ||
        (duration !== undefined && end > duration)
    ) {
        throw new CensorshipAdminError("STALE_INPUT");
    }
    const paddedStart = Math.max(0, start - 3000);
    const paddedEnd = Math.min(duration ?? Infinity, end + 3000);
    const startMs =
        paddedEnd - paddedStart <= 30_000
            ? paddedStart
            : Math.max(
                  paddedStart,
                  Math.min(
                      paddedEnd - 30_000,
                      Math.floor((start + end) / 2) - 15_000,
                  ),
              );
    return { startMs, endMs: Math.min(paddedEnd, startMs + 30_000) };
}

async function authorizePreview(
    db: CatalogTx,
    musicPath: string,
    runId: string,
    eventId: string,
    side: PreviewSide,
): Promise<VerifiedPreview> {
    const run = await db.censorshipRun.findFirst({
        where: { id: runId, connectorSource: "library" },
    });
    if (!run || run.id !== runId || run.connectorSource !== "library")
        throw new CensorshipAdminError("NOT_FOUND");
    const [track, event] = await Promise.all([
        findLocalTrack(db, run.trackId),
        db.censorshipEvent.findUnique({
            where: { runId_id: { runId, id: eventId } },
        }),
    ]);
    if (
        track?.id !== run.trackId ||
        event?.runId !== runId ||
        event.id !== eventId
    )
        throw new CensorshipAdminError("NOT_FOUND");
    if (
        track.censorshipTarget?.resultRunId !== runId ||
        run.state !== "COMPLETED" ||
        !run.audioRevision ||
        !run.referenceSetHash
    )
        throw new CensorshipAdminError("STALE_INPUT");
    const references = (
        await db.censorshipReference.findMany({ where: { runId } })
    ).filter((ref) => ref.runId === runId);
    const verified = await verifyResultInputs(
        db,
        musicPath,
        track,
        run,
        references,
    );
    if (!verified.subject || verified.staleReasons.length)
        throw new CensorshipAdminError("STALE_INPUT");
    const source =
        side === "target"
            ? verified.subject
            : event.referenceId
              ? verified.references.get(event.referenceId)
              : null;
    if (!source) throw new CensorshipAdminError("STALE_INPUT");
    let window: ReturnType<typeof paddedWindow>;
    if (side === "target") {
        const duration =
            coverageDto(run.coverage)?.audioDurationMs ?? track.duration * 1000;
        window = paddedWindow(
            event.startMs,
            event.endMs,
            duration > 0 ? duration : undefined,
        );
    } else {
        const reference = references.find(({ id }) => id === event.referenceId);
        const locator = referencePreviewLocator.safeParse(reference?.locator);
        if (!locator.success) throw new CensorshipAdminError("STALE_INPUT");
        window = paddedWindow(
            event.referenceStartMs,
            event.referenceEndMs,
            locator.data.durationMs,
        );
    }
    return {
        runId,
        eventId,
        side,
        source,
        targetSource: verified.subject,
        targetAudioRevision: run.audioRevision,
        referenceSetHash: run.referenceSetHash,
        ...window,
    };
}

/** Create the SQL-backed admin catalog. Planner ownership stays with censorshipRuns. */
export function createAdminCensorshipCatalog({
    db,
    musicPath,
}: {
    db: PrismaClient;
    musicPath: string;
}): AdminCensorshipCatalog {
    return {
        list: (input) => listTracks(db, musicPath, input),
        detail: (trackId, runId) =>
            db.$transaction((tx) => detail(tx, musicPath, trackId, runId), {
                isolationLevel: "RepeatableRead",
            }),
        review: (input) => writeReview(db, musicPath, input),
        authorizePreview: (runId, eventId, side) =>
            db.$transaction(
                (tx) => authorizePreview(tx, musicPath, runId, eventId, side),
                { isolationLevel: "RepeatableRead" },
            ),
    };
}
