/**
 * Annotated screenshot overlay: draws @eN bounding boxes + labels inside an isolated
 * Shadow-DOM overlay immediately before screenshot capture and always cleans up in finally.
 */

export const OVERLAY_ID = '__rbs_annotate_overlay__';

/**
 * Resolve visible viewport bounding boxes for up to maxBoxes @eN refs over CDP.
 */
export async function collectRefBoxes(cdp, refs, { maxBoxes = 80 } = {}) {
  const entries = Object.entries(refs || {}).slice(0, maxBoxes);
  const boxes = [];
  for (const [key, meta] of entries) {
    if (!meta || meta.backendNodeId == null) continue;
    let resolved;
    try {
      resolved = await cdp.send('DOM.resolveNode', { backendNodeId: meta.backendNodeId });
    } catch {
      continue;
    }
    const objectId = resolved?.object?.objectId;
    if (!objectId) continue;
    try {
      const res = await cdp.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() {
          if (!this.isConnected) return null;
          const st = window.getComputedStyle(this);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return null;
          const r = this.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
          const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
          if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return null;
          return {
            x: Math.round(Math.max(0, r.left)),
            y: Math.round(Math.max(0, r.top)),
            w: Math.round(Math.min(vw, r.right) - Math.max(0, r.left)),
            h: Math.round(Math.min(vh, r.bottom) - Math.max(0, r.top)),
          };
        }`,
        returnByValue: true,
      });
      const box = res?.result?.value;
      if (box && box.w > 0 && box.h > 0) {
        boxes.push({ ref: key, ...box });
      }
    } catch {
      // skip detached/uninspectable nodes
    } finally {
      await cdp.send('Runtime.releaseObject', { objectId }).catch(() => {});
    }
  }
  return boxes;
}

/**
 * Inject temporary Shadow-DOM ref overlay, invoke captureFn(), and unconditionally remove overlay.
 */
export async function withAnnotatedOverlay(page, cdp, refs, captureFn, { maxBoxes = 80 } = {}) {
  const boxes = await collectRefBoxes(cdp, refs, { maxBoxes });
  await page.evaluate(
    ({ id, items }) => {
      document.getElementById(id)?.remove();
      if (!items.length) return;
      const host = document.createElement('div');
      host.id = id;
      host.style.cssText =
        'position:fixed;inset:0;pointer-events:none;z-index:2147483647;margin:0;padding:0;border:0;background:transparent;';
      const shadow = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent =
        '.box{position:fixed;box-sizing:border-box;border:2px solid #e11d48;background:rgba(225,29,72,0.06);border-radius:2px;pointer-events:none;}' +
        '.tag{position:fixed;background:#e11d48;color:#fff;font:700 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;padding:2px 4px;border-radius:2px;pointer-events:none;white-space:nowrap;}';
      shadow.appendChild(style);
      const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
      for (const b of items) {
        const boxEl = document.createElement('div');
        boxEl.className = 'box';
        boxEl.style.left = `${b.x}px`;
        boxEl.style.top = `${b.y}px`;
        boxEl.style.width = `${b.w}px`;
        boxEl.style.height = `${b.h}px`;
        shadow.appendChild(boxEl);

        const tag = document.createElement('div');
        tag.className = 'tag';
        tag.textContent = b.ref;
        const labelTop = b.y >= 18 ? b.y - 17 : b.y + 1;
        const labelLeft = Math.min(Math.max(0, b.x), Math.max(0, vw - 36));
        tag.style.left = `${labelLeft}px`;
        tag.style.top = `${labelTop}px`;
        shadow.appendChild(tag);
      }
      (document.documentElement || document.body).appendChild(host);
    },
    { id: OVERLAY_ID, items: boxes }
  );

  try {
    const result = await captureFn();
    return { result, annotatedCount: boxes.length };
  } finally {
    await page
      .evaluate((id) => {
        document.getElementById(id)?.remove();
      }, OVERLAY_ID)
      .catch(() => {});
  }
}
