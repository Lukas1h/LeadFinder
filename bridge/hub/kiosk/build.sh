#!/bin/sh
# Builds HubDisplay.app next to this script. WKWebView needs a real app bundle
# (bundle id + Info.plist): from a bare executable the page never draws, and
# App Transport Security blocks the hub's plain-http dashboard without the
# NSAllowsLocalNetworking exception below.
set -e
cd "$(dirname "$0")"
APP=HubDisplay.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
swiftc -O kiosk.swift -o "$APP/Contents/MacOS/hubdisplay"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.leadfinder.hubdisplay</string>
  <key>CFBundleName</key><string>Hub Display</string>
  <key>CFBundleExecutable</key><string>hubdisplay</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSAppTransportSecurity</key><dict>
    <key>NSAllowsLocalNetworking</key><true/>
    <key>NSAllowsArbitraryLoads</key><true/>
  </dict>
</dict></plist>
PLIST
codesign --force --deep -s - "$APP"
echo "built $(pwd)/$APP"
