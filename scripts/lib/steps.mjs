/**
 * Declarative batch-steps execution engine running purely over CDP ({ send }).
 * Works identically for native WebSocket CDP and Playwright CDPSession runners.
 */
import { ActionabilityError, checkObjectIdActionability, checkSelectorActionabilityCdp } from './actionability.mjs';
import { clearSiteData as clearSiteDataCdp, evalInCdp, getCdpPageUrl, waitForPaint } from './cdp-core.mjs';
import { NeedsManualActionError } from './gates.mjs';
import { scrubUrl } from './security.mjs';

function isRefTarget(target) {
  const s = String(target ?? '').trim();
  return s.startsWith('@') || /^e\d+$/i.test(s);
}

const SPECIAL_KEYS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
};

/**
 * Parse and validate a JSON string into a non-empty array of step objects.
 */
export function parseStepsInput(rawJson) {
  let parsed;
  try {
    parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  } catch (err) {
    throw new Error(`Invalid --steps JSON: ${err?.message || String(err)}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('--steps must be a non-empty JSON array of step objects.');
  }
  for (let i = 0; i < parsed.length; i += 1) {
    if (!parsed[i] || typeof parsed[i] !== 'object' || Array.isArray(parsed[i])) {
      throw new Error(`Invalid step at index ${i}: expected a JSON object.`);
    }
  }
  return parsed;
}

async function resolveFirstVisibleSelectorObjectId(cdp, selector) {
  const res = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const list = Array.from(document.querySelectorAll(${JSON.stringify(String(selector))}));
      if (list.length === 0) return null;
      const vis = list.find((el) => {
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      return vis || list[0];
    })()`,
    returnByValue: false,
  });
  return res?.result?.objectId || null;
}

async function clickSelectorCdp(cdp, selector, { force = false } = {}) {
  const objectId = await resolveFirstVisibleSelectorObjectId(cdp, selector);
  if (!objectId) {
    throw new ActionabilityError({
      selector,
      reasons: ['not_found'],
    });
  }
  try {
    await cdp
      .send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration:
          'function() { if (this.scrollIntoView) this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); }',
        returnByValue: true,
      })
      .catch(() => {});
    const act = await checkObjectIdActionability(cdp, objectId, { requireInViewport: true });
    if (!force && !act.ok) {
      throw new ActionabilityError({
        selector,
        reasons: act.reasons,
        occludedBy: act.occludedBy,
        rect: act.rect,
        inViewport: act.inViewport,
        disabled: act.disabled,
      });
    }
    const point =
      act.clickPoint ||
      (act.rect
        ? {
            x: Math.round(act.rect.x + act.rect.w / 2),
            y: Math.round(act.rect.y + act.rect.h / 2),
          }
        : null);
    if (!point) {
      throw new ActionabilityError({
        selector,
        reasons: act.reasons.length ? act.reasons : ['zero_size'],
        occludedBy: act.occludedBy,
        rect: act.rect,
        inViewport: act.inViewport,
        disabled: act.disabled,
      });
    }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none' });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: point.x,
      y: point.y,
      button: 'left',
      clickCount: 1,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: point.x,
      y: point.y,
      button: 'left',
      clickCount: 1,
    });
    return { ok: true, selector, point };
  } finally {
    await cdp.send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

async function fillSelectorCdp(cdp, selector, value, { force = false } = {}) {
  const objectId = await resolveFirstVisibleSelectorObjectId(cdp, selector);
  if (!objectId) {
    throw new ActionabilityError({
      selector,
      reasons: ['not_found'],
    });
  }
  const text = String(value ?? '');
  try {
    await cdp
      .send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration:
          'function() { if (this.scrollIntoView) this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); }',
        returnByValue: true,
      })
      .catch(() => {});
    const act = await checkObjectIdActionability(cdp, objectId, { requireInViewport: false });
    if (!force && !act.ok) {
      throw new ActionabilityError({
        selector,
        reasons: act.reasons,
        occludedBy: act.occludedBy,
        rect: act.rect,
        inViewport: act.inViewport,
        disabled: act.disabled,
      });
    }
    await cdp
      .send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function(isEmpty) {
          if (typeof this.focus === 'function') this.focus();
          if ('value' in this) {
            const proto = this.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement?.prototype : window.HTMLInputElement?.prototype;
            const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
            if (setter) setter.call(this, '');
            else this.value = '';
            if (isEmpty) this.dispatchEvent(new Event('input', { bubbles: true }));
          } else if (this.isContentEditable) {
            this.textContent = '';
          }
        }`,
        arguments: [{ value: text.length === 0 }],
        returnByValue: true,
      })
      .catch(() => {});
    if (text.length > 0) {
      await cdp.send('Input.insertText', { text });
    }
    await cdp
      .send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration:
          'function() { this.dispatchEvent(new Event("change", { bubbles: true })); }',
        returnByValue: true,
      })
      .catch(() => {});
    return { ok: true, selector };
  } finally {
    await cdp.send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

async function selectOptionCdp(cdp, refHelpers, target, value) {
  let objectId = null;
  let release = () => Promise.resolve();
  if (isRefTarget(target)) {
    const handle = await refHelpers.resolveRef(target);
    objectId = handle.objectId;
    release = handle.release;
  } else {
    objectId = await resolveFirstVisibleSelectorObjectId(cdp, target);
    if (!objectId) throw new ActionabilityError({ selector: target, reasons: ['not_found'] });
    release = () => cdp.send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
  try {
    const res = await cdp.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function(val) {
        if (this.tagName !== 'SELECT') return { ok: false, error: 'Target is not a <select> element' };
        const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement?.prototype, 'value')?.set;
        if (setter) setter.call(this, val);
        else this.value = val;
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, value: this.value };
      }`,
      arguments: [{ value: String(value ?? '') }],
      returnByValue: true,
    });
    const out = res?.result?.value;
    if (!out?.ok) throw new Error(out?.error || `Failed to select "${value}" on "${target}"`);
    return out;
  } finally {
    await release();
  }
}

async function pressKeyCdp(cdp, keyName) {
  const key = String(keyName || '');
  if (!key) throw new Error('press step requires a non-empty key name');
  const spec = SPECIAL_KEYS[key] || {
    key,
    code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
    ...(key.length === 1 ? { text: key } : {}),
  };
  await cdp.send('Input.dispatchKeyEvent', {
    type: spec.text ? 'keyDown' : 'rawKeyDown',
    key: spec.key,
    code: spec.code,
    ...(spec.windowsVirtualKeyCode ? { windowsVirtualKeyCode: spec.windowsVirtualKeyCode } : {}),
    ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: spec.key,
    code: spec.code,
    ...(spec.windowsVirtualKeyCode ? { windowsVirtualKeyCode: spec.windowsVirtualKeyCode } : {}),
  });
  return { ok: true, key };
}

async function waitForSelectorCdp(cdp, selector, { state = 'visible', timeout = 10000 } = {}) {
  const deadline = Date.now() + timeout;
  const selJson = JSON.stringify(String(selector));
  const checkExpr = `(() => {
    const els = Array.from(document.querySelectorAll(${selJson}));
    if (els.length === 0) return { attached: false, visible: false };
    const visible = els.some((el) => {
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    return { attached: true, visible };
  })()`;

  while (Date.now() <= deadline) {
    const status = await evalInCdp(cdp, checkExpr).catch(() => ({ attached: false, visible: false }));
    const matched =
      state === 'attached'
        ? status.attached
        : state === 'hidden'
          ? !status.visible
          : status.visible;
    if (matched) return { ok: true, selector, state };
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`waitFor "${selector}" (${state}) timed out after ${timeout}ms`);
}

function addOriginFromUrl(visitedOrigins, urlStr) {
  if (!visitedOrigins || !urlStr) return;
  try {
    const u = new URL(urlStr);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      visitedOrigins.add(u.origin);
    }
  } catch {
    // ignore non-http URLs
  }
}

/**
 * Execute declarative step objects sequentially over CDP.
 * Re-throws NeedsManualActionError immediately so callers exit 2.
 */
export async function executeSteps(
  steps,
  {
    cdp,
    refHelpers,
    setViewport,
    navigate,
    checkAuthGate,
    takeSnapshot,
    clearSiteData = (origin) => clearSiteDataCdp(cdp, origin),
    visitedOrigins = null,
    timeout = 15000,
  } = {}
) {
  const results = [];
  let ok = true;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const t0 = Date.now();
    const actionKey = Object.keys(step).find((k) => k !== 'force' && k !== 'state' && k !== 'timeout' && k !== 'wait' && k !== 'actionable');
    try {
      if ('goto' in step) {
        const url = String(step.goto || '');
        if (!url) throw new Error('goto step requires a URL');
        await navigate(url, { waitUntil: step.wait || 'domcontentloaded', timeout: step.timeout || timeout });
        addOriginFromUrl(visitedOrigins, await getCdpPageUrl(cdp));
        if (checkAuthGate) await checkAuthGate();
        results.push({ index: i, action: 'goto', url: scrubUrl(url), ok: true, ms: Date.now() - t0 });
      } else if ('click' in step) {
        const target = String(step.click || '');
        if (isRefTarget(target)) {
          await refHelpers.clickRef(target, { force: Boolean(step.force) });
        } else {
          await clickSelectorCdp(cdp, target, { force: Boolean(step.force) });
        }
        await waitForPaint(cdp, { frames: 2, maxWaitMs: 120 });
        results.push({ index: i, action: 'click', target, ok: true, ms: Date.now() - t0 });
      } else if ('fill' in step) {
        const raw = step.fill;
        let target;
        let value;
        let force = Boolean(step.force);
        if (Array.isArray(raw)) {
          [target, value] = raw;
        } else if (raw && typeof raw === 'object') {
          target = raw.target;
          value = raw.value;
          force = Boolean(raw.force ?? step.force);
        } else {
          throw new Error('fill step expects [target, value] or { target, value }');
        }
        if (isRefTarget(target)) {
          await refHelpers.fillRef(target, value, { force });
        } else {
          await fillSelectorCdp(cdp, String(target), value, { force });
        }
        results.push({ index: i, action: 'fill', target: String(target), ok: true, ms: Date.now() - t0 });
      } else if ('press' in step) {
        await pressKeyCdp(cdp, step.press);
        await waitForPaint(cdp, { frames: 1, maxWaitMs: 100 });
        results.push({ index: i, action: 'press', key: String(step.press), ok: true, ms: Date.now() - t0 });
      } else if ('select' in step) {
        const raw = step.select;
        const [target, value] = Array.isArray(raw) ? raw : [raw?.target, raw?.value];
        if (!target) throw new Error('select step expects [target, value] or { target, value }');
        await selectOptionCdp(cdp, refHelpers, String(target), value);
        results.push({ index: i, action: 'select', target: String(target), ok: true, ms: Date.now() - t0 });
      } else if ('waitFor' in step) {
        const sel = String(step.waitFor || '');
        const state = step.state || 'visible';
        await waitForSelectorCdp(cdp, sel, { state, timeout: step.timeout || timeout });
        results.push({ index: i, action: 'waitFor', selector: sel, state, ok: true, ms: Date.now() - t0 });
      } else if ('waitMs' in step) {
        const ms = Math.max(0, Math.min(Number(step.waitMs) || 0, timeout));
        await new Promise((r) => setTimeout(r, ms));
        results.push({ index: i, action: 'waitMs', waitMs: ms, ok: true, ms: Date.now() - t0 });
      } else if ('viewport' in step) {
        await setViewport(step.viewport);
        await waitForPaint(cdp, { frames: 2, maxWaitMs: 150 });
        results.push({ index: i, action: 'viewport', viewport: step.viewport, ok: true, ms: Date.now() - t0 });
      } else if ('snapshot' in step) {
        const snapOpts = step.snapshot && typeof step.snapshot === 'object' ? step.snapshot : {};
        const snap = await takeSnapshot(snapOpts);
        results.push({ index: i, action: 'snapshot', refCount: snap.refCount, ok: true, ms: Date.now() - t0 });
      } else if ('expect' in step) {
        const sel = String(step.expect || '');
        const res = await checkSelectorActionabilityCdp(cdp, sel, { requireInViewport: false });
        const visible = res.exists && res.connected && !res.hidden && !res.zeroSize;
        if (!visible) {
          throw new Error(`expect "${sel}" failed (${res.reasons.join(', ') || 'not visible'})`);
        }
        if (step.actionable && (res.disabled || res.occludedBy)) {
          const reasons = res.reasons.filter((r) => r === 'disabled' || r === 'occluded_by');
          throw new Error(`expect "${sel}" not actionable (${reasons.join(', ')}${res.occludedBy ? `: ${res.occludedBy}` : ''})`);
        }
        results.push({ index: i, action: 'expect', selector: sel, ok: true, ms: Date.now() - t0 });
      } else if ('clearSiteData' in step) {
        const out = await clearSiteData(step.clearSiteData);
        results.push({ index: i, action: 'clearSiteData', origin: out.origin, ok: true, ms: Date.now() - t0 });
      } else if ('checkGate' in step) {
        if (checkAuthGate) await checkAuthGate();
        results.push({ index: i, action: 'checkGate', ok: true, ms: Date.now() - t0 });
      } else {
        throw new Error(`Unknown step action: ${actionKey || JSON.stringify(step)}`);
      }
    } catch (err) {
      if (
        err instanceof NeedsManualActionError ||
        err?.code === 'NEEDS_MANUAL_ACTION' ||
        err?.exitCode === 2
      ) {
        throw err;
      }
      ok = false;
      results.push({
        index: i,
        action: actionKey || 'unknown',
        ok: false,
        ms: Date.now() - t0,
        error: err?.message || String(err),
      });
      break;
    }
  }

  return {
    ok,
    count: steps.length,
    executed: results.length,
    results,
  };
}
