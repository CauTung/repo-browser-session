---
name: repo-browser-session
description: "Starts, verifies and drives a repository's own isolated Chrome (dedicated profile and CDP port under .browser/), so UI checks never share cookies or tabs with another project. Use when a task needs the running app in a browser: click-through verification, screenshots, DOM or console assertions on a local build, or giving a new repo its own test browser. Vietnamese triggers include mở browser test, chạy chrome để test UI, kiểm tra giao diện thật. Do not use for the user's own logged-in browser or read-only static code review."
---

# Repo Browser Session

Each project gets its own Chrome process, profile directory and CDP port under
`<repo>/.browser/`. Test state (cookies, storage, tabs) never mixes with another
project, and the agent never drives the user's own browser.

## Scope and routing

- **Use** to start/verify/stop a repo's Chrome, then drive the running app over CDP.
- **Not** for the user's own logged-in browser session or read-only static code review (do not launch a browser just to "look around").

## Discover before launching

1. Look for `<repo>/.browser/bin/chrome.sh` and read `<repo>/.browser/README.md`.
   Use that repo's documented port and URL — never invent them.
2. If `.browser/` is missing, scaffold it (below). A bare
   `google-chrome --remote-debugging-port=N` is how profile and port collisions start.
3. Known instances: `~/work/autoviihde/migrato` on `9333`; `~/work/odoo-shopify-app`
   on `9222` (its handover runbook); `shopify_app_store_pulse` has ad-hoc scripts only.

## Contract

```bash
.browser/bin/chrome.sh start     # reuses the running session or reopens the same profile
.browser/bin/chrome.sh status    # up/down and proves the process holds OUR profile
.browser/bin/chrome.sh cdp-url   # http://127.0.0.1:<port>
.browser/bin/chrome.sh front     # macOS: frontmost app, to prove a run kept focus
.browser/bin/chrome.sh stop      # graceful, our instance only
```

The session opens a **visible (focus-safe) window by default** (`BROWSER_HEADLESS=0`).
Use `BROWSER_HEADLESS=1 .browser/bin/chrome.sh start` (or `--headless`) for headless mode, or `.browser/bin/chrome.sh start --xvfb` (`BROWSER_XVFB=1`, Linux) for full non-headless rendering inside an isolated virtual display.

Exit codes: `0` ok, `1` down, failed or unverifiable, `2` bad usage, `3` port held by another process.

## Rules that are not negotiable

1. Never read, print, copy or commit `.browser/profile` — it holds live cookies and
   tokens. `.browser/.gitignore` covers `profile/`, `logs/`, `screenshots/`.
2. Never attach to a live CDP port without `status`. `start`, `status` and `stop`
   verify that the PID listening on the port is the configured Chrome with our exact
   `--user-data-dir` and `--remote-debugging-port`; a `/json/version` answer proves
   nothing about ownership. Exit `3` means another process holds the port: choose
   another port, never signal that process. If ownership cannot be verified, they fail.
3. Never run two processes on one profile, delete `SingletonLock`, or `pkill chrome`.
4. Bind to `127.0.0.1` only (`--remote-debugging-address=127.0.0.1`).
5. `browserExecuted: true` is only honest after a real navigation plus a real
   interaction plus assertions. Static render, component inspection or reading
   source is not a UI test — report it as not exercised.
6. `BROWSER_TMP_PROFILE=1` gives a clean throwaway profile, only on a free port: a busy
   port exits `3`. Use `BROWSER_CDP_PORT=<free port>` for `start`, `status`, `cdp-url`
   and `stop`; `stop` removes only that session's temp dir.
7. Never take focus from the user's desktop. Start Chrome only with `chrome.sh`
   (macOS: `open -g`, then it hands focus back; Linux Wayland: `--ozone-platform=wayland`
   by default, or `--xvfb` for an isolated Xvfb display). Drive the one existing tab,
   `contexts()[0].pages()[0]`; never call `bringToFront()`, `setViewportSize()` or
   `newPage()` on a visible window (`run-cdp-check.mjs` applies focus-safe guards
   automatically — replacing `setViewportSize` with `Emulation.setDeviceMetricsOverride`,
   using `Target.createTarget({ background: true })`, enabling
   `Emulation.setFocusEmulationEnabled`, neutralizing `window.focus`, and guarding
   `bringToFront()`; pass `--allow-focus` or `BROWSER_FOCUS=1` only when focus is
   explicitly needed). After a run on macOS, `chrome.sh front` must print the same app
   as before. Details and measurements:
   [CDP driver](references/cdp-driver.md#never-steal-the-users-window-focus).
8. Exit Preview Themes & Clean Session for Live/Production: Because `.browser/profile` is
   persistent, preview session cookies (e.g., Shopify `preview_theme_id`, Next.js draft mode,
   CMS preview tokens) remain active across navigations. **Recommended primary method for
   Live/Production checks:** start an isolated throwaway profile on a free port via
   `BROWSER_TMP_PROFILE=1 BROWSER_CDP_PORT=<free-port> .browser/bin/chrome.sh start` so
   your persistent `.browser/profile` keeps its Shopify/BigCommerce login, storefront password,
   and `cf_clearance` cookies intact. **Do NOT call blanket `ctx.clearCookies()`** on the
   persistent `.browser/profile` (or if you must clear preview state there, exit preview via UI
   or remove only the specific preview cookie). Every Live/Production check MUST still assert
   the runtime environment is live (e.g., `window.Shopify?.theme?.role === "main"` and no
   `#PBarNextFrameWrapper`). Hiding preview bars via CSS during Live checks is strictly
   forbidden.

## Drive it & Evidence Routing

Load [CDP driver](references/cdp-driver.md) when writing the driver code.
- **Default (`run-cdp-check.mjs`)**: Use `scripts/run-cdp-check.mjs` (supports `--eval <code>` for quick inline interactions and `--check <file.mjs|->` for multi-step flows). It auto-resolves the shared `playwright-core` cache (`~/.cache/repo-browser-session`) and enforces focus-safe guards + fast minimized-window checks automatically.
- **Standalone Node scripts (`cdp-connect.mjs`)**: Import `connectFocusSafe` from `~/.gemini/config/skills/repo-browser-session/scripts/cdp-connect.mjs`. Never write raw `chromium.connectOverCDP()` + `setViewportSize`/`newPage`/`bringToFront` loops on a headed window, and never reinstall `playwright-core` into `/tmp` or `scratch/` (if the shared cache is missing, install once via `mkdir -p ~/.cache/repo-browser-session && pnpm --dir ~/.cache/repo-browser-session add playwright-core`).

### Fast Low-Token Runner & Shopify/BigCommerce Remote Flow
- Prefer `scripts/run-cdp-check.mjs` (in this skill directory) over multi-turn DevTools MCP
  `take_snapshot` loops: it executes navigation, gates, `--viewports desktop,mobile`,
  `--block-3p`, inline `--expect` / `--inspect` / `--assert-no-overflow`, `--clip`,
  `--format jpeg`, `--eval <code>`, custom `--check <file|->` flows, and screenshot
  capture with focus-safe CDP guards active by default (opt out via `--allow-focus` /
  `BROWSER_FOCUS=1`), then prints one compact JSON line (`PASS`, `FAIL`,
  `NEEDS_MANUAL_ACTION`, or `DIRTY_PREVIEW_SESSION`).
- For remote Shopify/BigCommerce stores behind storefront passwords, Admin login,
  `preview-code`, or Cloudflare challenges, ensure `.browser/` is in visible (focus-safe)
  mode (default `BROWSER_HEADLESS=0`; if started `--headless`, run
  `.browser/bin/chrome.sh start --headed` to switch back while keeping `.browser/profile`),
  let the user solve login/CAPTCHA once in that window, and re-run. If
  `run-cdp-check.mjs` exits `2` (`NEEDS_MANUAL_ACTION`), stop retrying immediately and ask
  the user to complete the manual step in the visible `.browser/` window.

### Evidence Location Contract (Integration with `/process-task`)
- **When running inside a task**: MANDATORY to route screenshots directly to `tasks/<TASK_DIR>/evidence/screenshots/r<round>_<ac>_<viewport>.png` (e.g. `r1_ac1_mobile_375.png`, `r1_ac1_desktop_1440.png`) so they integrate into `03_verification_and_handover.md` and are preserved across git/chat context.
- **When running outside any task (scratch/standalone)**: Save to `.browser/screenshots/`.

## New repo — scaffold

```bash
# path is relative to this skill's folder
scripts/scaffold-browser-session.sh <repo-dir> --port 9401 --url http://127.0.0.1:4100/
```

Creates `.browser/{bin/chrome.sh,config.env,README.md,.gitignore,logs,screenshots}`,
finds Chrome (macOS, Linux) and picks a free port when `--port` is omitted. It works on
macOS and Linux and in git worktrees. Commit **only** `bin/chrome.sh`, `config.env`,
`README.md` and `.gitignore`; the profile stays ignored.

## Verify before claiming a UI result

1. `chrome.sh status` exits `0` (not just "a port answered").
2. Screenshot or assertion output exists inside the repo and came from this run.
3. Any console error or failed request during the flow is reported as a failure, not
   omitted.
4. The app server itself was running; this skill owns the browser only.
