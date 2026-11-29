#!/usr/bin/env bash
# Checks scripts/restore-tracker.mjs against a throwaway Paseo daemon running this checkout's plugin
# (DESIGN.md decision 65): seeds a tracker with a daily backup, creates a task over RPC, restores the
# backup, then undoes the restore. Never touches the live tracker. Needs the Paseo app, so CI doesn't run it.
# PASEO_BIN overrides the CLI.
set -u
export PASEO_BIN=${PASEO_BIN:-/Applications/Paseo.app/Contents/Resources/bin/paseo}
repo=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/restore-tracker-test.XXXX")" && pwd -P)
export PASEO_HOME=$tmp/home
data=$PASEO_HOME/plugin-data/multitrack
mkdir -p "$data"
cleanup() { [ -n "${daemon:-}" ] && kill "$daemon" 2>/dev/null; wait 2>/dev/null; rm -rf "$tmp"; }
trap cleanup EXIT

# Two tasks and an attachment; opening the tracker takes the daily backup the test restores.
(cd "$repo" && node --input-type=module -e '
  const [data] = process.argv.slice(1);
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { openTracker } = await import("./server/open-tracker.ts");
  const tracker = openTracker(data, () => {});
  const task = { description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" };
  const one = tracker.store.createTask({ title: "Seeded one", ...task });
  tracker.store.createTask({ title: "Seeded two", ...task });
  mkdirSync(`${data}/attachments/${one.id}`, { recursive: true });
  writeFileSync(`${data}/attachments/${one.id}/a.txt`, "attached");
  tracker.db.close();' "$data")
# The startup backup was taken before the attachment existed: take the one to restore now, a second later.
sleep 1
echo '{"merge":{"deleteBranch":false}}' > "$data/host-settings.json"
mkdir -p "$data/prompts" && echo "backed up" > "$data/prompts/house-style.md"
(cd "$repo" && node --input-type=module -e '
  const [data] = process.argv.slice(1);
  const { DatabaseSync } = await import("node:sqlite");
  const { Backups } = await import("./server/backups.ts");
  const db = new DatabaseSync(`${data}/tracker.db`);
  if (!new Backups(data).take(db, "daily")) process.exit(1);
  db.close();' "$data") || { echo "Couldn't take the backup"; exit 2; }
backup=$(ls "$data/backups" | grep -- '-daily$' | sort | tail -1)
# Paseo's npm install puts the plugin under node_modules, where Node won't strip types: the script must still run.
npm_copy=$tmp/npm/node_modules/paseo-multitrack
mkdir -p "$npm_copy"
cp -R "$repo/scripts" "$repo/server" "$repo/shared" "$npm_copy/"
ln -s "$repo/node_modules/zod" "$tmp/npm/node_modules/zod"

port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
cat > "$PASEO_HOME/config.json" <<EOF
{"version": 1,
 "daemon": {"listen": "127.0.0.1:$port", "mcp": {"injectIntoAgents": false}, "relay": {"enabled": false}},
 "features": {"dictation": {"enabled": false}, "voiceMode": {"enabled": false}},
 "pluginsEnabled": true,
 "plugins": {"multitrack": {"source": "directory", "path": "$repo", "enabled": true}}}
EOF
"$PASEO_BIN" daemon run --home "$PASEO_HOME" > "$tmp/daemon.log" 2>&1 &
daemon=$!
for _ in $(seq 120); do grep -q "MCP server listening" "$tmp/daemon.log" && break; sleep 0.5; done
grep -q "MCP server listening" "$tmp/daemon.log" || { echo "The daemon didn't start:"; tail -20 "$tmp/daemon.log"; exit 2; }

failures=0
fail() { echo "FAIL: $1"; failures=$((failures + 1)); }
rpc() {
  (cd "$repo" && node --input-type=module -e '
    const [port, home, method, input] = process.argv.slice(1);
    const { readFileSync } = await import("node:fs");
    const { DaemonClient } = await import("@getpaseo/client/internal/daemon-client");
    const credential = readFileSync(home + "/local-credential", "utf8").trim();
    const client = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws`, clientType: "cli", clientId: "test-restore", localCredential: () => credential });
    await client.connect();
    console.log(JSON.stringify(await client.invokePluginRpc("multitrack", method, JSON.parse(input || "{}"))));
    process.exit(0);' "$port" "$PASEO_HOME" "$1" "${2-}")
}
titles() { rpc board.get | jq -r '[.tasks[].title] | sort | join(",")'; }
create() { rpc task.create "{\"title\":\"$1\",\"trackId\":\"feature\",\"projectPath\":\"/repo\"}" | jq -r .task.key; }
status() { "$PASEO_BIN" plugin ls --json | jq -r '.[] | select(.id == "multitrack") | .status'; }
deletes_branch() { rpc host-settings.get | jq -r .merge.deleteBranch; }

for _ in $(seq 60); do rpc host-settings.get > /dev/null 2>&1 && break; sleep 0.5; done
# Changed after the backup: the restore undoes this, and undoing the restore brings it back.
rpc host-settings.save '{"merge":{"deleteBranch":true}}' > /dev/null
echo "changed later" > "$data/prompts/house-style.md"

created=$(create "Made after the backup")
[ "$created" = "FEAT-3" ] || fail "the RPC-created task is $created, not FEAT-3"

node "$repo/scripts/restore-tracker.mjs" > "$tmp/list.out" 2>&1
grep -q "$backup" "$tmp/list.out" && grep -q "2 tasks, 1 attachments" "$tmp/list.out" || fail "the list doesn't show $backup with 2 tasks and 1 attachment: $(cat "$tmp/list.out")"
node "$npm_copy/scripts/restore-tracker.mjs" > "$tmp/npm-list.out" 2>&1
grep -q "$backup" "$tmp/npm-list.out" || fail "from node_modules the list doesn't show $backup: $(cat "$tmp/npm-list.out")"

node "$repo/scripts/restore-tracker.mjs" "$backup" > "$tmp/restore.out" 2>&1 || fail "the restore exited $?: $(tail -5 "$tmp/restore.out")"
[ "$(status)" = "running" ] || fail "the plugin is $(status) after the restore"
for _ in $(seq 60); do rpc board.get > /dev/null 2>&1 && break; sleep 0.5; done
[ "$(titles)" = "Seeded one,Seeded two" ] || fail "after the restore the board has $(titles)"
grep -q "FEAT-3 Made after the backup" "$tmp/restore.out" || fail "the restore didn't list FEAT-3: $(cat "$tmp/restore.out")"
tail -1 "$tmp/restore.out" | grep -q "Reload the board" || fail "the restore doesn't end by saying to reload the board: $(tail -1 "$tmp/restore.out")"
undo=$(sed -n 's/^Undo with: //p' "$tmp/restore.out")
[ -n "$undo" ] || fail "the restore printed no undo command"
[ "$(cat "$data"/attachments/*/a.txt)" = "attached" ] || fail "the attachment wasn't restored"
next=$(create "Made after the restore")
[ "$next" = "FEAT-4" ] || fail "the task created after the restore is $next, not FEAT-4"
[ "$(deletes_branch)" = "false" ] || fail "the restore didn't bring the backed-up host settings back"
[ "$(cat "$data/prompts/house-style.md")" = "backed up" ] || fail "the restore didn't bring the backed-up prompt library back"

$undo > "$tmp/undo.out" 2>&1 || fail "the undo exited $?: $(tail -5 "$tmp/undo.out")"
for _ in $(seq 60); do rpc board.get > /dev/null 2>&1 && break; sleep 0.5; done
[ "$(titles)" = "Made after the backup,Seeded one,Seeded two" ] || fail "after the undo the board has $(titles)"
grep -q "FEAT-4 Made after the restore" "$tmp/undo.out" || fail "the undo didn't list FEAT-4: $(cat "$tmp/undo.out")"
next=$(create "Made after the undo")
[ "$next" = "FEAT-5" ] || fail "the task created after the undo is $next, not FEAT-5"
[ "$(deletes_branch)" = "true" ] || fail "the undo didn't bring the replaced host settings back"
[ "$(cat "$data/prompts/house-style.md")" = "changed later" ] || fail "the undo didn't bring the replaced prompt library back"

# The "can't be opened" screen tells you to restore: the corrupt database must not stop it. This one runs from node_modules.
"$PASEO_BIN" plugin disable multitrack > /dev/null
rm -f "$data/tracker.db-wal" "$data/tracker.db-shm"
printf 'garbage %.0s' $(seq 200) > "$data/tracker.db"
"$PASEO_BIN" plugin enable multitrack > /dev/null
for _ in $(seq 60); do rpc tracker.status > /dev/null 2>&1 && break; sleep 0.5; done
[ "$(rpc tracker.status | jq -r .kind)" = "broken" ] || fail "the garbage database isn't reported broken: $(rpc tracker.status)"
node "$npm_copy/scripts/restore-tracker.mjs" "$backup" > "$tmp/garbage.out" 2>&1 || fail "the restore over a garbage database exited $?: $(tail -5 "$tmp/garbage.out")"
[ "$(status)" = "running" ] || fail "the plugin is $(status) after the restore over a garbage database"
grep -q "couldn't be read" "$tmp/garbage.out" || fail "the restore over a garbage database didn't warn: $(cat "$tmp/garbage.out")"
tail -1 "$tmp/garbage.out" | grep -q "Reload the board" || fail "the restore over a garbage database doesn't end with the reload line: $(tail -1 "$tmp/garbage.out")"
for _ in $(seq 60); do rpc board.get > /dev/null 2>&1 && break; sleep 0.5; done
[ "$(titles)" = "Seeded one,Seeded two" ] || fail "after the restore over a garbage database the board has $(titles)"

[ "$failures" = 0 ] && echo "PASS: restore and undo bring back each state, with raised counters and the plugin running" || exit 1
