-- Signer verification: per-recipient one-time codes (email/SMS) or an
-- authenticated account match; a verified challenge doubles as the short-lived
-- signing session (src/lib/signer-auth.ts). Workspace default verification on
-- EsignPreferences. Generated with `prisma migrate diff`.

-- AlterTable
ALTER TABLE "EsignPreferences" ADD COLUMN     "defaultSignerAuth" TEXT NOT NULL DEFAULT 'EMAIL';

-- CreateTable
CREATE TABLE "SignerChallenge" (
    "id" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "phone" TEXT,
    "secretHash" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "sendCount" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastSentAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "verifiedAt" TIMESTAMP(3),
    "verifiedUntil" TIMESTAMP(3),
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignerChallenge_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SignerChallenge_secretHash_key" ON "SignerChallenge"("secretHash");

-- CreateIndex
CREATE INDEX "SignerChallenge_recipientId_createdAt_idx" ON "SignerChallenge"("recipientId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "SignerChallenge_recipientId_channel_key" ON "SignerChallenge"("recipientId", "channel");

-- AddForeignKey
ALTER TABLE "SignerChallenge" ADD CONSTRAINT "SignerChallenge_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "Recipient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

