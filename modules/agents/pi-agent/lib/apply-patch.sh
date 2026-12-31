#!/usr/bin/env bash
# Usage: apply-patch.sh PATCH_BIN DIR NAME PATCH_FILE. All or nothing: a half-applied patch keeps its marker, so no later start would retry it.
run() { "$1" -s -p1 -d "$2" --forward --no-backup-if-mismatch -r - "${@:5}" <"$4" >&2; }

if ! run "$@" --dry-run || ! run "$@"; then
  echo "warning: failed to apply $3 to $2, left unpatched" >&2
fi
