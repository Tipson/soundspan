import type {
    CensorshipDecision,
    CensorshipEventLabel,
    CensorshipJobState,
    CensorshipKind,
    CensorshipTrackLabel,
} from "@/lib/api/censorship";

/** Localized lifecycle states; unset means the track has not been analyzed. */
export const jobLabels: Record<CensorshipJobState, string> = {
    QUEUED: "В очереди",
    RUNNING: "В работе",
    RETRY_WAIT: "Ожидает повтора",
    COMPLETED: "Завершено",
    FAILED: "Ошибка",
    SUPERSEDED: "Заменено новой проверкой",
    CANCELLED: "Отменено",
};
/** Labels for machine outcomes, without implying a universal negative. */
export const machineLabels: Record<CensorshipDecision, string> = {
    SUSPECTED: "Есть подозрительные места",
    NO_FINDINGS: "Признаков в проверенном материале не найдено",
    INSUFFICIENT: "Недостаточно данных",
};
/** Track-wide human decision vocabulary. */
export const trackLabels: Record<CensorshipTrackLabel, string> = {
    CENSORED: "Цензура подтверждена",
    NO_CENSORSHIP: "Цензура не обнаружена",
    DIFFERENT_VERSION: "Другая версия",
    UNDETERMINED: "Не определено",
};
/** Event-only human annotations. */
export const eventLabels: Record<CensorshipEventLabel, string> = {
    MUTED: "Приглушено",
    BLEEPED: "Заменено сигналом",
    REVOICED: "Перепето",
    CUT: "Вырезано",
    MASKED: "Замаскировано",
    WORD_PRESENT: "Слово слышно",
    ARTISTIC_EFFECT: "Художественный эффект",
    DIFFERENT_VERSION: "Другая версия",
    UNCLEAR: "Неясно",
};
/** Machine signal vocabulary, distinct from review labels. */
export const kindLabels: Record<CensorshipKind, string> = {
    BLEEP: "Тональный сигнал",
    MUTE_MIX: "Провал громкости",
    MASK_OR_VOCAL_MUTE: "Маскировка или приглушение вокала",
    CUT_OR_INSERT: "Вырезка или вставка",
    REVOICED: "Замена вокала",
    TEXT_DIFFERENCE: "Расхождение текста",
    VERSION_DIFFERENCE: "Различие редакций",
};
/** True while a run needs progress updates. */
export function isCensorshipActive(
    state: CensorshipJobState | null | undefined,
) {
    return state === "QUEUED" || state === "RUNNING" || state === "RETRY_WAIT";
}
/** Format an exact source position without conflating target and reference clocks. */
export function timecode(ms: number, precision = false) {
    const seconds = Math.floor(ms / 1000);
    const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    return precision ? `${clock}.${String(ms % 1000).padStart(3, "0")}` : clock;
}

/** Shared styling for labeled, full-size inputs in this admin feature. */
export const fieldClass =
    "min-h-11 w-full min-w-0 rounded-lg border border-line bg-surface-elevated px-3 py-2 focus-visible:outline-2 focus-visible:outline-brand";
