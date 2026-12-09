import type { Metadata } from "next";
import { cookies } from "next/headers";
import { db } from "@/lib/db";
import { ConsentTermsError, envelopeConsentTerms } from "@/lib/consent";
import { getSessionUser } from "@/lib/auth";
import { effectiveSignerAuthMethod, methodChannels } from "@/lib/signing-policy";
import { SIGN_SESSION_COOKIE, maskEmail, readSignerSession, sessionSatisfies } from "@/lib/signer-auth";
import { PublicSign, type SignBrand, type SignPageState } from "@/components/marketing/public-sign";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sign a document · Docurama",
  description:
    "Review and electronically sign a document shared with you via Docurama. The link is unique to you - no account needed.",
  robots: { index: false, follow: false }, // signing links are private to the recipient
};

/**
 * /sign/{token} — the public signer portal.
 *
 * The token is a 32-byte secret unique to one recipient of one envelope; it
 * authenticates the signer without an account. The page resolves the full
 * signing state server-side (invalid link, envelope state, turn order) and
 * hands a serializable snapshot to the client component, which drives the
 * adopt-signature / sign / decline flow against /api/sign/{token}.
 */
export default async function SignPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;

  const recipient = await db.recipient.findUnique({
    where: { accessToken: token },
    include: {
      envelope: {
        include: {
          recipients: { orderBy: { order: "asc" } },
          tenant: { select: { name: true, esignPrefs: { select: { requireReauth: true, part11Mode: true } } } },
          template: { select: { bodyMarkdown: true, sourceNotes: true } },
          document: { select: { filename: true, pageCount: true, sha256: true } },
          createdBy: { select: { email: true } },
        },
      },
    },
  });

  // Settings > Personalization of the sending workspace: logo, and what a signer sees after signing.
  const look = recipient
    ? await db.personalization.findUnique({ where: { tenantId: recipient.envelope.tenantId } })
    : null;
  const brand: SignBrand | null = look ? {
    logoUrl: look.logoSha256 ? `/api/branding/logo/${look.logoSha256}` : null,
    name: recipient!.envelope.tenant.name,
    completedMessage: look.completedMessage, redirectUrl: look.redirectUrl, redirectLabel: look.redirectLabel, confetti: look.confetti,
  } : null;

  let state: SignPageState;
  if (!recipient) {
    state = { phase: "invalid" };
  } else {
    const env = recipient.envelope;
    const signers = env.recipients.filter((r) => r.role === "SIGNER");
    const ahead = signers.find((r) => r.status === "PENDING" || r.status === "DELIVERED");

    // The attached document, when there is one — shown to signers as an
    // embedded page-by-page preview (they must see what they are signing).
    const document = env.document
      ? { filename: env.document.filename, pages: env.document.pageCount, sha256: env.document.sha256 }
      : null;

    if (["VOIDED", "DECLINED", "EXPIRED"].includes(env.status)) {
      state = {
        phase: "terminal", status: env.status,
        title: env.title, code: env.publicCode,
        voidReason: env.voidReason ?? null,
      };
    } else if (recipient.role === "CC") {
      state = {
        phase: "cc", title: env.title, code: env.publicCode,
        tenantName: env.tenant.name, recipientName: recipient.name,
      };
    } else if (recipient.status === "SIGNED") {
      state = {
        phase: "signed", title: env.title, code: env.publicCode,
        tenantName: env.tenant.name, recipientName: recipient.name,
        sealed: env.status === "COMPLETED",
        hasDocument: !!env.document || !!env.contractText,
        document: env.status === "COMPLETED" ? null : document,
      };
    } else if (env.status === "COMPLETED") {
      state = {
        phase: "completed", title: env.title, code: env.publicCode,
        tenantName: env.tenant.name,
      };
    } else if (ahead && ahead.id !== recipient.id) {
      state = {
        phase: "wait", title: env.title, code: env.publicCode,
        tenantName: env.tenant.name, aheadName: ahead.name,
        document,
      };
    } else if (await needsVerification(recipient.id, recipient.authMethod, env.tenant.esignPrefs)) {
      // Second factor: the link alone never reaches the signing form. An
      // account whose email matches the recipient gets a one-click path;
      // everyone else verifies with an emailed or SMS code. No signup needed.
      const me = await getSessionUser().catch(() => null);
      const accountName = me && me.email.toLowerCase() === recipient.email.toLowerCase()
        ? ([me.firstName, me.lastName].filter(Boolean).join(" ") || me.email) : null;
      state = {
        phase: "verify", title: env.title, code: env.publicCode, tenantName: env.tenant.name,
        recipientName: recipient.name, maskedEmail: maskEmail(recipient.email),
        channels: methodChannels(effectiveSignerAuthMethod(recipient.authMethod, env.tenant.esignPrefs)), accountName,
      };
    } else {
      // Anti-phishing trust signal: when the sender's email domain is
      // DNS-TXT-verified for this workspace, the signer sees it next to the
      // sender identity. The lookup is cheap (indexed) and only shown when
      // it is actually true — never a generic “trusted sender” badge.
      const senderDomain = env.createdBy?.email?.split("@")?.[1]?.toLowerCase() ?? null;
      const verifiedDomain = senderDomain
        ? await db.domain.findFirst({
            where: { tenantId: env.tenantId, domain: senderDomain, purpose: "SENDING", status: "VERIFIED" },
            select: { domain: true },
          })
        : null;
      // Adopt once, reuse everywhere: a signer signed in with the address this
      // document was sent to gets their saved signature offered (resolved again
      // server-side when they sign; the client never supplies it).
      const me = await getSessionUser().catch(() => null);
      const own = me && me.email.toLowerCase() === recipient.email.toLowerCase();
      const saved = own
        ? await db.userSignature.findFirst({ where: { userId: me.id, kind: "signature" }, orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }] })
        : null;
      let consent: { text: string; version: string; digest: string } | null = null;
      let consentError: string | null = null;
      try {
        const terms = envelopeConsentTerms(env.consentSnapshot);
        consent = { text: terms.text, version: terms.version, digest: terms.digest };
      } catch (error) {
        if (!(error instanceof ConsentTermsError)) throw error;
        consentError = error.message;
      }
      state = !consent ? {
        phase: "terminal", status: "UNAVAILABLE", title: env.title, code: env.publicCode, voidReason: consentError,
      } : {
        phase: "active",
        consent,
        signedIn: !!own,
        savedSignature: saved ? { method: saved.method === "type" ? "type" : "image", value: saved.value, font: saved.font } : null,
        title: env.title, code: env.publicCode,
        tenantName: env.tenant.name,
        message: env.message || null,
        pages: env.pages,
        senderName: env.tenant.name,
        senderDomainVerified: verifiedDomain?.domain ?? null,
        recipientName: recipient.name, recipientEmail: recipient.email,
        signers: signers.map((r) => ({ name: r.name, email: r.email, status: r.status, order: r.order })),
        // The text as sent; the template itself may have been edited since.
        bodyMarkdown: env.contractText || env.template?.bodyMarkdown || null,
        document,
        fields: (() => {
          if (!env.fields) return [];
          try { return JSON.parse(env.fields); } catch { return []; }
        })(),
      };
    }
  }

  return <PublicSign token={token} state={state} brand={brand} />;
}

/** True while the recipient's method demands a second factor that this
 * browser's signing session (HttpOnly cookie) does not yet satisfy. */
async function needsVerification(recipientId: string, authMethod: string, prefs: { requireReauth: boolean; part11Mode: boolean } | null): Promise<boolean> {
  const method = effectiveSignerAuthMethod(authMethod, prefs);
  if (method === "EMAIL") return false;
  const session = await readSignerSession(recipientId, (await cookies()).get(SIGN_SESSION_COOKIE)?.value);
  return !session || !sessionSatisfies(method, session.channels);
}
