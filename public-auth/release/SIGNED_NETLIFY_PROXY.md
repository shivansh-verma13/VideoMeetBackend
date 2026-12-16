# Signed Netlify account ingress (review candidate, off by default)

The Render account site continues to serve its current UI, direct `/auth/*`
and `/videomeet/config` with the original strict origin. A separate exact
`/netlify/*` allowlist serves a same-origin Netlify frontend through signed
HTTP rewrites. There is no proxy for Socket.IO, relay, recovery, or Notes;
proxied site config always says `callMode: off`.

On Render, leave existing `VIDEOMEET_AUTH_ORIGIN` unchanged. The single
reviewed opt-in requires all of the following (illustrative values only):

- `VIDEOMEET_NETLIFY_PROXY_ENABLED=true`
- `VIDEOMEET_NETLIFY_BROWSER_ORIGIN=https://video.example.test` (exact browser origin)
- `VIDEOMEET_NETLIFY_SIGNED_SITE_URL=https://example-video.netlify.app` (exact signed
  `site_url`, observed from the intended site)
- `VIDEOMEET_NETLIFY_UPSTREAM_ORIGIN=https://example-render.onrender.com` (same as
  existing Render account origin; incoming Host must match)
- `VIDEOMEET_NETLIFY_SITE_ID=<approved Netlify site UUID>`
- `VIDEOMEET_NETLIFY_PROXY_SECRET=<generated shared secret>` server-side only.
  The same secret goes in the approved Netlify site's production Runtime scope.
  Never put it in source, frontend build variables, or logs.

Configure signed HTTPS 200 rewrites from Netlify `/auth/*` to Render
`/netlify/auth/:splat`, and `/videomeet/config` to Render
`/netlify/videomeet/config`, before the SPA fallback. The rewrite's
`signed` field names the secret; it is not the value. No other APIs
should be proxied. These are distinct from the old Render direct paths.
Netlify [documents signing with x-nf-sign](https://docs.netlify.com/manage/routing/redirects/rewrites-proxies/#signed-proxy-redirects).

Verify actual forwarded Host, browser Origin and Fetch Metadata, and
Set-Cookie passthrough before cutover. All protected responses must stay
no-store. Cookies are host-only; the Netlify and Render sessions are separate
browser cookies even when both use the same account database. Test unsigned,
expired, wrong site/context, cross-origin and direct bypass failures, then
signup/sign-in, refresh, logout, deletion, and the unchanged old Render site
with disposable accounts. Fixture tests do not establish real-provider
header/cookie behavior. If the proxy fails, keep it disabled rather than
falling back to arbitrary forwarded headers or weakening cookie policy.
