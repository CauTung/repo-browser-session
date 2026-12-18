import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertNoAuthChallenge,
  bootstrapPlaywrightCache,
  captureGateSnapshot,
  connectFocusSafe,
  connectOverCdpSafe,
  detectBlockingGateSnapshot,
  detectChromeBinary,
  NeedsManualActionError,
  resolveCacheDir,
  resolveCdpUrl,
  resolveSkillDir,
  runBatch,
  runDoctor,
  selectPrimaryPage,
  verifyRepoBrowserOwnership,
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

test('runBatch supports pilot mode, checkpoint resume, 429 retry, and challenge abort', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-batch-'));
  const ckPath = path.join(tmpDir, 'checkpoint.json');
  const prevExitCode = process.exitCode;

  try {
    // 1. Pilot mode executes only 1 item and saves checkpoint
    const pilotSeen = [];
    const pilotRes = await runBatch({
      items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      checkpointPath: ckPath,
      pilot: true,
      delayMs: 0,
      jitterMs: 0,
      quiet: true,
      onItem: async (item) => { pilotSeen.push(item.id); },
    });
    assert.equal(pilotRes.status, 'PASS');
    assert.deepEqual(pilotSeen, ['a']);
    assert.equal(pilotRes.succeeded, 1);

    // 2. Resume skips 'a', retries 'b' on HTTP 429, and passes 'c'
    const resumedSeen = [];
    let bAttempts = 0;
    const resumeRes = await runBatch({
      items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      checkpointPath: ckPath,
      retries: 1,
      delayMs: 0,
      jitterMs: 0,
      backoffMs: 5,
      quiet: true,
      onItem: async (item) => {
        resumedSeen.push(item.id);
        if (item.id === 'b' && bAttempts === 0) {
          bAttempts += 1;
          const e = new Error('HTTP 429 Too Many Requests');
          e.status = 429;
          e.retryAfterMs = 5;
          throw e;
        }
      },
    });
    assert.equal(resumeRes.status, 'PASS');
    assert.equal(resumeRes.skipped, 1);
    assert.equal(resumeRes.succeeded, 2);
    assert.deepEqual(resumedSeen, ['b', 'b', 'c']);

    // 3. Aborts immediately on NeedsManualActionError without running subsequent items
    const ckAbort = path.join(tmpDir, 'abort-checkpoint.json');
    const abortSeen = [];
    const abortRes = await runBatch({
      items: [{ id: '1' }, { id: '2' }, { id: '3' }],
      checkpointPath: ckAbort,
      retries: 2,
      delayMs: 0,
      jitterMs: 0,
      quiet: true,
      onItem: async (item) => {
        abortSeen.push(item.id);
        if (item.id === '2') {
          throw new NeedsManualActionError({
            reason: 'CAPTCHA_OR_CHALLENGE',
            detail: 'Challenge hit',
            url: 'https://admin.shopify.com/challenges/user_verification',
          });
        }
      },
    });
    assert.equal(abortRes.status, 'NEEDS_MANUAL_ACTION');
    assert.equal(process.exitCode, 2);
    assert.deepEqual(abortSeen, ['1', '2']);
    const savedAbort = JSON.parse(fs.readFileSync(ckAbort, 'utf8'));
    assert.deepEqual(savedAbort.done, ['1']);

    // 4. Exhausted retries record failed item and set FAIL status
    const ckFail = path.join(tmpDir, 'fail-checkpoint.json');
    const failRes = await runBatch({
      items: [{ id: 'ok' }, { id: 'bad' }],
      checkpointPath: ckFail,
      retries: 1,
      delayMs: 0,
      jitterMs: 0,
      backoffMs: 1,
      quiet: true,
      onItem: async (item) => {
        if (item.id === 'bad') throw new Error('Selector missing');
      },
    });
    assert.equal(failRes.status, 'FAIL');
    assert.equal(failRes.failedCount, 1);
    assert.match(failRes.failed.bad, /Selector missing/);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = prevExitCode;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveSkillDir supports Gemini default, Claude, Codex, .agents, and REPO_BROWSER_SKILL_DIR', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-skilldir-'));
  const prevEnv = process.env.REPO_BROWSER_SKILL_DIR;
  const makeSkill = (root) => {
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts', 'cdp-connect.mjs'), '// ok\n');
  };

  try {
    delete process.env.REPO_BROWSER_SKILL_DIR;
    const fakeHome = path.join(tmp, 'home');
    const fakeCwd = path.join(tmp, 'repo');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(fakeCwd, { recursive: true });

    const claudeSkill = path.join(fakeHome, '.claude', 'skills', 'repo-browser-session');
    makeSkill(claudeSkill);
    assert.equal(resolveSkillDir(fakeCwd, fakeHome), claudeSkill);

    const codexSkill = path.join(fakeHome, '.codex', 'skills', 'repo-browser-session');
    makeSkill(codexSkill);
    // .claude precedes .codex when Gemini is absent; removing .claude falls through to .codex
    fs.rmSync(claudeSkill, { recursive: true, force: true });
    assert.equal(resolveSkillDir(fakeCwd, fakeHome), codexSkill);

    const geminiSkill = path.join(fakeHome, '.gemini', 'config', 'skills', 'repo-browser-session');
    makeSkill(geminiSkill);
    assert.equal(resolveSkillDir(fakeCwd, fakeHome), geminiSkill);

    const customSkill = path.join(tmp, 'custom-skill');
    makeSkill(customSkill);
    process.env.REPO_BROWSER_SKILL_DIR = customSkill;
    assert.equal(resolveSkillDir(fakeCwd, fakeHome), customSkill);
  } finally {
    if (prevEnv === undefined) delete process.env.REPO_BROWSER_SKILL_DIR;
    else process.env.REPO_BROWSER_SKILL_DIR = prevEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bootstrapPlaywrightCache invokes pnpm/npm with PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1', () => {
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-cache-'));
  const calls = [];
  const fakeRunner = (cmd, args, opts) => {
    calls.push({ cmd, args, env: opts.env });
    return { status: 0, stdout: 'ok', stderr: '' };
  };
  try {
    const res = bootstrapPlaywrightCache({ cacheDir: tmpCache, runner: fakeRunner });
    assert.equal(res.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, '1');
    assert.ok(calls[0].args.includes('playwright-core'));
    assert.equal(fs.existsSync(path.join(tmpCache, 'package.json')), true);
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('detectChromeBinary and runDoctor report structured status without mutating cwd', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-doc-'));
  const fakeChrome = path.join(tmpRepo, 'fake-chrome');
  fs.writeFileSync(fakeChrome, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.mkdirSync(path.join(tmpRepo, '.browser'));
  fs.writeFileSync(
    path.join(tmpRepo, '.browser', 'config.env'),
    `BROWSER_PORT=9498\nBROWSER_CHROME_PATH=${fakeChrome}\n`
  );

  const prevExitCode = process.exitCode;
  try {
    assert.equal(detectChromeBinary(tmpRepo, tmpRepo), fakeChrome);
    const report = await runDoctor({ cwd: tmpRepo, quiet: true });
    assert.equal(report.node.ok, true);
    assert.equal(report.chrome.ok, true);
    assert.equal(report.chrome.path, fakeChrome);
    assert.equal(report.repoBrowser.exists, true);
    assert.equal(report.repoBrowser.cdpUrl, 'http://127.0.0.1:9498');
    assert.equal(typeof report.tools.lsof, 'boolean');
    assert.equal(typeof report.tools.curl, 'boolean');
    assert.equal(resolveCacheDir('/tmp/u'), '/tmp/u/.cache/repo-browser-session');
  } finally {
    process.exitCode = prevExitCode;
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('runDoctor and connectFocusSafe fail closed on chrome.sh status exit 3 conflict', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-conflict-'));
  const fakeChrome = path.join(tmpRepo, 'fake-chrome');
  fs.writeFileSync(fakeChrome, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.mkdirSync(path.join(tmpRepo, '.browser', 'bin'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRepo, '.browser', 'config.env'),
    `BROWSER_PORT=9497\nBROWSER_CHROME_PATH=${fakeChrome}\n`
  );
  fs.writeFileSync(
    path.join(tmpRepo, '.browser', 'bin', 'chrome.sh'),
    '#!/bin/sh\necho "CONFLICT: port 9497 is held by pid 999" >&2\nexit 3\n',
    { mode: 0o755 }
  );

  const prevExitCode = process.exitCode;
  try {
    const own = verifyRepoBrowserOwnership('http://127.0.0.1:9497', tmpRepo);
    assert.equal(own.checked, true);
    assert.equal(own.conflict, true);

    const report = await runDoctor({ cwd: tmpRepo, quiet: true });
    assert.equal(report.status, 'FAIL');
    assert.equal(report.repoBrowser.cdpReachable, false);
    assert.equal(report.repoBrowser.sessionStatus, 'conflict');
    assert.equal(report.repoBrowser.portConflict, true);

    await assert.rejects(
      () => connectFocusSafe('', { cwd: tmpRepo }),
      /Refusing to attach to http:\/\/127\.0\.0\.1:9497/
    );
  } finally {
    process.exitCode = prevExitCode;
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('scaffold-browser-session.sh avoids ports already claimed in sibling config.env', () => {
  const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-parent-'));
  const repoA = path.join(tmpParent, 'repo-a');
  const repoB = path.join(tmpParent, 'repo-b');
  const fakeChrome = path.join(tmpParent, 'fake-chrome');
  fs.writeFileSync(fakeChrome, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.mkdirSync(path.join(repoA, '.browser'), { recursive: true });
  fs.writeFileSync(path.join(repoA, '.browser', 'config.env'), 'BROWSER_PORT=9400\n');
  fs.mkdirSync(repoB, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoB });

  const scaffoldPath = path.resolve('scripts/scaffold-browser-session.sh');
  try {
    execFileSync('bash', [scaffoldPath, repoB, '--chrome', fakeChrome], {
      env: { ...process.env, BROWSER_PORT_START: '9400', BROWSER_PORT_END: '9405' },
    });
    const cfgB = fs.readFileSync(path.join(repoB, '.browser', 'config.env'), 'utf8');
    assert.match(cfgB, /BROWSER_PORT=9401\b/);
    execFileSync('bash', ['-n', path.join(repoB, '.browser', 'bin', 'chrome.sh')]);
  } finally {
    fs.rmSync(tmpParent, { recursive: true, force: true });
  }
});
