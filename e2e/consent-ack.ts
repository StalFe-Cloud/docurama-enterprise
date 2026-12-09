import { envelopeConsentTerms } from "../src/lib/consent";

type ConsentDb = { recipient: { findUnique(args: unknown): Promise<unknown> } };

/** The acknowledgement a signer's page sends: the terms frozen on the
 * envelope (or the default terms for unfrozen ones). Read from the database,
 * so it adds no VIEWED event or other side effect to the flow under test. */
export async function consentAck(db: ConsentDb, token: string): Promise<Record<string, unknown>> {
  const row = await db.recipient.findUnique({
    where: { accessToken: token }, select: { envelope: { select: { consentSnapshot: true } } },
  }) as { envelope: { consentSnapshot: string | null } } | null;
  const terms = envelopeConsentTerms(row?.envelope.consentSnapshot ?? null);
  return { consent: true, consentVersion: terms.version, consentDigest: terms.digest };
}

/** Adds the acknowledgement to sign requests that do not set consent themselves. */
export async function withConsent(db: ConsentDb, token: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (body.op !== "sign" || "consent" in body) return body;
  return { ...(await consentAck(db, token)), ...body };
}
