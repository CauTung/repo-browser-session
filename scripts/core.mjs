/**
 * Zero-Playwright Pure-CDP Core entrypoint for repo-browser-session.
 * Reusable across Playwright runners, raw WebSocket CDP clients (e.g. process-task),
 * and standalone Node automation without requiring playwright-core.
 */
export {
  isCdpLike,
  evalInCdp,
  getCdpPageUrl,
} from './lib/cdp-core.mjs';

export {
  ActionabilityError,
  ACTIONABILITY_PROBE_SOURCE,
  classifyActionability,
  checkSelectorActionability,
  checkSelectorActionabilityCdp,
  checkObjectIdActionability,
} from './lib/actionability.mjs';

export {
  INTERACTIVE_ROLES,
  CONTEXT_ROLES,
  StaleRefError,
  normalizeRefKey,
  formatAxTree,
  resolveSnapshotStatePath,
  saveSnapshotState,
  loadSnapshotState,
  diffSnapshots,
  findScopedBackendNodeId,
  findTopmostModalBackendNodeId,
  captureA11ySnapshot,
  createRefHelpers,
} from './lib/snapshot.mjs';

export {
  OVERLAY_ID,
  collectRefBoxes,
  withAnnotatedOverlay,
} from './lib/annotate.mjs';

export {
  NeedsManualActionError,
  GATE_SNAPSHOT_EXPRESSION,
  detectBlockingGateSnapshot,
  captureGateSnapshot,
  captureGateSnapshotCdp,
  assertNoAuthChallenge,
} from './lib/gates.mjs';

export {
  truncate,
  parseShellEnvValue,
  resolveSkillDir,
  resolveCdpUrl,
  verifyRepoBrowserOwnership,
  detectChromeBinary,
} from './lib/env.mjs';
