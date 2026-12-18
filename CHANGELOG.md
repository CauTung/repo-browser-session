# Changelog — `repo-browser-session`

## `v1.1.0` — `2026-12-18`

- **Shared Auth & Challenge Gate Guard ([scripts/cdp-connect.mjs](scripts/cdp-connect.mjs), [scripts/run-cdp-check.mjs](scripts/run-cdp-check.mjs)):**
  - Centralized `captureGateSnapshot()`, `detectBlockingGateSnapshot()`, `NeedsManualActionError`, and `assertNoAuthChallenge(page, opts)` in `scripts/cdp-connect.mjs` (re-exported by `scripts/run-cdp-check.mjs` with zero duplication).
  - Exposed `assertNoAuthChallenge()` on the connection object returned by `connectFocusSafe()` so standalone scripts immediately emit `NEEDS_MANUAL_ACTION`, detach cleanly via `close()`, and exit with code `2` on `/challenges/user_verification`, `/login`, Cloudflare challenges, storefront passwords, or BigCommerce preview gates.
- **Fail-Fast Timeouts & Bulk Admin Resilience ([scripts/cdp-connect.mjs](scripts/cdp-connect.mjs), [scripts/run-cdp-check.mjs](scripts/run-cdp-check.mjs), [SKILL.md](SKILL.md), [references/cdp-driver.md](references/cdp-driver.md)):**
  - Added `{ defaultTimeout }` (`BROWSER_DEFAULT_TIMEOUT`) support to `connectFocusSafe()` and wired `page.setDefaultTimeout(opts.timeout)` in `run-cdp-check.mjs` so selector probes respect configured timeouts instead of stalling for Playwright's 30s default.
  - Documented file-first script authoring (`scratch/<job>.mjs` + `edit_file`), `6000ms` fail-fast selector probes, same-origin `fetch`/GraphQL preference when authenticated, and the `pilot -> try/catch + 1 retry + checkpoint.json` batch contract while trimming `SKILL.md` to `<= 120` lines.
- **Repository & Test Scaffolding ([README.md](README.md), [LICENSE](LICENSE), [.gitignore](.gitignore), [.gitattributes](.gitattributes), [tests/cdp-helpers.test.mjs](tests/cdp-helpers.test.mjs)):**
  - Added repository documentation, MIT license, LF line-ending normalization, ignore rules for `.browser/` and scratch artifacts, and unit tests covering gate detection, live-session checks, and `assertNoAuthChallenge`.

## `v1.0.0` — `2026-12-15`

- Initial skill release with `scaffold-browser-session.sh`, `sync-all-chrome-sh.sh`, `cdp-connect.mjs` focus-safe CDP connector, `run-cdp-check.mjs` low-token runner, Live/Production `DIRTY_PREVIEW_SESSION` gating, and `SKILL.md` + `references/cdp-driver.md` documentation.
