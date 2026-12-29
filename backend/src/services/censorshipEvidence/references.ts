import { isValidMbid } from "../../utils/musicIds";
import type { MusicBrainzMetadataIdentity } from "../musicbrainzIdentity";

/** Catalog metadata from a server-side visible local-track query, never HTTP input. */
export interface CensorshipLibraryRecording {
    id: string;
    title: string;
    artists: readonly string[];
    durationSeconds: number;
    edition?: string | null;
    recordingMbid?: string | null;
    isrc?: string | null;
    audioRevision?: string | null;
}

/** Exact IDs selected through a server-authorized administrator flow. */
export type CensorshipApprovedReference =
    | { kind: "library"; trackId: string }
    | { kind: "draft"; versionId: string };

/** Data adapters; the audio gate must recheck the current file, not just tags. */
export interface CensorshipReferenceAccess {
    discoverLibrary(
        target: CensorshipLibraryRecording,
    ): Promise<readonly CensorshipLibraryRecording[]>;
    readApproved(
        targetTrackId: string,
        reference: CensorshipApprovedReference,
    ): Promise<{
        locator: CensorshipApprovedReference;
        audioRevision: string;
        reviewerVerified?: boolean;
        verifiedFullVersion?: boolean;
    } | null>;
    lookupMusicBrainz?(
        target: CensorshipLibraryRecording,
    ): Promise<MusicBrainzMetadataIdentity | null>;
}

/** Provenance does not imply audio was aligned or that either edition is full. */
export interface CensorshipReferenceCandidate {
    locator:
        | { kind: "library"; trackId: string }
        | { kind: "draft"; targetTrackId: string; versionId: string };
    identitySource:
        | "admin_selected"
        | "recording_mbid"
        | "isrc"
        | "exact_metadata";
    quality: "metadata_only" | "corroborated_audio" | "reviewer_verified";
    versionMarkers: string[];
    durationDeltaSeconds: number | null;
    audioAuthorized: boolean;
    audioRevision: string | null;
    verifiedFullVersion: boolean;
}

/** At most five ranked candidates; only exact confirmed IDs are usable for audio. */
export interface CensorshipReferenceResult {
    candidates: CensorshipReferenceCandidate[];
    audioReferences: CensorshipReferenceCandidate[];
    rejectedApprovals: Array<
        "INVALID_ID" | "UNAVAILABLE" | "DUPLICATE_AUDIO" | "AUDIO_LIMIT"
    >;
    metadataIdentity:
        | (MusicBrainzMetadataIdentity & {
              identitySource: "musicbrainz_metadata";
              quality: "metadata_only";
          })
        | null;
}

const MAX_CANDIDATES = 5;
const MAX_AUDIO_REFERENCES = 2;
const MAX_AUTOMATIC_DELTA_SECONDS = 12;
const LIBRARY_ID = /^[A-Za-z0-9_-]{1,256}$/;
const UUID_V4 =
    /^[a-f0-9]{8}(?:-[a-f0-9]{4})-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const EDITION_RULES = [
    ["explicit", /(?:^| )(?:explicit|uncensored|без цензуры)(?= |$)/u],
    ["clean", /(?:^| )(?:clean|censored|с цензурой)(?= |$)/u],
    ["radio_edit", /(?:^| )(?:radio edit|radio version|радио версия)(?= |$)/u],
    ["live", /(?:^| )(?:live|in concert|концерт|живой звук)(?= |$)/u],
    ["cover", /(?:^| )(?:cover|кавер)(?= |$)/u],
    ["remix", /(?:^| )(?:remix|remixed|ремикс)(?= |$)/u],
    ["acoustic", /(?:^| )(?:acoustic|unplugged|акустика)(?= |$)/u],
    [
        "instrumental",
        /(?:^| )(?:instrumental|karaoke|инструментал|караоке|минус)(?= |$)/u,
    ],
    ["remaster", /(?:^| )(?:remastered?|ремастер)(?= |$)/u],
    [
        "other_performance",
        /(?:^| )(?:demo|alternate take|sped up|slowed|демо)(?= |$)/u,
    ],
] as const;
const VARIANT_MARKERS = new Set([
    "live",
    "cover",
    "remix",
    "acoustic",
    "instrumental",
    "other_performance",
]);
const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function normalizeIdentity(value: string) {
    return value.normalize("NFC").toLowerCase().replace(/\s+/gu, " ").trim();
}

function versionWords(value: string) {
    return normalizeIdentity(value)
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
}

function editionMotif(record: CensorshipLibraryRecording) {
    const markers = new Set<string>();
    const variants = new Set<string>();
    const note = (raw: string) => {
        const words = versionWords(raw);
        const hints = EDITION_RULES.filter(([, alias]) => alias.test(words));
        for (const [marker] of hints) {
            markers.add(marker);
            if (VARIANT_MARKERS.has(marker)) variants.add(`${marker}:${words}`);
        }
        return hints.some(
            ([marker]) =>
                VARIANT_MARKERS.has(marker) ||
                // Non-performance annotations can decorate a base title, but unknown
                // suffixes inside the same brackets are not recording identity.
                /^(?:(?:clean|explicit|uncensored|censored)(?: version| edit)?|без цензуры|с цензурой|radio (?:edit|version)|радио версия|(?:\d{4} )?remaster(?:ed)?(?: \d{4})?|ремастер)$/u.test(
                    words,
                ),
        );
    };
    if (record.edition) note(record.edition);
    let title = normalizeIdentity(record.title);
    for (;;) {
        const suffix =
            /\s*(?:\(([^()]*)\)|\[([^\[\]]*)\]|\s[-–—]\s(.+))$/u.exec(title);
        if (!suffix || !note(suffix[1] ?? suffix[2] ?? suffix[3])) break;
        title = title.slice(0, suffix.index).trim();
    }
    // Recognize an unbracketed variant as a conservative conflict without
    // stripping it from the exact title used for fallback matching.
    if (variants.size === 0) {
        const words = versionWords(title);
        for (const [marker, alias] of EDITION_RULES) {
            if (VARIANT_MARKERS.has(marker) && alias.test(words)) {
                markers.add(marker);
                variants.add(`${marker}:${words}`);
            }
        }
    }
    return {
        title,
        markers: [...markers].sort(compareIds),
        variants: [...variants].sort(compareIds),
    };
}

function durationDelta(left: number, right: number) {
    return Number.isFinite(left) &&
        left > 0 &&
        Number.isFinite(right) &&
        right > 0
        ? Math.abs(left - right)
        : null;
}

function normalizeIsrc(value: string | null | undefined) {
    const isrc = value?.replace(/[- ]/gu, "").toUpperCase() ?? "";
    return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc) ? isrc : null;
}

function rankLocal(
    target: CensorshipLibraryRecording,
    candidate: CensorshipLibraryRecording,
) {
    if (
        !LIBRARY_ID.test(candidate.id) ||
        target.id === candidate.id ||
        (target.audioRevision &&
            candidate.audioRevision === target.audioRevision)
    )
        return [];
    const delta = durationDelta(
        target.durationSeconds,
        candidate.durationSeconds,
    );
    if (delta === null || delta > MAX_AUTOMATIC_DELTA_SECONDS) return [];
    const a = editionMotif(target);
    const b = editionMotif(candidate);
    if (a.variants.join("\0") !== b.variants.join("\0")) return [];
    const mbid = target.recordingMbid?.toLowerCase();
    const isrc = normalizeIsrc(target.isrc);
    const targetArtists = target.artists.map(normalizeIdentity);
    const candidateArtists = candidate.artists.map(normalizeIdentity);
    const hasConflictingMbid =
        isValidMbid(mbid) &&
        isValidMbid(candidate.recordingMbid) &&
        mbid !== candidate.recordingMbid?.toLowerCase();
    let identitySource: CensorshipReferenceCandidate["identitySource"];
    let rank: number;
    if (isValidMbid(mbid) && mbid === candidate.recordingMbid?.toLowerCase()) {
        identitySource = "recording_mbid";
        rank = 1;
    } else if (
        isrc &&
        isrc === normalizeIsrc(candidate.isrc) &&
        !hasConflictingMbid
    ) {
        identitySource = "isrc";
        rank = 2;
    } else if (
        !hasConflictingMbid &&
        a.title &&
        a.title === b.title &&
        targetArtists.length &&
        targetArtists.length === candidateArtists.length &&
        targetArtists.every(
            (artist, index) => artist && artist === candidateArtists[index],
        )
    ) {
        identitySource = "exact_metadata";
        rank = 3;
    } else return [];
    return [
        {
            rank,
            candidate: {
                locator: { kind: "library", trackId: candidate.id },
                identitySource,
                quality: "metadata_only",
                versionMarkers: b.markers,
                durationDeltaSeconds: delta,
                audioAuthorized: false,
                audioRevision: candidate.audioRevision ?? null,
                verifiedFullVersion: false,
            } satisfies CensorshipReferenceCandidate,
        },
    ];
}

function exactLocator(
    locator: CensorshipApprovedReference,
): CensorshipApprovedReference | null {
    if (locator.kind === "library" && LIBRARY_ID.test(locator.trackId)) {
        return { kind: "library", trackId: locator.trackId };
    }
    if (locator.kind === "draft" && UUID_V4.test(locator.versionId)) {
        return { kind: "draft", versionId: locator.versionId };
    }
    return null;
}

function locatorKey(locator: CensorshipApprovedReference) {
    return locator.kind === "library"
        ? `library:${locator.trackId}`
        : `draft:${locator.versionId}`;
}

/** Rank local metadata and independently admit only exact, read-only authorized audio. */
export async function findCensorshipReferences(
    target: CensorshipLibraryRecording,
    approved: readonly CensorshipApprovedReference[],
    access: CensorshipReferenceAccess,
): Promise<CensorshipReferenceResult> {
    const candidates: CensorshipReferenceCandidate[] = [];
    const audioReferences: CensorshipReferenceCandidate[] = [];
    const rejectedApprovals: CensorshipReferenceResult["rejectedApprovals"] =
        [];
    const seenIds = new Set<string>([`library:${target.id}`]);
    const seenRevisions = new Set<string>(
        target.audioRevision ? [target.audioRevision] : [],
    );
    const attempted = new Set<string>();
    for (const raw of approved) {
        const locator = exactLocator(raw);
        if (!locator) {
            rejectedApprovals.push("INVALID_ID");
            continue;
        }
        const key = locatorKey(locator);
        if (seenIds.has(key) || attempted.has(key)) continue;
        if (attempted.size >= MAX_AUDIO_REFERENCES) {
            rejectedApprovals.push("AUDIO_LIMIT");
            continue;
        }
        attempted.add(key);
        const checked = await access.readApproved(target.id, locator);
        if (!checked?.audioRevision || locatorKey(checked.locator) !== key) {
            rejectedApprovals.push("UNAVAILABLE");
            continue;
        }
        if (seenRevisions.has(checked.audioRevision)) {
            rejectedApprovals.push("DUPLICATE_AUDIO");
            continue;
        }
        const candidate: CensorshipReferenceCandidate = {
            locator:
                locator.kind === "draft"
                    ? { ...locator, targetTrackId: target.id }
                    : locator,
            identitySource: "admin_selected",
            quality:
                checked.reviewerVerified === true
                    ? "reviewer_verified"
                    : "metadata_only",
            versionMarkers: [],
            durationDeltaSeconds: null,
            audioAuthorized: true,
            audioRevision: checked.audioRevision,
            verifiedFullVersion:
                checked.reviewerVerified === true &&
                checked.verifiedFullVersion === true,
        };
        candidates.push(candidate);
        audioReferences.push(candidate);
        seenIds.add(key);
        seenRevisions.add(checked.audioRevision);
    }

    const discovered = (await access.discoverLibrary(target)).flatMap(
        (record) => rankLocal(target, record),
    );
    discovered.sort(
        (a, b) =>
            a.rank - b.rank ||
            a.candidate.durationDeltaSeconds -
                b.candidate.durationDeltaSeconds ||
            compareIds(
                a.candidate.locator.trackId,
                b.candidate.locator.trackId,
            ),
    );
    for (const { candidate } of discovered) {
        if (candidates.length >= MAX_CANDIDATES) break;
        const key = locatorKey(candidate.locator);
        if (
            seenIds.has(key) ||
            attempted.has(key) ||
            (candidate.audioRevision &&
                seenRevisions.has(candidate.audioRevision))
        )
            continue;
        candidates.push(candidate);
        seenIds.add(key);
        if (candidate.audioRevision) seenRevisions.add(candidate.audioRevision);
    }
    const online =
        !candidates.length &&
        target.durationSeconds > 0 &&
        Number.isFinite(target.durationSeconds)
            ? await access.lookupMusicBrainz?.(target)
            : null;
    return {
        candidates,
        audioReferences,
        rejectedApprovals,
        metadataIdentity:
            online && isValidMbid(online.recordingMbid)
                ? {
                      recordingMbid: online.recordingMbid,
                      isrc: normalizeIsrc(online.isrc),
                      confidence: online.confidence,
                      identitySource: "musicbrainz_metadata",
                      quality: "metadata_only",
                  }
                : null,
    };
}
