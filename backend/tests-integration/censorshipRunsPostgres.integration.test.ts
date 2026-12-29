import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import { inspectCensorshipInput } from "../src/services/censorshipLocalInput";
import {
    cancelCensorshipScan,
    claimCensorshipRun,
    createCensorshipScan,
    enqueueCensorshipComparison,
    failCensorshipRun,
    findDispatchable,
    finishCensorshipRun,
    getCensorshipScan,
    planCensorshipAutoscanTick,
    planCensorshipScanPage,
    renewCensorshipRun,
} from "../src/services/censorshipRuns";
import { digest } from "../src/services/censorshipRuns/store";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const databaseUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    databaseUrl && databaseName ? describe : describe.skip;
const actor = "censorship-fixture-user";
const track = "censorship-a";
const audioRevision = `sha256:${"a".repeat(64)}`;
const completion = {
    audioRevision,
    priority: 12,
    machineDecision: "INSUFFICIENT" as const,
    reasonCodes: ["TEST_FIXTURE"],
};
const subjectStamp = {
    size: 64,
    modifiedNs: "4",
    changedNs: "5",
    device: "6",
    inode: "7",
};
const pinnedCompletion = {
    ...completion,
    observedInputs: { subject: subjectStamp },
};
const validatePinnedDraft = async () => ({
    subject: { stamp: subjectStamp, pathFingerprint: digest(`${track}.mp3`) },
    reference: { stamp: { ...subjectStamp, inode: "8" } },
});

async function observeStamp(root: string, path: string) {
    const { size, modifiedNs, changedNs, device, inode } =
        await inspectCensorshipInput(root, path);
    return { size, modifiedNs, changedNs, device, inode };
}

function trackFixture(id: string, updatedAt?: Date) {
    return {
        id,
        albumId: "censorship-test-album",
        title: id,
        duration: 120,
        trackNo: 1,
        fileModified: new Date("2026-01-01"),
        fileSize: 64,
        filePath: `${id}.mp3`,
        audioHash: audioRevision,
        audioHashedAt: new Date("2026-01-01"),
        updatedAt,
        moodTags: [],
        essentiaGenres: [],
        lastfmTags: [],
    };
}

async function seedTrack(id: string, updatedAt?: Date) {
    await prisma.track.create({ data: trackFixture(id, updatedAt) });
}

async function enqueue(trackId = track) {
    return createCensorshipScan(actor, randomUUID(), {
        scope: "ids",
        trackIds: [trackId],
        mode: "if_changed",
    });
}

function later(seconds: number): Date {
    return new Date(Date.now() + seconds * 1000);
}

async function claimOne(now = later(1)) {
    const [delivery] = await findDispatchable(1, now);
    expect(delivery).toBeDefined();
    const run = await claimCensorshipRun(delivery, now);
    if (!run?.leaseToken) throw new Error("fixture run not leased");
    return {
        runId: run.id,
        generation: run.generation,
        inputRevision: run.inputRevision,
        leaseToken: run.leaseToken,
    };
}

describeWithPostgres(
    "durable censorship run store on isolated PostgreSQL",
    () => {
        let admin: Client | undefined;

        beforeAll(async () => {
            if (!databaseUrl || !databaseName || !process.env.DATABASE_URL) {
                throw new Error(
                    "Isolated PostgreSQL integration setup required",
                );
            }
            admin = await createScaleDatabase(databaseUrl, databaseName);
            await applyScaleMigrations(process.env.DATABASE_URL);
            await prisma.user.create({ data: { id: actor, username: actor } });
            await prisma.artist.create({
                data: {
                    id: "censorship-test-artist",
                    name: "Fixture",
                    mbid: "censorship-artist",
                },
            });
            await prisma.album.create({
                data: {
                    id: "censorship-test-album",
                    artistId: "censorship-test-artist",
                    title: "Fixture",
                    rgMbid: "censorship-test-release",
                    primaryType: "Album",
                    location: "LIBRARY",
                },
            });
        });

        beforeEach(async () => {
            await seedTrack(track);
        });

        afterEach(async () => {
            if (!admin) return;
            await prisma.censorshipAutoscanState.deleteMany();
            await prisma.censorshipScan.deleteMany();
            await prisma.trackAudioVersion.deleteMany();
            await prisma.track.deleteMany();
        });

        afterAll(async () => {
            await prisma.$disconnect();
            if (admin && databaseName)
                await dropScaleDatabase(admin, databaseName);
        });

        it("deduplicates request keys and shares one active run across scans", async () => {
            const key = randomUUID();
            const input = {
                scope: "ids",
                trackIds: [track],
                mode: "if_changed",
            } as const;
            const [first, repeated] = await Promise.all([
                createCensorshipScan(actor, key, input),
                createCensorshipScan(actor, key, {
                    ...input,
                    trackIds: [track, track],
                }),
            ]);
            expect(repeated.scanId).toBe(first.scanId);
            await expect(
                createCensorshipScan(actor, key, { ...input, mode: "force" }),
            ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
            const other = await enqueue();
            await cancelCensorshipScan(first.scanId);
            expect((await getCensorshipScan(first.scanId))?.state).toBe(
                "CANCELLED",
            );
            expect((await getCensorshipScan(other.scanId))?.counts.queued).toBe(
                1,
            );
            const lease = await claimOne();
            await cancelCensorshipScan(other.scanId);
            await expect(renewCensorshipRun(lease)).resolves.toBe(false);
            await expect(finishCensorshipRun(lease, completion)).resolves.toBe(
                "LOST_LEASE",
            );
        });

        it("bounds library discovery and admits only one full pass", async () => {
            await seedTrack("censorship-b");
            const create = () =>
                createCensorshipScan(actor, randomUUID(), {
                    scope: "library",
                    mode: "if_changed",
                });
            const outcomes = await Promise.allSettled([create(), create()]);
            const accepted = outcomes.find(
                (outcome) => outcome.status === "fulfilled",
            );
            if (!accepted || accepted.status !== "fulfilled")
                throw new Error("scan missing");
            expect(
                outcomes.find((outcome) => outcome.status === "rejected"),
            ).toMatchObject({ reason: { code: "ACTIVE_LIBRARY_SCAN" } });
            await seedTrack("censorship-c");
            await expect(planCensorshipScanPage()).resolves.toMatchObject({
                scanId: accepted.value.scanId,
                discovered: 2,
                discoveryComplete: true,
            });
            expect(
                (await getCensorshipScan(accepted.value.scanId))?.counts,
            ).toMatchObject({ discovered: 2, queued: 2 });
        });

        it("redelivers a lost dispatch, fences parallel claim and expired workers, keeps probability null", async () => {
            const { scanId } = await enqueue();
            const [lost] = await findDispatchable(1, later(1));
            const [delivery] = await findDispatchable(1, later(121));
            expect(delivery.deliverySeq).toBeGreaterThan(lost.deliverySeq);
            await expect(
                claimCensorshipRun(lost, later(121)),
            ).resolves.toBeNull();
            const claims = await Promise.all([
                claimCensorshipRun(delivery, later(121)),
                claimCensorshipRun(delivery, later(121)),
            ]);
            expect(claims.filter(Boolean)).toHaveLength(1);
            const first = claims.find((claim) => claim !== null);
            if (!first?.leaseToken) throw new Error("no lease");
            const stale = {
                runId: first.id,
                generation: first.generation,
                inputRevision: first.inputRevision,
                leaseToken: first.leaseToken,
            };
            const current = await claimOne(later(242));
            await expect(renewCensorshipRun(stale, later(242))).resolves.toBe(
                false,
            );
            await expect(
                finishCensorshipRun(stale, completion, later(242)),
            ).resolves.toBe("LOST_LEASE");
            await expect(
                finishCensorshipRun(current, completion, later(242)),
            ).resolves.toBe("COMPLETED");
            await expect(
                finishCensorshipRun(current, completion, later(242)),
            ).resolves.toBe("LOST_LEASE");
            expect((await getCensorshipScan(scanId))?.counts.completed).toBe(1);
            await expect(
                prisma.censorshipRun.update({
                    where: { id: current.runId },
                    data: { pCensored: 0.6, calibrationId: "not-validated" },
                }),
            ).rejects.toThrow();
            expect(
                await prisma.censorshipRun.findUnique({
                    where: { id: current.runId },
                }),
            ).toMatchObject({
                pCensored: null,
                calibrationId: null,
                modelVersion: null,
            });
        });

        it("preserves a completed item in an active scan when another scan forces the same input", async () => {
            const pendingTrack = "censorship-pending";
            await seedTrack(pendingTrack);
            const { scanId } = await createCensorshipScan(actor, randomUUID(), {
                scope: "ids",
                trackIds: [track, pendingTrack],
                mode: "if_changed",
            });
            const item = await prisma.censorshipScanItem.findFirstOrThrow({
                where: { scanId, trackId: track },
                select: { runId: true },
            });
            const delivery = (await findDispatchable(16, later(1))).find(
                (job) => job.runId === item.runId,
            );
            if (!delivery) throw new Error("fixture run not dispatched");
            const run = await claimCensorshipRun(delivery, later(1));
            if (!run) throw new Error("fixture run not leased");
            await expect(
                finishCensorshipRun(
                    {
                        runId: run.id,
                        generation: run.generation,
                        inputRevision: run.inputRevision,
                        leaseToken: run.leaseToken,
                    },
                    {
                        ...completion,
                        coverage: {
                            audioDurationMs: 120_000,
                            asrAnalyzedMs: 120_000,
                            modelVersion: "small-int8:fixture",
                        },
                    },
                    later(1),
                ),
            ).resolves.toBe("COMPLETED");
            expect((await getCensorshipScan(scanId))?.counts.completed).toBe(1);

            await createCensorshipScan(actor, randomUUID(), {
                scope: "ids",
                trackIds: [track],
                mode: "force",
            });
            expect((await getCensorshipScan(scanId))?.counts.completed).toBe(1);
            await expect(
                prisma.censorshipScanItem.findUnique({
                    where: { scanId_trackId: { scanId, trackId: track } },
                    select: {
                        run: { select: { id: true, modelVersion: true } },
                    },
                }),
            ).resolves.toEqual({
                run: { id: run.id, modelVersion: "small-int8:fixture" },
            });
            const target = await prisma.censorshipTarget.findUniqueOrThrow({
                where: { trackId: track },
            });
            expect(target.latestRunId).toBeTruthy();
            expect(target.latestRunId).not.toBe(run.id);
            expect(target.resultRunId).toBe(run.id);
        });

        it("honors retry delay and supersedes changed database inputs", async () => {
            await enqueue();
            const lease = await claimOne();
            await expect(
                failCensorshipRun(
                    lease,
                    {
                        code: "TEMPORARY",
                        retryable: true,
                        retryAfterSeconds: 100,
                    },
                    later(1),
                ),
            ).resolves.toBe("RETRY_WAIT");
            await expect(findDispatchable(1, later(50))).resolves.toEqual([]);
            const newLease = await claimOne(later(102));
            await prisma.track.update({
                where: { id: track },
                data: { title: "retag" },
            });
            await expect(
                finishCensorshipRun(newLease, completion, later(102)),
            ).resolves.toBe("SUPERSEDED");
            expect(
                await prisma.censorshipTarget.findUnique({
                    where: { trackId: track },
                }),
            ).toMatchObject({ resultRunId: null });
        });

        it("pins the exact current draft and rejects changed IDs without committing a result", async () => {
            await enqueue();
            const lease = await claimOne();
            await finishCensorshipRun(lease, pinnedCompletion, later(1));
            const versionId = randomUUID();
            await prisma.trackAudioVersion.create({
                data: { source: "library", trackId: track, draftId: versionId },
            });
            const key = randomUUID();
            const compare = () =>
                enqueueCensorshipComparison(
                    actor,
                    key,
                    track,
                    {
                        baseRunId: lease.runId,
                        reference: { kind: "draft", versionId },
                    },
                    validatePinnedDraft,
                );
            const { runId } = await compare();
            const worker = await claimOne();
            expect(worker.runId).toBe(runId);
            await prisma.trackAudioVersion.update({
                where: {
                    source_trackId: { source: "library", trackId: track },
                },
                data: { draftId: randomUUID() },
            });
            await expect(compare()).resolves.toEqual({ runId });
            await expect(
                finishCensorshipRun(worker, completion, later(1)),
            ).resolves.toBe("SUPERSEDED");
            expect(
                await prisma.censorshipTarget.findUnique({
                    where: { trackId: track },
                }),
            ).toMatchObject({ resultRunId: lease.runId });
        });

        it("pins physical comparison inputs, distinguishes replaced draft bytes and replays before revalidation", async () => {
            const root = await mkdtemp(
                join(tmpdir(), "censorship-compare-pin-"),
            );
            try {
                const targetPath = `${track}.mp3`;
                const versionId = randomUUID();
                const draftPath = `.track-audio/${versionId}.mp3`;
                await mkdir(join(root, ".track-audio"));
                await writeFile(join(root, targetPath), "target");
                await writeFile(join(root, draftPath), "before");
                const originalSubject = await observeStamp(root, targetPath);
                const originalReference = await observeStamp(root, draftPath);
                await enqueue();
                const base = await claimOne();
                await finishCensorshipRun(
                    base,
                    {
                        ...completion,
                        observedInputs: { subject: originalSubject },
                    },
                    later(1),
                );
                await prisma.trackAudioVersion.create({
                    data: {
                        source: "library",
                        trackId: track,
                        draftId: versionId,
                    },
                });
                const validate = jest.fn(async () => ({
                    subject: {
                        stamp: await observeStamp(root, targetPath),
                        pathFingerprint: digest(targetPath),
                    },
                    reference: { stamp: await observeStamp(root, draftPath) },
                }));
                const body = {
                    baseRunId: base.runId,
                    reference: { kind: "draft", versionId },
                } as const;
                const firstKey = randomUUID();
                const { runId: firstRunId } = await enqueueCensorshipComparison(
                    actor,
                    firstKey,
                    track,
                    body,
                    validate,
                );
                const first = await prisma.censorshipRun.findUniqueOrThrow({
                    where: { id: firstRunId },
                });
                expect(first.sourceSnapshot).toMatchObject({
                    comparePins: {
                        subject: originalSubject,
                        reference: originalReference,
                    },
                    reference: { kind: "draft", trackId: track, versionId },
                });
                expect(JSON.stringify(first.sourceSnapshot)).not.toContain(
                    targetPath,
                );
                expect(JSON.stringify(first.sourceSnapshot)).not.toContain(
                    draftPath,
                );

                await writeFile(join(root, "replacement"), "notold");
                await rename(join(root, "replacement"), join(root, draftPath));
                const replacementReference = await observeStamp(
                    root,
                    draftPath,
                );
                const { runId: secondRunId } =
                    await enqueueCensorshipComparison(
                        actor,
                        randomUUID(),
                        track,
                        body,
                        validate,
                    );
                const second = await prisma.censorshipRun.findUniqueOrThrow({
                    where: { id: secondRunId },
                });
                expect(secondRunId).not.toBe(firstRunId);
                expect(second.inputRevision).not.toBe(first.inputRevision);
                expect(second.sourceSnapshot).toMatchObject({
                    comparePins: {
                        subject: originalSubject,
                        reference: replacementReference,
                    },
                });

                await writeFile(join(root, "replacement"), "newone");
                await rename(join(root, "replacement"), join(root, targetPath));
                await expect(
                    enqueueCensorshipComparison(
                        actor,
                        firstKey,
                        track,
                        body,
                        validate,
                    ),
                ).resolves.toEqual({ runId: firstRunId });
                await expect(
                    enqueueCensorshipComparison(
                        actor,
                        firstKey,
                        track,
                        {
                            ...body,
                            reference: {
                                kind: "draft",
                                versionId: randomUUID(),
                            },
                        },
                        validate,
                    ),
                ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
                expect(validate).toHaveBeenCalledTimes(2);

                const staleKey = randomUUID();
                await expect(
                    enqueueCensorshipComparison(
                        actor,
                        staleKey,
                        track,
                        body,
                        validate,
                    ),
                ).rejects.toMatchObject({ code: "STALE_INPUT" });
                expect(
                    await prisma.censorshipScan.count({
                        where: { requestKey: staleKey },
                    }),
                ).toBe(0);
                expect(
                    await prisma.censorshipRun.count({
                        where: { trackId: track },
                    }),
                ).toBe(3);
                expect(
                    await prisma.censorshipTarget.findUnique({
                        where: { trackId: track },
                    }),
                ).toMatchObject({
                    resultRunId: base.runId,
                    latestRunId: secondRunId,
                });
            } finally {
                await rm(root, { recursive: true, force: true });
            }
        });

        it("rejects a library reference re-bound between physical admission and the SQL fence", async () => {
            const referenceTrack = "censorship-b";
            const initialPath = `${referenceTrack}.mp3`;
            const changedPath = `${referenceTrack}-replacement.mp3`;
            await seedTrack(referenceTrack);
            await prisma.track.update({
                where: { id: referenceTrack },
                data: { audioHash: `sha256:${"b".repeat(64)}` },
            });
            await enqueue();
            const base = await claimOne();
            await finishCensorshipRun(base, pinnedCompletion, later(1));
            const body = {
                baseRunId: base.runId,
                reference: { kind: "library", trackId: referenceTrack },
            } as const;
            const admitted = await validatePinnedDraft();
            const key = randomUUID();
            await expect(
                enqueueCensorshipComparison(
                    actor,
                    key,
                    track,
                    body,
                    async () => {
                        await prisma.track.update({
                            where: { id: referenceTrack },
                            data: { filePath: changedPath },
                        });
                        return {
                            ...admitted,
                            reference: {
                                ...admitted.reference,
                                pathFingerprint: digest(initialPath),
                            },
                        };
                    },
                ),
            ).rejects.toMatchObject({ code: "STALE_INPUT" });
            expect(
                await prisma.censorshipScan.count({
                    where: { requestKey: key },
                }),
            ).toBe(0);
            expect(
                await prisma.censorshipRun.count({ where: { trackId: track } }),
            ).toBe(1);

            const { runId } = await enqueueCensorshipComparison(
                actor,
                key,
                track,
                body,
                async () => ({
                    ...admitted,
                    reference: {
                        ...admitted.reference,
                        pathFingerprint: digest(changedPath),
                    },
                }),
            );
            const saved = await prisma.censorshipRun.findUniqueOrThrow({
                where: { id: runId },
            });
            expect(saved.sourceSnapshot).toMatchObject({
                reference: {
                    kind: "library",
                    trackId: referenceTrack,
                    subject: { pathFingerprint: digest(changedPath) },
                },
            });
            expect(JSON.stringify(saved.sourceSnapshot)).not.toContain(
                changedPath,
            );
            expect(JSON.stringify(saved.sourceSnapshot)).not.toContain(
                digest(initialPath),
            );
            // Exact equality excludes either path digest from the physical pins.
            expect(saved.sourceSnapshot).toEqual(
                expect.objectContaining({
                    comparePins: {
                        subject: admitted.subject.stamp,
                        reference: admitted.reference.stamp,
                    },
                }),
            );
        });

        it("atomically stores event ownership and physical A/B pins without hashing the pin", async () => {
            const other = "censorship-b";
            const otherHash = `sha256:${"b".repeat(64)}`;
            await seedTrack(other);
            await prisma.track.update({
                where: { id: other },
                data: { audioHash: otherHash },
            });
            await enqueue();
            const first = await claimOne();
            const baseStamp = {
                size: 64,
                modifiedNs: "4",
                changedNs: "5",
                device: "6",
                inode: "7",
            };
            const result = (changedNs: string) => ({
                ...completion,
                observedInputs: { subject: baseStamp },
                references: [
                    {
                        kind: "AUDIO_LIBRARY" as const,
                        contentHash: otherHash,
                        locator: {
                            trackId: other,
                            audioRevision: otherHash,
                            observedInput: {
                                ...baseStamp,
                                changedNs,
                                relativePath: "must-not-be-stored.mp3",
                            },
                        },
                    },
                ],
                events: [
                    {
                        stableKey: "one",
                        clusterKey: "single",
                        kind: "BLEEP" as const,
                        startMs: 100,
                        endMs: 200,
                        uncertaintyMs: 5,
                        eventScore: 25,
                        referenceIndex: 0,
                        referenceStartMs: 100,
                        referenceEndMs: 200,
                        evidence: { tones: 1 },
                    },
                ],
            });
            await expect(
                finishCensorshipRun(first, result("5"), later(1)),
            ).resolves.toBe("COMPLETED");
            await createCensorshipScan(actor, randomUUID(), {
                scope: "ids",
                trackIds: [track],
                mode: "force",
            });
            const second = await claimOne();
            await expect(
                finishCensorshipRun(second, result("8"), later(1)),
            ).resolves.toBe("COMPLETED");
            const oldRun = await prisma.censorshipRun.findUniqueOrThrow({
                where: { id: first.runId },
            });
            const run = await prisma.censorshipRun.findUniqueOrThrow({
                where: { id: second.runId },
                include: { references: true, events: true },
            });
            expect(run.referenceSetHash).toBe(oldRun.referenceSetHash);
            expect(run.observedInputs).toEqual({
                schemaVersion: 1,
                subject: baseStamp,
            });
            expect(run.references[0].locator).toEqual({
                schemaVersion: 1,
                trackId: other,
                audioRevision: otherHash,
                observedInput: { ...baseStamp, changedNs: "8" },
            });
            expect(run.events).toEqual([
                expect.objectContaining({
                    referenceId: run.references[0].id,
                    evidence: { schemaVersion: 1, tones: 1 },
                }),
            ]);
            await expect(
                prisma.censorshipEvent.update({
                    where: { id: run.events[0].id },
                    data: { runId: first.runId, stableKey: "cross-run" },
                }),
            ).rejects.toThrow();
            await prisma.track.delete({ where: { id: track } });
            await expect(prisma.censorshipRun.count()).resolves.toBe(0);
            await expect(prisma.censorshipEvent.count()).resolves.toBe(0);
        });

        it("plans system-owned work without touching Track timestamps or requeueing unchanged inputs", async () => {
            const now = later(2);
            const before = await prisma.track.findUniqueOrThrow({
                where: { id: track },
            });
            const manual = await enqueue();
            const ticks = await Promise.all([
                planCensorshipAutoscanTick(now),
                planCensorshipAutoscanTick(now),
            ]);
            expect(
                ticks.reduce((total, tick) => total + tick.associated, 0),
            ).toBe(1);
            expect(
                await prisma.censorshipScan.findMany({
                    where: { actorUserId: null },
                }),
            ).toHaveLength(1);
            await cancelCensorshipScan(manual.scanId);
            const lease = await claimOne(now);
            await expect(
                finishCensorshipRun(lease, completion, now),
            ).resolves.toBe("COMPLETED");
            expect(
                (await prisma.track.findUniqueOrThrow({ where: { id: track } }))
                    .updatedAt,
            ).toEqual(before.updatedAt);

            const changed = new Date(now.getTime() + 4 * 60_000);
            await prisma.track.update({
                where: { id: track },
                data: {
                    updatedAt: changed,
                    analysisStatus: "completed",
                },
            });
            await expect(
                planCensorshipAutoscanTick(
                    new Date(now.getTime() + 5 * 60_000),
                ),
            ).resolves.toMatchObject({ associated: 0 });
            await expect(prisma.censorshipRun.count()).resolves.toBe(1);

            const changedPath = "same-audio.mp3";
            await prisma.track.update({
                where: { id: track },
                data: {
                    updatedAt: new Date(now.getTime() + 7 * 60_000),
                    filePath: changedPath,
                },
            });
            await expect(
                planCensorshipAutoscanTick(
                    new Date(now.getTime() + 10 * 60_000),
                ),
            ).resolves.toMatchObject({ associated: 1 });
            const changedRun = await prisma.censorshipRun.findFirstOrThrow({
                where: { trackId: track, generation: 2 },
            });
            expect(changedRun).toMatchObject({
                requestedById: null,
                sourceSnapshot: {
                    subject: {
                        audioRevision,
                        pathFingerprint: digest(changedPath),
                    },
                },
            });
            await expect(prisma.censorshipRun.count()).resolves.toBe(2);
            const changedLease = await claimOne(
                new Date(now.getTime() + 10 * 60_000),
            );
            expect(changedLease.runId).toBe(changedRun.id);
            await expect(
                finishCensorshipRun(
                    changedLease,
                    completion,
                    new Date(now.getTime() + 10 * 60_000),
                ),
            ).resolves.toBe("COMPLETED");
            await expect(
                planCensorshipAutoscanTick(
                    new Date(now.getTime() + 15 * 60_000),
                ),
            ).resolves.toMatchObject({ associated: 0 });
            await expect(prisma.censorshipRun.count()).resolves.toBe(2);

            // Confirm an unchanged row is examined during overlap, not just skipped by the cursor.
            await prisma.track.update({
                where: { id: track },
                data: { updatedAt: new Date(now.getTime() + 19 * 60_000) },
            });
            await expect(
                planCensorshipAutoscanTick(
                    new Date(now.getTime() + 20 * 60_000),
                ),
            ).resolves.toMatchObject({ incrementalExamined: 1, associated: 0 });
            await expect(prisma.censorshipRun.count()).resolves.toBe(2);

            await prisma.track.update({
                where: { id: track },
                data: {
                    updatedAt: new Date(now.getTime() + 22 * 60_000),
                    title: "new title",
                },
            });
            await expect(
                planCensorshipAutoscanTick(
                    new Date(now.getTime() + 25 * 60_000),
                ),
            ).resolves.toMatchObject({ associated: 1 });
            expect(
                await prisma.censorshipRun.findFirstOrThrow({
                    where: { trackId: track, generation: 3 },
                }),
            ).toMatchObject({ requestedById: null });
            await expect(prisma.censorshipRun.count()).resolves.toBe(3);
        });

        it("resumes same-timestamp discovery in bounded pages across parallel ticks and catches late commits", async () => {
            const stamp = new Date("2026-05-01T04:55:00.000Z");
            const now = new Date("2026-05-01T04:55:30.000Z");
            // Consume the startup night pass before introducing the timestamp-tied rows.
            await prisma.track.deleteMany();
            await planCensorshipAutoscanTick(
                new Date(now.getTime() - 5 * 60_000),
            );
            await Promise.all(
                Array.from({ length: 105 }, (_, index) =>
                    seedTrack(`tied-${String(index).padStart(3, "0")}`, stamp),
                ),
            );
            await seedTrack("future", new Date(now.getTime() + 5_000));

            const first = await planCensorshipAutoscanTick(now);
            expect(first.incrementalExamined).toBeGreaterThan(0);
            expect(first.incrementalExamined).toBeLessThanOrEqual(100);
            await Promise.all([
                planCensorshipAutoscanTick(now),
                planCensorshipAutoscanTick(now),
            ]);
            expect(await prisma.censorshipRun.count()).toBe(105);
            expect(
                await prisma.censorshipRun.findFirst({
                    where: { trackId: "future" },
                }),
            ).toBeNull();

            await seedTrack("late-before-last-id", stamp);
            await expect(
                planCensorshipAutoscanTick(
                    new Date(now.getTime() + 4 * 60_000),
                ),
            ).resolves.toMatchObject({ associated: 0 });
            await Promise.all(
                Array.from({ length: 3 }, () =>
                    planCensorshipAutoscanTick(
                        new Date(now.getTime() + 5 * 60_000),
                    ),
                ),
            );
            expect(await prisma.censorshipRun.count()).toBe(107);
        });

        it("nightly ID reconciliation finds a missed catalog update and skips a terminal unchanged failure", async () => {
            const now = new Date("2026-05-01T04:55:30.000Z");
            const old = new Date("2026-04-28T00:00:00.000Z");
            await prisma.track.update({
                where: { id: track },
                data: { updatedAt: old },
            });
            await expect(
                planCensorshipAutoscanTick(now),
            ).resolves.toMatchObject({
                incrementalExamined: 0,
                nightlyExamined: 1,
                associated: 1,
            });
            const first = await claimOne(now);
            await failCensorshipRun(
                first,
                { code: "INVALID_AUDIO", retryable: false },
                now,
            );
            await expect(
                planCensorshipAutoscanTick(
                    new Date("2026-05-02T00:00:00.000Z"),
                ),
            ).resolves.toMatchObject({ nightlyExamined: 1, associated: 0 });

            await prisma.track.update({
                where: { id: track },
                data: { updatedAt: old, isrc: "SYNTHETIC" },
            });
            await expect(
                planCensorshipAutoscanTick(
                    new Date("2026-05-02T00:05:00.000Z"),
                ),
            ).resolves.toMatchObject({ associated: 0 });
            await expect(
                planCensorshipAutoscanTick(
                    new Date("2026-05-03T00:00:00.000Z"),
                ),
            ).resolves.toMatchObject({
                incrementalExamined: 0,
                nightlyExamined: 1,
                associated: 1,
            });
            expect(await prisma.censorshipRun.count()).toBe(2);
        });

        it("bounds nightly pages to the starting upper ID and excludes removed and fileless rows", async () => {
            const now = new Date("2026-05-01T04:55:30.000Z");
            const old = new Date("2026-04-28T00:00:00.000Z");
            await prisma.track.deleteMany();
            const candidates = Array.from({ length: 102 }, (_, index) =>
                trackFixture(`old-${String(index).padStart(3, "0")}`, old),
            );
            await prisma.track.createMany({
                data: [
                    ...candidates,
                    { ...trackFixture("removed", old), removedAt: old },
                    { ...trackFixture("missing", old), filePath: "" },
                ],
            });
            await expect(
                planCensorshipAutoscanTick(now),
            ).resolves.toMatchObject({ nightlyExamined: 100, associated: 100 });
            await seedTrack("z-after-upper-id", old);
            await expect(
                planCensorshipAutoscanTick(now),
            ).resolves.toMatchObject({ nightlyExamined: 2, associated: 2 });
            expect(await prisma.censorshipRun.count()).toBe(102);
            expect(
                await prisma.censorshipRun.findMany({
                    where: {
                        trackId: {
                            in: ["removed", "missing", "z-after-upper-id"],
                        },
                    },
                }),
            ).toEqual([]);
        });

        it("does not consume unplanned candidates when the shared active-run cap is full", async () => {
            const now = later(2);
            const old = new Date("2026-04-28T00:00:00.000Z");
            const blockers = Array.from(
                { length: 500 },
                (_, index) => `z-blocker-${index}`,
            );
            await prisma.track.createMany({
                data: blockers.map((id) => trackFixture(id, old)),
            });
            await prisma.censorshipTarget.createMany({
                data: blockers.map((trackId) => ({
                    trackId,
                    generation: 1,
                    latestRunId: trackId,
                })),
            });
            await prisma.censorshipRun.createMany({
                data: blockers.map((id) => ({
                    id,
                    trackId: id,
                    generation: 1,
                    sourceSnapshot: {},
                    inputRevision: "fixture",
                    dictionaryVersion: "fixture",
                    pipelineVersion: "fixture",
                    rulesVersion: "fixture",
                })),
            });
            await expect(planCensorshipAutoscanTick(now)).resolves.toEqual({
                incrementalExamined: 0,
                nightlyExamined: 0,
                associated: 0,
            });
            await prisma.censorshipRun.update({
                where: { id: blockers[0] },
                data: { state: "FAILED" },
            });
            await expect(
                planCensorshipAutoscanTick(now),
            ).resolves.toMatchObject({ incrementalExamined: 1, associated: 1 });
            expect(
                await prisma.censorshipRun.count({
                    where: { state: "QUEUED" },
                }),
            ).toBe(500);
        });

        it("does not replace an unchanged pending or finished exact comparison with a generic run", async () => {
            const now = later(2);
            await enqueue();
            const base = await claimOne(now);
            await finishCensorshipRun(base, pinnedCompletion, now);
            const versionId = randomUUID();
            await prisma.trackAudioVersion.create({
                data: { source: "library", trackId: track, draftId: versionId },
            });
            const { runId } = await enqueueCensorshipComparison(
                actor,
                randomUUID(),
                track,
                {
                    baseRunId: base.runId,
                    reference: { kind: "draft", versionId },
                },
                validatePinnedDraft,
            );
            await expect(
                planCensorshipAutoscanTick(now),
            ).resolves.toMatchObject({ associated: 0 });
            const lease = await claimOne(now);
            expect(lease.runId).toBe(runId);
            await expect(
                finishCensorshipRun(lease, completion, now),
            ).resolves.toBe("COMPLETED");
            await expect(
                planCensorshipAutoscanTick(
                    new Date(now.getTime() + 24 * 60 * 60_000),
                ),
            ).resolves.toMatchObject({ associated: 0 });
            expect(
                await prisma.censorshipTarget.findUnique({
                    where: { trackId: track },
                }),
            ).toMatchObject({ latestRunId: runId, resultRunId: runId });
        });
    },
);
