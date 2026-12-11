/// <reference types="bun-types" />

/**
 * Signer verification (src/lib/signer-auth.ts, src/lib/signing-policy.ts,
 * src/lib/sms.ts) through the real signing route: link-only signing stays as
 * it was; email/SMS one-time codes gate sign and decline; codes are hashed,
 * link-free, single-use and attempt-bounded; requireReauth / Part 11 raise the
 * floor; the realized method lands in the SIGNED event the seal binds; SMS
 * methods need a working gateway at send time.
 *
 * Hermetic: scratch SQLite schema, in-process route, no SMTP (outbox-only),
 * SMS provider HTTP stubbed. Its own process (run.sh): it replaces fetch.
 *
 * Run: bun test e2e/signer-auth.test.ts
 */

import { afterAll, describe, expect, test } from "bun:test";
import { PrismaClient } from "@prisma/client";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { NextRequest } from "next/server";
import { withConsent } from "./consent-ack";

const DIR = mkdtempSync(join(tmpdir(), "signer-auth-e2e-"));
process.env.DATABASE_URL = `file:${join(DIR, "scratch.db").replace(/\\/g, "/")}`;
process.env.STORAGE_DIR = join(DIR, "storage").replace(/\\/g, "/");
for (const k of Object.keys(process.env)) if (k.startsWith("SMTP_URL") || k.startsWith("SMTP_FROM")) delete process.env[k];
for (const k of ["S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_ENDPOINT", "EVIDENCE_PORTAL_URL"]) delete process.env[k];
process.env.REKOR_WITNESS = "off";
process.env.SEAL_TIMESTAMPS = "off";
new Database(join(DIR, "scratch.db"), { create: true }).close();
execFileSync("node", ["node_modules/prisma/build/index.js", "db", "push", "--skip-generate"], { env: process.env, stdio: "pipe" });

// SMS provider stub: Vonage's JSON endpoint, recording what would be texted.
const texts: { to: string; text: string }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("https://rest.nexmo.com/")) {
    const form = new URLSearchParams(String(init?.body ?? ""));
    texts.push({ to: form.get("to") ?? "", text: form.get("text") ?? "" });
    return new Response(JSON.stringify({ messages: [{ status: "0" }] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(input, init);
}) as typeof fetch;

const db = new PrismaClient();
const signRoute = await import("../src/app/api/sign/[token]/route");
const { resolveRecipientAuthMethods, MAX_VERIFY_ATTEMPTS } = await import("../src/lib/signer-auth");

afterAll(async () => {
  globalThis.fetch = realFetch;
  await db.$disconnect();
  await (await import("../src/lib/db")).db.$disconnect();
});

const stamp = Date.now();
let seq = 0;

async function workspace(opts: { requireReauth?: boolean; gateway?: boolean } = {}) {
  const n = ++seq;
  const tenant = await db.tenant.create({ data: { name: `Verify Co ${n}`, slug: `verify-${stamp}-${n}`, planCode: "BUSINESS", status: "ACTIVE" } });
  if (opts.requireReauth) await db.esignPreferences.create({ data: { tenantId: tenant.id, requireReauth: true } });
  if (opts.gateway) await db.smsGateway.create({ data: { tenantId: tenant.id, provider: "vonage", apiKey: "fixture-key", apiSecret: "fixture-secret", status: "configured" } });
  const sender = await db.user.create({
    data: { email: `sender.${stamp}.${n}@verify.example`, passwordHash: "fixture-not-a-credential", firstName: "Sam", lastName: "Sender", role: "WORKSPACE_ADMIN", status: "ACTIVE" },
  });
  return { tenant, sender };
}

async function envelope(authMethods: string[], opts: { requireReauth?: boolean; gateway?: boolean } = {}) {
  const { tenant, sender } = await workspace(opts);
  return db.envelope.create({
    data: {
      publicCode: `DOC-VF${String(++seq).padStart(4, "0")}${stamp % 1000}`, title: "Synthetic agreement", titleLower: "synthetic agreement",
      tenantId: tenant.id, createdById: sender.id, status: "SENT", pages: 1, contractText: "# Agreement\n\nThe parties agree.",
      recipients: { create: authMethods.map((authMethod, i) => ({
        name: `Signer ${i + 1}`, email: `signer${i + 1}.${stamp}.${seq}@client.example`, role: "SIGNER", order: i + 1, authMethod,
        accessToken: randomBytes(24).toString("base64url"),
      })) },
    },
    include: { recipients: { orderBy: { order: "asc" } } },
  });
}

async function call(token: string, payload: Record<string, unknown>, cookie?: string) {
  payload = await withConsent(db, token, payload);
  const res = await signRoute.POST(new NextRequest(`https://app.docurama.test/api/sign/${token}`, {
    method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(payload),
  }), { params: Promise.resolve({ token }) });
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  const setCookie = res.headers.get("set-cookie");
  return { status: res.status, body, cookie: setCookie ? setCookie.split(";")[0] : undefined };
}

async function emailedCode(recipientEmail: string): Promise<string> {
  const row = await db.mailOutbox.findFirst({ where: { toEmail: recipientEmail, template: "SIGNER_CODE" }, orderBy: { createdAt: "desc" } });
  const match = /is: (\d{6})/.exec(row?.bodyText ?? "");
  if (!match) throw new Error("no verification code queued");
  return match[1];
}

const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");
const signedEvent = (envelopeId: string) => db.envelopeEvent.findFirst({ where: { envelopeId, action: "SIGNED" } });

describe("link-only signing is unchanged", () => {
  test("EMAIL recipients sign with the private link alone, recorded as the signing link", async () => {
    const e = await envelope(["EMAIL"]);
    const signed = await call(e.recipients[0].accessToken, { op: "sign", name: "Signer One" });
    expect(signed.status).toBe(200);
    expect((await signedEvent(e.id))?.detail).toContain("via signing link (");
    const code = await call(e.recipients[0].accessToken, { op: "otp-request" });
    expect(code.status).toBe(409); // already signed — nothing to verify
  });
});

describe("email one-time code", () => {
  test("sign and decline are refused without a verified session", async () => {
    const e = await envelope(["EMAIL_OTP"]);
    const token = e.recipients[0].accessToken;
    expect((await call(token, { op: "sign", name: "Signer One" })).status).toBe(403);
    expect((await call(token, { op: "decline", reason: "no" })).status).toBe(403);
    expect((await db.envelope.findUnique({ where: { id: e.id } }))?.status).toBe("SENT");
  });

  test("the code mail is link-free, masked, rate-limited, and the code is single-use", async () => {
    const e = await envelope(["EMAIL_OTP"]);
    const r = e.recipients[0];
    const requested = await call(r.accessToken, { op: "otp-request" });
    expect(requested.status).toBe(200);
    expect(requested.body.maskedDestination).toBe(`s•••@${r.email.split("@")[1]}`);
    const mail = await db.mailOutbox.findFirst({ where: { toEmail: r.email, template: "SIGNER_CODE" } });
    expect(mail?.bodyText).toMatch(/is: \d{6}/);
    expect(mail?.bodyText).not.toContain("/sign/");
    expect(mail?.bodyText).not.toContain("http");
    expect(mail?.tenantId).toBe(e.tenantId);
    const stored = await db.signerChallenge.findFirst({ where: { recipientId: r.id } });
    expect(stored?.codeHash).not.toContain(await emailedCode(r.email)); // hashed at rest

    expect((await call(r.accessToken, { op: "otp-request" })).status).toBe(429); // 60 s cooldown

    const code = await emailedCode(r.email);
    expect((await call(r.accessToken, { op: "otp-verify", code: wrong(code) })).status).toBe(400);
    const verified = await call(r.accessToken, { op: "otp-verify", code });
    expect(verified.status).toBe(200);
    expect(verified.cookie).toMatch(/^docurama_sign_session=c[a-z0-9]+\./);
    // Single use: the same code can never mint another session.
    expect((await call(r.accessToken, { op: "otp-verify", code })).status).not.toBe(200);

    const signed = await call(r.accessToken, { op: "sign", name: "Signer One" }, verified.cookie);
    expect(signed.status).toBe(200);
    expect((await signedEvent(e.id))?.detail).toContain("via signing link + email code (");
    // The session is spent with the act it authorized.
    const spent = await db.signerChallenge.findFirst({ where: { recipientId: r.id } });
    expect(spent?.consumedAt).not.toBeNull();
  });

  test("the attempt budget holds even against a correct guess", async () => {
    const e = await envelope(["EMAIL_OTP"]);
    const r = e.recipients[0];
    await call(r.accessToken, { op: "otp-request" });
    const code = await emailedCode(r.email);
    for (let i = 0; i < MAX_VERIFY_ATTEMPTS; i++) {
      expect((await call(r.accessToken, { op: "otp-verify", code: wrong(code) })).status).toBe(400);
    }
    const late = await call(r.accessToken, { op: "otp-verify", code });
    expect(late.status).toBe(429);
    expect(late.cookie).toBeUndefined();
  });

  test("a session only works for the recipient it was minted for", async () => {
    const e = await envelope(["EMAIL_OTP", "EMAIL_OTP"]);
    const [first, second] = e.recipients;
    await call(first.accessToken, { op: "otp-request" });
    const verified = await call(first.accessToken, { op: "otp-verify", code: await emailedCode(first.email) });
    expect(verified.status).toBe(200);
    // Second signer's link with the first signer's session: refused.
    expect((await call(second.accessToken, { op: "decline", reason: "x" }, verified.cookie)).status).toBe(403);
  });

  test("decline with a verified session ends the envelope and spends the session", async () => {
    const e = await envelope(["EMAIL_OTP"]);
    const r = e.recipients[0];
    await call(r.accessToken, { op: "otp-request" });
    const verified = await call(r.accessToken, { op: "otp-verify", code: await emailedCode(r.email) });
    expect((await call(r.accessToken, { op: "decline", reason: "terms" }, verified.cookie)).status).toBe(200);
    expect((await db.envelope.findUnique({ where: { id: e.id } }))?.status).toBe("DECLINED");
    expect((await db.signerChallenge.findFirst({ where: { recipientId: r.id } }))?.consumedAt).not.toBeNull();
  });
});

describe("lapsed verification", () => {
  test("signing after the session lapses is refused with what the page needs to verify again", async () => {
    const e = await envelope(["EMAIL_OTP"]);
    const r = e.recipients[0];
    await call(r.accessToken, { op: "otp-request" });
    const verified = await call(r.accessToken, { op: "otp-verify", code: await emailedCode(r.email) });
    expect(verified.status).toBe(200);
    // The 15-minute signing session runs out while the signer is still reading.
    const longAgo = new Date(Date.now() - 20 * 60_000);
    await db.signerChallenge.updateMany({ where: { recipientId: r.id }, data: { verifiedUntil: longAgo, lastSentAt: longAgo } });

    const refused = await call(r.accessToken, { op: "sign", name: "Signer One" }, verified.cookie);
    expect(refused.status).toBe(403);
    expect(refused.body.reverify).toEqual({ channels: ["EMAIL"], maskedEmail: `s•••@${r.email.split("@")[1]}`, accountName: null });
    expect(String(refused.body.error)).toContain("one-time code");
    expect((await db.envelope.findUnique({ where: { id: e.id } }))?.status).toBe("SENT");

    // A fresh code on the same page finishes the signature.
    expect((await call(r.accessToken, { op: "otp-request" })).status).toBe(200);
    const again = await call(r.accessToken, { op: "otp-verify", code: await emailedCode(r.email) });
    expect(again.status).toBe(200);
    expect((await call(r.accessToken, { op: "sign", name: "Signer One" }, again.cookie)).status).toBe(200);
  });

  test("link-only signers never get a re-verify prompt", async () => {
    const e = await envelope(["EMAIL"]);
    const signed = await call(e.recipients[0].accessToken, { op: "sign", name: "Signer One" });
    expect(signed.status).toBe(200);
    expect(signed.body.reverify).toBeUndefined();
  });
});

describe("workspace floor", () => {
  test("requireReauth turns a link-only signer into an email-code signer", async () => {
    const e = await envelope(["EMAIL"], { requireReauth: true });
    const r = e.recipients[0];
    expect((await call(r.accessToken, { op: "sign", name: "Signer One" })).status).toBe(403);
    await call(r.accessToken, { op: "otp-request" });
    const verified = await call(r.accessToken, { op: "otp-verify", code: await emailedCode(r.email) });
    expect((await call(r.accessToken, { op: "sign", name: "Signer One" }, verified.cookie)).status).toBe(200);
  });
});

describe("SMS codes", () => {
  test("without a usable gateway, an SMS code cannot be sent and SMS methods cannot be chosen at send time", async () => {
    const e = await envelope(["SMS_OTP"]);
    const sent = await call(e.recipients[0].accessToken, { op: "otp-request", phone: "+33612345678" });
    expect(sent.status).toBe(502);
    await expect(resolveRecipientAuthMethods(db, e.tenantId, [{ role: "SIGNER", verification: "SMS_OTP" }])).rejects.toThrow(/SMS gateway/);
    // Copy recipients never sign; omitted choices take the workspace default.
    expect(await resolveRecipientAuthMethods(db, e.tenantId, [{ role: "CC", verification: "SMS_OTP" }, { role: "SIGNER" }])).toEqual(["EMAIL", "EMAIL"]);
  });

  test("email + SMS needs both codes before the signing session exists", async () => {
    const e = await envelope(["EMAIL_AND_SMS_OTP"], { gateway: true });
    const r = e.recipients[0];
    expect((await call(r.accessToken, { op: "otp-request", channel: "SMS", phone: "123" })).status).toBe(400); // invalid number
    const sms = await call(r.accessToken, { op: "otp-request", channel: "SMS", phone: "+33 6 12 34 56 78" });
    expect(sms.status).toBe(200);
    expect(sms.body.maskedDestination).toBe("••• 5678");
    expect(texts.at(-1)?.to).toBe("33612345678");
    const smsCode = /is (\d{6})/.exec(texts.at(-1)?.text ?? "")![1];
    await call(r.accessToken, { op: "otp-request", channel: "EMAIL" });

    const first = await call(r.accessToken, { op: "otp-verify", code: await emailedCode(r.email) });
    expect(first.status).toBe(200);
    expect(first.body.pending).toEqual(["SMS"]);
    expect(first.cookie).toBeUndefined();
    const second = await call(r.accessToken, { op: "otp-verify", code: smsCode });
    expect(second.cookie).toBeDefined();
    expect((await call(r.accessToken, { op: "sign", name: "Signer One" }, second.cookie)).status).toBe(200);
    expect((await signedEvent(e.id))?.detail).toContain("via signing link + email and SMS codes (");
  });
});
