#!/usr/bin/env bash
# Builds renderer/output.css with Tailwind's standalone binary (no Node).
#   scripts/css.sh           build once
#   scripts/css.sh --watch   rebuild on change
# The binary is downloaded once into .tools/ and checked against a pinned hash.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION=3.4.19
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) NAME=tailwindcss-linux-x64 SUM=4af3198c015616ea7d6617974ec3d70d987ecc00c1ca8463b0a30fd65cc7c06e ;;
  Linux-aarch64) NAME=tailwindcss-linux-arm64 SUM=e5b2d27694daa80cc52ec29553ba2c6bd43d86bd51a9d633ed24058b9c05a676 ;;
  Darwin-arm64) NAME=tailwindcss-macos-arm64 SUM=7fdeb00818b6214a337383063282b2361ecb08bbc08f8c8a7ba97ee1e2eaa4fe ;;
  Darwin-x86_64) NAME=tailwindcss-macos-x64 SUM=a597f407e0f1f03535731f5b42f1576a8152cb5fffc2f38e754722bc0c280045 ;;
  *) echo "No Tailwind binary for $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac

BIN=".tools/$NAME-$VERSION"
if [ ! -x "$BIN" ]; then
  mkdir -p .tools
  curl -fsSL -o "$BIN.part" "https://github.com/tailwindlabs/tailwindcss/releases/download/v$VERSION/$NAME"
  if command -v sha256sum >/dev/null; then got=$(sha256sum "$BIN.part"); else got=$(shasum -a 256 "$BIN.part"); fi
  if [ "${got%% *}" != "$SUM" ]; then
    rm -f "$BIN.part"
    echo "Checksum mismatch for $NAME" >&2
    exit 1
  fi
  chmod +x "$BIN.part"
  mv "$BIN.part" "$BIN"
fi

if [ "${1:-}" = "--watch" ]; then
  exec "$BIN" -c tailwind.config.cjs -i renderer/input.css -o renderer/output.css --watch
fi
"$BIN" -c tailwind.config.cjs -i renderer/input.css -o renderer/output.css --minify
