/**
 * Login, storefront password, BigCommerce preview-code, and CAPTCHA/challenge gate detection.
 */
import { truncate } from './env.mjs';
import { evalInCdp, isCdpLike } from './cdp-core.mjs';
import {
  IDENTITY_PROVIDER_HOSTS,
  matchesHostList,
  PAYMENT_HOSTS,
  scrubUrl,
  VAULT_HOSTS,
} from './security.mjs';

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
 * Pure detector for login, storefront password, BigCommerce preview code,
 * and CAPTCHA/bot challenges from a captured DOM/URL snapshot.
 */
export function detectBlockingGateSnapshot({
  url = '',
  title = '',
  bodyTextSample = '',
  selectors = {},
  allowLoginPage = false,
  allowPaymentPage = false,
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
  const safeUrl = scrubUrl(url || '');

  const manualNextStep =
    'Stop retrying automatically. Start or switch to a visible session (`BROWSER_HEADLESS=0 .browser/bin/chrome.sh start`), ask the user to complete the login/preview-code/CAPTCHA step once manually in that window, then re-run this check.';

  // 0. Sensitive payment, vault, and identity-provider origins
  if (!allowPaymentPage && matchesHostList(hostname, PAYMENT_HOSTS)) {
    return {
      reason: 'PAYMENT_OR_SENSITIVE_ORIGIN',
      platform: 'payment',
      detail: truncate(`Blocked on payment origin at ${safeUrl || '(unknown url)'}`),
      nextStep: manualNextStep,
    };
  }
  if (matchesHostList(hostname, VAULT_HOSTS)) {
    return {
      reason: 'PAYMENT_OR_SENSITIVE_ORIGIN',
      platform: 'vault',
      detail: truncate(`Blocked on password-vault origin at ${safeUrl || '(unknown url)'}`),
      nextStep: manualNextStep,
    };
  }
  if (!allowLoginPage && matchesHostList(hostname, IDENTITY_PROVIDER_HOSTS)) {
    return {
      reason: 'IDENTITY_PROVIDER_LOGIN_REQUIRED',
      platform: 'idp',
      detail: truncate(`Identity provider login required at ${safeUrl || '(unknown url)'}`),
      nextStep: manualNextStep,
    };
  }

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
      detail: truncate(`Blocked by CAPTCHA or anti-bot challenge at ${safeUrl || '(unknown url)'}`),
      nextStep: manualNextStep,
    };
  }

  // 2. Shopify Storefront Password page
  if (normalizedPath.endsWith('/password') || selectors.hasShopifyPasswordForm) {
    return {
      reason: 'SHOPIFY_STOREFRONT_PASSWORD',
      platform: 'shopify',
      detail: truncate(`Shopify storefront password gate detected at ${safeUrl}`),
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
      detail: truncate(`${isShopify ? 'Shopify login' : 'Login'} required at ${safeUrl}`),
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
      detail: truncate(`BigCommerce preview code required at ${safeUrl}`),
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
      detail: truncate(`BigCommerce login required at ${safeUrl}`),
      nextStep: manualNextStep,
    };
  }

  return null;
}

export const GATE_SNAPSHOT_EXPRESSION = `(() => {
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
})()`;

/**
 * Capture DOM/URL snapshot from a pure CDP session ({ send }) for gate detection.
 */
export async function captureGateSnapshotCdp(cdp) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await evalInCdp(cdp, GATE_SNAPSHOT_EXPRESSION);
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
 * Capture DOM/URL snapshot from a Playwright page OR a pure CDP session ({ send }) for gate detection.
 */
export async function captureGateSnapshot(pageOrCdp) {
  if (isCdpLike(pageOrCdp)) {
    return captureGateSnapshotCdp(pageOrCdp);
  }
  const page = pageOrCdp;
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
  { allowLoginPage = false, allowPaymentPage = false, throwOnBlock = false, onBlocked = null } = {}
) {
  const snapshot = await captureGateSnapshot(page);
  const gate = detectBlockingGateSnapshot({ ...snapshot, allowLoginPage, allowPaymentPage });
  if (!gate) {
    return { ok: true, url: snapshot.url };
  }

  const payload = {
    status: 'NEEDS_MANUAL_ACTION',
    ...gate,
    url: scrubUrl(snapshot.url),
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
