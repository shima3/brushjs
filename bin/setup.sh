#!/bin/sh
# Installs the command brushjs from this clone, or installs it again:
#
#   sh bin/setup.sh
#
# It packs the clone and installs the package with npm install -g, so the
# command is a copy: it does not change with the clone, and it uses the
# addon of npm, not one built in brush/. (npm install -g . makes a link to
# the clone, which uses a built one first, also an old one.)
#
# It also removes the addon built in this clone when the source in brush/ is
# newer, as node bin/brushjs.js would go on using it. The rest of
# brush/target stays, so that npm run build-brush is quick.
#
# It never runs sudo by itself, and says so when it is needed.
#
# POSIX sh: macOS (bash 3.2 as sh), Linux (dash) and Git Bash on Windows.

cd "$(dirname "$0")/.." || exit 1

say() { printf '%s\n' "$*"; }
fail() { say "$*" >&2; exit 1; }

# 1. Node.js and npm.
need="BrushJS needs Node.js 22.15 or later, with npm (https://nodejs.org/en/download)."
command -v node > /dev/null 2>&1 || fail "$need There is no node command."
command -v npm > /dev/null 2>&1 || fail "$need There is no npm command."
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 15) ? 0 : 1)' \
  || fail "$need This one is $(node -v)."

tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# sudo may keep HOME (macOS does), and npm would leave files of root in the
# cache of the user, which a later npm without sudo may not write.
if [ "$(id -u)" = 0 ] && [ -n "$SUDO_USER" ]; then
  export npm_config_cache="$tmp/cache"
fi

# 2. Where npm puts it, and what is there now.
root=$(npm root -g) || exit 1
installed=$root/brushjs
version_in() { node -p 'JSON.parse(fs.readFileSync(process.argv[1])).version' "$1/package.json" 2> /dev/null; }
new=$(version_in .)
if [ -L "$installed" ]; then
  say "Installed now: a link to a clone, which a copy replaces"
elif [ -d "$installed" ]; then
  say "Installed now: brushjs $(version_in "$installed")"
fi

# npm fails halfway when it may not write there, as after a sudo npm install.
# The commands go to bin/ (on Windows, to the folder above it, which this
# checks as there is no bin/).
refuse() { fail "You may not write to $1. Run it with sudo: sudo sh bin/setup.sh"; }
prefix=$(npm prefix -g) || exit 1
for dir in "$root" "$prefix/bin"; do
  while [ ! -e "$dir" ] && [ "$dir" != "$(dirname "$dir")" ]; do dir=$(dirname "$dir"); done
  [ -w "$dir" ] || refuse "$dir"
done
if [ -d "$installed" ] && [ ! -L "$installed" ] && [ ! -w "$installed" ]; then refuse "$installed"; fi

# 3. Pack and install.
say "Installing brushjs $new in $root"
npm pack --silent --pack-destination "$tmp" > /dev/null || fail "npm pack failed."
npm install -g --no-audit --no-fund "$tmp/brushjs-$new.tgz" || fail "npm install failed."

# 4. What works.
got=$(node "$installed/bin/brushjs.js" --version) || fail "The installed brushjs does not run."
[ "$got" = "brushjs $new" ] || fail "The installed one says $got, not brushjs $new."
addon=$(cd "$installed" && node --input-type=module -e '
  const { loadBrush, brushAddonVersion } = await import("./src/brush.js");
  loadBrush();
  console.log(brushAddonVersion());' 2> /dev/null)
say ""
say "$got works."
if [ -n "$addon" ]; then
  say "The brush addon $addon works."
else
  say "There is no brush addon for this machine, so only JavaScript mode works (README.md, Building from source)."
fi

# 5. An old build in the clone. git gives a file that it changes the time of
#    the checkout, so what a pull changed is newer than a build before it.
for lib in libshljs_brush.dylib libshljs_brush.so shljs_brush.dll; do
  built=brush/target/release/$lib
  [ -f "$built" ] || continue
  if [ -n "$(find brush/src brush/Cargo.toml brush/Cargo.lock -type f -newer "$built")" ]; then
    rm -f "$built" && say "Removed $built, which was older than its source."
    [ -d node_modules/@shima3/shljs-brush ] || say "For the addon of npm in this clone, run npm ci."
  else
    say "Kept $built, which is up to date: node bin/brushjs.js in this clone uses it."
  fi
done

first=$(command -v brushjs)
if [ -z "$first" ]; then
  say "The command brushjs is not in PATH: npm puts commands in $prefix (bin/ in it, except on Windows)."
elif [ "$(brushjs --version 2> /dev/null)" != "$got" ]; then
  say "But $first comes first in PATH, and is another one."
fi
