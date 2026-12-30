"use client";

import {
    useCallback,
    useEffect,
    useRef,
    useState,
    type MouseEvent,
    type ReactNode,
} from "react";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { adminActivityRu } from "@/lib/i18n/adminActivityRu";

const groups = [
    {
        label: "Воспроизведение",
        description: "Источники музыки и YouTube Music",
        sections: ["playback-sources", "youtube-music-admin"],
    },
    {
        label: "Медиатека",
        description: "Полные версии, обложки, кеш и защита",
        sections: [
            "library-safety",
            "track-audio",
            "censorship",
            "ai-services",
            "cache",
        ],
    },
    {
        label: "Доступ",
        description: "Пользователи и заявки на тестирование",
        sections: ["users", "test-applications", "federation"],
    },
    {
        label: "Диагностика",
        description: "Фоновые задачи и рекомендации",
        sections: ["queue-dashboard", "recommendation-trace"],
    },
];

interface AdminLayoutProps {
    readonly items: readonly { readonly id: string; readonly label: string }[];
    readonly sections: Readonly<
        Record<string, ReactNode | ((active: boolean) => ReactNode)>
    >;
    readonly saveDock: ReactNode;
}

/** Shows grouped admin settings while keeping visited forms mounted. */
export function AdminLayout({ items, sections, saveDock }: AdminLayoutProps) {
    const [selected, setSelected] = useState<string | null>(null);
    const [visited, setVisited] = useState<ReadonlySet<string>>(
        () => new Set(["playback-sources"]),
    );
    const overviewHeading = useRef<HTMLHeadingElement>(null);
    const sectionHeading = useRef<HTMLHeadingElement>(null);
    const focusOnNavigate = useRef(false);
    const current = items.find((item) => item.id === selected);
    const activeId = current?.id ?? "playback-sources";
    const activeGroup = groups.find((group) =>
        group.sections.includes(activeId),
    );

    const activate = useCallback((id: string | null) => {
        setSelected(id);
        if (id) {
            setVisited((previous) =>
                previous.has(id) ? previous : new Set([...previous, id]),
            );
        }
    }, []);

    useEffect(() => {
        const restore = (focus: boolean) => {
            let id: string;
            try {
                id = decodeURIComponent(window.location.hash.slice(1));
            } catch {
                id = "";
            }
            focusOnNavigate.current = focus;
            activate(items.some((item) => item.id === id) ? id : null);
        };
        const onHistory = () => restore(true);
        restore(false);
        window.addEventListener("popstate", onHistory);
        window.addEventListener("hashchange", onHistory);
        return () => {
            window.removeEventListener("popstate", onHistory);
            window.removeEventListener("hashchange", onHistory);
        };
    }, [activate, items]);

    useEffect(() => {
        if (!focusOnNavigate.current) return;
        focusOnNavigate.current = false;
        const frame = window.requestAnimationFrame(() => {
            const heading = selected
                ? sectionHeading.current
                : overviewHeading.current;
            heading?.closest("main")?.scrollTo({ top: 0, behavior: "instant" });
            heading?.focus({ preventScroll: true });
        });
        return () => window.cancelAnimationFrame(frame);
    }, [selected]);

    const follow = (
        event: MouseEvent<HTMLAnchorElement>,
        id: string | null,
    ) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
            return;
        event.preventDefault();
        const url = new URL(window.location.href);
        const hash = id ? `#${id}` : "";
        if (url.hash === hash) return;
        focusOnNavigate.current = true;
        url.hash = hash;
        window.history.pushState(null, "", url);
        activate(id);
    };

    return (
        <div data-settings-layout="true" className="settings-page min-h-full">
            <div className="mx-auto max-w-6xl px-4 py-6 md:px-8 md:py-10">
                <header className="mb-6">
                    {current && (
                        <a
                            href="/admin"
                            onClick={(event) => follow(event, null)}
                            className="mb-2 inline-flex min-h-11 items-center gap-2 rounded-lg px-2 text-sm font-semibold text-content-secondary hover:text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand md:hidden"
                        >
                            <ArrowLeft aria-hidden="true" className="size-4" />
                            Все разделы
                        </a>
                    )}
                    <h1
                        ref={overviewHeading}
                        tabIndex={-1}
                        className="font-display text-3xl font-bold tracking-tight text-content focus:outline-none md:text-4xl"
                    >
                        {adminActivityRu.admin.title}
                    </h1>
                </header>
                <div className="md:grid md:grid-cols-[minmax(12rem,15rem)_minmax(0,1fr)] md:gap-6">
                    <nav
                        aria-label="Группы администрирования"
                        className={`${current ? "hidden md:block" : ""} md:sticky md:top-6 md:self-start`}
                    >
                        <ul className="divide-y divide-line rounded-2xl border border-line bg-surface-raised">
                            {groups.map((group) => {
                                const id = group.sections[0];
                                const active = group === activeGroup;
                                return (
                                    <li key={id}>
                                        <a
                                            href={`#${id}`}
                                            onClick={(event) =>
                                                follow(event, id)
                                            }
                                            aria-current={
                                                current && active
                                                    ? "page"
                                                    : undefined
                                            }
                                            className={`group flex min-h-11 items-center gap-2 rounded-xl px-4 py-3 hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand ${active ? "md:bg-brand/15" : ""}`}
                                        >
                                            <span className="min-w-0 flex-1">
                                                <span className="block font-semibold text-content">
                                                    {group.label}
                                                </span>
                                                <span className="mt-0.5 block text-sm leading-5 text-content-muted">
                                                    {group.description}
                                                </span>
                                            </span>
                                            <ChevronRight
                                                aria-hidden="true"
                                                className="size-4 shrink-0 text-content-muted motion-safe:transition-transform motion-safe:group-active:translate-x-0.5"
                                            />
                                        </a>
                                    </li>
                                );
                            })}
                        </ul>
                    </nav>
                    <div
                        className={`min-w-0 space-y-4 md:space-y-5 ${current ? "" : "hidden md:block"}`}
                    >
                        <h2
                            ref={sectionHeading}
                            tabIndex={-1}
                            className="text-xl font-semibold text-content focus:outline-none md:text-2xl"
                        >
                            {activeGroup?.label}
                        </h2>
                        <nav aria-label="Подразделы администрирования">
                            <ul className="flex flex-wrap gap-2">
                                {activeGroup?.sections.map((id) => {
                                    const item = items.find(
                                        (entry) => entry.id === id,
                                    );
                                    if (!item) return null;
                                    return (
                                        <li key={id} className="max-w-full">
                                            <a
                                                href={`#${id}`}
                                                onClick={(event) =>
                                                    follow(event, id)
                                                }
                                                aria-current={
                                                    activeId === id
                                                        ? "location"
                                                        : undefined
                                                }
                                                className={`inline-flex min-h-11 max-w-full items-center rounded-xl px-3 py-2 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand motion-reduce:transition-none ${activeId === id ? "bg-brand text-surface" : "border border-line bg-surface-raised text-content-secondary hover:bg-surface-hover hover:text-content"}`}
                                            >
                                                {item.label}
                                            </a>
                                        </li>
                                    );
                                })}
                            </ul>
                        </nav>
                        {items.map(({ id }) => {
                            const section = sections[id];
                            return visited.has(id) ? (
                                <div
                                    key={id}
                                    hidden={id !== activeId}
                                    className="min-w-0 [&_button]:touch-manipulation"
                                >
                                    {typeof section === "function"
                                        ? section(id === activeId)
                                        : section}
                                </div>
                            ) : null;
                        })}
                        {saveDock}
                    </div>
                </div>
            </div>
        </div>
    );
}
