# Backend Routes

Start-here guide for API route handlers in `backend/src/routes`.

## Start Here

1. Mount points and middleware chain: `backend/src/index.ts`.
2. Route runtime tests: `backend/src/routes/__tests__/`.
3. Shared business logic called by routes: `backend/src/services/`.

## Error & Response Conventions (Canonical)

All route error responses use one shape — the single-field JSON envelope:

```json
{ "error": "human-readable message" }
```

Errors raised as an `AppError` additionally carry `code` and `category` (and,
in development only, `details`). Do not invent `{ message }`, `{ detail }`,
`{ success: false }`, or raw-string error bodies. `{ success, ... }` is reserved
for **2xx domain-result** payloads (e.g. a retry that created a job but could not
start the download), never for error responses.

How to write a handler:

1. **Wrap async handlers in `asyncHandler`** (`../middleware/asyncHandler`) so a
   rejected promise is forwarded to the shared `errorHandler`
   (`../middleware/errorHandler`) instead of hanging the request.
2. **Deliberate client errors** (400/401/403/404/409/…) — call
   `sendRouteError(res, status, message)` from `../utils/routeErrorResponse`.
3. **Unexpected/internal failures** — either let the error propagate to the
   shared `errorHandler` (which logs once and returns a generic 500 in
   production, hiding stack/SQL/secret detail), or, when a safe static label is
   preferable, `catch`, `logger.error(...)`, and return
   `sendInternalRouteError(res, "Failed to …")`. Never swallow an error silently
   and never echo raw internal/exception text to the client.
4. **Status mapping** is owned by `errorHandler`: an `AppError.httpStatus` wins;
   otherwise `ErrorCategory` maps RECOVERABLE→400, TRANSIENT→503, FATAL→500.
5. **Request validation** uses `zod` at the trust boundary (see
   `vibeJourneyRequest.ts`), producing a typed value or a 400 `{ error }`.

Reference exemplars: `vibe.ts`, `vibeJourneyRequest.ts`, `notifications.ts`,
`library/tracks.ts`.

**Enforcement (ratchet):** `scripts/ci/check-route-error-canon.mjs`
(`npm run check:error-canon`) runs two independent per-file ratchets and fails
if either regresses:

1. **500-literal ratchet** — freezes the current per-file count of ad-hoc
   `res.status(500).json(...)` literals and fails when a route file adds new
   ones.
2. **Raw-error leak ratchet** — freezes the per-file count of raw caught-error
   text echoed into a response body (`error.message` / `error?.message` /
   `error.stack` used as a property value, e.g. `details: error?.message` or
   `error: error.message || "…"`). Echoing raw exception text to clients is an
   OWASP info-disclosure risk; return a static curated message and log the raw
   error server-side instead. The authoritative file list and counts live in
   `LEAK_BASELINE` in `scripts/ci/check-route-error-canon.mjs`; this ratchet
   spans both route and service modules.

Both baselines can only DECREASE: when you canonicalize a route, lower its
baseline in that script; new route files start at zero. Full migration of every
route file is intentionally incremental (per touched file), not a big-bang.

## Mounted Route Modules

Server music connections use `backend/src/routes/musicSources.ts` at
`/api/music-sources`. Only administrators configure encrypted credentials and
search diagnostic candidates; authenticated listeners receive user-bound stream
leases. `backend/src/routes/musicSourceFallback.ts` is a shared acquisition helper,
not a router; it pins one representation for each YouTube playback attempt.

| Route File                                 | Mounted Prefixes                                                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `backend/src/routes/admin.ts`              | `/api/admin`                                                                                          |
| `backend/src/routes/adminCensorship.ts`   | `/api/admin/censorship` (opt-in local analysis, review, comparison and diagnostic previews)             |
| `backend/src/routes/adminLibraryHealthPurge.ts` | Library-health purge handler; not a router                                                       |
| `backend/src/routes/adminRecommendationTrace.ts` | `/api/admin/recommendation-trace` (read-only exact-account diagnostics; interactive-admin handler) |
| `backend/src/routes/analysis.ts`           | `/api/analysis`                                                                                       |
| `backend/src/routes/apiKeys.ts`            | `/api/api-keys`                                                                                       |
| `backend/src/routes/artistRouteName.ts`    | Shared artist route-name helper; not a router                                                         |
| `backend/src/routes/artists.ts`            | `/api/artists`                                                                                        |
| `backend/src/routes/audiobooks.ts`         | `/api/audiobooks`                                                                                     |
| `backend/src/routes/audius.ts`             | `/api/audius` (opt-in, authenticated independent catalog; see `docs/AUDIUS.md`) |
| `backend/src/routes/auth.ts`               | `/api/auth` (compatibility re-export of `auth/index.ts`)                                              |
| `backend/src/routes/browse.ts`             | `/api/browse`                                                                                         |
| `backend/src/routes/browseYtMusicErrors.ts` | Shared YouTube Music browse error mapping; not a router                                              |
| `backend/src/routes/clientDiagnostics.ts`  | `/api/client-diagnostics` (authenticated, privacy-bounded mobile errors; process-local pre-parser limiter, sender owns shared dedupe and rate limits) |
| `backend/src/routes/deviceLink.ts`         | `/api/device-link`                                                                                    |
| `backend/src/routes/discover/index.ts`     | `/api/discover`                                                                                       |
| `backend/src/routes/downloads.ts`          | `/api/downloads`                                                                                      |
| `backend/src/routes/enrichment.ts`         | `/api/enrichment`                                                                                     |
| `backend/src/routes/enrichmentMusicBrainzArtistSearch.ts` | MusicBrainz artist-autocomplete handler mounted by `enrichment.ts`; not a router                 |
| `backend/src/routes/enrichmentOnlineAnalysis.ts` | `/api/enrichment/online-analysis`; admin-only aggregate, 30-second process cache, no scheduling |
| `backend/src/routes/federation.ts`         | `/api/federation/v1`                                                                                  |
| `backend/src/routes/federationAdmin.ts`    | `/api/federation/admin` (peer lifecycle, consumer linking, and sync enqueue)                          |
| `backend/src/routes/homepage.ts`           | `/api/homepage`                                                                                       |
| `backend/src/routes/internalCanonicalIdentity.ts` | `/api/internal/canonical-identity` (shared-secret authenticated, rate-limited analyzer promotion handoff) |
| `backend/src/routes/library.ts`            | `/api/library`                                                                                        |
| `backend/src/routes/libraryHealthDashboard.ts` | `/api/library-health` (admin-gated read-only dashboard analytics)                                 |
| `backend/src/routes/listeningState.ts`     | `/api/listening-state`                                                                                |
| `backend/src/routes/listenTogether.ts`     | `/api/listen-together`                                                                                |
| `backend/src/routes/lyrics.ts`             | `/api/lyrics`                                                                                         |
| `backend/src/routes/metadata.ts`           | `/api/metadata`                                                                                       |
| `backend/src/routes/mixes.ts`              | `/api/mixes`                                                                                          |
| `backend/src/routes/notifications.ts`      | `/api/notifications`                                                                                  |
| `backend/src/routes/offline.ts`            | `/api/offline`                                                                                        |
| `backend/src/routes/onboarding.ts`         | `/api/onboarding`                                                                                     |
| `backend/src/routes/openapiSupplement.ts`  | (doc-only: @openapi coverage for index.ts health/readiness and /api/docs.json endpoints; not mounted) |
| `backend/src/routes/personalized.ts`       | `/api/personalized`                                                                                   |
| `backend/src/routes/playerRelated.ts`      | `/api/player/related` (account-scoped hybrid recommendations with provider fallback)                 |
| `backend/src/routes/playbackState.ts`      | `/api/playback-state`                                                                                 |
| `backend/src/routes/playlistImport.ts`     | `/api/import`                                                                                         |
| `backend/src/routes/playlists.ts`          | `/api/playlists`                                                                                      |
| `backend/src/routes/plays.ts`              | `/api/plays`                                                                                          |
| `backend/src/routes/podcasts.ts`           | `/api/podcasts`                                                                                       |
| `backend/src/routes/recommendations.ts`    | `/api/recommendations`                                                                                |
| `backend/src/routes/releases.ts`           | `/api/releases`                                                                                       |
| `backend/src/routes/requests.ts`           | `/api/requests` (feature-gated album request queue and administrator review)                          |
| `backend/src/routes/audiobookRouteResponses.ts` | Audiobook response serializers; not a router                                                          |
| `backend/src/routes/routeParamName.ts`     | Shared route-parameter name helper; not a router                                                      |
| `backend/src/routes/search.ts`             | `/api/search`                                                                                         |
| `backend/src/routes/scrobbling.ts`         | `/api/scrobbling` (per-user Last.fm and ListenBrainz connection lifecycle)                            |
| `backend/src/routes/settings.ts`           | `/api/settings`                                                                                       |
| `backend/src/routes/shareLinks.ts`         | `/api/share-links`                                                                                    |
| `backend/src/routes/social.ts`             | `/api/social`                                                                                         |
| `backend/src/routes/soulseek.ts`           | `/api/soulseek`                                                                                       |
| `backend/src/routes/streaming.ts`          | `/api/streaming`                                                                                      |
| `backend/src/routes/streamProxyRequestAbort.ts` | Browser-cancellation helper for provider stream acquisition; not a router                        |
| `backend/src/routes/subsonic.ts`           | `/rest` (compatibility re-export of `subsonic/index.ts`)                                              |
| `backend/src/routes/system.ts`             | `/api/system`                                                                                         |
| `backend/src/routes/systemSettings.ts`     | `/api/system-settings`                                                                                |
| `backend/src/routes/systemSettingsFederationSchema.ts` | Federation settings schema helper; not a router                                        |
| `backend/src/routes/tasteProfile.ts`       | `/api/taste-profile` (account-scoped taste onboarding and later profile editing)                         |
| `backend/src/routes/tidalStreaming.ts`     | `/api/tidal-streaming`                                                                                |
| `backend/src/routes/trackMappings.ts`      | `/api/track-mappings`                                                                                 |
| `backend/src/routes/trackAudio.ts`         | `/api/track-audio` (audio reviews, saved play gate, analysis, local snapshot previews, drafts and publication) |
| `backend/src/routes/trackAudioArchive.ts`  | `/api/track-audio/:source/:trackId/history` (administrator-only history and explicit restore, mounted under `trackAudio.ts`) |
| `backend/src/routes/trackAudioFile.ts`     | Shared authenticated audio file response with byte range support                                       |
| `backend/src/routes/vibe.ts`               | `/api/vibe`                                                                                           |
| `backend/src/routes/vibeJourneyRequest.ts` | Shared request-validation helper; not a router                                                        |
| `backend/src/routes/webhooks.ts`           | `/api/webhooks`                                                                                       |
| `backend/src/routes/youtube.ts`            | `/api/youtube`                                                                                        |
| `backend/src/routes/youtubeMusic.ts`       | `/api/ytmusic`                                                                                        |
| `backend/src/routes/youtubeMusicStreamProxyErrors.ts` | Typed YouTube Music stream-proxy error responses; not a router                         |
| `backend/src/routes/youtubeMusicUnavailableRecovery.ts` | Unavailable-track recovery sub-router under `/api/ytmusic`                              |

### File Import Drafts

`/api/import/drafts` stores owner-only text or Spotify JSON exports on the existing
`ImportJob` journal. Uploads are bounded to 512 KiB of decoded UTF-8, 1,000 entries
and 100 playlist groups; excessive input is rejected without truncation. Text
accepts `Artist - Title`, tab-separated artist/title, or an exact `yt:`/`library:`
reference followed by artist and title. Spotify exports keep playlists, saved
tracks, albums, artists and banned-track intent as separate categories.

Create and edit have no collection effects. Preview performs read-only matching
and returns per-entry confidence and unresolved reasons. Confirmation requires
the current draft revision, preview revision, server mapping digest and an
explicit category selection; client-supplied matching IDs are rejected. Editing
retires previous matching authority. The confirmed snapshot is immutable, and
duplicate worker deliveries return the same committed effect IDs.

Playlist occurrences, repeated recordings and unresolved positions retain their
original order. Album/artist saves preserve exact provider identities. Likes and
dislikes are independent opt-ins; an unresolved Spotify recording does not become
a fuzzy negative. Existing opposite manual preferences are retained as conflicts.
Result counters describe processed selected occurrences; the immutable snapshot
retains every source position even when a preference or saved identity is a set.
Imports do not submit listening events, start downloads or promote canonical
identity. Collection effects, completion and the existing import notification
commit together. Private mix-cache invalidation runs after commit and is retried
from the journal; mix responses also readmit current owner negatives before serving
cached composition. URL, M3U and Yandex imports retain their existing paths.

`GET /api/import/jobs` excludes file drafts in its database predicate before the
history limit, preserving legacy clients' strict job-status contract. Draft-aware
clients opt in with `includeDrafts=1` and use the separate draft DTO. The optional
`/api/system/features` capability `importDrafts: { version: 1 }` admits the file
entry; absent or unknown versions keep it hidden. A rollback must retain this
read-compatible history behavior while file drafts exist; replacing the API with
an unpatched older image does not provide that guarantee.

### Library Submodules

`backend/src/routes/library.ts` is a compatibility re-export of
`backend/src/routes/library/index.ts`. The mounted `/api/library` router is
composed from these order-dependent domain and helper modules:

| Module                                                     | Responsibility                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------- |
| `backend/src/routes/library/albums.ts`                     | Album browse, preference, and deletion routes                 |
| `backend/src/routes/library/artistCounts.ts`               | Artist-count status and backfill routes                       |
| `backend/src/routes/library/artistPageMatching.ts`         | Artist-page matching helper; not a router                     |
| `backend/src/routes/library/artistTracks.ts`               | Paginated full artist-track browse route                      |
| `backend/src/routes/library/artists.ts`                    | Artist list, detail, and deletion routes                      |
| `backend/src/routes/library/coverArt.ts`                   | Library cover-art delivery routes                             |
| `backend/src/routes/library/federationStreamPeer.ts`       | Federated stream-peer resolution helper                       |
| `backend/src/routes/library/imageBackfill.ts`              | Image-backfill administration routes                          |
| `backend/src/routes/library/libraryNativeTrackStream.ts`   | Native-track stream handler                                   |
| `backend/src/routes/library/libraryPeerStream.ts`          | Peer-track stream handler                                     |
| `backend/src/routes/library/maintenance.ts`                | Scan and library-maintenance routes                           |
| `backend/src/routes/library/metadataBackfill.ts`           | Metadata-backfill administration routes                       |
| `backend/src/routes/library/radio.ts`                      | Library radio generation routes                               |
| `backend/src/routes/library/radioPlaylists.ts`             | Persisted generated-radio playlist mutation routes            |
| `backend/src/routes/library/remoteTracks.ts`               | Remote-track preference routes                                |
| `backend/src/routes/library/savedMusicEntities.ts`         | Account-scoped saved album and artist collection routes       |
| `backend/src/routes/library/trackAudioInfo.ts`             | Track audio-information helper                                |
| `backend/src/routes/library/tracks.ts`                     | Track browse, detail, preference, stream, and deletion routes |

Sub-router mount order is part of the route contract. Register specific,
guarded, and stream routers before overlapping parameterized routers, and add
new mounts at the deliberate position in `library/index.ts`.

### Discover Submodules

`backend/src/routes/discover/index.ts` registers one modern
`/api/discover` route stack. The deprecated `DISCOVERY_MODE=legacy` value is
accepted by configuration but uses these same handlers.

| Module                                                        | Responsibility                                  |
| ------------------------------------------------------------- | ----------------------------------------------- |
| `backend/src/routes/discover/albumActions.ts`                 | Modern like and unlike handlers                 |
| `backend/src/routes/discover/batchStatus.ts`                  | Modern batch-status handler                     |
| `backend/src/routes/discover/clear.ts`                        | Modern playlist-clear handler                   |
| `backend/src/routes/discover/configuration.ts`                | Discovery configuration handlers                |
| `backend/src/routes/discover/current.ts`                      | Modern current-playlist handler                  |
| `backend/src/routes/discover/exclusions.ts`                   | Discovery exclusion handlers                    |
| `backend/src/routes/discover/generation.ts`                   | Modern generation handlers                      |
| `backend/src/routes/discover/maintenance.ts`                  | Modern maintenance handlers                     |
| `backend/src/routes/discover/popularArtists.ts`               | Popular-artist handler                           |
| `backend/src/routes/discover/shared.ts`                       | Shared discovery request helpers                 |

### Auth Submodules

`backend/src/routes/auth.ts` is a compatibility re-export of
`backend/src/routes/auth/index.ts`. The mounted `/api/auth` router preserves a
single top-level route stack composed from these concern modules:

| Module                                                   | Responsibility                                                    |
| -------------------------------------------------------- | ----------------------------------------------------------------- |
| `backend/src/routes/auth/oidc.ts`                        | Public auth config and OIDC login, callback, linking, and exchange |
| `backend/src/routes/auth/localCredentials.ts`            | Local login, logout, token refresh, and current-user routes         |
| `backend/src/routes/auth/accountSecurity.ts`             | Password, email, 2FA, and Subsonic credential routes               |
| `backend/src/routes/auth/appPasswords.ts`                | App-password listing, creation, and revocation                     |
| `backend/src/routes/auth/linkedIdentities.ts`            | External-identity listing and unlinking                            |
| `backend/src/routes/auth/adminUserInvites.ts`            | User administration, invite administration, and registration      |
| `backend/src/routes/auth/testApplications.ts`            | Public testing applications and administrator approval            |
| `backend/src/routes/auth/shared.ts`                      | Shared auth schemas and credential-verification helpers            |

### Subsonic Submodules

`backend/src/routes/subsonic.ts` is a compatibility re-export of
`backend/src/routes/subsonic/index.ts`. The mounted `/rest` router preserves a
single middleware and endpoint stack composed from these domain modules:

| Module                                                   | Responsibility                                                        |
| -------------------------------------------------------- | --------------------------------------------------------------------- |
| `backend/src/routes/subsonic/system.ts`                  | Protocol capability, license, token-info, and library-scan endpoints  |
| `backend/src/routes/subsonic/browsing.ts`                | Music folders, directories, artists, albums, songs, and genres        |
| `backend/src/routes/subsonic/discovery.ts`               | Similar-song and top-song discovery                                   |
| `backend/src/routes/subsonic/albumSongLists.ts`          | Album/song lists, random songs, genre songs, and starred collections  |
| `backend/src/routes/subsonic/genreSongPaging.ts`         | Parameter-bound, day-stable SQL paging for genre-song membership      |
| `backend/src/routes/subsonic/searching.ts`               | Legacy and current search endpoints                                   |
| `backend/src/routes/subsonic/playlists.ts`               | Playlist reads and mutations                                          |
| `backend/src/routes/subsonic/mediaRetrieval.ts`          | Audio, cover art, lyrics, and avatar retrieval                        |
| `backend/src/routes/subsonic/mediaAnnotation.ts`         | Ratings, scrobbles, stars, and unstars                                |
| `backend/src/routes/subsonic/scrobbleMapping.ts`         | Maps Subsonic scrobble params onto the scrobble forwarder             |
| `backend/src/routes/subsonic/bookmarksQueue.ts`          | Bookmarks and play-queue state                                        |
| `backend/src/routes/subsonic/usersMisc.ts`               | User profile and now-playing endpoints                                |
| `backend/src/routes/subsonic/shared.ts`                  | Shared predicates, parsers, ID mapping, and response-formatting input |
| `backend/src/routes/subsonic/songEnrichment.ts`          | Shared song-enrichment helper                                         |

## Feature-Gated Prefixes

Some prefixes are mounted only when their coarse feature flag (see
`config.features` in `backend/src/config.ts`) is enabled; otherwise the prefix
stays rate limited (`apiLimiter`) and returns
`404 {"error":"feature disabled","code":"FEATURE_DISABLED"}`:

- `AUDIO_ANALYSIS_ENABLED`: `/api/analysis`, `/api/vibe`
- `DISCOVERY_ENABLED`: `/api/discover`, `/api/recommendations`
- `AUTO_PLAYLISTS_ENABLED`: `/api/mixes`
- `FEDERATION_ENABLED`: `/api/federation/v1`, `/api/federation/admin`, consumer sync/health jobs, and federated playback/cover branches
- `FEATURE_REQUESTS`: `/api/requests` (Helm value: `config.features.requests`)
- `FEATURE_AUDIUS` / `AUDIUS_PREVIEW_USER_ID`: `/api/audius` (default off). The authenticated account must be eligible by the same rule used by `/api/system/features`. The separate search shelf and personal playback use a limited set of approved media nodes. See `docs/AUDIUS.md` for proxy and browser verification requirements.

### Local censorship review

`CENSORSHIP_DETECTION_ENABLED` defaults to `false`. The disabled prefix returns
404 with `FEATURE_DISABLED`. When enabled, the surface is admin-rate-limited,
requires authentication and the administrator role, and marks responses
`Cache-Control: private, no-store`. Writes and both preview methods require an
interactive administrator session and reject API key transport.

| Method and path (under `/api/admin/censorship`) | Contract |
| --- | --- |
| `POST /scans` | `202 {scanId,state}`. Use `{scope:"ids",trackIds,mode}` (1–100 distinct exact IDs) or `{scope:"library",mode}`. `mode` is `if_changed` or `force`. Only one library scan can be active. |
| `GET /scans/{scanId}` / `DELETE /scans/{scanId}` | Read scan state, scope, counts and discovery progress; or request idempotent cancellation (`202`). Work shared with another active scan is not cancelled. |
| `GET /tracks` | Filter by `q`, `jobState`, `decision`, `reviewState`, `kind`, `minPriority` or `minProbability`. `sort` accepts `priority_desc` (default), `probability_desc`, `updated_desc`. `limit` is 1–100 (default 30). Reuse `nextCursor` with the same filters and sort. |
| `GET /tracks/{trackId}` | Returns the exact local target, latest run, result, stale state, review revision, verdict, events and references. Use `?runId=…` for a run belonging to that track. Before a result exists, `resultRun` is null and events and references are empty. |
| `POST /tracks/{trackId}/reviews` | `201 {reviewId,reviewRevision}`. Include `runId`, `scope`, `label` and `expectedReviewRevision`; `eventId` is required for `EVENT` and forbidden for `TRACK`. Optional `note` is at most 500 characters. A conflicting review revision returns `STALE_REVIEW`. |
| `POST /tracks/{trackId}/compare` | `202 {runId}`. Send the current `baseRunId` and either `{kind:"library",trackId}` or `{kind:"draft",versionId}`. The draft must be the current MP3 draft UUID for that exact library track. Paths and URLs are not accepted. |
| `POST /runs/{runId}/events/{eventId}/preview` | Body `{side:"target" \| "reference"}`. `202 {state:"queued",retryAfterSeconds}` or `200 {state:"ready"}`. |
| `GET /runs/{runId}/events/{eventId}/preview` | `?side=target` or `?side=reference`; returns `200 audio/mpeg` for a ready clip (up to 30 seconds), `404 PREVIEW_NOT_READY` if absent, or `409 STALE_INPUT` for stale media. Reference playback requires a stored interval on the reference timeline. No `Play` is created. |

Scan creation, review and comparison require a UUID `Idempotency-Key`. Keys are
scoped to the administrator; scan creation and comparison share a namespace,
and reviews use a separate one. Reusing a key for different input in the same
namespace returns `409 IDEMPOTENCY_CONFLICT`. Event times are integer milliseconds on the source's own
timeline (`[startMs, endMs)`). `priority` is an ordering score from 0 to 100;
`pCensored` and `calibrationId` are null without a validated calibration.
`INSUFFICIENT` describes limited evidence, not a clean recording.

This API does not replace the listener reports, saved-play gate or batch results
in `/api/track-audio`, and cannot publish a draft. See the [editor boundary](../../../docs/INTEGRATIONS.md#censorship-review-editor).

## Conventions

Manual discovery generation (`POST /api/discover/generate`) uses the local Bull
queue. Admission requires an available consumer and a globally unpaused queue;
the read-only readiness probe has a two-second deadline. Unavailable admission
returns a static 503 before modifying jobs. This is separate from the stable
online week returned by `GET /api/discover/current` when local tracks are absent.
Job-status responses belong only to the authenticated job owner; inaccessible
jobs return the same 404 as missing jobs. Failed removal of a stale manual job
does not announce a successful new generation.

- **One module per mounted prefix.** Each file here owns a single `/api/*` (or `/rest`) prefix listed above; add a new prefix as a new `camelCase` module and register it in `backend/src/index.ts` and in the table above.
- **Routes orchestrate; services decide.** Keep parsing, validation, authorization decisions, and data access in `backend/src/services/` (and background processors in `backend/src/workers/`); route handlers coordinate and stay within the repository function-size gate.
- **Data access.** Use Prisma. Raw SQL is limited to the pgvector / full-text-search / row-locking exceptions defined in [`AGENTS.md`](../../../AGENTS.md) and must use parameterized tagged templates.
- **`/rest` OpenAPI exemption.** `subsonic/index.ts` composes the Subsonic-compatible `/rest` surface, which is contract-documented in [`docs/OPENSUBSONIC_COMPATIBILITY.md`](../../../docs/OPENSUBSONIC_COMPATIBILITY.md) rather than per-endpoint `@openapi` annotations (see `AGENTS.md`). Update that document when `/rest` behavior changes.
- **Tests assert behavior.** Prefer runtime tests in `backend/src/routes/__tests__/`; do not add source-scraping `*Contract` tests that `readFileSync` a module and assert on its text (deprecated pattern — see `AGENTS.md`).

## Update Rule

- When adding, removing, or changing endpoints in this directory, update this README if the entrypoint or test-navigation guidance changes and keep impacted route tests current in the same change set.
