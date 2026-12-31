# repo-browser-session

Isolated, focus-safe Chrome session manager and Playwright-Core CDP driver for repository UI verification and browser automation.

Each project gets its own Chrome process, `--user-data-dir` profile, and CDP port under `<repo>/.browser/` so cookies, logins, storage, and tabs never leak between projects or hijack the user's desktop window focus.

## Features

- **Per-repo isolated Chrome (`chrome.sh`)**: Starts, verifies ownership (`PID` + exact `--user-data-dir` + `--remote-debugging-port`), stops, mutes audio by default (`BROWSER_MUTE=0` to opt out), and checks focus (`front` on macOS).
- **Focus-safe by default**: Uses `--ozone-platform=wayland` (Linux) / `open -g` focus restore (macOS) / `--xvfb` virtual display, and neutralizes Playwright's focus-stealing CDP calls (`setViewportSize` -> `Emulation.setDeviceMetricsOverride`, `newPage` -> `Target.createTarget({ background: true })`, `bringToFront` -> no-op + `Emulation.setFocusEmulationEnabled`, `window.focus` neutralized).
- **Zero-Playwright Pure-CDP Fast Path & Core (`scripts/core.mjs` / `scripts/lib/cdp-client.mjs`)**: On Node 22+, `run-cdp-check.mjs` defaults to a native WebSocket pure-CDP engine (`--engine auto|cdp|playwright`) with no `playwright-core` cold-start overhead (lazy-loaded only for `--check`/`--eval`). Exports `connectRawCdp`, `executeSteps`, `waitForPaint`, `clearSiteData`, `scrubUrl`, `scrubSecrets`, `captureA11ySnapshot`, `createRefHelpers`, `diffSnapshots`, `withAnnotatedOverlay`, `captureGateSnapshot`, and `checkSelectorActionability`.
- **Low-token CDP runner (`scripts/run-cdp-check.mjs`)**: Single-command navigation, declarative `--steps` / `--steps-file` batches, isolated background tabs (`--tab` / `--new-tab` with per-tab `snapshot.<port>.<tab>.json` state), `--clear-site-data <origin>`, payment/vault/IdP & CAPTCHA gate detection (with automatic secret scrubbing), multi-viewport layout checks (`--viewports desktop,mobile` with `requestAnimationFrame` settling), `--assert-no-overflow`, `--assert-actionable`, `--block-3p`, `--expect` (with occlusion/disabled failure diagnostics), `--inspect` (with `actionable` status), `--snapshot` (parallelized pure-CDP a11y tree + `@eN` refs, Shadow DOM & topmost modal aware, password redacted), `--diff-snapshot`, `--annotate`, `--task-dir` & `--receipt-out` (with `hostFacts`: `engine`, `durationMs`, `visitedOrigins`, `blockedOrigins`, `screenshotSha256`), `--live`, `--eval`, `--check <file|->`, and screenshot capture returning one compact JSON line.
- **Template drift check (`--doctor`)**: Verifies `.browser/bin/chrome.sh` sha256 matches `templates/chrome.sh` and suggests `sync-all-chrome-sh.sh` when outdated.
- **Shared driver helper (`scripts/cdp-connect.mjs`)**: Exports `connectFocusSafe` (with `defaultTimeout`, `assertNoAuthChallenge()`, `captureSnapshot`, `diffSnapshot`, `resolveRef`, `clickRef`, `fillRef`, `checkActionability`, and `withAnnotatedOverlay`) so standalone scripts share the same focus-safe guards, per-port `@eN` ref state (`.browser/logs/snapshot.<port>.json`), and `NEEDS_MANUAL_ACTION` (exit code `2`) challenge detection.
- **Throwaway Live sessions (`BROWSER_TMP_PROFILE=1`)**: Tests Live/Production environments on a clean temp profile without wiping persistent logins or `cf_clearance` in `.browser/profile`.

## Prerequisites

- **Node.js** `>= 18` (`>= 20` recommended for `node --test`; tested on Node `v24.13.0`)
- **Google Chrome / Chromium** installed on macOS or Linux
- **Shared `playwright-core` cache** (installed once, no Chromium download needed — or auto-bootstrapped via `--doctor --bootstrap` / `REPO_BROWSER_AUTO_BOOTSTRAP=1`):

```bash
node scripts/run-cdp-check.mjs --doctor --bootstrap
# or manually:
mkdir -p ~/.cache/repo-browser-session
pnpm --dir ~/.cache/repo-browser-session add playwright-core
```

## Quick Start

### Install as a Skill (Gemini default, plus Claude Code / Codex / Universal)

Works out of the box with any Agent Skills-compatible CLI/IDE:

```bash
# Gemini / Antigravity (default)
ln -sfn /path/to/repo-browser-session ~/.gemini/config/skills/repo-browser-session

# Claude Code
ln -sfn /path/to/repo-browser-session ~/.claude/skills/repo-browser-session

# Codex CLI
ln -sfn /path/to/repo-browser-session ~/.codex/skills/repo-browser-session

# Universal (.agents/skills)
ln -sfn /path/to/repo-browser-session ~/.agents/skills/repo-browser-session
```

Or set `REPO_BROWSER_SKILL_DIR=/path/to/repo-browser-session` explicitly.

### 1. Scaffold `.browser/` in a target git repository

```bash
scripts/scaffold-browser-session.sh /path/to/repo --port 9401 --url http://127.0.0.1:4100/
```

### 2. Start & verify the repo's Chrome session

```bash
.browser/bin/chrome.sh start      # visible focus-safe window (default)
.browser/bin/chrome.sh status     # verifies process owns this repo's profile + port
.browser/bin/chrome.sh cdp-url    # prints http://127.0.0.1:<port>
.browser/bin/chrome.sh stop       # graceful stop for this repo only
```

Use `--headless` (`BROWSER_HEADLESS=1`) for headless runs, or `--xvfb` (`BROWSER_XVFB=1`, Linux) for full non-headless rendering inside an isolated `Xvfb` display.

### 3. Run checks via `run-cdp-check.mjs`

```bash
node scripts/run-cdp-check.mjs \
  --cdp http://127.0.0.1:9401 \
  --url http://127.0.0.1:4100/ \
  --viewports desktop,mobile \
  --assert-no-overflow \
  --screenshot check.jpg --format jpeg --quality 80
```

### 4. Standalone Node scripts (`connectFocusSafe`)

See [references/cdp-driver.md](references/cdp-driver.md) for `connectFocusSafe`, `assertNoAuthChallenge()`, fail-fast probe timeouts (`defaultTimeout: 6000`), and resilient bulk-update patterns.

## Exit Codes

| Script | Code | Meaning |
|---|---|---|
| `chrome.sh` | `0` | Running / ok |
| `chrome.sh` | `1` | Down, failed, or ownership unverifiable |
| `chrome.sh` | `2` | Invalid usage |
| `chrome.sh` | `3` | Port held by another process |
| `run-cdp-check.mjs` / `assertNoAuthChallenge` | `0` | `PASS` |
| `run-cdp-check.mjs` | `1` | `FAIL` (console/page/HTTP error, failed expect, overflow) |
| `run-cdp-check.mjs` / `assertNoAuthChallenge` | `2` | `NEEDS_MANUAL_ACTION` (login, password, preview code, CAPTCHA/challenge) |
| `run-cdp-check.mjs` | `3` | `DIRTY_PREVIEW_SESSION` (`--live` detected preview theme or preview cookies) |

## Repository Structure

```text
.
├── .github/workflows/ci.yml          # Cross-platform CI (Ubuntu + macOS)
├── SKILL.md                          # Agent skill instructions (<= 120 lines)
├── agents/openai.yaml                # Agent UI metadata
├── references/cdp-driver.md          # Driver patterns, focus measurements & bulk patterns
├── templates/
│   └── chrome.sh                     # Per-repo Chrome launcher template
├── package.json                      # Exports map (., ./core, ./runner) & rbs-check bin
├── scripts/
│   ├── core.mjs                      # Zero-Playwright pure-CDP core entrypoint
│   ├── cdp-connect.mjs               # Shared connectFocusSafe facade (+ --doctor CLI)
│   ├── lib/                          # Modular cdp-core, env, focus, gates, batch, doctor, snapshot, actionability, and annotate helpers
│   ├── run-cdp-check.mjs             # Low-token CLI runner
│   ├── scaffold-browser-session.sh   # Per-repo .browser/ scaffolder
│   └── sync-all-chrome-sh.sh         # Sync .browser/bin/chrome.sh across repos
└── tests/
    ├── cdp-helpers.test.mjs          # Unit & regression tests (node --test)
    ├── chrome-sh-and-cli.test.mjs    # chrome.sh lifecycle, focus-guard & CLI tests
    ├── fast-cdp-steps-security.test.mjs  # Secret scrubbing, gates, steps, tabs, parallel snapshot & pure-CDP E2E
    └── snapshot-and-actionability.test.mjs # Snapshot, diff, refs, annotate, occlusion & E2E tests
```

## Verification & Tests

```bash
node --test tests/*.test.mjs
bash -n templates/chrome.sh scripts/scaffold-browser-session.sh scripts/sync-all-chrome-sh.sh
shellcheck templates/chrome.sh scripts/scaffold-browser-session.sh scripts/sync-all-chrome-sh.sh
```

## License

MIT — see [LICENSE](LICENSE).
