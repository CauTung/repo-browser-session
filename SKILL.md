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
3. Override port/URL/cache via `BROWSER_CDP_PORT`, `CDP_URL`, `APP_URL`, or `REPO_BROWSER_CACHE_DIR` (when unset, drivers auto-read `<cwd>/.browser/config.env`).

## Contract

```bash
.browser/bin/chrome.sh start     # reuses the running session or reopens the same profile
.browser/bin/chrome.sh status    # up/down and proves the process holds OUR profile
.browser/bin/chrome.sh cdp-url   # http://127.0.0.1:<port>
.browser/bin/chrome.sh front     # macOS: frontmost app, to prove a run kept focus
.browser/bin/chrome.sh stop      # graceful, our instance only
```

The session opens a **visible (focus-safe, audio-muted) window by default** (`BROWSER_HEADLESS=0`, `BROWSER_MUTE=1`; set `BROWSER_MUTE=0` to allow audio).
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
7. Never take focus from the user's desktop. Start Chrome only with `chrome.sh` (`open -g` on macOS; `--ozone-platform=wayland` or `--xvfb` on Linux). Drive `contexts()[0].pages()[0]`; never call `bringToFront()`, `setViewportSize()`, or `newPage()` on a visible window (`run-cdp-check.mjs` and `connectFocusSafe` enforce focus-safe CDP overrides automatically unless `--allow-focus` / `BROWSER_FOCUS=1`). Verify macOS focus via `chrome.sh front`; see [CDP driver](references/cdp-driver.md#never-steal-the-users-window-focus).
8. Exit Preview Themes & Clean Session for Live/Production: Persistent `.browser/profile` keeps preview cookies (`preview_theme_id`, draft tokens). For Live/Production checks, launch an isolated throwaway profile (`BROWSER_TMP_PROFILE=1 BROWSER_CDP_PORT=<free-port> .browser/bin/chrome.sh start`) so `.browser/profile` keeps its logins/`cf_clearance`. **Never** call blanket `ctx.clearCookies()` on `.browser/profile`. Every Live check MUST assert live runtime (`window.Shopify?.theme?.role === "main"` and no `#PBarNextFrameWrapper`); hiding preview bars via CSS during Live checks is forbidden.

## Drive it & Evidence Routing

Load [CDP driver](references/cdp-driver.md) when writing driver code.
- **Default (`run-cdp-check.mjs`)**: Run `scripts/run-cdp-check.mjs` — defaults to the **zero-Playwright native WebSocket pure-CDP fast path** (`--engine auto|cdp|playwright`; lazy-loads `playwright-core` only for `--check`/`--eval`). Supports `--steps <json>` / `--steps-file <path|->` declarative batches, `--tab <name|id>` / `--new-tab` isolated background tabs (per-tab `snapshot.<port>.<tab>.json` state), `--clear-site-data <origin>` per-origin reset, `--viewports desktop,mobile`, `--block-3p`, `--expect`, `--inspect`, `--assert-actionable`, `--assert-no-overflow`, `--snapshot [--snapshot-full|--snapshot-scope|--snapshot-depth|--snapshot-max-lines|--no-modal-scope]`, `--diff-snapshot [--baseline <file>]`, `--annotate`, `--task-dir <dir>`, `--receipt-out <file>` (with `hostFacts`: `engine`, `durationMs`, `visitedOrigins`, `blockedOrigins`, `screenshotSha256`), `--live`, `--timeout <ms>`, `--doctor [--bootstrap]`. Scrubs Bearer/Basic/JWT/sensitive query tokens from errors and URLs, blocks payment/vault/IdP origins (exit `2`, opt out via `--allow-payment-page` / `--allow-login-page`), checks `chrome.sh` template drift on `--doctor`, and emits one JSON line (`PASS`, `FAIL`, `NEEDS_MANUAL_ACTION`, or `DIRTY_PREVIEW_SESSION`).
- **Zero-Playwright Core (`scripts/core.mjs`) & Standalone Node (`cdp-connect.mjs`)**: Reusable pure-CDP primitives (`repo-browser-session/core`: `connectRawCdp`, `executeSteps`, `waitForPaint`, `clearSiteData`, `scrubUrl`/`scrubSecrets`, `captureA11ySnapshot`, `createRefHelpers`, `diffSnapshots`, `withAnnotatedOverlay`, `captureGateSnapshot`, `checkSelectorActionability`) work on any `{ send }` WebSocket client (e.g. `process-task`). Import `connectFocusSafe` + `assertNoAuthChallenge` from `scripts/cdp-connect.mjs` when using Playwright; never write raw `connectOverCDP()` + `setViewportSize`/`newPage`/`bringToFront`, and never reinstall `playwright-core` into `/tmp` or `scratch/` (`--doctor --bootstrap` or `REPO_BROWSER_AUTO_BOOTSTRAP=1` if missing).
- **Subagent & Exploratory Flow Pattern**: For multi-step UI exploration, delegate to a lightweight `flash` subagent running `run-cdp-check.mjs --steps ...` so DOM snapshots and screenshots stay out of the main conversation context and return a compact JSON summary.
- **Remote Login / Payment / CAPTCHA Gate**: Ensure `.browser/` is visible (`BROWSER_HEADLESS=0` or `chrome.sh start --headed`). If `run-cdp-check.mjs` or `assertNoAuthChallenge()` exits `2` (`NEEDS_MANUAL_ACTION`), stop retrying immediately and ask the user to complete login/payment/CAPTCHA once in that window.

### Bulk Admin / CMS & Multi-Step Flows
- **File-first (no repeated `node - <<'EOF'`)**: Save any `>1`-step or bulk script to `.browser/scratch/<job>.mjs` (auto-gitignored) or `$TMPDIR/<job>.mjs` (or `--check <file>`) and patch in place instead of re-emitting inline heredocs.
- **Fail-fast probe timeouts**: Set `page.setDefaultTimeout(6000)` (or `connectFocusSafe(cdpUrl, { defaultTimeout: 6000 })`) when probing Polaris/Shadow DOM/iframe selectors so misses fail in seconds instead of hanging 30s as background tasks.
- **Auth/challenge guard**: Call `await assertNoAuthChallenge({ throwOnBlock: true })` inside `runBatch` (or `await assertNoAuthChallenge()` in scripts) so `challenges/user_verification`, `/login`, or Cloudflare halts immediately with exit code `2`.
- **Resilient paced batch (`runBatch`)**: Import `runBatch` from `scripts/cdp-connect.mjs` (`pilot: true` for 1 item first, `checkpoint.json`, `try/catch` + 1 retry, 1-line JSON summary). When a clean same-origin `fetch`/GraphQL endpoint is observed during the pilot Save, replay the remaining items via paced `fetch` inside the authenticated tab. **Keep `concurrency: 1` with `delayMs`/`jitterMs` (default `500ms + 0–400ms` jitter)** — never burst mutations without delay, or Google/Chrome/Cloudflare/Shopify Admin will trigger `429` or `user_verification` blocks.

### Evidence & Scratch Location
- **Default**: Save screenshots to `.browser/screenshots/` (or override via `BROWSER_SCREENSHOT_DIR`).
- **Task-folder convention** (when `tasks/<TASK_DIR>/` is used): Screenshots route automatically to `tasks/<TASK_DIR>/evidence/screenshots/` (`TASK_DIR` env or single task dir).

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
