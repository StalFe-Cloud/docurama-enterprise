-- Rekor's global log index passed 2^31 in 2026: widen to BIGINT in place.
ALTER TABLE "RekorWitness" ALTER COLUMN "logIndex" SET DATA TYPE BIGINT,
  ALTER COLUMN "treeSize" SET DATA TYPE BIGINT;
