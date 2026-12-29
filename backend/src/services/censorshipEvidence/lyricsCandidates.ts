import {
    CENSORSHIP_TEXT_NORMALIZATION_VERSION,
    fingerprintCensorshipTokens,
    tokenizeCensorshipText,
} from "./textAlignment";
import type { CensorshipTextReference } from "./textEvidence";

/** An authorized local results envelope; callers must not pass URLs or paths. */
export interface AuthorizedLocalCensorshipLyrics {
    id: string;
    kind: "embedded" | "provided";
    plainLyrics?: string | null;
    syncedLyrics?: string | null;
    familyId?: string;
    fetchedAt?: number;
}

/** Server-only admission options; an empty ID allowlist cannot query LRCLIB. */
export interface CensorshipLyricsOptions {
    authorizedReferences?: readonly AuthorizedLocalCensorshipLyrics[];
    mode?: "strict" | "compare_editions";
    external?: { approvedSourceIds: readonly number[] };
}

/** Authorized working material, not intended for API responses or track storage. */
export interface CensorshipLyricsCandidate extends CensorshipTextReference {
    kind: "embedded" | "provided" | "lrclib";
    plainLyrics: string | null;
    syncedLyrics: string | null;
    fetchedAt: number;
    fingerprint: string;
}

/** Distinguishes confirmed empty results from retryable upstream failure. */
export type CensorshipLyricsStatus =
    | "found"
    | "no_match"
    | "deferred"
    | "unavailable";

/** Internal candidate collection with a separate status for optional LRCLIB. */
export interface CensorshipLyricsResult {
    status: CensorshipLyricsStatus;
    externalStatus: CensorshipLyricsStatus;
    candidates: CensorshipLyricsCandidate[];
    reason?: string;
    retryAfterSeconds?: number;
}

type SourceText = {
    id: string;
    kind: CensorshipLyricsCandidate["kind"];
    quality: CensorshipLyricsCandidate["quality"];
    plainLyrics?: string | null;
    syncedLyrics?: string | null;
    familyId?: string;
    fetchedAt?: number;
};

/** Allowed external results as admitted by the shared LRCLIB transport. */
export type CensorshipLyricsRemoteResult =
    | { status: "found"; matches: SourceText[] }
    | {
          status: "no_match" | "deferred" | "unavailable";
          reason?: string;
          retryAfterSeconds?: number;
      };

interface LyricsCandidateAccess {
    contextCacheKey: string;
    search(
        approvedIds: ReadonlySet<number>,
        compareEditions: boolean,
    ): Promise<CensorshipLyricsRemoteResult>;
    get(key: string): Promise<string | null>;
    set(key: string, ttlSeconds: number, entry: string): Promise<unknown>;
}

const MAX_CANDIDATES = 3;
const MAX_REFERENCE_CHARACTERS = 96_000;
const POSITIVE_TTL = 7 * 24 * 60 * 60;
const MISS_TTL = 24 * 60 * 60;

function materialize(
    source: SourceText,
    now = Date.now(),
): CensorshipLyricsCandidate | null {
    const plainLyrics =
        typeof source.plainLyrics === "string" &&
        source.plainLyrics.length <= MAX_REFERENCE_CHARACTERS
            ? source.plainLyrics.trim() || null
            : null;
    let syncedLyrics =
        typeof source.syncedLyrics === "string" &&
        source.syncedLyrics.length <= MAX_REFERENCE_CHARACTERS
            ? source.syncedLyrics.trim() || null
            : null;
    let tokens = tokenizeCensorshipText(syncedLyrics ?? "");
    if (!tokens.length || tokens.length > 6000) {
        syncedLyrics = null;
        tokens = tokenizeCensorshipText(plainLyrics ?? "");
    }
    if (!source.id || !tokens.length || tokens.length > 6000) return null;
    const fingerprint = fingerprintCensorshipTokens(tokens);
    return {
        id: source.id,
        kind: source.kind,
        quality: source.quality,
        plainLyrics,
        syncedLyrics,
        fetchedAt:
            Number.isSafeInteger(source.fetchedAt) && source.fetchedAt! >= 0
                ? source.fetchedAt!
                : now,
        fingerprint,
        familyId: source.familyId || `text:${fingerprint}`,
    };
}

function distinct(candidates: readonly CensorshipLyricsCandidate[]) {
    const seen = new Set<string>();
    const ids = new Set<string>();
    return candidates
        .filter(({ fingerprint, id }) => {
            if (seen.has(fingerprint) || ids.has(id)) return false;
            seen.add(fingerprint);
            ids.add(id);
            return true;
        })
        .slice(0, MAX_CANDIDATES);
}

function authorizedRemote(
    entry: unknown,
    approved: ReadonlySet<number>,
): CensorshipLyricsCandidate[] {
    if (!Array.isArray(entry)) return [];
    return distinct(
        entry.flatMap((source: Partial<SourceText> | null) => {
            if (
                source?.kind !== "lrclib" ||
                typeof source.id !== "string" ||
                !/^lrclib:[1-9]\d*$/u.test(source.id) ||
                !approved.has(Number(source.id.slice(7))) ||
                (source.quality !== "strict" &&
                    source.quality !== "weak_length_match")
            )
                return [];
            const candidate = materialize({
                ...source,
                id: source.id,
                kind: source.kind,
                quality: source.quality,
                familyId: undefined,
            });
            return candidate ? [candidate] : [];
        }),
    );
}

async function externalCandidates(
    access: LyricsCandidateAccess,
    key: string,
    ids: ReadonlySet<number>,
    compareEditions: boolean,
) {
    try {
        const cached = await access.get(key);
        if (cached) {
            const parsed = JSON.parse(cached) as {
                status?: CensorshipLyricsStatus;
                candidates?: unknown;
            } | null;
            if (parsed?.status === "no_match")
                return { status: "no_match" as const, candidates: [] };
            if (parsed?.status === "found") {
                const candidates = authorizedRemote(
                    parsed.candidates,
                    ids,
                ).filter(
                    (candidate) =>
                        Date.now() - candidate.fetchedAt <= POSITIVE_TTL * 1000,
                );
                if (candidates.length)
                    return { status: "found" as const, candidates };
            }
        }
    } catch {
        /* Redis cache is not required for lookup. */
    }

    const result = await access.search(ids, compareEditions);
    if (result.status === "deferred" || result.status === "unavailable")
        return { ...result, candidates: [] };
    const candidates =
        result.status === "found" ? authorizedRemote(result.matches, ids) : [];
    const status = candidates.length
        ? ("found" as const)
        : ("no_match" as const);
    try {
        await access.set(
            key,
            status === "found" ? POSITIVE_TTL : MISS_TTL,
            JSON.stringify({ status, candidates }),
        );
    } catch {
        /* Redis cache is not required for a result. */
    }
    return { status, candidates };
}

/** Merge vetted inputs and deduplicate by Unicode-normalized text fingerprint. */
export async function collectCensorshipLyricsCandidates(
    options: CensorshipLyricsOptions,
    access: LyricsCandidateAccess,
): Promise<CensorshipLyricsResult> {
    const local = distinct(
        (options.authorizedReferences ?? []).slice(0, 30).flatMap((source) => {
            if (source.kind !== "embedded" && source.kind !== "provided")
                return [];
            const candidate = materialize({
                ...source,
                quality: source.kind === "provided" ? "provided" : "strict",
            });
            return candidate ? [candidate] : [];
        }),
    );
    const ids = new Set(
        (options.external?.approvedSourceIds ?? [])
            .filter((id) => Number.isSafeInteger(id) && id > 0)
            .sort((a, b) => a - b)
            .slice(0, 30),
    );
    const compareEditions = options.mode === "compare_editions";
    if (!ids.size || (!compareEditions && local.length))
        return {
            status: local.length ? "found" : "unavailable",
            externalStatus: "unavailable",
            candidates: local,
            ...(!local.length ? { reason: "NO_AUTHORIZED_LYRICS_SOURCE" } : {}),
        };
    const key = `lyrics:censorship:${CENSORSHIP_TEXT_NORMALIZATION_VERSION}:${compareEditions ? "compare_editions" : "strict"}:${access.contextCacheKey}:${[...ids].join(",")}`;
    const external = await externalCandidates(
        access,
        key,
        ids,
        compareEditions,
    );
    const candidates = distinct([...local, ...external.candidates]);
    return {
        status: candidates.length ? "found" : external.status,
        externalStatus: external.status,
        candidates,
        ...("reason" in external && external.reason
            ? { reason: external.reason }
            : {}),
        ...("retryAfterSeconds" in external &&
        external.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: external.retryAfterSeconds }
            : {}),
    };
}
