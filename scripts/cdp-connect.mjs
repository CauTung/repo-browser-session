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
const MAX_TEXT = 200;

export function truncate(str, max = MAX_TEXT) {
  const s = String(str ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

export class NeedsManualActionError extends Error {
  constructor(payload) {
    super(payload?.detail || 'Manual authentication or challenge action required');
    this.name = 'NeedsManualActionError';
    this.code = 'NEEDS_MANUAL_ACTION';
    this.exitCode = 2;
    this.payload = payload;
    this.gate = payload;
    this.url = payload?.url || '';
  }
}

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
 * Pure detector for login, storefront password, BigCommerce preview code,
 * and CAPTCHA/bot challenges from a captured DOM/URL snapshot.
 */
export function detectBlockingGateSnapshot({
  url = '',
  title = '',
  bodyTextSample = '',
  selectors = {},
  allowLoginPage = false,
} = {}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    parsedUrl = null;
  }

  const hostname = (parsedUrl?.hostname || '').toLowerCase();
  const pathname = (parsedUrl?.pathname || '').toLowerCase();
  const normalizedPath = pathname.replace(/\/+$/, '') || '/';
  const titleStr = String(title || '');
  const bodyStr = String(bodyTextSample || '');

  const manualNextStep =
    'Stop retrying automatically. Start or switch to a visible session (`BROWSER_HEADLESS=0 .browser/bin/chrome.sh start`), ask the user to complete the login/preview-code/CAPTCHA step once manually in that window, then re-run this check.';

  // 1. CAPTCHA / anti-bot challenges (avoid false positives from passive footer badges on full storefronts)
  const isChallengeUrl =
    /\/challenge(?:\/|$)/i.test(pathname) ||
    /\/challenges\/user_verification/i.test(pathname) ||
    /\/cdn-cgi\/challenge-platform/i.test(pathname);
  const isChallengeTitle =
    /just a moment|attention required|verify you are human/i.test(titleStr);
  const isChallengeBody =
    /verify you are human|checking your browser before accessing/i.test(bodyStr);
  const isChallengeForm = Boolean(
    selectors.hasChallengeForm || selectors.hasCfChallenge
  );
  const hasCaptchaMarkup = Boolean(
    selectors.hasTurnstile ||
      selectors.hasVisibleCaptchaWidget ||
      selectors.hasHCaptcha ||
      selectors.hasRecaptcha
  );
  const isChallengeWidget = hasCaptchaMarkup && !selectors.hasStorefrontLandmarks;

  if (
    isChallengeUrl ||
    isChallengeTitle ||
    isChallengeBody ||
    isChallengeForm ||
    isChallengeWidget
  ) {
    return {
      reason: 'CAPTCHA_OR_CHALLENGE',
      platform: hostname.includes('shopify')
        ? 'shopify'
        : hostname.includes('bigcommerce')
          ? 'bigcommerce'
          : 'web',
      detail: truncate(`Blocked by CAPTCHA or anti-bot challenge at ${url || '(unknown url)'}`),
      nextStep: manualNextStep,
    };
  }

  // 2. Shopify Storefront Password page
  if (normalizedPath.endsWith('/password') || selectors.hasShopifyPasswordForm) {
    return {
      reason: 'SHOPIFY_STOREFRONT_PASSWORD',
      platform: 'shopify',
      detail: truncate(`Shopify storefront password gate detected at ${url}`),
      nextStep: manualNextStep,
    };
  }

  // 3. Shopify Admin / Accounts / Generic /login gate
  if (
    !allowLoginPage &&
    (hostname === 'accounts.shopify.com' ||
      (hostname === 'admin.shopify.com' && Boolean(selectors.hasPasswordInput)) ||
      (/\/login(?:\/|$)/i.test(pathname) && Boolean(selectors.hasPasswordInput)))
  ) {
    const isShopify = hostname.includes('shopify');
    return {
      reason: isShopify ? 'SHOPIFY_LOGIN_REQUIRED' : 'LOGIN_REQUIRED',
      platform: isShopify ? 'shopify' : 'web',
      detail: truncate(`${isShopify ? 'Shopify login' : 'Login'} required at ${url}`),
      nextStep: manualNextStep,
    };
  }

  // 4. BigCommerce Preview Code gate
  if (
    /\/preview-code(?:\/|$)/i.test(pathname) ||
    selectors.hasBcPreviewCodeForm ||
    /enter preview code|preview code to view/i.test(bodyStr)
  ) {
    return {
      reason: 'BIGCOMMERCE_PREVIEW_CODE_REQUIRED',
      platform: 'bigcommerce',
      detail: truncate(`BigCommerce preview code required at ${url}`),
      nextStep: manualNextStep,
    };
  }

  // 5. BigCommerce Login gate
  if (
    !allowLoginPage &&
    (hostname === 'login.bigcommerce.com' ||
      (/\/login\.php(?:\/|$)/i.test(pathname) && Boolean(selectors.hasPasswordInput)))
  ) {
    return {
      reason: 'BIGCOMMERCE_LOGIN_REQUIRED',
      platform: 'bigcommerce',
      detail: truncate(`BigCommerce login required at ${url}`),
      nextStep: manualNextStep,
    };
  }

  return null;
}

/**
 * Capture DOM/URL snapshot from a Playwright page for gate detection.
 */
export async function captureGateSnapshot(page) {
  return page.evaluate(() => {
    const has = (sel) => Boolean(document.querySelector(sel));
    const isVisibleWidget = (el) => {
      if (!el || el.closest('.grecaptcha-badge')) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
        return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const captchaNodes = Array.from(
      document.querySelectorAll(
        'iframe[src*="challenges.cloudflare.com"], .cf-turnstile, iframe[src*="hcaptcha.com"], .h-captcha, iframe[src*="recaptcha"], .g-recaptcha'
      )
    );
    const bodyText = (document.body?.innerText || '').trim();
    const hasStorefrontLandmarks =
      Boolean(
        document.querySelector(
          'header, nav, main, [data-product-form], form[action*="/cart/add"], .productView, .product-form'
        )
      ) && bodyText.length >= 1200;

    return {
      url: window.location.href,
      title: document.title || '',
      bodyTextSample: bodyText.slice(0, 600),
      selectors: {
        hasChallengeForm: has(
          'form[action*="/challenge"], #challenge-form, #cf-challenge-running, .cf-challenge-container'
        ),
        hasTurnstile: has(
          'iframe[src*="challenges.cloudflare.com"], input[name="cf-turnstile-response"], .cf-turnstile'
        ),
        hasVisibleCaptchaWidget: captchaNodes.some(isVisibleWidget),
        hasHCaptcha: has(
          'iframe[src*="hcaptcha.com"], .h-captcha, textarea[name="h-captcha-response"]'
        ),
        hasRecaptcha: has(
          'iframe[src*="recaptcha"], .g-recaptcha, textarea[name="g-recaptcha-response"]'
        ),
        hasCfChallenge: has('#challenge-form, #cf-challenge-running, .cf-challenge-container'),
        hasShopifyPasswordForm:
          has(
            'form[action="/password"], form#login_form[action*="password"], input[name="password"][id="password"]'
          ) && Boolean(window.Shopify),
        hasBcPreviewCodeForm: has(
          'form[action*="preview-code"], input[name="preview_code"], input[name="bc_preview_code"], input[name="guestTkn"]'
        ),
        hasPasswordInput: has('input[type="password"]'),
        hasStorefrontLandmarks,
      },
    };
  });
}

/**
 * Fail fast with NEEDS_MANUAL_ACTION (exit code 2) if page is on a login or anti-bot challenge gate.
 */
export async function assertNoAuthChallenge(
  page,
  { allowLoginPage = false, throwOnBlock = false, onBlocked = null } = {}
) {
  const snapshot = await captureGateSnapshot(page);
  const gate = detectBlockingGateSnapshot({ ...snapshot, allowLoginPage });
  if (!gate) {
    return { ok: true, url: snapshot.url };
  }

  const payload = {
    status: 'NEEDS_MANUAL_ACTION',
    ...gate,
    url: snapshot.url,
  };

  if (throwOnBlock) {
    throw new NeedsManualActionError(payload);
  }

  console.log(JSON.stringify(payload));
  process.exitCode = 2;
  if (typeof onBlocked === 'function') {
    await onBlocked(payload);
  }
  process.exit(2);
}

/**
 * Connect to an existing repo Chrome over CDP with focus-safe guards enabled by default.
 */
export async function connectFocusSafe(
  cdpUrl = process.env.CDP_URL || 'http://127.0.0.1:9333',
  {
    allowFocus = process.env.BROWSER_FOCUS === '1',
    defaultTimeout = Number(process.env.BROWSER_DEFAULT_TIMEOUT) || 0,
  } = {}
) {
  const { chromium } = await loadPlaywrightCore();
  const browser = await chromium.connectOverCDP(cdpUrl);
  const state = { usedDeviceEmulation: false };
  let cleanupFocusGuards = null;
  let cdp = null;
  let closed = false;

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
