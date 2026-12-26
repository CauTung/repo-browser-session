/**
 * Resilient paced batch runner with atomic checkpointing, 429 backoff, and challenge abort.
 */
import fs from 'node:fs';
import path from 'node:path';
import { truncate } from './env.mjs';

function loadBatchCheckpoint(checkpointPath) {
  if (!checkpointPath || !fs.existsSync(checkpointPath)) {
    return { done: new Set(), failed: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
    if (Array.isArray(parsed)) {
      return { done: new Set(parsed.map(String)), failed: {} };
    }
    return {
      done: new Set(Array.isArray(parsed?.done) ? parsed.done.map(String) : []),
      failed:
        parsed?.failed && typeof parsed.failed === 'object' && !Array.isArray(parsed.failed)
          ? { ...parsed.failed }
          : {},
    };
  } catch {
    return { done: new Set(), failed: {} };
  }
}

function saveBatchCheckpoint(checkpointPath, doneSet, failedMap) {
  if (!checkpointPath) return;
  const dir = path.dirname(checkpointPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(checkpointPath)}.${process.pid}.${Date.now()}.tmp`
  );
  fs.writeFileSync(
    tmpPath,
    JSON.stringify({ done: [...doneSet], failed: failedMap }, null, 2),
    'utf8'
  );
  fs.renameSync(tmpPath, checkpointPath);
}

/**
 * Resilient batch runner for bulk UI/API updates.
 * Defaults to sequential pacing (concurrency=1, delayMs=500, jitterMs=400) to avoid
 * triggering Google/Chrome/Cloudflare/Shopify rate-limits or user_verification challenges.
 */
export async function runBatch({
  items = [],
  getId = (item, idx) => String(item?.id ?? item?.handle ?? item?.url ?? idx),
  checkpointPath = '',
  pilot = false,
  retries = 1,
  concurrency = 1,
  delayMs = 500,
  jitterMs = 400,
  backoffMs = 3000,
  assertHealthy = null,
  quiet = false,
  setExitCode = true,
  onItem,
} = {}) {
  if (typeof onItem !== 'function') {
    throw new Error('runBatch requires an onItem(item, ctx) callback');
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const list = Array.isArray(items) ? items : [];
  const { done, failed } = loadBatchCheckpoint(checkpointPath);

  const pending = [];
  let skipped = 0;
  for (let i = 0; i < list.length; i += 1) {
    const id = String(getId(list[i], i));
    if (done.has(id)) {
      skipped += 1;
    } else {
      pending.push({ item: list[i], id, index: i });
    }
  }

  const queue = pilot ? pending.slice(0, 1) : pending;
  const maxAttempts = Math.max(1, Number(retries) + 1 || 1);
  const workerCount = Math.max(1, Math.min(queue.length || 1, Number(concurrency) || 1));

  let cursor = 0;
  let attempted = 0;
  let succeeded = 0;
  let abortedGate = null;
  const runFailed = {};

  const runWorker = async () => {
    while (!abortedGate) {
      const myPos = cursor;
      cursor += 1;
      if (myPos >= queue.length) break;

      const { item, id, index } = queue[myPos];
      if (myPos > 0) {
        const pace =
          Math.max(0, Number(delayMs) || 0) +
          (jitterMs > 0 ? Math.floor(Math.random() * Number(jitterMs)) : 0);
        if (pace > 0) await sleep(pace);
        if (abortedGate) break;
      }

      attempted += 1;
      let itemOk = false;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          if (typeof assertHealthy === 'function') {
            await assertHealthy();
          }
          await onItem(item, { id, index, attempt });
          done.add(id);
          delete failed[id];
          saveBatchCheckpoint(checkpointPath, done, failed);
          succeeded += 1;
          itemOk = true;
          break;
        } catch (err) {
          if (err?.code === 'NEEDS_MANUAL_ACTION' || err?.exitCode === 2) {
            abortedGate = err.payload || err.gate || { reason: 'CAPTCHA_OR_CHALLENGE', detail: err.message };
            saveBatchCheckpoint(checkpointPath, done, failed);
            break;
          }
          const msg = truncate(err?.message || String(err), 160);
          if (attempt < maxAttempts) {
            const isRateLimited =
              err?.status === 429 || /429|rate.?limit|too many requests/i.test(msg);
            const waitMs = isRateLimited
              ? Math.max((Number(backoffMs) || 3000) * attempt, Number(err?.retryAfterMs) || 0)
              : Math.min(1000 * attempt, Number(backoffMs) || 3000);
            if (waitMs > 0) await sleep(waitMs);
          } else {
            failed[id] = msg;
            runFailed[id] = msg;
            saveBatchCheckpoint(checkpointPath, done, failed);
          }
        }
      }
      if (!itemOk && abortedGate) break;
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  const failedEntries = Object.keys(runFailed).length;
  const status = abortedGate ? 'NEEDS_MANUAL_ACTION' : failedEntries > 0 ? 'FAIL' : 'PASS';
  const summary = {
    status,
    total: list.length,
    skipped,
    attempted,
    succeeded,
    failedCount: failedEntries,
    ...(failedEntries > 0 ? { failed: runFailed } : {}),
    ...(abortedGate ? { gate: abortedGate } : {}),
    ...(checkpointPath ? { checkpoint: checkpointPath } : {}),
  };

  if (setExitCode) {
    if (status === 'NEEDS_MANUAL_ACTION') {
      process.exitCode = 2;
    } else if (status === 'FAIL') {
      process.exitCode = 1;
    } else if (process.exitCode == null) {
      process.exitCode = 0;
    }
  }
  if (!quiet) {
    console.log(JSON.stringify(summary));
  }
  return summary;
}
