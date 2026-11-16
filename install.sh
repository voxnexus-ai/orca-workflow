#!/usr/bin/env bash
# Install the orca-feature-workflow and cross-model-review skills for Claude Code and/or Codex.
# Usage: ./install.sh [--claude] [--codex] [--dry-run] [--force]
#   Without --claude/--codex, installs for every agent CLI found on PATH.
#   Targets: ${CLAUDE_CONFIG_DIR:-~/.claude}/skills and ${CODEX_HOME:-~/.codex}/skills.
#   An existing skill directory is replaced only if this script installed it (marker file) or --force is given.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
marker=".installed-by-orca-workflow"
dry=0 force=0 agents=()
for arg in "$@"; do
  case "$arg" in
    --claude) agents+=(claude) ;;
    --codex) agents+=(codex) ;;
    --dry-run) dry=1 ;;
    --force) force=1 ;;
    -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done
if [ ${#agents[@]} -eq 0 ]; then
  command -v claude >/dev/null 2>&1 && agents+=(claude)
  command -v codex >/dev/null 2>&1 && agents+=(codex)
fi
[ ${#agents[@]} -gt 0 ] || { echo "Neither claude nor codex found on PATH; pass --claude or --codex." >&2; exit 1; }
command -v bun >/dev/null 2>&1 || echo "warning: bun not found on PATH; the workflow runner needs Bun >= 1.4." >&2

install_skill() { # <source dir> <target dir>
  local src="$1" dst="$2"
  if [ -e "$dst" ] && [ ! -e "$dst/$marker" ] && [ "$force" -eq 0 ]; then
    echo "skip: $dst exists and was not installed by this script (use --force to replace)" >&2
    return 1
  fi
  echo "install: $src -> $dst"
  [ "$dry" -eq 1 ] && return 0
  mkdir -p "$(dirname "$dst")"
  local tmp="$dst.tmp-install.$$"
  mkdir "$tmp"
  (cd "$src" && tar --exclude=./tests -cf - .) | (cd "$tmp" && tar -xf -)
  touch "$tmp/$marker"
  if [ -e "$dst" ]; then mv "$dst" "$dst.old-install.$$"; fi
  mv "$tmp" "$dst"
  if [ -e "$dst.old-install.$$" ]; then rm -r "$dst.old-install.$$"; fi
}

status=0
for agent in "${agents[@]}"; do
  case "$agent" in
    claude) root="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills" ;;
    codex) root="${CODEX_HOME:-$HOME/.codex}/skills" ;;
  esac
  install_skill "$here/skills/orca-feature-workflow" "$root/orca-feature-workflow" || status=1
  install_skill "$here/skills/cross-model-review/$agent" "$root/cross-model-review" || status=1
done
[ "$dry" -eq 1 ] && echo "(dry run: nothing written)"
exit "$status"
