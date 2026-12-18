import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertNoAuthChallenge,
  captureGateSnapshot,
  connectOverCdpSafe,
  detectBlockingGateSnapshot,
  NeedsManualActionError,
  resolveCdpUrl,
  selectPrimaryPage,
} from '../scripts/cdp-connect.mjs';
import {
  evaluateLiveGate,
  isCriticalHttpFailure,
  isCriticalRequestFailure,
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

test('resolveCdpUrl prioritizes explicit arg > CDP_URL > BROWSER_CDP_PORT > .browser/config.env', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-cfg-'));
  fs.mkdirSync(path.join(tmpRepo, '.browser'));
  fs.writeFileSync(path.join(tmpRepo, '.browser', 'config.env'), 'BROWSER_PORT=9415\n');

  const prevCdp = process.env.CDP_URL;
  const prevPort = process.env.BROWSER_CDP_PORT;
  try {
    delete process.env.CDP_URL;
    delete process.env.BROWSER_CDP_PORT;
    assert.equal(resolveCdpUrl('', tmpRepo), 'http://127.0.0.1:9415');
    assert.equal(resolveCdpUrl('http://127.0.0.1:9500', tmpRepo), 'http://127.0.0.1:9500');

    process.env.BROWSER_CDP_PORT = '9420';
    assert.equal(resolveCdpUrl('', tmpRepo), 'http://127.0.0.1:9420');

    process.env.CDP_URL = 'http://127.0.0.1:9499';
    assert.equal(resolveCdpUrl('', tmpRepo), 'http://127.0.0.1:9499');
  } finally {
    if (prevCdp === undefined) delete process.env.CDP_URL;
    else process.env.CDP_URL = prevCdp;
    if (prevPort === undefined) delete process.env.BROWSER_CDP_PORT;
    else process.env.BROWSER_CDP_PORT = prevPort;
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('selectPrimaryPage skips closed, devtools, chrome, and extension tabs', async () => {
  const tabs = [
    { isClosed: () => true, url: () => 'https://example.com/' },
    { isClosed: () => false, url: () => 'devtools://devtools/bundled/inspector.html' },
    { isClosed: () => false, url: () => 'chrome-extension://abcdef/popup.html' },
    { isClosed: () => false, url: () => 'chrome://settings/' },
    { isClosed: () => false, url: () => 'https://admin.shopify.com/store/demo' },
  ];
  const picked = await selectPrimaryPage({}, { pages: () => tabs });
  assert.equal(picked.url(), 'https://admin.shopify.com/store/demo');
});

test('captureGateSnapshot retries once on Execution context was destroyed', async () => {
  let calls = 0;
  const page = {
    async evaluate() {
      calls += 1;
      if (calls === 1) {
        throw new Error('Execution context was destroyed, most likely because of a navigation');
      }
      return { url: 'https://store.example.com/', title: 'Store', bodyTextSample: '', selectors: {} };
    },
  };
  const snap = await captureGateSnapshot(page);
  assert.equal(calls, 2);
  assert.equal(snap.url, 'https://store.example.com/');
});

test('isCriticalRequestFailure filters ERR_ABORTED and non-strict 3P noise', () => {
  const origins = new Set(['https://store.example.com']);
  assert.equal(
    isCriticalRequestFailure('https://store.example.com/app.js', 'net::ERR_ABORTED', origins),
    false
  );
  assert.equal(
    isCriticalRequestFailure('https://www.googletagmanager.com/gtm.js', 'net::ERR_FAILED', origins),
    false
  );
  assert.equal(
    isCriticalRequestFailure('https://www.googletagmanager.com/gtm.js', 'net::ERR_FAILED', origins, {
      strict3p: true,
    }),
    true
  );
  assert.equal(
    isCriticalRequestFailure('https://other-cdn.example.net/cart.js', 'net::ERR_FAILED', origins),
    true
  );
});

test('connectOverCdpSafe surfaces actionable start hint on ECONNREFUSED', async () => {
  const fakeChromium = {
    async connectOverCDP() {
      throw new Error('connect ECONNREFUSED 127.0.0.1:9411');
    },
  };
  await assert.rejects(
    () => connectOverCdpSafe(fakeChromium, 'http://127.0.0.1:9411'),
    /chrome\.sh start/
  );
});
