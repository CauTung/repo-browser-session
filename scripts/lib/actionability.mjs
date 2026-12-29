/**
 * Element actionability, viewport, disabled, and occlusion (elementFromPoint) diagnostics.
 * Shared across CSS selector checks (page.evaluate or pure CDP) and Shadow-DOM CDP objectId checks.
 */
import { evalInCdp, isCdpLike } from './cdp-core.mjs';

export class ActionabilityError extends Error {
  constructor({
    message = '',
    ref = null,
    selector = null,
    reasons = [],
    occludedBy = null,
    rect = null,
    inViewport = false,
    disabled = false,
  } = {}) {
    const targetLabel = ref || selector || 'element';
    const detail = [
      reasons.length ? `reasons=[${reasons.join(', ')}]` : '',
      occludedBy ? `occludedBy="${occludedBy}"` : '',
    ]
      .filter(Boolean)
      .join(' ');
    super(message || `${targetLabel} is not actionable${detail ? `: ${detail}` : ''}`);
    this.name = 'ActionabilityError';
    this.code = 'NOT_ACTIONABLE';
    this.ref = ref;
    this.selector = selector;
    this.reasons = reasons;
    this.occludedBy = occludedBy;
    this.rect = rect;
    this.inViewport = inViewport;
    this.disabled = disabled;
  }
}

/**
 * Pure classifier converting a browser-side probe object into structured actionability status.
 */
export function classifyActionability(probe, { requireInViewport = false } = {}) {
  if (!probe || !probe.exists) {
    return {
      ok: false,
      reasons: ['not_found'],
      occludedBy: null,
      inViewport: false,
      disabled: false,
      clickPoint: null,
      rect: null,
    };
  }

  const reasons = [];
  if (!probe.connected) reasons.push('detached');
  if (probe.hidden) reasons.push('hidden');
  if (probe.zeroSize) reasons.push('zero_size');
  if (probe.disabled) reasons.push('disabled');
  if (!probe.inViewport) reasons.push('offscreen');
  if (probe.occludedBy) reasons.push('occluded_by');

  const blockingReasons = requireInViewport
    ? ['not_found', 'detached', 'hidden', 'zero_size', 'disabled', 'offscreen', 'occluded_by']
    : ['not_found', 'detached', 'hidden', 'zero_size', 'disabled', 'occluded_by'];
  const ok = !reasons.some((r) => blockingReasons.includes(r));

  return {
    ok,
    reasons,
    occludedBy: probe.occludedBy || null,
    inViewport: Boolean(probe.inViewport),
    disabled: Boolean(probe.disabled),
    clickPoint: probe.clickPoint || null,
    rect: probe.rect || null,
  };
}

/**
 * Browser-side function source string. Accepts a DOM Element and probes visibility,
 * disabled state, viewport intersection, and occlusion across open Shadow DOM boundaries.
 */
export const ACTIONABILITY_PROBE_SOURCE = `(function(el) {
  if (!el || el.nodeType !== 1) {
    return { exists: false };
  }
  const describeNode = (node) => {
    if (!node || node.nodeType !== 1) return '';
    const tag = (node.tagName || '').toLowerCase();
    const id = node.id ? '#' + node.id : '';
    const cls = typeof node.className === 'string'
      ? node.className
          .trim()
          .split(/\\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .map((c) => '.' + c)
          .join('')
      : '';
    const out = tag + id + cls;
    return out.length > 80 ? out.slice(0, 77) + '...' : out;
  };
  const containsCrossShadow = (ancestor, node) => {
    let cur = node;
    let guard = 0;
    while (cur && guard < 120) {
      if (cur === ancestor) return true;
      if (cur.parentNode) {
        cur = cur.parentNode;
      } else {
        const root = cur.getRootNode ? cur.getRootNode() : null;
        cur = root && root.host ? root.host : null;
      }
      guard += 1;
    }
    return false;
  };
  const isLabelFor = (target, hit) => {
    try {
      const labels = target.labels ? Array.from(target.labels) : [];
      if (labels.some((lbl) => containsCrossShadow(lbl, hit))) return true;
      if (target.id) {
        const root = target.getRootNode ? target.getRootNode() : document;
        const forLbl = root && root.querySelector ? root.querySelector('label[for="' + CSS.escape(target.id) + '"]') : null;
        if (forLbl && containsCrossShadow(forLbl, hit)) return true;
      }
    } catch {}
    return false;
  };
  const isRelatedNode = (target, hit) => {
    if (!hit) return true;
    if (hit === target) return true;
    if (containsCrossShadow(target, hit)) return true;
    if (containsCrossShadow(hit, target)) return true;
    if (isLabelFor(target, hit)) return true;
    return false;
  };
  const deepElementFromPoint = (x, y) => {
    let cur = document.elementFromPoint(x, y);
    let guard = 0;
    while (cur && cur.shadowRoot && typeof cur.shadowRoot.elementFromPoint === 'function' && guard < 20) {
      const inner = cur.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === cur) break;
      cur = inner;
      guard += 1;
    }
    return cur;
  };

  const connected = Boolean(el.isConnected);
  const st = window.getComputedStyle(el);
  const hidden =
    !connected ||
    st.display === 'none' ||
    st.visibility === 'hidden' ||
    Number(st.opacity) === 0 ||
    el.hasAttribute('hidden');
  const rect = el.getBoundingClientRect();
  const zeroSize = rect.width <= 0 || rect.height <= 0;
  const disabled =
    Boolean(el.disabled) ||
    el.getAttribute('aria-disabled') === 'true' ||
    Boolean(el.closest && el.closest('fieldset[disabled]'));

  const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
  const visLeft = Math.max(0, rect.left);
  const visTop = Math.max(0, rect.top);
  const visRight = Math.min(vw, rect.right);
  const visBottom = Math.min(vh, rect.bottom);
  const visibleW = visRight - visLeft;
  const visibleH = visBottom - visTop;
  const inViewport = !zeroSize && visibleW > 0 && visibleH > 0;

  let clickPoint = null;
  let occludedBy = null;
  if (connected && !hidden && !zeroSize && inViewport) {
    const cx = Math.min(Math.max(0, vw - 1), Math.max(0, visLeft + visibleW / 2));
    const cy = Math.min(Math.max(0, vh - 1), Math.max(0, visTop + visibleH / 2));
    clickPoint = { x: Math.round(cx), y: Math.round(cy) };
    const hit = deepElementFromPoint(cx, cy);
    if (hit && !isRelatedNode(el, hit)) {
      occludedBy = describeNode(hit);
    }
  }

  return {
    exists: true,
    connected,
    hidden,
    zeroSize,
    disabled,
    inViewport,
    occludedBy,
    clickPoint,
    rect: {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
    },
  };
})`;

/**
 * Evaluate actionability for the first visible (or first) element matching a CSS selector
 * using a pure CDP session ({ send }).
 */
export async function checkSelectorActionabilityCdp(cdp, selector, opts = {}) {
  const expr = `(() => {
    const probeFn = ${ACTIONABILITY_PROBE_SOURCE};
    const matches = Array.from(document.querySelectorAll(${JSON.stringify(String(selector))}));
    if (matches.length === 0) {
      return { count: 0, visible: false, probe: { exists: false } };
    }
    const probes = matches.map((el) => probeFn(el));
    const firstVisible = probes.find((p) => p.exists && p.connected && !p.hidden && !p.zeroSize);
    return {
      count: matches.length,
      visible: Boolean(firstVisible),
      probe: firstVisible || probes[0],
    };
  })()`;
  const raw = (await evalInCdp(cdp, expr)) || { count: 0, visible: false, probe: { exists: false } };
  return {
    selector,
    count: raw.count,
    visible: raw.visible,
    ...classifyActionability(raw.probe, opts),
  };
}

/**
 * Evaluate actionability for the first visible (or first) element matching a CSS selector.
 * Accepts either a Playwright page or a pure CDP session ({ send }).
 */
export async function checkSelectorActionability(pageOrCdp, selector, opts = {}) {
  if (isCdpLike(pageOrCdp)) {
    return checkSelectorActionabilityCdp(pageOrCdp, selector, opts);
  }
  const raw = await pageOrCdp.evaluate(
    ({ sel, probeSrc }) => {
      // eslint-disable-next-line no-new-func
      const probeFn = new Function(`return (${probeSrc});`)();
      const matches = Array.from(document.querySelectorAll(sel));
      if (matches.length === 0) {
        return { count: 0, visible: false, probe: { exists: false } };
      }
      const probes = matches.map((el) => probeFn(el));
      const firstVisible = probes.find((p) => p.exists && p.connected && !p.hidden && !p.zeroSize);
      return {
        count: matches.length,
        visible: Boolean(firstVisible),
        probe: firstVisible || probes[0],
      };
    },
    { sel: selector, probeSrc: ACTIONABILITY_PROBE_SOURCE }
  );
  return {
    selector,
    count: raw.count,
    visible: raw.visible,
    ...classifyActionability(raw.probe, opts),
  };
}

/**
 * Evaluate actionability for a CDP RemoteObjectId (pierces Shadow DOM nodes).
 */
export async function checkObjectIdActionability(cdp, objectId, opts = {}) {
  const res = await cdp.send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: `function() { return (${ACTIONABILITY_PROBE_SOURCE})(this); }`,
    returnByValue: true,
  });
  return classifyActionability(res?.result?.value || { exists: false }, opts);
}
