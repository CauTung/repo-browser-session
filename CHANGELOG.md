# Changelog — `repo-browser-session`

## `v1.1.0` — `2026-12-18`

- **Shared Auth & Challenge Gate Guard ([scripts/cdp-connect.mjs](scripts/cdp-connect.mjs), [scripts/run-cdp-check.mjs](scripts/run-cdp-check.mjs)):**
  - Centralized `captureGateSnapshot()`, `detectBlockingGateSnapshot()`, `NeedsManualActionError`, and `assertNoAuthChallenge(page, opts)` in `scripts/cdp-connect.mjs` (re-exported by `scripts/run-cdp-check.mjs` with zero duplication).
  - Exposed `assertNoAuthChallenge()` on the connection object returned by `connectFocusSafe()` so standalone scripts immediately emit `NEEDS_MANUAL_ACTION`, detach cleanly via `close()`, and exit with code `2` on `/challenges/user_verification`, `/login`, Cloudflare challenges, storefront passwords, or BigCommerce preview gates.
- **Fail-Fast Timeouts, `runBatch()` & Anti-Rate-Limit Pacing ([scripts/cdp-connect.mjs](scripts/cdp-connect.mjs), [scripts/run-cdp-check.mjs](scripts/run-cdp-check.mjs), [SKILL.md](SKILL.md), [references/cdp-driver.md](references/cdp-driver.md)):**
  - Added `runBatch()` (re-exported by `run-cdp-check.mjs`) with built-in `pilot` mode, idempotent `checkpoint.json` (`done` + `failed`), immediate `NEEDS_MANUAL_ACTION` abort (exit `2`), `429` / `Retry-After` backoff, 1-line JSON summary output, and safe sequential defaults (`concurrency: 1`, `delayMs: 500`, `jitterMs: 400`) to avoid triggering Google/Chrome/Cloudflare/Shopify rate-limits or `user_verification` challenges.
  - Added `{ defaultTimeout }` (`BROWSER_DEFAULT_TIMEOUT`) support to `connectFocusSafe()` and wired `page.setDefaultTimeout(opts.timeout)` in `run-cdp-check.mjs` so selector probes respect configured timeouts instead of stalling for Playwright's 30s default.
  - Documented file-first script authoring (`scratch/<job>.mjs` + `edit_file`), `6000ms` fail-fast selector probes, and the `Pilot UI Capture -> Paced fetch() Replay` bulk pattern while trimming `SKILL.md` to `<= 120` lines.
- **Portability & Runtime Hardening ([scripts/scaffold-browser-session.sh](scripts/scaffold-browser-session.sh), [scripts/sync-all-chrome-sh.sh](scripts/sync-all-chrome-sh.sh), [scripts/cdp-connect.mjs](scripts/cdp-connect.mjs), [scripts/run-cdp-check.mjs](scripts/run-cdp-check.mjs)):**
  - Removed hardcoded project/server paths from `SKILL.md`, `references/cdp-driver.md`, and `sync-all-chrome-sh.sh` (added `BROWSER_SYNC_ROOTS`, `REPO_BROWSER_CACHE_DIR`, `REPO_BROWSER_SKILL_DIR`, `BROWSER_PORT_START`/`BROWSER_PORT_END`).
  - Added `resolveCdpUrl()` auto-reading `<cwd>/.browser/config.env`, `connectOverCdpSafe()` with actionable startup errors, `selectPrimaryPage()` filtering out closed/`devtools://`/`chrome://`/extension tabs, retry on `Execution context was destroyed` in `captureGateSnapshot()`, `cdp.detach()` cleanup in `run-cdp-check.mjs`, and `isCriticalRequestFailure()` filtering noisy third-party beacon errors unless `--strict-3p` is passed.
  - Hardened `chrome.sh` template (`curl --noproxy '*'` in `cdp()`, `ss` fallback after `lsof` in `listener_lookup()`, `systemd-run --user --collect --unit="chrome-${PORT}-<hash>"` with `reset-failed`, and multi-probe `port_free()`).
- **Repository & Test Scaffolding ([README.md](README.md), [LICENSE](LICENSE), [.gitignore](.gitignore), [.gitattributes](.gitattributes), [tests/cdp-helpers.test.mjs](tests/cdp-helpers.test.mjs)):**
  - Added repository documentation, MIT license, LF line-ending normalization, ignore rules for `.browser/` and scratch artifacts, and unit tests covering gate detection, live-session checks, and `assertNoAuthChallenge`.

## `v1.0.0` — `2026-12-15`

- Initial skill release with `scaffold-browser-session.sh`, `sync-all-chrome-sh.sh`, `cdp-connect.mjs` focus-safe CDP connector, `run-cdp-check.mjs` low-token runner, Live/Production `DIRTY_PREVIEW_SESSION` gating, and `SKILL.md` + `references/cdp-driver.md` documentation.
