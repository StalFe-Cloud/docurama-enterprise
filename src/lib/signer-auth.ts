/** Signer verification: one-time codes over email/SMS and the short-lived
 * signing session they (or an authenticated account match) establish.
 *
 * Recipients never need an account: the private link is factor one, the
 * challenge the second. Codes are stored hashed — the raw value only exists
 * in the delivered message — and are single-use. The signing session is a
 * verified challenge row referenced by an HttpOnly cookie; it authorizes the
 * sign/decline mutation only, never replaces the link, and expires after 15
 * minutes or when spent.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { methodNeedsSms, normalizeSignerAuthMethod, type RealizedAuthMethod, type SignerAuthMethod } from "@/lib/signing-policy";
import { smsGatewayReady } from "@/lib/sms";

export const SIGN_SESSION_COOKIE = "docurama_sign_session";

const CODE_TTL_MS = 10 * 60_000;
const SESSION_TTL_MS = 15 * 60_000;
const RESEND_COOLDOWN_MS = 60_000;
export const MAX_CODE_SENDS = 5;
export const MAX_VERIFY_ATTEMPTS = 5;

export class SignerAuthError extends Error {
  constructor(message: string, readonly status: number = 400) { super(message); }
}

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const codeDigest = (recipientId: string, code: string) => sha256(`${recipientId}:${code}`);
/** A hash no submitted code can produce: spent codes and ACCOUNT rows. */
const unusableDigest = () => sha256(`spent:${randomBytes(32).toString("hex")}`);

function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Small in-memory throttle for code requests (per process; shared ingress
 * limits remain the edge's responsibility, as with login throttling). */
const buckets = new Map<string, { count: number; resetAt: number }>();
export function otpRequestAllowed(key: string, limit = 10, windowMs = 5 * 60_000): boolean {
  const now = Date.now();
  const bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    if (buckets.size > 10_000) buckets.clear();
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= limit;
}

export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "•••";
  return `${email.slice(0, 1)}•••${email.slice(at)}`;
}

export function maskPhone(phone: string): string {
  return `••• ${phone.replace(/\D/g, "").slice(-4)}`;
}

/** E.164, tolerant of spaces, dashes and parentheses. */
export function normalizePhone(phone: unknown): string | null {
  const raw = String(phone ?? "").replace(/[\s().-]/g, "");
  if (!/^\+?[1-9]\d{6,14}$/.test(raw)) return null;
  return raw.startsWith("+") ? raw : `+${raw}`;
}

/** HttpOnly cookie attributes, mirroring the account session cookie
 * (src/lib/auth.ts); only the far shorter Max-Age differs. */
export function signSessionCookieAttributes(request: Request): string {
  const proto =
    (process.env.DOCURAMA_TRUST_PROXY_HEADERS === "1" ? request.headers.get("x-forwarded-proto") : null) ??
    (request.url.startsWith("https:") ? "https" : "http");
  return proto.split(",")[0].trim() === "https"
    ? "Path=/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=900"
    : "Path=/; HttpOnly; SameSite=Lax; Max-Age=900";
}

const cookieValue = (challengeId: string, secret: string) => `${challengeId}.${secret}`;

export function parseSignSession(raw: string | undefined | null): { challengeId: string; secret: string } | null {
  if (!raw) return null;
  const dot = raw.indexOf(".");
  if (dot < 1 || dot === raw.length - 1) return null;
  const challengeId = raw.slice(0, dot), secret = raw.slice(dot + 1);
  return /^c[a-z0-9]{20,}$/i.test(challengeId) && secret.length >= 32 ? { challengeId, secret } : null;
}

type LiveRecipient = { id: string; email: string; name: string; envelopeTitle: string; tenantId: string };

/** Request a one-time code over the given channel. One live challenge per
 * (recipient, channel); re-requests refresh it under a cooldown and a send
 * budget. EMAIL codes ride the durable outbox (security mailbox when one is
 * configured) and carry no signing link; SMS codes go out through the
 * workspace's gateway immediately. */
export async function issueSignerChallenge(
  recipient: LiveRecipient,
  channel: "EMAIL" | "SMS",
  phone: string | null,
): Promise<{ maskedDestination: string }> {
  const now = new Date();
  const normalizedPhone = channel === "SMS" ? normalizePhone(phone) : null;
  if (channel === "SMS" && !normalizedPhone) {
    throw new SignerAuthError("Enter a valid phone number in international format (e.g. +33612345678).");
  }
  if (!otpRequestAllowed(`${recipient.id}:${channel}`)) {
    throw new SignerAuthError("Too many code requests. Please try again in a few minutes.", 429);
  }
  const existing = await db.signerChallenge.findUnique({
    where: { recipientId_channel: { recipientId: recipient.id, channel } },
  });
  if (existing?.lastSentAt && now.getTime() - existing.lastSentAt.getTime() < RESEND_COOLDOWN_MS) {
    throw new SignerAuthError("Please wait a minute before requesting another code.", 429);
  }
  if (existing && existing.sendCount >= MAX_CODE_SENDS) {
    throw new SignerAuthError("Too many codes have been sent for this signer. Contact the sender.", 429);
  }
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const fresh = {
    phone: normalizedPhone, secretHash: sha256(randomBytes(32).toString("base64url")), codeHash: codeDigest(recipient.id, code),
    attempts: 0, lastSentAt: now, expiresAt: new Date(now.getTime() + CODE_TTL_MS),
  };
  await db.signerChallenge.upsert({
    where: { recipientId_channel: { recipientId: recipient.id, channel } },
    create: { recipientId: recipient.id, channel, sendCount: 1, ...fresh },
    update: { ...fresh, sendCount: { increment: 1 }, verifiedAt: null, verifiedUntil: null, consumedAt: null },
  });
  if (channel === "EMAIL") {
    await db.mailOutbox.create({ data: {
      toEmail: recipient.email, template: "SIGNER_CODE", tenantId: recipient.tenantId,
      subject: "Your Docurama verification code",
      // Deliberately link-free: the invitation already carries the private
      // link; the code must be a separate factor, not a second copy of it.
      bodyText: `Hello ${recipient.name},\n\nYour verification code for "${recipient.envelopeTitle}" is: ${code}\n\n` +
        "It expires in 10 minutes. Never share this code. If you did not request it, ignore this message.\n\nDocurama",
    } });
    const { processOutbox } = await import("@/lib/mail");
    void processOutbox(5).catch(() => undefined);
    return { maskedDestination: maskEmail(recipient.email) };
  }
  const { sendSmsThroughGateway } = await import("@/lib/sms");
  await sendSmsThroughGateway(recipient.tenantId, normalizedPhone!,
    `Docurama: your verification code for "${recipient.envelopeTitle.slice(0, 60)}" is ${code}. It expires in 10 minutes. Never share this code.`);
  return { maskedDestination: maskPhone(normalizedPhone!) };
}

const channelsFor = (method: SignerAuthMethod): Array<"EMAIL" | "SMS"> =>
  method === "EMAIL_OTP" ? ["EMAIL"] : method === "SMS_OTP" ? ["SMS"] : ["EMAIL", "SMS"];

/** Verify a code across the method's channels (all of them for
 * EMAIL_AND_SMS_OTP). Every submission spends one attempt on each live
 * challenge before comparing, so the attempt budget bounds guessing even for
 * a correct guess. On final verification the primary channel row becomes the
 * signing session and its secret is returned for the cookie. */
export async function verifySignerChallenge(
  recipientId: string,
  method: SignerAuthMethod,
  code: string,
): Promise<{ cookieValue: string } | { pending: Array<"EMAIL" | "SMS"> }> {
  const now = new Date();
  const submitted = String(code ?? "").replace(/\D/g, "");
  if (submitted.length !== 6) throw new SignerAuthError("Enter the 6-digit code.");
  const channels = channelsFor(method);
  const rows = await db.signerChallenge.findMany({ where: { recipientId, channel: { in: channels } } });
  const live = rows.filter((r) => !r.consumedAt && r.expiresAt > now && !r.verifiedAt);
  if (!live.length && !rows.some((r) => r.verifiedUntil && r.verifiedUntil > now && !r.consumedAt)) {
    throw new SignerAuthError("No active code. Request a new one.", 400);
  }
  // Spend the attempt first (atomic per row); rows out of budget drop out.
  const budget: typeof live = [];
  for (const row of live) {
    const spent = await db.signerChallenge.updateMany({
      where: { id: row.id, attempts: { lt: MAX_VERIFY_ATTEMPTS }, verifiedAt: null, consumedAt: null },
      data: { attempts: { increment: 1 } },
    });
    if (spent.count === 1) budget.push(row);
  }
  if (live.length && !budget.length) throw new SignerAuthError("Too many incorrect attempts. Request a new code.", 429);
  const target = budget.find((r) => digestsEqual(codeDigest(recipientId, submitted), r.codeHash));
  if (!target) throw new SignerAuthError("That code is not correct. Check the latest message and try again.", 400);
  const sessionUntil = new Date(now.getTime() + SESSION_TTL_MS);
  // Single use: the code can never verify (or mint a session) again.
  await db.signerChallenge.update({ where: { id: target.id }, data: { verifiedAt: now, verifiedUntil: sessionUntil, codeHash: unusableDigest() } });
  const verified = new Set(rows.filter((r) => r.verifiedUntil && r.verifiedUntil > now && !r.consumedAt).map((r) => r.channel));
  verified.add(target.channel);
  const pending = channels.filter((c) => !verified.has(c));
  if (pending.length) return { pending };
  // EMAIL_AND_SMS_OTP mints the session only once every channel verified.
  const primary = rows.find((r) => r.channel === channels[0]) ?? target;
  const secret = randomBytes(32).toString("base64url");
  await db.signerChallenge.update({ where: { id: primary.id }, data: { secretHash: sha256(secret) } });
  return { cookieValue: cookieValue(primary.id, secret) };
}

/** Authenticated-account path: a signed-in user whose account email matches
 * the recipient mints the same signing session without an OTP round-trip. */
export async function establishAccountSignerSession(recipientId: string): Promise<string> {
  const now = new Date();
  const until = new Date(now.getTime() + SESSION_TTL_MS);
  const secret = randomBytes(32).toString("base64url");
  const row = await db.signerChallenge.upsert({
    where: { recipientId_channel: { recipientId, channel: "ACCOUNT" } },
    create: { recipientId, channel: "ACCOUNT", secretHash: sha256(secret), codeHash: unusableDigest(),
      expiresAt: until, verifiedAt: now, verifiedUntil: until },
    update: { secretHash: sha256(secret), codeHash: unusableDigest(), attempts: 0, consumedAt: null,
      expiresAt: until, verifiedAt: now, verifiedUntil: until },
  });
  return cookieValue(row.id, secret);
}

/** Validate the signing session for a recipient. Returns the realized
 * verification channel(s), or null when absent, expired, spent or foreign. */
export async function readSignerSession(
  recipientId: string,
  raw: string | undefined | null,
): Promise<{ channels: Array<"EMAIL" | "SMS" | "ACCOUNT"> } | null> {
  const parsed = parseSignSession(raw);
  if (!parsed) return null;
  const challenge = await db.signerChallenge.findUnique({ where: { id: parsed.challengeId } });
  const now = new Date();
  if (!challenge || challenge.recipientId !== recipientId || challenge.consumedAt
    || !challenge.verifiedUntil || challenge.verifiedUntil <= now
    || !digestsEqual(sha256(parsed.secret), challenge.secretHash)) return null;
  const channels: Array<"EMAIL" | "SMS" | "ACCOUNT"> = [challenge.channel as "EMAIL" | "SMS" | "ACCOUNT"];
  if (challenge.channel === "EMAIL" || challenge.channel === "SMS") {
    const sibling = await db.signerChallenge.findUnique({
      where: { recipientId_channel: { recipientId, channel: challenge.channel === "EMAIL" ? "SMS" : "EMAIL" } },
    });
    if (sibling && !sibling.consumedAt && sibling.verifiedUntil && sibling.verifiedUntil > now) channels.push(sibling.channel as "SMS" | "EMAIL");
  }
  return { channels };
}

/** True when the session satisfies the method (both channels for EMAIL_AND_SMS_OTP). */
export function sessionSatisfies(method: SignerAuthMethod, channels: Array<"EMAIL" | "SMS" | "ACCOUNT">): boolean {
  if (method === "EMAIL") return true;
  if (channels.includes("ACCOUNT")) return true;
  return channelsFor(method).every((c) => channels.includes(c));
}

/** Spend every live challenge of the recipient after a sign or decline, so a
 * replayed cookie or a still-valid sibling can never act twice. */
export async function consumeSignerSessions(recipientId: string): Promise<void> {
  await db.signerChallenge.updateMany({ where: { recipientId, consumedAt: null }, data: { consumedAt: new Date() } });
}

/** Methods for a new envelope's recipients: the sender's per-signer choice,
 * else the workspace default (Settings → eSignature); copy recipients never
 * sign. SMS methods fail at send time, never at signing time, unless the
 * workspace has a gateway with a sending adapter. */
export async function resolveRecipientAuthMethods(
  tx: Prisma.TransactionClient, tenantId: string,
  recipients: Array<{ role: string; verification?: SignerAuthMethod }>,
): Promise<SignerAuthMethod[]> {
  const prefs = await tx.esignPreferences.findUnique({ where: { tenantId }, select: { defaultSignerAuth: true } });
  const fallback = normalizeSignerAuthMethod(prefs?.defaultSignerAuth);
  const methods = recipients.map((r) => (r.role === "CC" ? "EMAIL" : r.verification ?? fallback));
  if (methods.some(methodNeedsSms)) {
    const gateway = await tx.smsGateway.findUnique({ where: { tenantId }, select: { provider: true, apiKey: true, status: true } });
    if (!smsGatewayReady(gateway)) {
      throw new SignerAuthError("SMS verification needs an SMS gateway (Settings → SMS) with Twilio or Vonage. Choose email verification or configure the gateway first.", 400);
    }
  }
  return methods;
}

/** Evidence label for the realized verification path. */
export function realizedAuthMethod(method: SignerAuthMethod, channels: Array<"EMAIL" | "SMS" | "ACCOUNT">): RealizedAuthMethod {
  if (channels.includes("ACCOUNT")) return "ACCOUNT_SESSION";
  const hasEmail = channels.includes("EMAIL"), hasSms = channels.includes("SMS");
  if (hasEmail && hasSms) return "EMAIL_AND_SMS_OTP";
  if (hasSms) return "SMS_OTP";
  if (hasEmail) return "EMAIL_OTP";
  return method === "EMAIL" ? "EMAIL_LINK" : method;
}
