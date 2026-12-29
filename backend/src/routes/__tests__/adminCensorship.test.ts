import express from "express";
import request from "supertest";
import type { VerifiedPreview } from "../../services/censorshipAdmin/contracts";

process.env.JWT_SECRET ??= "censorship-route-test-secret";
process.env.API_KEY_PEPPER ??= "censorship-route-test-pepper";

const mockUserFindUnique = jest.fn();
const mockKeyFindUnique = jest.fn();
const mockKeyUpdate = jest.fn().mockResolvedValue({});
jest.mock("../../utils/db", () => ({
    prisma: {
        user: { findUnique: mockUserFindUnique },
        apiKey: { findUnique: mockKeyFindUnique, update: mockKeyUpdate },
    },
}));

import { generateToken } from "../../middleware/auth";
import { createAdminCensorshipRouter } from "../adminCensorship";
import { CensorshipAdminError } from "../../services/censorshipAdmin/errors";
import { hashApiKey } from "../../utils/apiKeyHash";

const root = "/api/admin/censorship";
const key = "45bfb27d-99d7-471c-8eec-a1122e2f4d0d";
const observedInput = {
    size: 4,
    modifiedNs: "1",
    changedNs: "1",
    device: "1",
    inode: "1",
};
const verified: VerifiedPreview = {
    runId: "run1",
    eventId: "event1",
    side: "reference" as const,
    source: {
        root: "track_audio",
        relativePath: "draft.mp3",
        audioRevision: "rev",
        observedInput,
    },
    targetSource: {
        root: "library",
        relativePath: "target.mp3",
        audioRevision: "target-rev",
        observedInput,
    },
    startMs: 2000,
    endMs: 9500,
    targetAudioRevision: "target-rev",
    referenceSetHash: "set",
};
const admin = {
    id: "actor",
    username: "admin",
    role: "admin",
    tokenVersion: 1,
};
const member = {
    id: "member",
    username: "member",
    role: "user",
    tokenVersion: 1,
};
const adminAuth = `Bearer ${generateToken(admin)}`;
const memberAuth = `Bearer ${generateToken(member)}`;
const fixtureKey = "a".repeat(64);

beforeEach(() => {
    mockUserFindUnique.mockImplementation(
        async ({ where }) =>
            [admin, member].find(({ id }) => where.id === id) ?? null,
    );
    mockKeyFindUnique.mockImplementation(async ({ where }) =>
        where.key === hashApiKey(fixtureKey)
            ? { id: "api-test-key", user: admin, createdAt: new Date() }
            : null,
    );
});

function fixture(enabled = true) {
    const scans = {
        createScan: jest.fn(),
        getScan: jest.fn(),
        cancelScan: jest.fn(),
        compare: jest.fn(),
    };
    const catalog = {
        list: jest.fn(),
        detail: jest.fn(),
        review: jest.fn(),
        authorizePreview: jest.fn(),
    };
    const preview = { get: jest.fn(), enqueue: jest.fn() };
    const app = express();
    app.use(express.json());
    app.use(
        root,
        createAdminCensorshipRouter({ enabled, scans, catalog, preview }),
    );
    return { client: request(app), scans, catalog, preview };
}

it("gates disabled, unauthenticated, non-admin and non-interactive access without calling ports", async () => {
    const disabled = fixture(false);
    await disabled.client
        .get(`${root}/tracks`)
        .expect(404)
        .expect("Cache-Control", "private, no-store");
    const { client, scans, catalog } = fixture();
    await client
        .get(`${root}/tracks`)
        .expect(401)
        .expect("Cache-Control", "private, no-store");
    await client
        .get(`${root}/tracks`)
        .set("Authorization", memberAuth)
        .expect(403);
    await client
        .get(`${root}/runs/run1/events/event1/preview`)
        .query({ side: "target", token: generateToken(admin) })
        .expect(401);
    catalog.list.mockResolvedValue({ items: [], nextCursor: null });
    await client.get(`${root}/tracks`).set("X-API-Key", fixtureKey).expect(200);
    for (const response of [
        client.post(`${root}/scans`),
        client.delete(`${root}/scans/scan1`),
        client.post(`${root}/tracks/t1/compare`),
        client.post(`${root}/tracks/t1/reviews`),
        client.get(`${root}/runs/run1/events/event1/preview`),
        client.post(`${root}/runs/run1/events/event1/preview`),
    ])
        await response.set("X-API-Key", fixtureKey).expect(403);
    for (const operation of Object.values(scans))
        expect(operation).not.toHaveBeenCalled();
    expect(catalog.review).not.toHaveBeenCalled();
    expect(catalog.authorizePreview).not.toHaveBeenCalled();
});

it("rejects malformed or duplicate keys, unknown input, and oversized ID batches", async () => {
    const { client, scans } = fixture();
    const send = () =>
        client.post(`${root}/scans`).set("Authorization", adminAuth);
    for (const response of [
        send().send({ scope: "ids", trackIds: ["t1"], mode: "force" }),
        send()
            .set({ "Idempotency-Key": [key, key] })
            .send({ scope: "library", mode: "force" }),
        send()
            .set("Idempotency-Key", key)
            .send({ scope: "library", trackIds: ["t1"], mode: "force" }),
        send()
            .set("Idempotency-Key", key)
            .send({ scope: "ids", trackIds: ["t1", "t1"], mode: "force" }),
    ])
        await response
            .expect(400)
            .expect(({ body }) => expect(body.code).toBe("INVALID_QUERY"));
    await send()
        .set("Idempotency-Key", key)
        .send({
            scope: "ids",
            trackIds: Array.from({ length: 101 }, (_, i) => `t${i}`),
            mode: "force",
        })
        .expect(429)
        .expect("Retry-After", /\d+/);
    expect(scans.createScan).not.toHaveBeenCalled();
});

it("forwards scan creation, status and cancellation; maps planner errors without leaking raw text", async () => {
    const { client, scans } = fixture();
    const send = () =>
        client
            .post(`${root}/scans`)
            .set("Authorization", adminAuth)
            .set("Idempotency-Key", key)
            .send({ scope: "ids", trackIds: ["t1"], mode: "if_changed" });
    scans.createScan.mockResolvedValue({
        scanId: "s1",
        state: "QUEUED",
        path: "/private/input",
    });
    await send()
        .expect(202, { scanId: "s1", state: "QUEUED" })
        .expect("Cache-Control", "private, no-store");
    expect(scans.createScan).toHaveBeenLastCalledWith({
        actorUserId: "actor",
        requestKey: key,
        scope: "ids",
        trackIds: ["t1"],
        mode: "if_changed",
    });
    scans.createScan.mockRejectedValueOnce(
        Object.assign(new Error("/private/fixture"), {
            code: "IDEMPOTENCY_CONFLICT",
        }),
    );
    await send()
        .expect(409)
        .expect(({ body }) => {
            expect(body.code).toBe("IDEMPOTENCY_CONFLICT");
            expect(JSON.stringify(body)).not.toContain("/private/");
        });
    scans.getScan.mockResolvedValue(null);
    await client
        .get(`${root}/scans/nope`)
        .set("Authorization", adminAuth)
        .expect(404);
    scans.cancelScan.mockResolvedValue({ scanId: "s1", state: "CANCELLED" });
    await client
        .delete(`${root}/scans/s1`)
        .set("Authorization", adminAuth)
        .expect(202, { scanId: "s1", state: "CANCELLED" });
});

it("rejects wrong-scope labels and event IDs; forwards expected review revision", async () => {
    const { client, catalog } = fixture();
    const body = { runId: "r1", expectedReviewRevision: 0 };
    const send = () =>
        client
            .post(`${root}/tracks/t1/reviews`)
            .set("Authorization", adminAuth)
            .set("Idempotency-Key", key);
    await send()
        .send({ ...body, scope: "TRACK", label: "MUTED" })
        .expect(400);
    await send()
        .send({ ...body, scope: "TRACK", label: "CENSORED", eventId: "e1" })
        .expect(400);
    await send()
        .send({ ...body, scope: "EVENT", label: "MUTED" })
        .expect(400);
    await send()
        .send({ ...body, scope: "EVENT", eventId: "e1", label: "CENSORED" })
        .expect(400);
    await send()
        .send({
            ...body,
            scope: "EVENT",
            eventId: "e1",
            label: "MUTED",
            note: "a".repeat(501),
        })
        .expect(400);
    expect(catalog.review).not.toHaveBeenCalled();
    catalog.review.mockResolvedValueOnce({ reviewId: "v1", reviewRevision: 1 });
    await send()
        .send({ ...body, scope: "EVENT", eventId: "e1", label: "MUTED" })
        .expect(201, { reviewId: "v1", reviewRevision: 1 });
    expect(catalog.review).toHaveBeenCalledWith({
        ...body,
        actorUserId: "actor",
        requestKey: key,
        trackId: "t1",
        scope: "EVENT",
        eventId: "e1",
        label: "MUTED",
    });
    catalog.review.mockRejectedValueOnce(
        new CensorshipAdminError("STALE_REVIEW"),
    );
    await send()
        .send({ ...body, scope: "TRACK", label: "NO_CENSORSHIP" })
        .expect(409)
        .expect(({ body }) => expect(body.code).toBe("STALE_REVIEW"));
});

it("strictly parses list filters, query and track history", async () => {
    const { client, catalog } = fixture();
    const list = (suffix = "") =>
        client.get(`${root}/tracks${suffix}`).set("Authorization", adminAuth);
    for (const query of [
        "?limit=0",
        "?limit=101",
        "?q=a&q=b",
        "?q=" + "a".repeat(101),
        "?minProbability=NaN",
        "?minPriority=1e2",
        "?jobState=unknown",
        "?cursor=???",
        "?unknown=value",
    ])
        await list(query).expect(400);
    catalog.list.mockResolvedValue({ items: [], nextCursor: null });
    await list("?minPriority=20&minProbability=0.5").expect(200, {
        items: [],
        nextCursor: null,
    });
    expect(catalog.list).toHaveBeenCalledWith({
        limit: 30,
        sort: "priority_desc",
        minPriority: 20,
        minProbability: 0.5,
    });
    catalog.detail.mockResolvedValue({
        target: { trackId: "t1" },
        latestRun: null,
        resultRun: null,
        stale: false,
        reviewRevision: 0,
        trackVerdict: null,
        events: [],
        references: [],
    });
    await list("/t1?runId=r1")
        .expect(200)
        .expect(({ body }) => expect(body.events).toEqual([]));
    expect(catalog.detail).toHaveBeenCalledWith("t1", "r1");
    await list("/t1?runId=r1&runId=r2").expect(400);
});

it("only gives binary or queued preview after exact event/side authorization", async () => {
    const { client, catalog, preview } = fixture();
    const path = `${root}/runs/run1/events/event1/preview`;
    const get = () =>
        client.get(`${path}?side=reference`).set("Authorization", adminAuth);
    catalog.authorizePreview.mockRejectedValueOnce(
        new CensorshipAdminError("STALE_INPUT"),
    );
    await get()
        .expect(409)
        .expect(({ body }) => expect(body.code).toBe("STALE_INPUT"));
    expect(preview.get).not.toHaveBeenCalled();
    catalog.authorizePreview.mockResolvedValue(verified);
    preview.get
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(Buffer.from([0xff, 0xfb, 0, 0]));
    await get()
        .expect(404)
        .expect(({ body }) => expect(body.code).toBe("PREVIEW_NOT_READY"));
    await get()
        .expect(200)
        .expect("Content-Type", /audio\/mpeg/)
        .expect("Cache-Control", "private, no-store");
    expect(catalog.authorizePreview).toHaveBeenCalledWith(
        "run1",
        "event1",
        "reference",
    );
    expect(preview.get).toHaveBeenCalledWith(verified);
    const post = () =>
        client
            .post(path)
            .set("Authorization", adminAuth)
            .send({ side: "reference" });
    preview.enqueue
        .mockResolvedValueOnce({
            state: "queued",
            retryAfterSeconds: 2,
            input: verified,
        })
        .mockResolvedValueOnce({ state: "ready", path: "/private/input" });
    await post().expect(202, { state: "queued", retryAfterSeconds: 2 });
    await post().expect(200, { state: "ready" });
});

it("rejects external locators before compare; forwards only exact local identifiers", async () => {
    const { client, scans } = fixture();
    const send = () =>
        client
            .post(`${root}/tracks/t1/compare`)
            .set("Authorization", adminAuth)
            .set("Idempotency-Key", key);
    for (const reference of [
        { kind: "library", trackId: "../private" },
        { kind: "library", trackId: "t2", path: "/private/input" },
        { kind: "draft", versionId: "not-a-uuid" },
        { kind: "external", url: "https://example.invalid/audio" },
    ])
        await send().send({ baseRunId: "r1", reference }).expect(400);
    expect(scans.compare).not.toHaveBeenCalled();
    const reference = { kind: "draft", versionId: key };
    scans.compare.mockResolvedValueOnce({
        runId: "r2",
        path: "/private/input",
    });
    await send()
        .send({ baseRunId: "r1", reference })
        .expect(202, { runId: "r2" });
    expect(scans.compare).toHaveBeenCalledWith({
        trackId: "t1",
        baseRunId: "r1",
        reference,
        actorUserId: "actor",
        requestKey: key,
    });
});

it("withholds preview bytes if media authorization changes during cache retrieval", async () => {
    const { client, catalog, preview } = fixture();
    catalog.authorizePreview
        .mockResolvedValueOnce(verified)
        .mockRejectedValueOnce(new CensorshipAdminError("STALE_INPUT"));
    preview.get.mockResolvedValueOnce(Buffer.from([0xff, 0xfb, 0, 0]));
    await client
        .get(`${root}/runs/run1/events/event1/preview?side=reference`)
        .set("Authorization", adminAuth)
        .expect(409)
        .expect("Content-Type", /application\/json/)
        .expect(({ body }) => expect(body.code).toBe("STALE_INPUT"));
    expect(catalog.authorizePreview).toHaveBeenCalledTimes(2);
    expect(preview.enqueue).not.toHaveBeenCalled();
});
