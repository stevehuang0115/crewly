#!/bin/bash
# Build desktop/seed for macOS: what Crewly.app carries so Crewly runs on a
# Mac with nothing installed (no Node.js, no Xcode tools, no compiler).
#
#   node.tar       Node.js 22 for the CPU type, checksum verified against nodejs.org
#   jq             jq, checksum verified against its release
#   crewly.tar     an npm prefix with Crewly installed, native modules included
#                  (node-pty, better-sqlite3, sqlite-vec: prebuilt, loaded here as a check)
#   manifest.json  the version of each, the CPU type, and the entry counts
#
# The Windows seed is built by build-seed.ps1. macOS has bash and git commands
# of its own, so no shell is shipped.
#
# Usage (from the repository root, on a Mac):
#   bash desktop/scripts/build-seed.sh                      # Crewly of this repository's version
#   bash desktop/scripts/build-seed.sh --tarball crewly-1.2.3.tgz
#   bash desktop/scripts/build-seed.sh --crewly-version 1.2.3
#
# Without --tarball, the Crewly version is the one in package.json: taken from
# npm when it is published there, else packed from this checkout (which must
# be built: npm ci && npm run build).
#
# --arch arm64|x64 picks the CPU type (default: this Mac's). Building for the
# other CPU type installs the native modules for it without being able to
# load them here, so that seed is only checked by file type; build it on a
# Mac of that type when you can.
set -euo pipefail

ARCH=""
TARBALL=""
CREWLY_VERSION=""
OUT="desktop/seed"
WORK="desktop/seed-work"
while [ $# -gt 0 ]; do
  case "$1" in
    --arch) ARCH="$2"; shift 2 ;;
    --tarball) TARBALL="$2"; shift 2 ;;
    --crewly-version) CREWLY_VERSION="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --work) WORK="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ "$(uname -s)" = "Darwin" ] || { echo "build-seed.sh builds the macOS seed and runs on macOS only" >&2; exit 1; }
HOST_ARCH="$(uname -m)"; [ "$HOST_ARCH" = "x86_64" ] && HOST_ARCH="x64"
[ -n "$ARCH" ] || ARCH="$HOST_ARCH"
case "$ARCH" in arm64|x64) ;; *) echo "--arch must be arm64 or x64" >&2; exit 2 ;; esac
[ -f package.json ] && [ -d desktop ] || { echo "run this from the repository root" >&2; exit 1; }

REPO="$(pwd)"
mkdir -p "$OUT" "$WORK"
OUT="$(cd "$OUT" && pwd)"
WORK="$(cd "$WORK" && pwd)"
[ -z "$TARBALL" ] || TARBALL="$(cd "$(dirname "$TARBALL")" && pwd)/$(basename "$TARBALL")"

sha256() { /usr/bin/shasum -a 256 "$1" | cut -d' ' -f1; }
# Number of files and folders in a folder: what `tar -xv` prints one line each for.
entry_count() { find "$1" | wc -l | tr -d ' '; }
# GitHub's API, with the workflow's token when there is one (the anonymous limit is low).
github_api() {
  if [ -n "${GH_TOKEN:-}" ]; then curl -fsSL -H "Authorization: Bearer $GH_TOKEN" "https://api.github.com/$1"
  else curl -fsSL "https://api.github.com/$1"; fi
}
# Stored, not compressed: the disk image compresses everything once.
pack_folder() { rm -f "$2"; COPYFILE_DISABLE=1 /usr/bin/tar -cf "$2" -C "$1" .; }

# --- Node.js -----------------------------------------------------------------
NODE_VERSION="$(curl -fsSL https://nodejs.org/dist/index.json | grep -o '"version":"v22\.[0-9]*\.[0-9]*"' | head -1 | cut -d'"' -f4)"
[ -n "$NODE_VERSION" ] || { echo "could not find the latest Node.js 22" >&2; exit 1; }
NODE_NAME="node-$NODE_VERSION-darwin-$ARCH"
curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/$NODE_NAME.tar.gz" -o "$WORK/$NODE_NAME.tar.gz"
EXPECTED="$(curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" | grep " $NODE_NAME.tar.gz\$" | cut -d' ' -f1)"
ACTUAL="$(sha256 "$WORK/$NODE_NAME.tar.gz")"
[ -n "$EXPECTED" ] && [ "$EXPECTED" = "$ACTUAL" ] || { echo "Node.js checksum mismatch: expected $EXPECTED, got $ACTUAL" >&2; exit 1; }
NODE_DIR="$WORK/node"
rm -rf "$NODE_DIR" "$WORK/node-x"
mkdir -p "$WORK/node-x"
/usr/bin/tar -xzf "$WORK/$NODE_NAME.tar.gz" -C "$WORK/node-x"
mv "$WORK/node-x/$NODE_NAME" "$NODE_DIR"
rm -rf "$WORK/node-x"
# Headers and manuals: only a compiler or a reader needs them.
rm -rf "$NODE_DIR/include" "$NODE_DIR/share" "$NODE_DIR/lib/node_modules/npm/docs" "$NODE_DIR/lib/node_modules/npm/man" "$NODE_DIR/CHANGELOG.md"
[ -x "$NODE_DIR/bin/node" ] || { echo "the Node.js archive has no bin/node" >&2; exit 1; }
file "$NODE_DIR/bin/node" | grep -q "$([ "$ARCH" = x64 ] && echo x86_64 || echo arm64)" || { echo "bin/node is not built for $ARCH" >&2; exit 1; }
NODE_ENTRIES="$(entry_count "$NODE_DIR")"
pack_folder "$NODE_DIR" "$OUT/node.tar"
echo "node $NODE_VERSION ($ARCH)"

# The Node.js that runs npm and the checks below: the one we ship when this
# Mac can run it, else this Mac's own (building for the other CPU type).
if [ "$ARCH" = "$HOST_ARCH" ]; then
  RUN_NODE="$NODE_DIR/bin/node"
  CROSS=0
else
  RUN_NODE="$(command -v node || true)"
  [ -n "$RUN_NODE" ] || { echo "building for $ARCH on $HOST_ARCH needs a Node.js on PATH to run npm" >&2; exit 1; }
  CROSS=1
  echo "cross build: npm runs on $RUN_NODE; native modules are installed for $ARCH but cannot be loaded here"
fi
NPM_CLI="$NODE_DIR/lib/node_modules/npm/bin/npm-cli.js"

# --- jq ----------------------------------------------------------------------
JQ_ASSET="jq-macos-$([ "$ARCH" = x64 ] && echo amd64 || echo arm64)"
JQ_VERSION="$(github_api repos/jqlang/jq/releases/latest | grep -o '"tag_name": *"[^"]*"' | head -1 | cut -d'"' -f4)"
[ -n "$JQ_VERSION" ] || { echo "could not find the latest jq release" >&2; exit 1; }
curl -fsSL "https://github.com/jqlang/jq/releases/download/$JQ_VERSION/$JQ_ASSET" -o "$OUT/jq"
JQ_EXPECTED="$(curl -fsSL "https://github.com/jqlang/jq/releases/download/$JQ_VERSION/sha256sum.txt" | grep " $JQ_ASSET\$" | cut -d' ' -f1)"
JQ_ACTUAL="$(sha256 "$OUT/jq")"
[ -n "$JQ_EXPECTED" ] && [ "$JQ_EXPECTED" = "$JQ_ACTUAL" ] || { echo "jq checksum mismatch: expected $JQ_EXPECTED, got $JQ_ACTUAL" >&2; exit 1; }
chmod 755 "$OUT/jq"
# An Apple Silicon Mac runs only signed programs; an ad hoc signature is enough.
/usr/bin/codesign --force --sign - "$OUT/jq"
[ "$CROSS" = 1 ] || "$OUT/jq" --version >/dev/null || { echo "the downloaded jq does not run" >&2; exit 1; }
echo "jq $JQ_VERSION"

# --- Crewly, installed with the Node.js we ship --------------------------------
if [ -n "$TARBALL" ]; then
  SPEC="$TARBALL"
else
  [ -n "$CREWLY_VERSION" ] || CREWLY_VERSION="$("$RUN_NODE" -p "require('$REPO/package.json').version")"
  if PATH="$(dirname "$RUN_NODE"):$PATH" "$RUN_NODE" "$NPM_CLI" view "crewly@$CREWLY_VERSION" version >/dev/null 2>&1; then
    SPEC="crewly@$CREWLY_VERSION"
    echo "crewly $CREWLY_VERSION comes from npm"
  else
    [ -f "$REPO/dist/cli/cli/src/index.js" ] || { echo "crewly@$CREWLY_VERSION is not on npm and this checkout is not built: run npm ci && npm run build, or pass --tarball" >&2; exit 1; }
    echo "crewly $CREWLY_VERSION is not on npm: packing this checkout"
    (cd "$REPO" && PATH="$(dirname "$RUN_NODE"):$PATH" "$RUN_NODE" "$NPM_CLI" pack --pack-destination "$WORK" >/dev/null)
    SPEC="$WORK/crewly-$CREWLY_VERSION.tgz"
    [ -f "$SPEC" ] || { echo "npm pack did not write $SPEC" >&2; exit 1; }
  fi
fi

NPM_PREFIX="$WORK/npm"
rm -rf "$NPM_PREFIX"
mkdir -p "$NPM_PREFIX"
if [ "$CROSS" = 1 ]; then
  # Prebuilt binaries are picked by these, not by the Node.js that runs npm.
  export npm_config_arch="$ARCH" npm_config_target_arch="$ARCH" npm_config_platform=darwin npm_config_runtime=node npm_config_target="${NODE_VERSION#v}"
  CPU_ARGS=(--cpu "$ARCH" --os darwin)
else
  CPU_ARGS=()
fi
# An empty cache and no user or project npm settings: the same result on every Mac.
PATH="$(dirname "$RUN_NODE"):$NODE_DIR/bin:/usr/bin:/bin:/usr/sbin:/sbin" npm_config_userconfig="$WORK/npmrc-none" npm_config_cache="$WORK/npm-cache" \
  "$RUN_NODE" "$NPM_CLI" install -g --prefix "$NPM_PREFIX" --no-audit --no-fund ${CPU_ARGS[@]+"${CPU_ARGS[@]}"} "$SPEC"
PKG_DIR="$NPM_PREFIX/lib/node_modules/crewly"
[ -f "$PKG_DIR/dist/cli/cli/src/index.js" ] || { echo "the installed Crewly has no CLI entry" >&2; exit 1; }
CREWLY_INSTALLED="$("$RUN_NODE" -p "require('$PKG_DIR/package.json').version")"

# node-pty starts every terminal through this helper; npm has shipped it without the run permission before.
find "$PKG_DIR/node_modules/node-pty" -name spawn-helper -exec chmod 755 {} +

# Every native module is for the right CPU type...
WANT_CPU="$([ "$ARCH" = x64 ] && echo x86_64 || echo arm64)"
NATIVE_COUNT=0
while IFS= read -r -d '' lib; do
  # Packages that carry binaries for every system (node-pty): only this system's count.
  case "$lib" in */prebuilds/*) case "$lib" in */prebuilds/darwin-"$ARCH"/*) ;; *) continue ;; esac ;; esac
  file "$lib" | grep -q "$WANT_CPU" || { echo "not built for $ARCH: $lib" >&2; exit 1; }
  NATIVE_COUNT=$((NATIVE_COUNT + 1))
done < <(find "$PKG_DIR/node_modules" \( -name '*.node' -o -name '*.dylib' \) -type f -print0)
[ "$NATIVE_COUNT" -gt 0 ] || { echo "no native modules found: the install did not fetch them" >&2; exit 1; }
echo "$NATIVE_COUNT native libraries, all $WANT_CPU"

# ...and loads and works with the Node.js we ship: a terminal runs a command, a database answers.
native_check() {
  [ "$CROSS" = 0 ] || return 0
  (cd "$PKG_DIR" && PATH="/usr/bin:/bin" "$NODE_DIR/bin/node" -e "
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    require('sqlite-vec').load(db);
    if (db.prepare('select 41 + 1 as n').get().n !== 42) throw new Error('better-sqlite3 gave a wrong answer');
    db.prepare('select vec_version() as v').get();
    const pty = require('node-pty');
    const term = pty.spawn('/bin/echo', ['pty-ok'], {});
    let out = '';
    term.onData((d) => { out += d; });
    term.onExit(({ exitCode }) => {
      if (exitCode !== 0 || !out.includes('pty-ok')) { console.error('node-pty did not run a command: ' + JSON.stringify(out)); process.exit(1); }
      console.log('native modules work ($1)');
    });
  ")
}
native_check "as installed"

# Source maps and type declarations of Crewly's dependencies (not of Crewly itself): only compilers and debuggers read them.
BEFORE="$(entry_count "$NPM_PREFIX")"
find "$PKG_DIR/node_modules" -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete
# node-pty carries its binaries for every system; keep this one's.
find "$PKG_DIR/node_modules/node-pty/prebuilds" -mindepth 1 -maxdepth 1 -type d ! -name "darwin-$ARCH" -exec rm -rf {} + 2>/dev/null || true
echo "  pruned $NPM_PREFIX: $BEFORE -> $(entry_count "$NPM_PREFIX") entries"
if [ "$CROSS" = 0 ]; then
  (cd "$PKG_DIR" && PATH="$NODE_DIR/bin:/usr/bin:/bin" "$NODE_DIR/bin/node" dist/cli/cli/src/index.js --version >/dev/null) || { echo "crewly --version fails after pruning" >&2; exit 1; }
fi
native_check "after pruning"
CREWLY_ENTRIES="$(entry_count "$NPM_PREFIX")"
pack_folder "$NPM_PREFIX" "$OUT/crewly.tar"
echo "crewly $CREWLY_INSTALLED"

echo "entries: node $NODE_ENTRIES, crewly $CREWLY_ENTRIES"
cat > "$OUT/manifest.json" <<JSON
{
  "node": "$NODE_VERSION",
  "jq": "$JQ_VERSION",
  "crewly": "$CREWLY_INSTALLED",
  "arch": "$ARCH",
  "entries": { "node": $NODE_ENTRIES, "crewly": $CREWLY_ENTRIES }
}
JSON
ls -lh "$OUT" | awk 'NR > 1 { printf "%-16s %8s\n", $9, $5 }'
