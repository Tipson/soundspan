import type { CensorshipAutoscanState, Prisma } from "@prisma/client";
import { prisma } from "../../../utils/db";
import { planCensorshipAutoscanTick } from "../autoscan";
import {
    defaultSnapshot,
    eligibleTrackWhere,
    inputRevision,
    pipelineVersions,
    type EligibleTrack,
} from "../store";
import type { CensorshipSourceSnapshot } from "../types";

jest.mock("../../../utils/db", () => ({ prisma: { $transaction: jest.fn() } }));

const start = new Date("2026-05-01T04:00:00Z");
const day = new Date("2026-05-01T00:00:00Z");
const at = (seconds: number) => new Date(start.getTime() + seconds * 1000);
const idle = { incrementalExamined: 0, nightlyExamined: 0, associated: 0 };
const activeStates = ["QUEUED", "RETRY_WAIT", "RUNNING"];

function track(id: string, updatedAt = at(-20)) {
    return {
        id,
        title: `Fixture ${id}`,
        displayTitle: null,
        duration: 60,
        audioHash: null,
        audioHashedAt: null,
        fileModified: at(-600),
        fileSize: 41,
        filePath: `${id}.mp3`,
        isrc: null,
        recordingMbid: null,
        album: { title: "Album", artist: { name: "Artist" } },
        updatedAt,
    } satisfies EligibleTrack & { updatedAt: Date };
}

type RunInsert = Prisma.CensorshipRunUncheckedCreateInput;
type RunRow = RunInsert & {
    id: string;
    state: NonNullable<RunInsert["state"]>;
};
type Member = Prisma.CensorshipScanItemCreateManyInput;
type ScanInsert = Prisma.CensorshipScanUncheckedCreateInput;

// Only the Prisma boundary is replaced. Queries get scripted catalog pages; persisted
// checkpoints, runs and memberships flow into the next real transaction callback.
function database(checkpoint: Partial<CensorshipAutoscanState> = {}) {
    let state: CensorshipAutoscanState = {
        id: "library",
        incrementalThrough: null,
        incrementalUpper: null,
        incrementalAt: null,
        incrementalTrackId: null,
        nightlyStartedOn: null,
        nightlyUpperId: null,
        nightlyTrackId: null,
        ...checkpoint,
    };
    const targets = new Map<
        string,
        { generation: number; latestRunId: string }
    >();
    const runs = new Map<string, RunRow>();
    const automatic = new Set<string>();
    const tx = {
        track: { findMany: jest.fn(), findFirst: jest.fn() },
        censorshipAutoscanState: {
            upsert: jest.fn(async () => ({ ...state })),
            update: jest.fn(async ({ data }) => {
                state = { ...state, ...data };
                return { ...state };
            }),
        },
        censorshipTarget: {
            upsert: jest.fn(
                async ({ where: { trackId } }) =>
                    targets.get(trackId) ?? {
                        generation: 0,
                        latestRunId: null,
                    },
            ),
            update: jest.fn(async ({ where: { trackId }, data }) => {
                targets.set(trackId, data);
                return data;
            }),
        },
        censorshipRun: {
            count: jest.fn(
                async () =>
                    [...runs.values()].filter((run) =>
                        activeStates.includes(run.state),
                    ).length,
            ),
            findMany: jest.fn<
                Promise<(RunRow & { scanItems: { scanId: string }[] })[]>,
                [{ where: { id: { in: string[] } } }]
            >(async ({ where }) =>
                where.id.in.flatMap((id) => {
                    const run = runs.get(id);
                    return run
                        ? [
                              {
                                  ...run,
                                  scanItems: automatic.has(id)
                                      ? [{ scanId: "automatic" }]
                                      : [],
                              },
                          ]
                        : [];
                }),
            ),
            findUnique: jest.fn(
                async ({ where: { id } }) => runs.get(id) ?? null,
            ),
            create: jest.fn(async ({ data }: { data: RunInsert }) => {
                const id = `run-${data.trackId}-${data.generation}`;
                runs.set(id, { ...data, id, state: "QUEUED" });
                return { id };
            }),
            updateMany: jest.fn(async ({ where, data }) => {
                const run = runs.get(where.id);
                if (!run || !where.state.in.includes(run.state))
                    return { count: 0 };
                runs.set(run.id, { ...run, ...data });
                return { count: 1 };
            }),
        },
        censorshipScan: {
            create: jest.fn(async ({ data }: { data: ScanInsert }) => ({
                id: data.requestKey,
            })),
        },
        censorshipScanItem: {
            createMany: jest.fn(async ({ data }: { data: Member[] }) => {
                for (const { runId } of data) if (runId) automatic.add(runId);
                return { count: data.length };
            }),
            updateMany: jest.fn(),
        },
    };
    jest.mocked(prisma.$transaction).mockImplementation((callback) =>
        callback(tx as unknown as Prisma.TransactionClient),
    );
    return {
        tx,
        runs,
        automatic,
        checkpoint: () => state,
        rows: (...tracks: ReturnType<typeof track>[]) =>
            tracks.map((row) => ({
                ...row,
                censorshipTarget: targets.get(row.id) ?? null,
            })),
        seedRun(
            snapshot: CensorshipSourceSnapshot,
            state: RunRow["state"],
            versions: Pick<
                RunRow,
                keyof typeof pipelineVersions
            > = pipelineVersions,
        ) {
            const trackId = snapshot.subject.trackId;
            const id = `existing-${trackId}`;
            targets.set(trackId, { generation: 1, latestRunId: id });
            runs.set(id, {
                id,
                trackId,
                generation: 1,
                sourceSnapshot: snapshot,
                inputRevision: inputRevision(snapshot, versions),
                state,
                ...versions,
            });
            return id;
        },
        associated: () =>
            tx.censorshipScanItem.createMany.mock.calls.flatMap(([{ data }]) =>
                data.map(({ trackId, runId }) => ({ trackId, runId })),
            ),
    };
}

it("pages tied updates against a fixed upper bound, then replays the overlap without duplicate memberships", async () => {
    const db = database({
        incrementalThrough: at(-300),
        nightlyStartedOn: day,
    });
    const { tx } = db;
    const a = track("a");
    const b = track("b");
    const late = track("late", at(-45));
    const newer = track("newer", at(1));
    tx.censorshipRun.count.mockResolvedValueOnce(499);
    tx.track.findMany.mockResolvedValueOnce(db.rows(a, b));
    await expect(planCensorshipAutoscanTick(start)).resolves.toEqual({
        incrementalExamined: 1,
        nightlyExamined: 0,
        associated: 1,
    });
    expect(tx.track.findMany).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
            where: {
                ...eligibleTrackWhere,
                updatedAt: { gte: at(-360), lte: start },
            },
            orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
            take: 2,
        }),
    );
    expect(db.checkpoint()).toMatchObject({
        incrementalThrough: at(-300),
        incrementalUpper: start,
        incrementalAt: a.updatedAt,
        incrementalTrackId: "a",
    });

    tx.track.findMany.mockResolvedValueOnce(db.rows(b));
    await expect(planCensorshipAutoscanTick(at(10))).resolves.toMatchObject({
        incrementalExamined: 1,
        associated: 1,
    });
    expect(tx.track.findMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
            where: {
                ...eligibleTrackWhere,
                updatedAt: { gte: at(-360), lte: start },
                OR: [
                    { updatedAt: { gt: a.updatedAt } },
                    { updatedAt: a.updatedAt, id: { gt: "a" } },
                ],
            },
            orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        }),
    );
    expect(db.checkpoint()).toMatchObject({
        incrementalThrough: start,
        incrementalUpper: null,
        incrementalAt: null,
        incrementalTrackId: null,
    });
    await expect(planCensorshipAutoscanTick(at(299))).resolves.toEqual(idle);
    expect(tx.censorshipRun.count).toHaveBeenCalledTimes(2);
    expect(tx.track.findMany).toHaveBeenCalledTimes(2);

    tx.track.findMany.mockResolvedValueOnce(db.rows(late, a, b, newer));
    await expect(planCensorshipAutoscanTick(at(300))).resolves.toEqual({
        incrementalExamined: 4,
        nightlyExamined: 0,
        associated: 2,
    });
    expect(tx.track.findMany).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({
            where: {
                ...eligibleTrackWhere,
                updatedAt: { gte: at(-60), lte: at(300) },
            },
        }),
    );
    expect(db.associated()).toEqual([
        { trackId: "a", runId: "run-a-1" },
        { trackId: "b", runId: "run-b-1" },
        { trackId: "late", runId: "run-late-1" },
        { trackId: "newer", runId: "run-newer-1" },
    ]);
    expect(tx.censorshipRun.create).toHaveBeenCalledTimes(4);
    expect(tx.censorshipRun.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
            where: { id: { in: ["run-a-1", "run-b-1"] } },
            select: expect.objectContaining({
                scanItems: {
                    where: {
                        scan: {
                            automatic: true,
                            state: { in: ["QUEUED", "RUNNING"] },
                        },
                    },
                    take: 1,
                    select: { scanId: true },
                },
            }),
        }),
    );
});

it("reserves nightly capacity, de-duplicates overlapping passes and pages only to the initial nightly high-water ID", async () => {
    const db = database();
    const { tx } = db;
    const rows = Array.from({ length: 102 }, (_, index) =>
        track(`old-${String(index).padStart(3, "0")}`, at(-600)),
    );
    const overlap = track("old-000");
    rows[0] = overlap;
    const upper = "old-101";
    tx.track.findFirst.mockResolvedValueOnce({ id: upper });
    tx.track.findMany
        .mockResolvedValueOnce(db.rows(overlap))
        .mockResolvedValueOnce(db.rows(...rows.slice(0, 100)));
    await expect(planCensorshipAutoscanTick(start)).resolves.toEqual({
        incrementalExamined: 1,
        nightlyExamined: 99,
        associated: 99,
    });
    expect(tx.track.findMany).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ take: 51 }),
    );
    expect(tx.track.findFirst).toHaveBeenCalledWith({
        where: eligibleTrackWhere,
        orderBy: { id: "desc" },
        select: { id: true },
    });
    expect(tx.track.findMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
            where: { ...eligibleTrackWhere, id: { lte: upper } },
            orderBy: { id: "asc" },
            take: 100,
        }),
    );
    expect(db.checkpoint()).toMatchObject({
        nightlyStartedOn: day,
        nightlyUpperId: upper,
        nightlyTrackId: "old-098",
    });

    tx.track.findMany.mockResolvedValueOnce(db.rows(...rows.slice(99)));
    await expect(planCensorshipAutoscanTick(at(1))).resolves.toEqual({
        incrementalExamined: 0,
        nightlyExamined: 3,
        associated: 3,
    });
    expect(tx.track.findFirst).toHaveBeenCalledTimes(1);
    expect(tx.track.findMany).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({
            where: { ...eligibleTrackWhere, id: { gt: "old-098", lte: upper } },
            orderBy: { id: "asc" },
            take: 101,
        }),
    );
    expect(db.checkpoint()).toMatchObject({
        nightlyStartedOn: day,
        nightlyUpperId: null,
        nightlyTrackId: null,
    });
    expect(db.associated().map(({ trackId }) => trackId)).toEqual(
        rows.map(({ id }) => id),
    );
    expect(
        tx.censorshipScan.create.mock.calls.map(([{ data }]) => data),
    ).toEqual([
        expect.objectContaining({
            automatic: true,
            discoveryComplete: true,
            scope: "IDS",
            mode: "IF_CHANGED",
            createdAt: start,
        }),
        expect.objectContaining({
            automatic: true,
            discoveryComplete: true,
            scope: "IDS",
            mode: "IF_CHANGED",
            createdAt: at(1),
        }),
    ]);
    const scanKeys = tx.censorshipScan.create.mock.calls.map(
        ([{ data }]) => data.requestKey,
    );
    expect(new Set(scanKeys).size).toBe(2);
    expect(
        tx.censorshipScanItem.createMany.mock.calls.map(([{ data }]) => [
            ...new Set(data.map(({ scanId }) => scanId)),
        ]),
    ).toEqual(scanKeys.map((key) => [key]));
    await expect(planCensorshipAutoscanTick(at(2))).resolves.toEqual(idle);
});

it("does not consume cursors at the active-run cap and completes an empty nightly window when room returns", async () => {
    const db = database();
    const { tx } = db;
    const initial = db.checkpoint();
    tx.censorshipRun.count
        .mockResolvedValueOnce(500)
        .mockResolvedValueOnce(499);
    await expect(planCensorshipAutoscanTick(start)).resolves.toEqual(idle);
    expect(db.checkpoint()).toEqual(initial);
    expect(tx.censorshipAutoscanState.update).not.toHaveBeenCalled();
    expect(tx.track.findMany).not.toHaveBeenCalled();
    expect(tx.track.findFirst).not.toHaveBeenCalled();
    expect(tx.censorshipRun.count).toHaveBeenCalledWith({
        where: { state: { in: activeStates } },
    });

    tx.track.findMany.mockResolvedValueOnce([]);
    tx.track.findFirst.mockResolvedValueOnce(null);
    await expect(planCensorshipAutoscanTick(start)).resolves.toEqual(idle);
    expect(tx.track.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 2 }),
    );
    expect(
        tx.censorshipAutoscanState.update.mock.invocationCallOrder[0],
    ).toBeLessThan(tx.track.findMany.mock.invocationCallOrder[0]);
    expect(db.checkpoint()).toMatchObject({
        incrementalThrough: start,
        nightlyStartedOn: day,
        nightlyUpperId: null,
    });
    expect(tx.censorshipScan.create).not.toHaveBeenCalled();
    await expect(planCensorshipAutoscanTick(at(1))).resolves.toEqual(idle);
    expect(tx.track.findFirst).toHaveBeenCalledTimes(1);
});

it("shares ordinary in-flight work, preserves unchanged exact comparisons and replans outdated algorithm versions", async () => {
    const db = database({ nightlyStartedOn: day });
    const { tx } = db;
    const manual = track("manual");
    const done = track("done");
    const exact = track("exact");
    const outdated = track("outdated");
    const manualId = db.seedRun(defaultSnapshot(manual), "RUNNING");
    db.seedRun(defaultSnapshot(done), "COMPLETED");
    db.seedRun(
        {
            ...defaultSnapshot(exact),
            expectedAudioRevision: `sha256:${"a".repeat(64)}`,
            reference: {
                kind: "draft",
                trackId: exact.id,
                versionId: "1cf9d2d3-9140-48f4-9f8a-116e0d7dcddb",
            },
        },
        "QUEUED",
    );
    const outdatedId = db.seedRun(defaultSnapshot(outdated), "RUNNING", {
        ...pipelineVersions,
        rulesVersion: "rules-old",
    });
    tx.track.findMany.mockResolvedValueOnce(
        db.rows(done, exact, manual, outdated),
    );
    await expect(planCensorshipAutoscanTick(start)).resolves.toEqual({
        incrementalExamined: 4,
        nightlyExamined: 0,
        associated: 2,
    });
    expect(db.associated()).toEqual([
        { trackId: manual.id, runId: manualId },
        { trackId: outdated.id, runId: "run-outdated-2" },
    ]);
    expect(tx.censorshipRun.create).toHaveBeenCalledTimes(1);
    expect(db.runs.get(outdatedId)?.state).toBe("SUPERSEDED");
    expect(db.runs.get("run-outdated-2")).toMatchObject({
        ...pipelineVersions,
        trackId: outdated.id,
        generation: 2,
        sourceSnapshot: defaultSnapshot(outdated),
        requestedById: null,
    });
});
