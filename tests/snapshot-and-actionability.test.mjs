import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ActionabilityError,
  classifyActionability,
  createRefHelpers,
  detectChromeBinary,
  diffSnapshots,
  formatAxTree,
  loadSnapshotState,
  OVERLAY_ID,
  probePlaywrightCore,
  resolveSnapshotStatePath,
  saveSnapshotState,
  StaleRefError,
  withAnnotatedOverlay,
} from '../scripts/cdp-connect.mjs';
import { parseCliArgs, resolveEvidenceDir } from '../scripts/run-cdp-check.mjs';
import * as core from '../scripts/core.mjs';
import { runDoctor } from '../scripts/cdp-connect.mjs';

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

test('formatAxTree filters interactive vs full, collapses ignored wrappers, redacts passwords, scopes modal, and truncates', () => {
  const nodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Demo' }, childIds: ['2', '3', '4', '7'] },
    { nodeId: '2', ignored: true, role: { value: 'generic' }, childIds: ['5', '6'] },
    { nodeId: '3', role: { value: 'heading' }, name: { value: 'Welcome' }, properties: [{ name: 'level', value: { value: 1 } }] },
    { nodeId: '4', role: { value: 'dialog' }, name: { value: 'Confirm' }, backendDOMNodeId: 400, childIds: ['8'] },
    { nodeId: '5', role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: 101 },
    {
      nodeId: '6',
      role: { value: 'textbox' },
      name: { value: 'Password' },
      backendDOMNodeId: 102,
      value: { value: 'super-secret-value' },
      properties: [{ name: 'inputType', value: { value: 'password' } }],
    },
    { nodeId: '7', role: { value: 'StaticText' }, name: { value: 'Footer note' } },
    { nodeId: '8', role: { value: 'button' }, name: { value: 'Modal OK' }, backendDOMNodeId: 401 },
  ];

  // 1. Default interactive + compact (recurses through ignored wrapper, excludes heading/StaticText, redacts password)
  const snapInteractive = formatAxTree(nodes);
  assert.match(snapInteractive.text, /- button "Save" \[ref=e1\]/);
  assert.match(snapInteractive.text, /- textbox "Password" \[ref=e2\] value="\[redacted\]"/);
  assert.doesNotMatch(snapInteractive.text, /super-secret-value/);
  assert.doesNotMatch(snapInteractive.text, /heading "Welcome"/);
  assert.doesNotMatch(snapInteractive.text, /Footer note/);
  assert.equal(snapInteractive.refCount, 3);

  // 2. Full mode includes headings/dialog/StaticText
  const snapFull = formatAxTree(nodes, { interactive: false });
  assert.match(snapFull.text, /- heading "Welcome" level=1/);
  assert.match(snapFull.text, /- dialog "Confirm"/);
  assert.match(snapFull.text, /- StaticText "Footer note"/);

  // 3. Password redaction via passwordBackendNodeIds even without inputType property
  const snapNoProp = formatAxTree(
    [
      { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
      { nodeId: '2', role: { value: 'textbox' }, name: { value: 'PIN' }, backendDOMNodeId: 555, value: { value: '123456' } },
    ],
    { passwordBackendNodeIds: new Set([555]) }
  );
  assert.match(snapNoProp.text, /value="\[redacted\]"/);
  assert.doesNotMatch(snapNoProp.text, /123456/);

  // 4. Modal scoping via rootBackendNodeId
  const snapModal = formatAxTree(nodes, { rootBackendNodeId: 400 });
  assert.equal(snapModal.refCount, 1);
  assert.match(snapModal.text, /- button "Modal OK" \[ref=e1\]/);
  assert.doesNotMatch(snapModal.text, /Save/);

  // 5. Depth and maxLines truncation
  const snapDepth = formatAxTree(nodes, { interactive: false, depth: 0 });
  assert.match(snapDepth.text, /- heading "Welcome"/);
  assert.doesNotMatch(snapDepth.text, /Modal OK/);

  const snapTrunc = formatAxTree(nodes, { maxLines: 1 });
  assert.equal(snapTrunc.truncated, true);
  assert.match(snapTrunc.text, /\.\.\. \(truncated: 2 more lines\)/);
});

test('diffSnapshots ignores pure [ref=eN] renumbering and tracks real changes with truncation', () => {
  const before = [
    '- button "Home" [ref=e1]',
    '- button "Cart" [ref=e2]',
    '- link "Account" [ref=e3]',
  ].join('\n');
  const afterInserted = [
    '- button "Menu" [ref=e1]',
    '- button "Home" [ref=e2]',
    '- button "Cart" [ref=e3]',
    '- link "Account" [ref=e4]',
  ].join('\n');

  const diff = diffSnapshots(before, afterInserted);
  assert.equal(diff.changed, true);
  assert.equal(diff.added, 1);
  assert.equal(diff.removed, 0);
  assert.equal(diff.text, '+ - button "Menu" [ref=e1]');

  const unchanged = diffSnapshots(
    '- button "Save" [ref=e1]\n- link "Docs" [ref=e2]',
    '- button "Save" [ref=e9]\n- link "Docs" [ref=e10]'
  );
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.added, 0);
  assert.equal(unchanged.removed, 0);
  assert.equal(unchanged.text, '');

  const trunc = diffSnapshots(
    '- button "A" [ref=e1]',
    '- button "B" [ref=e1]\n- button "C" [ref=e2]\n- button "D" [ref=e3]',
    { maxLines: 2 }
  );
  assert.equal(trunc.truncated, true);
  assert.match(trunc.text, /truncated:/);
});

test('resolveSnapshotStatePath, saveSnapshotState, and loadSnapshotState handle repo vs tmp fallback', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-snap-repo-'));
  const tmpBare = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-snap-bare-'));
  try {
    fs.mkdirSync(path.join(tmpRepo, '.browser'));
    const repoPath = resolveSnapshotStatePath('http://127.0.0.1:9455', tmpRepo);
    assert.equal(repoPath, path.join(tmpRepo, '.browser', 'logs', 'snapshot.9455.json'));

    const barePath = resolveSnapshotStatePath('http://127.0.0.1:9456', tmpBare);
    assert.equal(barePath, path.join(os.tmpdir(), 'rbs-snapshot-9456.json'));

    const payload = { url: 'https://example.com', text: '- button "Go" [ref=e1]', refs: { e1: { backendNodeId: 7 } } };
    saveSnapshotState(repoPath, payload);
    assert.deepEqual(loadSnapshotState(repoPath), payload);
    assert.equal(loadSnapshotState(path.join(tmpRepo, 'missing.json')), null);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpBare, { recursive: true, force: true });
  }
});

test('classifyActionability covers not_found, detached, hidden, zero_size, disabled, offscreen, occluded_by, and ok', () => {
  assert.deepEqual(classifyActionability({ exists: false }).reasons, ['not_found']);
  assert.equal(classifyActionability({ exists: false }).ok, false);

  const okProbe = {
    exists: true,
    connected: true,
    hidden: false,
    zeroSize: false,
    disabled: false,
    inViewport: true,
    occludedBy: null,
    clickPoint: { x: 10, y: 10 },
    rect: { x: 0, y: 0, w: 20, h: 20 },
  };
  assert.equal(classifyActionability(okProbe).ok, true);
  assert.deepEqual(classifyActionability(okProbe).reasons, []);

  assert.equal(classifyActionability({ ...okProbe, connected: false }).ok, false);
  assert.ok(classifyActionability({ ...okProbe, hidden: true }).reasons.includes('hidden'));
  assert.ok(classifyActionability({ ...okProbe, zeroSize: true }).reasons.includes('zero_size'));
  assert.ok(classifyActionability({ ...okProbe, disabled: true }).reasons.includes('disabled'));

  const offscreen = { ...okProbe, inViewport: false, clickPoint: null };
  assert.equal(classifyActionability(offscreen, { requireInViewport: false }).ok, true);
  assert.equal(classifyActionability(offscreen, { requireInViewport: true }).ok, false);
  assert.ok(classifyActionability(offscreen).reasons.includes('offscreen'));

  const occluded = classifyActionability({ ...okProbe, occludedBy: 'div#banner' });
  assert.equal(occluded.ok, false);
  assert.equal(occluded.occludedBy, 'div#banner');
  assert.ok(occluded.reasons.includes('occluded_by'));
});

test('createRefHelpers handles StaleRefError, occlusion ActionabilityError vs force, clickRef CDP events, and fillRef', async () => {
  const sent = [];
  let resolveFails = false;
  let probeResult = {
    exists: true,
    connected: true,
    hidden: false,
    zeroSize: false,
    disabled: false,
    inViewport: true,
    occludedBy: null,
    clickPoint: { x: 50, y: 60 },
    rect: { x: 10, y: 40, w: 80, h: 40 },
  };

  const fakeCdp = {
    async send(method, params) {
      sent.push({ method, params });
      if (method === 'DOM.resolveNode') {
        if (resolveFails) throw new Error('No node with given id found');
        return { object: { objectId: `obj-${params.backendNodeId}` } };
      }
      if (method === 'Runtime.callFunctionOn') {
        return { result: { value: probeResult } };
      }
      return {};
    },
  };
  const helpers = createRefHelpers({
    page: {},
    cdp: fakeCdp,
    statePath: path.join(os.tmpdir(), `rbs-nonexistent-${process.pid}.json`),
    initialRefs: {
      e1: { backendNodeId: 11, role: 'button', name: 'Submit' },
      e2: { backendNodeId: 12, role: 'textbox', name: 'Email' },
    },
  });

  // 1. StaleRefError on missing ref or failed DOM.resolveNode
  await assert.rejects(() => helpers.resolveRef('@e99'), StaleRefError);
  resolveFails = true;
  await assert.rejects(() => helpers.resolveRef('@e1'), StaleRefError);
  resolveFails = false;

  // 2. Occluded clickRef throws ActionabilityError unless force: true
  probeResult = { ...probeResult, occludedBy: 'div.cookie-banner' };
  await assert.rejects(() => helpers.clickRef('@e1'), (err) => {
    assert.ok(err instanceof ActionabilityError);
    assert.equal(err.occludedBy, 'div.cookie-banner');
    return true;
  });

  sent.length = 0;
  const forced = await helpers.clickRef('@e1', { force: true });
  assert.equal(forced.ok, true);
  const mouseEvents = sent.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => c.params.type);
  assert.deepEqual(mouseEvents, ['mouseMoved', 'mousePressed', 'mouseReleased']);

  // 3. fillRef uses DOM.focus + Input.insertText
  probeResult = { ...probeResult, occludedBy: null };
  sent.length = 0;
  const filled = await helpers.fillRef('@e2', 'qa.test@example.com');
  assert.equal(filled.ok, true);
  assert.ok(sent.some((c) => c.method === 'DOM.focus' && c.params.backendNodeId === 12));
  assert.ok(sent.some((c) => c.method === 'Input.insertText' && c.params.text === 'qa.test@example.com'));
  assert.ok(sent.some((c) => c.method === 'Runtime.releaseObject' && c.params.objectId === 'obj-12'));
});

test('withAnnotatedOverlay injects overlay and removes it even when captureFn throws', async () => {
  const evalCalls = [];
  const fakePage = {
    async evaluate(_fn, arg) {
      evalCalls.push(arg);
    },
  };
  const fakeCdp = {
    async send(method, params) {
      if (method === 'DOM.resolveNode') return { object: { objectId: `obj-${params.backendNodeId}` } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: { x: 5, y: 10, w: 40, h: 20 } } };
      return {};
    },
  };

  await assert.rejects(
    () =>
      withAnnotatedOverlay(
        fakePage,
        fakeCdp,
        { e1: { backendNodeId: 100 } },
        async () => {
          throw new Error('screenshot boom');
        }
      ),
    /screenshot boom/
  );
  assert.equal(evalCalls.length, 2);
  assert.equal(evalCalls[0].id, OVERLAY_ID);
  assert.equal(evalCalls[0].items.length, 1);
  assert.equal(evalCalls[1], OVERLAY_ID);
});

test('parseCliArgs parses new snapshot, diff, annotate, and actionability flags', () => {
  const parsed = parseCliArgs([
    '--snapshot-full',
    '--snapshot-scope', '#main',
    '--snapshot-depth', '3',
    '--snapshot-max-lines', '50',
    '--no-modal-scope',
    '--diff-snapshot',
    '--baseline', 'before.txt',
    '--annotate',
    '--assert-actionable',
  ]);
  assert.equal(parsed.snapshot, true);
  assert.equal(parsed.snapshotFull, true);
  assert.equal(parsed.snapshotScope, '#main');
  assert.equal(parsed.snapshotDepth, 3);
  assert.equal(parsed.snapshotMaxLines, 50);
  assert.equal(parsed.modalAware, false);
  assert.equal(parsed.diffSnapshot, true);
  assert.equal(parsed.baseline, 'before.txt');
  assert.equal(parsed.annotate, true);
  assert.equal(parsed.assertActionable, true);

  assert.throws(() => parseCliArgs(['--snapshot-depth', '-1']), /Invalid --snapshot-depth/);
  assert.throws(() => parseCliArgs(['--snapshot-max-lines', '0']), /Invalid --snapshot-max-lines/);
});

test('scripts/core.mjs runs pure-CDP ({ send }) with zero Playwright dependency', async () => {
  assert.equal(core.isCdpLike({ send: async () => ({}) }), true);
  assert.equal(core.isCdpLike({ send: async () => ({}), evaluate: async () => ({}) }), false);

  const sent = [];
  const fakeCdp = {
    async send(method, params) {
      sent.push({ method, params });
      if (method === 'Runtime.evaluate') {
        if (params.expression === 'window.location.href') {
          return { result: { value: 'https://demo.example.com/' } };
        }
        if (params.expression.includes('selectors:')) {
          return { result: { value: { url: 'https://demo.example.com/', title: 'Demo', bodyTextSample: '', selectors: {} } } };
        }
        if (params.expression.includes('querySelectorAll')) {
          return {
            result: {
              value: {
                count: 1,
                visible: true,
                probe: {
                  exists: true,
                  connected: true,
                  hidden: false,
                  zeroSize: false,
                  disabled: false,
                  inViewport: true,
                  occludedBy: 'div#promo',
                  clickPoint: { x: 10, y: 10 },
                  rect: { x: 0, y: 0, w: 40, h: 20 },
                },
              },
            },
          };
        }
        return { result: { value: null } };
      }
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
            { nodeId: '2', role: { value: 'button' }, name: { value: 'Buy' }, backendDOMNodeId: 77 },
          ],
        };
      }
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-77' } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: { x: 1, y: 2, w: 30, h: 15 } } };
      return {};
    },
  };

  const snap = await core.captureA11ySnapshot(fakeCdp, { modalAware: false });
  assert.equal(snap.url, 'https://demo.example.com/');
  assert.match(snap.text, /- button "Buy" \[ref=e1\]/);

  const gate = await core.captureGateSnapshot(fakeCdp);
  assert.equal(gate.url, 'https://demo.example.com/');

  const act = await core.checkSelectorActionability(fakeCdp, '#buy');
  assert.equal(act.ok, false);
  assert.equal(act.occludedBy, 'div#promo');

  const refs = core.createRefHelpers({ cdp: fakeCdp, initialRefs: snap.refs });
  const refAct = await refs.checkActionability('#buy');
  assert.equal(refAct.occludedBy, 'div#promo');

  const ann = await core.withAnnotatedOverlay(fakeCdp, snap.refs, async () => 'captured');
  assert.equal(ann.result, 'captured');
  assert.equal(ann.annotatedCount, 1);
  assert.ok(sent.some((c) => c.method === 'Runtime.evaluate' && c.params.expression.includes('__rbs_annotate_overlay__')));
});

test('resolveEvidenceDir --task-dir, --receipt-out on failure, and runDoctor chrome.sh template drift check', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-p3p4-'));
  const prevExitCode = process.exitCode;
  try {
    // 1. --task-dir resolves even when multiple task directories exist
    fs.mkdirSync(path.join(tmpRepo, 'tasks', 'TASK-1', 'evidence'), { recursive: true });
    fs.mkdirSync(path.join(tmpRepo, 'tasks', 'TASK-2', 'evidence'), { recursive: true });
    const dir = resolveEvidenceDir({ create: false, cwd: tmpRepo, taskDir: 'TASK-2' });
    assert.equal(dir, path.join(tmpRepo, 'tasks', 'TASK-2', 'evidence', 'screenshots'));

    // 2. --receipt-out writes JSON receipt even on CLI FAIL
    const receiptPath = path.join(tmpRepo, 'tasks', 'TASK-2', 'evidence', '.probes', 'rbs_fail.json');
    const runnerPath = path.resolve('scripts/run-cdp-check.mjs');
    const failRes = spawnSync(
      process.execPath,
      [runnerPath, '--receipt-out', receiptPath, '--wait', 'bogus'],
      { cwd: tmpRepo, encoding: 'utf8' }
    );
    assert.equal(failRes.status, 1);
    assert.equal(fs.existsSync(receiptPath), true);
    const saved = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(saved.status, 'FAIL');
    assert.match(saved.error, /Invalid --wait/);

    // 3. runDoctor reports chrome.sh template drift as warning + sync fix
    fs.mkdirSync(path.join(tmpRepo, '.browser', 'bin'), { recursive: true });
    const chromeShPath = path.join(tmpRepo, '.browser', 'bin', 'chrome.sh');
    fs.writeFileSync(chromeShPath, '#!/bin/sh\necho outdated\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(tmpRepo, '.browser', 'config.env'), 'BROWSER_PORT=9497\n');

    const docOutdated = await runDoctor({ cwd: tmpRepo, quiet: true });
    assert.equal(docOutdated.repoBrowser.chromeShUpToDate, false);
    assert.ok(docOutdated.warnings?.some((w) => /differs from skill template/.test(w)));
    assert.ok(docOutdated.fixes?.some((f) => /sync-all-chrome-sh\.sh/.test(f)));

    // 4. Matching template reports chromeShUpToDate: true
    fs.copyFileSync(path.resolve('templates/chrome.sh'), chromeShPath);
    const docCurrent = await runDoctor({ cwd: tmpRepo, quiet: true });
    assert.equal(docCurrent.repoBrowser.chromeShUpToDate, true);
    assert.equal(docCurrent.warnings, undefined);
  } finally {
    process.exitCode = prevExitCode;
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('real-browser E2E: snapshot, Shadow DOM ref, password redaction, modal scope, annotate, diff, and occlusion', async (t) => {
  const chromeBin = detectChromeBinary();
  const pw = probePlaywrightCore();
  if (!chromeBin || !pw.ok) {
    t.skip(`Skipping real-browser E2E (chrome=${Boolean(chromeBin)}, playwright-core=${pw.ok})`);
    return;
  }

  const fixtureHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>RBS Upgrade Fixture</title>
  <style>
    body { margin: 0; font-family: sans-serif; }
    #covered-wrap { position: relative; margin: 16px; width: 160px; height: 44px; }
    #covered-btn { width: 160px; height: 44px; }
    #blocker-banner { position: absolute; inset: 0; background: rgba(200,0,0,0.4); z-index: 10; }
    #spacer { height: 2200px; }
    dialog[open] { position: fixed; top: 80px; left: 80px; z-index: 100; padding: 16px; }
  </style>
</head>
<body>
  <button id="toggle-btn" type="button">Add Item</button>
  <input id="pw" type="password" value="UltraSecret!99" aria-label="Password" />
  <div id="status" role="status">Count: 0</div>
  <div id="shadow-host"></div>
  <button id="open-modal" type="button">Open Modal</button>
  <div id="covered-wrap">
    <button id="covered-btn" type="button">Covered Action</button>
    <div id="blocker-banner" class="promo-banner">Banner</div>
  </div>
  <dialog id="demo-modal" role="dialog" aria-modal="true">
    <button id="modal-confirm" type="button">Modal Confirm</button>
  </dialog>
  <div id="spacer"></div>
  <button id="below-fold" type="button">Below Fold</button>
  <script>
    const host = document.getElementById('shadow-host');
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = '<button id="shadow-btn" type="button">Shadow Action</button>';
    let count = 0;
    document.getElementById('toggle-btn').addEventListener('click', () => {
      count += 1;
      document.getElementById('status').textContent = 'Count: ' + count;
      const done = document.createElement('button');
      done.type = 'button';
      done.textContent = 'Added #' + count;
      document.body.appendChild(done);
    });
    document.getElementById('open-modal').addEventListener('click', () => {
      document.getElementById('demo-modal').setAttribute('open', '');
    });
  </script>
</body>
</html>`;

  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fixtureHtml);
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const appPort = srv.address().port;
  const appUrl = `http://127.0.0.1:${appPort}/`;

  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-e2e-'));
  const cdpPort = await getFreePort();
  const scaffoldPath = path.resolve('scripts/scaffold-browser-session.sh');
  const runnerPath = path.resolve('scripts/run-cdp-check.mjs');
  const chromeSh = path.join(tmpRepo, '.browser', 'bin', 'chrome.sh');

  execFileSync('git', ['init', '-q'], { cwd: tmpRepo });
  execFileSync('bash', [scaffoldPath, tmpRepo, '--port', String(cdpPort), '--url', appUrl, '--chrome', chromeBin]);

  try {
    const startRes = spawnSync(chromeSh, ['start', '--headless'], {
      cwd: tmpRepo,
      encoding: 'utf8',
      env: { ...process.env, BROWSER_READY_WAIT: '20' },
    });
    assert.equal(startRes.status, 0, `chrome start failed: ${startRes.stderr}\n${startRes.stdout}`);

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

    // 1. --snapshot + --annotate + --screenshot (Shadow DOM button, password redaction, overlay cleanup)
    const snapRes = await runRunner([
      '--url', appUrl,
      '--snapshot',
      '--annotate',
      '--screenshot', 'e2e_annotated.jpg',
      '--format', 'jpeg',
    ]);
    assert.equal(snapRes.status, 0, `snapshot run failed: ${snapRes.stdout}\n${snapRes.stderr}`);
    const snapJson = JSON.parse(snapRes.stdout.trim());
    assert.equal(snapJson.status, 'PASS');
    assert.equal(snapJson.snapshot.modalScoped, false);
    assert.match(snapJson.snapshot.text, /Shadow Action/);
    assert.doesNotMatch(snapJson.snapshot.text, /UltraSecret!99/);
    assert.ok(snapJson.annotatedCount >= 3);
    assert.equal(fs.existsSync(snapJson.screenshot), true);
    assert.equal(fs.statSync(snapJson.screenshot).size > 500, true);
    assert.equal(fs.existsSync(snapJson.snapshot.stateFile), true);

    // Ensure overlay was removed after capture
    const overlayCheck = await runRunner([
      '--eval', `return { hasOverlay: await page.evaluate(() => Boolean(document.getElementById('${OVERLAY_ID}'))) };`,
    ]);
    assert.equal(overlayCheck.status, 0);
    assert.equal(JSON.parse(overlayCheck.stdout.trim()).check.hasOverlay, false);

    // 2. Single-shot clickRef('@e1') + --diff-snapshot (mode: before-after)
    const diffRes = await runRunner([
      '--eval', "await clickRef('@e1'); return { clicked: true };",
      '--diff-snapshot',
    ]);
    assert.equal(diffRes.status, 0, `diff run failed: ${diffRes.stdout}\n${diffRes.stderr}`);
    const diffJson = JSON.parse(diffRes.stdout.trim());
    assert.equal(diffJson.diff.mode, 'before-after');
    assert.equal(diffJson.diff.changed, true);
    assert.match(diffJson.diff.text, /Added #1/);

    // 3. Backwards-compatible --expect '#below-fold' PASS; --assert-actionable on covered button FAIL with occludedBy
    const belowFoldRes = await runRunner(['--expect', '#below-fold']);
    assert.equal(belowFoldRes.status, 0);
    assert.equal(JSON.parse(belowFoldRes.stdout.trim()).status, 'PASS');

    const coveredRes = await runRunner([
      '--expect', '#covered-btn',
      '--assert-actionable',
      '--inspect', '#covered-btn',
    ]);
    assert.equal(coveredRes.status, 1);
    const coveredJson = JSON.parse(coveredRes.stdout.trim());
    assert.equal(coveredJson.status, 'FAIL');
    assert.deepEqual(coveredJson.failedActionability, ['#covered-btn']);
    assert.match(coveredJson.expectDiagnostics[0].occludedBy, /blocker-banner/);
    assert.match(coveredJson.inspected[0].actionable.occludedBy, /blocker-banner/);

    // 4. Open modal -> auto modal scoping vs --no-modal-scope
    const openModalRes = await runRunner([
      '--eval', "await page.click('#open-modal');",
      '--snapshot',
    ]);
    assert.equal(openModalRes.status, 0, `modal snap failed: ${openModalRes.stdout}`);
    const modalJson = JSON.parse(openModalRes.stdout.trim());
    assert.equal(modalJson.snapshot.modalScoped, true);
    assert.match(modalJson.snapshot.text, /Modal Confirm/);
    assert.doesNotMatch(modalJson.snapshot.text, /Add Item/);

    const noModalScopeRes = await runRunner(['--snapshot', '--no-modal-scope']);
    assert.equal(noModalScopeRes.status, 0);
    const fullPageJson = JSON.parse(noModalScopeRes.stdout.trim());
    assert.equal(fullPageJson.snapshot.modalScoped, false);
    assert.match(fullPageJson.snapshot.text, /Add Item/);
    assert.match(fullPageJson.snapshot.text, /Modal Confirm/);
  } finally {
    spawnSync(chromeSh, ['stop'], { cwd: tmpRepo, encoding: 'utf8' });
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
