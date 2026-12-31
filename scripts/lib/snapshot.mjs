/**
 * Pure-CDP Accessibility Snapshot engine with @eN backendNodeId refs,
 * Shadow DOM & topmost modal awareness, password redaction, per-port persistence,
 * ref-renumbering-aware diff, and focus-safe clickRef/fillRef helpers.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { truncate } from './env.mjs';
import { getCdpPageUrl, isCdpLike } from './cdp-core.mjs';
import {
  ActionabilityError,
  checkObjectIdActionability,
  checkSelectorActionability,
  checkSelectorActionabilityCdp,
} from './actionability.mjs';

export const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'slider',
  'spinbutton',
  'treeitem',
  'summary',
]);

export const CONTEXT_ROLES = new Set([
  'heading',
  'navigation',
  'main',
  'form',
  'region',
  'dialog',
  'alertdialog',
  'alert',
  'status',
  'list',
  'listitem',
  'table',
  'row',
  'cell',
  'img',
  'banner',
  'complementary',
  'StaticText',
]);

export class StaleRefError extends Error {
  constructor(ref, detail = '') {
    super(
      detail ||
        `Ref "${ref}" is stale (element detached or page navigated). Run captureSnapshot() / --snapshot to refresh refs.`
    );
    this.name = 'StaleRefError';
    this.code = 'STALE_REF';
    this.ref = ref;
  }
}

export function normalizeRefKey(refStr) {
  const cleaned = String(refStr ?? '').trim().replace(/^@/, '').toLowerCase();
  if (!/^e\d+$/.test(cleaned)) {
    throw new Error(`Invalid ref "${refStr}". Expected format "@e1" or "e1".`);
  }
  return cleaned;
}

function getAxProp(node, propName) {
  if (!Array.isArray(node?.properties)) return undefined;
  const hit = node.properties.find((p) => p?.name === propName);
  return hit?.value?.value;
}

function escapeQuotes(str) {
  return String(str).replace(/"/g, '\\"');
}

function isPasswordAxNode(node, role, name, rawValue, passwordBackendNodeIds) {
  if (passwordBackendNodeIds && node?.backendDOMNodeId != null && passwordBackendNodeIds.has(node.backendDOMNodeId)) {
    return true;
  }
  const inputType = String(getAxProp(node, 'inputType') || '').toLowerCase();
  if (inputType === 'password') return true;
  if (getAxProp(node, 'secret') === true || getAxProp(node, 'masked') === true) return true;
  if (role === 'textbox' && /password/i.test(String(name || '')) && rawValue !== undefined && rawValue !== '') {
    if (/^[•●*]+$/.test(String(rawValue))) return true;
  }
  return false;
}

function buildAttributes(node, role, name, passwordBackendNodeIds) {
  const attrs = [];
  const level = getAxProp(node, 'level');
  if (role === 'heading' && level != null) attrs.push(`level=${level}`);

  const rawValue = node?.value?.value;
  let redactedValue;
  if (rawValue !== undefined && rawValue !== null && String(rawValue) !== '') {
    if (isPasswordAxNode(node, role, name, rawValue, passwordBackendNodeIds)) {
      redactedValue = '[redacted]';
      attrs.push('value="[redacted]"');
    } else if (role !== 'StaticText' && role !== 'link' && role !== 'button') {
      redactedValue = truncate(String(rawValue), 80);
      attrs.push(`value="${escapeQuotes(redactedValue)}"`);
    }
  } else if (isPasswordAxNode(node, role, name, '', passwordBackendNodeIds)) {
    redactedValue = '[redacted]';
  }

  const checked = getAxProp(node, 'checked');
  if (checked === true || checked === 'true' || checked === 'mixed') {
    attrs.push(checked === 'mixed' ? 'checked=mixed' : 'checked');
  }
  const disabled = getAxProp(node, 'disabled');
  if (disabled === true) attrs.push('disabled');
  const expanded = getAxProp(node, 'expanded');
  if (expanded === true) attrs.push('expanded');
  else if (expanded === false) attrs.push('collapsed');
  if (getAxProp(node, 'selected') === true) attrs.push('selected');
  if (getAxProp(node, 'required') === true) attrs.push('required');
  const invalid = getAxProp(node, 'invalid');
  if (invalid === true || invalid === 'true') attrs.push('invalid');
  const pressed = getAxProp(node, 'pressed');
  if (pressed === true || pressed === 'true' || pressed === 'mixed') {
    attrs.push(pressed === 'mixed' ? 'pressed=mixed' : 'pressed');
  }

  return { attrs, disabled: Boolean(disabled), redactedValue };
}

/**
 * Pure formatter converting CDP Accessibility.getFullAXTree nodes into compact text + @eN ref map.
 */
export function formatAxTree(
  nodes,
  {
    interactive = true,
    compact = true,
    depth = null,
    maxLines = 120,
    maxChars = 8000,
    rootBackendNodeId = null,
    passwordBackendNodeIds = null,
  } = {}
) {
  const list = Array.isArray(nodes) ? nodes : [];
  const byId = new Map();
  const childSet = new Set();
  for (const n of list) {
    if (!n || n.nodeId == null) continue;
    byId.set(n.nodeId, n);
    if (Array.isArray(n.childIds)) {
      for (const cid of n.childIds) childSet.add(cid);
    }
  }

  let root = null;
  if (rootBackendNodeId != null) {
    root = list.find((n) => n && n.backendDOMNodeId === rootBackendNodeId) || null;
  }
  if (!root) {
    root = list.find((n) => n && !childSet.has(n.nodeId)) || list[0] || null;
  }

  const allLines = [];
  const refs = {};
  let nextRef = 1;
  const visited = new Set();
  const hasDepthLimit = Number.isInteger(depth) && depth >= 0;

  const visit = (nodeId, indent) => {
    if (visited.has(nodeId)) return;
    visited.add(nodeId);
    const node = byId.get(nodeId);
    if (!node) return;

    const children = Array.isArray(node.childIds) ? node.childIds : [];
    const role = String(node?.role?.value || '').trim();
    const rawName = node?.name?.value != null ? String(node.name.value).trim() : '';
    const name = truncate(rawName, 100);
    const ignored = Boolean(node.ignored);

    const isInteractive = !ignored && INTERACTIVE_ROLES.has(role);
    const isContext = !ignored && !interactive && CONTEXT_ROLES.has(role);
    let emit = false;
    if (isInteractive) {
      emit = true;
    } else if (isContext) {
      if (compact && role === 'StaticText' && !name) {
        emit = false;
      } else if (compact && !name && role !== 'dialog' && role !== 'alertdialog' && role !== 'main' && role !== 'form' && role !== 'table') {
        emit = false;
      } else {
        emit = true;
      }
    }

    if (emit && (!hasDepthLimit || indent <= depth)) {
      const { attrs, disabled, redactedValue } = buildAttributes(
        node,
        role,
        name,
        passwordBackendNodeIds
      );
      let refKey = '';
      if (isInteractive && node.backendDOMNodeId != null) {
        refKey = `e${nextRef}`;
        nextRef += 1;
        const meta = {
          backendNodeId: node.backendDOMNodeId,
          role,
          name,
          disabled,
        };
        if (redactedValue !== undefined) meta.value = redactedValue;
        refs[refKey] = meta;
      }
      const namePart = name ? ` "${escapeQuotes(name)}"` : '';
      const refPart = refKey ? ` [ref=${refKey}]` : '';
      const attrPart = attrs.length ? ` ${attrs.join(' ')}` : '';
      const pad = '  '.repeat(compact ? indent : Math.min(indent, 12));
      allLines.push(`${pad}- ${role}${namePart}${refPart}${attrPart}`);

      if (!hasDepthLimit || indent < depth) {
        for (const cid of children) visit(cid, indent + 1);
      }
      return;
    }

    // Always recurse into ignored/wrapper children so Shadow DOM/div wrappers never hide interactive nodes.
    const nextIndent = compact ? indent : indent;
    for (const cid of children) visit(cid, nextIndent);
  };

  if (root) {
    visit(root.nodeId, 0);
  }

  const totalLines = allLines.length;
  const lineCap = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : 120;
  const charCap = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 8000;

  const kept = [];
  let charCount = 0;
  let truncated = false;
  for (let i = 0; i < allLines.length; i += 1) {
    const line = allLines[i];
    if (kept.length >= lineCap || charCount + line.length + 1 > charCap) {
      truncated = true;
      break;
    }
    kept.push(line);
    charCount += line.length + 1;
  }

  if (truncated) {
    const remaining = totalLines - kept.length;
    kept.push(`... (truncated: ${remaining} more lines)`);
  }

  return {
    text: kept.join('\n'),
    lines: kept,
    refs,
    refCount: Object.keys(refs).length,
    truncated,
    totalLines,
  };
}

/**
 * Resolve per-port (and optional per-tab) snapshot state path (.browser/logs/snapshot.<port>[.<tab>].json or $TMPDIR fallback).
 */
export function resolveSnapshotStatePath(cdpUrl = '', cwd = process.cwd(), tabKey = '') {
  let port = 'default';
  if (cdpUrl) {
    try {
      const u = new URL(cdpUrl);
      if (u.port) port = u.port;
    } catch {
      const m = /:(\d+)/.exec(String(cdpUrl));
      if (m?.[1]) port = m[1];
    }
  }
  const safeTab = tabKey
    ? String(tabKey).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)
    : '';
  const browserDir = path.join(cwd, '.browser');
  if (fs.existsSync(browserDir)) {
    const fileName = safeTab
      ? `snapshot.${port}.${safeTab}.json`
      : `snapshot.${port}.json`;
    return path.join(browserDir, 'logs', fileName);
  }
  const tmpName = safeTab
    ? `rbs-snapshot-${port}-${safeTab}.json`
    : `rbs-snapshot-${port}.json`;
  return path.join(os.tmpdir(), tmpName);
}

export function saveSnapshotState(statePath, payload) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
  fs.renameSync(tmpPath, statePath);
}

export function loadSnapshotState(statePath) {
  if (!statePath || !fs.existsSync(statePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
}

function normalizeDiffLine(line) {
  return String(line ?? '').replace(/\s*\[ref=e\d+\]/g, '').trim();
}

function splitSnapshotLines(text) {
  return String(text ?? '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '' && !/^\s*\.\.\.\s*\(truncated:/.test(l));
}

/**
 * Ref-renumbering-aware compact line diff between two snapshots.
 */
export function diffSnapshots(beforeText, afterText, { maxLines = 120, maxChars = 6000 } = {}) {
  const rawA = splitSnapshotLines(beforeText);
  const rawB = splitSnapshotLines(afterText);
  const keyA = rawA.map(normalizeDiffLine);
  const keyB = rawB.map(normalizeDiffLine);

  // Fast trim identical prefix & suffix
  let start = 0;
  while (start < keyA.length && start < keyB.length && keyA[start] === keyB[start]) {
    start += 1;
  }
  let endA = keyA.length;
  let endB = keyB.length;
  while (endA > start && endB > start && keyA[endA - 1] === keyB[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const diffs = [];
  const sliceA = rawA.slice(start, endA);
  const sliceB = rawB.slice(start, endB);
  const sliceKeyA = keyA.slice(start, endA);
  const sliceKeyB = keyB.slice(start, endB);
  const n = sliceKeyA.length;
  const m = sliceKeyB.length;

  if (n > 0 || m > 0) {
    if (n * m <= 250000) {
      // Standard LCS DP for accurate minimal diff
      const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
      for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
          if (sliceKeyA[i] === sliceKeyB[j]) {
            dp[i][j] = dp[i + 1][j + 1] + 1;
          } else {
            dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (sliceKeyA[i] === sliceKeyB[j]) {
          i += 1;
          j += 1;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          diffs.push(`- ${sliceA[i].trim()}`);
          i += 1;
        } else {
          diffs.push(`+ ${sliceB[j].trim()}`);
          j += 1;
        }
      }
      while (i < n) {
        diffs.push(`- ${sliceA[i].trim()}`);
        i += 1;
      }
      while (j < m) {
        diffs.push(`+ ${sliceB[j].trim()}`);
        j += 1;
      }
    } else {
      // Large-page frequency-bag fallback to bound memory/time
      const countB = new Map();
      for (const k of sliceKeyB) countB.set(k, (countB.get(k) || 0) + 1);
      const countA = new Map();
      for (const k of sliceKeyA) countA.set(k, (countA.get(k) || 0) + 1);
      for (let i = 0; i < n; i += 1) {
        const k = sliceKeyA[i];
        const rem = countB.get(k) || 0;
        if (rem > 0) countB.set(k, rem - 1);
        else diffs.push(`- ${sliceA[i].trim()}`);
      }
      for (let j = 0; j < m; j += 1) {
        const k = sliceKeyB[j];
        const rem = countA.get(k) || 0;
        if (rem > 0) countA.set(k, rem - 1);
        else diffs.push(`+ ${sliceB[j].trim()}`);
      }
    }
  }

  let added = 0;
  let removed = 0;
  for (const d of diffs) {
    if (d.startsWith('+ ')) added += 1;
    else if (d.startsWith('- ')) removed += 1;
  }

  const kept = [];
  let charCount = 0;
  let truncated = false;
  for (const d of diffs) {
    if (kept.length >= maxLines || charCount + d.length + 1 > maxChars) {
      truncated = true;
      break;
    }
    kept.push(d);
    charCount += d.length + 1;
  }
  if (truncated) {
    kept.push(`... (truncated: ${diffs.length - kept.length} more diff lines)`);
  }

  return {
    changed: added > 0 || removed > 0,
    added,
    removed,
    text: kept.join('\n'),
    truncated,
  };
}

async function resolveExpressionToBackendNodeId(cdp, expression) {
  const evalRes = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: false,
  });
  const objectId = evalRes?.result?.objectId;
  if (!objectId) return null;
  try {
    const desc = await cdp.send('DOM.describeNode', { objectId });
    return desc?.node?.backendNodeId ?? null;
  } finally {
    await cdp.send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

export async function findScopedBackendNodeId(cdp, selector) {
  const expr = `document.querySelector(${JSON.stringify(String(selector))})`;
  return resolveExpressionToBackendNodeId(cdp, expr);
}

export async function findTopmostModalBackendNodeId(cdpOrPage, maybeCdp) {
  const cdp = isCdpLike(cdpOrPage) ? cdpOrPage : maybeCdp;
  const expr = `(() => {
    const candidates = Array.from(
      document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')
    );
    const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
    const visible = [];
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const el = candidates[idx];
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;
      const z = Number.parseInt(st.zIndex, 10);
      visible.push({ el, idx, z: Number.isFinite(z) ? z : 0 });
    }
    if (visible.length === 0) return null;
    visible.sort((a, b) => (a.z !== b.z ? a.z - b.z : a.idx - b.idx));
    return visible[visible.length - 1].el;
  })()`;
  return resolveExpressionToBackendNodeId(cdp, expr);
}

async function collectPasswordBackendNodeIds(cdp) {
  const ids = new Set();
  const evalRes = await cdp
    .send('Runtime.evaluate', {
      expression: `(() => {
        const out = [];
        const walk = (root, depth) => {
          if (!root || depth > 5) return;
          if (root.querySelectorAll) {
            for (const el of root.querySelectorAll('input[type="password"]')) {
              if (out.length < 50) out.push(el);
            }
            const hosts = root.querySelectorAll('*');
            for (let i = 0; i < hosts.length && out.length < 50; i += 1) {
              if (hosts[i].shadowRoot) walk(hosts[i].shadowRoot, depth + 1);
            }
          }
        };
        walk(document, 0);
        return out.length === 0 ? null : out;
      })()`,
      returnByValue: false,
    })
    .catch(() => null);

  const listObjId = evalRes?.result?.objectId;
  if (!listObjId) return ids;
  try {
    const props = await cdp
      .send('Runtime.getProperties', { objectId: listObjId, ownProperties: true })
      .catch(() => null);
    const entries = (props?.result || []).filter(
      (p) => /^\d+$/.test(p.name) && p.value?.objectId
    );
    await Promise.all(
      entries.map(async (p) => {
        const desc = await cdp
          .send('DOM.describeNode', { objectId: p.value.objectId })
          .catch(() => null);
        if (desc?.node?.backendNodeId != null) {
          ids.add(desc.node.backendNodeId);
        }
        await cdp.send('Runtime.releaseObject', { objectId: p.value.objectId }).catch(() => {});
      })
    );
  } finally {
    await cdp.send('Runtime.releaseObject', { objectId: listObjId }).catch(() => {});
  }
  return ids;
}

/**
 * Capture a compact pure-CDP accessibility snapshot from the active page.
 * Supports both pure-CDP `(cdp, opts)` and Playwright `(page, cdp, opts)`.
 */
export async function captureA11ySnapshot(cdpOrPage, maybeCdpOrOpts, maybeOpts) {
  let page = null;
  let cdp = null;
  let opts = {};
  if (isCdpLike(cdpOrPage)) {
    cdp = cdpOrPage;
    opts = maybeCdpOrOpts || {};
  } else {
    page = cdpOrPage;
    cdp = maybeCdpOrOpts;
    opts = maybeOpts || {};
  }
  const {
    interactive = true,
    compact = true,
    depth = null,
    maxLines = 120,
    maxChars = 8000,
    scopeSelector = '',
    modalAware = true,
  } = opts;
  const scopeTask = scopeSelector
    ? findScopedBackendNodeId(cdp, scopeSelector)
    : modalAware
      ? findTopmostModalBackendNodeId(cdp)
      : Promise.resolve(null);

  const axTask = cdp
    .send('Accessibility.enable')
    .catch(() => {})
    .then(() => cdp.send('Accessibility.getFullAXTree'));

  const [scopeResult, passwordBackendNodeIds, axRes] = await Promise.all([
    scopeTask,
    collectPasswordBackendNodeIds(cdp),
    axTask,
  ]);

  let rootBackendNodeId = null;
  let modalScoped = false;
  if (scopeSelector) {
    if (scopeResult == null) {
      throw new Error(`Snapshot scope selector "${scopeSelector}" did not match any element.`);
    }
    rootBackendNodeId = scopeResult;
  } else if (modalAware && scopeResult != null) {
    rootBackendNodeId = scopeResult;
    modalScoped = true;
  }

  const formatted = formatAxTree(axRes?.nodes || [], {
    interactive,
    compact,
    depth,
    maxLines,
    maxChars,
    rootBackendNodeId,
    passwordBackendNodeIds,
  });

  const url =
    page && typeof page.url === 'function'
      ? page.url()
      : await getCdpPageUrl(cdp);

  return {
    ...formatted,
    url,
    modalScoped,
    capturedAt: new Date().toISOString(),
  };
}

/**
 * Create focus-safe @eN ref resolution, clickRef, fillRef, and checkActionability helpers.
 * `page` is optional — when omitted, CSS selector checks run over pure CDP.
 */
export function createRefHelpers({
  page = null,
  cdp,
  cdpUrl = '',
  cwd = process.cwd(),
  tabKey = '',
  statePath = '',
  initialRefs = null,
} = {}) {
  const resolvedStatePath = statePath || resolveSnapshotStatePath(cdpUrl, cwd, tabKey);
  let currentRefs = initialRefs ? { ...initialRefs } : null;

  const getRefs = () => {
    if (currentRefs) return currentRefs;
    const saved = loadSnapshotState(resolvedStatePath);
    if (saved && saved.refs && typeof saved.refs === 'object') {
      currentRefs = { ...saved.refs };
      return currentRefs;
    }
    return {};
  };

  const setRefs = (refsObj) => {
    currentRefs = refsObj ? { ...refsObj } : {};
  };

  const resolveRef = async (refStr) => {
    const key = normalizeRefKey(refStr);
    const label = `@${key}`;
    const refs = getRefs();
    const meta = refs[key];
    if (!meta || meta.backendNodeId == null) {
      throw new StaleRefError(
        label,
        `Ref "${label}" was not found in current snapshot state (${resolvedStatePath}). Run captureSnapshot() / --snapshot first.`
      );
    }
    let resolved;
    try {
      resolved = await cdp.send('DOM.resolveNode', { backendNodeId: meta.backendNodeId });
    } catch {
      throw new StaleRefError(label);
    }
    const objectId = resolved?.object?.objectId;
    if (!objectId) {
      throw new StaleRefError(label);
    }
    return {
      ref: label,
      key,
      meta,
      backendNodeId: meta.backendNodeId,
      objectId,
      release: () => cdp.send('Runtime.releaseObject', { objectId }).catch(() => {}),
    };
  };

  const checkActionability = async (target, opts = {}) => {
    const str = String(target ?? '').trim();
    if (str.startsWith('@') || /^e\d+$/i.test(str)) {
      const handle = await resolveRef(str);
      try {
        const res = await checkObjectIdActionability(cdp, handle.objectId, opts);
        return { ref: handle.ref, meta: handle.meta, ...res };
      } finally {
        await handle.release();
      }
    }
    return page
      ? checkSelectorActionability(page, str, opts)
      : checkSelectorActionabilityCdp(cdp, str, opts);
  };

  const clickRef = async (refStr, { force = false, scrollIntoView = true } = {}) => {
    const handle = await resolveRef(refStr);
    try {
      if (scrollIntoView) {
        await cdp
          .send('Runtime.callFunctionOn', {
            objectId: handle.objectId,
            functionDeclaration:
              'function() { if (this.scrollIntoView) this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); }',
            returnByValue: true,
          })
          .catch(() => {});
      }
      const act = await checkObjectIdActionability(cdp, handle.objectId, {
        requireInViewport: true,
      });
      if (!force && !act.ok) {
        throw new ActionabilityError({
          ref: handle.ref,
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
          ref: handle.ref,
          reasons: act.reasons.length ? act.reasons : ['zero_size'],
          occludedBy: act.occludedBy,
          rect: act.rect,
          inViewport: act.inViewport,
          disabled: act.disabled,
        });
      }
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: point.x,
        y: point.y,
        button: 'none',
      });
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
      return { ok: true, ref: handle.ref, point, meta: handle.meta };
    } finally {
      await handle.release();
    }
  };

  const fillRef = async (refStr, value, { force = false, scrollIntoView = true } = {}) => {
    const handle = await resolveRef(refStr);
    const text = String(value ?? '');
    try {
      if (scrollIntoView) {
        await cdp
          .send('Runtime.callFunctionOn', {
            objectId: handle.objectId,
            functionDeclaration:
              'function() { if (this.scrollIntoView) this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); }',
            returnByValue: true,
          })
          .catch(() => {});
      }
      const act = await checkObjectIdActionability(cdp, handle.objectId, {
        requireInViewport: false,
      });
      if (!force && !act.ok) {
        throw new ActionabilityError({
          ref: handle.ref,
          reasons: act.reasons,
          occludedBy: act.occludedBy,
          rect: act.rect,
          inViewport: act.inViewport,
          disabled: act.disabled,
        });
      }
      await cdp.send('DOM.focus', { backendNodeId: handle.backendNodeId }).catch(() => {});
      await cdp.send('Runtime.callFunctionOn', {
        objectId: handle.objectId,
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
      });
      if (text.length > 0) {
        await cdp.send('Input.insertText', { text });
      }
      await cdp
        .send('Runtime.callFunctionOn', {
          objectId: handle.objectId,
          functionDeclaration:
            'function() { this.dispatchEvent(new Event("change", { bubbles: true })); }',
          returnByValue: true,
        })
        .catch(() => {});
      return { ok: true, ref: handle.ref, meta: handle.meta };
    } finally {
      await handle.release();
    }
  };

  return {
    statePath: resolvedStatePath,
    getRefs,
    setRefs,
    resolveRef,
    clickRef,
    fillRef,
    checkActionability,
  };
}
