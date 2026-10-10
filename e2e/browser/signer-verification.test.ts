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
      // Interactivity gate: the reload is server-rendered first, and a click on
      // the checkbox before React attaches is lost. Retry until it reports checked.
      const consent = page.locator("#consent");
      for (let i = 0; i < 40 && (await consent.getAttribute("data-state")) !== "checked"; i++) {
        await consent.click();
        await page.waitForTimeout(250);
      }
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
