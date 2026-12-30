import { expect, type Page } from "@playwright/test";
import { CORE_ORIGIN } from "../../../playwright.core.config";
import {
    createSyntheticWav,
    fulfillAudioRange,
} from "../fixtures/syntheticAudio";

type Recording = {
    provider: "vk" | "yandex";
    id: string;
    title: string;
    artists: string[];
    duration: number;
    contentVersion: string;
};

/** Install exact, separate foreground and speculative leases for each fixture recording. */
export async function installNativeSourceLeases(
    page: Page,
    rows: Array<{ id: string; musicSourceRecording: Recording }>,
) {
    const audio = createSyntheticWav(45);
    const entries = rows.map((row, index) => {
        const recording = row.musicSourceRecording;
        expect(row.id).toBe(`${recording.provider}:${recording.id}`);
        return {
            row,
            foreground: (index * 2 + 1).toString(16).padStart(48, "0"),
            preload: (index * 2 + 2).toString(16).padStart(48, "0"),
        };
    });
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    const path = (value: string) => (url: URL) =>
        url.origin === CORE_ORIGIN &&
        decodeURIComponent(url.pathname) === value;

    await page.route(path("/api/music-sources/resolve"), (route) => {
        const request = route.request();
        expect(request.method()).toBe("POST");
        expect(request.headers().authorization).toBe(
            "Bearer core-regression-token",
        );
        expect(request.headers()["content-type"]).toBe("application/json");
        const input = request.postDataJSON();
        const entry = entries.find(
            ({ row }) =>
                row.musicSourceRecording.provider === input.provider &&
                row.musicSourceRecording.id === input.providerTrackId,
        );
        expect(
            entry,
            "resolve must target an exact fixture recording",
        ).toBeDefined();
        if (!entry) throw new Error("Unexpected native recording");
        const recording = entry.row.musicSourceRecording;
        expect([undefined, "preload"]).toContain(input.purpose);
        const preload = input.purpose === "preload";
        expect(input).toEqual({
            provider: recording.provider,
            providerTrackId: recording.id,
            title: recording.title,
            artists: recording.artists,
            duration: recording.duration,
            contentVersion: recording.contentVersion,
            ...(preload ? { purpose: "preload" } : {}),
        });
        const lease = preload ? entry.preload : entry.foreground;
        return route.fulfill({
            json: {
                playback: {
                    provider: recording.provider,
                    leaseId: lease,
                    streamPath: `/api/music-sources/leases/${lease}/stream`,
                },
            },
        });
    });
    for (const entry of entries) {
        for (const purpose of ["foreground", "preload"] as const) {
            const lease = entry[purpose];
            await page.route(
                path(`/api/music-sources/leases/${lease}/stream`),
                (route) => {
                    expect(route.request().method()).toBe("GET");
                    if (purpose === "preload")
                        expect(route.request().headers().range).toBe(
                            "bytes=0-65535",
                        );
                    return fulfillAudioRange(route, audio);
                },
            );
        }
    }
    return (row: { id: string }) => {
        const entry = entries.find((candidate) => candidate.row.id === row.id);
        if (!entry) throw new Error("Unknown fixture recording");
        return `/api/music-sources/leases/${entry.foreground}/stream`;
    };
}
