-- Exact consent text/version/digest frozen at send. Nullable: envelopes sent
-- earlier are frozen to the default terms by their first signing action.
ALTER TABLE "Envelope" ADD COLUMN "consentSnapshot" TEXT;
