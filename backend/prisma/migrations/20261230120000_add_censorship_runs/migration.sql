BEGIN;

-- CreateEnum
CREATE TYPE "CensorshipRunState" AS ENUM ('QUEUED', 'RUNNING', 'RETRY_WAIT', 'COMPLETED', 'FAILED', 'SUPERSEDED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CensorshipStage" AS ENUM ('PREPARE', 'QUICK', 'ASR', 'COMPARE', 'FINALIZE');

-- CreateEnum
CREATE TYPE "CensorshipMachineDecision" AS ENUM ('SUSPECTED', 'NO_FINDINGS', 'INSUFFICIENT');

-- CreateEnum
CREATE TYPE "CensorshipReferenceKind" AS ENUM ('AUDIO_LIBRARY', 'AUDIO_DRAFT', 'LYRICS_LRCLIB', 'LYRICS_EMBEDDED', 'LYRICS_PROVIDED', 'REPORT_HINT');

-- CreateEnum
CREATE TYPE "CensorshipEventKind" AS ENUM ('BLEEP', 'MUTE_MIX', 'MASK_OR_VOCAL_MUTE', 'CUT_OR_INSERT', 'REVOICED', 'TEXT_DIFFERENCE', 'VERSION_DIFFERENCE');

-- CreateEnum
CREATE TYPE "CensorshipReviewScope" AS ENUM ('TRACK', 'EVENT');

-- CreateEnum
CREATE TYPE "CensorshipReviewLabel" AS ENUM ('CENSORED', 'NO_CENSORSHIP', 'DIFFERENT_VERSION', 'UNDETERMINED', 'MUTED', 'BLEEPED', 'REVOICED', 'CUT', 'MASKED', 'WORD_PRESENT', 'ARTISTIC_EFFECT', 'UNCLEAR');

-- CreateEnum
CREATE TYPE "CensorshipScanScope" AS ENUM ('IDS', 'LIBRARY', 'COMPARE');

-- CreateEnum
CREATE TYPE "CensorshipScanMode" AS ENUM ('IF_CHANGED', 'FORCE');

-- CreateEnum
CREATE TYPE "CensorshipScanState" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'CANCELLED');

-- CreateTable
CREATE TABLE "CensorshipTarget" (
    "trackId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 0,
    "latestRunId" TEXT,
    "resultRunId" TEXT,
    "reviewRevision" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CensorshipTarget_pkey" PRIMARY KEY ("trackId")
);

-- CreateTable
CREATE TABLE "CensorshipRun" (
    "id" TEXT NOT NULL,
    "trackId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "connectorSource" TEXT NOT NULL DEFAULT 'library',
    "state" "CensorshipRunState" NOT NULL DEFAULT 'QUEUED',
    "stage" "CensorshipStage" NOT NULL DEFAULT 'PREPARE',
    "inputRevision" TEXT NOT NULL,
    "audioRevision" TEXT,
    "referenceSetHash" TEXT,
    "pipelineVersion" TEXT NOT NULL,
    "rulesVersion" TEXT NOT NULL,
    "dictionaryVersion" TEXT NOT NULL,
    "modelVersion" TEXT,
    "calibrationId" TEXT,
    "sourceSnapshot" JSONB NOT NULL,
    "observedInputs" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "deliverySeq" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dispatchedAt" TIMESTAMPTZ(3),
    "leaseUntil" TIMESTAMPTZ(3),
    "leaseToken" TEXT,
    "priority" INTEGER,
    "pCensored" DOUBLE PRECISION,
    "machineDecision" "CensorshipMachineDecision",
    "coverage" JSONB,
    "reasonCodes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "lastErrorCode" TEXT,
    "requestedById" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMPTZ(3),
    "finishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "CensorshipRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CensorshipReference" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "kind" "CensorshipReferenceKind" NOT NULL,
    "sourceId" TEXT,
    "locator" JSONB NOT NULL,
    "contentHash" TEXT,
    "familyId" TEXT,
    "quality" TEXT,
    "fetchedAt" TIMESTAMPTZ(3),
    "provenance" JSONB NOT NULL,

    CONSTRAINT "CensorshipReference_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CensorshipEvent" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "stableKey" TEXT NOT NULL,
    "clusterKey" TEXT NOT NULL,
    "kind" "CensorshipEventKind" NOT NULL,
    "isControl" BOOLEAN NOT NULL DEFAULT false,
    "startMs" INTEGER NOT NULL,
    "endMs" INTEGER NOT NULL,
    "uncertaintyMs" INTEGER NOT NULL,
    "referenceId" TEXT,
    "referenceStartMs" INTEGER,
    "referenceEndMs" INTEGER,
    "eventScore" INTEGER NOT NULL,
    "evidence" JSONB NOT NULL,
    "counterEvidence" JSONB NOT NULL,

    CONSTRAINT "CensorshipEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CensorshipReview" (
    "id" TEXT NOT NULL,
    "trackId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "eventId" TEXT,
    "actorUserId" TEXT,
    "audioRevision" TEXT NOT NULL,
    "referenceSetHash" TEXT NOT NULL,
    "scope" "CensorshipReviewScope" NOT NULL,
    "label" "CensorshipReviewLabel" NOT NULL,
    "note" VARCHAR(500),
    "requestKey" TEXT NOT NULL,
    "reviewRevision" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CensorshipReview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CensorshipScan" (
    "id" TEXT NOT NULL,
    "actorUserId" TEXT,
    "automatic" BOOLEAN NOT NULL DEFAULT false,
    "requestKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "scope" "CensorshipScanScope" NOT NULL,
    "mode" "CensorshipScanMode" NOT NULL,
    "state" "CensorshipScanState" NOT NULL DEFAULT 'QUEUED',
    "cursor" TEXT,
    "upperTrackId" TEXT,
    "discoveryComplete" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "CensorshipScan_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CensorshipAutoscanState" (
    "id" TEXT NOT NULL,
    "incrementalThrough" TIMESTAMPTZ(3),
    "incrementalUpper" TIMESTAMPTZ(3),
    "incrementalAt" TIMESTAMPTZ(3),
    "incrementalTrackId" TEXT,
    "nightlyStartedOn" DATE,
    "nightlyUpperId" TEXT,
    "nightlyTrackId" TEXT,

    CONSTRAINT "CensorshipAutoscanState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CensorshipScanItem" (
    "scanId" TEXT NOT NULL,
    "trackId" TEXT NOT NULL,
    "runId" TEXT,
    "skippedReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CensorshipScanItem_pkey" PRIMARY KEY ("scanId","trackId")
);

-- CreateIndex
CREATE INDEX "CensorshipRun_state_availableAt_id_idx" ON "CensorshipRun"("state", "availableAt", "id");

-- CreateIndex
CREATE INDEX "CensorshipRun_state_leaseUntil_idx" ON "CensorshipRun"("state", "leaseUntil");

-- CreateIndex
CREATE INDEX "CensorshipRun_machineDecision_priority_id_idx" ON "CensorshipRun"("machineDecision", "priority", "id");

-- CreateIndex
CREATE INDEX "CensorshipRun_pCensored_id_idx" ON "CensorshipRun"("pCensored", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CensorshipRun_trackId_generation_key" ON "CensorshipRun"("trackId", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "CensorshipRun_trackId_id_key" ON "CensorshipRun"("trackId", "id");

-- CreateIndex
CREATE INDEX "CensorshipReference_runId_idx" ON "CensorshipReference"("runId");

-- CreateIndex
CREATE UNIQUE INDEX "CensorshipReference_runId_id_key" ON "CensorshipReference"("runId", "id");

-- CreateIndex
CREATE INDEX "CensorshipEvent_runId_startMs_idx" ON "CensorshipEvent"("runId", "startMs");

-- CreateIndex
CREATE UNIQUE INDEX "CensorshipEvent_runId_id_key" ON "CensorshipEvent"("runId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CensorshipEvent_runId_stableKey_key" ON "CensorshipEvent"("runId", "stableKey");

-- CreateIndex
CREATE INDEX "CensorshipReview_trackId_audioRevision_reviewRevision_idx" ON "CensorshipReview"("trackId", "audioRevision", "reviewRevision");

-- CreateIndex
CREATE UNIQUE INDEX "CensorshipReview_trackId_reviewRevision_key" ON "CensorshipReview"("trackId", "reviewRevision");

-- CreateIndex
CREATE UNIQUE INDEX "CensorshipReview_actorUserId_requestKey_key" ON "CensorshipReview"("actorUserId", "requestKey");

-- CreateIndex
CREATE INDEX "CensorshipScan_scope_state_createdAt_idx" ON "CensorshipScan"("scope", "state", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CensorshipScan_actorUserId_requestKey_key" ON "CensorshipScan"("actorUserId", "requestKey");

-- CreateIndex
CREATE INDEX "CensorshipScanItem_runId_idx" ON "CensorshipScanItem"("runId");

-- CreateIndex
CREATE INDEX "CensorshipScanItem_trackId_idx" ON "CensorshipScanItem"("trackId");

CREATE INDEX "Track_updatedAt_id_idx" ON "Track"("updatedAt", "id");

-- AddForeignKey
ALTER TABLE "CensorshipTarget" ADD CONSTRAINT "CensorshipTarget_trackId_fkey" FOREIGN KEY ("trackId") REFERENCES "Track"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CensorshipRun" ADD CONSTRAINT "CensorshipRun_trackId_fkey" FOREIGN KEY ("trackId") REFERENCES "CensorshipTarget"("trackId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CensorshipRun" ADD CONSTRAINT "CensorshipRun_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CensorshipReference" ADD CONSTRAINT "CensorshipReference_runId_fkey" FOREIGN KEY ("runId") REFERENCES "CensorshipRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CensorshipEvent" ADD CONSTRAINT "CensorshipEvent_runId_fkey" FOREIGN KEY ("runId") REFERENCES "CensorshipRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CensorshipEvent" ADD CONSTRAINT "CensorshipEvent_runId_referenceId_fkey" FOREIGN KEY ("runId", "referenceId") REFERENCES "CensorshipReference"("runId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CensorshipReview" ADD CONSTRAINT "CensorshipReview_trackId_runId_fkey" FOREIGN KEY ("trackId", "runId") REFERENCES "CensorshipRun"("trackId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CensorshipReview" ADD CONSTRAINT "CensorshipReview_runId_eventId_fkey" FOREIGN KEY ("runId", "eventId") REFERENCES "CensorshipEvent"("runId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CensorshipReview" ADD CONSTRAINT "CensorshipReview_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CensorshipScan" ADD CONSTRAINT "CensorshipScan_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CensorshipScanItem" ADD CONSTRAINT "CensorshipScanItem_scanId_fkey" FOREIGN KEY ("scanId") REFERENCES "CensorshipScan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CensorshipScanItem" ADD CONSTRAINT "CensorshipScanItem_trackId_fkey" FOREIGN KEY ("trackId") REFERENCES "Track"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CensorshipScanItem" ADD CONSTRAINT "CensorshipScanItem_runId_fkey" FOREIGN KEY ("runId") REFERENCES "CensorshipRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Nullable reference times must either form a positive interval or be absent.
ALTER TABLE "CensorshipEvent"
    ADD CONSTRAINT "CensorshipEvent_interval_check" CHECK ("startMs" >= 0 AND "endMs" > "startMs" AND "uncertaintyMs" >= 0),
    ADD CONSTRAINT "CensorshipEvent_score_check" CHECK ("eventScore" BETWEEN 0 AND 100),
    ADD CONSTRAINT "CensorshipEvent_reference_interval_check" CHECK (
        ("referenceStartMs" IS NULL AND "referenceEndMs" IS NULL) OR
        ("referenceId" IS NOT NULL AND "referenceStartMs" IS NOT NULL AND "referenceEndMs" IS NOT NULL
         AND "referenceStartMs" >= 0 AND "referenceEndMs" > "referenceStartMs")
    );

ALTER TABLE "CensorshipTarget"
    ADD CONSTRAINT "CensorshipTarget_revision_check" CHECK ("generation" >= 0 AND "reviewRevision" >= 0);

ALTER TABLE "CensorshipRun"
    ADD CONSTRAINT "CensorshipRun_source_check" CHECK ("connectorSource" = 'library'),
    ADD CONSTRAINT "CensorshipRun_revision_check" CHECK ("generation" > 0 AND "attempts" >= 0 AND "deliverySeq" >= 0),
    ADD CONSTRAINT "CensorshipRun_priority_check" CHECK ("priority" BETWEEN 0 AND 100),
    ADD CONSTRAINT "CensorshipRun_probability_check" CHECK ("pCensored" IS NULL OR ("pCensored" BETWEEN 0 AND 1 AND "calibrationId" IS NOT NULL)),
    -- Stage 1 has no validated calibration artifact. Removing this requires a new migration.
    ADD CONSTRAINT "CensorshipRun_uncalibrated_stage1_check" CHECK ("pCensored" IS NULL),
    ADD CONSTRAINT "CensorshipRun_lease_check" CHECK (
        (("state" = 'RUNNING') = ("leaseToken" IS NOT NULL)) AND
        (("state" = 'RUNNING') = ("leaseUntil" IS NOT NULL))
    );

ALTER TABLE "CensorshipReview"
    ADD CONSTRAINT "CensorshipReview_scope_label_check" CHECK (
        ("scope" = 'TRACK' AND "eventId" IS NULL AND "label" IN ('CENSORED','NO_CENSORSHIP','DIFFERENT_VERSION','UNDETERMINED')) OR
        ("scope" = 'EVENT' AND "eventId" IS NOT NULL AND "label" IN ('MUTED','BLEEPED','REVOICED','CUT','MASKED','WORD_PRESENT','ARTISTIC_EFFECT','DIFFERENT_VERSION','UNCLEAR'))
    );

ALTER TABLE "CensorshipScanItem"
    ADD CONSTRAINT "CensorshipScanItem_outcome_check" CHECK ("runId" IS NULL OR "skippedReason" IS NULL);

CREATE UNIQUE INDEX "CensorshipScan_active_library_key" ON "CensorshipScan"("scope")
    WHERE "scope" = 'LIBRARY' AND "state" IN ('QUEUED', 'RUNNING');

COMMIT;
