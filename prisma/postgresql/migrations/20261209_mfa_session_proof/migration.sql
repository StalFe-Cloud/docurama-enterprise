-- Set only after a verified second factor; pre-existing sessions stay unverified
-- and are rejected for accounts that use or must use two-factor sign-in.
ALTER TABLE "Session" ADD COLUMN "mfaVerifiedAt" TIMESTAMP(3);
