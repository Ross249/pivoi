#!/bin/sh
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
tools="$root/.cache/peek-tools"
mkdir -p "$tools"
jar="$tools/tla2tools.jar"
digest=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
if [ ! -f "$jar" ]; then
  curl -fsSL --retry 3 https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar -o "$jar.part"
  mv "$jar.part" "$jar"
fi
actual=$(node -e 'const fs=require("node:fs"),crypto=require("node:crypto");console.log(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$jar")
[ "$actual" = "$digest" ] || { echo "Invalid TLC checksum for $jar" >&2; exit 1; }

if [ -x "$tools/elan/bin/lake" ] || ! command -v lake >/dev/null 2>&1; then
  export ELAN_HOME="$tools/elan"
  if [ ! -x "$ELAN_HOME/bin/lake" ]; then
    curl -fsSL --retry 3 https://raw.githubusercontent.com/leanprover/elan/v4.1.2/elan-init.sh -o "$tools/elan-init.sh"
    sh "$tools/elan-init.sh" -y --no-modify-path --default-toolchain none
  fi
  PATH="$ELAN_HOME/bin:$PATH"
  export PATH
fi
cd "$root/verification/specs/lean"
export MATHLIB_NO_CACHE_ON_UPDATE=1
lake build +Cache.Main
lake env lean --run .lake/packages/mathlib/Cache/Main.lean get \
  Mathlib.Topology.MetricSpace.Pseudo.Defs Mathlib.Algebra.BigOperators.Field \
  Mathlib.Data.Real.Basic Mathlib.Algebra.Order.BigOperators.Group.Finset
