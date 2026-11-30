// The queue of turns that wait to be sent, and the sender. A hook writes a turn here and never calls the network.
import { spawn } from 'node:child_process';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dataDir, pluginHeaders, readToken } from '../auth/credentials.mjs';
import { releaseLock, takeLock } from '../shared/lock.mjs';

const SEND_TIMEOUT_MS = 10_000;
const RETRY_WAITS_MS = [2_000, 10_000, 30_000];
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_QUEUE_BYTES = 20_000_000;
const LOCK_MAX_AGE_MS = 5 * 60 * 1000;
// A sender that is about to end can miss a turn that was queued a moment ago. So a new sender waits a short time for the lock.
const LOCK_WAIT_MS = 3_000;
const LOCK_POLL_MS = 100;

function outboxDir() {
  const dir = join(dataDir(), 'outbox');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// Oldest first: each name starts with the time in milliseconds, which has 13 digits until the year 2286.
function queued(dir) {
  const entries = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    try {
      const file = join(dir, name);
      const queuedAt = Number(name.slice(0, name.indexOf('-')));
      entries.push({ file, queuedAt, size: statSync(file).size });
    } catch {
      // Another sender deleted the file.
    }
  }
  return entries;
}

// The queue is bounded: a turn waits at most 7 days, and the queue holds at most 20 MB. The oldest turns go first.
function trim(dir) {
  const entries = queued(dir);
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  for (const entry of entries) {
    const tooOld = !(Date.now() - entry.queuedAt <= MAX_AGE_MS);
    if (!tooOld && total <= MAX_QUEUE_BYTES) continue;
    rmSync(entry.file, { force: true });
    total -= entry.size;
  }
}

// The file holds the server origin, so a turn goes only to the server it came from.
// The number of turns that wait to be sent, for every server.
export function queuedCount() {
  return queued(outboxDir()).length;
}

export function enqueue(origin, turn) {
  const dir = outboxDir();
  const name = `${Date.now()}-${turn.clientTurnId}.json`;
  const temporary = join(dir, `.${name}.tmp`);
  writeFileSync(temporary, JSON.stringify({ origin, turn }), { mode: 0o600 });
  // A rename is atomic, so a sender never reads half a file.
  renameSync(temporary, join(dir, name));
  trim(dir);
}

// Starts the sender as a separate process, so the hook ends at once.
export function startSender() {
  try {
    if (queued(outboxDir()).length === 0) return;
    const script = fileURLToPath(new URL('./send-queue.mjs', import.meta.url));
    const child = spawn(process.execPath, [script], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // The next hook starts a sender again.
  }
}

// 0 means that the server did not answer.
async function post(origin, token, turn) {
  try {
    const response = await fetch(`${origin}/mcp/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...pluginHeaders(token) },
      body: JSON.stringify(turn),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    await response.arrayBuffer().catch(() => {});
    return response.status;
  } catch {
    return 0;
  }
}

const isObject = (value) => value !== null && typeof value === 'object';

// Sends each turn in the queue one time. Returns true when a turn must be tried again.
async function sendOnce(dir) {
  // A server that has no token, refused the token or did not answer gets no more turns in this round.
  const skipped = new Set();
  let tryAgain = false;
  for (const { file } of queued(dir)) {
    let origin;
    let turn;
    try {
      ({ origin, turn } = JSON.parse(readFileSync(file, 'utf8')));
      if (typeof origin !== 'string' || !isObject(turn)) throw new Error();
    } catch {
      rmSync(file, { force: true });
      continue;
    }
    if (skipped.has(origin)) continue;
    const token = readToken(origin);
    if (!token) {
      skipped.add(origin);
      continue;
    }
    const status = await post(origin, token, turn);
    if (status >= 200 && status < 300) {
      rmSync(file, { force: true });
    } else if (status === 401) {
      // The turn waits until the person signs in again.
      skipped.add(origin);
    } else if (status === 0 || status === 408 || status === 429 || status >= 500) {
      skipped.add(origin);
      tryAgain = true;
    } else {
      // The server will never take this turn.
      rmSync(file, { force: true });
    }
  }
  return tryAgain;
}

// One sender runs at a time. If two run anyway, the turn's id stops a second row on the server.
export async function sendQueue() {
  const dir = outboxDir();
  const lock = join(dir, '.sending');
  for (let waited = 0; !takeLock(lock, LOCK_MAX_AGE_MS); waited += LOCK_POLL_MS) {
    if (waited >= LOCK_WAIT_MS) return;
    await sleep(LOCK_POLL_MS);
  }
  try {
    // The first round starts at once. Each later round starts after a longer wait.
    for (const wait of [0, ...RETRY_WAITS_MS]) {
      await sleep(wait);
      trim(dir);
      const tryAgain = await sendOnce(dir);
      if (!tryAgain) break;
    }
  } finally {
    releaseLock(lock);
  }
}
