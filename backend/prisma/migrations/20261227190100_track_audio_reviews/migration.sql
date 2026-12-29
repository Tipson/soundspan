-- CreateEnum
CREATE TYPE "TrackAudioReviewStatus" AS ENUM ('PENDING', 'CENSORED', 'DISMISSED');

-- AlterTable
ALTER TABLE "Play" ADD COLUMN     "audioRevisionId" TEXT;

-- CreateTable
CREATE TABLE "TrackAudioRevision" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "trackId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "status" "TrackAudioReviewStatus" NOT NULL DEFAULT 'PENDING',

    CONSTRAINT "TrackAudioRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrackAudioReport" (
    "revisionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "artist" TEXT NOT NULL,
    "duration" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TrackAudioReport_pkey" PRIMARY KEY ("revisionId","userId")
);

-- CreateIndex
CREATE INDEX "TrackAudioRevision_status_id_idx" ON "TrackAudioRevision"("status", "id");

-- CreateIndex
CREATE UNIQUE INDEX "TrackAudioRevision_source_trackId_version_key" ON "TrackAudioRevision"("source", "trackId", "version");

-- CreateIndex
CREATE INDEX "TrackAudioReport_userId_idx" ON "TrackAudioReport"("userId");

-- CreateIndex
CREATE INDEX "Play_audioRevisionId_idx" ON "Play"("audioRevisionId");

-- AddForeignKey
ALTER TABLE "TrackAudioReport" ADD CONSTRAINT "TrackAudioReport_revisionId_fkey" FOREIGN KEY ("revisionId") REFERENCES "TrackAudioRevision"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TrackAudioReport" ADD CONSTRAINT "TrackAudioReport_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Play" ADD CONSTRAINT "Play_audioRevisionId_fkey" FOREIGN KEY ("audioRevisionId") REFERENCES "TrackAudioRevision"("id") ON DELETE SET NULL ON UPDATE CASCADE;
