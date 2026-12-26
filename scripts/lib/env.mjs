/**
 * Environment, path discovery, config parsing, ownership verification, and Playwright cache helpers.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MAX_TEXT = 200;

export function truncate(str, max = MAX_TEXT) {
  const s = String(str ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

/**
 * Resolve the repo-browser-session skill root across Gemini/Antigravity (default),
 * Claude Code, Codex CLI, and generic .agents/skills installations.
 */
export function resolveSkillDir(cwd = process.cwd(), home = os.homedir()) {
  const candidates = [
    process.env.REPO_BROWSER_SKILL_DIR,
    path.join(cwd, '.gemini', 'skills', 'repo-browser-session'),
    path.join(cwd, '.claude', 'skills', 'repo-browser-session'),
    path.join(cwd, '.codex', 'skills', 'repo-browser-session'),
    path.join(cwd, '.agents', 'skills', 'repo-browser-session'),
    path.join(home, '.gemini', 'config', 'skills', 'repo-browser-session'),
    path.join(home, '.gemini', 'antigravity', 'skills', 'repo-browser-session'),
    path.join(home, '.claude', 'skills', 'repo-browser-session'),
    path.join(home, '.codex', 'skills', 'repo-browser-session'),
    path.join(home, '.agents', 'skills', 'repo-browser-session'),
  ];
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, 'scripts', 'cdp-connect.mjs'))) {
      return dir;
    }
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/**
 * Resolve CDP endpoint URL from explicit arg, env vars, or <cwd>/.browser/config.env.
 */
export function resolveCdpUrl(explicitUrl = '', cwd = process.cwd()) {
  if (explicitUrl) return explicitUrl;
  if (process.env.CDP_URL) return process.env.CDP_URL;
  const envPort = Number(process.env.BROWSER_CDP_PORT || '');
  if (Number.isInteger(envPort) && envPort > 0) {
    return `http://127.0.0.1:${envPort}`;
  }
  const configPath = path.join(cwd, '.browser', 'config.env');
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      const cdpMatch = /^\s*BROWSER_CDP_PORT\s*=\s*["']?(\d+)["']?/m.exec(raw);
      const portMatch = /^\s*BROWSER_PORT\s*=\s*["']?(\d+)["']?/m.exec(raw);
      const port = Number((cdpMatch || portMatch)?.[1] || '');
      if (Number.isInteger(port) && port > 0) {
        return `http://127.0.0.1:${port}`;
      }
    } catch {
      // ignore unreadable config.env and fall back
    }
  }
  return 'http://127.0.0.1:9333';
}

/**
 * Parse a single shell-assigned value from config.env (supports quotes and bash printf %q escapes).
 */
export function parseShellEnvValue(rawVal) {
  const trimmed = String(rawVal ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
  }
  let out = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && i + 1 < trimmed.length) {
      out += trimmed[i + 1];
      i += 1;
    } else if (ch === '#' && (i === 0 || /\s/.test(trimmed[i - 1]))) {
      break;
    } else {
      out += ch;
    }
  }
  return out.trim();
}

/**
 * Verify repo .browser/bin/chrome.sh ownership for loopback CDP endpoints so we never
 * attach to another repo's Chrome when config.env ports collide.
 */
export function verifyRepoBrowserOwnership(cdpUrl, cwd = process.cwd()) {
  const chromeSh = path.join(cwd, '.browser', 'bin', 'chrome.sh');
  if (!fs.existsSync(chromeSh)) {
    return { checked: false, owned: false, conflict: false, unverifiable: false, exitCode: null, output: '' };
  }
  let port = '';
  let isLoopback = false;
  try {
    const u = new URL(cdpUrl);
    isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
    if (isLoopback) {
      port = u.port || '';
    }
  } catch {
    return { checked: false, owned: false, conflict: false, unverifiable: false, exitCode: null, output: '' };
  }
  if (!isLoopback) {
    return { checked: false, owned: false, conflict: false, unverifiable: false, exitCode: null, output: '' };
  }
  const env = { ...process.env };
  if (port) env.BROWSER_CDP_PORT = port;
  const res = spawnSync(chromeSh, ['status'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 5000,
  });
  const output = truncate(`${res.stderr || ''}\n${res.stdout || ''}`.trim(), 240);
  const unverifiable =
    res.status === null || (res.status === 1 && /CANNOT VERIFY/i.test(output));
  return {
    checked: true,
    owned: res.status === 0,
    conflict: res.status === 3,
    unverifiable,
    exitCode: res.status,
    output,
  };
}

export function resolveCacheDir(home = os.homedir()) {
  return process.env.REPO_BROWSER_CACHE_DIR || path.join(home, '.cache', 'repo-browser-session');
}

export function getPlaywrightSearchPaths(cwd = process.cwd(), home = os.homedir()) {
  const searchPaths = [];
  let cur = cwd;
  while (true) {
    searchPaths.push(path.join(cur, 'node_modules'));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (process.env.NODE_PATH) {
    for (const p of process.env.NODE_PATH.split(path.delimiter)) {
      if (p) searchPaths.push(p);
    }
  }
  if (process.env.REPO_BROWSER_CACHE_DIR) {
    searchPaths.push(path.join(process.env.REPO_BROWSER_CACHE_DIR, 'node_modules'));
  }
  searchPaths.push(
    path.join(home, '.cache', 'repo-browser-session', 'node_modules'),
    path.join(home, '.local', 'share', 'repo-browser-session', 'node_modules')
  );
  return searchPaths;
}

export function findExecutableInPath(binName) {
  if (!binName) return null;
  if (binName.includes(path.sep)) {
    try {
      fs.accessSync(binName, fs.constants.X_OK);
      return binName;
    } catch {
      return null;
    }
  }
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      const st = fs.statSync(candidate);
      if (st.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // keep searching
    }
  }
  return null;
}

export function detectChromeBinary(cwd = process.cwd(), home = os.homedir()) {
  const configPath = path.join(cwd, '.browser', 'config.env');
  const candidates = [];
  if (process.env.BROWSER_CHROME) candidates.push(process.env.BROWSER_CHROME);
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      const m = /^\s*BROWSER_CHROME_PATH\s*=\s*(.+)$/m.exec(raw);
      if (m?.[1]) {
        const parsed = parseShellEnvValue(m[1]);
        if (parsed) candidates.push(parsed);
      }
    } catch {
      // ignore
    }
  }
  candidates.push(
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    path.join(home, 'Applications', 'Google Chrome.app', 'Contents/MacOS/Google Chrome'),
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser'
  );
  for (const c of candidates) {
    const found = findExecutableInPath(c);
    if (found) return found;
  }
  return null;
}

export function probePlaywrightCore(cwd = process.cwd(), home = os.homedir()) {
  const req = createRequire(import.meta.url);
  try {
    const resolved = req.resolve('playwright-core', {
      paths: getPlaywrightSearchPaths(cwd, home),
    });
    return { ok: true, resolvedPath: resolved };
  } catch {
    return { ok: false, resolvedPath: null };
  }
}

/**
 * Install playwright-core into the shared cache without downloading Chromium binaries.
 */
export function bootstrapPlaywrightCache({ cacheDir = resolveCacheDir(), runner = spawnSync } = {}) {
  const pnpmBin = findExecutableInPath('pnpm');
  const npmBin = findExecutableInPath('npm');
  const manager = pnpmBin ? 'pnpm' : npmBin ? 'npm' : null;
  if (!manager) {
    throw new Error('Cannot bootstrap playwright-core cache: neither pnpm nor npm is installed on PATH.');
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const pkgJson = path.join(cacheDir, 'package.json');
  if (!fs.existsSync(pkgJson)) {
    fs.writeFileSync(pkgJson, JSON.stringify({ name: 'repo-browser-session-cache', private: true }, null, 2));
  }

  const args =
    manager === 'pnpm'
      ? ['--dir', cacheDir, 'add', 'playwright-core']
      : ['--prefix', cacheDir, 'install', '--no-save', 'playwright-core'];

  const res = runner(manager, args, {
    encoding: 'utf8',
    env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' },
  });
  if (res.status !== 0) {
    const detail = truncate(res.stderr || res.stdout || `exit ${res.status}`, 240);
    throw new Error(`Failed to bootstrap playwright-core via ${manager} in ${cacheDir}: ${detail}`);
  }
  return { ok: true, manager, cacheDir };
}

/**
 * Resolve playwright-core from cwd ancestors, NODE_PATH, REPO_BROWSER_CACHE_DIR, or shared cache.
 * Set REPO_BROWSER_AUTO_BOOTSTRAP=1 (or pass { autoBootstrap: true }) to install into shared cache if missing.
 */
export async function loadPlaywrightCore({
  autoBootstrap = process.env.REPO_BROWSER_AUTO_BOOTSTRAP === '1',
} = {}) {
  const searchPaths = getPlaywrightSearchPaths();
  const req = createRequire(import.meta.url);
  try {
    const resolved = req.resolve('playwright-core', { paths: searchPaths });
    const mod = await import(pathToFileURL(resolved).href);
    return mod.chromium ? mod : (mod.default ?? mod);
  } catch {
    try {
      const mod = await import('playwright-core');
      return mod.chromium ? mod : (mod.default ?? mod);
    } catch {
      if (autoBootstrap) {
        bootstrapPlaywrightCache();
        const resolved = req.resolve('playwright-core', { paths: getPlaywrightSearchPaths() });
        const mod = await import(pathToFileURL(resolved).href);
        return mod.chromium ? mod : (mod.default ?? mod);
      }
      throw new Error(
        `Cannot resolve "playwright-core". Bootstrap shared cache once via \`node "${path.join(resolveSkillDir(), 'scripts', 'run-cdp-check.mjs')}" --doctor --bootstrap\` (or \`mkdir -p ~/.cache/repo-browser-session && pnpm --dir ~/.cache/repo-browser-session add playwright-core\`).`
      );
    }
  }
}
