import { expect, test } from "bun:test";
import { browserMutationAllowed } from "../src/lib/request-origin";

// The standalone server sees its bind address as request.url in production.
const BIND = "http://0.0.0.0:3000";
const req = (path: string, headers: Record<string, string>, method = "POST") =>
  new Request(`${BIND}${path}`, { method, headers });

test("same-origin browser write behind a proxy without X-Forwarded-Proto is allowed", () => {
  expect(browserMutationAllowed(req("/api/workspace/settings", { host: "app.docurama.eu", origin: "https://app.docurama.eu" }))).toBe(true);
});

test("forwarded scheme must match when the proxy reports one", () => {
  const headers = { host: "app.docurama.eu", origin: "http://app.docurama.eu", "x-forwarded-proto": "https" };
  expect(browserMutationAllowed(req("/api/workspace/settings", headers))).toBe(false);
});

test("cross-origin and sibling-subdomain writes are refused", () => {
  expect(browserMutationAllowed(req("/api/workspace/settings", { host: "app.docurama.eu", origin: "https://evil.example" }))).toBe(false);
  expect(browserMutationAllowed(req("/api/workspace/settings", { host: "app.docurama.eu", origin: "https://docurama.eu" }))).toBe(false);
  expect(browserMutationAllowed(req("/api/auth/login", { host: "app.docurama.eu", origin: "null" }))).toBe(false);
});

test("browser requests without Origin but cross-site fetch metadata are refused", () => {
  expect(browserMutationAllowed(req("/api/auth/logout", { host: "app.docurama.eu", "sec-fetch-site": "cross-site" }))).toBe(false);
  expect(browserMutationAllowed(req("/api/auth/logout", { host: "app.docurama.eu" }))).toBe(true);
});

test("protocol endpoints, API-key API and safe methods pass", () => {
  expect(browserMutationAllowed(req("/api/auth/sso/callback/saml", { host: "app.docurama.eu", origin: "https://idp.example" }))).toBe(true);
  expect(browserMutationAllowed(req("/api/billing/webhook", { host: "docurama.eu" }))).toBe(true);
  expect(browserMutationAllowed(req("/api/v1/envelopes", { host: "api.docurama.eu", origin: "https://partner.example" }))).toBe(true);
  expect(browserMutationAllowed(req("/api/workspace/settings", { host: "app.docurama.eu", origin: "https://evil.example" }, "GET"))).toBe(true);
});

test("effectful analysis GET is guarded", () => {
  expect(browserMutationAllowed(req("/api/workspace/documents/abc/analysis", { host: "app.docurama.eu", origin: "https://evil.example" }, "GET"))).toBe(false);
});

test("a Host header carrying credentials or paths is rejected", () => {
  expect(browserMutationAllowed(req("/api/workspace/settings", { host: "user@app.docurama.eu", origin: "https://app.docurama.eu" }))).toBe(false);
});
