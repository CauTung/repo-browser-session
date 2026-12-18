#!/usr/bin/env node
/**
 * Low-token Playwright-Core CDP runner for repo-browser-session.
 * Connects to an already-running Chrome instance over CDP, detects login /
 * preview-code / CAPTCHA gates early, optionally blocks noisy 3rd-party scripts,
 * runs multi-viewport layout/selector checks or custom modules, and emits one compact JSON line.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  loadPlaywrightCore,
  applyViewport,
  createBackgroundPage,
  applyNoFocusGuards,
  assertNotMinimized,
  connectFocusSafe,
} from './cdp-connect.mjs';

export {
  loadPlaywrightCore,
  applyViewport,
  createBackgroundPage,
  applyNoFocusGuards,
  assertNotMinimized,
  connectFocusSafe,
};

const MAX_ITEMS = 15;
const MAX_TEXT = 200;
const PREVIEW_COOKIE_NAMES = new Set([
  'preview_theme_id',
  '__prerender_bypass',
  '__next_preview_data',
]);

export const THIRD_PARTY_BLOCK_HOSTS = [
  'googletagmanager.com',
  'google-analytics.com',
  'connect.facebook.net',
  'analytics.tiktok.com',
  'static.klaviyo.com',
  'a.klaviyo.com',
  'static-tracking.klaviyo.com',
  'hotjar.com',
  'clarity.ms',
  'gorgias.chat',
  'intercom.io',
  'widget.intercom.io',
  'privy.com',
  'justuno.com',
  'attentivemobile.com',
  'doubleclick.net',
  'sc-static.net',
  'ct.pinterest.com',
  'bat.bing.com',
];

function truncate(str, max = MAX_TEXT) {
  const s = String(str ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

function pushCapped(arr, item) {
  if (arr.length < MAX_ITEMS) arr.push(item);
}

/**
 * Returns true if urlStr belongs to a noisy third-party marketing/analytics/popup host.
 */
export function shouldBlockThirdParty(urlStr) {
  let hostname;
  try {
    hostname = new URL(urlStr).hostname.toLowerCase();
  } catch {
    return false;
  }
  return THIRD_PARTY_BLOCK_HOSTS.some(
    (host) => hostname === host || hostname.endsWith(`.${host}`)
  );
}

/**
 * Determines whether an HTTP >= 400 response is a critical failure vs benign noise.
 * Ignores /favicon.ico 404s; catches errors on any allowed origin (including canonical redirects)
 * and critical storefront cart/GraphQL API endpoints.
 */
export function isCriticalHttpFailure(urlStr, status, allowedOrigins) {
  if (status < 400) return false;
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return false;
  }
  if (status === 404 && u.pathname.toLowerCase().endsWith('/favicon.ico')) {
    return false;
  }
  const origins =
    allowedOrigins instanceof Set
      ? allowedOrigins
      : new Set(
          Array.isArray(allowedOrigins)
            ? allowedOrigins.filter(Boolean)
            : allowedOrigins
              ? [allowedOrigins]
              : []
        );
  if (origins.has(u.origin)) return true;
  return (
    u.pathname.includes('/cart.js') ||
    u.pathname.includes('/cart/') ||
    u.pathname.includes('/api/storefront/') ||
    u.pathname.includes('/graphql')
  );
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

  // 3. Shopify Admin / Accounts login
  if (
    !allowLoginPage &&
    (hostname === 'accounts.shopify.com' ||
      (hostname === 'admin.shopify.com' && Boolean(selectors.hasPasswordInput)))
  ) {
    return {
      reason: 'SHOPIFY_LOGIN_REQUIRED',
      platform: 'shopify',
      detail: truncate(`Shopify login required at ${url}`),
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
 * Pure evaluator for Live / Production environment verification.
 * Ensures no preview theme, preview bar, or preview cookies are active.
 */
export function evaluateLiveGate({
  url = '',
  shopifyTheme = null,
  hasPreviewBar = false,
  previewCookies = [],
} = {}) {
  const problems = [];

  if (shopifyTheme && shopifyTheme.role !== 'main') {
    problems.push(
      `Shopify theme role is "${shopifyTheme.role ?? 'unknown'}" (id=${shopifyTheme.id ?? 'unknown'}), expected "main"`
    );
  }
  if (hasPreviewBar) {
    problems.push('Shopify preview bar (#PBarNextFrameWrapper) is present in DOM');
  }
  const foundPreviewCookies = (previewCookies || []).filter((c) => {
    const name = typeof c === 'string' ? c : c?.name;
    return PREVIEW_COOKIE_NAMES.has(name);
  });
  if (foundPreviewCookies.length > 0) {
    const names = foundPreviewCookies.map((c) => (typeof c === 'string' ? c : c.name));
    problems.push(`Preview cookies active: ${[...new Set(names)].join(', ')}`);
  }

  if (problems.length === 0) {
    return { ok: true };
  }

  return {
    ok: false,
    reason: 'DIRTY_PREVIEW_SESSION',
    details: problems,
    url,
    nextStep:
      'Do NOT wipe .browser/profile login cookies. Start a clean throwaway session on a free port (`BROWSER_TMP_PROFILE=1 BROWSER_CDP_PORT=<free-port> .browser/bin/chrome.sh start`) and re-run --live against that CDP URL.',
  };
}

function printHelp() {
  console.log(`Usage: node run-cdp-check.mjs [options]

Options:
  --cdp <url>             CDP endpoint URL (env: CDP_URL, default: http://127.0.0.1:9333)
  --url <url>             Target URL to navigate to (env: APP_URL)
  --check <path.mjs|->    Custom ESM check module (or '-' for stdin) exporting default or run({ page, ctx, cdp, setViewport, evidenceDir, args })
  --eval <code>           Inline async JS body receiving { page, ctx, cdp, setViewport, evidenceDir, args }
  --viewport <spec>       Single viewport: desktop | mobile | WxH (e.g. 1440x900)
  --viewports <csv>       Multiple viewports in one run (e.g. desktop,mobile)
  --expect <selector>     Assert selector exists & is visible (repeatable)
  --inspect <selector>    Extract compact count/visible/text/rect for selector (repeatable)
  --assert-no-overflow    Fail if scrollWidth > innerWidth + 1 on any tested viewport
  --block-3p              Block common analytics/marketing/chat scripts for faster loads
  --screenshot <file>     Save screenshot filename to task evidence or .browser/screenshots/
  --full-page             Capture full-page screenshot when --screenshot is set
  --format <png|jpeg>     Screenshot format (default: png, or inferred from filename)
  --quality <1-100>       JPEG quality (default: 80 when format is jpeg)
  --clip <selector>       Capture screenshot of first matching element instead of page
  --live                  Assert Live/Production environment (env: TEST_LIVE=1)
  --allow-focus           Allow window focus/resize calls (env: BROWSER_FOCUS=1)
  --allow-login-page      Do not fail on login pages (still blocks on CAPTCHA/challenges)
  --wait <event>          domcontentloaded (default) | load | networkidle
  --timeout <ms>          Navigation & assertion timeout in ms (default: 15000)
  -h, --help              Show this help and exit 0

Exit codes:
  0  PASS
  1  FAIL (console/page/critical HTTP errors, failed expect/overflow, or check returned ok:false)
  2  NEEDS_MANUAL_ACTION (login, storefront password, BigCommerce preview code, or CAPTCHA)
  3  DIRTY_PREVIEW_SESSION (--live gate detected active preview theme or cookie)`);
}

function parseCliArgs(argv) {
  const opts = {
    cdp: process.env.CDP_URL || 'http://127.0.0.1:9333',
    url: process.env.APP_URL || '',
    check: '',
    eval: '',
    screenshot: '',
    fullPage: false,
    format: '',
    quality: 80,
    clip: '',
    viewports: [],
    expect: [],
    inspect: [],
    assertNoOverflow: false,
    block3p: false,
    live: process.env.TEST_LIVE === '1',
    allowFocus: process.env.BROWSER_FOCUS === '1',
    allowLoginPage: false,
    wait: 'domcontentloaded',
    timeout: 15000,
    help: false,
    extra: {},
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--cdp') {
      opts.cdp = argv[++i] ?? '';
    } else if (a === '--url') {
      opts.url = argv[++i] ?? '';
    } else if (a === '--check') {
      opts.check = argv[++i] ?? '';
    } else if (a === '--eval') {
      opts.eval = argv[++i] ?? '';
    } else if (a === '--screenshot') {
      opts.screenshot = argv[++i] ?? '';
    } else if (a === '--full-page') {
      opts.fullPage = true;
    } else if (a === '--format') {
      opts.format = (argv[++i] ?? '').toLowerCase();
    } else if (a === '--quality') {
      opts.quality = Math.min(100, Math.max(1, Number(argv[++i] ?? 80) || 80));
    } else if (a === '--clip') {
      opts.clip = argv[++i] ?? '';
    } else if (a === '--viewport') {
      const v = argv[++i];
      if (v) opts.viewports.push(v);
    } else if (a === '--viewports') {
      const csv = argv[++i] ?? '';
      for (const v of csv.split(',').map((s) => s.trim()).filter(Boolean)) {
        opts.viewports.push(v);
      }
    } else if (a === '--expect') {
      const sel = argv[++i];
      if (sel) opts.expect.push(sel);
    } else if (a === '--inspect') {
      const sel = argv[++i];
      if (sel) opts.inspect.push(sel);
    } else if (a === '--assert-no-overflow') {
      opts.assertNoOverflow = true;
    } else if (a === '--block-3p') {
      opts.block3p = true;
    } else if (a === '--live') {
      opts.live = true;
    } else if (a === '--allow-focus') {
      opts.allowFocus = true;
    } else if (a === '--allow-login-page') {
      opts.allowLoginPage = true;
    } else if (a === '--wait') {
      opts.wait = argv[++i] ?? 'domcontentloaded';
    } else if (a === '--timeout') {
      opts.timeout = Number(argv[++i] ?? 15000) || 15000;
    } else if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        opts.extra[key] = next;
        i += 1;
      } else {
        opts.extra[key] = true;
      }
    }
  }
  return opts;
}

function resolveEvidenceDir() {
  if (process.env.TASK_DIR) {
    const dir = path.join('tasks', process.env.TASK_DIR, 'evidence', 'screenshots');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  if (fs.existsSync('tasks')) {
    const taskDirs = fs
      .readdirSync('tasks')
      .filter(
        (d) =>
          !d.startsWith('.') &&
          fs.statSync(path.join('tasks', d)).isDirectory()
      );
    if (taskDirs.length === 1) {
      const dir = path.join('tasks', taskDirs[0], 'evidence', 'screenshots');
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    }
  }
  const fallback = path.join('.browser', 'screenshots');
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function captureGateSnapshot(page) {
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

async function detectPlatformSummary(page) {
  return page.evaluate(() => {
    if (window.Shopify) {
      return {
        type: 'shopify',
        theme: window.Shopify.theme
          ? {
              id: window.Shopify.theme.id,
              role: window.Shopify.theme.role,
              name: window.Shopify.theme.name,
            }
          : null,
      };
    }
    if (window.BCData || document.querySelector('meta[name*="bigcommerce"], link[href*="bigcommerce.com"]')) {
      return { type: 'bigcommerce', hasBCData: Boolean(window.BCData) };
    }
    return null;
  });
}

async function measureViewportState(page, expectList, inspectList) {
  return page.evaluate(
    ({ expectSelectors, inspectSelectors }) => {
      const docEl = document.documentElement;
      const innerWidth = window.innerWidth;
      const scrollWidth = docEl ? docEl.scrollWidth : innerWidth;
      const brokenImages = Array.from(document.querySelectorAll('img[src]')).filter(
        (img) => {
          const st = window.getComputedStyle(img);
          if (st.display === 'none' || st.visibility === 'hidden') return false;
          return img.complete && img.naturalWidth === 0;
        }
      ).length;

      const isVisible = (el) => {
        if (!el) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      const failedExpectations = [];
      for (const sel of expectSelectors) {
        const matches = Array.from(document.querySelectorAll(sel));
        if (matches.length === 0 || !matches.some(isVisible)) {
          failedExpectations.push(sel);
        }
      }

      const inspected = inspectSelectors.map((sel) => {
        const matches = Array.from(document.querySelectorAll(sel));
        const first = matches.find(isVisible) || matches[0] || null;
        const r = first ? first.getBoundingClientRect() : null;
        return {
          selector: sel,
          count: matches.length,
          visible: matches.some(isVisible),
          text: first ? (first.innerText || first.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120) : '',
          rect: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
        };
      });

      return {
        layout: {
          innerWidth,
          scrollWidth,
          overflowX: scrollWidth > innerWidth + 1,
          brokenImages,
        },
        failedExpectations,
        inspected,
      };
    },
    { expectSelectors: expectList, inspectSelectors: inspectList }
  );
}

function buildScreenshotPath(evidenceDir, baseName, viewportLabel, multiViewport, formatOpt) {
  const cleanBase = path.basename(baseName);
  const ext = path.extname(cleanBase);
  const stem = ext ? cleanBase.slice(0, -ext.length) : cleanBase;
  const resolvedFormat =
    formatOpt === 'jpeg' || formatOpt === 'jpg'
      ? 'jpeg'
      : formatOpt === 'png'
        ? 'png'
        : ext.toLowerCase() === '.jpg' || ext.toLowerCase() === '.jpeg'
          ? 'jpeg'
          : 'png';
  const targetExt = resolvedFormat === 'jpeg' ? (ext === '.jpeg' ? '.jpeg' : '.jpg') : '.png';
  const suffix = multiViewport && viewportLabel ? `_${viewportLabel.replace(/[^a-z0-9_-]/gi, '')}` : '';
  return {
    filePath: path.join(evidenceDir, `${stem}${suffix}${targetExt}`),
    type: resolvedFormat,
  };
}

async function captureScreenshot(page, cdp, filePath, { fullPage, type, quality, clip }) {
  await assertNotMinimized(cdp);
  const shotOpts = { path: filePath, type };
  if (type === 'jpeg') shotOpts.quality = quality;
  if (clip) {
    await page.locator(clip).first().screenshot(shotOpts);
  } else {
    shotOpts.fullPage = fullPage;
    await page.screenshot(shotOpts);
  }
}

function addOrigin(originSet, urlStr) {
  if (!urlStr) return;
  try {
    const u = new URL(urlStr);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      originSet.add(u.origin);
    }
  } catch {
    // ignore non-http URLs
  }
}

function emitResult(obj, exitCode) {
  console.log(JSON.stringify(obj));
  process.exitCode = exitCode;
}

async function runCli(argv) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printHelp();
    process.exitCode = 0;
    return;
  }

  const validWaits = new Set(['domcontentloaded', 'load', 'networkidle']);
  const waitUntil = validWaits.has(opts.wait) ? opts.wait : 'domcontentloaded';

  const { chromium } = await loadPlaywrightCore();
  const browser = await chromium.connectOverCDP(opts.cdp);

  const consoleErrors = [];
  const pageErrors = [];
  const requestFailures = [];
  const httpErrors = [];
  const allowedOrigins = new Set();
  const state = { usedDeviceEmulation: false, blocked3pCount: 0 };
  let page = null;
  let cdp = null;
  let cleanupFocusGuards = null;

  try {
    const ctx = browser.contexts()[0];
    if (!ctx) {
      throw new Error(`No browser context found on CDP endpoint ${opts.cdp}`);
    }
    page =
      ctx.pages()[0] ??
      (opts.allowFocus ? await ctx.newPage() : await createBackgroundPage(browser, ctx));
    cdp = await ctx.newCDPSession(page);
    if (!opts.allowFocus) {
      cleanupFocusGuards = await applyNoFocusGuards({ browser, ctx, page, cdp, state });
    }

    addOrigin(allowedOrigins, opts.url);
    addOrigin(allowedOrigins, page.url());

    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        addOrigin(allowedOrigins, frame.url());
      }
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        pushCapped(consoleErrors, truncate(msg.text()));
      }
    });
    page.on('pageerror', (err) => {
      pushCapped(pageErrors, truncate(err?.message || String(err)));
    });
    page.on('requestfailed', (req) => {
      const errText = req.failure()?.errorText || 'failed';
      if (errText === 'net::ERR_ABORTED') return;
      if (opts.block3p && errText === 'net::ERR_BLOCKED_BY_CLIENT' && shouldBlockThirdParty(req.url())) {
        return;
      }
      pushCapped(requestFailures, truncate(`${req.method()} ${req.url()} (${errText})`));
    });
    page.on('response', (res) => {
      if (isCriticalHttpFailure(res.url(), res.status(), allowedOrigins)) {
        pushCapped(httpErrors, truncate(`${res.status()} ${res.request().method()} ${res.url()}`));
      }
    });

    if (opts.block3p) {
      await page.route('**/*', (route) => {
        if (shouldBlockThirdParty(route.request().url())) {
          state.blocked3pCount += 1;
          return route.abort('blockedbyclient');
        }
        return route.continue();
      });
    }

    if (opts.viewports.length > 0) {
      await applyViewport(page, cdp, opts.viewports[0], state);
    }

    if (opts.url) {
      await page.goto(opts.url, { waitUntil, timeout: opts.timeout });
      addOrigin(allowedOrigins, page.url());
      if (waitUntil === 'domcontentloaded') {
        await page.waitForTimeout(350);
      }
    }

    const evidenceDir = resolveEvidenceDir();
    const snapshot = await captureGateSnapshot(page);
    const gate = detectBlockingGateSnapshot({
      ...snapshot,
      allowLoginPage: opts.allowLoginPage,
    });

    if (gate) {
      let screenshotPath = null;
      if (opts.screenshot) {
        const shot = buildScreenshotPath(evidenceDir, opts.screenshot, '', false, opts.format);
        screenshotPath = shot.filePath;
        await captureScreenshot(page, cdp, screenshotPath, {
          fullPage: opts.fullPage,
          type: shot.type,
          quality: opts.quality,
          clip: opts.clip,
        }).catch(() => {});
      }
      emitResult(
        {
          status: 'NEEDS_MANUAL_ACTION',
          ...gate,
          url: snapshot.url,
          ...(screenshotPath ? { screenshot: screenshotPath } : {}),
        },
        2
      );
      return;
    }

    if (opts.live) {
      const liveProbe = await page.evaluate(() => ({
        shopifyTheme: window.Shopify?.theme
          ? {
              id: window.Shopify.theme.id,
              role: window.Shopify.theme.role,
              name: window.Shopify.theme.name,
            }
          : null,
        hasPreviewBar: Boolean(document.querySelector('#PBarNextFrameWrapper')),
      }));
      const cookies = await ctx.cookies(page.url()).catch(() => []);
      const liveGate = evaluateLiveGate({
        url: page.url(),
        shopifyTheme: liveProbe.shopifyTheme,
        hasPreviewBar: liveProbe.hasPreviewBar,
        previewCookies: cookies,
      });
      if (!liveGate.ok) {
        emitResult({ status: 'DIRTY_PREVIEW_SESSION', ...liveGate }, 3);
        return;
      }
    }

    const setViewport = (spec) => applyViewport(page, cdp, spec, state);
    let checkResult = null;
    let checkOk = true;
    if (opts.check) {
      let modPath;
      let tmpCheckPath = null;
      try {
        if (opts.check === '-') {
          tmpCheckPath = path.join(os.tmpdir(), `rbs-check-${process.pid}-${Date.now()}.mjs`);
          fs.writeFileSync(tmpCheckPath, await readStdinText(), 'utf8');
          modPath = tmpCheckPath;
        } else {
          modPath = path.resolve(opts.check);
        }
        const mod = await import(pathToFileURL(modPath).href);
        const fn = typeof mod.default === 'function' ? mod.default : mod.run;
        if (typeof fn !== 'function') {
          throw new Error(`Check module ${opts.check} must export a default or run() function`);
        }
        checkResult = await fn({ page, ctx, cdp, setViewport, evidenceDir, args: opts.extra });
        if (checkResult && checkResult.ok === false) {
          checkOk = false;
        }
      } finally {
        if (tmpCheckPath) {
          fs.rmSync(tmpCheckPath, { force: true });
        }
      }
    }
    if (opts.eval) {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const fn = new AsyncFunction('{ page, ctx, cdp, setViewport, evidenceDir, args }', opts.eval);
      const evalRes = await fn({ page, ctx, cdp, setViewport, evidenceDir, args: opts.extra });
      if (evalRes !== undefined) {
        checkResult = evalRes;
      }
      if (evalRes && evalRes.ok === false) {
        checkOk = false;
      }
    }

    const viewportTargets = opts.viewports.length > 0 ? opts.viewports : [''];
    const multiViewport = viewportTargets.length > 1;
    const viewportReports = [];
    const screenshots = [];
    let anyFailedExpect = false;
    let anyOverflowFail = false;

    for (let idx = 0; idx < viewportTargets.length; idx += 1) {
      const vp = viewportTargets[idx];
      if (vp && (idx > 0 || opts.check || opts.eval)) {
        await applyViewport(page, cdp, vp, state);
        await page.waitForTimeout(150);
      }
      const measured = await measureViewportState(page, opts.expect, opts.inspect);
      if (measured.failedExpectations.length > 0) anyFailedExpect = true;
      if (opts.assertNoOverflow && measured.layout.overflowX) anyOverflowFail = true;

      let shotPath = null;
      if (opts.screenshot) {
        const shot = buildScreenshotPath(evidenceDir, opts.screenshot, vp, multiViewport, opts.format);
        shotPath = shot.filePath;
        await captureScreenshot(page, cdp, shotPath, {
          fullPage: opts.fullPage,
          type: shot.type,
          quality: opts.quality,
          clip: opts.clip,
        });
        screenshots.push(shotPath);
      }

      viewportReports.push({
        ...(vp ? { viewport: vp } : {}),
        ...measured.layout,
        ...(measured.failedExpectations.length > 0 ? { failedExpectations: measured.failedExpectations } : {}),
        ...(measured.inspected.length > 0 ? { inspected: measured.inspected } : {}),
        ...(shotPath ? { screenshot: shotPath } : {}),
      });
    }

    const platform = await detectPlatformSummary(page);
    const errors = {};
    if (consoleErrors.length) errors.console = consoleErrors;
    if (pageErrors.length) errors.page = pageErrors;
    if (requestFailures.length) errors.requestFailed = requestFailures;
    if (httpErrors.length) errors.http = httpErrors;

    const hasRuntimeErrors = Object.keys(errors).length > 0;
    const passed = checkOk && !hasRuntimeErrors && !anyFailedExpect && !anyOverflowFail;

    const output = {
      status: passed ? 'PASS' : 'FAIL',
      url: page.url(),
      title: truncate(await page.title().catch(() => ''), 120),
      ...(platform ? { platform } : {}),
      ...(opts.block3p ? { blocked3pCount: state.blocked3pCount } : {}),
      ...(multiViewport
        ? { viewports: viewportReports }
        : {
            layout: {
              innerWidth: viewportReports[0].innerWidth,
              scrollWidth: viewportReports[0].scrollWidth,
              overflowX: viewportReports[0].overflowX,
              brokenImages: viewportReports[0].brokenImages,
            },
            ...(viewportReports[0].failedExpectations
              ? { failedExpectations: viewportReports[0].failedExpectations }
              : {}),
            ...(viewportReports[0].inspected ? { inspected: viewportReports[0].inspected } : {}),
            ...(screenshots[0] ? { screenshot: screenshots[0] } : {}),
          }),
      ...(checkResult !== null ? { check: checkResult } : {}),
      ...(hasRuntimeErrors ? { errors } : {}),
    };

    emitResult(output, passed ? 0 : 1);
  } finally {
    if (cleanupFocusGuards) {
      await cleanupFocusGuards().catch(() => {});
    }
    if (cdp && state.usedDeviceEmulation) {
      await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
    }
    await browser.close().catch(() => {});
  }
}

function isEntrypoint() {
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

if (isEntrypoint()) {
  runCli(process.argv.slice(2)).catch((err) => {
    emitResult(
      {
        status: 'FAIL',
        error: truncate(err?.message || String(err), 300),
      },
      1
    );
  });
}
