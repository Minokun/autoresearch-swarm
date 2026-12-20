import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_MANIFEST_LOCK_LEASE_SEC = 60;
export const DEFAULT_REPAIR_LOCK_LEASE_SEC = 60;
export const MIN_CROSS_HOST_STALE_LOCK_SEC = 300;

export function realpathSafe(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent && parent !== abs) {
      return path.join(realpathSafe(parent), path.basename(abs));
    }
    return abs;
  }
}

export function toPosix(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

export function canonicalJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map((v) => canonicalJson(v)).join(',') + ']';
  const keys = Object.keys(val).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(val[k])).join(',') + '}';
}

export function sha256FileChunked(absPath, chunkBytes = 65536) {
  let fd = null;
  try {
    if (!fs.existsSync(absPath)) return null;
    const st = fs.statSync(absPath);
    if (!st.isFile()) return null;
    const hash = crypto.createHash('sha256');
    const size = Math.max(4096, Number(chunkBytes) || 65536);
    const buf = Buffer.allocUnsafe(size);
    fd = fs.openSync(absPath, 'r');
    let pos = 0;
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, size, pos);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === size ? buf : buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function sha256File(absPath) {
  return sha256FileChunked(absPath);
}

export function sha256NullableFile(absPath) {
  if (!absPath || !fs.existsSync(absPath)) return null;
  return sha256File(absPath);
}

export function sha256Buffer(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function manifestLockPathForRun(runDirAbs) {
  return path.join(runDirAbs, '.manifest.lock');
}

export function repairLockPathForRun(runDirAbs) {
  return path.join(runDirAbs, '.repair.lock');
}

// Global lock order (never acquire out of order):
//   .repair.lock -> .manifest.lock -> outcome-contract.json.lock -> eval-audit.json.lock -> stage-ledger.json.lock
export function contractLockPathForRun(runDirAbs) {
  return path.join(runDirAbs, 'outcome-contract.json.lock');
}

export function evalAuditLockPathForRun(runDirAbs) {
  return path.join(runDirAbs, 'eval-audit.json.lock');
}

export function stageLedgerLockPathForRun(runDirAbs) {
  return path.join(runDirAbs, 'stage-ledger.json.lock');
}

export function isPidAliveSameHost(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'ESRCH') return false;
    return true;
  }
}

export function sleepSyncMs(ms) {
  const waitMs = Math.max(1, Number(ms) || 1);
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  } catch {
    const until = Date.now() + waitMs;
    while (Date.now() < until) { /* fallback busy wait */ }
  }
}

export function writeFileAtomic(fp, data) {
  const dir = path.dirname(fp);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${fp}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'w');
    let written = 0;
    while (written < buf.length) {
      written += fs.writeSync(fd, buf, written, buf.length - written);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, fp);
    try {
      const dfd = fs.openSync(dir, 'r');
      try {
        fs.fsyncSync(dfd);
      } finally {
        fs.closeSync(dfd);
      }
    } catch {
      // best-effort directory fsync
    }
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.fsyncSync(fd);
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmpPath, filePath);
}

export function readJsonFileOrNull(fp) {
  if (!fp || !fs.existsSync(fp)) return null;
  try {
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch {
    return null;
  }
}

export function readLockSnapshotForReclaim(lockPath, hostname, defaultLeaseSec = DEFAULT_MANIFEST_LOCK_LEASE_SEC) {
  let st;
  try {
    st = fs.statSync(lockPath);
  } catch {
    return null;
  }
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const holder = JSON.parse(raw);
    const holderHost = String(holder?.host || '');
    const holderPid = Number(holder?.pid);
    const holderLease = Math.max(1, Number(holder?.lease_sec ?? defaultLeaseSec));
    const acquiredMs = Date.parse(String(holder?.acquired_at || ''));
    const ageSec = Number.isFinite(acquiredMs) ? (Date.now() - acquiredMs) / 1000 : Infinity;
    let canReclaim = false;
    if (holderHost === hostname) {
      if (!isPidAliveSameHost(holderPid)) canReclaim = true;
    } else if (ageSec >= Math.max(MIN_CROSS_HOST_STALE_LOCK_SEC, holderLease)) {
      canReclaim = true;
    }
    return { canReclaim, token: holder?.token ? String(holder.token) : null, ino: st.ino, mtimeMs: st.mtimeMs };
  } catch {
    const canReclaim = (Date.now() - st.mtimeMs) / 1000 >= MIN_CROSS_HOST_STALE_LOCK_SEC;
    return { canReclaim, token: null, ino: st.ino, mtimeMs: st.mtimeMs };
  }
}

export function reclaimStaleFileLockAtomic(lockPath, snapshot, hostname, defaultLeaseSec = DEFAULT_MANIFEST_LOCK_LEASE_SEC) {
  const reclaimPath = `${lockPath}.reclaim.lock`;
  let acquired = false;
  try {
    const fd = fs.openSync(reclaimPath, 'wx');
    fs.closeSync(fd);
    acquired = true;
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      try {
        const rst = fs.statSync(reclaimPath);
        if (Date.now() - rst.mtimeMs > 5000) {
          fs.rmSync(reclaimPath, { force: true });
        }
      } catch { /* ignore */ }
    }
    return false;
  }
  try {
    const current = readLockSnapshotForReclaim(lockPath, hostname, defaultLeaseSec);
    if (!current || !current.canReclaim) return false;
    const sameHolder = snapshot.token && current.token
      ? snapshot.token === current.token
      : (snapshot.ino === current.ino && snapshot.mtimeMs === current.mtimeMs);
    if (!sameHolder) return false;
    fs.rmSync(lockPath, { force: true });
    return true;
  } finally {
    if (acquired) {
      try { fs.rmSync(reclaimPath, { force: true }); } catch { /* ignore */ }
    }
  }
}

export function acquireNamedLock(lockPath, leaseSec = DEFAULT_REPAIR_LOCK_LEASE_SEC, waitTimeoutMs = 15000, opts = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomUUID();
  const hostname = os.hostname();
  const deadline = Date.now() + Math.max(1000, waitTimeoutMs);
  const label = opts.label || 'named';
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        const payload = JSON.stringify({
          pid: process.pid,
          host: hostname,
          token,
          acquired_at: new Date().toISOString(),
          lease_sec: Math.max(5, leaseSec),
        }) + '\n';
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      const snap = readLockSnapshotForReclaim(lockPath, hostname, leaseSec);
      if (!snap) continue;
      if (snap.canReclaim) {
        reclaimStaleFileLockAtomic(lockPath, snap, hostname, leaseSec);
        continue;
      }
      if (Date.now() >= deadline) {
        const msg = `Timed out waiting for ${label} lock: ${lockPath}`;
        if (typeof opts.onTimeout === 'function') opts.onTimeout(msg);
        throw new Error(msg);
      }
      sleepSyncMs(25);
    }
  }

  let released = false;
  return function release() {
    if (released) return;
    released = true;
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (current?.token === token) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {
      // lock already removed or unreadable
    }
  };
}

export function withFileLock(lockPath, fn, opts = {}) {
  const leaseSec = Math.max(5, Number(opts.leaseSec ?? DEFAULT_MANIFEST_LOCK_LEASE_SEC));
  const waitTimeoutMs = Math.max(1000, Number(opts.waitTimeoutMs ?? 15000));
  const release = acquireNamedLock(lockPath, leaseSec, waitTimeoutMs, {
    label: opts.label || 'file',
    onTimeout: opts.onTimeout,
  });
  try {
    return fn();
  } finally {
    release();
  }
}

export function withManifestLock(runDirAbs, fn, opts = {}) {
  return withFileLock(manifestLockPathForRun(runDirAbs), fn, { ...opts, label: 'manifest' });
}
