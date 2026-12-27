import { z } from "zod";
import type { PlaybackClientMetricInput } from "../api";
import type { ApiClientConstructor } from "./core";
import {
    trackAudioStreamUrl,
    type TrackAudioTarget,
} from "../audio/trackAudioVersions";

/** Shared moderation folders. */
export type ReportStatus = "open" | "resolved" | "dismissed";

/** Administrator-safe report projection with an optional validated editor target. */
export interface PlaybackReportRow {
    id: string;
    reason: string;
    trackId: string;
    artist: string | null;
    title: string | null;
    source: string | null;
    sourceKind: string | null;
    position: number | null;
    duration: number | null;
    observedAt: string;
    user: { username: string };
    target: TrackAudioTarget | null;
}

/** Staged and published immutable audio IDs visible to an administrator. */
export interface TrackAudioVersions {
    draftId: string | null;
    publishedId: string | null;
}

/** Display metadata for the existing recording used as the candidate query. */
export interface TrackAudioCandidateQuery {
    title: string;
    artist: string;
    duration: number;
}

/** Administrative review of one exact standard or published recording. */
export interface AudioReview
    extends TrackAudioTarget, TrackAudioCandidateQuery {
    id: string;
    version: string;
    status: "PENDING" | "CENSORED" | "DISMISSED";
    reports: number;
    plays: number;
}

const trackAudioCandidateSource = z.enum(["youtube", "vk", "yandex"]);
const trackAudioCandidatesSchema = z.object({
    candidates: z.array(
        z.object({
            source: trackAudioCandidateSource,
            trackId: z.string(),
            title: z.string(),
            artist: z.string(),
            duration: z.number().nonnegative(),
            hint: z.enum(["explicit", "uncensored_title", "unmarked"]),
            uploadDate: z.iso.date().nullable(),
        }),
    ),
    unavailable: z.array(trackAudioCandidateSource),
});

/** Search results and any catalogs that could not answer the request. */
export type TrackAudioCandidates = z.infer<typeof trackAudioCandidatesSchema>;

const sefonTrackAudioCandidatesSchema = z.object({
    candidates: z.array(
        z.object({
            url: z
                .string()
                .regex(
                    /^https:\/\/sefon\.pro\/mp3\/[1-9]\d{0,14}-[a-z0-9-]{1,240}\/?$/,
                ),
            title: z.string(),
            artist: z.string(),
            duration: z.number().positive().nullable(),
        }),
    ),
});

/** Recordings found on Sefon for an administrator's track. */
export type SefonTrackAudioCandidates = z.infer<
    typeof sefonTrackAudioCandidatesSchema
>;

function trackAudioEndpoint(target: TrackAudioTarget): string {
    return `/track-audio/${target.source}/${encodeURIComponent(target.trackId)}`;
}

const YOUTUBE_LETTERBOX_THUMBNAIL =
    /^(https?:\/\/(?:i\.ytimg\.com|img\.youtube\.com)\/vi\/[^/?#]+\/)hqdefault(\.jpg(?:[?#].*)?)$/i;

function preferWideYouTubeThumbnail(coverId: string): string {
    return coverId.replace(YOUTUBE_LETTERBOX_THUMBNAIL, "$1mqdefault$2");
}

/** Add media-domain operations to an API client base class. */
export function WithMedia<TBase extends ApiClientConstructor>(Base: TBase) {
    abstract class MediaApi extends Base {
        /** Read one page of shared playback reports. */
        getPlaybackReports(status: ReportStatus, cursor?: string) {
            const query = new URLSearchParams({ status });
            if (cursor) query.set("cursor", cursor);
            return this.request<{
                items: PlaybackReportRow[];
                next: string | null;
            }>(`/track-audio/reports?${query}`);
        }

        /** Moderate independently of publishing audio. */
        setPlaybackReportStatus(id: string, status: ReportStatus) {
            return this.request<{ status: ReportStatus }>(
                `/track-audio/reports/${encodeURIComponent(id)}`,
                {
                    method: "PATCH",
                    body: JSON.stringify({ status }),
                },
            );
        }

        /** Attach one actual web stream to its play receipt. */
        attributeAudioListen(
            target: TrackAudioTarget,
            playId: string,
            publishedId: string | null,
        ) {
            return this.request<void>(`${trackAudioEndpoint(target)}/listen`, {
                method: "POST",
                body: JSON.stringify({ playId, publishedId }),
            });
        }
        /** Report a censored or shortened recording, without changing publication. */
        reportCensoredAudio(
            target: TrackAudioTarget,
            playId: string,
            hints: TrackAudioCandidateQuery,
        ) {
            return this.request<void>(`${trackAudioEndpoint(target)}/report`, {
                method: "POST",
                body: JSON.stringify({ playId, ...hints }),
            });
        }
        /** Read the admin queue and aggregate count for confirmed versions. */
        getAudioReviews(page: number, signal: AbortSignal) {
            return this.request<{
                items: AudioReview[];
                confirmedPlays: number;
                hasNext: boolean;
            }>(`/track-audio/reviews?page=${page}`, {
                signal,
                cache: "no-store",
            });
        }
        /** Decide only the revision under review. */
        decideAudioReview(id: string, status: "CENSORED" | "DISMISSED") {
            return this.request<void>(
                `/track-audio/reviews/${encodeURIComponent(id)}`,
                { method: "PATCH", body: JSON.stringify({ status }) },
            );
        }

        /** Read the optional default audio version within the startup budget. */
        async getPublishedTrackAudioUrl(
            target: TrackAudioTarget,
            signal: AbortSignal,
        ): Promise<string | null> {
            const { publishedId } = await this.request<{
                publishedId: unknown;
            }>(trackAudioEndpoint(target), {
                signal,
                timeoutMs: 800,
                retryOnTimeout: false,
                silent404: true,
            });
            return trackAudioStreamUrl(publishedId);
        }

        /** Read draft and published audio for the administrator dialog. */
        getTrackAudioVersions(target: TrackAudioTarget, signal?: AbortSignal) {
            return this.request<TrackAudioVersions>(
                `${trackAudioEndpoint(target)}/manage`,
                { signal },
            );
        }

        /** Search provider catalogs on request for the administrator's existing track. */
        async searchTrackAudioCandidates(
            target: TrackAudioTarget,
            { title, artist, duration }: TrackAudioCandidateQuery,
            signal: AbortSignal,
        ): Promise<TrackAudioCandidates> {
            const params = new URLSearchParams({
                title,
                artist,
                duration: String(duration),
            });
            const response = await this.request<unknown>(
                `${trackAudioEndpoint(target)}/candidates?${params}`,
                { signal, retryOnTimeout: false },
            );
            return trackAudioCandidatesSchema.parse(response);
        }

        /** Find Sefon recordings using the title and artist of the edited track. */
        async searchSefonTrackAudioCandidates(
            target: TrackAudioTarget,
            { title, artist, duration }: TrackAudioCandidateQuery,
            signal: AbortSignal,
        ): Promise<SefonTrackAudioCandidates> {
            const params = new URLSearchParams({
                title,
                artist,
                duration: String(duration),
            });
            const response = await this.request<unknown>(
                `${trackAudioEndpoint(target)}/candidates/sefon?${params}`,
                {
                    signal,
                    timeoutMs: 15_000,
                    retryOnTimeout: false,
                    silent404: true,
                },
            );
            return sefonTrackAudioCandidatesSchema.parse(response);
        }

        /** Stage the selected YouTube recording for listening before publication. */
        importYouTubeTrackAudio(
            target: TrackAudioTarget,
            selection: {
                videoId: string;
                duration: number;
                expectedDraftId: string | null;
            },
            signal: AbortSignal,
        ) {
            return this.request<TrackAudioVersions>(
                `${trackAudioEndpoint(target)}/draft/youtube`,
                {
                    method: "POST",
                    body: JSON.stringify(selection),
                    signal,
                    timeoutMs: 95_000,
                    retryOnTimeout: false,
                },
            );
        }

        /** Stage a Sefon track page for preview and separate publication. */
        importSefonTrackAudio(
            target: TrackAudioTarget,
            selection: {
                url: string;
                duration: number;
                expectedDraftId: string | null;
            },
            signal: AbortSignal,
        ) {
            return this.request<TrackAudioVersions>(
                `${trackAudioEndpoint(target)}/draft/sefon`,
                {
                    method: "POST",
                    body: JSON.stringify(selection),
                    signal,
                    timeoutMs: 40_000,
                    retryOnTimeout: false,
                },
            );
        }

        /** Stage one MP3 for listening before publication. */
        uploadTrackAudio(
            target: TrackAudioTarget,
            file: File,
            signal?: AbortSignal,
        ) {
            return this.request<TrackAudioVersions>(
                `${trackAudioEndpoint(target)}/draft`,
                {
                    method: "PUT",
                    headers: { "Content-Type": "audio/mpeg" },
                    body: file,
                    signal,
                    timeoutMs: 95_000,
                    retryOnTimeout: false,
                },
            );
        }

        /** Publish the specific version which the administrator previewed. */
        publishTrackAudio(
            target: TrackAudioTarget,
            versionId: string,
            signal?: AbortSignal,
        ) {
            return this.request<TrackAudioVersions>(
                `${trackAudioEndpoint(target)}/publish`,
                {
                    method: "POST",
                    body: JSON.stringify({ versionId }),
                    signal,
                    retryOnTimeout: false,
                },
            );
        }

        /** Withdraw the specified currently published version. */
        withdrawTrackAudio(
            target: TrackAudioTarget,
            versionId: string,
            signal?: AbortSignal,
        ) {
            return this.request<TrackAudioVersions>(
                `${trackAudioEndpoint(target)}/published/${encodeURIComponent(versionId)}`,
                { method: "DELETE", signal, retryOnTimeout: false },
            );
        }

        /** Read a revocable device-file URL without attaching server credentials. */
        async readLocalDeviceFile(
            url: string,
            signal: AbortSignal,
        ): Promise<Response> {
            signal.throwIfAborted();
            if (!url.startsWith("blob:"))
                throw new Error("Expected local device file");
            return fetch(url, { signal });
        }

        // Streaming
        getStreamUrl(trackId: string, quality?: string): string {
            const baseUrl =
                typeof window === "undefined" ? this.getBaseUrl() : "";
            const params = new URLSearchParams();
            if (quality) params.set("quality", quality);
            const query = params.toString();
            return `${baseUrl}/api/library/tracks/${encodeURIComponent(trackId)}/stream${query ? `?${query}` : ""}`;
        }

        async reportPlaybackClientMetric(
            input: PlaybackClientMetricInput,
            signal?: AbortSignal,
        ): Promise<void> {
            await this.request<void>("/streaming/v1/client-metrics", {
                method: "POST",
                body: JSON.stringify(input),
                signal,
                timeoutMs: 5000,
                retryOnTimeout: false,
            });
        }

        /**
         * Get the URL for cover art.
         * @param coverId - The cover ID, URL, or path
         * @param size - Optional size in pixels
         * @param _includeToken - Retained for call-site compatibility; image auth is cookie-backed
         */
        getCoverArtUrl(
            coverId: string,
            size?: number,
            _includeToken = true,
        ): string {
            // Image credentials travel via the same-origin /api proxy cookie,
            // never in a URL that can leak through history or access logs.
            const baseUrl =
                typeof window === "undefined" ? this.getBaseUrl() : "";

            // Check if this is an audiobook cover path (served by audiobooks endpoint, not proxied)
            if (coverId && coverId.startsWith("/audiobooks/")) {
                return `${baseUrl}/api${coverId}`;
            }

            // Check if this is a podcast cover path (served by podcasts endpoint, not proxied)
            if (coverId && coverId.startsWith("/podcasts/")) {
                return `${baseUrl}/api${coverId}`;
            }

            // Check if coverId is an external URL (needs to be proxied)
            // Also handle native: paths which need URL encoding
            if (
                coverId &&
                (coverId.startsWith("http://") ||
                    coverId.startsWith("https://") ||
                    coverId.startsWith("native:"))
            ) {
                // Pass as query parameter to avoid URL encoding issues
                const params = new URLSearchParams({
                    url: preferWideYouTubeThumbnail(coverId),
                });
                if (size) params.append("size", size.toString());
                return `${baseUrl}/api/library/cover-art?${params.toString()}`;
            }

            // Otherwise use as path parameter (cover ID - typically a hash)
            const params = new URLSearchParams();
            if (size) params.append("size", size.toString());
            const queryString = params.toString();
            return `${baseUrl}/api/library/cover-art/${encodeURIComponent(coverId)}${
                queryString ? "?" + queryString : ""
            }`;
        }

        /**
         * Get the proxied URL for a YouTube Music browse thumbnail.
         * @param externalUrl - The original external thumbnail URL
         */
        getBrowseImageUrl(externalUrl: string): string {
            const baseUrl =
                typeof window === "undefined" ? this.getBaseUrl() : "";
            const params = new URLSearchParams({ url: externalUrl });
            return `${baseUrl}/api/browse/ytmusic/image?${params.toString()}`;
        }

        async getTrackPreview(artistName: string, trackTitle: string) {
            return this.request<{ videoId: string }>(
                `/artists/preview/${encodeURIComponent(
                    artistName,
                )}/${encodeURIComponent(trackTitle)}`,
            );
        }

        getPreviewStreamUrl(videoId: string): string {
            const baseUrl =
                typeof window === "undefined" ? this.getBaseUrl() : "";
            return `${baseUrl}/api/artists/preview-stream/${encodeURIComponent(videoId)}`;
        }

        async getFreshPreviewUrl(playlistId: string, pendingTrackId: string) {
            return this.request<{ previewUrl: string }>(
                `/playlists/${playlistId}/pending/${pendingTrackId}/preview`,
            );
        }
    }
    return MediaApi;
}
