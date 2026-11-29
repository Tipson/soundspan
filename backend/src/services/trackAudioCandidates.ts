import { z } from "zod";
import { getSystemSettings } from "../utils/systemSettings";
import { musicSourceCatalog } from "./musicSources/runtime";
import { youtubeDownloadService } from "./youtubeDownload";
import { ytMusicService } from "./youtubeMusic";

type Source = "youtube" | "vk" | "yandex";
type Hint = "explicit" | "uncensored_title" | "unmarked";

/** Selected catalog track metadata used only to narrow the read-only search. */
export interface TrackAudioSearchTarget {
    source: Source | "library";
    trackId: string;
    title: string;
    artist: string;
    duration: number;
}

/** Provider metadata for manual audition, without a signed stream URL. */
interface Candidate {
    source: Source;
    trackId: string;
    title: string;
    artist: string;
    duration: number;
    hint: Hint;
    uploadDate: string | null;
}
type SearchEntry = Omit<Candidate, "duration"> & { duration: number | null };

const boundedText = z.string().trim().min(1).max(300);
const youtubeRow = z.object({
    providerTrackId: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
    title: boundedText,
    artistName: boundedText,
    durationSec: z.number().positive().max(3_600).nullable(),
    raw: z.object({ isExplicit: z.boolean().optional() }).optional(),
});
const uploadDate = z.iso.date();
const cleanLabel =
    /^(?:clean|censored|radio edit|цензура|с цензурой|цензурная версия)(?: version)?$/u;
const fullLabel =
    /^(?:uncensored|explicit|без цензуры|нецензурная версия)(?: version)?$/u;
const mediaLabel = /^(?:official )?(?:music video|video|audio)$/u;
const plainFullLabels = new Set([
    "uncensored",
    "uncensored version",
    "explicit version",
    "без цензуры",
    "нецензурная версия",
]);
const rank: Record<Hint, number> = {
    explicit: 2,
    uncensored_title: 1,
    unmarked: 0,
};

function normalize(value: string): string {
    return value
        .normalize("NFKC")
        .toLowerCase()
        .replace(/ё/g, "е")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
}

function trailingLabel(title: string) {
    const end = title.at(-1);
    const opener = end === ")" ? "(" : end === "]" ? "[" : null;
    if (opener) {
        const index = title.lastIndexOf(opener);
        if (index !== -1) {
            const label = title.slice(index + 1, -1);
            const closing = end === ")" ? ")" : "]";
            if (!label.includes(closing)) return { index, label };
        }
        return null;
    }
    const index = Math.max(
        ...Array.from("-–—|:", (separator) => title.lastIndexOf(separator)),
    );
    return index !== -1 && /\s/u.test(title[index + 1] ?? "")
        ? { index, label: title.slice(index + 1) }
        : null;
}

function plainFullLabelStart(title: string): number | undefined {
    const words = Array.from(title.matchAll(/\S+/gu));
    for (const count of [2, 1]) {
        if (words.length <= count) continue;
        const suffix = words.slice(-count);
        if (
            plainFullLabels.has(
                suffix.map(([word]) => word.toLowerCase()).join(" "),
            )
        )
            return suffix[0].index;
    }
}

function titleParts(value: string) {
    let title = value.trim();
    let full = false;
    let clean = false;
    for (
        let match = trailingLabel(title);
        match;
        match = trailingLabel(title)
    ) {
        const label = normalize(match.label);
        if (fullLabel.test(label)) full = true;
        else if (cleanLabel.test(label)) clean = true;
        else if (!mediaLabel.test(label)) break;
        title = title.slice(0, match.index).trim();
    }
    const plain = plainFullLabelStart(title);
    if (plain !== undefined) {
        title = title.slice(0, plain).trim();
        full = true;
    }
    return { text: title, title: normalize(title), full, clean };
}

function titleWithArtistCredit(value: string, artist: string) {
    for (const separator of value.matchAll(/[-–—|]|:\s+/gu)) {
        const left = titleParts(value.slice(0, separator.index));
        const right = titleParts(
            value.slice(separator.index + separator[0].length),
        );
        if (left.title === artist || right.title === artist) {
            return {
                title: left.title === artist ? right.title : left.title,
                full: left.full || right.full,
                clean: left.clean || right.clean,
            };
        }
    }
    return null;
}

function fitsDuration(expected: number, actual: number): boolean {
    return (
        Number.isFinite(actual) &&
        actual > 0 &&
        Math.abs(actual - expected) <=
            Math.min(5, Math.max(2, expected * 0.015))
    );
}

function compareHints(left: SearchEntry, right: SearchEntry, duration: number) {
    return (
        rank[right.hint] - rank[left.hint] ||
        (left.uploadDate ?? "9999-12-31").localeCompare(
            right.uploadDate ?? "9999-12-31",
        ) ||
        Math.abs((left.duration ?? 99_999) - duration) -
            Math.abs((right.duration ?? 99_999) - duration)
    );
}

/** Discover matching recordings using enabled providers. No candidate modifies playback or publication. */
export async function findTrackAudioCandidates(
    userId: string,
    target: TrackAudioSearchTarget,
    signal: AbortSignal,
): Promise<{ candidates: Candidate[]; unavailable: Source[] }> {
    const expectedArtist = normalize(target.artist);
    const expected = titleParts(target.title);
    if (!expectedArtist || !expected.title)
        return { candidates: [], unavailable: [] };
    const query = `${target.artist} ${expected.text}`.slice(0, 200);
    const searchYoutube = async () => {
        const settings = await getSystemSettings();
        signal.throwIfAborted();
        if (settings?.ytMusicEnabled !== true) return [];
        const options = { timeoutMs: 5_000, maxRetries: 0, signal };
        const results = await Promise.allSettled([
            ytMusicService.searchCanonical(userId, query, "songs", 12, options),
            ytMusicService.searchCanonical(
                userId,
                `${query} без цензуры`,
                "videos",
                12,
                options,
            ),
        ]);
        signal.throwIfAborted();
        if (results.some(({ status }) => status === "fulfilled")) {
            const general = await Promise.allSettled([
                ytMusicService.searchCanonical(
                    userId,
                    query,
                    "videos",
                    12,
                    options,
                ),
            ]);
            results.push(...general);
        }
        return results;
    };
    const [native, youtube] = await Promise.allSettled([
        musicSourceCatalog.search(query, signal),
        searchYoutube(),
    ]);
    signal.throwIfAborted();
    const unavailable = new Set<Source>();
    const matches = new Map<string, SearchEntry>();
    const reuploads = new Set<string>();

    const add = (
        row: Omit<SearchEntry, "hint" | "uploadDate">,
        contentVersion: "explicit" | "clean" | "unknown",
        isVideo = false,
    ) => {
        if (
            contentVersion === "clean" ||
            (row.duration === null
                ? !isVideo
                : !fitsDuration(target.duration, row.duration)) ||
            (row.source === target.source && row.trackId === target.trackId)
        )
            return;
        const credited = isVideo
            ? titleWithArtistCredit(row.title, expectedArtist)
            : null;
        if (!credited && normalize(row.artist) !== expectedArtist) return;
        const title = credited ?? titleParts(row.title);
        const bareExplicit = title.title === `${expected.title} explicit`;
        if (title.clean || (title.title !== expected.title && !bareExplicit))
            return;

        const hint =
            contentVersion === "explicit"
                ? "explicit"
                : title.full || bareExplicit
                  ? "uncensored_title"
                  : "unmarked";
        const key = `${row.source}:${row.trackId}`;
        const previous = matches.get(key);
        if (!previous || rank[hint] > rank[previous.hint]) {
            matches.set(key, {
                ...row,
                duration: row.duration ?? previous?.duration ?? null,
                hint,
                uploadDate: null,
            });
        } else if (previous.duration === null) {
            previous.duration = row.duration;
        }
        if (isVideo) reuploads.add(key);
    };

    if (native.status === "fulfilled") {
        for (const source of native.value.unavailable) unavailable.add(source);
        for (const row of native.value.tracks) {
            if (row.preview) continue;
            add(
                {
                    source: row.provider,
                    trackId: row.id,
                    title: row.title,
                    artist: row.artists.join(", "),
                    duration: row.duration,
                },
                row.contentVersion,
            );
        }
    } else {
        unavailable.add("vk");
        unavailable.add("yandex");
    }
    if (youtube.status === "rejected") unavailable.add("youtube");
    for (const [index, outcome] of (youtube.status === "fulfilled"
        ? youtube.value
        : []
    ).entries()) {
        if (outcome.status === "rejected") {
            unavailable.add("youtube");
            continue;
        }
        for (const row of (outcome.value.results ?? []).slice(0, 12)) {
            const parsed = youtubeRow.safeParse(row);
            if (!parsed.success) continue;
            const { providerTrackId, title, artistName, durationSec, raw } =
                parsed.data;
            add(
                {
                    source: "youtube",
                    trackId: providerTrackId,
                    title,
                    artist: artistName,
                    duration: durationSec,
                },
                raw?.isExplicit === true ? "explicit" : "unknown",
                index > 0,
            );
        }
    }

    const ageSignal = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
    const ageCandidates = [...matches.values()]
        .filter(({ trackId, source }) => reuploads.has(`${source}:${trackId}`))
        .sort((a, b) => compareHints(a, b, target.duration))
        .slice(0, 3);
    await Promise.allSettled(
        ageCandidates.map(async (candidate) => {
            const info = await youtubeDownloadService.getVideoInfo(
                `https://www.youtube.com/watch?v=${candidate.trackId}`,
                ageSignal,
            );
            if (info.videoId !== candidate.trackId) return;
            if (info.duration > 0) {
                if (!fitsDuration(target.duration, info.duration)) {
                    matches.delete(`youtube:${candidate.trackId}`);
                    return;
                }
                candidate.duration = info.duration;
            }
            const date = /^\d{8}$/.test(info.uploadDate)
                ? info.uploadDate.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3")
                : info.uploadDate;
            const parsed = uploadDate.safeParse(date);
            if (parsed.success) candidate.uploadDate = parsed.data;
        }),
    );
    signal.throwIfAborted();
    return {
        candidates: [...matches.values()]
            .flatMap((candidate): Candidate[] =>
                candidate.duration === null
                    ? []
                    : [{ ...candidate, duration: candidate.duration }],
            )
            .sort((a, b) => compareHints(a, b, target.duration))
            .slice(0, 8),
        unavailable: [...unavailable],
    };
}
