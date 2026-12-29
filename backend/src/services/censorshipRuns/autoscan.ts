import { randomUUID } from "node:crypto";
import type { CensorshipAutoscanState, Prisma } from "@prisma/client";
import {
    activeRunStates,
    activeRunWhere,
    activeScanWhere,
    defaultSnapshot,
    digest,
    eligibleTrackSelect,
    eligibleTrackWhere,
    enqueueRun,
    inputRevision,
    MAX_DISCOVERY_ACTIVE_RUNS,
    MAX_DISCOVERY_PAGE_SIZE,
    serializable,
} from "./store";
import { censorshipSourceSnapshotSchema } from "./types";

const STATE_ID = "library";
const INCREMENTAL_INTERVAL_MS = 5 * 60_000;
const OVERLAP_MS = 60_000;

/** Rows examined by each pass and run memberships persisted by this tick. */
export type CensorshipAutoscanTick = {
    incrementalExamined: number;
    nightlyExamined: number;
    associated: number;
};

const trackSelect = {
    ...eligibleTrackSelect,
    updatedAt: true,
    censorshipTarget: { select: { latestRunId: true } },
} satisfies Prisma.TrackSelect;

type AutoscanTrack = Prisma.TrackGetPayload<{ select: typeof trackSelect }>;
type Checkpoint = Omit<CensorshipAutoscanState, "id">;

function utcDay(now: Date): Date {
    const day = new Date(now);
    day.setUTCHours(0, 0, 0, 0);
    return day;
}

async function incrementalPage(
    tx: Prisma.TransactionClient,
    state: Checkpoint,
    now: Date,
    limit: number,
): Promise<AutoscanTrack[]> {
    // Keep an inclusive time boundary fixed during paging; replay a small slice in the next window
    // to catch writers whose transaction committed after the previous window looked at their row.
    const upper = state.incrementalUpper ?? now;
    const lower = new Date(
        (state.incrementalThrough ?? upper).getTime() - OVERLAP_MS,
    );
    const { incrementalAt: at, incrementalTrackId: id } = state;
    const candidates = await tx.track.findMany({
        where: {
            ...eligibleTrackWhere,
            updatedAt: { gte: lower, lte: upper },
            ...(at !== null && id !== null
                ? {
                      OR: [
                          { updatedAt: { gt: at } },
                          { updatedAt: at, id: { gt: id } },
                      ],
                  }
                : {}),
        },
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        take: limit + 1,
        select: trackSelect,
    });
    const page = candidates.slice(0, limit);
    const tail = page.at(-1);
    if (tail && candidates.length > limit) {
        state.incrementalUpper = upper;
        state.incrementalAt = tail.updatedAt;
        state.incrementalTrackId = tail.id;
    } else {
        state.incrementalThrough = upper;
        state.incrementalUpper = null;
        state.incrementalAt = null;
        state.incrementalTrackId = null;
    }
    return page;
}

async function nightlyPage(
    tx: Prisma.TransactionClient,
    state: Checkpoint,
    day: Date,
    limit: number,
): Promise<AutoscanTrack[]> {
    if (state.nightlyUpperId === null) {
        const upper = await tx.track.findFirst({
            where: eligibleTrackWhere,
            orderBy: { id: "desc" },
            select: { id: true },
        });
        state.nightlyStartedOn = day;
        state.nightlyUpperId = upper?.id ?? null;
    }
    if (state.nightlyUpperId === null) return [];

    const candidates = await tx.track.findMany({
        where: {
            ...eligibleTrackWhere,
            id: {
                lte: state.nightlyUpperId,
                ...(state.nightlyTrackId === null
                    ? {}
                    : { gt: state.nightlyTrackId }),
            },
        },
        orderBy: { id: "asc" },
        take: limit + 1,
        select: trackSelect,
    });
    const page = candidates.slice(0, limit);
    const tail = page.at(-1);
    if (tail && candidates.length > limit) {
        state.nightlyTrackId = tail.id;
    } else {
        state.nightlyTrackId = null;
        state.nightlyUpperId = null;
    }
    return page;
}

async function associateAutoscanTracks(
    tx: Prisma.TransactionClient,
    tracks: AutoscanTrack[],
    now: Date,
): Promise<number> {
    const runIds = tracks.flatMap(
        (track) => track.censorshipTarget?.latestRunId ?? [],
    );
    const latestRuns = runIds.length
        ? await tx.censorshipRun.findMany({
              where: { id: { in: runIds } },
              select: {
                  id: true,
                  inputRevision: true,
                  sourceSnapshot: true,
                  state: true,
                  pipelineVersion: true,
                  rulesVersion: true,
                  dictionaryVersion: true,
                  scanItems: {
                      where: { scan: { automatic: true, ...activeScanWhere } },
                      take: 1,
                      select: { scanId: true },
                  },
              },
          })
        : [];
    const latestById = new Map(latestRuns.map((run) => [run.id, run]));
    const members: { trackId: string; runId: string }[] = [];
    for (const track of tracks) {
        const snapshot = defaultSnapshot(track);
        const revision = inputRevision(snapshot);
        const latest = latestById.get(
            track.censorshipTarget?.latestRunId ?? "",
        );
        if (latest) {
            const previous = censorshipSourceSnapshotSchema.safeParse(
                latest.sourceSnapshot,
            );
            // A manual comparison adds an exact reference but does not make the subject a new
            // input. Preserve that comparison unless subject inputs or algorithm versions changed.
            const previousRevision =
                previous.success && previous.data.reference
                    ? inputRevision(
                          {
                              ...previous.data,
                              reference: null,
                              expectedAudioRevision:
                                  previous.data.subject.audioRevision,
                          },
                          latest,
                      )
                    : latest.inputRevision;
            if (previousRevision === revision) {
                if (
                    !latest.scanItems.length &&
                    activeRunStates.some((state) => state === latest.state) &&
                    latest.inputRevision === revision
                ) {
                    // A second consumer survives cancellation of the manual batch. Exact compares
                    // are never attached to an automatic scan or silently re-created.
                    members.push({ trackId: track.id, runId: latest.id });
                }
                continue;
            }
        }
        members.push({
            trackId: track.id,
            runId: await enqueueRun(tx, snapshot, "IF_CHANGED", null, now),
        });
    }
    if (!members.length) return 0;
    const scan = await tx.censorshipScan.create({
        data: {
            automatic: true,
            requestKey: `autoscan:${randomUUID()}`,
            requestHash: digest(members),
            scope: "IDS",
            mode: "IF_CHANGED",
            discoveryComplete: true,
            createdAt: now,
        },
        select: { id: true },
    });
    await tx.censorshipScanItem.createMany({
        data: members.map((member) => ({ scanId: scan.id, ...member })),
    });
    return members.length;
}

/** Plan one bounded autoscan tick; the caller checks both feature flags and separately dispatches SQL work. */
export function planCensorshipAutoscanTick(
    now = new Date(),
): Promise<CensorshipAutoscanTick> {
    return serializable(async (tx) => {
        const result = {
            incrementalExamined: 0,
            nightlyExamined: 0,
            associated: 0,
        };
        const { id, ...state } = await tx.censorshipAutoscanState.upsert({
            where: { id: STATE_ID },
            create: { id: STATE_ID },
            update: {},
        });
        const day = utcDay(now);
        const incrementalDue =
            state.incrementalUpper !== null ||
            state.incrementalThrough === null ||
            now.getTime() >=
                state.incrementalThrough.getTime() + INCREMENTAL_INTERVAL_MS;
        const nightlyDue =
            state.nightlyUpperId !== null ||
            state.nightlyStartedOn === null ||
            day > state.nightlyStartedOn;
        if (!incrementalDue && !nightlyDue) return result;

        const active = await tx.censorshipRun.count({ where: activeRunWhere });
        const limit = Math.min(
            MAX_DISCOVERY_PAGE_SIZE,
            MAX_DISCOVERY_ACTIVE_RUNS - active,
        );
        if (limit <= 0) return result;

        // Take the checkpoint write lock before reading pages, without advancing it yet. A
        // competing Serializable transaction retries through Prisma's P2034 conflict handling.
        await tx.censorshipAutoscanState.update({
            where: { id },
            data: { incrementalThrough: state.incrementalThrough },
            select: { id: true },
        });
        // Reserve room for the ID pass when both strategies are due; every row can create at most one run.
        const incremental = incrementalDue
            ? await incrementalPage(
                  tx,
                  state,
                  now,
                  nightlyDue ? Math.ceil(limit / 2) : limit,
              )
            : [];
        const nightlyLimit = limit - incremental.length;
        const nightly =
            nightlyDue && nightlyLimit > 0
                ? await nightlyPage(tx, state, day, nightlyLimit)
                : [];
        const unique = new Map(
            [...incremental, ...nightly].map((track) => [track.id, track]),
        );
        result.incrementalExamined = incremental.length;
        result.nightlyExamined = nightly.length;
        result.associated = await associateAutoscanTracks(
            tx,
            [...unique.values()],
            now,
        );
        // Cursor and memberships commit together, including when several workers race for the same page.
        await tx.censorshipAutoscanState.update({ where: { id }, data: state });
        return result;
    });
}
