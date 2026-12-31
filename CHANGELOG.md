# Changelog — `repo-browser-session`

## `v1.3.0` — `2026-12-31`

- **Pure-CDP Fast Path & Declarative Batch Steps ([scripts/lib/cdp-client.mjs](scripts/lib/cdp-client.mjs), [scripts/lib/steps.mjs](scripts/lib/steps.mjs), [scripts/run-cdp-check.mjs](scripts/run-cdp-check.mjs)):**
  - Added zero-Playwright native WebSocket CDP client (`connectRawCdp`, `canUseRawCdp`) and made `run-cdp-check.mjs` default to `--engine auto` (pure-CDP on Node 22+ unless `--check`/`--eval` requires Playwright), eliminating `playwright-core` cold-start overhead.
  - Added `--steps <json>` / `--steps-file <path|->` declarative batch execution (`goto`, `click`, `fill`, `press`, `select`, `waitFor`, `waitMs`, `viewport`, `snapshot`, `expect`, `clearSiteData`, `checkGate`) running purely over CDP with immediate `NeedsManualActionError` (exit `2`) propagation.
- **Snapshot Parallelization & Frame-Settling Speedups ([scripts/lib/snapshot.mjs](scripts/lib/snapshot.mjs), [scripts/lib/cdp-core.mjs](scripts/lib/cdp-core.mjs)):**
  - Parallelized `captureA11ySnapshot` (modal/scope lookup, password node collection, and `Accessibility.getFullAXTree`) via `Promise.all()`, short-circuited `collectPasswordBackendNodeIds` when no password inputs exist, and resolved password nodes concurrently.
  - Replaced fixed `350ms`/`150ms` sleeps after navigation and viewport resizes with bounded `waitForPaint()` (`requestAnimationFrame` race).
- **Parallel Isolated Tabs, Audio Muting & Per-Origin Reset ([scripts/lib/cdp-client.mjs](scripts/lib/cdp-client.mjs), [scripts/lib/focus.mjs](scripts/lib/focus.mjs), [templates/chrome.sh](templates/chrome.sh)):**
  - Added `--tab <name|targetId>` and `--new-tab` background tab management backed by `.browser/logs/tabs.<port>.json` and isolated per-tab snapshot state (`snapshot.<port>.<tab>.json`).
  - Added `--clear-site-data <origin>` (`Storage.clearDataForOrigin`) to reset one storefront origin without clearing Admin logins or `cf_clearance`.
  - Added `--mute-audio` to `chrome.sh` default launch flags (`BROWSER_MUTE=0` to opt out).
- **Security Scrubbing, Sensitive-Origin Gates & Host-Verified Receipts ([scripts/lib/security.mjs](scripts/lib/security.mjs), [scripts/lib/gates.mjs](scripts/lib/gates.mjs), [scripts/run-cdp-check.mjs](scripts/run-cdp-check.mjs)):**
  - Added `scrubUrl()`, `scrubSecrets()`, and `sha256File()` to redact Bearer/Basic tokens, JWTs, URL userinfo, sensitive headers, and sensitive query parameters from errors, URLs, and receipts.
  - Extended `detectBlockingGateSnapshot()` to block payment processors (`--allow-payment-page`), password vaults, and identity providers (`--allow-login-page`) with exit code `2` (`NEEDS_MANUAL_ACTION`).
  - Enriched runner JSON output and `--receipt-out` with `engine`, `durationMs`, `visitedOrigins`, `screenshotSha256`, and `hostFacts` (`blockedOrigins`, `capturedAt`).

## `v1.2.0` — `2026-12-26`

- **Ownership, Portability & Safety Hardening ([templates/chrome.sh](templates/chrome.sh), [scripts/scaffold-browser-session.sh](scripts/scaffold-browser-session.sh), [scripts/sync-all-chrome-sh.sh](scripts/sync-all-chrome-sh.sh), [scripts/lib/env.mjs](scripts/lib/env.mjs)):**
  - Enforced `verifyRepoBrowserOwnership()` on all loopback CDP URLs (`127.0.0.1`/`localhost`/`[::1]`) even when `--cdp`/`CDP_URL` is passed, skipping non-loopback endpoints and failing closed on both port conflicts (`exit 3`) and `CANNOT VERIFY` (`unverifiable: true`); added explicit `--skip-ownership-check` / `BROWSER_SKIP_OWNERSHIP_CHECK=1` opt-out.
  - Added `parseShellEnvValue()` so `detectChromeBinary()` correctly unescapes `printf %q` paths containing spaces (e.g. macOS Chrome).
  - Fixed `scaffold-browser-session.sh . --force` port self-collision by comparing against canonical `$REPO_ABS/.browser/config.env`.
  - Fixed macOS/BSD portability in `sync-all-chrome-sh.sh` (removed GNU-only `sed \x27` and `sort -z`, narrowed profile prune to `-path '*/.browser/profile'`, and auto-syncs missing `scratch/` in `.browser/.gitignore`).
  - Hardened `chrome.sh`: added `-ww` to `ps` calls (prevents macOS/BSD 80-col arg truncation), verified active user systemd bus via `systemctl --user show-environment` and routed `systemd-run` output to `.browser/logs/chrome.log`, cleaned up throwaway profiles on `start_xvfb` failure via `fail_start 1`, and terminated launching `session_mains` in `chrome.sh stop`.
- **Runner & Batch Reliability ([scripts/run-cdp-check.mjs](scripts/run-cdp-check.mjs), [scripts/lib/focus.mjs](scripts/lib/focus.mjs), [scripts/lib/batch.mjs](scripts/lib/batch.mjs)):**
  - Made `resolveEvidenceDir()` lazy (avoids creating `.browser/screenshots/` when no screenshot/`--check`/`--eval` runs) and resilient to broken symlinks under `tasks/`.
  - Passed `assertNoAuthChallenge` into `--check` / `--eval` contexts and preserved exit code `2` (`NEEDS_MANUAL_ACTION`) on `NeedsManualActionError`.
  - Added strict validation for `--wait`, `--timeout`, `--format`, and `applyViewport()`.
  - Made `runBatch()` checkpoint writes atomic (temp file + rename), scoped `status`/`failedCount` to the current run so `--pilot` is unaffected by stale historical failures, and prevented passing `runBatch()`/`runDoctor()` calls from overwriting a prior non-zero `process.exitCode`.
- **Modular Architecture, Expanded Tests & CI ([templates/chrome.sh](templates/chrome.sh), [scripts/lib/](scripts/lib/), [tests/chrome-sh-and-cli.test.mjs](tests/chrome-sh-and-cli.test.mjs), [.github/workflows/ci.yml](.github/workflows/ci.yml)):**
  - Extracted standalone `templates/chrome.sh` shared by both `scaffold-browser-session.sh` and `sync-all-chrome-sh.sh`.
  - Split `scripts/cdp-connect.mjs` into focused modules under `scripts/lib/` (`env.mjs`, `focus.mjs`, `gates.mjs`, `batch.mjs`, `doctor.mjs`) while keeping `scripts/cdp-connect.mjs` as a 100%-compatible facade.
  - Added `chrome.sh` lifecycle/conflict/tmp-profile integration tests, `applyNoFocusGuards` tests, `run-cdp-check.mjs` CLI subprocess tests, and GitHub Actions CI across Ubuntu and macOS.

## `v1.1.0` — `2026-12-18`

- **Shared Auth & Challenge Gate Guard ([scripts/cdp-connect.mjs](scripts/cdp-connect.mjs), [scripts/run-cdp-check.mjs](scripts/run-cdp-check.mjs)):**
  - Centralized `captureGateSnapshot()`, `detectBlockingGateSnapshot()`, `NeedsManualActionError`, and `assertNoAuthChallenge(page, opts)` in `scripts/cdp-connect.mjs` (re-exported by `scripts/run-cdp-check.mjs` with zero duplication).
  - Exposed `assertNoAuthChallenge()` on the connection object returned by `connectFocusSafe()` so standalone scripts immediately emit `NEEDS_MANUAL_ACTION`, detach cleanly via `close()`, and exit with code `2` on `/challenges/user_verification`, `/login`, Cloudflare challenges, storefront passwords, or BigCommerce preview gates.
- **`--doctor` & Auto-Bootstrap Shared Cache ([scripts/cdp-connect.mjs](scripts/cdp-connect.mjs), [scripts/run-cdp-check.mjs](scripts/run-cdp-check.mjs), [SKILL.md](SKILL.md), [README.md](README.md)):**
  - Added `runDoctor()`, `bootstrapPlaywrightCache()`, `detectChromeBinary()`, `probePlaywrightCore()`, and `resolveCacheDir()` — exposed via `node scripts/run-cdp-check.mjs --doctor [--bootstrap]` and `node scripts/cdp-connect.mjs --doctor [--bootstrap]`.
  - Verifies Node `>= 18`, Chrome/Chromium binary, `lsof`/`ss`/`curl`/`Xvfb`, `playwright-core` resolution, and `.browser/` CDP reachability in one compact JSON report; `--bootstrap` or `REPO_BROWSER_AUTO_BOOTSTRAP=1` installs `playwright-core` into `~/.cache/repo-browser-session` with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`.
- **Multi-Agent Portability (`Gemini` default + `Claude Code` / `Codex CLI` / `.agents`) ([scripts/cdp-connect.mjs](scripts/cdp-connect.mjs), [scripts/run-cdp-check.mjs](scripts/run-cdp-check.mjs), [scripts/scaffold-browser-session.sh](scripts/scaffold-browser-session.sh), [scripts/sync-all-chrome-sh.sh](scripts/sync-all-chrome-sh.sh), [SKILL.md](SKILL.md), [README.md](README.md)):**
  - Added `resolveSkillDir()` (checks `REPO_BROWSER_SKILL_DIR`, repo-local `.gemini`/`.claude`/`.codex`/`.agents` skills, then `~/.gemini/config/skills` default and `~/.claude`/`~/.codex`/`~/.agents` global roots) and `BROWSER_SCREENSHOT_DIR`/`EVIDENCE_DIR` override in `resolveEvidenceDir()`.
  - Removed Antigravity/Gemini-only tool and path wording (`<artifact-dir>`, `edit_file`, `/process-task`), added `scratch/` to `.browser/.gitignore`, pruned `.claude`/`.codex`/`.agents` in `sync-all-chrome-sh.sh`, and documented multi-agent install instructions in `README.md`.
- **Fail-Fast Timeouts, `runBatch()` & Anti-Rate-Limit Pacing ([scripts/cdp-connect.mjs](scripts/cdp-connect.mjs), [scripts/run-cdp-check.mjs](scripts/run-cdp-check.mjs), [SKILL.md](SKILL.md), [references/cdp-driver.md](references/cdp-driver.md)):**
  - Added `runBatch()` (re-exported by `run-cdp-check.mjs`) with built-in `pilot` mode, idempotent `checkpoint.json` (`done` + `failed`), immediate `NEEDS_MANUAL_ACTION` abort (exit `2`), `429` / `Retry-After` backoff, 1-line JSON summary output, and safe sequential defaults (`concurrency: 1`, `delayMs: 500`, `jitterMs: 400`) to avoid triggering Google/Chrome/Cloudflare/Shopify rate-limits or `user_verification` challenges.
  - Added `{ defaultTimeout }` (`BROWSER_DEFAULT_TIMEOUT`) support to `connectFocusSafe()` and wired `page.setDefaultTimeout(opts.timeout)` in `run-cdp-check.mjs` so selector probes respect configured timeouts instead of stalling for Playwright's 30s default.
  - Documented file-first script authoring (`scratch/<job>.mjs` + `edit_file`), `6000ms` fail-fast selector probes, and the `Pilot UI Capture -> Paced fetch() Replay` bulk pattern while trimming `SKILL.md` to `<= 120` lines.
- **Portability & Runtime Hardening ([scripts/scaffold-browser-session.sh](scripts/scaffold-browser-session.sh), [scripts/sync-all-chrome-sh.sh](scripts/sync-all-chrome-sh.sh), [scripts/cdp-connect.mjs](scripts/cdp-connect.mjs), [scripts/run-cdp-check.mjs](scripts/run-cdp-check.mjs)):**
  - Removed hardcoded project/server paths from `SKILL.md`, `references/cdp-driver.md`, and `sync-all-chrome-sh.sh` (added `BROWSER_SYNC_ROOTS`, `REPO_BROWSER_CACHE_DIR`, `REPO_BROWSER_SKILL_DIR`, `BROWSER_PORT_START`/`BROWSER_PORT_END`).
  - Added `resolveCdpUrl()` auto-reading `<cwd>/.browser/config.env`, `connectOverCdpSafe()` with actionable startup errors, `selectPrimaryPage()` filtering out closed/`devtools://`/`chrome://`/extension tabs, retry on `Execution context was destroyed` in `captureGateSnapshot()`, `cdp.detach()` cleanup in `run-cdp-check.mjs`, and `isCriticalRequestFailure()` filtering noisy third-party beacon errors unless `--strict-3p` is passed.
  - Hardened `chrome.sh` template (`curl --noproxy '*'` in `cdp()`, `ss` fallback after `lsof` in `listener_lookup()`, `systemd-run --user --collect --unit="chrome-${PORT}-<hash>"` with `reset-failed`, and multi-probe `port_free()`), added fail-closed `verifyRepoBrowserOwnership()` in `connectFocusSafe()`/`run-cdp-check.mjs`/`runDoctor()`, and added sibling `port_claimed()` avoidance in `scaffold-browser-session.sh`.
- **Repository & Test Scaffolding ([README.md](README.md), [LICENSE](LICENSE), [.gitignore](.gitignore), [.gitattributes](.gitattributes), [tests/cdp-helpers.test.mjs](tests/cdp-helpers.test.mjs)):**
  - Added repository documentation, MIT license, LF line-ending normalization, ignore rules for `.browser/` and scratch artifacts, and unit tests covering gate detection, live-session checks, and `assertNoAuthChallenge`.

## `v1.0.0` — `2026-12-15`

- Initial skill release with `scaffold-browser-session.sh`, `sync-all-chrome-sh.sh`, `cdp-connect.mjs` focus-safe CDP connector, `run-cdp-check.mjs` low-token runner, Live/Production `DIRTY_PREVIEW_SESSION` gating, and `SKILL.md` + `references/cdp-driver.md` documentation.
