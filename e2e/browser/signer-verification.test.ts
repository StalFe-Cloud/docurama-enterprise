/// <reference types="bun-types" />

/**
 * Signer verification — browser suite (Playwright).
 *
 * An envelope sent with EMAIL_OTP verification gates the signing form behind a
 * one-time code. The link and the code are read from the queued mail rows
 * (the recipient's only delivery channels), never from the UI. A wrong code is
 * rejected; the right one unlocks signing and the audit names the code. An
 * account holder whose email matches verifies with one click, without
 * ever being asked to sign up.
 *
 * Run: bun test e2e/browser/signer-verification.test.ts   (needs a server + fresh seed;
 * DATABASE_URL must be the server's database, as run.sh and the CI jobs export it)
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Browser, Page } from "playwright";
import { PrismaClient } from "@prisma/client";
import { clickByName, closeBrowser, goto, launchBrowser, seeText, signIn, withPage } from "./harness";

const SKIP = process.env.E2E_SKIP_BROWSER === "1";

/** Send a template envelope as the signed-in workspace user. */
async function sendWithVerification(page: Page, title: string, recipient: { name: string; email: string }) {
  await page.evaluate(async ({ envelopeTitle, signer }) => {
    const templates = await (await fetch("/api/workspace/templates")).json();
    const template = templates.rows.find((row: { name: string }) => row.name === "E2E Clause Library");
    if (!template) throw new Error("Missing template fixture");
    const sent = await fetch("/api/workspace/envelopes", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "send", data: {
        title: envelopeTitle, templateId: template.id,
        recipients: [{ ...signer, role: "SIGNER", verification: "EMAIL_OTP" }],
      } }),
    });
    if (!sent.ok) throw new Error(`Send failed: ${sent.status} ${await sent.text()}`);
  }, { envelopeTitle: title, signer: recipient });
}

/** Newest queued mail of a template for an address (cloud outbox rows carry no envelope id). */
async function newestMail(toEmail: string, template: string) {
  const db = new PrismaClient();
  try {
    return await db.mailOutbox.findFirst({ where: { toEmail, template }, orderBy: { createdAt: "desc" } });
  } finally {
    await db.$disconnect();
  }
}

const pathOf = (link: string) => { const u = new URL(link); return `${u.pathname}${u.search}`; };

/** A one-page PDF, small enough to build inline. */
function tinyPdf(): string {
  const text = "BT /F1 14 Tf 72 760 Td (Declaration) Tj ET";
  const objs = ["", "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [5 0 R] /Count 1 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>"];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let i = 1; i < objs.length; i++) { offsets[i] = out.length; out += `${i} 0 obj\n${objs[i]}\nendobj\n`; }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n` + offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  return `${out}trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

/** Tick the consent box, retrying until React has attached (the page is server-rendered first). */
async function tickConsent(page: Page) {
  const consent = page.locator("#consent");
  for (let i = 0; i < 40 && (await consent.getAttribute("data-state")) !== "checked"; i++) {
    await consent.click();
    await page.waitForTimeout(250);
  }
}

describe("signer verification (one-time code)", () => {
  let browser: Browser | null = null;

  beforeAll(async () => {
    if (SKIP) return;
    browser = await launchBrowser();
  }, 90_000);

  afterAll(async () => {
    await closeBrowser(browser);
    browser = null;
  }, 30_000);

  const flow = (name: string, fn: (b: Browser) => Promise<void>, timeout = 180_000) =>
    test(name, async () => {
      if (SKIP) return;
      if (!browser) throw new Error("No Chromium browser — see beforeAll");
      await fn(browser);
    }, timeout);

  flow("an email-code envelope rejects a wrong code, then verifies, signs and names the code", async (b) => {
    const title = `E2E OTP verification ${crypto.randomUUID()}`;
    const email = `otp.${crypto.randomUUID().slice(0, 8)}@example.test`;
    await withPage(b, async (page) => {
      await signIn(page);
      await sendWithVerification(page, title, { name: "Otp Signer", email });
    });
    const invite = await newestMail(email, "SIGN_INVITE");
    if (!invite?.linkUrl) throw new Error("Invitation mail row missing its link");

    await withPage(b, async (page) => {
      await goto(page, pathOf(invite.linkUrl!));
      // Gate: identity verification before any signing surface.
      await seeText(page, "Verify it");
      await seeText(page, `${email[0]}•••@example.test`);
      expect(await page.getByTestId("consent").count()).toBe(0);

      await page.getByTestId("otp-send").click();
      await seeText(page, "Code sent to");
      const codeMail = await newestMail(email, "SIGNER_CODE");
      expect(codeMail?.bodyText).not.toContain("/sign/"); // the code mail never carries the link
      const code = /is: (\d{6})/.exec(codeMail?.bodyText ?? "")?.[1];
      if (!code) throw new Error("SIGNER_CODE mail not queued or carries no code");

      await page.getByTestId("otp-input").locator("input").fill(code === "000000" ? "111111" : "000000");
      await page.getByTestId("otp-verify").click();
      await seeText(page, /not correct/i, 10_000);

      await page.getByTestId("otp-input").locator("input").fill(code);
      await page.getByTestId("otp-verify").click();
      // Name comes prefilled from the invitation; pick a signature style.
      await seeText(page, /Adopt your signature/, 30_000);
      await page.getByTestId("font-great-vibes").click();
      await tickConsent(page);
      await clickByName(page, /Sign document/);
      await seeText(page, "Document signed", 30_000);
    });

    const db = new PrismaClient();
    try {
      const envelope = await db.envelope.findFirst({ where: { title }, select: { id: true } });
      const signed = await db.envelopeEvent.findFirst({ where: { envelopeId: envelope!.id, action: "SIGNED" } });
      expect(signed?.detail).toContain("via signing link + email code");
    } finally {
      await db.$disconnect();
    }
  });

  flow("a date box shows the signing day, and a lapsed verification is renewed in place", async (b) => {
    const title = `E2E OTP lapse ${crypto.randomUUID()}`;
    const email = `lapse.${crypto.randomUUID().slice(0, 8)}@example.test`;
    const today = new Date().toISOString().slice(0, 10);
    await withPage(b, async (page) => {
      await signIn(page);
      await page.evaluate(async ({ pdf, envelopeTitle, signer }) => {
        const form = new FormData();
        form.append("file", new File([pdf], "lapse.pdf", { type: "application/pdf" }));
        const uploaded = await fetch("/api/workspace/documents", { method: "POST", body: form });
        if (!uploaded.ok) throw new Error(`Upload failed: ${uploaded.status} ${await uploaded.text()}`);
        const doc = (await uploaded.json()) as { id: string };
        const field = (o: object) => ({ pageNumber: 1, y: 80, width: 20, height: 5, recipientIndex: 0, recipientEmail: signer.email, recipientName: signer.name, ...o });
        const sent = await fetch("/api/workspace/envelopes", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ op: "send", data: {
            title: envelopeTitle, documentId: doc.id,
            recipients: [{ ...signer, role: "SIGNER", verification: "EMAIL_OTP" }],
            fields: [field({ id: "sig", type: "signature", x: 10, label: "Signature" }), field({ id: "day", type: "date", x: 50, width: 18, label: "Date" })],
          } }),
        });
        if (!sent.ok) throw new Error(`Send failed: ${sent.status} ${await sent.text()}`);
      }, { pdf: tinyPdf(), envelopeTitle: title, signer: { name: "Lapse Signer", email } });
    });
    const invite = await newestMail(email, "SIGN_INVITE");
    if (!invite?.linkUrl) throw new Error("Invitation mail row missing its link");
    const codeFor = async () => {
      const code = /is: (\d{6})/.exec((await newestMail(email, "SIGNER_CODE"))?.bodyText ?? "")?.[1];
      if (!code) throw new Error("SIGNER_CODE mail not queued or carries no code");
      return code;
    };

    await withPage(b, async (page) => {
      await goto(page, pathOf(invite.linkUrl!));
      await seeText(page, "Verify it");
      await page.getByTestId("otp-send").click();
      await seeText(page, "Code sent to");
      await page.getByTestId("otp-input").locator("input").fill(await codeFor());
      await page.getByTestId("otp-verify").click();
      await seeText(page, /Adopt your signature/, 30_000);

      // The date box says what it is (its label scales with the box, down to
      // the icon on small screens), and the form names the day it will carry.
      const dateBox = page.getByTestId("doc-preview").locator('[title="Filled in automatically with the date you sign"]');
      await dateBox.waitFor({ timeout: 30_000 });
      expect(await dateBox.evaluate((el) => [...el.querySelectorAll("span")].some((s) => s.scrollWidth > s.clientWidth))).toBe(false);
      await seeText(page, `Filled in automatically with the date you sign: ${today}`);

      // The 15-minute signing session runs out while the signer reads.
      const db = new PrismaClient();
      try {
        const recipient = await db.recipient.findFirst({ where: { email }, select: { id: true } });
        const longAgo = new Date(Date.now() - 20 * 60_000);
        await db.signerChallenge.updateMany({ where: { recipientId: recipient!.id }, data: { verifiedUntil: longAgo, lastSentAt: longAgo } });
      } finally {
        await db.$disconnect();
      }

      await page.getByTestId("font-great-vibes").click();
      await tickConsent(page);
      await clickByName(page, /Sign document/);
      // Not a dead end: the code step appears inside the form, which is kept.
      await page.getByTestId("reverify").waitFor({ timeout: 15_000 });
      await seeText(page, "Verify it's you again");
      expect(await page.locator("#consent").getAttribute("data-state")).toBe("checked");
      await page.getByTestId("otp-send").click();
      await seeText(page, "Code sent to");
      await page.getByTestId("otp-input").locator("input").fill(await codeFor());
      await clickByName(page, /Verify and sign/);
      await seeText(page, "Document signed", 30_000);
    });

    const db = new PrismaClient();
    try {
      const envelope = await db.envelope.findFirst({ where: { title }, select: { fields: true, status: true } });
      expect(envelope?.status).toBe("COMPLETED");
      const day = (JSON.parse(envelope?.fields ?? "[]") as Array<{ id: string; value?: string }>).find((f) => f.id === "day");
      expect(day?.value).toBe(today);
    } finally {
      await db.$disconnect();
    }
  });

  flow("an account holder verifies with one click on a code-gated envelope", async (b) => {
    const title = `E2E account verification ${crypto.randomUUID()}`;
    await withPage(b, async (page) => {
      await signIn(page);
      // The signed-in workspace account is also the signer: having an account
      // must never block; one click replaces the code round-trip.
      const me = await page.evaluate(async () => (await (await fetch("/api/auth/me")).json()) as { user?: { email?: string }; email?: string });
      const email = me.user?.email ?? me.email;
      if (!email) throw new Error("Could not read the signed-in account email");
      await sendWithVerification(page, title, { name: "Ella Tester", email });
      const invite = await newestMail(email, "SIGN_INVITE");
      if (!invite?.linkUrl) throw new Error("Invitation mail row missing its link");
      await goto(page, pathOf(invite.linkUrl));
      await seeText(page, "Verify it");
      await page.getByTestId("account-verify").click();
      await seeText(page, /Adopt your signature/, 30_000);
    });
  });
});
