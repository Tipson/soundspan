CREATE TYPE "TrackAudioAnalysisMatch" AS ENUM ('same_recording', 'uncertain', 'different_recording');

CREATE TABLE "TrackAudioAnalysis" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "trackId" TEXT NOT NULL,
    "referenceTrackId" TEXT NOT NULL,
    "sourceVersion" TEXT NOT NULL,
    "analyzerVersion" TEXT NOT NULL,
    "currentSha256" TEXT NOT NULL,
    "referenceSha256" TEXT NOT NULL,
    "match" "TrackAudioAnalysisMatch" NOT NULL,
    "priority" INTEGER,
    "probability" DOUBLE PRECISION,
    "events" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TrackAudioAnalysis_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TrackAudioAnalysis_priority_check" CHECK ("priority" BETWEEN 0 AND 100),
    CONSTRAINT "TrackAudioAnalysis_uncalibrated_check" CHECK ("probability" IS NULL),
    CONSTRAINT "TrackAudioAnalysis_match_evidence_check" CHECK (
        "match" = 'same_recording' OR ("priority" IS NULL AND "events" = '[]'::jsonb)
    )
);

CREATE UNIQUE INDEX "TrackAudioAnalysis_input_key" ON "TrackAudioAnalysis"("source", "trackId", "referenceTrackId", "sourceVersion", "analyzerVersion", "currentSha256", "referenceSha256");
CREATE INDEX "TrackAudioAnalysis_target_latest_idx" ON "TrackAudioAnalysis"("source", "trackId", "createdAt" DESC, "id" DESC);
