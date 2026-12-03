-- CreateTable
CREATE TABLE "AutoMerge" (
    "id" TEXT NOT NULL,
    "reportDate" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "sourceGroup" TEXT NOT NULL,
    "sourceDescription" TEXT NOT NULL,
    "sourceStatus" "IssueStatus" NOT NULL,
    "reason" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AutoMerge_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AutoMerge_reportDate_idx" ON "AutoMerge"("reportDate");

-- CreateIndex
CREATE INDEX "AutoMerge_targetId_idx" ON "AutoMerge"("targetId");

-- AddForeignKey
ALTER TABLE "AutoMerge" ADD CONSTRAINT "AutoMerge_targetId_fkey" FOREIGN KEY ("targetId") REFERENCES "Issue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

