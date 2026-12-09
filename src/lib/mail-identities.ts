import type { SmtpMode } from "@/lib/mail";

/** Purpose-specific sending identities. Each category can ride its own mailbox
 * (e.g. invites@/reminders@/receipts@/security@ on a dedicated relay) so every
 * flow keeps a consistent, reputation-isolated sender instead of one generic
 * mailbox. Categories are derived from the outbox row's template — no schema. */
export type MailCategory = "invites" | "notifications" | "receipts" | "reminders" | "security";

/** Outbox templates (src/lib/notify.ts OUTBOX_TEMPLATE and the auth/billing
 * writers) mapped to the mailbox that carries them. Unlisted → notifications. */
const TEMPLATE_CATEGORY: Record<string, MailCategory> = {
  SIGN_INVITE: "invites",
  TEAM_INVITE: "invites",
  REMINDER: "reminders",
  DOCUMENT_COPY: "receipts",
  COMPLETED_NOTICE: "receipts",
  SIGNUP_VERIFICATION: "security",
  PASSWORD_RESET: "security",
  SIGNER_CODE: "security",
};

export function categoryForTemplate(template: string | null | undefined): MailCategory {
  return TEMPLATE_CATEGORY[(template ?? "").trim().toUpperCase()] ?? "notifications";
}

const CATEGORY_ENV_SUFFIX: Record<MailCategory, string> = {
  invites: "INVITES",
  notifications: "NOTIFICATIONS",
  receipts: "RECEIPTS",
  reminders: "REMINDERS",
  security: "SECURITY",
};

/** Per-category SMTP transport override. A category identity activates only
 * when its own SMTP_URL_<CATEGORY> exists; dispatch falls back to the generic
 * transport otherwise, so provisioning mailboxes never breaks delivery. */
export function categorySmtpMode(category: MailCategory): Extract<SmtpMode, { configured: true }> | null {
  const raw = process.env[`SMTP_URL_${CATEGORY_ENV_SUFFIX[category]}`]?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (!["smtp:", "smtps:"].includes(url.protocol)) throw new Error("protocol");
    return { configured: true, url, tls: url.searchParams.get("tls") !== "off" };
  } catch {
    console.warn(`[mail] Invalid SMTP_URL_${CATEGORY_ENV_SUFFIX[category]}; using the generic transport`);
    return null;
  }
}

/** True when at least one per-category transport is configured — relevant when
 * the generic SMTP_URL is unset but dedicated mailboxes are provisioned. */
export function hasCategorySmtp(): boolean {
  return (Object.keys(CATEGORY_ENV_SUFFIX) as MailCategory[]).some((c) => categorySmtpMode(c) !== null);
}

export type MailSender = { address: string; domain: string; name: string; header: string };

/** One mailbox, optionally named ("Name <a@b>"); rejects header injection. */
export function parseMailSender(raw: string): MailSender | null {
  if (!raw.trim() || raw.length > 500 || /[\u0000-\u001f\u007f]/.test(raw)) return null;
  const value = raw.trim();
  const named = /^([^<>]+)\s*<([^<>]+)>$/.exec(value);
  const address = (named ? named[2] : value).trim();
  const at = address.lastIndexOf("@");
  const local = address.slice(0, at), domain = address.slice(at + 1).toLowerCase();
  if (address.length > 254 || at < 1 || local.length > 64 ||
      !/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local) ||
      !/^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(domain)) {
    return null;
  }
  const rawName = named ? named[1].trim() : "";
  const name = rawName.startsWith('"') && rawName.endsWith('"') ? rawName.slice(1, -1).replace(/\\(["\\])/g, "$1") : rawName;
  const normalized = `${local}@${domain}`;
  return { address: normalized, domain, name,
    header: name ? `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}" <${normalized}>` : normalized };
}

/** The From for a category that rides its own transport. Keep it on the same
 * mailbox as that transport's login so SPF/DKIM/DMARC stay aligned. Blank means
 * unset (compose forwards optional variables as blank); a nonblank invalid
 * identity throws rather than silently leaving under another sender. */
export function categoryFrom(category: MailCategory): string | null {
  const name = `SMTP_FROM_${CATEGORY_ENV_SUFFIX[category]}`;
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  const sender = parseMailSender(raw);
  if (!sender) throw new Error(`${name} must contain exactly one valid mailbox`);
  return sender.header;
}

/** The From for the generic platform transport. SMTP_FROM, when set, must be
 * one valid mailbox (self-hosted and Private Cloud relays require their own
 * sender for SPF/DKIM/DMARC alignment); a nonblank invalid value throws rather
 * than silently leaving as another sender. When the transport comes from the
 * admin's platform SMTP settings, that configured sender is used. Null keeps
 * the outbox row's own From (the Docurama cloud default). */
export function platformFrom(settingsFrom: string | null | undefined): string | null {
  const raw = process.env.SMTP_FROM?.trim();
  if (raw) {
    const sender = parseMailSender(raw);
    if (!sender) throw new Error("SMTP_FROM must contain exactly one valid mailbox");
    return sender.header;
  }
  if (settingsFrom?.trim()) {
    const sender = parseMailSender(settingsFrom);
    if (!sender) throw new Error("The platform SMTP sender must contain exactly one valid mailbox");
    return sender.header;
  }
  return null;
}
