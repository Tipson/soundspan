CREATE TYPE "PlaybackReportStatus" AS ENUM ('open', 'resolved', 'dismissed');

CREATE TABLE "PlaybackReport" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "eventId" TEXT NOT NULL,
    "trackId" TEXT NOT NULL,
    "source" TEXT,
    "sourceId" TEXT,
    "sourceKind" TEXT,
    "title" TEXT,
    "artist" TEXT,
    "reason" TEXT NOT NULL,
    "position" DOUBLE PRECISION,
    "duration" DOUBLE PRECISION,
    "observedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" "PlaybackReportStatus" NOT NULL DEFAULT 'open'
);

CREATE UNIQUE INDEX "PlaybackReport_userId_eventId_key" ON "PlaybackReport"("userId", "eventId");
CREATE INDEX "PlaybackReport_userId_createdAt_idx" ON "PlaybackReport"("userId", "createdAt");
CREATE INDEX "PlaybackReport_status_createdAt_id_idx" ON "PlaybackReport"("status", "createdAt", "id");
