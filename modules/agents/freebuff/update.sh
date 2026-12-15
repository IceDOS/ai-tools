#!/usr/bin/env nix-shell
#! nix-shell -i bash -p curl git jq nix

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)"
CORE="${ICEDOS_CORE:-$REPO_ROOT/.icedos-core}"
[ -d "$CORE" ] || CORE="$REPO_ROOT/../core"
[ -f "$CORE/lib/update-lib.sh" ] || {
  echo "ERROR: core not found; set ICEDOS_CORE=/path/to/IceDOS/core" >&2
  exit 1
}
# shellcheck source=/dev/null
. "$CORE/lib/update-lib.sh"

PIN="$SCRIPT_DIR/source.json"

main() {
  banner "freebuff updater"

  # The npm launcher carries the sha256 of every release tarball, so nothing is downloaded.
  local meta version
  meta=$(curl -sf https://registry.npmjs.org/freebuff/latest) || error "npm registry unreachable"
  version=$(jq -r '.version // ""' <<<"$meta")
  info "  Latest: $version"

  if [ "$version" = "$(read_pin "$PIN" .version)" ]; then
    info "  Already up to date"
    return
  fi

  local x64 arm64
  x64=$(to_sri "$(jq -r '.binaryChecksums["linux-x64"] // ""' <<<"$meta")") || x64=""
  arm64=$(to_sri "$(jq -r '.binaryChecksums["linux-arm64"] // ""' <<<"$meta")") || arm64=""
  require_nonempty freebuff "$version" "$x64" "$arm64"

  jq -n --arg version "$version" --arg x64 "$x64" --arg arm64 "$arm64" \
    '{version: $version, hashes: {"x86_64-linux": $x64, "aarch64-linux": $arm64}}' | write_pin "$PIN"

  info "  Updated: $version"
}

main "$@"

echo ""
info "Done. Review changes with: git diff $SCRIPT_DIR"
