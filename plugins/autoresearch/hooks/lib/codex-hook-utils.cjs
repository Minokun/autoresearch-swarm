'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function isEnabled(hookName) {
  if (process.env.AR_DISABLE_HOOKS === '1') return false;
  const envKey = 'AR_DISABLE_' + hookName.replace(/-/g, '_').toUpperCase();
  return process.env[envKey] !== '1';
}

function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    if (!raw || !raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function getProjectDir(stdin) {
  if (stdin && typeof stdin.cwd === 'string' && stdin.cwd.trim()) {
    return stdin.cwd;
  }
  if (typeof process.env.CODEX_PROJECT_DIR === 'string' && process.env.CODEX_PROJECT_DIR.trim()) {
    return process.env.CODEX_PROJECT_DIR;
  }
  return process.cwd();
}

function realpathSafe(p) {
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

const TERMINAL_HANDOFF_STATUSES = new Set([
  'COMPLETE',
  'CONVERGED',
  'CONVERGED_NO_BLOCKING',
  'CONVERGED_MARGINAL',
  'SATURATED',
  'BOUNDED',
  'ERROR',
  'CLOSED',
  'STOPPED',
  'ABORTED',
  'CANCELLED',
  'DONE',
  'FINISHED',
  'FAILED',
]);

function isClosedRsiDir(subdir) {
  const manifestPath = path.join(subdir, 'rsi-manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest.status === 'closed' || Boolean(manifest.closed_at)) return true;
    } catch {
      // ignore malformed manifest
    }
    if (!fs.existsSync(path.join(subdir, '.ar-active'))) return true;
    return false;
  }

  // Non-RSI subcommands (reason, improve, discover, probe, etc.) finish by
  // writing handoff.json with a terminal status and have no .ar-active marker.
  const contractPath = path.join(subdir, 'outcome-contract.json');
  if (fs.existsSync(contractPath)) {
    try {
      const c = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
      if (!c || typeof c !== 'object' || Array.isArray(c) || c.status !== 'closed') return false;
    } catch {
      return false;
    }
  }
  if (!fs.existsSync(path.join(subdir, '.ar-active'))) {
    const discPath = path.join(subdir, 'discovery-state.json');
    if (fs.existsSync(discPath)) {
      try {
        const d = JSON.parse(fs.readFileSync(discPath, 'utf8'));
        if (d && typeof d === 'object' && !Array.isArray(d) && (String(d.status || '').toLowerCase() === 'closed' || Boolean(d.closed_at))) {
          return true;
        }
      } catch {
        // ignore malformed discovery-state
      }
    }
    const handoffPath = path.join(subdir, 'handoff.json');
    if (fs.existsSync(handoffPath)) {
      try {
        const handoff = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
        const status = typeof handoff?.status === 'string' ? handoff.status.trim().toUpperCase() : '';
        if (TERMINAL_HANDOFF_STATUSES.has(status)) return true;
      } catch {
        // ignore malformed handoff
      }
    }
  }
  return false;
}

function scanCandidateDir(subdir, now, maxAge, isWorktree = false) {
  let stat;
  try {
    stat = fs.statSync(subdir);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;
  if (isClosedRsiDir(subdir)) return null;

  let files;
  try {
    files = fs.readdirSync(subdir);
  } catch {
    return null;
  }

  let stateFile = null;
  let tsvFile = null;
  let dirLatest = 0;

  for (const f of files) {
    if (
      f !== '.ar-active' &&
      f !== 'orchestrator-state.json' &&
      f !== 'swarm-state.json' &&
      !f.endsWith('-results.tsv') &&
      !f.endsWith('.tsv')
    ) {
      continue;
    }
    const fp = path.join(subdir, f);
    let fstat;
    try {
      fstat = fs.statSync(fp);
    } catch {
      continue;
    }
    if (now - fstat.mtimeMs > maxAge) continue;
    if (f === 'swarm-state.json') {
      try {
        const swarm = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (!swarm || swarm.status !== 'active') continue;
      } catch {
        continue;
      }
    }
    if (fstat.mtimeMs > dirLatest) dirLatest = fstat.mtimeMs;
    if (f === 'orchestrator-state.json') stateFile = fp;
    if (f.endsWith('.tsv')) tsvFile = fp;
  }

  let contractState = null;
  let contractMtime = 0;
  const manifestPath = path.join(subdir, 'rsi-manifest.json');
  const contractPath = path.join(subdir, 'outcome-contract.json');
  if (!fs.existsSync(manifestPath) && fs.existsSync(contractPath)) {
    try {
      contractMtime = fs.statSync(contractPath).mtimeMs || now;
      const c = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
      if (!c || typeof c !== 'object' || Array.isArray(c)) contractState = 'corrupt';
      else if (c.status !== 'closed') contractState = 'open';
    } catch {
      contractState = 'corrupt';
      contractMtime = contractMtime || now;
    }
  }

  if (dirLatest <= 0 && !contractState) return null;
  return {
    dir: subdir,
    stateFile,
    tsvFile,
    mtime: dirLatest || contractMtime || now,
    isWorktree,
    ...(contractState ? { contractState } : {}),
  };
}

function resolveGitWorktreeContext(cwd) {
  try {
    const out = execFileSync(
      'git',
      ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const lines = String(out || '')
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 3) return null;

    const worktreeRoot = realpathSafe(lines[0]);
    const gitDirAbs = realpathSafe(path.resolve(cwd, lines[1]));
    const commonDirAbs = realpathSafe(path.resolve(cwd, lines[2]));
    const isLinkedWorktree = gitDirAbs !== commonDirAbs;
    const originRepoRoot = isLinkedWorktree
      ? realpathSafe(path.dirname(commonDirAbs))
      : worktreeRoot;

    return {
      worktreeRoot,
      gitDirAbs,
      commonDirAbs,
      originRepoRoot,
      isLinkedWorktree
    };
  } catch {
    return null;
  }
}

function findActiveRuns(cwd, ttlMs) {
  const maxAge = typeof ttlMs === 'number'
    ? ttlMs
    : Number(process.env.AR_ACTIVE_TTL_MS || 2 * 60 * 60 * 1000);
  const now = Date.now();

  const runs = [];
  const seenDirs = new Set();

  if (process.env.AR_ACTIVE === '1') {
    const arDir = path.join(cwd, 'autoresearch');
    seenDirs.add(realpathSafe(arDir));
    runs.push({ dir: arDir, stateFile: null, tsvFile: null, mtime: now });
  }

  const consider = (cand) => {
    if (!cand) return;
    const key = realpathSafe(cand.dir);
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    runs.push({
      dir: cand.dir,
      stateFile: cand.stateFile,
      tsvFile: cand.tsvFile,
      mtime: cand.mtime || 0,
      ...(cand.isWorktree ? { isWorktree: true } : {}),
      ...(cand.contractState ? { contractState: cand.contractState } : {}),
    });
  };

  const scanArDir = (arDir, markAsWorktree) => {
    try {
      for (const name of fs.readdirSync(arDir)) {
        consider(scanCandidateDir(path.join(arDir, name), now, maxAge, markAsWorktree));
      }
    } catch {
      // arDir may not exist locally when running in a linked worktree
    }

    const regPath = path.join(arDir, '.worktree-runs.json');
    try {
      if (fs.existsSync(regPath)) {
        const entries = JSON.parse(fs.readFileSync(regPath, 'utf8'));
        if (Array.isArray(entries)) {
          for (const entry of entries) {
            if (entry && typeof entry.run_dir_abs === 'string') {
              consider(scanCandidateDir(entry.run_dir_abs, now, maxAge, true));
            }
          }
        }
      }
    } catch {
      // ignore unreadable worktree registry
    }
  };

  const localArDir = path.join(cwd, 'autoresearch');
  scanArDir(localArDir, false);

  const wtCtx = resolveGitWorktreeContext(cwd);
  if (wtCtx && wtCtx.isLinkedWorktree && wtCtx.originRepoRoot) {
    const originArDir = path.join(wtCtx.originRepoRoot, 'autoresearch');
    if (realpathSafe(originArDir) !== realpathSafe(localArDir)) {
      scanArDir(originArDir, true);
    }
  }

  runs.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  return runs;
}

function findActiveRun(cwd, ttlMs) {
  const runs = findActiveRuns(cwd, ttlMs);
  return runs[0] || null;
}

function readTsvTail(filePath, n) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
    if (lines.length === 0) return { headers: [], header: '', rows: [], total: 0 };
    const header = lines[0];
    const headers = header.split('\t').map((h) => h.trim());
    const dataLines = lines.slice(1);
    return { headers, header, rows: dataLines.slice(-n), total: dataLines.length };
  } catch {
    return null;
  }
}

function tokenizeShell(command) {
  const segments = [];
  const substitutions = [];
  let tokens = [];
  let token = '';
  let quote = '';
  let lineStart = true;
  const heredocs = [];
  let heredocBody = '';
  const forks = [];
  let ampRedirect = false;
  const shellFed = /(?:^|[\s|;&(/])(?:ba|z|da|k|fi)?sh(?=[\s;|&)<]|$)/.test(command);

  const pushToken = () => {
    if (token) tokens.push(token);
    token = '';
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length) segments.push(tokens);
    for (const at of forks) if (tokens.length > at) segments.push(tokens.slice(at));
    forks.length = 0;
    tokens = [];
  };

  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (heredocs.length && lineStart) {
      const lineEnd = command.indexOf('\n', i);
      const end = lineEnd === -1 ? command.length : lineEnd;
      const line = command.slice(i, end);
      if ((heredocs[0].strip ? line.replace(/^\t+/, '') : line) === heredocs[0].word) {
        if (shellFed && heredocBody) substitutions.push(heredocBody);
        heredocs.shift();
        heredocBody = '';
      } else {
        heredocBody += line + '\n';
      }
      i = lineEnd === -1 ? command.length : lineEnd;
      lineStart = true;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      if (i + 1 < command.length) {
        const next = command[i + 1];
        if (quote === '"') {
          if (next === '\n') { i += 1; continue; }
          if (next === '$' || next === '`' || next === '"' || next === '\\') { token += next; i += 1; continue; }
          token += '\\'; continue; // preserve literal '\' per POSIX §2.2.3
        }
        token += next; i += 1;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      if (!quote) quote = char;
      else if (quote === char) quote = '';
      else token += char;
      continue;
    }
    if (char === '$' && command[i + 1] === '(' && quote !== "'") {
      let depth = 1;
      let inner = '';
      let innerQuote = '';
      i += 2;
      for (; i < command.length && depth > 0; i++) {
        const current = command[i];
        if (current === '\\' && innerQuote !== "'" && i + 1 < command.length) {
          inner += current + command[++i];
        } else if (current === "'" || current === '"') {
          if (!innerQuote) innerQuote = current;
          else if (innerQuote === current) innerQuote = '';
          inner += current;
        } else if (!innerQuote && current === '(') {
          depth += 1;
          inner += current;
        } else if (!innerQuote && current === ')' && --depth === 0) {
          break;
        } else {
          inner += current;
        }
      }
      i -= 1;
      substitutions.push(inner);
      token += '$()';
      continue;
    }
    if (char === '`' && quote !== "'") {
      let inner = '';
      for (i += 1; i < command.length && command[i] !== '`'; i++) {
        if (command[i] === '\\' && i + 1 < command.length) inner += command[i++] + command[i];
        else inner += command[i];
      }
      substitutions.push(inner);
      token += '``';
      continue;
    }
    if (!quote && /[\t ]/.test(char)) {
      pushToken();
      continue;
    }
    if (!quote && char === '#' && !token) {
      pushSegment();
      const lineEnd = command.indexOf('\n', i);
      if (lineEnd === -1) break;
      i = lineEnd - 1;
      lineStart = true;
      continue;
    }
    if (!quote && char === '&' && command[i + 1] === '>') {
      pushToken();
      if (tokens.length) segments.push([...tokens]);
      ampRedirect = true;
      continue;
    }
    if (!quote && (char === '\n' || char === ';' || char === '|' || char === '&' || char === '(' || char === ')')) {
      pushSegment();
      if (char === '|' && command[i + 1] === '|') i += 1;
      if (char === '&' && command[i + 1] === '&') i += 1;
      lineStart = char === '\n';
      continue;
    }
    if (!quote && (char === '<' || char === '>')) {
      pushToken();
      let redirect = (ampRedirect ? '&' : '') + char;
      if (ampRedirect) forks.push(tokens.length);
      ampRedirect = false;
      while (command[i + 1] === redirect.slice(-1)) redirect += command[++i];
      if (/^[<>]$/.test(redirect) && /[&|>]/.test(command[i + 1] || '')) redirect += command[++i];
      tokens.push(redirect);
      lineStart = false;
      if (redirect === '<<') {
        let next = i + 1;
        const strip = command[next] === '-';
        if (strip) next += 1;
        while (/[\t ]/.test(command[next] || '')) next += 1;
        const match = command.slice(next).match(/^(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^ \t\n;|&<>()'"\\])+/);
        const end = next + (match ? match[0].length : 0);
        if (
          (command[end] !== undefined && !/[ \t\n;|&<>)]/.test(command[end])) ||
          /[$`]/.test(match ? match[0] : '')
        ) {
          heredocs.push({ word: '\n', strip });
        } else if (match) {
          const word = match[0].replace(
            /'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/g,
            (_m, sq, dq, esc) =>
              sq ?? (dq !== undefined ? dq.replace(/\\([$`"\\])/g, '$1') : (esc ?? ''))
          );
          heredocs.push({ word, strip });
        }
      }
      continue;
    }
    token += char;
    lineStart = false;
  }
  pushSegment();
  if (heredocBody && (shellFed || heredocs.length)) substitutions.push(heredocBody);
  return { segments, substitutions };
}

const REDIRECT = /^&?[<>]+[&|]?$/;

function unwrapCommandWithEnv(tokens) {
  let index = 0;
  const moved = [];
  const envAssignments = [];
  while (index < tokens.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) {
      envAssignments.push(tokens[index]);
      index += 1;
      continue;
    }
    const fd = /^\d+$/.test(tokens[index]) && REDIRECT.test(tokens[index + 1] || '') ? 1 : 0;
    if (REDIRECT.test(tokens[index + fd] || '')) {
      moved.push(...tokens.slice(index, index + fd + 2));
      index += fd + 2;
      continue;
    }
    const executable = path.basename(tokens[index]).toLowerCase();
    if (executable === 'command' || executable === 'builtin' || executable === 'nohup' || executable === 'exec') {
      index += 1;
      while (tokens[index] && tokens[index].startsWith('-')) index += 1;
      continue;
    }
    if (executable === 'env') {
      index += 1;
      while (tokens[index]) {
        const option = tokens[index];
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(option)) {
          envAssignments.push(option);
          index += 1;
        }
        else if (option === '-S' || option === '--split-string') return { tokens: [], envAssignments };
        else if (['-u', '--unset', '-C', '--chdir'].includes(option)) index += 2;
        else if (option.startsWith('-')) index += 1;
        else break;
      }
      continue;
    }
    if (executable === 'sudo') {
      index += 1;
      const optionsWithValue = new Set([
        '-C', '-D', '-g', '-h', '-p', '-R', '-r', '-T', '-t', '-U', '-u',
        '--chdir', '--close-from', '--group', '--host', '--prompt', '--role', '--type', '--user'
      ]);
      while (tokens[index] && tokens[index].startsWith('-')) {
        const option = tokens[index++];
        if (optionsWithValue.has(option)) index += 1;
      }
      continue;
    }
    break;
  }
  return { tokens: tokens.slice(index).concat(moved), envAssignments };
}

function shellSegmentsWithEnv(command, depth = 0, inheritedEnv = []) {
  if (depth > 8 || typeof command !== 'string') return [];
  const parsed = tokenizeShell(command);
  const segments = [];
  for (const original of parsed.segments) {
    let envPrefixCount = 0;
    const preEnv = [...inheritedEnv];
    while (envPrefixCount < original.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(original[envPrefixCount])) {
      preEnv.push(original[envPrefixCount]);
      envPrefixCount += 1;
    }
    if (path.basename(original[envPrefixCount] || '').toLowerCase() === 'env') {
      const splitIndex = original.findIndex((item, idx) => idx > envPrefixCount && (item === '-S' || item === '--split-string'));
      if (splitIndex >= 0 && original[splitIndex + 1]) {
        const betweenEnv = original
          .slice(envPrefixCount + 1, splitIndex)
          .filter((item) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(item));
        segments.push(...shellSegmentsWithEnv(original[splitIndex + 1], depth + 1, preEnv.concat(betweenEnv)));
        continue;
      }
    }
    const unwrapped = unwrapCommandWithEnv(original);
    let tokens = unwrapped.tokens;
    const segmentEnv = inheritedEnv.concat(unwrapped.envAssignments);
    if (!tokens.length) continue;
    while (tokens.length && /^(?:if|then|elif|else|fi|while|until|do|done|for|case|esac|select|time|!|\{|\})$/.test(tokens[0])) {
      tokens = tokens.slice(1);
    }
    if (!tokens.length) continue;
    segments.push({ tokens, envAssignments: segmentEnv });
    const executable = path.basename(tokens[0]).toLowerCase();
    if (['sh', 'bash', 'dash', 'zsh', 'ksh'].includes(executable)) {
      const commandIndex = tokens.findIndex((item, index) => index > 0 && (/^-[^-]*c/.test(item) || item === '--command'));
      if (commandIndex >= 0 && tokens[commandIndex + 1]) {
        segments.push(...shellSegmentsWithEnv(tokens[commandIndex + 1], depth + 1, segmentEnv));
      }
    }
    if (executable === 'xargs') {
      let commandIndex = 1;
      while (tokens[commandIndex] && tokens[commandIndex].startsWith('-')) {
        const option = tokens[commandIndex++];
        if (['-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '--replace', '-L', '--max-lines', '-n', '--max-args', '-P', '--max-procs', '-s', '--max-chars'].includes(option)) {
          commandIndex += 1;
        }
      }
      if (tokens[commandIndex]) segments.push({ tokens: tokens.slice(commandIndex), envAssignments: segmentEnv });
    }
    if (executable === 'find') {
      for (let i = 1; i < tokens.length; i++) {
        if ((tokens[i] === '-exec' || tokens[i] === '-execdir') && tokens[i + 1]) {
          const end = tokens.findIndex((item, index) => index > i && (item === ';' || item === '+'));
          segments.push({ tokens: tokens.slice(i + 1, end === -1 ? undefined : end), envAssignments: segmentEnv });
        }
      }
    }
    if (executable === 'eval' && tokens[1]) {
      segments.push(...shellSegmentsWithEnv(tokens.slice(1).join(' '), depth + 1, segmentEnv));
    }
  }
  for (const substitution of parsed.substitutions) {
    segments.push(...shellSegmentsWithEnv(substitution, depth + 1, inheritedEnv));
  }
  return segments;
}

function shellSegments(command, depth = 0) {
  return shellSegmentsWithEnv(command, depth).map((entry) => entry.tokens);
}

function extractPatchPaths(text) {
  if (typeof text !== 'string' || !text) return [];
  const paths = [];
  const re = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$|^\*\*\* Move to:\s*(.+)$/gm;
  let match;
  while ((match = re.exec(text)) !== null) {
    const target = (match[1] || match[2] || '').trim();
    if (target) paths.push(target);
  }
  return paths;
}

function extractToolPaths(toolName, toolInput) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const out = [];
  const seen = new Set();
  const push = (val) => {
    if (typeof val === 'string') {
      const t = val.trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
  };

  if (toolName === 'apply_patch' || typeof input.patch === 'string' || typeof input.raw === 'string' || typeof input.input === 'string') {
    for (const field of ['patch', 'input', 'raw']) {
      if (typeof input[field] === 'string') {
        for (const p of extractPatchPaths(input[field])) push(p);
      }
    }
  }

  for (const key of ['file_path', 'path', 'target_file', 'filePath', 'notebook_path']) {
    push(input[key]);
  }

  if (Array.isArray(input.files)) {
    for (const item of input.files) {
      if (typeof item === 'string') push(item);
      else if (item && typeof item === 'object') {
        push(item.file_path || item.path || item.target_file || item.filePath);
      }
    }
  }

  return out;
}

function extractCommand(toolInput) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (typeof input.command === 'string') return input.command;
  if (Array.isArray(input.command)) return input.command.map(String).join(' ');
  if (typeof input.cmd === 'string') return input.cmd;
  if (Array.isArray(input.cmd)) return input.cmd.map(String).join(' ');
  if (typeof input.script === 'string') return input.script;
  return '';
}

function emitJson(obj) {
  process.stdout.write(JSON.stringify(obj));
}

function emitPass() {
  emitJson({});
  process.exit(0);
}

function emitDeny(reason) {
  emitJson({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason
    }
  });
  process.exit(0);
}

function emitAsk(reason) {
  emitJson({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: reason
    }
  });
  process.exit(0);
}

function emitAdditionalContext(hookEventName, text) {
  emitJson({
    hookSpecificOutput: {
      hookEventName,
      additionalContext: text
    }
  });
  process.exit(0);
}

module.exports = {
  isEnabled,
  readStdinJson,
  getProjectDir,
  realpathSafe,
  resolveGitWorktreeContext,
  findActiveRun,
  findActiveRuns,
  readTsvTail,
  shellSegments,
  shellSegmentsWithEnv,
  extractToolPaths,
  extractCommand,
  emitPass,
  emitDeny,
  emitAsk,
  emitAdditionalContext
};
