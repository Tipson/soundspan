# Changelog

## Wave generation

- Keep ready recommendations when a YouTube radio seed stalls and share identical concurrent YouTube mapping writes across recommendation requests.

## Playback startup

- Save missing YouTube track metadata before serving personal daily mixes so playback recovery can identify the recording even on cache hits.
- Match featured guests across YouTube titles, separate Yandex artist credits and combined VK credits without substituting a solo recording or a different guest.
- Resolve equivalent Yandex and VK duplicates by stable track ID and accept two-digit catalog track labels without widening duration or version checks. Provider diagnostics distinguish empty, rejected and ambiguous results.
- Race approved replacements with catalog discovery and YouTube startup. On retryable upstream failures, allow verified recovery and catalog playback to finish independently; keep the winning representation for range requests.
- Limit Sefon playback discovery to four seconds and two concurrent attempts. Separate speculative YouTube challenge backoff from listener playback while preserving provider-wide minimum request spacing.
- Match Russian Cyrillic and Latin-transliterated recording titles and artist names for Yandex, VK and Sefon fallback without relaxing duration or version checks.
- Restore Yandex playback for base64url download metadata and HTTPS redirects to its streaming CDN; try the next full MP3 when the CDN sends an unsupported media type.
- Keep YouTube Music fallback playable when the matched catalog returns a complete HTTP 200 response to an open-ended range starting at byte zero.
## Playback diagnostics

- Report opt-in Android terminal playback and Wave failures with bounded status, source, network, retry and version context; group repeated incidents in Telegram.

- Include available YouTube Music recording details, primary HTTP or network failure, alternate lookup outcome, timing and a short session fingerprint in terminal server diagnostics. Telegram documents carry a plain-text summary derived from the same filtered fields.

## Next-track preparation

- Skip a failed speculative successor once on natural advance in web and mobile queues. Manual selection and repeat-one remain independent of warmup failures.
- Correlate server probes and client failures in a bounded local journal. Opted-in mobile diagnostics include the same closed failure fields without media URLs or exception text.
## Playback reports

- Report broken or censored recordings, wrong versions and other issues from the web player. Administrators can review the shared queue, open the exact recording in the audio editor, resolve, dismiss or reopen reports.
## Audio review

- Report censored or shortened web streams from the track menu. Administrators review versions, see confirmed play counts and open the Sefon/manual upload editor without automatic publication.
## Music source diagnostics

- Show administrators the last observed HTTP result, latency, timestamp and error counts for twelve music services without sending probe requests.
## Personal Wave continuity

- Web and PWA request the next personal Wave batch with two tracks left, preserving the queued next song and its audio preload. A slow earlier request cannot block a final attempt at the actual end.
## Imported playlist refresh

- Let an owner opt a completed Spotify, Yandex, YouTube Music or Deezer URL import into a periodic append-only refresh of its source playlist. Resync is off by default; `PUT /api/import/jobs/:jobId/resync` enables it and `POST /api/import/jobs/:jobId/resync/run` queues an immediate run only for an opted-in owned job.
- Record a source-position baseline on the first successful run without changing the playlist, then append only positions not observed before in that job. Never remove, reorder or re-add a known position, so manual edits, removals and track replacements survive; skip a new position whose resolved track is already in the playlist.
- Bound one refresh to 2,000 source positions and 100 appended positions, remember up to 5,000 positions per job, retry transient provider failures after an hour, and disable resync for permanent failures such as a missing playlist or oversized source. A 15-minute worker lease and the existing playlist mutation lock prevent duplicate work.
- Gate automatic scheduling behind the default-off `importResyncEnabled` system setting and `importResyncIntervalHours` (1–168, default 24). An hourly scheduler sweep enqueues only due jobs, and `GET /api/admin/import-resync` reports the switch, interval, eligible and due job counts, last success and recent bounded failure codes without source URLs.
## YouTube Music spool maintenance

- Add opt-in idle expiry and bounded LRU trimming, with a read-only preview and the streamer's existing reader protections.

## External-service recovery and proxy trust

- Pin the patched proxy-addr dependency and require an explicit trusted proxy depth for forwarded client identity. Missing or invalid configuration trusts only the socket, preserving rate-limit identity against forged forwarded headers.
- Share MusicBrainz transport-reset cooldown across API and worker callers. Honor both forms of Retry-After within a bounded cooldown without extending caller admission waits.
- Document the configured-proxy media route independently of direct HTTP/3 catalog access, keeping URL extraction and IP-bound audio on one verified egress.

## Mobile source recovery

- Enable Deno/EJS for bounded PO-token recovery and recognize the explicitly supported bgutil 2.0.2 plugin while preserving primary-client options and recovery limits.
- Accept Android playback attempt identifiers for automatic VK/Yandex recovery when YouTube fails before audio starts. Keep the selected representation pinned across retries and seeking.
- Classify YouTube TLS and webpage failures as temporary transport errors instead of age restrictions, allowing automatic source recovery while preserving genuine age-verification failures.

## Speculative playback preload

- Let native warmup mark an exact preload request with provider and track identity so the API coalesces duplicate speculative probes per owner, source and recording and answers with an immutable readiness lease descriptor; the probe stream is destroyed and never shared.
- Run speculative probes on a concurrency budget separate from foreground resolution so cold playback is not queued behind warmup.
- Accept only a bounded 64 KiB warmup range in Android and close the response without draining it when the server answers with a non-206 status.
- Cancel the previous continuous preload lease when the web player reloads a network identity, reuse the current valid lease for the same blob recording, and drop a settled-failed lease so the next reconcile restarts cold.
- Emit a best-effort, allowlist-only diagnostic event for terminal server fallback exhaustion only; cancellation and recovery never emit, and best-effort delivery stays off the playback path. Retries and duplicates are possible.
- Keep diagnostic alerts disabled by default: the Telegram sender activates only on explicit operator opt-in with a token and chat id of validated shape, otherwise every attempt fails closed to "disabled".

## Radio queue identity

- Keep personal Wave controls separate from song and artist stations. Retune the upcoming remote queue from account preferences after repeated negative feedback, preserving the current selection and pause state.
- Apply explicit dislikes ahead of historical listening and collection boosts when choosing recommendation seeds. Share negative audio evidence with the baseline Wave ranker while retaining exact recording exclusions and existing experiment allocation.

- Preserve the selected song or artist on each radio queue occurrence and in playback snapshots. Starting another collection clears the prior station intent; replacing only the upcoming radio tail preserves the current playback position and pause state.

## Mobile client error diagnostics

- Collect mobile error diagnostics only after an explicit per-owner opt-in; the Android settings screen carries a ready toggle that defaults to off and states that only error codes and time are sent.
- Buffer events offline in an owner-scoped store bounded by 20 queued events, a 24-hour event window and a 16 KiB byte quota, dropping expired rows and rejecting excess events. Re-validate every stored payload before send.
- Submit through authenticated POST /api/client-diagnostics/mobile-error under an 8 KiB JSON body limit with allowlisted fields only, UTC timestamps within 30 days past and 10 minutes future, and per-principal dedupe on a UUID event id.
- Send asynchronously with bounded exponential backoff honoring Retry-After, keep retryable events durable across restarts, drop permanently rejected events, and never carry exception text, stack traces, URLs or tokens.
- Keep the pipeline disabled by default: the server acknowledges submissions with 202 while disabled, and delivery is verified with simulated transport checks rather than real external delivery.

## Unreleased

- Import complete Deezer, YouTube and YouTube Music playlists beyond the first provider page, and fail with an explicit error instead of creating a truncated playlist when the source omits tracks or exceeds the 10,000-track import limit.
- Keep saved and cross-device resumed playback queues measured: stored track and album loudness values survive the playback-state round trip so volume leveling still applies after restoring a queue, while queues of unmeasured tracks stay unchanged.
- Rank matching catalog recordings, try Sefon for exact playable audio and reuse the winning source response for the first matching playback request.

- Race YouTube Music, Yandex and VK for new playback sessions and re-resolve the same YouTube recording when web playback loses its stream.

- Allow audio-verified provider recordings as a preferred source and as a fresh stream when web playback recovers from a network interruption.

- Recover unavailable YouTube Music streams by searching enabled music catalogs when verified recovery finds no playable source. Use published audio or verified catalog alternatives during YouTube Music 503 errors and log why alternate playback could not start.
- Recognize additional catalog artist credits when YouTube Music supplies only the lead artist for fallback playback.

- Preserve Sefon search titles and artist names when inline markup contains quoted angle brackets.
- Load more tracks automatically near the end of an Android playlist and offer retry when a page fails.
- Let Android administrators open audio replacement from playlist rows.
- Automatically find Sefon recordings by track title and artist in the web and Android editors. Stage the selected recording for preview and separate publication. Keep the web editor tied to the selected track as the queue advances.
- Group web administration into playback, library, access, and diagnostics with a direct route to search for tracks to edit.
- Pin `filelock` 4.3.3 in the Vibe provider and AIO runtime dependency locks.
- Allow private Audius preview for one Soundspan account and play its tracks through a dedicated outbound proxy when configured.
- Keep lyrics for distinct songs with non-Latin titles separate. Check the title, artist and known duration before using lyrics from LRCLIB.
- Follow the active line in Android lyrics, pause following while listeners browse, and let them return to the current line or tap a line to seek.
- Treat a complete YouTube Music discovery response as successful when the optional Last.fm catalog requires Pro. Keep partial-search warnings for provider outages and timeouts.
- Match guest artists credited in track titles to MusicBrainz recording credits during background enrichment. Require complete results and compatible known durations, and preserve non-Latin title distinctions.
- Keep YouTube Music playback on the same queue item when a published or verified version can replace a missing stream. Rank recently unavailable recordings below other catalog results.
- Preserve the YouTube Music retry delay for temporary streaming errors so Android can avoid immediate retries during the provider cooldown.
- Import a selected YouTube search result directly into a private full-version draft for preview and explicit publication.
- Find possible original recordings on YouTube in the web full-version editor, with duration matching, whitespace-tolerant version labels, and available upload dates.
- Use a YouTube Music album's official audio track when the album listing points to a music video and the recording matches the same release slot.
- Accept Audius content nodes' temporary redirects to the supported signed CDN across CID-derived storage shards for opt-in web playback.
- Open interactive year-in-review slides from Home, Profile, or listening history on the web and Android. Switch years, explore top tracks, artists and sources, and see how many plays have measured listening time.
- Open the full-version audio dialog above the web player so upload and close remain accessible.
- Wrap long track and artist names in the mobile web player and keep playback controls reachable on short screens. Open the full player from its artwork or track details and honor reduced-motion preferences when switching between players.
- Keep the current track while scrolling vertically in the mobile web player. Escape and Back return keyboard focus to the mini-player, where Space activates the focused control.

- Show Profile, Listening, Offline, and Security on the mobile web Settings overview. Keep unsaved drafts when switching sections and fit the automatic volume-leveling label on narrow screens.
- Show Profile, Listening, Offline, and Security on the mobile web Settings overview. Keep unsaved drafts when switching sections, restore heading focus on browser Back and Forward, and fit the automatic volume-leveling label on narrow screens.
- Keep the current track version when a new audio draft is missing from storage. In the web dialog, stage or clear a newly selected file before publishing an older draft. Offer replacement only on exact catalog results and preload the Android administrator role.
- Provide a writable alternate-audio volume for the API in hardened single-host deployments with a read-only music library.
- Try the standard recording when a full version disappears during playback startup.

- Let administrators replace audio for an existing track from Android. Choose a local MP3, save it as a draft, and explicitly publish or withdraw the full version.

- Explain known download delays and failures on Android and let listeners retry eligible visible downloads together. Preserve network rules and server retry delays.
- Skip repeated checks for alternate audio on Android when the server lacks the endpoint. Cancel a pending native start when playback is paused and expose timing stages in debug logs.
- Explain source restrictions (HTTP 451) in Android playback and downloads. Start the next track when listeners explicitly skip a playback failure, while preserving a manual pause on ordinary skips.
- Explain that the selected audio recording is unavailable when Android playback receives HTTP 404.

- Let administrators upload, preview, publish, and withdraw an MP3 alternative for a catalog track. Prefer the published audio in web and Android playback, with a standard-version option in the Android player.

- Label the upcoming-track preview in the mobile player. Remove the filled storage panel from Downloads and fix an error when scrolling back to it.

- Add Android launcher shortcuts to start My Wave, resume the saved queue, and open Downloads.
- Continue a recent music queue from another device in the same account at the saved track position on web and Android.

- Start an exact-recording fallback lookup after six seconds of a pending initial YouTube load, retaining the original request when no usable alternative exists and cancelling only the losing startup path.
- Route public YouTube Music radio, search and catalog requests through the opt-in verified HTTP/3 transport, retaining bounded responses and the existing private-account transport.

- Refresh the analyzer and DCLAP dependency locks for fixed certifi, OAuthLib, pyasn1, filelock, MessagePack and setuptools releases while preserving the remaining package versions and the pinned inference stack.

- Preserve positional query parameters and byte URLs when the opt-in HTTP/3 session adapts the Requests interface, retaining signed media queries and normal non-CDN request handling.

- Support opt-in HTTP/3 for GoogleVideo media and YouTube metadata with bounded reads, cancellation, TLS verification and client-scoped DoH. Keep the transport disabled by default and provide an isolated Soundspan egress profile.

- Keep the current-track dislike skip active across feedback-driven player rerenders while retaining track, queue replacement and unmount guards.

- Simplify personal mix cards and shelves by removing composition diagnostics and empty direction notices while keeping playback, refresh and useful failure actions.

- Continue a cleared personal Wave beyond its previous recording, retaining server order and bounded fresh continuation at the end of a page. Preserve explicit playlist, pause and account intent.

- Bound public search cache entries by their UTF-8 byte size, preserving live results when cached metadata is oversized or malformed.

- Provide authenticated, non-cached Android update metadata from an optional read-only operator release tree, requiring a bound verification receipt and immutable same-origin APK paths. Keep upload and publication outside the application.

- Gate keyed Play creation by an explicit bounded account cohort. Keep accepted receipt recovery available in replay-only mode, recheck admission after metadata preparation, and preserve legacy playback while activation defaults off.
- Honor server-directed search wait times even when an error body is interrupted. Retire stale personal search responses after preference, saved-music and import changes while preserving available results and independent provider caches.
- Preview finite smart shuffle from your playlist actions: keep every original occurrence in order, add admitted discoveries between tracks, and turn off future discoveries without interrupting playback or editing the saved playlist.
- Retain exact-query discovery matches when a provider returns an empty partial response. Keep the retry notice and stale cache policy; allow a complete empty response to clear obsolete matches.
- Retry only unavailable search sources while preserving healthy catalog results. Surface complete private-library failures alongside partial favorite failures, and share overlapping personal-search retries through the existing query request instead of cancelling and starting another read.
- Import bounded text lists and Spotify JSON exports through a private draft preview. Choose playlists, liked tracks, saved albums/artists and exact negatives independently; retain duplicate and unresolved positions, recover the same server job and keep legacy clients compatible. Hide the entry on unsupported servers.
- Fail closed when a legacy AIO database cannot be baselined, and clear stale schema readiness before migration startup.
- Show owner-liked YouTube albums separately in artist discographies without claiming local ownership. Match duplicate release groups by canonical identity while preserving distinct editions and exact playback links.
- Resolve streaming album acquisition through confident MusicBrainz matches while preserving original playback identities. Reject ambiguous editions and incompatible musical versions, and avoid repeated acquisition when a visible library copy exists.
- Save exact VK and Yandex recordings to playlists in Web and Android without promoting private metadata into the shared catalog. Preserve item order, duplicate handling and snapshots when a namespace reference is removed; keep retired and unsupported providers fenced. Isolate modal clicks from the underlying track row.
- Search saved albums and artists independently of provider availability in Web and Android. Preserve exact catalog links, separate raw pages and useful results during partial failures; retry failed refreshes without appending stale collection entries.
- Retain complete ordered artist catalog snapshots with full release dates and secondary types, independently of shared or owned Album rows. Preserve exact artist identity, route-specific filters and owned-album visibility; serialize concurrent snapshot replacements and keep empty or failed provider results out of fresh persistent cache.
- Find persisted YouTube, VK and Yandex favorites in owner-scoped Web and Android search without contacting their providers. Preserve exact playback identities, raw-page continuation and library results during partial failures; refresh private search after preference changes without refetching provider catalogs.
- Reconcile adaptive Wave continuations with confirmed early-skip engagement, including delayed Play creation. Coalesce acknowledgements into one bounded follow-up refresh while preserving current playback and rejecting feedback from retired owners or stations; local journal persistence and playback failures do not trigger a retune.
- Share an authoritative finite time-of-day mix across Web and Android, with exact ordered membership and honest check/scarcity metadata. Refresh daily and daypart views without replacing playback; distinguish a completed check from a new composition, and detect UTC-day changes independently of local-hour changes on Android.
- Explain individual recommendation generations in an interactive administrator-only reader: bounded score components, observed source coverage, rejection counters and final positions. Keep diagnostics opt-in, private and independent of ranking decisions; replay frozen synthetic pools through the actual baseline, shadow and active engines without production services.
- Show original daily and weekly composition dates and explain short or unavailable mixes. Keep snapshot counts separate from current feedback-filtered availability, preserve timestamps on cache reads, and leave playing queues unchanged when cards refresh.
- Offer an explicitly enabled personal Wave sequence with exact owned continuation tails, stable server order and matching exposure positions. Preserve legacy shelves; reset invalidated continuation without replacing current playback or history, and discard late pages after queue edits.
- Permit server-owned Wave ordering before the served exposure write, retaining admitted occurrences and legacy ordering outside the opted-in finalizer. Keep counterfactual rankings separate from the final served positions.
- Recheck automatic browser queue transitions, radio continuations, repeat and speculative preloads against current server feedback. Wait for pending preference writes, retire stale decisions after owner or queue changes, and preserve current playback, history and manual entries when recommendation admission is unavailable.
- Provide bounded, owner-scoped readmission of automatic queue references using current recording feedback and provider artist suppression. Return transient unavailable decisions without creating preferences; reject client metadata authority and stop waits on cancellation or deadline.
- Honor Play issued after an explicit Pause before the native pause callback arrives. Keep recovery reloads paused after an explicit user pause, preserving the current position and automatic retry budget.
- Bind browser Play delivery to the authenticated player and confirmed engine starts. Preserve one listening session when past queue rows are removed or the upcoming queue changes; distinguish explicit duplicate starts and repeat, finalize before runtime retirement, and suspend delivery during history deletion. New collaborative sessions retain legacy delivery while remote solo journal creation remains capability-gated.
- Deliver browser Play attempts through a bounded, owner-fenced coordinator and preserve absolute final engagement before creation acknowledgements. Recover admission after idle or network changes, retain live checkpoints through failed history clears, and keep known engagement delivery available during creation rollback. Player activation remains gated.
- Read owner-bound Play permissions through dedicated authenticated requests and retain same-key mutation retries. Recheck login ownership before every retry; compare shared credentials and login publication before applying refresh responses so stale refreshes cannot replace or clear a newer session.
- Capture journal response timing before body processing and retain server retry metadata through malformed error bodies. Keep fresh reads independent of UI caching, parse cache directives outside quoted values, and validate exact Play acknowledgements and raw protocol fields.
- Persist remote Play attempts and absolute engagement in an owner-fenced browser journal. Reserve requests atomically across tabs, retain final progress through delayed acknowledgements, bound recovery and honor durable retry holdoffs. Prepare fresh identity bindings with one bounded login-fence recovery; HTTP delivery and player activation remain gated.
- Validate frozen remote Play payloads, canonical retry keys and fresh owner-bound capability receipts. Retain a private logical-login fence across reload and token refresh, rotate it before credential replacement, and reject stale or unavailable metadata without disrupting ordinary authentication. Browser journal delivery remains gated.
- Keep API deadlines and upstream cancellation active until response bodies are consumed. Close unread refresh responses while preserving bounded read/auth retries, one-shot network behavior for mutations and existing session fences.
- Deliver accepted Play scrobbles through durable destination-bound intents and bounded maintenance. Freeze authorization generations, retain safe retry holdoffs, cancel revoked work and preserve ambiguous external outcomes without automatic resubmission.
- Apply cross-provider dislikes only through verified recording identities, preserving exact provider exclusions and keeping metadata-only matches eligible. Batch bounded identity evidence reads for recommendations and cached mixes; retain known VK/Yandex namespace identities for soft ranking without treating them as verified exclusion evidence. Rebuild daily compositions after transient evidence outages while keeping healthy daily caches stable.
- Retry interrupted Android Chromium network playback in the background with the existing bounded retry budget and retained position. Preserve Play intent during recovery and explicit pause/stop/replacement authority. Hand exhausted Android network retries to normal terminal source recovery; retain browser-owned recovery on other platforms.
- Apply exact-recording dislikes to future web recommendations, including delayed refill, repeat and speculative preload. Preserve current playback, history and manual additions; retain bounded owner-scoped exclusions across restoration and keep Undo from rebuilding removed queue entries. Accept only matching versioned queue-policy acknowledgements, with legacy-server compatibility; other recordings by the artist remain eligible until a separate server suppression policy applies. Retain queue-owned feedback scope across manual insertions and retire it on reset without changing manual track metadata.
- Return additive exact-recording queue-policy acknowledgements from preference writes for local, YouTube, VK and Yandex tracks, using the persisted result even when a delayed older mutation is suppressed. Commit local like/dislike rows and their acknowledgement atomically; retain bounded retries for confirmed PostgreSQL adapter serialization aborts.
- Provide a disabled-by-default, owner-scoped Play create/replay protocol with immutable request receipts, atomic exposure attribution, monotonic progress and history-clear epochs. Keep legacy keyless playback compatible; retain additive schema and receipt expiry floors while client delivery remains gated.
- Keep ordinary YouTube extraction free of JavaScript solvers. Offer an opt-in, single-slot recovery that preserves extraction priority, cancellation and worker leases; retain a started transfer beyond its acquisition window and refuse recovery for terminal delivery failures.
- Correlate Play and engagement requests across native dispatch, the streaming proxy and API stages. Distinguish cancellation, an uncertain write, a confirmed commit and late completion; keep incident evidence visible at the default production log level without recording user or track identifiers in metrics.
- Open background queues from Admin with short, dashboard-only browser access. Require current administrator rights and live shared-state grants, revoke scoped access on identified logout or account switch, and preserve ordinary web and native authentication.
- Use patched Node 24.22.3, Next 16.4.6, sharp 0.35.5, Brotli 1.2.1 and certifi runtimes. Keep AIO application dependencies tied to this checkout's lockfiles instead of replacing them with an older release tree.
- Normalize artist names and album paths in linear time on long whitespace inputs, preserving matching results and recommendation identity keys.
- Space retries of aborted remote-preference transactions with short bounded exponential jitter, preserving the three-attempt limit and latest-intent ordering during rapid concurrent feedback.
- Apply the shared Unicode and whitespace artist identity rules to daily mixes, so equivalent provider credits cannot split repeated dislikes or bypass artist suppression.
- Bound music-source connection reads by each caller's acquisition deadline and cancellation. Coalesce only the pending read, retain credential-revocation fencing, and keep stream lifetime independent of the connection-check timer.
- Keep the partial-search retry action within narrow screens when text is enlarged, allowing its label to wrap without reducing the touch target.
- Disclose partial online-search results, keep working matches visible, and allow an explicit retry without treating an incomplete catalogue as fresh. Preserve listening and negative taste signals when optional liked-track audio analysis fails. Refresh incomplete daily mixes after provider recovery while retaining admitted native rotation, freshness lanes and exact recording identities.
- Cancel queued transient reloads and delayed pause recovery when a track finishes. Retire late provider-recovery responses before they can replace a completed source, pause playback, or advance the queue again. Preserve replay, repeat and current-owner recovery.

- Refresh the upcoming Wave queue after three mixed early skips and confirmed dislikes. Keep provider failures neutral, preserve pause and queue ownership, rank new songs by negative artist feedback, and use mapped explicit dislikes as bounded negative audio anchors.
- Rotate oversubscribed personal mix directions and eligible VK/Yandex seed artists by UTC day while keeping one familiar anchor. Give recent listening room alongside saved tastes, and prefer meaningful plays over older likes without changing the six-mix or long-track limits.

- Keep track action menus visible outside clipped and virtualized lists, including single-track favorites and playlists. Anchor menus within the viewport, allow long menus to scroll, and dismiss them when their list scrolls or the viewport changes.

- Import public Yandex Music playlists from legacy owner links and UUID share links. Read complete track lists anonymously in bounded batches, preserve source order and recording versions, and use the existing background import with progress, cancellation and safe failure messages.

- Rotate personal daily mix radio seeds and available song membership per account and UTC day. Spread available artists without shortening sparse mixes, retain dislike and recent-listening filters, and separate daily and time-of-day browser caches across UTC-day boundaries.

- Preserve bounded last-engine-command context in offline playback diagnostics to help distinguish an application pause request from an uncommanded native pause, without changing pause or resume behavior.

- Reject manual local Discover Weekly generation when no consumer is available or the queue is paused, with a bounded readiness check and no new waiting job. Keep online weekly discoveries independent, limit job status to its owner, and avoid reporting a new run after stale-job removal fails.

- Use patched urllib3, OAuthLib and Werkzeug releases in the pinned Python runtimes while retaining the TensorFlow 2.15 compatibility set.

- Discard delayed playback snapshots when a newer selection, session, local save or shared-listening membership has taken authority. Recheck after media hydration so an obsolete response cannot replace or clear the current queue.
- Keep explicitly named remix, live and remaster versions distinct during automatic source resolution even when their ISRCs match. Preserve ordinary punctuation matching and continue to an eligible backup instead of opening a different version.

- Build personal Home, Wave and listening-time recommendations from confirmed account-owned VK and Yandex listening and likes alongside YouTube. Share the three-seed request budget, admit current feedback and repeat exclusions before quotas, and preserve exact source identities through ordered recommendation attribution.
- Include exact native recordings in daily style mixes and account-scoped Discover Weekly. Retain long distinct compositions, current dislikes, compatible weekly snapshots and atomic ordered exposure records.
- Keep native personal recommendations attached to personal Wave continuation and finite Discover queues. Show their actual sources, preserve download identities and avoid reclassifying direct recordings as local or YouTube tracks.
- Fill explicit Wave mood reserves from saved native recordings only when current confirmed canonical mappings have completed measured audio features. Apply owner feedback and eligibility before the shared reserve capacity.

- Start and continue radio from exact VK and Yandex recordings through the authenticated original-station API. Apply active owner dislikes and confirmed whole-credit artist suppression before selection, preserve station and selected queue occurrence during restore, and retain native playback and exposure identities without substituting library or YouTube tracks when the source fails.

- Add exact-recording VK and Yandex neighbour requests with up to 100 candidates. Share search concurrency and provider backoff, reject rounded or coerced recording IDs, fence obsolete credential generations before caching or delivery, and distinguish an unavailable source from an exhausted pool.

- Preserve exact VK and Yandex candidates through both recommendation rankers, radio responses and generation attribution. Read only confirmed stored canonical mappings; keep misses neutral, strip upstream identity and analysis claims, and reject conflicting native source tuples before exploration can reinsert them.

- Attach exact VK and Yandex canonical identity automatically after a confirmed playable lookup. Reuse the optional metadata transaction and its existing 500 ms allowance, skip superseded observations, and preserve playback when the optional shared write fails.

- Read exact, server-confirmed VK and Yandex listening history for automatic repeat protection without requiring session attribution or audio analysis. Preserve the last-day attempt cooldown and the personal empty-pool older-listening fallback, filter known canonical repeats before radio selector quotas and final generation membership, and stop subsequent history pages after request cancellation. Keep native recording identity separate from unverified artist/title cross-source matches.

- Use real session-tagged VK and Yandex listens in the fast taste profile through confirmed current canonical mappings and active audio vectors. Keep failed, unconfirmed and malformed signals neutral, preserve legacy session reserves, and apply the shared recent-signal quota after validation without reading private display snapshots.

- Read server-confirmed VK and Yandex saved taste and exact canonical feedback without borrowing private playback metadata. Keep malformed direct seeds neutral, preserve legacy provider reserves and the global vector quota, and exclude exact disliked recordings without requiring audio analysis.

- Keep exact VK and Yandex likes and dislikes private to each listener, preserve newer choices during concurrent requests, and replay confirmed recordings from the liked playlist. Show the existing player feedback controls for supported direct recordings while retaining playlist and download restrictions. Ignore late feedback playback callbacks after the player controls unmount or the queue changes, preserving a newly selected podcast, audiobook, or same-song replacement queue.

- Prepare exact canonical mappings from stored server-confirmed VK and Yandex recordings. Preserve legacy linkage uniqueness, shared audio features and private listening history; keep direct identities separate from unverified cross-source version matches and legacy staleness-check quotas.

- Preserve bounded server-confirmed metadata for exact playable VK and Yandex recordings. Keep it separate from private listening snapshots, fence outdated credential generations and observations, and retain playback when the optional metadata write fails.

- Bound original-station radio to one thirteen-second server request budget. Stop following owner phases on timeout or browser cancellation, retain shared provider pools for other callers, and check generation/exposure transactions before completion. Preserve the current queue and return a static timeout response when a connected request exceeds its budget.

- Record private listening history and engagement for direct VK and Yandex recordings. Keep shared identities free of client-supplied display metadata, preserve exact recordings for history replay, and retain playlist-write restrictions.

- Restore direct VK and Yandex queue recordings from their validated public metadata, retaining the selected occurrence and paused position. Keep credentials and signed URLs out of snapshots, reject conflicting identities, and avoid clearing incomplete provider snapshots through a library lookup. Reject held startup snapshots after newer local selections or group membership changes, including before local storage finishes writing.
- Refresh settled public radio pools for subsequent original-station requests, so recently heard or queued songs cannot repeatedly exhaust the same cached recommendations. Share in-flight provider requests, retain exact artist seeds and partial successes, and apply each listener's exclusions independently before generation.
- Reconcile a newer radio station on the same selected song without adopting server source, position, shuffle or pause state. Reject divergent queues and superseded local commands, accounts and group sessions; retain the loaded codec and bitrate during station-only updates.
- Keep automatic and manual radio continuation attached to the original song or artist, including mixed local and YouTube queues. Retain ordered response membership and playback position; reject superseded station, account, pause, seek and group-session responses. Keep artist-radio continuation available without enabling Wave mode.
- Continue track and artist radio through a bounded original-station API. Apply queue exclusions, actual listening, current dislikes and viewed recordings before seed-selection quotas; retain ordered generation membership and report partial provider failures without substituting unrelated music.
- Apply an already suppressed artist to both online and local copies in automatic radio continuation. Keep the existing dislike threshold and expiry, and preserve explicitly selected collection playback and the legacy radio endpoint.

- Prepare unmeasured personal discovery songs through the existing bounded background analyzer when an explicit Wave mood excludes them. Check existing coverage before artist and fair admission quotas so completed recordings cannot starve pending discoveries. Keep unverified songs out of the queue and recommendation exposures, honor existing hard exclusions, and retain the scheduler's budget, account fairness and duplicate-work guards.

- Apply current queue exclusions, recently viewed served recordings and canonical dislikes before saved mood reserve quotas, so excluded songs cannot crowd out available fresh candidates. Use the engine's request timestamp across the reserve and final filtering; preserve the existing cooldown, account isolation and older-listening fallback rules.

- Apply the catalog's actual-listening cooldown, exact dislikes, artist suppression and existing mood eligibility to saved mood reserves before their quotas. Exclude recently heard metadata-matched alternate uploads, and permit older familiar fallback only when the catalog and fitting fresh reserve are empty; failed starts remain neutral.

- Attribute daily style mixes to their exact account-owned compositions throughout card impressions, playback queues and listening progress. Persist each final mix atomically with its ordered exposure records, reuse attribution on cache hits, and keep mixes playable if recording fails.
- Preserve finite personal-mix queues during local or server playback restoration instead of inferring Wave mode from their recommendation attribution.

- Fill online Discover Weekly with up to 40 new songs when no local discovery playlist exists. Save one account-scoped composition until the following UTC Monday, retain generation attribution, recheck current dislikes, and keep explicit clears empty for the rest of the week. Preserve resolved online tracks in playback and hide local download controls for online weeks.
- Continue the bounded daily-mix candidate search until it has enough songs not heard in the last seven days, instead of stopping at 40 candidates that include recent repeats.

- Apply the existing two-song artist-dislike suppression to daily mixes, including selected/familiar artist directions, genre anchors, returned songs and cached requests. Preserve long distinct queues and allow artists again when the active suppression expires.

- Preserve the confirmed playback position when a listener pauses source replacement and explicitly resumes, including repeated pause/resume, intervening seeks, rejected starts, invalid replacement durations, and a bounded metadata wait. Keep queue and recording identity unchanged.
- Retain a closed source-recovery outcome and bounded resume position through offline diagnostic delivery and API sanitization, without storing arbitrary strings or source URLs.

- Add isolated, mandatory browser checks for authentication, taste saving and retry, Wave tuning, distinct long mix queues, real audio controls, and downloaded-file playback without a network. Reject skipped or retried successes and preserve browser failure evidence in CI.

- Add a read-only playback diagnostic report that deduplicates delivered events, separates recovered, failed and unresolved audio loads, and emits private aggregate source/platform/hourly counts with explicit input-quality limits.

- Add an operator timer that checks public radio and consecutive audio ranges without recording listening history. Persist repeated-failure incidents and deliver deduplicated outage/recovery notifications to administrators.

- Prefer songs not heard in the last seven days in automatic Wave and Made For You queues, including alternate YouTube uploads with the same artist and title. Keep the last 24 hours blocked and use older familiar songs only if no fresh alternatives remain; Home's Listen Again shelf still offers intentional replays.
- Keep Made For You discovery and time-of-day queues diverse by limiting repeated artists; after two different disliked songs by one artist, exclude that artist from automatic catalog recommendations for 30 days. A dislike also removes that artist's upcoming songs from the active recommendation queue without changing an explicitly selected album queue.
- Favor songs the listener has not played in the last seven days in personal style mixes; use older recent plays to fill a mix only when necessary.
- Let listeners swipe through every available mix on mobile and scroll the Home page vertically from the artwork area; keep the five-card desktop preview with its expand control.
- Offer up to six distinct, playable daily style mixes from selected genres, selected artists, and familiar artists when listening supports them, while retaining the 20-track minimum and filtering disliked or repeated songs.

## Daily mixes by personal style

- Build up to three long mixes from the listener's selected genres or artists, or from familiar artists when no tastes were selected. Use catalog artists as style anchors and familiar songs alongside related discoveries. Refresh the artist anchors across days and exclude disliked or repeated tracks.
- Show one balanced mix when there is not enough music for separate directions; keep the local-time mix and Discover Weekly independent.

## Listening-time personal mix

- Let the morning, daytime, evening, and night mix follow the listener's actual habits at those local times. Refresh its separate recommendation cache at period boundaries and use neutral titles instead of prescribing an energetic morning or quiet evening.
- Include positive listening signals from Home and Wave when ranking the time-of-day mix, while keeping the three daily mixes and Wave seed independent.

## Longer personal mixes

- Request up to 25 recommendations per mix shelf and build independent queues of up to 40 songs for each daily and time-of-day mix, without changing the Home Wave seed.
- Reuse a fitting song across different mixes when needed, while keeping each queue free of duplicate recordings. Make the balanced, discovery-led, and familiar emphasis clear in their descriptions.

## Personal mixes by day and listening time

- Put playable Discover Weekly first on Home, followed by three distinct daily mixes built from the listener's balanced, discovery, and familiar recommendations.
- Add a local-time morning, daytime, evening, or night mix ranked for the matching listening context; keep its queue separate from the daily mixes and hide it when no contextual discovery tracks are available.

## Compact player ratings

- Keep both like and dislike visible in the mobile mini player, including narrow screens, while preserving the full-size tap targets and play control.

## Wave discovery balance

- Give discoveries more room in the default For You queue: place one saved track after four discoveries and a recently played track after fifteen selections. Keep Familiar focused on known music and retain a saved-track fallback when discovery is unavailable.

## Focused mobile player actions

- Keep like, track radio, dislike, and playback controls visible in the mobile player. Place the radio button between the two ratings; keep playlist and Wave actions in the track menu without restarting the current song when starting Wave.

## Music controls on iPhone

- Offer previous and next track actions to the system player for music, while keeping short skips for podcasts and audiobooks. The playback position slider remains available for seeking within a song.

## Mobile player navigation and actions

- Keep the player actions menu above the artwork and provide a visible close control on iPhone and other mobile screens.

## Automatic source selection in search results

- Remove the manual source and recording-version selector from search results. Playback uses the automatically preferred version; shared listening selects an available YouTube version when the preferred service source is unavailable there.

## Taste setup carousel and selection action

- Keep full-size genre labels in a stable scrollable strip with previous/next controls and touch scrolling. Move the desktop save action under the title and animate its fill as artists are selected; retain the mobile bottom action and unrestricted selection count.

## Responsive genre shortcuts

- Fill the taste setup genre row according to available width, keep the active genre visible, and expose remaining categories in the subtly accented genre palette.

## Fullscreen taste setup

- Give artist selection the entire viewport, remove explanatory copy and the empty sidebar, and replace the native genre dropdown with shortcuts and a grouped genre palette. Keep pagination, selection, keyboard dismissal and mobile save controls.

## Artist catalog browsing

- Browse genre-tagged Last.fm artists with automatic pagination, duplicate removal and retry without losing selection. The curated shelf is a labelled fallback during catalog outages.
- Share cached catalog pages across listeners and coalesce concurrent requests; keep artist selection counts unrestricted.

## Taste browsing

- Replace the horizontally scrolling genre strip with a labelled grouped selector outside the artist scroll area; keep search and save controls visible without overlapping portraits.
- Offer at least twelve curated artists per genre and an explicit all-artists view, with catalog-wide artist search.
- Remove minimum and maximum taste selection counts across the UI, API and persisted-profile validation. Preserve the complete selection, including an explicitly cleared profile; keep initial recommendation seed work bounded independently of selection size.

## Source recovery and taste settings

- Load exact-matched taste portraits through a lightweight cached image lookup, independently of Wikidata biographies and full artist discovery.

- Preserve cancelled playback attempts when an alternate source resolves late; keep recording-version checks and session-bound audio representations.
- Save taste selections during catalog outages and retry unresolved queries on later profile reads, with a durable three-attempt limit and protection against overwriting newer edits or skips.
- Wait for the scheduler's Redis clients before registering named Bull processors, avoiding transient MaxListeners warnings without increasing listener limits.
- Present taste settings as one artist-selection screen with circular portraits, genre filters, canonical artist search and a persistent save action. Preserve existing preferences and show incomplete catalog resolution in settings.

## Worker startup cleanup

- Complete retired embedding-queue cleanup when its Redis stream is already absent. Preserve retries for permission, wrong-type and connection failures instead of marking an unsuccessful cleanup complete.

## Collection playback and artist radio

- Use a circular icon-only Play/Pause control across music collection pages, with accessible labels and consistent loading feedback. Pause and resume the active collection without restarting it or controlling an unrelated queue.
- Build artist radio from matching external-catalog recordings when the artist has no local audio. Preserve provider identity, bounded requests, honest empty/error states, and current playback intent, including shared-listening confirmation.
- Exclude catalog-only track metadata from local artist-radio pools and preserve album visibility filters so artists without audio files reach external recommendations.

## Personal listening and collection controls

- Start an ordered collection queue from the clicked song, including subsequent playlist pages, while keeping downloaded playback device-only. Keep shuffle and collection management accessible without redundant play-all and pause panels.
- Resolve radio from a remote recording through its provider instead of requiring a matching local-library artist; reject empty stations without replacing the listener's queue.
- Keep selected genres visible during taste search, include artist filters in keyboard navigation, and expose recoverable profile loading and saving states.
- Remove the generic New and Notable homepage shelf and its catalog requests, preserving Wave, personal recommendations, mixes and offline downloads.

## CI and dependency security

- Update Next.js, sharp, anyio, multer and js-yaml dependencies to address reported security advisories; preserve blocking security checks.
- Give OIDC component tests a real browser origin on Node 24.20 and align formatting with each package's formatter.
- Keep image-request DNS guards active through connection establishment, even after the shared compatibility cache expires or evicts an entry. Bound concurrent guarded hosts and release guards on both successful and failed requests.

## Wave mood consistency

- Offer three listening moods: On your wave, Calm and Energetic. Restore legacy Focus as Calm and Workout as Energetic; retired collection moods return to the neutral choice without hidden filters.
- Apply measured perceptual-intensity eligibility to every Wave candidate lane before baseline or hybrid ranking. Unknown analysis and incompatible discovery/familiar insertions cannot fill explicit moods; explain when matching music is unavailable. Neutral playback, direction controls and the hybrid rollout remain unchanged.

## Android offline playback

- Keep supported downloaded recordings on one bounded native audio timeline across prepared track transitions. Preserve per-track seek, manual pause, queue completion and repeat, with native fallback for unsupported formats.
- Rebind early device preloads to the loaded transport and invalidate continuous transitions immediately when entering a shared listening session. A full-app Pixel test covered 32 minutes offline with a locked screen and eight automatic transitions.

- Preserve unexpected-pause recovery after synchronizing an already playing source. A no-op play command does not leave a stale user-action marker that suppresses the next background interruption.

## Production playback pacing

- Reduce the retained YouTube extraction pause from 10–15 seconds to 1–2 seconds on the deployed service, preserving bounded concurrency and provider cooldown. See the Wave desktop startup release note for measured scope and rollback.

## Unreleased server music connections

- Search shared VK and Yandex catalogs alongside existing music results, retain selectable recording versions, prefer confirmed explicit matches, and keep partial catalog outages visible. Bound catalog concurrency, cache size and provider retry pressure.
- Preserve exact service recording identities through playback, renewable device-download URLs and native next-track preloading. Downloaded playback remains device-only when started from Downloads. Service catalog playlist and preference persistence remains outside this release.
- Let listeners report a wrong recording, missing sound or interruption from the player. Queue reports offline with bounded, account-isolated diagnostics and acknowledge delivery only after private administrator notifications are persisted. Administrator notifications show allowlisted playback evidence.

- Reserve resolution time for each available server music source so a stalled VK or Yandex lookup or audio probe cannot consume the entire fallback deadline. Preserve the full budget for a single selected source, listener cancellation, and the acquired recording's stable representation.

- Retain a usable offline document when a network change interrupts its new JavaScript or stylesheet downloads. Prepare bootstrap dependencies before publishing fresh navigation HTML, and bound stalled document and asset bodies instead of leaving PWA startup on an endless loading screen.

- Include the executing frontend build identity in playback incidents, retaining it across offline storage and delayed upload so older PWA failures can be distinguished from the deployed release.

- Recover an unexpected background native-audio pause even when audio is already buffered, retaining the recording, queue and position. Fence deferred recovery against explicit pause, seek, new playback commands, changed loads, follower sessions and stopped retries before React commits those commands.

- Index ready device downloads when their snapshot changes, preserving owner, recording provenance and quality selection. Playback progress updates reuse this index instead of repeatedly parsing the entire downloaded collection.

- Show the total song count and duration of ready device downloads without double-counting quality copies. Keep unknown durations explicit and leave unrelated library tabs unselected in the downloaded collection.

- Keep playback started from device downloads restricted to local files across queue restoration and shuffle. Do not substitute a network stream or request online continuation when the downloaded queue ends or a device copy is unavailable.

- Retain bounded playback incident records on the device across browser restarts and connection loss. Isolate accounts and concurrent tabs, migrate the former session outbox, and retry delivery in finite bursts when connectivity returns.
- Include read-only native player, buffer, network and visibility snapshots without source URLs or recording identifiers. Diagnostic observers do not change playback controls or poll progress.
- Acknowledge queued incidents only after writing and syncing a private, rotating journal on the persistent API log volume. Return retryable responses for storage failures and quota limits instead of silently discarding events.
- Keep downloaded music directly reachable from mobile and desktop navigation in an account-scoped local panel. Opening downloads preserves the active player and does not wait for a server route; Back and Escape close the panel without leaving the page.
- Preserve explicit UI and lock-screen pauses when the app returns from background, including pauses during deferred recovery. A later explicit resume restores recovery eligibility; native interruptions retain their existing recovery path.
- Finish online queues without retrying their completed recording when automatic recommendations are delayed or return no continuation. Natural queue exhaustion clears playback intent; manual Next at a Wave boundary waits for one deduplicated continuation and advances once when it arrives, including after a page restart, while genuine mid-track interruptions retain recovery.
- Keep Yandex/VK recording availability failures scoped to the requested track instead of disabling the shared service connection. Explicit account authorization failures, provider challenges and rate limits retain their bounded cooldown; preview and incompatible recordings remain rejected.
- Cancel cold YouTube acquisition when a web or Subsonic peer-fallback listener disconnects. Release late audio responses before writing headers, stop the fallback ladder quietly, and preserve the distinction between cancellation and upstream failure.
- Show bounded, process-local source usage and cooldown diagnostics in administration, including selections, audio requests, failures, cancellations and active streams. Keep listener IDs, track IDs, URLs and credentials out of these aggregates; Range requests and retries do not count as listening history.

- Transfer a prepared device-audio lease directly into the native player at natural track transitions, retaining the primary audio element and avoiding a second storage read. Recover stalled buffered audio and downloaded-file errors locally with bounded retries; preserve the file, position and queue instead of attempting a provider replacement.
- Open the last validated local account while connectivity is checked in the background, retain it on transport timeouts, and revoke it on explicit authorization rejection or account replacement. Open the library's downloaded collection through local history without a server route request; end offline queues without waiting for network recommendations and pause the player when the queue is exhausted.

- Avoid immediately retrying background audio analysis when YouTube explicitly refuses a restricted recording. Preserve failed-analysis state, cleanup and the scheduler cooldown; temporary upstream failures retain their bounded retries.

- Record bounded playback incident diagnostics at production log levels, including position, buffer, browser visibility, network status and recovery progress. Retain safe incident events in an account-scoped tab outbox during connection loss, reject cross-account delivery and deduplicate retries without storing source URLs, credentials or raw error messages.

- Recover a confirmed unexpected playback stop or empty-buffer native pause through the existing bounded retry path, preserving the current recording and confirmed position. Read buffer ranges from the engine-owned audio element; manual pauses, changed selections and unmeasurable buffers do not trigger this recovery.

- Keep YouTube JavaScript challenge evaluation on yt-dlp's upstream solver. Remove cross-request preprocessing reuse that produced CDN-rejected URLs after the first successful track, including during PO-token recovery.

- Recover a refused YouTube CDN continuation with one fresh source resolution. Verify the complete delivered prefix and representation length before appending any replacement bytes; cancellation, changed content and repeat refusal stop recovery.
- Preserve the native player's automatic retry budget across brief `playing` events, preventing repeated broken streams from replenishing their own retries. Public song metadata does not depend on personal YouTube OAuth, and upstream authorization failures do not invalidate Soundspan login.
- Keep discovery searches within their deadlines by canceling queued Last.fm work and active HTTP requests, and returning search fields without per-match metadata enrichment. Failed quick searches remain incomplete and are not cached as successful empty results.
- Coordinate MusicBrainz dispatch across API and worker processes through Redis, including fallback HTTP searches. Apply shared provider cooldown and short failure caching; serialize overlapping recommendation impression batches by generation.

- Recheck the live audio position before a buffering watchdog expires. Delayed page callbacks must not stop an already recovered stream; a continuing stall still reaches the normal bounded recovery path.
- Add disabled-by-default Yandex Music and VK Music server connections managed by administrators, with encrypted credentials, connection revocation and same-origin audio leases scoped to each Soundspan listener.
- Recover initial YouTube stream failures through an exact recording match on a configured source. Preserve recording identity and reject previews, incompatible versions and changed audio representations during seeking.
- Add administrator catalog and audio diagnostics. Real service-account acceptance is required before production activation; VK HLS streams are not supported.
- Recover a terminal network failure or buffering timeout after a YouTube track has started through one exact server-source replacement. Load the replacement paused, restore the confirmed position before playback, honor a pending user seek, and preserve queue identity. Pause, selection changes and session changes cancel obsolete recovery; missing matches and repeat failures preserve the queue.
- Keep the pause action available in desktop, compact and full-screen players while a playing track buffers or recovers.
- Keep YouTube preload URLs stable within the authenticated session so failed preloads respect their cooldown and progress updates do not restart requests.
- Accept hexadecimal Yandex download timestamps and keep full audio streams within their own size budget instead of applying the smaller metadata limit.
- Cancel the initial source-acquisition timer once audio is ready while preserving listener cancellation throughout playback.

- Stop queued YouTube extraction and format retries when another request triggers provider cooldown. Repeated provider challenges use bounded exponential backoff; cached audio remains available and fresh successful extraction resets older failures.

- Use the brand purple for the Home Wave button and synchronize its pause/resume action with the shared player without replacing an active queue.

## Unreleased testing access

- Consume two-factor recovery codes atomically so concurrent logins or a replacement code set cannot reuse a one-time code. Report concurrent username/email registration conflicts as correctable input errors and let refreshed application status retire consumed or revoked invitation links in the administrator queue.
- Publish the interactive listening-room landing at `/welcome`, with direct platform login and the existing registration flow.
- Persist testing applications in PostgreSQL; expose a paginated administrator queue with idempotent approval, single-use invitations, and activation status. Public submission never returns invitation secrets.
- Reload the authenticated document after registration and skip a second password prompt when a valid login session already exists.

## Unreleased Discovery fairness and taste calculation

- Advance the Discovery account rotation before provider work, so failing accounts keep their candidate cursor without delaying other listeners. Read bounded keyset pages across all eligible accounts and fence cursor writes with the active Redis lease.
- Reuse taste-centroid results from exact raw vector contents before normalization, preserving numeric results, bounded storage, input changes and independent result copies.
- Check the opening songs as well as whole-queue intensity when comparing listening moods in small personal catalogs.

## Unreleased Discovery preparation and settings

- Prepare bounded batches of upcoming Discovery candidates every fifteen minutes through the existing analysis queue, with lower priority, shared job identities, quota headroom, cancellation and no synthetic listening or exposure history.
- Classify YouTube Radio failures without logging request credentials or upstream bodies. Reject empty and malformed responses before caching, allowing the next request to recover.
- Organize user settings into Profile, Listening, Offline and Security; remove Scrobbling and Integrations from this screen. Keep drafts across sections and show the save action in normal page flow only when values change.
- Align avatar menu icons and labels, support keyboard navigation, and close reliably on the second avatar click or Escape.
- Enable liked-song downloads by default on each device, including the former default-off policy. Retain an explicit pause, paginate the entire liked collection, remove application count/byte caps and automatic quota eviction, and show storage, network and per-track failure states with an explicit retry.
- Route legacy local-file copy reads through the API boundary without server credentials, retaining blob-only validation and cancellation.

## Unreleased recommendation efficiency

- Use short lookup keys for the bounded vector parser cache while verifying complete input text before reuse; collisions are reparsed and result arrays remain independent.
- Reuse exact short artist/album normalization inputs with bounded storage, preserving Unicode normalization, English-locale casing and persisted identity keys.
- Resolve saved taste vectors through bounded Prisma queries for each provider and merge their canonical IDs in PostgreSQL, preserving account scope, deduplication, ordering and the 500-record limit.
- Load the distinct track metadata shared by bounded playback and collection signals once per request through Prisma, reducing seven round trips to five while preserving account scope, parent limits and signal ordering.
- Reuse parsed standard vectors and taste-centroid calculations by their complete numeric input, with bounded process-local storage and independent result copies; changed inputs still take effect immediately.
- Parse standard pgvector arrays through the native numeric parser, avoiding per-coordinate string allocations while preserving finite-number validation and legacy input compatibility.
- Combine vector validation and norm calculation in one pass and normalize shared mood/session vectors once per ranking call, retaining exact scores and centroid arithmetic.
- Normalize diversity vectors once per ranking pass and update similarity only against each newly selected track. Preserve recommendation scores, ordering, cooldowns and artist/album quotas without caching account results.
- Share concurrent optional MusicBrainz identity work for the same canonical recording and cap admitted work across account batches. Defer excess recordings to a later hot-set pass without marking them resolved.
- Give background MusicBrainz metadata enrichment lower queue priority and defer failed lookups through the existing short cache, preserving interactive retries and strict identity matching.

## Unreleased offline startup

- Open the last validated local account immediately when the browser reports offline, without waiting for session or refresh requests. URL-token replacement and logout still revoke the previous account before local playback is exposed.
- Serve cached navigation and bootstrap configuration immediately offline. Bound configuration fetches, including their body, to 1.5 seconds when connectivity is uncertain; retain network-first refresh online and preserve downloaded audio during worker updates.

## Unreleased concurrent cold playback

- Scale bounded cold-track admission with configured resolver capacity, retaining single-flight downloads and separate active-work limits. Queue disk writers within the spool budget instead of rejecting temporary reservation pressure.
- Prioritize each listener's initial 64 KiB CDN range before already buffered tails, retaining contiguous Range/If-Range validation and original audio bytes.
- Restrict playback extraction to YouTube and omit unused subtitle expansion. Resolve unambiguous original HIGH Opus from the pinned anonymous player response; ambiguous formats, language tracks, live streams and URL transforms retain full extraction.
- Isolate anonymous player work in a bounded process pool at higher configured concurrency, initialize it before HTTP readiness and keep shared pacing, cancellation, challenge recovery and quality policy in the parent.
- Keep event-loop reader leases independent of full spool-directory sweeps. Reuse directory-entry metadata during byte accounting and recheck reader pins atomically immediately before eviction.
- Perform full cache accounting once at writer reservation, not again before and after every download. Ready-file lookup filters directory entries before allocating paths, without a stale global size cache or relaxed disk limits.
- Resolve completed spools in supported audio containers by their exact bounded paths before using the compatibility directory scan, so concurrent cached playback does not serialize full scans of a large spool. Exercise up to 200 held listeners with a timeout that covers the configured cold-start ramp and hold interval.

## Unreleased server memory stability

- Keep DCLAP waveform memory reserved through decoding, queue wait and inference; cancel or failed requests release their buffer before admitting another audio decode.
- Quantize audio in bounded chunks with bit-identical samples instead of multiple full-track temporary arrays. Keep the model, 30-minute cap, segmentation and embedding-space identity unchanged.
- Give single-host DCLAP deployments a 4 GiB memory limit with a 6 GiB combined memory/swap ceiling, bounded log rotation and shutdown grace covering admitted inference.

## Unreleased Wave delivery and analysis reuse

- Keep known songs out of Discoveries even when the provider returns a short pool; unheard songs by saved artists remain eligible.
- Preserve the selected Wave mode during queue continuation and adaptive refresh: Discoveries stays in its discovery lane, Familiar stays familiar, and For You uses the initial-page interleaving policy. Empty continuation budgets return no tracks.
- Allow a bounded 30-second FFmpeg startup-version probe on cold storage, preserving unsupported-version and execution-failure checks. Playback timeouts are unchanged.
- Resolve existing provider-to-recording mappings in bounded request-local batches. Preserve candidate order, aliases, stale mapping checks and individual fallback without changing recommendation weights.
- Reuse successful HTTPS Googlevideo redirects across validated progressive byte ranges, avoiding a repeated redirect for every fragment.
- Let background audio analysis reuse a completed HIGH-quality spool when MEDIUM is absent. Keep playback quality selection exact and pin the actual file against eviction; incomplete and lower-quality files remain ineligible.

## Unreleased bounded PO recovery

- Allow one optional, serialized anonymous PO-token attempt after a YouTube bot challenge, preserving quality limits, cancellation, worker capacity and failure cooldown. Ordinary extraction does not fetch tokens automatically.
- Keep a timed-out metadata request from launching recovery after its listener has left. Optional provider packaging is documented; token recovery is not a CAPTCHA guarantee.

## Unreleased saved taste and mood coverage

- Include distinct current likes as separate bounded Hybrid audio-profile anchors, without inventing listening events.
- Let explicit Wave moods rank a bounded analyzed saved-music reserve before provider shelf truncation; keep Discoveries and neutral Home candidate supply unchanged.
- Prevent copied playlist membership from multiplying a song's taste weight.
- Count admitted analysis records rather than denied requests in the daily budget; allow retries after an approved limit increase.

## Unreleased Wave evidence and analysis excerpt

- Analyze the center of long remote recordings instead of only their first 90 seconds; retain bounded decoding, safe duration fallback and versioned results. Feature extraction exceptions cannot silently mark partial analysis completed.
- Align baseline catalog skip evidence with Hybrid: missing measurements and late Next actions are neutral; near-complete listening remains positive and measured early skips still demote taste.
- Focus favors low perceived intensity over the absence of vocals, avoiding the automatic preference for aggressive instrumental music. Other mood and taste weights are unchanged.
- Extend explicit playback diagnostics to Home/Wave generation and viewed impressions without recommendation-history, metrics or analysis-job writes; normal authenticated behavior remains unchanged.

## Unreleased diagnostic playback isolation

- Explicit `X-Soundspan-Diagnostic: playback` requests to play creation and engagement validate authentication and payloads without writing listening history, recommendation playback attribution or scrobbles. Ordinary skips are not reclassified as tests.
- Failed playback attempts do not qualify as Wave, completed or repeated-listening signals for background audio analysis; liked and saved recordings remain eligible independently.

## Unreleased provider recovery and analysis admission

- Keep unheard songs by familiar liked artists competitive in Discoveries; remove the fixed unknown-artist bonus while retaining personal affinity and song exclusions.
- Reload a failed YouTube source on explicit retry, retaining the selected queue entry and cancelling late resume after pause or a different selection.
- Restore the active load identity after retry so a recovered song can advance normally at its end.
- Preserve the current track and queue when YouTube requests verification or a recovery probe fails, instead of cascading through subsequent tracks. Coalesce the source-unavailable notification and ignore failed probes that arrive after another track is selected.
- Give liked and saved-playlist recordings a separate fair admission lane for audio analysis, retaining the existing total capacity, daily budget and concurrency.

## Unreleased Wave mood intensity

- Use the already analysed perceptual arousal in Wave mood ranking instead of saturated RMS energy, retaining energy as the legacy fallback. Give explicit calm, energetic, focus and workout choices a stronger bounded influence in both rollout arms; neutral and favorites modes retain their ranking weights.

## Unreleased Wave language filter

- Remove the language selector until it can provide sufficiently diverse personal discovery. Ignore stored and URL language restrictions while preserving direction/mood; retain bounded background metadata classification.

- Match language metadata across album/single editions using the same artist, versioned title and duration, without an album restriction or additional provider requests.
- Add an account-scoped vocal-language selection independent of Wave direction and mood. Share it across Home, Wave, saved settings and queue continuation; reject late continuation responses after a selection change.
- Classify matched recording lyrics locally and cache only language labels. Keep uncertain, mixed-language and instrumental recordings in Any; do not silently backfill strict selections. Bound optional preparation, coalesce repeated requests and preserve the current queue when a retune has no matches.
- Separate playlist route entrypoints from their testable page content so Next.js route type checking does not reject helper exports.

## Unreleased UI density fixes

- Collapse album, artist, playlist, Liked Songs and YouTube Music collection management into a shared labelled actions sheet. Keep playback and shuffle visible, shorten mobile play labels, and remove the redundant Back action from the YouTube collection toolbar.
- Render the actions sheet outside hero stacking contexts; preserve download/preference progress and close it before opening another action dialog.
- Reserve the mobile player's drag header for swipe-to-close so pulling its handle does not trigger the browser's pull-to-refresh; leave content scrolling unchanged.

All notable changes to soundspan are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Preserve browser seeking during progressive YouTube Music playback by advertising the validated full byte length and returning a proper partial response for an open initial range, without waiting for the complete download.

- Retain validated mood vectors that finish after the short Wave response budget; coalesce concurrent requests and reserve failure cooldown for actual provider failures rather than a slow first response. Revalidate model identity without recomputing unchanged mood vectors every minute.
- Keep Wave personal when selecting a mood: rank personal candidates using available audio features instead of inserting generic mood-search videos. Exclude hour-long/background compilations from automatic Wave selection, without restricting manual playback.
- Apply account-scoped daily repeat protection and artist diversity to both Wave experiment arms; do not refill sparse queues with recent exposures. Include actual playback history, not only recommendation impressions.
- Read up to 2,000 liked and playlist records, distribute equal-strength Wave likes independently of import order, and cap radio seeds at three distinct artists.
- Use the dedicated Wave query and shared queue-selection rules for both Home quick start and the Wave page.

- Recognize provider-matched artist and album rows by canonical playback identity even when their catalogue id differs from the player's track id; do not confuse local files with provider fallback metadata.

- Share a title-adjacent animated playback marker across Downloads and standard album, artist and track rows, with a stationary paused state and reduced-motion support.
- Stamp the service worker with each frontend build so its offline shell refreshes after frontend-only releases without clearing downloaded audio or forcing an active player to reload.

- Shorten the Downloads heading copy and collapse storage explanations behind an optional disclosure. Keep actionable storage errors and permission requests visible.

- Show device downloads on the offline homepage and keep Library tab switches local instead of requesting an unavailable page. Explain the unavailable full collection without redirecting its tabs to Home.
- Replace misleading radio failure copy with a connection hint and a Downloads link. Hide inline track removal crosses in the player queue; retain removal in the track menu.

- Keep the visible page underneath an open player/modal when browser Back skips its same-document history guard; close only the top layer and restore the page's router snapshot.

- Synchronize download rows with the current player selection and playing/paused state. Toggle the current track without resetting its position or replacing the queue.

- Start Downloads playback with a fresh queue of ready local copies instead of continuing an unrelated online Wave queue. Keep search and background-download updates from changing a queue already playing.
- Highlight only the selected Library destination in the mobile drawer, close it when switching Library tabs, and hide installation inside an installed PWA.

- Close the uppermost player, drawer, modal, track menu, or mobile sidebar on Back/Escape without navigating the page underneath. Preserve playback and the router's history state.
- Copy verified legacy public-folder downloads into Android private storage after access is granted, preserving original files and owner-scoped metadata on failure or cancellation. Copied tracks do not request folder permission on subsequent launches.

- Keep remote-analysis admission slots available for ready recordings instead of filling them with in-flight work or failures still in cooldown. Preserve retry limits and the separate identity-enrichment lane.
- Keep missing skip measurements neutral in Wave taste and evaluation; count only effective session taste signals, while retaining measured early-skip feedback. Bootstrap the recommendation evaluation CLI with the same database configuration as the deployed application.

- Trim the frontend runtime image to production dependencies and omit its build cache; remove unused legacy form/media cards and Home carousel modules. Skip exhausted artist buckets when shuffling long queues without changing track order.

- Remove unused Wave-panel presentation switches from the map's now-playing card; retain map playback, progress, navigation and preference controls.

- Compact the mobile Library header and create/import actions, shorten Wave control labels, and redirect uncached offline navigation to the cached homepage instead of displaying its document under an unrelated URL. Preserve exact-route offline documents and audio caches.

- Recover missing search artist artwork from an exact provider match without replacing valid saved pictures; retain saved artwork when a provider identity has no image. Dismiss the expanded player when activating search without changing playback or the queue.

- Redirect the legacy `/playlists` page and TV navigation to Library's playlist tab, preserving old `create=1` bookmarks while removing the duplicate management surface.

- Return ready YouTube Music search results after a 2.5-second Last.fm metadata budget instead of letting an optional metadata timeout hold the whole search for 9 seconds.

- Resolve a local artist to a provider result whose exact name has an explanatory parenthetical suffix, restoring tracks for catalogs such as `2CELLOS (SULIC & HAUSER)` without accepting loose tribute-name matches.

- Match every artist track that lacks a playable source even when album metadata is complete; load provider releases for otherwise empty artist overviews, scope expanded search views to their requested YouTube Music category, and replace failed music artwork with stable fallbacks.

- Preserve newer mobile search input when an older debounced URL update commits, while still resynchronizing the field for external navigation.

- Restore each account's saved Wave direction in the shared audio state before Home or `/vibe` consumes it, keeping both entry points synchronized after reloads and account changes.

- Render the Home Wave loading action on a neutral high-contrast surface instead of leaving muted text over the active pink gradient.

- Keep detail-page action menus above following content instead of clipping them at the artist, album or playlist hero boundary.

- Replace the narrow edge-clipped desktop volume control with a right-aligned horizontal popover, readable percentage and keyboard-visible focus behavior.

- Make Library the primary playlist-management surface with create and import actions, and point desktop/mobile playlist navigation back to it.

- Remove the duplicate desktop Wave playback and up-next panel; the persistent player remains the single playback surface.

- Keep track-specific format fallbacks from disabling accelerated resolution for unrelated listeners.

- Give interactive playback the next paced extraction slot ahead of waiting preloads without increasing the configured request rate; bound and cancel queued waits.

- Initialize expired anonymous playback context from lightweight public music configuration with a short timeout and single-attempt backoff before falling back to the watch page.

- Reuse short-lived anonymous YouTube context for HIGH Opus resolution without refetching the watch page; preserve ordinary extraction for expired/rejected context, other formats and authenticated access.

- Deliver the initial YouTube CDN range in 8 KiB reads so a playable prefix is not held behind the bulk buffer; subsequent ranges retain bulk reads and byte validation.

- Retain lock-screen action handlers across pause/resume and queue updates while dispatching the latest committed controls; release handlers when media is cleared or the player unmounts.

- Avoid an explicit stop/reset before a prepared native background handoff in the installed iOS player. Manual, unprepared, foreground and shared-session switches retain their existing stop behavior; physical-device audibility verification remains pending.

- Preserve still-needed, already admitted YouTube preparation across queue advances instead of cancelling and restarting it; deferred preparation never admits new tracks.

- Record bounded monotonic startup checkpoints for shared YouTube audio jobs to distinguish extraction queue, source resolution, transfer wait and first playable prefix without logging signed URLs.

- Retry an internal audio GET once on a fresh connection when a reused sidecar socket resets before headers; preserve Range, cancellation, admission and the original deadline.

- Prepare one visible Wave startup track through the bounded background queue, preserving an in-flight download on Play and respecting data-saving connections.

- Configure the native player's supported Audio Session API as playback before start, track handoff and lock-screen resume; unsupported sessions do not block playback.

- Avoid an unused HLS manifest request when resolving progressive YouTube Music audio; retain a bounded full-format fallback and leave lossless lookup unchanged.

- Shorten manual YouTube switching after a half-second audible preview, retaining the longer coalescing delay for unresolved loading and rapid clicks before playback settles.

- Restore back/forward scroll positions even when the Next.js router commits navigation before the application's history listener runs.

- Restore the main content's scroll position on browser back/forward in desktop and mobile layouts. Keep ordinary navigation and background updates unchanged, bound pending restoration, and let manual scrolling cancel it.

- Route YouTube audio CDN connections through IPv4 on the Soundspan egress bridge to avoid selective IPv6 CONNECT stalls. Preserve the existing tunnel, TLS verification, source quality and other origins' routing.

- Reuse the CDN connection across contiguous ranges within one progressive audio download. Close the transfer-owned pool on completion, cancellation or failure without sharing session cookies across downloads or changing audio quality.

- Reveal clipped Library tabs within their horizontal strip without moving the main page or disturbing the listener's scroll position during background updates.

- Bound progressive audio connection/CONNECT setup to three seconds and retry one timed-out opening before response headers. Preserve the exact range, validator, cancellation and transfer deadline; do not replay partially delivered response bodies.

- Allow playback or preload joining an in-progress audio-analysis download to use its validated audio prefix, including a prefix discovered before the listener joined. Reuse the same download while keeping analysis responses complete-file-only.

- Load protected feature/UI settings only after authentication, stop polling on logout, and ignore delayed responses from an earlier account or request. Keep public pages free of repeated settings authorization errors without relaxing backend access checks.

- Select background audio-analysis accounts by each listener's last activity, preventing one prolific listener from crowding out other active accounts. Preserve the 100-account pass limit and exclusion of test accounts.

- Reduce the manual YouTube selection gate from idle or paused playback to 300ms, retaining the 1250ms gate for in-flight bursts and existing pause/cancellation behavior.

- Search device downloads and queued copies by track, artist or album without network requests or changing playback. Preserve the query during background updates and provide a clear empty-result recovery.

- Set the YouTube sidecar's service HOME when dropping root privileges, keeping yt-dlp/Deno cache paths writable while preserving proxy/auth environment variables.

- Honor the configured egress proxy for approved YouTube cover-image origins, preventing direct-CDN timeouts. Preserve per-hop URL checks, bounded streaming, deadlines and the transport of other images and audio.

- Isolate operator-created playback test accounts from Hybrid evaluation, participation counts and online-analysis admission. Create test identities without overwriting existing users or sharing their playback history.

- Release provider extraction capacity before downloading direct audio for background analysis, while retaining completed-file delivery, cancellation, and shared transfer limits.

- Route player links for YouTube channel and album identities to provider-aware pages, retaining library routes for local entities. Keep the avatar cache revision in the URL query instead of appending it to the user ID.

- Shorten an unprepared manual YouTube selection after stable playback to a 300ms cancellation window. Preserve the longer gate for loading and rapid selections, immediate ready-preload reuse, and pause/cancellation semantics.

- Preserve the playing or paused track when My Wave refreshes recommendations after rapid skips. Update only upcoming tracks instead of aborting the selected audio, resetting its position, and forcing playback on a late response.

- Fill progressive YouTube audio spools through contiguous bounded CDN ranges instead of a paced whole-file request. Preserve original audio bytes, total-length validation, cancellation and shared admission limits; reject changed or malformed continuation responses.

- Back off failed YouTube Music speculative preloads for one minute instead of retrying on every playback-progress event; foreground selections and changed source URLs remain independently eligible.

- Reuse unchanged queue-warmup generations across playback progress updates and repeated clears. Renew retained plans at a bounded interval while applying changed queues and preload leases immediately, preventing self-inflicted stream rate limits.

- Include the service worker's completed-preload helper in release artifacts and evaluate local worker imports before frontend builds, preventing an omitted asset from disabling PWA and offline support.

- Verify retained device audio before reusing a ready download. Missing files can be downloaded again; inaccessible storage and manually retained copies remain protected from automatic replacement, including concurrent preference changes.

- Serve initial bounded YouTube Music byte ranges from a validated growing audio spool when the full content length is known, instead of waiting for the entire track. Keep exact byte counts and completed-file handling for seek, conditional, multipart and unknown-length requests; let a new reader wait for a retiring writer without inheriting its cancellation or overlapping file writes.

- Retain Audius public track attribution in queue metadata and expose a validated source-page link from the track menu; signed stream URLs are not persisted or shared as attribution.

- Share the bounded remote-analysis hot set across likes, Wave seeds, completed listens, playlists, and repeated tracks so later signals are not crowded out. Likes and seeds lead each selection round, duplicate recordings retain all signal provenance, and analysis budgets remain unchanged.

- Admit current recommendation seeds alongside durable account candidates and filter finished analysis before bounded historical selection. Each signal reserves up to 16 audio-analysis candidates and 4 completed recordings needing durable identity; only embeddings in usable active or migrating spaces count as coverage, and merged aliases stay out of admission.

- Apply hot-set capacity to distinct canonical recordings before selecting an account-scoped provider representative, using stable canonical creation-time ordering so multiple provider mappings cannot hide eligible work. Reject persisted jobs from retired providers before budget reservation, asset creation, or YouTube requests.

- Softly rotate recently viewed recommendation albums with a bounded one-day decay while preserving artist affinity, existing diversity limits, and small-pool backfill. Album identity is snapshotted on served impressions; legacy and unknown albums stay neutral. Listening history outside recommendation impressions is not used for this album signal.

- Add a disabled-by-default authenticated Audius catalog API with full-access metadata validation, source attribution, bounded request concurrency, cancellation and provider throttling. It does not change existing playback or substitute covers and previews for requested recordings; Audius frontend/player integration remains separate.

- Reuse fully received native YouTube Music preloads in an ephemeral, client/session-isolated service-worker buffer without a second transfer. Incomplete, oversized, expired, or uncacheable responses retain interactive streaming; credential changes revoke retained bytes, and memory reservations include in-flight captures.

- Make timestamped lyric lines keyboard-accessible seek controls without also triggering global playback or volume shortcuts, preserve manual wheel or touch browsing immediately after recentering, wrap long lines, and honor reduced-motion preferences.

- Preserve the listener's final Play or Pause choice while an audio source is still loading, without granting Listen Together followers local autoplay or carrying an old load's intent into its replacement.

- Start a manually selected YouTube Music track immediately when its active preload has reported ready, while retaining coalescing for pending, failed, cancelled, and rapid unprepared selections.

- Replace a prepared YouTube Music source when the same queued track is remapped to another video, while retaining one pending device-source acquisition across ordinary progress updates and refreshing its latest queue tail. Pending sources are cancelled when playback pauses, the next item disappears, or that item becomes a retired-provider record.

- Bound YouTube Music sidecar transport before Node's hidden socket queue with isolated interactive, background and control admission. Cancelled or expired waiters now leave before dispatch, stream permits follow native request closure, and rejected streaming error bodies cannot strand capacity.

- Cancel pending artist-preview stream requests when the listener disconnects, including the public fallback, without reporting intentional cancellation as a playback failure. Avoid starting provider work when the browser disconnects during earlier settings or authentication lookups.

- Keep import status, playlist names and action buttons readable in narrow panels and with enlarged text, wrapping actions without clipping and retaining touch-sized keyboard-focusable controls.

- Index canonical exposure history once per recommendation-ranking call instead of scanning it for each candidate, preserving recency, cooldown, exploration and ranking results while reducing CPU work for larger histories.

- Coalesce compatible concurrent YouTube Music metadata probes into one request and retry chain, keeping users and transport policies separate, limiting in-flight bookkeeping, and returning independent result objects without caching failures.

- Match native audio preload CORS and credential modes to playback before starting the request, allowing compatible cached media to be reused; replace a pending preload when its credential mode changes without replacing the main player element.

- Count playback events without treating missing or invalid timing data as zero-latency samples; retain legitimate zero-duration measurements.

- Reject new TIDAL play, preference, playlist, and Listen Together writes with a retired-provider response while preserving historical reads, clearing existing preferences, and restoring saved group state.

- Keep historical TIDAL entries in already-loaded library state manageable without adding them to playback, queues, playlists, Listen Together or device downloads; preserve real local files and active YouTube identities despite legacy provider metadata. Newly fetched liked-track lists continue to omit the retired provider.

- Resolve liked-track, artist and downloaded-track actions through the same playback identity, preserving local files over incidental remote metadata and authoritative YouTube IDs over stale fields. Reuse existing device copies under legacy provider keys only when their retained source route proves the same asset, with owner isolation and quality checks, without rewriting or deleting audio files. Retained TIDAL download jobs end with a clear terminal status; unavailable Play and Retry actions are hidden, and retries cannot create new retired-provider queue entries. Historical records retain management and export controls where applicable.

- Keep playlist Play, Shuffle, Download, and overflow actions separated at narrow widths and enlarged text while preserving keyboard activation and full accessible labels.

- Keep ordinary playlist pages focused on Play and Shuffle at every width, with all secondary actions preserved in one touch-sized overflow panel instead of a crowded desktop toolbar. The panel scrolls within short viewports and returns keyboard focus to its trigger when dismissed with Escape.

- Keep My Liked playback and secondary actions on separate mobile rows with short readable labels, retain full desktop and accessible names, and allow controls to wrap under enlarged text instead of clipping the primary action.

- Distinguish an unavailable import history from an empty history, retain successful progress across failed queued refreshes, and expose failed cancel/retry actions without displaying upstream error details. Admit one action per job even under rapid repeated clicks while keeping distinct jobs independent.

- Keep collection download actions on one line with compact labels while retaining full accessible storage explanations and unchanged download behavior.

- Cancel unused download response streams when HTTP validation, metadata setup or pre-read storage access fails, preventing abandoned transfers from competing with playback and retries.

- Preserve manual browsing in the player's Up Next queue when playback advances or Wave candidates arrive; provide an explicit return-to-current action and touch-sized compact queue controls.

- Expose app installation in the mobile account menu, explain Safari and embedded-browser setup, and recover from cancelled or failed single-use browser prompts without reopening an already completed installation.

- Patch backend transitive dependency vulnerabilities without downgrading Prisma, retain Linux libc package metadata in the lockfile, and keep source line endings consistent across Windows and Linux formatting checks.

- Update vulnerable frontend filesystem and browser-target tooling dependencies while preserving platform-specific optional package metadata.

- Run combined Python quality checks on the analyzer-compatible interpreter without changing the YouTube runtime matrix, and include shared sidecar tests in both local and CI verification. Keep full frontend unit execution before strict native TypeScript coverage checks without transpiler-generated coverage exceptions.

- Reject HTML, XML and JSON error documents masquerading as downloaded audio, including same-size replacements of existing device files; inspect only a bounded prefix and preserve existing files for explicit user recovery.

- Run aggregate formatting checks without POSIX-only shell syntax so Windows executes every package check and retains a failing exit status when any check fails.

- Fix Last.fm metadata requests using a stale key on startup or after waiting in the rate-limit queue. Workers refresh server settings without a restart, provider error responses cannot poison recommendation caches, and logged failures exclude request credentials. Application-level throttling and transient failures reach bounded retry handling without retrying authentication failures or cancellation.

- test(playback): add an external-network-free 20/50/100/120-listener workload that drives the real local YouTube Music search, stream-spool, and tail-warmup HTTP boundaries while reporting admission, singleflight, queue wait, first-byte, fault, and bounded-state evidence separately from browser-audible or provider SLOs.
- fix(playback): prevent an atomic growing-spool rename from ending a successful response with an empty body, and briefly coalesce classified per-track provider failures in a bounded purpose-aware cooldown without caching authentication failures or client aborts.
- fix(reliability): count only new YouTube Music stream starts instead of every byte-range chunk, isolate authenticated listeners' extraction budgets, recover concurrent canonical provider mappings and impression deadlocks, and fail fast with coalescing plus a short cooldown when an external cover source is unavailable.
- fix(playback): reconcile each player's generation-aware YouTube Music warm tail through one globally deduplicated lane with four admitted tracks, current/immediate promotion, body-free readiness states, and cancellation only after the final interested player leaves.
- fix(admin): describe the server-wide Last.fm key accurately instead of claiming that an absent default key is already configured.

- fix(web): keep an open browser or PWA client intact during routine service-worker activation so page navigation cannot tear down current playback, while retaining the one-time legacy offline migration reload. Playlist mosaics and queue rows now replace failed artwork with the shared fallback instead of showing broken-image glyphs, and nested row controls no longer start playback while handling their own activation.
- fix(web): clarify taste-profile limits and keep its choices independently scrollable, make Wave loading readable and announced, and keep the settings save status above fixed player controls without overlapping its action.

- Assign active Hybrid v2 rollout per account session so active listeners contribute comparable baseline and Hybrid behavior without changing algorithms inside one listening session.

- fix(downloads): revalidate device files whenever Downloads opens or returns to the foreground, replace stale ready entries with an explicit download-again state, and evict a missing or damaged local copy immediately while online playback falls back to the network.
- fix(downloads): keep retained rows in their stable creation order while progress, completion, repair, and deletion refresh device metadata, so background activity does not move the listener's visible place in a long Downloads list.
- chore(ci): keep the source-file-size report visible but make it advisory so oversized legacy modules do not block otherwise valid pull requests.
- fix(ci): make frontend test globs and coverage checks work on Windows, wait for asynchronous OIDC UI state, freeze the recommendation-session test clock, and normalize cross-platform release guard fixtures.
- fix(ci): give asynchronous OIDC component effects a bounded wall-clock deadline under shared-runner load and cover every accepted and rejected HTTP-status error shape without lowering backend coverage thresholds.

- feat(library): present Liked and Downloaded as the first two playlist cards, open downloads as a dedicated collection, keep mobile downloads in app-private storage so Android galleries do not index them, and preserve an explicit reconnect path for older public-folder copies.
- fix(player): keep Wave feedback and next-pick panels hidden until a Wave session starts, move secondary playlist actions into a mobile overflow menu, remove sticky touch hover state from shuffle/repeat, and allow a second like or dislike tap while an earlier preference request is still settling.

- fix(settings): show real shared canonical audio-analysis and active-model embedding counters separately from local files, including missing coverage, failures, last-day completions and daily quota exhaustion. Dashboard reads are admin-only, cached and do not enqueue work.

- feat(taste): browse 34 grouped genres, filter artist suggestions by genre, reveal more artists, and review or remove every selected signal before saving. Keep step actions visible on small screens and preserve canonical artist autocomplete and existing account profiles.
- fix(settings): label local audio/CLAP counters explicitly, distinguish empty libraries from completed analysis, and disable empty local re-analysis actions. Online canonical analysis is a separate pipeline.

- fix(playback): bound combined YouTube Music extraction, spooling and library downloads for the actual worker lifetime, prioritize audio over queued metadata, discard expired queued work, reuse download metadata for quality badges without another provider extraction, retry transient missing formats once, and allocate 2 GiB to the standalone streamer including its Deno children.

- fix(analyzer): store long canonical Chromaprint values behind a PostgreSQL hash index so completed online analyses are persisted instead of failing the B-tree row-size limit

### Added

- Split deployments can apply a hardened single-host Compose overlay that binds only the frontend to the selected LAN address, keeps API/database/cache ports on loopback, preserves provider state and tuned YouTube Music spool/cache limits, keeps a read-only media library for core runtimes, and shares only the dedicated remote-analysis spool with the required write permissions.
- Split deployments include a validated PostgreSQL backup helper targeting the standalone database container while retaining the existing locked, checksummed, retention-bounded backup format.
- Hybrid v2 now gives Home, My Wave, Made For You, and Similar Tracks one canonical recommendation boundary with account-scoped multi-centroid taste, hard dislikes, persistent one/seven-day repeat cooldowns, deterministic recent-history backfill, bounded per-lane reserves, scalar audio plus bounded active-space DCLAP text-mood scoring, MMR diversity, artist/album caps, deterministic exploration, and playable provider fallback. Only rendered rows become exposures, so opening Home cannot exhaust the next Wave request. The default shadow mode serves baseline-v1 while persisting paired hybrid-v2 generations, source attribution, latency, exposures, and playback outcomes; a read-only CLI reports playability, completion, skips, repeats, artist diversity, mean/p95 latency, and paired overlap before activation.
- Hybrid v2 can use a stable account-percentage canary, an explicit unfamiliar-music quota, a time-decayed profile of the last thirty session actions, and coarse local-time, device, and surface context. The evaluator reports viewport-confirmed impressions, participating accounts, and separate ISRC, MBID, fingerprint, scalar-analysis, and DCLAP coverage instead of treating every server-generated card as a user exposure.
- An optional ListenBrainz candidate adapter adds collaborative-filter MBIDs and LB Radio tags behind one total deadline, bounded last-good caching, a circuit breaker, abortable globally limited playable resolution, partial-resolution tolerance, and YouTube Music fallback. Optional remote hot-set analysis globally deduplicates canonical recordings, atomically enforces a daily budget and one active lease per canonical recording, streams at most 64 MiB into an owned temporary spool under an abortable absolute fifteen-minute deadline, tracks DCLAP and Essentia completion independently, uses fenced PostgreSQL leases for rolling-deploy-safe hand-off, terminates timed-out analyzer processes before release, and removes audio after persistence, terminal failure, retry release, or periodic lease-expiry recovery. Recovery continues after admission is disabled so pre-existing assets cannot be stranded by a feature-flag change.
- Online hot-set analysis prioritizes likes, playlist contents, completed and repeated plays, active Wave signals, and current top candidates across recently active accounts. YouTube identities are enriched through matched TIDAL ISRCs, existing TIDAL ISRCs resolve directly through MusicBrainz, and analyzer fingerprints can resolve or merge canonical recordings through a bounded AcoustID backfill without retaining provider audio.
- Similar Tracks has an authenticated online-first fallback endpoint that remains available without local embeddings or the optional Discover subsystem and becomes acoustically personalized when canonical DCLAP features exist.
- Authenticated accounts can save, replace, or skip a bounded taste profile through `/api/taste-profile`; genres and artists resolve to provider metadata-only YouTube seeds, while existing meaningful plays, remote likes, or playlist signals suppress first-run onboarding without reusing the server-setup flag.
- Authenticated accounts that still need taste setup receive an accessible Russian two-step genre and artist picker on the protected app shell; the editor uses account-keyed cache state, supports explicit skip and later replacement, and explains that its provider seeds do not create synthetic likes.
- Vibe tuning now combines an independent Wave direction with an optional listening context (Calm, Energetic, Focus, Workout, Favorites, or Forgotten); the selection is deep-linkable, remains account-personalized, filters dislikes, and follows endless provider continuation without requiring local Audio-DNA files.
- Artist pages expose URL-addressable Overview, Tracks, Albums, and Singles & EPs views. The Tracks view paginates the full visible library catalog, merges it with provider-popular tracks without duplicates, and starts playback in the displayed order.
- Tracks and whole playable albums, artist top-track sets, owned playlists, My Liked, and YouTube Music collections can be queued to per-user device storage, managed from Library > Downloads, and played through the PWA while offline with byte-range seeking. Optional per-device liked-song automation starts off, runs serially in the foreground, is bounded to 25–200 newest likes and 2 GiB, and evicts only old automatic copies; manual copies and every other device remain independent.
- The home API can build per-user Listen Again, Quick Picks, and Discovery shelves directly from remote YouTube Music plays, likes, and playlist items, balancing and rotating radio seeds across those signals while retaining useful shelves when some seeds fail.
- Playback history can retain a bounded completion, skip, or failure outcome plus its Wave context, allowing recommendation learning to distinguish meaningful listens from early skips without changing legacy clients.

### Changed

- Online identity enrichment no longer depends on a listener connecting TIDAL: strict MusicBrainz artist/title/version/duration matching can enrich YouTube canonical recordings directly, while Spotify-imported ISRCs are preserved on their resolved provider mappings. MusicBrainz retries also honor a non-zero backoff when an unhealthy upstream returns `Retry-After: 0`, and split backend images now retain the generated vibe vocabulary required by mood search.
- URL playlist imports now publish a complete ordered playlist shell immediately after source metadata is read, hydrate playable provider matches in background batches, expose ready/searching counts and an ETA in Activity, refresh an open playlist as matches arrive, and let users retry only unresolved positions.
- My Wave now replaces the still-unplayed prepared tail after three consecutive early manual skips, while technical playback failures do not distort that preference signal; the refreshed queue starts from the first newly ranked track without waiting for the old batch to run out.
- iPhone lock-screen Play and Pause actions now drive the audio engine synchronously before updating application state, preventing a resumed system timer from running while the PWA remains silent in the background.
- Taste-profile artist suggestions follow the selected genres in a balanced order, and the artist field provides debounced, cancellable MusicBrainz autocomplete so listeners save a canonical artist instead of an unchecked free-form spelling. Saving a profile invalidates the account's personalized Home data without assuming that two accounts with overlapping listening history must receive different tracks.
- Native browser controls use the dark color scheme of the Soundspan interface.
- Hybrid recommendation mode and bounded remote-analysis controls are configurable across split API/worker, AIO, and Helm deployments; Helm leaves them unset by default so application defaults or external env sources remain authoritative, while the Essentia analyzer shares write access needed to finalize owned temporary analysis assets.
- The active Soundspan experience now uses the Spectral Stage design system across the shell, compact and full players, Home, Vibe, Search, catalog details, Library, authentication, onboarding, Settings, and secondary music workflows. Its artwork-led near-black stage, restrained violet/amber spectrum, readable semantic surfaces, shared success/warning/error states, consistent Lucide actions, hidden native carousel scrollbars, touch-safe controls, reduced-motion support, and responsive layouts cover 320 px phones through short and wide desktops.
- The remaining user-facing shell, player and queue, Search/import, authentication/settings, offline/PWA, device-download, Artist, Album, Mix, and initial-server states now use Russian copy for labels, loading and empty states, confirmations, accessible action names, and safe errors while retaining provider names, protocols, and catalog metadata.
- User and federation administration now uses complete Russian copy for account creation, invites, roles, connected-user state, server pairing, health, deduplication, and safe actionable errors while preserving provider and protocol names.
- Cache and enrichment administration now uses complete Russian copy for progress, retries, controls, migration status, storage limits, automation, and actionable errors while preserving provider and analysis technology names.
- Personalized Quick Picks and Wave radio can use account taste-profile seeds as a moderate positive signal without presenting those seeds as plays or likes, and malformed stored JSON is ignored instead of entering recommendation ranking.
- Search results and Settings now use the first Soundspan design-system primitives: a quiet artwork-led stage, consistent filter chips, stronger result hierarchy, accessible settings navigation, and shared surface, focus, spacing, and state tokens.
- Device downloads prefer ordinary files below a user-selected folder on supported desktop Chromium browsers and app-private OPFS on Android Chromium so audio is not indexed as gallery media and folder permission is not requested after routine launches; browsers without either writable route remain unsupported. Private-storage downloads expose an explicit per-track Save as file action that hands a separate ordinary audio file to the browser/OS without removing the verified offline copy. Older public-folder copies remain addressable and expose a separate reconnect action when Android needs that folder permission again. A rejected durable-storage request is reported instead of being recorded as granted. IndexedDB keeps only owner-scoped metadata, queue state, and any persisted legacy directory handle, and existing verified CacheStorage copies migrate file-first after storage setup.
- Library is now a personal, account-scoped music hub for liked songs, user playlists, explicitly saved albums and artists, and downloads on the current device; album and artist pages expose an optimistic Save to Library control without treating one liked track as a saved release or downloading server files.
- Library, artist, album, ordinary-playlist, and My Liked surfaces now share one artwork-led detail language: long-title-safe heroes, predictable action docks, track-first content, touch-sized row controls, and bottom clearance for the persistent player. Library combines liked tracks, user playlists, and current-device downloads in one primary Playlists view, retains separate Albums and Artists views, and marks only verified downloaded track rows with a quiet device icon. The Playlists page exposes an explicit create action, including a sidebar deep link, while add-to-playlist uses a responsive portaled dialog that stays within the viewport.
- The authenticated shell uses an open edge-to-edge music canvas with a fixed 248 px desktop sidebar, Home/Wave/My Music destinations, compact Liked songs and Playlists shortcuts, a persistent global search bar, and an account drawer focused on device downloads, imports, notifications, and settings. Search results remain a deep-linkable canvas behind that global input instead of appearing as a duplicate navigation destination. The 128 px artwork-driven desktop dock keeps identity, a two-level transport, progress, and listening actions in three predictable regions while moving stream diagnostics into track overflow; mobile keeps menu plus search in the top bar, three destinations below, and a compact mini player. Player and overlay chrome share the same measured CSS boundaries and adapt to reduced motion, safe areas, and 320 px screens.
- Home now follows one editorial dashboard composition: an artwork-driven My Wave hero, four ordered Continue listening cards, a distinct Recently listened column, and five initially visible personal mixes. `Показать все` expands the remaining personal mixes in place instead of opening unrelated playlists, and the entire mixes shelf uses one opaque surface so the hero atmosphere cannot end halfway through its cards. The sections reuse one deduplicated playable queue, while the hero atmosphere blends into the page without covering content and the current artwork also drives the desktop player dock.
- Home and Explore are one online-first landing page: the legacy `/explore` entry redirects to Home, provider content is folded into one explicitly personal Stations for you row and one New & noteworthy row, empty rows stay hidden, and generic browse mixes or regional spillover cannot masquerade as personal stations. Direction and mood now live only in Vibe's tuning sheet instead of being duplicated as a Home link grid.
- Music players expose adjacent like and dislike controls with accessible pressed states and touch-sized targets; toggling an active dislike clears it, while playlist rows keep their compact like-only action.
- Search discovery merges public YouTube Music catalog songs into Last.fm results, preserving exact provider identities so those rows play immediately without a second fuzzy-match request. Music search uses All, Tracks, Artists, and Albums views: All immediately shows the canonical artist, five popular playable tracks, and a deduplicated album shelf without a Show all gate, while Tracks starts with a fast bounded page and progressively loads further merged matches instead of presenting fifty items as the complete catalog. Exact local-shadow duplicates resolve to one canonical provider artist or album card so full online profiles and releases remain reachable. Clicking a search row snapshots visible playable matches in screen order; obvious long-form videos rank after songs, and Soulseek appears only as a fallback when no playable song is available.
- Global search also preserves browsable YouTube Music album and artist identities: provider-only artists now open a catalog-backed page with playable popular tracks and online albums instead of treating a channel ID as a local artist name.
- YouTube Music and TIDAL thumbs-down preferences persist per user and are removed by a later like or clear action, so disliked remote tracks stay out of personalized home recommendations and future My Wave continuation pages; both ratings refresh the personal feed.
- Personalized YouTube Music discovery uses deterministic For you, New, and Familiar policies that combine likes, dislikes, completed listens, early skips, repeats, playlists, provider order, and artist diversity; artists known only from a skip or provider failure are not promoted as Familiar, and the base Wave remains independent from optional ListenBrainz connectivity.
- Vibe is now the online-first My Wave surface on every installation: one dominant Play/Pause action starts endless provider continuation without showing a misleading finite queue count, while a compact tuning sheet combines the server-backed For you, New to me, and Familiar directions with Calm, Energetic, Focus, Workout, Favorites, or Forgotten listening contexts. Applied direction and mood restore per account on the device after navigation or PWA restart, URL deep links override that restored view without overwriting it, and another account never inherits the selection. Starting My Wave explicitly disables shuffle so the ranked order is preserved; the default For you queue now treats recent listens as a sparse accent after fresh Quick Picks and discovery results instead of repeating roughly every third track, while Familiar remains intentionally history-led. The artwork-led ambient stage keeps the active choice, an honest next-pick preview, and current-track like, dislike, and skip feedback together; changing an active Wave immediately starts the first track from the newly ranked queue after a successful non-empty response, while unchanged settings do not restart playback and empty or failed retunes leave the existing queue intact. The page no longer mounts or advertises the legacy local Audio-DNA map, and its controls remain usable on phones without fighting the persistent mini player.
- URL playlist imports start as durable background jobs by default, while the slower per-track preview remains optional; settings distinguish Spotify metadata import, active YouTube Music playback, device-offline copies, and optional permanent server downloads.
- The streamlined Admin page keeps one explicit, default-off server-library safety control so administrators can unlock permanent local-album deletion without restoring dormant acquisition and maintenance panels.

### Fixed

- Installed iOS PWAs hand off to a next track whose preload has started immediately before the current source ends while the app is backgrounded, avoiding WebKit's silent next-source state without changing Safari-tab, desktop, Android, Listen Together, or repeat-one playback.
- Backend startup accepts a supported FFmpeg version that was fully printed before a teardown timeout, preventing a valid Debian FFmpeg build from trapping the API in a restart loop after deployment.
- YouTube Music spool jobs now return validated append-only progressive audio before the full track finishes downloading, retain completed-file Range semantics and HLS fallback, keep shared work alive until the last listener leaves, and stop obsolete downloads so rapid skips do not starve the selected track.
- Playlist detail responses now include up to 5,000 ordered items instead of silently stopping at 1,000, so large imported playlists such as a 1,294-track collection remain fully visible while the shared track list keeps its bounded rendering behavior.
- Playlist detail now supports opaque cursor pages across both playable and pending positions, and the web client loads 100 more rows near the scroll boundary. Collections larger than 5,000 can therefore remain complete without hydrating the entire playlist, provider mappings, or DOM in one request.
- Background playlist imports preserve duplicate source occurrences, resume their durable per-position snapshot after API or worker restarts, reject stale resolution attempts, never restore positions removed by the listener, and keep already published matches when cancellation or a later provider batch fails.
- Large provider imports give bounded YouTube Music search batches enough time to drain the sidecar's shared capacity, avoid retrying an entire timed-out batch, and cap individual fallback searches at the sidecar's three available slots instead of flooding it with `503` responses.
- Complete Spotify imports now fall back to the public web-player pagination channel when the legacy REST endpoint is quota-limited, while still rejecting empty, truncated, inconsistent, or oversized page sequences instead of saving a partial playlist.
- Large Spotify playlist imports now reach the scoped egress proxy from dedicated split backend addresses, abort requests that stall before Axios' socket timeout applies, and persist provider-batch progress instead of remaining indefinitely at 20%.
- Single-host split deployments force `BACKEND_PROCESS_ROLE=api` for the API and `BACKEND_PROCESS_ROLE=worker` for the worker, preventing duplicate schedulers and processors after an AIO cutover.
- Split backend images now detect OpenSSL during dependency installation and embed the Debian 12 Prisma schema engine, so startup migrations do not depend on a runtime download from Prisma's CDN.
- Split workers now resolve TIDAL and YouTube Music sidecars through Compose DNS instead of incorrectly falling back to their own loopback interface.
- Single-host provider sidecars now retain the isolated proxy egress network and receive standard proxy variables, preventing YouTube Music DNS failures after an AIO-to-split migration.
- YouTube Music now prepares the next queue item after one second of confirmed audible playback instead of waiting for the last twenty seconds. The single bounded preload makes ordinary manual skips and natural transitions reuse the sidecar spool while avoiding provider work before the selected track has actually started.
- Browser cancellation now aborts pending YouTube Music proxy acquisition before a superseded cold spool can occupy provider capacity; completed response closes remain normal and do not count as provider failures.
- Playback telemetry separates superseded client cancellation, provider cooldown skips, rate limits, timeouts, network failures, unavailable media, provider challenges, and unsupported sources instead of collapsing every failure into one opaque error.
- A server-confirmed unavailable provider identity is suppressed for ten minutes during automatic queue cycling, while a deliberate manual selection can still retry it immediately; distinct unavailable tracks continue advancing under the existing bounded recovery breaker.

- Opening the player's Similar tab accepts both the current string artist contract and legacy object-shaped responses instead of crashing the React tree to a black screen. The backend now emits the documented string artist name for new responses.
- Rapid manual YouTube Music track selections are coalesced before opening a remote stream, so superseded selections and their reactive next-track preloads do not fill the sidecar's bounded spool queue and starve the track the listener actually chose. Initial playback, automatic queue advance, verified offline copies, and the single natural-end preload used to retain the iOS audio session remain immediate; late preload completions cannot replace a newer source.
- Metadata-only catalog tracks without a local file path are excluded from audio-analysis admission, progress totals, database reconciliation, and stale Redis claims, so they cannot accumulate misleading `Invalid audio path` failures.
- Incremental Audiobookshelf synchronization prunes books only after verified complete listings and a two-snapshot absence grace, preserves deletion tombstones, and relies on database foreign keys to cascade progress or clear playback references safely. Concurrent progress writes for an already-removed book return not found, while playback-state writes retry once without the stale audiobook reference.
- Canonical remote-analysis assets now decode through a bounded system-FFmpeg PCM boundary before Essentia, so Opus/WebM provider streams remain analyzable despite their neutral `.audio` spool name and decoder failures become explicit terminal results with owned-file cleanup instead of crashing the process pool or recording an empty completion.
- The Essentia analyzer now pins every PostgreSQL session to UTC, so lease expiry comparisons remain aligned with Prisma's UTC-naive timestamps even when the database server uses a regional timezone; valid remote-analysis jobs are claimed instead of being misclassified as expired.
- Remote YouTube Music hot-set analysis now opens canonical audio through the provider-safe public stream context instead of an account-scoped context that can return 401 for users without provider OAuth. Failures also record a bounded processing stage and safe upstream classification without persisting credentials, request headers, or raw transport configuration.
- Rapid Wave retunes are latest-wins: a successful changed direction or mood replaces the active queue and starts its first newly ranked track, while an unchanged setting does not restart playback and a failed/empty retune preserves the current queue. Provider-radio calls are request-coalesced and briefly cached, and repeated Similar Tracks reads use the unified playable fallback instead of leaving the overlay permanently empty.
- YouTube Music artwork now uses reliable wide thumbnails without embedded letterbox bars, and artwork play controls use a translucent hover/focus treatment on pointer devices.
- Imported YouTube Music playlists now build radio from their playable remote items, retain playlist order when provider recommendations are unavailable, and display artwork mosaics from remote album or track covers instead of empty placeholders.
- Repeated YouTube Music startup failures pause on the current queue item instead of cascading through the remaining queue, while one unsupported video can still fall through to the existing alternate-search and auto-skip recovery. Provider verification challenges also arm a short process-wide extraction cooldown without blocking cached audio.
- The PWA install prompt opens only from the persistent install action instead of duplicating itself automatically, and a remembered device-download folder asks to allow access again rather than misleadingly asking the user to select the folder again.
- YouTube Music spool downloads now prefer the best audio rendition whose reported size fits the per-track byte limit, so long ambient tracks no longer select an oversized HLS rendition, fail at 64 MiB, and require a hard page refresh when a smaller playable rendition is available.
- Add-to-playlist now lists only playlists the account can modify, prevents duplicate create submissions, retries a failed bulk add against the already-created playlist, and keeps partial bulk failures visible without closing the selector.
- My Wave remains a non-scrolling desktop stage even at 1366 x 768: its core contracts instead of clipping controls, while the tuning sheet retains its own internal scroll and current/next feedback stays above the expanded player dock.
- Activity, full-player, and install overlays now derive their desktop and mobile bounds from the shared Top Bar/player CSS variables instead of stale pixel offsets. The explicit PWA install flow reports pending state accessibly and marks the app installed only after the browser emits `appinstalled`.
- Search album cards preserve the canonical release-group identity of local catalog shadows, so an empty local record falls through to its playable online album instead of opening a broken internal-ID route.
- Opening an exact local-shadow artist by its saved library ID now extends Tracks, Albums, and Singles & EPs from the matching YouTube Music catalog instead of leaving legacy artist links with an empty online discography; exact search top results preserve the same provider identity.
- Device collection downloads retry transient network, provider, and device-I/O failures with bounded backoff and continue later tracks after an exhausted or permanent failure. Ready files reopen through their original directory or browser-private adapter after a PWA restart, offline playback never falls through to an unreachable network URL, and interrupted or failed entries expose Retry without appearing playable.
- Rapid manual track changes invalidate late callbacks from the superseded audio source before they can stop or autoplay the replacement, and replacement-only intent no longer lets queue actions hide a genuine playback failure. Clicking the currently playing queue occurrence now pauses and resumes it without rebuilding the queue, while repeated playlist occurrences remain distinct.
- An active Vibe mood now travels with the player session, so endless provider continuation keeps the selected context after navigating away from the Vibe page instead of silently reverting to an unfiltered Wave.
- Public YouTube Music search uses an isolated provider-safe English interface context while retaining the Russian regional catalog and Unicode queries, so `Кино`, `Цой`, `sqwoz bab`, and `Linkin Park` no longer collapse to cached empty results; Home and Explore keep their configured Russian presentation locale.
- Starting a track from an ordinary playlist now snapshots every playable row in visible order and begins at the selected occurrence instead of replacing the queue with one track; imported provider rows retain their YouTube/TIDAL preference identity and metadata for like/unlike actions.
- Album Play all, Shuffle, and Add all to queue share the row-level source-availability rule, so metadata-only or preview-only discovery entries are not sent to the player; Library's device-offline total counts only verified ready copies instead of transfers and failures.
- YouTube Music public browse clients accept an explicit `YTMUSIC_LOCATION`, preventing Home shelves from inheriting an unrelated remote VPS region; Compose, Helm, and the sample environment expose the language/location pair so catalog locale stays independent from each account's private taste profile.
- Provider tracks that the server confirms unavailable after a 404/451 probe and validated alternate search skip independently instead of tripping the system-outage breaker after three different catalog misses; revisiting the same unavailable queue occurrence still stops recovery, while transport and engine failures retain the bounded consecutive-error guard.
- Desktop Activity now opens as an on-demand overlay instead of reserving a persistent right rail or restoring itself across visits; ordinary accounts see personal notifications and imports without library scan, enrichment, or social-presence noise.
- Installed iOS PWAs keep native playback on the browser-owned media element instead of routing it through a background-suspended Web Audio context, so minimizing the app no longer leaves a moving lock-screen timer with silent output or a repeated sample when pausing. OS media controls attach on the first local play, remain stable while position updates advance, and release their handlers, metadata, playback state, and scrubber position after the active item is cleared.
- Unverified legacy device-download metadata no longer shadows a healthy online stream with a missing or truncated CacheStorage URL; only a verified prepared Blob or managed device file can replace the network source.
- Global YouTube Music search no longer turns artist channels or ordinary playlists into broken album rows, resolves TV album-playlist identities through the provider's canonical album lookup when opened, retains an exact provider artist identity when a same-name local artist exists, and invalidates cached discovery rows created by the older mapping. Public native-search failures now fall back only for the affected request instead of permanently downgrading every user to TV search.
- Device-storage read failures keep the last verified download snapshot visible and offer an explicit retry in Downloads and Settings; offline-copy deletion confirms that only the current device is affected, and both desktop and mobile Library navigation open the precached Downloads document while disconnected. Mobile fixed bars own safe-area insets without double padding, compact controls meet the 44 px touch target, and recommendation and Library failures expose retry actions.
- Muted semantic labels now use an AA-safe contrast token, while legacy provider-green toggle and Vibe accents follow the shared Soundspan brand palette.
- Unavailable or age-restricted YouTube Music identities recover to another exact, stream-validated catalog candidate without skipping the queue item; permanent provider reports for unavailable, private, removed, deleted, or terminated-account videos cross the sidecar boundary as missing content, while transient extraction and network failures remain retryable server errors. Stale and duplicate recovery requests are correlated and bounded, the exact recovery proxy path receives enough time to finish, and owned playlist rows are updated with a safe compare-and-swap when possible.
- Public YouTube Music search recognizes the current TVHTML5 lockup response shape, including playable IDs, artist and album metadata, artwork, duration, and duplicate suppression.
- Remote YouTube preference IDs are bounded to the provider-safe URL alphabet before database work begins, and concurrent YouTube Music browse calls use isolated transports instead of sharing one cached `requests.Session`.
- Concurrent remote-track preference requests preserve the latest user action in both the database and shared browser cache even when an older like finishes or fails later, including requests with equal timestamps or a wall-clock rollback.
- Browser media requests no longer put access tokens in image or audio URLs; the same-origin proxy promotes an API-scoped cookie only for exact read-only media routes and preserves audio Range responses.
- Device downloads use renewable, attempt-aware browser-storage leases and a bounded background-completion grace, so concurrent tabs, logout, account changes, retries, deletes, and stale foreground or legacy Android Background Fetch completions cannot publish another session's state or resurrect a removed copy. Owner-bound authentication leases now abort in-flight credentialed transfers synchronously and guard IndexedDB and CacheStorage publication, including a logout followed by login to the same account. Ready state requires a retained, non-empty cache body whose measured bytes match the declared size; Downloads playback uses that local CacheStorage Blob directly, and offline failures pause once instead of cascading through the queue. Service-worker updates keep the previous offline shell active unless both Downloads documents and all discovered Next.js runtime chunks are cached successfully.
- Device-download metadata changes refresh other open tabs through an opaque signal, and a transient IndexedDB open failure can recover without reloading the app. Automatic liked-song cleanup cannot remove a copy that was promoted to a manual download, while a like arriving during an active synchronization schedules one fresh snapshot instead of being lost.
- A stale persisted playback flag can no longer postpone a waiting service worker forever: activation now requires both a live playback state and a fresh in-memory engine heartbeat, while the worker keeps its existing single client navigation after a safe shell update.
- Foreground device downloads report throttled measured bytes and percentage when size is known, while collection queues expose queued, active, interrupted, and failed work without presenting it as playable before CacheStorage verification.
- Local, OIDC, invite, registration, onboarding, and URL-token account replacement plus logout revoke cached identity, queries, preference-write lanes, and the audio/device runtime before publishing another credential; access-only replacement also discards the previous account's refresh credential, and URL secrets leave browser history before storage is touched. Cross-tab changes and late login, logout, session-validation, query, mutation, playback-poll, or progress-save callbacks cannot restore or erase the wrong session. User-bound queue, current-media, and resume data are owner-tagged and cleared on account changes while device preferences such as volume remain local.
- Public YouTube Music mood and radio browse calls recreate and close their cached client safely after a transient provider failure, reject malformed queues, and degrade within bounded time instead of leaving Explore or recommendations broken until the sidecar restarts.
- Imported and remote YouTube Music tracks with a valid provider ID now receive a deterministic provider thumbnail when their stored thumbnail is missing, across playlist, liked-library, and play-history response shapes, without synthesizing URLs from malformed IDs.
- Vibe no longer gates recommendations on local files or analysis status; My Wave remains available with zero server-library tracks and explains the account signals that improve it.
- All-in-one images preserve the Prisma client generated from the current schema after adopting the pinned release dependency tree, and the image build verifies the remote-preference, saved-music, and playback-engagement schema before publishing, so the online-first flows cannot start with a stale client.
- Background playlist imports reject preview/submit races, atomically deduplicate concurrent submissions, never move a completed job back to cancelling, retain custom or provider playlist names in Activity, refresh an already-open Imports tab, serialize event refreshes behind slow status polls, and invalidate cached personalized shelves when background or preview imports complete, even after leaving the Import page.
- Retried background playlist imports reuse one owner-scoped playlist and its validated resolution snapshot, preserve later user item removals instead of repopulating an already-created playlist, recover safely from concurrent unique-key races, and reconcile a committed playlist before terminal failure or an immediate failed-job resubmit can create a duplicate; later deliberate reimports remain available. A late cancellation that still commits a playlist keeps the playlist link and warning visible in Activity and refreshes playlist and personalized-home caches.
- Spotify playlist imports preserve repeated track occurrences in source order, fail closed if playlist-item persistence is incomplete, and leave transient provider timeouts or server errors to the bounded queue retry policy without retry-looping rate limits or deterministic completeness failures. Credential-free imports use Spotify's anonymous embed session to paginate the complete public playlist and refuse an unverifiable 100-item embed truncation instead of silently producing a partial playlist.
- Cold YouTube Music HLS spools fetch a bounded set of fragments concurrently and suppress per-fragment console progress, reducing the wait before the complete local file is served while retaining ordinary byte-range seeking and avoiding expired signed-URL continuation failures. New Android device downloads use the verified foreground path instead of Chromium Background Fetch, while legacy stuck registrations are aborted into a safe retry rather than remaining at 0% indefinitely; a redundant Android registration is also cleared when the verified device copy is already ready.
- Playback errors honor the engine's terminal recovery decision, reset retry state only after confirmed audible progress, skip failed tracks even under repeat-one, and continue multi-track queues after terminal load failures without repeatedly retrying one unavailable provider item.
- Quick Picks and other remote YouTube Music queues append fresh personalized provider tracks before the final item ends, carry bounded queue exclusions, rotate across later taste seeds, preserve the active Wave mode, and skip a repeated provider page before giving up; they preserve completed shuffle order and advance only after both the matching provider request succeeds and the updated queue commits. Stale completions cannot advance a manually selected duplicate queue entry or outlive the player, and local-library queues continue to use Audio-DNA similarity.
- Provider-radio continuation uses the same bounded 17-second request budget as personalized Home, allowing the backend's 13-second YouTube Music radio window to complete instead of aborting valid responses early.
- Partial external-search responses are no longer cached for fifteen minutes when any catalog source fails, cache identity includes the live Last.fm configuration state, and YouTube Music search runs in a bounded three-slot sidecar pool with a six-second deadline instead of accumulating unbounded worker threads. Discovery fetches tracks, albums, and artists through one queued sidecar batch per request, so one user cannot consume every fail-fast search slot and make a concurrent user's catalog disappear; cancelled batches retain their slots until blocking provider threads actually settle. Remote likes reuse artwork already present on the track instead of blocking on another metadata lookup.
- Provider thumbnails use the deployment's trusted Node egress proxy, optional browse artwork fails within a bounded window, and shared player/list artwork hides a failed image instead of leaving a broken-image glyph on screen.
- Primary desktop, TV, and search navigation stays music-first by hiding the unused podcast and unconfigured audiobook destinations; their dormant backend APIs remain available for a future licensed catalog integration.

## [2.6.1] - 2026-08-26

### Added

- Helm deployments can configure the music-requests feature flag through `config.features.requests`.

### Changed

- CI now verifies that environment variables used by the backend and Python services stay documented and available through a deployment surface.

### Fixed

- Docker Compose and all-in-one deployments can now set every documented optional tuning and integration variable; previously, about 40 documented variables were not forwarded into the containers.
- Connecting Last.fm before approving access no longer shows a generic internal error, and credential or availability problems report clearly.

## [2.6.0] - 2026-08-26

### Added

- Helm deployments can now optionally set library scan concurrency and catalog persistence retention through chart values.
- Audio analysis now stores Chromaprint fingerprints for local tracks and optionally resolves high-confidence MusicBrainz identities through AcoustID when `ACOUSTID_API_KEY` is configured (#763).
- Soulseek album downloads now require one folder to cover at least 90% of requested tracks with at least 0.85 content coherence, then use bounded peer signals only to rank eligible folders before falling back to per-track assembly (#762).
- Per-user Last.fm and ListenBrainz connections can now forward music scrobbles and now-playing updates through documented backend endpoints (#761).
- Artists and albums you browse are now remembered locally, so repeat visits load instantly and survive MusicBrainz outages; a retention sweep clears entries untouched for 180 days (`CATALOG_RETENTION_DAYS`), and `CATALOG_PERSISTENCE=off` disables the feature (#760).
- Search now shows one Songs section: songs you own and songs you don't sit together (external matches carry provider badges and skip anything already in your library) instead of being split across distant "Songs in Your Library" and "Songs to Discover" sections (#756).

- Songs now have shareable links: "Copy link to song" in a track's menu copies a link that opens the album with that song highlighted and starts playing it (browsers may require a tap first on brand-new devices) (#756).
- Songs in search results now have the full row menu and like/dislike buttons, and external "Songs to Discover" play right from the results when a streaming provider match exists (with TIDAL/YouTube badges) instead of only linking to the artist page (#756).

- Popular tracks on the artist page now show the album name as a clickable link, including for tracks that are not in your library (#757).
- Search API supports offset pagination for type-scoped searches.

### Changed

- Download retries, stale-job cleanup, Lidarr queue reconciliation, and notification delivery now use focused internal modules without changing the manager's public behavior (#790).
- Lidarr album acquisition, discovery tags, and reconciliation now use focused internal modules without changing the service API or download behavior (#790).
- The full-screen player's swipe gestures (track skip, swipe-down to close, drawer handle) now run through one tested gesture module, in preparation for further player decomposition.
- The full-screen player's Up Next list now renders only the rows in view, so very large queues open and scroll smoothly, and the Queue, Lyrics, and Related panels fetch their data independently so an open player does less background work.
- Listen Together's connection handling and "ready to play" reporting now run through small tested modules, making group playback behavior easier to verify without changing how sessions work.
- Subsonic search and artist views now share the main library's data layer.
- Internal route handling now shares validation, pagination, and ownership middleware, and enrichment and YouTube Music administrator errors use the documented response format.
- App screens now share one catalog of data-cache keys, so library, playlist, download, and notification views refresh reliably after changes instead of occasionally showing stale lists.
- The TIDAL streamer now uses focused internal modules, and all Python sidecars use one shared-package import prefix without changing their HTTP APIs.
- Worker claims and transient Prisma retries now use shared internal primitives, and worker modules can be imported without registering processors or schedules.
- Internal TIDAL and YouTube provider plumbing now uses shared types and routing adapters, and Deezer API calls now use the shared rate limiter.
- The enrichment worker now idles cheaply when the library is fully enriched.
- Subsonic apps load artist lists much faster on large libraries, and genre shuffle pages now load consistently fast.
- TIDAL and YouTube Music downloads now use identical filename and collision handling, and loudness backfills now measure tracks with multiple workers.
- Federation catalog syncs now batch database writes and refresh only affected artist counts instead of recounting every artist.
- CI now blocks on typechecks, backend tests, and coverage while a split enforcement gate provides faster merge feedback.
- Python sidecar image builds now import their runtime entrypoints from the built container before publishing tags to GHCR (#845).
- Backend Jest tests now use transpile-only TypeScript transforms, six workers, and smaller runtime suites for faster test runs.
- Database indexes now match frequent embedding, library, radio, playlist, and notification queries, while unused single-column audio-feature indexes no longer add write overhead.
- Moved backend Listen Together and federation metrics contracts into cycle-free type modules.
- Moved the shared route error-response helper into utilities and expanded the route module index with an enforced CI coverage check.
- Album covers now resolve through one provider ladder with unified caching, replacing six surface-specific implementations.
- Artist images now resolve through one provider ladder with unified caching, instead of five surface-specific implementations.
- Search now matches songs by artist and album name, tolerates typos, and ranks fallback results by similarity instead of alphabetically.
- Download job metadata updates now flow through guarded helpers instead of ad-hoc merges scattered across the backend.
- TIDAL and YouTube Music library downloads now run through one shared processor with per-source steps, so fixes apply to both sources at once.
- Consolidated repeated backend error handling, download-job state transitions, availability probes, queue event wiring, and value parsing behind shared internal helpers.
- The Python sidecars now share one hardened implementation of their path-safety and runtime helpers instead of maintaining copies.
- The TIDAL playlist and mix explore pages now share one implementation, settings connection tests share one status hook, and dates and durations render through shared formatters. Album pages now show total length compactly (for example "2h 30m").
- Album downloads now use queued, serialized processing, one album at a time across the deployment, with renewable claims, restart recovery, and queue-owned lifecycle reconciliation.
- Lidarr-routed album downloads no longer wait behind in-flight TIDAL/YouTube downloads; the one-at-a-time throttle now applies only to the streaming providers.
- The DCLAP vibe provider now answers malformed requests with the same 422 response the other sidecars use (previously 400).
- Library scans now process several files at once within a configurable bound, making large-library scans significantly faster.

### Deprecated

- `DISCOVERY_MODE=legacy` remains accepted but now serves the modern discovery implementation and logs one deprecation warning at process startup (#795).

### Removed

- The legacy discovery implementation was removed behind an accept-and-redirect shim; `DISCOVERY_MODE=legacy` now serves the modern discovery pages (#795).
- Removed the unused frontend charting dependency (recharts).

### Security

- The metrics endpoint now rate-limits failed access attempts, and internal Subsonic auth-type reporting no longer re-reads credential query parameters.
- The DCLAP vibe provider now refuses requests when its internal secret is missing or left at the default, instead of silently allowing them.

### Fixed

- Docker Compose and all-in-one deployments now pass Last.fm scrobbling and catalog-persistence settings through to the app instead of silently ignoring them.
- Scrobble forwarding now preserves OpenSubsonic millisecond timestamps, disables provider connections after invalid authentication, rate-limits credential validation and Last.fm authorization on the distributed auth tier, rejects stale Last.fm authorization completions, and mounts both Last.fm secret values from a configured Helm existing Secret (#761).
- TIDAL and YouTube Music sidecar containers no longer crash at startup after the `app.py` decomposition when the repository-root path probe runs outside the repository directory layout.
- Album downloads that deliver only part of the requested album now fail with a "Partial download: N/M tracks" status instead of reporting success, and library reconciliation no longer marks a multi-track request complete off a single-track album (#826).
- TIDAL downloads now tag ALBUMARTIST with the album artist instead of the per-track artist, preventing multi-artist album tracks from splitting into phantom single-track albums.
- Artist "Download all missing albums" now skips promotion-, bootleg-, or pseudo-release-only groups, remix/live/demo/compilation groups, and releases where the artist is only a featured credit; MusicBrainz enumeration failures now fail the expansion instead of reporting no missing albums (#824).
- TIDAL and YouTube Music album matching no longer downloads an unrelated release when the requested album is missing; the job now fails over to the configured provider or fails honestly instead (#825).
- Library scans no longer create duplicate albums when album tags differ only by case, diacritics, punctuation, or `&`/`and`; existing scanner-created duplicates in the same directory merge automatically during scan maintenance (#828).
- Lidarr queue removal now uses one explicit replacement policy, preserves duplicate-add recovery and operation-specific timeouts, and bounds cleanup retries so manual release selection suppresses auto-search while download retries remain responsive (#789).
- Album downloads that select Soulseek, including TIDAL or YouTube Music runtime fallbacks and the default setting, now download through Soulseek instead of silently using Lidarr (#788).
- Playing music no longer re-renders large parts of the app once per second: pages and controls now subscribe only to the playback details they actually show, and dragging the volume slider updates just the volume controls instead of rippling through every open page (#785).
- Queued album downloads waiting on the deployment-wide claim now return to Bull with a delay instead of occupying an active worker slot for up to four hours.
- Pressing get-all-missing-albums now queues the artist's albums immediately even while other downloads are running (#808).
- Radio stations now start quickly on large libraries, and genre and decade stations load instantly without recounting the full library on every request (#776). Preferences now reorder the selected station without promoting liked tracks into it or displacing disliked tracks near the cutoff.
- Provider matching now treats accents, punctuation, conjunctions, and album edition suffixes consistently, reducing wrong or missed album and track matches (#791).
- Post-scan download reconciliation no longer risks heavy database load when many downloads are queued.
- Long track lists (Liked Songs, queue, large playlists) now render only the rows on screen instead of every row at once, so pages with thousands of tracks scroll smoothly and no longer stutter once per second during playback (#784).
- Download reconciliation, album recovery, and Lidarr cleanup now use a dedicated fast Bull queue, while long-running maintenance jobs use a separate monitored queue. Reconciliation breaker state is shared through TTL-managed Redis with a process-local outage fallback, so worker replicas coordinate open and half-open states without leaving probes stuck forever (#780).
- Slow or unresponsive Lidarr album-catalog requests now abort within a bounded reconciliation tick instead of piling up overlapping requests and memory use (#779).
- Album genres, label, and release year now populate during normal background enrichment instead of only via the admin per-album tool, and admin re-enrichment now applies the same rules as the background worker.
- Search results now reflect library changes immediately after a scan or deletion; artist-page popular tracks and discography now recognize remasters and editions you own (#758).
- Artist-page popular tracks now show artist identity and use correct Last.fm durations for unowned tracks (#757).
- Tracks you do not own on the artist page keep their row menu, so Go to artist and Go to album stay available (#757).
- Artist-wide downloads now expand through the background album-download pipeline and no longer require Lidarr, allowing TIDAL- and YouTube-only deployments to queue the full discography.
- Artist-wide download jobs now expose durable enumeration progress through the artist MBID instead of leaving the Download All button waiting on per-album rows.
- Album and artist jobs rejected during Redis queue admission now remain pending for automatic recovery instead of becoming stranded failures.
- Retrying a download no longer cuts off album titles that contain a dash.
- Finishing a batch of album downloads now triggers one combined library scan instead of one scan per album, which could crash the background worker.
- Library scans now skip embedded covers during routine metadata parsing and extract new-album covers one at a time to reduce memory spikes.
- Two different TIDAL tracks whose names collapse to the same filename no longer overwrite each other; the second download is saved under a disambiguated name, while legacy files without embedded TIDAL identity still refresh in place at their planned path.
- Album downloads from YouTube Music no longer silently skip a track when two song names collide into the same filename — the second track is saved under a disambiguated name.
- Retrying a failed album download now uses the configured download source instead of always routing to Lidarr.
- TIDAL downloads now convert tracks detected as lossless to real FLAC files. Tracks detected as AAC-only are saved as `.m4a` instead of mislabeled `.flac`; when codec detection is unavailable, the original file is kept as-is.
- Max-quality (Hi-Res) TIDAL downloads are no longer saved as broken files missing their opening data.

## [2.5.0] - 2026-08-23

### Added

- Non-admin users now see per-album Request badges on artist pages (mirroring the admin download badge), with a Requested state for albums they've already asked for. (#663)
- Music requests: non-admin users get a Request button on albums and Release Radar entries they can't download. Admins review the queue on a new Requests page (avatar menu), approve to start the download through the normal path, or decline; requesters get notifications when their request is approved, declined, fulfilled, or fails. One open request per album per user, with a daily per-user cap (`REQUESTS_PER_USER_PER_DAY`, default 10) and a feature switch (`FEATURE_REQUESTS`). (#663)
- Local users can browse active peers' public playlists on demand, follow them with live availability, and copy resolvable tracks into caller-owned local playlists. Peer playlist export uses the existing `social:read` scope; it shares the owner's display name for attribution and never exposes private playlists, account ids, or emails.
- Federation peers can receive privacy-filtered online presence through the new `social:read` scope. Phase 0 deliberately requires `library:read` with `social:read` because social exchange piggybacks on catalog sync; social-only peering is out of scope. Users must enable online presence before they appear to peers, and peer snapshots expire automatically when syncs stop.
- Federation administrators can set the instance display name advertised to peers. Peer health now exposes classified probe failures and the latest embedding federation outcome, including space-mismatch skips.
- Playback source priority is now configurable through the `playbackSourceOrder` system setting, with the default owned-library → peer-library → TIDAL → YouTube Music order and strict provider validation. (#683)
- YouTube Music is now a selectable library download source alongside Soulseek, Lidarr, and TIDAL. Pick **YouTube Music (Albums)** in Admin → Download Preferences (or as the "When Primary Source Fails" fallback) and album download jobs dispatch through the `ytmusic-streamer` sidecar the same way TIDAL jobs do: public album search, per-track downloads with TIDAL-style `Artist/Album/NN. Title` naming and scanner-compatible tags under the shared music volume, live progress on the job row, and an automatic library scan on completion. New sidecar env values `MUSIC_PATH` (default `/music`) and `YT_ALBUM_DOWNLOAD_CONCURRENCY` (default `1`). (#701)

### Changed

- The administrator **Show user status from peers** toggle is removed. Peer presence now appears whenever federation is enabled and cached snapshots exist. Each user still controls their own visibility through **Share online presence**.
- Peer playlists now appear alongside local playlists in the sidebar list and on the Playlists page, badged with the server they come from. The sidebar filter menu gains a "Peer playlists" option and the Playlists page gains an All/Local/Peers source toggle (both only shown when federation is enabled); the Home "From your peers" shelf remains.
- The per-user `sharePresenceToPeers` and `sharePlaylistsToPeers` settings are removed. After upgrade, users who already share presence locally are also visible to federated peers: **Share online presence** now controls visibility everywhere, while **Share listening status** continues to control track details. Every public playlist is shared with peers that have `social:read`. Users who relied on the peer-specific opt-outs must turn off **Share online presence** or make affected playlists private.
- The TIDAL sidecar is renamed from `tidal-downloader` to `tidal-streamer`, matching the `ytmusic-streamer` naming: images now publish under `ghcr.io/soundspan/soundspan-tidal-streamer` (with the old `soundspan-tidal-downloader` name still published as an alias), the compose service and default container name follow (`tidal-streamer` / `soundspan_tidal_streamer`), and the old `tidal-downloader` in-network hostname remains as a network alias so custom `TIDAL_SIDECAR_URL` values keep working. No variable names, ports, APIs, Helm values keys, or TIDAL logins change — the rename requires no operator action. (#701)
- Federation pairing now creates explicit one-way host and client links through an administrator-issued host credential and one-time token only. Outbound peer setup distinguishes unreachable, TLS, authorization, and invalid-peer failures. Existing bidirectional peer rows remain supported. Presence capability is implicit in pairing: the `social:read` grant is issued by default and backfilled to existing library peers, with no per-credential toggle. Users remain hidden unless they enable **Share online presence**. (#708)
- Federated tracks now identify playback as the first-class `peer` source, rank between owned files and streaming providers while their peer is online, and fall back at stream time to a hidden local dedup twin or an existing TIDAL/YouTube Music mapping before reporting `PEER_OFFLINE`; the same ladder applies to OpenSubsonic streams. Offline peers rank below provider copies. During mixed-version rollout, Listen Together snapshots retain legacy `local` source fields plus additive peer-origin metadata so previous pods can validate them while current pods restore the `peer` source. (#683)

### Removed

- The unimplemented release-radar album-download endpoint that always returned HTTP 501 was removed in favor of the music request queue API. (#663)
- Federation pairing-code endpoints and persisted codes were removed. Older peers that support only pairing codes can no longer pair against an upgraded server, and in-flight codes stop working on upgrade. (#708)

### Fixed

- Music request entries now link to matching local artist and album pages.
- Approving a music request now shows the download in the approving admin's activity panel instead of running invisibly under the requester's account. (#663)
- Discover Weekly no longer downloads albums for non-admin users; legacy-mode acquisition is admin-only. (#663)
- Federation sync positional dedup no longer generates a per-track Album self-join that could exhaust database memory on large sync pages (#713).
- Admin-only full audiobook syncs now prune only stable, proven-complete Audiobookshelf listings, stop at cooperative lease deadlines, serialize against incremental syncs through the scheduler claim, protect federated and cover-filename ID collisions, and remove absent local books with their cached covers and listening state (#712).
- Newly added Audiobookshelf books are now discovered automatically after the initial SoundSpan cache has been populated; a lightweight five-minute sync imports only missing local ABS books instead of reprocessing the full audiobook library (#710).

### Security

- Removed npm, npx, and corepack from all Node runtime images to eliminate package-installer and npm-vendored CVE exposure, limited Trivy SARIF uploads to CRITICAL/HIGH findings, and documented the reviewed keras/protobuf deferrals pending the companion dependency upgrade (#671, #717).

## [2.4.1] - 2026-08-22

### Added

### Fixed

- Deployments behind a mandatory egress proxy can restore federation proxy support with the new `FEDERATION_ALLOW_PROXY` administrator opt-in; the 2.4.0 DNS-pinning hardening had disabled `HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` handling on federation egress unconditionally (federation egress is HTTPS-only, so `HTTP_PROXY` never applies). Per-attempt peer address resolution and private-range validation still run and fail closed; only connection pinning is relinquished — proxied requests are connected by the proxy, and `NO_PROXY`-exempt requests connect directly without a pin. Default behavior is unchanged (#673).
- OpenSubsonic full-library searches now load per-user play counts and latest-play timestamps in bounded query chunks, preventing large `search3` syncs from exceeding PostgreSQL's bind-parameter limit and returning a protocol-level error.
- The web client no longer fails successful API calls that return `204 No Content` or an otherwise empty body. The shared request path parsed every success response as JSON, so endpoints such as federation peer deletion reported a parse error ("The string did not match the expected pattern" on Safari/WebKit, "Unexpected end of JSON input" on Chromium) even though the server had completed the operation. Empty bodies now resolve as successful void results.
- The Library Enrichment failures view no longer disagrees with the summary tiles: stale failure-log rows whose track, artist, audio analysis, or vibe embedding has since recovered (for example after a bulk re-queue or an embedding-space migration) are now reconciled against live state when the failures dialog opens, after "Retry all", and at the start of every full enrichment run, so the "View Failures" count converges to what is actually failed. Failure rows also show a sanitized error summary and error code again instead of "Unknown error" (the 2.4.0 sanitization had stripped the detail the dialog rendered), an unfinished enrichment stage no longer rounds up to a misleading "100%", and the dialog's header, tabs, and action bars keep their size instead of being crushed by a long failure list.

### Security

- Refreshed every pinned base-image digest (`node:24-bookworm-slim`, `python:3.11-slim`, `python:3.12-slim`, `python:3.14-slim`, and the `denoland/deno:bin-2.9.5` binary stage) and added `apt-get upgrade` to every shipped image stage so published images always carry current Debian security updates even when the upstream base snapshot lags the security archive. The four Python sidecar images also uninstall pip after their hash-locked installs — pip is build-time tooling only, and its vendored dependencies were the images' last fixable scan findings. Together these clear the fixable HIGH-severity findings reported by Trivy image scanning; the handful of HIGH findings inside npm's own bundled dependencies remain until npm ships fixed bundles and are tracked in #671.

## [2.4.0] - 2026-08-21

### Added

- Explore Quick Start (except Shuffle All), Genre, and Decade tiles now open user-scoped generated playlists without autoplay. Reopening a tile returns its existing station playlist without rebuilding it. Station playlists stay out of web and Subsonic listings, while direct access remains available. Radio and ordinary edits share Playlist-first mutation ordering, and exhausted transient retries return a typed 503 response (#636).
- Per-peer federation health observability: bounded Prometheus sync, catalog, stream, authentication, lease, and quota metrics; an administrator health panel and API; persisted sync/error diagnostics; Grafana panels; and an example federation alert pack (#531).
- Search results now surface external discovery: all matching Last.fm artists render in an Artists section, external track matches render in a Songs to Discover section linking to artist pages, and an exact-name external match wins the Top result over a fuzzy library match (searching "Drake" no longer tops out at an owned "Nick Drake").
- External-track album resolution now discovers a MusicBrainz release group through bounded MusicBrainz, Last.fm, and Deezer fallbacks, exposes distinct miss and timeout results through the authenticated metadata API, and links remote TIDAL and YouTube Music tracks to albums while preserving normalized-title convergence. Existing album identities remain unchanged; canonical release-group MBIDs are stored only on newly created album rows (#644).
- Subsonic client guide (`docs/SUBSONIC_CLIENTS.md`): the mobile positioning statement, a per-feature compatibility matrix for Symfonium, Tempo, DSub2000, Ultrasonic, and play:Sub with per-release re-verification instructions, and the OpenSubsonic extension roadmap.
- Library Health dashboard read model and admin API (metadata gaps, analysis coverage, duplicate clusters, storage and quality analytics).
- Library Insights section on the Admin page: browsable panels for metadata gaps, analysis coverage with retry actions, report-only duplicate clusters, storage breakdown, and low-bitrate album detection.

### Deprecated

- `DISCOVERY_MODE=legacy` is deprecated, no longer receives fixes, and will be removed in a future release; unset `DISCOVERY_MODE` to migrate.

### Changed

- Provider-backed vibe embedding concurrency now accepts 1–32 workers. The Helm backend-worker defaults to two jobs per DCLAP replica, capped at 32, while Compose and AIO retain the single-job default.

### Fixed

- Federation cover-art lookups now reject placeholder and malformed release-group identities before Cover Art Archive or MusicBrainz access, preserve usable persisted covers before routing peer-owned misses through the federation proxy, clear stale native-cover state without redirect cycles or concurrent-cover loss, advertise proxyable peer art to Subsonic clients, and exclude peer albums from local cover enrichment (#680).
- Administrative user deletion now reserves the target with a durable deletion marker, fences new Listen Together memberships, and reconciles committed endings and departures through retry-safe publication and identity-based socket eviction on every backend replica before a guarded final delete. The cleanup replica evicts local socket and manager membership state directly, including when cluster sync is disabled, while each cluster (re)subscription audits its connected sockets against exact `(groupId, userId)` PostgreSQL membership pairs in 100-pair batches. Reconnect flaps coalesce into one active audit and one trailing rerun, and a timed-out non-cancelable Prisma batch retains that single-flight slot until it settles. Historical associations and a final all-user sweep revoke remote-only sockets even when local memory and Redis no longer show membership. One shared abortable deadline bounds collection, locks, reconciliation, and publication, abandons late idempotent effects, releases admission promptly, and prevents post-abort stages from overlapping a retry. Fenced socket mutations now treat a missing authoritative Redis snapshot as an ended group, reject malformed nested snapshots as retryable without poisoning local authority, and recheck the acting user's durable deletion marker inside the acquired lock before hydration. Marked users are revoked from stale connected sockets and local manager state before any mutation can republish them. Cleanup keyset pagination retains rows after earlier pages leave the mutating predicate. During a mixed-version backend window, admin user deletion retains pre-upgrade semantics until all pods run the new version (#667).
- Remote-only liked albums now load with user-scoped, canonical-deduplicated provider tracks, preserve tiddl-native TIDAL and YouTube artwork in playback, expose download/search controls only for real release-group MBIDs, and omit unsupported album-wide preference actions (#666, #665).
- Explore provider-backed sections now report initial-load failures in place without hiding retained data or triggering the global degraded-results banner, while library-backed failures—including radio genres and decades—retain the banner and Retry action. Provider preferences fail closed when settings are unavailable. The YouTube Music sidecar also shares one cancellation-safe library-playlists task per user and response shape, negative-caches upstream HTTP 400 failures per request shape for 10 minutes by default, invalidates old credential-era cache and flight state after credential restore, replacement, or removal, bounds provider transport calls, and drains its dedicated executor during shutdown. The backend preserves sanitized library-playlist 503/504 responses across the sidecar boundary.
- Listen Together group mutations now allocate and revalidate renewable fenced leases atomically, reject new HTTP and socket mutations through one command-owned shutdown admission gate, revalidate membership across socket attachment, preserve Redis and PostgreSQL snapshot version/time monotonicity, classify post-effect publication failures as non-retryable, reject stale or duplicate cluster events before observable emission through durable Redis authority, expire and evict local replay watermarks, coalesce cancellable bounded availability work without stale queue blockage, and bound ready-gate and publication retries with jittered deadlines. PostgreSQL membership transactions now validate the live lease immediately before advancing the durable group fence and again after their writes, so lease loss rolls back joins, departures, host transfers, and group endings. Membership snapshots and direct joined, left, presence, and revocation events carry an optional ordering version; new clients retain a per-group watermark, reject older membership state, accept version-less events until versioned authority is observed, and resync on later version-less membership events. During a mixed-version backend rollout, Listen Together coordination retains pre-upgrade unfenced semantics until all pods run the new version. Shutdown pauses now rehydrate and publish Redis authority under the group fence before PostgreSQL persistence, preserve DB-playing hydration normalization with a versioned pause, and abandon per-group lock waits inside the original drain deadline; cluster effects remain deferred through the post-compute authority check; direct membership fanout revalidates every irreversible stage; late ready-gate acquisition releases admission and local serialization before owner-token lease cleanup; and the monotonic drain deadline cannot renew after expiry. Startup now rejects rather than clamps unsafe lease timing and rejects invalid state-sync/store combinations (#662).
- YouTube Music playback works again under YouTube's SABR delivery enforcement: the sidecar now downloads complete tracks through yt-dlp's `web_safari` HLS path (with Deno-based JavaScript challenge solving) into a bounded least-recently-used local spool and serves player Range requests from the finished file, replacing progressive signed-URL proxying that YouTube no longer honors across range continuations. Concurrent requests for the same track share one download, and the spool is capped at 256 MiB by default (#651).
- Listen Together snapshot adoption now preserves members with live sockets on the receiving backend, removes only missing socketless members, reconciles one host from the persisted identity, restores that identity when a dropped host reconnects, serializes joins, reconnects, departures, and group termination, publishes only committed departure state across backend replicas, removes ended groups instead of recreating active snapshots, retries transient socket-join conflicts, keeps snapshot ordering watermarks monotonic across clock domains, and bounds cross-pod playback-time compensation to two seconds (#659).
- Listen Together membership mutations now capture live playback before committing, overlay only committed membership and host state, drain one shared per-group publication queue before unlocking, retry one transient post-commit publish failure, and emit membership-only or ended events when no authoritative snapshot exists. Exhausted reconnect rejoin attempts now request one bounded group resync while retaining error reporting (#661).
- Listen Together committed departures now remove omitted members exactly, revoke every remaining tab for the departed member, and transfer membership and host state across backend replicas without replacing playback. Revoked tabs receive a direct ordered notice before room removal and fully clear their client session, while publication retries skip completed membership stages instead of duplicating joined or left events. Snapshotless DB fallback joins emit presence-only updates, reconnects no longer duplicate joined events, and frontend resync acknowledgements time out within five seconds (#661).
- Listen Together hosts no longer skip ahead when their system clock runs ahead of the server: routine broadcast echoes do not position-correct the authoritative host, initial browser hydration adopts the compensated group position once, ready-gated starts resume a paused host without seeking, and reconnect reloads restore its captured local position. Follower latency compensation subtracts measured client-server clock offset, and the 5-second host heartbeat carries the group state version so the server discards stale position reports that would otherwise poison a just-started track. Version-less heartbeats from older clients keep their previous behavior.
- Backend database pool connections now enable TCP keepalive with a 10-second initial probe delay, which detects dead pooled connections sooner and reduces "Connection terminated unexpectedly" failures when connections cross NAT hops (NodePort services, firewalls, cross-cluster routing).
- Radio station cards on the /radio page now open generated playlists (like the Explore tiles) instead of instantly replacing the queue, covering dynamically generated genre and decade stations; Shuffle All keeps its instant-play behavior. The shared open flow lives in one helper used by both pages, decade stations outside the generated-playlist API's accepted range are no longer offered, and the hover play-button overlay is gone from station cards — a spinner shows only while a station opens.
- Library and audiobook metadata, local cover-art, and audio-stream handlers now run rate limiting before authentication and use exactly one surface-specific budget per request. Local covers retain a high-volume shared budget without weakening the original 500/minute in-memory protection on external browse image proxies. The backend also overrides vulnerable `deepmerge-ts` 7.1.5 with 8.0.0 (#647).
- Provider outages no longer rapid-skip or repeatedly restart the queue because fatal local and Listen Together failures share one consecutive-error breaker. Error-driven same-track restarts re-arm progress confirmation so genuine recovery resets the breaker, while fresh host or polling media, repeat changes, and explicit manual playback actions also reset it. Tripped followers ignore same-track heartbeats until one of those reset actions occurs.
- Orphan album and artist cleanup now uses independent 100-row transactions with explicit wait and execution budgets, so large or contended runs retain successful batches and continue after an isolated batch failure.
- Stale, unliked, unplayable TIDAL and YouTube Music rows now expire through bounded daily garbage collection without pinning empty albums or artists. Album deletion uses one album-first lock order, retries catalog-link drift in a fresh transaction up to three times, atomically claims every eligible discovery row linked to the same catalog album, rolls back every claimed state when retention wins, preserves content when any linked row is liked or moved, protects rolling-deploy unlinked likes, canonicalizes legacy discovery ownership, carries ownership across release-group MBID corrections without recreating unliked ownership, and writes orphan federation tombstones through one shared path. Active mappings, playlists, likes, recent plays, liked albums, and manual parent overrides remain retained; each run drains up to 5,000 rows per provider and follows scheduled or manual zero-page purges (#649).
- OpenSubsonic playlist replacement and update mutations now share the Playlist-first transaction lock with generated-radio regeneration, preventing concurrent edits from deadlocking, mixing contents, or producing duplicate sort positions.
- Artist Popular Tracks now preserve persisted local and federated preference IDs after provider enrichment and use the same canonical remote ID for playback and heart state, preventing likes from switching identity (#642).
- Orphan cleanup now preserves TIDAL- and YouTube Music-backed albums and artists across scheduled, library, and legacy-discovery cleanup paths, including provider links created concurrently with cleanup (#645).
- Audiobook series and library cover-art routes now preserve Express-decoded percent signs, encoded-looking sequences, and Unicode while retaining compatibility with legacy double-encoded route parameters (#632).
- Artist detail and discovery routes now preserve artist names with percent signs while retaining lookup compatibility for legacy double-encoded names (#632).
- Transient authentication-backend, rate-limit, network, and timeout failures no longer clear browser sessions when Explore triggers concurrent API requests; refresh retries now distinguish temporary unavailability from rejected credentials, apply bounded proactive backoff, discard outcomes and refuse to replay requests from earlier login sessions, and surface retryable partial-load failures in Explore. Dismissed partial-load notices stay dismissed when the same queries fail after a refetch and reappear when a different set of Explore queries fails (#635).
- Popular Artists cards (home and Explore) now open the artist page directly, matching the Related Artists behavior, instead of running a name search.
- Trending Community Playlists cards (home and Explore) no longer show a play-button overlay on hover; the cards only navigate to the playlist and never started playback.
- Vibe embedding queueing now runs alongside ordinary audio analysis and pauses only when the audio queue exceeds its 500-job high-water mark, preventing DCLAP replicas from starving during long analyzer runs.
- The vibe worker now reuses a dedicated blocking Redis connection per queue, applies bounded reconnect backoff, and closes the connection during worker shutdown instead of reconnecting for every job.
- Audio-analyzer reconciliation replicas now lock disjoint pending batches with `FOR UPDATE SKIP LOCKED` and claim each batch in the same transaction, preventing replicas from selecting identical work.
- Stream Info now renders for peer-library tracks, shows the peer's library name, recognizes scanner format labels, and retains peer provenance after playback restoration.
- Federation peer-health scrapes now bound PostgreSQL and Redis collection to five seconds, count and rate-limit warnings for collector failures, retain last-good samples with advancing sync lag during outages, expose never-synced consumers to freshness alerts without plotting epoch-scale dashboard lag, coalesce concurrent lease collection, keep timed-out collection single-flight until its underlying work settles, unref deadline timers, exclude revoked peers from metric series, document the 500-peer collection cap, and keep revoked, host-only, and consumer-only panel states direction-aware. Persisted federation diagnostics also redact common API credential forms and cannot mask an upstream stream error when either best-effort database update fails.
- The audio analyzer now reconnects to PostgreSQL after a server-side connection close instead of waiting for multiple worker failures, so loudness backfill jobs no longer spend retry budget on a stale connection.
- OpenSubsonic `stream` requests now honor `timeOffset` for transcoded audio with fast ffmpeg input seeking. Offset work bypasses the reusable track-and-quality cache, shares the global ffmpeg concurrency cap, uses interval-gated stale sweeping that excludes active temporary files, and cancels and cleans up when clients disconnect (#624).
- OpenSubsonic song and album responses now report the authenticated user's latest `played` timestamp across the shared browse, search, playlist, queue, bookmark, starred, discovery, and now-playing surfaces (#625).
- OpenSubsonic classic play queues now exchange `current` as a song ID and retain legacy integer saves. Classic and index-based queue reads return an empty queue object with required ownership/change metadata when no state exists and retain that metadata when populated. The separate `indexBasedQueue` endpoints use the `playQueueByIndex.currentIndex` wire contract, reject invalid indices with error 10, and remap persisted current state after invisible entries are filtered (#626).
- OpenSubsonic song lists now expose authenticated-user star timestamps, exact 1–5 ratings, non-zero play counts, and derivable bitrates; album payloads also project star timestamps and play counts without per-item queries.
- Classic Subsonic `getArtistInfo` and `getAlbumInfo` endpoints now share the ID3 metadata implementation while returning their required classic envelope keys; classic artist info resolves artist, album, or song IDs, and classic album info resolves album or song IDs while the `*2` variants remain strictly typed.
- OpenSubsonic `estimateContentLength` requests retain exact lengths for fully materialized local transcodes and never substitute an unsafe estimate for original or Range responses.
- Loudness backfill now accepts legacy queued jobs without revision-scoped attempt keys, summarizes compatibility handling once per batch, and applies track-scoped bounded retry budgets instead of flooding logs and skipping failure bookkeeping.
- DCLAP replicas now share one immutable 1,800-second decode cap without changing the established embedding-space identity; leftover `DCLAP_MAX_AUDIO_SECONDS` overrides are ignored with a warning.
- DCLAP inference now decodes bounded waveforms outside the model lock under a separate two-request limit, creates mel segments lazily during serialized inference, reserves queue capacity before executor submission, returns promptly after its 100-second audio budget, and leaves 15 seconds before the backend client abort.
- Retryable vibe-provider failures now persist a bounded retry not-before, keep provider `Retry-After` guidance between the attempt baseline and five minutes, suppress premature producer enqueue attempts, and remain subject to the existing three-attempt limit.
- Vibe worker status discovery now atomically prunes and returns at most 256 registry members, and one-time upgrade cleanup deletes the retired v2 Set registry without disturbing v3 status.
- Vibe-map builds now stay within their worker memory limit during database materialization, coordinate across backend replicas, and back off after failures instead of restarting on every browser poll.
- Federation catalog parsing now bounds forward-compatible unknown-key warning samples, preventing oversized peer envelopes from crashing or creating unbounded warning state.
- Volume leveling no longer steps audibly: mid-track gain changes (switching
  the mode, saving a new target, or a queue-context change) ramp over a short
  interval instead of jumping, and the player's mode/target preferences load
  as one snapshot with bounded retries, so a transient settings failure at
  startup no longer silently disables leveling until the page reloads.
- Library Health panel cache reads validate strict generation-bearing envelopes against the current Redis generation; unreadable or invalid generations, generation mismatches, and corrupt or stale-shaped payloads degrade to recomputation instead of serving stale data, blanking a panel, or hanging indefinitely.
- Library Health quality analytics now classify the scanner's installed-parser AIFF fallback labels, APE/Monkey's Audio, WavPack, and the lossy and lossless Matroska audio-codec families. New and rescanned tracks with missing codec metadata derive a stored label from the parser container or file extension before using the unknown-format fallback; existing rows keep their stored label because this release does not backfill them. Hybrid lossy WavPack remains an accepted report-only residual because the installed parser reports it as PCM. Analysis totals count every visible track with unknown statuses treated as pending, the storage summary reports the real artist count, and duplicate-cluster previews are capped at eight members while counts and sizes are computed from all loaded members and are exact within the loaded bound.
- Library Health cache invalidation now fails closed when Redis cannot advance its generation fence; a successful generation advance makes older envelopes unreadable and suppresses cache writes from older in-flight fills across backend replicas, while key deletion remains a best-effort optimization.
- Removed-track purge progress now mints a unique run ID when each root occurrence starts processing, persists it onto the job so retries reuse one owner, propagates it through continuations, and tolerates persisted legacy roots and old continuations. One-hour Redis leases, conditional refreshes that cannot recreate cleared owners, and arithmetic countdowns with periodic database corrections prevent reusable root job IDs and multi-page purges from corrupting live progress.
- Library Insights drill-downs no longer crash the Admin page: the metadata-gap Genres/Lyrics tabs and the analysis-coverage failure list read fields the API never returned, so expanding them with real data threw a client-side error. Gap tabs and the quality bitrate floor also fetch on selection now instead of requiring a separate Load press.
- Audio replacement and hash-unproven file changes now clear stale track loudness measurements. Album rollups recompute after removal, revival, rebind, reassignment, hard deletion, and same-hash duration corrections, with per-album locking keeping concurrent analyzer saves consistent; they exclude soft-removed tracks and clear when no active measurement remains. Same-hash revival retains its measurements because the audio is unchanged. Updated ReplayGain takes effect from the next playback of the track.
- Loudness backfill now retries transient analyzer failures through a jittered periodic sweep, atomically updates failure counters and their cooldowns, resets exhausted infrastructure-failure budgets after a cooldown, parks permanent content failures until the audio revision changes, expires superseded revision keys, and exposes bounded outcome counters.
- Transient playback recovery now resumes correctly after its automatic reload: the recovery listener was previously cancelled before it could restart playback, and a stale pre-failure position can no longer be restored before the track has made real startup progress.

### Security

- Federation requests now resolve and validate every peer address before each attempt, reject non-global IPv4 and IPv6 special-purpose ranges, and pin connections to validated addresses to prevent DNS-based SSRF and rebinding from receiving peer bearer tokens.
- OpenSubsonic trace logs now strip control characters and Unicode line separators, bound client-supplied fields, and keep form-posted credentials out of structured trace metadata.

### Removed

- The Tauri desktop integration: the `tauri-native` engine mode, the desktop auto-upgrade path, and the `@tauri-apps/*` dependencies. The discontinued desktop app never lived in this repository, and the integration was dead code in every shipping deployment; playback continues on the standard web engines.
- Segmented/DASH streaming: the Video.js engine, the `/api/streaming/v1` session surface, the session/segment/cache services, and the `SEGMENTED_*` and `LISTEN_TOGETHER_SEGMENTED_PLAYBACK_ENABLED` runtime settings. Removed settings are ignored; `STREAMING_ENGINE_MODE=videojs` is invalid and falls back to the default native engine.
- The `soundspan_transcode_cache_requests_total` metric, which was only emitted by the removed segmented-streaming service.

## [2.3.3] - 2026-08-18

### Added

- Added a pre-release scale smoke tier that checks production-volume PostgreSQL
  and Redis query paths plus 45-minute analyzer and DCLAP audio processing
  against real dependencies without extending per-merge verification.

### Changed

- Frontend component-test commands now fail fast with Node.js 24 upgrade
  guidance, and player hooks reject direct React Query imports that the harness
  cannot mock.
- Federation now tolerates fields from newer peers and only sends fields that
  each peer advertises it understands.

### Fixed

- Fixed the 2.3.2 audio-analyzer images failing to start because new loudness
  modules were missing from both the standalone and all-in-one images.

### Security

- Federation token encryption is now enforced through a dedicated cipher
  boundary with an automatic, idempotent startup backfill for plaintext rows,
  and outbound peer URLs reject literal localhost, private, loopback, and
  link-local addresses by default. Internal peer deployments can opt in with
  `FEDERATION_ALLOW_PRIVATE_PEERS=true`.
- Credential-guarding rate limiters now use bounded per-process memory windows
  during Redis outages instead of allowing unlimited authentication attempts.

## [2.3.2] - 2026-08-18

### Added

- Added the OpenSubsonic ReplayGain extension, a configurable server loudness
  target, and per-user normalization-mode groundwork. Web-player application
  lands next.
- **Volume leveling is now on by default.** The web player levels playback
  loudness using the analyzer's EBU R128 measurements: loud tracks are
  turned down toward the server target (default -18 LUFS) and quiet tracks
  get at most +3 dB of boost, never past their true-peak headroom, so
  nothing clips. The default `Automatic` mode preserves album dynamics when
  an album plays in order and levels per track in shuffle, radio, and mixed
  queues. Change or disable it per user under Settings -> Playback ->
  Volume leveling. Tracks without measurements play untouched until the
  background backfill measures them.

- The Subsonic-compatible `/rest` surface now accepts form-encoded POST
  requests (OpenSubsonic `formPost`), fixing playback with Music Assistant
  and other POST-first clients. Read endpoints route POST through a
  read-only allowlist; body parameters never override URL parameters and
  are never copied into loggable URLs. `getPodcasts`/`getNewestPodcasts`
  respond with empty compatibility stubs, album payloads carry a real
  `created` timestamp, and the `getOpenSubsonicExtensions` and
  `getAlbumInfo2` response envelopes now match the published spec.
- Existing libraries now backfill loudness measurements in the background
  without re-running audio analysis.
- Added per-track EBU R128 integrated loudness and true-peak measurement
  groundwork, album rollups, federation propagation, and coverage metrics;
  playback behavior is unchanged until a later rollout step.
- Added an admin control to immediately enqueue a hard purge of all
  soft-removed local tracks without waiting for the retention window.
- Added a Vibe entry to the main navigation (sidebar and mobile quick links)
  with an AI-blue glow accent, so the vibe map is reachable without going
  through a track's context menu.

### Changed

- Restructured the upgrade guides: UPGRADING.md sections are now grouped by
  release version with a plain-language index and AIO-Compose-first
  procedures, and the 2.0.0 guide explains which steps the AIO image handles
  automatically.
- The vibe map endpoint now answers immediately with a building status while
  the projection is computed in the background, and the map page shows build
  progress instead of timing out on first load.

### Deprecated

- The dedicated per-user "Subsonic password" is deprecated in favor of app
  passwords (Settings → Sign-in & Security). The settings field for it has
  been removed; existing Subsonic passwords keep authenticating token-mode
  clients until the legacy credential is removed in a future release.

### Fixed

- The DCLAP provider no longer exhausts memory on very long tracks because
  audio decoding is capped and mel segments stream through inference.
- Purge status no longer reports a purge as running when only the daily
  scheduled sweep is parked in the queue.
- The vibe map no longer fails permanently on memory-constrained deployments:
  the UMAP projection worker runs under an explicit heap ceiling
  (`VIBE_MAP_WORKER_MEMORY_MB`, default 512) and halves its track sample on
  out-of-memory instead of crashing. The projection cache is also scoped to
  the active embedding space, so a space cutover no longer serves the retired
  space's map for up to a day.
- The removed-track purge no longer stalls when a purged track is the only
  linkage of a TIDAL/YouTube track mapping: linkage-only mappings are deleted
  with the track instead of tripping the mapping table's requires-linkage
  constraint. The Library Health section now shows live purge progress
  (remaining count while the sweep runs) and surfaces a stopped purge's
  failure reason with a retry hint instead of failing silently.
- Modernized the Cache & Automation settings section: enrichment cards now
  share the app's status palette (success/warning/error plus the AI accent
  for background stages), a stage that finished with failures shows a
  warning state instead of a green check, the header pill names the analysis
  actually outstanding (audio, vibe embeddings, or both), Re-run and
  Re-enrich controls carry explanatory tooltips, and Re-enrich All asks for
  confirmation before starting an hours-long rebuild.
- Enrichment progress, failure counts, and completion no longer include
  soft-removed tracks, so cleared or purged tracks stop showing as failed
  analysis and the live status no longer sticks on "Processing podcasts"
  after a cycle. Retry Failed Analysis skips removed tracks instead of
  re-queueing files that no longer exist.

## [2.3.1] - 2026-08-18

### Added

### Changed

### Fixed

- Fixed embedding-space index checks so existing matching indexes are not
  rebuilt on every lifecycle tick.
- Fixed vibe worker status reads on large Redis keyspaces by using a bounded
  worker registry and removing expired entries.

## [2.3.0] - 2026-08-17

### Added

- The Helm chart now ships the DCLAP vibe provider component, disabled by
  default for opt-in embedding migrations.
- Added a DCLAP provider target to the default and analysis Docker Bake groups.
- Operators can now start a blue/green vibe embedding migration by pointing
  `VIBE_PROVIDER_URL` at a distinct provider space; Soundspan registers and
  backfills it, cuts over at configured coverage, retains the prior space's
  vectors during the grace period, and then cleans them. Before cutover, unset
  the provider to abandon the migration while the prior space remains active.
  Downgrading 2.3 database state to 2.2 images requires a pre-upgrade database
  backup and restore.
- Added read-only provider-fidelity validation tooling for real-library paired
  cosine, teacher-indexed neighbor overlap, text-query overlap, and inclusive
  same-space gate reports.
- Added a validated vibe-provider HTTP client for text search and
  vocabulary generation, with active-space vector checks and bounded metrics.
- Added backend-driven provider audio embedding behind `VIBE_PROVIDER_URL`,
  with bounded concurrency, graceful draining, status ownership, and
  active-space coverage metrics.
- Added a DCLAP student ONNX provider image with the provider v1
  HTTP contract, offline-vendored model/tokenizer artifacts, lazy idle unloading,
  upstream-matched audio preprocessing, and combined artifact identity.
- Added one-shot vibe-worker cleanup for the retired text-embedding stream,
  consumer group, heartbeat, and non-expiring legacy queue reservations.
- Added a scrape-time gauge for raw provider job depth in
  `audio:clap:queue`.
- Added a real-PostgreSQL integration suite for vibe registry migrations, ANN
  index lifecycle, statement timeouts, and retired-vector cleanup.
- Added starter Grafana panels for provider failures, migration coverage and
  failures, provider queue depth, and suppressed federation exports.
- Added Prometheus alert rules for absent or stale vibe-provider heartbeats,
  provider failures, stalled migrations, failed tracks, queue saturation,
  metrics collection errors, and suppressed federation exports.
- Added TTL-backed per-worker vibe migration and provider state to the system
  status API, with a minimal provider indicator in admin settings.
- Manual re-embed calls now leave automatic backfill headroom in the shared
  provider queue.

### Changed

- Federation embedding-space headers now require the additive canonical
  preprocessing hash whenever an identity tuple is present. The legacy window
  applies only to a fully absent tuple in the seeded teacher space. This
  tightens the unreleased 2.3 exchange contract; no 2.3 release used the prior
  hashless-tuple behavior.
- Vibe cutover now holds failure tails above the configured coverage
  tolerance unless operators explicitly acknowledge them with
  `VIBE_SPACE_CUTOVER_ALLOW_FAILED=true`.
- Embedding-space lifecycle selection now follows the currently configured
  provider and retires abandoned migrations after the configured grace period.
- Upgrade guidance now requires backend and worker Deployments to reach zero
  ready replicas before Helm migration, then restores their saved replica
  counts. It also covers reused values and Compose transition verification.
- Vibe migration coverage telemetry now exposes failed tracks at sampling and
  cutover, while retaining the actionable coverage denominator.
- Migrating-space vibe text scans and lifecycle coverage reads are now bounded
  by a statement timeout, candidate cap, existence query, and two-query sampler.
- Vibe provider registration now rejects preprocessing mismatches for an
  existing model tuple and records the configuration error.
- Federation embedding export now requires the peer to advertise
  embedding-space support once the active space is no longer the original
  teacher space, protecting pre-2.3 peers from storing incompatible vectors.
- During a vibe embedding-space migration, text search now embeds and queries
  in the provider's registered space, returning partial results that grow with
  the backfill instead of using the removed legacy analyzer stream.
- The AIO image now embeds the DCLAP ONNX provider as its vibe embedding
  engine, wired to the backend through `VIBE_PROVIDER_URL`.
- Enabling the Helm DCLAP provider now wires the backend to it automatically
  through `VIBE_PROVIDER_URL`. It replaces the removed torch analyzer while
  keeping the same opt-in default.
- DCLAP is now the default vibe embedding provider in Compose, and the backend
  and worker are wired to it through `VIBE_PROVIDER_URL`.
- Federation embedding sync now verifies the JSON-encoded
  `X-Soundspan-Embedding-Space` response header before storing peer vectors,
  while preserving strict catalog response bodies for released consumers.
- Vibe embeddings are now tracked against a versioned embedding-space registry.
- Confined vibe and analysis vector SQL to the track embedding service layer.
- Release-note generation now always includes the standing 2.0.0 upgrade path
  and accepts repeatable per-release `--upgrade-note` bullets.

### Removed

- Removed the orphaned `clapWorkers` system-settings column.
- Removed the backend's CLAP Redis-stream text-embedding integration and its
  analyzer-only callbacks, worker-control configuration, and detection signals.
- Removed the torch CLAP stack and 2.35 GB checkpoint download from the AIO
  image, substantially reducing its size; existing libraries migrate
  automatically through the backend's blue/green embedding-space migration.
- Deleted the standalone torch CLAP sidecar sources and removed its build,
  scan, test, type-check, dependency-update, and release-image CI coverage.
- Removed the `audioAnalyzerClap` Helm component, so the multi-GB torch image is
  no longer deployed. Libraries with the DCLAP provider enabled migrate
  automatically.

### Fixed

- Provider heartbeats now re-probe reachability each cycle, migration progress
  is visible in settings, coverage sampling is statement-time bounded, and Helm
  upgrade guidance waits for old backend and worker pods to be deleted.
- The legacy global ANN index is now dropped, so space-scoped vector queries
  cannot lose results through cross-space approximation.
- ANN indexes now build only after a space crosses a size floor, and the active
  lifecycle creates a missing index after backfill to heal fresh-install recall.
- Vibe vocabulary blending is now checked against the searched embedding-space
  identity; incompatible or legacy artifacts are skipped with bounded telemetry.
- Metrics endpoints now remain available when Redis-backed vibe queue-depth
  collection fails, while retaining the last successful sample.
- Legacy vibe Redis cleanup is deadline-bounded, restart-durable, safe across
  replica races, retries expired leases, atomically removes only non-expiring
  reservations, and records completion only after every bounded operation.
- Vibe invalidation now increments one generation CAS across manual rebuilds,
  full enrichment, replacement, and stale-claim recovery. Vector storage and
  claim completion share the same transaction, so stale workers cannot commit.
- Workers reject retired or cleaning embedding targets transactionally, then
  re-resolve and requeue once instead of failing the track.
- Active-space ANN indexes now use size bands and rebuild at most once per
  lifecycle tick when a space crosses a band boundary.
- Retired-space cleanup now uses a durable claim across batched vector deletion
  and concurrent ANN index removal, preventing cleanup from deleting vectors
  after a space is reactivated.
- Federation exports now resolve one embedding space per response and fetch
  vectors strictly from that space, preventing cutover-skewed headers and
  vectors.
- Historic vibe retry counts are reset on the first claim for a new target
  space, so migrated tracks receive the full provider retry budget.
- Provider 5xx availability failures now return 503 from vibe search, provider
  contract and space mismatches return 502, and timeouts remain 504.
- Helm accepts absent or null removed analyzer values while rejecting non-null
  legacy configuration.
- DCLAP tokenizer artifacts are byte-verified in both the standalone and AIO
  images.
- The Vibe UI now distinguishes provider-unavailable errors from transient
  provider timeouts.
- Force rebuilding vibe embeddings now preserves active-space vectors, and a
  durable space marker prevents wiped spaces from triggering fresh-install
  cutover behavior.
- Transient vibe-provider failures now receive bounded automatic retries, and
  malformed queue entries cannot demote completed or already-stored tracks.
- Stale vibe claims are now recovered independently of MusicCNN queue state.
- Helm now rejects removed `audioAnalyzerClap.*` values and the conflicting
  `vibeProviderDclap.env.DCLAP_HTTP_PORT` override instead of rendering a broken
  component. Chart releases now wait for the DCLAP provider image.
- Settings no longer shows the retired vibe embedding worker control, which
  targeted an endpoint removed with the torch CLAP analyzer.
- Updated the Vibe and onboarding guidance for the DCLAP provider and current
  analysis memory requirements.
- Provider-unavailable vibe text searches now return 503 while provider
  timeouts continue to return 504.
- Fresh installs with only a provider-backed vibe space now cut over
  immediately instead of stalling behind an active space with no vectors.
- The clap sidecar's embedding upsert now targets the composite
  `(track_id, space_id)` key; against the migrated schema its previous
  single-column conflict target failed every store.
- Fixed the local-profile Docker builds for both audio analyzer sidecars:
  their compose entries now build from the repository root, matching the
  root-relative paths their Dockerfiles have always used.
- Removed the torch CLAP analyzer Compose service and its configuration
  variables, so default installs no longer pull its multi-GB image. Existing
  libraries migrate automatically to the DCLAP embedding space.

### Fixed

- Fixed the local-profile Docker build for the MusicCNN audio analyzer by using
  the repository root, matching the root-relative paths its Dockerfile uses.
- The interface font (Montserrat) is now bundled with the app instead of
  being fetched from Google Fonts at build time, removing a network
  dependency from builds; rendering is unchanged.
- Hardened blue/green vibe migrations so completed post-cutover tails
  self-heal into the target space, text search stays in the active space,
  failed concurrent ANN indexes recover, terminal worker startup retries are
  rate-limited, and rollback stops retired-vector cleanup at the next batch
  boundary.

## [2.2.0] - 2026-08-16

### Added

- Added a blocking CI source-file-size guardrail with a 3,000-line hard cap,
  a frozen per-file baseline above 1,500 lines, and ratchet-down guidance after
  intentional splits. (#485)
- Added bearer-protected Prometheus metrics for backend HTTP traffic, Bull queue state, process resources, cache results, and federation sync outcomes, plus optional Helm ServiceMonitors and a starter Grafana dashboard. (#490)

### Changed

- Reverted the audio analyzer's essentia-tensorflow pin to dev1389, the newest
  build publishing CPython 3.11 wheels: the dev1438 bump never took effect
  because the Docker image installs from the lock, which correctly stayed on
  dev1389 (dev1438 ships CPython 3.14 wheels only). Dependabot now ignores
  essentia-tensorflow for this image until a cp311 build appears or the
  interpreter ceiling moves.
- Split the YouTube Music streamer sidecar into focused client, search, auth,
  streaming, library, download, browse, lifecycle, model, and runtime modules
  while preserving its `app:app` entrypoint and HTTP behavior. (#485)
- Documented the npm security-override lifecycle, removed obsolete backend and
  frontend overrides, and added an enforcement gate for dangling overrides with
  non-blocking warnings for shed candidates. (#492)
- Restructured the programmatic playlist service into focused generator modules without changing its public contract or mix behavior.
- Restructured the frontend audio playback orchestrator into focused policy modules and concern hooks without changing playback behavior.
- Restructured the Spotify import service into focused matching, preview, lifecycle, playlist-building, job-management, and pending-track modules without changing its public contract or import behavior. (#485)
- Restructured the authentication routes into per-concern modules without changing the `/api/auth` contract.
- Restructured the Subsonic-compatible routes into per-domain modules without changing the `/rest` contract.
- Restructured the Discover Weekly service into focused generation, recommendation, batch-lifecycle, persistence, and cleanup modules without changing its public contract.
- Documentation drift sweep: corrected environment/deployment/API references across the docs tree and refreshed the route, feature, and test indexes.
- Audiobook detail loads now serve validated sections and metadata from the local cache instead of fetching Audiobookshelf live. Sections are computed during sync when expanded Audiobookshelf data is available and backfilled lazily on first view for books synced before this change or from minified library listings. The retained `numChapters` column is superseded and no longer refreshed.

### Fixed

- Guarded every Python sidecar against Docker interpreter and uv lock-target
  drift, and documented the TensorFlow 2.15 wheel ceiling that keeps the
  Essentia analyzer on Python 3.11. (#494)
- Fixed broken audiobook navigation for books whose sparse or malformed Audiobookshelf chapter markers do not cover the runtime. Valid multi-file durations now produce named parts, while navigation stays hidden when the current single-file stream proxy cannot play those seek targets. (#487)
- Fixed multi-file audiobooks so playback continues past the first file and seeking works across file boundaries. (#495)
- Fixed broken audiobook navigation for books whose sparse or malformed Audiobookshelf chapter markers do not cover the runtime. Valid multi-file durations now produce named parts. (#487)
- Rate limits for security-sensitive endpoints are now enforced across backend
  replicas and survive backend restarts, while requests degrade open on Redis
  outages instead of failing or hanging. (#489)
- Reaped dead-peer HTTP connections with TCP keepalive, made origin keep-alive
  timeouts reverse-proxy safe, and kept Node's zero idle timeout so paused or
  backpressured streams remain unaffected. (#487)

### Removed

- Retired cookie-session authentication and its Redis store. JWT, API-key,
  Subsonic, and federation transports are unchanged; `SESSION_SECRET` remains
  required as the JWT signing fallback. (#491)
- Removed the never-documented `/api/spotify` endpoints, unused Spotify
  credential settings fields, and unused Link Device settings section. Spotify
  playlist imports through the generic `/api/import` flow are unaffected. (#484)

### Security

- Added a per-request nonce Content Security Policy to every Next-served page, including share pages and PWA navigations. The policy starts in report-only mode and can be enforced with `CSP_ENFORCE=true`; optimized SVG responses retain a separate script-blocking sandbox. (#486)
- Removed the ambient cookie credential surface from backend API
  authentication. (#491)
- Startup administrator password resets now invalidate outstanding access and
  refresh JWTs and clear the dedicated Subsonic password. (#491)

## [2.1.0] - 2026-08-16

### Added

- Added OIDC/SSO login with explicit `(provider, sub)` account links,
  local-password confirmation for email-hinted links, invite-gated account
  provisioning by default, and `OIDC_WEB_BASE_URL` support for same-site web/API
  origins on sibling subdomains or different ports.
- Added revocable `ssap_` app passwords for OpenSubsonic password and token
  authentication. Each secret is encrypted at rest and shown once.
- Added `LOCAL_LOGIN_ENABLED` so operators can hide local login after they
  verify OIDC. Startup rejects configurations that disable every login method.
- Added administrator visibility for SSO-linked and OIDC-only users.
- Added opt-in federated library sharing, disabled by default with
  `FEDERATION_ENABLED=false`:
    - Host instances expose a read-only `/api/federation/v1` manifest, catalog,
      delta, cover, and Range-streaming API through scoped, HMAC-protected peer
      credentials, short-lived pairing codes, and administrator lifecycle
      controls.
    - Consumer instances link peers, run bounded catalog sync and health jobs,
      materialize peer music with local-wins identity deduplication, and proxy
      covers and streams without exposing encrypted outbound tokens to browsers.
      `FEDERATION_SYNC_INTERVAL_MINUTES` controls sync scheduling (default `15`).
      Deleting a peer also permanently removes its mirrored catalog and any
      playlist items that reference those mirrored tracks.
    - Library, search, artist, album, playlist, queue, and now-playing surfaces
      show peer provenance, source filters, and offline state. Deduplicated peer
      copies stay hidden while the matching local track wins.
    - Federated tracks now participate in mixes, radio, recommendations,
      discovery, vibe/similarity, mood buckets, shuffle, Listen Together,
      metadata-based lyrics lookup, and Subsonic metadata/playlists/playback.
      Local-wins deduplication suppresses peer twins while their local winner is
      active. File analysis/enrichment, imports, acquisition/offline downloads,
      share links, and denormalized artist counts remain local-only.
    - Catalog sync carries optional analyzer feature columns with bounded wire
      validation. Complete non-Range peer streams use the consumer's existing
      transcode cache with concurrent-fill coalescing; Range misses pass through
      without partial caching, and audio-hash changes or peer deletion remove
      cached rows and files.
    - Federation-aware deletion cleanup writes track, album, and artist
      tombstones transactionally.
      `FEDERATION_TOMBSTONE_RETENTION_DAYS` controls retention (default `90`;
      minimum `3`).
    - Federation peers can now link bidirectionally as one `BOTH` row. Reciprocal
      pairing uses bounded callbacks and degrades to a working one-directional
      link with a warning when the callback fails. Inbound authentication and
      outbound health now have independent statuses. (#479)
    - Federation now includes podcast catalog listings and full audiobook
      mirrors. Podcast feeds remain native subscriptions and episodes are not
      mirrored. Federated audiobooks support list, detail, search, cover, Range
      streaming, and local progress without requiring Audiobookshelf on the
      consumer. The double proxy inherits the existing Audiobookshelf
      `media.tracks[0]` single-track limitation. Closes #477.
    - Federation peers now have per-peer duplicate visibility and nullable host
      stream caps. Distributed concurrent-stream admission returns typed `429`
      responses with retry guidance, bandwidth caps pace track and audiobook
      streams, and administrators can keyset-page and pin link/unlink dedup
      decisions or reset them to automatic matching. Closes #476.
- Removed library tracks are now retained for automatic revival when their
  files return. `TRACK_REMOVAL_RETENTION_DAYS` configures the retention window
  before the daily purge permanently deletes them (default `90`; `0` purges
  on the next cycle).
- Tracks now store tag-invariant audio hashes, MusicBrainz recording IDs, and
  ISRCs for durable identity matching. New and changed files populate these
  keys during scans, while a bounded resumable worker backfills existing
  libraries automatically.
- The dedicated backend worker image now bundles ffmpeg so scans and the
  audio-hash backfill can compute durable track identity hashes.
- The audio-hash backfill now also populates recording MBID and ISRC tag keys
  for existing unchanged tracks.
- Library Health now distinguishes and counts removed tracks that are pending
  retention purge, shows the configured retention window, and explains that a
  rescan restores a track when its file returns.
- The enrichment failures modal now provides confirmed, tab-specific “Retry
  all” actions for Audio Analysis and Vibe Embeddings failures.

### Changed

- Hardened OIDC and app-password credential mutations with interactive-auth
  checks, race-safe PostgreSQL advisory locks, secure `__Host-` flow cookies,
  and complete bounded app-password authentication scans.
- Administrator role editing now warns when OIDC role management can overwrite
  a linked user's manual role change at their next SSO login.
- Discover Weekly now rotates play-weighted seed artists deterministically each
  user-week and decays scores for artists featured in up to three of the prior
  six weeks.
- Subsonic `getRandomSongs` now uses artist-diversity weighted sampling, then
  tops up from remaining candidates to preserve the requested response size.
- Score-ranked discovery and artist-radio selection now share the common artist
  cap primitive. Narrow artist-radio pools respect the hard artist-share ceiling
  and may return fewer tracks instead of using an uncapped refill.
- Federated audiobook mirror IDs now use the Node.js `randomUUID()` standard
  library API; the direct `@paralleldrive/cuid2` dependency was removed.
- Federation sync now batches per-page identity and local dedup reads, limits
  incremental artist-count recomputation to touched artists, and persists a
  full-sync page cursor. Resumed full syncs perform a fresh catalog-ID pass
  before cleanup so they converge with uninterrupted syncs. (#478)
- Search queries are now limited to 500 characters. Undeclared query
  parameters remain ignored for compatibility with existing callers.
- Library orphan cleanup deletes at most 10,000 albums and 10,000 artists per
  pass to bound each purge cycle.
- Soft-removed tracks retained for recovery no longer seed mixes, radio, or
  recommendations through play or like history.
- Library scans now soft-remove missing tracks instead of cascading immediate
  deletion. Same-path returns and cross-scan moves revive the original track
  row, including its playlists, likes, history, and analysis metadata.
- Library scans now preserve track IDs, playlists, likes, play history, and
  existing analysis when files move, rename, or are retagged. Replacing audio
  at the same path or matching a moved quality upgrade re-queues audio and
  vibe analysis and invalidates embeddings and transcoded cache files.
- Removed playlist items now use a muted, greyed treatment with a restore-file
  tooltip, while other unavailable-provider items keep their existing warning
  treatment.

### Fixed

- OIDC browser flows now bind callback and one-time hand-off tokens to the
  initiating browser, count redirect responses against rate limits, serialize
  role demotion and identity unlink guards, enforce one identity per provider
  for each user, and preserve the original ten-minute expiry across link and
  invite retries.
- Federation pairing now denies reciprocal library sharing by default. The
  consumer sends callback credentials and upgrades to `BOTH` only when an
  administrator explicitly selects bidirectional sharing.
- Federated stream cache fills now accept only complete status-200 responses,
  bypass known oversized responses, enforce a remaining-capacity byte ceiling
  for unknown lengths, remove partial files after overflow or write failure,
  and retry capacity overflows as uncached streams.
- Subsonic playlist listing and item reads again include visible playlist
  tracks from discovery albums while retaining federated local-wins dedup
  suppression.
- Federation deltas now detect artist and album changes through maintained
  update timestamps, recover missing parent rows directly, reject expired
  cursors with a full resync, and anchor initial cursors to host time.
- Federation sync now rechecks deduplication when a matching local file arrives,
  reveals peer copies whose local winner was soft-removed, retries bounded jobs,
  and queues one follow-up when “sync now” overlaps an active run.
- Federation peer calls now cap JSON responses, release rejected stream bodies,
  preserve inbound status during credential rotation, reject duplicate links,
  and avoid logging failed offline plays.
- Soft-removed library tracks are now excluded from library, search, radio,
  recommendation, streaming, Subsonic, sharing, import-matching, and offline
  read surfaces. Playlists and play history retain removed entries as
  unplayable records, while Subsonic playlists omit them.
- Continue Listening and social now-listening no longer expose missing or
  soft-removed local tracks retained for possible revival.
- Background audio-analysis and vibe-embedding producers now use bounded,
  deduplicated Redis admission and leave queued tracks pending until an
  analyzer claims them. Queue wait time no longer consumes the processing
  timeout or creates false stale-processing failures during large library
  imports.
- Retrying all failed analyzer work now resets retry budgets and lets the
  bounded background producer drain the backlog instead of enqueueing every
  failed track at once. Selected vibe failures can also be retried correctly.
- Backend track-mapping reconciliation now reuses a normalized local-library
  index, yields between mapping attempts, and enforces configurable per-run
  row and time limits. The scheduler persists its continuation cursor in Redis
  so bounded runs advance across larger backlogs. Large unmatched backlogs no
  longer block worker readiness probes or Bull lock renewal indefinitely.

## [2.0.2] - 2026-08-13

### Added

### Changed

### Fixed

- M3U playlist import previews no longer fail with a 15-second timeout on
  large libraries. The frontend now gives the M3U preview the same 60-second
  window as URL imports. The backend now matches entries against a prebuilt
  library index instead of re-sorting and re-normalizing every library track
  for each playlist entry, so previews complete in a fraction of the old
  time.

## [2.0.1] - 2026-08-13

### Added

### Changed

### Fixed

- The CLAP analyzer image now ships `pgrep` so the Helm chart's default liveness and readiness probes work (#448).

## [2.0.0] - 2026-08-12

### Added

- Added an opt-in `SECRETS_DB_ONLY` flag (default `false`). When enabled, integration secrets (Last.fm, Fanart.tv, Lidarr, OpenAI, Deezer, Audiobookshelf API keys) are read exclusively from encrypted system settings — the `.env` fallback for those keys is ignored and the settings-driven `.env` sync omits them. Startup fails fast if the settings layer is not readable before services start. Default behavior is unchanged.
- Added repo-wide Prettier and EditorConfig conventions, applied through
  mechanical per-package formatting commits. The six formatting-only commits
  are excluded from blame through `.git-blame-ignore-revs`.
- Added a blocking Python quality gate for Ruff lint/format checks and mypy
  analysis across all four sidecars.

- CI visibility now includes a `Python Sidecar Tests` matrix job in
  `quality-visibility.yml`, running the `pytest` suites for all four sidecars
  (tidal-downloader, ytmusic-streamer, audio-analyzer, and audio-analyzer-clap),
  including their internal-auth and security coverage, on every pull request.
  A new root `npm run verify:python` command runs the four suites locally, and
  both analyzer sidecars now have dedicated `requirements-test.txt` manifests.

### Changed

- API-key settings now show each key's expiry date with expired and
  expiring-soon badges, while API-key, linked-device, and two-factor setup
  actions surface interactive-session step-up failures inline.
- Consolidated component network calls behind the frontend API layer and added
  a boundary ratchet that prevents new direct `fetch()` calls in frontend app,
  component, and feature modules.
- Mypy now runs in strict mode with enumerated, justified per-module exceptions;
  tidal-downloader and ytmusic-streamer are fully strict, including their tests.
- Consolidated environment configuration reads into the backend config module
  for 20 more production files; the config-boundary allowlist shrank from 39
  files to 19.
- Frontend TypeScript now compiles under strict mode.
- Renamed playback telemetry so log names match their emitters:
  `player.howler_startup` → `player.engine_startup`;
  `route.client.signal` / `[SegmentedStreaming.Trace]` →
  `playback.client.signal` / `[Playback.Trace]` for client signals; and
  `[SegmentedStreaming][Metric] client.signal` →
  `[Playback.Metric] client.signal`, with client-ingestion errors moving from
  the `[SegmentedStreaming]` scope to `[Playback]`. Genuinely segmented
  manifest, segment, session, and DASH lifecycle telemetry keeps its existing
  names.
- Split the library routes into named, per-resource sub-routers while preserving
  the `/api/library` mount surface and registration order, completing #124.
- Extracted the library route helpers into typed utility modules as the first
  stage of the `library.ts` decomposition (#124); behavior is unchanged.
- Retained the Python 3.11 Essentia analyzer platform matrix after reevaluating
  current PyPI artifacts: `essentia-tensorflow` 2.1b6.dev1389 remains the newest
  CPython 3.11 manylinux x86-64 build, while 2.1b6.dev1438 is CPython 3.14-only.
  Documented its embedded TensorFlow C 2.5.0 runtime separately from the locked
  TensorFlow 2.15.1 Python package and established a deterministic MusiCNN model
  load/inference baseline without changing analyzer or AIO dependency locks.
- The Rediscover daily mix now builds its candidates from a bounded, indexed
  pool (overplayed tracks excluded via a grouped play query, then a capped track
  fetch) instead of loading and counting plays for the entire track library on
  every cache miss.
- The Subsonic `getPlaylists` endpoint now computes playlist durations with a
  single query over playlist items instead of one aggregate query per playlist,
  removing an unbounded N+1 fan-out that could saturate the database connection
  pool for users with many playlists.
- Promoted the segmented-streaming session service's identity-guarded
  keyed-singleflight into a shared backend helper and rethreaded transcode
  caching, vibe calibration, and both the YouTube Music and TIDAL OAuth-restore
  paths onto it, unifying the short-TTL negative-cache policy for OAuth restores
  and bounding the YouTube Music library limit params.
- Widened the route-error leak ratchet to catch `String(err)`, bare `${err}`,
  `.toString()`, `.name`, `JSON.stringify(err)`, plural `.errors`, and Axios
  `.response.data` interpolation idioms outside logger calls.
- The ytmusic-streamer auth endpoints (`/auth/restore`, `/auth/clear`, and the
  device-code poll success path) now offload credential-file writes and removals
  to the asyncio thread pool, matching the sidecar's established
  `asyncio.to_thread` pattern for blocking work.
- Replaced the three source-scraping `audioAnalyzer*Contract` Jest suites with
  behavioral pytest coverage in `services/audio-analyzer/tests/` for queue claim
  alignment, process-pool crash recovery, stale-failure resolution, and
  TensorFlow-free model loading, plus a producer-side pre-claim assertion in the
  unified-enrichment Jest suite.

- Renamed the backend RSS parser service file to
  `backend/src/services/rssParser.ts` to match the repo-wide camelCase service
  naming convention; imports, tests, and the service index were updated with no
  behavior change.
- Route error responses for Soulseek direct download, enrichment metadata 404s,
  downloads interactive releases, and the YouTube age-restriction case now use
  the canonical single-field `{ error }` envelope; the secondary `message` key
  is removed from those error bodies (the frontend keys on `error`), and the
  admin clear-Lidarr-queue response now reports an error count instead of
  echoing raw Lidarr error strings.
- Browse, discover, and releases routes now share one bounded-integer query
  parser; `limit` and day-range query params are clamped to safe maximums
  (limit <= 100, day ranges <= 365) instead of accepting unbounded values.
- Worker, background-processor, file-logger, middleware, and remaining frontend
  logging now uses the shared scoped `logger.child` helpers instead of ad-hoc
  `[bracket-tag]` message prefixes, so log scope is a structured field across
  tiers.
- Documented every CI gate in the AGENTS.md CI-gates table (adding the Python
  Quality, Enforcement Gates, and Backend/Frontend Typecheck jobs) and added a
  `verify:ci` npm script that reproduces all gates locally, including the Python
  ruff/mypy and sidecar-pytest gates that `npm run verify` omits.
- Lowered the enforced frontend ESLint warning budget from 244 to 183 and made
  timer-dependent frontend tests deterministic instead of waiting on real-time
  sleeps.
- Made the hardcoded-hex baseline (130), per-file route-error canonicalization
  baselines, OpenAPI route synchronization, and repository-wide Prettier/Ruff
  format checks blocking CI enforcement gates.

- **Frontend audio orchestrator decomposition (first increment).** The
  `AudioPlaybackOrchestrator` no longer reads the deprecated composite
  `useAudioPlayback()` context; its body now subscribes only to
  `usePlaybackStatus()`. The high-frequency playback-clock subscription is
  isolated into a new focused child component,
  `components/player/PlaybackProgressSnapshot`, which owns the
  `usePlaybackProgress()` read and keeps the orchestrator's trusted
  position/track-id snapshot refs in sync. As a result the orchestrator body no
  longer re-renders on every clock tick. Playback behavior is unchanged
  (verified by the existing orchestrator component suite plus a new render-count
  regression test).
- Frontend soundspan colors now have a centralized Tailwind v4 CSS-first
  `@theme` palette, with synchronized TypeScript tokens and contrast guards for
  accessible text and settings focus indicators.
- **Accessibility:** Raised low-contrast gray body text to the WCAG-AA gray-400
  floor, gave settings inputs a visible (>=3:1) brand focus ring, and added a
  ratchet guard against new hardcoded arbitrary-hex Tailwind classes.
- **Backend route-monolith decomposition (library, internal refactor).** The
  oversized `backend/src/routes/library.ts` (~8.3k lines) now delegates its
  service-shaped helper clusters to focused, individually testable modules under
  `backend/src/services/`: `libraryTrackPreferences.ts` (thumbs-up/down
  persistence, preference score maps, and response formatting),
  `libraryRadioBuilder.ts` (seeded multi-track radio building and artist-diversity
  selection), and `nativeCoverHealing.ts` (native album-cover path resolution and
  provider-chain cover healing). These are byte-for-byte pure moves — no route
  paths, methods, middleware, request/response shapes, status codes, or log
  messages change. A new characterization test
  (`backend/src/routes/__tests__/libraryRouteTable.test.ts`) snapshots the
  library router's path+method+middleware surface to guard the refactor, and the
  existing `apiEntrypointRuntime` mount-contract test continues to pass unchanged.
- **Frontend API client split into cohesive domain modules.** The 3,700-line
  single-class `frontend/lib/api.ts` monolith is decomposed into an abstract
  `ApiClientCore` (`frontend/lib/api/core.ts`, holding the token/URL/`request`
  plumbing) plus per-domain mixin modules under `frontend/lib/api/` (library,
  playlists, media, recommendations, plays, settings, connectors, auth,
  downloads, imports, discover, notifications, audiobooks, podcasts, soulseek,
  enrichment, metadata, vibe, ytmusic, youtube, tidal, listen-groups). `api.ts`
  is now a thin facade (~390 lines) that composes the mixins, re-exports the
  shared response types, and exports the `api` singleton, so every consumer
  keeps calling `api.<method>()` unchanged. No behavior, endpoint, or signature
  changes. A characterization test pins the public method surface. The
  `useJobStatus` hook's job-failure value is now typed at the boundary
  (`getScanStatus` returns `result` as `Record<string, unknown>` instead of the
  `any` alias) and narrowed to a string via a tested `resolveJobFailureMessage`
  helper before reaching `onError(string)`.
- **Backend error-response canonicalization (developer-facing standard + first
  exemplars).** The canonical route error contract is now documented in
  `backend/src/routes/README.md`: async handlers wrap in `asyncHandler`,
  deliberate client errors use `sendRouteError(res, status, message)`, and
  unexpected/internal failures are logged once and returned via
  `sendInternalRouteError` (or a thrown `AppError`) so every error body is the
  single-field `{ "error": string }` envelope (`AppError` additionally carries
  `code`/`category`). `routes/vibe.ts` and `routes/notifications.ts` are
  retrofitted as the reference exemplars, and `routes/vibeJourneyRequest.ts` now
  validates with `zod` instead of a bespoke helper pattern. Status codes and
  error messages are unchanged except for the two client-visible field removals
  noted below. A ratcheting CI check
  (`npm run check:error-canon`,
  `scripts/ci/check-route-error-canon.mjs`) freezes the current per-file count of
  ad-hoc `res.status(500).json(...)` literals and fails the build if any route
  file introduces new ones — canonicalize a route and lower its baseline; new
  route files start at a baseline of zero.
- **Minor API change (self-consumed vibe endpoints):** two error responses drop
  their secondary `message` field to conform to the `{ error }` envelope —
  `GET /api/vibe/similar/:trackId` (404 "No similar tracks found") and
  `POST /api/vibe/search` (504 "Text embedding service unavailable"). The
  `error` string and HTTP status are unchanged; the frontend reads only `error`,
  so no client action is required.

- Frontend playback context split for playback re-render hygiene: the single
  `AudioPlaybackContext` is now served as two contexts by the same
  `AudioPlaybackProvider` — a high-frequency progress context (`currentTime`,
  read via the new `usePlaybackProgress()` hook) and a low-frequency status
  context (`isPlaying`, `duration`, `streamProfile`, seek/buffer flags, and all
  setters, read via the new `usePlaybackStatus()` hook). Status-only consumers
  (the album/playlist/discover pages, `LibraryTracksList`, and the playback
  quality badge) were migrated to `usePlaybackStatus()` so they no longer
  re-render on every ~1 Hz clock tick during playback. `useAudioPlayback()` is
  retained unchanged as a deprecated composite (same shape, same referential
  stability, same out-of-provider error) for the remaining consumers; no
  playback behavior changed. Prefer the two granular hooks going forward.
- The artist page's Start Radio action now uses the in-app confirmation dialog
  before adding tracks to a Listen Together group's shared queue, instead of the
  native browser confirmation prompt.
- Discover settings now uses the in-app confirmation dialog when clearing the
  Discovery playlist instead of the native browser confirmation prompt.
- Removed seven unused frontend API client methods (`testNzbget`,
  `testQbittorrent`, `testListenNotes`, `testDeezer`, `trackPlayback`,
  `getPodcastEpisode`, and `getSlskdDownloads`) that targeted non-existent
  backend routes. The onboarding page now checks status through the shared API
  boundary (`api.getOnboardingStatus`) instead of calling `fetch` directly.
- Enrichment `GET /api/enrichment/status` now returns a complete zeroed
  `EnrichmentState` when idle instead of a partial object, and the frontend
  `enrichmentApi.getStatus` return type is now non-null.
- Media-source contract: the hand-copied `local`/`tidal`/`youtube`/`youtube-direct`
  source unions scattered across the frontend and backend now derive from
  `CanonicalMediaSource` in `@soundspan/media-metadata-contract` instead of being
  re-typed by hand. Two documented derived types were added —
  `RemoteMediaSource` (`Exclude<CanonicalMediaSource, "local">`, for stream-source
  hints) and `ResolvedMediaSource` (`Exclude<CanonicalMediaSource, "youtube-direct">`,
  for resolved/origin sources, since `youtube-direct` is a container variant of
  `youtube` and never an independent resolution target) — and every exported symbol
  in the contract package is now documented. No allowed string value changed and
  there is no runtime behavior change; this only removes drift risk between the
  copies. Consumers updated: `trackRef.ts`, `audio-state-context.tsx`,
  `listen-together-socket.ts`, `api.ts` (annotations only), `listenTogetherManager.ts`,
  `listenTogetherResolution.ts`, and `playlistImportService.ts`.
- Helm chart: the individual-mode audio-analyzer and CLAP-analyzer Deployments
  now have liveness/readiness probes (exec `pgrep`, mirroring the compose
  healthcheck), closing the compose/chart probe-parity gap. Both are
  configurable via `audioAnalyzer.livenessProbe`/`readinessProbe` and the CLAP
  equivalents (set to `null` to disable).
- Helm chart: `aio.gpu.enabled`, `audioAnalyzer.gpu.enabled`, and
  `audioAnalyzerClap.gpu.enabled` are now wired — previously no-ops. When
  enabled they add an `nvidia.com/gpu: <gpu.count>` resource limit (default 1)
  and an optional pod `runtimeClassName` (`gpu.runtimeClassName`) for clusters
  requiring a non-default GPU runtime. Requires the NVIDIA device plugin.
- Helm chart: the AIO default memory request/limit was raised from `1Gi`/`4Gi`
  to `2Gi`/`8Gi`. The AIO image bundles the backend, frontend, Postgres, Redis,
  and (by default) the Essentia + CLAP analyzers in one container, whose models
  alone peak well above the old 4Gi ceiling.
- Helm chart: the frontend pod now runs as UID/GID `1001` (the published image's
  `nextjs` user) via a `frontend.podSecurityContext` override merged over the
  chart-wide `1000`, fixing the UID/file-ownership mismatch until the image is
  realigned.
- Frontend (refactor slice P25, frontend-dedup): mechanical duplication
  collapse across the frontend, no user-visible behavior change.
    - YouTube Music account linking (`YouTubeMusicSection`) now uses the shared
      `useDeviceAuthPolling` hook instead of a third hand-rolled device-code
      polling/expiry/countdown state machine, matching the Tidal sections. This
      inherits the hook's bounded, race-safe polling, tracked timers with
      deterministic cleanup, and generation-guarded cancellation.
    - Extracted the duplicated device-code linking UI shared by the TIDAL and
      YouTube Music settings sections into one presentational component
      (`features/settings/components/ui/DeviceAuthLinkPanel`).
    - Extracted the copy-pasted Explore media card (square thumbnail + title +
      subtitle) into a shared `features/explore/components/BrowseCard`, adopted by
      the featured-shelves and mixes sections for both TIDAL and YouTube Music.
    - Consolidated nine local time/duration re-implementations onto
      `utils/formatTime`, adding a documented `formatRelativeTime` helper for the
      activity tabs (History, Notifications, Active Downloads).
    - Replaced index-based React keys with stable content-derived keys in
      `PreviewEpisodes` and `SyncedLyrics`.
- Backend: began consolidating scattered `process.env` reads behind the
  `backend/src/config.ts` boundary mandated by `AGENTS.md`. Added typed config
  sections (`jwtSecret`, `docsPublic`, `adminResetPassword`,
  `settingsDecryptFailClosed`, `ytmusicRegion`, `tidal`, `listenTogether`,
  `readiness`, `segmentedStreaming`, and an `audiobookshelf` getter) and migrated
  the streaming services (Tidal download/streaming sidecar URL and decrypt-fail-
  closed flag), the segmented-streaming session-token secret, the Audiobookshelf
  env fallback, and the API docs-public/admin-reset entrypoint gates to read from
  it. The segmented session token, `middleware/auth`, and these services now share
  the single `config.jwtSecret` derivation (`JWT_SECRET` else `SESSION_SECRET`)
  instead of re-deriving it independently. A new backend guard test enforces the
  boundary as a ratchet: only `config.ts`/`config/**` may read `process.env`
  (build-metadata `npm_package_version` excepted); every other reader must stay on
  an allowlist that can only shrink. No runtime behavior changed. Remaining
  subsystems (segmented-streaming, Listen Together socket, dependency-readiness,
  browse, and the `BACKEND_PROCESS_ROLE`/`worker.ts` split) remain on the
  allowlist and are tracked for follow-up migration.
- Backend: fixed a dead `config.audiobookshelf` block that read the unused
  `AUDIOBOOKSHELF_TOKEN` variable instead of the `AUDIOBOOKSHELF_API_KEY` the live
  Audiobookshelf service actually consumes; `AUDIOBOOKSHELF_TOKEN` (never read by
  any code path) is removed from the environment-variable reference.
- Digest-pinned all base images by `@sha256:` alongside their existing tags:
  the backend, frontend, tidal-downloader, ytmusic-streamer, and
  audio-analyzer-clap Dockerfiles plus the pgvector/redis images in
  `docker-compose.yml` and `docker-bake.json`. Dependabot's Docker ecosystem
  keeps the pins fresh.
- **BREAKING (frontend image runtime UID changed 1001 -> 1000):** the frontend
  production image now runs as the base Node image's built-in `node` user
  (UID/GID 1000), matching the chart's `runAsUser: 1000`. Existing `.next/cache`
  or other frontend volumes owned by UID 1001 must be re-chowned to 1000 (or
  recreated). See `docs/UPGRADING.md`.
- The backend `api-runtime` image now ships compiled JavaScript
  (`node dist/index.js`) with pruned production dependencies instead of the full
  development tree plus `tsx`; the entrypoint still runs
  `npx prisma migrate deploy` via a locally reinstalled Prisma CLI.
- Backend and frontend runtime artifacts now use `COPY --chown` instead of a
  duplicated recursive `chown -R /app` layer.
- Docs/contract sync (refactor slice): `AGENTS.md` now scopes the "no raw SQL"
  rule to the three query classes Prisma cannot express (pgvector similarity/ANN,
  PostgreSQL full-text search, and row/advisory locking) with a parameterized-only
  constraint, records that the Subsonic `/rest` surface is contract-documented in
  `docs/OPENSUBSONIC_COMPATIBILITY.md` instead of per-endpoint OpenAPI, documents
  the `logger.child` scope and file naming/placement conventions, deprecates the
  source-scraping `*Contract` test pattern, and indexes the `components/vibe`
  location as a recognized (owner-decision-pending) exception in
  `frontend/features/README.md`. The two trivially-expressible profile-picture
  presence checks in `routes/settings.ts` (`$queryRaw COUNT(*)` → `prisma.user.count`)
  and `routes/social.ts` (two `$queryRaw SELECT id` → `prisma.user.findMany`) were
  migrated to Prisma with no behavior change (the profile-picture blob is still not
  loaded).
- Backend: introduced a single consolidated, typed Lidarr HTTP client
  (`backend/src/services/lidarr/lidarrHttpClient.ts`) as the standard boundary
  for outbound Lidarr calls. It wraps one reusable axios instance with bounded
  reliability the previous scattered call-sites lacked: a consistent request
  timeout, capped exponential-backoff retries (idempotent methods and classified
  transient failures only — 408/425/429/5xx/network/timeout; `POST` is not
  retried unless explicitly opted in; `Retry-After` is honored and capped), a
  concurrency limiter, a typed `LidarrHttpError` (status/method/path/attempts/
  isTransient) that never leaks the API key or host, connection resolution from
  system settings with `.env` fallback and URL validation, and the shared
  logger. The discovery album-lifecycle deletion path now routes through this
  client; remaining Lidarr consumers (the `lidarr.ts` queue/history helper
  functions, `downloadQueue`, `simpleDownloadManager`, `discoverWeekly`, and the
  discover/system-settings/onboarding routes) will be migrated onto it
  incrementally to keep each change no-regression.
- AIO analyzer tuning from `aio.env` is now passed through to the MusicCNN and
  CLAP runtimes instead of being dropped or overwritten by supervisord defaults.
- AIO image build/startup hygiene: apt update/install steps are consolidated,
  and the redundant frontend `sleep 10` startup delay is removed.
- Removed the non-functional `HF_TOKEN` BuildKit secret path from the AIO and
  CLAP image builds; the public model download remains SHA-256 verified.
- Backend: moved six `@types/*` packages from production dependencies to
  devDependencies and removed `@types/speakeasy`, slimming the pruned worker
  image's production `node_modules`.
- Frontend: removed the deprecated `@types/dompurify` stub; `dompurify` 3.x and
  later ship their own type definitions.
- Backend: the 13 curated daily "vibe" mixes (Sad Girl Sundays, Main Character
  Energy, Villain Era, 3AM Thoughts, Hot Girl Walk, Rage Cleaning, Golden Hour,
  Shower Karaoke, In My Feelings, Midnight Drive, Romanticize Your Life, That
  Girl Era, Unhinged) are now data-driven: their filters, names, descriptions,
  colors, pool sizes, and weekday gates live in a single declarative catalog
  (`backend/src/services/curatedVibeMixDefinitions.ts`) consumed by one shared
  generator, replacing ~13 near-identical hardcoded methods (net −433 lines in
  `programmaticPlaylists.ts`). Behavior, mix ids/types, and the public
  `generate*` method surface are unchanged; artist-diversity selection is
  preserved.
- Audio analyzer batch-timeout retry semantics (analyzer reliability slice):
  when an analysis batch hits `BATCH_ANALYSIS_TIMEOUT_SECONDS`, tracks that
  never started running are now re-queued as `pending` WITHOUT consuming any
  retry budget, and tracks that were genuinely in flight fail non-permanently
  (consuming exactly one retry unit, retried up to `MAX_RETRIES`). Previously
  every unfinished track in a timed-out batch was failed permanently — a single
  slow batch could silently and irreversibly shrink the analyzed library.
  Results that completed just as the timeout fired are now drained and saved
  instead of being dropped.

### Fixed

- The release-notes generator now supports the Accessibility changelog section.
- The all-in-one image builds again by copying the Prisma config's database-URL
  helper into every stage that runs the Prisma CLI, with a static CI guard
  covering both backend Dockerfiles.
- Compose deployments now construct `DATABASE_URL` from `POSTGRES_*`
  components in-app with percent-encoded credentials, so passwords containing
  URL-reserved characters work; explicit `DATABASE_URL` still wins.
- Queue auto-advance no longer pauses itself right after the next track starts:
  the ready-state transition no longer erases the advance's play intent, the
  deferred-play path re-asserts it explicitly, and load/play-intent decisions
  are now visible in server telemetry.
- Queue auto-advance now recovers when the browser blocks the next track's
  playback start in a background or unfocused window, using bounded automatic
  retries plus a retry on window focus, with blocked and recovery-attempt states
  visible in server telemetry.
- Admin “Test connection” failures for Audiobookshelf, Fanart.tv, Last.fm,
  Soulseek, Spotify, and TIDAL no longer log the user out: upstream credential
  failures now return 502 instead of 401, and the web client only treats
  explicitly marked authentication responses as session expiry.
- Queue auto-advance no longer stalls at track boundaries: engine listeners
  remain attached across playback state changes so end events cannot be dropped,
  a one-shot watchdog advances tracks if an end event is ever lost, and
  end-handling telemetry is now visible server-side.
- Cover art (browse thumbnails, native library covers, podcast/audiobook covers)
  and segmented-streaming files no longer return 404 when the configured cache
  path contains a dot-segment directory such as `/music/.soundspan`.
- Fixed the native audio engine treating the browser's spec-mandated
  end-of-stream pause as unexpected, which intermittently froze queue
  auto-advance at track boundaries, especially in hidden tabs; the Howler path
  is unaffected.
- Podcast cover-art fetches are size-bounded to prevent resource exhaustion
  (#369).
- Playlist reorder rejects duplicate-amplified database transactions (#366).
- OAuth logout is fenced against an in-flight lazy credential restore for TIDAL
  and YouTube Music (#371).
- Published OpenAPI marks anonymous operations and documents the login response
  shapes (#370).
- Soulseek UI search has bounded admission, rate limits, and session/result caps
  (#376).

- Podcast feeds and enclosures are size-bounded to prevent authenticated
  resource exhaustion (#352).
- YouTube Music metadata extraction is bounded by an overall deadline and a
  socket timeout so stalled extractions cannot retain worker threads (#355).
- Expired TIDAL stream manifests are evicted from a bounded LRU cache instead of
  accumulating indefinitely (#354).
- Audiobook cover-art fetch failures now cancel the upstream response body,
  preventing connection-pool exhaustion (#357).
- Helm: the AIO deployment consumes chart-managed internal and PostgreSQL
  secrets, analyzer deployments omit unused PostgreSQL keys under an external
  DATABASE_URL, and application images support opt-in digest pinning (#358).
- Build tooling (contract TypeScript, analyzer pip) is pinned instead of
  resolved live at build time (#359).
- Generic import jobs run durably on the worker queue with startup recovery and
  deduplication instead of an API-local timer (#361).
- The queue-cleaner maintenance loop no longer runs inside API replicas; it is
  dispatched as a claimed worker job (#363).
- Published OpenAPI playlist and play schemas document the supported
  remote-media (TIDAL, YouTube, mixed-source itemIds) request contracts (#360).

- Helm: the AIO entrypoint Service now selects only its own component's pods,
  so enabling a streaming sidecar no longer routes app/ingress traffic to the
  internal sidecar port; the chart render check asserts Service selector
  isolation across components. (#348)
- CI now actually runs the Dockerfile digest-pin/hygiene suite and the AIO
  image-hardening pytest suite, which previously existed but were never
  invoked. (#349)
- Audio engines can now re-synthesize a missed end-of-track on tab refocus,
  and Howler's preloaded-track promotion no longer depends on
  background-throttled timers. (#338)
- Listen Together hosts no longer snap back to the start when their own
  ready-gate `play-at` broadcast arrives, cross-resolved queue items preserve
  mid-track position, and event-driven ready reports let backgrounded hosts
  pass the gate promptly. (#340)
- Listen Together ready-gate votes now survive cross-replica snapshot
  rehydration (track changes start when everyone is buffered instead of always
  waiting out the 8s timeout), and the server clamps virtual position to track
  duration with a boundary watchdog so a stalled host can no longer silently
  diverge from guests. (#341)
- Persisted playback snapshots now window the queue around the current position
  instead of truncating to the first 100 items, so restored sessions with large
  queues resume at the real track and keep auto-advancing. (#342)
- Access tokens now refresh proactively before expiry (with a refocus
  catch-up), so long listening sessions no longer bake expired credentials into
  stream URLs and stall at the next track load. (#343)
- The playback error breaker now half-opens after a 60s cooldown, probing one
  advance instead of halting playback permanently until reload. (#344)
- Listen Together followers now estimate client-server clock offset and
  skew-correct their synchronized start positions, so a fast client clock no
  longer clips track intros. (#345)
- Playback no longer permanently stops at track boundaries in background tabs:
  autoplay rejection is no longer treated as a fatal track error, refocusing
  completes a missed advance, and the consecutive-error breaker self-heals on
  return.
- Soulseek: public disconnect() now destroys the client and removes its error listener before dropping the reference, closing a socket/listener leak on reconnect cycles (sibling of #331).
- Promoted the backend LIKE-pattern escaper to the shared
  `backend/src/utils/likePattern.ts` utility and applied it to the multi-seed
  radio builder's genre-expansion fallback, where user-editable `%` and `_`
  characters previously acted as wildcards and could flood the radio queue; all
  genre LIKE sites now use an explicit `ESCAPE '\'` clause.
- Dedicated Redis BLPOP connection is now closed when its initial connect fails,
  instead of leaking a reconnecting client.
- Worker health-check interval is now captured, unref'd, and cleared during
  graceful shutdown.
- Bounded every `/api/library/radio` candidate-pool query (discovery, favorites
  fallback, decade, mood, workout, vibe genre/random fallbacks, and the
  all-library default) with `ORDER BY random() LIMIT` sampling in SQL instead of
  materializing the full matching track-id set into memory, and escaped `%`/`_`
  LIKE wildcards in the genre-radio value so a wildcard query value can no
  longer match the entire library.
- Soulseek forced disconnects now destroy the underlying slsk-client, closing
  its server, listen, and peer sockets, and remove the attached error listener
  before dropping the reference. Previously each search-failure or empty-search
  reconnect cycle orphaned open sockets and EventEmitter listeners in the
  long-running backend.
- Audiobook cover proxy routes now cancel non-success upstream response bodies
  so undici can promptly return their sockets to the connection pool.
- Clamp `GET /api/enrichment/failures` `limit`/`offset` through the shared bounded-int parser so oversized or non-numeric values can no longer trigger whole-table loads or Prisma 500s.
- Podcast background downloads now abort after 2 minutes of stream inactivity,
  preventing leaked file handles/sockets and permanently stuck "already
  downloading" episodes when a host stalls mid-transfer.
- Offloaded the public YouTube Music album, artist, and song browse calls from
  the ytmusic-streamer event loop and bounded them with a
  `YTMUSIC_BROWSE_TIMEOUT` deadline (default: 30 seconds), so a slow or hung
  upstream no longer freezes the sidecar and its health endpoint.
- Bounded the missing-track health-record writes in the scanner and file
  validator so an unavailable music mount no longer fans out one concurrent
  upsert per track and exhausts the worker database pool (hardens the #319
  scan-reconciliation path).

- `GET /api/library/tracks/:id/stream` no longer leaks an
  `AudioStreamingService` eviction timer when streaming fails, and the FFmpeg
  fallback reuses a single service instance.
- `/api/library/recently-listened`, `/api/homepage/genres`, and
  `/api/homepage/top-podcasts` now clamp their `limit` query parameter (invalid
  input falls back to the default), preventing NaN 500s, unbounded database
  reads, and unbounded Redis cache-key cardinality.
- Vibe text search now runs its blocking Redis response wait on a dedicated
  connection, so a slow CLAP sidecar cannot stall the shared Redis client used
  by sessions and caches.
- The CLAP analyzer's PostgreSQL connections now run in autocommit mode, so
  pgvector type registration, liveness checks, and idle-queue polls no longer
  leave sessions `idle in transaction` holding relation locks — previously such
  sessions could block schema migrations needing an `AccessExclusiveLock` on
  `Track`, queueing all later queries behind the migration and exhausting the
  backend connection pools during upgrades. (#224)
- Library scans now reconcile the database with disk: whether or not the
  admin "Allow library deletion" checkbox is enabled, a scanned track that is
  missing from disk is removed from the database, counted in the scan's
  removed total, and orphaned albums and artists are cleaned up. That checkbox
  only prevents deletion of tracks-on-disk via the UI. As a safeguard, a scan
  that finds zero audio files while the database still has tracks (for
  example an unmounted music volume) skips removal and keeps the flag-only
  Library Health behavior
  ([#309](https://github.com/BonzTM/soundspan/issues/309)).
- The ytmusic-streamer playlist endpoint's public-browse and auth-fallback
  paths, and the debug search endpoint, now offload blocking ytmusicapi calls
  to the asyncio thread pool instead of stalling the event loop, and batch
  search now rejects requests with more than 50 queries.
- Clamp `limit` query params on plays, downloads, and listening-state list
  endpoints via the shared bounded-int parser (previously unbounded;
  non-numeric values caused 500s).
- Audiobook cover downloads now cancel non-success response bodies, podcast
  iTunes subscription lookups now use the shared 10-second timeout, and the
  optional Lidarr service image is pinned to a release digest.
- Outbound image fetches (external image proxy and podcast cover cache) now
  cancel undici response bodies on non-success, redirect, and retry paths so
  pooled connections are released promptly instead of waiting for GC.
- TIDAL logout is now authoritative against an in-flight token refresh:
  `/user/auth/clear` serializes with the per-user refresh lock and a refresh
  aborts its re-insert if the session was cleared during its awaited calls, so
  `/user/auth/status` can no longer report authenticated after an explicit logout.
- The discovery generation logger now closes any previously open log stream
  when a new generation starts, fixing a latent file-descriptor leak.
- Subsonic getPlaylists (and the root directory/starred count paths) no longer
  hydrate every playlist item/track/album row (or album-id/track-duration rows)
  just to compute songCount/duration/coverArt — they now use bounded Prisma
  aggregates; response shapes unchanged.
- YT Music sidecar: the stream-URL and search caches (plus the per-user and public YTMusic client maps) are now guarded by locks — concurrent playback/search could previously hit "dictionary changed size during iteration" on the lock-free caches shared across worker threads, surfacing as intermittent 500s on stream extraction and search.
- TIDAL stream proxying now handles upstream stream errors after headers are
  sent instead of crashing the entire backend via an uncaught exception; a
  mid-playback sidecar disconnect now ends only that response.
- TIDAL sidecar: album downloads and browse endpoints no longer block the event
  loop — album metadata/pagination and browse-session creation now run in worker
  threads, keeping streaming, search, and health responsive during large operations.
- Podcast cover downloads now time out after 15 seconds so an unresponsive
  image host can no longer stall the cover-sync loops.
- Fixed the tidal-downloader stream-URL cache race where concurrent mutation
  during invalidation iteration could raise `RuntimeError` and abort
  stream/refresh requests.
- Playlists list endpoint no longer hydrates every track of every visible playlist: it now paginates (limit/offset, clamped) and returns a database-side track count plus a bounded cover-art preview per playlist.
- Remote media proxy streams for Tidal, YouTube, YouTube Music, and artist
  previews now destroy the upstream connection when the client disconnects,
  preventing connection-pool exhaustion during seek and skip operations.
- **Sidecar event-loop offload for OAuth onboarding and search.** The
  `tidal-downloader` (`/auth/device`, `/auth/token`, `/auth/refresh`, `/search`)
  and `ytmusic-streamer` (`/auth/device-code`, `/auth/device-code/poll`) async
  handlers called blocking third-party `tiddl`/`ytmusicapi` methods directly on
  the event loop. During device-code onboarding the poll endpoint runs every few
  seconds, so a blocking call there serialized concurrent onboarding and
  streaming across all users. Each blocking call is now wrapped in
  `asyncio.to_thread`, matching the existing offload pattern already used for the
  per-user refresh path.
- **Sidecar event-loop offload for per-user session restore.** The
  `tidal-downloader` `/user/auth/restore` handler and its `/auth/session`
  verification path called the blocking `tiddl` `get_session()` (and, on the
  expired-token branch, `AuthAPI().refresh_token()`) directly on the event loop,
  stalling all concurrent onboarding and streaming while a single user's
  credentials were restored. These calls are now wrapped in `asyncio.to_thread`,
  completing the Phase-D offload coverage for the sidecar's auth surface.
- Aligned the mypy type-check target (`python_version`) to Python 3.11 to match
  the repo floor (Ruff `py311` and the audio-analyzer `python:3.11-slim` pin), so
  type checks run against the oldest interpreter the sidecars use.
- Frontend Helm pod no longer runs as the stale UID 1001; the chart frontend
  override was removed so the pod inherits the chart-wide UID/GID 1000 pod
  security context, matching the realigned frontend image (`USER node`) and
  fixing `.next/cache` write failures in individual deployment mode.
- Fixed the tidal-downloader cross-thread race where browse-session builds on
  worker threads could mutate `_browse_sessions` during event-loop invalidation
  iteration, aborting session refresh, restore, or logout with `RuntimeError`;
  browse-session caches and per-user auth state are now lock-guarded like the
  stream-URL cache.

- Lidarr queue/history helper HTTP calls are now bounded. The module-level
  `cleanStuckDownloads`, `getRecentCompletedDownloads`, `getQueueCount`,
  `getQueue`, and `isDownloadActive` helpers in `backend/src/services/lidarr.ts`
  previously issued bare `axios` requests with no `timeout`, inheriting axios's
  unbounded default (`0`). Because `QueueCleaner.runCleanup` only reschedules its
  30s reconcile/clean loop after its awaits resolve, a single hung Lidarr call
  could stall the loop indefinitely. Each call now carries an explicit
  `timeout: 30000`, matching the class client on the same module.
- AIO image builds no longer fail while removing the base image's `node` user:
  `userdel` and `groupdel` are now conditional, and existing uid/gid 1000
  holders are renamed and reused instead of failing `groupadd` or `useradd`.
- OpenAPI contract sync: the generated spec (`GET /api/docs.json`, `/api/docs`)
  no longer advertises 24 phantom endpoints. The `@openapi` path keys for the
  API-key, auth (`login`/`me`), library-scan, listen-together, lyrics, mixes,
  and search routes were documented without the mounted `/api` prefix, so the
  spec published paths such as `/auth/login` and `/mixes` that 404 on the server
  while the real `/api/...` URLs went undocumented. The keys now match the
  mounted routes. `openapiSupplement.ts` — previously a shim that re-documented
  those same endpoints under their correct prefixes — is reduced to the only
  endpoints defined directly in `index.ts` with no route module (the
  `/health`, `/api/health` liveness/readiness probes and `/api/docs.json`).
  Documentation only; no runtime route behavior changed.
- OpenAPI `info.version` is no longer frozen at `1.0.0`; it now resolves from
  `backend/package.json` at load time (currently `1.9.0`) so the published
  contract tracks the shipping release.
- MetadataEditor's "Reset to Original" action now uses the in-app
  `ConfirmDialog` instead of the browser's native confirmation prompt.
- Frontend token refresh is now single-flight, so simultaneous 401 responses
  share one `/auth/refresh` request instead of racing refresh-token rotation
  and forcing a logout.
- Audio-state polling now detects expired sessions from HTTP 401 status without
  permanently stopping after a transient failure, and audiobook/podcast
  restore failures are logged instead of surfacing as unhandled rejections.
- Backend reliability hardening (no behavior change for healthy paths):
    - Remote-track backfill (`remoteTrackBackfillService`) no longer spins
      forever when an album title cannot be resolved. The previous re-query
      pagination re-fetched the same `albumId: null` rows on every iteration
      (latching `isRunning` and inflating the processed counter without bound);
      both the Tidal and YouTube Music phases now use id-cursor pagination so
      each row is visited at most once, backed by a fixed `MAX_BACKFILL_ITERATIONS`
      safety bound.
    - An invalid/typo'd `LOG_LEVEL` (e.g. `verbose`) no longer silently disables
      **all** logging. Unrecognized values now fall back to the environment
      default (`warn` in production, `debug` otherwise) and emit a one-time
      startup warning; explicit `LOG_LEVEL=silent` still silences output. Level
      matching is also hardened against prototype keys (`constructor`, `toString`).
    - The music-library scanner's recursive directory walk was replaced with a
      bounded iterative traversal: it caps depth at `MAX_SCAN_DEPTH` (64) and
      skips symbolic links, preventing stack overflows and symlink-cycle hangs on
      pathological trees.
    - Added request timeouts (`AbortSignal.timeout(15000)`) to the previously
      unbounded Audiobookshelf cover fetches in `audiobookCache`, the library
      cover-art proxy, and the audiobooks cover proxy, so a stalled upstream can
      no longer hang a worker or request indefinitely.
    - Untracked module-scope cleanup intervals (Soulseek search-session and
      failed-user pruning) are now `unref()`'d so they never keep the process or a
      Jest worker alive, and the worker scheduler / discover-processor ioredis
      lock clients now connect lazily under Jest to stop background reconnect
      loops from logging after test teardown.
- Removed dead backend code: the test-only `utils/discoverLogger.ts` logger
  monkey-patch and the unreferenced `workers/cleanupDiscovery.ts` and
  `workers/dataIntegrityCli.ts` CLIs (the data-integrity check runs on the
  worker scheduler; discovery cleanup runs via `staleJobCleanup`).
- Python sidecar (tidal-downloader, ytmusic-streamer) HTTP error responses now
  use the backend-wide `{"error": ...}` body shape instead of FastAPI's default
  `{"detail": ...}`; unhandled sidecar exceptions return a generic 500 without
  leaking internals, and nested error payloads (e.g. `age_restricted`) keep
  their existing fields. The Node backend only branches on status codes, so no
  backend change was needed.
- ytmusic-streamer stream proxying no longer leaks an httpx connection when the
  upstream Range request fails before streaming starts, and the `/yt/proxy`
  route no longer forwards upstream `Content-Length` (which crashed the ASGI
  app with an h11 protocol error whenever the CDN dropped a stream mid-read);
  both proxy routes now share one hardened range/full-proxy helper.
- tidal-downloader album-track pagination can no longer loop forever when the
  TIDAL API echoes a zero/missing page `limit`; the loop advances by the real
  page length under a fixed hard cap.
- ytmusic-streamer rate pacing is now genuinely thread-safe (a shared
  monotonic-clock pacer replaces a never-acquired asyncio.Lock and racy global
  timestamp), the in-memory stream/search caches are bounded
  (`YTMUSIC_STREAM_CACHE_MAX` / `YTMUSIC_SEARCH_CACHE_MAX`, default 1024, oldest
  evicted), and the two near-duplicate yt-dlp extraction paths were merged into
  one shared core.
- ytmusic-streamer route handlers no longer run blocking ytmusicapi network
  calls on the asyncio event loop (a slow YouTube call stalled every concurrent
  request); search, album/artist/song, library, charts, moods, home, browse,
  and playlist handlers now offload to worker threads.
- ytmusic-streamer stream-URL extraction now has an overall per-request
  deadline (`YTMUSIC_EXTRACT_TIMEOUT`, default 60s, HTTP 504 on expiry) and a
  configurable yt-dlp socket timeout (`YTMUSIC_YTDLP_SOCKET_TIMEOUT`, default
  20s) covering extraction and downloads, so a stalled extraction can no longer
  hang a request or strand its worker thread forever.
- The `audio-analyzer` sidecar now measures its own elapsed durations and
  scheduling intervals (idle-model-unload timeout, worker-resize debounce, DB
  reconciliation cadence, batch-rate logging) with `time.monotonic()` instead
  of wall-clock `time.time()`, so an NTP step or manual clock change can no
  longer prematurely unload models, mis-fire a resize, or corrupt the reported
  throughput. The cross-process `audio:worker:heartbeat` timestamp remains
  wall-clock epoch milliseconds by design.
- `scripts/k8s-rollout-slo-check.sh` sampled SLO warning logs from only one pod
  per Deployment (`kubectl logs deploy/...`), so reconnect/scheduler SLO
  breaches emitted by other replicas in an HA deployment were missed and the
  gate could pass when it should fail. It now aggregates `--since` logs across
  every backend and backend-worker pod (by `app.kubernetes.io/component` label,
  with a name-prefix fallback).
- The three backend audio-analyzer source-contract suites
  (`audioAnalyzerQueueContract`, `audioAnalyzerPoolRecoveryContract`,
  `audioAnalyzerFailureResolutionContract`) were updated in step with the
  analyzer reliability refactor: the marker strings they scrape from
  `analyzer.py` moved into the new `_claim_tracks_for_processing` /
  `_consume_batch_results` helpers and the module-level
  `_RESOLVE_AUDIO_FAILURES_SQL` constant, so the tests now assert against
  those boundaries (and additionally prove `_save_results` executes the
  failure-resolution SQL).
- Audio analyzer sidecar no longer runs a PostgreSQL worker-count query at
  module import. Because the service uses multiprocessing spawn mode, every
  spawned worker process re-imported the module and re-executed that query;
  worker-count resolution now happens once, explicitly, at service startup in
  the parent process.
- CLAP sidecar idle monitor no longer leaks a new Redis connection pool on
  every idle-check iteration; it now reuses a single injected client that is
  deterministically closed on shutdown (as is the idle DB connection, which
  previously stayed open if the main loop exited via an exception).
- CLAP sidecar worker/text-embed/control daemon threads are now supervised:
  if any thread dies, the service logs a critical error, stops cleanly, and
  exits non-zero so the container orchestrator restarts it instead of leaving
  a zombie pod that consumes no work.
- CLAP model unload/inference race fixed: idle unloading and embedding
  inference now serialize on one re-entrant lock, and embedding calls reload
  the model under that lock if an idle unload wins the race — previously the
  race raised mid-call, spuriously failing the track and burning its vibe
  retry budget.
- Python sidecars no longer use deprecated `datetime.utcnow()`; analyzer
  timestamps are timezone-aware UTC (`datetime.now(timezone.utc)`).
- Backend Jest suites no longer leave Redis's live reconnect loop running in
  test workers: `utils/redis.ts` skips its eager module-load connection under
  Jest, preventing `Cannot log after tests are done` noise and flakiness, while
  tests continue to cover the production eager-connect behavior.
- Backend Jest's default `maxWorkers` is now 2 instead of 8, matching the
  documented low-memory constraint and the existing explicit CI limit.
- Sidecar requirement-lock tests now assert that the Uvicorn manifest floor is
  at least the 0.52.0 security baseline instead of requiring that stale exact
  literal, so Dependabot floor increases such as 0.52.1 remain valid.
- Two orphaned frontend player tests now live under `frontend/tests/unit`, so
  `test:unit` and `test:coverage` discover them; the frontend unit suite now
  runs 845 tests.
- Frontend test-script globs are now quoted so Node's test runner consistently
  expands them instead of relying on partial shell expansion.
- `playwright.config.ts` no longer duplicates its environment fallback
  expressions.
- The predeploy logout E2E test now follows the deterministic User-menu path
  instead of conditionally discovering a logout element.
- `scripts/ci/backend-coverage-summary.mjs` now exits non-zero when
  `ENFORCE_COVERAGE_GATE=true` and the coverage summary is missing, closing the
  previous fail-open path.
- Frontend polling hygiene: album/track preview playback no longer resumes the
  main player over an active preview (a cleanup effect fired on every state
  change, also destroying cached preview audio elements), and both preview
  hooks now share one behavior — when a preview ends, errors, or unmounts, the
  main player resumes only if the preview paused it.
- TIDAL device-code authentication (both settings sections) now runs through a
  shared `useDeviceAuthPolling` hook: re-clicking authenticate no longer leaks
  the previous poll interval, the expiry timer is tracked and cleared on
  success/cancel/unmount, and code expiry surfaces its error message instead
  of being hidden by a stale-state closure.
- Download status polling no longer forks a permanent extra poll chain each
  time a `download-status-changed` event fires; all scheduling now flows
  through a single tracked timer. `addPendingDownload` no longer performs side
  effects inside its React state updater (StrictMode-safe).
- Raw `setInterval` pollers (feature flags, presence heartbeat, active listen
  sessions, job status, listen-together lobby discovery, device-link status)
  now pause while the tab is hidden and refresh once on return to visibility
  via a shared `useVisibilityGatedInterval` hook. The features provider also
  no longer double-fetches on tab return (duplicate `focus` +
  `visibilitychange` listeners). Presence heartbeats stop while a tab is
  hidden, so backgrounded tabs no longer report the user as actively present.
- Dev tooling: repaired the broken local compose files — `docker-compose.local.yml`'s
  `audio-analysis` profile pointed its analyzers' `depends_on` and connection URLs
  at nonexistent `postgres`/`redis` services (the services are
  `postgres-local`/`redis-local`), and the `docker-compose.dev.yml` compatibility
  shim's `extends` targets referenced the same stale names, so
  `docker compose config` failed for both. `scripts/dev-setup.sh` now runs under
  `set -euo pipefail`, resolves the repo root from its own location, checks for
  `nc` and `.env.example` before using them, and references the correct
  `postgres-local`/`redis-local` service names.
- TIDAL admin credentials no longer travel in sidecar URL query strings: the backend now sends the access token as `Authorization: Bearer <token>` and the user ID/country code as `x-tidal-user-id`/`x-tidal-country-code` headers for `POST /search`, `/download/track`, and `/download/album`. The TIDAL sidecar accepts both the new headers and legacy query parameters for this release, logging a deprecation warning when query credentials are used; query-parameter support will be removed in the next release. Requests without an access token now return **401** with `access_token required`.
- The TIDAL and YouTube Music FastAPI sidecars no longer expose internal exception text in HTTP responses. Client-facing errors now use short generic messages while full exception details and tracebacks remain in service logs; this also changes TIDAL album downloads' per-track `errors[].error` value to `Download failed`, with the root cause available in the TIDAL sidecar logs.
- YouTube Music OAuth credential files (`/data/oauth_<user>.json` and `/data/client_creds_<user>.json`) are now written with owner-only mode `0600`; the next write also tightens permissions on pre-existing files with looser modes.
- The YouTube Music streamer image no longer makes `/data` world-writable with `chmod 777`. A new entrypoint repairs `/data` ownership and drops from root to the `ytmusic` user for plain Docker/Compose starts, while explicitly non-root deployments continue directly under their configured user and rely on existing volume permissions such as the Helm chart's unchanged `runAsUser: 1000`/`fsGroup: 1000` security context.
- YouTube Music streamer requests now strictly validate 11-character `video_id` path parameters and reject malformed values with **400** `Invalid video_id`; `/song`, `/stream`, `/proxy`, and `/yt/proxy` also accept only case-insensitive `LOW`, `MEDIUM`, `HIGH`, or `LOSSLESS` quality values and reject others with **400** `Invalid quality`. Lowercase quality values sent by the backend are now honored instead of silently falling back to `HIGH`.

### Security

- Playlist import links now require canonical HTTP(S) URLs, and audiobook
  preflight responses now use the central deny-by-default CORS policy.
- Account-management, 2FA, Subsonic-credential, admin queue-dashboard, and
  playback-state sync routes now have route-level rate limiting; playback-state
  uses a generous dedicated tier for its high-frequency cadence, and invite
  codes use unbiased cryptographic random character selection.
- Hardened external-metadata escaping for Deezer and Spotify; Soulseek and
  Lidarr delimited-content stripping now uses a single-pass linear scanner
  instead of regex rescans, while search normalization uses linear regex forms.
- Cover-image storage operations validate IDs and contain all filesystem paths
  under the type-specific covers directory.
- Account-management, 2FA, and Subsonic-credential routes now have dedicated
  route-level rate limiting, and invite codes use unbiased cryptographic random
  character selection.
- Playlist pending-track operations are scoped to both the playlist and
  pending-track ids, closing a cross-user IDOR (#366).
- API-key management and MFA setup/enable/disable now require an interactive
  session (X-API-Key callers are rejected), and API keys expire after 90 days.
  **BREAKING:** API keys older than 90 days must be re-issued (#370).
- The global enrichment-failure API is admin-only and returns a redacted
  response without raw errors or filesystem paths (#368).
- Library deletion validates every persisted track path for MUSIC_PATH
  containment before removal (#365).
- TIDAL/Soulseek download destinations are validated to stay within MUSIC_PATH
  (#367).
- The split-stack Compose deployment requires an explicit PostgreSQL password.
  **BREAKING:** startup fails on the published default (#372).
- Backend transcoding no longer selects the bundled obsolete FFmpeg build
  (CVE-2021-30123); a patched system binary is used and a minimum version is
  enforced (#374).
- Helm PostgreSQL credentials are URL-encoded in DATABASE_URL and passed to SQL
  as safely quoted parameters (#375).
- .env writes fail closed on non-ENOENT read errors and honor explicit secret
  clears instead of leaving stale credentials on disk (#373).

- Shared-library download routes (create, release lookup, grab, keep-track) now
  require admin, and keep-track is scoped to the owning DiscoveryAlbum, closing
  an authorization gap and a cross-user IDOR (#351).
- The Spotify import session-log endpoint is admin-only and no longer returns
  server filesystem paths (#353).
- Podcast episode cache paths are containment-checked and ownership-verified
  before any filesystem access, closing a path-traversal arbitrary-file delete
  (#352).
- TIDAL download output-template paths are validated to stay within MUSIC_PATH
  (#354).
- Encryption and internal-auth secrets now require a 32-character minimum,
  validated fail-closed at startup. **BREAKING:** deployments configured with
  weak secrets must strengthen them before upgrading (#356).
- Resolved pre-existing code-scanning alerts: log format-string handling,
  MusicBrainz identifier path validation, and session-cookie CSRF hardening
  (#362).

- Subsonic JSONP callback parameters are now validated against a strict
  JavaScript identifier pattern, with a nosniff plain-JSON fallback for missing
  or invalid callbacks.
- Soulseek and single-file-organizer session-log entries no longer include raw
  library error text or absolute server paths (details stay in server logs),
  and the raw-error leak ratchet now also scans backend workers, jobs, and
  middleware with frozen baselines. (#347)
- Retry endpoints for Soulseek-backed downloads (playlist pending-track retry
  and download-job retry) are now admin-only, closing the authorization bypass
  around the #216 direct-download admin boundary.
- YouTube Music browse home, mood-playlists, and mixes 4xx responses no longer
  echo raw sidecar error details to clients; they return static messages while
  retaining status and detail in server logs. The route-error leak ratchet now
  also detects ternary-consequent leaks, plural `.details`, and identifiers
  ending in `Err`.
- Operator-supplied `JWT_SECRET` values must now contain at least 32 characters;
  deployments that omit it continue to use the validated `SESSION_SECRET`.
- `.env` settings sync now rejects any value containing a line break, closing
  an env-line injection where an app admin could append arbitrary environment
  variables to the deployment `.env`; Lidarr and Audiobookshelf URL settings
  are now validated as URLs at the API boundary.
- Enforced media-root containment through the shared `safeResolvePath` helper
  for segmented-streaming session creation, self-heal, and playback repair;
  library audio-info probes; file-validator checks; and artist/discovery
  deletion fallbacks. Traversal or absolute database paths now use each flow's
  existing 404 or skip behavior instead of reaching the filesystem or ffmpeg.
- Share-link single-track streaming now confines resolved media paths to the
  configured music directory, matching the ZIP download branch's traversal
  defense.
- With `SECRETS_DB_ONLY=true`, decrypted integration API keys are no longer written to the on-disk `.env` file by the settings sync, reducing plaintext secret exposure on the host filesystem. The flag is off by default; enabling it requires the database to be initialized and readable before backend/worker services start.
- Audiobook cover sync/download now routes Audiobookshelf cover paths through
  the shared cover-path allowlist, so a traversal-bearing item id can no longer
  pivot the admin-token fetch onto arbitrary ABS API paths.

- POST `/api/podcasts/subscribe` now validates `feedUrl`/`itunesId` with a Zod
  schema before any outbound fetch; a previously accepted malformed `feedUrl`
  or non-string `itunesId` now returns **400** instead of reaching the RSS fetch
  path.
- Added connect-time IP re-validation to the outbound SSRF guard, closing the
  DNS-rebinding time-of-check/time-of-use window for vetted outbound requests;
  the shared outbound policy now also blocks RFC 6598 CGNAT/shared address space
  (`100.64.0.0/10`) and RFC 2544 benchmarking space (`198.18.0.0/15`).
- Confined the Audiobookshelf cover-art proxy to the ABS `items/` resource
  namespace, closing an authenticated SSRF and admin-credential-reuse class.
  The library `cover-art` handler (both the `?url=` and `:id` branches) and the
  audiobooks `:id/cover` fallback concatenated a caller/DB-supplied path segment
  raw into `${audiobookshelfBaseUrl}/api/<path>` and fetched it with the stored
  admin API key; a `..` segment (WHATWG-URL normalized) let any authenticated
  non-admin user reach arbitrary Audiobookshelf admin-API endpoints such as
  `/api/me`. The proxy now rejects traversal (`..`), backslashes, leading
  slashes, and any path outside the `items/` namespace before issuing the
  outbound request, while still allowing operator-configured internal/LAN ABS
  hosts.
- Required authentication on the audiobook cover endpoint like the rest of the
  audiobooks API, and validated and contained the cover-cache fallback path,
  closing an unauthenticated arbitrary-image read and path traversal; existing
  frontend cover URLs already include `?token=`, so no client change was needed.
  The endpoint also now uses the shared image rate limiter and defers CORS
  headers to the app-level origin allowlist instead of reflecting the request
  origin with credentials.
- Stopped forwarding raw download-failure text to clients from the playlist
  pending-track retry session log and the notifications download-retry
  response (static messages; raw detail stays in the server log), and widened
  the route error-canon leak ratchet to also catch `.error`/`.detail`
  property values (e.g. `result.error`, `err.response?.data?.detail`) outside
  logger calls, freezing and documenting the pre-existing instances in the
  baseline.
- Closed an SSRF class on outbound image fetches: the Subsonic `getCoverArt`
  remote fetch and the enrichment image downloader now use the shared
  DNS-resolving outbound URL policy with per-hop redirect revalidation
  (blocking loopback/private/link-local/metadata targets and unsafe redirects),
  replacing a string-only host check that missed 169.254.0.0/16, most of
  127.0.0.0/8, IPv6 link-local/ULA, and numeric IP encodings.
- Pinned the remaining mutable GitHub Actions tags in
  `image-security-scanning.yml` (`actions/checkout`, `docker/login-action`,
  `github/codeql-action/upload-sarif`) and `compose-config-check.yml`
  (`actions/checkout`) to the repo-standard full commit SHAs.
- Sanitized playback-state 500 responses and persisted download-job errors so
  raw failure details remain server-log only, and restricted
  `POST /api/downloads/clear-lidarr-queue` to administrators.
- Capped batch TIDAL search requests at 50 queries and limited concurrent
  searches against each shared per-user TIDAL session to 5.
- Sanitized the TIDAL device-code poll 500 response to a static message (raw
  failure detail is now server-log only), widened the route error-canon leak
  ratchet to catch bare `err`/`e`/`ex` catch-variable leaks across routes and
  top-level services (freezing pre-existing instances in the baseline), and
  chunked TIDAL batch match-search calls to at most 25 queries per sidecar
  request.
- Sanitized the scan-queue failure message written to the client-readable Spotify
  import session log, keeping raw detail in the server log only, and widened the
  route error-canon leak ratchet to catch suffixed error identifiers
  (`scanError.message`, etc.) and `as`-cast property access, with new frozen,
  documented baselines for `auth.ts` (Zod validation detail) and `streaming.ts`
  (typed `SegmentedSessionError` messages).
- Stopped returning raw caught-error text to clients from the playlist
  pending-track retry path and podcast refresh-all: the retry handler wrote
  `error.message` into the session log (returned verbatim to any authenticated
  caller via `GET /api/spotify/import/session-log`) and into the stored
  `downloadJob.error` field (returned via `GET /api/downloads`), and
  `refreshAllPodcastFeeds` echoed per-feed `error.message` in the
  `POST /api/podcasts/refresh-all` response. All three now use static client
  messages with raw detail kept in server-side logs only, and the
  `check-route-error-canon` leak-ratchet baselines were lowered
  (`playlists.ts` 4→1, `podcasts.ts` 3→2); the remaining counts are
  server-side-only or code-owned validation text, documented in the checker.
- Closed a `discover.ts` follow-up gap left by the route error-disclosure
  hardening: the legacy `POST /api/discover/cleanup-lidarr` handler built a
  per-artist failure string via a template literal
  (`Failed to process ${name}: ${error.message}`) and returned it verbatim in
  the response `errors[]`, leaking raw axios/Lidarr/Prisma text (connection
  strings, hosts/ports, API-key-bearing URLs, 401 bodies) to any authenticated
  caller since the router is `requireAuthOrToken`, not admin-only. The handler
  now pushes a static `Failed to process <artist>` message, logs the raw detail
  server-side only, and guards non-`Error` throws. The `check-route-error-canon`
  leak ratchet was extended to also detect template-literal interpolations and
  intermediate-const assignments of `error.message`/`error.stack` (previously it
  only matched the `: error.message` object-property form), while exempting
  raw errors written to the server-side `logger`; `discover.ts` is ratcheted to
  zero and the newly surfaced pre-existing counts in `playlists`/`podcasts` are
  frozen as follow-up.
- Route error-message disclosure hardening (OWASP): the `discover`,
  `enrichment`, and `library` routers no longer echo raw caught-error text
  (`error.message` / `error.stack` / a `details` field carrying it) to clients.
  Every affected handler now returns a static, curated `{ error: "…" }` message
  and logs the raw error server-side only. This also fixes a latent bug in
  `enrichment.ts` where a non-object throw (e.g. `null`) made the catch block
  dereference `error.message` and throw again, leaving the request with no
  response. The `check-route-error-canon` CI script gains a second,
  independent ratchet that flags raw `error.message` / `error.stack` echoed
  into response bodies (baseline can only decrease); the three fixed routers
  are ratcheted to zero. Remaining routers with the pattern
  (`downloads`, `listenTogether`, `notifications`, `playbackState`,
  `playlists`, `podcasts`) are frozen at their current counts and tracked as
  follow-up.
- Digest-pinned the two remaining unpinned base images and closed the gap in the
  Dockerfile digest-pin ratchet. The root AIO `Dockerfile` (`node:24-bookworm-slim`)
  and `services/audio-analyzer/Dockerfile` (`python:3.11-slim`) were both unpinned
  and excluded from `scripts/ci/dockerfile-hygiene.test.mjs`, while every sibling
  service Dockerfile was pinned and gated. Both bases are now pinned by `@sha256:`
  (tag kept inline for dependabot), and both paths were added to the gate's
  `dockerfilePaths` so the ratchet enforces digest pinning across all repo
  Dockerfiles.
- Path containment on native audio streaming: the `GET /api/library/tracks/:id/stream`
  handler now resolves the DB-sourced `track.filePath` through `safeResolvePath`
  and returns `404 Track not available` when the resolved path escapes the
  configured music root (via `../` traversal or an absolute path), instead of
  joining it under the root with a bare `path.join`. The containment check runs
  once, before the streaming service is constructed, and covers both the primary
  and FFmpeg-fallback branches. This brings the route in line with the sibling
  Subsonic and share-link streaming paths, which already enforce containment.
- **Cover-art hardening (Subsonic dimensions change):** the OpenSubsonic
  `getCoverArt` endpoint no longer resizes with an inline `sharp` pipeline that
  dropped the shared service's guards. It now delegates to the hardened
  `coverArtResize` service, gaining the ~50MP decode ceiling (decompression-bomb
  protection) and `Accept: image/webp` format negotiation, and it snaps the
  requested `size` to the cover-art allowlist (`64/128/192/320/512/768`) instead
  of honouring arbitrary `16..2048` values. Requested sizes that fall between
  allowlist entries now return the next larger bounding box (e.g. `size=300`
  returns a 320px-bounded image); clients that display cover art scaled to their
  own layout are unaffected.
- At-rest secret hygiene for the `.env` sync: `writeEnvFile` now writes the
  secrets-bearing `.env` (which holds `SETTINGS_ENCRYPTION_KEY` and decrypted
  integration API keys) with owner-only `0600` permissions and **atomically**
  (write to a same-directory temp file, `chmod 0600`, then `rename` over the
  target, with the temp file cleaned up and the original error re-thrown on
  failure). Previously the file was created world-readable under the process
  umask and written in place, so a crash mid-write could leave a truncated
  secrets file. Nothing about which keys are synced changed.
- **BREAKING (Subsonic token-auth clients re-authenticate once):** the OpenSubsonic
  auth middleware no longer silently persists a user's **primary account
  password** as reversible ciphertext. Previously, a successful password-auth
  request stored `encrypt(accountPassword)` in `user.subsonicPassword` so that
  MD5 token auth would work — converting a bcrypt-only account password into a
  key-reversible value at rest. Password auth now authenticates via bcrypt and
  persists nothing. Subsonic **token** auth (`t`+`s`) validates against the
  dedicated per-user Subsonic secret set explicitly via
  `POST /api/auth/subsonic-password`. Changing the account password (self-service
  `POST /api/auth/change-password` and admin user updates) now also clears
  `subsonicPassword`. Clients using token auth with the account password must set
  a dedicated Subsonic password once, or switch to password auth. See
  `docs/UPGRADING.md`.
- Legacy (pre-GCM) at-rest decryption can now fail **closed** behind the opt-in
  `SETTINGS_DECRYPT_FAIL_CLOSED` flag. The legacy AES-256-CBC path previously
  returned unrecognized/plaintext values verbatim (fail-open passthrough),
  keeping unauthenticated ciphertext and plaintext-passthrough alive
  indefinitely. With the flag enabled, any stored value that is not an
  authenticated `v2:` envelope throws instead of being returned. The Tidal
  credential reader honours the same flag (it no longer falls back to using raw
  stored ciphertext as a bearer token when fail-closed). Enable the flag only
  after `GET /api/admin/secrets-status` reports zero legacy rows; authenticated
  `v2` ciphertext always fails closed regardless. See `docs/UPGRADING.md`.
- The standalone `audio-analyzer` (Essentia/MusiCNN) sidecar now builds on
  `python:3.11-slim` instead of EOL Ubuntu 20.04 / Python 3.8, restoring OS and
  interpreter security updates and satisfying the repo's Python 3.11+ contract
  (roadmap F51). Its hash-pinned `requirements.lock` was recompiled for Python
  3.11 and now shares the AIO image's TensorFlow 2.15.1 / essentia-tensorflow
  2.1b6.dev1389 / numpy 1.26.4 stack, so both analyzers produce identical model
  output; `essentia-tensorflow` is pinned exactly because it publishes only
  pre-release builds. The blocking pip-audit lane now audits this lock on Python
  3.11 with the TensorFlow 2.15 exception set (`docs/SECURITY.md`). No runtime
  behavior change; the analysis pipeline and MusiCNN classification heads are
  unchanged.
- Helm chart pod hardening: all chart-managed workloads now set
  `seccompProfile: RuntimeDefault`, drop all Linux capabilities on the
  application containers, and set `automountServiceAccountToken: false` (no
  chart workload calls the Kubernetes API). Postgres and Redis keep their
  existing user-switching entrypoints (seccomp added, capabilities untouched).
- Helm chart no longer renders third-party API keys/tokens (`LIDARR_API_KEY`,
  `AUDIOBOOKSHELF_TOKEN`, `LASTFM_API_KEY`, `FANART_API_KEY`, `OPENAI_API_KEY`)
  as plaintext `value:` env in pod specs. When the chart manages its own Secret
  (default), they are injected via `secretKeyRef` from that Secret. Deployments
  using `secrets.existingSecret` keep the legacy plaintext behavior for
  backward compatibility unless `secrets.apiKeysInExistingSecret=true`, which
  reads the keys from the existing Secret via `secretKeyRef`. See
  `docs/UPGRADING.md`.
- All-in-One (AIO) backend, frontend, and analyzer processes now run under
  supervisord as the fixed `soundspan` user (uid/gid 1000). Existing writable
  volume paths are chowned automatically on every boot; see
  `docs/UPGRADING.md` for bind-mount requirements.
- AIO backend `.env` and persisted master-secret files are now owner-only
  (`0600`, uid 1000), and `/data/secrets` is mode `0700`.
- AIO now honors operator-supplied `SESSION_SECRET`,
  `SETTINGS_ENCRYPTION_KEY`, and `INTERNAL_API_SECRET`, with precedence env →
  persisted file → generated value and write-through persistence. Published
  defaults and short `SESSION_SECRET` values fail startup; `docker-compose.aio.yml`
  now forwards all three secrets. See `docs/UPGRADING.md`.
- Embedded AIO Postgres now uses a generated or operator-supplied password
  persisted under `/data/secrets`, synchronizes existing databases
  automatically, listens only on loopback, and permits only loopback clients
  authenticated with `scram-sha-256`.
- AIO health checks now require both frontend health and backend readiness.
  Helm AIO pods use shared exec liveness/readiness probes plus a generous
  `startupProbe`, so backend or database failure is no longer reported healthy.
- Replaced the unmaintained `speakeasy` TOTP library (last released in 2016) on
  the 2FA path with actively maintained `otplib` v13 and its audited
  `@noble/hashes` and `@scure/base` cryptography. Existing enrolled 2FA secrets
  remain compatible: verification is still RFC 6238 TOTP over the same base32
  secrets with the same effective validity window (`epochTolerance: 60` seconds,
  equivalent to the former Speakeasy `window: 2`), verified by a behavioral test
  using real Speakeasy-generated tokens. Malformed tokens and secrets now fail
  closed with 401 responses, never 500 errors.
- Long-lived (30-day) refresh tokens carrying `type: "refresh"` were accepted
  anywhere an access token was, including Bearer headers, streaming `?token=`
  query parameters, and the Listen Together socket. JWT verification is now
  consolidated in a single `verifyAccessToken` accessor that pins HS256,
  requires a well-formed payload, and rejects any token carrying a `type` claim,
  while `/api/auth/refresh` continues to accept refresh tokens for exchange
  only.
- SSRF: podcast episode audio (stream + background download) is now validated by the DNS-resolving outbound-safety guard at fetch time, with every redirect hop re-validated (public CDN redirects and HTTP Range streaming preserved); attacker-controlled enclosure URLs can no longer reach private/loopback/link-local/metadata addresses.
- CORS: the authenticated podcast stream and cover routes no longer reflect an arbitrary request Origin together with credentials; credentialed CORS is owned solely by the allowlist-enforcing global middleware.
- **BREAKING (opt-out available):** CORS is now deny-by-default in production. Previously, when `ALLOWED_ORIGINS` was unset, the backend reflected ANY request origin with `credentials: true`, letting arbitrary websites make cookie-authenticated cross-origin requests. Now an unset allowlist denies cross-origin browser requests in production (same-origin deployments — the standard frontend-proxy setup — are unaffected; requests without an `Origin` header and development mode remain allowed). Restore the legacy behavior with `CORS_ALLOW_ALL=true`, or better, set `ALLOWED_ORIGINS` to your frontend origin(s). See `docs/UPGRADING.md`.
- **BREAKING (opt-out available):** the Lidarr webhook (`POST /api/webhooks/lidarr`) now fails closed. Previously, when no webhook secret was configured in System Settings, the endpoint accepted unauthenticated requests (which could drive download-state mutations and queue library scans). Now it rejects them with 401 until a secret is configured; `LIDARR_WEBHOOK_ALLOW_UNAUTHENTICATED=true` restores the legacy behavior for deployments that cannot set a secret yet. See `docs/UPGRADING.md`.
- Ending a Listen Together group now enforces host authorization even when the group is not hydrated in local memory (post-restart / multi-pod): `POST /api/listen-together/:groupId/end` verifies `hostUserId` against the database instead of skipping the check.
- Library-wide enrichment triggers `POST /api/enrichment/sync` and `POST /api/enrichment/start` now require admin, matching their admin-gated siblings (`/full`, `/pause`, `/resume`, `/stop`, resets). Per-user enrichment settings and the user-facing metadata editor routes are unchanged.
- Artist discovery/preview endpoints (`GET /api/artists/discover/:nameOrMbid`, `GET /api/artists/album/:mbid`, `GET /api/artists/preview/:artistName/:trackTitle`) now require authentication (`requireAuthOrToken`, same guard as the existing preview stream) instead of proxying MusicBrainz/Last.fm/Deezer/fanart/YouTube Music lookups unauthenticated.
- Fixed the `ADMIN_RESET_PASSWORD` emergency recovery: it queried `role: "ADMIN"` while roles are stored lowercase, so the reset silently never matched an admin user. It now works as documented.
- Added a route-mount contract test asserting every `/api/*` (and `/rest`) prefix is mounted behind its expected rate-limiter tier and router, so silently dropping a limiter or mounting an unreviewed prefix fails CI.
- **BREAKING:** The split-stack deploy no longer ships default secrets, and secret
  bootstrap now fails fast (migration steps in `docs/UPGRADING.md`).
  `docker-compose.yml` requires `SESSION_SECRET`, `SETTINGS_ENCRYPTION_KEY`, and
  `INTERNAL_API_SECRET` (each generated with `openssl rand -base64 32`) instead of
  falling back to published values, and the backend image's entrypoint exits with an
  actionable error instead of generating an ephemeral per-boot `SESSION_SECRET`
  (which invalidated JWTs and stranded API-key hashes on every restart) or exporting
  the insecure `default-encryption-key-change-me` encryption key (which the backend
  rejected at module load — a guaranteed crash-loop with a misleading message).
  The unreachable onboarding first-registration encryption-key generation path was
  removed; the key must exist before boot.
- **BREAKING:** The `tidal-downloader` and `ytmusic-streamer` sidecars now reject the
  old repo-published `INTERNAL_API_SECRET` default value
  (`soundspan-internal-secret-change-me`) as unconfigured (403 fail-closed), and
  `docker-compose.local.yml` no longer injects it as the local CLAP default.
- **BREAKING:** `docker-compose.yml` now binds the Postgres and Redis host ports to
  `127.0.0.1` only — they were previously published on **all host interfaces** with
  weak/no credentials. Same-host tooling keeps working; `docs/UPGRADING.md` documents
  a compose-override escape hatch for re-publishing.
- The backend image's `REDIS_FLUSH_ON_STARTUP` entrypoint fallback is now the safe
  `false` (matching every shipped compose file and the Helm chart) instead of a
  destructive default `FLUSHALL` on startup.
- `GET /api/onboarding/status` no longer accepts refresh tokens as bearer tokens:
  a token carrying `type: "refresh"` is treated like an invalid token and receives
  only the basic user-count status (verified via the shared
  `verifyAccessToken` accessor).
- The `/api/onboarding` routes are now rate-limited: `/register` (which mints the
  first admin account) sits on the strict auth limiter like `/api/auth/register`,
  and the rest of the onboarding wizard uses the general API limiter.
- Internal-secret auth now fails closed on the published default sentinel: the
  `requireInternalSecret` middleware (`x-internal-secret` guard on backend→sidecar
  callbacks) previously rejected only when `INTERNAL_API_SECRET` was unset, so a
  deployment left on the repo-published default `soundspan-internal-secret-change-me`
  would accept forged internal calls. It now rejects (403) when the secret is unset
  **or** equal to that known default, restoring parity with the FastAPI sidecar guard
  (`sidecar_runtime_utils.py`) and the fail-fast-on-default posture of
  `encryption.ts`.

- Every third-party GitHub Action across the six CI workflows is pinned to a full
  commit SHA with a `# vX.Y.Z` comment; Dependabot still bumps those pins.
- The gitleaks scanner image is pinned to v8.30.1 by version and digest instead
  of `:latest`.
- The `HF_TOKEN` build secret now passes directly from the secrets context to
  the Docker build-secret mount instead of transiting a step output.
- The gitleaks secret-scan gate is now blocking on pull requests.
- Dependency Review and Trivy remain non-blocking; the recommended ratchet —
  Dependency Review with `fail-on-severity: high` first, then Trivy — is
  documented in-workflow as a deliberate owner decision.
- Require admin on `POST /api/enrichment/artist/:id` and
  `POST /api/enrichment/album/:id` — single-item enrichment applies results
  library-wide and makes outbound metadata API calls; removed the unused
  `enrichArtist`/`enrichAlbum` frontend client methods.

- Segmented-streaming DASH build failures no longer include raw ffmpeg stderr
  (absolute library/cache paths and errno detail) in 502 responses; clients now
  receive a static message and error code while full detail is logged
  server-side only. The route-error leak ratchet now recurses into
  `backend/src/services/` subdirectories. Retry semantics are preserved by
  carrying the server-computed transient-vs-permanent build-failure
  classification as a flag instead of deriving it from the previously
  detail-bearing client message.

### Accessibility

- The player seek slider now exposes screen-reader slider semantics and supports
  Arrow, Page Up/Down, Home, and End keyboard seeking without changing pointer
  or touch seeking behavior.
- The shared Modal now exposes labelled dialog semantics, traps and initializes
  focus, and restores focus on close; ConfirmDialog now composes that hardened
  Modal instead of maintaining a separate overlay implementation.
- Track lists now support keyboard reordering from labelled grip buttons,
  clickable track rows expose button semantics with Enter/Space activation,
  queue icon controls have accessible labels, and scoped jsx-a11y lint guards
  protect the hardened accessibility components.
- The vibe map canvas now exposes an application role, an accessible name and a
  live text summary of its node count and focused track, and supports keyboard
  navigation (Arrow/Home/End to move focus between visible tracks, Enter/Space
  to explore the focused track) alongside the existing pointer interactions.

## [1.9.0] - 2026-08-08

### Added

- The Vibe Map is now an interactive navigator instead of a static scatter plot (slice 6 of the interactive vibe map rebuild, #203 — integrates the reviewed slices into the UI). The Map tab renders full-bleed (no more 60vh box) with a floating Explore/Map switcher; fullscreen layers above the player bar; on mobile every bottom-floating surface lifts clear of the mini player. On the map itself: a pulsing beacon + locate button for the currently playing track, a session trail with On/Fade/Off display modes and a clear action, per-mood show/hide chips (shift-click to solo, including the previously-invisible "Neutral" bucket), dual-thumb Energy/Mood range sliders, an animated "Spread" layout toggle, zoom-scaled dots, and a spotlight pill that finds tracks/artists in-memory (picking one flies the camera to the dot) with semantic vibe search as the fallback row. Four interaction modes: **Travel** (click a dot to walk the similarity graph with a mood compass and per-neighbour "why this match" breakdowns), **Journey** (route to a destination track or mood as a numbered on-map path, playable as a queue), **Drift** (one-click 12-step mood slide), and **Alchemy** (ctrl-click 2–10 tracks into a weighted blending tray). Plus **Sweep** — shift-drag (or an armed touch brush) paints a stroke that collects up to 100 visible dots into a Play/Queue/Save chip — a dashed **flight plan** through the next 10 on-map queue tracks, a Queue panel with drag-to-reorder (sharing the `/queue` page's primitives and Listen Together guards), one-click save-as-playlist for journeys/sweeps/history (partial saves surface as warnings naming the miss count, never false success), library-calibrated match percentages ("closer than N% of random pairs in your library") on every match surface with edge width/opacity encoding true similarity, an "About this map" explainer popover, a dismissable hint chip teaching each mode's modifier verbs, and one eased camera owner coalescing wheel/drag/pinch input per frame (native non-passive wheel — the page no longer scrolls or browser-zooms underneath). Shift-click queues a dot in every mode; Esc unwinds sweep chip → open panel → active mode → fullscreen in that order.
- Vibe journey + moods API (slice 3 of the interactive vibe map rebuild, #203): `POST /api/vibe/journey` interpolates through CLAP embedding space from a starting track toward either a destination track (`toTrackId`) or the centroid of a mood bucket (`mood`), returning 2–20 ordered waypoint tracks with nullable `audioFeatures` (energy/valence/danceability/arousal); track-mode journeys always end at the literal destination track, and `excludeTrackIds` (≤200 non-empty IDs) keeps chosen tracks out of the walk. `GET /api/vibe/moods` lists each canonical mood with its count of qualifying embedded tracks so clients can enable/disable mood targets. Both endpoints follow the Prisma data boundary — the mood pool is a relational `moodBucket` query and the only vector reads go through the new service-layer `fetchEmbeddingsByTrackIds` (`services/trackEmbeddings.ts`); request validation lives in focused helpers in `routes/vibeJourneyRequest.ts`, and route orchestration stays within the repository function-size gate. The `/api/vibe/similar` and `/api/vibe/path` nearest-track payloads now also carry the same nullable `audioFeatures` block.
- CI safety net: `quality-visibility.yml` gained a "Run frontend component tests" step (`npm run test:component`) in the frontend job, plus two standalone typecheck jobs — `backend-typecheck` and `frontend-typecheck`, each a `tsc --noEmit` run against their respective package. Like the existing quality-visibility jobs, both are non-blocking until an admin flips the `CI_NON_BLOCKING_TEST_VISIBILITY` repo variable to `'false'`.
- CI now runs security scanning and weekly dependency automation (#59 WS2.4, roadmap F45): Trivy filesystem + image scans (`CRITICAL,HIGH`, `ignore-unfixed`, findings triaged in `.trivyignore`), a gitleaks secret scan via the OSS binary directly (not the licensed `gitleaks-action`), CodeQL (`javascript-typescript` + `python`), `dependency-review-action` on PRs, and a `pip-audit` sweep of the four sidecar services' requirements files. `.github/dependabot.yml` opens weekly, grouped minor/patch PRs across the 4 npm manifests, 4 pip services, 7 Dockerfile directories, and GitHub Actions (`open-pull-requests-limit: 5` per ecosystem; yt-dlp/ytmusicapi are deliberately never excluded). `pip-audit` now blocks unexpected advisories; the two legacy TensorFlow lanes carry explicit, documented compatibility exceptions. Trivy and gitleaks remain visibility-only until the broader 1.10.0 ratchet.
- 15-second skip back/forward buttons in the player transport controls (#20), for scrubbing past commercials/recaps during podcast and audiobook playback. Added to `FullPlayer` (desktop bottom bar) and `OverlayPlayer`'s mobile full-screen transport row, flanking the existing Previous/Next-track buttons (which are unchanged in behavior and in their adjacency to Play/Pause); `MiniPlayer`'s compact bar was deliberately left alone to avoid crowding an already-minimal control set. Wired to the existing `skipBackward`/`skipForward` actions on the audio-controls context (`lib/audio-controls-context.tsx`), called with a fixed 15s regardless of the functions' own 30s default; new `RotateCcw`/`RotateCw` icons with `aria-label`s "Skip back 15 seconds" / "Skip forward 15 seconds". Because these are seeks, both buttons respect the existing `canSeek` gate and disable — like the seek slider — while an uncached podcast episode is still caching.
- Vibe calibration API (slice 4 of the interactive vibe map rebuild, #203): `GET /api/vibe/calibration` returns the p0–p100 percentiles (101 values) of pairwise CLAP cosine distance over a bounded random sample of embedded tracks, so clients can express match strength as "closer than N% of random pairs in your library" instead of the fixed `1 - distance/2` mapping. The sample is drawn without any full-table `ORDER BY random()` work — an id-only indexed Prisma scan (capped at 50k ids) plus a Fisher–Yates pick and one primary-key fetch in the service layer (`services/vibeCalibration.ts`); results are cached in Redis for 24h keyed on the embedded-track count (self-invalidating as the library grows), cached payloads are validated before use, concurrent cold-cache requests collapse into a single compute via an in-process single-flight, and libraries with fewer than 10 embedded tracks get `{ sampleSize: 0, quantiles: [] }` so clients fall back to the linear mapping. If embeddings disappear during the count/sample race, the request fails explicitly and remains immediately retryable instead of returning a null-filled quantile ladder.

### Changed

- Vibe-map journey, alchemy, and spotlight requests now invalidate in-flight
  work when their inputs change or their mode closes, so a late response cannot
  overwrite newer choices. Sweep saves only dismiss the result they started
  from, preserving any newer stroke completed while a save was pending.
  The slice-5 map controls and hooks were also split into focused functions to
  satisfy the repository's 60-line review gate without changing their public
  behavior.
- YouTube Music streamer Uvicorn raised from 0.51.0 to 0.52.1, with the
  hash-pinned runtime lock regenerated alongside its `>=0.52.0` manifest floor.
- TIDAL downloader Uvicorn raised from 0.51.0 to 0.52.1, with the hash-pinned
  runtime lock regenerated alongside its `>=0.52.0` manifest floor.
- The CLAP sidecar and all-in-one hash locks now satisfy the CLAP manifest's
  redis-py 8.1.0 floor. Regenerating the shared lock also corrects its stale
  transformers 5.13.1 pin to the manifest's existing 5.14.1 floor, and a
  focused regression test keeps both deployed locks synchronized with future
  Redis floor changes.
- The CLAP analyzer image now runs Python 3.12 instead of 3.10. Its hash-pinned
  dependency lock is resolved for the same interpreter, removing the
  Python-3.10-only `async-timeout` and `exceptiongroup` backports.
- `dotenv.config()` in `backend/src/config.ts` now passes `{ quiet: true }`: a no-op on the current dotenv 16, and it pre-silences the per-boot `◇ injected env (N) from .env // tip: …` line dotenv 17 (Dependabot #182) prints on every process start and every jest suite boot. Env loading behavior is unchanged.
- The Prisma 7 pg adapter now receives the decoded `schema` query parameter
  from `DATABASE_URL`, preserving custom-schema deployments after the
  driver-adapter migration.
- Sidecar dependency floors bumped and hash-locks regenerated together (supersedes Dependabot's floor-only PRs #166/#168/#169/#170/#171/#172/#173/#174/#176/#191/#192, which never reach a built image because all four sidecar images install exclusively from uv `--generate-hashes` locks). Movements: fastapi 0.139.0 → 0.141.1 (ytmusic-streamer + tidal-downloader locks, py3.14 targets), transformers 5.13.1 → 5.14.1 and GitPython 3.1.50 → 3.1.58 (audio-analyzer-clap lock, py3.12 target). The GitPython patch clears the advisories reported against 3.1.50, and the TIDAL lock now carries patched aiohttp 3.14.3. The requests / numpy / psycopg2-binary floors now match versions their locks already pin, and the anyio test floor rises to 4.14.2. audio-analyzer is deliberately untouched: its Ubuntu 20.04 / Python 3.8 / essentia-tensorflow (TF 2.13–2.15 ABI) stack makes Dependabot's redis>=8.0.1 (requires Python ≥3.10) and tensorflow>=2.21 (no cp38 wheels) proposals unresolvable.
- The frontend standalone TypeScript check now passes across application and test sources, burning down the 92-error test-fixture backlog and returning the `Frontend Typecheck` job to the shared `CI_NON_BLOCKING_TEST_VISIBILITY` ratchet. The fix aligns fixtures with their current component/domain contracts, explicitly permits TypeScript-extension imports in this no-emit/tsx project, and augments the lagging `@types/node` declaration with Node 24's supported `mock.module({ exports })` option. `npm run verify:frontend` now includes component tests and a clean-cache `typecheck` step so the documented local gate matches CI.
- Backend `archiver` bumped 7.x → 8.x with `@types/archiver` ^8 (supersedes Dependabot #179, whose dependency-only bump fails typecheck). v8 ships ESM-only with named class exports — the `archiver("zip", …)` default-export factory is gone — so the share-link zip route now constructs `new ZipArchive({ zlib: { level: 0 } })` from the same dynamic `import("archiver")`, loaded under the Node 24 images' `require(esm)` interop. The archive surface used (`.file`/`.pipe`/`.finalize()`/`on("error" | "warning")`) and the store-only (level 0) zip behavior are unchanged; the typed v8 event overloads also remove two implicitly-`any` error-handler params.
- Backend TypeScript bumped `^5.3.3` → `^6.0.3`, matching the frontend's existing TS 6 line and staying inside ts-jest's `>=4.3 <7` peer range (TS 7 itself is un-installable until ts-jest supports it — Dependabot #180). One migration was needed: TS 6 no longer auto-includes ambient globals from every `node_modules/@types` package, which silently dropped jest's `describe`/`it`/`expect` globals across all ~300 test suites (`tsc --noEmit` reported ~30k cascade errors, every one in test files); `backend/tsconfig.json` now declares `"types": ["node", "jest"]` explicitly. Import-based `@types` resolution (express, multer, …) is unaffected by the `types` allowlist, and `src/` proper compiled unchanged — `tsc --noEmit` is back to exit 0 with zero source edits.
- Prisma upgraded 6 → 7 (`@prisma/client` + `prisma` CLI together, both `^7.8.0`), adopting the Rust-free client architecture. The query engine binary is gone — the client now runs a bundled WASM query compiler over a real `pg` connection pool via the new `@prisma/adapter-pg` driver adapter (required in v7: the `datasources`/`datasourceUrl` constructor options were removed). A new `backend/src/utils/prismaClientFactory.ts` is the single construction point for the adapter-backed client (API/worker singleton, scripts, seeds), and the datasource URL moved from `schema.prisma` to the new `backend/prisma.config.ts` (Prisma 7 rejects `url =` in the schema; the config only wires `datasource` when `DATABASE_URL` is set so build-time `prisma generate` works without a database). Operational notes: pool sizing moved from `DATABASE_URL` query params (`connection_limit`/`pool_timeout`, a Rust-engine concept) to pg pool options (`max`/`connectionTimeoutMillis`) fed by the same `DATABASE_POOL_SIZE`/`DATABASE_POOL_TIMEOUT` envs and role-aware defaults; `binaryTargets` was removed from the generator (no engine binaries exist to pin against the container's OpenSSL anymore); Prisma 7 no longer auto-generates the client on `npm install`, so CI typecheck/test jobs gained explicit `npx prisma generate` steps; both Dockerfiles now copy `prisma.config.ts`, and the AIO image keeps a local (not global) `prisma` CLI after prune because `prisma.config.ts`'s `import "prisma/config"` must resolve from the app's `node_modules`. A `backend/package.json` `overrides` entry forces `@hono/node-server` to `^1.19.13` (the Prisma 7 CLI's `@prisma/dev` pins the vulnerable `1.19.11`; GHSA-92pp-h63x-v22m, a moderate serveStatic middleware-bypass) — dev-CLI-only tooling, never in the `@prisma/client` runtime, but pinned patched to keep Dependency Review green.
- Backend `zod` upgraded 3.25 → 4.4 (#154), migrating all usage: `ZodError.errors` (removed in v4) → `.issues` at every route/config site that serializes validation failures, and `z.record(z.unknown())` → `z.record(z.string(), z.unknown())` (v4 requires an explicit key schema). Validation-error response envelopes are unchanged — still `{ error, details: [...issues] }` with the same status codes, and `details` carries the same issue array (`path`/`code`/`message`) it always did, since v3's `.errors` was already an alias of `.issues`. Only the issue _internals_ follow zod 4's format (e.g. default message text like `"Required"` is now `"Invalid input: expected string, received undefined"`, and `invalid_type` issues no longer carry a `received` field) — no consumer in this repo asserts on those internals.
- Backend session store `connect-redis` bumped 7.x → 9.x (#153), migrating the express-session wiring to the v8+ API: the store is now imported as the named export `RedisStore` instead of the v7 default export (v8 dropped the default export; the constructor and its options — `client`, `ttl` — are unchanged, so the `new RedisStore({...})` call site in `index.ts` is untouched). connect-redis 9's hard peer dependency `redis@>=5` is satisfied by the node-redis 6.x client the backend already ships (#149/#158), so no client change rides along; the store's session get/set/destroy/touch path over that client is unchanged from v7's.
- Backend `redis` (node-redis) client bumped 4.x → 6.x (#149), migrating the app off APIs the new major changed or deprecated: graceful shutdown now calls `client.close()` instead of the deprecated `quit()`; the social-presence key scan iterates `scanIterator()`'s new per-page key _arrays_ (under v6 the old per-key loop would have silently collected zero presence keys, emptying the online roster); `set(..., { EX })` TTL options moved to the v6 `expiration: { type: "EX", value }` form; and the Redis lifecycle logging listens for the `end` event the client actually emits (the previous `"disconnect"` listener matched no node-redis event and never fired). Bull (ioredis) and `connect-redis` session wiring are untouched — connect-redis v7's session get/set/destroy/touch path is compatible with the v6 client, and the app never calls the store's scan-based `all`/`clear`/`length` methods.
- Backend `@bull-board/api` and `@bull-board/express` upgraded 6.16.4 → 8.1.2 (#151). No code changes required: the v7 basePath/prefix rework and v8 `dateFormats` `Intl.DateTimeFormatOptions` breaking changes don't touch this codebase's usage (`createBullBoard` + `BullAdapter` + `ExpressAdapter.setBasePath` at `/api/admin/queues`), and the adapter import paths are unchanged. The admin queues dashboard renders as before behind `requireAuth`/`requireAdmin`.
- Frontend toolchain bumps (#148, #99, #98): TypeScript `^5` → `^6.0.3`, ESLint `^9` → `^10.7.0`, and `lucide-react` `^0.577.0` → `^1.24.0`. ESLint 10 removed the deprecated `context.getFilename()` API that `eslint-config-next` 16.2.10's bundled `eslint-plugin-react` 7.37.5 still calls, so `eslint.config.mjs` now wraps the Next configs in `fixupConfigRules` from the official `@eslint/compat` shim (new devDependency, `^2.1.0`) — to be dropped once `eslint-config-next` supports ESLint 10 natively. The install also floated `eslint-plugin-react-hooks` 7.0 → 7.1, whose new `react-hooks/purity` compiler rule joins the existing warn-level debt-control block (one pre-existing `Date.now()`-in-`useMemo` finding in `app/discover/page.tsx`). lucide-react 1.0 removed brand icons, so the YouTube Music settings card's `Youtube` icon is replaced with `SquarePlay`, the closest generic stand-in.
- The frontend's custom streaming proxy (`frontend/server.js` + `frontend/server-proxy.js`, the path every `/api`, `/rest`, and Listen Together socket request takes in production) now runs `http-proxy-middleware` 4.x (from ^3.0.5, #152). v4 ships as ESM (loaded via Node's `require(esm)` — fine on the Node 24 images/CI) and swaps the underlying proxy from the unmaintained `http-proxy` to `httpxy`; the options surface used here (`target`/`changeOrigin`/`ws`/`xfwd`/`timeout`/`proxyTimeout`, `on.error`, `on.proxyReq`, `.upgrade`) is unchanged, so no code migration was needed — verified by the `serverBackendProxy` unit suite plus a live smoke of plain, chunked-streaming, 503 `API_PROXY_UNAVAILABLE`, and 504 `UPSTREAM_TIMEOUT` responses through the real server. Note: hpm v4's `engines` floor is Node `^22.15 || ^24 || >=26`, so the custom server no longer supports Node 20/21 hosts; the package declarations now require Node `>=24.0.0` to match.
- 31 of the 33 `/api/library` error tails now delegate unexpected failures to the shared `errorHandler` middleware via a new `asyncHandler` wrapper (roadmap F1, first tranche). Client-visible change: on an unexpected server failure, these routes' 500 response body is now the error handler's shape — `{"error": "Internal server error"}` in production (previously a route-specific string such as `{"error": "Failed to fetch tracks"}`), message + stack outside production. The status code is unchanged (500), as are all intentional 4xx/2xx responses and the two streaming-related tails (`/tracks/:id/stream`, `/tracks/:id/audio-info`), which keep their previous bodies. `AppError` also gained an optional explicit HTTP status honored by `errorHandler` (explicit status wins over the category map), a generic `ErrorCode.INTERNAL` exists for route 500s, and the handler's unhandled-error log line now includes `req.method` + `req.path` — replacing the per-route catch log context the migration removes, so failing routes remain identifiable in logs. The unused `safeError` helper (a third, parallel error path with zero callers) is removed.
- The backend now runs Express 5 (4.22 → 5.2.1, with `@types/express` ^5; roadmap F49, previously-declined Dependabot #103) as a compatibility-only migration — no error-path or middleware behavior changes. Three route patterns moved to path-to-regexp v8 syntax: the Subsonic catch-all `router.all("*")` → `"/{*splat}"`, the optional cover-art param `"/cover-art/:id?"` → `"/cover-art{/:id}"`, and the streaming shorthand segment route's inline regex constraint `":segmentName([A-Za-z0-9_.-]+\.(?:m4s|webm))"` (syntax removed in v8) → plain `:segmentName` plus a pre-auth guard that `next("route")`s on a pattern mismatch, keeping Express 4's 404-without-auth-check behavior for non-segment paths. Two Express 4 defaults are explicitly restored in `index.ts`: the `extended` query parser (Express 5 flipped the default to `simple`) and `req.body` defaulting to `{}` when no body parser matched (Express 5 leaves it `undefined`, which would have turned ~100 handlers' validation 400s into destructuring 500s). Express 5's `@types` widen `req.params` values to `string | string[]` (splat params), so ~45 route registrations across 19 route files gained explicit param typings (`Request<{ id: string }>` / `router.get<{ id: string }>(…)`) — type-only, named params are always strings at runtime. All Express-adjacent middleware was verified Express-5-compatible without source changes (`@bull-board/express` 6.16.4 itself depends on express ^5.2, `express-session` 1.19, `express-rate-limit` 8.5 peer `>= 4.11`, `swagger-ui-express` 5.0.1); helmet deliberately stays on 7 — the v8 + CSP/HSTS hardening is separate work per the roadmap.
- `GET /api/library/tracks/shuffle`'s large-library path no longer runs a full-table `ORDER BY RANDOM()` scan+sort per request (roadmap F15). It now samples via a new indexed `Track.random` column: pick a uniform pivot in `[0, 1)`, take the next `limit` rows by `random` ascending from that pivot, and top up with a wrap-around query (`random < pivot`) on shortfall — removing the endpoint's raw-SQL site entirely. On the local 15,230-track corpus: `LIMIT 100` p50 ~2.0ms → ~0.7ms, p95 ~4.1ms → ~1.5ms; `LIMIT 1000` p50 ~2.7ms → ~2.0ms, p95 ~3.3ms → ~2.4ms. The old query's cost is dominated by sorting the whole table and stays roughly flat regardless of `limit`; the new query's cost scales with `limit` via the index, so the win is largest at typical shuffle sizes and grows further as the library grows (the old query gets linearly slower with table size; the new one doesn't).
- Spotify/Deezer playlist-import preview matches tracks against the library
  roughly 2.5x faster on a 50-track playlist (≈130ms → ≈52ms median wall-clock
  on a 15,230-track dev corpus), by running the per-track library lookups
  through a bounded-concurrency queue (`p-queue`, concurrency 4) instead of
  one at a time. Discover Weekly's tier-based artist recommendations also
  check library membership via one batched query per generation run instead
  of up to 2 Prisma round trips per candidate artist across the similar-artist
  pool (F13).
- All Node-based Docker images, CI jobs, and package engine declarations now use Node 24 (`node:24-bookworm-slim` for backend/frontend/root-AIO images), replacing the previous 20/24 split. `@types/node` is bumped to `^24` in backend and frontend to match, and the backend `tsconfig` `lib` is raised `ES2020` → `ES2022` alongside, keeping `tsc` clean under `@types/node` 24 (which dropped the legacy compat declarations for post-ES2020 built-ins like `.at()` that the v20 types carried) — the declared lib now matches what the Node 24 runtime actually implements; type declarations only, emitted code and `target` unchanged.
- Similar-tracks and vibe search now surface genuinely related neighbours instead of near-random ones: every pgvector ANN query now applies a configurable `ivfflat.probes` on the same pooled connection (a transaction-scoped `set_config`), fixing recall that was silently stuck at Postgres' default of scanning 1 of the index's 224 lists. New `IVFFLAT_PROBES` env var, default `32` — benchmark-chosen on the local 15,230-track corpus, where it lifts recall@10 from ≈0.26 (probes=1) to ≈0.96 at ~6 ms p95.
- Every Python sidecar image (`ytmusic-streamer`, `tidal-downloader`,
  `audio-analyzer-clap`, `audio-analyzer`) and the all-in-one image now installs
  its dependencies from a committed, hash-pinned lock (`requirements.lock` per
  service; `requirements-aio.lock` for the AIO) via
  `pip install --require-hashes`, so rebuilding a given commit resolves the
  identical transitive dependency tree instead of whatever floated on PyPI that
  day (roadmap F50). Locks are generated per-interpreter with
  `uv pip compile --generate-hashes` (py3.14 for ytmusic/tidal, py3.12 for CLAP,
  py3.8 for the Essentia analyzer; one merged py3.11 lock resolving the analyzer
  and CLAP manifests jointly for the AIO's shared site-packages). The Essentia
  analyzer's `requirements.txt` became its real manifest (it now carries the
  TensorFlow/essentia/numpy pins the Dockerfile previously installed inline), and
  the AIO gained a build-time import smoke. `yt-dlp` and `ytmusicapi` are
  deliberately kept as loose floors (installed after the lock from
  `requirements-exempt.txt`) so a YouTube-side breakage stays a same-day floor
  bump. The `pip-audit` CI lanes now audit the locks (plus a new AIO-lock lane)
  alongside the unchanged loose test-manifest lanes.
- `image-builds.yml` cache exports (`cache-to: type=gha`) no longer fail a leg whose image already pushed. Self-hosted legs (AIO, CLAP) run cache exports for an hour-plus, which can outlive the GHA cache backend's ~1-hour SAS token and die with an Azure Blob 403 (`Signature not valid in the specified time frame`) after the image build itself already succeeded and pushed — turning a green push into a red job. Both `cache-to` sites now set `ignore-error=true`, so a cache-write failure is a warning instead of a job failure (#66).

### Fixed

- The vibe map's `/api/vibe/map` projection worker now loads under tsx dev mode: tsx's loader hooks don't propagate into `worker_threads`, so the `.ts` UMAP worker registers tsx in its own `execArgv` (compiled `dist/` deployments are unaffected).
- Direct Soulseek downloads now require an administrator, matching the existing
  server-side authorization on YouTube acquisition and preventing ordinary
  authenticated users from writing downloaded files into the shared library.
- Backend and frontend transitive dependencies with published same-major
  security fixes are now constrained to patched releases. The overrides cover
  the active YAML/glob/URI/IP/WebSocket/Socket.IO/parser utility advisories
  without forcing breaking direct-dependency downgrades.
- `POST /api/vibe/alchemy` now rejects weight arrays that sum to zero (e.g. all-zero or all-negative weights, which are floored to 0) with a 400 instead of letting a NaN-filled blended vector reach pgvector and surface as an opaque 500.
- The MusicCNN audio analyzer now lets its normal 30-second Redis queue poll finish instead of failing after redis-py's shorter socket deadline. Its socket timeout defaults to 35 seconds, stays at least five seconds above `BRPOP_TIMEOUT`, and can be tuned with `AUDIO_REDIS_SOCKET_TIMEOUT` (#183).
- The frontend proxy no longer adds a new timeout listener to a reused browser connection for every API request. This removes the repeated `MaxListenersExceededWarning` messages while preserving the existing backend response deadlines and streaming behavior (#183).
- The AIO frontend now starts after its build-only dependencies are pruned. `next.config.ts` no longer imports the development-only `@next/bundle-analyzer` package during normal production startup; it loads the plugin only for explicit `ANALYZE=true` builds. The AIO image build now reloads the production Next.js config after pruning so missing runtime config dependencies fail the image build instead of causing a restart loop after deployment (#183).
- CLAP workers no longer spam `Timeout reading from socket` while an empty Redis queue completes its normal blocking poll (#183). redis-py 8 introduced a five-second default socket timeout, which raced soundspan's five-second `BLPOP`; the queue connection now uses a bounded 10-second read timeout with a five-second safety margin above `SLEEP_INTERVAL`. Operators can tune it with `CLAP_REDIS_SOCKET_TIMEOUT`; unsafe lower values are clamped to `SLEEP_INTERVAL + 5`.
- The animated player UI (the mini/overlay/full-player shell) no longer
  re-renders 4×/second during playback — smoother UI with less battery drain and
  jank on mobile. The player render root now subscribes to the granular playback
  _state_ context instead of the merged clock hook, and the engine clock is
  published to React state at display-second granularity while a full-precision
  clock is preserved for seek-lock and resume/progress persistence (roadmap F12
  items A+B).
- Documentation and agent-context truth pass from the 2026-07-10 drift audit (#58).
  The modernization roadmap header no longer claims long-merged PRs are awaiting
  merge (the nine Wave-1 continuation PRs merged 2026-07-08; F53 flipped to 🟡
  partial with the Node 20-vs-24 split documented), and its links to a
  never-committed standalone audit-findings file are gone. `ARCHITECTURE.md` now
  states the real auth model (Bearer JWT + `X-API-Key`, not a JWT cookie), the
  real local-stream route (`GET /api/library/tracks/:id/stream`), Bull v4 (not
  BullMQ), and the sidecars' actual no-inbound-auth posture. `TEST_MATRIX.md`'s
  pattern command runs as pasted on Jest 30 (`--testPathPatterns`); `TESTING.md`
  documents the 141 real sidecar pytest functions; `DATA_MODEL.md` says 57
  models / 1248 lines; `CONFIGURATION_AND_SECURITY.md` says `sameSite=lax` and
  `/api/admin/queues`. `ENVIRONMENT_VARIABLES.md` gains `STREAMING_ENGINE_MODE`,
  `FANART_API_KEY` (with its env-only enrichment-path caveat), `YT_DOWNLOAD_DIR`,
  `YT_DOWNLOAD_CONCURRENCY`, `YTMUSIC_LANGUAGE`, and
  `YTMUSIC_HOME_FILTERED_SHELVES`, and corrects `REDIS_FLUSH_ON_STARTUP`'s
  raw-image default (`true` — FLUSHALL on boot — vs the `false` the compose
  files and Helm chart pass explicitly). `UPGRADING.md` gains the 1.8.0
  native-engine-default entry (set `STREAMING_ENGINE_MODE=howler` to stay on
  the legacy engine). `FEATURE_INDEX.json` catches up to 1.8.0 (YouTube
  downloads, native audio engine, queue and playlist reordering);
  `docs/README.md` indexes five previously unlisted docs; the kima-hub adoption
  report is bannered ADOPTED with code evidence; and the remaining phantom file
  references (the `.awm/awm-work-loop.md` feature-plans link, CLAUDE.md's
  assets note, two never-committed ADR links) point at real files or say so.
- A duplicate or concurrent Lidarr `Grab` webhook (the same download delivered
  or retried twice) no longer 500s at `POST /api/webhooks/lidarr`.
  `onDownloadGrabbed` now catches the partial-unique-index violation
  (`DownloadJob_targetMbid_active_unique`) that a racing grab triggers on
  either the matched-job update or the tracking-job create, and resolves with
  the winning job's id instead of throwing — Lidarr sees an idempotent
  success instead of an error and stops retrying the webhook (roadmap F23).

### Security

- `/api/releases` (`GET /radar`, `/upcoming`, `/recent`, `POST /download/:albumMbid`) now requires authentication end-to-end (`router.use(requireAuth)`), matching what its own `@openapi` docs already claimed (`sessionAuth`/`apiKeyAuth` + a `401` response) but the code never enforced — any anonymous caller could previously read Lidarr/library release-radar data. One frontend consumer exists — `app/releases/page.tsx` calls this router via raw `api.request()` (`/releases/radar`, `/releases/download/:albumMbid`) — and is unaffected: the page only mounts inside `AuthenticatedLayout` (`/releases` is not a public path, so its fetch never fires unauthenticated), and `ApiClient.request()` always attaches the stored Bearer token, with the shared 401 refresh-and-retry fallback behind it.
- Offline downloads/cache and listening-state ("Continue Listening") endpoints no longer run with an undefined user id — which, on three of them, meant no per-user scoping at all. All 8 handlers across `offline.ts` (`:53,196,252,337,387`) and `listeningState.ts` (`:59,127,181`) read `req.session.userId!` as their only source of the user id — always `undefined` in practice, since both routers authenticate via `requireAuth`, which populates `req.user`, never `req.session`. Five of the eight fed the undefined id into unique-keyed Prisma lookups, which reject an undefined selector, so those endpoints simply 500'd. The other three passed it into non-unique `where` filters, and Prisma silently drops `undefined` filter keys: `GET /api/offline/albums` listed **every** user's cached tracks, `DELETE /api/offline/albums/:id` deleted **every** user's cached tracks for the album, and `GET /api/listening-state/recent` returned **every** user's listening states. All 8 now read `req.user!.id`, restoring per-user scoping (roadmap F11 step 1; the dead session-auth branch itself and the rest of the auth-resolver consolidation remain open). Calibration: on the typical single-operator deployment the visible symptom was the five 500s; on multi-user instances the three filter endpoints were cross-user data exposure and cross-user deletion.

### Admin/Operations

- `.github/dependabot.yml` now suppresses only the two proven Node toolchain ceilings from the 2026-07 dependency review: `@types/node` majors in both backend and frontend stay aligned with the Node 24 runtime images (#181/#198), and backend TypeScript 7 stays deferred while ts-jest 29.4.12 peers `typescript >=4.3 <7` (#180). Python analyzer and CLAP updates remain visible so runtime-and-lock modernization paths are not silently closed; the header's yt-dlp/ytmusicapi never-ignore rule is untouched.

- Database migration `20260711012100_add_track_random_sample_column` (roadmap F15) now adds `Track.random` nullable, installs the `random()` default, backfills existing rows, validates nullability, and creates the btree index `CONCURRENTLY`. This avoids the original volatile-default table rewrite and write-blocking index build while preserving the final `NOT NULL` column, generated default, and index.

### Security

- The two HTTP sidecars (`ytmusic-streamer`, `tidal-downloader`) now require inbound authentication (roadmap F31, ⚠️ breaking). Both mount an app-wide FastAPI dependency that rejects any request without the matching `x-internal-secret` header and **fails closed** when `INTERNAL_API_SECRET` is unset (403), mirroring the backend's F30 internal-auth guard; `/health` stays exempt so k8s probes and the backend's own health checks keep working, while the FastAPI schema/docs routes (`/docs`, `/redoc`, `/openapi.json`) — registered outside the auth dependency's reach — are disabled outright (404) so they can't disclose the API schema unauthenticated. `ytmusic-streamer` additionally validates the `user_id` query param (`[A-Za-z0-9_-]{1,64}`, else 400) before building any credential-file path, closing a path-traversal hole in `/auth/restore` and `/auth/clear`. The backend now sends the shared secret (sourced via `config.ts`) on all four sidecar clients plus the previously-bare TIDAL `/user/auth/status` probe. `docker-compose.yml` and the Helm chart wire `INTERNAL_API_SECRET` into both sidecars automatically; custom deployments must set it to the same value on the backend and both sidecars or sidecar calls fail closed — see `docs/UPGRADING.md`.
- Every build-time ML model download now verifies a pinned sha256 digest and fails the build on mismatch, across all three Dockerfiles that fetch models (`services/audio-analyzer/Dockerfile`, `services/audio-analyzer-clap/Dockerfile`, and the root AIO `Dockerfile`, which duplicates both) — a compromised, MITM'd, or silently re-published upstream artifact can no longer be baked in as model weights undetected (roadmap F38). The CLAP checkpoint download (per-service + AIO) also switched from the mutable `resolve/main` Hugging Face ref to an immutable pinned repo commit. Corrected two stale size comments discovered while measuring the digests: the CLAP checkpoint is actually 2,352,471,003 bytes (~2.35 GB), not the repo's previous "~600MB" comment; the 10 Essentia `.pb` models total ~4MB, not "~200MB".

## [1.8.0] - 2026-07-10

### Added

- Queue ("Now Playing") drag-and-drop reordering (#51): the grip handle on each upcoming queue row — previously decorative — now actually drags, with the same hover-reveal handle, drop-indicator line, and pure drop math as playlist reordering. Podcast episode rows in the queue gained the same handle. Reorders route through a new `moveQueueItem` primitive shared with the Move up/down actions, which also fixes a latent bug: the old move handlers didn't remap the shuffle order, so moving tracks while shuffle was on silently corrupted which tracks would play next. Upcoming items only (the playing row and history stay fixed) and disabled in Listen Together sessions, matching the existing move semantics.

### Fixed

- Queue auto-advance can no longer land on a silently paused next track (#53). Track-end advancement now _declares_ play intent — the end handler stamps a bounded (30s) intent that the next load consumes for its autoplay decision — instead of inferring it from transient UI playing state, which raced the element's `pause`→`ended` event pair under the native engine (the element's pause fires before ended, so both the isPlaying mirror and `engine.isPlaying()` could read false by load time). And when autoplay is rejected with `NotAllowedError` in a hidden tab (auto-advance while tabbed away), the native engine now retries `play()` once on the hidden→visible transition instead of sitting silent until a user gesture; the one-shot gesture retry stays armed as the fallback, and a user pause in between is respected.
- Clearing the queue actually sticks now (#52). `DELETE /api/playback-state` removed only the caller's device row, while `GET /api/playback-state` still fell back to the shared pre-device `legacy` row and opportunistically re-migrated it onto the device — so the next playback-state poll resurrected the entire cleared queue within a minute. An explicit clear now deletes the legacy row along with the device row; the GET fallback's legacy migration for genuinely new devices is unchanged.
- Repaired the five backend radio test failures that shipped silently with 1.7.0's generation-diversity work (#46): the library route tests' config mock lacked the new `generationDiversity` block, their mock chains didn't account for the diversify stage's artist lookup query, and the vibe random-filler matcher still required the `take` parameter that #46 replaced with uniform sampling. The backend "Tests + Coverage" job is a non-blocking visibility job, so the failures never turned a run red — worth revisiting alongside the CI gating gap tracked in #54.

### Changed

- The native `<audio>`-element engine is now the **default** playback engine for everyone (`DEFAULT_STREAMING_ENGINE_MODE = "native"`), after soaking as the 1.7.0 opt-in. Deployments with no `STREAMING_ENGINE_MODE` set switch to the native engine on upgrade; set `STREAMING_ENGINE_MODE=howler` to stay on the legacy engine (it remains fully supported as the gated fallback, and Android WebView deployments are still pinned to it automatically). The container entrypoints and docs now report `native` as the primary default.

## [1.7.0] - 2026-07-10

### Added

- Contributor toolchain baseline (#8): a root `package.json` provides one-command orchestration — `npm run setup` (contract build + both app installs, in the right order), `npm run verify` (reproduces every CI gate: backend coverage, frontend lint/build/coverage, helm render) — and the required Node version is now declared everywhere (`engines: >=20.9.0` in all three packages, `.nvmrc` pinned to 24). The root package is deliberately not an npm workspace so per-package lockfiles, Docker image layer caching, and CI stay untouched; full workspace conversion remains open under #8.
- Playlist reordering (#27): playlist owners can drag tracks by the grip handle that appears on row hover (desktop), or use the Move up / Move down / Move to top actions in each row's overflow menu (all devices, and the accessible path). Reorders apply optimistically and persist through the existing `PUT /api/playlists/:id/items/reorder` endpoint.
- Native `<audio>`-element playback engine as a fourth pluggable backend (#42), opt-in via `STREAMING_ENGINE_MODE=native` (Howler remains the default and the gated fallback). The engine owns a single audio element for its whole life — assigning `src` synchronously stops the old stream before the new one exists, which makes double-play structurally impossible within the engine — and keeps all playback decisions in a pure, unit-tested state machine (`nativeAudioElementPolicy`). It uses native `ended` for end detection (works under background timer throttling), queues seeks issued before readiness (podcast/audiobook resume-at-position), suppresses stale positions with a 300 ms seek mark instead of lock timers, bounds all automatic retries so they exhaust into an explicit error, arms exactly one gesture retry on autoplay `NotAllowedError`, classifies stale-token errors after a long pause separately from genuine network failures (recovering by reloading the source at position), and preserves media on background network errors so the existing foreground recovery can retry. Engine selection precedence is explicit and tested: Android WebView stays pinned to Howler (crackling fix), and the Tauri auto-upgrade never fires while native mode is active. The one sanctioned `AudioContext` path is a lazily-established bridge gated to iOS standalone PWAs only (WebKit bug 261858); desktop/Android/iOS-Safari keep the bare-element hi-res pipeline. Listen Together followers no longer autoplay track loads from local playing state — follower playback starts exclusively via the synchronized play-at/delta resume, eliminating an audible blip of track-start audio before the ready gate paused it on every follower track change. All playback client metrics are now tagged with `engineMode` (the deployment flag / rollout cohort) and `activeEngine` (the engine actually driving playback at the moment of the event — the two legitimately diverge under platform pins, the Tauri upgrade, and per-source videojs routing), so the two engines are comparable during soak and selection-policy anomalies are visible. See `docs/NATIVE_AUDIO_ENGINE.md`.
- Worker event-loop stall watchdog (#43), with two attribution paths. Stalls the loop recovers from: the worker samples `monitorEventLoopDelay` and, when a stall exceeds the warn threshold (default 1s, `WORKER_EVENT_LOOP_WARN_MS`), logs the Bull jobs active at that moment. Stalls that end in a liveness kill: the watchdog's interval can never fire while the loop is pegged, so the heavy queues (`worker-scheduler`, `library-scan`) log an unconditional `job-start` breadcrumb — the last log line before the kill names the culprit. Sample cadence is configurable via `WORKER_EVENT_LOOP_SAMPLE_MS` (default 5s).

### Fixed

- Genre radio, auto-mixes, and every other generated queue are no longer dominated by the same 1-3 artists (#46). All generation surfaces now select through one shared damped-proportional artist allocator (each artist weighs `n^alpha`, default alpha `0.5`, under a hard per-artist ceiling, default 30% of queue size — both env-tunable via `GENERATION_ARTIST_WEIGHT_ALPHA` / `GENERATION_ARTIST_SHARE_CEILING`), so large discographies still carry more weight than one-hit wonders without ever being a majority. Pool construction biases fixed everywhere: genre radio prefers track-level genre evidence (Last.fm track tags, Essentia) over whole-discography artist tags and samples pools uniformly instead of taking a deterministic unordered slice (decade/mood/workout/discovery/favorites radio and the vibe fallbacks likewise); the mix artist-cap's refill-after-relaxation no longer un-caps itself (a shorter diverse playlist beats a full-length dominated one); mood buckets sample a 500-track quality band instead of a deterministic top-100; the Subsonic `getSongsByGenre` alphabetical slice became a day-stable seeded shuffle (pagination stays coherent within a day); and the frontend's no-op client-side "diversifier" was removed (diversity is enforced server-side). Daily/weekly mixes remain deterministic per seed. The playlist-diversity baseline script now also asserts the weighting bound on its artist-skewed stratum.

### Changed

- The Helm chart's backend-worker liveness probe gets busy-loop headroom: `timeoutSeconds` 10 → 25 and `failureThreshold` 3 → 4 (~2 minutes of sustained event-loop saturation before a kill, up from ~90 seconds). `/health/live` answers unconditionally, so probe timeouts indicate a busy single-threaded worker, not a dead one; true deadlocks still get killed.

## [1.6.1] - 2026-07-08

### Fixed

- The empty-string overwrite hazard is closed for **all** stored secrets, not just TIDAL. `POST /api/system-settings` now treats every encrypted secret field (`lidarrApiKey`, `lidarrWebhookSecret`, `openaiApiKey`, `fanartApiKey`, `lastfmApiKey`, `audiobookshelfApiKey`, `soulseekPassword`, `spotifyClientSecret`, `ytMusicClientSecret`) as write-only with explicit semantics: a non-empty value replaces the secret, an empty string is a no-op (so a settings-form round-trip can never wipe a stored credential), and `null` explicitly clears it. The guard iterates the canonical `ENCRYPTED_SETTINGS_COLUMNS` list, so future secret columns are covered automatically, and the post-save consumers (`.env` file sync, Lidarr webhook auto-configuration) resolve the same effective values — previously the `.env` sync wrote `null` over `LIDARR_API_KEY`/`FANART_API_KEY`/`OPENAI_API_KEY`/`AUDIOBOOKSHELF_API_KEY` on the identical empty-string round-trip. Note: clearing a secret from the settings UI (by emptying the field) is no longer possible — disable the service instead, or send an explicit `null` via the API. The Soulseek connection is also no longer bounced when the settings form round-trips an empty password.
- Library scans no longer starve the worker's event loop and get the worker killed. The 1.6.0 opus-duration fix made every file pay for a full-file `duration: true` parse; with the scanner's 10-way concurrency a large scan pegged the single Node thread for minutes, so Bull couldn't renew job locks ("Missing lock"/"job stalled" errors, scans endlessly re-queued) and the liveness probe timed out until the kubelet killed the worker — on repeat, on both replicas. The scanner now does a cheap header-only parse first and pays for the full-file parse only when the header lacks a duration (ogg/opus, e.g. YouTube downloads), preserving the 1.6.0 fix at a fraction of the cost.
- "Remove from playlist" works again (#34). The playlist page reads through the React Query cache, but the remove handler never updated or invalidated it after the DELETE succeeded, so the track stayed visible with no feedback (its sibling pending-track handler invalidated correctly, which is why only regular removals appeared broken). The removed row now disappears from the cache immediately (matching the backend's item-id-first/track-id-fallback semantics), the playlist is refetched for authoritative state, and a failed removal now shows an error toast instead of being logged silently.
- The "When Primary Source Fails: Skip" setting is now honored when the primary download source is unavailable _before_ dispatch. Previously the album download processor silently rerouted to any other available source (which is how downloads configured TIDAL-primary-with-Skip ended up in Lidarr); now an unavailable primary with Skip fails the job with a clear error, an explicitly configured fallback is dispatched only if that fallback service is itself available (failing the job otherwise, even when a third source is up), and only legacy settings rows with no stored fallback preference keep the old auto-detect rerouting. Pre-existing limitation, unchanged by this fix: manual album downloads have two dispatch pipelines (TIDAL, and the Lidarr-backed download manager), so a non-TIDAL selection — including a `soulseek` fallback — is still executed by the Lidarr-backed manager.
- Saving system settings can no longer silently wipe the admin TIDAL download connection. `POST /api/system-settings` previously accepted `tidalAccessToken`/`tidalRefreshToken`/`tidalUserId` and wrote whatever the settings form round-tripped — so any Save from a page loaded before (or without) the device auth overwrote the stored tokens with empty values, after which downloads silently rerouted away from TIDAL. These credential fields are now ignored by the general settings save and are managed exclusively by the `/api/system-settings/tidal-auth` device flow.

### Security

- `GET /api/system-settings` no longer returns decrypted TIDAL access/refresh tokens to the browser. The response now carries a `tidalConnected` boolean instead, and the settings UI derives TIDAL connection status from it (previously it inferred "connected" from `tidalUserId`, which survives a token wipe and could show a connected state with no working credentials).

## [1.6.0] - 2026-07-08

### Added

- YouTube URL paste support on the search page: paste any YouTube link to stream it instantly or — as an admin — download the audio into your music library for offline listening (great for long DJ sets). Downloads run as background jobs with live progress on the preview card; the server watches each job and imports the file with a library scan when it finishes, even if you navigate away mid-download. Pasted-video playback survives queue restore and cross-device resume. Requires the ytmusic-streamer sidecar with the shared music volume mounted (`/music`, configurable via `YT_DOWNLOAD_DIR`); Helm deployments need an RWX music volume in multi-node clusters.
- Coarse feature flags for the ML/recommendation subsystems, all defaulting ON: `AUDIO_ANALYSIS_ENABLED` (audio analysis queueing, mood buckets, `/api/analysis`, `/api/vibe`), `DISCOVERY_ENABLED` (Discover Weekly cron/processors, `/api/discover`, `/api/recommendations`), and `AUTO_PLAYLISTS_ENABLED` (Made For You mixes, `/api/mixes`). Disabled prefixes stay rate limited and return `404` with `code: FEATURE_DISABLED`, the matching background workers are not registered, and enrichment completion ignores audio/CLAP work while audio analysis is off. The CLAP analyzer machine callbacks (`/api/analysis/vibe/failure`, `/api/analysis/vibe/success`) remain mounted so in-flight analysis work can still report results.
- `GET /api/system/features` now reports the configured `audioAnalysis`, `discovery`, and `autoPlaylists` flags alongside the detection-based fields; the frontend hides the corresponding home and Explore sections (Recommended, Discover Weekly, mixes, mood pills, mix Refresh actions), pages (`/discover`, `/mix/[id]`, `/vibe`), and TV Discovery nav link when a flag is off.
- Helm chart values `config.features.audioAnalysis` / `config.features.discovery` / `config.features.autoPlaylists` (default `true`) that render the new env vars on the backend, backend-worker, and AIO workloads.
- Mixed-media play queue: podcast episodes and music tracks now coexist in one queue. Queue music behind a playing episode (or queue episodes behind music) without interrupting what is playing; next/previous and auto-advance walk the queue across media types.
- "Play next" and "Add to queue" actions for podcast episodes via a new episode overflow menu on the podcast page (blocked inside Listen Together sessions, which remain music-only).
- Player queue panels (overlay player and `/queue` page) render episode entries with podcast cover art and show titles, and can play or remove them like tracks.
- Persisted playback state (server and local) round-trips mixed queues; queues saved by older clients are migrated as music tracks automatically.

### Fixed

- Invite-code registration is now race-safe. The use-count check and increment were separated (check read before the transaction, increment unconditional), so two concurrent registrations on a single-use code could both succeed and push `useCount` past `maxUses`. Consumption is now an atomic conditional update (`useCount < maxUses`) inside the registration transaction; if no use remains the transaction aborts and no account is created.
- The `library-scan` queue no longer grows Redis unbounded. Most enqueue sites added scan jobs without retention options, so completed/failed records accumulated forever. The queue now defaults to keeping the last 100 completed (still enough for the recent-job status lookup) and 200 failed jobs.
- Discover Weekly generation failures are no longer recorded as success. The job processor swallowed exceptions (Last.fm/MusicBrainz outage, no seeds, DB error) into a resolved `{ success: false }` payload, so Bull marked the job `COMPLETED`, never retried it, and it was invisible in bull-board. The processor now re-throws, and the `discover-weekly` queue retries up to 3× with exponential backoff. The default recommendation path is idempotent per (user, week), so a retry replaces rather than duplicates the batch.
- Auto-generated mixes (High Energy, Late Night, Happy, Melancholy, Dance Floor, Acoustic, Instrumental, mood, Road Trip, Key Journey) now shuffle with a seeded Fisher-Yates instead of a biased `Array.sort()` comparator that returned a stateful value — a non-transitive comparator V8 evaluates into a skewed, non-uniform ordering. Mixes stay deterministic per day; Key Journey now seeds each musical key independently so per-key picks aren't correlated.
- Audio file streaming uses `stream.pipeline()` instead of a raw `pipe()` with hand-rolled teardown, so read errors and client disconnects propagate and destroy both streams cleanly (a client aborting mid-stream is no longer logged as a server error). Soulseek download timeout cleanup and post-download verification no longer block the event loop with synchronous `fs` calls (`existsSync`/`unlinkSync`/`statSync` → async `rm`/`stat`).
- Bulk YouTube downloads (paste a channel/playlist → "Download all") now land coherently instead of scattering. A **channel** download is collapsed under one artist (the channel) — its videos no longer fragment across per-DJ artists or "Unknown Artist" — by stamping the channel as artist/album-artist/album. A **playlist** download keeps each track's native artist, since playlists are commonly multi-artist collections, so the real artists are preserved. Either way the tags are written with ffmpeg (stream copy, no re-encode) rather than mutagen, because mutagen-written Vorbis tags were silently unreadable by the library scanner's metadata parser and kept those files from importing at all.
- The library scanner now reads opus/ogg track durations (`parseFile` is called with `{ duration: true }`), fixing YouTube-downloaded (and other opus) tracks that imported with a 0:00 run-time.
- Service-worker image cache keys no longer include the rotating auth token, so cached cover art survives the daily token rotation instead of being re-downloaded every 24 hours.
- Pausing playback while the lazy-loaded Video.js engine chunk is still downloading now completes the pending track load with autoplay suppressed (instead of silently dropping it), and pressing play during the download starts the queued track once ready rather than restarting the previous source from position 0; stopping still cancels the pending load, and the previously playing track is halted immediately when a segmented stream is selected.
- The custom server's backend proxies (`/api`, `/rest`, Listen Together socket) now register their error handlers through the http-proxy-middleware v3 `on.error` API, restoring the structured 503 JSON response (`{ error, code }`) when the backend is unreachable — the previous v2-style `onError` option was silently ignored, so clients received hpm's plain-text default error instead.
- Playing an episode from the podcast page while a queue is active now merges the episode (plus its not-yet-queued newer episodes) into the queue after the current item instead of replacing the whole queue, so queued music survives.
- Skipping away from an episode before its saved-progress lookup finishes no longer seeks (and seek-locks) the newly playing item to that episode's resume position.
- Skipping away from a playing episode (next/previous, play-now, queue jump, or picking another episode) now saves its listening position first, so manual skips no longer silently lose up to ~30s of podcast progress.
- Advancing the queue into a partially-listened episode now waits for the saved-progress lookup (bounded by a 2s budget) and starts the stream at the resume position, instead of starting at 0:00 and racing a post-load seek that could be dropped.
- Completed YouTube downloads no longer enqueue one full-library scan **each**: scans are coalesced so a bulk playlist/channel download triggers at most one queued scan at a time, plus exactly one follow-up scan for files that finish while a scan is already running (previously a 200-item "Download all" queued ~200 serial full-library rescans).
- Albums are now resolved by **release-group MBID first** during scans, so two different albums that share a title (e.g. two self-titled albums by different artists in a compilation-heavy library) no longer merge into one. Albums wrongly merged by the 1.5.0-and-earlier logic do not separate on a routine rescan (unchanged files are skipped) — force a full re-scan (or touch the files) to apply the corrected grouping retroactively.
- The library scanner no longer crashes (and no longer flags files `UNREADABLE_METADATA` on every rescan) when a tagged file's release group already exists under a different artist row — common for compilations without `albumartist` or inconsistent "A & B"/"B & A" artist tags. The artist-scoped album lookup now falls back to the global release-group MBID lookup, and album creation recovers from unique-constraint races the same way artist creation already did.
- Untagged files in a folder whose tagged siblings created a real album no longer split into a duplicate same-titled album; they now title-match the artist's existing albums. The same forced-full-re-scan note as above applies for retroactive fixes.
- Disabled ML subsystems answer with their documented contract again: with `AUDIO_ANALYSIS_ENABLED=false`, `/api/analysis/*` returns `404` with `code: FEATURE_DISABLED` instead of `403` (the internal-secret guard is now scoped to the two CLAP callback routes rather than the whole router).
- Removing the currently-playing last queue item no longer silently discards the playing episode's listening position; the next item starts through the shared resume path (partially-listened episodes resume instead of restarting at 0:00).
- Queueing an album while a podcast episode is playing with shuffle on now actually shuffles the seeded queue (it previously seeded sequential play order).
- Rapidly pressing next past a podcast episode now works: the queue index advances immediately instead of blocking on the episode's saved-progress lookup (which could hold the skip for up to 2s and re-land on the same episode), and two rapid "Add to queue" actions no longer produce a shuffle order that skips one of the added items.

### Changed

- Cover art is now resized server-side to the requested size (snapped to a 64–768px allowlist, never upscaled) and served as WebP when the browser supports it, instead of shipping multi-megapixel originals to thumbnail-sized renders. Resized variants are cached in Redis per size+format for both external and native (on-disk) covers — native variants are keyed by file identity (path, mtime, size) so conditional revalidations are answered without re-decoding.
- All `/api` traffic is now streamed through the custom server's proxy (like `/rest` and the Listen Together socket) instead of being buffered by a Next.js route handler, preserving backend gzip compression and response streaming. The route handler remains as a fallback.
- The Video.js segmented-playback engine is lazy-loaded only when a DASH/segmented stream is selected, removing ~730 kB of JavaScript from every page's first load (home route JS: 2065 kB → 1336 kB).
- Social presence and notification/download polling now pause while the app tab is hidden and refetch immediately when it becomes visible again, cutting background network chatter on mobile.
- Docker Compose (split-stack `backend`/`backend-worker` and AIO) now forwards the `AUDIO_ANALYSIS_ENABLED`, `DISCOVERY_ENABLED`, and `AUTO_PLAYLISTS_ENABLED` feature flags from `.env` (default `true`), so setting them actually reaches the containers — previously only Helm deployments could use the flags advertised in `.env.example`.
- The custom server's streaming `/api` proxy honors the configurable time-to-first-byte timeouts again: `PROXY_REQUEST_TIMEOUT_MS` (default 20s) and `PROXY_IMPORT_PREVIEW_TIMEOUT_MS` (default 90s), answering `504` with `code: UPSTREAM_TIMEOUT` like the previous route handler — the proxy migration had silently replaced them with a fixed 120s inactivity timeout and a `503`.

### Security

- The `ALLOWED_ORIGINS` allowlist is now **enforced**. When it is configured, a cross-origin request from an unlisted origin is denied instead of being logged and reflected back anyway (which, combined with `credentials: true`, silently made the knob a no-op). Behavior is unchanged for the self-hosted default: with no `ALLOWED_ORIGINS` set, all origins are still allowed. The origin decision is now a unit-tested `isOriginAllowed` helper.
    - **Upgrade note:** `docker-compose.yml` ships `ALLOWED_ORIGINS` with a localhost-only default (`http://localhost:3000,http://localhost:3030`). Deployments using the default same-origin `/api` proxy are unaffected, but if your browser talks to the backend on a **different origin** (`NEXT_PUBLIC_API_URL` set, or `NEXT_PUBLIC_API_PATH_MODE=direct`) and you access the app from a LAN IP or reverse-proxy domain, you must set `ALLOWED_ORIGINS` to include that origin or API requests will fail CORS preflight after upgrading.
- `ALLOWED_ORIGINS` enforcement now also covers the credentialed CORS paths that reflected any request origin: audio stream responses (`audioStreaming`), cover art responses (`/api/library/cover-art`), and the Listen Together socket.io HTTP long-polling transport. Unset-`ALLOWED_ORIGINS` (self-hosted default) behavior is unchanged: all origins allowed. In all three paths, "denied" means the CORS response headers are omitted — the request itself is still served, so same-origin traffic and requests proxied through the frontend server are unaffected by the allowlist; only genuinely cross-origin browser access from an unlisted origin is blocked (by the browser). Note that WebSocket connections are not subject to CORS at all; the Listen Together socket does not rely on origin checks there — its handshake requires a JWT supplied by application JavaScript (`handshake.auth.token`, never a cookie), which cross-site pages cannot obtain.
- YouTube downloads are now **admin-only, enforced server-side**: `POST /api/youtube/download`, the download status/list endpoints, and cancel all require the admin role (streaming and URL preview remain available to every authenticated user), matching the app's existing downloads model. The download buttons, "Download all", and the YouTube downloads view are hidden for non-admin users, and non-admins no longer poll the downloads endpoints.
- The ytmusic-streamer sidecar no longer accepts a caller-supplied `output_dir` on `/yt/download`; files are always written under the configured `YT_DOWNLOAD_DIR`. The backend additionally validates the YouTube `videoId` format (`[A-Za-z0-9_-]{11}`) before contacting the sidecar.
- External cover art fetching now caps the response size (15 MB) while streaming and decodes with an explicit sharp `limitInputPixels` (50 MP), so an oversized or decompression-bomb image fails fast instead of exhausting pod memory.
- Internal CLAP analyzer callbacks (`/api/analysis/vibe/failure`, `/api/analysis/vibe/success`) now **fail closed**. The shared-secret check is enforced by a dedicated `requireInternalSecret` middleware that rejects every request when `INTERNAL_API_SECRET` is unset — previously an unset secret combined with a missing header satisfied `undefined !== undefined` and bypassed authentication entirely — and compares the provided secret in constant time.
- Device linking (`POST /api/device-link/verify`) is now race-safe and rate-limited on the stricter tier. The unauthenticated endpoint checked `usedAt`, created a full-privilege API key, then separately marked the code used — with no transaction, so two concurrent verifies of one code could both pass the check and both mint a key (TOCTOU). The code is now claimed with an atomic conditional update (`usedAt: null`) inside a transaction before any key is minted; only the request that wins the claim issues a key, and a lost claim rolls back and returns `400` without creating one. The route also moved from the lenient general `apiLimiter` to `authLimiter`, matching its sensitivity as an unauthenticated credential mint.
- The Helm chart no longer regenerates secrets on every upgrade. `SESSION_SECRET`, `SETTINGS_ENCRYPTION_KEY`, `INTERNAL_API_SECRET`, and `POSTGRES_PASSWORD` used a bare `default (randAlphaNum …)`, which re-rolls on every `helm upgrade` — a routine upgrade invalidated all sessions/JWTs, made every AES-encrypted setting (Lidarr/OAuth/Subsonic/2FA) undecryptable, and desynced the Postgres password from an initialized data dir. The chart now looks up the existing in-cluster Secret and reuses its values, generating only on first install (precedence: explicit `secrets.*` → live Secret value → generated). Installs using `secrets.existingSecret` or pinned `secrets.*` are unchanged. See `docs/UPGRADING.md` for recovery steps if a prior upgrade already rotated your keys.
- Stored settings (integration API keys, OAuth tokens, 2FA/Subsonic secrets) are now encrypted with **authenticated AES-256-GCM** behind a versioned envelope (`v2:…`) and a per-value scrypt key derivation that uses the full key entropy. Decryption of a `v2` value now **fails closed**: a tampered or forged ciphertext throws instead of being returned as cleartext, and the previous CBC format silently truncated the documented 44-char key to 32 chars. Existing legacy (`v1`/AES-CBC) data still decrypts unchanged, and every save re-writes a value as `v2`, so the migration is transparent. A new admin endpoint `GET /api/admin/secrets-status` reports how many values are still on the legacy cipher, and `scripts/migrate-settings-to-gcm.ts` re-encrypts them in bulk (forward-only, dry-run by default). See `docs/UPGRADING.md`.
- The Lidarr webhook (`POST /api/webhooks/lidarr`) is now **rate-limited** (it was completely unthrottled) and **no longer triggers an unconditional full-library scan per event** when a download doesn't match a known job — previously a stream of unmatched webhooks could spam expensive full scans on an unauthenticated, reachable endpoint. Unmatched (external) imports still get scanned, but through a **coalesced** scan: a stable queue job id collapses any burst of webhooks into a single queued scan (there is no periodic scan to fall back on, so dropping the scan entirely would strand external imports). The webhook secret check stays fail-closed when a secret is configured; when none is set the request is still accepted (to avoid silently breaking existing Lidarr integrations) but is now rate-limited and logs a loud warning urging you to configure one. See `docs/UPGRADING.md`. (Making secret auth the hard default — which requires auto-generating the secret and reconfiguring Lidarr — is tracked as a follow-up.)
- The outbound-URL (SSRF) guard now **resolves DNS and range-checks every resolved IP** at the points the backend fetches an untrusted URL: podcast/RSS feed fetches (each redirect hop is followed manually and re-validated), the image proxy and its redirect hops, and podcast cover downloads (redirects disabled). The previous check was string-only, so a public-looking hostname whose DNS records point at a private/loopback/link-local address sailed through. The blocked ranges now cover all of `127.0.0.0/8` and `0.0.0.0/8` (previously only the exact literals `127.0.0.1`/`0.0.0.0` were rejected, so e.g. a DNS answer of `127.0.0.53` passed). Admin connection tests (Lidarr, Audiobookshelf, etc.) intentionally keep the string-only check so Docker-network and LAN hostnames keep working — those endpoints are admin-only. Residual: resolution happens at check time (DNS-rebinding window); pinning the resolved IP into the request agent is a tracked follow-up.
- Session cookies are now **`secure` by default in production**, and the reverse-proxy trust level is configurable. The cookie `secure` flag was opt-in via a raw `process.env.SECURE_COOKIES === "true"` (defaulting off), so a production deploy that forgot the flag silently shipped non-secure cookies; it now defaults to `true` when `NODE_ENV=production` and is resolved through `config.ts` (set `SECURE_COOKIES=false` for an HTTP-only local-network deploy). `trust proxy` was hardcoded to `true` (trust every hop), which let a client spoof `X-Forwarded-For` to evade per-IP rate limits; set `TRUST_PROXY_HOPS` to your real reverse-proxy depth (usually `1`) for spoof-resistant client-IP resolution. The default remains trust-all to preserve existing multi-hop setups. (Helmet already ships CSP and HSTS by default — unchanged.)
- JWT verification now **pins the algorithm** to `HS256`. All auth-class `jwt.verify` call sites (auth middleware, the `/api/auth/refresh` route, onboarding, and the Listen Together socket) pass `algorithms: ["HS256"]` so a token can never be accepted under a different or `none` algorithm. (The segmented-streaming session-token verifies use a separate `SESSION_TOKEN_SECRET` and are tracked under F37.) The `/refresh` route previously re-read the secret inline as `process.env.JWT_SECRET || process.env.SESSION_SECRET!` and cast the result to `any`; it now goes through a shared `verifyAuthToken` helper that resolves the secret from one validated source and returns a typed payload. Existing tokens (already HS256) are unaffected.
- API keys are now stored as a **keyed hash (HMAC-SHA256) at rest** instead of verbatim, so a read-only database exposure (a dump, a replica, a raw-query slip) yields only hashes, not working credentials. Validation hashes the presented key and looks it up by hash; **existing device keys keep working with no re-pairing** thanks to a transitional plaintext-lookup fallback. New keys are hashed before insert and the raw value is shown only once at creation. `GET /api/admin/secrets-status` also reports hashed-vs-plaintext key counts, and `scripts/hash-existing-api-keys.ts` migrates legacy rows in bulk (forward-only, dry-run by default). The hash pepper resolves from `API_KEY_PEPPER` → `SETTINGS_ENCRYPTION_KEY` → `ENCRYPTION_KEY` (compat alias) → `SESSION_SECRET`, and `secrets-status` exposes an `apiKeys.pepperFingerprint` (an 8-hex identifier of the pepper _value_) that must match the migration script's logged fingerprint before running it with `--apply`. See `docs/UPGRADING.md`.

## [1.5.0] - 2026-03-27

### Added

- Share links for tracks, albums, and playlists: generate tokenized links from the 3-dot track menu or album header. Links support optional expiry dates and max-play limits. Anyone with the link can listen without an account.
- Public share pages with a two-panel overlay-player layout — large album art on the left, live queue on the right — matching the authenticated player experience.
- Share pages auto-load and play the first track immediately on open; the bottom mini-player is always visible.
- Cover art and track title/artist in the share page left panel update as the queue advances, reflecting the currently playing track.
- Play-count limits work per page load (one count per visit) rather than per individual stream, so albums and playlists with max-play limits behave as expected.
- Per-track download buttons and a "Download All" action that streams the entire share as a single ZIP archive.
- Playlist shares additionally offer JSON and M3U export.
- Share-link modal lists all active links for the current resource and lets users revoke them inline.
- Admin enrichment repair endpoint (`POST /api/enrichment/repair-covers`) clears stale Cover Art Archive `NOT_FOUND` cache entries for albums with missing covers.
- Full-text search stop-word fallback: queries made up entirely of common words (e.g. "the", "a") now fall back to partial matching instead of returning empty results.
- Health endpoint now includes `version`, `uptimeSeconds`, and per-dependency `latencyMs` for operator diagnostics.
- Backend branch coverage improved from ~80% to ~83% across a broad set of routes and services.

## [1.4.0] - 2026-03-15

### Added

- Exploratory alternate playback-backend work for environments where browser audio output is limited, including a Rust playback path for true hi-res output where Chromium caps audio at 48 kHz.
- Audio engine factory that selects the best playback backend at runtime while keeping standard web audio as the default browser experience.
- Vibe map page (`/vibe` Map tab) with an interactive 2D scatter plot of the library's CLAP embedding projections, color-coded by dominant mood, backed by a cached `/api/vibe/map` UMAP worker with a circular fallback for very small libraries.
- Vibe discovery endpoints: song-path (`GET /api/vibe/path`) for interpolated musical journeys between two tracks, and alchemy (`POST /api/vibe/alchemy`) for blending multiple track embeddings into new vibe discoveries.
- M3U and M3U8 file import with deterministic local-library matching (file path, filename, exact metadata, fuzzy metadata tiers) and a preview endpoint (`POST /api/import/m3u/preview`, 2 MB limit).
- Generic background import jobs with dedicated persistence, lifecycle APIs (`/api/import/jobs` for submit, dedup/reconnect, status, list, cancel), and detached execution — independent of the existing Spotify-specific import flow.
- Activity panel Imports tab showing background import job progress, cancellation, and playlist links for completed jobs.
- Admin Library Health section showing tracks flagged as missing from disk or having unreadable metadata during library scans.
- Podcast bulk refresh (`POST /api/podcasts/refresh-all`) processing all subscribed feeds with conditional-GET and per-feed error isolation.
- OpenSubsonic bookmark persistence: `getBookmarks`, `createBookmark`, and `deleteBookmark` now store per-user track positions and return real bookmark payloads instead of no-op responses.
- Sleep timer hook with preset durations (15/30/45/60/90/120 min) and formatted countdown for upcoming player control integration.
- Architecture overview, data model reference, and feature index added to project documentation.

### Changed

- Import page now supports both streaming-service URL imports and local M3U/M3U8 file uploads with a tabbed input interface, and offers a "Run in Background" option for URL imports.
- Add-to-playlist picker now supports multi-select mode for adding a track to multiple playlists in one action.
- Podcast subscriptions now persist feed `ETag` and `Last-Modified` validators, and refresh reuses them for conditional GETs so 304 responses skip unnecessary episode rewrites.
- Last.fm no longer ships with a bundled fallback application key; operators must provide `LASTFM_API_KEY` via environment or System Settings.
- Outbound URL safety checks centralized through a shared validator, newly blocking IPv6 loopback, link-local, and unique-local redirect targets.
- README architecture diagram updated to reflect current system layout.

### Fixed

- Admin Library Health now loads and dismisses health records through dedicated `/api/admin/library-health` endpoints instead of failing on a missing backend route.
- Library validation no longer deletes unrelated health records (e.g. `UNREADABLE_METADATA`) when clearing `MISSING_FROM_DISK` entries for tracks that reappear on disk.
- Generic import job cancellation now uses an intermediate `cancelling` state so late cancellations after playlist creation record the completed playlist instead of discarding it.
- Vibe map mood colors now match the actual mood keys emitted by the backend projection payload.
- Listen Together connection indicators no longer flicker grey during brief network reconnects; a 2-second grace period absorbs transient disconnects before updating the UI.
- Volume slider popup in the full player is narrower with better spacing between the slider track and percentage label.
- UMAP projection worker entrypoint now resolves correctly in both tsx source runtime and compiled dist builds.
- AWM cross-review now takes its Codex sandbox mode from workflow/script arguments instead of hardcoding `read-only` in the script.
- AWM cross-LLM review now sends an untrimmed scoped review packet into the nested Codex reviewer so the read-only sandbox no longer depends on inner shell access.

## [1.3.4] - 2026-03-09

### Added

### Changed

- Maintainer verification now runs through repo-local AWM review and feature-plan validation scripts, adds a semantic targeted frontend coverage check, and standardizes pytest scaffolds across Python sidecars.

### Fixed

- Frontend queued-track ID memoization now stays stable when queue membership is unchanged, reducing queue-derived state churn across local playback and Listen Together sessions.
- Remote liked-track metadata now repairs itself when placeholder-only TIDAL or YouTube entries are liked or replayed, and the background TIDAL repair job no longer depends on whichever unrelated authenticated user happens to sort first in the database.
- Listen Together queue creation and shared-queue additions once again truncate overflow beyond the 500-track cap instead of rejecting oversized requests outright.

## [1.3.3] - 2026-03-07

### Added

### Changed

- Audio session management (auto-unlock, auto-suspend prevention, and navigator audio session type) is now always active on all platforms. The `HOWLER_IOS_LOCKSCREEN_WORKAROUNDS_ENABLED` environment variable has been removed — no configuration is needed for lock-screen playback on iOS or Android.
- Foreground recovery now detects tracks that finished while the screen was locked and advances to the next track instead of replaying the same one.

### Fixed

- Fixed playback not advancing to the next queued track when the phone screen is locked (Android PWA and background tabs). Browsers throttle JavaScript timers when the page is hidden, preventing the audio engine from detecting track completion. The player now listens for the native HTML5 audio `ended` event as a fallback, and foreground recovery on unlock advances to the next track when the current one finished while backgrounded.

## [1.3.2] - 2026-03-06

### Added

- Overlay icons on My Liked and Discover Weekly cards on the Home and Explore pages for clearer visual identity.

### Changed

- Discover Weekly icon changed from compass to lightning bolt across Home, Explore, and Discover hero.
- Discover Weekly and My Liked hero sections now show actual cover art from their first track instead of a placeholder icon.
- My Liked page header simplified to a single cover image instead of a mosaic grid.
- CI image builds consolidated from 8 separate workflows into a single unified pipeline with shared release-tag validation.
- Project tooling migrated from custom agent-config scripts to the AWM control plane, removing ~30k lines of legacy governance scaffolding.
- PR checks updated to use AWM-driven verification for backend coverage, frontend lint/build/coverage, and Helm chart rendering.
- Developer documentation reorganized under `docs/maintainers/` and streamlined across README, CONTRIBUTING, and TESTING guides.
- Backend runtime tests aligned with current API response shapes and behavior.

### Fixed

- Listen Together: fixed a guest recovery race where follower-side stall/handoff recovery could run in parallel with session resync after mid-track buffering, causing doubled playback or unintended stops.
- Library scan now promotes preexisting remote album rows into owned library albums when local files arrive, preventing downloaded albums from staying hidden behind `REMOTE` state.
- Track-mapping reconciliation now sweeps forward through the backlog instead of retrying the same oldest skipped rows forever, so imported provider tracks can switch over to local copies after scan.

## [1.3.1] - 2026-03-05

### Added

### Changed

- Listen Together queue hard-capped at 500 tracks: group creation silently truncates oversized queues to the first 500, and add/insert-next operations are rejected when the cap would be exceeded. The cap is also enforced when restoring groups from the database and when syncing state across backend pods, preventing pre-existing oversized groups from causing issues.
- Listen Together queue inputs are now validated only after truncation, avoiding unnecessary database work for tracks that would be discarded.
- Concurrent audio transcodes for the same track and quality now share a single ffmpeg job instead of spawning duplicates, and the transcoded file cache uses upsert to prevent duplicate-record races.

### Fixed

- Listen Together: fixed a race condition where hard-refreshing the page with a large queue could disconnect the user from the session due to the Socket.IO payload exceeding the buffer limit.
- Listen Together: fixed duplicate resume and recovery races in the playback orchestrator, including follower pause recovery and reconnect delta suppression that could cause playback state to flicker.

## [1.3.0] - 2026-03-04

### Added

- Cross-provider track mapping layer: new `TrackTidal`, `TrackYtMusic`, and `TrackMapping` tables link local library tracks to TIDAL and YouTube Music equivalents with confidence scores and staleness tracking. Active-linkage uniqueness is enforced at the database level.
- Remote track likes: users can now like/unlike TIDAL and YouTube Music tracks. Liked remote tracks appear alongside local likes on the My Liked page with provider badges.
- Remote track playback logging: plays of TIDAL and YouTube Music tracks are now recorded with full metadata, provider source, and the appropriate listen-source type.
- Unified playlist import: the `/import` page now accepts Spotify, Deezer, YouTube Music, and TIDAL playlist URLs in a single flow. A preview step shows per-track resolution status (local match, TIDAL, YouTube, or unresolved) with confidence scores before creating the playlist.
- Remote tracks in playlists: playlist items can now reference TIDAL or YouTube Music tracks directly. Playlist detail pages show provider badges and playability indicators for each track.
- Explore page: merged Home, Browse, Radio, and Discovery into a single `/explore` landing page with For You content (liked summary, Discover Weekly, Made For You mixes), library radio stations, and a provider content section with YouTube Music and TIDAL tabs.
- TIDAL browse surface: full TIDAL discovery with home shelves, explore picks, genres, moods, mixes, playlist detail, and mix detail pages — all accessible from the Explore provider tabs.
- YouTube Music browse surface: home shelves, charts, and mood/genre category browsing with playlist and album detail drill-down pages.
- Per-user provider visibility toggles: new `showYtMusicExplore` and `showTidalExplore` settings control which provider tabs appear on the Explore page.
- Public YouTube Music streaming: new unauthenticated stream and stream-info endpoints allow playback of YouTube Music tracks without per-user OAuth, using the sidecar's public search client.
- Track preview migrated to YouTube Music: artist track previews now return a YouTube Music video ID instead of a Deezer preview URL, with Redis caching.
- Auto-creation of TrackMapping on like/play: `ensureRemoteTrack` now automatically creates a remote-only TrackMapping for every provider row, enabling union-find deduplication without waiting for the background reconciler.
- Orphan reconciliation: a new `reconcileOrphans()` pass finds TrackTidal/TrackYtMusic rows with no active TrackMapping and creates gap-fill mappings for them, running before the existing reconcile pass.
- Background metadata refresh worker: periodically re-fetches metadata from TIDAL/YouTube Music APIs for provider rows that still have placeholder ("Unknown") titles or artists, updating only fields with real values.
- Background reconciliation service: periodically attempts to match remote-only track mappings back to local library tracks using ISRC and artist/title/duration similarity.
- Provider-upgrade reconciliation pass: the track-mapping reconciler now retries YT-only mappings against TIDAL and upgrades successful matches so TIDAL can be preferred in later playback resolution.
- Remote track backfill service: resolves artist and album entities for existing remote tracks that were persisted before the universal artist/album linking was added.
- Listen Together remote track support: queue inputs now accept TIDAL and YouTube Music tracks with full metadata. Playback source resolution picks the best available provider per user based on their OAuth connectivity.
- Multi-seed radio engine: radio generation from multiple seed tracks now computes a centroid feature vector and scores candidates against it, improving variety for artist/album radio.
- Reusable track list components: new shared `TrackList`, `TrackRow`, and `TrackListHeader` components replace per-page inline track tables across playlists, liked tracks, and album pages.
- Cover mosaic component: new `CoverMosaic` renders 2x2 or 3x2 cover art grids, used for playlist headers, radio station cards, and the My Liked hero.
- Radio station cards: extracted radio stations into reusable `RadioStationCard` components with daily-seeded mosaic artwork.
- Browse image caching: TIDAL and YouTube Music browse thumbnails are now cached to disk, reducing repeated external image fetches.
- iOS foreground recovery: automatic playback retry when returning to the app after iOS reclaims the audio session.
- Next-track eager preload: loads the next track before the UI state update cycle, eliminating inter-track silence gaps on iOS.
- Consecutive error circuit breaker: stops auto-advancing after 3 consecutive track failures with a user-facing toast.
- Collection-level like button: playlists and albums now have a heart button that likes/unlikes all tracks in one action.
- Inline playlist rename: playlist owners can click the title on the detail page to rename it directly. Keyboard-accessible with Enter to save, Escape to cancel.

### Security

- Timing-safe secret comparisons: Subsonic token, Lidarr webhook secret, and 2FA recovery codes now use constant-time comparison to prevent timing side-channel attacks.
- Anti-enumeration auth timing: failed login and token auth paths run a dummy bcrypt round to equalize response timing, preventing username enumeration.
- Cryptographic device link codes: link code generation now uses `crypto.randomInt()` instead of `Math.random()`.
- Safe error responses: internal exception details stripped from all API error responses across 13 route files.
- SSRF protection for podcast cover downloads: URL validation blocks private IPs, localhost, and non-HTTP(S) schemes; redirect-based bypass rejected.

### Changed

- Sidebar navigation simplified from 8 items to 5 (Home, Explore, Library, Listen Together, Audiobooks/Podcasts). Browse, Radio, Discovery, and My Liked moved into the Explore page or promoted as sidebar pins.
- My Liked pinned as a top-level sidebar link with a heart icon when the user has liked tracks.
- Home page refocused as a library-centric landing with liked summary, Discover Weekly, and community playlists. External browse content moved to Explore.
- Spotify import is now resolution-only and no longer triggers the downloader/indexer acquisition path.
- Playlist import runs inside a database transaction with duplicate-safe item writes.
- Plays table now supports remote-only entries — `trackId` is nullable with new foreign keys for TIDAL and YouTube Music tracks.
- Playlist items now support remote-only entries — `trackId` is nullable with new foreign keys for TIDAL and YouTube Music tracks.
- Playlist detail responses now resolve each item to the viewer's best available source (`local` > `TIDAL` > `YouTube`) using shared per-user mapping logic, and explicitly mark items unplayable when no connected provider can play them.
- Artist filtering expanded: library artist lists now support `remote` (artists with remote-only tracks) and `all` (library + discovery + remote) filter modes.
- TIDAL user quality cache is now invalidated immediately when the streaming quality setting is changed.
- AIO Docker image optimized: added `.dockerignore` (~1.9 GB build context reduction), production dependency pruning, and `.next/cache` cleanup for smaller images and faster rebuilds.
- Silent exception paths replaced with scoped debug logging across auth middleware, track-mapping reconciliation, and metadata refresh workers.
- Listen Together enforces a 500-track queue limit with a clear error message when starting or updating a session that exceeds it.
- Queue and track lists now use virtualized rendering for smoother scrolling with large collections.
- Polling intervals staggered with random jitter to prevent simultaneous network requests across open pages.
- YouTube Music album, artist, song, and playlist browse no longer require per-user OAuth — content endpoints fall back to public browse automatically when the user has no linked account.
- TIDAL playlist import now tries public browse when the user has no TIDAL account, so imports from shared TIDAL playlist URLs work without authentication.
- YouTube Music playlist import uses authenticated browse when available, falling back to public browse on failure.
- Listen Together now falls back across providers via TrackMapping: if a listener lacks the track's native provider, resolution checks for an equivalent on their connected provider (e.g. a TIDAL-only track can play via YouTube Music, and vice versa).
- Playlist track resolution skips mappings with no usable provider for the current user, allowing cross-provider fallback paths to activate correctly.
- YouTube Music OAuth status checks now cache negative results with a shorter TTL, reducing repeated sidecar calls for users without linked accounts.
- YouTube Music admin settings collapse the OAuth credentials section by default when no credentials are configured.

### Fixed

- Fixed remote stream duration display where TIDAL HI_RES_LOSSLESS fragmented MP4 streams reported only the first fragment's duration (~4 seconds) instead of the full track length.
- Fixed playlist and Subsonic serializers to handle nullable track references safely after the remote-track schema changes.
- Fixed track-mapping batch validation to reject payloads missing all linkage keys.
- Fixed nondeterministic mapping selection by enforcing active-linkage uniqueness and source-priority ranking at the database level.
- Fixed Listen Together to only pause/resume when the remote track actually changes, preventing unnecessary playback interruptions during sync.
- Fixed Listen Together to sync the active group reference and clamp playback indices to valid bounds.
- Fixed TIDAL sidecar DASH MPD parsing and stream segmentation, including prepending the initialization segment and detecting codec from the manifest.
- Fixed remote playback format hints: removed forced format overrides that could interfere with provider stream negotiation, and skip empty TIDAL browse shelves.
- Fixed zero-duration remote track metadata to be accepted as valid instead of failing validation.
- Fixed `/api/docs` trailing-slash handling to prevent redirect loops in the Swagger UI proxy.
- Fixed playlist cursor pagination for liked tracks and hardened playlist URL parsing edge cases.
- Fixed Spotify playlist import resilience when anonymous token endpoints fail by adding embed-row fallback parsing and enforcing local → TIDAL → YouTube resolution priority during import matching.
- Fixed remote track metadata loss on like/play where `ensureRemoteTrack` could overwrite real metadata with placeholders. Incoming placeholder values are now preserved against existing real metadata.
- Fixed reconcile unique-constraint violation where linking an orphan mapping to a local track could conflict with an existing linked mapping for the same provider row. Conflicting orphans are now marked stale instead.
- Fixed playlist import preview client timeout behavior by extending `/api/import/preview` request timeout to 60 seconds for large/slow provider resolution passes.
- Fixed YT metadata refresh to use unauthenticated `__public__` lookups instead of requiring a user OAuth session, so placeholder YT rows can still be backfilled.
- Fixed playlist import TIDAL matching to proactively restore the user’s sidecar session from saved OAuth credentials, so imports no longer depend on visiting another TIDAL surface first.
- Fixed cover mosaic single-image layout where the image could overflow its container bounds.

## [1.2.1] - 2026-02-28

### Security

- Closed an open registration vulnerability where unauthenticated users could create accounts via `/onboarding/register` after the initial admin was set up. Registration is now locked to first-user-only; all subsequent accounts require an admin-issued invite code.
- Removed the dead open-registration page and replaced it with an invite-code-gated registration flow.
- Library deletion and Lidarr integration now default to disabled in new installations, preventing accidental data loss before an admin explicitly opts in.

### Added

- Invite code system: admins can generate time-limited, usage-capped invite codes (1h to 30d, or no expiry). New users register with an invite code, display name, and email. Full CRUD for codes in the admin panel with copy-to-clipboard and revoke.
- Dedicated admin settings page at `/admin` — system configuration is now separate from user settings at `/settings`. Each page has its own sidebar, state, and save button. Non-admins are redirected away from `/admin`.
- Admin navigation links in both the desktop avatar dropdown and mobile sidebar (admin-only visibility).
- User management enhancements: admins can edit usernames, emails, passwords, and roles for existing users directly from the Users section.
- Profile pictures: upload, preview, and remove in Settings > Social. Images are automatically resized to 512x512 JPEG via Sharp. Pictures display in the avatar menu, social activity tab, and settings.
- Playback stats overlay ("stats for nerds") showing real-time codec, bitrate, sample rate, and streaming source during playback.
- API Keys section exposed in user settings so all users can generate and manage personal API keys for programmatic access.
- Show version toggle: admin setting to display the app version in the player bar.
- Library scan shortcut in the avatar dropdown menu, available without navigating to admin settings.
- Login with email: users can now sign in with either username or email address.
- OpenAPI documentation for all 338 non-subsonic backend endpoints via `swagger-jsdoc` annotations. Interactive Swagger UI at `/api/docs`.
- Deployment guide (`docs/DEPLOYMENT.md`) covering Docker Compose configuration, scaling, and production setup.
- Docker Bake file (`docker-bake.json`) for parallel multi-service image builds.
- Playlist `updatedAt` timestamp with backfill migration for existing playlists.

### Changed

- Register page fully redesigned with galaxy background, branded logo/wordmark, and invite code field. Redirects to onboarding if no users exist yet.
- Standardized action button styling across all settings sections — 12 buttons in 7 files changed from gray `bg-[#333]` to the standard white pill style used elsewhere.
- API Keys section restyled to use `SettingsSection` wrapper and standard button conventions instead of the `Button` component with brand-colored variants.
- Subsonic section layout changed from vertical right-aligned to horizontal inline, matching the email/display name row pattern.
- Save status indicator below the floating save button now has a dark backdrop pill for readability over scrolled content.
- Made For You playlist mosaics changed from circular to square with rounded corners, matching album art style everywhere else.
- Sidebar navigation link spacing adjusted to balanced `py-2` / `space-y-1` after earlier over-compression.
- Desktop logo/wordmark bumped 15% larger while maintaining 4:3 ratio. Mobile sidebar wordmark fills available space proportionally.
- Swagger UI is now accessible without authentication; auth is only required for the raw JSON spec endpoint.

### Fixed

- Profile picture serving returned JSON-serialized byte arrays (`{"0":255,"1":216,...}`) instead of binary image data because Express `res.send()` doesn't handle `Uint8Array` from Prisma. Fixed by wrapping with `Buffer.from()`.
- Profile picture avatar never recovered from initial 404 — once `imgError` was set (no picture uploaded yet), it stayed true permanently even after uploading. Added cross-component event dispatch and cache-busting query parameter.
- Library could appear empty in the UI due to the Next.js API proxy double-decompressing gzip responses. Node.js `fetch` auto-decompresses but preserves `Content-Encoding` headers, causing the browser to attempt a second decompression. Fixed by stripping compression-related headers in the proxy.
- Swagger UI returned 401 because `requireAuth` middleware blocked HTML/CSS/JS asset loading on the `/api/docs` route.
- Albums could auto-add to queue on mobile due to pointer event handling on touch devices.
- Settings save could overwrite backend-managed database fields; added guards to prevent this.

### Database Migrations

- `20260227000000` — Add `profilePicture` (BYTEA) column to User table.
- `20260227100000` — Add `updatedAt` timestamp to Playlist table with backfill from `createdAt`.
- `20260228000000` — Add `email` to User (unique), create InviteCode and InviteCodeUsage tables with indexes and foreign keys.
- `20260228100000` — Add `showVersion` boolean to SystemSettings.

## [1.2.0] - 2026-02-27

### Added

- Added experimental segmented streaming across backend/frontend, including `/api/streaming/v1/sessions` routes for create/manifest/segment/heartbeat/handoff.
- Added segmented startup diagnostics capture (`POST /api/streaming/v1/client-metrics`) plus startup baseline tooling (`backend/scripts/measure-segmented-startup-baseline.ts`) and rollout guidance.
- Added a dedicated `My Liked` playlist at `/playlist/my-liked`, backed by `GET /api/library/liked`.
- Added a shared `@soundspan/media-metadata-contract` package so backend/frontend playback, search, and socket payloads use one canonical media-source schema.
- Added push-driven social presence refresh (`social:presence-updated`) so Social activity updates immediately after playback/presence changes.
- Added `YTMUSIC_SEARCH_MODE` (`auto`, `native`, `tv`) with per-user fallback from native search to TV-parser search.
- Added segmented representation quarantine with per-representation cooldown timers and automatic re-enable for recovery.
- Added provider gap-fill loading UX: unresolved tracks show `LOADING` and stay non-interactive while provider matching is still in flight.
- Added optional iOS Howler lock-screen compatibility workarounds behind `HOWLER_IOS_LOCKSCREEN_WORKAROUNDS_ENABLED` (default `false`).

### Changed

- Streaming engine selection is runtime-controlled via `STREAMING_ENGINE_MODE`; `howler` is the default direct/primary mode and `videojs` is segmented experimental mode.
- Segmented playback in active Listen Together groups is runtime-gated by `LISTEN_TOGETHER_SEGMENTED_PLAYBACK_ENABLED` (default `false`), and segmented operator guidance moved to `docs/EXPERIMENTAL_SEGMENTED_STREAMING.md`.
- Segmented startup/handoff now uses direct-first startup, bounded staged retries, prewarm reuse, and asynchronous asset readiness in place of prior promotion-heavy startup paths.
- Segmented startup timeout is runtime-configurable via `/runtime-config` with `SEGMENTED_STARTUP_FALLBACK_TIMEOUT_MS` (1500-22000ms, default `20000`).
- Segmented readiness now emphasizes selected-representation startup readiness and requires startup segment availability before manifest promotion.
- Segmented cache storage now supports `SEGMENTED_STREAMING_CACHE_PATH` (defaulting to `TRANSCODE_CACHE_PATH`), and DASH cache keys now include schema/version suffixing.
- Playback quality now defaults to saved user quality when not explicitly requested by the client.
- Playback quality badges now come from one shared resolver used by Mini Player, Full Player, and Overlay Player, with segmented profiles surfacing canonical bitrate/codec metadata.
- The player coordinator was renamed to `AudioPlaybackOrchestrator`.
- Video.js segmented requests now use per-player VHS hooks (instead of a global hook) and disable native media tracks for consistent DASH behavior.
- Segmented startup API failures now include machine-readable `startupHint` metadata, and startup retries in `AudioPlaybackOrchestrator` now prefer backend retry hints over message-only heuristics.
- Segmented manifest/segment readiness waits now coalesce concurrent in-flight requests by session key to reduce duplicate startup work.
- `My Liked` is playlist-only (removed from Home/Radio generation), with direct sidebar/mobile navigation links.
- Track preference controls were simplified to a single heart-like action across player and list surfaces.
- Playback-state persistence writes now treat queue/index/time/shuffle as patch fields so omitted values are preserved instead of reset.
- YouTube Music `/search` and `/match` no longer require per-user OAuth restore and now run through public sidecar search clients (browse/library/stream endpoints remain OAuth-protected).
- Dynamic playlist/queue generation now spreads artist distribution more evenly to reduce clustering.
- Deezer album-cover lookup now uses multi-variant title matching (stripping bracketed descriptors/common edition suffixes) with fuzzy-scored candidate selection.

### Fixed

- Fixed transient Listen Together socket conflicts for `seek()`/`reportReady()` with bounded retry, backoff, and jitter.
- Fixed segmented-playback recovery so local player state remains authoritative for resume position and play/pause intent after disruptions.
- Fixed long buffering/spinner stalls by keeping heartbeat checks active during buffering and retrying segmented startup within bounded stage/window budgets before surfacing timeout errors.
- Fixed Listen Together cold-start stalls where play could time out before initial DASH assets were ready; startup retry windows now account for build-in-progress sessions.
- Fixed repeated handoff/reseek churn with per-track cooldowns, bounded retries, and explicit handoff skip diagnostics.
- Fixed token/session race cases during in-flight handoff so manifest/segment validation tolerates session ID swaps without intermittent 403 stalls.
- Fixed segmented cache lock races across backend pods and improved cross-pod segmented readiness behavior.
- Fixed segmented `sendFile` and manifest-relative chunk path handling so `.m4s`/`.webm` requests remain stable across route variations.
- Fixed ffmpeg compatibility across builds by probing DASH flag support at startup and retrying generation without unsupported flags when needed.
- Fixed low-latency DASH muxing gaps by using capability-aware `-ldash`/fragment-duration tuning and UTC timing fallbacks.
- Fixed Video.js DASH startup behavior to use a low-latency startup buffer target (~0.4s for 0.2s fragments) while restoring steady-state buffering for VOD after startup.
- Fixed local original-quality segmented output to generate lossless FLAC-in-fMP4 segments when supported, with controlled fallback when unsupported by client/runtime.
- Fixed remote-provider segmented generation flakiness (including short TIDAL starts) by adding ffmpeg reconnect/read-timeout input flags for remote sources.
- Fixed segmented storage growth with periodic `segmented-dash` pruning, active-session protection, minimum-age guardrails, and configurable size/interval thresholds.
- Fixed silent mid-track pauses by adding unexpected-pause telemetry and running segmented/transient recovery attempts before hard stop.
- Fixed stale resume-time regressions and same-source reset loops that could cause wrong start offsets, mid-track starts, unexpected skips/stops, or restart loops.
- Fixed overlay player control geometry (`+` alignment) and Up Next opening so current-track centering settles correctly after panel/layout animation.
- Fixed social presence rows to correctly distinguish `Playing`, `Paused`, and idle states (including long-paused idle behavior), with direct artist/song links where available.
- Fixed Discover state transitions so recently generated playlists stay in resolving/loading states (with short retries) instead of flashing "Generate Now."
- Fixed Related-tab recommendations by correcting Last.fm similar-artist cache keying/name lookup and adding local-library fallback paths when Last.fm is sparse.
- Fixed noisy frontend `EACCES` image-cache write errors in read-only filesystems by disabling on-disk ISR/image cache flushing.
- Fixed missing-cover regressions by expanding native cover healing to Cover Art Archive, provider-chain lookup, and Deezer fallback with in-flight dedupe/cache refresh.
- Fixed CLAP rerun stalls where progress could remain "running" with idle workers by resetting queued/retry tracks to pending and hardening Redis enqueue retry behavior.
- Fixed `My Liked` row actions to reflect canonical liked state reliably.
- Fixed duplicate Listen Together host next/previous socket emits by debouncing host transport controls.
- Fixed split-stack and AIO Docker builds that could miss the shared media metadata contract in build contexts.
- Fixed library scan pollution from hidden dotfiles (including transcode artifacts) by omitting dotfile paths.
- Fixed segmented chunk 404 handling to trigger fresh transcode creation instead of waiting for full failure paths.

## [1.1.2] - 2026-02-20

### Added

- Album pages now include one-click thumbs-up/thumbs-down actions that apply to every track on the album in a single batch update.

### Changed

- Home data loading now uses bounded featured-playlist and audiobook queries, reducing homepage overfetch.
- Frontend API routing now supports explicit `NEXT_PUBLIC_API_PATH_MODE` (`auto`, `proxy`, `direct`) for clearer proxy/direct deployment behavior.
- Settings now code-splits heavy/admin sections, reducing initial settings page JavaScript payload.
- Streaming sidecar checks now use keep-alive and short-lived dedupe caching to reduce repeated provider/auth status calls.
- Deployment docs now clarify frontend build-time vs runtime environment behavior and include centralized container-by-container environment variable references.
- Backend scale defaults were raised for DB and auth throughput, and related deployment command examples were refreshed.
- Additional governance/process updates tightened agent documentation, policy checks, and release-note workflow enforcement.
- Volume startup normalization now uses one shared parsing/clamping policy so reloads restore the same effective player volume more consistently.
- Playback-state persistence now stores explicit play/pause intent so reload behavior can restore whether playback should resume or remain paused.

### Fixed

- Reduced unnecessary client API traffic by removing render-phase state writes and consolidating overlapping polling ownership in activity/download/playback flows.
- Added backend response compression for compressible API responses while excluding stream/media and `no-transform` responses.
- Added missing `next/image` `sizes` attributes across fixed-size image callsites to improve responsive image selection.
- Fixed frontend API auto-mode to default to same-origin proxy routing (instead of inferring direct `:3006` calls on non-canonical ports), preventing empty library views when inferred backend origin is wrong.
- Thumbs up/down interactions now apply optimistic state immediately without waiting on in-flight preference-query cancellation, reducing visible click latency.
- CLAP enrichment progress now stays below 100% while work remains and derives failed counts from track status, preventing “1 remaining at 100%” and phantom-running enrichment states.
- Vibe embedding queue writes now mark tracks as `processing` only after successful Redis enqueue, preventing false processing status when enqueue fails.
- Fixed analyzer/reconciliation edge cases (including empty-result loop handling) that could leave enrichment status appearing active longer than expected.
- Lyrics requests no longer cache timeout/service failures as immediate “no lyrics” results; failed lookups now surface retriable errors and empty `source=none` lyric responses refresh quickly.
- Settings page hydration now blocks default-value rendering until saved settings load, and failed settings loads retry on focus/online recovery.
- TIDAL status checks now lazily restore user OAuth from saved credentials, reducing false “not authenticated” states after sidecar restarts.
- Album gap-fill provider status caching now expires negative availability quickly, so transient status failures stop suppressing matching for long windows.
- Missing native album covers now self-heal by downloading and storing a fresh local image immediately, then routing follow-up requests back to the local cover path.

## [1.1.1] - 2026-02-20

### Added

- Added a shared track overflow menu across player, queue, and list surfaces with quick actions like Play Now, Play Next, Add to Queue/Playlist, and context-specific remove actions.
- Added broader playback controls in key surfaces, including Save Queue as Playlist, queue-end controls in the mini player, and thumbs actions in more track lists.
- Added clearer action affordances across discovery/playlist/artist views with consolidated action rows and Play All/Radio pill-style controls.

### Changed

- Rolled out additional UI polish in player/list surfaces, including consistent electric-blue accent usage and control/layout refinements.
- Removed Copy Link actions from overflow menus and overlay player to simplify action menus and reduce clutter.

### Fixed

- Fixed queue insertion behavior so Add to Queue appends to the queue tail instead of being inserted after the current track.
- Fixed overlay player layering so playlist picker/menus render inside the correct z-index context.
- Fixed mobile track-row spacing and control sizing on small screens.
- Fixed track-overflow menu typing mismatches that could break queue actions in some views.

## [1.1.0] - 2026-02-19

### Added

- Added a canonical release notes template and generator workflow for repeatable release publishing.
- Added queue-end auto Match Vibe continuation so playback can extend automatically when repeat is off and Listen Together is not active.
- Added shared thumbs preference controls and supporting tests across player/list surfaces (`trackPreferenceSignals`, shared button component, and regression coverage).

### Changed

- Clarified product direction and branding language across docs/UI.
- Extended thumbs preference actions to the playback and list surfaces where users triage tracks (overlay, full player, album tracks, and playlist rows).
- Updated thumbs visuals to icon-only controls with solid white active state and removed the overlay thumbs pill/container chrome.
- Strengthened local agent governance for shared `.agents/**` concurrency handling and documented/enforced release-notes process policy.

### Fixed

- Reduced repeated-artist clustering across radio/vibe/discovery recommendation paths and applied light thumbs weighting.
- Fixed repeated thumbs taps so active thumbs-up/down cleanly toggle back to neutral; opposite action now cleanly overrides prior state.
- Fixed intermittent UI navigation stalls by re-enabling sidebar route prefetch and bypassing Next.js route-transition requests in the service worker.

## [1.0.1]

### Added

- Added a one-command maintainer release-prep flow (`npm run release:prepare -- --version X.Y.Z`) that synchronizes frontend/backend package versions, Helm chart version/appVersion, and release image tags, with hard-coded package-name validation.
- Helm chart release workflow now waits for release-tagged GHCR images before publishing chart artifacts to `gh-pages`.

### Changed

- Refreshed the home experience with a larger layout footprint, updated title-bar presentation, and updated home imagery.
- Hardened release automation by ensuring Node prerequisites are available for workflow steps that execute Node commands.
- Updated preflight/index validation flow to rebuild indexes before strict verification, reducing stale-index blocking during release checks.

### Fixed

- Activity Social tab no longer flickers to "Social status unavailable" during transient refresh failures when cached online users are already available.
- Fixed off-theme discover play controls so they match the active UI color system.
- Fixed weekly playlist state handling so generated playlists no longer disappear during follow-up refreshes.
- Fixed recommendation diversity regression where radio/mix outputs could over-concentrate on a small set of artists.

## [1.0.0]

### Added

- Rebrand baseline initialized for soundspan.
