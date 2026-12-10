-- Rekor's global log index passed 2^31 in 2026: reading the witness row as
-- a 32-bit Int failed ("does not fit in an INT column"). One-row table;
-- rebuilt with every value kept. Generated with `prisma migrate diff`.

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_RekorWitness" (
    "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'portal-key',
    "subject" TEXT NOT NULL DEFAULT 'portal-key',
    "keyFingerprint" TEXT NOT NULL,
    "rekorUrl" TEXT NOT NULL,
    "entryUUID" TEXT NOT NULL,
    "logIndex" BIGINT NOT NULL,
    "treeSize" BIGINT,
    "integratedTime" DATETIME NOT NULL,
    "statement" TEXT NOT NULL,
    "statementHash" TEXT NOT NULL,
    "signature" TEXT NOT NULL,
    "inclusionProof" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_RekorWitness" ("createdAt", "entryUUID", "id", "inclusionProof", "integratedTime", "keyFingerprint", "logIndex", "rekorUrl", "signature", "statement", "statementHash", "subject", "treeSize") SELECT "createdAt", "entryUUID", "id", "inclusionProof", "integratedTime", "keyFingerprint", "logIndex", "rekorUrl", "signature", "statement", "statementHash", "subject", "treeSize" FROM "RekorWitness";
DROP TABLE "RekorWitness";
ALTER TABLE "new_RekorWitness" RENAME TO "RekorWitness";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

