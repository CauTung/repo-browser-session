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
