import { isIP } from "node:net";

/** The client address from X-Forwarded-For, counted from the right.
 *
 * Proxies that use nginx's $proxy_add_x_forwarded_for (or Cloudflare) keep
 * whatever the client sent and append the address they saw, so the left end
 * is attacker-controlled. With DOCURAMA_TRUSTED_PROXY_HOPS proxies in front
 * (default 1: one reverse proxy; 2: Cloudflare then nginx), the client is the
 * entry that many places from the right.
 *
 * Enable only when ingress is reachable solely through those proxies
 * (DOCURAMA_TRUST_PROXY_HEADERS=1); otherwise every client is "unknown". */
export function requestClientIp(request: Pick<Request, "headers">): string {
  if (process.env.DOCURAMA_TRUST_PROXY_HEADERS !== "1") return "unknown";
  const hops = Number(process.env.DOCURAMA_TRUSTED_PROXY_HOPS?.trim() || "1");
  if (!Number.isSafeInteger(hops) || hops < 1 || hops > 10) return "unknown";
  const entries = (request.headers.get("x-forwarded-for") ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  const value = entries[entries.length - hops];
  return value && isIP(value) ? value : "unknown";
}

/** The same address, or undefined when it is not known (optional fields). */
export function requestClientIpOrUndefined(request: Pick<Request, "headers">): string | undefined {
  const ip = requestClientIp(request);
  return ip === "unknown" ? undefined : ip;
}
