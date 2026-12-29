import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as cdpConnect from '../scripts/cdp-connect.mjs';
import * as runCdpCheck from '../scripts/run-cdp-check.mjs';

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function createFakeChromeFixtures(dir) {
  // Symlink node as "chrome" next to launcher script so chrome.sh resolve_chrome()
  // registers the real Node binary in CHROME_ALT (works on both Linux and macOS).
  const nodeLink = path.join(dir, 'chrome');
  fs.symlinkSync(process.execPath, nodeLink);

  const serverScript = path.join(dir, 'fake-chrome-server.mjs');
  fs.writeFileSync(
    serverScript,
    `import http from 'node:http';
const args = process.argv.slice(2);
const portArg = args.find((a) => a.startsWith('--remote-debugging-port='));
const port = Number((portArg || '').split('=')[1] || 0);
const holdOnly = process.env.FAKE_CHROME_NO_LISTEN === '1';
let server = null;
if (!holdOnly && port > 0) {
  server = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'FakeChrome/1.0' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(port, '127.0.0.1');
} else {
  setInterval(() => {}, 1000);
}
const shutdown = () => {
  if (server) server.close(() => process.exit(0));
  else process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`,
    'utf8'
  );

  const launcher = path.join(dir, 'fake-chrome');
  fs.writeFileSync(
    launcher,
    `#!/bin/sh
exec "${nodeLink}" "${serverScript}" "$@"
`,
    { mode: 0o755 }
  );
  return { launcher, nodeLink, serverScript };
}

test('cdp-connect.mjs and run-cdp-check.mjs preserve full public export surface', () => {
  const expectedConnectExports = [
    'truncate',
    'parseShellEnvValue',
    'resolveSkillDir',
    'resolveCdpUrl',
    'verifyRepoBrowserOwnership',
    'resolveCacheDir',
    'findExecutableInPath',
    'detectChromeBinary',
    'probePlaywrightCore',
    'bootstrapPlaywrightCache',
    'loadPlaywrightCore',
    'selectPrimaryPage',
    'applyViewport',
    'createBackgroundPage',
    'applyNoFocusGuards',
    'assertNotMinimized',
    'NeedsManualActionError',
    'detectBlockingGateSnapshot',
    'captureGateSnapshot',
    'assertNoAuthChallenge',
    'connectOverCdpSafe',
    'connectFocusSafe',
    'runBatch',
    'runDoctor',
    'ActionabilityError',
    'classifyActionability',
    'checkSelectorActionability',
    'checkObjectIdActionability',
    'StaleRefError',
    'normalizeRefKey',
    'formatAxTree',
    'resolveSnapshotStatePath',
    'saveSnapshotState',
    'loadSnapshotState',
    'diffSnapshots',
    'captureA11ySnapshot',
    'createRefHelpers',
    'collectRefBoxes',
    'withAnnotatedOverlay',
  ];
  for (const name of expectedConnectExports) {
    assert.equal(typeof cdpConnect[name], 'function', `cdp-connect missing export ${name}`);
  }

  const expectedRunnerExports = [
    'connectFocusSafe',
    'assertNoAuthChallenge',
    'runBatch',
    'runDoctor',
    'evaluateLiveGate',
    'shouldBlockThirdParty',
    'isCriticalHttpFailure',
    'isCriticalRequestFailure',
    'parseCliArgs',
    'resolveEvidenceDir',
    'ActionabilityError',
    'classifyActionability',
    'StaleRefError',
    'formatAxTree',
    'diffSnapshots',
    'captureA11ySnapshot',
    'createRefHelpers',
    'withAnnotatedOverlay',
  ];
  for (const name of expectedRunnerExports) {
    assert.equal(typeof runCdpCheck[name], 'function', `run-cdp-check missing export ${name}`);
  }
});

test('applyNoFocusGuards neutralizes bringToFront, setViewportSize, newPage, and cleans up', async () => {
  const cdpCalls = [];
  const makeFakeCdp = (id) => ({
    id,
    detached: false,
    async send(method, params) {
      cdpCalls.push({ id, method, params });
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return { identifier: `script-${id}` };
      }
      return {};
    },
    async detach() {
      this.detached = true;
    },
  });

  const makeFakePage = (name) => {
    let nativeBringCalled = false;
    let nativeViewportCalled = false;
    const listeners = {};
    return {
      name,
      get nativeBringCalled() {
        return nativeBringCalled;
      },
      get nativeViewportCalled() {
        return nativeViewportCalled;
      },
      async bringToFront() {
        nativeBringCalled = true;
      },
      async setViewportSize() {
        nativeViewportCalled = true;
      },
      on(ev, fn) {
        listeners[ev] = fn;
      },
      mainFrame() {
        return 'main';
      },
      async evaluate() {},
      isClosed: () => false,
      url: () => 'https://example.com/',
    };
  };

  const page1 = makeFakePage('p1');
  const pages = [page1];
  const cdp1 = makeFakeCdp('cdp1');
  const extraCdps = [];
  let browserCdpCalls = [];

  const browser = {
    async newBrowserCDPSession() {
      return {
        async send(method, params) {
          browserCdpCalls.push({ method, params });
          if (method === 'Target.createTarget') {
            pages.push(makeFakePage('p2'));
          }
          return {};
        },
        async detach() {},
      };
    },
  };

  const ctx = {
    pages: () => pages,
    async newPage() {
      throw new Error('native ctx.newPage must not be called when Target.createTarget succeeds');
    },
    async newCDPSession() {
      const c = makeFakeCdp(`cdp-extra-${extraCdps.length + 1}`);
      extraCdps.push(c);
      return c;
    },
  };

  const state = { usedDeviceEmulation: false };
  const cleanup = await cdpConnect.applyNoFocusGuards({ browser, ctx, page: page1, cdp: cdp1, state });

  await page1.bringToFront();
  assert.equal(page1.nativeBringCalled, false);

  await page1.setViewportSize({ width: 1280, height: 720 });
  assert.equal(page1.nativeViewportCalled, false);
  assert.equal(state.usedDeviceEmulation, true);
  assert.ok(
    cdpCalls.some(
      (c) =>
        c.id === 'cdp1' &&
        c.method === 'Emulation.setDeviceMetricsOverride' &&
        c.params.dontSetVisibleSize === true
    )
  );

  const page2 = await ctx.newPage();
  assert.equal(page2.name, 'p2');
  assert.ok(
    browserCdpCalls.some(
      (c) => c.method === 'Target.createTarget' && c.params.background === true
    )
  );
  await page2.setViewportSize({ width: 375, height: 812 });

  await cleanup();
  assert.ok(
    cdpCalls.some(
      (c) => c.id === 'cdp1' && c.method === 'Page.removeScriptToEvaluateOnNewDocument'
    )
  );
  assert.equal(extraCdps[0].detached, true);
  assert.ok(
    cdpCalls.some(
      (c) => c.id === extraCdps[0].id && c.method === 'Emulation.clearDeviceMetricsOverride'
    )
  );
});

test('run-cdp-check.mjs CLI validates flags, reports JSON errors, and enforces ownership conflict', () => {
  const runnerPath = path.resolve('scripts/run-cdp-check.mjs');
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-cli-'));

  try {
    // 1. --help exits 0 and documents new flags
    const helpRes = spawnSync(process.execPath, [runnerPath, '--help'], {
      cwd: tmpRepo,
      encoding: 'utf8',
    });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--skip-ownership-check/);
    assert.match(helpRes.stdout, /assertNoAuthChallenge/);
    assert.match(helpRes.stdout, /--snapshot/);
    assert.match(helpRes.stdout, /--diff-snapshot/);
    assert.match(helpRes.stdout, /--annotate/);
    assert.match(helpRes.stdout, /--assert-actionable/);

    // 2. Invalid --wait returns JSON FAIL, exit 1, and does NOT create .browser/
    const badWait = spawnSync(process.execPath, [runnerPath, '--wait', 'bogus'], {
      cwd: tmpRepo,
      encoding: 'utf8',
    });
    assert.equal(badWait.status, 1);
    const parsedBad = JSON.parse(badWait.stdout.trim());
    assert.equal(parsedBad.status, 'FAIL');
    assert.match(parsedBad.error, /Invalid --wait/);
    assert.equal(fs.existsSync(path.join(tmpRepo, '.browser')), false);

    // 3. Explicit --cdp loopback URL fails closed when chrome.sh status returns exit 3
    fs.mkdirSync(path.join(tmpRepo, '.browser', 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRepo, '.browser', 'bin', 'chrome.sh'),
      '#!/bin/sh\necho "CONFLICT: port $BROWSER_CDP_PORT held by pid 42" >&2\nexit 3\n',
      { mode: 0o755 }
    );
    const conflictRes = spawnSync(
      process.execPath,
      [runnerPath, '--cdp', 'http://127.0.0.1:9491', '--url', 'http://127.0.0.1:4100/'],
      { cwd: tmpRepo, encoding: 'utf8' }
    );
    assert.equal(conflictRes.status, 1);
    const parsedConflict = JSON.parse(conflictRes.stdout.trim());
    assert.equal(parsedConflict.status, 'FAIL');
    assert.match(parsedConflict.error, /Refusing to attach to http:\/\/127\.0\.0\.1:9491/);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('chrome.sh full lifecycle: start, status, reuse, conflict exit 3, tmp profile, and launching stop', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-lifecycle-'));
  const repoDir = path.join(tmpRoot, 'app repo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoDir });

  const { launcher } = createFakeChromeFixtures(tmpRoot);
  const port = await getFreePort();
  const tmpPort = await getFreePort();
  const scaffoldPath = path.resolve('scripts/scaffold-browser-session.sh');
  const chromeSh = path.join(repoDir, '.browser', 'bin', 'chrome.sh');

  let foreignServer = null;
  let launchingProc = null;
  try {
    execFileSync('bash', [scaffoldPath, repoDir, '--port', String(port), '--chrome', launcher]);

    // 1. cdp-url and initial status (down)
    const cdpUrlOut = execFileSync(chromeSh, ['cdp-url'], { encoding: 'utf8' }).trim();
    assert.equal(cdpUrlOut, `http://127.0.0.1:${port}`);

    const downRes = spawnSync(chromeSh, ['status'], { encoding: 'utf8' });
    assert.equal(downRes.status, 1);
    assert.match(downRes.stdout, /down/);

    // 2. start -> status (exit 0) -> start again (reuses) -> stop (exit 0)
    const startRes = spawnSync(chromeSh, ['start'], {
      encoding: 'utf8',
      env: { ...process.env, BROWSER_READY_WAIT: '8' },
    });
    assert.equal(startRes.status, 0, `start failed: ${startRes.stderr}\n${startRes.stdout}`);
    assert.match(startRes.stdout, new RegExp(`started on ${port}`));

    const upRes = spawnSync(chromeSh, ['status'], { encoding: 'utf8' });
    assert.equal(upRes.status, 0, `status failed: ${upRes.stderr}\n${upRes.stdout}`);
    assert.match(upRes.stdout, new RegExp(`up: CDP on ${port}`));

    const reuseRes = spawnSync(chromeSh, ['start'], { encoding: 'utf8' });
    assert.equal(reuseRes.status, 0);
    assert.match(reuseRes.stdout, /already up/);

    // 3. BROWSER_TMP_PROFILE=1 on busy port exits 3
    const busyTmp = spawnSync(chromeSh, ['start'], {
      encoding: 'utf8',
      env: { ...process.env, BROWSER_TMP_PROFILE: '1' },
    });
    assert.equal(busyTmp.status, 3);

    // 4. BROWSER_TMP_PROFILE=1 on free port runs independently and stop removes temp dir
    const startTmp = spawnSync(chromeSh, ['start'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        BROWSER_TMP_PROFILE: '1',
        BROWSER_CDP_PORT: String(tmpPort),
        BROWSER_READY_WAIT: '8',
      },
    });
    assert.equal(startTmp.status, 0, `tmp start failed: ${startTmp.stderr}\n${startTmp.stdout}`);
    const tmpRecPath = path.join(repoDir, '.browser', 'logs', `tmp-profile.${tmpPort}`);
    assert.equal(fs.existsSync(tmpRecPath), true);
    const tmpProfileDir = fs.readFileSync(tmpRecPath, 'utf8').trim();
    assert.equal(fs.existsSync(tmpProfileDir), true);

    const statusTmp = spawnSync(chromeSh, ['status'], {
      encoding: 'utf8',
      env: { ...process.env, BROWSER_CDP_PORT: String(tmpPort) },
    });
    assert.equal(statusTmp.status, 0);
    assert.match(statusTmp.stdout, /\(temporary\)/);

    const stopTmp = spawnSync(chromeSh, ['stop'], {
      encoding: 'utf8',
      env: { ...process.env, BROWSER_CDP_PORT: String(tmpPort) },
    });
    assert.equal(stopTmp.status, 0);
    assert.equal(fs.existsSync(tmpProfileDir), false);
    assert.equal(fs.existsSync(tmpRecPath), false);

    // Stop primary session
    const stopRes = spawnSync(chromeSh, ['stop'], { encoding: 'utf8' });
    assert.equal(stopRes.status, 0);
    assert.match(stopRes.stdout, /stopped/);

    // 5. Foreign listener causes status and stop to exit 3 without killing foreign process
    foreignServer = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('foreign');
    });
    await new Promise((resolve) => foreignServer.listen(port, '127.0.0.1', resolve));

    const conflictStatus = spawnSync(chromeSh, ['status'], { encoding: 'utf8' });
    assert.equal(conflictStatus.status, 3);
    assert.match(conflictStatus.stderr, /CONFLICT/);

    const conflictStop = spawnSync(chromeSh, ['stop'], { encoding: 'utf8' });
    assert.equal(conflictStop.status, 3);
    assert.match(conflictStop.stderr, /No signal was sent/);

    await new Promise((resolve) => foreignServer.close(resolve));
    foreignServer = null;

    // 6. Launching process (not yet listening) is terminated cleanly by chrome.sh stop
    const profileDir = path.join(repoDir, '.browser', 'profile');
    fs.mkdirSync(profileDir, { recursive: true });
    launchingProc = spawn(
      launcher,
      [`--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`],
      { env: { ...process.env, FAKE_CHROME_NO_LISTEN: '1' }, stdio: 'ignore' }
    );
    await new Promise((r) => setTimeout(r, 250));
    const stopLaunching = spawnSync(chromeSh, ['stop'], { encoding: 'utf8' });
    assert.equal(stopLaunching.status, 0, `stop launching failed: ${stopLaunching.stderr}`);
    assert.match(stopLaunching.stdout, /stopped/);
    launchingProc = null;
  } finally {
    if (foreignServer) {
      await new Promise((resolve) => foreignServer.close(resolve));
    }
    if (launchingProc && !launchingProc.killed) {
      launchingProc.kill('SIGTERM');
    }
    spawnSync(chromeSh, ['stop'], { encoding: 'utf8' });
    spawnSync(chromeSh, ['stop'], {
      encoding: 'utf8',
      env: { ...process.env, BROWSER_CDP_PORT: String(tmpPort) },
    });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('sync-all-chrome-sh.sh updates missing scratch/ entry in .browser/.gitignore', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-sync-gi-'));
  const repoDir = path.join(tmpRoot, 'legacy-repo');
  const syncPath = path.resolve('scripts/sync-all-chrome-sh.sh');
  const templatePath = path.resolve('templates/chrome.sh');

  try {
    fs.mkdirSync(path.join(repoDir, '.browser', 'bin'), { recursive: true });
    fs.copyFileSync(templatePath, path.join(repoDir, '.browser', 'bin', 'chrome.sh'));
    fs.writeFileSync(
      path.join(repoDir, '.browser', '.gitignore'),
      'profile/\nlogs/\nscreenshots/\n',
      'utf8'
    );

    const dry = execFileSync('bash', [syncPath, '--dry-run', tmpRoot], { encoding: 'utf8' });
    assert.match(dry, /gitignore_updated=1/);

    const applied = execFileSync('bash', [syncPath, tmpRoot], { encoding: 'utf8' });
    assert.match(applied, /gitignore_updated=1/);
    const gi = fs.readFileSync(path.join(repoDir, '.browser', '.gitignore'), 'utf8');
    assert.match(gi, /^scratch\/$/m);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
