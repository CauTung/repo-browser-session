/**
 * Shared focus-safe Playwright-Core CDP connector for repo-browser-session.
 * Resolves playwright-core from the shared cache (~/.cache/repo-browser-session),
 * connects over CDP, and prevents headed Chrome windows from stealing OS focus.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
 * Resolve the repo-browser-session skill root across Gemini/Antigravity (default),
 * Claude Code, Codex CLI, and generic .agents/skills installations.
 */
export function resolveSkillDir(cwd = process.cwd(), home = os.homedir()) {
  const candidates = [
    process.env.REPO_BROWSER_SKILL_DIR,
    path.join(cwd, '.gemini', 'skills', 'repo-browser-session'),
    path.join(cwd, '.claude', 'skills', 'repo-browser-session'),
    path.join(cwd, '.codex', 'skills', 'repo-browser-session'),
    path.join(cwd, '.agents', 'skills', 'repo-browser-session'),
    path.join(home, '.gemini', 'config', 'skills', 'repo-browser-session'),
    path.join(home, '.gemini', 'antigravity', 'skills', 'repo-browser-session'),
    path.join(home, '.claude', 'skills', 'repo-browser-session'),
    path.join(home, '.codex', 'skills', 'repo-browser-session'),
    path.join(home, '.agents', 'skills', 'repo-browser-session'),
  ];
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, 'scripts', 'cdp-connect.mjs'))) {
      return dir;
    }
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/**
 * Resolve CDP endpoint URL from explicit arg, env vars, or <cwd>/.browser/config.env.
 */
export function resolveCdpUrl(explicitUrl = '', cwd = process.cwd()) {
  if (explicitUrl) return explicitUrl;
  if (process.env.CDP_URL) return process.env.CDP_URL;
  const envPort = Number(process.env.BROWSER_CDP_PORT || '');
  if (Number.isInteger(envPort) && envPort > 0) {
    return `http://127.0.0.1:${envPort}`;
  }
  const configPath = path.join(cwd, '.browser', 'config.env');
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      const cdpMatch = /^\s*BROWSER_CDP_PORT\s*=\s*["']?(\d+)["']?/m.exec(raw);
      const portMatch = /^\s*BROWSER_PORT\s*=\s*["']?(\d+)["']?/m.exec(raw);
      const port = Number((cdpMatch || portMatch)?.[1] || '');
      if (Number.isInteger(port) && port > 0) {
        return `http://127.0.0.1:${port}`;
      }
    } catch {
      // ignore unreadable config.env and fall back
    }
  }
  return 'http://127.0.0.1:9333';
}

/**
 * Verify repo .browser/bin/chrome.sh ownership for loopback CDP endpoints so we never
 * attach to another repo's Chrome when config.env ports collide.
 */
export function verifyRepoBrowserOwnership(cdpUrl, cwd = process.cwd()) {
  const chromeSh = path.join(cwd, '.browser', 'bin', 'chrome.sh');
  if (!fs.existsSync(chromeSh)) {
    return { checked: false, owned: false, conflict: false, exitCode: null, output: '' };
  }
  let port = '';
  try {
    const u = new URL(cdpUrl);
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
      port = u.port || '';
    }
  } catch {
    // ignore malformed URL
  }
  const env = { ...process.env };
  if (port) env.BROWSER_CDP_PORT = port;
  const res = spawnSync(chromeSh, ['status'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 5000,
  });
  const output = truncate(`${res.stderr || ''}\n${res.stdout || ''}`.trim(), 240);
  return {
    checked: true,
    owned: res.status === 0,
    conflict: res.status === 3,
    exitCode: res.status,
    output,
  };
}

/**
 * Pick the primary usable tab (skipping closed, devtools://, chrome://, and extension tabs).
 */
export async function selectPrimaryPage(browser, ctx, { allowFocus = false } = {}) {
  const existing = ctx.pages().find((p) => {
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
  });
  if (existing) return existing;
  return allowFocus ? ctx.newPage() : createBackgroundPage(browser, ctx);
}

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

export function resolveCacheDir(home = os.homedir()) {
  return process.env.REPO_BROWSER_CACHE_DIR || path.join(home, '.cache', 'repo-browser-session');
}

function getPlaywrightSearchPaths(cwd = process.cwd(), home = os.homedir()) {
  const searchPaths = [];
  let cur = cwd;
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
  if (process.env.REPO_BROWSER_CACHE_DIR) {
    searchPaths.push(path.join(process.env.REPO_BROWSER_CACHE_DIR, 'node_modules'));
  }
  searchPaths.push(
    path.join(home, '.cache', 'repo-browser-session', 'node_modules'),
    path.join(home, '.local', 'share', 'repo-browser-session', 'node_modules')
  );
  return searchPaths;
}

export function findExecutableInPath(binName) {
  if (!binName) return null;
  if (binName.includes(path.sep)) {
    try {
      fs.accessSync(binName, fs.constants.X_OK);
      return binName;
    } catch {
      return null;
    }
  }
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      const st = fs.statSync(candidate);
      if (st.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // keep searching
    }
  }
  return null;
}

export function detectChromeBinary(cwd = process.cwd(), home = os.homedir()) {
  const configPath = path.join(cwd, '.browser', 'config.env');
  const candidates = [];
  if (process.env.BROWSER_CHROME) candidates.push(process.env.BROWSER_CHROME);
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      const m = /^\s*BROWSER_CHROME_PATH\s*=\s*["']?([^"'\n]+)["']?/m.exec(raw);
      if (m?.[1]) candidates.push(m[1].trim());
    } catch {
      // ignore
    }
  }
  candidates.push(
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    path.join(home, 'Applications', 'Google Chrome.app', 'Contents/MacOS/Google Chrome'),
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser'
  );
  for (const c of candidates) {
    const found = findExecutableInPath(c);
    if (found) return found;
  }
  return null;
}

export function probePlaywrightCore(cwd = process.cwd(), home = os.homedir()) {
  const req = createRequire(import.meta.url);
  try {
    const resolved = req.resolve('playwright-core', {
      paths: getPlaywrightSearchPaths(cwd, home),
    });
    return { ok: true, resolvedPath: resolved };
  } catch {
    return { ok: false, resolvedPath: null };
  }
}

/**
 * Install playwright-core into the shared cache without downloading Chromium binaries.
 */
export function bootstrapPlaywrightCache({ cacheDir = resolveCacheDir(), runner = spawnSync } = {}) {
  const pnpmBin = findExecutableInPath('pnpm');
  const npmBin = findExecutableInPath('npm');
  const manager = pnpmBin ? 'pnpm' : npmBin ? 'npm' : null;
  if (!manager) {
    throw new Error('Cannot bootstrap playwright-core cache: neither pnpm nor npm is installed on PATH.');
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const pkgJson = path.join(cacheDir, 'package.json');
  if (!fs.existsSync(pkgJson)) {
    fs.writeFileSync(pkgJson, JSON.stringify({ name: 'repo-browser-session-cache', private: true }, null, 2));
  }

  const args =
    manager === 'pnpm'
      ? ['--dir', cacheDir, 'add', 'playwright-core']
      : ['--prefix', cacheDir, 'install', '--no-save', 'playwright-core'];

  const res = runner(manager, args, {
    encoding: 'utf8',
    env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' },
  });
  if (res.status !== 0) {
    const detail = truncate(res.stderr || res.stdout || `exit ${res.status}`, 240);
    throw new Error(`Failed to bootstrap playwright-core via ${manager} in ${cacheDir}: ${detail}`);
  }
  return { ok: true, manager, cacheDir };
}

/**
 * Resolve playwright-core from cwd ancestors, NODE_PATH, REPO_BROWSER_CACHE_DIR, or shared cache.
 * Set REPO_BROWSER_AUTO_BOOTSTRAP=1 (or pass { autoBootstrap: true }) to install into shared cache if missing.
 */
export async function loadPlaywrightCore({
  autoBootstrap = process.env.REPO_BROWSER_AUTO_BOOTSTRAP === '1',
} = {}) {
  const searchPaths = getPlaywrightSearchPaths();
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
      if (autoBootstrap) {
        bootstrapPlaywrightCache();
        const resolved = req.resolve('playwright-core', { paths: getPlaywrightSearchPaths() });
        const mod = await import(pathToFileURL(resolved).href);
        return mod.chromium ? mod : (mod.default ?? mod);
      }
      throw new Error(
        `Cannot resolve "playwright-core". Bootstrap shared cache once via \`node "${path.join(resolveSkillDir(), 'scripts', 'run-cdp-check.mjs')}" --doctor --bootstrap\` (or \`mkdir -p ~/.cache/repo-browser-session && pnpm --dir ~/.cache/repo-browser-session add playwright-core\`).`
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
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await page.evaluate(() => {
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
    } catch (err) {
      const msg = err?.message || String(err);
      if (
        attempt < 3 &&
        /Execution context was destroyed|Cannot find context with specified id/i.test(msg)
      ) {
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      throw err;
    }
  }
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
  cdpUrl = '',
  {
    allowFocus = process.env.BROWSER_FOCUS === '1',
    defaultTimeout = Number(process.env.BROWSER_DEFAULT_TIMEOUT) || 0,
    cwd = process.cwd(),
  } = {}
) {
  const hasExplicitOverride = Boolean(cdpUrl || process.env.CDP_URL);
  const resolvedCdpUrl = resolveCdpUrl(cdpUrl, cwd);
  if (!hasExplicitOverride) {
    const ownership = verifyRepoBrowserOwnership(resolvedCdpUrl, cwd);
    if (ownership.conflict) {
      throw new Error(
        `Refusing to attach to ${resolvedCdpUrl}: port is held by another process (${ownership.output || 'chrome.sh status exit 3'}). Start this repo on a free port with BROWSER_CDP_PORT=<free-port> .browser/bin/chrome.sh start.`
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

function loadBatchCheckpoint(checkpointPath) {
  if (!checkpointPath || !fs.existsSync(checkpointPath)) {
    return { done: new Set(), failed: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
    if (Array.isArray(parsed)) {
      return { done: new Set(parsed.map(String)), failed: {} };
    }
    return {
      done: new Set(Array.isArray(parsed?.done) ? parsed.done.map(String) : []),
      failed:
        parsed?.failed && typeof parsed.failed === 'object' && !Array.isArray(parsed.failed)
          ? { ...parsed.failed }
          : {},
    };
  } catch {
    return { done: new Set(), failed: {} };
  }
}

function saveBatchCheckpoint(checkpointPath, doneSet, failedMap) {
  if (!checkpointPath) return;
  fs.mkdirSync(path.dirname(checkpointPath), { recursive: true });
  fs.writeFileSync(
    checkpointPath,
    JSON.stringify({ done: [...doneSet], failed: failedMap }, null, 2),
    'utf8'
  );
}

/**
 * Resilient batch runner for bulk UI/API updates.
 * Defaults to sequential pacing (concurrency=1, delayMs=500, jitterMs=400) to avoid
 * triggering Google/Chrome/Cloudflare/Shopify rate-limits or user_verification challenges.
 */
export async function runBatch({
  items = [],
  getId = (item, idx) => String(item?.id ?? item?.handle ?? item?.url ?? idx),
  checkpointPath = '',
  pilot = false,
  retries = 1,
  concurrency = 1,
  delayMs = 500,
  jitterMs = 400,
  backoffMs = 3000,
  assertHealthy = null,
  quiet = false,
  onItem,
} = {}) {
  if (typeof onItem !== 'function') {
    throw new Error('runBatch requires an onItem(item, ctx) callback');
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const list = Array.isArray(items) ? items : [];
  const { done, failed } = loadBatchCheckpoint(checkpointPath);

  const pending = [];
  let skipped = 0;
  for (let i = 0; i < list.length; i += 1) {
    const id = String(getId(list[i], i));
    if (done.has(id)) {
      skipped += 1;
    } else {
      pending.push({ item: list[i], id, index: i });
    }
  }

  const queue = pilot ? pending.slice(0, 1) : pending;
  const maxAttempts = Math.max(1, Number(retries) + 1 || 1);
  const workerCount = Math.max(1, Math.min(queue.length || 1, Number(concurrency) || 1));

  let cursor = 0;
  let attempted = 0;
  let succeeded = 0;
  let abortedGate = null;

  const runWorker = async () => {
    while (!abortedGate) {
      const myPos = cursor;
      cursor += 1;
      if (myPos >= queue.length) break;

      const { item, id, index } = queue[myPos];
      if (myPos > 0) {
        const pace =
          Math.max(0, Number(delayMs) || 0) +
          (jitterMs > 0 ? Math.floor(Math.random() * Number(jitterMs)) : 0);
        if (pace > 0) await sleep(pace);
        if (abortedGate) break;
      }

      attempted += 1;
      let itemOk = false;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          if (typeof assertHealthy === 'function') {
            await assertHealthy();
          }
          await onItem(item, { id, index, attempt });
          done.add(id);
          delete failed[id];
          saveBatchCheckpoint(checkpointPath, done, failed);
          succeeded += 1;
          itemOk = true;
          break;
        } catch (err) {
          if (err?.code === 'NEEDS_MANUAL_ACTION' || err?.exitCode === 2) {
            abortedGate = err.payload || err.gate || { reason: 'CAPTCHA_OR_CHALLENGE', detail: err.message };
            saveBatchCheckpoint(checkpointPath, done, failed);
            break;
          }
          const msg = truncate(err?.message || String(err), 160);
          if (attempt < maxAttempts) {
            const isRateLimited =
              err?.status === 429 || /429|rate.?limit|too many requests/i.test(msg);
            const waitMs = isRateLimited
              ? Math.max((Number(backoffMs) || 3000) * attempt, Number(err?.retryAfterMs) || 0)
              : Math.min(1000 * attempt, Number(backoffMs) || 3000);
            if (waitMs > 0) await sleep(waitMs);
          } else {
            failed[id] = msg;
            saveBatchCheckpoint(checkpointPath, done, failed);
          }
        }
      }
      if (!itemOk && abortedGate) break;
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  const failedEntries = Object.keys(failed).length;
  const status = abortedGate ? 'NEEDS_MANUAL_ACTION' : failedEntries > 0 ? 'FAIL' : 'PASS';
  const summary = {
    status,
    total: list.length,
    skipped,
    attempted,
    succeeded,
    failedCount: failedEntries,
    ...(failedEntries > 0 ? { failed } : {}),
    ...(abortedGate ? { gate: abortedGate } : {}),
    ...(checkpointPath ? { checkpoint: checkpointPath } : {}),
  };

  process.exitCode = status === 'NEEDS_MANUAL_ACTION' ? 2 : status === 'FAIL' ? 1 : 0;
  if (!quiet) {
    console.log(JSON.stringify(summary));
  }
  return summary;
}

/**
 * Inspect Node, Chrome binary, lsof/ss/curl, playwright-core cache, and current repo .browser/.
 * Optionally installs playwright-core into the shared cache when bootstrap=true.
 */
export async function runDoctor({
  cwd = process.cwd(),
  home = os.homedir(),
  bootstrap = false,
  quiet = false,
} = {}) {
  const skillDir = resolveSkillDir(cwd, home);
  const cacheDir = resolveCacheDir(home);
  const nodeMajor = Number(process.versions.node.split('.')[0] || 0);
  const nodeCheck = { ok: nodeMajor >= 18, version: process.version };

  let pw = probePlaywrightCore(cwd, home);
  let bootstrapped = false;
  let bootstrapError = null;
  if (!pw.ok && bootstrap) {
    try {
      bootstrapPlaywrightCache({ cacheDir });
      pw = probePlaywrightCore(cwd, home);
      bootstrapped = pw.ok;
    } catch (err) {
      bootstrapError = err?.message || String(err);
    }
  }

  const chromePath = detectChromeBinary(cwd, home);
  const tools = {
    lsof: Boolean(findExecutableInPath('lsof')),
    ss: Boolean(findExecutableInPath('ss')),
    curl: Boolean(findExecutableInPath('curl')),
    xvfb: Boolean(findExecutableInPath('Xvfb')),
    pnpm: Boolean(findExecutableInPath('pnpm')),
    npm: Boolean(findExecutableInPath('npm')),
  };
  const portToolsOk = (tools.lsof || tools.ss) && tools.curl;

  const browserDir = path.join(cwd, '.browser');
  const hasBrowserDir = fs.existsSync(browserDir);
  const hasChromeSh = fs.existsSync(path.join(browserDir, 'bin', 'chrome.sh'));
  const cdpUrl = resolveCdpUrl('', cwd);
  let cdpReachable = false;
  let sessionStatus = null;
  let portConflict = false;
  let conflictDetail = '';

  if (hasBrowserDir && hasChromeSh) {
    const ownership = verifyRepoBrowserOwnership(cdpUrl, cwd);
    if (ownership.owned) {
      cdpReachable = true;
      sessionStatus = 'up';
    } else if (ownership.conflict) {
      cdpReachable = false;
      sessionStatus = 'conflict';
      portConflict = true;
      conflictDetail = ownership.output;
    } else {
      cdpReachable = false;
      sessionStatus = ownership.exitCode === 1 ? 'down' : 'unknown';
    }
  } else if (hasBrowserDir && typeof fetch === 'function') {
    try {
      const res = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(800) });
      cdpReachable = res.ok;
    } catch {
      cdpReachable = false;
    }
  }

  const fixes = [];
  if (!nodeCheck.ok) fixes.push('Upgrade Node.js to >= 18');
  if (!pw.ok) {
    fixes.push(
      `node "${path.join(skillDir, 'scripts', 'run-cdp-check.mjs')}" --doctor --bootstrap`
    );
  }
  if (!chromePath) {
    fixes.push('Install Google Chrome / Chromium or set BROWSER_CHROME=/path/to/chrome');
  }
  if (!portToolsOk) {
    fixes.push('Install curl and either lsof or iproute2 (ss)');
  }
  if (portConflict) {
    fixes.push(
      `Configured port ${cdpUrl} is held by another process; run with BROWSER_CDP_PORT=<free-port> or update .browser/config.env`
    );
  }

  const ok = nodeCheck.ok && pw.ok && Boolean(chromePath) && portToolsOk && !portConflict;
  const report = {
    status: ok ? 'PASS' : 'FAIL',
    platform: process.platform,
    skillDir,
    cacheDir,
    node: nodeCheck,
    playwrightCore: {
      ok: pw.ok,
      ...(pw.resolvedPath ? { path: pw.resolvedPath } : {}),
      ...(bootstrapped ? { bootstrapped: true } : {}),
      ...(bootstrapError ? { bootstrapError } : {}),
    },
    chrome: {
      ok: Boolean(chromePath),
      ...(chromePath ? { path: chromePath } : {}),
    },
    tools,
    repoBrowser: {
      exists: hasBrowserDir,
      configEnv: fs.existsSync(path.join(browserDir, 'config.env')),
      chromeSh: hasChromeSh,
      cdpUrl,
      ...(hasBrowserDir ? { cdpReachable } : {}),
      ...(sessionStatus ? { sessionStatus } : {}),
      ...(portConflict ? { portConflict: true, conflictDetail } : {}),
    },
    ...(fixes.length > 0 ? { fixes } : {}),
  };

  process.exitCode = ok ? 0 : 1;
  if (!quiet) {
    console.log(JSON.stringify(report));
  }
  return report;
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
