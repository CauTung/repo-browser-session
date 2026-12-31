/**
 * Zero-Playwright pure-CDP adapter helpers.
 * Compatible with any object exposing `.send(method, params)` — including Playwright
 * CDPSession and process-task's raw WebSocket `_cdp_helper.js` session.
 */

export function isCdpLike(obj) {
  return Boolean(obj && typeof obj.send === 'function' && typeof obj.evaluate !== 'function');
}

export async function evalInCdp(cdp, expression, { awaitPromise = false } = {}) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise,
  });
  if (res?.exceptionDetails) {
    const msg =
      res.exceptionDetails.exception?.description ||
      res.exceptionDetails.text ||
      'CDP Runtime.evaluate exception';
    throw new Error(msg);
  }
  return res?.result?.value;
}

export async function getCdpPageUrl(cdp) {
  try {
    const val = await evalInCdp(cdp, 'window.location.href');
    return typeof val === 'string' ? val : '';
  } catch {
    return '';
  }
}

/**
 * Wait for a bounded number of animation frames so layout/paint settles without fixed sleeps.
 * Races against maxWaitMs so background or headless tabs never stall.
 */
export async function waitForPaint(cdp, { frames = 2, maxWaitMs = 200 } = {}) {
  const safeFrames = Math.max(1, Math.min(10, Math.floor(Number(frames) || 2)));
  const safeMax = Math.max(16, Math.min(5000, Math.floor(Number(maxWaitMs) || 200)));
  await cdp
    .send('Runtime.evaluate', {
      expression: `new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(true); } };
        const timer = setTimeout(finish, ${safeMax});
        let left = ${safeFrames};
        const tick = () => {
          left -= 1;
          if (left <= 0) { clearTimeout(timer); finish(); return; }
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(tick);
          else { clearTimeout(timer); finish(); }
        };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(tick);
        else { clearTimeout(timer); finish(); }
      })`,
      awaitPromise: true,
      returnByValue: true,
    })
    .catch(() => {});
}

/**
 * Clear cookies and storage for a single HTTP(S) origin without wiping the entire profile.
 */
export async function clearSiteData(
  cdp,
  origin,
  { storageTypes = 'cookies,local_storage,indexeddb,cache_storage,service_workers,websql' } = {}
) {
  let u;
  try {
    u = new URL(String(origin || ''));
  } catch {
    throw new Error(`Invalid origin for clearSiteData: "${origin}"`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`clearSiteData requires an http(s) origin, got "${origin}"`);
  }
  await cdp.send('Storage.clearDataForOrigin', {
    origin: u.origin,
    storageTypes,
  });
  return { ok: true, origin: u.origin, storageTypes };
}
