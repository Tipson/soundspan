import type {
    CensorshipEvent,
    CensorshipReference,
    CensorshipRun,
    Prisma,
} from "@prisma/client";
import type { ListInput, TrackListItem } from "./contracts";
import {
    decodeListCursor,
    encodeListCursor,
    type ListPosition,
} from "./cursor";
import { calibratedProbability, coverageDto, targetDto } from "./dto";
import {
    ownedRun,
    runsForTracks,
    trackSelect,
    visibleLocalTrack,
    type CatalogTx,
    type LocalTrack,
} from "./model";
import { verifyResultInputs } from "./revisions";
import { effectiveReviews } from "./reviews";

const batchSize = 100;
type Metric = "priority" | "pCensored";
type Candidate = { track: LocalTrack; value: number | null };

function search(q: string | undefined): Prisma.TrackWhereInput {
    if (!q) return visibleLocalTrack;
    // Escaping LIKE metacharacters keeps this a literal substring search.
    const contains = {
        contains: q.replace(/[\\%_]/g, "\\$&"),
        mode: "insensitive",
    } as const;
    return {
        ...visibleLocalTrack,
        OR: [
            { title: contains },
            { displayTitle: contains },
            { album: { title: contains } },
            { album: { artist: { name: contains } } },
        ],
    };
}

function valueFor(result: CensorshipRun | null, metric: Metric): number | null {
    if (!result) return null;
    return metric === "priority"
        ? result.priority
        : calibratedProbability(result).pCensored;
}

async function* metricBatches(
    db: CatalogTx,
    input: ListInput,
    start: ListPosition | undefined,
    metric: Metric,
): AsyncGenerator<Candidate[]> {
    if (start?.value === null) return;
    const where = search(input.q);
    let after = start;
    let afterRunId: string | undefined;
    for (;;) {
        const tail: Prisma.CensorshipRunWhereInput[] = [];
        if (after?.value != null) {
            tail.push(
                { [metric]: { lt: after.value } },
                { [metric]: after.value, trackId: { gt: after.trackId } },
            );
            if (afterRunId)
                tail.push({
                    [metric]: after.value,
                    trackId: after.trackId,
                    id: { gt: afterRunId },
                });
        }
        const minimum =
            metric === "priority" ? input.minPriority : input.minProbability;
        const rows = await db.censorshipRun.findMany({
            where: {
                connectorSource: "library",
                state: "COMPLETED",
                [metric]: { not: null, gte: minimum },
                calibrationId:
                    metric === "pCensored" ? { not: null } : undefined,
                machineDecision: input.decision,
                events: input.kind
                    ? { some: { kind: input.kind, isControl: false } }
                    : undefined,
                target: { track: where },
                OR: tail.length ? tail : undefined,
            },
            select: {
                id: true,
                trackId: true,
                priority: true,
                pCensored: true,
                target: { select: { track: { select: trackSelect } } },
            },
            orderBy: [{ [metric]: "desc" }, { trackId: "asc" }, { id: "asc" }],
            take: batchSize,
        });
        const last = rows.at(-1);
        if (!last) return;
        after = { value: last[metric], trackId: last.trackId };
        afterRunId = last.id;
        // Historical rows cannot rank a track; only the pointed current result can.
        yield rows.flatMap((run) => {
            const track = run.target.track;
            return track.id === run.trackId &&
                track.censorshipTarget?.resultRunId === run.id
                ? [{ track, value: run[metric] }]
                : [];
        });
        if (rows.length < batchSize) return;
    }
}

async function* updatedBatches(
    db: CatalogTx,
    input: ListInput,
    start: ListPosition | undefined,
): AsyncGenerator<Candidate[]> {
    // Track update time is the fallback until a target exists. Merge the two
    // disjoint streams with the same (timestamp DESC, trackId ASC) comparison.
    const trackFilter = search(input.q);
    const targetRows = async function* () {
        let after = start;
        for (;;) {
            const time = after?.value == null ? null : new Date(after.value);
            const targets = await db.censorshipTarget.findMany({
                where: {
                    track: trackFilter,
                    OR:
                        time && after
                            ? [
                                  { updatedAt: { lt: time } },
                                  {
                                      updatedAt: time,
                                      trackId: { gt: after.trackId },
                                  },
                              ]
                            : undefined,
                },
                select: {
                    trackId: true,
                    updatedAt: true,
                    track: { select: trackSelect },
                },
                orderBy: [{ updatedAt: "desc" }, { trackId: "asc" }],
                take: batchSize,
            });
            const last = targets.at(-1);
            if (!last) return;
            for (const target of targets)
                yield {
                    track: target.track,
                    value: target.updatedAt.getTime(),
                };
            if (targets.length < batchSize) return;
            after = { trackId: last.trackId, value: last.updatedAt.getTime() };
        }
    };
    const catalogRows = async function* () {
        let after = start;
        for (;;) {
            const time = after?.value == null ? null : new Date(after.value);
            const tracks = await db.track.findMany({
                where: {
                    AND: [
                        trackFilter,
                        { censorshipTarget: null },
                        ...(time && after
                            ? [
                                  {
                                      OR: [
                                          { updatedAt: { lt: time } },
                                          {
                                              updatedAt: time,
                                              id: { gt: after.trackId },
                                          },
                                      ],
                                  },
                              ]
                            : []),
                    ],
                },
                select: trackSelect,
                orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
                take: batchSize,
            });
            const last = tracks.at(-1);
            if (!last) return;
            for (const track of tracks)
                yield { track, value: track.updatedAt.getTime() };
            if (tracks.length < batchSize) return;
            after = { trackId: last.id, value: last.updatedAt.getTime() };
        }
    };
    const streams = [targetRows(), catalogRows()] as const;
    let [a, b] = await Promise.all(streams.map((stream) => stream.next()));
    let page: Candidate[] = [];
    while (!a.done || !b.done) {
        if (
            !a.done &&
            (b.done ||
                a.value.value > b.value.value ||
                (a.value.value === b.value.value &&
                    a.value.track.id < b.value.track.id))
        ) {
            page.push(a.value);
            a = await streams[0].next();
        } else if (!b.done) {
            page.push(b.value);
            b = await streams[1].next();
        }
        if (page.length === batchSize) {
            yield page;
            page = [];
        }
    }
    if (page.length) yield page;
}

async function* nullBatches(
    db: CatalogTx,
    input: ListInput,
    start: ListPosition | undefined,
    metric: Metric,
): AsyncGenerator<Candidate[]> {
    if (
        (metric === "priority" && input.minPriority !== undefined) ||
        (metric === "pCensored" && input.minProbability !== undefined)
    )
        return;
    let after = start?.value === null ? start.trackId : undefined;
    for (;;) {
        const tracks = await db.track.findMany({
            where: {
                ...search(input.q),
                id: after ? { gt: after } : undefined,
            },
            select: trackSelect,
            orderBy: { id: "asc" },
            take: batchSize,
        });
        if (!tracks.length) return;
        yield tracks.map((track) => ({ track, value: null }));
        if (tracks.length < batchSize) return;
        after = tracks.at(-1)!.id;
    }
}

function byRun<T extends { runId: string }>(
    rows: readonly T[],
): Map<string, T[]> {
    const groups = new Map<string, T[]>();
    for (const row of rows) {
        const group = groups.get(row.runId);
        if (group) group.push(row);
        else groups.set(row.runId, [row]);
    }
    return groups;
}

type Context = {
    position: ListPosition;
    track: LocalTrack;
    latest: CensorshipRun | null;
    result: CensorshipRun | null;
    events: CensorshipEvent[];
    references: CensorshipReference[];
};

async function loadContexts(
    db: CatalogTx,
    input: ListInput,
    candidates: Candidate[],
    metric?: Metric,
): Promise<Context[]> {
    if (!candidates.length) return [];
    const runs = await runsForTracks(
        db,
        candidates.map(({ track }) => track),
    );
    const eligible = candidates.flatMap(({ track, value }) => {
        const latest = ownedRun(
            runs,
            track.id,
            track.censorshipTarget?.latestRunId,
        );
        const result = ownedRun(
            runs,
            track.id,
            track.censorshipTarget?.resultRunId,
        );
        const { pCensored } = calibratedProbability(result);
        if (
            (metric && valueFor(result, metric) !== value) ||
            (input.jobState && latest?.state !== input.jobState) ||
            (input.decision && result?.machineDecision !== input.decision) ||
            (input.minPriority !== undefined &&
                (result?.priority == null ||
                    result.priority < input.minPriority)) ||
            (input.minProbability !== undefined &&
                (pCensored === null || pCensored < input.minProbability))
        )
            return [];
        return [
            { position: { value, trackId: track.id }, track, latest, result },
        ];
    });
    const resultIds = eligible.flatMap(({ result }) => result?.id ?? []);
    const [events, references] = resultIds.length
        ? await Promise.all([
              db.censorshipEvent
                  .findMany({
                      where: { runId: { in: resultIds } },
                      orderBy: [{ startMs: "asc" }, { id: "asc" }],
                  })
                  .then(byRun),
              db.censorshipReference
                  .findMany({
                      where: {
                          runId: { in: resultIds },
                          kind: { in: ["AUDIO_LIBRARY", "AUDIO_DRAFT"] },
                      },
                  })
                  .then(byRun),
          ])
        : [
              new Map<string, CensorshipEvent[]>(),
              new Map<string, CensorshipReference[]>(),
          ];
    return eligible.flatMap((entry) => {
        const ownEvents = entry.result
            ? (events.get(entry.result.id) ?? [])
            : [];
        if (
            input.kind &&
            !ownEvents.some(
                (event) => !event.isControl && event.kind === input.kind,
            )
        )
            return [];
        return [
            {
                ...entry,
                events: ownEvents,
                references: entry.result
                    ? (references.get(entry.result.id) ?? [])
                    : [],
            },
        ];
    });
}

async function toListItem(
    db: CatalogTx,
    musicPath: string,
    input: ListInput,
    { track, latest, result, events, references }: Context,
): Promise<TrackListItem | null> {
    const reviews = await effectiveReviews(
        db,
        result,
        new Set(events.map((event) => event.stableKey)),
    );
    const reviewState =
        reviews.verdict || reviews.events.size ? "REVIEWED" : "UNREVIEWED";
    if (input.reviewState && input.reviewState !== reviewState) return null;
    const { trackId, title, artist, album } = targetDto(track);
    const checked =
        result &&
        (await verifyResultInputs(db, musicPath, track, result, references));
    const coverage = coverageDto(result?.coverage);
    return {
        trackId,
        title,
        artist,
        album,
        jobState: latest?.state ?? null,
        machineDecision: result?.machineDecision ?? null,
        priority: result?.priority ?? null,
        ...calibratedProbability(result),
        checkedWindows: coverage?.checkedWindows ?? null,
        candidateWindows: coverage?.candidateWindows ?? null,
        firstEventMs: events.find((event) => !event.isControl)?.startMs ?? null,
        reviewState,
        trackVerdict: reviews.verdict,
        stale: !!checked?.staleReasons.length,
    };
}

/** Use cursor predicates over the chosen sort value and ID; unknown scores form a separate suffix. */
export async function listTracks(
    db: CatalogTx,
    musicPath: string,
    input: ListInput,
) {
    const start = decodeListCursor(input);
    const metric =
        input.sort === "priority_desc"
            ? "priority"
            : input.sort === "probability_desc"
              ? "pCensored"
              : undefined;
    const streams = metric
        ? [
              metricBatches(db, input, start, metric),
              nullBatches(db, input, start, metric),
          ]
        : [updatedBatches(db, input, start)];
    const results: { item: TrackListItem; position: ListPosition }[] = [];
    const seen = new Set<string>();
    outer: for (const stream of streams) {
        for await (const batch of stream) {
            const contexts = await loadContexts(db, input, batch, metric);
            for (const context of contexts) {
                if (seen.has(context.track.id)) continue;
                const item = await toListItem(db, musicPath, input, context);
                if (!item) continue;
                seen.add(context.track.id);
                results.push({ item, position: context.position });
                if (results.length > input.limit) break outer;
            }
        }
    }
    const last = results[input.limit - 1];
    return {
        items: results.slice(0, input.limit).map(({ item }) => item),
        nextCursor:
            last && results.length > input.limit
                ? encodeListCursor(input, last.position)
                : null,
    };
}
