/**
 * Shared focus-safe Playwright-Core CDP connector facade for repo-browser-session.
 * Re-exports modular helpers from ./lib/ while keeping full backwards compatibility.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bootstrapPlaywrightCache,
  detectChromeBinary,
  findExecutableInPath,
  loadPlaywrightCore,
  parseShellEnvValue,
  probePlaywrightCore,
  resolveCacheDir,
  resolveCdpUrl,
  resolveSkillDir,
  truncate,
  verifyRepoBrowserOwnership,
} from './lib/env.mjs';
import {
  applyNoFocusGuards,
  applyViewport,
  assertNotMinimized,
  createBackgroundPage,
  selectPrimaryPage,
} from './lib/focus.mjs';
import {
  assertNoAuthChallenge,
  captureGateSnapshot,
  captureGateSnapshotCdp,
  detectBlockingGateSnapshot,
  GATE_SNAPSHOT_EXPRESSION,
  NeedsManualActionError,
} from './lib/gates.mjs';
import { runBatch } from './lib/batch.mjs';
import { runDoctor } from './lib/doctor.mjs';
import {
  clearSiteData,
  evalInCdp,
  getCdpPageUrl,
  isCdpLike,
  waitForPaint,
} from './lib/cdp-core.mjs';
import {
  canUseRawCdp,
  connectRawCdp,
  loadTabRegistry,
  resolveTabRegistryPath,
  saveTabRegistry,
} from './lib/cdp-client.mjs';
import {
  executeSteps,
  parseStepsInput,
} from './lib/steps.mjs';
import {
  IDENTITY_PROVIDER_HOSTS,
  matchesHostList,
  PAYMENT_HOSTS,
  scrubSecrets,
  scrubUrl,
  SENSITIVE_QUERY_KEYS,
  sha256File,
  VAULT_HOSTS,
} from './lib/security.mjs';
import {
  ACTIONABILITY_PROBE_SOURCE,
  ActionabilityError,
  checkObjectIdActionability,
  checkSelectorActionability,
  checkSelectorActionabilityCdp,
  classifyActionability,
} from './lib/actionability.mjs';
import {
  captureA11ySnapshot,
  CONTEXT_ROLES,
  createRefHelpers,
  diffSnapshots,
  findScopedBackendNodeId,
  findTopmostModalBackendNodeId,
  formatAxTree,
  INTERACTIVE_ROLES,
  loadSnapshotState,
  normalizeRefKey,
  resolveSnapshotStatePath,
  saveSnapshotState,
  StaleRefError,
} from './lib/snapshot.mjs';
import {
  collectRefBoxes,
  OVERLAY_ID,
  withAnnotatedOverlay,
} from './lib/annotate.mjs';

export {
  truncate,
  parseShellEnvValue,
  resolveSkillDir,
  resolveCdpUrl,
  verifyRepoBrowserOwnership,
  resolveCacheDir,
  findExecutableInPath,
  detectChromeBinary,
  probePlaywrightCore,
  bootstrapPlaywrightCache,
  loadPlaywrightCore,
  selectPrimaryPage,
  applyViewport,
  createBackgroundPage,
  applyNoFocusGuards,
  assertNotMinimized,
  NeedsManualActionError,
  GATE_SNAPSHOT_EXPRESSION,
  detectBlockingGateSnapshot,
  captureGateSnapshot,
  captureGateSnapshotCdp,
  assertNoAuthChallenge,
  runBatch,
  runDoctor,
  isCdpLike,
  evalInCdp,
  getCdpPageUrl,
  waitForPaint,
  clearSiteData,
  canUseRawCdp,
  resolveTabRegistryPath,
  loadTabRegistry,
  saveTabRegistry,
  connectRawCdp,
  parseStepsInput,
  executeSteps,
  SENSITIVE_QUERY_KEYS,
  PAYMENT_HOSTS,
  VAULT_HOSTS,
  IDENTITY_PROVIDER_HOSTS,
  matchesHostList,
  scrubUrl,
  scrubSecrets,
  sha256File,
  ActionabilityError,
  ACTIONABILITY_PROBE_SOURCE,
  classifyActionability,
  checkSelectorActionability,
  checkSelectorActionabilityCdp,
  checkObjectIdActionability,
  INTERACTIVE_ROLES,
  CONTEXT_ROLES,
  StaleRefError,
  normalizeRefKey,
  formatAxTree,
  resolveSnapshotStatePath,
  saveSnapshotState,
  loadSnapshotState,
  diffSnapshots,
  findScopedBackendNodeId,
  findTopmostModalBackendNodeId,
  captureA11ySnapshot,
  createRefHelpers,
  OVERLAY_ID,
  collectRefBoxes,
  withAnnotatedOverlay,
};

/**
 * Connect over CDP with an actionable message when Chrome is not running.
 */
export async function connectOverCdpSafe(chromium, cdpUrl) {
  try {
    return await chromium.connectOverCDP(cdpUrl);
  } catch (err) {
    const msg = err?.message || String(err);
    if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|fetch failed/i.test(msg)) {
      throw new Error(
        `Cannot connect to Chrome CDP at ${cdpUrl} (${msg}). Start the repo Chrome first via ".browser/bin/chrome.sh start" or pass CDP_URL/--cdp.`
      );
    }
    throw err;
  }
}

/**
 * Connect to an existing repo Chrome over CDP with focus-safe guards enabled by default.
 */
export async function connectFocusSafe(
  cdpUrl = '',
  {
    allowFocus = process.env.BROWSER_FOCUS === '1',
    defaultTimeout = Number(process.env.BROWSER_DEFAULT_TIMEOUT) || 0,
    cwd = process.cwd(),
    skipOwnershipCheck = process.env.BROWSER_SKIP_OWNERSHIP_CHECK === '1',
    tab = '',
    newTab = false,
  } = {}
) {
  const resolvedCdpUrl = resolveCdpUrl(cdpUrl, cwd);
  if (!skipOwnershipCheck) {
    const ownership = verifyRepoBrowserOwnership(resolvedCdpUrl, cwd);
    if (ownership.conflict) {
      throw new Error(
        `Refusing to attach to ${resolvedCdpUrl}: port is held by another process (${ownership.output || 'chrome.sh status exit 3'}). Start this repo on a free port with BROWSER_CDP_PORT=<free-port> .browser/bin/chrome.sh start.`
      );
    }
    if (ownership.unverifiable) {
      throw new Error(
        `Refusing to attach to ${resolvedCdpUrl}: port ownership could not be verified (${ownership.output || 'chrome.sh status unverifiable'}). Fix lsof/ss/permissions or set BROWSER_SKIP_OWNERSHIP_CHECK=1 if attaching intentionally.`
      );
    }
  }
  const { chromium } = await loadPlaywrightCore();
  const browser = await connectOverCdpSafe(chromium, resolvedCdpUrl);
  const state = { usedDeviceEmulation: false };
  let cleanupFocusGuards = null;
  let cdp = null;
  let closed = false;

  try {
    const ctx = browser.contexts()[0];
    if (!ctx) {
      throw new Error(`No browser context found on CDP endpoint ${resolvedCdpUrl}`);
    }
    const page = await selectPrimaryPage(browser, ctx, {
      allowFocus,
      tab,
      newTab,
      cdpUrl: resolvedCdpUrl,
      cwd,
    });
    cdp = await ctx.newCDPSession(page);

    if (!allowFocus) {
      cleanupFocusGuards = await applyNoFocusGuards({ browser, ctx, page, cdp, state });
    }
    if (Number.isFinite(defaultTimeout) && defaultTimeout > 0) {
      page.setDefaultTimeout(defaultTimeout);
    }

    const close = async () => {
      if (closed) return;
      closed = true;
      if (cleanupFocusGuards) {
        await cleanupFocusGuards().catch(() => {});
      }
      if (cdp && state.usedDeviceEmulation) {
        await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
      }
      if (cdp) {
        await cdp.detach().catch(() => {});
      }
      await browser.close().catch(() => {});
    };

    const refHelpers = createRefHelpers({ page, cdp, cdpUrl: resolvedCdpUrl, cwd, tabKey: tab });

    const captureSnapshot = async (snapOpts = {}) => {
      const snap = await captureA11ySnapshot(page, cdp, snapOpts);
      refHelpers.setRefs(snap.refs);
      if (snapOpts.save !== false) {
        saveSnapshotState(refHelpers.statePath, {
          url: snap.url,
          capturedAt: snap.capturedAt,
          modalScoped: snap.modalScoped,
          text: snap.text,
          refs: snap.refs,
        });
      }
      return snap;
    };

    const diffSnapshot = async (diffOpts = {}) => {
      let baselineText = null;
      let mode = 'initial';
      if (typeof diffOpts.baselineText === 'string') {
        baselineText = diffOpts.baselineText;
        mode = 'baseline';
      } else if (diffOpts.baselineFile) {
        baselineText = fs.readFileSync(path.resolve(diffOpts.baselineFile), 'utf8');
        mode = 'baseline';
      } else {
        const prev = loadSnapshotState(refHelpers.statePath);
        if (prev && typeof prev.text === 'string') {
          baselineText = prev.text;
          mode = 'previous';
        }
      }
      const snapshot = await captureSnapshot(diffOpts);
      if (baselineText === null) {
        return {
          mode,
          changed: false,
          added: 0,
          removed: 0,
          text: '',
          truncated: false,
          snapshot,
          note: 'No previous snapshot baseline; saved current snapshot.',
        };
      }
      const diff = diffSnapshots(baselineText, snapshot.text, {
        maxLines: diffOpts.diffMaxLines ?? diffOpts.maxLines ?? 120,
        maxChars: diffOpts.diffMaxChars ?? 6000,
      });
      return { mode, ...diff, snapshot };
    };

    return {
      browser,
      ctx,
      page,
      cdp,
      setViewport: (spec) => applyViewport(page, cdp, spec, state),
      assertNotMinimized: () => assertNotMinimized(cdp),
      assertNoAuthChallenge: (opts = {}) =>
        assertNoAuthChallenge(page, {
          ...opts,
          onBlocked: async (payload) => {
            if (typeof opts.onBlocked === 'function') {
              await opts.onBlocked(payload);
            }
            await close().catch(() => {});
          },
        }),
      captureSnapshot,
      diffSnapshot,
      clearSiteData: (origin, o) => clearSiteData(cdp, origin, o),
      executeSteps: (steps, stepOpts = {}) =>
        executeSteps(steps, {
          cdp,
          refHelpers,
          setViewport: (spec) => applyViewport(page, cdp, spec, state),
          navigate: (url, navOpts = {}) =>
            page.goto(url, { waitUntil: navOpts.waitUntil || 'domcontentloaded', timeout: navOpts.timeout || 15000 }),
          checkAuthGate: () => assertNoAuthChallenge(page, { throwOnBlock: true }),
          takeSnapshot: captureSnapshot,
          ...stepOpts,
        }),
      resolveRef: refHelpers.resolveRef,
      clickRef: refHelpers.clickRef,
      fillRef: refHelpers.fillRef,
      checkActionability: refHelpers.checkActionability,
      withAnnotatedOverlay: (refs, fn, o) => withAnnotatedOverlay(page, cdp, refs, fn, o),
      close,
    };
  } catch (err) {
    if (cleanupFocusGuards) {
      await cleanupFocusGuards().catch(() => {});
    }
    if (cdp) {
      await cdp.detach().catch(() => {});
    }
    await browser.close().catch(() => {});
    throw err;
  }
}

function isConnectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(fileURLToPath(import.meta.url)) ===
      fs.realpathSync(path.resolve(process.argv[1]))
    );
  } catch {
    return false;
  }
}

if (isConnectEntrypoint()) {
  const args = process.argv.slice(2);
  if (args.includes('--doctor') || args.includes('--bootstrap')) {
    runDoctor({ bootstrap: args.includes('--bootstrap') }).catch((err) => {
      console.log(JSON.stringify({ status: 'FAIL', error: truncate(err?.message || String(err), 300) }));
      process.exitCode = 1;
    });
  } else {
    console.log('Usage: node cdp-connect.mjs --doctor [--bootstrap]');
    process.exitCode = 2;
  }
}
