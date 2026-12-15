#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
root="$(cd "$(dirname "$0")/.." && pwd -P)"
frontend_url="https://github.com/shivansh-verma13/Video-Meet.git"
approved_commit="dea98c884edd4a3f4fab8b965c18b9fe459e6175"
approved_tree="e081d5faa395c1f2c5e713b9d28cb73a0944fb00"
[[ $# -eq 0 ]] || { printf '%s\n' 'Unexpected build argument.' >&2; exit 2; }
pin="${VIDEOMEET_PUBLIC_UI_SHA:-}"
if [[ ! "$pin" =~ ^[0-9a-f]{40}$ || "$pin" != "$approved_commit" ]]; then
  printf '%s\n' 'Set VIDEOMEET_PUBLIC_UI_SHA to the exact reviewed auth-only VideoMeet commit.' >&2
  exit 2
fi
if [[ -e "$root/ui" || -L "$root/ui" ]]; then
  printf '%s\n' 'The ui directory already exists. Start from a fresh checkout; this script never overwrites an existing release.' >&2
  exit 2
fi
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/home" "$work/frontend"
clean() { env -i PATH="$PATH" HOME="$work/home" CI=true "$@"; }
git_public() { clean GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c credential.helper= "$@"; }
git_public -C "$work/frontend" init -q
git_public -C "$work/frontend" fetch --quiet --no-tags --depth=1 "$frontend_url" "$pin"
actual_head="$(git_public -C "$work/frontend" rev-parse FETCH_HEAD)"
actual_tree="$(git_public -C "$work/frontend" rev-parse 'FETCH_HEAD^{tree}')"
[[ "$actual_head" == "$pin" && "$actual_tree" == "$approved_tree" ]] || { printf '%s\n' 'Public frontend source mismatch.' >&2; exit 2; }
git_public -C "$work/frontend" checkout --detach --quiet "$pin"
(
  cd "$work/frontend/frontend/webrtc"
  clean npm ci
  clean VITE_PUBLIC_PORTFOLIO=false VITE_PORTFOLIO_LIVE_URL= VITE_PORTFOLIO_SIGNIN_URL= npm run build:vite
)
built="$work/frontend/frontend/webrtc/vite-build"
[[ -f "$built/index.html" && -d "$built/assets" ]] || { printf '%s\n' 'Expected Vite output is incomplete.' >&2; exit 2; }
if [[ -n "$(find "$built" \( -type l -o -name '.env*' -o -name '*.map' \) -print -quit)" ]] ||
   grep -Fq 'screening-offline-preview' "$built/index.html"; then
  printf '%s\n' 'Build output contains unexpected links, source maps, env files, or offline preview metadata.' >&2
  exit 2
fi
(
  cd "$root"
  clean npm ci --omit=dev
)
mv -- "$built" "$root/ui"
printf 'Public auth-only frontend built from %s.\n' "$pin"
