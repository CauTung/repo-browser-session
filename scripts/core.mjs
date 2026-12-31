/**
 * Zero-Playwright Pure-CDP Core entrypoint for repo-browser-session.
 * Reusable across Playwright runners, raw WebSocket CDP clients (e.g. process-task),
 * and standalone Node automation without requiring playwright-core.
 */
export {
  isCdpLike,
  evalInCdp,
  getCdpPageUrl,
  waitForPaint,
  clearSiteData,
} from './lib/cdp-core.mjs';

export {
  canUseRawCdp,
  resolveTabRegistryPath,
  loadTabRegistry,
  saveTabRegistry,
  connectRawCdp,
} from './lib/cdp-client.mjs';

export {
  parseStepsInput,
  executeSteps,
} from './lib/steps.mjs';

export {
  SENSITIVE_QUERY_KEYS,
  PAYMENT_HOSTS,
  VAULT_HOSTS,
  IDENTITY_PROVIDER_HOSTS,
  matchesHostList,
  scrubUrl,
  scrubSecrets,
  sha256File,
} from './lib/security.mjs';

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
