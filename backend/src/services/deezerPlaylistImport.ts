/** Safety bounds and code-owned failures for public Deezer playlist imports. */
export const DEEZER_PLAYLIST_IMPORT_MAX_TRACKS = 10_000;
export const DEEZER_PLAYLIST_IMPORT_MAX_PAGES = 500;

const messages = {
    not_found: "Плейлист Deezer не найден или недоступен.",
    incomplete:
        "Deezer вернул неполный список треков. Импорт не выполнен — повторите позже.",
    limit: `Плейлист Deezer превышает безопасный лимит импорта (${DEEZER_PLAYLIST_IMPORT_MAX_TRACKS} треков). Импорт не выполнен.`,
    unavailable: "Сервис Deezer временно недоступен. Повторите импорт позже.",
} as const;

export type DeezerPlaylistImportErrorCode = keyof typeof messages;

/** Safe Deezer import failure; only a transient outage is eligible for retry. */
export class DeezerPlaylistImportError extends Error {
    readonly providerFailure: boolean;

    constructor(
        readonly code: DeezerPlaylistImportErrorCode,
        options?: ErrorOptions,
    ) {
        super(messages[code], options);
        this.name = "DeezerPlaylistImportError";
        this.providerFailure = code === "unavailable";
    }

    /** Persist code-owned text without upstream bodies, URLs, or credentials. */
    codeOwnedMessage(): string {
        return messages[this.code];
    }
}
