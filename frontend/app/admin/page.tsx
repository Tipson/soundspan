"use client";

import { useEffect, useState, useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useAuth } from "@/lib/auth-context";
import { createFrontendLogger } from "@/lib/logger";
import { RestartModal } from "@/components/ui/RestartModal";
import { useSystemSettings } from "@/features/settings/hooks/useSystemSettings";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { LoadingScreen } from "@/components/ui/LoadingScreen";
import { EmptyState } from "@/components/ui/EmptyState";
import { InlineStatus, useInlineStatus } from "@/components/ui/InlineStatus";
import { SettingsSection } from "@/features/settings/components/ui/SettingsSection";
import { useFeatures } from "@/lib/features-context";
import { getPersonalStreamingAdminSidebarItems } from "@/features/settings/personalStreamingAdminSections";
import { adminActivityRu } from "@/lib/i18n/adminActivityRu";
import { AlertCircle } from "lucide-react";
import { AudioReviews } from "./AudioReviews";
import { AdminLayout } from "./AdminLayout";

function renderSectionFallback() {
    return (
        <div className="flex items-center justify-center py-8">
            <GradientSpinner size="sm" />
        </div>
    );
}

const PlaybackSourcesSection = dynamic(
    () =>
        import("@/features/settings/components/sections/PlaybackSourcesSection").then(
            (mod) => mod.PlaybackSourcesSection,
        ),
    { loading: renderSectionFallback },
);

const YouTubeMusicAdminSection = dynamic(
    () =>
        import("@/features/settings/components/sections/YouTubeMusicSection").then(
            (mod) => mod.YouTubeMusicAdminSection,
        ),
    { loading: renderSectionFallback },
);

const AIServicesSection = dynamic(
    () =>
        import("@/features/settings/components/sections/AIServicesSection").then(
            (mod) => mod.AIServicesSection,
        ),
    { loading: renderSectionFallback },
);

const RecommendationTraceSection = dynamic(
    () =>
        import("@/features/settings/components/sections/RecommendationTraceSection").then(
            (mod) => mod.RecommendationTraceSection,
        ),
    { loading: renderSectionFallback },
);

const CacheSection = dynamic(
    () =>
        import("@/features/settings/components/sections/CacheSection").then(
            (mod) => mod.CacheSection,
        ),
    { loading: renderSectionFallback },
);

const LibrarySafetySection = dynamic(
    () =>
        import("@/features/settings/components/sections/LibrarySafetySection").then(
            (mod) => mod.LibrarySafetySection,
        ),
    { loading: renderSectionFallback },
);

const QueueDashboardSection = dynamic(
    () =>
        import("@/features/settings/components/sections/QueueDashboardSection").then(
            (mod) => mod.QueueDashboardSection,
        ),
    { loading: renderSectionFallback },
);

const CensorshipSection = dynamic(
    () =>
        import("@/features/censorship/CensorshipSection").then(
            (mod) => mod.CensorshipSection,
        ),
    { loading: renderSectionFallback },
);

const TestApplicationsSection = dynamic(
    () =>
        import("@/features/settings/components/sections/TestApplicationsSection").then(
            (mod) => mod.TestApplicationsSection,
        ),
    { loading: renderSectionFallback },
);

const UserManagementSection = dynamic(
    () =>
        import("@/features/settings/components/sections/UserManagementSection").then(
            (mod) => mod.UserManagementSection,
        ),
    { loading: renderSectionFallback },
);

const FederationSection = dynamic(
    () =>
        import("@/features/settings/components/sections/FederationSection").then(
            (mod) => mod.FederationSection,
        ),
    { loading: renderSectionFallback },
);

const logger = createFrontendLogger("Admin.Page");

/**
 * Renders the AdminPage component.
 */
export default function AdminPage() {
    const { federation, censorshipDetection } = useFeatures();
    const { isAuthenticated, isLoading: authLoading, user } = useAuth();
    const router = useRouter();
    const [isSaving, setIsSaving] = useState(false);
    const [showRestartModal, setShowRestartModal] = useState(false);
    const [testingServices, setTestingServices] = useState<
        Record<string, boolean>
    >({});
    const saveStatus = useInlineStatus();
    const sidebarItems = useMemo(
        () => [
            ...getPersonalStreamingAdminSidebarItems(federation),
            { id: "track-audio", label: "Полные версии треков" },
            ...(censorshipDetection
                ? [{ id: "censorship", label: "Проверка цензуры" }]
                : []),
        ],
        [federation, censorshipDetection],
    );

    const isAdmin = user?.role === "admin";

    const {
        systemSettings,
        isLoading: systemSettingsLoading,
        changedServices,
        updateSystemSettings,
        saveSystemSettings,
        testService,
        loadError: systemSettingsLoadError,
        loadSystemSettings,
    } = useSystemSettings();

    // Redirect non-admins to /settings
    useEffect(() => {
        if (!authLoading && isAuthenticated && !isAdmin) {
            router.replace("/settings");
        }
    }, [authLoading, isAuthenticated, isAdmin, router]);

    const handleSaveAll = useCallback(async () => {
        if (!systemSettings) return;

        setIsSaving(true);
        saveStatus.setLoading();

        try {
            const changedSystemServices =
                (await saveSystemSettings(systemSettings)) || [];
            setIsSaving(false);
            saveStatus.setSuccess(adminActivityRu.admin.saved);
            if (changedSystemServices.length > 0) {
                setShowRestartModal(true);
            }
        } catch (error) {
            logger.error("Failed to save system settings from admin page", {
                error,
            });
            setIsSaving(false);
            saveStatus.setError(adminActivityRu.admin.saveFailed);
        }
    }, [systemSettings, saveSystemSettings, saveStatus]);

    const handleTestService = useCallback(
        async (service: string) => {
            setTestingServices((prev) => ({ ...prev, [service]: true }));
            try {
                return await testService(service);
            } finally {
                setTestingServices((prev) => ({ ...prev, [service]: false }));
            }
        },
        [testService],
    );

    if (authLoading) {
        return <LoadingScreen message={adminActivityRu.admin.loading} />;
    }

    if (!isAuthenticated || !isAdmin) {
        return null;
    }

    if (systemSettingsLoading) {
        return <LoadingScreen message={adminActivityRu.admin.loading} />;
    }

    if (systemSettingsLoadError || !systemSettings) {
        return (
            <div
                data-routed-surface="admin"
                className="min-h-screen bg-surface px-4 py-8"
            >
                <EmptyState
                    icon={<AlertCircle />}
                    title={adminActivityRu.admin.loadFailed}
                    description="Проверьте соединение с сервером и повторите загрузку настроек."
                    action={{
                        label: adminActivityRu.admin.retry,
                        onClick: () => void loadSystemSettings(),
                        variant: "secondary",
                    }}
                />
            </div>
        );
    }

    return (
        <div data-routed-surface="admin" className="min-h-screen bg-surface">
            <AdminLayout
                items={sidebarItems}
                sections={{
                    "playback-sources": (
                        <PlaybackSourcesSection
                            settings={systemSettings}
                            onUpdate={updateSystemSettings}
                        />
                    ),
                    "youtube-music-admin": (
                        <YouTubeMusicAdminSection
                            settings={systemSettings}
                            onUpdate={updateSystemSettings}
                        />
                    ),
                    "ai-services": (
                        <AIServicesSection
                            settings={systemSettings}
                            onUpdate={updateSystemSettings}
                            onTest={handleTestService}
                            isTesting={
                                testingServices.openai ||
                                testingServices.fanart ||
                                false
                            }
                        />
                    ),
                    "recommendation-trace": <RecommendationTraceSection />,
                    cache: (
                        <CacheSection
                            settings={systemSettings}
                            onUpdate={updateSystemSettings}
                        />
                    ),
                    "queue-dashboard": <QueueDashboardSection />,
                    censorship: (active) => (
                        <CensorshipSection active={active} />
                    ),
                    "library-safety": (
                        <LibrarySafetySection
                            settings={systemSettings}
                            onUpdate={updateSystemSettings}
                        />
                    ),
                    "test-applications": <TestApplicationsSection />,
                    users: <UserManagementSection />,
                    federation: (
                        <FederationSection
                            settings={systemSettings}
                            onUpdateSettings={updateSystemSettings}
                        />
                    ),
                    "track-audio": (
                        <SettingsSection
                            id="track-audio"
                            title="Полные версии треков"
                            description="Найдите запись в каталоге и выберите «Заменить аудио» в меню трека. Там можно загрузить черновик, прослушать его и опубликовать."
                        >
                            <AudioReviews />
                            <Link
                                href="/search"
                                className="inline-flex min-h-11 items-center rounded-xl bg-brand px-4 py-2 text-sm font-semibold text-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-light"
                            >
                                Найти трек
                            </Link>
                        </SettingsSection>
                    ),
                }}
                saveDock={
                    <div className="sticky bottom-[calc(var(--app-bottom-nav-height)+var(--app-mini-player-height)+var(--safe-area-bottom)+0.75rem)] z-10 space-y-2 border-t border-line bg-surface/95 py-4 backdrop-blur-sm min-[1025px]:bottom-0">
                        <InlineStatus
                            {...saveStatus.props}
                            className="max-w-full break-words"
                        />
                        <button
                            type="button"
                            data-admin-save="true"
                            onClick={handleSaveAll}
                            disabled={isSaving}
                            aria-busy={isSaving}
                            className="min-h-12 w-full rounded-xl bg-brand px-4 py-3 font-semibold text-surface transition-colors hover:bg-brand-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-light disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none"
                        >
                            {isSaving
                                ? adminActivityRu.admin.saving
                                : adminActivityRu.admin.save}
                        </button>
                    </div>
                }
            />

            <RestartModal
                isOpen={showRestartModal}
                onClose={() => setShowRestartModal(false)}
                changedServices={changedServices}
            />
        </div>
    );
}
