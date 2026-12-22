'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

function isEnabled(hookName) {
  if (process.env.AR_DISABLE_HOOKS === '1') return false;
  const envKey = 'AR_DISABLE_' + hookName.replace(/-/g, '_').toUpperCase();
  return !process.env[envKey];
}

function safeParseStdin(hookName) {
  try {
    const data = fs.readFileSync(0, 'utf8');
    return JSON.parse(data);
  } catch {
    const remediation = 'Retry the action or inspect the hook installation.';
    log(hookName || 'unknown', {
      action: 'fail-open',
      category: 'invalid-input',
      remediation
    });
    output({
      systemMessage: `Autoresearch ${hookName || 'unknown'} Guardrail unavailable: invalid input. ${remediation}`
    });
    return null;
  }
}

function getSessionId(stdin) {
  return (stdin && stdin.session_id) || 'unknown';
}

function getSessionHash(stdin) {
  const cwd = process.cwd();
  const sid = getSessionId(stdin);
  return crypto.createHash('md5').update(cwd + ':' + sid).digest('hex').slice(0, 12);
}

function sessionStatePath(stdin) {
  return path.join(os.tmpdir(), 'ar-session-' + getSessionHash(stdin) + '.json');
}

function loadSessionState(stdin) {
  try {
    const raw = fs.readFileSync(sessionStatePath(stdin), 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
    return {
      projectRoot: process.cwd(),
      plansPath: path.join(process.cwd(), 'plans'),
      reportsPath: path.join(process.cwd(), 'plans', 'reports'),
      gitBranch: '',
      sessionId: getSessionId(stdin),
      iterationCount: 0
    };
  }
}

function saveSessionState(stdin, state) {
  fs.writeFileSync(sessionStatePath(stdin), JSON.stringify(state, null, 2));
}

function incrementCounter(stdin, field) {
  const state = loadSessionState(stdin);
  state[field] = (state[field] || 0) + 1;
  saveSessionState(stdin, state);
  return state[field];
}

function log(hookName, entry) {
  try {
    // Runtime logs live under the user's global ~/.claude and contain only
    // bounded metadata. Raw paths, commands, tool inputs, and secrets are
    // intentionally excluded.
    const cwd = process.cwd();
    const projectKey = crypto.createHash('md5').update(cwd).digest('hex').slice(0, 12);
    const logDir = path.join(os.homedir(), '.claude', 'hooks', '.logs', projectKey);
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, 'hook-log.jsonl');
    const safeEntry = {};
    for (const key of ['action', 'tool', 'loc', 'duration', 'iterations', 'category', 'remediation']) {
      if (entry && typeof entry[key] !== 'undefined') safeEntry[key] = entry[key];
    }
    const record = JSON.stringify({
      ts: new Date().toISOString(),
      hook: hookName,
      ...safeEntry
    });
    fs.appendFileSync(logPath, record + '\n');
  } catch { /* fail-open */ }
}

function readTsvTail(filePath, n) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split('\n').filter(l => l.trim());
    const headerLines = lines.filter(l => l.startsWith('#') || l.startsWith('iteration\t') || l.startsWith('iteration|'));
    const dataLines = lines.filter(l => !l.startsWith('#') && l.trim() && !l.startsWith('iteration\t') && !l.startsWith('iteration|'));
    const header = headerLines.length > 0 ? headerLines[headerLines.length - 1] : '';
    const tail = dataLines.slice(-n);
    return { header, rows: tail, total: dataLines.length };
  } catch {
    return null;
  }
}

function findRecentTsv(cwd, maxAgeMinutes) {
  const maxAge = maxAgeMinutes * 60 * 1000;
  const now = Date.now();
  const arDir = path.join(cwd, 'autoresearch');
  let best = null;
  let bestMtime = 0;

  try {
    const dirs = fs.readdirSync(arDir);
    for (const dir of dirs) {
      const subdir = path.join(arDir, dir);
      let stat;
      try { stat = fs.statSync(subdir); } catch { continue; }
      if (!stat.isDirectory()) continue;
      if (isClosedRsiDir(subdir)) continue;
      try {
        const files = fs.readdirSync(subdir);
        for (const f of files) {
          if (!f.endsWith('.tsv')) continue;
          const fp = path.join(subdir, f);
          const fstat = fs.statSync(fp);
          const age = now - fstat.mtimeMs;
          if (age < maxAge && fstat.mtimeMs > bestMtime) {
            best = fp;
            bestMtime = fstat.mtimeMs;
          }
        }
      } catch { continue; }
    }
  } catch { /* no autoresearch dir */ }

  return best;
}

function tokenizeShell(command) {
  const segments = [];
  const substitutions = [];
  let tokens = [];
  let token = '';
  let quote = '';
  let lineStart = true;
  // Heredocs started on one line are read one after another, so their end words
  // wait in order. `strip` marks <<-, which drops leading tabs before comparing.
  const heredocs = [];
  let heredocBody = '';
  // bash reads `&>` as one redirect; sh reads the `&` as "run in the background".
  // Both readings are checked: the line goes on with the redirect, the part before
  // `&` is checked on its own, and so is the part from `&>` on.
  const forks = [];
  let ampRedirect = false;
  // A heredoc body is data unless a shell may read it (`bash <<EOF`, `cat <<EOF | sh`).
  // Then it is checked on its own, like $(...), so a quote in it cannot hide later lines.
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
      // Bash ends a heredoc only on a line that equals the word exactly.
      if ((heredocs[0].strip ? line.replace(/^\t+/, '') : line) === heredocs[0].word) {
        if (shellFed && heredocBody) substitutions.push(heredocBody);
        heredocs.shift();
        heredocBody = '';
      } else heredocBody += line + '\n';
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
    if ((char === "'" || char === '"')) {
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
      // <>, <&, >& and >| are one operator, so `>&2 rm` keeps rm out of the command slot.
      if (/^[<>]$/.test(redirect) && /[&|>]/.test(command[i + 1] || '')) redirect += command[++i];
      tokens.push(redirect);
      // A redirect is part of the line, so a heredoc body starts only at the next line.
      lineStart = false;
      if (redirect === '<<') {
        let next = i + 1;
        // `<<-` strips leading tabs from the body; the delimiter follows the dash.
        const strip = command[next] === '-';
        if (strip) next += 1;
        while (/[\t ]/.test(command[next] || '')) next += 1;
        const match = command.slice(next).match(/^(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^ \t\n;|&<>()'"\\])+/);
        const end = next + (match ? match[0].length : 0);
        // A word the pattern cannot read to its end (one split by a backslash-newline,
        // for example, or E$(x), which bash keeps whole) gets an end line no line can
        // equal, so the rest is checked.
        if (
          (command[end] !== undefined && !/[ \t\n;|&<>)]/.test(command[end])) ||
          /[$`]/.test(match ? match[0] : '')
        ) {
          heredocs.push({ word: '\n', strip });
        } else if (match) {
          // Remove quotes as bash does: single quotes keep everything, double quotes
          // unescape only $ ` " \, and an unquoted backslash keeps the next character.
          const word = match[0].replace(
            /'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/g,
            (_m, sq, dq, esc) =>
              sq ?? (dq !== undefined ? dq.replace(/\\([$`"\\])/g, '$1') : (esc ?? '')),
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
  // A heredoc with no end line runs to the end of the command; check it so a
  // misread delimiter cannot hide later lines.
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
    // A redirect may come before the name (`<<EOF rm ...`, `2>/dev/null rm ...`). Skip
    // it, its file number and its target, but keep them for the path checks.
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
      const optionsWithValue = new Set(['-C', '-D', '-g', '-h', '-p', '-R', '-r', '-T', '-t', '-U', '-u', '--chdir', '--close-from', '--group', '--host', '--prompt', '--role', '--type', '--user']);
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

function unwrapCommand(tokens) {
  return unwrapCommandWithEnv(tokens).tokens;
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
    while (tokens.length && /^(?:if|then|elif|else|fi|while|until|do|done|for|case|esac|select|time|!|\{|\})$/.test(tokens[0])) tokens = tokens.slice(1);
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
        if (['-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '--replace', '-L', '--max-lines', '-n', '--max-args', '-P', '--max-procs', '-s', '--max-chars'].includes(option)) commandIndex += 1;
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

function output(obj) {
  process.stdout.write(JSON.stringify(obj));
}

function block(reason) {
  process.stderr.write(reason + '\n');
  output({});
  process.exit(2);
}

function allow(extra) {
  output(extra || {});
  process.exit(0);
}

function inject(text) {
  output({ additionalContext: text });
  process.exit(0);
}

function askPermission(reason) {
  output({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: reason
    }
  });
  process.exit(0);
}

function denyPermission(reason) {
  output({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason
    }
  });
  process.exit(0);
}

/** Resolve a path through symlinks, falling back to resolving existing parent segments. */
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
  // An open (or corrupt) outcome-contract.json without a closed rsi-manifest.json stays active.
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

/** Detect whether cwd is inside a git repository or linked git worktree. */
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

/** Find all active autoresearch runs across local, worktree registry, and origin repo (newest first). */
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

/** Find the freshest active autoresearch run across local, worktree registry, and origin repo. */
function findActiveRun(cwd, ttlMs) {
  const runs = findActiveRuns(cwd, ttlMs);
  return runs[0] || null;
}

function failOpen(hookName, category) {
  const remediation = 'Retry the action or inspect the hook installation.';
  log(hookName, { action: 'fail-open', category, remediation });
  output({
    systemMessage: `Autoresearch ${hookName} Guardrail unavailable: ${category}. ${remediation}`
  });
  process.exit(0);
}

// A run is active once the user invokes /autoresearch (or $autoresearch) in this
// session, or while a results TSV under ./autoresearch/ was written in the last
// 30 minutes. Guardrails that block or inject stay silent in every other session.
const RUN_INVOCATION = /(^|\s)[/$]autoresearch\b/i;

const RUN_SKILL = /^(autoresearch:)?autoresearch(:|$)/i;

// A run starts when the user types the command or the model loads the skill.
function promptInvokesRun(stdin) {
  if (!stdin) return false;
  if (typeof stdin.prompt === 'string' && RUN_INVOCATION.test(stdin.prompt)) return true;
  const skill = stdin.tool_name === 'Skill' && stdin.tool_input && stdin.tool_input.skill;
  return typeof skill === 'string' && RUN_SKILL.test(skill);
}

function markRunActiveFromPrompt(stdin) {
  if (!promptInvokesRun(stdin)) return false;
  const state = loadSessionState(stdin);
  if (!state.autoresearchActive) {
    state.autoresearchActive = true;
    saveSessionState(stdin, state);
  }
  return true;
}

function isRunActive(stdin) {
  // UserPromptSubmit hooks run in parallel, so the invoking prompt counts on its own.
  if (promptInvokesRun(stdin)) return true;
  try {
    if (loadSessionState(stdin).autoresearchActive) return true;
  } catch { /* unreadable state falls through to the TSV check */ }
  return Boolean(findRecentTsv(process.cwd(), 30));
}

module.exports = {
  isEnabled,
  isRunActive,
  markRunActiveFromPrompt,
  safeParseStdin,
  getSessionId,
  getSessionHash,
  sessionStatePath,
  loadSessionState,
  saveSessionState,
  incrementCounter,
  log,
  readTsvTail,
  findRecentTsv,
  shellSegments,
  shellSegmentsWithEnv,
  unwrapCommand,
  output,
  block,
  allow,
  inject,
  askPermission,
  denyPermission,
  realpathSafe,
  resolveGitWorktreeContext,
  findActiveRun,
  findActiveRuns,
  failOpen
};
