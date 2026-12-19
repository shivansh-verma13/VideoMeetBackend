#!/usr/bin/env bash
# Explicit one-shot private Render build step, never an npm lifecycle. No host
# or environment defaults: bootstrapped only with a read-only private repo key.
set -euo pipefail
umask 077
base=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd -P)
root=$(pwd -P)
[[ "${RENDER:-}" == true &&
   "${RENDER_SERVICE_ID:-}" == srv-dch86dmc6qcc73bsbqd0 &&
   "${RENDER_EXTERNAL_URL:-}" == https://videomeet-ai-staging.onrender.com &&
   "${RENDER_EXTERNAL_HOSTNAME:-}" == videomeet-ai-staging.onrender.com &&
   "${VIDEOMEET_PRIVATE_REVIEWED_BUILD_ASSETS:-}" == 1 &&
   "${RENDER_GIT_COMMIT:-}" =~ ^[a-f0-9]{40}$ &&
   "${VIDEOMEET_PRIVATE_REVIEWED_BUILD_COMMIT:-}" == "$RENDER_GIT_COMMIT" &&
   "${VIDEOMEET_PRIVATE_REVIEWED_BUILD_ASSET_COMMIT:-}" =~ ^[a-f0-9]{40}$ ]] ||
  { echo "Wrong private Render build; no file fetched" >&2; exit 1; }
while IFS= read -r env_name; do
  [[ ! "$env_name" =~ ^VIDEOMEET_(PUBLIC|NETLIFY|BETA|AUTH|INVITE)_ || -z "${!env_name}" ]] ||
    { echo "Conflicting public settings; no file fetched" >&2; exit 1; }
done < <(compgen -e)
secret=/etc/secrets/videomeet-reviewed-asset-read-key
[[ -s "$secret" && -f "$secret" ]] || { echo "Private artifact reader is not configured" >&2; exit 1; }
dest="$root/.private-reviewed-assets"
[[ ! -e "$dest" && ! -L "$dest" ]] || { echo "Private output already exists" >&2; exit 1; }
work=$(mktemp -d "$root/.reviewed-build-tmp.XXXXXX")
trap 'case "$work" in "$root"/.reviewed-build-tmp.*) rm -rf -- "$work";; *) exit 2;; esac' EXIT
# Restrict Git to the exact SSH host and published Ed25519 host key.
ssh-keyscan -T 8 -t ed25519 -p 443 ssh.github.com > "$work/known_hosts" 2>/dev/null
[[ "$(wc -l < "$work/known_hosts")" == 1 ]]
[[ "$(ssh-keygen -lf "$work/known_hosts" -E sha256 | awk '{print $2}')" == SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU ]]
install -m 0600 "$secret" "$work/read.key"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND="ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile='$work/known_hosts' -o GlobalKnownHostsFile=/dev/null -o HostKeyAlgorithms=ssh-ed25519 -o ConnectTimeout=12 -i '$work/read.key'"
git init -q "$work/git"
git -C "$work/git" -c protocol.file.allow=never fetch --quiet --no-tags --depth=1 \
  ssh://git@ssh.github.com:443/shivansh-verma13/videomeet-private-call-test.git \
  "$VIDEOMEET_PRIVATE_REVIEWED_BUILD_ASSET_COMMIT"
[[ "$(git -C "$work/git" rev-parse FETCH_HEAD)" == "$VIDEOMEET_PRIVATE_REVIEWED_BUILD_ASSET_COMMIT" ]]
mkdir "$work/transport"
for name in manifest.json transport.json part-{000..016}.bin; do
  [[ "$(git -C "$work/git" cat-file -s "FETCH_HEAD:private-ai-caption-rehearsal/$name")" -le 81920 ]]
  git -C "$work/git" show "FETCH_HEAD:private-ai-caption-rehearsal/$name" > "$work/transport/$name"
done
curl --fail --silent --show-error --proto '=https' --connect-timeout 10 --max-time 115 --max-filesize 45000000 \
  https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip -o "$work/model.zip"
python3 "$base/assemble-private-transport.py" --private-checkout "$work/transport" \
  --index-sha256 850ddc0a02d2999fd93e92c3cdcf91d79958db5359a6336bb3d4b3d65d148d6f \
  --upstream-model "$work/model.zip" --destination "$dest"
node --input-type=module - "$dest" <<'JS'
import {openPrivateReviewedAssets} from "./release/private-reviewed-assets.mjs";
const dir=process.argv[2];
const a=await openPrivateReviewedAssets({directory:dir+"/files",manifestPath:dir+"/manifest.json",
  manifestSha256:"ae529347fc78223c534fd3c9a81cb30e4848a8fc341abba4aeb18390b5730757"});
if(a.count!==53||a.size!==74598848)throw Error("Unexpected private artifact inventory");
console.log("Reviewed-only asset package verified; the rehearsal remains disabled by default.");
JS
