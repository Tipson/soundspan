CREATE TYPE "TrackAudioAnalysisDecision" AS ENUM ('confirmed', 'dismissed', 'uncertain');

ALTER TABLE "TrackAudioAnalysis"
    ADD COLUMN "candidateLibraryTrackId" TEXT,
    ADD COLUMN "decision" "TrackAudioAnalysisDecision",
    ADD COLUMN "decisionAt" TIMESTAMP(3),
    ADD CONSTRAINT "TrackAudioAnalysis_candidate_source_check" CHECK (
        "source" <> 'library' OR "candidateLibraryTrackId" IS NULL
    ),
    ADD CONSTRAINT "TrackAudioAnalysis_decision_date_check" CHECK (
        "decision" IS NULL OR "decisionAt" IS NOT NULL
    );
