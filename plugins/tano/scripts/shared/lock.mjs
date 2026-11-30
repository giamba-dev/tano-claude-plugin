// A lock file that holds the process id of its owner. It lets one process do a job at a time.
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';

// A lock is stale when its process is gone or when it is older than maxAgeMs.
function isStale(file, maxAgeMs) {
  try {
    if (Date.now() - statSync(file).mtimeMs > maxAgeMs) return true;
    process.kill(Number(readFileSync(file, 'utf8')), 0);
    return false;
  } catch (error) {
    // EPERM means that the process is there but belongs to another person.
    return error?.code !== 'EPERM';
  }
}

export function takeLock(file, maxAgeMs) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch {
      if (!isStale(file, maxAgeMs)) return false;
      rmSync(file, { force: true });
    }
  }
  return false;
}

// A lock that another process took over is left alone.
export function releaseLock(file) {
  try {
    if (readFileSync(file, 'utf8') === String(process.pid))
      rmSync(file, { force: true });
  } catch {
    // The lock is gone already.
  }
}
