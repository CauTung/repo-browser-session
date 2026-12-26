#!/usr/bin/env bash
# scaffold-browser-session.sh — give a repo its own isolated Chrome profile + CDP port.
#
#   scaffold-browser-session.sh [repo-dir] [--port N] [--url URL] [--chrome PATH] [--headed|--headless] [--force]
#
# Creates <repo>/.browser/{bin/chrome.sh,config.env,README.md,.gitignore,logs,screenshots}.
# Port, Chrome path and URL live in config.env, so no file is edited in place and the
# script needs no GNU-only tool (works on macOS and Linux). The profile directory is
# created by chrome.sh start and is git-ignored on purpose.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TEMPLATE_CHROME_SH="$SCRIPT_DIR/../templates/chrome.sh"

REPO="."
PORT=""
URL="http://127.0.0.1:4100/"
CHROME_BIN=""
DEFAULT_HEADLESS=0
FORCE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --port)     PORT="${2:?}"; shift 2 ;;
    --url)      URL="${2:?}"; shift 2 ;;
    --chrome)   CHROME_BIN="${2:?}"; shift 2 ;;
    --headed)   DEFAULT_HEADLESS=0; shift ;;
    --headless) DEFAULT_HEADLESS=1; shift ;;
    --force)  FORCE=1; shift ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) REPO="$1"; shift ;;
  esac
done

[ -f "$TEMPLATE_CHROME_SH" ] || { echo "scaffold: missing template $TEMPLATE_CHROME_SH" >&2; exit 1; }

# A worktree has a .git file, not a directory, so ask git instead of testing for .git/.
git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1 || { echo "scaffold: $REPO is not a git repo" >&2; exit 1; }
B="$REPO/.browser"
if [ -e "$B" ] && [ "$FORCE" != 1 ]; then
  echo "scaffold: $B already exists (use --force to overwrite bin/chrome.sh, config.env and README)" >&2
  exit 1
fi

detect_chrome() {
  local c
  for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
           "$HOME/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
           "/Applications/Chromium.app/Contents/MacOS/Chromium" \
           "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
           "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"; do
    [ -x "$c" ] && { printf '%s' "$c"; return 0; }
  done
  for c in google-chrome google-chrome-stable chromium chromium-browser; do
    command -v "$c" 2>/dev/null && return 0
  done
  return 1
}

if [ -z "$CHROME_BIN" ]; then
  CHROME_BIN="$(detect_chrome)" || { echo "scaffold: no Chrome/Chromium found; pass --chrome PATH" >&2; exit 1; }
fi
[ -x "$CHROME_BIN" ] || { echo "scaffold: Chrome is not executable: $CHROME_BIN" >&2; exit 1; }

port_free() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1 && return 1
  fi
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$1$" && return 1
  fi
  if command -v curl >/dev/null 2>&1; then
    curl --noproxy '*' --silent --max-time 1 "http://127.0.0.1:$1/json/version" >/dev/null 2>&1 && return 1
  fi
  return 0
}

REPO_ABS="$(cd "$REPO" && pwd -P)"
PARENT_DIR="$(dirname "$REPO_ABS")"
SELF_CFG="$REPO_ABS/.browser/config.env"
port_claimed() {
  local p="$1" cfg
  for cfg in "$PARENT_DIR"/*/.browser/config.env "$PARENT_DIR"/*/*/.browser/config.env; do
    [ -f "$cfg" ] || continue
    [ "$cfg" = "$SELF_CFG" ] && continue
    grep -qE "^[[:space:]]*BROWSER_(CDP_)?PORT=['\"]?${p}['\"]?([[:space:]]|$)" "$cfg" 2>/dev/null && return 0
  done
  return 1
}

PORT_START="${BROWSER_PORT_START:-9400}"
PORT_END="${BROWSER_PORT_END:-9499}"
if [ -z "$PORT" ]; then
  for p in $(seq "$PORT_START" "$PORT_END"); do
    if port_free "$p" && ! port_claimed "$p"; then PORT="$p"; break; fi
  done
  if [ -z "$PORT" ]; then
    for p in $(seq "$PORT_START" "$PORT_END"); do port_free "$p" && { PORT="$p"; break; }; done
  fi
fi
[ -n "$PORT" ] || { echo "scaffold: no free port in ${PORT_START}-${PORT_END}" >&2; exit 1; }

mkdir -p "$B/bin" "$B/logs" "$B/screenshots"
cp "$TEMPLATE_CHROME_SH" "$B/bin/chrome.sh"
chmod +x "$B/bin/chrome.sh"

{
  echo "# Written by scaffold-browser-session.sh. Safe to commit; it holds no secrets."
  printf 'BROWSER_PORT=%q\n' "$PORT"
  printf 'BROWSER_CHROME_PATH=%q\n' "$CHROME_BIN"
  printf 'BROWSER_START_URL=%q\n' "$URL"
  echo "BROWSER_HEADLESS=$DEFAULT_HEADLESS"
} > "$B/config.env"

cat > "$B/.gitignore" <<'GI'
# Never commit the browser profile: it holds live cookies, storage and tokens.
profile/
logs/
screenshots/
scratch/
GI

NAME="$(basename "$REPO_ABS")"
{
  echo "# $NAME browser session"
  echo
  echo "This project gets its **own** Chrome profile and CDP port, so a browser session here"
  echo "never mixes cookies, storage or tabs with any other project on this machine."
  echo
  echo "| Item | Value |"
  echo "|---|---|"
  echo "| Launcher | \`.browser/bin/chrome.sh\` |"
  echo "| Settings | \`.browser/config.env\` (port, Chrome path, start URL) |"
  echo "| Profile | \`.browser/profile\` (dedicated; **never** read, print, copy or commit it) |"
  echo "| CDP endpoint | \`http://127.0.0.1:$PORT\` |"
  echo "| App URL | \`$URL\` |"
  echo "| Logs | \`.browser/logs/chrome.log\` |"
  echo "| Driver | \`run-cdp-check.mjs\` or \`connectFocusSafe\` (\`cdp-connect.mjs\`) using shared \`~/.cache/repo-browser-session\` |"
  echo
  echo '```bash'
  echo ".browser/bin/chrome.sh start     # reuse the running session, or reopen the same profile (visible, no focus change)"
  echo ".browser/bin/chrome.sh status    # up / down; the PID on the port must be our Chrome and profile (exit 3 otherwise)"
  echo ".browser/bin/chrome.sh cdp-url   # http://127.0.0.1:$PORT"
  echo ".browser/bin/chrome.sh front     # macOS: frontmost app, to prove a run kept focus"
  echo ".browser/bin/chrome.sh stop      # graceful, only our instance"
  echo '```'
  echo
  echo 'Rules:'
  echo
  echo '- The session opens a **visible focus-safe window by default** (`BROWSER_HEADLESS=0`).'
  echo '  Use `BROWSER_HEADLESS=1 .browser/bin/chrome.sh start` or `--headless` when headless is wanted,'
  echo '  or `--xvfb` (`BROWSER_XVFB=1`, Linux) for full non-headless rendering inside an isolated virtual display.'
  echo '- Drive the one existing tab (`contexts()[0].pages()[0]`) via `run-cdp-check.mjs` or `connectFocusSafe`'
  echo '  (`cdp-connect.mjs`). Do not call raw `newPage()`, `setViewportSize()`, or `bringToFront()` on a'
  echo '  visible window, and do not reinstall `playwright-core` into `/tmp` or `scratch/`.'
  echo '- Never attach blindly to a live CDP port. `start`, `status` and `stop` verify that the PID'
  echo '  listening on the port is the configured Chrome with our exact `--user-data-dir` and'
  echo '  `--remote-debugging-port`. Exit `3` means another process holds the port: no attach, no signal.'
  echo '- Never kill an unrelated Chrome, never delete lock files, never run two processes on'
  echo '  the same profile.'
  echo '- Never expose CDP beyond `127.0.0.1`.'
  echo '- `browserExecuted: true` may only be returned after a real navigation plus real'
  echo '  interaction and assertions — never from static render, component inspection or'
  echo '  source reading.'
  echo '- `BROWSER_TMP_PROFILE=1` starts a clean throwaway profile, only on a free port. A busy port'
  echo '  exits 3. Use `BROWSER_CDP_PORT=<free port>` for `start`, `status`, `cdp-url` and `stop`;'
  echo '  `stop` removes only that session'"'"'s temp dir. A normal and a throwaway session can run together.'
  echo
  echo "Env overrides: \`BROWSER_CDP_PORT\`, \`BROWSER_URL\`, \`BROWSER_CHROME\`, \`BROWSER_HEADLESS=0|1\`,"
  echo "\`BROWSER_XVFB=1\` (Linux), \`BROWSER_OZONE_PLATFORM\` (wayland|x11), \`BROWSER_WINDOW_POS\` (default 40,40), \`BROWSER_WINDOW_SIZE\` (default 1100,800)."
} > "$B/README.md"

echo "scaffolded $B (port $PORT, chrome $CHROME_BIN, url $URL)"
echo "next: cd $REPO && .browser/bin/chrome.sh start && .browser/bin/chrome.sh status"
echo "commit: .browser/bin/chrome.sh .browser/config.env .browser/README.md .browser/.gitignore (profile/logs/screenshots stay ignored)"
