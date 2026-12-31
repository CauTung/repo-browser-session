# Driving the repo browser over CDP

Load this when writing or reviewing the driver code. The repo's `chrome.sh` owns the
browser; these tools only attach.

**Mandatory rules for Node driver code:**
- **Never** reinstall `playwright-core` into `/tmp/*` or `scratch/*`. Always reuse the shared cache (`~/.cache/repo-browser-session`), which both `run-cdp-check.mjs` and `cdp-connect.mjs` resolve automatically.
- **Never** call raw `chromium.connectOverCDP()` + `page.setViewportSize()`, `ctx.newPage()`, or `page.bringToFront()` on a visible window. Use Section 1 (`run-cdp-check.mjs`) or Section 2 (`connectFocusSafe`).

## 1. Fast low-token runner (`run-cdp-check.mjs`) — Preferred

Prefer `scripts/run-cdp-check.mjs` (in this skill's `scripts/` folder) over ad-hoc inline `node -e` scripts or step-by-step DevTools MCP `take_snapshot` loops. One script execution handles navigation, gates, multi-viewport layout checks (`Emulation.setDeviceMetricsOverride`), inline `--eval` or `--check <file|->` interactions, focus-safe guards, minimized-window fail-fast checks, and screenshot capture, outputting one compact JSON line (~200–400 tokens).

- **One-time shared `playwright-core` cache** (no per-repo reinstall, no Chromium download):
  `mkdir -p ~/.cache/repo-browser-session && pnpm --dir ~/.cache/repo-browser-session add playwright-core`
- **Local-first rule:** Verify UI changes on `shopify theme dev` (`http://127.0.0.1:9292`) or BigCommerce Stencil CLI (`http://localhost:3000`) before remote preview/staging whenever possible to avoid Cloudflare/CAPTCHA friction.
- **Remote login / preview code / CAPTCHA flow:**
  1. Ensure the repo's persistent session is in visible (focus-safe) mode (default `BROWSER_HEADLESS=0`; if currently headless, run `BROWSER_HEADLESS=0 .browser/bin/chrome.sh start` or `.browser/bin/chrome.sh start --headed` to switch modes while keeping `.browser/profile`).
  2. Have the user complete storefront password, Admin login, BigCommerce preview code, or any CAPTCHA once in that `.browser/` window so cookies stay in `.browser/profile`.
  3. Re-run `run-cdp-check.mjs`. If it exits `2` (`NEEDS_MANUAL_ACTION`), stop retrying immediately and ask the user to complete the manual gate in the visible `.browser/` window.

Example invocations:

```bash
# Auto-locate skill dir (Gemini default -> Claude -> Codex -> .agents; or set REPO_BROWSER_SKILL_DIR)
for d in "$REPO_BROWSER_SKILL_DIR" .gemini/skills/repo-browser-session .claude/skills/repo-browser-session .codex/skills/repo-browser-session .agents/skills/repo-browser-session "$HOME/.gemini/config/skills/repo-browser-session" "$HOME/.gemini/antigravity/skills/repo-browser-session" "$HOME/.claude/skills/repo-browser-session" "$HOME/.codex/skills/repo-browser-session" "$HOME/.agents/skills/repo-browser-session"; do
  [ -n "$d" ] && [ -f "$d/scripts/run-cdp-check.mjs" ] && { SKILL_DIR="$d"; break; }
done

# Multi-viewport + inline selector assertions + no-overflow + 3P script blocker + compact JPEG
node "$SKILL_DIR/scripts/run-cdp-check.mjs" \
  --url https://store.example.com/products/demo \
  --viewports desktop,mobile --assert-no-overflow --block-3p \
  --expect 'form[action*="/cart/add"]' --inspect '.product__title' \
  --screenshot r1_ac1.jpg --format jpeg --quality 80

# Quick inline interaction + screenshot without writing a separate script
node "$SKILL_DIR/scripts/run-cdp-check.mjs" \
  --url http://127.0.0.1:9292/products/demo \
  --eval "await page.click('button[name=add]'); await page.waitForSelector('.cart-drawer.is-open'); return { ok: true };" \
  --viewports desktop,mobile --screenshot r1_atc.png

# Live/Production gate on a clean throwaway session (keeps .browser/profile logins intact)
BROWSER_TMP_PROFILE=1 BROWSER_CDP_PORT=9499 .browser/bin/chrome.sh start
node "$SKILL_DIR/scripts/run-cdp-check.mjs" \
  --cdp http://127.0.0.1:9499 --url https://store.example.com/ --live --clip '.site-header' --screenshot r1_live_header.png

# Custom multi-step flow module from file or stdin ('-') exporting default/run({ page, ctx, cdp, setViewport, evidenceDir, assertNoAuthChallenge, captureSnapshot, ref, clickRef, fillRef, checkActionability, args })
node "$SKILL_DIR/scripts/run-cdp-check.mjs" \
  --url https://store.example.com/products/demo --check ./tmp/atc-flow.mjs

# Compact pure-CDP A11y snapshot with @eN refs (Shadow DOM & topmost modal aware) + annotated screenshot
node "$SKILL_DIR/scripts/run-cdp-check.mjs" \
  --url https://store.example.com/products/demo --snapshot --annotate --screenshot r1_annotated.jpg --format jpeg

# Single-shot ref interaction + before/after snapshot diff (ignores pure [ref=eN] renumbering)
node "$SKILL_DIR/scripts/run-cdp-check.mjs" \
  --eval "await clickRef('@e1');" --diff-snapshot

# Strict actionability check (fails if visible target is disabled or occluded by banner/overlay)
node "$SKILL_DIR/scripts/run-cdp-check.mjs" \
  --url https://store.example.com/products/demo --expect 'button[name=add]' --assert-actionable

# Multi-step declarative batch over pure-CDP fast path (no Playwright cold-start)
node "$SKILL_DIR/scripts/run-cdp-check.mjs" \
  --url http://127.0.0.1:9292/products/demo \
  --steps '[{"fill":["#email","qa.test@example.com"]},{"click":"button[type=submit]"},{"waitFor":".saved"}]' \
  --diff-snapshot --viewports desktop,mobile --screenshot r1_steps.jpg --format jpeg

# Parallel isolated background tabs (separate targetId & snapshot.<port>.<tab>.json state)
node "$SKILL_DIR/scripts/run-cdp-check.mjs" --tab desktop --url http://127.0.0.1:9292/ --snapshot
node "$SKILL_DIR/scripts/run-cdp-check.mjs" --tab cart --clear-site-data http://127.0.0.1:9292 --url http://127.0.0.1:9292/cart --snapshot

# Multi-task routing + machine receipt file with hostFacts (engine, durationMs, visitedOrigins, screenshotSha256)
node "$SKILL_DIR/scripts/run-cdp-check.mjs" \
  --url https://store.example.com/products/demo --task-dir PROJ-123 \
  --receipt-out tasks/PROJ-123/evidence/.probes/rbs_check.json --snapshot --screenshot r1_check.png
```

For zero-Playwright raw WebSocket CDP clients (including `process-task`'s `_cdp_helper.js`), import directly from `scripts/core.mjs` (`package.json` export `repo-browser-session/core`): `connectRawCdp`, `executeSteps`, `waitForPaint`, `clearSiteData`, `scrubUrl`, `scrubSecrets`, `captureA11ySnapshot(cdp, opts)`, `createRefHelpers({ cdp, cdpUrl, cwd, tabKey })`, `withAnnotatedOverlay(cdp, refs, fn, opts)`, `captureGateSnapshot(cdp)`, `checkSelectorActionability(cdp, selector, opts)`.

- **Fast exploratory subagent pattern:** For multi-step UI exploration, delegate to a lightweight `flash` subagent running `run-cdp-check.mjs --steps ...` so verbose snapshots and screenshots stay in an isolated context and only the compact JSON summary returns to the main conversation.
- **Audio & safety defaults:** `chrome.sh` launches with `--mute-audio` (`BROWSER_MUTE=0` to unmute). Errors/URLs scrub Bearer/Basic/JWT/sensitive query tokens automatically, and payment/vault/IdP origins exit `2` (`NEEDS_MANUAL_ACTION`) unless `--allow-payment-page` / `--allow-login-page` is passed.

## 2. Standalone Node scripts (`connectFocusSafe` via `cdp-connect.mjs`)

When you need a standalone Node ESM script (e.g. looping across many URLs or custom CDP work), import `connectFocusSafe` from `cdp-connect.mjs`. It auto-resolves `~/.cache/repo-browser-session` (or `REPO_BROWSER_CACHE_DIR`), auto-reads `<cwd>/.browser/config.env` when `cdpUrl` is omitted, applies all focus-safe guards (`setViewportSize` -> `Emulation.setDeviceMetricsOverride`, `newPage` -> background tab, `bringToFront` -> no-op + focus emulation, `window.focus` neutralized), supports `{ defaultTimeout }` (`page.setDefaultTimeout`), exposes `assertNoAuthChallenge()` (exits `2` with `NEEDS_MANUAL_ACTION` on login/CAPTCHA/challenge pages), plus pure-CDP ref/actionability helpers (`captureSnapshot`, `diffSnapshot`, `resolveRef`, `clickRef`, `fillRef`, `checkActionability`, `withAnnotatedOverlay`; throws `StaleRefError` on detached/navigated refs and `ActionabilityError` on disabled/occluded targets unless `{ force: true }`), and cleans up on `close()`:

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const skillDir = [
  process.env.REPO_BROWSER_SKILL_DIR,
  '.gemini/skills/repo-browser-session',
  '.claude/skills/repo-browser-session',
  '.codex/skills/repo-browser-session',
  '.agents/skills/repo-browser-session',
  path.join(os.homedir(), '.gemini/config/skills/repo-browser-session'),
  path.join(os.homedir(), '.gemini/antigravity/skills/repo-browser-session'),
  path.join(os.homedir(), '.claude/skills/repo-browser-session'),
  path.join(os.homedir(), '.codex/skills/repo-browser-session'),
  path.join(os.homedir(), '.agents/skills/repo-browser-session'),
].find((d) => d && fs.existsSync(path.join(d, 'scripts/cdp-connect.mjs')));

const { connectFocusSafe } = await import(
  pathToFileURL(path.join(skillDir, 'scripts/cdp-connect.mjs')).href
);

const appUrl = process.env.APP_URL || 'http://127.0.0.1:4100/';
const errors = [];

const { page, setViewport, assertNotMinimized, assertNoAuthChallenge, close } = await connectFocusSafe('', {
  defaultTimeout: 6000,
});
try {
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('requestfailed', (r) => errors.push(`${r.method()} ${r.url()} ${r.failure()?.errorText}`));

  const taskDirs = fs.existsSync('tasks')
    ? fs.readdirSync('tasks', { withFileTypes: true }).filter((e) => !e.name.startsWith('.') && e.isDirectory()).map((e) => e.name)
    : [];
  const activeTaskDir = process.env.TASK_DIR || (taskDirs.length === 1 ? taskDirs[0] : null);
  const evidenceDir = process.env.BROWSER_SCREENSHOT_DIR || (activeTaskDir ? path.join('tasks', activeTaskDir, 'evidence', 'screenshots') : '.browser/screenshots');
  fs.mkdirSync(evidenceDir, { recursive: true });

  await setViewport('desktop');
  await page.goto(appUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await assertNoAuthChallenge();
  await page.getByRole('button', { name: 'Save' }).click();
  await page.waitForSelector('[data-testid="saved"]', { timeout: 5000 });
  await assertNotMinimized();
  await page.screenshot({ path: path.join(evidenceDir, 'r1_ac1_desktop_1440.png'), fullPage: true });
} finally {
  await close();                                    // cleans guards + detaches only, never stops Chrome
}
if (errors.length) { console.error(errors); process.exitCode = 1; }
```

## 3. Python

Do **not** call `page.set_viewport_size()`, `ctx.new_page()`, or `page.bring_to_front()` on a visible Chrome window — use CDP `Emulation.setDeviceMetricsOverride` (`dontSetVisibleSize: True`) and `Emulation.setFocusEmulationEnabled`:

```python
import glob, os
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.connect_over_cdp("http://127.0.0.1:9333")
    ctx = browser.contexts[0]
    page = ctx.pages[0]
    cdp = ctx.new_cdp_session(page)
    cdp.send("Emulation.setFocusEmulationEnabled", {"enabled": True})
    cdp.send("Emulation.setDeviceMetricsOverride", {
        "width": 1440, "height": 900, "deviceScaleFactor": 1, "mobile": False, "dontSetVisibleSize": True
    })

    task_dirs = [d for d in glob.glob('tasks/*') if os.path.isdir(d) and not os.path.basename(d).startswith('.')]
    evidence_dir = os.path.join(task_dirs[0], 'evidence', 'screenshots') if task_dirs else '.browser/screenshots'
    os.makedirs(evidence_dir, exist_ok=True)

    page.goto("http://127.0.0.1:4100/", wait_until="domcontentloaded")
    page.screenshot(path=os.path.join(evidence_dir, "r1_ac1_desktop_1440.png"), full_page=True)
    cdp.send("Emulation.clearDeviceMetricsOverride")
    browser.close()          # detach only
```

## Assertions that count as a real UI check

| Check | Evidence to keep |
|---|---|
| Element appears/changes after an interaction | selector assertion + screenshot in `tasks/<TASK_DIR>/evidence/screenshots/` (or `.browser/screenshots/` if standalone) |
| No console errors | collected `errors` array (empty) printed in the report |
| Data persisted | reload the page and assert the value survived |
| Responsive/layout | two viewports, both screenshots |

A navigation without an interaction is a smoke check; say so instead of reporting a
verified flow.

## Never steal the user's window focus

A shared `attach()` or check script runs on **every** command, so calling Playwright methods that manipulate OS window state makes the visible browser jump over the user's editor or terminal.

The three Playwright CDP culprits (plus X11 input focus):

1. **`page.setViewportSize()` -> `Browser.setWindowBounds`**: Resizes/restores the native OS window and triggers WM focus/raise on Linux (GNOME Wayland/X11) and macOS. Replace with `Emulation.setDeviceMetricsOverride({ width, height, deviceScaleFactor: 1, mobile: false, dontSetVisibleSize: true })`.
2. **`ctx.newPage()` -> `Target.createTarget` (foreground)**: Creates an active tab and raises the window. Reuse `ctx.pages()[0]`, or create background tabs via `Target.createTarget({ url: 'about:blank', background: true })`.
3. **`page.bringToFront()` -> `Page.bringToFront`**: Explicitly activates and raises the browser window. Gate behind `--allow-focus` / `BROWSER_FOCUS=1`, and keep background tabs responsive with `Emulation.setFocusEmulationEnabled({ enabled: true })`.
4. **Linux `--ozone-platform=x11` on `page.click()`**: Under XWayland, `Input.dispatchMouseEvent` shifts `_NET_ACTIVE_WINDOW` to Chrome. On GNOME Wayland, `chrome.sh` defaults to `--ozone-platform=wayland` (overridable via `BROWSER_OZONE_PLATFORM`), or use `--xvfb` (`BROWSER_XVFB=1`) for total isolation.

`scripts/run-cdp-check.mjs` applies all of these focus-safe guards automatically (`applyViewport`, `createBackgroundPage`, `applyNoFocusGuards`, plus temporary `window.focus = () => {}` cleaned up on exit). For standalone scripts, import `connectFocusSafe` from `scripts/cdp-connect.mjs` (or `applyNoFocusGuards` re-exported from `scripts/run-cdp-check.mjs`) or use the raw CDP pattern below:

```js
const cdp = await ctx.newCDPSession(page);
await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
await cdp.send('Emulation.setDeviceMetricsOverride', {
  width: 1440, height: 900, deviceScaleFactor: 1, mobile: false, dontSetVisibleSize: true,
});
// Background tab if needed:
const bCdp = await browser.newBrowserCDPSession();
await bCdp.send('Target.createTarget', { url: 'about:blank', background: true });
await bCdp.detach();
```

And `chrome.sh` passes the render-while-unfocused flags so screenshots and clicks work without raising the window:

```
--ozone-platform=wayland                  # Linux Wayland default; use x11 only under X11/Xvfb
--disable-backgrounding-occluded-windows
--disable-renderer-backgrounding
--disable-background-timer-throttling
```

### macOS (measured 2026-11-11, Chrome 157, visible window)

| Step | Frontmost app (`lsappinfo front`) |
|---|---|
| `open -g -n -a "Google Chrome" --args ...` (new instance) | Chrome takes focus for about 1 s **even with `-g`** |
| Same launch through `chrome.sh start` | Focus is handed back with `open -a <previous app>` right after CDP is up |
| Drive the open tab: `goto`, `click`, `selectOption`, `hover`, key press, screenshot, reload | No change, 80+ samples at 0.25 s |
| `ctx.newPage()` | Not tested: it activates the tab, so avoid it |

Headless (`BROWSER_HEADLESS=1`) never shows a window or takes focus. Verify a run with
`chrome.sh front` before and after.

### Shopify preview bar

A storefront opened with `?preview_theme_id=` gets a bottom iframe
(`#PBarNextFrameWrapper`) that intercepts clicks on bottom-fixed UI such as a sticky
add-to-cart bar. Hide it in the test with
`page.addStyleTag({ content: '#PBarNextFrameWrapper{display:none !important}' })`.
Note: hiding `#PBarNextFrameWrapper` via CSS is **only** allowed during preview-theme testing when the bar obstructs a bottom-fixed element (like sticky ATC); it is **strictly forbidden** when testing Live/Production.

### Mobile viewport

`page.setViewportSize({ width: 375, height: 812 })` keeps a desktop user agent and a
classic scrollbar, so the layout width is narrower than 375. For a faithful phone check
send CDP `Emulation.setDeviceMetricsOverride` with `mobile: true`.

### GNOME/Wayland (Linux)

Measured on Chrome 152 + GNOME Shell 46 (`focus-new-windows: 'strict'`):

| Setup / Action | Result |
|---|---|
| `--ozone-platform=x11` + `page.click()` | Steals XWayland `_NET_ACTIVE_WINDOW` focus from another active X11 window |
| `--ozone-platform=wayland` + `goto`, `click`, `fill`, `Emulation.setDeviceMetricsOverride`, `screenshot`, `Target.createTarget({ background: true })` | CDP binds cleanly and `hasFocus`/`blurs` on the active foreground window stay untouched (`0` blurs) |
| `--ozone-platform=wayland` + `page.setViewportSize()` or `page.bringToFront()` | Steals focus (`hasFocus=false`, `blurs=1`) via `Browser.setWindowBounds` / `Page.bringToFront` |
| `Browser.setWindowBounds` with negative `left/top` | WM clamps back on-screen immediately |
| `windowState: "minimized"` | Chrome stops rendering (`page.screenshot` times out) |
| `.browser/bin/chrome.sh start --xvfb` (`BROWSER_XVFB=1`) | Runs full non-headless Chrome (`--ozone-platform=x11` on an isolated `Xvfb` display) with zero desktop window or focus impact |

So the honest contract: visible focus-safe (`BROWSER_HEADLESS=0`, `--ozone-platform=wayland` on Wayland) + `run-cdp-check.mjs` focus guards is the default so you can watch and solve logins/CAPTCHAs without losing focus; use `--xvfb` when you need full non-headless rendering without any desktop window, or `--headless` (`BROWSER_HEADLESS=1`) when headless is preferred.

## Pitfalls

- `contexts()[0]` is the shared profile. `connectFocusSafe` and `run-cdp-check.mjs` use
  `selectPrimaryPage()` to reuse the first usable tab or open a background tab via
  `Target.createTarget` if none exists (avoid calling raw `ctx.newPage()` on a visible window).
- `browser.close()` only detaches; leave `chrome.sh stop` to the session owner.
- File downloads and permissions belong to the profile; do not clear them to "reset".
- Timeouts: 5s for UI assertions is plenty on a local build; a longer wait usually
  hides a real failure.

## 4. Bulk Admin / CMS Updates & Fail-Fast Patterns

For Shopify Admin, CMS data updates, or any flow with `>1` interaction step:

1. **File-first (never loop inline `node - <<'EOF'`)**: Save the script to `.browser/scratch/<job>.mjs` (auto-gitignored) or `$TMPDIR/<job>.mjs` (or pass `--check <file>`) and patch it in place. Re-sending heredocs burns tokens and turns selector misses into noisy retries.
2. **Fail-fast probe timeout (`6000ms`)**: Playwright's default `30s` action timeout causes selector probes (Polaris Web Components like `s-quick-text-field`, Shadow DOM, Theme Editor iframes) to exceed shell wait limits and turn into background tasks. Pass `{ defaultTimeout: 6000 }` to `connectFocusSafe` (and explicit `timeout: 15000` only on slow `page.goto` calls).
3. **Challenge/login guard**: Use `await assertNoAuthChallenge({ throwOnBlock: true })` inside `runBatch` (or `await assertNoAuthChallenge()` in standalone scripts) right after navigations. On `challenges/user_verification`, `/login`, or Cloudflare, it halts immediately with `NEEDS_MANUAL_ACTION` (exit `2`) while preserving completed checkpoint items.
4. **Pilot Capture → Paced Same-Origin `fetch`/GraphQL Replay**: For 10–100+ identical updates, intercept 1 real UI Save (`page.on('request', ...)` during pilot #1) to capture the verified same-origin URL, headers, and payload shape, then replay the remaining records via `page.evaluate(() => fetch(...))` inside `runBatch()`.
5. **Anti-bot / Anti-429 Pacing (CRITICAL)**: Never fire burst parallel mutations (`concurrency > 2` or `delayMs: 0`) against Google, Chrome-synced accounts, Cloudflare, or Shopify Admin — rapid mutation bursts trigger `429 Too Many Requests`, `user_verification` challenges, or account security alerts. Keep `runBatch` defaults (`concurrency: 1`, `delayMs: 500–800`, `jitterMs: 400–600`), always run `pilot: true` on 1 item first, and honor `429` / `Retry-After` backoff.

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const skillDir = [
  process.env.REPO_BROWSER_SKILL_DIR,
  '.gemini/skills/repo-browser-session',
  '.claude/skills/repo-browser-session',
  '.codex/skills/repo-browser-session',
  '.agents/skills/repo-browser-session',
  path.join(os.homedir(), '.gemini/config/skills/repo-browser-session'),
  path.join(os.homedir(), '.gemini/antigravity/skills/repo-browser-session'),
  path.join(os.homedir(), '.claude/skills/repo-browser-session'),
  path.join(os.homedir(), '.codex/skills/repo-browser-session'),
  path.join(os.homedir(), '.agents/skills/repo-browser-session'),
].find((d) => d && fs.existsSync(path.join(d, 'scripts/cdp-connect.mjs')));

const { connectFocusSafe, runBatch } = await import(
  pathToFileURL(path.join(skillDir, 'scripts/cdp-connect.mjs')).href
);

const items = []; // e.g. [{ id, url, payload }, ...]; pass --pilot to run 1 pending item first
const { page, assertNoAuthChallenge, close } = await connectFocusSafe('', { defaultTimeout: 6000 });

try {
  await runBatch({
    items,
    checkpointPath: path.resolve('checkpoint.json'),
    pilot: process.argv.includes('--pilot'),
    concurrency: 1, // sequential + randomized jitter prevents 429 / user_verification triggers
    delayMs: 600,
    jitterMs: 500,
    retries: 1,
    onItem: async (item) => {
      // Option A (fastest & safe): same-origin fetch() inside authenticated page (after capturing endpoint on pilot)
      // const res = await page.evaluate(async (p) => { ... return { status: r.status, retryAfter: r.headers.get('retry-after') }; }, item.payload);
      // if (res.status === 429) { const e = new Error('HTTP 429'); e.status = 429; e.retryAfterMs = (Number(res.retryAfter) || 3) * 1000; throw e; }

      // Option B (UI flow):
      await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await assertNoAuthChallenge({ throwOnBlock: true });
      // ... perform idempotent edit + Save + assert saved state ...
    },
  });
} finally {
  await close();
}
```
