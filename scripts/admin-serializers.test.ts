import { expect, test } from "bun:test";
import { publicAdminApiKey, publicAdminSettings, publicAdminUser, publicAdminWebhook } from "../src/lib/admin-serializers";

test("platform settings never expose the SMTP password", () => {
  const out = publicAdminSettings({ id: "singleton", smtpHost: "smtp.example.test", smtpPassword: "s3cret", updatedAt: new Date(0) })!;
  expect(out.smtpPassword).toBeUndefined();
  expect(out.smtpPasswordSet).toBe(true);
  expect(JSON.stringify(out)).not.toContain("s3cret");
  expect(publicAdminSettings({ id: "singleton", smtpPassword: "" })!.smtpPasswordSet).toBe(false);
});

test("users, API keys and webhooks are allowlisted", () => {
  const user = publicAdminUser({ id: "u", email: "a@example.test", passwordHash: "scrypt$x", totpSecret: "JBSW", totpRecoveryCodes: "[]", totpPendingSecret: "P" });
  expect(Object.keys(user).sort()).toEqual(["email", "id"]);
  expect(publicAdminApiKey({ id: "k", prefix: "dk_", secretHash: "h" }).secretHash).toBeUndefined();
  const hook = publicAdminWebhook({ id: "w", url: "https://hook.example.test", secret: "whsec_raw", secretMasked: "whsec_••" });
  expect(hook.secret).toBeUndefined();
  expect(hook.secretMasked).toBe("whsec_••");
});
