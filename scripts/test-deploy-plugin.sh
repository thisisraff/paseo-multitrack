#!/usr/bin/env bash
# Checks scripts/deploy-plugin.sh against a throwaway Paseo daemon (DESIGN.md decision 56), replaying
# BUG-65: the plugin runs from a task worktree, a deploy runs from main, Delivery deletes the worktree,
# and a second deploy runs. After each deploy the plugin must run from main, with the host settings saved
# before it (`plugin remove` deletes what Paseo keeps for a plugin, BUG-69). A deploy whose pull fails must fail. Needs the Paseo app, so CI doesn't run it.
# RECIPE overrides the deploy command; PASEO_BIN the CLI; MODULES the node_modules the plugin loads.
set -u
export PASEO_BIN=${PASEO_BIN:-/Applications/Paseo.app/Contents/Resources/bin/paseo}
repo=$(cd "$(dirname "$0")/.." && pwd)
modules=${MODULES:-$repo/node_modules}
[ -d "$modules" ] || modules=$(git -C "$repo" worktree list --porcelain | sed -n '1s/^worktree //p')/node_modules
RECIPE=${RECIPE:-"$repo/scripts/deploy-plugin.sh"}
tmp=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/deploy-plugin-test.XXXX")" && pwd -P) # git reports resolved paths
export PASEO_HOME=$tmp/home
mkdir -p "$PASEO_HOME"
cleanup() { [ -n "${daemon:-}" ] && kill "$daemon" 2>/dev/null; wait 2>/dev/null; rm -rf "$tmp"; }
trap cleanup EXIT

git clone -q --bare "$repo" "$tmp/origin.git"
git clone -q "$tmp/origin.git" "$tmp/main"
git clone -q "$tmp/origin.git" "$tmp/other"
git -C "$tmp/main" worktree add -q "$tmp/wt" -b task-branch
ln -s "$modules" "$tmp/main/node_modules"
ln -s "$modules" "$tmp/wt/node_modules"
printf 'node_modules\n' >> "$tmp/main/.git/info/exclude"

port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
cat > "$PASEO_HOME/config.json" <<EOF
{"version": 1,
 "daemon": {"listen": "127.0.0.1:$port", "mcp": {"injectIntoAgents": false}, "relay": {"enabled": false}},
 "features": {"dictation": {"enabled": false}, "voiceMode": {"enabled": false}},
 "pluginsEnabled": true,
 "plugins": {"multitrack": {"source": "directory", "path": "$tmp/wt", "enabled": true}}}
EOF
"$PASEO_BIN" daemon run --home "$PASEO_HOME" > "$tmp/daemon.log" 2>&1 &
daemon=$!
for _ in $(seq 120); do grep -q "MCP server listening" "$tmp/daemon.log" && break; sleep 0.5; done
grep -q "MCP server listening" "$tmp/daemon.log" || { echo "The daemon didn't start:"; tail -20 "$tmp/daemon.log"; exit 2; }

failures=0
fail() { echo "FAIL: $1"; failures=$((failures + 1)); }
# Another PR merged: origin moves ahead of main.
merge() { git -C "$tmp/other" pull -q --ff-only; git -C "$tmp/other" -c user.name=t -c user.email=t@t commit -q --allow-empty -m "$1"; git -C "$tmp/other" push -q origin HEAD; }
deploy() { (cd "$tmp/main" && sh -c "$RECIPE") > "$tmp/deploy.out" 2>&1; }
plugin() { "$PASEO_BIN" plugin ls --json | jq -r --arg field "$1" '.[] | select(.id == "multitrack") | .[$field]'; }
# Calls a settings RPC on the throwaway daemon; @getpaseo/client resolves from the main clone's node_modules.
settings_rpc() {
  (cd "$tmp/main" && node --input-type=module -e '
    const [port, home, method, input] = process.argv.slice(1);
    const { readFileSync } = await import("node:fs");
    const { DaemonClient } = await import("@getpaseo/client/internal/daemon-client");
    const credential = readFileSync(home + "/local-credential", "utf8").trim();
    const client = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws`, clientType: "cli", clientId: "test-deploy", localCredential: () => credential });
    await client.connect();
    console.log(JSON.stringify(await client.invokePluginRpc("multitrack", method, JSON.parse(input || "{}"))));
    process.exit(0);' "$port" "$PASEO_HOME" "$1" "${2-}")
}
saved='{"sessions":{"defaultModels":{"claude":"opus"},"defaultEfforts":{},"defaultModes":{}},"merge":{"deleteBranch":false}}'
keeps_settings() {
  local got; got=$(settings_rpc host-settings.get | jq -cS .)
  [ "$got" = "$(echo "$saved" | jq -cS .)" ] || fail "$1: the host settings are $got, not the saved $saved"
}
runs_from_main() {
  local path status; path=$(plugin path); status=$(plugin status)
  [ "$path" = "$tmp/main" ] && [ "$status" = "running" ] || fail "$1: the plugin is $status from $path, not running from main"
}

for _ in $(seq 60); do settings_rpc host-settings.get > /dev/null 2>&1 && break; sleep 0.5; done
settings_rpc host-settings.save "$saved" > /dev/null
keeps_settings "after saving"

merge "PR #45"
deploy || fail "deploy #1 exited $?: $(tail -3 "$tmp/deploy.out")"
[ "$(git -C "$tmp/main" rev-parse HEAD)" = "$(git -C "$tmp/origin.git" rev-parse HEAD)" ] || fail "deploy #1 didn't pull main"
runs_from_main "after deploy #1"
keeps_settings "after deploy #1"

git -C "$tmp/main" worktree remove --force "$tmp/wt" # Delivery archives the task's workspace.
merge "PR #44"
deploy || fail "deploy #2 exited $?: $(tail -3 "$tmp/deploy.out")"
runs_from_main "after deploy #2"
keeps_settings "after deploy #2"

# main has a commit that isn't on origin: the pull can't fast-forward, so the deploy must fail.
git -C "$tmp/main" -c user.name=t -c user.email=t@t commit -q --allow-empty -m "local"
merge "PR #46"
deploy && fail "deploy #3 succeeded although main couldn't fast-forward"

[ "$failures" = 0 ] && echo "PASS: the plugin runs from main, with its settings, after every deploy" || exit 1
