process.env.SETTINGS_ENCRYPTION_KEY =
    process.env.SETTINGS_ENCRYPTION_KEY || "12345678901234567890123456789012";

const mockPrisma = {
    $transaction: jest.fn(),
    track: {
        findMany: jest.fn(),
    },
    userSettings: {
        findUnique: jest.fn(),
    },
    playlist: {
        create: jest.fn(),
        findUnique: jest.fn(),
        upsert: jest.fn(),
    },
    playlistItem: {
        createMany: jest.fn(),
    },
    trackTidal: {
        upsert: jest.fn(),
        findMany: jest.fn(),
    },
    trackYtMusic: {
        upsert: jest.fn(),
        findMany: jest.fn(),
    },
    trackMapping: {
        create: jest.fn(),
    },
};

const mockLogger: Record<string, jest.Mock> = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
};
mockLogger.child.mockReturnValue(mockLogger);

const mockSpotifyService = {
    parseUrl: jest.fn(),
    getPlaylistForImport: jest.fn(),
};
const mockDeezerService = {
    getPlaylistForImport: jest.fn(),
};

const mockYtMusicService = {
    getSong: jest.fn(),
    findMatchesForAlbum: jest.fn(),
    getPlaylistForImport: jest.fn(),
    restoreOAuthWithCredentials: jest.fn(),
};

const mockGetSystemSettings = jest.fn();
const mockYandexJson = jest.fn();
jest.mock("../musicSources/transport", () => ({
    musicSourceHttp: { json: mockYandexJson },
}));

const mockTrackMappingService = {
    upsertTrackYtMusic: jest.fn(),
    createMapping: jest.fn(),
};
const mockCanonicalIdentityResolver = {
    resolveProviderTrack: jest.fn(),
};
const mockPersistImportedProviderIdentity = jest.fn();

jest.mock("../../utils/db", () => ({ prisma: mockPrisma }));
jest.mock("../../utils/logger", () => ({ logger: mockLogger }));
jest.mock("../spotify", () => ({ spotifyService: mockSpotifyService }));
jest.mock("../deezer", () => ({ deezerService: mockDeezerService }));
jest.mock("../youtubeMusic", () => ({ ytMusicService: mockYtMusicService }));
jest.mock("../trackMappingService", () => ({
    trackMappingService: mockTrackMappingService,
}));
jest.mock("../recommendations/canonicalIdentity", () => ({
    canonicalIdentityResolver: mockCanonicalIdentityResolver,
}));
jest.mock("../recommendations/durableIdentityPersistence", () => ({
    persistImportedProviderIdentity: mockPersistImportedProviderIdentity,
}));
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: mockGetSystemSettings,
}));

import {
    playlistImportService,
    type PlaylistImportProgressEvent,
} from "../playlistImportService";
import { parseImportDraftUpload } from "../importDraftParser";
import { DeezerPlaylistImportError } from "../deezerPlaylistImport";

describe("read-only uploaded draft matching", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockPrisma.track.findMany.mockResolvedValue([]);
        mockYtMusicService.findMatchesForAlbum.mockResolvedValue([
            { videoId: "draft_video", title: "Provider title", duration: 100 },
        ]);
        mockYtMusicService.getSong.mockResolvedValue({
            videoId: "draft_video",
            title: "Provider title",
            artist: "Provider artist",
            duration: 100,
        });
    });
    it("returns provider-verified preview metadata without namespace or collection writes", async () => {
        const draft = parseImportDraftUpload({
            format: "text",
            content: "Untrusted artist - Input title",
        });
        const rows = await playlistImportService.matchDraftTracks(
            draft.entries,
        );
        expect(rows).toEqual([
            expect.objectContaining({
                source: "youtube",
                videoId: "draft_video",
                title: "Provider title",
                artist: "Provider artist",
                confidence: 85,
            }),
        ]);
        expect(
            mockTrackMappingService.upsertTrackYtMusic,
        ).not.toHaveBeenCalled();
        expect(mockPrisma.trackYtMusic.upsert).not.toHaveBeenCalled();
        expect(mockPrisma.playlist.create).not.toHaveBeenCalled();
    });
    it("does not fuzzy-rematch a missing explicit local reference", async () => {
        const draft = parseImportDraftUpload({
            format: "text",
            content: "library:missing\tArtist\tTitle",
        });
        expect(
            await playlistImportService.matchDraftTracks(draft.entries),
        ).toEqual([{ source: "unresolved", confidence: 0 }]);
        expect(mockYtMusicService.findMatchesForAlbum).not.toHaveBeenCalled();
    });
    it("rejects a mismatching provider song identity and retains its original position", async () => {
        mockYtMusicService.getSong.mockResolvedValue({
            videoId: "different",
            title: "Other",
            artist: "Artist",
        });
        const draft = parseImportDraftUpload({
            format: "text",
            content: "Artist - Title",
        });
        expect(
            await playlistImportService.matchDraftTracks(draft.entries),
        ).toEqual([{ source: "unresolved", confidence: 0 }]);
    });
});

describe("PlaylistImportService", () => {
    beforeEach(() => {
        jest.resetAllMocks();
        mockLogger.child.mockReturnValue(mockLogger);
        mockPrisma.$transaction.mockImplementation(async (callback: any) =>
            callback(mockPrisma),
        );
        // track.findMany serves two roles:
        // 1. Local library candidates (select includes filePath/album) → returns []
        // 2. ID validation (where.id.in pattern) → returns matching stubs
        mockPrisma.track.findMany.mockImplementation(async (args: any) => {
            if (args?.where?.id?.in) {
                return (args.where.id.in as string[]).map((id: string) => ({
                    id,
                }));
            }
            return []; // local library candidates: empty by default
        });
        mockPrisma.userSettings.findUnique.mockResolvedValue(null);
        mockGetSystemSettings.mockResolvedValue({
            ytMusicClientId: null,
            ytMusicClientSecret: null,
        });
        mockPrisma.playlist.create.mockResolvedValue({ id: "playlist_1" });
        mockPrisma.playlist.findUnique.mockResolvedValue(null);
        mockPrisma.playlist.upsert.mockResolvedValue({ id: "playlist_1" });
        mockPrisma.playlistItem.createMany.mockImplementation(
            async ({ data }: { data: unknown[] }) => ({ count: data.length }),
        );
        mockTrackMappingService.createMapping.mockResolvedValue({
            id: "mapping_1",
        });
        mockCanonicalIdentityResolver.resolveProviderTrack.mockResolvedValue({
            id: "canonical_1",
            canonicalKey: "isrc:DUPLICATEISRC",
        });
        // Default: ID validation returns all referenced IDs as existing
        // track.findMany is also used for local library candidates (returns [])
        // so only return stubs when the where.id.in pattern is used
        mockPrisma.trackYtMusic.findMany.mockImplementation(
            async (args: any) => {
                const ids = args?.where?.id?.in || [];
                return ids.map((id: string) => ({ id }));
            },
        );
        mockPrisma.trackTidal.findMany.mockImplementation(async (args: any) => {
            const ids = args?.where?.id?.in || [];
            return ids.map((id: string) => ({ id }));
        });
    });

    describe("parseSourceUrl", () => {
        it.each([
            [
                "https://music.yandex.ru/users/music.fan/playlists/123?utm_source=share",
                "music.fan:123",
            ],
            [
                "music.yandex.com/users/music-fan/playlists/00123/",
                "music-fan:123",
            ],
            [
                "https://music.yandex.ru/playlists/4afe6e2d-8e90-48ee-89fd-d8e73e9a797a",
                "4afe6e2d-8e90-48ee-89fd-d8e73e9a797a",
            ],
            [
                "https://music.yandex.ru/playlists/ar.4afe6e2d-8e90-48ee-89fd-d8e73e9a797a",
                "ar.4afe6e2d-8e90-48ee-89fd-d8e73e9a797a",
            ],
        ])("recognizes Yandex playlist %s", (url, id) => {
            expect(playlistImportService.parseSourceUrl(url)).toEqual({
                source: "yandex",
                id,
            });
        });
        it.each([
            "https://music.yandex.ru.evil.test/users/fan/playlists/123",
            "https://evil.test/playlists/4afe6e2d-8e90-48ee-89fd-d8e73e9a797a",
            "ftp://music.yandex.ru/users/fan/playlists/123",
            "https://secret@music.yandex.ru/users/fan/playlists/123",
            "https://music.yandex.ru:8443/users/fan/playlists/123",
            "https://music.yandex.ru/users/%2e%2e%2fsecret/playlists/123",
            "https://music.yandex.ru/users/fan/playlists/123/extra",
            "https://music.yandex.ru/playlists/not-a-uuid",
        ])("rejects an unsafe or invalid Yandex URL %s", (url) => {
            expect(playlistImportService.parseSourceUrl(url)).toBeNull();
        });
        it("parses Spotify playlist URL", () => {
            mockSpotifyService.parseUrl.mockReturnValueOnce({
                type: "playlist",
                id: "abc123",
            });

            const result = playlistImportService.parseSourceUrl(
                "https://open.spotify.com/playlist/abc123",
            );

            expect(result).toEqual({ source: "spotify", id: "abc123" });
        });

        it("parses Spotify playlist URI", () => {
            mockSpotifyService.parseUrl.mockReturnValueOnce({
                type: "playlist",
                id: "abc123",
            });

            const result = playlistImportService.parseSourceUrl(
                "spotify:playlist:abc123",
            );

            expect(result).toEqual({ source: "spotify", id: "abc123" });
        });

        it("parses scheme-less Spotify playlist URL", () => {
            mockSpotifyService.parseUrl.mockReturnValueOnce({
                type: "playlist",
                id: "abc123",
            });

            const result = playlistImportService.parseSourceUrl(
                "open.spotify.com/playlist/abc123",
            );

            expect(result).toEqual({ source: "spotify", id: "abc123" });
        });

        it("parses Deezer playlist URL", () => {
            mockSpotifyService.parseUrl.mockReturnValueOnce(null);

            const result = playlistImportService.parseSourceUrl(
                "https://www.deezer.com/en/playlist/12345",
            );

            expect(result).toEqual({ source: "deezer", id: "12345" });
        });

        it("parses YouTube Music playlist URL", () => {
            mockSpotifyService.parseUrl.mockReturnValueOnce(null);

            const result = playlistImportService.parseSourceUrl(
                "https://music.youtube.com/playlist?list=PLtest123",
            );

            expect(result).toEqual({ source: "youtube", id: "PLtest123" });
        });

        it("parses regular YouTube playlist URL", () => {
            mockSpotifyService.parseUrl.mockReturnValueOnce(null);

            const result = playlistImportService.parseSourceUrl(
                "https://www.youtube.com/playlist?list=PLtest456",
            );

            expect(result).toEqual({ source: "youtube", id: "PLtest456" });
        });

        it("parses mobile YouTube playlist URL", () => {
            mockSpotifyService.parseUrl.mockReturnValueOnce(null);

            const result = playlistImportService.parseSourceUrl(
                "https://m.youtube.com/playlist?list=PLmobile456",
            );

            expect(result).toEqual({ source: "youtube", id: "PLmobile456" });
        });

        it("parses YouTube URL with list param not first", () => {
            mockSpotifyService.parseUrl.mockReturnValueOnce(null);

            const result = playlistImportService.parseSourceUrl(
                "https://www.youtube.com/playlist?si=abc123&list=PLparamOrder",
            );

            expect(result).toEqual({ source: "youtube", id: "PLparamOrder" });
        });

        it("parses YouTube Music URL with trailing path slash", () => {
            mockSpotifyService.parseUrl.mockReturnValueOnce(null);

            const result = playlistImportService.parseSourceUrl(
                "https://music.youtube.com/playlist?list=PLtrailing",
            );

            expect(result).toEqual({ source: "youtube", id: "PLtrailing" });
        });

        it("parses YouTube URL with extra query params after list", () => {
            mockSpotifyService.parseUrl.mockReturnValueOnce(null);

            const result = playlistImportService.parseSourceUrl(
                "https://youtube.com/playlist?list=PLextra&feature=share",
            );

            expect(result).toEqual({ source: "youtube", id: "PLextra" });
        });

        it("returns null for unsupported URL", () => {
            mockSpotifyService.parseUrl.mockReturnValueOnce(null);

            const result = playlistImportService.parseSourceUrl(
                "https://example.com/not-a-playlist",
            );

            expect(result).toBeNull();
        });

        it("rejects provider URLs embedded in unrelated query strings", () => {
            mockSpotifyService.parseUrl.mockReturnValueOnce(null);

            const result = playlistImportService.parseSourceUrl(
                "https://evil.example/?u=https://listen.tidal.com/playlist/abc-123-def",
            );

            expect(result).toBeNull();
        });

        it("rejects Deezer playlist paths embedded in unrelated query strings", () => {
            mockSpotifyService.parseUrl.mockReturnValueOnce(null);

            const result = playlistImportService.parseSourceUrl(
                "https://evil.example/?next=https://www.deezer.com/playlist/12345",
            );

            expect(result).toBeNull();
        });

        it("rejects Spotify playlist URLs embedded in unrelated query strings", () => {
            const result = playlistImportService.parseSourceUrl(
                "https://evil.example/?next=https://open.spotify.com/playlist/37i9dQZF1DX4JAvHpjipBk",
            );

            expect(result).toBeNull();
            expect(mockSpotifyService.parseUrl).not.toHaveBeenCalled();
        });
    });

    describe("fetchSourceTracks", () => {
        it("prepares a complete public Yandex playlist with versions and repeated positions", async () => {
            const track = {
                id: "17",
                title: "Song",
                version: "Live",
                artists: [{ name: "Artist" }],
                albums: [{ title: "Album" }],
                durationMs: 181500,
                isrc: "GB1234567890",
                available: false,
            };
            mockYandexJson.mockResolvedValueOnce({
                result: {
                    title: "My Yandex playlist",
                    visibility: "public",
                    trackCount: 2,
                    tracks: [
                        { id: "17", track },
                        { id: "17", track },
                    ],
                },
            });
            const prepared = await playlistImportService.prepareImport(
                "owner-1",
                "https://music.yandex.ru/users/fan/playlists/123",
            );
            expect(prepared.playlistName).toBe("My Yandex playlist");
            expect(prepared.resolved).toEqual(
                [0, 1].map((index) => ({
                    index,
                    artist: "Artist",
                    title: "Song (Live)",
                    album: "Album",
                    duration: 181.5,
                    isrc: "GB1234567890",
                    source: "unresolved",
                    confidence: 0,
                })),
            );
            expect(prepared.summary).toEqual({
                total: 2,
                local: 0,
                youtube: 0,
                tidal: 0,
                unresolved: 2,
            });
            expect(mockYandexJson.mock.calls[0].slice(0, 2)).toEqual([
                "https://api.music.yandex.net/users/fan/playlists/123?rich-tracks=false",
                {},
            ]);
        });
        it("loads every short track in bounded batches and restores source order", async () => {
            const ids = Array.from({ length: 251 }, (_, i) => String(i + 1));
            mockYandexJson.mockImplementation(
                async (
                    url: string,
                    _headers: unknown,
                    _signal: unknown,
                    form?: Record<string, string>,
                ) => {
                    if (url.includes("/playlist/"))
                        return {
                            result: {
                                title: "Large",
                                visibility: "public",
                                trackCount: ids.length,
                                tracks: ids.map((id) => ({ id })),
                            },
                        };
                    return {
                        result: form!["track-ids"]
                            .split(",")
                            .reverse()
                            .map((id) => ({
                                id,
                                title: `Track ${id}`,
                                artists: [{ name: "Artist" }],
                                durationMs: 180000,
                            })),
                    };
                },
            );
            const prepared = await playlistImportService.prepareImport(
                "owner-1",
                "https://music.yandex.ru/playlists/4afe6e2d-8e90-48ee-89fd-d8e73e9a797a",
            );
            expect(prepared.summary.total).toBe(251);
            expect(prepared.resolved.map((track) => track.title)).toEqual(
                ids.map((id) => `Track ${id}`),
            );
            expect(
                mockYandexJson.mock.calls
                    .slice(1)
                    .map((call) => call[3]["track-ids"].split(",").length),
            ).toEqual([100, 100, 51]);
            expect(
                mockYandexJson.mock.calls.every(
                    (call) => Object.keys(call[1]).length === 0,
                ),
            ).toBe(true);
        });
        it.each([
            {
                title: "Private",
                visibility: "private",
                trackCount: 0,
                tracks: [],
            },
            {
                title: "Truncated",
                visibility: "public",
                trackCount: 2,
                tracks: [{ id: "1" }],
            },
            { title: "Unknown visibility", trackCount: 0, tracks: [] },
        ])(
            "rejects private or incomplete Yandex metadata without creating a playlist",
            async (result) => {
                mockYandexJson.mockResolvedValueOnce({ result });
                await expect(
                    playlistImportService.prepareImport(
                        "owner-1",
                        "https://music.yandex.ru/users/fan/playlists/123",
                    ),
                ).rejects.toThrow(/Яндекс/);
                expect(mockPrisma.playlist.create).not.toHaveBeenCalled();
                expect(mockYandexJson).toHaveBeenCalledTimes(1);
            },
        );
        it("imports a public Spotify playlist without a user OAuth connection", async () => {
            mockSpotifyService.getPlaylistForImport.mockResolvedValueOnce({
                name: "Public Spotify Playlist",
                tracks: [
                    {
                        artist: "Artist",
                        title: "Track",
                        album: "Album",
                        durationMs: 180_000,
                        isrc: "ISRC1",
                    },
                ],
            });

            await expect(
                playlistImportService.fetchSourceTracks(
                    "spotify",
                    "playlist123",
                    "user_1",
                ),
            ).resolves.toEqual({
                name: "Public Spotify Playlist",
                tracks: [
                    {
                        artist: "Artist",
                        title: "Track",
                        album: "Album",
                        duration: 180,
                        isrc: "ISRC1",
                    },
                ],
            });
            expect(
                mockSpotifyService.getPlaylistForImport,
            ).toHaveBeenCalledWith("playlist123");
        });

        it("allows a public Spotify import without a Soundspan user argument", async () => {
            mockSpotifyService.getPlaylistForImport.mockResolvedValueOnce({
                name: "Public Spotify Playlist",
                tracks: [],
            });
            await expect(
                playlistImportService.fetchSourceTracks(
                    "spotify",
                    "playlist123",
                ),
            ).resolves.toEqual({
                name: "Public Spotify Playlist",
                tracks: [],
            });
            expect(
                mockSpotifyService.getPlaylistForImport,
            ).toHaveBeenCalledWith("playlist123");
        });

        it("fetches YouTube playlist tracks with videoId preserved", async () => {
            mockYtMusicService.getPlaylistForImport.mockResolvedValueOnce({
                id: "PLtest123",
                title: "YT Playlist",
                description: "",
                trackCount: 2,
                thumbnailUrl: null,
                tracks: [
                    {
                        videoId: "vid1",
                        title: "Song A",
                        artist: "Artist A",
                        artists: ["Artist A"],
                        album: "Album A",
                        duration: 210,
                        thumbnailUrl: null,
                    },
                    {
                        videoId: "vid2",
                        title: "Song B",
                        artist: "Artist B",
                        artists: ["Artist B"],
                        album: "Album B",
                        duration: 220,
                        thumbnailUrl: null,
                    },
                ],
            });

            const result = await (
                playlistImportService as any
            ).fetchSourceTracks("youtube", "PLtest123");

            expect(result.name).toBe("YT Playlist");
            expect(result.tracks).toHaveLength(2);
            expect(result.tracks[0].videoId).toBe("vid1");
            expect(result.tracks[1].videoId).toBe("vid2");
            expect(result.tracks[0].artist).toBe("Artist A");
        });

        it("imports a complete public Deezer playlist", async () => {
            mockDeezerService.getPlaylistForImport.mockResolvedValueOnce({
                id: "123",
                title: "Deezer playlist",
                description: null,
                creator: "Curator",
                imageUrl: null,
                trackCount: 2,
                tracks: [
                    {
                        deezerId: "1",
                        title: "Song A",
                        artist: "Artist A",
                        artistId: "11",
                        album: "Album A",
                        albumId: "21",
                        durationMs: 180_000,
                        previewUrl: null,
                        coverUrl: null,
                    },
                    {
                        deezerId: "2",
                        title: "Song B",
                        artist: "Artist B",
                        artistId: "12",
                        album: "Album B",
                        albumId: "22",
                        durationMs: 200_500,
                        previewUrl: null,
                        coverUrl: null,
                    },
                ],
                isPublic: true,
            });

            const result = await (
                playlistImportService as any
            ).fetchSourceTracks("deezer", "123");

            expect(result.name).toBe("Deezer playlist");
            expect(result.tracks).toEqual([
                {
                    artist: "Artist A",
                    title: "Song A",
                    album: "Album A",
                    duration: 180,
                },
                {
                    artist: "Artist B",
                    title: "Song B",
                    album: "Album B",
                    duration: 201,
                },
            ]);
            expect(
                mockDeezerService.getPlaylistForImport,
            ).toHaveBeenCalledWith("123");
        });

        it("propagates a Deezer completeness failure before preparing tracks", async () => {
            const error = new DeezerPlaylistImportError("incomplete");
            mockDeezerService.getPlaylistForImport.mockRejectedValueOnce(error);

            await expect(
                playlistImportService.prepareImport(
                    "owner-1",
                    "https://www.deezer.com/playlist/123",
                ),
            ).rejects.toBe(error);
        });

        it("uses authenticated user context for YouTube playlist fetch when userId is provided", async () => {
            mockPrisma.userSettings.findUnique.mockResolvedValueOnce({
                ytMusicOAuthJson: "yt-oauth-json",
            });
            mockYtMusicService.getPlaylistForImport.mockResolvedValueOnce({
                id: "PLowned123",
                title: "Owned YT Playlist",
                description: "",
                trackCount: 1,
                thumbnailUrl: null,
                tracks: [
                    {
                        videoId: "owned_vid_1",
                        title: "Owned Song",
                        artist: "Owner Artist",
                        artists: ["Owner Artist"],
                        album: "Owner Album",
                        duration: 201,
                        thumbnailUrl: null,
                    },
                ],
            });

            const result = await (
                playlistImportService as any
            ).fetchSourceTracks("youtube", "PLowned123", "user_1");

            expect(result.name).toBe("Owned YT Playlist");
            expect(
                mockYtMusicService.restoreOAuthWithCredentials,
            ).toHaveBeenCalledWith(
                "user_1",
                "yt-oauth-json",
                undefined,
                undefined,
            );
            expect(
                mockYtMusicService.getPlaylistForImport,
            ).toHaveBeenCalledWith("PLowned123", "user_1");
        });

        it("falls back to public context for YouTube playlist fetch when user OAuth is unavailable", async () => {
            mockYtMusicService.getPlaylistForImport.mockResolvedValueOnce({
                id: "PLpublicFallback",
                title: "Public Fallback Playlist",
                description: "",
                trackCount: 1,
                thumbnailUrl: null,
                tracks: [
                    {
                        videoId: "public_vid_1",
                        title: "Public Song",
                        artist: "Public Artist",
                        artists: ["Public Artist"],
                        album: "Public Album",
                        duration: 215,
                        thumbnailUrl: null,
                    },
                ],
            });

            const result = await (
                playlistImportService as any
            ).fetchSourceTracks("youtube", "PLpublicFallback", "user_1");

            expect(result.name).toBe("Public Fallback Playlist");
            expect(
                mockYtMusicService.restoreOAuthWithCredentials,
            ).not.toHaveBeenCalled();
            expect(
                mockYtMusicService.getPlaylistForImport,
            ).toHaveBeenCalledWith("PLpublicFallback", "__public__");
        });
    });

    describe("resolveTrack", () => {
        const localCandidates = [
            {
                id: "track_local_1",
                title: "Test Song",
                duration: 240,
                albumTitle: "Test Album",
                artistName: "Test Artist",
                filePath: "/music/test.flac",
            },
        ];

        it("local match returns trackId with source=local", async () => {
            const result = await playlistImportService.resolveTrack(
                {
                    artist: "Test Artist",
                    title: "Test Song",
                    album: "Test Album",
                    duration: 240,
                },
                localCandidates,
                "user_1",
                false,
            );

            expect(result.source).toBe("local");
            expect(result.trackId).toBe("track_local_1");
            expect(result.confidence).toBe(100);
        });

        it("no local match but YT match returns trackYtMusicId", async () => {
            mockYtMusicService.findMatchesForAlbum.mockResolvedValueOnce([
                { videoId: "yt123", title: "Unknown Song", duration: 200 },
            ]);
            mockTrackMappingService.upsertTrackYtMusic.mockResolvedValueOnce({
                id: "cy_1",
            });

            const result = await playlistImportService.resolveTrack(
                {
                    artist: "Unknown Artist",
                    title: "Unknown Song",
                    album: "Unknown Album",
                },
                localCandidates,
                "user_1",
                false,
            );

            expect(result.source).toBe("youtube");
            expect(result.trackYtMusicId).toBe("cy_1");
            expect(result.confidence).toBe(85);
        });

        it("returns unresolved when local and YouTube Music matching fail", async () => {
            mockYtMusicService.findMatchesForAlbum.mockResolvedValueOnce([
                null,
            ]);

            const result = await playlistImportService.resolveTrack(
                {
                    artist: "Obscure Artist",
                    title: "Rare Track",
                },
                [],
                "user_1",
                false,
            );

            expect(result.source).toBe("unresolved");
            expect(result.confidence).toBe(0);
        });

        it("upsert reuses existing TrackYtMusic", async () => {
            mockYtMusicService.findMatchesForAlbum.mockResolvedValueOnce([
                { videoId: "yt_existing", title: "Existing", duration: 200 },
            ]);
            mockTrackMappingService.upsertTrackYtMusic.mockResolvedValueOnce({
                id: "cy_existing",
            });

            const result = await playlistImportService.resolveTrack(
                { artist: "A", title: "Existing" },
                [],
                "user_1",
                false,
            );

            expect(result.trackYtMusicId).toBe("cy_existing");
            expect(
                mockTrackMappingService.upsertTrackYtMusic,
            ).toHaveBeenCalledWith(
                expect.objectContaining({ videoId: "yt_existing" }),
            );
        });
    });

    describe("native provider resolution", () => {
        it("YouTube playlist: creates TrackYtMusic directly from videoId without search", async () => {
            mockSpotifyService.parseUrl.mockReturnValue(null);

            mockYtMusicService.getPlaylistForImport.mockResolvedValueOnce({
                id: "PLnative1",
                title: "YT Native Playlist",
                description: "",
                trackCount: 1,
                thumbnailUrl: null,
                tracks: [
                    {
                        videoId: "native_vid1",
                        title: "Native Song",
                        artist: "Native Artist",
                        artists: ["Native Artist"],
                        album: "Native Album",
                        duration: 200,
                        thumbnailUrl: null,
                    },
                ],
            });

            mockTrackMappingService.upsertTrackYtMusic.mockResolvedValueOnce({
                id: "cy_native1",
            });

            const result = await playlistImportService.previewImport(
                "user_1",
                "https://music.youtube.com/playlist?list=PLnative1",
            );

            expect(result.resolved[0].source).toBe("youtube");
            expect(result.resolved[0].trackYtMusicId).toBe("cy_native1");
            expect(result.resolved[0].confidence).toBe(100);
            // Should NOT call findMatchesForAlbum for native tracks
            expect(
                mockYtMusicService.findMatchesForAlbum,
            ).not.toHaveBeenCalled();
        });

        it("YouTube playlist: local match takes priority over direct videoId", async () => {
            mockSpotifyService.parseUrl.mockReturnValue(null);

            mockYtMusicService.getPlaylistForImport.mockResolvedValueOnce({
                id: "PLpriority",
                title: "Priority Playlist",
                description: "",
                trackCount: 1,
                thumbnailUrl: null,
                tracks: [
                    {
                        videoId: "native_vid_local",
                        title: "Song 1",
                        artist: "Artist 1",
                        artists: ["Artist 1"],
                        album: "Album 1",
                        duration: 240,
                        thumbnailUrl: null,
                    },
                ],
            });

            // Local library has this track
            mockPrisma.track.findMany.mockResolvedValueOnce([
                {
                    id: "t1_local",
                    title: "Song 1",
                    duration: 240,
                    filePath: "/music/s1.flac",
                    album: {
                        title: "Album 1",
                        artist: { name: "Artist 1" },
                    },
                },
            ]);

            const result = await playlistImportService.previewImport(
                "user_1",
                "https://music.youtube.com/playlist?list=PLpriority",
            );

            expect(result.resolved[0].source).toBe("local");
            expect(result.resolved[0].trackId).toBe("t1_local");
        });

        it("YouTube import: remaining unresolved tracks still search YT Music", async () => {
            mockSpotifyService.parseUrl.mockReturnValue(null);

            mockYtMusicService.getPlaylistForImport.mockResolvedValueOnce({
                id: "PLmixed",
                title: "Mixed Playlist",
                description: "",
                trackCount: 2,
                thumbnailUrl: null,
                tracks: [
                    {
                        videoId: "native_vid1",
                        title: "Native Song",
                        artist: "Native Artist",
                        artists: ["Native Artist"],
                        album: "Native Album",
                        duration: 200,
                        thumbnailUrl: null,
                    },
                    {
                        videoId: "",
                        title: "Search Song",
                        artist: "Search Artist",
                        artists: ["Search Artist"],
                        album: "Search Album",
                        duration: 180,
                        thumbnailUrl: null,
                    },
                ],
            });

            // Native track upsert
            mockTrackMappingService.upsertTrackYtMusic
                .mockResolvedValueOnce({ id: "cy_native" })
                .mockResolvedValueOnce({ id: "cy_search" });

            // Search for the non-native track (empty videoId)
            mockYtMusicService.findMatchesForAlbum.mockResolvedValueOnce([
                { videoId: "yt_searched", title: "Search Song", duration: 180 },
            ]);

            const result = await playlistImportService.previewImport(
                "user_1",
                "https://music.youtube.com/playlist?list=PLmixed",
            );

            expect(result.summary.youtube).toBe(2);
            expect(result.resolved[0].confidence).toBe(100);
            expect(result.resolved[1].confidence).toBe(85);
        });
    });

    describe("previewImport", () => {
        it("prepares source metadata without waiting for provider matching", async () => {
            mockSpotifyService.parseUrl.mockReturnValue({
                type: "playlist",
                id: "sp_fast",
            });
            mockSpotifyService.getPlaylistForImport.mockResolvedValueOnce({
                name: "Fast Playlist",
                tracks: [
                    {
                        title: "Source Song",
                        artist: "Source Artist",
                        album: "Source Album",
                        durationMs: 201000,
                        isrc: "FAST-ISRC",
                    },
                ],
            });

            const prepared = await playlistImportService.prepareImport(
                "user_1",
                "https://open.spotify.com/playlist/sp_fast",
            );

            expect(prepared).toEqual({
                playlistName: "Fast Playlist",
                resolved: [
                    {
                        index: 0,
                        artist: "Source Artist",
                        title: "Source Song",
                        album: "Source Album",
                        duration: 201,
                        isrc: "FAST-ISRC",
                        source: "unresolved",
                        confidence: 0,
                    },
                ],
                summary: {
                    total: 1,
                    local: 0,
                    youtube: 0,
                    tidal: 0,
                    unresolved: 1,
                },
            });
            expect(
                mockYtMusicService.findMatchesForAlbum,
            ).not.toHaveBeenCalled();
        });

        it("returns resolution summary for Spotify playlist", async () => {
            mockSpotifyService.parseUrl.mockReturnValue({
                type: "playlist",
                id: "sp_123",
            });
            mockSpotifyService.getPlaylistForImport.mockResolvedValueOnce({
                name: "My Playlist",
                tracks: [
                    {
                        title: "Song 1",
                        artist: "Artist 1",
                        album: "Album 1",
                        durationMs: 240000,
                        isrc: null,
                    },
                    {
                        title: "Song 2",
                        artist: "Artist 2",
                        album: "Album 2",
                        durationMs: 180000,
                        isrc: null,
                    },
                ],
            });

            // Song 1: local match
            mockPrisma.track.findMany.mockResolvedValueOnce([
                {
                    id: "t1",
                    title: "Song 1",
                    duration: 240,
                    filePath: "/music/s1.flac",
                    album: {
                        title: "Album 1",
                        artist: { name: "Artist 1" },
                    },
                },
            ]);

            // Song 2: YT Music match
            mockYtMusicService.findMatchesForAlbum.mockResolvedValue([
                { videoId: "yt1", title: "Song 2", duration: 180 },
            ]);
            mockTrackMappingService.upsertTrackYtMusic.mockResolvedValue({
                id: "cy_1",
            });

            const onProgress = jest.fn(
                async (_event: PlaylistImportProgressEvent) => undefined,
            );
            const result = await playlistImportService.previewImport(
                "user_1",
                "https://open.spotify.com/playlist/sp_123",
                { onProgress },
            );

            expect(result.playlistName).toBe("My Playlist");
            expect(result.resolved).toHaveLength(2);
            expect(result.summary.total).toBe(2);
            expect(onProgress.mock.calls.map(([event]) => event)).toEqual([
                { stage: "source", completed: 2, total: 2 },
                { stage: "local", completed: 2, total: 2 },
                { stage: "youtube", completed: 1, total: 1 },
            ]);
        });

        it("batch-resolves provider matches in a single YT call when tracks are unmatched locally", async () => {
            mockSpotifyService.parseUrl.mockReturnValue({
                type: "playlist",
                id: "sp_batch",
            });
            mockSpotifyService.getPlaylistForImport.mockResolvedValueOnce({
                name: "Batch Playlist",
                tracks: [
                    {
                        title: "Song A",
                        artist: "Artist A",
                        album: "Album A",
                        durationMs: 210000,
                        isrc: null,
                    },
                    {
                        title: "Song B",
                        artist: "Artist B",
                        album: "Album B",
                        durationMs: 220000,
                        isrc: null,
                    },
                    {
                        title: "Song C",
                        artist: "Artist C",
                        album: "Album C",
                        durationMs: 230000,
                        isrc: null,
                    },
                ],
            });

            mockYtMusicService.findMatchesForAlbum.mockResolvedValueOnce([
                { videoId: "yt_a", title: "Song A", duration: 210 },
                null,
                { videoId: "yt_c", title: "Song C", duration: 230 },
            ]);
            mockTrackMappingService.upsertTrackYtMusic
                .mockResolvedValueOnce({ id: "cy_a" })
                .mockResolvedValueOnce({ id: "cy_c" });

            const result = await playlistImportService.previewImport(
                "user_1",
                "https://open.spotify.com/playlist/sp_batch",
            );

            expect(
                mockYtMusicService.findMatchesForAlbum,
            ).toHaveBeenCalledTimes(1);
            expect(mockYtMusicService.findMatchesForAlbum).toHaveBeenCalledWith(
                "__public__",
                [
                    expect.objectContaining({
                        artist: "Artist A",
                        title: "Song A",
                        albumTitle: "Album A",
                        duration: 210,
                    }),
                    expect.objectContaining({
                        artist: "Artist B",
                        title: "Song B",
                        albumTitle: "Album B",
                        duration: 220,
                    }),
                    expect.objectContaining({
                        artist: "Artist C",
                        title: "Song C",
                        albumTitle: "Album C",
                        duration: 230,
                    }),
                ],
            );
            expect(result.summary.youtube).toBe(2);
            expect(result.summary.unresolved).toBe(1);
        });

        it("publishes a completed YouTube batch while a slower batch is still running", async () => {
            mockSpotifyService.parseUrl.mockReturnValue({
                type: "playlist",
                id: "sp_progressive",
            });
            mockSpotifyService.getPlaylistForImport.mockResolvedValueOnce({
                name: "Progressive Playlist",
                tracks: Array.from({ length: 30 }, (_, index) => ({
                    title: `Song ${index}`,
                    artist: `Artist ${index}`,
                    album: "Album",
                    durationMs: 180000,
                    isrc: null,
                })),
            });
            let releaseSlowBatch!: (value: Array<null>) => void;
            const slowBatch = new Promise<Array<null>>((resolve) => {
                releaseSlowBatch = resolve;
            });
            mockYtMusicService.findMatchesForAlbum
                .mockResolvedValueOnce([
                    {
                        videoId: "yt-first",
                        title: "Song 0",
                        duration: 180,
                    },
                    ...Array.from({ length: 24 }, () => null),
                ])
                .mockReturnValueOnce(slowBatch);
            mockTrackMappingService.upsertTrackYtMusic.mockResolvedValueOnce({
                id: "yt-row-first",
            });
            const onResolved = jest.fn(async () => undefined);

            const previewPromise = playlistImportService.previewImport(
                "user_1",
                "https://open.spotify.com/playlist/sp_progressive",
                { onResolved },
            );
            await new Promise<void>((resolve) => setImmediate(resolve));
            await new Promise<void>((resolve) => setImmediate(resolve));

            expect(onResolved).toHaveBeenCalledWith([
                expect.objectContaining({
                    index: 0,
                    source: "youtube",
                    trackYtMusicId: "yt-row-first",
                }),
            ]);

            releaseSlowBatch(Array.from({ length: 5 }, () => null));
            await previewPromise;
        });

        it("propagates persistence callback failures instead of treating them as YouTube provider failures", async () => {
            mockSpotifyService.parseUrl.mockReturnValue({
                type: "playlist",
                id: "sp_persistence_failure",
            });
            mockSpotifyService.getPlaylistForImport.mockResolvedValue({
                name: "Persistence Failure",
                tracks: [
                    {
                        title: "Song",
                        artist: "Artist",
                        album: "Album",
                        durationMs: 180000,
                        isrc: null,
                    },
                ],
            });
            mockYtMusicService.findMatchesForAlbum.mockResolvedValue([
                { videoId: "yt-persist", title: "Song", duration: 180 },
            ]);
            mockTrackMappingService.upsertTrackYtMusic.mockResolvedValue({
                id: "yt-row-persist",
            });

            await expect(
                playlistImportService.previewImport(
                    "user_1",
                    "https://open.spotify.com/playlist/sp_persistence_failure",
                    {
                        onResolved: async () => {
                            throw new Error("persist failed");
                        },
                    },
                ),
            ).rejects.toThrow("persist failed");
            expect(mockLogger.warn).not.toHaveBeenCalledWith(
                "YT Music batch match failed during import:",
                expect.anything(),
            );
        });
    });

    describe("previewM3UImport", () => {
        it("resolves M3U entries through path, filename, exact metadata, and fuzzy metadata tiers", async () => {
            mockPrisma.track.findMany.mockResolvedValueOnce([
                {
                    id: "track-path",
                    title: "Actual Title",
                    duration: 240,
                    filePath: "Artist/Album/01 - Direct Hit.flac",
                    album: {
                        title: "Actual Album",
                        artist: { name: "Actual Artist" },
                    },
                },
                {
                    id: "track-filename",
                    title: "Filename Winner",
                    duration: 200,
                    filePath: "Library/Folder/Filename Winner.mp3",
                    album: {
                        title: "Filename Album",
                        artist: { name: "Filename Artist" },
                    },
                },
                {
                    id: "track-exact",
                    title: "Exact Match",
                    duration: 213,
                    filePath: "Library/Folder/not-the-same-file.mp3",
                    album: {
                        title: "Exact Album",
                        artist: { name: "Exact Artist" },
                    },
                },
                {
                    id: "track-fuzzy",
                    title: "Neon Light",
                    duration: 180,
                    filePath: "Library/Folder/other-file.mp3",
                    album: {
                        title: "Singles",
                        artist: { name: "Echoes" },
                    },
                },
            ]);

            const result = await playlistImportService.previewM3UImport(
                "Imported Playlist",
                `#EXTM3U
C:\\Music\\Artist\\Album\\01 - Direct Hit.flac
D:\\Exports\\Mixes\\Filename Winner.mp3
#EXTINF:213,Exact Artist - Exact Match
/playlists/exact-match.m3u8
#EXTINF:180,The Echoes - Neon Lights
/playlists/fuzzy-match.m3u8
#EXTINF:200,Missing Artist - Missing Song
/playlists/missing-song.m3u8`,
            );

            expect(result.playlistName).toBe("Imported Playlist");
            expect(result.resolved).toEqual([
                expect.objectContaining({
                    index: 0,
                    source: "local",
                    trackId: "track-path",
                    confidence: 100,
                }),
                expect.objectContaining({
                    index: 1,
                    source: "local",
                    trackId: "track-filename",
                    confidence: 98,
                }),
                expect.objectContaining({
                    index: 2,
                    source: "local",
                    trackId: "track-exact",
                    confidence: 100,
                }),
                expect.objectContaining({
                    index: 3,
                    source: "local",
                    trackId: "track-fuzzy",
                    confidence: 79,
                }),
                expect.objectContaining({
                    index: 4,
                    source: "unresolved",
                    confidence: 0,
                }),
            ]);
            expect(result.summary).toEqual({
                total: 5,
                local: 4,
                youtube: 0,
                tidal: 0,
                unresolved: 1,
            });
            expect(
                mockYtMusicService.findMatchesForAlbum,
            ).not.toHaveBeenCalled();
        });

        it("rejects malformed M3U content safely", async () => {
            await expect(
                playlistImportService.previewM3UImport(
                    "Broken Playlist",
                    "/music/track\x00.mp3",
                ),
            ).rejects.toThrow("null bytes");
        });
    });

    describe("importPlaylist", () => {
        const previewData = {
            playlistName: "Imported",
            resolved: [
                {
                    index: 0,
                    artist: "A1",
                    title: "T1",
                    source: "local" as const,
                    confidence: 100,
                    trackId: "track_local_1",
                },
                {
                    index: 1,
                    artist: "A2",
                    title: "T2",
                    source: "local" as const,
                    confidence: 95,
                    trackId: "track_local_1",
                },
                {
                    index: 2,
                    artist: "A3",
                    title: "T3",
                    source: "youtube" as const,
                    confidence: 85,
                    trackYtMusicId: "cy_3",
                },
            ],
            summary: {
                total: 3,
                local: 2,
                youtube: 1,
                tidal: 0,
                unresolved: 0,
            },
        };

        it("creates playlist from provided preview data without re-fetching", async () => {
            const result = await playlistImportService.importPlaylist(
                "user_1",
                previewData,
            );

            expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
            expect(mockPrisma.playlist.create).toHaveBeenCalledTimes(1);
            expect(mockPrisma.playlist.upsert).not.toHaveBeenCalled();
            expect(mockPrisma.playlistItem.createMany).toHaveBeenCalledWith({
                data: [
                    {
                        playlistId: "playlist_1",
                        trackId: "track_local_1",
                        trackTidalId: null,
                        trackYtMusicId: null,
                        sort: 0,
                    },
                    {
                        playlistId: "playlist_1",
                        trackId: "track_local_1",
                        trackTidalId: null,
                        trackYtMusicId: null,
                        sort: 1,
                    },
                    {
                        playlistId: "playlist_1",
                        trackId: null,
                        trackTidalId: null,
                        trackYtMusicId: "cy_3",
                        sort: 2,
                    },
                ],
            });
            expect(mockTrackMappingService.createMapping).toHaveBeenCalledTimes(
                3,
            );
            expect(result.summary).toEqual(previewData.summary);
        });

        it("preserves duplicate Spotify occurrences in order with an exact execution summary", async () => {
            mockSpotifyService.parseUrl.mockReturnValue({
                type: "playlist",
                id: "spotify-duplicates",
            });
            mockSpotifyService.getPlaylistForImport.mockResolvedValueOnce({
                name: "Repeated favourite",
                tracks: [
                    {
                        title: "Same Song",
                        artist: "Same Artist",
                        album: "Same Album",
                        durationMs: 180_000,
                        isrc: "DUPLICATE-ISRC",
                    },
                    {
                        title: "Same Song",
                        artist: "Same Artist",
                        album: "Same Album",
                        durationMs: 180_000,
                        isrc: "DUPLICATE-ISRC",
                    },
                ],
            });
            mockYtMusicService.findMatchesForAlbum.mockResolvedValueOnce([
                {
                    videoId: "same-video",
                    title: "Same Song",
                    duration: 180,
                },
                {
                    videoId: "same-video",
                    title: "Same Song",
                    duration: 180,
                },
            ]);
            mockTrackMappingService.upsertTrackYtMusic.mockResolvedValue({
                id: "same-yt-row",
            });

            const preview = await playlistImportService.previewImport(
                "user_1",
                "https://open.spotify.com/playlist/spotify-duplicates",
            );
            const execution = await playlistImportService.importPlaylist(
                "user_1",
                preview,
            );

            expect(
                mockCanonicalIdentityResolver.resolveProviderTrack,
            ).toHaveBeenCalledWith({
                source: "youtube",
                providerTrackId: "same-video",
                title: "Same Song",
                artist: "Same Artist",
                album: "Same Album",
                duration: 180,
                isrc: "DUPLICATE-ISRC",
            });
            expect(mockPersistImportedProviderIdentity).toHaveBeenCalledWith(
                expect.objectContaining({
                    source: "youtube",
                    providerTrackId: "same-video",
                    isrc: "DUPLICATE-ISRC",
                }),
                {
                    id: "canonical_1",
                    canonicalKey: "isrc:DUPLICATEISRC",
                },
            );

            expect(preview.summary).toEqual({
                total: 2,
                local: 0,
                youtube: 2,
                tidal: 0,
                unresolved: 0,
            });
            expect(mockPrisma.playlistItem.createMany).toHaveBeenCalledWith({
                data: [
                    {
                        playlistId: "playlist_1",
                        trackId: null,
                        trackTidalId: null,
                        trackYtMusicId: "same-yt-row",
                        sort: 0,
                    },
                    {
                        playlistId: "playlist_1",
                        trackId: null,
                        trackTidalId: null,
                        trackYtMusicId: "same-yt-row",
                        sort: 1,
                    },
                ],
            });
            expect(execution.summary).toEqual(preview.summary);
        });

        it("fails closed if the database reports an incomplete item write", async () => {
            mockPrisma.playlistItem.createMany.mockResolvedValueOnce({
                count: 1,
            });

            await expect(
                playlistImportService.importPlaylist("user_1", previewData),
            ).rejects.toThrow(
                "Playlist import item persistence was incomplete",
            );
            expect(
                mockTrackMappingService.createMapping,
            ).not.toHaveBeenCalled();
        });

        it("returns the atomic winner without writing items after a concurrent identity race", async () => {
            const raceConflict = Object.assign(
                new Error("unique constraint race"),
                {
                    code: "P2002",
                    meta: {
                        modelName: "Playlist",
                        target: ["userId", "mixId"],
                    },
                },
            );
            mockPrisma.playlist.findUnique
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce({ id: "race-winner-playlist" });
            mockPrisma.playlist.create.mockRejectedValueOnce(raceConflict);

            const result = await playlistImportService.importPlaylist(
                "user_1",
                previewData,
                undefined,
                { idempotencyKey: "job-42" },
            );

            expect(result.playlistId).toBe("race-winner-playlist");
            expect(mockPrisma.$transaction).toHaveBeenCalledTimes(2);
            expect(mockPrisma.playlist.findUnique).toHaveBeenNthCalledWith(2, {
                where: {
                    userId_mixId: {
                        userId: "user_1",
                        mixId: "generic-import-job:job-42",
                    },
                },
                select: { id: true },
            });
            expect(mockPrisma.playlist.create).toHaveBeenCalledTimes(1);
            expect(mockPrisma.playlistItem.createMany).not.toHaveBeenCalled();
            expect(mockPrisma.playlist.upsert).not.toHaveBeenCalled();
        });

        it("finds a committed generic import playlist by owner and job identity", async () => {
            mockPrisma.playlist.findUnique.mockResolvedValueOnce({
                id: "owner-job-playlist",
            });

            await expect(
                playlistImportService.findImportedPlaylistId(
                    "user_1",
                    "job-42",
                ),
            ).resolves.toBe("owner-job-playlist");

            expect(mockPrisma.playlist.findUnique).toHaveBeenCalledWith({
                where: {
                    userId_mixId: {
                        userId: "user_1",
                        mixId: "generic-import-job:job-42",
                    },
                },
                select: { id: true },
            });
        });

        it("does not retry a P2002 from an unrelated unique constraint", async () => {
            const unrelatedConflict = Object.assign(
                new Error("different unique constraint"),
                {
                    code: "P2002",
                    meta: {
                        modelName: "Playlist",
                        target: ["spotifyPlaylistId"],
                    },
                },
            );
            mockPrisma.playlist.create.mockRejectedValueOnce(unrelatedConflict);

            await expect(
                playlistImportService.importPlaylist(
                    "user_1",
                    previewData,
                    undefined,
                    { idempotencyKey: "job-42" },
                ),
            ).rejects.toBe(unrelatedConflict);

            expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
            expect(mockPrisma.playlist.findUnique).toHaveBeenCalledTimes(1);
            expect(mockPrisma.playlist.create).toHaveBeenCalledTimes(1);
            expect(mockPrisma.playlistItem.createMany).not.toHaveBeenCalled();
        });

        it("preserves an item the user removed before a committed job retry", async () => {
            mockPrisma.playlist.findUnique
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce({ id: "job-playlist" });
            mockPrisma.playlist.create.mockResolvedValueOnce({
                id: "job-playlist",
            });

            const first = await playlistImportService.importPlaylist(
                "user_1",
                previewData,
                undefined,
                { idempotencyKey: "job-delete-safe" },
            );
            expect(mockPrisma.playlistItem.createMany).toHaveBeenCalledTimes(1);

            mockPrisma.playlistItem.createMany.mockClear();
            const retryAfterUserDeletion =
                await playlistImportService.importPlaylist(
                    "user_1",
                    previewData,
                    undefined,
                    { idempotencyKey: "job-delete-safe" },
                );

            expect(first.playlistId).toBe("job-playlist");
            expect(retryAfterUserDeletion.playlistId).toBe("job-playlist");
            expect(mockPrisma.playlist.create).toHaveBeenCalledTimes(1);
            expect(mockPrisma.playlistItem.createMany).not.toHaveBeenCalled();
            expect(mockPrisma.playlist.upsert).not.toHaveBeenCalled();
        });

        it("scopes a job idempotency key to the playlist owner", async () => {
            const playlists = new Map<string, { id: string }>();
            mockPrisma.playlist.create.mockImplementation(
                async ({ data }: any) => {
                    const key = `${data.userId}:${data.mixId}`;
                    const created = { id: `playlist-${data.userId}` };
                    playlists.set(key, created);
                    return created;
                },
            );

            const [firstUser, secondUser] = await Promise.all([
                playlistImportService.importPlaylist(
                    "user_1",
                    previewData,
                    undefined,
                    { idempotencyKey: "shared-job-id" },
                ),
                playlistImportService.importPlaylist(
                    "user_2",
                    previewData,
                    undefined,
                    { idempotencyKey: "shared-job-id" },
                ),
            ]);

            expect(firstUser.playlistId).toBe("playlist-user_1");
            expect(secondUser.playlistId).toBe("playlist-user_2");
            expect(playlists.size).toBe(2);
            expect(mockPrisma.playlist.findUnique).toHaveBeenNthCalledWith(1, {
                where: {
                    userId_mixId: {
                        userId: "user_1",
                        mixId: "generic-import-job:shared-job-id",
                    },
                },
                select: { id: true },
            });
            expect(mockPrisma.playlist.findUnique).toHaveBeenNthCalledWith(2, {
                where: {
                    userId_mixId: {
                        userId: "user_2",
                        mixId: "generic-import-job:shared-job-id",
                    },
                },
                select: { id: true },
            });
        });

        it("uses overrideName when provided", async () => {
            await playlistImportService.importPlaylist(
                "user_1",
                previewData,
                "Custom Name",
            );

            expect(mockPrisma.playlist.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        name: "Custom Name",
                    }),
                }),
            );
        });

        it("rejects when previewData contains non-existent trackId", async () => {
            // Override: ID validation returns empty — the referenced trackId doesn't exist
            mockPrisma.track.findMany.mockImplementationOnce(async () => []);

            const badPreviewData = {
                playlistName: "Bad Refs",
                resolved: [
                    {
                        index: 0,
                        artist: "A1",
                        title: "T1",
                        source: "local" as const,
                        confidence: 100,
                        trackId: "nonexistent_track_id",
                    },
                ],
                summary: {
                    total: 1,
                    local: 1,
                    youtube: 0,
                    tidal: 0,
                    unresolved: 0,
                },
            };

            await expect(
                playlistImportService.importPlaylist("user_1", badPreviewData),
            ).rejects.toThrow(/invalid track reference/i);

            expect(mockPrisma.$transaction).not.toHaveBeenCalled();
        });

        it("rejects when previewData contains non-existent trackYtMusicId", async () => {
            // No YT music rows exist for the given ID
            mockPrisma.trackYtMusic.findMany.mockResolvedValueOnce([]);

            const badPreviewData = {
                playlistName: "Bad YT Refs",
                resolved: [
                    {
                        index: 0,
                        artist: "A1",
                        title: "T1",
                        source: "youtube" as const,
                        confidence: 85,
                        trackYtMusicId: "nonexistent_yt_id",
                    },
                ],
                summary: {
                    total: 1,
                    local: 0,
                    youtube: 1,
                    tidal: 0,
                    unresolved: 0,
                },
            };

            await expect(
                playlistImportService.importPlaylist("user_1", badPreviewData),
            ).rejects.toThrow(/invalid track reference/i);

            expect(mockPrisma.$transaction).not.toHaveBeenCalled();
        });

        it("fails without partial writes when transactional item creation errors", async () => {
            mockPrisma.playlistItem.createMany.mockRejectedValueOnce(
                new Error("createMany failed"),
            );

            await expect(
                playlistImportService.importPlaylist("user_1", previewData),
            ).rejects.toThrow("createMany failed");

            expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
            expect(
                mockTrackMappingService.createMapping,
            ).not.toHaveBeenCalled();
        });
    });
});
