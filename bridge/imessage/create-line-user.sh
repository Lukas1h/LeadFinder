#!/bin/bash
# Creates a macOS user for one automated iMessage line and lets Claude reach
# it over SSH. Run from Lukas's own (admin) account:
#   bash /Users/Shared/leadfinder-bridge/create-line-user.sh pdx "Hahn Media Portland"
# Then log into the new user and run setup-line-user.sh there.
set -euo pipefail

USERNAME="${1:-}"
FULLNAME="${2:-}"
if [ -z "$USERNAME" ] || [ -z "$FULLNAME" ]; then
  echo "Usage: bash create-line-user.sh <short name> \"<full name>\""
  echo "  e.g. bash create-line-user.sh pdx \"Hahn Media Portland\""
  exit 1
fi

if dscl . -read "/Users/$USERNAME" >/dev/null 2>&1; then
  echo "== User '$USERNAME' already exists — skipping creation."
else
  echo "== Creating standard (non-admin) user '$USERNAME' ($FULLNAME)."
  echo "   First your Mac password (for sudo), then a password for the new user."
  sudo sysadminctl -addUser "$USERNAME" -fullName "$FULLNAME" -password - -home "/Users/$USERNAME"
  sudo createhomedir -c -u "$USERNAME" >/dev/null 2>&1 || true
fi

echo "== Allowing '$USERNAME' to use Remote Login (SSH)…"
if ! dscl . -read /Groups/com.apple.access_ssh >/dev/null 2>&1; then
  sudo dseditgroup -o create -q com.apple.access_ssh
fi
sudo dseditgroup -o edit -a "$USERNAME" -t user com.apple.access_ssh
if ! sudo systemsetup -getremotelogin 2>/dev/null | grep -qi "on"; then
  echo "   Remote Login looks off. Turn it on: System Settings → General → Sharing → Remote Login."
fi

echo
echo "Done. Next:"
echo "  1. Log into '$USERNAME' (Apple menu → Lock Screen, or Fast User Switching)."
echo "  2. Open Terminal there and run:"
echo "       bash /Users/Shared/leadfinder-bridge/setup-line-user.sh"
