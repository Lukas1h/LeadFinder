#!/bin/bash
# Installs (or reloads) one Bluetooth MAP bridge line as a LaunchAgent for the
# current macOS user (the phone-control user, e.g. `phonectl`).
#
#   install-map-line.sh <line>
#
# Expects, under ~/leadfinder-bridge:
#   node/bin/node, map-bridge.mjs, lib/, mapd/mapd (built with swiftc)
# and the line config at ~/.leadfinder-map-<line>.json (chmod 600).
# The agent runs `node map-bridge.mjs --config ~/.leadfinder-map-<line>.json`,
# KeepAlive, logging to ~/Library/Logs/leadfinder-map-<line>.log.
set -euo pipefail

LINE="${1:?usage: install-map-line.sh <line>}"
case "$LINE" in *[!a-z0-9-]*) echo "line must be [a-z0-9-]" >&2; exit 2;; esac

HOME_DIR="$HOME"
DIR="$HOME_DIR/leadfinder-bridge"
NODE="$DIR/node/bin/node"
CONFIG="$HOME_DIR/.leadfinder-map-$LINE.json"
LABEL="com.leadfinder.map-bridge.$LINE"
PLIST="$HOME_DIR/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME_DIR/Library/Logs/leadfinder-map-$LINE.log"

for f in "$NODE" "$DIR/map-bridge.mjs" "$DIR/mapd/mapd" "$CONFIG"; do
  [ -e "$f" ] || { echo "missing $f" >&2; exit 1; }
done
chmod 600 "$CONFIG"
"$NODE" --check "$DIR/map-bridge.mjs"

mkdir -p "$HOME_DIR/Library/LaunchAgents" "$HOME_DIR/Library/Logs"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$LABEL</string>
	<key>ProgramArguments</key>
	<array>
		<string>$NODE</string>
		<string>$DIR/map-bridge.mjs</string>
		<string>--config</string>
		<string>$CONFIG</string>
	</array>
	<key>WorkingDirectory</key><string>$DIR</string>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>10</integer>
	<key>ProcessType</key><string>Background</string>
	<key>StandardOutPath</key><string>$LOG</string>
	<key>StandardErrorPath</key><string>$LOG</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key><string>/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
		<key>LANG</key><string>en_US.UTF-8</string>
	</dict>
</dict>
</plist>
PLIST

DOMAIN="gui/$(id -u)"
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
# bootout returns before the job is gone; bootstrapping too early fails with EIO.
for _ in $(seq 1 30); do launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || break; sleep 1; done
launchctl bootstrap "$DOMAIN" "$PLIST"
echo "loaded $LABEL → $LOG"
