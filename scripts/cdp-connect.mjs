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
  detectBlockingGateSnapshot,
  NeedsManualActionError,
} from './lib/gates.mjs';
import { runBatch } from './lib/batch.mjs';
import { runDoctor } from './lib/doctor.mjs';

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
  detectBlockingGateSnapshot,
  captureGateSnapshot,
  assertNoAuthChallenge,
  runBatch,
  runDoctor,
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
    const page = await selectPrimaryPage(browser, ctx, { allowFocus });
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
