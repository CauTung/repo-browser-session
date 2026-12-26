#!/usr/bin/env bash
# sync-all-chrome-sh.sh — sync every repo's .browser/bin/chrome.sh to the latest
# template inside templates/chrome.sh without touching config.env, profile/,
# logs/, screenshots/, or running Chrome processes.
#
#   sync-all-chrome-sh.sh [--dry-run] [--set-headed] [root ...]
set -euo pipefail

DRY_RUN=0
SET_HEADED=0
ROOTS=()
for a in "$@"; do
  case "$a" in
    --dry-run|-n) DRY_RUN=1 ;;
    --set-headed) SET_HEADED=1 ;;
    -h|--help)
      sed -n '2,6p' "$0"
      exit 0
      ;;
    *) ROOTS+=("$a") ;;
  esac
done

if [ "${#ROOTS[@]}" -eq 0 ]; then
  if [ -n "${BROWSER_SYNC_ROOTS:-}" ]; then
    IFS=':' read -r -a ROOTS <<< "$BROWSER_SYNC_ROOTS"
  else
    [ -d /var/www/html ] && ROOTS+=(/var/www/html)
    ROOTS+=("$HOME")
  fi
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TEMPLATE="$SCRIPT_DIR/../templates/chrome.sh"
[ -f "$TEMPLATE" ] || { echo "Missing $TEMPLATE" >&2; exit 1; }
bash -n "$TEMPLATE"

hash_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

TEMPLATE_HASH="$(hash_of "$TEMPLATE")"

TOTAL=0
UPDATED=0
ALREADY_CURRENT=0
CONFIG_UPDATED=0
GITIGNORE_UPDATED=0
SEEN_REALPATHS="|"

while IFS= read -r f; do
  [ -n "$f" ] || continue
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  real="$(realpath "$f" 2>/dev/null || printf '%s' "$f")"
  case "$SEEN_REALPATHS" in
    *"|$real|"*) continue ;;
  esac
  SEEN_REALPATHS="${SEEN_REALPATHS}${real}|"

  TOTAL=$((TOTAL + 1))
  cur_hash="$(hash_of "$f")"
  if [ "$cur_hash" = "$TEMPLATE_HASH" ]; then
    ALREADY_CURRENT=$((ALREADY_CURRENT + 1))
  elif [ "$DRY_RUN" = 1 ]; then
    UPDATED=$((UPDATED + 1))
    echo "OUTDATED: $f (${cur_hash:0:8})"
  else
    install -m 755 "$TEMPLATE" "$f"
    bash -n "$f"
    new_hash="$(hash_of "$f")"
    if [ "$new_hash" != "$TEMPLATE_HASH" ]; then
      echo "ERROR: hash mismatch after update for $f" >&2
      exit 1
    fi
    UPDATED=$((UPDATED + 1))
    echo "UPDATED:  $f (was=${cur_hash:0:8})"
  fi

  browser_dir="$(cd "$(dirname "$f")/.." && pwd -P)"
  gi="$browser_dir/.gitignore"
  if [ -f "$gi" ] && ! grep -qE '^[[:space:]]*scratch/?[[:space:]]*$' "$gi"; then
    GITIGNORE_UPDATED=$((GITIGNORE_UPDATED + 1))
    if [ "$DRY_RUN" = 1 ]; then
      echo "GITIGNORE_OUTDATED: $gi (missing scratch/)"
    else
      printf '\nscratch/\n' >> "$gi"
      echo "GITIGNORE_UPDATED:  $gi (added scratch/)"
    fi
  fi

  if [ "$SET_HEADED" = 1 ]; then
    cfg="$browser_dir/config.env"
    if [ -f "$cfg" ] && grep -q '^BROWSER_HEADLESS=1[[:space:]]*$' "$cfg"; then
      CONFIG_UPDATED=$((CONFIG_UPDATED + 1))
      if [ "$DRY_RUN" = 1 ]; then
        echo "CONFIG_OUTDATED: $cfg (BROWSER_HEADLESS=1 -> 0)"
      else
        awk '{ if ($0 ~ /^BROWSER_HEADLESS=1[[:space:]]*$/) print "BROWSER_HEADLESS=0"; else print }' "$cfg" > "${cfg}.tmp"
        mv "${cfg}.tmp" "$cfg"
        echo "CONFIG_UPDATED:  $cfg (BROWSER_HEADLESS=1 -> 0)"
      fi
    fi
  fi
done < <(
  find "${ROOTS[@]}" -maxdepth 6 \
    \( -name node_modules -o -name .git -o -name vendor -o -path '*/.browser/profile' -o -name .cache -o -name .local -o -name .gemini -o -name .claude -o -name .codex -o -name .agents -o -name .Trash \) -prune \
    -o -type f -path "*/.browser/bin/chrome.sh" -print 2>/dev/null | LC_ALL=C sort
)

echo "---"
if [ "$DRY_RUN" = 1 ]; then
  echo "summary: total=$TOTAL outdated=$UPDATED already_current=$ALREADY_CURRENT config_updated=$CONFIG_UPDATED gitignore_updated=$GITIGNORE_UPDATED template_sha256=$TEMPLATE_HASH"
else
  echo "summary: total=$TOTAL updated=$UPDATED already_current=$ALREADY_CURRENT config_updated=$CONFIG_UPDATED gitignore_updated=$GITIGNORE_UPDATED template_sha256=$TEMPLATE_HASH"
fi
