import { afterEach, expect, test } from "bun:test";
import { platformFrom } from "../src/lib/mail-identities";

const saved = process.env.SMTP_FROM;
afterEach(() => { if (saved === undefined) delete process.env.SMTP_FROM; else process.env.SMTP_FROM = saved; });

test("SMTP_FROM is honoured and normalized for the generic transport", () => {
  process.env.SMTP_FROM = "Acme Signing <Signing@Mail.Acme.example>";
  expect(platformFrom(null)).toBe('"Acme Signing" <Signing@mail.acme.example>');
});

test("a blank SMTP_FROM means unset; platform settings sender applies, else the row's own", () => {
  process.env.SMTP_FROM = "   ";
  expect(platformFrom("Ops <ops@relay.example>")).toBe('"Ops" <ops@relay.example>');
  expect(platformFrom(null)).toBeNull();
});

test("an invalid configured sender fails loudly instead of falling back", () => {
  process.env.SMTP_FROM = "a@b.example, c@d.example";
  expect(() => platformFrom(null)).toThrow(/SMTP_FROM/);
  process.env.SMTP_FROM = "x@y.example\r\nBcc: z@evil.example";
  expect(() => platformFrom(null)).toThrow();
});
