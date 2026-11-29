"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, MonitorSmartphone } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/Button";
import { useAudioControls } from "@/lib/audio-controls-context";
import { cn } from "@/utils/cn";

const label = "Продолжить с другого устройства";

/** Requests a previously saved position only after the user presses the button. */
export function ContinuePlaybackButton({
    compact = false,
}: {
    compact?: boolean;
}) {
    const { continueFromAnotherDevice } = useAudioControls();
    const request = useRef<AbortController | null>(null);
    const [pending, setPending] = useState(false);
    useEffect(() => () => request.current?.abort(), []);

    async function handleContinue() {
        if (request.current) return;
        const controller = new AbortController();
        request.current = controller;
        setPending(true);
        try {
            const outcome = await continueFromAnotherDevice(controller.signal);
            if (controller.signal.aborted) return;
            if (outcome === "unavailable")
                toast.info("На других устройствах нет недавнего трека.");
            if (outcome === "in-group")
                toast.info(
                    "Завершите совместное воспроизведение, чтобы продолжить с другого устройства.",
                );
        } catch {
            if (!controller.signal.aborted)
                toast.error(
                    "Не удалось загрузить очередь с другого устройства. Повторите попытку.",
                );
        } finally {
            request.current = null;
            if (!controller.signal.aborted) setPending(false);
        }
    }

    return (
        <Button
            type="button"
            variant={compact ? "icon" : "secondary"}
            className={cn(
                compact
                    ? "text-content-muted hover:text-content"
                    : "w-full text-sm",
            )}
            aria-label={label}
            aria-busy={pending}
            title={compact ? label : undefined}
            disabled={pending}
            onClick={() => void handleContinue()}
        >
            {pending ? (
                <Loader2
                    className="h-[18px] w-[18px] animate-spin"
                    aria-hidden="true"
                />
            ) : (
                <MonitorSmartphone
                    className="h-[18px] w-[18px]"
                    aria-hidden="true"
                />
            )}
            {!compact && (pending ? "Загружаем очередь…" : label)}
        </Button>
    );
}
