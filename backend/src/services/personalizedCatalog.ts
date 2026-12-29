import { createHash } from "node:crypto";
import type { UnifiedTrackYtMusicRecord } from "./unifiedTrackResponse";
import { normalizeYtMusicTrack } from "./unifiedTrackResponse";
import {
    ytMusicService,
    type YtMusicRadioQueue,
    type YtMusicRadioTrack,
} from "./youtubeMusic";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { withTimeout } from "../utils/withTimeout";
import { parseStoredTasteProfile } from "./tasteProfile";
import { listenBrainzRecommendationAdapter } from "./recommendations/listenBrainzAdapter";
import { isWaveMusicCandidate } from "./recommendations/wavePolicy";
import { isEarlyRecommendationSkip } from "./recommendations/playbackEvidence";
import type { RadioRequestExecution } from "./recommendations/radioRequestExecution";
import {
    personalNativeCandidateService,
    selectPersonalRadioSeeds,
    toNativePersonalizedTrack,
    type PersonalNativeCandidateService,
    type NativePersonalCandidateBatch,
} from "./recommendations/personalNativeCandidates";
import {
    buildPersonalizedRepeatExclusions,
    songRepeatKey,
} from "./personalizedRepeatPolicy";
export { songRepeatKey } from "./personalizedRepeatPolicy";

const PLAY_SIGNAL_READ_LIMIT = 1_000;
const TASTE_PLAY_SIGNAL_LIMIT = 100;
const COLLECTION_SIGNAL_READ_LIMIT = 2_000;
const MAX_RADIO_SEEDS = 3;
const MAX_HOME_SHELF_LIMIT = 25;
const MIN_RADIO_RESULT_LIMIT = 12;
const MAX_RADIO_RESULT_LIMIT = 50;
const MAX_CONTINUATION_CURSOR = 1_000_000;
const MAX_CONTINUATION_EXCLUSIONS = 80;
const MAX_DISCOVERY_CANDIDATES = 100;
const MAX_DISCOVERY_TRACKS_PER_ARTIST = 2;
const log = logger.child("PersonalizedCatalog");

/** Wave policies exposed by the personalized catalog endpoint. */
export type PersonalizedWaveMode = "for-you" | "new" | "familiar";

/** Independent mood or listening-context filter applied to a Wave policy. */
export type PersonalizedWaveMood =
    | "calm"
    | "energetic"
    | "focus"
    | "workout"
    | "favorites"
    | "forgotten";

/** Final client-observed playback outcomes used as taste signals. */
export type PersonalizedPlaybackOutcome =
    | "meaningful"
    | "completed"
    | "skipped"
    | "failed"
    | null;

const YOUTUBE_TRACK_SELECT = {
    id: true,
    videoId: true,
    title: true,
    artist: true,
    album: true,
    duration: true,
    thumbnailUrl: true,
    artistId: true,
    albumId: true,
} as const;

/** Remote-only user signals consumed by the personalized catalog engine. */
export interface PersonalizedCatalogSignals {
    recentPlays: UnifiedTrackYtMusicRecord[];
    likedTracks: UnifiedTrackYtMusicRecord[];
    playlistTracks: UnifiedTrackYtMusicRecord[];
    tasteSeedTracks?: UnifiedTrackYtMusicRecord[];
    dislikedEntityIds: string[];
    dislikedTracks?: UnifiedTrackYtMusicRecord[];
    playbackSignals?: PersonalizedPlaybackSignal[];
}

/** One persisted playback observation joined to its playable YT identity. */
export interface PersonalizedPlaybackSignal {
    track: UnifiedTrackYtMusicRecord;
    listenedSeconds: number | null;
    completionRatio: number | null;
    outcome: PersonalizedPlaybackOutcome;
    playedAt: Date | null;
    waveMode: PersonalizedWaveMode | null;
}

/** Dependencies kept behind the personalized catalog module boundary. */
export interface PersonalizedCatalogDependencies {
    loadSignals: (userId: string) => Promise<PersonalizedCatalogSignals>;
    loadDislikedEntityIds: (
        userId: string,
        canonicalEntityIds: string[],
    ) => Promise<string[]>;
    getRadio: (
        seedVideoId: string,
        limit: number,
    ) => Promise<YtMusicRadioQueue>;
    getListenBrainzCandidates: (
        userId: string,
        limit: number,
        cursor: number,
    ) => Promise<
        UnifiedTrackYtMusicRecord[] | PersonalizedExternalCandidateBatch
    >;
    now?: () => Date;
    /** Exact owned native producer; omitted by legacy-only integrations. */
    nativeCandidates?: Pick<
        PersonalNativeCandidateService,
        "prepare" | "getBatch"
    >;
}

export interface PersonalizedExternalCandidateBatch {
    candidates: UnifiedTrackYtMusicRecord[];
    degradedSources: string[];
}

/** Bounded continuation context supplied by one provider-radio session. */
export interface PersonalizedCatalogOptions {
    /** Server-owned bounded personal request; never supplied through public query data. */
    execution?: RadioRequestExecution;
    /** Source operation cancellation, independent of shared legacy radio caches. */
    sourceSignal?: AbortSignal;
    cursor?: number;
    excludeVideoIds?: readonly string[];
    mode?: PersonalizedWaveMode;
    mood?: PersonalizedWaveMood;
    /** Wave suppresses recent actual listening; Home keeps its Listen Again shelf. */
    surface?: "home" | "wave" | "made-for-you" | "weekly";
    /** Explicit local listening period for the daylist-style mix only. */
    listeningContext?: {
        localHour: number;
        timezoneOffsetMinutes: number;
    };
}

/** Playable legacy YouTube row shared by personalized producers. */
export interface PersonalizedYoutubeTrack {
    id: string;
    title: string;
    duration: number;
    trackNo: null;
    artist: {
        id: string | null;
        name: string;
    };
    album: {
        id: string | null;
        title: string;
        coverArt: string;
        artist: {
            id: string | null;
            name: string;
        };
    };
    source: "youtube";
    streamSource: "youtube";
    youtubeVideoId: string;
    provider: {
        tidalTrackId: null;
        youtubeVideoId: string;
    };
}

/** Exact native public row; legacy identities are absent and recording metadata is sanitized. */
export interface PersonalizedNativeTrack extends Omit<
    PersonalizedYoutubeTrack,
    "source" | "streamSource" | "youtubeVideoId" | "provider"
> {
    source: "vk" | "yandex";
    streamSource: "vk" | "yandex";
    youtubeVideoId?: never;
    musicSourceRecording: import("./musicSources/types").MusicSourceTrack;
    provider: {
        source: "vk" | "yandex";
        providerTrackId: string;
        youtubeVideoId: null;
        tidalTrackId: null;
    };
}

/** Directly playable public personal row without source substitution. */
export type PersonalizedTrack =
    | PersonalizedYoutubeTrack
    | PersonalizedNativeTrack;

/** Stable response contract for the personalized home endpoint. */
export interface PersonalizedHomeFeed {
    shelves: {
        listenAgain: PersonalizedTrack[];
        quickPicks: PersonalizedTrack[];
        discovery: PersonalizedTrack[];
    };
    degraded: boolean;
    reason:
        | "insufficient_signals"
        | "provider_partial_failure"
        | "provider_unavailable"
        | null;
    seedCount: number;
    nextCursor: number;
    degradedSources?: string[];
}

type TrackLike = Partial<UnifiedTrackYtMusicRecord> &
    Partial<YtMusicRadioTrack>;

function normalizeExternalCandidateBatch(
    value: UnifiedTrackYtMusicRecord[] | PersonalizedExternalCandidateBatch,
): PersonalizedExternalCandidateBatch {
    if (Array.isArray(value)) {
        return { candidates: value, degradedSources: [] };
    }
    return {
        candidates: Array.isArray(value?.candidates) ? value.candidates : [],
        degradedSources: Array.isArray(value?.degradedSources)
            ? [...new Set(value.degradedSources.filter(Boolean))]
            : [],
    };
}

function nonBlank(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function normalizeVideoId(value: unknown): string | null {
    const normalized = nonBlank(value);
    if (!normalized) return null;
    return normalized.startsWith("yt:")
        ? nonBlank(normalized.slice(3))
        : normalized;
}

function isExcludedSong(
    track: PersonalizedYoutubeTrack,
    excludedSongKeys: ReadonlySet<string>,
): boolean {
    if (excludedSongKeys.size === 0) return false;
    const key = songRepeatKey(track.artist.name, track.title);
    return key !== null && excludedSongKeys.has(key);
}

function resolveArtist(track: TrackLike): string {
    const direct = nonBlank(track.artist);
    if (direct) return direct;

    if (Array.isArray(track.artists)) {
        for (const artist of track.artists) {
            const normalized = nonBlank(artist);
            if (normalized) return normalized;
        }
    }

    return "Unknown Artist";
}

function safeDuration(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? Math.round(value)
        : 0;
}

function fallbackCover(videoId: string): string {
    return `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`;
}

function toPersonalizedTrack(
    candidate: unknown,
): PersonalizedYoutubeTrack | null {
    if (
        typeof candidate !== "object" ||
        candidate === null ||
        Array.isArray(candidate)
    ) {
        return null;
    }
    const track = candidate as TrackLike;
    const videoId = normalizeVideoId(track.videoId);
    if (!videoId) return null;

    const safeTrack: UnifiedTrackYtMusicRecord = {
        id: nonBlank(track.id) ?? `radio:${videoId}`,
        videoId,
        title: nonBlank(track.title) ?? "Unknown Track",
        artist: resolveArtist(track),
        album: nonBlank(track.album) ?? "Single",
        duration: safeDuration(track.duration),
        thumbnailUrl: nonBlank(track.thumbnailUrl) ?? fallbackCover(videoId),
        artistId: nonBlank(track.artistId),
        albumId: nonBlank(track.albumId),
    };
    const normalized = normalizeYtMusicTrack(safeTrack);
    const coverArt = normalized.album.coverArt ?? fallbackCover(videoId);

    return {
        id: `yt:${videoId}`,
        title: normalized.title,
        duration: normalized.duration,
        trackNo: null,
        artist: normalized.artist,
        album: {
            ...normalized.album,
            coverArt,
            artist: normalized.artist,
        },
        source: "youtube",
        streamSource: "youtube",
        youtubeVideoId: videoId,
        provider: {
            tidalTrackId: null,
            youtubeVideoId: videoId,
        },
    };
}

function collectDistinctTracks(
    candidates: readonly unknown[],
    excludedVideoIds: Set<string>,
    limit: number,
    excludedSongKeys: ReadonlySet<string> = new Set(),
): PersonalizedYoutubeTrack[] {
    const tracks: PersonalizedYoutubeTrack[] = [];
    const seen = new Set<string>();

    for (const candidate of candidates) {
        const track = toPersonalizedTrack(candidate);
        if (
            !track ||
            excludedVideoIds.has(track.youtubeVideoId) ||
            isExcludedSong(track, excludedSongKeys) ||
            seen.has(track.youtubeVideoId)
        ) {
            continue;
        }
        seen.add(track.youtubeVideoId);
        tracks.push(track);
        if (tracks.length >= limit) break;
    }

    return tracks;
}

function collectInterleavedDistinctTracks(
    queues: readonly (readonly unknown[])[],
    excludedVideoIds: Set<string>,
    limit: number,
    excludedSongKeys: ReadonlySet<string> = new Set(),
): PersonalizedYoutubeTrack[] {
    const tracks: PersonalizedYoutubeTrack[] = [];
    const seen = new Set<string>();
    const nextIndexes = queues.map(() => 0);
    let foundTrackInRound = true;

    while (tracks.length < limit && foundTrackInRound) {
        foundTrackInRound = false;
        for (let queueIndex = 0; queueIndex < queues.length; queueIndex += 1) {
            const queue = queues[queueIndex] ?? [];
            let nextIndex = nextIndexes[queueIndex] ?? 0;
            while (nextIndex < queue.length) {
                const track = toPersonalizedTrack(queue[nextIndex]);
                nextIndex += 1;
                nextIndexes[queueIndex] = nextIndex;
                if (
                    !track ||
                    excludedVideoIds.has(track.youtubeVideoId) ||
                    isExcludedSong(track, excludedSongKeys) ||
                    seen.has(track.youtubeVideoId)
                ) {
                    continue;
                }

                seen.add(track.youtubeVideoId);
                tracks.push(track);
                foundTrackInRound = true;
                break;
            }
            if (tracks.length >= limit) break;
        }
    }

    return tracks;
}

function addTrackIds(
    target: Set<string>,
    tracks: PersonalizedYoutubeTrack[],
): void {
    for (const track of tracks) target.add(track.youtubeVideoId);
}

interface PersonalizedPreferenceProfile {
    trackScores: Map<string, number>;
    artistScores: Map<string, number>;
    knownVideoIds: Set<string>;
    knownArtists: Set<string>;
    suppressedArtists: Set<string>;
}

function normalizedArtistKey(value: string): string {
    return value.trim().toLocaleLowerCase("en-US");
}

function addScore(scores: Map<string, number>, key: string, delta: number) {
    scores.set(key, (scores.get(key) ?? 0) + delta);
}

function playbackSignalScore(signal: PersonalizedPlaybackSignal): number {
    const ratio = signal.completionRatio ?? 0;
    const listenedSeconds = signal.listenedSeconds ?? 0;
    // Provider/network failures are availability telemetry, never evidence of
    // dislike. Penalizing them made transient YouTube failures distort taste.
    if (signal.outcome === "failed") return 0;
    if (isEarlyRecommendationSkip(signal)) return -8;
    if (signal.outcome === "completed" || ratio >= 0.85) return 6;
    // A late or unmeasured Next action is not a dislike. Match the Hybrid
    // interpretation; retain near-complete listening as a positive signal.
    if (signal.outcome === "skipped") return 0;
    if (
        signal.outcome === "meaningful" ||
        ratio >= 0.5 ||
        listenedSeconds >= 240
    ) {
        return 3;
    }
    return 0;
}

function buildPreferenceProfile(
    signals: PersonalizedCatalogSignals,
): PersonalizedPreferenceProfile {
    const trackScores = new Map<string, number>();
    const trackArtists = new Map<string, string>();
    const knownVideoIds = new Set<string>();
    const knownArtists = new Set<string>();
    const positivePlayCounts = new Map<string, number>();
    const dislikedArtistVideos = new Map<string, Set<string>>();
    for (const candidate of signals.dislikedTracks ?? []) {
        const track = toPersonalizedTrack(candidate);
        if (!track || track.artist.name === "Unknown Artist") continue;
        const artist = normalizedArtistKey(track.artist.name);
        const videos = dislikedArtistVideos.get(artist) ?? new Set<string>();
        videos.add(track.youtubeVideoId);
        dislikedArtistVideos.set(artist, videos);
    }
    const suppressedArtists = new Set(
        [...dislikedArtistVideos].flatMap(([artist, videos]) =>
            videos.size >= 2 ? [artist] : [],
        ),
    );
    const playbackSignals = (signals.playbackSignals ?? []).slice(
        0,
        TASTE_PLAY_SIGNAL_LIMIT,
    );
    const explicitlyObservedVideoIds = new Set(
        playbackSignals
            .filter(
                (signal) =>
                    signal.outcome !== null ||
                    signal.listenedSeconds !== null ||
                    signal.completionRatio !== null,
            )
            .map((signal) => normalizeVideoId(signal.track.videoId))
            .filter((videoId): videoId is string => videoId !== null),
    );

    const register = (
        candidate: unknown,
        score: number,
        rememberArtist = score > 0,
    ) => {
        const track = toPersonalizedTrack(candidate);
        if (!track) return;
        knownVideoIds.add(track.youtubeVideoId);
        const artistKey = normalizedArtistKey(track.artist.name);
        if (rememberArtist) knownArtists.add(artistKey);
        trackArtists.set(track.youtubeVideoId, artistKey);
        addScore(trackScores, track.youtubeVideoId, score);
    };

    for (const track of signals.recentPlays) {
        const videoId = normalizeVideoId(track.videoId);
        if (videoId && explicitlyObservedVideoIds.has(videoId)) continue;
        register(track, 0.25);
    }
    // Collection membership is one signal, not a vote per copied playlist.
    const registerCollection = (tracks: readonly unknown[], score: number) => {
        const seen = new Set<string>();
        for (const candidate of tracks) {
            const track = toPersonalizedTrack(candidate);
            if (!track || seen.has(track.youtubeVideoId)) continue;
            seen.add(track.youtubeVideoId);
            register(candidate, score);
        }
    };
    registerCollection(signals.playlistTracks, 2);
    registerCollection(signals.tasteSeedTracks ?? [], 4);
    registerCollection(signals.likedTracks, 12);
    for (const signal of playbackSignals) {
        const score = playbackSignalScore(signal);
        register(signal.track, score, score > 0);
        const videoId = normalizeVideoId(signal.track.videoId);
        if (videoId && score >= 3) {
            positivePlayCounts.set(
                videoId,
                (positivePlayCounts.get(videoId) ?? 0) + 1,
            );
        }
    }

    for (const [videoId, count] of positivePlayCounts) {
        if (count > 1) {
            addScore(trackScores, videoId, Math.min(4, Math.log2(count) * 2));
        }
    }

    // A current explicit rejection overrides old listening and collection
    // votes. Otherwise the rejected song can remain a positive radio seed,
    // and another recording by that artist still receives its old boost.
    for (const candidate of signals.dislikedTracks ?? []) {
        const track = toPersonalizedTrack(candidate);
        if (!track) continue;
        trackArtists.set(
            track.youtubeVideoId,
            normalizedArtistKey(track.artist.name),
        );
        trackScores.set(track.youtubeVideoId, -8);
    }

    const artistScores = new Map<string, number>();
    for (const [videoId, score] of trackScores) {
        const artistKey = trackArtists.get(videoId);
        if (!artistKey) continue;
        addScore(artistScores, artistKey, Math.max(-12, Math.min(16, score)));
    }
    for (const [artistKey, score] of artistScores) {
        artistScores.set(artistKey, Math.max(-20, Math.min(24, score)));
        if (score < 0) knownArtists.delete(artistKey);
    }

    return {
        trackScores,
        artistScores,
        knownVideoIds,
        knownArtists,
        suppressedArtists,
    };
}

function listeningPeriod(hour: number): number {
    return hour < 6 ? 0 : hour < 12 ? 1 : hour < 18 ? 2 : 3;
}

/** Boosts observed listening in the same local period without assuming a mood. */
function buildTimeOfDayProfile(
    profile: PersonalizedPreferenceProfile,
    signals: PersonalizedCatalogSignals,
    context: NonNullable<PersonalizedCatalogOptions["listeningContext"]>,
): PersonalizedPreferenceProfile {
    const trackScores = new Map(profile.trackScores);
    const artistScores = new Map(profile.artistScores);
    const period = listeningPeriod(context.localHour);
    const boostedTracks = new Set<string>();
    const boostedArtists = new Set<string>();
    for (const signal of signals.playbackSignals ?? []) {
        const playedAt = signal.playedAt?.getTime();
        if (playedAt === undefined || !Number.isFinite(playedAt)) continue;
        const localHour = new Date(
            playedAt + context.timezoneOffsetMinutes * 60_000,
        ).getUTCHours();
        if (listeningPeriod(localHour) !== period) continue;
        const score = playbackSignalScore(signal);
        if (score <= 0) continue;
        const track = toPersonalizedTrack(signal.track);
        if (!track) continue;
        if (!boostedTracks.has(track.youtubeVideoId)) {
            addScore(trackScores, track.youtubeVideoId, Math.min(5, score));
            boostedTracks.add(track.youtubeVideoId);
        }
        const artist = normalizedArtistKey(track.artist.name);
        if (!boostedArtists.has(artist)) {
            addScore(artistScores, artist, Math.min(3, score / 2));
            boostedArtists.add(artist);
        }
    }
    return { ...profile, trackScores, artistScores };
}

function rankSignalTracks(
    candidates: readonly unknown[],
    excludedVideoIds: Set<string>,
    profile: PersonalizedPreferenceProfile,
    limit: number,
    rotationKey?: string,
    excludedSongKeys: ReadonlySet<string> = new Set(),
): PersonalizedYoutubeTrack[] {
    return collectDistinctTracks(
        candidates,
        excludedVideoIds,
        candidates.length,
        excludedSongKeys,
    )
        .filter(
            (track) =>
                !profile.suppressedArtists.has(
                    normalizedArtistKey(track.artist.name),
                ),
        )
        .map((track, originalIndex) => ({
            track,
            score: profile.trackScores.get(track.youtubeVideoId) ?? 0,
            originalIndex,
            tieBreak: rotationKey
                ? createHash("sha256")
                      .update(`${rotationKey}:${track.youtubeVideoId}`)
                      .digest("hex")
                : "",
        }))
        .filter((entry) => entry.score > 0)
        .sort(
            (left, right) =>
                right.score - left.score ||
                left.tieBreak.localeCompare(right.tieBreak) ||
                left.originalIndex - right.originalIndex,
        )
        .slice(0, limit)
        .map((entry) => entry.track);
}

function discoveryScore(
    track: PersonalizedYoutubeTrack,
    profile: PersonalizedPreferenceProfile,
    mode: PersonalizedWaveMode,
    originalIndex: number,
): number {
    const trackScore = profile.trackScores.get(track.youtubeVideoId) ?? 0;
    const artistKey = normalizedArtistKey(track.artist.name);
    const artistScore = profile.artistScores.get(artistKey) ?? 0;
    const knownTrack = profile.knownVideoIds.has(track.youtubeVideoId);
    const knownArtist = profile.knownArtists.has(artistKey);
    const providerOrder = Math.max(0, 2 - originalIndex * 0.02);

    if (mode === "new") {
        // Discover unheard songs, not necessarily unfamiliar artists. Keep
        // bounded taste affinity instead of overriding it with artist novelty.
        return providerOrder + (knownTrack ? -100 : 0) + artistScore * 0.1;
    }
    if (mode === "familiar") {
        return (
            providerOrder +
            trackScore * 1.2 +
            artistScore * 0.6 +
            (knownArtist ? 5 : -2)
        );
    }
    return (
        providerOrder +
        trackScore * 0.8 +
        artistScore * 0.35 +
        (knownTrack ? 0 : 0.5)
    );
}

function rankDiscoveryTracks(
    candidates: readonly PersonalizedYoutubeTrack[],
    profile: PersonalizedPreferenceProfile,
    mode: PersonalizedWaveMode,
    limit: number,
    capArtists: boolean,
): PersonalizedYoutubeTrack[] {
    const remaining = candidates
        // A lower score still backfills known songs when the provider pool is
        // short. Discoveries excludes known recordings, not familiar artists.
        .filter(
            (track) =>
                !profile.suppressedArtists.has(
                    normalizedArtistKey(track.artist.name),
                ) &&
                (mode !== "new" ||
                    !profile.knownVideoIds.has(track.youtubeVideoId)),
        )
        .map((track, originalIndex) => ({
            track,
            originalIndex,
            score: discoveryScore(track, profile, mode, originalIndex),
        }))
        .sort(
            (left, right) =>
                right.score - left.score ||
                left.originalIndex - right.originalIndex ||
                left.track.youtubeVideoId.localeCompare(
                    right.track.youtubeVideoId,
                ),
        );
    const selected: PersonalizedYoutubeTrack[] = [];
    const artistCounts = new Map<string, number>();
    const artistLimit = capArtists
        ? MAX_DISCOVERY_TRACKS_PER_ARTIST
        : Number.POSITIVE_INFINITY;
    let previousArtist: string | null = null;

    while (remaining.length > 0 && selected.length < limit) {
        const diverseIndex = remaining.findIndex((entry) => {
            const artist = normalizedArtistKey(entry.track.artist.name);
            return (
                artist !== previousArtist &&
                (artist === "unknown artist" ||
                    (artistCounts.get(artist) ?? 0) < artistLimit)
            );
        });
        const eligibleIndex =
            diverseIndex >= 0
                ? diverseIndex
                : remaining.findIndex((entry) => {
                      const artist = normalizedArtistKey(
                          entry.track.artist.name,
                      );
                      return (
                          artist === "unknown artist" ||
                          (artistCounts.get(artist) ?? 0) < artistLimit
                      );
                  });
        if (eligibleIndex < 0) break;
        const [next] = remaining.splice(eligibleIndex, 1);
        const artist = normalizedArtistKey(next.track.artist.name);
        artistCounts.set(artist, (artistCounts.get(artist) ?? 0) + 1);
        selected.push(next.track);
        previousArtist = artist;
    }
    return selected;
}

function selectDiverseSeedTracks(
    signals: PersonalizedCatalogSignals,
    dislikedVideoIds: Set<string>,
    cursor: number,
    profile: PersonalizedPreferenceProfile,
    mood?: PersonalizedWaveMood,
    rotationKey?: string,
): PersonalizedYoutubeTrack[] {
    const signalSources =
        mood === "favorites"
            ? [
                  signals.likedTracks,
                  signals.playlistTracks,
                  signals.recentPlays,
                  signals.tasteSeedTracks ?? [],
              ]
            : mood === "forgotten"
              ? [
                    signals.playlistTracks,
                    signals.likedTracks,
                    signals.recentPlays,
                    signals.tasteSeedTracks ?? [],
                ]
              : [
                    signals.recentPlays,
                    signals.likedTracks,
                    signals.playlistTracks,
                    signals.tasteSeedTracks ?? [],
                ];
    const selected: PersonalizedYoutubeTrack[] = [];
    const exclusions = new Set(dislikedVideoIds);
    const artists = new Set<string>();
    const rankedSource = (source: readonly unknown[]) => {
        // Equal-strength likes must not follow bulk-import order. Rotate a
        // stable account-specific artist mix as actual listening progresses.
        const ranked = rankSignalTracks(
            source,
            exclusions,
            profile,
            source.length,
            source === signals.recentPlays ? undefined : rotationKey,
        );
        return rotateCandidates(
            rotationKey ? ranked.filter(isWaveMusicCandidate) : ranked,
            cursor,
        );
    };
    const select = (track: PersonalizedYoutubeTrack) => {
        selected.push(track);
        exclusions.add(track.youtubeVideoId);
        artists.add(normalizedArtistKey(track.artist.name));
    };

    for (const source of signalSources) {
        if (selected.length >= MAX_RADIO_SEEDS) break;
        const track = rankedSource(source).find(
            (candidate) =>
                !artists.has(normalizedArtistKey(candidate.artist.name)),
        );
        if (!track) continue;
        select(track);
    }

    if (selected.length < MAX_RADIO_SEEDS) {
        for (const track of rankedSource(signalSources.flat())) {
            if (selected.length >= MAX_RADIO_SEEDS) break;
            if (artists.has(normalizedArtistKey(track.artist.name))) continue;
            select(track);
        }
    }

    return selected;
}

function rotateCandidates<T>(candidates: readonly T[], cursor: number): T[] {
    if (candidates.length < 2) return [...candidates];
    const offset = cursor % candidates.length;
    return [...candidates.slice(offset), ...candidates.slice(0, offset)];
}

function buildDislikedVideoIds(entityIds: string[]): Set<string> {
    const disliked = new Set<string>();
    for (const entityId of entityIds) {
        const videoId = normalizeVideoId(entityId);
        if (videoId) disliked.add(videoId);
    }
    return disliked;
}

function collectCanonicalEntityIds(candidates: readonly unknown[]): string[] {
    const canonicalEntityIds = new Set<string>();

    for (const candidate of candidates) {
        const track = toPersonalizedTrack(candidate);
        if (track) canonicalEntityIds.add(track.id);
    }

    return [...canonicalEntityIds];
}

async function loadDislikedEntityIdsFromPrisma(
    userId: string,
    canonicalEntityIds: string[],
): Promise<string[]> {
    if (canonicalEntityIds.length === 0) return [];

    const rows = await prisma.dislikedEntity.findMany({
        where: {
            userId,
            entityType: "track",
            entityId: { in: canonicalEntityIds },
        },
        select: { entityId: true },
    });
    return rows.map((row) => row.entityId);
}

async function loadSignalsFromPrisma(
    userId: string,
): Promise<PersonalizedCatalogSignals> {
    const [recentRows, likedRows, playlistRows, settings, recentDislikes] =
        await Promise.all([
            prisma.play.findMany({
                where: { userId, trackYtMusicId: { not: null } },
                orderBy: { playedAt: "desc" },
                take: PLAY_SIGNAL_READ_LIMIT,
                select: {
                    listenedSeconds: true,
                    completionRatio: true,
                    outcome: true,
                    playedAt: true,
                    waveMode: true,
                    trackYtMusicId: true,
                },
            }),
            prisma.likedRemoteTrack.findMany({
                where: { userId, trackYtMusicId: { not: null } },
                orderBy: [{ likedAt: "desc" }, { id: "asc" }],
                take: COLLECTION_SIGNAL_READ_LIMIT,
                select: {
                    trackYtMusicId: true,
                },
            }),
            prisma.playlistItem.findMany({
                where: {
                    trackYtMusicId: { not: null },
                    playlist: { is: { userId } },
                },
                orderBy: [{ playlistId: "asc" }, { sort: "asc" }],
                take: COLLECTION_SIGNAL_READ_LIMIT,
                select: {
                    trackYtMusicId: true,
                },
            }),
            prisma.userSettings.findUnique({
                where: { userId },
                select: { tasteProfile: true },
            }),
            prisma.dislikedEntity.findMany({
                where: {
                    userId,
                    entityType: "track",
                    entityId: { startsWith: "yt:" },
                    dislikedAt: {
                        gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
                    },
                },
                orderBy: { dislikedAt: "desc" },
                take: 100,
                select: { entityId: true },
            }),
        ]);

    // The three bounded signal sets frequently share tracks. Fetch their
    // distinct metadata once, retaining parent ordering and limits even when
    // a referenced track is absent. This map lives only for this request.
    const trackIds = [
        ...new Set(
            [...recentRows, ...likedRows, ...playlistRows].flatMap((row) =>
                row.trackYtMusicId !== null ? [row.trackYtMusicId] : [],
            ),
        ),
    ];
    const tracks =
        trackIds.length > 0
            ? await prisma.trackYtMusic.findMany({
                  where: { id: { in: trackIds } },
                  select: YOUTUBE_TRACK_SELECT,
              })
            : [];
    const dislikedVideoIds = [
        ...new Set(
            (recentDislikes ?? [])
                .map((row) => row.entityId.slice("yt:".length))
                .filter(Boolean),
        ),
    ];
    const dislikedTracks =
        dislikedVideoIds.length > 0
            ? await prisma.trackYtMusic.findMany({
                  where: { videoId: { in: dislikedVideoIds } },
                  select: YOUTUBE_TRACK_SELECT,
              })
            : [];
    const trackById = new Map(tracks.map((track) => [track.id, track]));
    const trackFor = (row: { trackYtMusicId: string | null }) => {
        const track =
            row.trackYtMusicId !== null
                ? trackById.get(row.trackYtMusicId)
                : undefined;
        return track ? [{ ...track }] : [];
    };

    const recentPlays = recentRows
        .slice(0, TASTE_PLAY_SIGNAL_LIMIT)
        .flatMap(trackFor);
    const tasteSeedTracks =
        parseStoredTasteProfile(settings?.tasteProfile)?.seedTracks ?? [];
    return {
        recentPlays,
        likedTracks: likedRows.flatMap(trackFor),
        playlistTracks: playlistRows.flatMap(trackFor),
        tasteSeedTracks,
        dislikedEntityIds: [],
        dislikedTracks,
        playbackSignals: recentRows.flatMap((row) => {
            const [track] = trackFor(row);
            if (!track) return [];
            const outcome =
                row.outcome === "meaningful" ||
                row.outcome === "completed" ||
                row.outcome === "skipped" ||
                row.outcome === "failed"
                    ? row.outcome
                    : null;
            const waveMode =
                row.waveMode === "for-you" ||
                row.waveMode === "new" ||
                row.waveMode === "familiar"
                    ? row.waveMode
                    : null;
            return [
                {
                    track,
                    listenedSeconds: row.listenedSeconds,
                    completionRatio: row.completionRatio,
                    outcome,
                    playedAt: row.playedAt,
                    waveMode,
                },
            ];
        }),
    };
}

function validateRequest(
    userId: string,
    limit: number,
    options: PersonalizedCatalogOptions,
): void {
    if (userId.trim().length === 0) {
        throw new TypeError("A user id is required");
    }
    const maxLimit = options.surface === "weekly" ? 40 : MAX_HOME_SHELF_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
        throw new RangeError(
            `Personalized shelf limit must be between 1 and ${maxLimit}`,
        );
    }
    const cursor = options.cursor ?? 0;
    if (
        !Number.isInteger(cursor) ||
        cursor < 0 ||
        cursor > MAX_CONTINUATION_CURSOR
    ) {
        throw new RangeError("Personalized cursor is out of range");
    }
    if (
        options.excludeVideoIds &&
        options.excludeVideoIds.length > MAX_CONTINUATION_EXCLUSIONS
    ) {
        throw new RangeError("Too many personalized continuation exclusions");
    }
    if (
        options.mode !== undefined &&
        options.mode !== "for-you" &&
        options.mode !== "new" &&
        options.mode !== "familiar"
    ) {
        throw new RangeError("Unsupported personalized Wave mode");
    }
    if (
        options.mood !== undefined &&
        options.mood !== "calm" &&
        options.mood !== "energetic" &&
        options.mood !== "focus" &&
        options.mood !== "workout" &&
        options.mood !== "favorites" &&
        options.mood !== "forgotten"
    ) {
        throw new RangeError("Unsupported personalized Wave mood");
    }
}

function normalizeRequestedExclusions(
    videoIds: readonly string[] | undefined,
): Set<string> {
    const exclusions = new Set<string>();
    for (const videoId of videoIds ?? []) {
        const normalized = normalizeVideoId(videoId);
        if (normalized) exclusions.add(normalized);
    }
    return exclusions;
}

function radioResultLimit(shelfLimit: number): number {
    return Math.min(
        MAX_RADIO_RESULT_LIMIT,
        Math.max(MIN_RADIO_RESULT_LIMIT, shelfLimit * 3),
    );
}

/**
 * Builds three bounded personalized shelves from one user's persisted remote
 * signals and a small, failure-isolated set of YouTube Music radio calls.
 */
export class PersonalizedCatalogService {
    constructor(
        private readonly dependencies: PersonalizedCatalogDependencies,
    ) {}

    /** Build a personalized, directly playable home feed for one user. */
    async getHomeFeed(
        userId: string,
        limit: number,
        options: PersonalizedCatalogOptions = {},
    ): Promise<PersonalizedHomeFeed> {
        validateRequest(userId, limit, options);
        const check = () => options.execution?.check();
        check();
        const cursor = options.cursor ?? 0;
        const mode = options.mode ?? "for-you";
        const nextCursor = cursor >= MAX_CONTINUATION_CURSOR ? 0 : cursor + 1;
        const signals = await this.dependencies.loadSignals(userId);
        check();
        const nativeProfile = await this.dependencies.nativeCandidates?.prepare(
            userId,
            this.dependencies.now?.() ?? new Date(),
            options,
        );
        check();
        const rotationKey =
            options.surface === "wave"
                ? `${userId}:${signals.playbackSignals?.[0]?.playedAt?.getTime() ?? "initial"}:${cursor}`
                : undefined;
        const baseProfile = buildPreferenceProfile(signals);
        const preferenceProfile = options.listeningContext
            ? buildTimeOfDayProfile(
                  baseProfile,
                  signals,
                  options.listeningContext,
              )
            : baseProfile;
        const signalCandidates = [
            ...signals.recentPlays,
            ...signals.likedTracks,
            ...signals.playlistTracks,
            ...(signals.tasteSeedTracks ?? []),
        ];
        const exactSignalDislikes =
            await this.dependencies.loadDislikedEntityIds(
                userId,
                collectCanonicalEntityIds(signalCandidates),
            );
        check();
        const dislikedVideoIds = buildDislikedVideoIds([
            ...signals.dislikedEntityIds,
            ...exactSignalDislikes,
        ]);
        const requestedExclusions = normalizeRequestedExclusions(
            options.excludeVideoIds,
        );
        const recentlyHeardSongKeys = new Set<string>();
        const recentAttemptSongKeys = new Set<string>();
        const hardExclusions = new Set(requestedExclusions);
        if (
            options.surface === "wave" ||
            options.surface === "made-for-you" ||
            options.surface === "weekly"
        ) {
            const repeat = buildPersonalizedRepeatExclusions(
                signals.playbackSignals ?? [],
                this.dependencies.now?.() ?? new Date(),
            );
            for (const id of repeat.videoIds) requestedExclusions.add(id);
            for (const key of repeat.songKeys) recentlyHeardSongKeys.add(key);
            for (const id of repeat.hardVideoIds) hardExclusions.add(id);
            for (const key of repeat.hardSongKeys)
                recentAttemptSongKeys.add(key);
        }
        const withFallback = (
            shelves: PersonalizedHomeFeed["shelves"],
        ): PersonalizedHomeFeed["shelves"] => {
            if (
                (options.surface !== "wave" &&
                    options.surface !== "made-for-you") ||
                mode === "new" ||
                Object.values(shelves).some((tracks) => tracks.length > 0)
            ) {
                return shelves;
            }
            const fallback = rankSignalTracks(
                [
                    ...signals.recentPlays,
                    ...signals.likedTracks,
                    ...signals.playlistTracks,
                    ...(signals.tasteSeedTracks ?? []),
                ],
                new Set([...dislikedVideoIds, ...hardExclusions]),
                preferenceProfile,
                limit,
                rotationKey,
                recentAttemptSongKeys,
            );
            return { ...shelves, listenAgain: fallback };
        };
        const shelfExclusions = new Set([
            ...dislikedVideoIds,
            ...requestedExclusions,
        ]);

        const listenAgain = rankSignalTracks(
            signals.recentPlays,
            shelfExclusions,
            preferenceProfile,
            limit,
            undefined,
            recentlyHeardSongKeys,
        );
        const recentVideoIds =
            options.surface === "wave"
                ? new Set(requestedExclusions)
                : new Set(
                      signals.recentPlays
                          .map((track) => normalizeVideoId(track.videoId))
                          .filter(
                              (videoId): videoId is string => videoId !== null,
                          ),
                  );
        const quickPickExclusions = new Set([
            ...shelfExclusions,
            ...recentVideoIds,
        ]);
        addTrackIds(quickPickExclusions, listenAgain);
        const quickPicks = rankSignalTracks(
            [
                ...signals.likedTracks,
                ...signals.playlistTracks,
                ...(signals.tasteSeedTracks ?? []),
            ],
            quickPickExclusions,
            preferenceProfile,
            limit,
            rotationKey,
            recentlyHeardSongKeys,
        );

        const seedTracks = selectDiverseSeedTracks(
            signals,
            dislikedVideoIds,
            cursor,
            preferenceProfile,
            options.mood,
            rotationKey,
        );
        const selectedSeeds = selectPersonalRadioSeeds(
            seedTracks,
            nativeProfile?.seeds ?? [],
            cursor,
        );
        const seedVideoIds = selectedSeeds.youtube.map(
            (track) => track.youtubeVideoId,
        );
        const nativeBatchPromise = nativeProfile
            ? this.dependencies.nativeCandidates!.getBatch(
                  nativeProfile,
                  selectedSeeds.native,
              )
            : Promise.resolve({
                  fresh: [],
                  fallback: [],
                  degradedSources: [],
              } satisfies NativePersonalCandidateBatch);
        const combineShelves = (
            shelves: PersonalizedHomeFeed["shelves"],
            native: NativePersonalCandidateBatch,
        ): PersonalizedHomeFeed["shelves"] => {
            check();
            const join = (
                left: PersonalizedTrack[],
                right: PersonalizedTrack[],
            ) => {
                const seen = new Set<string>(),
                    result: PersonalizedTrack[] = [];
                for (
                    let i = 0;
                    i < Math.max(left.length, right.length) &&
                    result.length < limit;
                    i++
                )
                    for (const row of [left[i], right[i]])
                        if (row && !seen.has(row.id) && result.length < limit) {
                            seen.add(row.id);
                            result.push(row);
                        }
                return result;
            };
            const nativeLane = (lane: string, fallback = false) =>
                (fallback ? native.fallback : native.fresh)
                    .filter((row) => row.lane === lane)
                    .flatMap((row) => {
                        const track = toNativePersonalizedTrack(row);
                        return track ? [track] : [];
                    });
            const joined = {
                listenAgain: join(
                    shelves.listenAgain,
                    nativeLane("listenAgain"),
                ),
                quickPicks: join(shelves.quickPicks, nativeLane("quickPicks")),
                discovery: join(shelves.discovery, nativeLane("discovery")),
            };
            if (Object.values(joined).some((rows) => rows.length))
                return joined;
            const legacyFallback = withFallback(joined);
            if (
                (options.surface !== "wave" &&
                    options.surface !== "made-for-you") ||
                mode === "new"
            )
                return legacyFallback;
            return {
                listenAgain: join(
                    legacyFallback.listenAgain,
                    nativeLane("listenAgain", true),
                ),
                quickPicks: join(
                    legacyFallback.quickPicks,
                    nativeLane("quickPicks", true),
                ),
                discovery: join(
                    legacyFallback.discovery,
                    nativeLane("discovery", true),
                ),
            };
        };

        const listenBrainzCandidatesPromise = Promise.resolve()
            .then(
                () => (
                    check(),
                    this.dependencies.getListenBrainzCandidates(
                        userId,
                        limit,
                        cursor,
                    )
                ),
            )
            .then(normalizeExternalCandidateBatch)
            .catch((error: unknown) => {
                check();
                log.warn(
                    "Optional ListenBrainz recommendations are unavailable",
                    { userId },
                    error,
                );
                return {
                    candidates: [],
                    degradedSources: ["listenbrainz"],
                } satisfies PersonalizedExternalCandidateBatch;
            });
        if (seedVideoIds.length === 0) {
            const [listenBrainzBatch, nativeBatch] = await Promise.all([
                listenBrainzCandidatesPromise,
                nativeBatchPromise,
            ]);
            check();
            const listenBrainzCandidates = listenBrainzBatch.candidates;
            const degradedSources = [
                ...new Set([
                    ...listenBrainzBatch.degradedSources,
                    ...nativeBatch.degradedSources,
                ]),
            ];
            const externalDislikes =
                await this.dependencies.loadDislikedEntityIds(
                    userId,
                    collectCanonicalEntityIds([...listenBrainzCandidates]),
                );
            check();
            const externalExclusions = new Set([
                ...dislikedVideoIds,
                ...buildDislikedVideoIds(externalDislikes),
                ...requestedExclusions,
            ]);
            const discovery = rankDiscoveryTracks(
                collectDistinctTracks(
                    listenBrainzCandidates,
                    externalExclusions,
                    MAX_DISCOVERY_CANDIDATES,
                    recentlyHeardSongKeys,
                ),
                preferenceProfile,
                mode,
                limit,
                options.surface === "made-for-you" ||
                    options.surface === "weekly",
            );
            const hasProviderResult =
                discovery.length > 0 ||
                nativeBatch.fresh.some((row) => row.lane === "discovery");
            return {
                shelves: combineShelves(
                    { listenAgain, quickPicks, discovery },
                    nativeBatch,
                ),
                degraded: degradedSources.length > 0,
                reason:
                    degradedSources.length > 0
                        ? hasProviderResult
                            ? "provider_partial_failure"
                            : "provider_unavailable"
                        : hasProviderResult
                          ? null
                          : "insufficient_signals",
                seedCount: selectedSeeds.native.length,
                nextCursor,
                degradedSources,
            };
        }

        const requestedRadioLimit = radioResultLimit(limit);
        const [radioResults, listenBrainzBatch, nativeBatch] =
            await Promise.all([
                Promise.allSettled(
                    seedVideoIds.map(async (seedVideoId) => {
                        check();
                        const load = () =>
                            this.dependencies.getRadio(
                                seedVideoId,
                                requestedRadioLimit,
                            );
                        // Reserve half the remaining Wave budget for later work;
                        // the shared provider fill is not cancelled on timeout.
                        const queue =
                            options.surface === "wave" && options.execution
                                ? await withTimeout(
                                      load,
                                      options.execution.remainingMs() / 2,
                                      "Wave YouTube radio seed",
                                      log,
                                  )
                                : await load();
                        check();
                        if (!queue || !Array.isArray(queue.tracks)) {
                            throw new TypeError(
                                "Invalid YouTube Music radio response",
                            );
                        }
                        const boundedTracks = queue.tracks.slice(
                            0,
                            requestedRadioLimit,
                        );
                        const hasPlayableTrack = boundedTracks.some((track) => {
                            if (
                                typeof track !== "object" ||
                                track === null ||
                                Array.isArray(track)
                            ) {
                                return false;
                            }
                            return (
                                normalizeVideoId(
                                    (track as TrackLike).videoId,
                                ) !== null
                            );
                        });
                        if (!hasPlayableTrack) {
                            throw new TypeError(
                                "Empty YouTube Music radio response",
                            );
                        }
                        return boundedTracks;
                    }),
                ),
                listenBrainzCandidatesPromise,
                nativeBatchPromise,
            ]);
        check();
        const listenBrainzCandidates = listenBrainzBatch.candidates;
        const failedRadioCount = radioResults.filter(
            (result) => result.status === "rejected",
        ).length;
        const successfulRadioQueues = radioResults.flatMap((result) =>
            result.status === "fulfilled" ? [result.value] : [],
        );
        const discoveryCandidates = successfulRadioQueues.flat();
        const exactCandidateDislikes =
            await this.dependencies.loadDislikedEntityIds(
                userId,
                collectCanonicalEntityIds([
                    ...signalCandidates,
                    ...discoveryCandidates,
                    ...listenBrainzCandidates,
                ]),
            );
        check();
        for (const dislikedVideoId of buildDislikedVideoIds(
            exactCandidateDislikes,
        )) {
            dislikedVideoIds.add(dislikedVideoId);
        }

        const finalListenAgain = rankSignalTracks(
            signals.recentPlays,
            new Set([...dislikedVideoIds, ...requestedExclusions]),
            preferenceProfile,
            limit,
            undefined,
            recentlyHeardSongKeys,
        );
        const finalQuickPicks = rankSignalTracks(
            [
                ...signals.likedTracks,
                ...signals.playlistTracks,
                ...(signals.tasteSeedTracks ?? []),
            ],
            new Set([
                ...dislikedVideoIds,
                ...requestedExclusions,
                ...recentVideoIds,
                ...finalListenAgain.map((track) => track.youtubeVideoId),
            ]),
            preferenceProfile,
            limit,
            rotationKey,
            recentlyHeardSongKeys,
        );
        const discoveryExclusions = new Set([
            ...dislikedVideoIds,
            ...requestedExclusions,
            ...recentVideoIds,
            ...seedVideoIds,
        ]);
        addTrackIds(discoveryExclusions, finalListenAgain);
        addTrackIds(discoveryExclusions, finalQuickPicks);
        const providerExclusions = new Set(discoveryExclusions);
        const providerDiscovery = collectInterleavedDistinctTracks(
            successfulRadioQueues,
            providerExclusions,
            MAX_DISCOVERY_CANDIDATES,
            recentlyHeardSongKeys,
        );
        const externalExclusions = new Set(providerExclusions);
        addTrackIds(externalExclusions, providerDiscovery);
        const externalDiscovery = collectDistinctTracks(
            listenBrainzCandidates,
            externalExclusions,
            MAX_DISCOVERY_CANDIDATES - providerDiscovery.length,
            recentlyHeardSongKeys,
        );
        const discovery = rankDiscoveryTracks(
            [...providerDiscovery, ...externalDiscovery],
            preferenceProfile,
            mode,
            limit,
            options.surface === "made-for-you" || options.surface === "weekly",
        );

        const degradedSources = [
            ...(failedRadioCount > 0 ? ["youtube-radio"] : []),
            ...listenBrainzBatch.degradedSources,
            ...nativeBatch.degradedSources,
        ];
        const hasProviderResult =
            discovery.length > 0 ||
            successfulRadioQueues.length > 0 ||
            nativeBatch.fresh.some((row) => row.lane === "discovery");
        const reason =
            degradedSources.length === 0
                ? null
                : hasProviderResult
                  ? "provider_partial_failure"
                  : "provider_unavailable";

        return {
            shelves: combineShelves(
                {
                    listenAgain: finalListenAgain,
                    quickPicks: finalQuickPicks,
                    discovery,
                },
                nativeBatch,
            ),
            degraded: degradedSources.length > 0,
            reason,
            seedCount: seedVideoIds.length + selectedSeeds.native.length,
            nextCursor,
            degradedSources,
        };
    }
}

/** Process-wide personalized catalog service backed by Prisma and YT Music. */
export const personalizedCatalogService = new PersonalizedCatalogService({
    nativeCandidates: personalNativeCandidateService,
    loadSignals: loadSignalsFromPrisma,
    loadDislikedEntityIds: loadDislikedEntityIdsFromPrisma,
    getRadio: (seedVideoId, limit) =>
        ytMusicService.getRadio(seedVideoId, limit),
    getListenBrainzCandidates: async (userId, limit, cursor) => {
        const batch = await listenBrainzRecommendationAdapter.getCandidateBatch(
            userId,
            limit,
            cursor,
        );
        return {
            candidates: batch.candidates.flatMap((candidate) => {
                const videoId = candidate.provider.youtubeVideoId;
                if (!videoId) return [];
                return [
                    {
                        id: candidate.id,
                        videoId,
                        title: candidate.title,
                        artist: candidate.artist.name,
                        album: candidate.album.title,
                        duration: candidate.duration,
                        thumbnailUrl: candidate.album.coverArt,
                    },
                ];
            }),
            degradedSources: batch.degradedSources,
        };
    },
});
