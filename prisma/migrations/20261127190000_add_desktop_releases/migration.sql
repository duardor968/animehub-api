-- CreateTable
CREATE TABLE "DesktopRelease" (
    "channel" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "tag" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "notes" TEXT NOT NULL,
    "releaseUrl" TEXT NOT NULL,
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "minSupportedVersion" TEXT,
    "assets" JSONB NOT NULL,
    "manifests" JSONB NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DesktopRelease_pkey" PRIMARY KEY ("channel")
);
