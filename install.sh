#!/bin/sh
# Gets what KnockPC needs on a Mac or Linux PC. Nothing outside this folder is changed and no password is asked for.
#   ./install.sh           shows what it will do and asks first
#   ./install.sh --yes     does not ask
# Node.js and cloudflared go into .tools, each checked against the SHA-256 written below. To undo: delete .tools and node_modules.
set -eu
app=$(cd "$(dirname "$0")" && pwd)
NODE=24.24.0 TUNNEL=2026.12.2
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  os=linux-x64    node_sum=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 file=cloudflared-linux-amd64      sum=758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2 ;;
  Linux-aarch64) os=linux-arm64  node_sum=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 file=cloudflared-linux-arm64      sum=4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947 ;;
  Darwin-arm64)  os=darwin-arm64 node_sum=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 file=cloudflared-darwin-arm64.tgz sum=9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3 ;;
  Darwin-x86_64) os=darwin-x64   node_sum=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 file=cloudflared-darwin-amd64.tgz sum=f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97 ;;
  *) echo "No ready-made tools for $(uname -s) $(uname -m). Install Node.js 22 or newer and cloudflared yourself, then run: npm ci --omit=dev --ignore-scripts" >&2; exit 1 ;;
esac
has() { command -v "$1" >/dev/null 2>&1; }
has curl || { echo 'curl is needed first.' >&2; exit 1; }

# What the system itself has to bring. Only told, never installed: that needs your password.
missing=''
if [ "${os%%-*}" = linux ]; then
  has python3 || missing="$missing python3"
  has tmux || missing="$missing tmux"
  if [ -n "$missing" ]; then echo "First install these:  sudo apt install$missing   (or your system's own way)"; has python3 || exit 1; fi
elif ! xcode-select -p >/dev/null 2>&1; then
  echo "First install Apple's Command Line Tools:  xcode-select --install"; exit 1
fi

echo "This will put into $app:"
echo "  .tools/        Node.js $NODE (nodejs.org) and cloudflared $TUNNEL (github.com/cloudflare)"
echo "  node_modules/  the packages in package-lock.json (registry.npmjs.org)"
if [ "${1:-}" != --yes ]; then printf 'Go on? [y/N] '; read -r answer; case $answer in y|Y|yes) ;; *) exit 1 ;; esac; fi

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
get() { # address, file, SHA-256
  curl -fsSL --proto '=https' --retry 3 -o "$work/$2" "$1"
  if has sha256sum; then got=$(sha256sum "$work/$2"); else got=$(shasum -a 256 "$work/$2"); fi
  [ "${got%% *}" = "$3" ] || { echo "$2 is not the file it should be. Stopped; nothing was installed." >&2; exit 1; }
}
get "https://nodejs.org/dist/v$NODE/node-v$NODE-$os.tar.gz" node.tar.gz "$node_sum"
get "https://github.com/cloudflare/cloudflared/releases/download/$TUNNEL/$file" "$file" "$sum"
umask 077
rm -rf "$app/.tools"; mkdir -p "$app/.tools"
tar -xzf "$work/node.tar.gz" -C "$app/.tools" --strip-components=1
case $file in *.tgz) tar -xzf "$work/$file" -C "$app/.tools/bin" cloudflared ;; *) cp "$work/$file" "$app/.tools/bin/cloudflared" ;; esac
chmod 700 "$app/.tools/bin/cloudflared"
PATH="$app/.tools/bin:$PATH"; cd "$app"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
echo; if [ "${os%%-*}" = linux ]; then echo 'Ready. Start it with:  bin/knockpc'; else echo 'Ready. Double-click KnockPC.command'; fi
