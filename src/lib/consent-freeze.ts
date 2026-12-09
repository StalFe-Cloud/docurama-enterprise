import type { Prisma } from "@prisma/client";
import { jsonError } from "@/lib/serializers";
import { ConsentTermsError, freezeConsentTerms } from "@/lib/consent";

/** Consent terms frozen onto an envelope at send: the workspace's configured
 * wording and version (Settings → E-signature), or the default terms. Read in
 * the sending transaction so a concurrent settings edit cannot split them. */
export async function frozenWorkspaceConsent(tx: Prisma.TransactionClient, tenantId: string): Promise<string> {
  const prefs = await tx.esignPreferences.findUnique({
    where: { tenantId }, select: { consentText: true, consentVersion: true },
  });
  try {
    return freezeConsentTerms(prefs);
  } catch (error) {
    if (error instanceof ConsentTermsError) {
      throw jsonError("This workspace's signer consent text is invalid. Fix it in Settings → E-signature, then send again.", 409);
    }
    throw error;
  }
}
