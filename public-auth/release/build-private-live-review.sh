#!/usr/bin/env bash
# Run only on the dedicated Render AI staging service, from public-auth.
set -euo pipefail
test "${RENDER_EXTERNAL_URL:-}" = 'https://videomeet-ai-staging.onrender.com' || {
  echo 'Private review build requires the dedicated staging hostname.' >&2
  exit 1
}
root="$(pwd -P)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
revision='a230ab7afef112bfcf73d468cef760567f458314'
git init -q "$tmp/frontend"
git -C "$tmp/frontend" fetch -q --depth=1 https://github.com/shivansh-verma13/Video-Meet.git "$revision"
git -C "$tmp/frontend" checkout -q --detach FETCH_HEAD
test "$(git -C "$tmp/frontend" rev-parse HEAD)" = "$revision"
cd "$tmp/frontend/frontend/webrtc"
# A hosted build may inject unrelated Vite variables. Start with a clean env so
# no application secret or public-calling setting is embedded into the bundle.
env -i HOME="$HOME" PATH="$PATH" CI=true npm ci --no-fund --no-audit
env -i HOME="$HOME" PATH="$PATH" CI=true npm run build:vite
test -f vite-build/index.html
test ! -e "$root/ui-private-live-review" || {
  echo 'Private review build will not overwrite an existing UI directory.' >&2
  exit 1
}
cp -R vite-build "$root/ui-private-live-review"
cd "$root"
npm ci --no-fund --no-audit
