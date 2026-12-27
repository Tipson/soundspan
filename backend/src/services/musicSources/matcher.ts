import { matchesRecordingText } from "../../utils/recordingTransliteration";
import type { MusicSourceTrack, RecordingRequest } from "./types";

const versions =
    /\b(clean|censored|explicit|live|remix|acoustic|instrumental|karaoke|cover|sped\s*up|slowed|nightcore|demo|radio\s*edit|remaster(?:ed)?)\b|цензур|концерт|ремикс|кавер|акустик/giu;
const normalize = (value: string) =>
    value
        .normalize("NFKC")
        .toLocaleLowerCase()
        .replace(/ё/g, "е")
        .replace(/[^\p{L}\p{N}]/gu, "");
const markers = (title: string) =>
    [...title.toLowerCase().matchAll(versions)]
        .map((m) => normalize(m[0]))
        .sort()
        .join("|");

function matchesArtistCredits(wanted: string[], candidates: string[]): boolean {
    if (wanted.length !== candidates.length) return false;
    const remaining = [...candidates];
    const untranslated = wanted.filter((artist) => {
        const index = remaining.indexOf(artist);
        if (index < 0) return true;
        remaining.splice(index, 1);
        return false;
    });
    return untranslated.every((artist) => {
        const index = remaining.findIndex((credit) =>
            matchesRecordingText(artist, credit),
        );
        if (index < 0) return false;
        remaining.splice(index, 1);
        return true;
    });
}

/** Fail closed for mismatched versions, missing duration, unknown explicitness or previews. */
export function matchesRecording(
    wanted: RecordingRequest,
    candidate: MusicSourceTrack,
): boolean {
    if (
        candidate.preview ||
        !Number.isFinite(candidate.duration) ||
        candidate.duration <= 0 ||
        !Number.isFinite(wanted.duration) ||
        wanted.duration <= 0
    )
        return false;
    if (
        Math.abs(candidate.duration - wanted.duration) >
        Math.min(5, Math.max(2, wanted.duration * 0.015))
    )
        return false;
    const wantedVersions = markers(wanted.title);
    if (wantedVersions !== markers(candidate.title)) return false;
    // ISRC cannot erase an explicitly named remix, concert or remaster year.
    if (
        wantedVersions &&
        normalize(wanted.title) !== normalize(candidate.title)
    )
        return false;
    const sameIsrc = Boolean(
        wanted.isrc &&
        candidate.isrc &&
        wanted.isrc.toUpperCase() === candidate.isrc.toUpperCase(),
    );
    if (wanted.isrc && candidate.isrc && !sameIsrc) return false;
    if (
        candidate.contentVersion === "clean" &&
        wanted.contentVersion !== "clean"
    )
        return false;
    if (
        wanted.contentVersion === "clean" &&
        candidate.contentVersion !== "clean"
    )
        return false;
    if (
        wanted.contentVersion === "explicit" &&
        candidate.contentVersion === "unknown" &&
        !sameIsrc
    )
        return false;
    if (sameIsrc) return true;
    if (!wanted.artists.length) return false;
    const title = normalize(wanted.title);
    // Only catalog-side, two-digit track labels before a letter. Preserve
    // numeric titles, years, decimals and unseparated lowercase compounds.
    const numbered = /^(?:0[1-9]|[1-9]\d)(?:-\s+|\.\s+|-(?=\p{Lu}))(?=\p{L})/u;
    if (
        !matchesRecordingText(title, normalize(candidate.title)) &&
        !matchesRecordingText(
            title,
            normalize(candidate.title.replace(numbered, "")),
        )
    )
        return false;
    const wantedArtists = wanted.artists.map(normalize);
    const candidateArtists = candidate.artists.map(normalize);
    if (matchesArtistCredits(wantedArtists, candidateArtists)) return true;
    if (wanted.artistCredit !== "primary" || wantedArtists.length !== 1)
        return false;
    const credit = candidate.artists[0];
    const lead =
        candidate.provider === "vk"
            ? credit?.split(/,\s+|\s+&\s+/u, 1)[0]
            : credit;
    return Boolean(
        lead && matchesRecordingText(wantedArtists[0], normalize(lead)),
    );
}

/** Rank eligible candidates by recording identifier, full artist credit and duration. */
export function chooseClosestRecording(
    wanted: RecordingRequest | null,
    candidates: readonly MusicSourceTrack[],
): MusicSourceTrack | undefined {
    if (candidates.length <= 1) return candidates[0];
    if (!wanted) return undefined;
    const artistKey = (artists: string[]) =>
        artists.map(normalize).sort().join("|");
    const wantedArtists = artistKey(wanted.artists);
    const wantedTitle = normalize(wanted.title);
    const rank = (candidate: MusicSourceTrack) => [
        Number(
            Boolean(
                wanted.isrc &&
                wanted.isrc.toUpperCase() === candidate.isrc?.toUpperCase(),
            ),
        ),
        Number(wantedArtists === artistKey(candidate.artists)),
        Number(wantedTitle === normalize(candidate.title)),
        -Math.abs(Math.round(candidate.duration) - Math.round(wanted.duration)),
    ];
    const compare = (a: number[], b: number[]) =>
        b[0] - a[0] || b[1] - a[1] || b[2] - a[2] || b[3] - a[3];
    const ranked = candidates
        .map((candidate) => ({ candidate, rank: rank(candidate) }))
        .sort((a, b) => compare(a.rank, b.rank));
    const best = ranked[0];
    let winner = best.candidate;
    // All top-ranked results must agree, not just the first two. Never
    // break a tie across different guests, identifiers or content versions.
    for (const { candidate, rank } of ranked.slice(1)) {
        if (compare(best.rank, rank) !== 0) break;
        if (
            candidate.provider !== winner.provider ||
            normalize(candidate.title) !== normalize(winner.title) ||
            artistKey(candidate.artists) !== artistKey(winner.artists) ||
            candidate.contentVersion !== winner.contentVersion ||
            candidate.isrc?.toUpperCase() !== winner.isrc?.toUpperCase()
        )
            return undefined;
        if (candidate.id < winner.id) winner = candidate;
    }
    return winner;
}
