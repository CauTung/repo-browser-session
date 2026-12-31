/**
 * Focus-safe CDP viewport, background tab creation, and window-focus guards.
 */
import { loadTabRegistry, resolveTabRegistryPath, saveTabRegistry } from './cdp-client.mjs';

const guardedPages = new WeakSet();
const guardedContexts = new WeakSet();

function isUsablePage(p) {
  try {
    if (p.isClosed()) return false;
    const u = p.url();
    return (
      !u.startsWith('devtools://') &&
      !u.startsWith('chrome-extension://') &&
      !u.startsWith('chrome://')
    );
  } catch {
    return false;
  }
}

async function getPageTargetId(ctx, page) {
  const tmpCdp = await ctx.newCDPSession(page).catch(() => null);
  if (!tmpCdp) return '';
  try {
    const info = await tmpCdp.send('Target.getTargetInfo').catch(() => null);
    return info?.targetInfo?.targetId || '';
  } finally {
    await tmpCdp.detach().catch(() => {});
  }
}

/**
 * Pick the primary usable tab (skipping closed, devtools://, chrome://, and extension tabs),
 * or reuse/create a dedicated tab when `tab` or `newTab` is requested.
 */
export async function selectPrimaryPage(
  browser,
  ctx,
  { allowFocus = false, tab = '', newTab = false, cdpUrl = '', cwd = process.cwd() } = {}
) {
  const tabKey = String(tab || '').trim();
  const usable = ctx.pages().filter(isUsablePage);

  if (!tabKey && !newTab) {
    if (usable[0]) return usable[0];
    return allowFocus ? ctx.newPage() : createBackgroundPage(browser, ctx);
  }

  const registryPath = resolveTabRegistryPath(cdpUrl, cwd);
  const registry = tabKey ? loadTabRegistry(registryPath) : {};
  const desiredId = tabKey ? registry[tabKey] || tabKey : '';

  if (!newTab && tabKey && usable.length > 0) {
    for (const p of usable) {
      const tid = await getPageTargetId(ctx, p);
      if (tid && (tid === tabKey || tid === desiredId)) {
        if (registry[tabKey] !== tid) {
          registry[tabKey] = tid;
          saveTabRegistry(registryPath, registry);
        }
        return p;
      }
    }
  }

  const created = allowFocus ? await ctx.newPage() : await createBackgroundPage(browser, ctx);
  if (tabKey) {
    const tid = await getPageTargetId(ctx, created);
    if (tid) {
      const nextReg = loadTabRegistry(registryPath);
      nextReg[tabKey] = tid;
      saveTabRegistry(registryPath, nextReg);
    }
  }
  return created;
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
      throw new Error(`Invalid viewport dimensions: ${JSON.stringify(viewportSpec)}`);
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

  const spec = String(viewportSpec).trim().toLowerCase();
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
    const width = Number(m[1]);
    const height = Number(m[2]);
    if (width <= 0 || height <= 0) {
      throw new Error(`Invalid viewport "${viewportSpec}": width and height must be > 0.`);
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
      dontSetVisibleSize: true,
    });
    state.usedDeviceEmulation = true;
    return;
  }
  throw new Error(
    `Invalid viewport "${viewportSpec}". Expected "desktop", "mobile", or "WxH" (e.g. "1440x900").`
  );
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
