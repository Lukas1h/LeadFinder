#!/bin/bash
# Wi-Fi watchdog for imac-server (2026-12-21).
#
# After the 2026-12-20 power cut the iMac booted and logged in fine but sat
# "searching" for Wi-Fi for a day; turning Wi-Fi off/on and picking the
# network fixed it. This does the same thing unattended. Run every 60 s by
# the LaunchAgent com.leadfinder.wifi-watchdog (as lukashahn, no sudo).
#
# Online = the router or 1.1.1.1 answers a ping. After 2 failed checks in a
# row (~2 min) it power-cycles Wi-Fi, waits, and if still offline joins the
# first preferred network (password from the keychain). At most one repair
# every 5 minutes. Log: ~/Library/Logs/leadfinder-wifi-watchdog.log

set -u
STATE_DIR="$HOME/.leadfinder-wifi-watchdog"
LOG="$HOME/Library/Logs/leadfinder-wifi-watchdog.log"
mkdir -p "$STATE_DIR"
FAILS_FILE="$STATE_DIR/fails"
LAST_FIX_FILE="$STATE_DIR/last_fix"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" >> "$LOG"; }

IFACE=$(networksetup -listallhardwareports | awk '/Hardware Port: Wi-Fi/{getline; print $2; exit}')
[ -z "$IFACE" ] && { log "no Wi-Fi interface"; exit 0; }
SSID=$(networksetup -listpreferredwirelessnetworks "$IFACE" 2>/dev/null | sed -n '2p' | sed 's/^[[:space:]]*//')

online() {
  local gw
  gw=$(route -n get default 2>/dev/null | awk '/gateway:/{print $2}')
  { [ -n "$gw" ] && ping -c1 -t2 "$gw" >/dev/null 2>&1; } || ping -c1 -t3 1.1.1.1 >/dev/null 2>&1
}

wait_online() { # seconds
  local i
  for ((i = 0; i < $1; i += 5)); do online && return 0; sleep 5; done
  return 1
}

if online; then
  if [ -s "$FAILS_FILE" ] && [ "$(cat "$FAILS_FILE")" != "0" ]; then log "online again"; fi
  echo 0 > "$FAILS_FILE"
  exit 0
fi

fails=$(( $(cat "$FAILS_FILE" 2>/dev/null || echo 0) + 1 ))
echo "$fails" > "$FAILS_FILE"
log "offline check $fails ($IFACE, network: $(networksetup -getairportnetwork "$IFACE" 2>&1))"
[ "$fails" -lt 2 ] && exit 0

now=$(date +%s)
last=$(cat "$LAST_FIX_FILE" 2>/dev/null || echo 0)
[ $((now - last)) -lt 300 ] && exit 0
echo "$now" > "$LAST_FIX_FILE"

log "power-cycling Wi-Fi on $IFACE"
networksetup -setairportpower "$IFACE" off
sleep 5
networksetup -setairportpower "$IFACE" on
if wait_online 40; then log "back online after power cycle"; echo 0 > "$FAILS_FILE"; exit 0; fi

if [ -n "$SSID" ]; then
  log "joining \"$SSID\""
  networksetup -setairportnetwork "$IFACE" "$SSID" >> "$LOG" 2>&1
  if wait_online 40; then log "back online after joining \"$SSID\""; echo 0 > "$FAILS_FILE"; exit 0; fi
fi
log "still offline; will retry in 5 min"
