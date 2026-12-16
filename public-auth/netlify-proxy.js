import { createHmac, timingSafeEqual } from "node:crypto";

function httpsOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value ? url : null;
  } catch {
    return null;
  }
}

export function readNetlifyProxyConfig(env, auth) {
  const enabled = env.VIDEOMEET_NETLIFY_PROXY_ENABLED;
  if (enabled == null || enabled === "" || enabled === "false") return null;
  const origin = httpsOrigin(env.VIDEOMEET_NETLIFY_BROWSER_ORIGIN);
  const signedSite = httpsOrigin(env.VIDEOMEET_NETLIFY_SIGNED_SITE_URL);
  const upstream = httpsOrigin(env.VIDEOMEET_NETLIFY_UPSTREAM_ORIGIN);
  const siteId = env.VIDEOMEET_NETLIFY_SITE_ID;
  const secret = env.VIDEOMEET_NETLIFY_PROXY_SECRET;
  if (enabled !== "true" || !auth?.secure || auth.mongoMode !== "public" ||
      !origin || !signedSite || !upstream || upstream.origin !== auth.origin ||
      origin.origin === upstream.origin || signedSite.origin === upstream.origin ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(siteId ?? "") ||
      typeof secret !== "string" || !/^[\x21-\x7e]{32,512}$/.test(secret)) {
    throw new Error("Invalid VideoMeet Netlify proxy configuration");
  }
  return { origin: origin.origin, signedSiteUrl: signedSite.origin, upstreamHost: upstream.host, siteId, secret };
}

const validShape = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const readPart = part => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

export function isVerifiedNetlifyRequest(req, config, now = Date.now) {
  if (!config || req.headers.host !== config.upstreamHost) return false;
  const site = req.headers["sec-fetch-site"];
  const origin = req.headers.origin;
  if (site && site !== "same-origin" && (req.method !== "GET" || site !== "none")) return false;
  if (origin !== config.origin && (req.method !== "GET" || origin != null)) return false;
  const sig = req.headers["x-nf-sign"];
  if (typeof sig !== "string" || sig.length > 4096 || !validShape.test(sig)) return false;
  try {
    const [header, payload, signature] = sig.split(".");
    const parsedHeader = readPart(header);
    if (parsedHeader?.alg !== "HS256" || parsedHeader.crit != null || parsedHeader.b64 != null) return false;
    const signed = Buffer.from(signature, "base64url");
    const expected = createHmac("sha256", config.secret).update(header + "." + payload).digest();
    if (signed.length !== expected.length || signed.toString("base64url") !== signature ||
        !timingSafeEqual(expected, signed)) return false;
    const claims = readPart(payload);
    return claims?.iss === "netlify" && claims.deploy_context === "production" &&
      claims.netlify_id === config.siteId && claims.site_url === config.signedSiteUrl &&
      Number.isSafeInteger(claims.exp) && claims.exp > Math.floor(now() / 1000);
  } catch {
    return false;
  }
}
