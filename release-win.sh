#!/usr/bin/env bash
# Build, sign and publish the Windows kiosk. Runs on the Mac: the signing
# credential is in its Keychain and never goes to GitHub. The work is in the
# workspace repo this folder sits in (tools/windows-signing).
#
#   npm run release:win                # publish the version in package.json
#   npm run release:win -- --dry-run   # build, sign and check only
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
exec bash "$HERE/../../tools/windows-signing/release-kiosk.sh" "$HERE" "$@"
