#!/bin/bash
# Installs the LeadFinder iMessage bridge for the macOS user running it.
# Run it while logged in as the line's user (e.g. "sender"):
#   bash /Users/Shared/leadfinder-bridge/install.sh
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/leadfinder-bridge"
LABEL="com.leadfinder.imessage-bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE="$(command -v node || echo /opt/homebrew/bin/node)"
NODE_REAL="$(/usr/bin/python3 -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$NODE" 2>/dev/null || echo "$NODE")"

echo "== Installing for user: $(whoami)"
if [ "$(whoami)" = "lukashahn" ]; then
  echo "Stop: run this as the line's user (sender), not your main account."; exit 1
fi
[ -x "$NODE" ] || { echo "node not found at $NODE"; exit 1; }

mkdir -p "$DEST" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"

# Let Claude (running as lukashahn on this Mac) SSH in as this user to update
# the bridge and read its log. Revoke: delete the line from
# ~/.ssh/authorized_keys, or switch off Remote Login.
if [ -f "$SRC/authorized_key.pub" ]; then
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
  touch "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys"
  grep -qxF "$(cat "$SRC/authorized_key.pub")" "$HOME/.ssh/authorized_keys" || cat "$SRC/authorized_key.pub" >> "$HOME/.ssh/authorized_keys"
  echo "== SSH key for Claude added"
fi
APP="$SRC/app"; [ -d "$APP" ] || APP="$SRC"
rsync -a --delete --exclude config.json --exclude install.sh "$APP/" "$DEST/"

if [ -f "$SRC/config.json" ]; then
  cp "$SRC/config.json" "$HOME/.leadfinder-bridge.json"
  chmod 600 "$HOME/.leadfinder-bridge.json"
  echo "== Config installed at ~/.leadfinder-bridge.json"
elif [ ! -f "$HOME/.leadfinder-bridge.json" ]; then
  echo "No config.json found next to this script and none installed yet."; exit 1
fi

sed -e "s#/opt/homebrew/bin/node#$NODE#g" -e "s#/Users/lukashahn#$HOME#g" \
  "$DEST/com.leadfinder.imessage-bridge.plist" > "$PLIST"

echo
echo "== Step 1: Full Disk Access for node"
echo "   System Settings is opening. Click +, press Cmd+Shift+G, paste:"
echo "     $NODE_REAL"
echo "   then switch it ON. (Also allow Terminal if you want to run --check by hand.)"
open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles" || true
read -r -p "   Press Return once node is switched on... " _

echo
echo "== Step 2: self-check"
"$NODE" "$DEST/bridge.mjs" --check || true

echo
echo "== Step 3: starting the bridge (it restarts itself at every login)"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl enable "gui/$(id -u)/$LABEL"
launchctl kickstart -k "gui/$(id -u)/$LABEL"
echo "   If macOS asks whether \"node\" may control \"Messages\", click OK."
sleep 8
echo
echo "== Last log lines (~/Library/Logs/leadfinder-bridge.log):"
tail -n 15 "$HOME/Library/Logs/leadfinder-bridge.log" 2>/dev/null || echo "   (no log yet)"
echo
echo "Done. Keep this user logged in (switch users, don't log out)."
