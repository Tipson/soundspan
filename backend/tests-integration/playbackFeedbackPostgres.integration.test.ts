import { lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { Client } from "pg";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    process.env.PLAYBACK_FEEDBACK_LOCAL_PG === "1" ? describe : describe.skip;

// Only accept a private, locally owned socket in a specifically named /tmp
// harness directory. Never use DATABASE_URL supplied by an operator.
function assertIsolatedSocket(): void {
    if (!integrationUrl || !databaseName || !process.env.DATABASE_URL)
        throw new Error("Isolated playback feedback database required");
    const url = new URL(integrationUrl);
    const socket = url.searchParams.get("host");
    const expectedSocket = /^\/tmp\/ss-feedback-pg\.[A-Za-z0-9]{8}\/socket$/;
    if (
        url.protocol !== "postgresql:" ||
        url.hostname !== "localhost" ||
        decodeURIComponent(url.username) !== userInfo().username ||
        url.password !== "" ||
        url.pathname !== "/postgres" ||
        !/^\d{1,5}$/.test(url.port) ||
        !socket ||
        !expectedSocket.test(socket) ||
        [...url.searchParams.keys()].join(",") !== "host" ||
        !/^vibe_x2_\d+_\d+$/.test(databaseName)
    )
        throw new Error("Unsafe playback feedback integration URL");
    const root = socket.slice(0, -"/socket".length);
    for (const path of [root, socket]) {
        const info = lstatSync(path);
        if (
            !info.isDirectory() ||
            info.uid !== process.getuid?.() ||
            (info.mode & 0o777) !== 0o700 ||
            realpathSync(path) !== path
        )
            throw new Error("Unsafe playback feedback socket directory");
    }
    const socketInfo = lstatSync(join(socket, `.s.PGSQL.${url.port}`));
    if (
        !socketInfo.isSocket() ||
        socketInfo.uid !== process.getuid?.() ||
        (socketInfo.mode & 0o777) !== 0o700
    )
        throw new Error("Unsafe playback feedback socket");
    const runtimeUrl = new URL(integrationUrl);
    runtimeUrl.pathname = `/${databaseName}`;
    if (runtimeUrl.toString() !== process.env.DATABASE_URL)
        throw new Error("Unsafe playback feedback runtime database");
}

describeWithPostgres("playback feedback on isolated PostgreSQL", () => {
    let admin: Client | undefined;
    let prisma: typeof import("../src/utils/db").prisma;
    let record: typeof import("../src/services/playbackFeedback").recordPlaybackFeedback;
    const observedAtMs = Date.parse("2026-01-02T03:04:05.000Z");
    const fields = {
        reason: "censored",
        reportTrackId: "library:fixture-track",
        reportTitle: "Fictional track",
        reportArtist: "Fictional artist",
        reportSource: "library",
        reportSourceId: "fixture-source",
        sourceKind: "library",
        currentTimeSec: 12.5,
        reportDuration: 180,
    };

    beforeAll(async () => {
        assertIsolatedSocket();
        admin = await createScaleDatabase(integrationUrl!, databaseName!);
        await applyScaleMigrations(process.env.DATABASE_URL!, 600_000);
        ({ prisma } = await import("../src/utils/db"));
        ({ recordPlaybackFeedback: record } =
            await import("../src/services/playbackFeedback"));
    }, 600_000);

    beforeEach(async () => {
        await prisma.user.createMany({
            data: [
                {
                    id: "fixture-admin",
                    username: "fixture-admin",
                    role: "admin",
                },
                { id: "fixture-user-a", username: "fixture-user-a" },
                { id: "fixture-user-b", username: "fixture-user-b" },
            ],
        });
    });

    afterEach(async () => {
        if (prisma) {
            await prisma.user.deleteMany({
                where: {
                    id: {
                        in: [
                            "fixture-admin",
                            "fixture-user-a",
                            "fixture-user-b",
                        ],
                    },
                },
            });
        }
    });

    afterAll(async () => {
        if (prisma) await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    it.each([
        "wrong_version",
        "broken",
        "censored",
        "other",
        "no_sound",
        "interruption",
    ])(
        "persists legacy %s fields and exactly one admin notification",
        async (reason) => {
            const input = { ...fields, reason };
            await expect(
                record("fixture-user-a", "event-1", observedAtMs, input),
            ).resolves.toBeUndefined();
            expect(await prisma.playbackReport.findMany()).toEqual([
                expect.objectContaining({
                    userId: "fixture-user-a",
                    eventId: "event-1",
                    trackId: fields.reportTrackId,
                    reason,
                    status: "open",
                    title: fields.reportTitle,
                    artist: fields.reportArtist,
                    source: fields.reportSource,
                    sourceId: fields.reportSourceId,
                    sourceKind: fields.sourceKind,
                    position: 12.5,
                    duration: 180,
                    observedAt: new Date(observedAtMs),
                }),
            ]);
            expect(await prisma.notification.findMany()).toEqual([
                expect.objectContaining({
                    userId: "fixture-admin",
                    type: "playback_report",
                    message:
                        "fixture-user-a: Fictional artist — Fictional track",
                    metadata: {
                        reporterId: "fixture-user-a",
                        eventId: "event-1",
                        observedAtMs,
                        fields: input,
                    },
                }),
            ]);
        },
    );

    it("deduplicates event IDs and recent track/reason per user", async () => {
        await record("fixture-user-a", "event-1", observedAtMs, fields);
        await record("fixture-user-a", "event-1", observedAtMs, {
            ...fields,
            reportTrackId: "other-track",
        });
        await record("fixture-user-a", "event-2", observedAtMs, fields);
        await record("fixture-user-b", "event-1", observedAtMs, fields);
        expect(await prisma.playbackReport.count()).toBe(2);
        expect(await prisma.notification.count()).toBe(2);
        expect(
            (
                await prisma.playbackReport.findMany({
                    orderBy: { userId: "asc" },
                })
            ).map((row) => [row.userId, row.eventId]),
        ).toEqual([
            ["fixture-user-a", "event-1"],
            ["fixture-user-b", "event-1"],
        ]);
    });

    it("rolls back the report when no administrator exists", async () => {
        await prisma.user.delete({ where: { id: "fixture-admin" } });
        await expect(
            record("fixture-user-a", "event-1", observedAtMs, fields),
        ).rejects.toThrow("No administrator available");
        expect(await prisma.playbackReport.count()).toBe(0);
        expect(await prisma.notification.count()).toBe(0);
    });

    it("throttles the eleventh distinct report without writing it", async () => {
        for (let i = 0; i < 10; i++) {
            await expect(
                record("fixture-user-a", `event-${i}`, observedAtMs, {
                    ...fields,
                    reportTrackId: `track-${i}`,
                }),
            ).resolves.toBeUndefined();
        }
        await expect(
            record("fixture-user-a", "event-10", observedAtMs, {
                ...fields,
                reportTrackId: "track-10",
            }),
        ).resolves.toBe("throttled");
        await expect(
            record("fixture-user-a", "event-0", observedAtMs, {
                ...fields,
                reportTrackId: "track-0",
            }),
        ).resolves.toBeUndefined();
        await expect(
            record("fixture-user-b", "event-10", observedAtMs, {
                ...fields,
                reportTrackId: "track-10",
            }),
        ).resolves.toBeUndefined();
        expect(await prisma.playbackReport.count()).toBe(11);
        expect(await prisma.notification.count()).toBe(11);
    });
});
