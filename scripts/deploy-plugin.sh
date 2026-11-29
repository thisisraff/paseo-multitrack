#!/bin/sh
# This repo's deploy recipe (DESIGN.md decision 56): pull merged main into the main checkout it runs
# in, then make the live multitrack plugin run from that checkout. The plugin may be installed from
# a task worktree that Delivery is about to delete, and `plugin reload` keeps whatever path the daemon
# has, so a plugin installed elsewhere is removed and installed again from here.
# PASEO_BIN overrides the CLI, PASEO_HOME the daemon home (as in scripts/qa-app.mjs).
set -eu
paseo=${PASEO_BIN:-/Applications/Paseo.app/Contents/Resources/bin/paseo}
checkout=$(git rev-parse --show-toplevel)
cd "$checkout"

git pull --ff-only

# The daemon is the source of truth: it keeps its plugin config in memory, so config.json can disagree.
installed() { "$paseo" plugin ls --json 2>/dev/null | jq -r --arg field "$1" '.[] | select(.id == "multitrack") | .[$field]'; }

if [ "$(installed path)" = "$checkout" ]; then
  "$paseo" plugin reload multitrack
else
  # `plugin remove` deletes what Paseo keeps for the plugin (BUG-69). The tracker keeps its own host
  # settings in its data folder, and each project's in its repo, so there's nothing to set aside.
  "$paseo" plugin remove multitrack || true
  "$paseo" plugin install "$checkout"
fi

path=$(installed path)
status=$(installed status)
if [ "$path" != "$checkout" ] || [ "$status" != "running" ]; then
  echo "multitrack isn't running from $checkout (path: ${path:-none}, status: ${status:-none})" >&2
  exit 1
fi
echo "multitrack is running from $checkout"
