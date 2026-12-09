/// <reference types="bun-types" />

/**
 * Signer consent (src/lib/consent.ts): the terms are frozen on the envelope at
 * send; the signing API requires an explicit acknowledgement of exactly those
 * terms and records their version and digest in the sealed SIGNED event.
 * Envelopes sent before freezing are frozen to the default terms by their
 * first signing action, never to later workspace wording.
 *
 * Hermetic: scratch SQLite schema, in-process routes, local storage.
 *
 * Run: bun test e2e/consent.test.ts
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
import { consentAck } from "./consent-ack";

const DIR = mkdtempSync(join(tmpdir(), "consent-e2e-"));
process.env.DATABASE_URL = `file:${join(DIR, "scratch.db").replace(/\\/g, "/")}`;
process.env.STORAGE_DIR = join(DIR, "storage").replace(/\\/g, "/");
for (const k of ["S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_ENDPOINT", "SMTP_URL", "EVIDENCE_PORTAL_URL"]) delete process.env[k];
process.env.REKOR_WITNESS = "off";
process.env.SEAL_TIMESTAMPS = "off";
new Database(join(DIR, "scratch.db"), { create: true }).close();
execFileSync("node", ["node_modules/prisma/build/index.js", "db", "push", "--skip-generate"], { env: process.env, stdio: "pipe" });

const db = new PrismaClient();
const signRoute = await import("../src/app/api/sign/[token]/route");
const { frozenWorkspaceConsent } = await import("../src/lib/consent-freeze");
const { readConsentSnapshot, resolveConsentTerms } = await import("../src/lib/consent");
const { DEFAULT_CONSENT_TEXT } = await import("../src/lib/esign");

afterAll(async () => {
  await db.$disconnect();
  await (await import("../src/lib/db")).db.$disconnect();
});

const stamp = Date.now();
const tenant = await db.tenant.create({ data: { name: "Consent SAS", slug: `consent-${stamp}`, planCode: "BUSINESS", status: "ACTIVE" } });
const sender = await db.user.create({
  data: { email: `sender.${stamp}@consent.example`, passwordHash: "fixture-not-a-credential", firstName: "Sam", lastName: "Sender", role: "WORKSPACE_ADMIN", status: "ACTIVE" },
});
let seq = 0;

async function envelope(consentSnapshot: string | null, signers = 1) {
  const tokens = Array.from({ length: signers }, () => randomBytes(24).toString("base64url"));
  const e = await db.envelope.create({ data: {
    publicCode: `DOC-CS${String(++seq).padStart(4, "0")}${stamp % 1000}`, title: "Accord", titleLower: "accord",
    tenantId: tenant.id, createdById: sender.id, status: "SENT", pages: 1,
    contractText: "# Accord\n\nTermes.", consentSnapshot,
    recipients: { create: tokens.map((accessToken, i) => ({ name: `Signer ${i + 1}`, email: `s${i}.${seq}.${stamp}@consent.example`, role: "SIGNER", order: i + 1, accessToken })) },
  } });
  return { id: e.id, tokens };
}

async function sign(token: string, body: Record<string, unknown>) {
  const res = await signRoute.POST(new NextRequest(`https://app.docurama.test/api/sign/${token}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: "sign", name: "Signer One", ...body }),
  }), { params: Promise.resolve({ token }) });
  return { status: res.status, body: await res.json() as { error?: string } };
}

describe("signer consent", () => {
  test("default terms make no compliance claim", () => {
    expect(DEFAULT_CONSENT_TEXT).not.toMatch(/21 CFR|Part 11|in compliance/i);
  });

  test("send freezes the workspace wording; later edits do not change it", async () => {
    await db.esignPreferences.create({ data: { tenantId: tenant.id, consentText: "Je consens à signer électroniquement ce document.", consentVersion: "fr-2" } });
    const frozen = await db.$transaction((tx) => frozenWorkspaceConsent(tx, tenant.id));
    await db.esignPreferences.update({ where: { tenantId: tenant.id }, data: { consentText: "Changed later", consentVersion: "fr-3" } });
    const terms = readConsentSnapshot(frozen);
    expect(terms.version).toBe("fr-2");
    expect(terms.text).toBe("Je consens à signer électroniquement ce document.");
  });

  test("signing without explicit consent is refused", async () => {
    const e = await envelope(JSON.stringify(resolveConsentTerms(null)));
    const res = await sign(e.tokens[0], {});
    expect(res.status).toBe(400);
    expect((await db.recipient.findUniqueOrThrow({ where: { accessToken: e.tokens[0] } })).status).toBe("PENDING");
  });

  test("an acknowledgement of other terms is refused", async () => {
    const e = await envelope(JSON.stringify(resolveConsentTerms({ consentText: "Frozen terms text for this envelope.", consentVersion: "v7" })));
    const stale = resolveConsentTerms(null);
    const res = await sign(e.tokens[0], { consent: true, consentVersion: stale.version, consentDigest: stale.digest });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/Consent terms changed/);
  });

  test("the SIGNED event records the version and full digest of the frozen terms", async () => {
    const frozen = resolveConsentTerms({ consentText: "Frozen terms text for this envelope.", consentVersion: "v7" });
    const e = await envelope(JSON.stringify(frozen));
    const res = await sign(e.tokens[0], await consentAck(db, e.tokens[0]));
    expect(res.status).toBe(200);
    const signed = await db.envelopeEvent.findFirstOrThrow({ where: { envelopeId: e.id, action: "SIGNED" } });
    expect(signed.detail).toContain(`terms v7 (SHA-256 ${frozen.digest})`);
  });

  test("a legacy envelope is frozen to the default terms by its first signature", async () => {
    const e = await envelope(null, 2);
    const res = await sign(e.tokens[0], await consentAck(db, e.tokens[0]));
    expect(res.status).toBe(200);
    const stored = (await db.envelope.findUniqueOrThrow({ where: { id: e.id } })).consentSnapshot;
    expect(stored).not.toBeNull();
    expect(readConsentSnapshot(stored).digest).toBe(resolveConsentTerms(null).digest);
    // The second signer acknowledges the same, now stored, terms.
    expect((await sign(e.tokens[1], { ...(await consentAck(db, e.tokens[1])), name: "Signer Two" })).status).toBe(200);
  });

  test("a tampered snapshot blocks signing instead of recording unknown terms", async () => {
    const frozen = resolveConsentTerms(null);
    const e = await envelope(JSON.stringify({ ...frozen, text: `${frozen.text} (edited)` }));
    const res = await sign(e.tokens[0], { consent: true, consentVersion: frozen.version, consentDigest: frozen.digest });
    expect(res.status).toBe(409);
  });
});
