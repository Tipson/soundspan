import type { Prisma } from "@prisma/client";
import { prisma } from "../utils/db";
import { normalizeMusicSourcePlaySnapshot } from "./musicSourcePlaySnapshot";

const batchSize = 500;
const rankingSize = 5;

const recapPlaySelect = {
    id: true,
    playedAt: true,
    source: true,
    listenedSeconds: true,
    musicSourceRecording: true,
    trackMusicSource: { select: { provider: true, providerTrackId: true } },
    track: {
        select: {
            id: true,
            title: true,
            displayTitle: true,
            origin: true,
            album: { select: { artist: { select: { name: true } } } },
        },
    },
    trackTidal: { select: { id: true, title: true, artist: true } },
    trackYtMusic: { select: { id: true, title: true, artist: true } },
} satisfies Prisma.PlaySelect;

type RecapPlay = Prisma.PlayGetPayload<{ select: typeof recapPlaySelect }>;
type Source = "library" | "federated" | "tidal" | "youtube" | "vk" | "yandex";
type Count = { plays: number };

const historySource: Record<RecapPlay["source"], Source> = {
    LIBRARY: "library",
    DISCOVERY: "library",
    DISCOVERY_KEPT: "library",
    TIDAL: "tidal",
    YOUTUBE_MUSIC: "youtube",
    VK: "vk",
    YANDEX: "yandex",
};

function recording(play: RecapPlay) {
    const direct = normalizeMusicSourcePlaySnapshot(play);
    if (direct)
        return {
            source: direct.source,
            id: direct.id,
            title: direct.title,
            artist: direct.artist.name,
        };
    if (play.trackYtMusic)
        return { ...play.trackYtMusic, source: "youtube" } as const;
    if (play.trackTidal)
        return { ...play.trackTidal, source: "tidal" } as const;
    if (!play.track) return null;
    return {
        source:
            play.track.origin === "FEDERATED"
                ? ("federated" as const)
                : ("library" as const),
        id: play.track.id,
        title: play.track.displayTitle ?? play.track.title,
        artist: play.track.album.artist.name,
    };
}

function increment<T extends Count>(
    counts: Map<string, T>,
    key: string,
    initial: T,
) {
    const entry = counts.get(key) ?? initial;
    entry.plays += 1;
    counts.set(key, entry);
}

function ranked<T extends Count>(
    entries: Iterable<T>,
    name: (item: T) => string,
) {
    return [...entries].sort(
        (a, b) => b.plays - a.plays || name(a).localeCompare(name(b), "ru"),
    );
}

/** Aggregate private stored play events for one owner's UTC calendar year. */
export async function getYearListeningRecap(
    userId: string,
    year: number,
    signal?: AbortSignal,
) {
    const start = new Date(Date.UTC(year, 0, 1));
    const end = new Date(Date.UTC(year + 1, 0, 1));
    const sources = new Map<
        Source,
        Count & { source: Source; listenedSeconds: number }
    >();
    const artists = new Map<string, Count & { name: string }>();
    const tracks = new Map<string, Count & { title: string; artist: string }>();
    let cursor: Pick<RecapPlay, "playedAt" | "id"> | undefined;
    let playCount = 0;
    let measuredPlayCount = 0;
    let listenedSeconds = 0;

    for (;;) {
        signal?.throwIfAborted();
        const batch: RecapPlay[] = await prisma.play.findMany({
            where: {
                userId,
                playedAt: { gte: start, lt: end },
                OR: [{ outcome: null }, { outcome: { not: "failed" } }],
                ...(cursor && {
                    AND: [
                        {
                            OR: [
                                { playedAt: { gt: cursor.playedAt } },
                                {
                                    playedAt: cursor.playedAt,
                                    id: { gt: cursor.id },
                                },
                            ],
                        },
                    ],
                }),
            },
            select: recapPlaySelect,
            orderBy: [{ playedAt: "asc" }, { id: "asc" }],
            take: batchSize,
        });

        signal?.throwIfAborted();
        for (const play of batch) {
            playCount += 1;
            const track = recording(play);
            const source = track?.source ?? historySource[play.source];
            const totals = sources.get(source) ?? {
                source,
                plays: 0,
                listenedSeconds: 0,
            };
            totals.plays += 1;
            if (
                play.listenedSeconds !== null &&
                Number.isFinite(play.listenedSeconds) &&
                play.listenedSeconds >= 0
            ) {
                measuredPlayCount += 1;
                listenedSeconds += play.listenedSeconds;
                totals.listenedSeconds += play.listenedSeconds;
            }
            sources.set(source, totals);

            if (!track) continue;
            const { id, title, artist } = track;
            increment(tracks, source + ":" + id, { title, artist, plays: 0 });
            const artistKey = artist.normalize("NFC").trim().toLowerCase();
            if (artistKey)
                increment(artists, artistKey, { name: artist, plays: 0 });
        }

        if (batch.length < batchSize) break;
        cursor = batch[batch.length - 1];
    }

    return {
        year,
        playCount,
        measuredPlayCount,
        listenedSeconds,
        topArtists: ranked(artists.values(), (artist) => artist.name).slice(
            0,
            rankingSize,
        ),
        topTracks: ranked(tracks.values(), (track) => track.title).slice(
            0,
            rankingSize,
        ),
        sources: ranked(sources.values(), (item) => item.source),
    };
}
