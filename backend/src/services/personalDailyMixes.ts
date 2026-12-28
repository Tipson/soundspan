import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { parseStoredTasteProfile } from "./tasteProfile";
import { tasteArtistTags } from "./tasteArtistGenres";
import { lastFmService } from "./lastfm";
import { ytMusicService } from "./youtubeMusic";
import {
    allocateTracksWithArtistWeighting,
    createSeededRng,
    getSeededRandom,
    seededShuffle,
} from "./artistSlotAllocation";
import type {
    PersonalizedTrack,
    PersonalizedNativeTrack,
} from "./personalizedCatalog";
import {
    personalNativeCandidateService,
    toNativePersonalizedTrack,
    type PersonalNativeCandidateService,
    type NativePersonalProfile,
} from "./recommendations/personalNativeCandidates";
import {
    hasNativeRecommendationIdentity,
    readNativeRecommendationRecording,
    toNativeRecommendationCandidate,
} from "./recommendations/nativeCandidates";
import { nativeArtistCreditKey } from "./recommendations/nativeSourceAdmission";
import type { RecommendationCandidate } from "./recommendations/types";
import {
    loadCurrentDislikeAdmission,
    isCurrentDislikeAdmissionAllowed,
    type CurrentDislikeAdmission,
} from "./recommendations/featureStore";
import { providerTrackIdentityToCandidate } from "./recommendations/canonicalIdentity";
import {
    buildRecommendationAlbumKey,
    normalizeRecommendationArtistKey,
} from "./recommendations/identityKeys";
import type {
    MixSnapshotMetadata,
    MixSnapshotReason,
} from "./recommendations/mixSnapshotMetadata";

const MAX_DIRECTIONS = 6;
const DIRECTION_CONCURRENCY = 3;
const MAX_TRACKS = 40;
const MIN_TRACKS = 20;
const RADIO_LIMIT = 50;
const CACHE_TTL_MS = 10 * 60_000;
const MAX_CACHED_ACCOUNTS = 100;
const log = logger.child("PersonalDailyMixes");

export interface DailyMixDirection {
    key: string;
    label: string;
    query: string;
    kind?: "genre" | "artist";
    /** Server-owned exact prepared native seed, never a provider artist API query. */
    nativeSeedId?: string;
}

export interface DailyMixSong {
    videoId: string;
    title: string;
    artist: string;
    album: string;
    duration: number;
    thumbnailUrl: string | null;
}

interface RecentlyPlayedSong {
    videoId: string;
    playedAt: Date;
}

/** Exact served composition and account used to attribute later engagement. */
export interface RecordDailyMixGenerationInput {
    userId: string;
    mix: PersonalDailyMix;
    generatedAt: Date;
    latencyMs: number;
}

export interface PersonalDailyMixDependencies {
    /** Insert missing playback metadata without replacing existing recordings. */
    persistYouTubeTracks?: (mixes: PersonalDailyMix[]) => Promise<void>;
    /** Current exact/verified feedback plus local identity availability, without taste mutation. */
    loadDislikeAdmission?: (
        userId: string,
        candidates: readonly RecommendationCandidate[],
    ) => Promise<CurrentDislikeAdmission>;
    loadDirections: (userId: string) => Promise<DailyMixDirection[]>;
    loadFamiliar: (userId: string) => Promise<DailyMixSong[]>;
    loadRecentlyPlayed: (userId: string) => Promise<RecentlyPlayedSong[]>;
    loadGenreArtists: (genre: string) => Promise<string[]>;
    searchSongs: (userId: string, query: string) => Promise<DailyMixSong[]>;
    getRadio: (seedVideoId: string) => Promise<DailyMixSong[]>;
    loadDislikedIds: (
        userId: string,
        videoIds: string[],
    ) => Promise<Set<string>>;
    loadDislikeState: (userId: string) => Promise<string>;
    /** Artist keys with two distinct active track dislikes in the last 30 days. */
    loadSuppressedArtistKeys: (userId: string) => Promise<Set<string>>;
    recordMixGeneration: (
        input: RecordDailyMixGenerationInput,
    ) => Promise<string>;
    now: () => Date;
    /** Native directions share the existing six composition slots. */
    nativeCandidates?: Pick<
        PersonalNativeCandidateService,
        "prepare" | "getBatch" | "admit"
    >;
}

export interface PersonalDailyMix {
    key: string;
    title: string;
    description: string;
    tracks: PersonalizedTrack[];
    generationId?: string;
    /** Original composition time and current finite availability; optional for old clients. */
    snapshot?: MixSnapshotMetadata;
}

/** A selected direction's availability, including directions without a playable composition. */
export interface PersonalDailyMixStatus {
    key: string;
    title: string;
    snapshot: MixSnapshotMetadata;
}

/** Account daily mixes plus bounded explanations for absent directions. */
export interface PersonalDailyMixResult {
    mixes: PersonalDailyMix[];
    statuses?: PersonalDailyMixStatus[];
}

function admissionUnavailable(feedback: CurrentDislikeAdmission): boolean {
    return (
        feedback.unavailableCanonicalKeys.size > 0 ||
        (feedback.unavailableCandidateReferences?.size ?? 0) > 0 ||
        feedback.diagnostics.unavailableGroups > 0 ||
        (feedback.diagnostics.aliasLookupFailures ?? 0) > 0 ||
        (feedback.diagnostics.forwardUnavailableReferences ?? 0) > 0
    );
}

function artistKey(value: string): string {
    return normalizeRecommendationArtistKey(value);
}

type DailyMixCandidate = DailyMixSong | PersonalizedNativeTrack;
function songIdentity(song: DailyMixCandidate): string {
    return "source" in song ? song.id : song.videoId;
}
function songArtist(song: DailyMixCandidate): string {
    return typeof song.artist === "string" ? song.artist : song.artist.name;
}
function playable(song: DailyMixCandidate): boolean {
    if ("source" in song)
        return (
            !!readNativeRecommendationRecording(
                song as unknown as RecommendationCandidate,
            ) &&
            song.duration >= 45 &&
            song.duration <= 900
        );
    return (
        /^[A-Za-z0-9_-]{1,64}$/.test(song.videoId) &&
        song.title.trim().length > 0 &&
        song.artist.trim().length > 0 &&
        Number.isFinite(song.duration) &&
        song.duration >= 45 &&
        song.duration <= 900
    );
}

function distinct<T extends DailyMixCandidate>(songs: readonly T[]): T[] {
    const seen = new Set<string>();
    return songs.filter((song) => {
        if (!playable(song) || seen.has(songIdentity(song))) return false;
        seen.add(songIdentity(song));
        return true;
    });
}

function toTrack(song: DailyMixCandidate): PersonalizedTrack {
    if ("source" in song) return song;
    const coverArt =
        song.thumbnailUrl ||
        `https://i.ytimg.com/vi/${encodeURIComponent(song.videoId)}/hqdefault.jpg`;
    const artist = { id: null, name: song.artist };
    return {
        id: `yt:${song.videoId}`,
        title: song.title,
        duration: Math.round(song.duration),
        trackNo: null,
        artist,
        album: {
            id: null,
            title: song.album || "Single",
            coverArt,
            artist,
        },
        source: "youtube",
        streamSource: "youtube",
        youtubeVideoId: song.videoId,
        provider: { tidalTrackId: null, youtubeVideoId: song.videoId },
    };
}

function feedbackCandidate(
    track: PersonalizedTrack,
): RecommendationCandidate | null {
    if (track.source !== "youtube")
        return toNativeRecommendationCandidate(
            track.musicSourceRecording,
            "daily-feedback",
        );
    return {
        ...providerTrackIdentityToCandidate({
            source: "youtube",
            providerTrackId: track.youtubeVideoId,
            title: track.title,
            artist: track.artist.name,
            duration: track.duration,
        }),
        id: track.id,
    };
}

function mergeFamiliarAndNew(
    familiar: DailyMixCandidate[],
    newSongs: DailyMixCandidate[],
): DailyMixCandidate[] {
    const songs: DailyMixCandidate[] = [];
    let familiarIndex = 0;
    let newIndex = 0;
    while (songs.length < MAX_TRACKS) {
        const next =
            songs.length % 3 !== 2 && familiarIndex < familiar.length
                ? familiar[familiarIndex++]
                : (newSongs[newIndex++] ?? familiar[familiarIndex++]);
        if (!next) break;
        songs.push(next);
    }
    return distinct(songs).slice(0, MAX_TRACKS);
}

/** Advance one catalog position per UTC day without mutating provider results. */
function rotateForDay<T>(items: T[], day: number, seedKey: string): T[] {
    if (items.length === 0) return [];
    const offset = (day + getSeededRandom(seedKey)) % items.length;
    return [...items.slice(offset), ...items.slice(0, offset)];
}

/** Space selected songs without dropping repeats needed to fill a sparse pool. */
function spaceLaneArtists(songs: DailyMixCandidate[]): DailyMixCandidate[] {
    const buckets = new Map<string, DailyMixCandidate[]>();
    for (const song of songs) {
        const key = artistKey(songArtist(song));
        const bucket = buckets.get(key) ?? [];
        bucket.push(song);
        buckets.set(key, bucket);
    }
    const result: DailyMixCandidate[] = [];
    let previous: string | null = null;
    while (result.length < songs.length) {
        const available = [...buckets].filter(
            ([, tracks]) => tracks.length > 0,
        );
        const alternative = available.filter(([key]) => key !== previous);
        const [key, tracks] = (
            alternative.length ? alternative : available
        ).sort((left, right) => right[1].length - left[1].length)[0];
        result.push(tracks.shift()!);
        previous = key;
    }
    return result;
}

/** Builds distinct, playable daily mixes from account tastes and listening. */
export class PersonalDailyMixService {
    private readonly cache = new Map<
        string,
        {
            expiresAt: number;
            result: Promise<PersonalDailyMixResult>;
            partialCompleted?: boolean;
        }
    >();

    constructor(private readonly dependencies: PersonalDailyMixDependencies) {}

    async getMixes(userId: string): Promise<PersonalDailyMixResult> {
        const result = await this.getComposition(userId);
        // Cache hits retry failed writes, but only for tracks still admitted.
        try {
            await this.dependencies.persistYouTubeTracks?.(result.mixes);
        } catch (error: unknown) {
            log.warn(
                "Daily mix playback metadata unavailable",
                { userId },
                error,
            );
        }
        return result;
    }

    private async getComposition(
        userId: string,
    ): Promise<PersonalDailyMixResult> {
        if (!userId.trim()) throw new TypeError("A user id is required");
        const startedAt = Date.now();
        const policyTime = this.dependencies.now();
        const now = policyTime.getTime();
        const day = Math.floor(now / 86_400_000);
        const [
            directions,
            familiarSongs,
            dislikeState,
            suppressedArtists,
            nativeProfile,
        ] = await Promise.all([
            this.dependencies.loadDirections(userId),
            this.dependencies.loadFamiliar(userId),
            this.dependencies.loadDislikeState(userId),
            this.dependencies.loadSuppressedArtistKeys(userId),
            this.dependencies.nativeCandidates?.prepare(userId, policyTime, {
                surface: "made-for-you",
                cursor: day + getSeededRandom(userId),
            }),
        ]);
        const familiar: DailyMixCandidate[] = [
            ...familiarSongs.filter(
                (song) => !suppressedArtists.has(artistKey(song.artist)),
            ),
            ...(nativeProfile
                ? [...nativeProfile.recent, ...nativeProfile.liked].flatMap(
                      (track) => toNativePersonalizedTrack(track) ?? [],
                  )
                : []),
        ];
        const seenArtists = new Set<string>();
        const familiarDirections: DailyMixDirection[] = familiarSongs.flatMap(
            (song) => {
                const key = artistKey(song.artist);
                if (!key || key === "unknown" || seenArtists.has(key))
                    return [];
                seenArtists.add(key);
                return [
                    {
                        key: `artist:${song.artist}`,
                        label: song.artist,
                        query: `${song.artist} songs`,
                        kind: "artist",
                    },
                ];
            },
        );
        const seenDirections = new Set<string>();
        const legacyDirections = [...directions, ...familiarDirections];
        const nativeDirections: DailyMixDirection[] = (
            nativeProfile?.seeds ?? []
        ).map((seed) => ({
            key: `native:${seed.id}`,
            label: seed.artist.name,
            query: "",
            kind: "artist",
            nativeSeedId: seed.id,
        }));
        const combinedDirections: DailyMixDirection[] = [];
        for (
            let i = 0;
            i < Math.max(legacyDirections.length, nativeDirections.length);
            i++
        ) {
            if (legacyDirections[i])
                combinedDirections.push(legacyDirections[i]);
            if (nativeDirections[i])
                combinedDirections.push(nativeDirections[i]);
        }
        // Keep all directions when tastes are sparse. Once the six slots are
        // oversubscribed, retain the first selected anchor and rotate the
        // remaining saved tastes alongside active listening and native seeds.
        const selectedDirections = [
            ...directions.slice(0, 1),
            ...rotateForDay(directions.slice(1), day, `${userId}:selected`),
        ];
        const currentDirections = [
            ...familiarDirections.slice(0, 1),
            ...rotateForDay(
                familiarDirections.slice(1),
                day,
                `${userId}:familiar`,
            ),
        ];
        const nativeRotated = [
            ...nativeDirections.slice(0, 1),
            ...rotateForDay(nativeDirections.slice(1), day, `${userId}:native`),
        ];
        const balancedDirections: DailyMixDirection[] = [];
        if (selectedDirections.length)
            balancedDirections.push(selectedDirections.shift()!);
        const pools = [currentDirections, selectedDirections, nativeRotated];
        for (let index = 0; pools.some((pool) => pool.length > 0); index += 1) {
            const next = pools[index % pools.length].shift();
            if (next) balancedDirections.push(next);
        }
        const candidateOrder =
            combinedDirections.length > MAX_DIRECTIONS
                ? balancedDirections
                : combinedDirections;
        const chosen = candidateOrder
            .filter((direction) => {
                if (
                    !direction.nativeSeedId &&
                    direction.kind === "artist" &&
                    suppressedArtists.has(artistKey(direction.label))
                )
                    return false;
                const key =
                    direction.nativeSeedId ??
                    `${direction.kind ?? "genre"}:${artistKey(direction.label)}`;
                if (seenDirections.has(key)) return false;
                seenDirections.add(key);
                return true;
            })
            .slice(0, MAX_DIRECTIONS);
        if (chosen.length === 0) return { mixes: [], statuses: [] };
        const key = JSON.stringify([
            userId,
            Math.floor(now / 86_400_000),
            dislikeState,
            [...suppressedArtists].sort(),
            chosen.map((direction) => direction.key),
            familiar.map(songIdentity),
            ...(nativeProfile
                ? [
                      nativeProfile.plays.map((play) => [
                          play.track.id,
                          play.playedAt.getTime(),
                          play.outcome,
                      ]),
                  ]
                : []),
        ]);
        const cached = this.cache.get(key);
        if (cached && cached.expiresAt > now) {
            const composition = await cached.result;
            const nativeTracks = composition.mixes.flatMap((mix) =>
                mix.tracks.filter((track) => track.source !== "youtube"),
            );
            if (
                nativeTracks.length &&
                nativeProfile &&
                this.dependencies.nativeCandidates
            ) {
                const current = await this.dependencies.nativeCandidates.admit(
                    nativeProfile,
                    nativeTracks as unknown as RecommendationCandidate[],
                    false,
                );
                // Waiters share this completed partial even though it is not
                // retained for a later request. A newer replacement still wins.
                if (
                    this.cache.get(key) !== cached &&
                    !(cached.partialCompleted && !this.cache.has(key))
                )
                    return this.getComposition(userId);
                if (
                    current.fresh.length + current.fallback.length ===
                    nativeTracks.length
                )
                    return this.readmitCachedFeedback(userId, composition);
            } else return this.readmitCachedFeedback(userId, composition);
        }
        if (cached && this.cache.get(key) === cached) this.cache.delete(key);
        const result = this.dependencies
            .loadRecentlyPlayed(userId)
            .catch((error: unknown) => {
                log.warn(
                    "Daily mix playback history unavailable",
                    { userId },
                    error,
                );
                return [];
            })
            .then((recentlyPlayed) =>
                this.buildMixes(
                    userId,
                    chosen,
                    familiar,
                    recentlyPlayed,
                    suppressedArtists,
                    now,
                    nativeProfile,
                ),
            )
            .then(async ({ mixes, statuses, cacheable }) => {
                const served = await Promise.all(
                    mixes.map(async (mix) => {
                        try {
                            const generationId =
                                await this.dependencies.recordMixGeneration({
                                    userId,
                                    mix,
                                    generatedAt: new Date(now),
                                    latencyMs: Math.max(
                                        0,
                                        Date.now() - startedAt,
                                    ),
                                });
                            return { ...mix, generationId };
                        } catch (error: unknown) {
                            log.warn(
                                "Daily mix attribution unavailable",
                                { userId, mixKey: mix.key },
                                error,
                            );
                            return mix;
                        }
                    }),
                );
                if (!cacheable && this.cache.get(key)?.result === result) {
                    this.cache.get(key)!.partialCompleted = true;
                    this.cache.delete(key);
                }
                return { mixes: served, statuses };
            });
        this.cache.set(key, { expiresAt: now + CACHE_TTL_MS, result });
        if (this.cache.size > MAX_CACHED_ACCOUNTS) {
            this.cache.delete(this.cache.keys().next().value!);
        }
        result.catch(() => {
            if (this.cache.get(key)?.result === result) this.cache.delete(key);
        });
        return result;
    }

    private async readmitCachedFeedback(
        userId: string,
        composition: PersonalDailyMixResult,
    ): Promise<PersonalDailyMixResult> {
        if (!this.dependencies.loadDislikeAdmission) return composition;
        const candidates = composition.mixes
            .flatMap((mix) => mix.tracks)
            .flatMap((track) => feedbackCandidate(track) ?? []);
        if (candidates.length === 0) return composition;
        const feedback = await this.dependencies.loadDislikeAdmission(
            userId,
            candidates,
        );
        const allowed = new Set(
            candidates
                .filter((candidate) =>
                    isCurrentDislikeAdmissionAllowed(candidate, feedback),
                )
                .map((candidate) => candidate.id),
        );
        const unavailable = admissionUnavailable(feedback);
        const current = composition.mixes.map((mix) => {
            const tracks = mix.tracks.filter((track) => allowed.has(track.id));
            const reasons = new Set<MixSnapshotReason>(mix.snapshot?.reasons);
            if (unavailable) reasons.add("provider_degraded");
            if (tracks.length < mix.tracks.length && !unavailable)
                reasons.add("feedback_filtered");
            return {
                ...mix,
                tracks,
                ...(mix.snapshot
                    ? {
                          snapshot: {
                              ...mix.snapshot,
                              availableCount: tracks.length,
                              reasons: [...reasons],
                          },
                      }
                    : {}),
            };
        });
        return {
            mixes: current.filter((mix) => mix.tracks.length > 0),
            ...(composition.statuses
                ? {
                      statuses: composition.statuses.map((status) => ({
                          ...status,
                          snapshot:
                              current.find((mix) => mix.key === status.key)
                                  ?.snapshot ?? status.snapshot,
                      })),
                  }
                : {}),
        };
    }

    private async buildMixes(
        userId: string,
        chosen: DailyMixDirection[],
        familiar: DailyMixCandidate[],
        recentlyPlayed: RecentlyPlayedSong[],
        suppressedArtists: ReadonlySet<string>,
        generatedAtMs: number,
        nativeProfile?: NativePersonalProfile,
    ): Promise<PersonalDailyMixResult & { cacheable: boolean }> {
        const day = Math.floor(generatedAtMs / 86_400_000);
        let sourcesDegraded = (nativeProfile?.degradedSources.length ?? 0) > 0;
        const degradedDirections = new Set(
            sourcesDegraded
                ? chosen
                      .filter((direction) => direction.nativeSeedId)
                      .map((direction) => direction.key)
                : [],
        );
        const markDegraded = (key: string) => {
            sourcesDegraded = true;
            degradedDirections.add(key);
        };
        const allowedArtist = (song: DailyMixCandidate) =>
            "source" in song || !suppressedArtists.has(artistKey(song.artist));
        const recentTimes = new Map<string, number>();
        for (const play of recentlyPlayed) {
            const time = play.playedAt.getTime();
            if (!Number.isFinite(time)) continue;
            recentTimes.set(
                play.videoId,
                Math.max(recentTimes.get(play.videoId) ?? -Infinity, time),
            );
        }
        for (const play of nativeProfile?.plays ?? []) {
            if (
                play.outcome === "failed" ||
                play.playedAt.getTime() < generatedAtMs - 7 * 86_400_000
            )
                continue;
            recentTimes.set(
                play.track.id,
                Math.max(
                    recentTimes.get(play.track.id) ?? -Infinity,
                    play.playedAt.getTime(),
                ),
            );
        }
        const nativeAllowed = new Set<string>(),
            nativeIdentities = new Map<string, string>();
        const compositionIdentity = (song: DailyMixCandidate) =>
            nativeIdentities.get(songIdentity(song)) ?? songIdentity(song);
        const hasFreshPool = (songs: DailyMixCandidate[]) =>
            distinct(songs).filter(
                (song) => !recentTimes.has(songIdentity(song)),
            ).length >= MAX_TRACKS;
        const pools: DailyMixCandidate[][] = [];
        for (
            let start = 0;
            start < chosen.length;
            start += DIRECTION_CONCURRENCY
        ) {
            const batch = await Promise.all(
                chosen
                    .slice(start, start + DIRECTION_CONCURRENCY)
                    .map(async (direction) => {
                        try {
                            if (
                                direction.nativeSeedId &&
                                nativeProfile &&
                                this.dependencies.nativeCandidates
                            ) {
                                const seed = nativeProfile.seeds.find(
                                    (track) =>
                                        track.id === direction.nativeSeedId,
                                );
                                if (!seed) return [];
                                const batch =
                                    await this.dependencies.nativeCandidates.getBatch(
                                        nativeProfile,
                                        [seed],
                                    );
                                if (batch.degradedSources.length)
                                    markDegraded(direction.key);
                                const rows = [
                                    ...batch.fresh,
                                    ...batch.fallback,
                                ].filter(
                                    (track) =>
                                        track.lane === "discovery" ||
                                        nativeArtistCreditKey(
                                            track.musicSourceRecording,
                                        ) ===
                                            nativeArtistCreditKey(
                                                seed.musicSourceRecording,
                                            ),
                                );
                                for (const track of rows) {
                                    nativeAllowed.add(track.id);
                                    nativeIdentities.set(
                                        track.id,
                                        track.canonicalRecordingId
                                            ? `canonical:${track.canonicalRecordingId}`
                                            : track.id,
                                    );
                                }
                                return rows.flatMap(
                                    (track) =>
                                        toNativePersonalizedTrack(track) ?? [],
                                );
                            }
                            const catalogArtists =
                                direction.kind === "genre"
                                    ? await this.dependencies
                                          .loadGenreArtists(direction.label)
                                          .catch((error: unknown) => {
                                              markDegraded(direction.key);
                                              log.warn(
                                                  "Daily mix genre lookup unavailable",
                                                  {
                                                      userId,
                                                      direction: direction.key,
                                                  },
                                                  error,
                                              );
                                              return [];
                                          })
                                    : [];
                            const genreArtists = catalogArtists.filter(
                                (artist) =>
                                    !suppressedArtists.has(artistKey(artist)),
                            );
                            const familiarArtists = new Set(
                                familiar.map((song) =>
                                    artistKey(songArtist(song)),
                                ),
                            );
                            const matched = genreArtists.filter((artist) =>
                                familiarArtists.has(artistKey(artist)),
                            );
                            const rotating = genreArtists.slice(0, 12);
                            const directionSeed = JSON.stringify([
                                userId,
                                direction.key,
                            ]);
                            const artistQueries = [
                                ...rotateForDay(matched, day, directionSeed),
                                ...rotateForDay(rotating, day, directionSeed),
                            ]
                                .filter(
                                    (artist, index, all) =>
                                        all.findIndex(
                                            (candidate) =>
                                                artistKey(candidate) ===
                                                artistKey(artist),
                                        ) === index,
                                )
                                .slice(0, 2);
                            const queries = [
                                ...artistQueries.map(
                                    (artist) => `${artist} songs`,
                                ),
                                direction.query,
                            ].slice(0, 2);
                            const songs: DailyMixCandidate[] = [];
                            for (const query of queries) {
                                try {
                                    const searched = distinct(
                                        await this.dependencies.searchSongs(
                                            userId,
                                            query,
                                        ),
                                    ).filter(allowedArtist);
                                    const artist = query.endsWith(" songs")
                                        ? query.slice(0, -" songs".length)
                                        : null;
                                    const matchedSongs = artist
                                        ? searched.filter(
                                              (song) =>
                                                  artistKey(
                                                      songArtist(song),
                                                  ) === artistKey(artist),
                                          )
                                        : searched;
                                    if (matchedSongs.length === 0) continue;
                                    songs.push(...matchedSongs);
                                    const seeds = rotateForDay(
                                        matchedSongs,
                                        day,
                                        JSON.stringify([
                                            userId,
                                            direction.key,
                                            query,
                                        ]),
                                    ).slice(
                                        0,
                                        direction.kind === "artist" ? 3 : 1,
                                    );
                                    for (const seed of seeds) {
                                        try {
                                            const radio =
                                                await this.dependencies.getRadio(
                                                    songIdentity(seed),
                                                );
                                            songs.push(
                                                ...radio.filter(allowedArtist),
                                            );
                                            if (hasFreshPool(songs)) break;
                                        } catch (error) {
                                            markDegraded(direction.key);
                                            log.warn(
                                                "Daily mix seed unavailable",
                                                {
                                                    userId,
                                                    direction: direction.key,
                                                },
                                                error,
                                            );
                                        }
                                    }
                                    if (hasFreshPool(songs)) break;
                                } catch (error) {
                                    markDegraded(direction.key);
                                    log.warn(
                                        "Daily mix seed unavailable",
                                        {
                                            userId,
                                            direction: direction.key,
                                        },
                                        error,
                                    );
                                }
                            }
                            return distinct(songs);
                        } catch (error) {
                            markDegraded(direction.key);
                            log.warn(
                                "Daily mix direction unavailable",
                                {
                                    userId,
                                    direction: direction.key,
                                },
                                error,
                            );
                            return [];
                        }
                    }),
            );
            pools.push(...batch);
        }
        const allIds = [
            ...new Set(
                [...pools.flat(), ...familiar]
                    .filter((song) => !("source" in song))
                    .map(songIdentity),
            ),
        ];
        const disliked = await this.dependencies.loadDislikedIds(
            userId,
            allIds,
        );
        const currentPool = distinct([...pools.flat(), ...familiar]);
        const feedbackCandidates = currentPool.flatMap(
            (song) => feedbackCandidate(toTrack(song)) ?? [],
        );
        const feedback =
            this.dependencies.loadDislikeAdmission &&
            feedbackCandidates.length > 0
                ? await this.dependencies.loadDislikeAdmission(
                      userId,
                      feedbackCandidates,
                  )
                : null;
        if (feedback && admissionUnavailable(feedback)) {
            sourcesDegraded = true;
            for (const direction of chosen)
                degradedDirections.add(direction.key);
        }
        const allowed = feedback
            ? new Set(
                  feedbackCandidates
                      .filter((candidate) =>
                          isCurrentDislikeAdmissionAllowed(candidate, feedback),
                      )
                      .map((candidate) => candidate.id),
              )
            : null;
        const admitted = (song: DailyMixCandidate) =>
            !allowed ||
            allowed.has("source" in song ? song.id : `yt:${song.videoId}`);
        const oldestPlayFirst = (
            left: DailyMixCandidate,
            right: DailyMixCandidate,
        ) =>
            (recentTimes.get(songIdentity(left)) ?? 0) -
            (recentTimes.get(songIdentity(right)) ?? 0);
        const usedAcrossMixes = new Set<string>();
        const statuses: PersonalDailyMixStatus[] = [];
        const mixes = chosen.flatMap((direction, index) => {
            const title =
                direction.kind === "artist"
                    ? `${direction.label} и похожее`
                    : `${direction.label} для вас`;
            const feedbackReduced = pools[index].some(
                (song) => disliked.has(songIdentity(song)) || !admitted(song),
            );
            const status = (count: number): MixSnapshotMetadata => {
                const degraded = degradedDirections.has(direction.key);
                const reasons: MixSnapshotReason[] = degraded
                    ? ["provider_degraded"]
                    : feedbackReduced
                      ? ["feedback_filtered"]
                      : count < MAX_TRACKS
                        ? ["pool_limited"]
                        : [];
                const snapshot: MixSnapshotMetadata = {
                    ...(count > 0
                        ? { generatedAt: new Date(generatedAtMs).toISOString() }
                        : {}),
                    compositionDay: new Date(generatedAtMs)
                        .toISOString()
                        .slice(0, 10),
                    refreshAfter: new Date(
                        degraded
                            ? generatedAtMs
                            : Math.min(
                                  generatedAtMs + CACHE_TTL_MS,
                                  (day + 1) * 86_400_000,
                              ),
                    ).toISOString(),
                    requestedCount: MAX_TRACKS,
                    snapshotCount: count,
                    availableCount: count,
                    reasons,
                };
                statuses.push({ key: direction.key, title, snapshot });
                return snapshot;
            };
            const pool = pools[index].filter(
                (song) =>
                    !disliked.has(songIdentity(song)) &&
                    admitted(song) &&
                    !usedAcrossMixes.has(compositionIdentity(song)),
            );
            if (pool.length < MIN_TRACKS) {
                status(0);
                return [];
            }
            const artistNames = new Set(
                pool.map((song) => artistKey(songArtist(song))),
            );
            const familiarSongs = distinct(familiar).filter(
                (song) =>
                    artistNames.has(artistKey(songArtist(song))) &&
                    (!("source" in song) ||
                        (!!direction.nativeSeedId &&
                            nativeAllowed.has(song.id))) &&
                    !disliked.has(songIdentity(song)) &&
                    admitted(song) &&
                    !usedAcrossMixes.has(compositionIdentity(song)),
            );
            const familiarIds = new Set(familiarSongs.map(songIdentity));
            const newSongs = pool.filter(
                (song) => !familiarIds.has(songIdentity(song)),
            );
            // Rotate within admitted lanes; preserve familiar/new quotas and
            // fresh-before-recent ordering for every provider.
            const dailyLane = (songs: DailyMixCandidate[], lane: string) => {
                const seedKey = JSON.stringify([
                    userId,
                    day,
                    direction.key,
                    lane,
                ]);
                const shuffled = direction.nativeSeedId
                    ? rotateForDay(
                          songs,
                          day * 7,
                          JSON.stringify([userId, direction.key, lane]),
                      )
                    : seededShuffle(songs, seedKey);
                // Break allocation ties by seeded artist order, not artist-name
                // alphabet. Otherwise >40 singleton artists keep the same songs.
                const artistOrder = new Map(
                    [
                        ...new Set(
                            shuffled.map((song) => artistKey(songArtist(song))),
                        ),
                    ].map((key, index) => [
                        key,
                        String(index).padStart(10, "0"),
                    ]),
                );
                return spaceLaneArtists(
                    allocateTracksWithArtistWeighting(
                        shuffled,
                        (song) => artistOrder.get(artistKey(songArtist(song)))!,
                        {
                            targetCount: MAX_TRACKS,
                            alpha: 0,
                            // Soft diversification: use every available artist,
                            // then fill shortages without shrinking a long mix.
                            ceilingShare: 1,
                            rng: createSeededRng(getSeededRandom(seedKey)),
                        },
                    ),
                );
            };
            const fresh = mergeFamiliarAndNew(
                dailyLane(
                    familiarSongs.filter(
                        (song) => !recentTimes.has(songIdentity(song)),
                    ),
                    "familiar",
                ),
                dailyLane(
                    newSongs.filter(
                        (song) => !recentTimes.has(songIdentity(song)),
                    ),
                    "discovery",
                ),
            );
            const older = distinct([...familiarSongs, ...newSongs])
                .filter((song) => recentTimes.has(songIdentity(song)))
                .sort(oldestPlayFirst);
            // Select the oldest eligible recordings before spacing them, so
            // diversity changes presentation, never the recent-play fallback set.
            const selectedOlder = older.slice(0, MAX_TRACKS - fresh.length);
            const tracks = [
                ...fresh,
                ...(direction.nativeSeedId
                    ? selectedOlder
                    : spaceLaneArtists(selectedOlder)),
            ];
            if (tracks.length < MIN_TRACKS) {
                status(0);
                return [];
            }
            for (const track of tracks)
                usedAcrossMixes.add(compositionIdentity(track));
            return [
                {
                    key: direction.key,
                    title,
                    description: "Знакомое и новые находки",
                    tracks: tracks.map(toTrack),
                    snapshot: status(tracks.length),
                },
            ];
        });
        return { mixes, statuses, cacheable: !sourcesDegraded };
    }
}

function fromStoredTrack(track: {
    videoId: string;
    title: string;
    artist: string;
    album: string;
    duration: number;
    thumbnailUrl: string | null;
}): DailyMixSong {
    return { ...track };
}

export const personalDailyMixService = new PersonalDailyMixService({
    persistYouTubeTracks: async (mixes) => {
        const songs = new Map<string, DailyMixSong>();
        for (const track of mixes.flatMap((mix) => mix.tracks)) {
            if (track.source !== "youtube") continue;
            const videoId = track.youtubeVideoId;
            if (
                typeof videoId !== "string" ||
                !/^[A-Za-z0-9_-]{11}$/.test(videoId) ||
                songs.has(videoId) ||
                !track.title?.trim() ||
                !track.artist?.name?.trim() ||
                !Number.isInteger(track.duration) ||
                track.duration <= 0
            )
                continue;
            songs.set(videoId, {
                videoId,
                title: track.title,
                artist: track.artist.name,
                album: track.album.title,
                duration: track.duration,
                thumbnailUrl: track.album.coverArt ?? null,
            });
        }
        if (!songs.size) return;
        // Acquire unique keys in the same order across overlapping requests.
        const data = [...songs.keys()].sort().map((id) => songs.get(id)!);
        await prisma.trackYtMusic.createMany({ data, skipDuplicates: true });
    },
    loadDislikeAdmission: loadCurrentDislikeAdmission,
    nativeCandidates: personalNativeCandidateService,
    recordMixGeneration: async ({ userId, mix, generatedAt, latencyMs }) => {
        for (const track of mix.tracks) {
            const candidate = track as unknown as RecommendationCandidate;
            if (
                hasNativeRecommendationIdentity(candidate) &&
                !readNativeRecommendationRecording(candidate)
            )
                throw new TypeError("Invalid native daily mix identity");
        }
        const day = generatedAt.toISOString().slice(0, 10);
        const generation = await prisma.recommendationGeneration.create({
            data: {
                userId,
                sessionId: `personal-daily:${day}:${mix.key}`,
                surface: "made-for-you",
                direction: "for-you",
                algorithm: "personal-daily-mix-v2",
                served: true,
                degradedSources: [],
                latencyMs,
                context: { dailyMix: { version: 2, key: mix.key, day } },
                exposures: {
                    create: mix.tracks.map((track, position) => ({
                        userId,
                        canonicalKey:
                            track.source === "youtube"
                                ? `yt:${track.youtubeVideoId}`
                                : `provider:${track.id}`,
                        artistKey: normalizeRecommendationArtistKey(
                            track.artist.name,
                        ),
                        albumKey: buildRecommendationAlbumKey(
                            track.artist.name,
                            track.album.title,
                        ),
                        provider: track.source,
                        providerTrackId:
                            track.source === "youtube"
                                ? track.youtubeVideoId
                                : track.provider.providerTrackId,
                        source: "personal-daily-mix",
                        position,
                    })),
                },
            },
            select: { id: true },
        });
        return generation.id;
    },
    loadDirections: async (userId) => {
        const settings = await prisma.userSettings.findUnique({
            where: { userId },
            select: { tasteProfile: true },
        });
        const profile = parseStoredTasteProfile(settings?.tasteProfile);
        const genres =
            profile?.genres.filter((genre) => tasteArtistTags[genre]) ?? [];
        return [
            ...genres.map((label) => ({
                key: `genre:${label}`,
                label,
                query: `${tasteArtistTags[label]} music`,
                kind: "genre" as const,
            })),
            ...(profile?.artists ?? []).map((label) => ({
                key: `artist:${label}`,
                label,
                query: `${label} songs`,
                kind: "artist" as const,
            })),
        ];
    },
    loadFamiliar: async (userId) => {
        const [liked, recent] = await Promise.all([
            prisma.likedRemoteTrack.findMany({
                where: { userId, trackYtMusicId: { not: null } },
                orderBy: { likedAt: "desc" },
                take: 80,
                select: {
                    trackYtMusic: {
                        select: {
                            videoId: true,
                            title: true,
                            artist: true,
                            album: true,
                            duration: true,
                            thumbnailUrl: true,
                        },
                    },
                },
            }),
            prisma.play.findMany({
                where: {
                    userId,
                    trackYtMusicId: { not: null },
                    OR: [
                        { outcome: { in: ["meaningful", "completed"] } },
                        { listenedSeconds: { gte: 240 } },
                        { completionRatio: { gte: 0.5 } },
                    ],
                },
                orderBy: { playedAt: "desc" },
                take: 80,
                select: {
                    trackYtMusic: {
                        select: {
                            videoId: true,
                            title: true,
                            artist: true,
                            album: true,
                            duration: true,
                            thumbnailUrl: true,
                        },
                    },
                },
            }),
        ]);
        return distinct(
            [...recent, ...liked].flatMap((row) =>
                row.trackYtMusic ? [fromStoredTrack(row.trackYtMusic)] : [],
            ),
        );
    },
    loadRecentlyPlayed: async (userId) => {
        const rows = await prisma.play.findMany({
            where: {
                userId,
                trackYtMusicId: { not: null },
                playedAt: { gte: new Date(Date.now() - 7 * 86_400_000) },
            },
            orderBy: { playedAt: "desc" },
            take: 250,
            select: {
                playedAt: true,
                outcome: true,
                trackYtMusic: { select: { videoId: true } },
            },
        });
        return rows.flatMap((row) =>
            row.outcome !== "failed" && row.trackYtMusic
                ? [
                      {
                          videoId: row.trackYtMusic.videoId,
                          playedAt: row.playedAt,
                      },
                  ]
                : [],
        );
    },
    loadGenreArtists: async (genre) =>
        (await lastFmService.browseTasteArtists(genre, 1)).artists,
    searchSongs: async (userId, query) => {
        const result = await ytMusicService.searchCanonical(
            userId,
            query,
            "songs",
            8,
            { timeoutMs: 5_000, maxRetries: 0 },
        );
        return result.results.flatMap((song) =>
            song.providerTrackId && song.artistName
                ? [
                      {
                          videoId: song.providerTrackId,
                          title: song.title,
                          artist: song.artistName,
                          album: song.albumTitle ?? "Single",
                          duration: song.durationSec ?? 0,
                          thumbnailUrl: song.thumbnailUrl,
                      },
                  ]
                : [],
        );
    },
    getRadio: async (seedVideoId) => {
        const result = await ytMusicService.getRadio(seedVideoId, RADIO_LIMIT);
        return result.tracks.map((song) => ({
            videoId: song.videoId,
            title: song.title,
            artist: song.artist,
            album: song.album,
            duration: song.duration,
            thumbnailUrl: song.thumbnailUrl,
        }));
    },
    loadDislikedIds: async (userId, videoIds) => {
        if (videoIds.length === 0) return new Set();
        const rows = await prisma.dislikedEntity.findMany({
            where: {
                userId,
                entityType: "track",
                entityId: { in: videoIds.map((id) => `yt:${id}`) },
            },
            select: { entityId: true },
        });
        return new Set(rows.map((row) => row.entityId.slice(3)));
    },
    loadDislikeState: async (userId) => {
        const where = { userId, entityType: "track" };
        const [count, latest] = await Promise.all([
            prisma.dislikedEntity.count({ where }),
            prisma.dislikedEntity.findFirst({
                where,
                orderBy: [{ dislikedAt: "desc" }, { id: "desc" }],
                select: { id: true },
            }),
        ]);
        return `${count}:${latest?.id ?? "none"}`;
    },
    loadSuppressedArtistKeys: async (userId) => {
        // Match the catalog's bounded, active-dislike window. A single song
        // dislike is not an artist ban, and failed streams do not create one.
        const rows = await prisma.dislikedEntity.findMany({
            where: {
                userId,
                entityType: "track",
                entityId: { startsWith: "yt:" },
                dislikedAt: { gte: new Date(Date.now() - 30 * 86_400_000) },
            },
            orderBy: { dislikedAt: "desc" },
            take: 100,
            select: { entityId: true },
        });
        const videoIds = [...new Set(rows.map((row) => row.entityId.slice(3)))];
        if (videoIds.length < 2) return new Set();
        const tracks = await prisma.trackYtMusic.findMany({
            where: { videoId: { in: videoIds } },
            select: { videoId: true, artist: true },
        });
        const dislikedVideosByArtist = new Map<string, Set<string>>();
        for (const track of tracks) {
            const key = artistKey(track.artist);
            if (!key || key === "unknown" || key === "unknown artist") continue;
            const videos = dislikedVideosByArtist.get(key) ?? new Set<string>();
            videos.add(track.videoId);
            dislikedVideosByArtist.set(key, videos);
        }
        return new Set(
            [...dislikedVideosByArtist].flatMap(([key, videos]) =>
                videos.size >= 2 ? [key] : [],
            ),
        );
    },
    now: () => new Date(),
});
