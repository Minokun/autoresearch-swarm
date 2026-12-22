import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { realpathSafe, toPosix } from './locks.mjs';
import { ATTEST_ENV_SCRUB_RE, buildSanitizedSubprocessEnv } from './attest.mjs';

export const MAX_ITEM_SCORES = 10000;

export function globToRegExp(glob) {
  const norm = toPosix(glob);
  if (!norm) return /^$/;
  let re = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.+/)?';
          i += 3;
          continue;
        }
        re += '.*';
        i += 2;
        continue;
      }
      re += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      re += '[^/]';
      i += 1;
      continue;
    }
    if ('\\.^$+{}()|[]'.includes(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
    i += 1;
  }
  re += '$';
  return new RegExp(re);
}

export function matchesHoldout(relPath, patterns) {
  const norm = toPosix(relPath);
  const lower = norm.toLowerCase();
  for (const raw of patterns || []) {
    const p = toPosix(raw);
    if (!p) continue;
    if (p.includes('*') || p.includes('?')) {
      if (globToRegExp(p).test(norm)) return true;
    } else if (norm === p || lower.includes(p.toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function gitStatusPorcelain(repoRoot) {
  const res = spawnSync('git', ['status', '--porcelain=v1', '-z', '-uall'], {
    cwd: repoRoot,
    encoding: 'buffer',
    maxBuffer: 20 * 1024 * 1024,
    env: buildSanitizedSubprocessEnv(process.env),
  });
  if (res.status !== 0) {
    const err = res.stderr ? res.stderr.toString('utf8') : 'git status failed';
    throw new Error(err.trim());
  }
  const buf = res.stdout || Buffer.alloc(0);
  const tokens = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      tokens.push(buf.subarray(start, i).toString('utf8'));
      start = i + 1;
    }
  }
  const trackedChanged = [];
  const untracked = [];
  const allSet = new Set();

  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const p1 = toPosix(rec.slice(3));
    if (xy === '??') {
      untracked.push(p1);
      allSet.add(p1);
    } else {
      trackedChanged.push(p1);
      allSet.add(p1);
      if ((xy[0] === 'R' || xy[0] === 'C') && i + 1 < tokens.length) {
        const p2 = toPosix(tokens[++i]);
        if (p2) {
          trackedChanged.push(p2);
          allSet.add(p2);
        }
      }
    }
  }
  return {
    trackedChanged: Array.from(new Set(trackedChanged)),
    untracked: Array.from(new Set(untracked)),
    all: Array.from(allSet),
  };
}

export function tryExtractBalancedJson(text) {
  const candidates = [];
  for (let end = text.length - 1; end >= 0; end--) {
    if (text[end] !== '}') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let start = 0; start < end; start++) {
      if (text[start] !== '{') continue;
      depth = 0;
      inString = false;
      escaped = false;
      let matchedAt = -1;
      for (let k = start; k <= end; k++) {
        const ch = text[k];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            matchedAt = k;
            break;
          }
        }
      }
      if (matchedAt === end) {
        const slice = text.slice(start, end + 1);
        try {
          const obj = JSON.parse(slice);
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            candidates.push(obj);
          }
        } catch {
          // ignore non-JSON braces
        }
        break;
      }
    }
    if (candidates.length > 0) break;
  }
  return candidates.length > 0 ? candidates[0] : null;
}

export function parseLastJsonLine(text) {
  const raw = String(text || '');
  if (!raw) return null;
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || !line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        return obj;
      }
    } catch {
      // keep scanning backwards
    }
  }
  return null;
}

export function normalizeOptionalPassFlag(raw) {
  if (typeof raw === 'boolean') return raw;
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'pass' || s === 'passed' || s === 'true') return true;
  if (s === 'fail' || s === 'failed' || s === 'false') return false;
  return null;
}

export function extractItemScoresFromDiagnostics(diag) {
  if (!diag || typeof diag !== 'object') {
    return { present: false, source: null, items: [], hasDuplicateId: false, duplicateIds: [], exceededCap: false };
  }
  if (Array.isArray(diag.item_scores)) {
    if (diag.item_scores.length > MAX_ITEM_SCORES) {
      return { present: true, source: 'item_scores', items: [], hasDuplicateId: false, duplicateIds: [], exceededCap: true };
    }
    const items = [];
    const seenIds = new Set();
    const duplicateIds = [];
    for (const raw of diag.item_scores) {
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.id ?? '').trim();
      if (!id) continue;
      if (seenIds.has(id)) duplicateIds.push(id);
      seenIds.add(id);
      const rawScore = raw.score;
      const score = typeof rawScore === 'number' && Number.isFinite(rawScore)
        ? rawScore
        : (typeof rawScore === 'string' && rawScore.trim() !== '' && Number.isFinite(Number(rawScore))
          ? Number(rawScore)
          : null);
      const clusterId = raw.cluster_id !== undefined && raw.cluster_id !== null
        ? String(raw.cluster_id).trim()
        : '';
      items.push({
        id,
        cluster_id: clusterId,
        score,
        passed: normalizeOptionalPassFlag(raw.passed),
        high_cost_error: Boolean(raw.high_cost_error),
      });
    }
    return { present: true, source: 'item_scores', items, hasDuplicateId: duplicateIds.length > 0, duplicateIds, exceededCap: false };
  }
  if (diag.case_outcomes && typeof diag.case_outcomes === 'object' && !Array.isArray(diag.case_outcomes)) {
    const entries = Object.entries(diag.case_outcomes);
    if (entries.length > MAX_ITEM_SCORES) {
      return { present: true, source: 'case_outcomes', items: [], hasDuplicateId: false, duplicateIds: [], exceededCap: true };
    }
    const items = [];
    for (const [rawId, rawVal] of entries) {
      const id = String(rawId).trim();
      if (!id) continue;
      const passed = normalizeOptionalPassFlag(rawVal);
      if (passed === null) continue;
      items.push({
        id,
        cluster_id: '',
        score: passed ? 1 : 0,
        passed,
        high_cost_error: false,
      });
    }
    return { present: true, source: 'case_outcomes', items, hasDuplicateId: false, duplicateIds: [], exceededCap: false };
  }
  return { present: false, source: null, items: [], hasDuplicateId: false, duplicateIds: [], exceededCap: false };
}

export function splitShellSegments(cmd) {
  const segments = [];
  let cur = '';
  let q = '';
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q === "'") {
      cur += ch;
      if (ch === "'") q = '';
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      cur += ch + cmd[i + 1];
      i++;
      continue;
    }
    if (q === '"') {
      cur += ch;
      if (ch === '"') q = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '(' || ch === ')') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

export function tokenizeShellWords(str) {
  const tokens = [];
  let cur = '';
  let hasToken = false;
  let quoted = false;
  let q = '';
  const flush = () => {
    if (hasToken) tokens.push({ text: cur, quoted });
    cur = '';
    hasToken = false;
    quoted = false;
  };
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (q === "'") {
      if (ch === "'") q = '';
      else cur += ch;
      hasToken = true;
      quoted = true;
      continue;
    }
    if (q === '"') {
      if (ch === '\\' && i + 1 < str.length) {
        const nxt = str[i + 1];
        if (nxt === '"' || nxt === '\\' || nxt === '$' || nxt === '`') {
          cur += nxt;
          i++;
        } else {
          cur += ch + nxt;
          i++;
        }
        hasToken = true;
        quoted = true;
        continue;
      }
      if (ch === '"') {
        q = '';
      } else {
        cur += ch;
      }
      hasToken = true;
      quoted = true;
      continue;
    }
    if (ch === '\\' && i + 1 < str.length) {
      cur += str[i + 1];
      i++;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      hasToken = true;
      quoted = true;
      continue;
    }
    if (/[\s;|&()<>]/.test(ch)) {
      flush();
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  flush();
  return tokens;
}

export function extractCommandSubstitutions(cmd) {
  const subs = [];
  let q = '';
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q === "'") {
      if (ch === "'") q = '';
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      i++;
      continue;
    }
    if (ch === '"') {
      q = q === '"' ? '' : '"';
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== '`') {
        if (cmd[j] === '\\' && j + 1 < cmd.length) j++;
        j++;
      }
      subs.push(cmd.slice(i + 1, j));
      i = j;
      continue;
    }
    if (ch === '$' && cmd[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      let innerQ = '';
      while (j < cmd.length && depth > 0) {
        const c = cmd[j];
        if (innerQ === "'") {
          if (c === "'") innerQ = '';
        } else if (c === '\\' && j + 1 < cmd.length) {
          j++;
        } else if (innerQ === '"') {
          if (c === '"') innerQ = '';
        } else if (c === "'" || c === '"') {
          innerQ = c;
        } else if (c === '(') {
          depth++;
        } else if (c === ')') {
          depth--;
          if (depth === 0) break;
        }
        j++;
      }
      subs.push(cmd.slice(i + 2, j));
      i = j;
    }
  }
  return subs;
}

export function screenCommandJs(cmd, depth = 0) {
  if (!cmd || typeof cmd !== 'string') return { ok: true };
  if (depth > 5) return { ok: false, reason: 'nested-shell-depth-exceeded' };
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(cmd) || /\\\r?\n/.test(cmd)) {
    return { ok: false, reason: 'control-character-or-line-continuation' };
  }

  const bare = cmd
    .replace(/["'\\]/g, '')
    .replace(/\$\{IFS\}/g, ' ')
    .replace(/\$IFS/g, ' ');

  if (/:\(\)\s*\{[^}]*:\s*\|\s*:|:\(\)\{/.test(cmd) || /:\(\)\{/.test(bare)) {
    return { ok: false, reason: 'fork-bomb' };
  }

  if (/\bsk-(?:proj-|ant-|[A-Za-z0-9_-]{16,})/.test(cmd)) {
    return { ok: false, reason: 'credential-pattern-sk' };
  }
  if (/\bgh[pousr]_[A-Za-z0-9_]{20,}/.test(cmd)) {
    return { ok: false, reason: 'credential-pattern-ghp' };
  }
  if (/\bAKIA[0-9A-Z]{16}\b/.test(cmd)) {
    return { ok: false, reason: 'credential-pattern-akia' };
  }
  if (/BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY/.test(cmd)) {
    return { ok: false, reason: 'credential-pattern-private-key' };
  }
  if (/(\/etc\/(?:passwd|shadow)|\.ssh\/id_(?:rsa|ed25519|ecdsa)|\.aws\/credentials)/.test(bare)) {
    return { ok: false, reason: 'sensitive-credential-file-access' };
  }

  if (/(?:^|[\s;|&(){`$<>])(?:[^\s;|&(){`$<>]*\/)?rm(?:\s|[;|&()<>]|$)/.test(bare)) {
    const hasRec = /(?:^|\s)-[a-zA-Z]*[rR]|(?:^|\s)--recursive\b/.test(bare);
    const hasForce = /(?:^|\s)-[a-zA-Z]*[fF]|(?:^|\s)--force\b/.test(bare);
    if (hasRec && hasForce) {
      const dangerousRmTarget = /(?:^|\s)(?:\/+(?:\*|\s|[;|&]|$)|~(?:\/|\s|[;|&]|$)|\$(?:\{HOME\}|HOME)(?:\/|\s|[;|&]|$)|\/(?:bin|boot|dev|etc|home|lib|lib64|opt|proc|root|sbin|sys|usr|var|System|Users|Applications)(?:\/|\s|[;|&]|$)|\.\.?(?:\/|\s|[;|&]|$))/;
      if (dangerousRmTarget.test(bare)) {
        return { ok: false, reason: 'destructive-rm' };
      }
    }
  }

  if (/(?:^|[\s;|&(){`$<>])(?:[^\s;|&(){`$<>]*\/)?(?:mkfs(?:\.[a-z0-9]+)?|mke2fs)(?:\s|[;|&()<>]|$)/.test(bare)) {
    return { ok: false, reason: 'destructive-mkfs' };
  }
  if (/(?:^|[\s;|&(){`$<>])(?:[^\s;|&(){`$<>]*\/)?dd(?:\s|[;|&()<>]|$)/.test(bare) && /\bof=\/dev\/(?!null\b|stdout\b|stderr\b|stdin\b|fd\/)/.test(bare)) {
    return { ok: false, reason: 'destructive-dd-dev' };
  }
  if (/(?:of=|>\s*)\/dev\/(?:sd|hd|vd|nvme|disk|mapper|loop|xvd|mmcblk|md|dm-)/.test(bare)) {
    return { ok: false, reason: 'raw-device-write' };
  }
  if (/(?:^|[\s;|&(){`$<>])(?:[^\s;|&(){`$<>]*\/)?find(?:\s|[;|&()<>]|$)/.test(bare) && /\s-delete(?:\s|[;|&()<>]|$)/.test(bare)) {
    return { ok: false, reason: 'destructive-find-delete' };
  }
  if (/(?:^|[\s;|&(){`$<>])(?:[^\s;|&(){`$<>]*\/)?shred(?:\s|[;|&()<>]|$)/.test(bare)) {
    return { ok: false, reason: 'destructive-shred' };
  }
  if (/(?:^|[\s;|&(){`$<>])(?:[^\s;|&(){`$<>]*\/)?chmod(?:\s|[;|&()<>]|$)/.test(bare)
      && /(?:\s|^)(?:-R|--recursive)(?:\s|$)/.test(bare)
      && (/(?:\s|^)(?:777|a\+rwx)\s+\/(?:\s|$|[;|&])/.test(bare) || /(?:\s|^)(?:000|00|0)\s/.test(bare))) {
    return { ok: false, reason: 'destructive-chmod' };
  }

  if (/(?:curl|wget)[^|]*\|\s*(?:(?:sudo|doas|env|exec|command|nohup|time)(?:\s+[^\s|]+)*\s+)?(?:[^\s/]*\/)*(?:sh|bash|zsh|dash|fish|ksh|python[0-9.]*|perl|ruby|node|php)(?:\s|[;|&()<>]|$)/.test(bare)) {
    return { ok: false, reason: 'remote-pipe-to-shell' };
  }
  if (/(?:curl|wget)[^|]*\|.*xargs.*\s(?:[^\s/]*\/)*(?:sh|bash|zsh|dash|ksh|python[0-9.]*|perl|ruby|node|php)(?:\s|[;|&()<>]|$)/.test(bare)) {
    return { ok: false, reason: 'remote-xargs-to-shell' };
  }
  if (/(?:sh|bash|zsh|dash|fish|ksh|python[0-9.]*|perl|ruby|node|php|source|\.)\s+(?:<\s*)?<\(\s*(?:curl|wget)/.test(bare)) {
    return { ok: false, reason: 'remote-process-substitution' };
  }
  if (/\|\s*(?:[^\s/]*\/)*(?:nc|ncat|netcat)(?:\s|[;|&()<>]|$)/.test(bare)) {
    return { ok: false, reason: 'netcat-pipe' };
  }

  const segments = splitShellSegments(cmd);
  for (const seg of segments) {
    const toks = tokenizeShellWords(seg);
    let idx = 0;
    while (idx < toks.length) {
      const t = toks[idx].text;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { idx++; continue; }
      const base = path.posix.basename(t);
      if (['sudo', 'doas', 'env', 'exec', 'command', 'builtin', 'nohup', 'time', 'nice'].includes(base)) {
        idx++;
        while (idx < toks.length && toks[idx].text.startsWith('-')) idx++;
        continue;
      }
      break;
    }
    if (idx < toks.length) {
      const cmdWord = toks[idx].text;
      const cmdBase = path.posix.basename(cmdWord);
      if (cmdBase === 'eval') {
        return { ok: false, reason: 'dangerous-eval' };
      }
      if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(cmdBase)) {
        for (let j = idx + 1; j < toks.length - 1; j++) {
          if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(toks[j].text)) {
            const innerRes = screenCommandJs(toks[j + 1].text, depth + 1);
            if (!innerRes.ok) return innerRes;
            break;
          }
        }
      }
    }
  }

  const subCmds = extractCommandSubstitutions(cmd);
  for (const sub of subCmds) {
    const subRes = screenCommandJs(sub, depth + 1);
    if (!subRes.ok) return subRes;
  }

  return { ok: true };
}

export function extractCommandFileRefs(cmd, repoRoot) {
  const repoFiles = new Set();
  const externalFiles = new Set();
  if (!cmd || typeof cmd !== 'string') {
    return { repoFiles: [], externalFiles: [] };
  }
  const repoRootReal = realpathSafe(repoRoot);

  function tryRegisterCandidate(rawCandidate) {
    if (!rawCandidate || typeof rawCandidate !== 'string') return false;
    if (rawCandidate.startsWith('-') || rawCandidate.includes('://')) return false;
    const candidate = path.isAbsolute(rawCandidate) ? rawCandidate : path.resolve(repoRoot, rawCandidate);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const relDirect = toPosix(path.relative(repoRoot, candidate));
        if (relDirect && !relDirect.startsWith('..') && !path.isAbsolute(relDirect)) {
          repoFiles.add(relDirect);
          return true;
        }
        const candReal = realpathSafe(candidate);
        const relReal = toPosix(path.relative(repoRootReal, candReal));
        if (relReal && !relReal.startsWith('..') && !path.isAbsolute(relReal)) {
          repoFiles.add(relReal);
          return true;
        }
        externalFiles.add(toPosix(candReal));
        return true;
      }
    } catch {
      // ignore stat/access errors
    }
    return false;
  }

  function walk(text, depth) {
    if (!text || depth > 5) return;
    const tokens = tokenizeShellWords(text);
    for (const { text: tok, quoted } of tokens) {
      if (!tok) continue;
      const matchedIntact = tryRegisterCandidate(tok);
      const eqIdx = tok.indexOf('=');
      if (eqIdx > 0) {
        let rhs = tok.slice(eqIdx + 1);
        if ((rhs.startsWith('"') && rhs.endsWith('"')) || (rhs.startsWith("'") && rhs.endsWith("'"))) {
          rhs = rhs.slice(1, -1);
        }
        tryRegisterCandidate(rhs);
      }
      if (!matchedIntact && (quoted || /[\s;|&()<>]/.test(tok)) && /[\s;|&()=<>]/.test(tok)) {
        walk(tok, depth + 1);
      }
    }
  }

  walk(cmd, 0);
  return {
    repoFiles: Array.from(repoFiles),
    externalFiles: Array.from(externalFiles),
  };
}

export function sanitizeTsvCell(v) {
  return String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

export function appendTsvRow(tsvPath, cols) {
  const line = cols.map(sanitizeTsvCell).join('\t') + '\n';
  fs.appendFileSync(tsvPath, line, 'utf8');
}

export function runShellCmd(cmd, cwd, timeoutSec, extraEnv = null) {
  const timeoutMs = Math.max(1, Number(timeoutSec || 300)) * 1000;
  const env = { ...buildSanitizedSubprocessEnv(process.env), PYTHONDONTWRITEBYTECODE: '1' };
  if (extraEnv && typeof extraEnv === 'object' && !Array.isArray(extraEnv)) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (!k || ATTEST_ENV_SCRUB_RE.test(k) || v === undefined || v === null) continue;
      env[k] = String(v);
    }
  }
  const t0 = Date.now();
  const res = spawnSync('bash', ['-lc', cmd], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
    env,
  });
  const elapsedMs = Date.now() - t0;
  const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
  return {
    status: res.status,
    signal: res.signal,
    timedOut,
    error: res.error ? res.error.message : null,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    elapsedMs,
  };
}
