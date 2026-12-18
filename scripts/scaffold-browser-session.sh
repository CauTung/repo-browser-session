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
port_claimed() {
  local p="$1" cfg
  for cfg in "$PARENT_DIR"/*/.browser/config.env "$PARENT_DIR"/*/*/.browser/config.env; do
    [ -f "$cfg" ] || continue
    [ "$cfg" = "$B/config.env" ] && continue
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

cat > "$B/bin/chrome.sh" <<'SCRIPT'
#!/usr/bin/env bash
# This repo's own Chrome session: one profile, one port, isolated from every other
# project on this machine. See ../README.md for the rules this enforces.
#
#   chrome.sh start | status | stop | cdp-url | front
#
# Default: runs a visible focus-safe window (non-headless) so you can inspect or solve gates.
# Headless (background) when requested: BROWSER_HEADLESS=1 chrome.sh start (or --headless)
# Linux virtual display (full non-headless Chrome, zero desktop interaction): --xvfb or BROWSER_XVFB=1
# Exit codes: 0 ok, 1 down / failed / cannot verify, 2 usage, 3 port held by someone else.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
_ENV_HEADLESS="${BROWSER_HEADLESS:-}"
_ENV_XVFB="${BROWSER_XVFB:-}"
_ENV_OZONE="${BROWSER_OZONE_PLATFORM:-}"
# shellcheck disable=SC1091
[ -f "$ROOT/config.env" ] && . "$ROOT/config.env"
[ -n "$_ENV_HEADLESS" ] && BROWSER_HEADLESS="$_ENV_HEADLESS"
[ -n "$_ENV_XVFB" ] && BROWSER_XVFB="$_ENV_XVFB"
[ -n "$_ENV_OZONE" ] && BROWSER_OZONE_PLATFORM="$_ENV_OZONE"
PORT="${BROWSER_CDP_PORT:-${BROWSER_PORT:?config.env is missing BROWSER_PORT}}"
CHROME="${BROWSER_CHROME:-${BROWSER_CHROME_PATH:?config.env is missing BROWSER_CHROME_PATH}}"
URL="${BROWSER_URL:-${BROWSER_START_URL:-about:blank}}"
LOG="$ROOT/logs/chrome.log"
READY_WAIT="${BROWSER_READY_WAIT:-20}"
LOCK_WAIT="${BROWSER_LOCK_WAIT:-90}"
LOCKDIR="$ROOT/logs/lock.$PORT"
TMPREC="$ROOT/logs/tmp-profile.$PORT"
XVFBREC="$ROOT/logs/xvfb.$PORT"

PROFILE="$ROOT/profile"; TMP_SESSION=0; TMP_PROFILE_DIR=""
# The session profile is ours alone. A throwaway profile is recorded per port, so a normal
# session and a throwaway session on another port run side by side and stop independently.
load_record() {
  PROFILE="$ROOT/profile"; TMP_SESSION=0; TMP_PROFILE_DIR=""
  [ -f "$TMPREC" ] || return 0
  local t; t="$(cat "$TMPREC" 2>/dev/null)"
  case "$t" in */browser-prof-*) if [ -d "$t" ]; then PROFILE="$t"; TMP_SESSION=1; TMP_PROFILE_DIR="$t"; fi ;; esac
}
load_record

cdp() { curl --noproxy '*' --fail --silent --max-time 2 --output /dev/null "http://127.0.0.1:$PORT/json/version"; }

# --- One start/stop at a time per port ----------------------------------------------
# mkdir is atomic on every OS (flock is missing on macOS). The lock records the holder's PID,
# so a lock left by a dead process is taken over. After the lock is taken, callers load the
# record and check the port again: what they saw before the lock may be stale.
LOCKED=0
acquire_lock() {
  local i holder
  mkdir -p "$ROOT/logs"
  for i in $(seq 1 $((LOCK_WAIT * 5))); do
    if mkdir "$LOCKDIR" 2>/dev/null; then printf '%s' "$$" > "$LOCKDIR/pid"; LOCKED=1; return 0; fi
    holder="$(cat "$LOCKDIR/pid" 2>/dev/null)"
    if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$LOCKDIR"; continue; fi
    sleep 0.2
  done
  echo "FAILED: another chrome.sh start/stop holds the lock for port $PORT (pid ${holder:-unknown}) for more than ${LOCK_WAIT}s." >&2
  return 1
}
release_lock() { [ "$LOCKED" = 1 ] && [ "$(cat "$LOCKDIR/pid" 2>/dev/null)" = "$$" ] && rm -rf "$LOCKDIR"; LOCKED=0; }
trap release_lock EXIT

# --- Port ownership ----------------------------------------------------------------
# A CDP answer proves nothing about who runs it. Ownership means: the PID that listens on the
# port runs the configured Chrome binary (the executable the OS reports for that PID, not
# argv[0]), with this session's exact --user-data-dir and the exact --remote-debugging-port.
# Only then do we attach or send signals.

args_of() { ps -p "$1" -o args= 2>/dev/null; }
has_flag() { case " $1 " in *" $2 "*) return 0 ;; esac; return 1; }

real_path() { # resolves symlinks; prints nothing when it cannot
  if command -v python3 >/dev/null 2>&1; then python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$1" 2>/dev/null
  else readlink -f -- "$1" 2>/dev/null; fi
}

# Executable the OS reports for a PID. Prints nothing when it cannot be read.
exe_of() {
  local x
  if [ -e "/proc/$1/exe" ]; then x="$(readlink "/proc/$1/exe" 2>/dev/null)"; printf '%s' "${x% (deleted)}"; return; fi
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -p "$1" -a -d txt -Fn 2>/dev/null | sed -n 's/^n//p' | head -1; return
  fi
  ps -p "$1" -o comm= 2>/dev/null
}

# Real binaries the configured Chrome may run as: itself, or (when it is a launcher script,
# such as /usr/bin/google-chrome on Linux) the chrome/chromium binary next to it.
CHROME_REAL=""; CHROME_ALT=""
resolve_chrome() {
  CHROME_REAL="$(real_path "$CHROME")"
  [ -n "$CHROME_REAL" ] || return 1
  if [ "$(head -c 2 "$CHROME_REAL" 2>/dev/null)" = "#!" ]; then
    local d; d="$(dirname -- "$CHROME_REAL")"
    for n in chrome chromium; do [ -x "$d/$n" ] && CHROME_ALT="$CHROME_ALT $(real_path "$d/$n")"; done
  fi
  return 0
}

# 0 = this PID is our session's Chrome, 1 = it is not, 2 = cannot tell.
is_session_main() {
  local a x n=0 real
  a="$(args_of "$1")"
  while [ -z "$a" ] && [ "$n" -lt 3 ]; do sleep 0.3; a="$(args_of "$1")"; n=$((n + 1)); done  # ps can miss a process that is starting or exiting
  [ -n "$a" ] || return 1
  has_flag "$a" "--remote-debugging-port=$PORT" && has_flag "$a" "--user-data-dir=$PROFILE" || return 1
  [ -n "$CHROME_REAL" ] || resolve_chrome || return 2
  x="$(exe_of "$1")"; [ -n "$x" ] || return 2
  real="$(real_path "$x")"; [ -n "$real" ] || return 2
  [ "$real" = "$CHROME_REAL" ] && return 0
  case " $CHROME_ALT " in *" $real "*) return 0 ;; esac
  return 1
}

is_pid_headless() {
  case " $(args_of "$1") " in *" --headless"*) return 0 ;; esac
  return 1
}

# Listener lookup. Sets LISTEN_STATE = free | busy | unknown, LISTEN_PIDS (may be empty when busy)
# and LISTEN_ERR. free means a tool confirmed that nothing listens; unknown means no tool could say.
listener_lookup() {
  LISTEN_STATE=unknown; LISTEN_PIDS=""; LISTEN_ERR=""
  local out err rc lsof_free=0 ss_checked=0
  if command -v lsof >/dev/null 2>&1; then
    err="$(mktemp "${TMPDIR:-/tmp}/lsof-err-XXXXXX")" || { LISTEN_ERR="cannot create a temp file"; return; }
    out="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -Fp 2>"$err")"; rc=$?
    LISTEN_ERR="$(head -c 200 "$err" | tr '\n' ' ')"; rm -f "$err"
    LISTEN_PIDS="$(printf '%s\n' "$out" | sed -n 's/^p//p' | sort -u | tr '\n' ' ')"
    if [ "$rc" -eq 0 ] && [ -n "$out" ]; then   # warnings on stderr do not cancel a listing
      LISTEN_STATE=busy; [ -n "$LISTEN_PIDS" ] && LISTEN_ERR="" || LISTEN_ERR="lsof listed a listener without a PID"
      return
    fi
    if [ "$rc" -eq 1 ] && [ -z "$LISTEN_ERR" ] && [ -z "$out" ]; then
      lsof_free=1
    else
      [ -n "$LISTEN_ERR" ] || LISTEN_ERR="lsof failed (exit $rc)"
    fi
  fi
  if command -v ss >/dev/null 2>&1; then
    ss_checked=1
    out="$(ss -ltnpH "sport = :$PORT" 2>&1)"; rc=$?
    if [ "$rc" -eq 0 ]; then
      if [ -z "$out" ]; then LISTEN_STATE=free; LISTEN_ERR=""; return; fi
      LISTEN_PIDS="$(printf '%s\n' "$out" | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | sort -u | tr '\n' ' ')"
      LISTEN_STATE=busy; LISTEN_ERR=""
      [ -n "$LISTEN_PIDS" ] || LISTEN_ERR="ss shows a listener without a PID"
      return
    fi
    LISTEN_ERR="${LISTEN_ERR:+$LISTEN_ERR; }ss failed: $(printf '%s' "$out" | head -c 120 | tr '\n' ' ')"
  fi
  if [ "$lsof_free" -eq 1 ] && [ "$ss_checked" -eq 0 ]; then
    LISTEN_STATE=free; LISTEN_ERR=""; return
  fi
  [ -n "$LISTEN_ERR" ] || LISTEN_ERR="neither lsof nor ss is available"
  LISTEN_STATE=unknown
}

# Sets OWNER_STATE = owned | foreign | free | unknown, plus OWNED_PIDS and FOREIGN_PID.
check_owner() {
  OWNER_STATE=free; OWNED_PIDS=""; FOREIGN_PID=""; OWNER_NOTE=""
  local p rc cdp_up=0
  listener_lookup
  if [ "$LISTEN_STATE" = free ] && cdp; then
    cdp_up=1
    # Chrome may have bound the port between listener_lookup and cdp; re-check before declaring foreign.
    sleep 0.1
    listener_lookup
  fi
  case "$LISTEN_STATE" in
    unknown) OWNER_STATE=unknown; OWNER_NOTE="$LISTEN_ERR"; return ;;
    free) [ "$cdp_up" = 1 ] && OWNER_STATE=foreign   # CDP answers but no tool names a listener: not ours
          return ;;
  esac
  if [ -z "$LISTEN_PIDS" ]; then OWNER_STATE=foreign; OWNER_NOTE="$LISTEN_ERR"; return; fi
  for p in $LISTEN_PIDS; do
    is_session_main "$p"; rc=$?
    case "$rc" in
      0) OWNED_PIDS="$OWNED_PIDS $p" ;;
      1) FOREIGN_PID="$p" ;;
      *) OWNER_STATE=unknown; OWNER_NOTE="cannot read the executable of pid $p"; return ;;
    esac
  done
  if [ -n "$FOREIGN_PID" ]; then OWNER_STATE=foreign
  elif [ -n "$OWNED_PIDS" ]; then OWNER_STATE=owned
  fi
}

# PIDs of this session's Chrome main processes, listening or still starting.
# Helpers are not listed: Chrome stops them with its main process.
session_mains() {
  local pid rest
  ps -eo pid=,args= | while read -r pid rest; do
    [ "$pid" = "$$" ] && continue
    has_flag "$rest" "--remote-debugging-port=$PORT" && has_flag "$rest" "--user-data-dir=$PROFILE" || continue
    is_session_main "$pid" && echo "$pid"
  done
}

say_conflict() {
  if [ -n "$FOREIGN_PID" ]; then
    echo "CONFLICT: port $PORT is held by pid $FOREIGN_PID, which is not this session's Chrome ($(args_of "$FOREIGN_PID" | cut -c1-120))." >&2
  else
    echo "CONFLICT: port $PORT is in use, but no verified Chrome of this session holds it (pid unknown${OWNER_NOTE:+: $OWNER_NOTE})." >&2
  fi
  echo "Pick another port: BROWSER_CDP_PORT=<free port> $0 ..." >&2
}

say_unknown() {
  echo "CANNOT VERIFY port $PORT: ${OWNER_NOTE:-unknown error}. Nothing was started, attached or signalled." >&2
}

# --- Launch ------------------------------------------------------------------------
# macOS only. A new Chrome instance activates itself once at launch even with open -g, so
# the launch path hands focus back to the app the user was in.
front_name() { lsappinfo info -only name "$(lsappinfo front)" 2>/dev/null | head -1 | sed -n 's/^"\([^"]*\)".*/\1/p'; }

# Flags for every launch: bind to loopback, run visible (focus-safe) by default
IS_HEADLESS="${BROWSER_HEADLESS:-0}"
IS_XVFB="${BROWSER_XVFB:-0}"
[ "$IS_XVFB" = 1 ] && IS_HEADLESS=0
for a in "$@"; do
  case "$a" in
    --headless) IS_HEADLESS=1; IS_XVFB=0 ;;
    --no-headless|--headed) IS_HEADLESS=0; IS_XVFB=0 ;;
    --xvfb) IS_HEADLESS=0; IS_XVFB=1 ;;
  esac
done

XVFB_DISPLAY=""
is_xvfb_running() {
  [ -f "$XVFBREC" ] || return 1
  local xpid xdisp args
  read -r xpid xdisp < "$XVFBREC" 2>/dev/null || return 1
  [ -n "$xpid" ] && [ -n "$xdisp" ] || return 1
  kill -0 "$xpid" 2>/dev/null || return 1
  args="$(args_of "$xpid")"
  case " $args " in
    *Xvfb*" $xdisp "*) printf '%s' "$xdisp"; return 0 ;;
  esac
  return 1
}

start_xvfb() {
  command -v Xvfb >/dev/null 2>&1 || { echo "FAILED: --xvfb requested but Xvfb is not installed" >&2; return 1; }
  local existing
  if existing="$(is_xvfb_running)"; then
    XVFB_DISPLAY="$existing"
    return 0
  fi
  rm -f "$XVFBREC"
  local d xpid i
  for d in $(seq 99 -1 50); do
    [ -e "/tmp/.X${d}-lock" ] && continue
    [ -e "/tmp/.X11-unix/X${d}" ] && continue
    mkdir -p "$ROOT/logs"
    nohup Xvfb ":${d}" -screen 0 1440x900x24 -nolisten tcp -ac >/dev/null 2>&1 &
    xpid=$!
    for i in $(seq 1 25); do
      kill -0 "$xpid" 2>/dev/null || break
      if [ -S "/tmp/.X11-unix/X${d}" ]; then
        printf '%s :%s\n' "$xpid" "$d" > "$XVFBREC"
        XVFB_DISPLAY=":$d"
        return 0
      fi
      sleep 0.2
    done
    kill "$xpid" 2>/dev/null || true
  done
  echo "FAILED: could not start Xvfb on displays :50-:99" >&2
  return 1
}

stop_xvfb() {
  [ -f "$XVFBREC" ] || return 0
  local xpid xdisp args i
  read -r xpid xdisp < "$XVFBREC" 2>/dev/null || { rm -f "$XVFBREC"; return 0; }
  if [ -n "$xpid" ] && [ -n "$xdisp" ] && kill -0 "$xpid" 2>/dev/null; then
    args="$(args_of "$xpid")"
    case " $args " in
      *Xvfb*" $xdisp "*)
        kill "$xpid" 2>/dev/null || true
        for i in $(seq 1 15); do
          kill -0 "$xpid" 2>/dev/null || break
          sleep 0.2
        done
        kill -0 "$xpid" 2>/dev/null && kill -9 "$xpid" 2>/dev/null || true ;;
    esac
  fi
  rm -f "$XVFBREC"
}

base_flags() {
  FLAGS=(--no-first-run --no-default-browser-check
    --remote-debugging-address=127.0.0.1 --remote-debugging-port="$PORT"
    --user-data-dir="$PROFILE"
    --disable-backgrounding-occluded-windows --disable-renderer-backgrounding
    --disable-background-timer-throttling
    --disable-gpu)
  if [ "$IS_HEADLESS" = 1 ]; then
    FLAGS+=(--headless=new)
  else
    FLAGS+=(--window-position="${BROWSER_WINDOW_POS:-40,40}" --window-size="${BROWSER_WINDOW_SIZE:-1100,800}")
    if [ "$IS_XVFB" = 1 ]; then
      FLAGS+=(--ozone-platform=x11)
    elif [ -n "${BROWSER_OZONE_PLATFORM:-}" ]; then
      FLAGS+=(--ozone-platform="$BROWSER_OZONE_PLATFORM")
    elif [ -n "${WAYLAND_DISPLAY:-}" ]; then
      # Native Wayland avoids XWayland click/input focus stealing under GNOME.
      FLAGS+=(--ozone-platform=wayland)
    elif [ -n "${DISPLAY:-}" ]; then
      FLAGS+=(--ozone-platform=x11)
    fi
  fi
  return 0
}

launch() {
  base_flags
  PREV_APP=""; [ "$(uname)" = Darwin ] && PREV_APP="$(front_name)"
  case "$(uname)" in
    Darwin)
      # macOS: open -g starts the app without bringing it to the front; -n allows a
      # second Chrome with its own profile. Headless has no window, so run it directly.
      local app="${CHROME%/Contents/MacOS/*}"
      if [ "$IS_HEADLESS" != 1 ] && [ "$app" != "$CHROME" ] && [ -d "$app" ]; then
        open -g -n -a "$app" --args "${FLAGS[@]}" "$URL" >"$LOG" 2>&1
        return
      fi ;;
  esac
  local -a RUN_CMD=("$CHROME" "${FLAGS[@]}" "$URL")
  if [ "$IS_XVFB" = 1 ]; then
    RUN_CMD=(env -u WAYLAND_DISPLAY "DISPLAY=$XVFB_DISPLAY" "$CHROME" "${FLAGS[@]}" "$URL")
  fi
  if command -v systemd-run >/dev/null 2>&1 && systemd-run --user --version >/dev/null 2>&1; then
    local unit_hash unit_name
    unit_hash="$(printf '%s' "$ROOT" | cksum | awk '{print $1}')"
    unit_name="chrome-${PORT}-${unit_hash}"
    systemctl --user reset-failed "${unit_name}.service" >/dev/null 2>&1 || true
    systemd-run --user --collect --unit="$unit_name" "${RUN_CMD[@]}" >"$LOG" 2>&1 || {
      nohup "${RUN_CMD[@]}" >"$LOG" 2>&1 &
      disown $! 2>/dev/null || true
    }
  else
    nohup "${RUN_CMD[@]}" >"$LOG" 2>&1 &
    disown $! 2>/dev/null || true
  fi
}

# Waits up to READY_WAIT seconds for a verified owner that answers CDP.
# Returns 0 ready, 3 someone else holds the port, 4 cannot verify, 1 timeout.
wait_ready() {
  local i
  for i in $(seq 1 "$READY_WAIT"); do
    check_owner
    case "$OWNER_STATE" in
      owned) cdp && return 0 ;;
      foreign) return 3 ;;
      unknown) return 4 ;;
    esac
    sleep 1
  done
  return 1
}

# TERM every verified main process of this session, then wait for them to exit.
# Returns 0 when none is left.
terminate_session() {
  local p i
  for p in $(session_mains); do is_session_main "$p" && kill "$p" 2>/dev/null; done
  for i in $(seq 1 15); do [ -z "$(session_mains)" ] && return 0; sleep 1; done
  return 1
}

# Removes the throwaway profile and record of THIS run, only after its Chrome has exited.
drop_tmp() {
  case "$TMP_PROFILE_DIR" in
    */browser-prof-*)
      if [ -n "$(session_mains)" ]; then echo "Kept $TMP_PROFILE_DIR: its Chrome is still running." >&2; return 1; fi
      [ -d "$TMP_PROFILE_DIR" ] && rm -rf "$TMP_PROFILE_DIR"
      [ "$(cat "$TMPREC" 2>/dev/null)" = "$TMP_PROFILE_DIR" ] && rm -f "$TMPREC" ;;
  esac
  return 0
}

fail_start() { # $1 = exit code; cleans only what this run launched and created
  [ "${LAUNCHED:-0}" = 1 ] && terminate_session
  [ "$IS_XVFB" = 1 ] && stop_xvfb
  [ "$TMP_SESSION" = 1 ] && [ "${MADE_TMP:-0}" = 1 ] && drop_tmp
  exit "$1"
}

case "${1:-status}" in
  cdp-url) echo "http://127.0.0.1:$PORT" ;;

  # Frontmost application, to prove a run did not take focus (macOS only).
  front)
    if command -v lsappinfo >/dev/null 2>&1; then front_name
    else echo "front is only supported on macOS" >&2; exit 2; fi ;;

  status)
    check_owner
    case "$OWNER_STATE" in
      unknown) say_unknown; exit 1 ;;
      foreign) say_conflict; exit 3 ;;
      owned)
        if cdp; then
          mode_label="visible"; first_pid=""; xdisp=""
          for first_pid in $OWNED_PIDS; do break; done
          if [ -n "$first_pid" ] && is_pid_headless "$first_pid"; then
            mode_label="headless"
          elif xdisp="$(is_xvfb_running)"; then
            mode_label="xvfb $xdisp"
          fi
          echo "up: CDP on $PORT ($mode_label), profile $PROFILE$([ "$TMP_SESSION" = 1 ] && echo ' (temporary)'), pid$OWNED_PIDS"; exit 0
        fi
        echo "starting: Chrome of this session holds $PORT but CDP is not ready" >&2; exit 1 ;;
    esac
    if [ -n "$(session_mains)" ]; then echo "starting: Chrome of this session is launching (no listener yet)" >&2; exit 1; fi
    echo "down"; exit 1 ;;

  start)
    acquire_lock || exit 1
    load_record            # state may have changed while we waited for the lock
    check_owner
    case "$OWNER_STATE" in
      unknown) say_unknown; exit 1 ;;
      foreign) say_conflict; exit 3 ;;
    esac
    BUSY=0; [ "$OWNER_STATE" = owned ] && BUSY=1
    [ -n "$(session_mains)" ] && BUSY=1
    MADE_TMP=0
    if [ "${BROWSER_TMP_PROFILE:-0}" = 1 ]; then
      if [ "$BUSY" = 1 ]; then
        echo "CONFLICT: port $PORT is busy (a session already runs here), so a clean throwaway profile cannot start on it." >&2
        echo "Run again with BROWSER_CDP_PORT=<free port> and use the same override for status, cdp-url and stop." >&2
        exit 3
      fi
      drop_tmp 2>/dev/null   # stale record of a dead throwaway session
      PROFILE="$(mktemp -d "${TMPDIR:-/tmp}/browser-prof-XXXXXX")" || { echo "FAILED: cannot create a throwaway profile" >&2; exit 1; }
      TMP_SESSION=1; TMP_PROFILE_DIR="$PROFILE"; MADE_TMP=1
      printf '%s' "$PROFILE" > "$TMPREC"
    else
      if [ "$BUSY" = 0 ] && [ "$TMP_SESSION" = 1 ]; then  # stale record of a dead throwaway session
        drop_tmp 2>/dev/null; load_record; PROFILE="$ROOT/profile"; TMP_SESSION=0; TMP_PROFILE_DIR=""
      fi
      # Reuse the running session (or switch headless/visible/xvfb mode if requested), keeping cookies/logins on disk.
      if [ "$OWNER_STATE" = owned ] && cdp; then
        FIRST_PID=""; CUR_MODE="visible"; REQ_MODE="visible"
        [ "$IS_HEADLESS" = 1 ] && REQ_MODE="headless"
        [ "$IS_XVFB" = 1 ] && REQ_MODE="xvfb"
        for FIRST_PID in $OWNED_PIDS; do break; done
        if [ -n "$FIRST_PID" ] && is_pid_headless "$FIRST_PID"; then
          CUR_MODE="headless"
        elif is_xvfb_running >/dev/null; then
          CUR_MODE="xvfb"
        fi
        if [ "$CUR_MODE" = "$REQ_MODE" ]; then
          echo "already up on $PORT (pid$OWNED_PIDS, $REQ_MODE)"
          exit 0
        fi
        echo "switching $PORT ($CUR_MODE -> $REQ_MODE)..."
        terminate_session || { echo "FAILED: could not stop existing session on $PORT to switch mode" >&2; exit 1; }
        stop_xvfb
        BUSY=0
      fi
    fi
    mkdir -p "$PROFILE" "$ROOT/logs"
    if [ "$BUSY" = 0 ] && [ "$IS_XVFB" = 1 ]; then
      start_xvfb || exit 1
    fi
    if [ "$BUSY" = 0 ] && [ "$(uname)" = Linux ] && [ "$IS_HEADLESS" != 1 ] && [ "$IS_XVFB" != 1 ]; then
      # Set GNOME focus-stealing prevention BEFORE launching so the new window obeys it.
      command -v gsettings >/dev/null 2>&1 && [ "$(gsettings get org.gnome.desktop.wm.preferences focus-new-windows 2>/dev/null)" != "'strict'" ] && gsettings set org.gnome.desktop.wm.preferences focus-new-windows 'strict' 2>/dev/null || true
    fi
    LAUNCHED=0
    if [ "$BUSY" = 0 ]; then launch; LAUNCHED=1; fi
    wait_ready; rc=$?
    case "$rc" in
      0)
        if [ -n "${PREV_APP:-}" ] && [ "$IS_HEADLESS" != 1 ]; then
          for _ in 1 2 3 4; do  # give focus back if the launch took it
            sleep 0.5; [ "$(front_name)" != "$PREV_APP" ] && open -a "$PREV_APP" >/dev/null 2>&1
          done
        fi
        STARTED_MODE="visible"
        [ "$IS_HEADLESS" = 1 ] && STARTED_MODE="headless"
        [ "$IS_XVFB" = 1 ] && STARTED_MODE="xvfb $XVFB_DISPLAY"
        echo "started on $PORT ($STARTED_MODE)"
        [ "$TMP_SESSION" = 1 ] && echo "temporary profile $PROFILE: use BROWSER_CDP_PORT=$PORT for status, cdp-url and stop"
        exit 0 ;;
      3) say_conflict; fail_start 3 ;;
      4) say_unknown; fail_start 1 ;;
      *) echo "FAILED: Chrome did not serve verified CDP on $PORT within ${READY_WAIT}s; see $LOG" >&2; fail_start 1 ;;
    esac ;;

  stop)
    acquire_lock || exit 1
    load_record
    check_owner
    case "$OWNER_STATE" in
      unknown) say_unknown; exit 1 ;;
      foreign) say_conflict; echo "No signal was sent." >&2; exit 3 ;;
    esac
    if [ "$OWNER_STATE" = free ]; then  # a tool confirmed nothing listens: no signal is sent
      stop_xvfb
      [ "$TMP_SESSION" = 1 ] && drop_tmp
      echo "not running"; exit 0
    fi
    for p in $OWNED_PIDS; do is_session_main "$p" && kill "$p" 2>/dev/null; done
    for _ in $(seq 1 15); do
      check_owner
      if [ "$OWNER_STATE" = free ] && [ -z "$(session_mains)" ]; then
        stop_xvfb
        [ "$TMP_SESSION" = 1 ] && drop_tmp
        echo "stopped"; exit 0
      fi
      [ "$OWNER_STATE" = foreign ] && { say_conflict; exit 3; }
      [ "$OWNER_STATE" = unknown ] && { say_unknown; exit 1; }
      sleep 1
    done
    echo "still running: pid $(session_mains | tr '\n' ' ')" >&2; exit 1 ;;

  *) echo "usage: $0 {start|status|stop|cdp-url|front}" >&2; exit 2 ;;
esac
SCRIPT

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

NAME="$(basename "$(cd "$REPO" && pwd)")"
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
