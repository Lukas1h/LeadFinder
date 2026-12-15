#!/bin/bash
# Installs (or reloads) the phone hub as the current macOS user's LaunchAgent.
#
# Run as the phone-control user (phonectl) from a checkout of bridge/hub:
#
#   bridge/hub/install.sh
#
# It copies the hub to ~/phonehub, builds btctl with swiftc when available,
# creates ~/.leadfinder-hub/config.json from config.example.json if missing,
# and loads com.leadfinder.phonehub (KeepAlive, logs in
# ~/Library/Logs/leadfinder-phonehub.log).
#
# The hub itself never sends texts; the per-line map-bridge LaunchAgents are
# installed separately with bridge/imessage/mapd/install-map-line.sh.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
HOME_DIR="$HOME"
DEST="$HOME_DIR/phonehub"
NODE="$HOME_DIR/leadfinder-bridge/node/bin/node"
CONFIG_DIR="$HOME_DIR/.leadfinder-hub"
CONFIG="$CONFIG_DIR/config.json"
TEMPLATE="$DEST/config.example.json"
LABEL="com.leadfinder.phonehub"
PLIST="$HOME_DIR/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME_DIR/Library/Logs/leadfinder-phonehub.log"
DOMAIN="gui/$(id -u)"

say() { printf '%s\n' "$*"; }
die() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }

[ -f "$SRC/hub.mjs" ] || die "run from bridge/hub (missing $SRC/hub.mjs)"
[ -x "$NODE" ] || die "missing node at $NODE (install the bundled node under ~/leadfinder-bridge first)"

# 1. Copy the hub (never the tests) into place.
mkdir -p "$DEST"
if command -v rsync >/dev/null 2>&1; then
  rsync -a --exclude 'test' --exclude 'notes-services.md' --exclude '.DS_Store' "$SRC/" "$DEST/"
else
  cp -R "$SRC/." "$DEST/"
  rm -rf "$DEST/test"
fi
say "copied hub → $DEST"

"$NODE" --check "$DEST/hub.mjs"

# 2. Build the tiny IOBluetooth CLI when the toolchain is installed. The hub
# falls back to system_profiler when btctl is missing, so a failure is a
# warning rather than a broken install.
if [ -f "$DEST/btctl/btctl.swift" ]; then
  if command -v swiftc >/dev/null 2>&1; then
    if swiftc -O "$DEST/btctl/btctl.swift" -o "$DEST/btctl/btctl"; then
      say "built $DEST/btctl/btctl"
    else
      say "warning: swiftc failed; the hub will use system_profiler for Bluetooth" >&2
    fi
  else
    say "warning: swiftc not found; the hub will use system_profiler for Bluetooth" >&2
  fi
fi

# 3. Config: create from the template on first run, then stop and ask for the
# hub token. chmod 600 before anyone can read it.
mkdir -p "$CONFIG_DIR" "$HOME_DIR/Library/LaunchAgents" "$HOME_DIR/Library/Logs" "$CONFIG_DIR/logs"
if [ ! -f "$CONFIG" ]; then
  [ -f "$TEMPLATE" ] || die "missing config template $TEMPLATE"
  cp "$TEMPLATE" "$CONFIG"
  chmod 600 "$CONFIG"
  say ""
  say "Created $CONFIG from the template."
  say "Edit it: set \"token\" to the hub token from LeadFinder, adjust hostId/IPs/phones,"
  say "then run this installer again."
  exit 1
fi
chmod 600 "$CONFIG"

if grep -q 'CHANGE_ME' "$CONFIG"; then
  die "config still has CHANGE_ME; set \"token\" in $CONFIG and re-run"
fi

"$NODE" --check "$DEST/lib/config.mjs"

# 4. LaunchAgent.
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$LABEL</string>
	<key>ProgramArguments</key>
	<array>
		<string>$NODE</string>
		<string>$DEST/hub.mjs</string>
		<string>--config</string>
		<string>$CONFIG</string>
	</array>
	<key>WorkingDirectory</key><string>$DEST</string>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>10</integer>
	<key>ProcessType</key><string>Background</string>
	<key>StandardOutPath</key><string>$LOG</string>
	<key>StandardErrorPath</key><string>$LOG</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
		<key>LANG</key><string>en_US.UTF-8</string>
	</dict>
</dict>
</plist>
PLIST

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
# bootout returns before the job is gone; bootstrapping too early fails with EIO.
for _ in $(seq 1 30); do launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || break; sleep 1; done
launchctl bootstrap "$DOMAIN" "$PLIST"
say "loaded $LABEL → $LOG"

# 6. The iMac is also the office wall display (2026-12-14): HubDisplay.app
# (kiosk/kiosk.swift, a full-screen web view on the dashboard, kept open by
# launchd — ⌘M minimizes it) and a caffeinate agent so the display never
# sleeps. On this OpenCore-patched iMac the panel can come back from a display
# sleep lit but black; `pmset displaysleepnow; caffeinate -u -t 3` recovers it.
install_agent() {
  agent_label="$1"; shift
  agent_plist="$HOME_DIR/Library/LaunchAgents/$agent_label.plist"
  {
    printf '<?xml version="1.0" encoding="UTF-8"?>\n'
    printf '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
    printf '<plist version="1.0"><dict>\n  <key>Label</key><string>%s</string>\n  <key>ProgramArguments</key><array>' "$agent_label"
    for arg in "$@"; do printf '<string>%s</string>' "$arg"; done
    printf '</array>\n  <key>LimitLoadToSessionType</key><string>Aqua</string>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>ThrottleInterval</key><integer>10</integer>\n</dict></plist>\n'
  } > "$agent_plist"
  launchctl bootout "$DOMAIN/$agent_label" 2>/dev/null || true
  for _ in $(seq 1 30); do launchctl print "$DOMAIN/$agent_label" >/dev/null 2>&1 || break; sleep 1; done
  launchctl bootstrap "$DOMAIN" "$agent_plist"
  say "loaded $agent_label"
}

install_agent com.leadfinder.keepawake /usr/bin/caffeinate -d -i -s
defaults -currentHost write com.apple.screensaver idleTime -int 0

if [ -f "$DEST/kiosk/build.sh" ] && command -v swiftc >/dev/null 2>&1; then
  if sh "$DEST/kiosk/build.sh"; then
    install_agent com.leadfinder.hubdisplay "$DEST/kiosk/HubDisplay.app/Contents/MacOS/hubdisplay" "http://127.0.0.1:$(sed -n 's/.*"port": *\([0-9]*\).*/\1/p' "$CONFIG" | head -1)/"
  else
    say "warning: HubDisplay.app did not build; no wall display" >&2
  fi
fi
