import { afterEach, expect, test } from "bun:test";
import { readTotpSecret, storeTotpSecret } from "../src/lib/totp-secret";

const saved = process.env.DOCURAMA_KEY_ENCRYPTION_KEY;
afterEach(() => { if (saved === undefined) delete process.env.DOCURAMA_KEY_ENCRYPTION_KEY; else process.env.DOCURAMA_KEY_ENCRYPTION_KEY = saved; });

test("TOTP secrets are stored encrypted when the operator key is set", () => {
  process.env.DOCURAMA_KEY_ENCRYPTION_KEY = "11".repeat(32);
  const stored = storeTotpSecret("JBSWY3DPEHPK3PXP");
  expect(stored.startsWith("gcm1:")).toBe(true);
  expect(stored).not.toContain("JBSWY3DPEHPK3PXP");
  expect(readTotpSecret(stored)).toBe("JBSWY3DPEHPK3PXP");
  process.env.DOCURAMA_KEY_ENCRYPTION_KEY = "22".repeat(32);
  expect(() => readTotpSecret(stored)).toThrow();
});

test("secrets stored before encryption still read", () => {
  expect(readTotpSecret("JBSWY3DPEHPK3PXP")).toBe("JBSWY3DPEHPK3PXP");
  expect(readTotpSecret(null)).toBeNull();
});
