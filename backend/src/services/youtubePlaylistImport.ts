/** Safety bounds and code-owned failures for public YouTube playlist imports. */
export const YOUTUBE_PLAYLIST_IMPORT_MAX_TRACKS = 10_000;
/** One extra requested entry makes a provider cap observable before import. */
export const YOUTUBE_PLAYLIST_IMPORT_REQUEST_LIMIT =
    YOUTUBE_PLAYLIST_IMPORT_MAX_TRACKS + 1;
export const YOUTUBE_PLAYLIST_IMPORT_TIMEOUT_MS = 120_000;

const messages = {
    not_found: "Плейлист YouTube не найден или недоступен.",
    incomplete:
        "YouTube вернул неполный список треков. Импорт не выполнен — повторите позже.",
    limit: `Плейлист YouTube превышает безопасный лимит импорта (${YOUTUBE_PLAYLIST_IMPORT_MAX_TRACKS} треков). Импорт не выполнен.`,
    malformed:
        "YouTube вернул некорректный список треков. Импорт не выполнен.",
    unavailable:
        "Сервис YouTube временно недоступен. Повторите импорт позже.",
} as const;

export type YouTubePlaylistImportErrorCode = keyof typeof messages;

/** Safe YouTube import failure; only a transient outage is eligible for retry. */
export class YouTubePlaylistImportError extends Error {
    readonly providerFailure: boolean;

    constructor(
        readonly code: YouTubePlaylistImportErrorCode,
        options?: ErrorOptions,
    ) {
        super(messages[code], options);
        this.name = "YouTubePlaylistImportError";
        this.providerFailure = code === "unavailable";
    }

    /** Persist code-owned text without upstream bodies, URLs, or credentials. */
    codeOwnedMessage(): string {
        return messages[this.code];
    }
}
