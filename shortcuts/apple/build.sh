#!/usr/bin/env bash
# Build, patch, verify, and (on macOS) sign Apple Shortcuts for clip-worker.
#
# Usage:
#   ./build.sh               # Compile, patch, verify, and sign on macOS
#   ./build.sh --no-sign     # Compile, patch, and verify only (works on Linux / CI)
#   ./build.sh Send          # Only build sources matching 'Send'
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$HERE/source"
OUT="$HERE"

CHERRI_COMMIT="dc82114f346f"
CHERRI_REPO="github.com/electrikmilk/cherri"

DO_SIGN=1
FILTER=""

for arg in "$@"; do
    case "$arg" in
        --no-sign) DO_SIGN=0 ;;
        -h|--help) sed -n '2,8p' "${BASH_SOURCE[0]}"; exit 0 ;;
        *)         FILTER="$arg" ;;
    esac
done

export PATH="$HOME/go/bin:/usr/local/bin:$PATH"
PY="$(command -v python3)"
VERIFY_FAILED=0

if ! command -v cherri >/dev/null 2>&1; then
    cat >&2 <<EOF
Error: 'cherri' not found in PATH.
Install it with Go:
  go install ${CHERRI_REPO}@${CHERRI_COMMIT}
EOF
    exit 1
fi

if [ "$DO_SIGN" = "1" ] && ! command -v shortcuts >/dev/null 2>&1; then
    echo "Note: macOS 'shortcuts' CLI not found. Re-run with --no-sign on Linux, or run on macOS to sign." >&2
    exit 1
fi

build_one() {
    local src="$1"
    local name
    name="$(awk '/^#define name /{print $3; exit}' "$src")"
    if [ -z "$name" ]; then
        echo "Skipping ${src}: missing #define name" >&2
        return 0
    fi

    local unsigned="$SRC/${name}_unsigned.shortcut"
    local signed="$OUT/${name}.shortcut"

    echo "==> Building ${name}"
    (cd "$SRC" && cherri "$(basename "$src")" --skip-sign)

    if [ ! -f "$unsigned" ]; then
        echo "✗ Missing unsigned output: $unsigned" >&2
        return 1
    fi

    "$PY" "$SRC/inject_import_questions.py" "$src" "$unsigned"
    "$PY" "$SRC/patch_shortcut.py" "$unsigned"

    if ! "$PY" "$HERE/verify.py" "$src" "$unsigned"; then
        VERIFY_FAILED=1
        return 0
    fi

    if [ "$DO_SIGN" = "1" ]; then
        shortcuts sign -i "$unsigned" -o "$signed" --mode anyone
        echo "   ✓ Signed: $signed"
    fi
}

found=0
for src in "$SRC"/*.cherri; do
    [ -e "$src" ] || continue
    if [ -n "$FILTER" ]; then
        case "$src" in *"$FILTER"*) ;; *) continue ;; esac
    fi
    found=1
    build_one "$src"
done

[ "$found" = "1" ] || { echo "No .cherri sources matched '$FILTER'" >&2; exit 1; }

if [ "$VERIFY_FAILED" != "0" ]; then
    echo "Build finished with verification errors." >&2
    exit 1
fi

echo "Done."
