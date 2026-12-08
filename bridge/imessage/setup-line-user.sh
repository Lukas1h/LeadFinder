#!/bin/bash
# Walks through setting up one automated iMessage line inside its own macOS
# user. Run it while logged into that user (e.g. "pdx"):
#   bash /Users/Shared/leadfinder-bridge/setup-line-user.sh
# It reads the line's config from /Users/Shared/leadfinder-bridge/lines/<user>.json.
set -uo pipefail

SHARED="/Users/Shared/leadfinder-bridge"
ME="$(whoami)"
CONFIG_SRC="$SHARED/lines/$ME.json"
DEST="$HOME/leadfinder-bridge"
LABEL="com.leadfinder.imessage-bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE="/opt/homebrew/bin/node"
NODE_REAL="$(/usr/bin/python3 -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$NODE")"

bold() { printf "\n\033[1m%s\033[0m\n" "$*"; }
ok() { printf "   \033[32m✓\033[0m %s\n" "$*"; }
warn() { printf "   \033[33m!\033[0m %s\n" "$*"; }
pause() { read -r -p "   Press Return when done… " _; }

if [ "$ME" = "lukashahn" ]; then
  echo "Run this inside the line's own user (e.g. pdx), not your main account."; exit 1
fi

# Which number this user sends from, from its config.
if [ -f "$CONFIG_SRC" ]; then
  PHONE="$(/usr/bin/python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["expectedPhone"])' "$CONFIG_SRC")"
  APPLEID="$(/usr/bin/python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("expectedAppleId",""))' "$CONFIG_SRC")"
elif [ -f "$HOME/.leadfinder-bridge.json" ]; then
  PHONE="$(/usr/bin/python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["expectedPhone"])' "$HOME/.leadfinder-bridge.json")"
  APPLEID="$(/usr/bin/python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("expectedAppleId",""))' "$HOME/.leadfinder-bridge.json")"
else
  echo "No config for '$ME' at $CONFIG_SRC — ask Claude to create it."; exit 1
fi
PRETTY="$(echo "$PHONE" | sed -E 's/^\+1([0-9]{3})([0-9]{3})([0-9]{4})$/(\1) \2-\3/')"

bold "LeadFinder line setup for user '$ME' → $PRETTY"

# 1. SSH key so Claude can install updates and read the log.
bold "Step 1/6 · Let Claude manage this user over SSH"
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
touch "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys"
KEY="$(cat "$SHARED/authorized_key.pub")"
grep -qxF "$KEY" "$HOME/.ssh/authorized_keys" || echo "$KEY" >> "$HOME/.ssh/authorized_keys"
ok "SSH key added"

# 2. Messages sign-in.
bold "Step 2/6 · Sign in to Messages"
echo "   Messages is opening. Sign in with: ${APPLEID:-the Apple ID for this number}"
echo "   (Skip any 'set up iCloud' prompts — only Messages needs the account.)"
open -a Messages
pause

# 3. Start new conversations from the line's number.
bold "Step 3/6 · Send from $PRETTY"
echo "   In Messages: Messages menu → Settings… → iMessage tab."
echo "   Set \"Start new conversations from\" to  $PRETTY"
echo "   (Other numbers can stay ticked under \"You can be reached at\".)"
pause

# 4. Full Disk Access for node (to read the message history).
bold "Step 4/6 · Full Disk Access for node"
echo "$NODE_REAL" | pbcopy
echo "   System Settings is opening on Full Disk Access."
echo "   Click +, press ⌘⇧G, paste (already copied), press Return, click Open,"
echo "   and make sure the switch next to 'node' is ON."
echo "   Path: $NODE_REAL"
open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
for attempt in 1 2 3; do
  pause
  if "$NODE" -e 'require("fs").accessSync(require("os").homedir()+"/Library/Messages/chat.db", require("fs").constants.R_OK); require("child_process").execFileSync("/usr/bin/sqlite3",["-readonly",require("os").homedir()+"/Library/Messages/chat.db","select count(*) from message;"])' >/dev/null 2>&1; then
    ok "node can read Messages"; break
  fi
  warn "node still can't read Messages — check the switch is on (you may need to remove and re-add node)."
done

# 5. Install the bridge.
bold "Step 5/6 · Installing the LeadFinder bridge"
mkdir -p "$DEST" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
rsync -a --delete --exclude config.json "$SHARED/app/" "$DEST/"
if [ -f "$CONFIG_SRC" ]; then
  cp "$CONFIG_SRC" "$HOME/.leadfinder-bridge.json" && chmod 600 "$HOME/.leadfinder-bridge.json"
  ok "config installed (Claude removes the shared copy afterwards)"
fi
sed -e "s#/Users/lukashahn#$HOME#g" "$DEST/com.leadfinder.imessage-bridge.plist" > "$PLIST"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST" && launchctl enable "gui/$(id -u)/$LABEL"
launchctl kickstart -k "gui/$(id -u)/$LABEL"
sleep 6
if tail -n 20 "$HOME/Library/Logs/leadfinder-bridge.log" 2>/dev/null | grep -q "heartbeat: accountOk=true"; then
  ok "bridge running and checking in"
else
  warn "bridge started; it may still be waiting for the server (fine before Claude creates the line)"
  tail -n 5 "$HOME/Library/Logs/leadfinder-bridge.log" 2>/dev/null | sed 's/^/     /'
fi

# 6. Hand back.
bold "Step 6/6 · Done"
echo "   The first send will ask whether \"node\" may control \"Messages\" — Claude will"
echo "   tell you when to be here to click OK."
echo "   Switch back to your own account now. Keep this user logged in (don't log out)."
