import type { DiagnosticAlert } from "./diagnosticAlertSender";

/** Primary transport codes shared by retry classification and outbound filtering. */
export const fallbackNetworkCodes: ReadonlySet<string> = new Set([
    "ECONNABORTED",
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "ENETUNREACH",
    "EHOSTUNREACH",
]);

const reasons = new Map([
    ["missing_metadata", "нет метаданных трека"],
    ["no_playable_match", "нет подходящей записи"],
    ["resolver_error", "ошибка поиска замены"],
    ["timeout", "истекло время ожидания"],
    ["unavailable", "источник недоступен"],
    ["http", "ошибка HTTP"],
    ["invalid", "неверный ответ"],
    ["network", "сетевая ошибка"],
]);

// Only server catalog labels, never request fields. Reject the entire label
// rather than cutting a credential, contact, domain or control sequence in half.
function catalogLabel(value: unknown, limit: number): string | undefined {
    if (
        typeof value !== "string" ||
        value.length > limit ||
        !/^[\p{L}\p{M}\p{N} ()\[\]«»'’“”,!&+–—-]+$/u.test(value) ||
        /token|cookie|bearer|password|secret|authorization|username|email|https?|www|[a-z0-9-]{24}|(?:\d[ ()+-]*){7}/i.test(
            value,
        )
    )
        return;
    return value.trim() || undefined;
}

/** Optional metadata must never suppress the terminal alert itself. */
export function projectPlaybackContext(
    event: DiagnosticAlert,
    target: DiagnosticAlert,
): void {
    if (event.kind !== "server_playback_failure") return;
    if (event.platform === "server") target.platform = event.platform;
    if (event.os === "linux" || event.os === "darwin" || event.os === "win32")
        target.os = event.os;
    if (event.source === "ytmusic") {
        target.source = event.source;
        if (
            typeof event.trackId === "string" &&
            /^[A-Za-z0-9_-]{11}$/.test(event.trackId)
        )
            target.trackId = event.trackId;
        target.title = catalogLabel(event.title, 120);
        target.artist = catalogLabel(event.artist, 80);
    }
    if (
        typeof event.correlation === "string" &&
        /^[0-9a-f]{16}$/.test(event.correlation)
    )
        target.correlation = event.correlation;
    if (event.reason && reasons.has(event.reason)) target.reason = event.reason;
    if (
        event.errorCode &&
        (fallbackNetworkCodes.has(event.errorCode) ||
            event.errorCode === "PRIMARY_TIMEOUT")
    )
        target.errorCode = event.errorCode;
    const { httpStatus, elapsedMs } = event;
    if (
        httpStatus !== undefined &&
        Number.isInteger(httpStatus) &&
        httpStatus >= 100 &&
        httpStatus <= 599
    )
        target.httpStatus = httpStatus;
    if (
        elapsedMs !== undefined &&
        Number.isInteger(elapsedMs) &&
        elapsedMs >= 0 &&
        elapsedMs <= 600000
    )
        target.elapsedMs = elapsedMs;
}

/** Telegram plain text derived exclusively from the validated JSON document. */
export function diagnosticCaption(document: string): string {
    const event: DiagnosticAlert = JSON.parse(document);
    const details = event.preload ?? event;
    const track = [event.artist, event.title].filter(Boolean).join(" — ");
    const heading = {
        server_playback_failure:
            "Не удалось воспроизвести трек: замены исчерпаны",
        playback_failure: "Ошибка воспроизведения",
        platform_error: "Ошибка платформы",
        flutter_error: "Ошибка Flutter",
        preload_failure: "Не удалось подготовить следующий трек",
        web_preload_failure: "Ошибка прогрева",
    }[event.kind];
    const context = [
        details.source,
        event.stage,
        event.preload?.phase,
        details.elapsedMs !== undefined && `${details.elapsedMs} мс`,
    ];
    const failure = [
        details.httpStatus && `HTTP ${details.httpStatus}`,
        event.errorCode,
        details.reason && reasons.get(details.reason),
    ];
    return [
        heading,
        [track, event.trackId].filter(Boolean).join(" · "),
        context.filter(Boolean).join(" · "),
        failure.filter(Boolean).join(" · "),
        [event.code, event.appVersion].filter(Boolean).join(" · "),
    ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 1024);
}
