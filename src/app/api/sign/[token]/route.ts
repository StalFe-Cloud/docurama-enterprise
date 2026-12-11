import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { jsonError, jsonOk } from "@/lib/serializers";
import { SEAL_FORMAT, buildSealManifest, sealDigest, sealManifestJson } from "@/lib/seal";
import { pushAttestationForEnvelope } from "@/lib/attestation";
import { appendSealCommitment } from "@/lib/transparency";
import { timestampEnvelopeSeal } from "@/lib/tsa";
import { sealEnvelopePdf } from "@/lib/signed-pdf";
import { getSessionUser, recordAudit } from "@/lib/auth";
import { createHash } from "crypto";
import { db } from "@/lib/db";
import { queueEnvelopeEvent, retryFailedDeliveries } from "@/lib/webhooks";
import { processOutbox } from "@/lib/mail";
import { queueCompletion, queueSenderAlert } from "@/lib/notify";
import { checkFieldEntry, fieldLabel, isEnteredField } from "@/lib/field-kinds";
import { serializableTransaction } from "@/lib/transaction";
import { requestOrigin } from "@/lib/onboarding";
import { requestClientIp } from "@/lib/request-metadata";
import { REALIZED_AUTH_LABELS, effectiveSignerAuthMethod, methodChannels, type RealizedAuthMethod } from "@/lib/signing-policy";
import {
  SIGN_SESSION_COOKIE, SignerAuthError, consumeSignerSessions, establishAccountSignerSession, issueSignerChallenge, maskEmail,
  otpRequestAllowed, readSignerSession, realizedAuthMethod, sessionSatisfies, signSessionCookieAttributes, verifySignerChallenge,
} from "@/lib/signer-auth";
import { SmsDeliveryError } from "@/lib/sms";
import { ConsentTermsError, assertConsentAcknowledgement, envelopeConsentTerms, type ConsentTerms } from "@/lib/consent";

/** Signing tokens authenticate recipients; every state decision is re-read in
 * the same serializable transaction as its ledger entry and durable outbox.
 * A retry may replay database work, never a network request. */
export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ token: string }> };
const SIGNATURE_FONTS = new Set(["caveat", "dancing-script", "great-vibes"]);

type PlacedField = { id: string; type: string; recipientEmail?: string; label?: string; value?: string; [key: string]: unknown };

function parseFields(raw: string | null): PlacedField[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((f): f is PlacedField => !!f && typeof f === "object" && typeof (f as PlacedField).id === "string") : [];
  } catch {
    return [];
  }
}

/** A drawn or uploaded signature: PNG or JPEG, at most 200 KB, magic bytes checked. */
const MAX_SIGNATURE_IMAGE_BYTES = 200 * 1024;
function signatureImage(value: unknown): { dataUrl: string; bytes: Buffer } | null {
  const m = typeof value === "string" ? /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(value) : null;
  if (!m) return null;
  const bytes = Buffer.from(m[2], "base64");
  if (bytes.length === 0 || bytes.length > MAX_SIGNATURE_IMAGE_BYTES) return null;
  const png = bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if ((m[1] === "png" && !png) || (m[1] === "jpeg" && !jpeg)) return null;
  return { dataUrl: value as string, bytes };
}

type Adopted = { method: "type" | "draw" | "upload" | "saved"; font: string | null; image: string | null; sha256: string };

/**
 * The signature the signer adopted. "saved" is resolved server-side from the
 * signed-in account whose email is this recipient's, never from the client.
 */
async function adoptedSignature(body: Record<string, unknown>, recipientEmail: string, name: string, font: string): Promise<Adopted | Response> {
  const raw = body.signature && typeof body.signature === "object" ? body.signature as Record<string, unknown> : {};
  const method = ["draw", "upload", "saved"].includes(String(raw.method)) ? String(raw.method) as Adopted["method"] : "type";
  if (method === "saved") {
    const me = await getSessionUser().catch(() => null);
    if (!me || me.email.toLowerCase() !== recipientEmail.toLowerCase()) {
      return jsonError("Sign in with the account this document was sent to, to use your saved signature.", 403);
    }
    const saved = await db.userSignature.findFirst({ where: { userId: me.id, kind: "signature" }, orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }] });
    if (!saved) return jsonError("Your account has no saved signature yet.", 409);
    const image = saved.method === "type" ? null : signatureImage(saved.value);
    if (image) return { method, font: null, image: image.dataUrl, sha256: createHash("sha256").update(image.bytes).digest("hex") };
    const savedFont = SIGNATURE_FONTS.has(String(saved.font)) ? String(saved.font) : font;
    return { method, font: savedFont, image: null, sha256: createHash("sha256").update(`type:${savedFont}:${name}`).digest("hex") };
  }
  if (method === "draw" || method === "upload") {
    const image = signatureImage(raw.image);
    if (!image) return jsonError(method === "draw" ? "Draw your signature before signing." : "Upload a PNG or JPEG signature image under 200 KB.");
    return { method, font: null, image: image.dataUrl, sha256: createHash("sha256").update(image.bytes).digest("hex") };
  }
  return { method: "type", font, image: null, sha256: createHash("sha256").update(`type:${font}:${name}`).digest("hex") };
}

const METHOD_TEXT: Record<Adopted["method"], string> = {
  type: "typed signature", draw: "drawn signature", upload: "uploaded signature image", saved: "saved signature",
};

const initialsOf = (name: string) => name.split(/\s+/).filter(Boolean).map((part) => part[0]!.toUpperCase()).join("").slice(0, 4);

async function loadRecipient(tx: Prisma.TransactionClient, token: string) {
  const recipient = await tx.recipient.findUnique({
    where: { accessToken: token },
    include: { envelope: { include: {
      recipients: true,
      document: { select: { sha256: true } },
      createdBy: { select: { email: true, firstName: true, lastName: true } },
      tenant: { select: { status: true, esignPrefs: { select: { requireReauth: true, part11Mode: true } } } },
    } } },
  });
  if (!recipient) throw jsonError("This signing link is not valid. Check the link in your invitation email.", 404);
  if (recipient.envelope.tenant.status === "SUSPENDED") throw jsonError("This document is not available for signing.", 409);
  if (["VOIDED", "DECLINED", "EXPIRED"].includes(recipient.envelope.status)) {
    throw jsonError(`This document is no longer available for signing (status: ${recipient.envelope.status.toLowerCase()}).`, 409);
  }
  if (recipient.role !== "SIGNER") throw jsonError("You receive a copy of this document. Only signers can sign it.", 409);
  return recipient;
}

/**
 * Second factor before a signing mutation. The envelope's per-signer method,
 * raised by the workspace floor (requireReauth / Part 11), decides whether the
 * private link alone suffices; otherwise a verified signing session (OTP or a
 * matching account) must accompany the request. Reads stay link-gated.
 */
async function verificationGate(token: string, rawSession: string | undefined): Promise<RealizedAuthMethod> {
  const recipient = await db.recipient.findUnique({
    where: { accessToken: token },
    select: { id: true, email: true, authMethod: true, envelope: { select: { tenant: { select: { esignPrefs: { select: { requireReauth: true, part11Mode: true } } } } } } },
  });
  if (!recipient) throw jsonError("This signing link is not valid. Check the link in your invitation email.", 404);
  const method = effectiveSignerAuthMethod(recipient.authMethod, recipient.envelope.tenant.esignPrefs);
  if (method === "EMAIL") return "EMAIL_LINK";
  const session = await readSignerSession(recipient.id, rawSession);
  if (!session || !sessionSatisfies(method, session.channels)) {
    // The page verified the signer when it loaded, but a signing session
    // lasts 15 minutes and can lapse while they read and fill in fields.
    // `reverify` lets the page ask for a new code in place, keeping what the
    // signer entered, instead of a dead end.
    const me = await getSessionUser().catch(() => null);
    const accountName = me && me.email.toLowerCase() === recipient.email.toLowerCase()
      ? ([me.firstName, me.lastName].filter(Boolean).join(" ") || me.email) : null;
    throw NextResponse.json({
      error: "Verify your identity to continue: get a one-time code below. What you entered is kept.",
      reverify: { channels: methodChannels(method), maskedEmail: maskEmail(recipient.email), accountName },
    }, { status: 403 });
  }
  return realizedAuthMethod(method, session.channels);
}

const withSessionCookie = (req: NextRequest, value: string) => new NextResponse(JSON.stringify({ ok: true }), {
  status: 200,
  headers: { "content-type": "application/json", "set-cookie": `${SIGN_SESSION_COOKIE}=${value}; ${signSessionCookieAttributes(req)}` },
});

function wakeWebhooks() {
  // The durable rows, not this best-effort wake-up, guarantee eventual work.
  void retryFailedDeliveries(20).catch((error) => console.warn("[sign] webhook wake-up failed", error));
  void processOutbox(20).catch((error) => console.warn("[sign] mail wake-up failed", error));
}

export async function POST(req: NextRequest, ctx: Ctx) {
  try {
    const { token } = await ctx.params;
    if (!token || token.length > 256) return jsonError("This signing link is not valid. Check the link in your invitation email.", 404);
    const input: unknown = await req.json().catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input)) return jsonError("Invalid signing request", 400);
    const body = input as Record<string, unknown>;
    const op = body.op;
    if (!["view", "sign", "decline", "otp-request", "otp-verify", "verify-as-account"].includes(String(op))) return jsonError("Unknown operation", 400);
    const actionAt = new Date();
    const origin = requestOrigin(req);
    const rawSession = req.cookies.get(SIGN_SESSION_COOKIE)?.value;

    // ── Signer verification: second factor before any signing mutation ──
    if (op === "otp-request" || op === "otp-verify" || op === "verify-as-account") {
      try {
        const recipient = await loadRecipient(db, token);
        const envelope = recipient.envelope;
        if (recipient.status === "SIGNED") return jsonError("You have already signed this document.", 409);
        if (!["SENT", "PARTIALLY_SIGNED"].includes(envelope.status)) return jsonError("This document can no longer be signed.", 409);
        const method = effectiveSignerAuthMethod(recipient.authMethod, envelope.tenant.esignPrefs);
        if (method === "EMAIL") return jsonError("This document does not require identity verification.", 400);

        if (op === "otp-request") {
          const ip = requestClientIp(req);
          if (ip !== "unknown" && !otpRequestAllowed(`ip:${ip}`, 30)) return jsonError("Too many code requests. Please try again in a few minutes.", 429);
          const allowed = methodChannels(method);
          const asked = String(body.channel ?? "").toUpperCase();
          const channel = allowed.length === 1 ? allowed[0] : asked === "SMS" ? "SMS" : "EMAIL";
          if (!allowed.includes(channel)) return jsonError("That verification channel is not available for this document.", 400);
          const result = await issueSignerChallenge(
            { id: recipient.id, email: recipient.email, name: recipient.name, envelopeTitle: envelope.title, tenantId: envelope.tenantId },
            channel, channel === "SMS" ? String(body.phone ?? "") : null,
          );
          return jsonOk({ ok: true, ...result, channel, channels: allowed });
        }

        if (op === "otp-verify") {
          const result = await verifySignerChallenge(recipient.id, method, String(body.code ?? ""));
          if ("pending" in result) return jsonOk({ ok: true, pending: result.pending });
          return withSessionCookie(req, result.cookieValue);
        }

        // verify-as-account: a signed-in account whose email is this recipient's.
        const me = await getSessionUser().catch(() => null);
        if (!me) return jsonError("Sign in to your Docurama account to continue, or use a one-time code instead.", 401);
        if (me.email.toLowerCase() !== recipient.email.toLowerCase()) {
          return jsonError("The signed-in account does not match this signer's email address.", 403);
        }
        const prefs = envelope.tenant.esignPrefs;
        if ((prefs?.requireReauth || prefs?.part11Mode) && !me.totpEnabled) {
          return jsonError("This workspace requires two-factor authentication on your account, or a one-time code, before signing.", 403);
        }
        const cookie = await establishAccountSignerSession(recipient.id);
        await recordAudit({
          actor: `${me.firstName} ${me.lastName}`.trim() || me.email, actorRole: me.role, actorUserId: me.id, tenantId: envelope.tenantId,
          action: "signer.verified_by_account", resource: `envelope:${envelope.publicCode}`, ip: requestClientIp(req),
          detail: `Recipient ${recipient.email} verified through an authenticated account session`,
        });
        return withSessionCookie(req, cookie);
      } catch (error) {
        if (error instanceof Response) return error;
        if (error instanceof SignerAuthError) return jsonError(error.message, error.status);
        if (error instanceof SmsDeliveryError) return jsonError(error.message, 502);
        console.error(`[sign ${String(op)}]`, error);
        return jsonError("Verification failed. Please try again.", 500);
      }
    }

    if (op === "view") {
      const status = await serializableTransaction(async (tx) => {
        const recipient = await loadRecipient(tx, token);
        const envelope = recipient.envelope;
        if (recipient.status !== "PENDING") return recipient.status;
        if (!["SENT", "PARTIALLY_SIGNED"].includes(envelope.status)) {
          throw jsonError("This document can no longer be viewed for signing.", 409);
        }
        await tx.recipient.update({ where: { id: recipient.id }, data: { status: "DELIVERED" } });
        await tx.envelopeEvent.create({ data: {
          envelopeId: envelope.id, actor: recipient.name, action: "VIEWED", at: actionAt,
          detail: "Signing link opened by the recipient",
        } });
        await queueEnvelopeEvent(tx, envelope.tenantId, "envelope.viewed", {
          code: envelope.publicCode, title: envelope.title, status: envelope.status,
          recipient: { name: recipient.name, email: recipient.email },
        });
        await queueSenderAlert(tx, envelope, "viewed", { origin, createdAt: actionAt, signerName: recipient.name });
        return "DELIVERED";
      });
      wakeWebhooks();
      return jsonOk({ ok: true, status });
    }

    if (op === "decline") {
      const reason = String(body.reason ?? "").trim().slice(0, 500) || "No reason provided";
      // Declining ends the envelope for every party: it needs the same proof as signing.
      await verificationGate(token, rawSession);
      const declinedBy = await serializableTransaction(async (tx) => {
        const recipient = await loadRecipient(tx, token);
        const envelope = recipient.envelope;
        if (recipient.status === "SIGNED") throw jsonError("You have already signed this document - it can no longer be declined.", 409);
        if (!["SENT", "PARTIALLY_SIGNED"].includes(envelope.status)) throw jsonError("This document can no longer be declined.", 409);
        await tx.recipient.update({ where: { id: recipient.id }, data: { status: "DECLINED" } });
        await tx.envelope.update({ where: { id: envelope.id }, data: { status: "DECLINED" } });
        await tx.envelopeEvent.create({ data: {
          envelopeId: envelope.id, actor: recipient.name, action: "DECLINED", at: actionAt,
          detail: `Declined by ${recipient.name} <${recipient.email}>: ${reason}`,
        } });
        await queueEnvelopeEvent(tx, envelope.tenantId, "envelope.declined", {
          code: envelope.publicCode, title: envelope.title, status: "DECLINED",
          recipient: { name: recipient.name, email: recipient.email }, reason,
        });
        await queueSenderAlert(tx, envelope, "declined", { origin, createdAt: actionAt, signerName: recipient.name, reason });
        return recipient.id;
      });
      await consumeSignerSessions(declinedBy);
      wakeWebhooks();
      return jsonOk({ ok: true, status: "DECLINED", envelopeStatus: "DECLINED" });
    }

    const name = String(body.name ?? "").trim();
    if (name.length < 2 || name.length > 200) return jsonError("Please type your full name to sign (2 to 200 characters).");
    if (body.consent !== true) return jsonError("Explicit consent to sign electronically is required.");
    const font = SIGNATURE_FONTS.has(String(body.font)) ? String(body.font) : "caveat";
    // Resolved before the transaction: it may read the session and saved signatures.
    const tokenOwner = await db.recipient.findUnique({ where: { accessToken: token }, select: { email: true } });
    if (!tokenOwner) return jsonError("This signing link is not valid. Check the link in your invitation email.", 404);
    const adopted = await adoptedSignature(body, tokenOwner.email, name, font);
    if (adopted instanceof Response) return adopted;
    const realized = await verificationGate(token, rawSession);
    const updated = await serializableTransaction(async (tx) => {
      const recipient = await loadRecipient(tx, token);
      const envelope = recipient.envelope;
      if (recipient.status === "SIGNED") throw jsonError("You have already signed this document.", 409);
      if (!["SENT", "PARTIALLY_SIGNED"].includes(envelope.status)) throw jsonError("This document can no longer be signed.", 409);
      const signers = envelope.recipients.filter((item) => item.role === "SIGNER").sort((a, b) => a.order - b.order);
      const ahead = signers.find((item) => item.status === "PENDING" || item.status === "DELIVERED");
      if (ahead && ahead.id !== recipient.id) {
        throw jsonError(`${ahead.name} signs before you. You will be able to sign once they have completed.`, 409);
      }
      // Consent: the signer must acknowledge exactly the terms frozen on this
      // envelope (re-read here). Envelopes sent before freezing get the default
      // terms frozen by this first signing action. The SIGNED event records the
      // version and full digest, so seal v2 binds what was agreed to.
      let consentTerms: ConsentTerms;
      try {
        consentTerms = envelopeConsentTerms(envelope.consentSnapshot);
        assertConsentAcknowledgement(body, consentTerms);
      } catch (error) {
        if (error instanceof ConsentTermsError) throw jsonError(error.message, 409);
        throw error;
      }
      if (!envelope.consentSnapshot) {
        await tx.envelope.update({ where: { id: envelope.id }, data: { consentSnapshot: JSON.stringify(consentTerms) } });
      }
      // Holders the sender placed for this signer: what they enter (text,
      // number, dropdown, radio, checkbox; rules in src/lib/field-kinds.ts) is
      // checked, recorded in the SIGNED audit event and on the envelope's
      // fields; date, signature and initials holders are stamped from the
      // signing act itself. All of them are bound by the seal (src/lib/seal.ts)
      // once the last signer completes.
      const placed = parseFields(envelope.fields);
      const mine = placed.filter((f) => String(f.recipientEmail ?? "").toLowerCase() === recipient.email.toLowerCase());
      const submitted = body.fieldValues && typeof body.fieldValues === "object" && !Array.isArray(body.fieldValues)
        ? body.fieldValues as Record<string, unknown> : {};
      const filled: string[] = [];
      for (const f of mine) {
        if (isEnteredField(f)) {
          const entry = checkFieldEntry(f, submitted[f.id]);
          if (!entry.ok) throw jsonError(entry.error);
          f.value = entry.value;
          if (entry.value) filled.push(`${fieldLabel(f)}="${entry.value.replace(/"/g, "'")}"`);
        } else if (f.type === "date") {
          f.value = actionAt.toISOString().slice(0, 10);
        } else if (f.type === "signature") {
          f.value = name;
        } else if (f.type === "initials") {
          f.value = initialsOf(name);
        }
      }
      const fieldsJson = mine.length > 0 ? JSON.stringify(placed) : envelope.fields;
      if (mine.length > 0) {
        await tx.envelope.update({ where: { id: envelope.id }, data: { fields: fieldsJson } });
      }
      await tx.recipient.update({ where: { id: recipient.id }, data: {
        status: "SIGNED", signedAt: actionAt,
        signatureMethod: adopted.method, signatureFont: adopted.font, signatureImage: adopted.image, signatureSha256: adopted.sha256,
      } });
      await tx.envelopeEvent.create({ data: {
        envelopeId: envelope.id, actor: recipient.name, action: "SIGNED", at: actionAt,
        detail: `Signed by ${name} <${recipient.email}> via ${REALIZED_AUTH_LABELS[realized]} (${adopted.method === "type" ? `${font} ` : ""}${METHOD_TEXT[adopted.method]}, SHA-256 ${adopted.sha256.slice(0, 12)}...)` +
          (mine.length ? `; completed ${mine.length} placed field(s)${filled.length ? `: ${filled.join(", ")}` : ""}` : "") +
          `; consented to electronic signature terms ${consentTerms.version} (SHA-256 ${consentTerms.digest})`,
      } });
      const all = await tx.recipient.findMany({ where: { envelopeId: envelope.id, role: "SIGNER" } });
      const sealed = all.length > 0 && all.every((item) => item.status === "SIGNED");
      const signerCount = all.filter((item) => item.status === "SIGNED").length;
      let saved;
      if (sealed) {
        const senderDomain = envelope.createdBy.email.split("@")[1]?.toLowerCase();
        const verifiedDomain = senderDomain ? await tx.domain.findFirst({
          where: { tenantId: envelope.tenantId, domain: senderDomain, purpose: "SENDING", status: "VERIFIED" },
          select: { domain: true },
        }) : null;
        // Seal v2: the digest covers the document fingerprint, every recipient
        // (CCs included), every event so far and every field value, read in
        // this transaction so nothing can land between reading and sealing.
        const [recipients, events] = await Promise.all([
          tx.recipient.findMany({ where: { envelopeId: envelope.id } }),
          tx.envelopeEvent.findMany({ where: { envelopeId: envelope.id } }),
        ]);
        const manifest = buildSealManifest({
          publicCode: envelope.publicCode, title: envelope.title, pages: envelope.pages,
          createdAt: envelope.createdAt, sealedAt: actionAt,
          documentSha256: envelope.document?.sha256 ?? null, contractText: envelope.contractText,
          verifiedSenderDomain: verifiedDomain?.domain ?? null,
          recipients, events, fields: fieldsJson,
        });
        const digest = sealDigest(manifest);
        saved = await tx.envelope.update({ where: { id: envelope.id }, data: {
          status: "COMPLETED", completedAt: actionAt, sealedAt: actionAt, sha256: digest,
          sealFormat: SEAL_FORMAT, sealManifest: sealManifestJson(manifest),
          // B-B until the RFC 3161 timestamp below lands and raises it to B-T.
          conformanceLevel: envelope.conformanceLevel ?? "B-B", verifiedSenderDomain: verifiedDomain?.domain ?? null,
        } });
        await tx.envelopeEvent.create({ data: {
          envelopeId: envelope.id, actor: "Docurama", action: "SEALED", at: actionAt,
          detail: `All signers completed. Envelope sealed (${SEAL_FORMAT}, SHA-256 ${digest.slice(0, 12)}... binding ` +
            `${manifest.document.sha256 ? "the document, " : ""}${recipients.length} recipient(s), ${manifest.events.length} event(s) ` +
            `and ${manifest.fields.length} field value(s)), verification code ${envelope.publicCode}`,
        } });
      } else {
        saved = await tx.envelope.update({ where: { id: envelope.id }, data: { status: "PARTIALLY_SIGNED" } });
      }
      await queueEnvelopeEvent(tx, envelope.tenantId, "envelope.signed", {
        code: envelope.publicCode, title: envelope.title, status: saved.status,
        recipient: { name: recipient.name, email: recipient.email }, sealed,
      });
      if (sealed) await queueEnvelopeEvent(tx, envelope.tenantId, "envelope.completed", {
        code: envelope.publicCode, title: envelope.title, status: "COMPLETED", sha256: saved.sha256,
        sealedAt: actionAt.toISOString(), conformance: saved.conformanceLevel, signerCount,
      });
      // The sender hears about progress; at completion everyone gets their signed copy.
      if (sealed) {
        await queueCompletion(tx, envelope, envelope.recipients, {
          origin, createdAt: actionAt, hasPdf: !!envelope.document || !!envelope.contractText,
        });
      } else {
        await queueSenderAlert(tx, envelope, "signed", { origin, createdAt: actionAt, signerName: name });
      }
      return { envelope: saved, sealed, signerCount, recipientId: recipient.id };
    });
    await consumeSignerSessions(updated.recipientId);
    wakeWebhooks();

    if (updated.sealed) {
      // Timestamp, transparency and attestation are network or append-only
      // work: none of it may run inside a retried transaction callback. The
      // timestamp goes first so the commitment records the final seal level.
      await timestampEnvelopeSeal(updated.envelope.id);
      const envelope = (await db.envelope.findUnique({ where: { id: updated.envelope.id } })) ?? updated.envelope;
      try {
        await appendSealCommitment({ tenantId: envelope.tenantId, envelopeId: envelope.id, commitment: {
          code: envelope.publicCode, sha256: envelope.sha256 ?? "", sealedAt: (envelope.sealedAt ?? actionAt).toISOString(),
          conformance: envelope.conformanceLevel, pages: envelope.pages, signerCount: updated.signerCount,
        } });
      } catch (error) {
        console.warn("[sign] transparency append failed:", error);
      }
      // The sealed, PAdES-signed PDF (uploaded documents). A failure is logged on
      // the envelope and retried on first download; it never fails the signature.
      await sealEnvelopePdf(envelope.id).catch((error) => console.warn("[sign] sealed PDF failed:", error));
      const attest = await pushAttestationForEnvelope(envelope.id).catch(() => ({ pushed: false, note: "attestation push crashed" }));
      if (!attest.pushed && process.env.EVIDENCE_PORTAL_URL) console.warn(`[sign] attestation not pushed for ${envelope.publicCode}: ${attest.note}`);
    }
    if (body.saveSignature === true && adopted.method !== "saved") {
      // Adopt once, reuse everywhere: store it on the signed-in account, when that account is this recipient.
      const me = await getSessionUser().catch(() => null);
      if (me && me.email.toLowerCase() === tokenOwner.email.toLowerCase()) {
        const existing = await db.userSignature.count({ where: { userId: me.id, kind: "signature" } });
        await db.userSignature.create({ data: {
          userId: me.id, kind: "signature", method: adopted.method === "type" ? "type" : adopted.method,
          value: adopted.image ?? name, font: adopted.font, isDefault: existing === 0,
        } }).catch(() => undefined);
      }
    }
    return jsonOk({ ok: true, status: "SIGNED", envelopeStatus: updated.envelope.status,
      sealed: updated.sealed, code: updated.envelope.publicCode, signedAt: actionAt.toISOString() });
  } catch (error) {
    if (error instanceof Response) return error;
    console.error("[sign POST]", error);
    return jsonError("Signing failed. Please try again.", 500);
  }
}
