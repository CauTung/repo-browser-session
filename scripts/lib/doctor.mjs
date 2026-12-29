/**
 * Environment and repo .browser/ health diagnostics (--doctor [--bootstrap]).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function sha256File(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}
import {
  bootstrapPlaywrightCache,
  detectChromeBinary,
  findExecutableInPath,
  probePlaywrightCore,
  resolveCacheDir,
  resolveCdpUrl,
  resolveSkillDir,
  verifyRepoBrowserOwnership,
} from './env.mjs';

/**
 * Inspect Node, Chrome binary, lsof/ss/curl, playwright-core cache, and current repo .browser/.
 * Optionally installs playwright-core into the shared cache when bootstrap=true.
 */
export async function runDoctor({
  cwd = process.cwd(),
  home = os.homedir(),
  bootstrap = false,
  quiet = false,
} = {}) {
  const skillDir = resolveSkillDir(cwd, home);
  const cacheDir = resolveCacheDir(home);
  const nodeMajor = Number(process.versions.node.split('.')[0] || 0);
  const nodeCheck = { ok: nodeMajor >= 18, version: process.version };

  let pw = probePlaywrightCore(cwd, home);
  let bootstrapped = false;
  let bootstrapError = null;
  if (!pw.ok && bootstrap) {
    try {
      bootstrapPlaywrightCache({ cacheDir });
      pw = probePlaywrightCore(cwd, home);
      bootstrapped = pw.ok;
    } catch (err) {
      bootstrapError = err?.message || String(err);
    }
  }

  const chromePath = detectChromeBinary(cwd, home);
  const tools = {
    lsof: Boolean(findExecutableInPath('lsof')),
    ss: Boolean(findExecutableInPath('ss')),
    curl: Boolean(findExecutableInPath('curl')),
    xvfb: Boolean(findExecutableInPath('Xvfb')),
    pnpm: Boolean(findExecutableInPath('pnpm')),
    npm: Boolean(findExecutableInPath('npm')),
  };
  const portToolsOk = (tools.lsof || tools.ss) && tools.curl;

  const browserDir = path.join(cwd, '.browser');
  const hasBrowserDir = fs.existsSync(browserDir);
  const hasChromeSh = fs.existsSync(path.join(browserDir, 'bin', 'chrome.sh'));
  const cdpUrl = resolveCdpUrl('', cwd);
  let cdpReachable = false;
  let sessionStatus = null;
  let portConflict = false;
  let portUnverifiable = false;
  let conflictDetail = '';
  let chromeShUpToDate = null;
  let chromeShHash = null;
  let templateHash = null;
  const warnings = [];

  if (hasBrowserDir && hasChromeSh) {
    const repoChromeShPath = path.join(cwd, '.browser', 'bin', 'chrome.sh');
    const templateChromeShPath = path.join(skillDir, 'templates', 'chrome.sh');
    chromeShHash = sha256File(repoChromeShPath);
    templateHash = sha256File(templateChromeShPath);
    if (chromeShHash && templateHash) {
      chromeShUpToDate = chromeShHash === templateHash;
      if (!chromeShUpToDate) {
        warnings.push(
          `.browser/bin/chrome.sh differs from skill template (repo=${chromeShHash.slice(0, 8)}, template=${templateHash.slice(0, 8)})`
        );
      }
    }

    const ownership = verifyRepoBrowserOwnership(cdpUrl, cwd);
    if (ownership.owned) {
      cdpReachable = true;
      sessionStatus = 'up';
    } else if (ownership.conflict) {
      cdpReachable = false;
      sessionStatus = 'conflict';
      portConflict = true;
      conflictDetail = ownership.output;
    } else if (ownership.unverifiable) {
      cdpReachable = false;
      sessionStatus = 'unknown';
      portUnverifiable = true;
      conflictDetail = ownership.output;
    } else {
      cdpReachable = false;
      sessionStatus = ownership.exitCode === 1 ? 'down' : 'unknown';
    }
  } else if (hasBrowserDir && typeof fetch === 'function') {
    try {
      const res = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(800) });
      cdpReachable = res.ok;
    } catch {
      cdpReachable = false;
    }
  }

  const fixes = [];
  if (!nodeCheck.ok) fixes.push('Upgrade Node.js to >= 18');
  if (!pw.ok) {
    fixes.push(
      `node "${path.join(skillDir, 'scripts', 'run-cdp-check.mjs')}" --doctor --bootstrap`
    );
  }
  if (!chromePath) {
    fixes.push('Install Google Chrome / Chromium or set BROWSER_CHROME=/path/to/chrome');
  }
  if (!portToolsOk) {
    fixes.push('Install curl and either lsof or iproute2 (ss)');
  }
  if (portConflict) {
    fixes.push(
      `Configured port ${cdpUrl} is held by another process; run with BROWSER_CDP_PORT=<free-port> or update .browser/config.env`
    );
  }
  if (portUnverifiable) {
    fixes.push(
      `Port ownership for ${cdpUrl} could not be verified (${conflictDetail || 'chrome.sh status unverifiable'}); check lsof/ss and permissions`
    );
  }
  if (chromeShUpToDate === false) {
    fixes.push(`bash "${path.join(skillDir, 'scripts', 'sync-all-chrome-sh.sh')}" "${cwd}"`);
  }

  const ok = nodeCheck.ok && pw.ok && Boolean(chromePath) && portToolsOk && !portConflict && !portUnverifiable;
  const report = {
    status: ok ? 'PASS' : 'FAIL',
    platform: process.platform,
    skillDir,
    cacheDir,
    node: nodeCheck,
    playwrightCore: {
      ok: pw.ok,
      ...(pw.resolvedPath ? { path: pw.resolvedPath } : {}),
      ...(bootstrapped ? { bootstrapped: true } : {}),
      ...(bootstrapError ? { bootstrapError } : {}),
    },
    chrome: {
      ok: Boolean(chromePath),
      ...(chromePath ? { path: chromePath } : {}),
    },
    tools,
    repoBrowser: {
      exists: hasBrowserDir,
      configEnv: fs.existsSync(path.join(browserDir, 'config.env')),
      chromeSh: hasChromeSh,
      ...(chromeShUpToDate !== null
        ? {
            chromeShUpToDate,
            chromeShHash: chromeShHash.slice(0, 12),
            templateHash: templateHash.slice(0, 12),
          }
        : {}),
      cdpUrl,
      ...(hasBrowserDir ? { cdpReachable } : {}),
      ...(sessionStatus ? { sessionStatus } : {}),
      ...(portConflict ? { portConflict: true, conflictDetail } : {}),
      ...(portUnverifiable ? { portUnverifiable: true, conflictDetail } : {}),
    },
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(fixes.length > 0 ? { fixes } : {}),
  };

  if (!ok) {
    process.exitCode = 1;
  } else if (process.exitCode == null) {
    process.exitCode = 0;
  }
  if (!quiet) {
    console.log(JSON.stringify(report));
  }
  return report;
}
