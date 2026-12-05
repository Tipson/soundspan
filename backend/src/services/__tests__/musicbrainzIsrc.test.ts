import {
    parseRecordingIdentityFromMetadataSearch,
    parseRecordingIsrcFromLookup,
    parseRecordingMbidFromIsrcLookup,
} from "../musicbrainzIdentity";

describe("MusicBrainz ISRC identity", () => {
    it("accepts one unambiguous recording MBID", () => {
        expect(
            parseRecordingMbidFromIsrcLookup({
                recordings: [{ id: "b9991644-7275-44db-bc43-fff6c6b4ce69" }],
            }),
        ).toBe("b9991644-7275-44db-bc43-fff6c6b4ce69");
    });

    it("rejects malformed and ambiguous ISRC mappings", () => {
        expect(
            parseRecordingMbidFromIsrcLookup({
                recordings: [
                    { id: "b9991644-7275-44db-bc43-fff6c6b4ce69" },
                    { id: "75c961c9-6e00-4861-9c9d-e6ca90d57342" },
                ],
            }),
        ).toBeNull();
        expect(parseRecordingMbidFromIsrcLookup({ recordings: [] })).toBeNull();
        expect(
            parseRecordingMbidFromIsrcLookup({ recordings: [{ id: "bad" }] }),
        ).toBeNull();
    });
});

describe("MusicBrainz metadata identity", () => {
    const studioMbid = "b9991644-7275-44db-bc43-fff6c6b4ce69";
    const liveMbid = "75c961c9-6e00-4861-9c9d-e6ca90d57342";

    const lambada = {
        id: "1019c109-fbd9-4e42-a734-a22935e0cf42",
        title: "Ламбада",
        score: 100,
        length: 198_000,
        isrcs: ["FR2X41704517"],
        "artist-credit": [{ name: "T-Fest" }, { name: "Скриптонит" }],
    };

    it("matches a guest in the source title to the MusicBrainz artist credit", () => {
        const page = { count: 1, recordings: [lambada] };
        expect(
            parseRecordingIdentityFromMetadataSearch(page, {
                title: "Ламбада (feat. Скриптонит)",
                artist: "T-Fest",
                duration: 199,
            }),
        ).toEqual({
            recordingMbid: lambada.id,
            isrc: "FR2X41704517",
            confidence: 0.96,
        });
        expect(
            parseRecordingIdentityFromMetadataSearch(page, {
                title: "Ламбада (feat. Другой артист)",
                artist: "T-Fest",
                duration: 199,
            }),
        ).toBeNull();
    });

    it("keeps a named guest distinct from a word at the end of the artist name", () => {
        expect(
            parseRecordingIdentityFromMetadataSearch(
                {
                    count: 1,
                    recordings: [
                        {
                            ...lambada,
                            title: "Song",
                            "artist-credit": [{ name: "The Midnight" }],
                        },
                    ],
                },
                {
                    title: "Song (feat. Midnight)",
                    artist: "The Midnight",
                    duration: 198,
                },
            ),
        ).toBeNull();
    });

    it("requires a guest moved out of a title to appear in the recording credits", () => {
        expect(
            parseRecordingIdentityFromMetadataSearch(
                {
                    count: 1,
                    recordings: [
                        {
                            ...lambada,
                            "artist-credit": [{ name: "T-Fest Скриптонит" }],
                        },
                    ],
                },
                {
                    title: "Ламбада (feat. Скриптонит)",
                    artist: "T-Fest",
                    duration: 199,
                },
            ),
        ).toBeNull();
    });

    it("keeps explicit lead and guest groups distinct when both titles name guests", () => {
        expect(
            parseRecordingIdentityFromMetadataSearch(
                {
                    count: 1,
                    recordings: [
                        {
                            ...lambada,
                            title: "Ламбада (feat. Гость)",
                            "artist-credit": [{ name: "T-Fest Скриптонит" }],
                        },
                    ],
                },
                {
                    title: "Ламбада (feat. Скриптонит & Гость)",
                    artist: "T-Fest",
                    duration: 199,
                },
            ),
        ).toBeNull();
    });

    it.each([
        { title: "Мой", candidate: { title: "Мои" }, count: 1 },
        {
            title: "Ламбада",
            candidate: { disambiguation: "radio edit" },
            count: 1,
        },
        {
            title: "Ламбада",
            candidate: { disambiguation: "single edit" },
            count: 1,
        },
        { title: "Ламбада", candidate: { length: undefined }, count: 1 },
        { title: "Ламбада", candidate: {}, count: 11 },
        { title: "Ламбада", candidate: {}, count: "11" },
        { title: "Ламбада", candidate: {}, count: undefined },
    ])(
        "rejects insufficient identity evidence for $title with $candidate and count $count",
        ({ title, candidate, count }) => {
            expect(
                parseRecordingIdentityFromMetadataSearch(
                    {
                        count,
                        recordings: [{ ...lambada, ...candidate }],
                    },
                    { title, artist: "T-Fest & Скриптонит", duration: 198 },
                ),
            ).toBeNull();
        },
    );

    it("accepts an exact artist/title/duration match and provider-noise suffix", () => {
        expect(
            parseRecordingIdentityFromMetadataSearch(
                {
                    count: 1,
                    recordings: [
                        {
                            id: studioMbid,
                            score: 100,
                            title: "Poker Face",
                            length: 214_000,
                            isrcs: ["US-UM7-08-24408"],
                            "artist-credit": [
                                { artist: { name: "Lady Gaga" } },
                            ],
                        },
                    ],
                },
                {
                    title: "Poker Face (Official Music Video)",
                    artist: "Lady Gaga",
                    duration: 214,
                },
            ),
        ).toEqual({
            recordingMbid: studioMbid,
            isrc: "USUM70824408",
            confidence: 0.96,
        });
    });

    it("uses duration to disambiguate otherwise identical recordings", () => {
        expect(
            parseRecordingIdentityFromMetadataSearch(
                {
                    count: 2,
                    recordings: [
                        {
                            id: studioMbid,
                            score: 100,
                            title: "Song",
                            length: 180_000,
                            "artist-credit": [{ name: "Artist" }],
                        },
                        {
                            id: liveMbid,
                            score: 100,
                            title: "Song",
                            length: 241_000,
                            "artist-credit": [{ name: "Artist" }],
                        },
                    ],
                },
                { title: "Song", artist: "Artist", duration: 180 },
            ),
        ).toEqual({
            recordingMbid: studioMbid,
            isrc: null,
            confidence: 0.94,
        });
    });

    it("rejects version mismatches and ambiguous recording rows", () => {
        expect(
            parseRecordingIdentityFromMetadataSearch(
                {
                    count: 1,
                    recordings: [
                        {
                            id: liveMbid,
                            score: 100,
                            title: "Song",
                            disambiguation: "live, 2024",
                            length: 180_000,
                            "artist-credit": [{ name: "Artist" }],
                        },
                    ],
                },
                { title: "Song", artist: "Artist", duration: 180 },
            ),
        ).toBeNull();

        expect(
            parseRecordingIdentityFromMetadataSearch(
                {
                    count: 2,
                    recordings: [
                        {
                            id: studioMbid,
                            score: 100,
                            title: "Song",
                            length: 180_000,
                            "artist-credit": [{ name: "Artist" }],
                        },
                        {
                            id: liveMbid,
                            score: 100,
                            title: "Song",
                            length: 181_000,
                            "artist-credit": [{ name: "Artist" }],
                        },
                    ],
                },
                { title: "Song", artist: "Artist", duration: 180 },
            ),
        ).toBeNull();
    });

    it("does not treat words containing live as a live-version marker", () => {
        expect(
            parseRecordingIdentityFromMetadataSearch(
                {
                    count: 1,
                    recordings: [
                        {
                            id: studioMbid,
                            score: 100,
                            title: "Deliver Us",
                            disambiguation: "live, 2024",
                            length: 180_000,
                            "artist-credit": [{ name: "Artist" }],
                        },
                    ],
                },
                { title: "Deliver Us", artist: "Artist", duration: 180 },
            ),
        ).toBeNull();
    });

    it("extracts one normalized ISRC from a recording lookup", () => {
        expect(
            parseRecordingIsrcFromLookup({
                id: studioMbid,
                isrcs: ["US-UM7-08-24408", "USUM70824408"],
            }),
        ).toBe("USUM70824408");
        expect(
            parseRecordingIsrcFromLookup({
                id: studioMbid,
                isrcs: ["USUM70824408", "GBAYE0601498"],
            }),
        ).toBeNull();
    });
});
