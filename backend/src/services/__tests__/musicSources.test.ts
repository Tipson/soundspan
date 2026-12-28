import { Readable } from "node:stream";
import { createMusicSourceResolver } from "../musicSources/resolver";
import { createMusicSourceFallback } from "../musicSources/fallback";
import { matchesRecording } from "../musicSources/matcher";
import { createMusicSourceAdapter } from "../musicSources/adapters";
import {
    MusicSourceError,
    type MusicSourceAdapter,
    type MusicSourceTrack,
} from "../musicSources/types";

const track: MusicSourceTrack = {
    provider: "yandex",
    id: "123",
    title: "Пьяная",
    artists: ["Папин Олимпос"],
    duration: 159,
    contentVersion: "explicit",
    preview: false,
};
const signal = () => new AbortController().signal;
function adapter(provider: "yandex" | "vk" = "yandex"): MusicSourceAdapter {
    return {
        provider,
        version: 1,
        enabled: true,
        search: jest.fn(async () => [{ ...track, provider }]),
        lookup: jest.fn(async () => ({ ...track, provider })),
        open: jest.fn(async () => ({
            status: 206,
            headers: {
                "content-type": "audio/mpeg",
                "content-range": "bytes 0-2/3",
                "content-length": "3",
                etag: '"version-one"',
            },
            data: Readable.from([Buffer.from("abc")]),
        })),
    };
}
describe("server music sources", () => {
    it("matches the exact recording and tolerates normal punctuation", () => {
        expect(matchesRecording(track, { ...track, title: "Пьяная!" })).toBe(
            true,
        );
    });
    const featured = {
        title: "Мацай (feat. Тони Раут)",
        artists: ["2rbina 2rista"],
        duration: 262,
        contentVersion: "unknown" as const,
        artistCredit: "primary" as const,
    };
    const vkCopy: MusicSourceTrack = {
        ...track,
        provider: "vk",
        id: "371745458_456414205",
        title: "Мацай",
        artists: ["2rbina 2rista feat. Тони Раут"],
        duration: 261,
    };
    it("matches a featured guest moved from the title into VK credits", () => {
        expect(matchesRecording(featured, vkCopy)).toBe(true);
    });
    it.each([
        [["2rbina 2rista", "Тони Раут"], true],
        [["2rbina 2rista", "Другой"], false],
        [["2rbina 2rista"], false],
    ] as const)(
        "checks separate Yandex guest credits %j",
        (artists, expected) => {
            expect(
                matchesRecording(featured, {
                    ...vkCopy,
                    provider: "yandex",
                    artists: [...artists],
                }),
            ).toBe(expected);
        },
    );
    it("preserves full credits repeated in a featured title", () => {
        const full = {
            ...track,
            title: featured.title,
            artists: ["2rbina 2rista", "Тони Раут"],
        };
        expect(matchesRecording(full, full)).toBe(true);
    });
    it("opens the VK recording for the featured YouTube title", async () => {
        const source = adapter("vk");
        source.search = async () => [vkCopy];
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        const lease = await resolver.resolve("a", featured, signal());
        expect(source.open).toHaveBeenCalledWith(
            vkCopy.id,
            { range: "bytes=0-0" },
            expect.any(AbortSignal),
        );
        expect(lease?.provider).toBe("vk");
    });
    it.each<Partial<MusicSourceTrack>>([
        { artists: featured.artists },
        { artists: ["2rbina 2rista ft. Другой"] },
        { artists: ["Другой feat. Тони Раут"] },
        { artists: ["2rbina 2rista feat. Тони Раут & Другой"] },
        { title: "Мацай (feat. Другой)" },
        { title: "Мацай (Remix)" },
        { title: "Мацай (Live)" },
        { duration: 270 },
        { contentVersion: "clean" },
    ])("rejects a conflicting featured recording: %j", (overrides) => {
        expect(matchesRecording(featured, { ...vkCopy, ...overrides })).toBe(
            false,
        );
    });
    it("does not add a featured guest to a solo request", () => {
        const solo = { ...featured, title: vkCopy.title };
        expect(matchesRecording(solo, vkCopy)).toBe(false);
        expect(matchesRecording(solo, { ...vkCopy, ...featured })).toBe(false);
    });
    it.each([
        ["Мацай [ft. Тони Раут]", "Мацай feat. Toni Raut", featured.artists],
        ["Мацай ft. Тони Раут", "Мацай", ["2rbina 2rista, Тони Раут"]],
        [
            "Мацай (ft. Тони Раут & Гость)",
            "Мацай",
            ["2rbina 2rista ft. Гость, Тони Раут"],
        ],
    ] as const)("matches all guest credits for %s", (title, other, artists) => {
        expect(
            matchesRecording(
                { ...featured, title },
                { ...vkCopy, title: other, artists: [...artists] },
            ),
        ).toBe(true);
    });
    const lambada = {
        ...track,
        title: "Lambada",
        artists: ["N1NT3ND0"],
        duration: 206,
        contentVersion: "unknown" as const,
    };
    it.each([
        ["Lambada", "Ламбада"],
        ["Ламбада", "Lambada"],
    ])("matches %s to %s without an ISRC", (title, otherTitle) => {
        expect(
            matchesRecording(
                { ...lambada, title },
                { ...lambada, title: otherTitle },
            ),
        ).toBe(true);
    });
    it("matches cross-script artist credits, including a VK primary artist", () => {
        const wanted = { ...lambada, artists: ["Agata Kristi"] };
        const copy = {
            ...lambada,
            title: "Ламбада",
            artists: ["Агата Кристи"],
        };
        expect(matchesRecording(wanted, copy)).toBe(true);
        expect(matchesRecording(copy, wanted)).toBe(true);
        expect(
            matchesRecording(
                { ...wanted, artistCredit: "primary" },
                { ...copy, provider: "vk", artists: ["Агата Кристи, Гость"] },
            ),
        ).toBe(true);
    });
    it.each<Partial<MusicSourceTrack>>([
        { title: "Ламбада (Live)" },
        { title: "Ламбада (Ремикс)" },
        { title: "Ламбада (Без цензуры)" },
        { contentVersion: "clean" },
        { duration: 223 },
        { artists: ["Другой"] },
        { artists: ["N1NT3NDO"] },
    ])(
        "rejects a cross-script candidate with mismatched metadata: %j",
        (overrides) => {
            expect(
                matchesRecording(lambada, {
                    ...lambada,
                    title: "Ламбада",
                    ...overrides,
                }),
            ).toBe(false);
        },
    );
    it("does not collapse two different Cyrillic titles to the same Latin spelling", () => {
        expect(
            matchesRecording(
                { ...lambada, title: "Брат" },
                { ...lambada, title: "Брать" },
            ),
        ).toBe(false);
    });
    it("matches reordered full credits without ignoring or reusing an artist", () => {
        const wanted = { ...lambada, artists: ["Агата Кристи", "Гость"] };
        const copy = { ...lambada, artists: ["Гость", "Agata Kristi"] };
        expect(matchesRecording(wanted, copy)).toBe(true);
        expect(
            matchesRecording(wanted, { ...copy, artists: ["Agata Kristi"] }),
        ).toBe(false);
        expect(
            matchesRecording(wanted, {
                ...copy,
                artists: ["Agata Kristi", "Agata Kristi"],
            }),
        ).toBe(false);
    });
    it.each([
        { provider: "yandex" as const, artists: ["Папин Олимпос", "Гость"] },
        { provider: "vk" as const, artists: ["Папин Олимпос, Гость"] },
        { provider: "vk" as const, artists: ["Папин Олимпос & Гость"] },
    ])(
        "recognizes extra catalog credits for a YouTube lead artist ($provider)",
        (credits) => {
            const wanted = { ...track, artistCredit: "primary" as const };
            expect(matchesRecording(track, { ...track, ...credits })).toBe(
                false,
            );
            expect(matchesRecording(wanted, { ...track, ...credits })).toBe(
                true,
            );
            expect(
                matchesRecording(wanted, {
                    ...track,
                    ...credits,
                    title: "Пьяная (Remix)",
                }),
            ).toBe(false);
            expect(
                matchesRecording(wanted, {
                    ...track,
                    ...credits,
                    duration: 150,
                }),
            ).toBe(false);
            expect(
                matchesRecording(wanted, {
                    ...track,
                    ...credits,
                    artists: ["Другой", "Папин Олимпос"],
                }),
            ).toBe(false);
        },
    );

    it.each([
        "live",
        "remix",
        "karaoke",
        "cover",
        "sped up",
        "slowed",
        "remaster",
    ])("rejects an unsolicited %s version", (version) => {
        expect(
            matchesRecording(track, { ...track, title: `Пьяная (${version})` }),
        ).toBe(false);
    });
    it("rejects clean, preview, wrong artist and different duration", () => {
        expect(
            matchesRecording(track, { ...track, contentVersion: "clean" }),
        ).toBe(false);
        expect(matchesRecording(track, { ...track, preview: true })).toBe(
            false,
        );
        expect(matchesRecording(track, { ...track, artists: ["Другой"] })).toBe(
            false,
        );
        expect(matchesRecording(track, { ...track, duration: 210 })).toBe(
            false,
        );
        expect(
            matchesRecording(track, { ...track, contentVersion: "unknown" }),
        ).toBe(false);
    });
    it("does not let an ISRC bypass version, duration or preview checks", () => {
        const withIsrc = { ...track, isrc: "RUA012600001" };
        expect(
            matchesRecording(withIsrc, {
                ...withIsrc,
                contentVersion: "unknown",
            }),
        ).toBe(true);
        expect(
            matchesRecording(withIsrc, {
                ...withIsrc,
                contentVersion: "clean",
            }),
        ).toBe(false);
        expect(matchesRecording(withIsrc, { ...withIsrc, preview: true })).toBe(
            false,
        );
    });
    it.each([
        ["2011 Remaster", "2024 Remaster"],
        ["Alpha Remix", "Beta Remix"],
        ["Live at Wembley", "Live at Madison Square Garden"],
        ["Piano Instrumental", "Guitar Instrumental"],
    ])("keeps %s separate from %s despite the same ISRC", (wanted, other) => {
        const original = {
            ...track,
            title: `Song (${wanted})`,
            isrc: "RUA012600001",
        };
        expect(
            matchesRecording(original, {
                ...original,
                title: `Song (${other})`,
            }),
        ).toBe(false);
    });
    it("matches the same named version with ordinary punctuation and case", () => {
        const original = {
            ...track,
            title: "Song (Alpha Remix)",
            isrc: "RUA012600001",
        };
        expect(
            matchesRecording(original, {
                ...original,
                title: "SONG — Alpha Remix!",
            }),
        ).toBe(true);
    });
    it("does not open a wrong named version returned as the only ISRC match", async () => {
        const wanted = {
            ...track,
            title: "Song (Alpha Remix)",
            isrc: "RUA012600001",
        };
        const source = adapter();
        source.search = jest.fn(async () => [
            { ...wanted, title: "Song (Beta Remix)" },
        ]);
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        expect(await resolver.resolve("a", wanted, signal())).toBeNull();
        expect(source.open).not.toHaveBeenCalled();
        expect(resolver.health().leases).toBe(0);
    });
    it("tries the exact backup after rejecting a different remaster year", async () => {
        const wanted = {
            ...track,
            title: "Song (2024 Remaster)",
            isrc: "RUA012600001",
        };
        const wrong = adapter();
        wrong.search = jest.fn(async () => [
            { ...wanted, title: "Song (2011 Remaster)" },
        ]);
        const backup = adapter("vk");
        backup.search = jest.fn(async () => [
            { ...wanted, provider: "vk" as const, id: "-12_34" },
        ]);
        const resolver = createMusicSourceResolver({
            connections: async () => [wrong, backup],
        });
        const lease = await resolver.resolve("a", wanted, signal());
        expect(lease?.provider).toBe("vk");
        expect(wrong.open).not.toHaveBeenCalled();
        expect(backup.open).toHaveBeenCalledWith(
            "-12_34",
            { range: "bytes=0-0" },
            expect.any(AbortSignal),
        );
    });
    it("shares the service connection but binds each lease to its Soundspan user", async () => {
        const source = adapter();
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        const a = await resolver.resolve("a", track, signal());
        const b = await resolver.resolve("b", track, signal());
        expect(a!.leaseId).not.toBe(b!.leaseId);
        (source.open as jest.Mock).mockClear();
        await expect(
            resolver.open("b", a!.leaseId, {}, signal()),
        ).rejects.toMatchObject({ code: "not_found" });
        expect(source.open).not.toHaveBeenCalled();
        const stream = await resolver.open(
            "a",
            a!.leaseId,
            { range: "bytes=1-2" },
            signal(),
        );
        expect(source.open).toHaveBeenCalledWith(
            "123",
            { range: "bytes=1-2", ifRange: '"version-one"' },
            expect.any(AbortSignal),
        );
        stream.data.destroy();
        expect(JSON.stringify(a)).not.toMatch(/https:|token|credential/);
    });
    it("hands the opened response to the first matching GET without reopening the provider", async () => {
        const source = adapter("vk");
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        const request = { range: "bytes=0-2" };
        const selection = new AbortController();
        const playback = await resolver.resolve(
            "owner",
            track,
            selection.signal,
            undefined,
            undefined,
            request,
        );
        expect(playback).not.toBeNull();
        selection.abort();
        const stream = await resolver.open(
            "owner",
            playback!.leaseId,
            request,
            signal(),
        );
        const bytes: Buffer[] = [];
        for await (const chunk of stream.data) bytes.push(chunk);
        expect(Buffer.concat(bytes).toString()).toBe("abc");
        expect(source.open).toHaveBeenCalledTimes(1);
        expect(source.open).toHaveBeenCalledWith(
            track.id,
            request,
            expect.any(AbortSignal),
        );
    });
    it("starts YouTube fallback when the catalog serves a zero-start open range as a full response", async () => {
        const source = adapter("vk");
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        const response = {
            status: 200,
            headers: { etag: '"version-one"', "content-length": "3" },
            data: Readable.from([Buffer.from("abc")], { objectMode: false }),
        };
        jest.mocked(source.open).mockImplementation(async (_id, request) =>
            request.range === "bytes=0-0"
                ? {
                      status: 206,
                      headers: {
                          etag: '"version-one"',
                          "content-range": "bytes 0-0/3",
                          "content-length": "1",
                      },
                      data: Readable.from([Buffer.from("a")]),
                  }
                : response,
        );
        // The metadata resolve already finds this exact recording.
        await expect(
            resolver.resolve("owner", track, signal()),
        ).resolves.toMatchObject({ provider: "vk" });

        const fallback = createMusicSourceFallback({
            raceInitialSources: true,
            recording: async () => track,
            resolve: (userId, recording, attempt, request) =>
                resolver.resolve(
                    userId,
                    recording,
                    attempt,
                    undefined,
                    undefined,
                    request,
                ),
        });
        const request = { range: "bytes=0-" };
        const selected = await fallback.acquire({
            userId: "owner",
            videoId: "Abcdef12345",
            sessionId: "00000000-0000-4000-8000-000000000001",
            range: request.range,
            initialRequest: request,
            signal: signal(),
            original: async () => {
                throw Object.assign(new Error("YouTube unavailable"), {
                    response: { status: 503 },
                });
            },
        });
        expect(selected).toEqual({
            redirect: expect.stringMatching(/^\/api\/music-sources\/leases\//),
        });
        const lease = (selected as { redirect: string }).redirect.split("/")[4];
        const opened = await resolver.open("owner", lease, request, signal());
        expect(opened.status).toBe(200);
        const bytes: Buffer[] = [];
        for await (const chunk of opened.data) bytes.push(chunk);
        expect(Buffer.concat(bytes).toString()).toBe("abc");
        expect(source.open).toHaveBeenCalledTimes(2);
    });
    it.each(["bytes=0-0", "bytes=1-"])(
        "does not prepare a full response for a partial request (%s)",
        async (range) => {
            const source = adapter("vk");
            const response = {
                status: 200,
                headers: { etag: '"version-one"', "content-length": "3" },
                data: Readable.from([Buffer.from("abc")]),
            };
            jest.mocked(source.open).mockResolvedValueOnce(response);
            const resolver = createMusicSourceResolver({
                connections: async () => [source],
            });
            await expect(
                resolver.resolve(
                    "owner",
                    track,
                    signal(),
                    undefined,
                    undefined,
                    { range },
                ),
            ).resolves.toBeNull();
            expect(response.data.destroyed).toBe(true);
        },
    );
    it("closes a response retained by a race that loses to another source", async () => {
        const source = adapter("vk");
        const response = {
            status: 206,
            headers: { etag: '"original"', "content-range": "bytes 0-2/3" },
            data: Readable.from([Buffer.from("abc")]),
        };
        jest.mocked(source.open).mockResolvedValueOnce(response);
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        const playback = await resolver.resolve(
            "owner",
            track,
            signal(),
            undefined,
            undefined,
            { range: "bytes=0-2" },
        );
        expect(response.data.destroyed).toBe(false);
        resolver.discardLease("owner", playback!.leaseId);
        expect(response.data.destroyed).toBe(true);
        await expect(
            resolver.open("owner", playback!.leaseId, {}, signal()),
        ).rejects.toMatchObject({ code: "not_found" });
    });
    it("prefers the exact artist credit over another plausible catalog result", async () => {
        const source = adapter("vk");
        const variant = {
            ...track,
            provider: "vk" as const,
            id: "1_2",
            artists: ["Папин Олимпос & Гость"],
        };
        const closest = { ...track, provider: "vk" as const, id: "1_3" };
        source.search = jest.fn(async () => [variant, closest]);
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        await expect(
            resolver.resolve(
                "a",
                { ...track, artistCredit: "primary" },
                signal(),
            ),
        ).resolves.toMatchObject({ provider: "vk" });
        expect(source.open).toHaveBeenCalledWith(
            "1_3",
            { range: "bytes=0-0" },
            expect.any(AbortSignal),
        );
    });
    it("selects the same Money Rain duplicate regardless of VK ordering", async () => {
        const source = adapter("vk");
        const wanted = {
            ...track,
            provider: source.provider,
            title: "Money Rain",
            duration: 156,
        };
        const results = [
            { ...wanted, id: "1_2", duration: 155 },
            { ...wanted, id: "1_1", duration: 157 },
            { ...wanted, id: "1_0", title: "Money Rain (Live)" },
        ];
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        for (const order of [results, [...results].reverse()]) {
            source.search = async () => order;
            await expect(
                resolver.resolve("a", wanted, signal()),
            ).resolves.toMatchObject({ provider: "vk" });
            expect(source.open).toHaveBeenLastCalledWith(
                "1_1",
                { range: "bytes=0-0" },
                expect.any(AbortSignal),
            );
        }
    });
    it.each(["15-", "01. "])(
        "accepts only a numbered copy in tolerance: %s",
        (prefix) => {
            const wanted = {
                ...track,
                title: "Пошло Всё В Жопу, Сяду На Коня",
                duration: 120,
            };
            const copy = {
                ...wanted,
                title: prefix + wanted.title,
                duration: 119,
            };
            expect(matchesRecording(wanted, copy)).toBe(true);
            expect(matchesRecording(wanted, { ...wanted, duration: 116 })).toBe(
                false,
            );
            expect(
                matchesRecording(wanted, { ...copy, contentVersion: "clean" }),
            ).toBe(false);
            expect(
                matchesRecording(wanted, { ...copy, artists: ["Другой"] }),
            ).toBe(false);
        },
    );
    it.each(["2024-", "15 ", "00-", "01.", "1-"])(
        "preserves non-track prefixes: %s",
        (prefix) => {
            expect(
                matchesRecording(track, {
                    ...track,
                    title: prefix + track.title,
                }),
            ).toBe(false);
        },
    );
    it("does not break a tie across different guest credits", async () => {
        const source = adapter("vk");
        source.search = async () =>
            ["A", "B"].map((id) => ({
                ...track,
                provider: source.provider,
                id,
                artists: [`${track.artists[0]} & ${id}`],
            }));
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        expect(
            await resolver.resolve(
                "a",
                { ...track, artistCredit: "primary" },
                signal(),
            ),
        ).toBeNull();
        expect(source.open).not.toHaveBeenCalled();
    });
    it("reports empty, rejected and conflicting results without opening them", async () => {
        const source = adapter();
        const wanted = {
            ...track,
            title: "Без даты",
            duration: 195,
            contentVersion: "unknown" as const,
        };
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        const cases: [string, MusicSourceTrack[]][] = [
            ["empty", []],
            [
                "rejected",
                [
                    { ...wanted, duration: 210 },
                    { ...wanted, id: "124", title: "Без даты (Remix)" },
                ],
            ],
            [
                "ambiguous",
                [
                    wanted,
                    { ...wanted, id: "124" },
                    { ...wanted, id: "125", contentVersion: "explicit" },
                ],
            ],
            [
                "ambiguous",
                [
                    { ...wanted, isrc: "A" },
                    { ...wanted, id: "124", isrc: "B" },
                ],
            ],
        ];
        for (const [reason, results] of cases) {
            source.search = async () => results;
            expect(await resolver.resolve("a", wanted, signal())).toBeNull();
            expect(resolver.health().usage.providers.yandex).toMatchObject({
                lastNoMatch: reason,
            });
        }
        expect(source.open).not.toHaveBeenCalled();
    });
    it("falls back after a challenge and prevents subsequent requests hammering that source", async () => {
        const failed = adapter();
        failed.search = jest.fn(async () => {
            throw new MusicSourceError("provider_challenge");
        });
        const backup = adapter("vk");
        const resolver = createMusicSourceResolver({
            connections: async () => [failed, backup],
        });
        expect((await resolver.resolve("a", track, signal()))!.provider).toBe(
            "vk",
        );
        expect((await resolver.resolve("b", track, signal()))!.provider).toBe(
            "vk",
        );
        expect(failed.search).toHaveBeenCalledTimes(1);
    });
    it("rejects expired and revoked credentials before opening the stream", async () => {
        let now = 0;
        const source = adapter();
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
            now: () => now,
        });
        const a = await resolver.resolve("a", track, signal());
        source.version = 2;
        await expect(
            resolver.open("a", a!.leaseId, {}, signal()),
        ).rejects.toMatchObject({ code: "lease_expired" });
        const b = await resolver.resolve("a", track, signal());
        now = 3_600_001;
        (source.open as jest.Mock).mockClear();
        await expect(
            resolver.open("a", b!.leaseId, {}, signal()),
        ).rejects.toMatchObject({ code: "lease_expired" });
        expect(source.open).not.toHaveBeenCalled();
    });
    it("does not start provider work for an aborted request", async () => {
        const source = adapter();
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        const c = new AbortController();
        c.abort();
        await expect(
            resolver.resolve("a", track, c.signal),
        ).rejects.toBeDefined();
        expect(source.search).not.toHaveBeenCalled();
    });
    it("caps active streams and releases a slot when the client disconnects", async () => {
        const source = adapter();
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
            maxStreams: 1,
        });
        const a = await resolver.resolve("a", track, signal());
        const opened = await resolver.open("a", a!.leaseId, {}, signal());
        await expect(
            resolver.open("a", a!.leaseId, {}, signal()),
        ).rejects.toMatchObject({ code: "busy" });
        opened.data.destroy();
        await new Promise(setImmediate);
        const next = await resolver.open("a", a!.leaseId, {}, signal());
        next.data.destroy();
    });
    it("falls back when search succeeds but audio is unavailable", async () => {
        const first = adapter();
        first.open = jest.fn(async () => {
            throw new MusicSourceError("entitlement_required");
        });
        const resolver = createMusicSourceResolver({
            connections: async () => [first, adapter("vk")],
        });
        expect((await resolver.resolve("a", track, signal()))!.provider).toBe(
            "vk",
        );
    });
    it("keeps another user's full recording playable after a preview-only recording", async () => {
        const json = jest.fn(async (url: string) => {
            if (url.includes("/search?")) {
                const restricted = new URL(url).searchParams
                    .get("text")!
                    .includes("Restricted");
                return {
                    result: {
                        tracks: {
                            results: [
                                {
                                    id: restricted ? "1" : "2",
                                    title: restricted
                                        ? "Restricted"
                                        : "Available",
                                    artists: [{ name: "Artist" }],
                                    durationMs: 180000,
                                    available: true,
                                },
                            ],
                        },
                    },
                };
            }
            return {
                result: [
                    {
                        codec: "mp3",
                        bitrateInKbps: 192,
                        preview: url.includes("/tracks/1/"),
                        downloadInfoUrl: "https://storage.mds.yandex.net/info",
                    },
                ],
            };
        });
        const source = createMusicSourceAdapter("yandex", "fixture-secret", 1, {
            json,
            text: async () =>
                "<download-info><host>storage.mds.yandex.net</host><path>/abc</path><ts>123</ts><s>xyz</s></download-info>",
            stream: async () => ({
                status: 206,
                headers: {
                    "content-type": "audio/mpeg",
                    "content-range": "bytes 0-0/100",
                    etag: '"fixture"',
                },
                data: Readable.from([Buffer.from("a")]),
            }),
        });
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        const wanted = {
            artists: ["Artist"],
            duration: 180,
            contentVersion: "unknown" as const,
        };
        expect(
            await resolver.resolve(
                "a",
                { ...wanted, title: "Restricted" },
                signal(),
            ),
        ).toBeNull();
        const result = await resolver.resolve(
            "b",
            { ...wanted, title: "Available" },
            signal(),
        );
        expect(result?.provider).toBe("yandex");
        expect(resolver.health().circuits).toEqual([]);
        expect(
            json.mock.calls.filter(([url]) => url.includes("/search?")),
        ).toHaveLength(2);
    });
    it.each([
        "auth_required",
        "entitlement_required",
        "rate_limit",
        "provider_challenge",
    ] as const)(
        "retains the connection circuit for a real %s failure",
        async (code) => {
            const source = adapter();
            source.search = jest.fn(async () => {
                throw new MusicSourceError(code);
            });
            const resolver = createMusicSourceResolver({
                connections: async () => [source],
            });
            expect(await resolver.resolve("a", track, signal())).toBeNull();
            expect(await resolver.resolve("b", track, signal())).toBeNull();
            expect(source.search).toHaveBeenCalledTimes(1);
            expect(resolver.health().circuits[0]).toMatchObject({
                connection: "yandex:1",
                code,
            });
        },
    );
    it("rejects a changed representation on seek instead of mixing bytes", async () => {
        const source = adapter();
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        const lease = await resolver.resolve("a", track, signal());
        source.open = jest.fn(async () => ({
            status: 206,
            headers: {
                "content-type": "audio/mpeg",
                "content-range": "bytes 1-2/3",
                etag: '"changed"',
            },
            data: Readable.from(["xx"]),
        }));
        await expect(
            resolver.open(
                "a",
                lease!.leaseId,
                { range: "bytes=1-2" },
                signal(),
            ),
        ).rejects.toMatchObject({ code: "lease_expired" });
    });
    it("rejects explicit markers mislabeled as unknown", () => {
        const original = { ...track, isrc: "RUA012600001" };
        expect(
            matchesRecording(original, {
                ...original,
                title: "Пьяная (clean)",
                contentVersion: "unknown",
            }),
        ).toBe(false);
        expect(
            matchesRecording(original, {
                ...original,
                title: "Пьяная (цензура)",
                contentVersion: "unknown",
            }),
        ).toBe(false);
    });
    it("lets diagnostics constrain the provider instead of testing another source", async () => {
        const first = adapter();
        const resolver = createMusicSourceResolver({
            connections: async () => [first, adapter("vk")],
        });
        expect(
            (await resolver.resolve("a", track, signal(), "vk"))!.provider,
        ).toBe("vk");
        expect(first.search).not.toHaveBeenCalled();
    });
    it("immediately cancels active and in-flight streams when an administrator revokes a source", async () => {
        const source = adapter();
        const resolver = createMusicSourceResolver({
            connections: async () => [source],
        });
        const lease = await resolver.resolve("a", track, signal());
        const current = await resolver.open("a", lease!.leaseId, {}, signal());
        resolver.revokeProvider("yandex");
        expect(current.data.destroyed).toBe(true);
        await expect(
            resolver.open("a", lease!.leaseId, {}, signal()),
        ).rejects.toMatchObject({ code: "not_found" });
        await new Promise(setImmediate);
        expect(resolver.health().activeStreams).toEqual({});
    });
});
