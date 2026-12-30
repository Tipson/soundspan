-- Opt-in append-only refresh for URL-based import jobs.
ALTER TABLE "ImportJob"
    ADD COLUMN "resyncEnabled" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "resyncIntervalHours" INTEGER,
    ADD COLUMN "resyncNextRunAt" TIMESTAMP(3),
    ADD COLUMN "resyncLastAttemptAt" TIMESTAMP(3),
    ADD COLUMN "resyncLastSuccessAt" TIMESTAMP(3),
    ADD COLUMN "resyncLastError" TEXT,
    ADD COLUMN "resyncFailureCount" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "resyncLeaseUntil" TIMESTAMP(3),
    ADD COLUMN "resyncSnapshot" JSONB;

CREATE INDEX "ImportJob_resyncEnabled_resyncNextRunAt_idx"
    ON "ImportJob"("resyncEnabled", "resyncNextRunAt");

-- Global admin kill switch and default interval for experimental import resync.
ALTER TABLE "SystemSettings"
    ADD COLUMN "importResyncEnabled" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "importResyncIntervalHours" INTEGER NOT NULL DEFAULT 24;
