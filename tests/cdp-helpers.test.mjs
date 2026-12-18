import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertNoAuthChallenge,
  detectBlockingGateSnapshot,
  NeedsManualActionError,
} from '../scripts/cdp-connect.mjs';
import {
  evaluateLiveGate,
  isCriticalHttpFailure,
  shouldBlockThirdParty,
} from '../scripts/run-cdp-check.mjs';

function makeMockPage(snapshot) {
  return {
    async evaluate() {
      return snapshot;
    },
  };
}

test('detectBlockingGateSnapshot catches Shopify user_verification challenge', () => {
  const gate = detectBlockingGateSnapshot({
    url: 'https://admin.shopify.com/challenges/user_verification',
    title: 'Verify you are human',
    bodyTextSample: 'Checking your browser before accessing',
    selectors: {},
  });
  assert.equal(gate?.reason, 'CAPTCHA_OR_CHALLENGE');
  assert.equal(gate?.platform, 'shopify');
});

test('detectBlockingGateSnapshot catches generic /login with password input', () => {
  const gate = detectBlockingGateSnapshot({
    url: 'https://cms.example.com/login',
    title: 'Sign in',
    bodyTextSample: 'Password',
    selectors: { hasPasswordInput: true },
  });
  assert.equal(gate?.reason, 'LOGIN_REQUIRED');
  assert.equal(gate?.platform, 'web');
});

test('detectBlockingGateSnapshot ignores passive reCAPTCHA badge on full storefront', () => {
  const gate = detectBlockingGateSnapshot({
    url: 'https://store.example.com/products/widget',
    title: 'Widget',
    bodyTextSample: 'A'.repeat(1300),
    selectors: {
      hasRecaptcha: true,
      hasVisibleCaptchaWidget: false,
      hasStorefrontLandmarks: true,
    },
  });
  assert.equal(gate, null);
});

test('assertNoAuthChallenge passes when no gate is active', async () => {
  const page = makeMockPage({
    url: 'https://admin.shopify.com/store/demo/articles',
    title: 'Blog posts',
    bodyTextSample: 'Articles list',
    selectors: {},
  });
  const res = await assertNoAuthChallenge(page);
  assert.deepEqual(res, {
    ok: true,
    url: 'https://admin.shopify.com/store/demo/articles',
  });
});

test('assertNoAuthChallenge throws NeedsManualActionError with exitCode 2 when throwOnBlock=true', async () => {
  const page = makeMockPage({
    url: 'https://admin.shopify.com/challenges/user_verification',
    title: 'Verify',
    bodyTextSample: '',
    selectors: {},
  });
  await assert.rejects(
    () => assertNoAuthChallenge(page, { throwOnBlock: true }),
    (err) => {
      assert.ok(err instanceof NeedsManualActionError);
      assert.equal(err.code, 'NEEDS_MANUAL_ACTION');
      assert.equal(err.exitCode, 2);
      assert.equal(err.gate.reason, 'CAPTCHA_OR_CHALLENGE');
      return true;
    }
  );
});

test('evaluateLiveGate rejects preview theme role and preview cookies', () => {
  const res = evaluateLiveGate({
    url: 'https://store.example.com/',
    shopifyTheme: { id: 123, role: 'unpublished', name: 'Staging' },
    hasPreviewBar: true,
    previewCookies: [{ name: 'preview_theme_id' }],
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'DIRTY_PREVIEW_SESSION');
  assert.equal(res.details.length, 3);
});

test('evaluateLiveGate passes for main theme without preview bar or cookies', () => {
  const res = evaluateLiveGate({
    url: 'https://store.example.com/',
    shopifyTheme: { id: 1, role: 'main', name: 'Live' },
    hasPreviewBar: false,
    previewCookies: [{ name: 'cart_currency' }],
  });
  assert.deepEqual(res, { ok: true });
});

test('shouldBlockThirdParty and isCriticalHttpFailure classify hosts accurately', () => {
  assert.equal(shouldBlockThirdParty('https://www.googletagmanager.com/gtm.js'), true);
  assert.equal(shouldBlockThirdParty('https://cdn.shopify.com/s/files/app.js'), false);

  const origins = new Set(['https://store.example.com']);
  assert.equal(isCriticalHttpFailure('https://store.example.com/favicon.ico', 404, origins), false);
  assert.equal(isCriticalHttpFailure('https://store.example.com/cart.js', 500, origins), true);
  assert.equal(isCriticalHttpFailure('https://third-party.example.net/pixel', 500, origins), false);
});
