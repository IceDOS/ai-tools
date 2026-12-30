# Usage: agy.sh <real agy> [args...]. Keeps agy's data dir out of ~ with its hidden --gemini_dir flag.
agy=$1
shift
dir="${XDG_DATA_HOME:-$HOME/.local/share}/gemini"
# An ai-accounts account has its own home with its own .gemini.
if [ "${AI_ACCOUNT_ANTIGRAVITY:-default}" != default ] && [ -d "$HOME/.gemini" ]; then
  dir="$HOME/.gemini"
fi
[ -d "$dir" ] || mkdir -p "$dir"
# The status line and title scripts read agy's files from here.
export ICEDOS_GEMINI_DIR="$dir"
exec "$agy" --gemini_dir="$dir" "$@"
