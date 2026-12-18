/**
 * Shared focus-safe Playwright-Core CDP connector for repo-browser-session.
 * Resolves playwright-core from the shared cache (~/.cache/repo-browser-session),
 * connects over CDP, and prevents headed Chrome windows from stealing OS focus.
 */
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const guardedPages = new WeakSet();
const guardedContexts = new WeakSet();

/**
 * Resolve playwright-core from cwd ancestors, NODE_PATH, or shared cache.
 */
export async function loadPlaywrightCore() {
  const searchPaths = [];
  let cur = process.cwd();
  while (true) {
    searchPaths.push(path.join(cur, 'node_modules'));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (process.env.NODE_PATH) {
    for (const p of process.env.NODE_PATH.split(path.delimiter)) {
      if (p) searchPaths.push(p);
    }
  }
  const home = os.homedir();
  searchPaths.push(
    path.join(home, '.cache', 'repo-browser-session', 'node_modules'),
    path.join(home, '.local', 'share', 'repo-browser-session', 'node_modules')
  );

  const req = createRequire(import.meta.url);
  try {
    const resolved = req.resolve('playwright-core', { paths: searchPaths });
    const mod = await import(pathToFileURL(resolved).href);
    return mod.chromium ? mod : (mod.default ?? mod);
  } catch {
    try {
      const mod = await import('playwright-core');
      return mod.chromium ? mod : (mod.default ?? mod);
    } catch {
      throw new Error(
        'Cannot resolve "playwright-core". Install once in shared cache without browsers: `mkdir -p ~/.cache/repo-browser-session && pnpm --dir ~/.cache/repo-browser-session add playwright-core`'
      );
    }
  }
}

/**
 * Emulate desktop/mobile/custom viewport via CDP without resizing the OS window.
 */
export async function applyViewport(page, cdp, viewportSpec, state = {}) {
  if (!viewportSpec) return;

  if (typeof viewportSpec === 'object') {
    const width = Number(viewportSpec.width);
    const height = Number(viewportSpec.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    const mobile = Boolean(viewportSpec.mobile);
    const deviceScaleFactor = Number(viewportSpec.deviceScaleFactor) || (mobile ? 2 : 1);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor,
      mobile,
      dontSetVisibleSize: true,
    });
    state.usedDeviceEmulation = true;
    return;
  }

  const spec = String(viewportSpec).toLowerCase();
  if (spec === 'mobile') {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 375,
      height: 812,
      deviceScaleFactor: 2,
      mobile: true,
      dontSetVisibleSize: true,
    });
    state.usedDeviceEmulation = true;
    return;
  }
  if (spec === 'desktop') {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
      dontSetVisibleSize: true,
    });
    state.usedDeviceEmulation = true;
    return;
  }
  const m = /^(\d+)x(\d+)$/.exec(spec);
  if (m) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: Number(m[1]),
      height: Number(m[2]),
      deviceScaleFactor: 1,
      mobile: false,
      dontSetVisibleSize: true,
    });
    state.usedDeviceEmulation = true;
  }
}

/**
 * Create a new tab in the background via CDP so it does not activate the window.
 */
export async function createBackgroundPage(browser, ctx, fallbackNewPage) {
  const existing = new Set(ctx.pages());
  const bCdp = await browser.newBrowserCDPSession().catch(() => null);
  if (bCdp) {
    try {
      await bCdp.send('Target.createTarget', {
        url: 'about:blank',
        background: true,
      });
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const added = ctx.pages().find((p) => !existing.has(p));
        if (added) return added;
        await new Promise((r) => setTimeout(r, 40));
      }
    } catch {
      // Fall back to Playwright newPage below if Target.createTarget fails
    } finally {
      await bCdp.detach().catch(() => {});
    }
  }
  const createFn = typeof fallbackNewPage === 'function' ? fallbackNewPage : () => ctx.newPage();
  return createFn();
}

/**
 * Neutralize focus-stealing Playwright calls (bringToFront, setViewportSize, newPage, window.focus).
 */
export async function applyNoFocusGuards({ browser, ctx, page, cdp, state = {} }) {
  const cleanups = [];
  const extraEmulatedCdps = new Set();

  const guardPage = async (targetPage, targetCdp) => {
    if (!targetPage || guardedPages.has(targetPage)) return;
    guardedPages.add(targetPage);

    targetPage.bringToFront = async () => {
      await targetCdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    };

    targetPage.setViewportSize = async ({ width, height }) => {
      await targetCdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
        dontSetVisibleSize: true,
      });
      if (targetCdp === cdp) {
        state.usedDeviceEmulation = true;
      } else {
        extraEmulatedCdps.add(targetCdp);
      }
    };

    await targetCdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    targetPage.on('framenavigated', (frame) => {
      if (frame === targetPage.mainFrame()) {
        targetCdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      }
    });

    const { identifier } = await targetCdp
      .send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.focus = () => {};' })
      .catch(() => ({ identifier: null }));
    await targetPage.evaluate(() => { window.focus = () => {}; }).catch(() => {});

    if (identifier) {
      cleanups.push(async () => {
        await targetCdp
          .send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
          .catch(() => {});
      });
    }
  };

  await guardPage(page, cdp);

  if (!guardedContexts.has(ctx)) {
    guardedContexts.add(ctx);
    const origNewPage = ctx.newPage.bind(ctx);
    ctx.newPage = async () => {
      const p = await createBackgroundPage(browser, ctx, origNewPage);
      const pCdp = await ctx.newCDPSession(p);
      await guardPage(p, pCdp);
      cleanups.push(async () => {
        if (extraEmulatedCdps.has(pCdp)) {
          await pCdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
        }
        await pCdp.detach().catch(() => {});
      });
      return p;
    };
  }

  return async () => {
    for (const fn of cleanups) {
      await fn();
    }
  };
}

/**
 * Fail fast if a visible Chrome window is minimized (minimized windows stop compositing frames).
 */
export async function assertNotMinimized(cdp) {
  if (!cdp) return;
  const info = await cdp.send('Browser.getWindowForTarget').catch(() => null);
  if (info?.bounds?.windowState === 'minimized') {
    throw new Error(
      'Chrome window is minimized — Chromium stops compositing frames while minimized, causing screenshots to hang. Unminimize the window (leave it behind other windows), switch to --headless, or use --xvfb.'
    );
  }
}

/**
 * Connect to an existing repo Chrome over CDP with focus-safe guards enabled by default.
 */
export async function connectFocusSafe(
  cdpUrl = process.env.CDP_URL || 'http://127.0.0.1:9333',
  { allowFocus = process.env.BROWSER_FOCUS === '1' } = {}
) {
  const { chromium } = await loadPlaywrightCore();
  const browser = await chromium.connectOverCDP(cdpUrl);
  const state = { usedDeviceEmulation: false };
  let cleanupFocusGuards = null;
  let cdp = null;

  try {
    const ctx = browser.contexts()[0];
    if (!ctx) {
      throw new Error(`No browser context found on CDP endpoint ${cdpUrl}`);
    }
    const page =
      ctx.pages()[0] ??
      (allowFocus ? await ctx.newPage() : await createBackgroundPage(browser, ctx));
    cdp = await ctx.newCDPSession(page);

    if (!allowFocus) {
      cleanupFocusGuards = await applyNoFocusGuards({ browser, ctx, page, cdp, state });
    }

    return {
      browser,
      ctx,
      page,
      cdp,
      setViewport: (spec) => applyViewport(page, cdp, spec, state),
      assertNotMinimized: () => assertNotMinimized(cdp),
      close: async () => {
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
      },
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
