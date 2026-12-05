import { isPlainObject } from "../utils/plainObject";
import { isValidMbid } from "../utils/musicIds";

const MIN_METADATA_SCORE = 95;
const MAX_DURATION_DELTA_SECONDS = 12;
const PROVIDER_NOISE =
    /[\[(](?:official\s+)?(?:music\s+)?(?:video|audio|lyric\s+video|lyrics|visuali[sz]er)[\])]/giu;
const FEATURE_CREDIT =
    /\s+([\[(])\s*(?:feat(?:uring)?|ft)\.?\s+([^()[\]]+)\s*([\])])$/iu;
const VERSION_MARKERS = [
    { category: "live", aliases: ["live"] },
    { category: "remix", aliases: ["remix", "remixed"] },
    { category: "remaster", aliases: ["remaster", "remastered"] },
    { category: "acoustic", aliases: ["acoustic"] },
    { category: "demo", aliases: ["demo"] },
    { category: "instrumental", aliases: ["instrumental"] },
    { category: "karaoke", aliases: ["karaoke"] },
    { category: "sped-up", aliases: ["sped up"] },
    { category: "slowed", aliases: ["slowed"] },
    { category: "clean", aliases: ["clean", "censored", "с цензурой"] },
    {
        category: "explicit",
        aliases: ["explicit", "uncensored", "без цензуры"],
    },
    { category: "radio-edit", aliases: ["radio edit", "radio version"] },
    { category: "single-edit", aliases: ["single edit", "single version"] },
] as const;

export interface MusicBrainzMetadataIdentity {
    recordingMbid: string;
    isrc: string | null;
    confidence: number;
}

interface ExpectedRecordingMetadata {
    title: string;
    artist: string;
    duration: number;
}

interface RecordingCredit {
    artist: string;
    guest: string | null;
}

function normalizeIsrc(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const normalized = value.replace(/[^a-z0-9]/giu, "").toUpperCase();
    return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(normalized) ? normalized : null;
}

function normalizeWords(value: string): string {
    return value
        .normalize("NFKD")
        .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
        .normalize("NFC")
        .toLocaleLowerCase("en-US")
        .replace(/\b(?:feat(?:uring)?|ft|and|и)\b/giu, " ")
        .replace(/&/g, " ")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim()
        .replace(/\s+/g, " ");
}

function normalizedRecording(title: string, artist: string) {
    const name = title.replace(PROVIDER_NOISE, " ").trim();
    const credit = normalizeWords(artist);
    const feature = FEATURE_CREDIT.exec(name);
    if (
        !feature ||
        (feature[1] === "(" ? feature[3] !== ")" : feature[3] !== "]")
    ) {
        return { title: normalizeWords(name), artist: credit, guest: null };
    }
    const guest = normalizeWords(feature[2]);
    if (!credit || !guest) return { title: "", artist: "", guest: null };
    return {
        title: normalizeWords(name.slice(0, feature.index)),
        artist: credit,
        guest,
    };
}

function versionMarkers(value: string): string[] {
    const normalized = normalizeWords(value);
    const padded = ` ${normalized} `;
    return VERSION_MARKERS.flatMap(({ category, aliases }) =>
        aliases.some((alias) => padded.includes(` ${alias} `))
            ? [category]
            : [],
    );
}

function recordingArtistCredits(value: Record<string, unknown>): string[] {
    if (!Array.isArray(value["artist-credit"])) return [];
    return value["artist-credit"].flatMap((credit) => {
        if (!isPlainObject(credit)) return [];
        if (typeof credit.name === "string") return [credit.name];
        const artist = credit.artist;
        return isPlainObject(artist) && typeof artist.name === "string"
            ? [artist.name]
            : [];
    });
}

function matchesArtistCredits(
    target: RecordingCredit,
    candidate: RecordingCredit,
    credits: string[],
): boolean {
    if (target.guest === candidate.guest)
        return target.artist === candidate.artist;
    if (!target.guest || candidate.guest) return false;

    // When MusicBrainz moved the guest out of the title, match both groups at
    // an artist-credit boundary so a single compound name cannot stand in.
    for (let split = 1; split < credits.length; split++) {
        const lead = normalizeWords(credits.slice(0, split).join(" "));
        const guest = normalizeWords(credits.slice(split).join(" "));
        if (lead === target.artist && guest === target.guest) return true;
    }
    return false;
}

function uniqueIsrc(value: unknown): string | null {
    if (!Array.isArray(value)) return null;
    const values = Array.from(
        new Set(value.flatMap((candidate) => normalizeIsrc(candidate) ?? [])),
    );
    return values.length === 1 ? values[0] : null;
}

/** Accept an ISRC lookup only when it identifies exactly one recording. */
export function parseRecordingMbidFromIsrcLookup(
    value: unknown,
): string | null {
    if (!isPlainObject(value) || !Array.isArray(value.recordings)) return null;
    const ids = Array.from(
        new Set(
            value.recordings.flatMap((recording) => {
                if (!isPlainObject(recording) || !isValidMbid(recording.id)) {
                    return [];
                }
                return [recording.id];
            }),
        ),
    );
    return ids.length === 1 ? ids[0] : null;
}

/** Select one strict recording match without collapsing live/remix variants. */
export function parseRecordingIdentityFromMetadataSearch(
    value: unknown,
    expected: ExpectedRecordingMetadata,
): MusicBrainzMetadataIdentity | null {
    if (!isPlainObject(value) || !Array.isArray(value.recordings)) return null;
    if (value.count !== value.recordings.length) return null;
    if (!Number.isFinite(expected.duration) || expected.duration <= 0)
        return null;
    const target = normalizedRecording(expected.title, expected.artist);
    const expectedVersions = versionMarkers(expected.title);
    if (!target.title || !target.artist) return null;

    const matches = value.recordings.flatMap((recording) => {
        if (
            !isPlainObject(recording) ||
            !isValidMbid(recording.id) ||
            typeof recording.title !== "string"
        ) {
            return [];
        }
        const score = Number(recording.score);
        if (!Number.isFinite(score) || score < MIN_METADATA_SCORE) return [];
        const credits = recordingArtistCredits(recording);
        const candidate = normalizedRecording(
            recording.title,
            credits.join(" "),
        );
        if (
            candidate.title !== target.title ||
            !matchesArtistCredits(target, candidate, credits)
        ) {
            return [];
        }
        const candidateVersions = versionMarkers(
            `${recording.title} ${
                typeof recording.disambiguation === "string"
                    ? recording.disambiguation
                    : ""
            }`,
        );
        if (candidateVersions.join("|") !== expectedVersions.join("|")) {
            return [];
        }
        const lengthMs = recording.length;
        if (
            typeof lengthMs !== "number" ||
            !Number.isFinite(lengthMs) ||
            lengthMs <= 0 ||
            Math.abs(lengthMs / 1000 - expected.duration) >
                MAX_DURATION_DELTA_SECONDS
        ) {
            return [];
        }
        return [
            {
                recordingMbid: recording.id,
                isrc: uniqueIsrc(recording.isrcs),
                confidence: 0.94,
            } satisfies MusicBrainzMetadataIdentity,
        ];
    });
    const unique = new Map(
        matches.map((match) => [match.recordingMbid, match] as const),
    );
    if (unique.size !== 1) return null;
    const match = [...unique.values()][0];
    return match
        ? { ...match, confidence: match.isrc ? 0.96 : match.confidence }
        : null;
}

/** Return one unambiguous normalized ISRC for a recording lookup. */
export function parseRecordingIsrcFromLookup(value: unknown): string | null {
    if (!isPlainObject(value) || !isValidMbid(value.id)) return null;
    return uniqueIsrc(value.isrcs);
}
