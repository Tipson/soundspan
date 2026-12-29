import type { AudioReviewFilters } from "./api/media";

/**
 * The single source of truth for React Query cache keys.
 *
 * Every queryKey in the app must come from this factory (a lint rule bans
 * literal `queryKey: [...]` arrays elsewhere), so key shapes can change
 * without silently orphaning hand-written twins in invalidation sites
 * (GH #786). `...All()` entries are prefix keys for invalidating every
 * parameterized variant of a domain.
 */

export type AlbumDetailsSource = "library" | "remote" | "discovery";
const audioReviewsKey = ["admin", "audio-reviews"] as const;
export const queryKeys = {
    // Artist queries
    artist: (id: string) => ["artist", id] as const,
    artistDetails: (id: string, source?: "library" | "discovery" | null) =>
        ["artist", "details", id, source || "unknown"] as const,
    artistTracks: (id: string) => ["artist", "tracks", id] as const,
    artistLibrary: (id: string) => ["artist", "library", id] as const,
    artistDiscovery: (id: string) => ["artist", "discovery", id] as const,
    ytMusicArtist: (channelId: string) =>
        ["artist", "ytmusic", channelId] as const,
    ytMusicAlbum: (browseId: string) => ["album", "ytmusic", browseId] as const,

    // Album queries
    album: (id: string) => ["album", id] as const,
    albumDetails: (id: string, source?: AlbumDetailsSource | null) =>
        ["album", "details", id, source || "unknown"] as const,
    albumLibrary: (id: string) => ["album", "library", id] as const,
    albumDiscovery: (id: string) => ["album", "discovery", id] as const,
    albums: (filters?: Record<string, unknown>) => ["albums", filters] as const,
    // Library queries
    library: () => ["library"] as const,
    libraryArtists: (params: {
        filter?: string;
        sortBy?: string;
        limit?: number;
        offset?: number;
        origin?: string;
    }) => ["library", "artists", params] as const,
    libraryAlbums: (params: {
        filter?: string;
        sortBy?: string;
        limit?: number;
        offset?: number;
        origin?: string;
    }) => ["library", "albums", params] as const,
    libraryTracks: (params: {
        sortBy?: string;
        limit?: number;
        offset?: number;
        origin?: string;
    }) => ["library", "tracks", params] as const,
    likedPlaylist: (limit: number = 10_000) =>
        ["library", "liked-playlist", limit] as const,
    savedMusicAll: () => ["library", "saved"] as const,
    savedMusic: (
        type: "album" | "artist" | undefined,
        limit: number,
        offset: number,
    ) => ["library", "saved", "list", type ?? "all", limit, offset] as const,
    savedMusicStatus: (type: string, source: string, entityId: string) =>
        ["library", "saved", "status", type, source, entityId] as const,
    recentlyListened: (limit?: number) =>
        ["library", "recently-listened", limit] as const,
    recentlyAdded: (limit?: number) =>
        ["library", "recently-added", limit] as const,

    // Recommendations
    recommendations: (limit?: number) => ["recommendations", limit] as const,
    similarArtists: (seedArtistId: string, limit?: number) =>
        ["recommendations", "artists", seedArtistId, limit] as const,
    similarAlbums: (seedAlbumId: string, limit?: number) =>
        ["recommendations", "albums", seedAlbumId, limit] as const,

    // Search
    librarySearchAll: () => ["search", "library"] as const,
    savedMusicSearchAll: () => ["search", "saved-music"] as const,
    savedMusicSearch: (query: string, type: "album" | "artist") =>
        ["search", "saved-music", query, type] as const,
    serviceCatalog: (query: string) => ["service-catalog", query] as const,
    search: (query: string, type?: string, limit?: number, source?: string) =>
        ["search", "library", query, type, limit, source] as const,
    searchTracks: (query: string, source?: string) =>
        ["search", "library", "tracks", query, source] as const,
    discoverSearch: (
        query: string,
        type?: string,
        limit?: number,
        scope?: string,
    ) => ["search", "discover", query, type, limit, scope] as const,
    discoverSimilar: (artist: string, mbid: string, limit: number) =>
        ["search", "discover", "similar", artist, mbid, limit] as const,
    musicBrainzArtistSearch: (query: string) =>
        ["search", "musicbrainz", "artists", query.trim()] as const,

    // Playlists
    playlists: () => ["playlists"] as const,
    playlist: (id: string) => ["playlist", id] as const,
    playlistPages: (id: string) => ["playlist", id, "pages"] as const,

    // Discover Weekly
    discoverWeekly: () => ["discover", "weekly"] as const,

    // Mixes
    mixes: () => ["mixes"] as const,
    /** Omit the UTC day to invalidate every daily composition. */
    personalDailyMixes: (utcDay?: string | null) =>
        utcDay
            ? (["home", "personalized", "daily-mixes", utcDay] as const)
            : (["home", "personalized", "daily-mixes"] as const),
    mix: (id: string) => ["mix", id] as const,

    // Popular artists
    popularArtists: (limit?: number) => ["popular-artists", limit] as const,

    // Audiobooks
    audiobooks: (params?: { limit?: number; offset?: number }) =>
        ["audiobooks", params?.limit ?? null, params?.offset ?? null] as const,
    audiobook: (id: string) => ["audiobook", id] as const,

    // Podcasts
    podcasts: () => ["podcasts"] as const,
    podcast: (id: string) => ["podcast", id] as const,
    topPodcasts: (limit?: number, genreId?: number) =>
        ["podcasts", "top", limit, genreId] as const,

    // Home browse feed
    homeFeaturedPlaylists: (limit?: number) =>
        ["home", "featured-playlists", limit] as const,
    personalizedHomeAll: (surface?: "home" | "wave" | "made-for-you") =>
        surface
            ? (["home", "personalized", surface] as const)
            : (["home", "personalized"] as const),
    personalizedHome: (
        limit: number,
        mode: "for-you" | "new" | "familiar" = "for-you",
        mood:
            | "calm"
            | "energetic"
            | "focus"
            | "workout"
            | "favorites"
            | "forgotten"
            | null = null,
        surface: "home" | "wave" | "made-for-you" = "home",
        language: "any" | "ru" | "foreign" = "any",
    ) =>
        language !== "any"
            ? ([
                  "home",
                  "personalized",
                  surface,
                  limit,
                  mode,
                  mood,
                  language,
              ] as const)
            : mood
              ? (["home", "personalized", surface, limit, mode, mood] as const)
              : (["home", "personalized", surface, limit, mode] as const),
    tasteProfile: (accountId: string) =>
        ["taste-profile", accountId.trim()] as const,
    tasteArtistCatalog: (genres: readonly string[]) =>
        ["taste-artist-catalog", genres] as const,

    // Browse (YT Music) — used by Explore page
    browseHomeShelves: () => ["browse", "ytmusic", "home"] as const,
    browseCharts: () => ["browse", "ytmusic", "charts"] as const,
    browseCategories: () => ["browse", "ytmusic", "categories"] as const,
    browseYtMusicMixes: () => ["browse", "ytmusic", "mixes"] as const,

    // Provider browse content used by Explore pages

    // Prefix keys for whole-domain invalidation of the parameterized entries
    libraryArtistsAll: () => ["library", "artists"] as const,
    libraryAlbumsAll: () => ["library", "albums"] as const,
    libraryTracksAll: () => ["library", "tracks"] as const,
    likedPlaylistAll: () => ["library", "liked-playlist"] as const,

    // Library radio aggregates
    libraryGenres: () => ["library", "genres"] as const,
    libraryDecades: () => ["library", "decades"] as const,
    radioMosaic: (
        filterType: string,
        filterValue: string,
        tileCount: number,
        dailySeed: string,
    ) =>
        [
            "radio",
            "mosaic",
            filterType,
            filterValue,
            tileCount,
            dailySeed,
        ] as const,

    // Notifications
    notifications: () => ["notifications"] as const,
    unreadNotificationCount: () => ["unread-notification-count"] as const,

    // Downloads
    downloadHistory: () => ["download-history"] as const,
    activeDownloads: () => ["active-downloads"] as const,

    // Audio reviews
    audioReviewsAll: () => audioReviewsKey,
    audioReviews: (page: number, filters: AudioReviewFilters) =>
        [...audioReviewsKey, page, filters] as const,
    audioAnalysisLyrics: (id: string) =>
        ["admin", "audio-analysis-lyrics", id] as const,

    // Enrichment admin surfaces
    testApplications: (cursor: string | null) =>
        ["admin", "test-applications", cursor] as const,
    enrichmentFailuresAll: () => ["enrichment-failures"] as const,
    enrichmentFailures: (type: string, page: number) =>
        ["enrichment-failures", type, page] as const,
    enrichmentFailureCounts: () => ["enrichment-failure-counts"] as const,
    enrichmentProgress: () => ["enrichment-progress"] as const,
    onlineAnalysisProgress: () => ["online-analysis-progress"] as const,
    enrichmentStatus: () => ["enrichment-status"] as const,
    enrichmentConcurrency: () => ["enrichment-concurrency"] as const,
    analysisWorkers: () => ["analysis-workers"] as const,

    // Peer playlists
    peerPlaylistsAll: () => ["peer-playlists"] as const,
    peerPlaylistsBrowse: () => ["peer-playlists", "browse"] as const,
    peerPlaylistDetail: (peerId: string, remoteId: string) =>
        ["peer-playlists", "detail", peerId, remoteId] as const,
    peerPlaylistsFollowed: () => ["peer-playlists", "followed"] as const,

    // Track preference
    trackPreference: (trackId: string) =>
        ["track-preference", trackId] as const,

    // Music requests
    musicRequests: () => ["music-requests"] as const,

    // Settings
    userSettings: () => ["user-settings"] as const,
    scrobblingStatus: () => ["scrobbling-status"] as const,

    // Podcast discovery
    podcastDiscoveryGenres: () => ["podcasts", "discovery", "genres"] as const,
    podcastPeers: () => ["podcasts", "peers"] as const,

    // Player overlay related-content
    playerRelated: (trackId: string | undefined) =>
        ["player-related", trackId] as const,
    playerRelatedTracks: (trackId: string | undefined) =>
        ["player-related-tracks", trackId] as const,
    playerRelatedArtists: (
        artistName: string | undefined,
        artistMbid: string | undefined,
    ) => ["player-related-artists", artistName, artistMbid] as const,
    playerRelatedAlbums: (artistId: string | undefined) =>
        ["player-related-albums", artistId] as const,
};
