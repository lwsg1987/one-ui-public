import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const inProcessQueues = new Map();
const FLOCK_BIN =
  process.platform === 'linux' && fssync.existsSync('/usr/bin/flock')
    ? '/usr/bin/flock'
    : fssync.existsSync('/bin/flock')
      ? '/bin/flock'
      : '';

export function readProcessStartTicks(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return '';
  try {
    const stat = fssync.readFileSync(`/proc/${n}/stat`, 'utf8');
    const closeIdx = stat.lastIndexOf(')');
    if (closeIdx === -1) return '';
    const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
    // Field 22 in /proc/pid/stat is starttime -> index 19 after comm + state(0).
    return fields[19] ? String(fields[19]) : '';
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ESRCH') return '';
    return null; // Unknown / unreadable /proc
  }
}

export function isProcessAlive(pid, expectedStartTicks = '') {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    // EPERM means process exists
  }
  if (expectedStartTicks) {
    const cur = readProcessStartTicks(n);
    if (cur === null) return true; // Unable to verify /proc; conservatively treat as alive
    if (!cur || cur !== String(expectedStartTicks)) return false;
  }
  return true;
}

const SELF_START_TICKS = readProcessStartTicks(process.pid) || '';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireKernelFlock(lockPath, deadlineMs) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const remainingSec = Math.max(1, Math.ceil((deadlineMs - Date.now()) / 1000));
  if (Date.now() >= deadlineMs) {
    throw new Error(`获取文件锁超时：${path.basename(lockPath)}`);
  }

  return await new Promise((resolve, reject) => {
    const child = spawn(
      FLOCK_BIN,
      ['-F', '-x', '-w', String(remainingSec), lockPath, '/bin/sh', '-c', 'printf "LOCKED\\n"; read _'],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    let settled = false;
    let out = '';
    let errText = '';
    const waitMs = Math.max(200, deadlineMs - Date.now() + 200);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.stdin.destroy();
      try {
        child.kill('SIGKILL');
      } catch {}
      reject(new Error(`获取文件锁超时：${path.basename(lockPath)}`));
    }, waitMs);
    timer.unref();

    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    const release = async () => {
      if (child.exitCode !== null || child.killed) return;
      await new Promise((done) => {
        const killT = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {}
          done();
        }, 1500);
        killT.unref();
        child.once('close', () => {
          clearTimeout(killT);
          done();
        });
        try {
          child.stdin.end('\n');
        } catch {
          try {
            child.kill('SIGTERM');
          } catch {}
        }
      });
    };

    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (!settled && out.includes('LOCKED')) {
        settled = true;
        clearTimeout(timer);
        resolve(release);
      }
    });
    child.stderr.on('data', (chunk) => {
      if (errText.length < 1024) errText += chunk;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`获取文件锁失败（code=${code}）：${errText.trim() || path.basename(lockPath)}`));
    });
  });
}

async function readLockOwner(lockPath) {
  try {
    const raw = await fs.readFile(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return null;
}

async function acquireFallbackWxLock(lockPath, deadlineMs) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    startTicks: SELF_START_TICKS,
    token,
    acquiredAt: Date.now(),
  });
  let delay = 10;

  while (true) {
    try {
      const fh = await fs.open(lockPath, 'wx', 0o600);
      try {
        await fh.writeFile(payload, 'utf8');
      } finally {
        await fh.close();
      }
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          const cur = await readLockOwner(lockPath);
          if (cur && cur.token === token) {
            await fs.unlink(lockPath);
          }
        } catch {}
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const owner = await readLockOwner(lockPath);
      if (owner && Number.isInteger(owner.pid) && !isProcessAlive(owner.pid, owner.startTicks || '')) {
        const tomb = `${lockPath}.stale.${crypto.randomBytes(4).toString('hex')}`;
        try {
          await fs.rename(lockPath, tomb);
          await fs.unlink(tomb).catch(() => {});
          continue;
        } catch {}
      }
      if (Date.now() >= deadlineMs) {
        throw new Error(`获取文件锁超时：${path.basename(lockPath)}`);
      }
      await sleep(delay);
      delay = Math.min(100, delay * 2);
    }
  }
}

export async function withFileLock(lockPath, fn, options = {}) {
  const timeoutMs = Math.max(500, Number(options.timeoutMs ?? 15_000));
  const deadlineMs = Date.now() + timeoutMs;
  const key = path.resolve(lockPath);
  const prev = inProcessQueues.get(key) || Promise.resolve();
  let releaseQueue;
  const next = new Promise((resolve) => {
    releaseQueue = resolve;
  });
  const tail = prev.then(() => next);
  inProcessQueues.set(key, tail);

  // Enforce timeout across the in-process queue wait as well as file lock acquisition.
  let queueTimedOut = false;
  const remaining = Math.max(1, deadlineMs - Date.now());
  let queueTimer = null;
  try {
    await Promise.race([
      prev,
      new Promise((_, reject) => {
        queueTimer = setTimeout(() => {
          queueTimedOut = true;
          reject(new Error(`等待文件锁队列超时：${path.basename(key)}`));
        }, remaining);
        queueTimer.unref();
      }),
    ]);
  } catch (err) {
    if (queueTimer) clearTimeout(queueTimer);
    // Ensure our slot still releases once prev finishes so subsequent waiters are never blocked.
    void prev.finally(() => {
      releaseQueue();
      if (inProcessQueues.get(key) === tail) {
        inProcessQueues.delete(key);
      }
    });
    throw err;
  }
  if (queueTimer) clearTimeout(queueTimer);
  if (queueTimedOut) {
    releaseQueue();
    if (inProcessQueues.get(key) === tail) inProcessQueues.delete(key);
    throw new Error(`等待文件锁队列超时：${path.basename(key)}`);
  }

  let releaseFile = null;
  try {
    releaseFile = FLOCK_BIN
      ? await acquireKernelFlock(key, deadlineMs)
      : await acquireFallbackWxLock(key, deadlineMs);
    return await fn();
  } finally {
    if (releaseFile) {
      await releaseFile().catch(() => {});
    }
    releaseQueue();
    if (inProcessQueues.get(key) === tail) {
      inProcessQueues.delete(key);
    }
  }
}
