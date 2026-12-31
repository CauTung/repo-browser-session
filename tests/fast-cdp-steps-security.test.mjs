import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  captureA11ySnapshot,
  detectBlockingGateSnapshot,
  executeSteps,
  NeedsManualActionError,
  parseStepsInput,
  resolveSnapshotStatePath,
  scrubSecrets,
  scrubUrl,
  sha256File,
  detectChromeBinary,
} from '../scripts/core.mjs';
import { parseCliArgs } from '../scripts/run-cdp-check.mjs';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

test('scrubUrl and scrubSecrets redact tokens, JWTs, headers, userinfo, and sensitive query params', () => {
  assert.equal(
    scrubUrl('https://store.example.com/products/demo?color=red&page=2'),
    'https://store.example.com/products/demo?color=red&page=2'
  );
  const scrubbedUrl = scrubUrl(
    'https://alice:hunter2@api.example.com/cb?code=abc123&token=xyz&ok=1'
  );
  assert.doesNotMatch(scrubbedUrl, /alice|hunter2|abc123|xyz/);
  assert.match(scrubbedUrl, /ok=1/);
  assert.match(scrubbedUrl, /code=\[REDACTED\]/);
  assert.match(scrubbedUrl, /token=\[REDACTED\]/);

  const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const raw = `Error calling https://api.example.com/v1?access_token=topsecret | Bearer super_secret_tok | Basic dXNlcjpwYXNz | ${fakeJwt} | Authorization: custom_header_val`;
  const out = scrubSecrets(raw);
  assert.doesNotMatch(out, /topsecret|super_secret_tok|dXNlcjpwYXNz|SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV|custom_header_val/);
  assert.match(out, /access_token=\[REDACTED\]/);
  assert.match(out, /Bearer \[REDACTED\]/);
  assert.match(out, /Basic \[REDACTED\]/);
  assert.match(out, /\[REDACTED_JWT\]/);
  assert.match(out, /Authorization: \[REDACTED\]/);
});

test('detectBlockingGateSnapshot gates payment, vault, and IdP origins with opt-outs', () => {
  const stripe = detectBlockingGateSnapshot({
    url: 'https://checkout.stripe.com/c/pay/cs_test_123?token=leakme',
    title: 'Checkout',
    selectors: {},
  });
  assert.equal(stripe?.reason, 'PAYMENT_OR_SENSITIVE_ORIGIN');
  assert.equal(stripe?.platform, 'payment');
  assert.doesNotMatch(stripe?.detail || '', /leakme/);

  assert.equal(
    detectBlockingGateSnapshot({
      url: 'https://checkout.stripe.com/c/pay/cs_test_123',
      allowPaymentPage: true,
    }),
    null
  );

  const paypal = detectBlockingGateSnapshot({ url: 'https://www.paypal.com/checkoutnow' });
  assert.equal(paypal?.reason, 'PAYMENT_OR_SENSITIVE_ORIGIN');

  const vault = detectBlockingGateSnapshot({
    url: 'https://vault.bitwarden.com/',
    allowLoginPage: true,
    allowPaymentPage: true,
  });
  assert.equal(vault?.reason, 'PAYMENT_OR_SENSITIVE_ORIGIN');
  assert.equal(vault?.platform, 'vault');

  const idp = detectBlockingGateSnapshot({ url: 'https://accounts.google.com/signin/v2' });
  assert.equal(idp?.reason, 'IDENTITY_PROVIDER_LOGIN_REQUIRED');
  assert.equal(
    detectBlockingGateSnapshot({
      url: 'https://accounts.google.com/signin/v2',
      allowLoginPage: true,
    }),
    null
  );

  // Normal storefront must not false-positive
  assert.equal(
    detectBlockingGateSnapshot({
      url: 'https://shop.example.com/products/shirt?variant=123',
      title: 'Shirt',
      bodyTextSample: 'Add to cart',
      selectors: {},
    }),
    null
  );
});

test('parseCliArgs parses --steps, --steps-file, --tab, --new-tab, --engine, --clear-site-data, --allow-payment-page', () => {
  const opts = parseCliArgs([
    '--steps', '[{"click":"#btn"}]',
    '--tab', 'worker_a',
    '--new-tab',
    '--engine', 'cdp',
    '--clear-site-data', 'http://127.0.0.1:4100',
    '--clear-site-data', 'http://127.0.0.1:4200',
    '--allow-payment-page',
  ]);
  assert.equal(opts.steps, '[{"click":"#btn"}]');
  assert.equal(opts.tab, 'worker_a');
  assert.equal(opts.newTab, true);
  assert.equal(opts.engine, 'cdp');
  assert.deepEqual(opts.clearSiteData, ['http://127.0.0.1:4100', 'http://127.0.0.1:4200']);
  assert.equal(opts.allowPaymentPage, true);

  assert.throws(() => parseCliArgs(['--engine', 'invalid']), /Invalid --engine/);
  assert.throws(() => parseStepsInput('not-json'), /Invalid --steps JSON/);
  assert.throws(() => parseStepsInput('[]'), /non-empty JSON array/);
  assert.deepEqual(parseStepsInput('[{"click":"@e1"}]'), [{ click: '@e1' }]);
});

test('resolveSnapshotStatePath isolates per-tab snapshot state while preserving default path', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-tab-state-'));
  try {
    fs.mkdirSync(path.join(tmpRepo, '.browser', 'logs'), { recursive: true });
    assert.equal(
      resolveSnapshotStatePath('http://127.0.0.1:9444', tmpRepo),
      path.join(tmpRepo, '.browser', 'logs', 'snapshot.9444.json')
    );
    assert.equal(
      resolveSnapshotStatePath('http://127.0.0.1:9444', tmpRepo, 'alpha/1'),
      path.join(tmpRepo, '.browser', 'logs', 'snapshot.9444.alpha_1.json')
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('captureA11ySnapshot short-circuits Runtime.getProperties when no password inputs exist', async () => {
  const calls = [];
  const mockCdp = {
    async send(method) {
      calls.push(method);
      if (method === 'Runtime.evaluate') {
        return { result: { value: null } };
      }
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
            { nodeId: '2', role: { value: 'button' }, name: { value: 'Go' }, backendDOMNodeId: 10 },
          ],
        };
      }
      return {};
    },
  };
  const snap = await captureA11ySnapshot(mockCdp, { modalAware: false });
  assert.equal(snap.refCount, 1);
  assert.equal(calls.includes('Runtime.getProperties'), false);
});

test('executeSteps executes declarative steps over pure-CDP and aborts on NeedsManualActionError', async () => {
  const events = [];
  const visitedOrigins = new Set();
  const mockCdp = {
    async send(method, params) {
      events.push([method, params]);
      if (method === 'Runtime.evaluate') {
        if (params?.expression?.includes('window.location.href')) {
          return { result: { value: 'http://127.0.0.1:4100/done' } };
        }
        return { result: { value: { attached: true, visible: true } } };
      }
      if (method === 'Input.dispatchKeyEvent') return {};
      return {};
    },
  };
  const refHelpers = {
    async clickRef(r) { events.push(['clickRef', r]); return { ok: true }; },
    async fillRef(r, v) { events.push(['fillRef', r, v]); return { ok: true }; },
    async resolveRef(r) { return { objectId: `obj-${r}`, release: async () => {} }; },
  };
  const res = await executeSteps(
    [
      { clearSiteData: 'http://127.0.0.1:4100/path' },
      { goto: 'http://127.0.0.1:4100/form' },
      { fill: ['@e1', 'hello'] },
      { click: '@e2' },
      { press: 'Enter' },
      { waitFor: '.saved' },
      { viewport: 'mobile' },
      { snapshot: true },
    ],
    {
      cdp: mockCdp,
      refHelpers,
      setViewport: async (vp) => { events.push(['viewport', vp]); },
      navigate: async (u) => { events.push(['navigate', u]); },
      checkAuthGate: async () => {},
      takeSnapshot: async () => ({ refCount: 3 }),
      visitedOrigins,
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.executed, 8);
  assert.equal(visitedOrigins.has('http://127.0.0.1:4100'), true);
  assert.ok(events.some((e) => e[0] === 'Storage.clearDataForOrigin' && e[1].origin === 'http://127.0.0.1:4100'));
  assert.ok(events.some((e) => e[0] === 'fillRef' && e[1] === '@e1' && e[2] === 'hello'));
  assert.ok(events.some((e) => e[0] === 'clickRef' && e[1] === '@e2'));

  await assert.rejects(
    () =>
      executeSteps([{ goto: 'https://checkout.stripe.com/pay' }], {
        cdp: mockCdp,
        refHelpers,
        setViewport: async () => {},
        navigate: async () => {},
        checkAuthGate: async () => {
          throw new NeedsManualActionError({ status: 'NEEDS_MANUAL_ACTION', reason: 'PAYMENT_OR_SENSITIVE_ORIGIN' });
        },
        takeSnapshot: async () => ({ refCount: 0 }),
      }),
    (err) => err instanceof NeedsManualActionError && err.exitCode === 2
  );
});

test('real-browser pure-CDP fast path E2E: mute-audio, --steps, secret scrub, receipt hostFacts, --tab isolation, --clear-site-data', async (t) => {
  const chromeBin = detectChromeBinary();
  if (!chromeBin) {
    t.skip('Skipping real-browser E2E (no Chrome binary found)');
    return;
  }

  const pageA = `<!doctype html>
<html>
<head><meta charset="utf-8" /><title>Tab A</title></head>
<body>
  <input id="email" type="email" aria-label="Email" />
  <button id="save-btn" type="button">Save Form</button>
  <select id="color"><option value="red">Red</option><option value="blue">Blue</option></select>
  <div id="result" style="display:none">Saved</div>
  <script>
    localStorage.setItem('persisted_flag', 'yes');
    document.getElementById('save-btn').addEventListener('click', () => {
      const email = document.getElementById('email').value;
      const color = document.getElementById('color').value;
      const el = document.getElementById('result');
      el.style.display = 'block';
      el.textContent = 'Saved: ' + email + ' (' + color + ')';
    });
  </script>
</body>
</html>`;

  const pageB = `<!doctype html>
<html>
<head><meta charset="utf-8" /><title>Tab B</title></head>
<body>
  <button id="b-btn" type="button">Beta Only Button</button>
  <div id="ls-val"></div>
  <script>
    document.getElementById('ls-val').textContent = 'ls=' + (localStorage.getItem('persisted_flag') || 'empty');
  </script>
</body>
</html>`;

  const pageLeak = `<!doctype html>
<html>
<head><meta charset="utf-8" /><title>Leak Test</title></head>
<body>
  <p>ok</p>
  <script>
    console.error('Failed auth https://api.example.com/x?token=my_secret_q Bearer my_secret_bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c');
  </script>
</body>
</html>`;

  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url?.startsWith('/beta')) res.end(pageB);
    else if (req.url?.startsWith('/leak')) res.end(pageLeak);
    else res.end(pageA);
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const appPort = srv.address().port;
  const appOrigin = `http://127.0.0.1:${appPort}`;

  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-raw-e2e-'));
  const cdpPort = await getFreePort();
  const scaffoldPath = path.resolve('scripts/scaffold-browser-session.sh');
  const runnerPath = path.resolve('scripts/run-cdp-check.mjs');
  const chromeSh = path.join(tmpRepo, '.browser', 'bin', 'chrome.sh');

  execFileSync('git', ['init', '-q'], { cwd: tmpRepo });
  execFileSync('bash', [scaffoldPath, tmpRepo, '--port', String(cdpPort), '--url', `${appOrigin}/`, '--chrome', chromeBin]);

  const runRunner = (args) =>
    new Promise((resolve) => {
      execFile(process.execPath, [runnerPath, ...args], { cwd: tmpRepo, encoding: 'utf8' }, (err, stdout, stderr) => {
        resolve({
          status: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: stdout || '',
          stderr: stderr || '',
        });
      });
    });

  try {
    // 1. Default launch includes --mute-audio
    const startRes = spawnSync(chromeSh, ['start', '--headless'], {
      cwd: tmpRepo,
      encoding: 'utf8',
      env: { ...process.env, BROWSER_READY_WAIT: '20' },
    });
    assert.equal(startRes.status, 0, `chrome start failed: ${startRes.stderr}\n${startRes.stdout}`);

    const psOut = execFileSync('ps', ['-ww', '-eo', 'args='], { encoding: 'utf8' });
    const ourChromeLine = psOut.split('\n').find((l) => l.includes(`--remote-debugging-port=${cdpPort}`));
    assert.ok(ourChromeLine, 'Could not find our Chrome process line');
    assert.match(ourChromeLine, /--mute-audio/);

    // 2. Pure-CDP --steps + --diff-snapshot + --viewports + --screenshot + --receipt-out
    const receiptPath = path.join(tmpRepo, '.browser', 'logs', 'receipt_steps.json');
    const stepsJson = JSON.stringify([
      { fill: ['#email', 'qa.test@example.com'] },
      { select: ['#color', 'blue'] },
      { click: '#save-btn' },
      { waitFor: '#result' },
    ]);
    const stepsRes = await runRunner([
      '--engine', 'cdp',
      '--url', `${appOrigin}/`,
      '--steps', stepsJson,
      '--diff-snapshot',
      '--viewports', 'desktop,mobile',
      '--assert-no-overflow',
      '--screenshot', 'raw_steps.jpg',
      '--format', 'jpeg',
      '--receipt-out', receiptPath,
    ]);
    assert.equal(stepsRes.status, 0, `steps failed: ${stepsRes.stdout}\n${stepsRes.stderr}`);
    const stepsOut = JSON.parse(stepsRes.stdout.trim());
    assert.equal(stepsOut.engine, 'cdp');
    assert.equal(typeof stepsOut.durationMs, 'number');
    assert.ok(stepsOut.visitedOrigins.includes(appOrigin));
    assert.equal(stepsOut.steps.ok, true);
    assert.equal(stepsOut.steps.executed, 4);
    assert.equal(stepsOut.viewports.length, 2);
    assert.equal(fs.existsSync(receiptPath), true);
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt.hostFacts.engine, 'cdp');
    assert.ok(receipt.hostFacts.visitedOrigins.includes(appOrigin));
    const desktopShot = stepsOut.viewports[0].screenshot;
    assert.equal(receipt.hostFacts.screenshotSha256[path.basename(desktopShot)], sha256File(desktopShot));

    // 3. Secret scrubbing on console errors
    const leakRes = await runRunner(['--engine', 'cdp', '--url', `${appOrigin}/leak`]);
    assert.equal(leakRes.status, 1);
    const leakOut = JSON.parse(leakRes.stdout.trim());
    assert.doesNotMatch(leakOut.errors.console[0], /my_secret_q|my_secret_bearer|SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV/);
    assert.match(leakOut.errors.console[0], /token=\[REDACTED\]/);
    assert.match(leakOut.errors.console[0], /Bearer \[REDACTED\]/);
    assert.match(leakOut.errors.console[0], /\[REDACTED_JWT\]/);

    // 4. Parallel isolated tabs (--tab alpha vs --tab beta)
    const [alphaRes, betaRes] = await Promise.all([
      runRunner(['--engine', 'cdp', '--tab', 'alpha', '--url', `${appOrigin}/`, '--snapshot']),
      runRunner(['--engine', 'cdp', '--tab', 'beta', '--url', `${appOrigin}/beta`, '--snapshot']),
    ]);
    assert.equal(alphaRes.status, 0, `alpha failed: ${alphaRes.stdout}`);
    assert.equal(betaRes.status, 0, `beta failed: ${betaRes.stdout}`);
    const alphaOut = JSON.parse(alphaRes.stdout.trim());
    const betaOut = JSON.parse(betaRes.stdout.trim());
    assert.notEqual(alphaOut.tabId, betaOut.tabId);
    assert.match(alphaOut.snapshot.stateFile, /snapshot\.\d+\.alpha\.json$/);
    assert.match(betaOut.snapshot.stateFile, /snapshot\.\d+\.beta\.json$/);
    assert.match(alphaOut.snapshot.text, /Save Form/);
    assert.match(betaOut.snapshot.text, /Beta Only Button/);

    // 5. --clear-site-data clears localStorage for origin
    const clearRes = await runRunner([
      '--engine', 'cdp',
      '--tab', 'beta',
      '--clear-site-data', appOrigin,
      '--url', `${appOrigin}/beta`,
      '--inspect', '#ls-val',
    ]);
    assert.equal(clearRes.status, 0, `clear-site-data failed: ${clearRes.stdout}`);
    const clearOut = JSON.parse(clearRes.stdout.trim());
    assert.deepEqual(clearOut.clearedSiteData, [appOrigin]);
    assert.equal(clearOut.inspected[0].text, 'ls=empty');

    // 6. BROWSER_MUTE=0 omits --mute-audio
    spawnSync(chromeSh, ['stop'], { cwd: tmpRepo, encoding: 'utf8' });
    const unmutedPort = await getFreePort();
    const startUnmuted = spawnSync(chromeSh, ['start', '--headless'], {
      cwd: tmpRepo,
      encoding: 'utf8',
      env: { ...process.env, BROWSER_MUTE: '0', BROWSER_CDP_PORT: String(unmutedPort), BROWSER_READY_WAIT: '20' },
    });
    assert.equal(startUnmuted.status, 0);
    const psUnmuted = execFileSync('ps', ['-ww', '-eo', 'args='], { encoding: 'utf8' });
    const unmutedLine = psUnmuted.split('\n').find((l) => l.includes(`--remote-debugging-port=${unmutedPort}`));
    assert.ok(unmutedLine);
    assert.doesNotMatch(unmutedLine, /--mute-audio/);
    spawnSync(chromeSh, ['stop'], { cwd: tmpRepo, encoding: 'utf8', env: { ...process.env, BROWSER_CDP_PORT: String(unmutedPort) } });
  } finally {
    spawnSync(chromeSh, ['stop'], { cwd: tmpRepo, encoding: 'utf8' });
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
