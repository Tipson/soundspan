const mockYoutubeStream = jest.fn();
const mockYoutubePlaylist = jest.fn();
const mockFindTidal = jest.fn();
const mockFindYoutube = jest.fn();

jest.mock("../../youtubeMusic", () => ({
    ytMusicService: {
        getStreamProxy: mockYoutubeStream,
        getPlaylistForImport: mockYoutubePlaylist,
    },
}));
jest.mock("../../../utils/db", () => ({
    prisma: {
        trackTidal: { findMany: mockFindTidal },
        trackYtMusic: { findMany: mockFindYoutube },
    },
}));

import { remoteProviderAdapters } from "../adapters";
import { YOUTUBE_PLAYLIST_IMPORT_MAX_TRACKS } from "../../youtubePlaylistImport";

describe("remote provider adapter table", () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it("keeps historical TIDAL rows readable without exposing runtime operations", async () => {
        const adapter = remoteProviderAdapters.tidal;
        mockFindTidal.mockResolvedValueOnce([]);

        await expect(
            adapter.streamTrack({
                userId: "user-1",
                tidalTrackId: 42,
                quality: "HIGH",
                range: "bytes=0-9",
            }),
        ).resolves.toBeNull();
        await expect(
            adapter.fetchPlaylist({
                sourceId: "playlist-1",
                userId: "user-1",
                authenticated: true,
                quality: "HIGH",
            }),
        ).rejects.toThrow("TIDAL provider has been retired");
        await adapter.findTracksByIds(["tidal-row-1"]);

        expect(mockFindTidal).toHaveBeenCalledWith({
            where: { id: { in: ["tidal-row-1"] } },
        });
    });

    it("routes YouTube operations to YouTube Music services", async () => {
        const adapter = remoteProviderAdapters.youtube;
        mockYoutubeStream.mockResolvedValueOnce(null);
        mockYoutubePlaylist.mockResolvedValueOnce({
            id: "playlist-2",
            title: "YT",
            description: "",
            trackCount: 0,
            thumbnailUrl: null,
            tracks: [],
        });
        mockFindYoutube.mockResolvedValueOnce([]);

        await adapter.streamTrack({
            userId: "oauth-user",
            youtubeVideoId: "video-1",
            quality: "LOW",
        });
        await adapter.fetchPlaylist({
            sourceId: "playlist-2",
            userId: "oauth-user",
            authenticated: true,
            quality: "HIGH",
        });
        await adapter.findTracksByIds(["yt-row-1"]);

        expect(mockYoutubeStream).toHaveBeenCalledWith(
            "oauth-user",
            "video-1",
            "LOW",
            undefined,
        );
        expect(mockYoutubePlaylist).toHaveBeenCalledWith(
            "playlist-2",
            "oauth-user",
        );
        expect(mockFindYoutube).toHaveBeenCalledWith({
            where: { id: { in: ["yt-row-1"] } },
        });
    });

    it("imports every YouTube playlist position beyond the browse page", async () => {
        const adapter = remoteProviderAdapters.youtube;
        const tracks = Array.from({ length: 150 }, (_, index) => ({
            videoId: `video-${index}`,
            title: `Song ${index}`,
            artist: "Artist",
            artists: ["Artist"],
            album: "Album",
            duration: 180,
            thumbnailUrl: null,
        }));
        mockYoutubePlaylist.mockResolvedValueOnce({
            id: "PLlong",
            title: "Long playlist",
            description: "",
            trackCount: tracks.length,
            thumbnailUrl: null,
            tracks,
        });

        const result = await adapter.fetchPlaylist({
            sourceId: "PLlong",
            userId: "__public__",
            authenticated: false,
            quality: "HIGH",
        });

        expect(result.name).toBe("Long playlist");
        expect(result.tracks).toHaveLength(150);
        expect(result.tracks[0]).toEqual(
            expect.objectContaining({ videoId: "video-0", title: "Song 0" }),
        );
        expect(result.tracks[149]).toEqual(
            expect.objectContaining({ videoId: "video-149" }),
        );
        expect(mockYoutubePlaylist).toHaveBeenCalledWith(
            "PLlong",
            "__public__",
        );
    });

    it("fails closed when YouTube returns fewer positions than declared", async () => {
        const adapter = remoteProviderAdapters.youtube;
        mockYoutubePlaylist.mockResolvedValueOnce({
            id: "PLshort",
            title: "Short playlist",
            description: "",
            trackCount: 150,
            thumbnailUrl: null,
            tracks: Array.from({ length: 100 }, (_, index) => ({
                videoId: `video-${index}`,
                title: `Song ${index}`,
                artist: "Artist",
                artists: ["Artist"],
                album: "Album",
                duration: 180,
                thumbnailUrl: null,
            })),
        });

        await expect(
            adapter.fetchPlaylist({
                sourceId: "PLshort",
                userId: "__public__",
                authenticated: false,
                quality: "HIGH",
            }),
        ).rejects.toMatchObject({
            code: "incomplete",
            providerFailure: false,
        });
    });

    it("fails closed when YouTube omits the declared track count", async () => {
        const adapter = remoteProviderAdapters.youtube;
        mockYoutubePlaylist.mockResolvedValueOnce({
            id: "PLuncounted",
            title: "Uncounted playlist",
            description: "",
            trackCount: undefined as unknown as number,
            thumbnailUrl: null,
            tracks: [
                {
                    videoId: "video-0",
                    title: "Song 0",
                    artist: "Artist",
                    artists: ["Artist"],
                    album: "Album",
                    duration: 180,
                    thumbnailUrl: null,
                },
            ],
        });

        await expect(
            adapter.fetchPlaylist({
                sourceId: "PLuncounted",
                userId: "__public__",
                authenticated: false,
                quality: "HIGH",
            }),
        ).rejects.toMatchObject({
            code: "malformed",
            providerFailure: false,
        });
    });

    it("imports a playlist at the safe import limit", async () => {
        const adapter = remoteProviderAdapters.youtube;
        const tracks = Array.from(
            { length: YOUTUBE_PLAYLIST_IMPORT_MAX_TRACKS },
            (_, index) => ({
                videoId: `video-${index}`,
                title: `Song ${index}`,
                artist: "Artist",
                artists: ["Artist"],
                album: "Album",
                duration: 180,
                thumbnailUrl: null,
            }),
        );
        mockYoutubePlaylist.mockResolvedValueOnce({
            id: "PLmax",
            title: "Maximum playlist",
            description: "",
            trackCount: YOUTUBE_PLAYLIST_IMPORT_MAX_TRACKS,
            thumbnailUrl: null,
            tracks,
        });

        const result = await adapter.fetchPlaylist({
            sourceId: "PLmax",
            userId: "__public__",
            authenticated: false,
            quality: "HIGH",
        });

        expect(result.tracks).toHaveLength(YOUTUBE_PLAYLIST_IMPORT_MAX_TRACKS);
        expect(result.tracks[YOUTUBE_PLAYLIST_IMPORT_MAX_TRACKS - 1]).toEqual(
            expect.objectContaining({ videoId: "video-9999" }),
        );
    });

    it("fails closed when YouTube exceeds the safe import limit", async () => {
        const adapter = remoteProviderAdapters.youtube;
        mockYoutubePlaylist.mockResolvedValueOnce({
            id: "PLhuge",
            title: "Huge playlist",
            description: "",
            trackCount: YOUTUBE_PLAYLIST_IMPORT_MAX_TRACKS + 1,
            thumbnailUrl: null,
            tracks: Array.from(
                { length: YOUTUBE_PLAYLIST_IMPORT_MAX_TRACKS + 1 },
                (_, index) => ({ videoId: `video-${index}` }),
            ),
        });

        await expect(
            adapter.fetchPlaylist({
                sourceId: "PLhuge",
                userId: "__public__",
                authenticated: false,
                quality: "HIGH",
            }),
        ).rejects.toMatchObject({
            code: "limit",
            providerFailure: false,
        });
    });

    it("marks a failed YouTube playlist fetch as a retryable provider outage", async () => {
        const adapter = remoteProviderAdapters.youtube;
        mockYoutubePlaylist.mockRejectedValueOnce(
            Object.assign(new Error("sidecar unavailable"), {
                response: { status: 503 },
            }),
        );

        await expect(
            adapter.fetchPlaylist({
                sourceId: "PLdown",
                userId: "__public__",
                authenticated: false,
                quality: "HIGH",
            }),
        ).rejects.toMatchObject({
            code: "unavailable",
            providerFailure: true,
        });
    });

    it("passes cancellation through the YouTube adapter without changing legacy callers", async () => {
        const controller = new AbortController();
        mockYoutubeStream.mockResolvedValueOnce(null);
        await remoteProviderAdapters.youtube.streamTrack({
            userId: "user",
            youtubeVideoId: "video",
            quality: "high",
            signal: controller.signal,
        });
        expect(mockYoutubeStream).toHaveBeenCalledWith(
            "user",
            "video",
            "high",
            undefined,
            { signal: controller.signal },
        );
    });
});
