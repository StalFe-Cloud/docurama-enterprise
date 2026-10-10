/** Signer verification policy shared by the sign page, the sign API and
 * envelope creation. A bearer invitation proves possession of the private
 * link — factor one. A per-signer method (or the workspace default) can demand
 * a second factor: a one-time code by email and/or SMS, or an authenticated
 * account whose email matches the recipient. Workspaces with requireReauth or
 * Part 11 mode raise the floor so link-only signing is never enough there. */

export const SIGNER_AUTH_METHODS = ["EMAIL", "EMAIL_OTP", "SMS_OTP", "EMAIL_AND_SMS_OTP"] as const;
export type SignerAuthMethod = (typeof SIGNER_AUTH_METHODS)[number];

/** What the evidence records as having actually happened at signing. */
export type RealizedAuthMethod = "EMAIL_LINK" | "EMAIL_OTP" | "SMS_OTP" | "EMAIL_AND_SMS_OTP" | "ACCOUNT_SESSION";

export const REALIZED_AUTH_LABELS: Record<RealizedAuthMethod, string> = {
  EMAIL_LINK: "signing link", EMAIL_OTP: "signing link + email code", SMS_OTP: "signing link + SMS code",
  EMAIL_AND_SMS_OTP: "signing link + email and SMS codes", ACCOUNT_SESSION: "signing link + authenticated account",
};

export type SignerPolicyPrefs = { requireReauth: boolean; part11Mode: boolean } | null | undefined;

/** Unknown or legacy values (e.g. the historical "SMS" / "PASSKEY" labels
 * nothing ever enforced) fall back to link-only, today's behavior. */
export function normalizeSignerAuthMethod(value: unknown): SignerAuthMethod {
  const raw = String(value ?? "").trim().toUpperCase();
  return (SIGNER_AUTH_METHODS as readonly string[]).includes(raw) ? raw as SignerAuthMethod : "EMAIL";
}

/** Strict parse for API input: undefined when absent, null when invalid. */
export function parseSignerAuthMethod(value: unknown): SignerAuthMethod | undefined | null {
  if (value === undefined || value === null || value === "") return undefined;
  const raw = String(value).trim().toUpperCase();
  return (SIGNER_AUTH_METHODS as readonly string[]).includes(raw) ? raw as SignerAuthMethod : null;
}

/** Channels a method delivers its code over. */
export function methodChannels(method: unknown): Array<"EMAIL" | "SMS"> {
  switch (normalizeSignerAuthMethod(method)) {
    case "EMAIL_OTP": return ["EMAIL"];
    case "SMS_OTP": return ["SMS"];
    case "EMAIL_AND_SMS_OTP": return ["EMAIL", "SMS"];
    default: return [];
  }
}

export function methodNeedsSms(method: unknown): boolean {
  return methodChannels(method).includes("SMS");
}

/** Effective method for a recipient: their own setting raised to the
 * workspace floor — requireReauth / Part 11 demand a second factor. */
export function effectiveSignerAuthMethod(recipientMethod: unknown, prefs: SignerPolicyPrefs): SignerAuthMethod {
  const method = normalizeSignerAuthMethod(recipientMethod);
  const enforced = Boolean(prefs?.requireReauth || prefs?.part11Mode);
  return enforced && method === "EMAIL" ? "EMAIL_OTP" : method;
}
