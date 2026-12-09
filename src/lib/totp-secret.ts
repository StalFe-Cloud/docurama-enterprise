import { openSecret, sealSecret } from "@/lib/key-vault";

/** TOTP secrets must stay usable by the server, so they are encrypted, not
 * hashed: AES-256-GCM under DOCURAMA_KEY_ENCRYPTION_KEY (src/lib/key-vault.ts).
 * Without that key they are stored as `plain:` (the go-live checklist requires
 * it). Secrets stored before this change are raw base32 and still read. */
export function storeTotpSecret(secret: string): string {
  return sealSecret(secret);
}

export function readTotpSecret(stored: string | null | undefined): string | null {
  if (!stored) return null;
  return /^(gcm1|plain):/.test(stored) ? openSecret(stored) : stored;
}
