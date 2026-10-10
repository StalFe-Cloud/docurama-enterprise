-- Signer verification: per-recipient one-time codes (email/SMS) or an
-- authenticated account match; a verified challenge doubles as the short-lived
-- signing session (src/lib/signer-auth.ts). Workspace default verification on
-- EsignPreferences. Generated with `prisma migrate diff`.

-- CreateTable
CREATE TABLE "SignerChallenge" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "recipientId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "phone" TEXT,
    "secretHash" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "sendCount" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastSentAt" DATETIME,
    "expiresAt" DATETIME NOT NULL,
    "verifiedAt" DATETIME,
    "verifiedUntil" DATETIME,
    "consumedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SignerChallenge_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "Recipient" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- AlterTable (in place: SQLite accepts NOT NULL with a constant default,
-- so the live table is not rebuilt)
ALTER TABLE "EsignPreferences" ADD COLUMN "defaultSignerAuth" TEXT NOT NULL DEFAULT 'EMAIL';

-- CreateIndex
CREATE UNIQUE INDEX "SignerChallenge_secretHash_key" ON "SignerChallenge"("secretHash");

-- CreateIndex
CREATE INDEX "SignerChallenge_recipientId_createdAt_idx" ON "SignerChallenge"("recipientId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "SignerChallenge_recipientId_channel_key" ON "SignerChallenge"("recipientId", "channel");

