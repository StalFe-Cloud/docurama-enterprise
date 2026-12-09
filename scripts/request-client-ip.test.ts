import { afterEach, expect, test } from "bun:test";
import { requestClientIp } from "../src/lib/request-metadata";

const saved = { trust: process.env.DOCURAMA_TRUST_PROXY_HEADERS, hops: process.env.DOCURAMA_TRUSTED_PROXY_HOPS };
afterEach(() => {
  if (saved.trust === undefined) delete process.env.DOCURAMA_TRUST_PROXY_HEADERS; else process.env.DOCURAMA_TRUST_PROXY_HEADERS = saved.trust;
  if (saved.hops === undefined) delete process.env.DOCURAMA_TRUSTED_PROXY_HOPS; else process.env.DOCURAMA_TRUSTED_PROXY_HOPS = saved.hops;
});
const req = (xff: string) => ({ headers: new Headers({ "x-forwarded-for": xff }) });

test("untrusted forwarding headers yield unknown", () => {
  delete process.env.DOCURAMA_TRUST_PROXY_HEADERS;
  expect(requestClientIp(req("203.0.113.9"))).toBe("unknown");
});

test("a spoofed left-hand entry is ignored behind one proxy", () => {
  process.env.DOCURAMA_TRUST_PROXY_HEADERS = "1"; delete process.env.DOCURAMA_TRUSTED_PROXY_HOPS;
  expect(requestClientIp(req("1.2.3.4, 198.51.100.7"))).toBe("198.51.100.7");
});

test("Cloudflare then nginx: the client is two from the right", () => {
  process.env.DOCURAMA_TRUST_PROXY_HEADERS = "1"; process.env.DOCURAMA_TRUSTED_PROXY_HOPS = "2";
  expect(requestClientIp(req("1.2.3.4, 198.51.100.7, 172.70.1.1"))).toBe("198.51.100.7");
  expect(requestClientIp(req("172.70.1.1"))).toBe("unknown");
});

test("invalid hop counts and non-IP values yield unknown", () => {
  process.env.DOCURAMA_TRUST_PROXY_HEADERS = "1"; process.env.DOCURAMA_TRUSTED_PROXY_HOPS = "0";
  expect(requestClientIp(req("198.51.100.7"))).toBe("unknown");
  process.env.DOCURAMA_TRUSTED_PROXY_HOPS = "1";
  expect(requestClientIp(req("not-an-ip"))).toBe("unknown");
});
