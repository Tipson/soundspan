import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import React from "react";
import * as realReactQuery from "@tanstack/react-query";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
    installTrackOverflowHarness,
    trackOverflowIcon,
} from "../trackOverflowHarness";

GlobalRegistrator.register();
(
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const state = {
    played: [] as Array<{ tracks: unknown[]; index: number }>,
    routed: [] as string[],
    ytAvailable: true,
    ytMatches: [] as Array<{
        videoId: string;
        duration?: number;
    } | null>,
    ytMatchCalls: 0,
    role: "user",
};

mock.module("lucide-react", {
    namedExports: {
        Play: trackOverflowIcon,
        Pause: trackOverflowIcon,
        Music: trackOverflowIcon,
        EllipsisVertical: trackOverflowIcon,
        Link: trackOverflowIcon,
        ListEnd: trackOverflowIcon,
        ListPlus: trackOverflowIcon,
        Map: trackOverflowIcon,
        Plus: trackOverflowIcon,
        Share2: trackOverflowIcon,
        User: trackOverflowIcon,
        Disc3: trackOverflowIcon,
        AudioWaveform: trackOverflowIcon,
        Radio: trackOverflowIcon,
    },
});

installTrackOverflowHarness(mock, {
    useAudioControls: () => ({
        playNext: () => undefined,
        addToQueue: () => undefined,
        playTrack: () => undefined,
        playTracks: (tracks: unknown[], index: number) => {
            state.played.push({ tracks, index });
        },
        startVibeMode: async () => ({ success: true, trackCount: 10 }),
    }),
    useAudioState: () => ({
        playbackType: "track",
        currentTrack: null,
    }),
});

mock.module("@/lib/audio-playback-context", {
    namedExports: {
        usePlaybackStatus: () => ({ isPlaying: false }),
    },
});

mock.module("@/lib/auth-context", {
    namedExports: {
        useAuth: () => ({
            user: { id: "search-fixture-user", role: state.role },
        }),
    },
});

mock.module("@/lib/api", {
    namedExports: {
        api: {
            getCoverArtUrl: (url: string) => url,
            addTrackToPlaylist: async () => undefined,
            getYtMusicStatus: async () => ({
                enabled: state.ytAvailable,
                available: state.ytAvailable,
                authenticated: state.ytAvailable,
                credentialsConfigured: state.ytAvailable,
            }),
            matchYtMusicBatch: async () => {
                state.ytMatchCalls += 1;
                return { matches: state.ytMatches };
            },
        },
    },
});

mock.module("next/image", {
    defaultExport: (props: Record<string, unknown>) =>
        React.createElement("img", {
            src: props.src as string,
            alt: props.alt as string,
        }),
});
mock.module("next/link", {
    defaultExport: ({
        children,
        href,
        ...props
    }: {
        children: React.ReactNode;
        href: string;
        [key: string]: unknown;
    }) => React.createElement("a", { href, ...props }, children),
});
mock.module("next/navigation", {
    namedExports: {
        useRouter: () => ({
            push: (path: string) => {
                state.routed.push(path);
            },
        }),
    },
});
mock.module("@/components/ui/YouTubeBadge", {
    namedExports: {
        YouTubeBadge: () => React.createElement("span", null, "YT"),
    },
});
mock.module("@/components/ui/PeerBadge", {
    namedExports: {
        PeerBadge: () => React.createElement("span", null, "PEER"),
    },
});
mock.module("@/hooks/useQueuedTrackIds", {
    namedExports: { useQueuedTrackIds: () => new Set<string>() },
});
mock.module("@tanstack/react-query", {
    namedExports: {
        // Preserve cache classes used by transitive query-client imports.
        ...realReactQuery,
        useQueryClient: () => ({
            invalidateQueries: async () => undefined,
            setQueryData: () => undefined,
        }),
    },
});
mock.module("@/hooks/useTrackPreference", {
    namedExports: {
        buildPreferenceMetadata: () => undefined,
        useTrackPreference: () => ({
            signal: null,
            isSaving: false,
            toggleLike: async () => undefined,
        }),
    },
});
mock.module("@/components/player/TrackPreferenceButtons", {
    namedExports: {
        TrackPreferenceButtons: () =>
            React.createElement("div", {
                "data-testid": "track-preference-buttons",
            }),
    },
});

after(() => {
    try {
        GlobalRegistrator.unregister();
    } catch {
        // Best-effort teardown.
    }
});

beforeEach(() => {
    state.played.length = 0;
    state.routed.length = 0;
    state.ytAvailable = true;
    state.ytMatches = [];
    state.ytMatchCalls = 0;
    state.role = "user";
});

async function render(element: React.ReactElement): Promise<{
    container: HTMLElement;
    unmount: () => void;
}> {
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () => {
        root.render(element);
    });
    await React.act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    return {
        container,
        unmount: () => {
            void React.act(() => {
                root.unmount();
            });
        },
    };
}

test("direct YouTube Music discover rows play with their exact provider id without fuzzy matching", async () => {
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    id: "video-exact-1",
                    name: "Exact Catalog Song",
                    artist: "Catalog Artist",
                    album: "Catalog Album",
                    duration: 203,
                    providerTrackId: "video-exact-1",
                    streamSource: "youtube" as const,
                    youtubeVideoId: "video-exact-1",
                },
            ],
        }),
    );

    assert.match(container.innerHTML, /YT/);
    assert.equal(state.ytMatchCalls, 0);

    const row = container.querySelector('[role="button"]');
    assert.ok(row, "row not found");
    await React.act(async () => {
        (row as HTMLElement).click();
    });

    assert.equal(state.played.length, 1);
    const played = state.played[0].tracks[0] as {
        id: string;
        streamSource: string;
        youtubeVideoId: string;
        duration: number;
    };
    assert.equal(played.id, "yt:video-exact-1");
    assert.equal(played.streamSource, "youtube");
    assert.equal(played.youtubeVideoId, "video-exact-1");
    assert.equal(played.duration, 203);
    unmount();
});

test("metadata-only rows keep their original match key beside direct provider rows", async () => {
    state.ytMatches = [
        {
            videoId: "metadata-1",
            duration: 198,
        },
    ];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    id: "direct-video",
                    name: "Direct Song",
                    artist: "Direct Artist",
                    streamSource: "youtube" as const,
                    youtubeVideoId: "direct-video",
                },
                {
                    type: "track" as const,
                    name: "Metadata Song",
                    artist: "Metadata Artist",
                },
            ],
        }),
    );

    assert.equal(state.ytMatchCalls, 1);
    const rows = container.querySelectorAll('[role="button"]');
    assert.equal(rows.length, 2);
    await React.act(async () => {
        (rows[1] as HTMLElement).click();
    });

    assert.equal(state.routed.length, 0);
    assert.equal(state.played.length, 1);
    assert.equal(state.played[0].tracks.length, 2);
    assert.equal(state.played[0].index, 1);
    const played = state.played[0].tracks[1] as {
        id: string;
        streamSource: string;
        youtubeVideoId: string;
        title: string;
    };
    assert.equal(played.id, "yt:metadata-1");
    assert.equal(played.streamSource, "youtube");
    assert.equal(played.youtubeVideoId, "metadata-1");
    assert.equal(played.title, "Metadata Song");
    unmount();
});

test("discover row click snapshots playable visible rows in visual order", async () => {
    state.ytMatches = [null];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    id: "visible-one",
                    name: "Visible One",
                    artist: "Artist One",
                    streamSource: "youtube" as const,
                    youtubeVideoId: "visible-one",
                },
                {
                    type: "track" as const,
                    id: "unmatched",
                    name: "Unmatched",
                    artist: "No Provider",
                },
                {
                    type: "track" as const,
                    id: "visible-two",
                    name: "Visible Two",
                    artist: "Artist Two",
                    streamSource: "youtube" as const,
                    youtubeVideoId: "visible-two",
                },
                {
                    type: "track" as const,
                    id: "hidden-by-limit",
                    name: "Hidden",
                    artist: "Artist Three",
                    streamSource: "youtube" as const,
                    youtubeVideoId: "hidden-by-limit",
                },
            ],
            limit: 3,
        }),
    );

    const rows = container.querySelectorAll('[role="button"]');
    assert.equal(rows.length, 3);
    await React.act(async () => {
        (rows[2] as HTMLElement).click();
    });

    assert.equal(state.played.length, 1);
    assert.deepEqual(
        (state.played[0].tracks as Array<{ id: string }>).map(
            (track) => track.id,
        ),
        ["yt:visible-one", "yt:visible-two"],
    );
    assert.equal(state.played[0].index, 1);
    unmount();
});

test("matched discover rows play in place with a provider badge", async () => {
    state.ytMatches = [
        {
            videoId: "house-light",
            duration: 221,
        },
    ];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Every Light In The House",
                    artist: "Trace Adkins",
                },
            ],
        }),
    );

    assert.match(container.innerHTML, /YT/);
    assert.doesNotMatch(container.innerHTML, /TIDAL/);
    const row = container.querySelector('[role="button"]');
    assert.ok(row, "row not found");
    await React.act(async () => {
        (row as HTMLElement).click();
    });

    assert.equal(state.routed.length, 0);
    assert.equal(state.played.length, 1);
    const played = state.played[0].tracks[0] as {
        streamSource: string;
        youtubeVideoId: string;
        title: string;
    };
    assert.equal(played.streamSource, "youtube");
    assert.equal(played.youtubeVideoId, "house-light");
    assert.equal(played.title, "Every Light In The House");
    unmount();
});

test("unmatched discover rows navigate to the artist page", async () => {
    state.ytMatches = [null];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Unmatched Song One Of A Kind",
                    artist: "Some Artist",
                },
            ],
        }),
    );

    const row = container.querySelector('[role="button"]');
    assert.ok(row, "row not found");
    await React.act(async () => {
        (row as HTMLElement).click();
    });

    assert.equal(state.played.length, 0);
    assert.equal(state.routed.length, 1);
    assert.match(state.routed[0], /^\/artist\//);
    unmount();
});

test("discover rows always carry an overflow menu trigger", async () => {
    state.ytMatches = [null];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Menu Song",
                    artist: "Menu Artist",
                },
            ],
        }),
    );

    assert.ok(container.querySelector('[aria-haspopup="menu"]'));
    unmount();
});

test("administrators can manage audio only from discover rows with direct recording identities", async () => {
    state.role = "admin";
    state.ytMatches = [{ videoId: "fuzzy-v0001" }, null];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track",
                    id: "direct-v001",
                    name: "Recorded YouTube Track",
                    streamSource: "youtube",
                    youtubeVideoId: "direct-v001",
                },
                {
                    type: "track",
                    id: "vk:-1_2",
                    name: "Recorded VK Track",
                    musicSourceRecording: {
                        provider: "vk",
                        id: "-1_2",
                        title: "Recorded VK Track",
                        artists: ["YouTube and VK Test Artist"],
                        duration: 180,
                        contentVersion: "explicit",
                        preview: false,
                    },
                },
                {
                    type: "track",
                    id: "metadata-with-match",
                    name: "Metadata Resolved Only for Playback",
                    artist: "Match Test Artist",
                },
                {
                    type: "track",
                    id: "metadata-without-match",
                    name: "Metadata Without Playback",
                    artist: "No Match Test Artist",
                },
            ],
        }),
    );
    try {
        assert.equal(state.ytMatchCalls, 1);
        const triggers = container.querySelectorAll<HTMLButtonElement>(
            '[aria-haspopup="menu"]',
        );
        const canManage: boolean[] = [];
        for (const trigger of triggers) {
            await React.act(async () => trigger.click());
            const menu = document.body.querySelector('[role="menu"]');
            assert.ok(menu, "track menu did not open");
            canManage.push(
                Array.from(menu.querySelectorAll('[role="menuitem"]')).some(
                    (item) => item.textContent === "Полная версия трека",
                ),
            );
            await React.act(async () => trigger.click());
        }
        assert.deepEqual(canManage, [true, true, false, false]);
    } finally {
        unmount();
    }
});

test("library search rows render preference buttons and an overflow menu", async () => {
    const { LibraryTracksList } =
        await import("../../features/search/components/LibraryTracksList");
    const { container, unmount } = await render(
        React.createElement(LibraryTracksList, {
            tracks: [
                {
                    id: "lt1",
                    title: "Library Song",
                    duration: 200,
                    album: {
                        id: "al1",
                        title: "Library Album",
                        coverUrl: null,
                        artist: { id: "ar1", name: "Library Artist" },
                    },
                },
            ] as never,
        }),
    );

    assert.ok(
        container.querySelector('[data-testid="track-preference-buttons"]'),
        "preference buttons missing",
    );
    assert.ok(
        container.querySelector('[aria-haspopup="menu"]'),
        "overflow menu missing",
    );
    unmount();
});
