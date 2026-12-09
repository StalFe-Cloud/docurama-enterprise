/** Browser cookie writes must originate from the application's own origin.
 * Protocol callbacks and token-authenticated APIs keep their own validation.
 *
 * Ported from the main line's request-origin guard. Difference: the edge in
 * front of production may not forward X-Forwarded-Proto, and the standalone
 * server sees its bind address (http://0.0.0.0:3000) as request.url. So the
 * scheme is compared only when the proxy reports one; the authority (host and
 * port) must always match the inbound Host header exactly.
 */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const PROTOCOL_ENDPOINTS = new Set([
  "/api/auth/sso/callback/saml",
  "/api/auth/sso/callback/oidc",
  "/api/mcp",
  "/api/billing/webhook",
  "/api/attestations",
]);

function inboundAuthority(request: Request, target: URL): string | null {
  const host = request.headers.get("host");
  if (!host) return target.host.toLowerCase();
  try {
    const authority = new URL(`${target.protocol}//${host}`);
    if (authority.username || authority.password || authority.pathname !== "/" || authority.search || authority.hash ||
        authority.host.toLowerCase() !== host.toLowerCase()) return null;
    return authority.host.toLowerCase();
  } catch {
    return null;
  }
}

export function browserMutationAllowed(request: Request): boolean {
  const target = new URL(request.url);
  const method = request.method.toUpperCase();
  // The analysis GET computes and persists OCR metadata: treat it as effectful.
  const analysisGet = (method === "GET" || method === "HEAD") &&
    /^\/api\/workspace\/documents\/[^/]+\/analysis\/?$/.test(target.pathname);
  if (SAFE_METHODS.has(method) && !analysisGet) return true;
  if (!target.pathname.startsWith("/api/")) return true;
  if (PROTOCOL_ENDPOINTS.has(target.pathname) || target.pathname === "/api/v1" || target.pathname.startsWith("/api/v1/")) return true;

  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if (!origin) {
    // Non-browser clients send neither Origin nor Fetch Metadata. A browser's
    // explicit cross-site or sibling-origin request cannot use this path.
    return site !== "cross-site" && site !== "same-site";
  }
  if (origin === "null") return false;

  const authority = inboundAuthority(request, target);
  if (!authority) return false;
  let supplied: URL;
  try {
    supplied = new URL(origin);
  } catch {
    return false;
  }
  if (supplied.origin !== origin || !["http:", "https:"].includes(supplied.protocol)) return false;
  if (supplied.host.toLowerCase() !== authority) return false;

  const forwarded = request.headers.get("x-forwarded-proto");
  if (forwarded === "https" || forwarded === "http") return supplied.protocol === `${forwarded}:`;
  return true;
}
