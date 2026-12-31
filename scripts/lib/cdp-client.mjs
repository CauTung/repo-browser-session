/**
 * Zero-Playwright native WebSocket pure-CDP client and per-port tab registry.
 * Eliminates playwright-core cold-start overhead on Node 22+ runtimes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evalInCdp, waitForPaint } from './cdp-core.mjs';
import { assertNotMinimized } from './focus.mjs';

export function canUseRawCdp() {
  return typeof globalThis.WebSocket === 'function' && typeof globalThis.fetch === 'function';
}

function extractPort(cdpUrl = '') {
  if (!cdpUrl) return 'default';
  try {
    const u = new URL(cdpUrl);
    if (u.port) return u.port;
  } catch {
    const m = /:(\d+)/.exec(String(cdpUrl));
    if (m?.[1]) return m[1];
  }
  return 'default';
}

export function resolveTabRegistryPath(cdpUrl = '', cwd = process.cwd()) {
  const port = extractPort(cdpUrl);
  const browserDir = path.join(cwd, '.browser');
  if (fs.existsSync(browserDir)) {
    return path.join(browserDir, 'logs', `tabs.${port}.json`);
  }
  return path.join(os.tmpdir(), `rbs-tabs-${port}.json`);
}

export function loadTabRegistry(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function saveTabRegistry(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function isUsableTarget(t) {
  if (!t || t.type !== 'page' || !t.webSocketDebuggerUrl) return false;
  const u = String(t.url || '');
  return (
    !u.startsWith('devtools://') &&
    !u.startsWith('chrome-extension://') &&
    !u.startsWith('chrome://')
  );
}

async function fetchJson(url, timeoutMs, cdpUrl) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return await res.json();
  } catch (err) {
    const msg = err?.message || String(err);
    if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|fetch failed|TimeoutError|aborted/i.test(msg)) {
      throw new Error(
        `Cannot connect to Chrome CDP at ${cdpUrl} (${msg}). Start the repo Chrome first via ".browser/bin/chrome.sh start" or pass CDP_URL/--cdp.`
      );
    }
    throw err;
  }
}

function openCdpWebSocket(wsUrl, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const ws = new globalThis.WebSocket(wsUrl);
    let settled = false;
    let nextId = 1;
    const pending = new Map();
    const listeners = new Map();

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error(`Timed out connecting to CDP WebSocket ${wsUrl}`));
      }
    }, timeoutMs);

    const rejectAllPending = (err) => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    };

    ws.addEventListener('message', (evt) => {
      let msg;
      try {
        const raw = typeof evt.data === 'string' ? evt.data : Buffer.from(evt.data).toString('utf8');
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || `CDP error ${msg.error.code}`);
          err.code = msg.error.code;
          err.data = msg.error.data;
          entry.reject(err);
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method) {
        const set = listeners.get(msg.method);
        if (!set || set.size === 0) return;
        for (const fn of [...set]) {
          try { fn(msg.params ?? {}); } catch {}
        }
      }
    });

    ws.addEventListener('error', (evt) => {
      const err = new Error(evt?.message || `CDP WebSocket error on ${wsUrl}`);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      } else {
        rejectAllPending(err);
      }
    });

    ws.addEventListener('close', () => {
      rejectAllPending(new Error(`CDP WebSocket closed (${wsUrl})`));
    });

    const send = (method, params = {}, sendOpts = {}) => {
      const id = nextId++;
      const cmdTimeout = sendOpts.timeout ?? timeoutMs;
      return new Promise((res, rej) => {
        if (ws.readyState !== 1) {
          rej(new Error(`CDP WebSocket is not open (state=${ws.readyState})`));
          return;
        }
        const t = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`CDP command "${method}" timed out after ${cmdTimeout}ms`));
        }, cmdTimeout);
        pending.set(id, { resolve: res, reject: rej, timer: t });
        ws.send(JSON.stringify({ id, method, params }));
      });
    };

    const on = (event, fn) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    };

    const off = (event, fn) => {
      const set = listeners.get(event);
      if (set) set.delete(fn);
    };

    const closeWs = () =>
      new Promise((res) => {
        if (ws.readyState === 3) {
          res();
          return;
        }
        const done = () => res();
        const t = setTimeout(done, 500);
        ws.addEventListener('close', () => {
          clearTimeout(t);
          done();
        }, { once: true });
        try { ws.close(); } catch { clearTimeout(t); done(); }
      });

    ws.addEventListener('open', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ws, send, on, off, closeWs });
      }
    }, { once: true });
  });
}

async function createBackgroundTarget(browserWsUrl, { background = true, timeout = 15000 } = {}) {
  const bConn = await openCdpWebSocket(browserWsUrl, timeout);
  try {
    const res = await bConn.send('Target.createTarget', {
      url: 'about:blank',
      background,
    });
    return res?.targetId || '';
  } finally {
    await bConn.closeWs();
  }
}

/**
 * Connect directly to a Chrome target over native WebSocket CDP without loading Playwright.
 */
export async function connectRawCdp(
  cdpUrl,
  { timeout = 15000, tab = '', newTab = false, allowFocus = false, cwd = process.cwd() } = {}
) {
  const baseUrl = String(cdpUrl || '').replace(/\/+$/, '');
  const connectTimeout = Math.min(timeout, 10000);
  const [versionInfo, targetsRaw] = await Promise.all([
    fetchJson(`${baseUrl}/json/version`, connectTimeout, baseUrl),
    fetchJson(`${baseUrl}/json/list`, connectTimeout, baseUrl),
  ]);

  const targets = Array.isArray(targetsRaw) ? targetsRaw : [];
  const usable = targets.filter(isUsableTarget);
  const browserWsUrl = versionInfo?.webSocketDebuggerUrl || '';
  const registryPath = resolveTabRegistryPath(baseUrl, cwd);
  const tabKey = String(tab || '').trim();
  const registry = tabKey ? loadTabRegistry(registryPath) : {};

  let target = null;
  if (!newTab && tabKey) {
    target = usable.find((t) => t.id === tabKey) || null;
    if (!target && registry[tabKey]) {
      target = usable.find((t) => t.id === registry[tabKey]) || null;
    }
  }
  if (!newTab && !tabKey) {
    target = usable[0] || null;
  }

  if (!target) {
    if (!browserWsUrl) {
      throw new Error(`CDP /json/version on ${baseUrl} did not expose webSocketDebuggerUrl.`);
    }
    const createdId = await createBackgroundTarget(browserWsUrl, {
      background: !allowFocus,
      timeout: connectTimeout,
    });
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && !target) {
      const list = await fetchJson(`${baseUrl}/json/list`, connectTimeout, baseUrl);
      if (Array.isArray(list)) {
        target =
          list.find((t) => t.id === createdId && t.webSocketDebuggerUrl) ||
          null;
      }
      if (!target) await new Promise((r) => setTimeout(r, 40));
    }
    if (!target) {
      throw new Error(`Created CDP target ${createdId} did not appear in /json/list.`);
    }
  }

  if (tabKey) {
    const nextReg = loadTabRegistry(registryPath);
    if (nextReg[tabKey] !== target.id) {
      nextReg[tabKey] = target.id;
      saveTabRegistry(registryPath, nextReg);
    }
  }

  const conn = await openCdpWebSocket(target.webSocketDebuggerUrl, timeout);
  const state = { usedDeviceEmulation: false };
  let guardCleanup = null;
  let closed = false;

  const applyFocusGuards = async () => {
    await conn.send('Page.enable').catch(() => {});
    await conn.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});

    let mainFrameId = '';
    try {
      const tree = await conn.send('Page.getFrameTree');
      mainFrameId = tree?.frameTree?.frame?.id || '';
    } catch {
      mainFrameId = '';
    }

    const onFrameNav = (params) => {
      const frame = params?.frame;
      if (!frame || frame.parentId) return;
      if (!mainFrameId || frame.id === mainFrameId) {
        mainFrameId = frame.id;
        conn.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      }
    };
    conn.on('Page.frameNavigated', onFrameNav);

    const { identifier } = await conn
      .send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.focus = () => {};' })
      .catch(() => ({ identifier: null }));
    await evalInCdp(conn, 'window.focus = () => {}; true;').catch(() => {});

    guardCleanup = async () => {
      conn.off('Page.frameNavigated', onFrameNav);
      if (identifier) {
        await conn
          .send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
          .catch(() => {});
      }
    };
    return guardCleanup;
  };

  const navigate = async (url, { waitUntil = 'domcontentloaded', timeout: navTimeout = timeout } = {}) => {
    await Promise.all([
      conn.send('Page.enable').catch(() => {}),
      conn.send('Network.enable').catch(() => {}),
    ]);

    const inFlight = new Set();
    let resolveEvent;
    let rejectEvent;
    let idleTimer = null;
    let done = false;

    const finish = (err = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      conn.off('Page.domContentEventFired', onDcl);
      conn.off('Page.loadEventFired', onLoad);
      conn.off('Network.requestWillBeSent', onReq);
      conn.off('Network.loadingFinished', onReqDone);
      conn.off('Network.loadingFailed', onReqDone);
      if (err) rejectEvent(err);
      else resolveEvent();
    };

    const scheduleIdle = () => {
      if (waitUntil !== 'networkidle' || done) return;
      if (idleTimer) clearTimeout(idleTimer);
      if (inFlight.size === 0) {
        idleTimer = setTimeout(() => finish(), 500);
      }
    };

    const onDcl = () => {
      if (waitUntil === 'domcontentloaded') finish();
    };
    const onLoad = () => {
      if (waitUntil === 'load') finish();
      else if (waitUntil === 'networkidle') scheduleIdle();
    };
    const onReq = (p) => {
      if (p?.requestId) {
        inFlight.add(p.requestId);
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      }
    };
    const onReqDone = (p) => {
      if (p?.requestId) inFlight.delete(p.requestId);
      scheduleIdle();
    };

    const waitPromise = new Promise((res, rej) => {
      resolveEvent = res;
      rejectEvent = rej;
    });

    const timer = setTimeout(
      () => finish(new Error(`Navigation to ${url} timed out after ${navTimeout}ms (${waitUntil})`)),
      navTimeout
    );

    conn.on('Page.domContentEventFired', onDcl);
    conn.on('Page.loadEventFired', onLoad);
    if (waitUntil === 'networkidle') {
      conn.on('Network.requestWillBeSent', onReq);
      conn.on('Network.loadingFinished', onReqDone);
      conn.on('Network.loadingFailed', onReqDone);
    }

    try {
      const navRes = await conn.send('Page.navigate', { url }, { timeout: navTimeout });
      if (navRes?.errorText) {
        finish(new Error(`Navigation failed: ${navRes.errorText}`));
      } else if (!navRes?.loaderId) {
        // Same-document hash/fragment navigation
        finish();
      }
      await waitPromise;
    } finally {
      if (!done) finish();
    }

    await waitForPaint(conn, { frames: 2, maxWaitMs: 200 });
  };

  const captureScreenshot = async (
    filePath,
    { fullPage = false, type = 'png', quality = 80, clip = '' } = {}
  ) => {
    await assertNotMinimized(conn);
    const shotParams = { format: type === 'jpg' ? 'jpeg' : type };
    if (shotParams.format === 'jpeg') {
      shotParams.quality = quality;
    }

    if (clip) {
      const box = await evalInCdp(
        conn,
        `(() => {
          const el = document.querySelector(${JSON.stringify(String(clip))});
          if (!el) return null;
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return {
            x: Math.max(0, r.x + window.scrollX),
            y: Math.max(0, r.y + window.scrollY),
            width: Math.max(1, r.width),
            height: Math.max(1, r.height),
            scale: 1,
          };
        })()`
      );
      if (!box) {
        throw new Error(`Screenshot clip selector "${clip}" did not match a visible element.`);
      }
      await waitForPaint(conn, { frames: 1, maxWaitMs: 120 });
      shotParams.clip = box;
      shotParams.captureBeyondViewport = true;
    } else if (fullPage) {
      const metrics = await conn.send('Page.getLayoutMetrics').catch(() => null);
      const size = metrics?.cssContentSize || metrics?.contentSize;
      if (size && size.width > 0 && size.height > 0) {
        shotParams.clip = {
          x: 0,
          y: 0,
          width: Math.ceil(size.width),
          height: Math.ceil(size.height),
          scale: 1,
        };
        shotParams.captureBeyondViewport = true;
      }
    }

    const res = await conn.send('Page.captureScreenshot', shotParams);
    if (!res?.data) {
      throw new Error('Page.captureScreenshot returned empty image data.');
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(res.data, 'base64'));
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    if (guardCleanup) {
      await guardCleanup().catch(() => {});
    }
    if (state.usedDeviceEmulation) {
      await conn.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
    }
    await conn.closeWs();
  };

  return {
    send: conn.send,
    on: conn.on,
    off: conn.off,
    state,
    targetId: target.id,
    tabKey,
    cdpUrl: baseUrl,
    wsUrl: target.webSocketDebuggerUrl,
    applyFocusGuards,
    navigate,
    captureScreenshot,
    close,
  };
}
