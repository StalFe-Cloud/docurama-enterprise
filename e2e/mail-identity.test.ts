import { afterEach, describe, expect, mock, test } from "bun:test";

// Capture every transport call without a network. sendViaSmtp builds one
// transport per message by design ("a dedicated transport lets a deadline
// close only this message's connection").
const sent: { opts: { host?: string; auth?: { user?: string } }; msg: Record<string, unknown> }[] = [];
mock.module("nodemailer", () => ({
  createTransport: (opts: { host?: string; auth?: { user?: string } }) => ({
    sendMail: async (msg: Record<string, unknown>) => { sent.push({ opts, msg }); return { messageId: msg.messageId }; },
    close: () => undefined,
    verify: async () => true,
  }),
}));

// In-memory outbox for processOutbox routing: claims and acknowledgements succeed.
type Row = { id: string; toEmail: string; fromEmail: string; subject: string; template: string; bodyText: string;
  bodyHtml: string | null; replyTo: string | null; tenantId: string | null; attempts: number };
let rows: Row[] = [];
const acked: Record<string, string> = {};
mock.module("../src/lib/db", () => ({
  db: {
    platformSetting: { findUnique: async () => null },
    notificationSettings: { findMany: async () => [], findUnique: async () => null },
    mailOutbox: {
      findMany: async () => rows,
      updateMany: async ({ where, data }: { where: { id?: string; claimToken?: string }; data: { status?: string } }) => {
        if (where.id && where.claimToken && data.status) acked[where.id] = data.status;
        return { count: where.id ? 1 : 0 };
      },
    },
  },
}));

const mail = await import("../src/lib/mail");
const identities = await import("../src/lib/mail-identities");

const smtpMode = { configured: true, url: new URL("smtp://user:pass@relay.example.test:587"), tls: true } as const;
const message = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: "cmailrow00000abcd8z", toEmail: "recipient@example.test",
  fromEmail: "Docurama Sign <invites@mail.example.test>",
  subject: "Signature requested", bodyText: "hello body",
  bodyHtml: "<p>hello body</p></main></body></html>", ...overrides,
} as never);
const row = (id: string, template: string): Row => ({
  id, toEmail: "recipient@example.test", fromEmail: "Docurama Sign <notifications@docurama.eu>", subject: "s",
  template, bodyText: "body", bodyHtml: null, replyTo: null, tenantId: null, attempts: 0,
});

afterEach(() => {
  sent.length = 0;
  rows = [];
  for (const key of Object.keys(process.env)) {
    if (key === "SMTP_URL" || key.startsWith("SMTP_URL_") || key.startsWith("SMTP_FROM_")) delete process.env[key];
  }
});

describe("per-email unique reference and honest message id", () => {
  test("Message-ID rides the real sending domain, retries dedupe on the same id", async () => {
    await mail.sendViaSmtp(smtpMode, message());
    expect(sent[0].msg.messageId).toBe("<cmailrow00000abcd8z@mail.example.test>");
    expect((sent[0].msg.headers as Record<string, string>)["X-Entity-Ref-ID"]).toBe("cmailrow00000abcd8z");
  });

  test("an unparseable From keeps a stable fallback domain", async () => {
    await mail.sendViaSmtp(smtpMode, message({ fromEmail: "not a mailbox" }));
    expect(sent[0].msg.messageId).toBe("<cmailrow00000abcd8z@outbox.docurama>");
  });

  test("every body carries a visible short Email ID", async () => {
    await mail.sendViaSmtp(smtpMode, message());
    const ref = "cmailrow00000abcd8z".slice(-8).toUpperCase();
    expect(String(sent[0].msg.text)).toContain("hello body");
    expect(String(sent[0].msg.text)).toContain(`Email ID: ${ref}`);
    expect(String(sent[0].msg.html)).toContain(`Email ID: ${ref}`);
    expect(String(sent[0].msg.html).endsWith("</body></html>")).toBe(true);
  });

  test("text-only messages gain the reference without an html part", async () => {
    await mail.sendViaSmtp(smtpMode, message({ bodyHtml: null }));
    expect(sent[0].msg.html).toBeUndefined();
    expect(String(sent[0].msg.text)).toContain("Email ID: " + "cmailrow00000abcd8z".slice(-8).toUpperCase());
  });
});

describe("purpose mailboxes (invites / notifications / receipts / reminders / security)", () => {
  test("every outbox template maps to a category; unknown templates stay generic", () => {
    expect(identities.categoryForTemplate("SIGN_INVITE")).toBe("invites");
    expect(identities.categoryForTemplate("TEAM_INVITE")).toBe("invites");
    expect(identities.categoryForTemplate("REMINDER")).toBe("reminders");
    expect(identities.categoryForTemplate("DOCUMENT_COPY")).toBe("receipts");
    expect(identities.categoryForTemplate("COMPLETED_NOTICE")).toBe("receipts");
    expect(identities.categoryForTemplate("SIGNUP_VERIFICATION")).toBe("security");
    expect(identities.categoryForTemplate("PASSWORD_RESET")).toBe("security");
    expect(identities.categoryForTemplate("SIGNER_CODE")).toBe("security");
    for (const t of ["COPY_NOTICE", "SIGNED_NOTICE", "VIEWED_NOTICE", "DECLINED_NOTICE", "SENT_NOTICE", "BILLING", "ENTERPRISE_LEAD", "TEST", "WHATEVER"]) {
      expect(identities.categoryForTemplate(t)).toBe("notifications");
    }
    expect(identities.categoryForTemplate(null)).toBe("notifications");
  });

  test("a category transport activates only when its SMTP_URL_<CATEGORY> exists", () => {
    expect(identities.categorySmtpMode("security")).toBeNull();
    process.env.SMTP_URL_SECURITY = "smtp://security%40mail.example.test:pw@relay.example.test:587";
    const mode = identities.categorySmtpMode("security");
    expect(mode?.url.username).toBe("security%40mail.example.test");
    expect(mode?.tls).toBe(true);
    process.env.SMTP_URL_SECURITY = "smtp://security%40mail.example.test:pw@relay.example.test:587?tls=off";
    expect(identities.categorySmtpMode("security")?.tls).toBe(false);
    process.env.SMTP_URL_SECURITY = "not-a-url";
    expect(identities.categorySmtpMode("security")).toBeNull();
    delete process.env.SMTP_URL_SECURITY;
    expect(identities.hasCategorySmtp()).toBe(false);
    process.env.SMTP_URL_INVITES = "smtp://u:p@relay.example.test:587";
    expect(identities.hasCategorySmtp()).toBe(true);
  });

  test("category From is blank-tolerant and never silently replaces an invalid identity", () => {
    expect(identities.categoryFrom("security")).toBeNull();
    process.env.SMTP_FROM_SECURITY = "  ";
    expect(identities.categoryFrom("security")).toBeNull();
    process.env.SMTP_FROM_SECURITY = "Docurama Security <security@mail.example.test>";
    expect(identities.categoryFrom("security")).toBe(`"Docurama Security" <security@mail.example.test>`);
    process.env.SMTP_FROM_SECURITY = "a@b.test, c@d.test";
    expect(() => identities.categoryFrom("security")).toThrow();
    process.env.SMTP_FROM_SECURITY = "Evil\r\nBcc: x@y.test <security@mail.example.test>";
    expect(() => identities.categoryFrom("security")).toThrow();
  });

  test("processOutbox routes a category to its own mailbox and From; the rest use the generic relay", async () => {
    process.env.SMTP_URL = "smtp://notifications%40docurama.eu:pw@generic.example.test:587";
    process.env.SMTP_URL_INVITES = "smtp://invites%40mail.example.test:pw@invites.example.test:587";
    process.env.SMTP_FROM_INVITES = "Docurama Invites <invites@mail.example.test>";
    // A category From without its own transport must not be used (alignment).
    process.env.SMTP_FROM_REMINDERS = "Docurama Reminders <reminders@mail.example.test>";
    rows = [row("cinvite0000000001", "SIGN_INVITE"), row("creminder00000002", "REMINDER")];
    const result = await mail.processOutbox();
    expect(result.sent).toBe(2);
    const invite = sent.find((s) => s.msg.to === "recipient@example.test" && String(s.msg.messageId).startsWith("<cinvite"))!;
    expect(invite.opts.host).toBe("invites.example.test");
    expect(invite.msg.from).toBe(`"Docurama Invites" <invites@mail.example.test>`);
    expect(invite.msg.messageId).toBe("<cinvite0000000001@mail.example.test>");
    const reminder = sent.find((s) => String(s.msg.messageId).startsWith("<creminder"))!;
    expect(reminder.opts.host).toBe("generic.example.test");
    expect(reminder.msg.from).toBe("Docurama Sign <notifications@docurama.eu>");
    expect(reminder.msg.messageId).toBe("<creminder00000002@docurama.eu>");
  });

  test("without a generic relay, only rows whose category has a transport are claimed", async () => {
    process.env.SMTP_URL_SECURITY = "smtp://security%40mail.example.test:pw@security.example.test:587";
    rows = [row("csecurity00000001", "PASSWORD_RESET"), row("cnotice0000000002", "SIGNED_NOTICE")];
    const result = await mail.processOutbox();
    expect(result.mode).toBe("smtp");
    expect(result.processed).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].opts.host).toBe("security.example.test");
  });
});
