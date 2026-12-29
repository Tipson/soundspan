CREATE TABLE "TrackAudioArchivedVersion" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "trackId" TEXT NOT NULL,
    "archivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TrackAudioArchivedVersion_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "TrackAudioArchivedVersion_source_trackId_archivedAt_idx"
    ON "TrackAudioArchivedVersion"("source", "trackId", "archivedAt");
