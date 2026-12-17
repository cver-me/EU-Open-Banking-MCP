#!/bin/bash
# Checks that the app's lists pick what the Worker's list and search pick: compiles the app's
# models with HistoryParity/main.swift for the iOS Simulator and runs it on a booted simulator
# over history-parity.json (written by worker/test/history-parity.test.ts).
# Usage: ios/Checks/history-parity.sh [simulator UDID or name; default: booted]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
device="${1:-booted}"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
xcrun --sdk iphonesimulator swiftc \
  -target arm64-apple-ios26.0-simulator \
  -swift-version 6 -default-isolation MainActor \
  -enable-upcoming-feature NonisolatedNonsendingByDefault \
  -enable-upcoming-feature InferIsolatedConformances \
  -enable-upcoming-feature MemberImportVisibility \
  "$here"/../Finance/Models/*.swift "$here/HistoryParity/main.swift" \
  -o "$out/history-parity"
cp "$here/history-parity.json" "$out/"
xcrun simctl spawn "$device" "$out/history-parity" "$out/history-parity.json"
