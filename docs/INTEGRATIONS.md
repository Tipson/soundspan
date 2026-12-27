# Integrations Guide

soundspan works standalone, but these integrations unlock additional discovery
and playback workflows. YouTube Music can provide the online catalog, search,
radio, and playback; Spotify URLs are import-only. Lidarr, Soulseek, and TIDAL
downloads are optional ways to create permanent server-library files and are
not required for playlist import, online playback, or device-offline copies.

For environment and secret setup, see [`CONFIGURATION_AND_SECURITY.md`](CONFIGURATION_AND_SECURITY.md).

## Lidarr

Connect soundspan to Lidarr to request/download new music and trigger imports.

### What you get

- Browse artists/albums you do not own
- Request downloads from soundspan
- Discover Weekly playlist import flows
- Automatic library sync via webhook

### Setup

1. Open **Admin** → **Download Services**
2. Enable Lidarr
3. Set Lidarr URL (for example `http://localhost:8686`)
4. Set Lidarr API key (Lidarr → Settings → General)
5. Test and save

### Networking note

Lidarr must reach the soundspan callback URL.

- AIO: default callback uses `host.docker.internal:3030`
- Split stack: usually `http://backend:3006` on compose network
- Custom Docker networking: set `SOUNDSPAN_CALLBACK_URL` to a reachable soundspan address

```yaml
environment:
    - SOUNDSPAN_CALLBACK_URL=http://YOUR_SOUNDSPAN_IP:3030
```

## Audiobookshelf

Connect your Audiobookshelf instance for audiobook playback in soundspan.

Audiobook detail metadata and section navigation are served from soundspan's
local cache. A scheduled sync keeps that cache in step with Audiobookshelf: it
adds new books within a few minutes and removes books that were deleted in
Audiobookshelf, together with their cached covers and listening progress.
Removals are deliberately cautious: a book is only removed after it has been
absent from two complete, verified library listings taken several minutes
apart, and an unreachable server or an incomplete listing never triggers
removals. Books without a recorded source library are never removed
automatically. Scheduled or manual sync also validates chapter coverage and
backfills section data for rows that do not have it yet. Multi-file
part boundaries are playable because the stream proxy exposes all files as one
byte-addressable audiobook resource.

### Setup

1. Open **Admin** → **Media Servers**
2. Turn on **Enable Audiobookshelf**
3. Set **Server URL** (for example `http://localhost:13378`)
4. Set **API Key** from the Audiobookshelf user settings
5. Test and save

## Soulseek

soundspan can connect directly to Soulseek for discovery/download flows.

> Disclaimer: You are responsible for legal use in your jurisdiction.

### Setup

1. Open **Admin** → **Download Services**
2. Enter Soulseek username/password
3. Save

### Notes

- Discovery results include filename, size, bitrate, and parsed metadata
- Download progress appears in Activity Panel
- Quality/availability depends on peer uptime and speed
- Album downloads prefer one uploader's complete album folder: a folder is only chosen when it covers at least 90% of the requested tracks and its contents clearly belong to the same album. When no folder qualifies, tracks are assembled one by one from the best individual matches.

## YouTube Music

Search and stream tracks through the YouTube Music sidecar. Public browse,
search, matching, and playback normally work without linking a Google account.
Per-user OAuth is optional and unlocks account-specific endpoints.
Global music search returns playable songs plus browsable catalog albums and
artists; provider-only artist pages keep the exact channel identity and expose
their popular tracks and albums without adding files to the local library.

> Disclaimer: Uses unofficial libraries (`ytmusicapi`, `yt-dlp`) and is not
> affiliated with Google or YouTube. Some account-specific or Premium content
> may require a linked account and the corresponding entitlement. Availability
> varies by account, region, and provider behavior; users are responsible for
> complying with YouTube's terms.

### Requirements

- Running `ytmusic-streamer` sidecar
- YouTube Music enabled in soundspan
- Optional for account-specific features: Google OAuth client configured as
  "TVs and Limited Input devices"

### Basic admin setup

1. Open **Admin** → **YouTube Music**
2. Enable YouTube Music
3. Save

This is enough for the public access modes listed below when the sidecar and
provider are available.

### Optional account linking

First create an OAuth client in Google Cloud Console, configure it in
**Admin** → **YouTube Music**, and save. Then each user who needs
account-specific features can:

1. Open **Settings** → **Integrations** → **YouTube Music**
2. Select **Open Google Sign-In Page**
3. Complete the provider authorization flow
4. Choose quality and save

### Quality settings

| Setting  | Approximate bitrate |
| -------- | ------------------- |
| Low      | ~64 kbps            |
| Medium   | ~128 kbps           |
| High     | ~256 kbps           |
| Lossless | Best available      |

### API access modes

All routes below still require soundspan authentication and
`ytMusicEnabled=true`. Browse, search, and public stream routes normally work
without a linked account, subject to sidecar availability and provider behavior.

| Mode                                                        | Endpoints                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Normally works without a linked account (sidecar-dependent) | `GET /api/browse/ytmusic/charts`, `GET /api/browse/ytmusic/categories`, `GET /api/browse/ytmusic/playlist/:id`, `POST /api/ytmusic/search`, `GET /api/ytmusic/album/:browseId`, `GET /api/ytmusic/artist/:channelId`, `GET /api/ytmusic/song/:videoId`, `POST /api/ytmusic/match`, `POST /api/ytmusic/match-batch`, `GET /api/ytmusic/stream-info-public/:videoId`, `GET /api/ytmusic/stream-public/:videoId` |
| Per-user OAuth required                                     | `GET /api/ytmusic/stream-info/:videoId`, `GET /api/ytmusic/stream/:videoId`, `GET /api/ytmusic/library/songs`, `GET /api/ytmusic/library/albums`                                                                                                                                                                                                                                                              |

## Spotify playlist import

Spotify is an import-only metadata source in soundspan: it does not stream
audio from Spotify or modify the source playlist. Paste a public playlist URL
on **Import Playlist**; no Spotify account connection is required. Private
playlists are not supported.

The default flow creates a durable background job and reports progress under
**Activity** → **Imports**; previewing remains optional. Provider pagination is
validated before a playlist is created, and repeated source positions stay in
their original order. Accepted entries are resolved to the local library or an
enabled playback provider such as YouTube Music; importing does not create
permanent audio files on the server. Availability remains dependent on
Spotify's public web responses.

### Imported playlist resync

A completed Spotify, Yandex, YouTube Music or Deezer URL import can be marked
for append-only refresh by its owner with `PUT /api/import/jobs/{jobId}/resync`
(`{ "enabled": true, "intervalHours": 24 }`). The first successful run stores a
baseline of source playlist positions and leaves the playlist untouched; later
runs append only positions that have never been observed before in that job.
Resync never removes, reorders or re-adds a known position, so manual removals,
reordering and track replacements stay intact, and a new position is skipped
when it resolves to a track already in the playlist. `POST
/api/import/jobs/{jobId}/resync/run` queues an immediate run for an opted-in
job and requires the same ownership.

Each refresh inspects at most 2,000 source positions and appends at most 100 new
positions, remembering up to 5,000 positions per job. Transient provider
failures retry after one hour; permanent failures (missing playlist, oversized
source, history limit) turn resync off for that job. A 15-minute lease plus the
playlist mutation lock prevents duplicate work across workers.

Automatic scheduling is off by default. Administrators enable it through the
`importResyncEnabled` system setting with `importResyncIntervalHours` (1–168,
default 24); the hourly scheduler sweep enqueues only due jobs, and the global
switch stops new automatic sweeps without changing per-job opt-ins. Runs that
were already queued or requested by their owner continue.
`GET /api/admin/import-resync` reports the switch, interval, eligible and due
job counts, the last success time and recent bounded failure codes without
source URLs.

## Personalized recommendations

Home, My Wave, Made For You, and Similar Tracks cross one Hybrid v2 service
boundary. The YouTube Music sidecar supplies the primary playable catalog, then
soundspan applies account-scoped likes/dislikes, playlists, meaningful listens,
early skips, persistent repeat cooldowns, mood/direction, canonical dedupe, and
artist/album diversity. Optional canonical DCLAP and Essentia features improve
content similarity without becoming a playback dependency.

A connected ListenBrainz account may contribute collaborative-filter MBIDs and
LB Radio tag candidates. The adapter is timeout-bounded, cached, circuit-broken,
and failure-isolated; partial failures are returned as `degradedSources` while
YouTube Music fallback remains playable. Soundspan feedback stays the final
ranking authority, and technical playback failures are not treated as negative
taste.

The safe default `RECOMMENDATION_ENGINE_MODE=shadow` serves baseline-v1 while
persisting a paired hybrid-v2 result. Operators should keep it there until the
read-only evaluator proves a measurable win. Remote provider audio analysis is
separately opt-in, bounded by daily budget/concurrency, and keeps only canonical
features after deleting its temporary spool asset. See
[`HYBRID_RECOMMENDATIONS.md`](HYBRID_RECOMMENDATIONS.md) for lifecycle, metrics,
CLI, and activation criteria.

## Track Mapping and Playlist Import APIs

soundspan also exposes provider mapping and playlist import routes for cross-provider workflows:

| Endpoint                                 | Purpose                                                                     |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| `POST /api/browse/playlists/parse`       | Parse Spotify, Deezer, YouTube Music, and TIDAL playlist URLs before import |
| `GET /api/track-mappings/album/:albumId` | Read provider mappings for an album's local tracks                          |
| `POST /api/track-mappings/batch`         | Persist multiple mapping links in one request                               |
| `POST /api/import/preview`               | Resolve playlist tracks (local/YT/TIDAL) without creating a playlist        |
| `POST /api/import/execute`               | Create a playlist from a resolved import                                    |
| `POST /api/import/jobs`                  | Start a provider-neutral playlist import job                                |
| `GET /api/import/jobs`                   | List the authenticated user's import jobs                                   |
| `GET /api/import/jobs/:jobId`            | Read one import job and its current progress                                |
| `POST /api/import/jobs/reconnect`        | Reconnect to an active import for the same source                           |
| `POST /api/import/jobs/:jobId/cancel`    | Cancel a queued or running import job                                       |
| `POST /api/import/m3u/preview`           | Parse and preview an uploaded M3U playlist before import                    |

The Imports activity tab exposes the created playlist while unresolved tracks
continue matching, with ready/unresolved counts and an approximate remaining
time when available. A failed history refresh preserves the last known jobs and
marks the view as stale with a manual refresh action; it is not displayed as an
empty history. Failed cancellation and unresolved-track retry actions display
an error beside the affected job without exposing raw upstream details.
Repeated actions for the same job are coalesced while its request is in flight;
actions for separate jobs remain independent.

## TIDAL Streaming

Stream unowned tracks via per-user TIDAL OAuth.

> Disclaimer: Requires TIDAL subscription and uses `tiddl` library.

### Requirements

- Running `tidal-streamer` sidecar
- TIDAL enabled in admin settings

### Per-user setup

1. Open **Settings** → **Integrations** → **TIDAL**
2. Select **Open TIDAL Authorization Page**
3. Complete the provider authorization flow
4. Choose quality and save

Streaming auth is separate from admin download auth.

### Quality settings

| Setting      | Format                 |
| ------------ | ---------------------- |
| Low          | AAC 96 kbps            |
| High         | AAC 320 kbps           |
| Lossless     | FLAC 16-bit / 44.1 kHz |
| Max / Hi-Res | FLAC 24-bit / 192 kHz  |

## TIDAL Downloads

Use TIDAL as a download source for tracks/albums.

> Disclaimer: Intended for personal use with your own subscription.

### Setup

1. Ensure `tidal-streamer` service is running
2. Open **Admin** → **Download Services**
3. Authenticate via device-code flow
4. Choose download quality and naming template
5. Save

### File naming template examples

```text
# Default
{album.artist}/{album.title}/{item.number:02d}. {item.title}

# Disc-track format
{album.artist}/{album.title}/{item.volume}-{item.number:02d} {item.title}

# With year
{album.artist}/{album.title} ({album.date:%Y})/{item.number:02d}. {item.title}
```

Default template:

```text
{album.artist}/{album.title}/{item.number:02d}. {item.title}
```

### TIDAL sidecar environment values

| Variable            | Default        | Description                   |
| ------------------- | -------------- | ----------------------------- |
| `TIDAL_TRACK_DELAY` | `3`            | Delay between track downloads |
| `MUSIC_PATH`        | `/music`       | Path for downloaded music     |
| `TIDDL_PATH`        | `/data/.tiddl` | Sidecar cache/config path     |
| `DEBUG`             | _(unset)_      | Enable debug logging          |

Main-channel image:

```bash
docker pull ghcr.io/soundspan/soundspan-tidal-streamer:main
```

`ghcr.io/soundspan/soundspan-tidal-downloader` is published as an alias of `soundspan-tidal-streamer`, and the `tidal-downloader` Compose hostname resolves to `tidal-streamer`.

## YouTube Music Downloads

Use YouTube Music as a download source for albums, the same way TIDAL works.

> Disclaimer: Uses unofficial libraries (`ytmusicapi`, `yt-dlp`). Intended for personal use.

### Setup

1. Ensure the `ytmusic-streamer` sidecar is running
2. Open **Admin** → **YouTube Music** and enable YouTube Music
3. Open **Admin** → **Download Preferences**
4. Choose **YouTube Music (Albums)** as the primary source, or pick **Try YouTube Music** as the fallback for another source
5. Save

No account link is needed for downloads — the sidecar uses public album pages.

### How it works

When a download job runs, soundspan searches YouTube Music for the album, then the sidecar downloads each track and files it under your music folder as `Artist/Album/01. Title.mp3`. The library scanner picks the album up automatically when the job finishes.

If the album is not found on YouTube Music, the job follows your **When Primary Source Fails** setting — it can hand off to Soulseek, Lidarr, or TIDAL, or skip.

### Sidecar environment values

| Variable                        | Default  | Description                           |
| ------------------------------- | -------- | ------------------------------------- |
| `MUSIC_PATH`                    | `/music` | Path for downloaded music             |
| `YT_ALBUM_DOWNLOAD_CONCURRENCY` | `1`      | Album download jobs processed at once |

### Import a full-version draft

In a track's **Полная версия трека** dialog, use **Найти оригинал**
and save a YouTube result as a draft. The backend uses the enabled
YouTube Music sidecar and FFmpeg to store an MP3 up to 16 MiB in
`MUSIC_PATH/.track-audio`. The administrator can preview the draft
before publishing it for listeners. A failed import preserves the
existing draft and published audio.

The web and Android full-version editors search Sefon using the track's
title and artist when its duration is known and at most one hour. Select a
result to stage a draft, preview the audio, and publish it separately.
The API server needs HTTPS access to the Sefon catalog and the linked MP3
on the same site or its supported CDN. Set `SEFON_HTTPS_PROXY` to route
these requests through a trusted HTTP(S) CONNECT proxy. The server checks
the MP3 format, size and duration before staging it.

## Last.fm and ListenBrainz Scrobbling

Each user can send their soundspan listening history to Last.fm and/or ListenBrainz. Connections are per user, under **Settings** -> **Scrobbling**. Plays from the web app and from connected Subsonic clients both forward.

### ListenBrainz setup

No server configuration is needed.

1. Copy your user token from `listenbrainz.org/settings`
2. Open **Settings** -> **Scrobbling**, paste the token, and click **Connect**

### Last.fm setup

The server operator needs an application key and shared secret. Last.fm requires Pro to [create a new API key](https://www.last.fm/api/account/create) or use catalog reads such as artist and track search. Existing keys can continue to scrobble without Pro. [Last.fm API access policy](https://support.last.fm/t/api-update-pro-will-not-be-required-to-use-scrobbling-methods/121188)

Set these environment values:

```bash
LASTFM_API_KEY=your_api_key
LASTFM_SHARED_SECRET=your_shared_secret
```

`LASTFM_API_KEY` may already be set for metadata enrichment; scrobbling additionally requires the shared secret. Helm users storing keys in an existing Secret must add `LASTFM_SHARED_SECRET` to it.

These two values identify your soundspan server as an application to Last.fm — like an OAuth app credential. They are not a listener account and never receive scrobbles. Each user still connects their own Last.fm account, and each user's plays go to their own Last.fm profile.

The shared secret is intentionally never displayed in any admin screen. The Scrobbling settings page reports which of the two values is missing when Last.fm is unavailable.

Then each user connects their own account:

1. Open **Settings** -> **Scrobbling** and click **Connect Last.fm**
2. Approve the connection on the Last.fm page that opens
3. Return and click **I've approved — finish connecting**

### Notes

- Each service has its own enable toggle; **Disconnect** removes the stored credential
- Scrobbles and now-playing updates are delivered in the background and retried on failure; playback is never delayed
- If a service rejects a stored credential, that connection is disabled and the user is asked to reconnect

## Podcasts

Podcast discovery and subscriptions require no credentials. Search uses the
iTunes discovery catalog. Subscriptions use each podcast's RSS feed for episode
metadata and playback.

1. Open **Podcasts**
2. Search the iTunes catalog or add an RSS feed
3. Subscribe to keep the feed in your library

## OpenSubsonic API Compatibility

soundspan exposes a Subsonic/OpenSubsonic-compatible `/rest` surface.

- Full contract and known-gap policy: [`OPENSUBSONIC_COMPATIBILITY.md`](OPENSUBSONIC_COMPATIBILITY.md)
- Split deployment client URL guidance: use frontend base URL
- Backend-direct deployments can target backend URL directly

Local smoke check:

```bash
cd backend
npm run test:smoke:subsonic-proxy
```

---

## See also

- [Configuration and Security](CONFIGURATION_AND_SECURITY.md) — Secret handling and external access settings
- [Environment Variables](ENVIRONMENT_VARIABLES.md) — Complete env var reference by container
- [Deployment Guide](DEPLOYMENT.md) — Docker and compose deployment options
- [Usage Guide](USAGE_GUIDE.md) — Navigation, playback behavior, and administration

### Sefon при воспроизведении

Для записи с известной длительностью и без явной пометки цензуры API может использовать точное совпадение из Sefon. При одинаково подходящих результатах API оставляет выбор другим каталогам. Перед выдачей новой аренды проверяются формат MP3 и длительность аудио. Буфер и ссылка существуют только в памяти API, привязаны к пользователю и не публикуют аудиоверсию в медиатеке.

Поиск, загрузка и проверка Sefon идут параллельно с YouTube Music, Яндексом и VK. API отменяет проигравшие попытки после выбора первого подходящего потока.

### Подтверждённая замена потока YouTube Music

Оператор может задать проверенное по аудио соответствие в `MUSIC_PATH/.track-audio/approved-youtube-playback.json`. Файл должен быть доступен API на чтение. Отсутствие файла сохраняет обычный выбор источников. Не добавляйте записи, совпавшие только по названию или длительности.

Каждый элемент массива содержит `youtube` с полями `videoId`, `title`, `artist`, `duration` и `native` с полями `provider` (`vk` или `yandex`), `id`, `title`, `artists`, `duration`, `contentVersion`. Длительность указывается в секундах. Сохраните метаданные обеих записей, включая пометку версии в каталоге.

Для элемента с однозначным соответствием API сначала пробует подтверждённый каталог при новом воспроизведении с начала. API проверяет метаданные и доступность потока при выдаче аренды. Запрос восстановления веб-плеера может открыть свежий поток и возобновить воспроизведение по времени. Запросы диапазона продолжают использовать уже выбранное представление.
