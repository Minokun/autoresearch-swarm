'use strict';

// Devin PreToolUse hook: guards RSI control-plane files, pinned verifiers,
// holdout/golden evaluation data, and pinned RSI scope during active runs.
// Devin supports only block/approve, so scope violations are hard blocks.
// Always fails open on unexpected errors.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  isEnabled,
  readStdinJson,
  getProjectDir,
  realpathSafe,
  resolveGitWorktreeContext,
  findActiveRun,
  findActiveRuns,
  shellSegments,
  shellSegmentsWithEnv,
  extractToolPaths,
  emitPass,
  emitBlock
} = require('./lib/devin-hook-utils.cjs');

const HOOK_NAME = 'eval-guard';
const CONTROL_PLANE_FILES = new Set([
  'rsi-manifest.json',
  'rsi-results.tsv',
  'sim-memory.json',
  'initial-untracked.json',
  'swarm-state.json',
  'swarm-board.jsonl',
  'stepping-stones.json',
  'probe-ledger.tsv',
  'discovery-state.json',
  'stage-ledger.json',
  'research-charter.md',
  'holdout-ledger.json',
  'incumbent_items.json',
  'prev_incumbent_items.json',
  'last_rejected_items.json',
  'regret-digest.json',
  'regret-streaks.json',
  'eval-amendments.json',
  'guard-margins.jsonl',
  'guard-margin-drift.json',
  'pareto-frontier.json',
  'outcome-contract.json',
  'eval-audit.json',
  'eval-attest.jsonl',
  'route-plan.json',
  'orchestrator-state.json',
  'external-caps-policy.json'
]);
const DEFAULT_PROTECTED_RE = /(^|[\/_-])(holdout|heldout|ground[-_]?truth|golden|eval[-_]?set|test[-_]?labels)([\/._-]|$)/i;
const SIBLING_RUN_DIR_RE =
  /^autoresearch\/(?:discover|rsi|research|reason|plan|debug|fix|security|ship|scenario|predict|learn|probe|improve|evals|regression|orchestrator|classic|autoresearch|staged|swarm)-[a-zA-Z0-9._-]+(?:\/|$)/;
const SIBLING_CLI_CONTROL_FILES = new Set([
  'rsi-manifest.json',
  'rsi-results.tsv',
  'sim-memory.json',
  'initial-untracked.json',
  'swarm-state.json',
  'swarm-board.jsonl',
  'stage-ledger.json',
  'holdout-ledger.json',
  'incumbent_items.json',
  'prev_incumbent_items.json',
  'last_rejected_items.json',
  'regret-digest.json',
  'regret-streaks.json',
  'eval-amendments.json',
  'guard-margins.jsonl',
  'guard-margin-drift.json',
  'pareto-frontier.json',
  'outcome-contract.json',
  'eval-audit.json',
  'eval-attest.jsonl',
  'route-plan.json',
  'orchestrator-state.json',
  'external-caps-policy.json',
  'discovery-state.json',
  'probe-ledger.tsv'
]);

function isProbeResultRel(rel) {
  return /^probes\/(?:index\.json|[^/]+\.result\.json)$/i.test(toPosix(rel));
}
const SHELL_TOOLS = new Set(['exec']);
const READ_TOOLS = new Set(['read', 'notebook_read', 'grep', 'glob', 'find_file_by_name']);
const WRITE_TOOLS = new Set(['write', 'edit', 'notebook_edit', 'apply_patch']);
const INTERPRETER_EXES = new Set(['node', 'bun', 'deno', 'python', 'python3', 'ruby', 'perl']);
const GIT_CONFIG_ENV_RE = /^(?:GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_PARAMETERS|GIT_CONFIG|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM)=/;
const AR_ATTEST_FAULT_ENV_ASSIGN_RE = /^(?:AR_ATTEST_|AR_FAULT_)[A-Za-z0-9_]*=/;
const AR_ATTEST_FAULT_ENV_NAME_RE = /^(?:AR_ATTEST_|AR_FAULT_)[A-Za-z0-9_]*(?:=|$)/;
const AR_ATTEST_FAULT_ENV_BARE_RE = /^(?:AR_ATTEST_|AR_FAULT_)[A-Za-z0-9_]*$/;
const AR_ENV_ASSIGN_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const AR_ENV_BUILTIN_SET = new Set(['export', 'declare', 'typeset', 'readonly', 'local']);
const AR_ENV_WRAPPER_SET = new Set(['command', 'builtin', 'exec', 'nohup', 'time', 'sudo', 'if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{']);
const AR_SUDO_VALUE_OPTS = new Set(['-C', '-D', '-g', '-h', '-p', '-R', '-r', '-T', '-t', '-U', '-u', '--chdir', '--close-from', '--group', '--host', '--prompt', '--role', '--type', '--user']);
const AR_SHELL_NAMES_SET = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

function splitRawShellSegments(command, pathMod) {
  const segments = [];
  const substitutions = [];
  let tokens = [];
  let token = '';
  let hasToken = false;
  let quote = '';
  let lineStart = true;
  let heredocs = [];
  let heredocBody = '';
  let segShellFed = false;

  const pushToken = () => {
    if (hasToken || token.length > 0) {
      tokens.push(token);
      token = '';
      hasToken = false;
    }
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (heredocs.length > 0 && lineStart) {
      const nl = command.indexOf('\n', i);
      const end = nl === -1 ? command.length : nl;
      const line = command.slice(i, end);
      const cmp = heredocs[0].strip ? line.replace(/^\t+/, '') : line;
      if (cmp === heredocs[0].word) {
        if (heredocs[0].shellFed && heredocBody) substitutions.push(heredocBody);
        heredocs.shift();
        heredocBody = '';
      } else {
        heredocBody += line + '\n';
      }
      i = end;
      lineStart = true;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      if (i + 1 < command.length) {
        const next = command[i + 1];
        if (next === '\n') { i += 1; continue; }
        if (quote === '"') {
          if (next === '$' || next === '`' || next === '"' || next === '\\') {
            token += next;
            hasToken = true;
            i += 1;
            continue;
          }
          token += '\\';
          hasToken = true;
          continue;
        }
        token += next;
        hasToken = true;
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (!quote) { quote = ch; hasToken = true; }
      else if (quote === ch) quote = '';
      else { token += ch; hasToken = true; }
      continue;
    }
    if (ch === '$' && command[i + 1] === '(' && quote !== "'") {
      let depth = 1;
      let inner = '';
      let iq = '';
      i += 2;
      for (; i < command.length && depth > 0; i += 1) {
        const cur = command[i];
        if (cur === '\\' && iq !== "'" && i + 1 < command.length) {
          inner += cur + command[++i];
        } else if (cur === "'" || cur === '"') {
          if (!iq) iq = cur;
          else if (iq === cur) iq = '';
          inner += cur;
        } else if (!iq && cur === '(') {
          depth += 1;
          inner += cur;
        } else if (!iq && cur === ')' && --depth === 0) {
          break;
        } else {
          inner += cur;
        }
      }
      i -= 1;
      substitutions.push(inner);
      token += '$()';
      hasToken = true;
      continue;
    }
    if (ch === '`' && quote !== "'") {
      let inner = '';
      for (i += 1; i < command.length && command[i] !== '`'; i += 1) {
        if (command[i] === '\\' && i + 1 < command.length) inner += command[i++] + command[i];
        else inner += command[i];
      }
      substitutions.push(inner);
      token += '``';
      hasToken = true;
      continue;
    }
    if (!quote && (ch === ' ' || ch === '\t')) {
      pushToken();
      continue;
    }
    if (!quote && ch === '#' && !hasToken && !token) {
      pushSegment();
      const nl = command.indexOf('\n', i);
      if (nl === -1) break;
      i = nl;
      lineStart = true;
      segShellFed = false;
      continue;
    }
    if (!quote && ch === '&' && command[i + 1] === '>') {
      pushToken();
      i += 1;
      if (command[i + 1] === '>') i += 1;
      continue;
    }
    if (!quote && (ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')')) {
      pushSegment();
      if (ch === '|' && command[i + 1] === '|') i += 1;
      if (ch === '&' && command[i + 1] === '&') i += 1;
      if (ch === '\n') { lineStart = true; segShellFed = false; }
      continue;
    }
    if (!quote && ch === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      pushToken();
      let next = i + 2;
      const strip = command[next] === '-';
      if (strip) next += 1;
      while (command[next] === ' ' || command[next] === '\t') next += 1;
      const m = command.slice(next).match(/^(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^ \t\n;|&<>()'"\\])+/);
      if (m) {
        const word = m[0].replace(
          /'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/g,
          (_all, sq, dq, esc) => (sq !== undefined ? sq : (dq !== undefined ? dq.replace(/\\([$`"\\])/g, '$1') : (esc || '')))
        );
        const endPos = next + m[0].length;
        const nl = command.indexOf('\n', endPos);
        const restOfLine = command.slice(endPos, nl === -1 ? command.length : nl);
        const cmdShell = tokens.some((t) => AR_SHELL_NAMES_SET.has(pathMod.basename(t).toLowerCase()));
        const pipedShell = /(?:\||&&)\s*(?:\S*\/)?(?:sh|bash|zsh|dash|ksh)\b/.test(restOfLine);
        heredocs.push({ word, strip, shellFed: cmdShell || pipedShell || segShellFed });
        i = endPos - 1;
      } else {
        i += 1;
      }
      lineStart = false;
      continue;
    }
    if (!quote && (ch === '<' || ch === '>')) {
      pushToken();
      lineStart = false;
      continue;
    }
    token += ch;
    hasToken = true;
    lineStart = false;
  }
  pushSegment();
  return { segments, substitutions };
}

function detectArAttestFaultEnv(command, pathMod, depth = 0) {
  if (depth > 6 || typeof command !== 'string' || !command) return false;
  const { segments, substitutions } = splitRawShellSegments(command, pathMod);
  for (const sub of substitutions) {
    if (detectArAttestFaultEnv(sub, pathMod, depth + 1)) return true;
  }
  for (const tokens of segments) {
    let i = 0;
    let skipSegment = false;
    while (i < tokens.length) {
      const tok = tokens[i];
      if (AR_ENV_ASSIGN_TOKEN_RE.test(tok)) {
        if (AR_ATTEST_FAULT_ENV_ASSIGN_RE.test(tok)) return true;
        i += 1;
        continue;
      }
      const cmd = pathMod.basename(tok).toLowerCase();
      if (AR_ENV_WRAPPER_SET.has(cmd)) {
        i += 1;
        if (cmd === 'command') {
          while (i < tokens.length && tokens[i].startsWith('-')) {
            const opt = tokens[i++];
            if (opt === '--') break;
            if (opt === '-v' || opt === '-V') { skipSegment = true; break; }
            if (opt === '-p') continue;
          }
        } else if (cmd === 'sudo') {
          while (i < tokens.length && tokens[i].startsWith('-')) {
            const opt = tokens[i++];
            if (opt === '--') break;
            if (AR_SUDO_VALUE_OPTS.has(opt)) i += 1;
          }
        } else if (cmd === 'exec') {
          while (i < tokens.length && tokens[i].startsWith('-')) {
            const opt = tokens[i++];
            if (opt === '--') break;
            if (opt === '-a') i += 1;
          }
        } else if (cmd === 'nohup' || cmd === 'time' || cmd === 'builtin') {
          while (i < tokens.length && tokens[i].startsWith('-')) {
            const opt = tokens[i++];
            if (opt === '--') break;
          }
        }
        if (skipSegment) break;
        continue;
      }
      if (cmd === 'env') {
        i += 1;
        while (i < tokens.length) {
          const a = tokens[i];
          if (a === '--') { i += 1; break; }
          if (a === '-u' || a === '--unset') {
            if (i + 1 < tokens.length && AR_ATTEST_FAULT_ENV_BARE_RE.test(tokens[i + 1])) return true;
            i += 2;
            continue;
          }
          if (a.startsWith('--unset=')) {
            if (AR_ATTEST_FAULT_ENV_BARE_RE.test(a.slice('--unset='.length))) return true;
            i += 1;
            continue;
          }
          if (/^-[^-]*u$/.test(a)) {
            if (i + 1 < tokens.length && AR_ATTEST_FAULT_ENV_BARE_RE.test(tokens[i + 1])) return true;
            i += 2;
            continue;
          }
          const shortUnset = a.match(/^-[^-]*u(.+)$/);
          if (shortUnset) {
            if (AR_ATTEST_FAULT_ENV_BARE_RE.test(shortUnset[1])) return true;
            i += 1;
            continue;
          }
          if (a === '-S' || a === '--split-string') {
            if (i + 1 < tokens.length && detectArAttestFaultEnv(tokens[i + 1], pathMod, depth + 1)) return true;
            i += 2;
            continue;
          }
          if (a.startsWith('--split-string=')) {
            if (detectArAttestFaultEnv(a.slice('--split-string='.length), pathMod, depth + 1)) return true;
            i += 1;
            continue;
          }
          if (/^-[^-]*S$/.test(a)) {
            if (i + 1 < tokens.length && detectArAttestFaultEnv(tokens[i + 1], pathMod, depth + 1)) return true;
            i += 2;
            continue;
          }
          const shortSplit = a.match(/^-[^-]*S(.+)$/);
          if (shortSplit) {
            if (detectArAttestFaultEnv(shortSplit[1], pathMod, depth + 1)) return true;
            i += 1;
            continue;
          }
          if (a === '-C' || a === '--chdir') { i += 2; continue; }
          if (a.startsWith('-') && a.length > 1) { i += 1; continue; }
          if (AR_ENV_ASSIGN_TOKEN_RE.test(a)) {
            if (AR_ATTEST_FAULT_ENV_ASSIGN_RE.test(a)) return true;
            i += 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (AR_ENV_BUILTIN_SET.has(cmd)) {
        let endOpts = false;
        for (let j = i + 1; j < tokens.length; j += 1) {
          const a = tokens[j];
          if (!endOpts && a === '--') { endOpts = true; continue; }
          if (!endOpts && a.startsWith('-') && a.length > 1) continue;
          if (AR_ATTEST_FAULT_ENV_NAME_RE.test(a)) return true;
        }
        break;
      }
      if (cmd === 'unset') {
        let endOpts = false;
        for (let j = i + 1; j < tokens.length; j += 1) {
          const a = tokens[j];
          if (!endOpts && a === '--') { endOpts = true; continue; }
          if (!endOpts && a.startsWith('-') && a.length > 1) continue;
          if (AR_ATTEST_FAULT_ENV_BARE_RE.test(a)) return true;
        }
        break;
      }
      if (cmd === 'eval') {
        if (detectArAttestFaultEnv(tokens.slice(i + 1).join(' '), pathMod, depth + 1)) return true;
        break;
      }
      if (AR_SHELL_NAMES_SET.has(cmd)) {
        for (let j = i + 1; j < tokens.length; j += 1) {
          const a = tokens[j];
          if (a === '--') break;
          if (!a.startsWith('-')) break;
          if (a === '-c' || /^-[^-]*c/.test(a)) {
            if (j + 1 < tokens.length && detectArAttestFaultEnv(tokens[j + 1], pathMod, depth + 1)) return true;
            break;
          }
        }
        break;
      }
      break;
    }
  }
  return false;
}
const REDIRECT_RE = /^&?[<>]+[&|]?$/;
const OUT_REDIRECT_RE = /(?:^|[^<])(?:>>?|&>|&>>|>\|)$/;
const IN_REDIRECT_RE = /^(?:\d+)?<(?:>)?$/;
const WRITE_EXES = new Set(['tee', 'touch', 'truncate', 'rm', 'rmdir', 'unlink', 'shred', 'chmod', 'chown', 'chattr']);
const COPY_EXES = new Set(['cp', 'mv', 'install', 'ln']);
const EXPLICIT_READ_EXES = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'od', 'xxd', 'strings', 'hexdump',
  'wc', 'sort', 'uniq', 'diff', 'cmp', 'jq', 'yq', 'ls', 'stat', 'file',
  'tar', 'zip', 'unzip', 'gzip', 'zcat', 'scp', 'rsync', 'source', '.',
]);
const PATTERN_TOOLS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'awk', 'gawk', 'mawk']);
const PATCH_EXES = new Set(['patch', 'gpatch', 'applypatch']);
const GREP_OPTS_WITH_VAL = new Set([
  '-e', '--regexp', '-f', '--file', '-m', '--max-count',
  '-A', '--after-context', '-B', '--before-context', '-C', '--context',
  '--exclude', '--exclude-dir', '--exclude-from', '--include', '--label',
]);
const RG_OPTS_WITH_VAL = new Set([
  ...GREP_OPTS_WITH_VAL,
  '-g', '--glob', '--iglob', '-t', '--type', '-T', '--type-not',
  '--ignore-file', '-j', '--threads', '-M', '--max-columns',
  '-E', '--encoding', '-d', '--max-depth',
]);
const AG_ACK_OPTS_WITH_VAL = new Set(['-G', '-g', '-m', '-A', '-B', '-C', '--ignore', '--ignore-dir', '--type']);
const AWK_OPTS_WITH_VAL = new Set(['-F', '--field-separator', '-v', '--assign', '-f', '--file']);
const SED_OPTS_WITH_VAL = new Set(['-e', '--expression', '-f', '--file']);
const FILE_VALUE_OPTS = new Set(['-f', '--file', '--exclude-from', '--ignore-file']);
const CURL_DATA_OPTS = new Set([
  '-F', '--form', '-d', '--data', '--data-binary', '--data-raw', '--data-urlencode', '-T', '--upload-file',
]);
const PATCH_OPTS_WITH_VAL = new Set([
  '-p', '--strip', '-i', '--input', '-o', '--output', '-r', '--reject-file',
  '-d', '--directory', '-D', '--ifdef', '-V', '--version-control',
  '-z', '--suffix', '-B', '--prefix', '-Y', '--basename-prefix',
  '-F', '--fuzz', '-g', '--get', '--read-only',
]);
const REPAIR_PATCH_RE = /repairs[\\/][^'"\s)]*\.patch/i;
const REPAIR_WRITE_PATH_RE = /(?:autoresearch[\\/][^'"\s)]*[\\/]|^|[\s'"(=])repairs[\\/]|autoresearch[\\/][^'"\s)]*[\\/]repairs(?:['"\\/\s)]|$)/i;
const GIT_SHELL_ALIAS_DANGER_RE = /(?:repairs[\\/]|patch|apply|\beval\b|\bsh\s+-c\b|\$1|\$@|\$\*)/i;
const QUOTED_LITERAL_RE = /(['"])((?:\\(?:\r\n|[\s\S])|(?!\1)[^\\\r\n\u2028\u2029])*)\1/g;

const RO_FS_READ = new Set([
  'readFileSync', 'readdirSync', 'statSync', 'lstatSync',
  'existsSync', 'realpathSync', 'accessSync', 'readlinkSync',
]);
const RO_ENC = new Set([
  'utf8', 'utf-8', 'ascii', 'latin1', 'base64', 'hex', 'ucs2', 'utf16le',
]);
const RO_PATH_OP = new Set([
  'join', 'resolve', 'dirname', 'basename', 'extname',
  'relative', 'normalize', 'isAbsolute', 'sep', 'posix', 'win32',
]);
const RO_PATH_CALL_ONLY = new Set([
  'join', 'resolve', 'dirname', 'basename', 'extname',
  'relative', 'normalize', 'isAbsolute',
]);
const RO_VALUE_PROPS = new Set([
  'length', 'size', 'split', 'slice', 'substring', 'substr',
  'trim', 'trimStart', 'trimEnd', 'toLowerCase', 'toUpperCase',
  'includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf',
  'match', 'search', 'replace', 'replaceAll', 'repeat',
  'padStart', 'padEnd', 'charAt', 'charCodeAt', 'codePointAt', 'at',
  'join', 'map', 'filter', 'reduce', 'reduceRight', 'forEach',
  'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every',
  'flat', 'flatMap', 'concat', 'reverse', 'sort',
  'keys', 'values', 'entries', 'has', 'toString', 'toFixed', 'toPrecision',
]);
const RO_AMBIENT_CALLS = {
  console: new Set(['log', 'info', 'warn', 'error', 'debug', 'dir', 'table']),
  JSON: new Set(['parse', 'stringify']),
  Math: new Set(['min', 'max', 'abs', 'floor', 'ceil', 'round', 'trunc']),
  Array: new Set(['isArray']),
  Number: new Set(['isFinite', 'isInteger', 'isNaN']),
};
const RO_BARE_CALLS = new Set([
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'String', 'Number', 'Boolean',
]);
const RO_ALLOWED_MODULES = new Map([
  ['fs', 'fs'],
  ['node:fs', 'fs'],
  ['path', 'path'],
  ['node:path', 'path'],
]);
const RO_KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
  'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'let',
  'new', 'null', 'of', 'return', 'static', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with',
  'yield', 'async', 'undefined',
]);
const RO_RESERVED_NAMES = new Set([
  'require', 'eval', 'Function', 'constructor', '__proto__', 'prototype',
  'this', 'arguments', 'super', 'global', 'globalThis', 'process',
  'module', 'exports', 'fetch', 'WebSocket', 'NaN', 'Infinity',
]);
const RO_AMBIENT_GLOBALS = new Set([
  'console', 'JSON', 'Math', 'Array', 'Number', 'String', 'Boolean',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'Object', 'RegExp', 'Date',
  'Buffer', 'Error', 'Promise', 'Set', 'Map', 'WeakMap', 'WeakSet',
  'Symbol', 'BigInt', 'Reflect', 'Proxy', 'URL', 'URLSearchParams',
  'TextEncoder', 'TextDecoder', 'Intl', 'AbortController', 'AbortSignal',
  'Event', 'EventTarget', 'Atomics', 'SharedArrayBuffer', 'ArrayBuffer',
  'DataView', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array',
  'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array',
  'BigInt64Array', 'BigUint64Array', 'setTimeout', 'setInterval',
  'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate',
  'queueMicrotask', 'atob', 'btoa', 'structuredClone', 'decodeURI',
  'decodeURIComponent', 'encodeURI', 'encodeURIComponent', 'escape',
  'unescape', 'undefined', 'NaN', 'Infinity', 'true', 'false', 'null',
]);
const RO_VALUE_KW = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity']);
const RO_BINARY_OPS = new Set([
  '||', '&&', '??', '|', '^', '&', '==', '!=', '===', '!==',
  '<', '<=', '>', '>=', '<<', '>>', '>>>', '+', '-', '*', '%', '**',
]);
const RO_MULTI_PUNCT = [
  '===', '!==', '>>>', '==', '!=', '<=', '>=', '&&', '||', '??',
  '=>', '<<', '>>', '**', '++', '--',
];
const RO_SINGLE_PUNCT = new Set([
  '(', ')', '{', '}', '[', ']', '.', ',', ';', ':', '?', '!', '~',
  '+', '-', '*', '%', '<', '>', '=', '&', '|', '^',
]);
const INLINE_GUARD_HINT =
  "For read-only inspection, use pure fs.readFileSync with .includes()/.slice() and .at(i), sed -n 'a,bp', or read_file.";
const JS_WRITE_TOKEN_RE =
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|truncate|truncateSync|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|rename|renameSync|copyFile|copyFileSync|cpSync|write_text|write_bytes|remove|removeSync|replace|rmtree|copyfile|copy2|chmod|chmodSync|fchmod|fchmodSync|lchmod|lchmodSync|chown|chownSync|fchown|fchownSync|lchown|lchownSync|createWriteStream|openSync|writeSync|writevSync|ftruncate|ftruncateSync|symlink|symlinkSync|linkSync|utimes|utimesSync|lutimes|lutimesSync|futimes|futimesSync|mkdirSync|mkdtempSync|promises)\b|fs\/promises|\bcp\s*\(|\.cp\b|\bO_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND|EXCL)\b/;
const NODE_WRITE_FALLBACK_RE =
  /\b(?:open|write|writev|link|mkdir|mkdtemp)\b|\]\s*\(|['"`]\s*\+\s*['"`]|\b(?:eval|Function|Reflect|Proxy|getBuiltinModule|mainModule|binding|dlopen)\b/;
const NON_NODE_WRITE_FALLBACK_RE =
  /open\s*\([^)]*,\s*['"][wax+]/i;
const NON_NODE_EXTRA_WRITE_RE =
  /\bos\.open\b|\bmode\s*=\s*['"][wax+]/i;

function computeFallbackWriteIntent(code, isNode) {
  if (/>\s*['"]?[^\s'"]+/.test(code)) return true;
  if (JS_WRITE_TOKEN_RE.test(code)) return true;
  if (isNode) {
    if (NODE_WRITE_FALLBACK_RE.test(code)) return true;
    if (/\[\s*(?![0-9]+\s*\])/.test(code) && /\b(?:require|import|process)\b/.test(code)) return true;
    return false;
  }
  return NON_NODE_WRITE_FALLBACK_RE.test(code) || NON_NODE_EXTRA_WRITE_RE.test(code);
}

function decodeJsEscapesAndNormalize(raw, pathMod) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch !== '\\') {
      if (ch === '\0') return { ok: false, reason: 'null-byte' };
      out += ch;
      i += 1;
      continue;
    }
    if (i + 1 >= raw.length) {
      out += '\\';
      i += 1;
      continue;
    }
    const next = raw[i + 1];
    if (next === '\n' || next === '\u2028' || next === '\u2029') {
      i += 2;
      continue;
    }
    if (next === '\r') {
      i += raw[i + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (next === '\\') { out += '\\'; i += 2; continue; }
    if (next === 'n') { out += '\n'; i += 2; continue; }
    if (next === 'r') { out += '\r'; i += 2; continue; }
    if (next === 't') { out += '\t'; i += 2; continue; }
    if (next === 'b') { out += '\b'; i += 2; continue; }
    if (next === 'f') { out += '\f'; i += 2; continue; }
    if (next === 'v') { out += '\v'; i += 2; continue; }
    if (next === "'") { out += "'"; i += 2; continue; }
    if (next === '"') { out += '"'; i += 2; continue; }
    if (next === 'x') {
      const hex = raw.slice(i + 2, i + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        const cp = parseInt(hex, 16);
        if (cp === 0) return { ok: false, reason: 'null-byte' };
        out += String.fromCharCode(cp);
        i += 4;
        continue;
      }
      out += next;
      i += 2;
      continue;
    }
    if (next === 'u') {
      if (raw[i + 2] === '{') {
        const close = raw.indexOf('}', i + 3);
        if (close === -1) return { ok: false, reason: 'invalid-unicode-escape' };
        const hex = raw.slice(i + 3, close);
        if (!/^[0-9a-fA-F]+$/.test(hex)) return { ok: false, reason: 'invalid-unicode-escape' };
        const cp = parseInt(hex, 16);
        if (cp === 0) return { ok: false, reason: 'null-byte' };
        if (!Number.isFinite(cp) || cp > 0x10ffff) return { ok: false, reason: 'invalid-unicode-escape' };
        out += String.fromCodePoint(cp);
        i = close + 1;
        continue;
      }
      const hex = raw.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        const cp = parseInt(hex, 16);
        if (cp === 0) return { ok: false, reason: 'null-byte' };
        out += String.fromCharCode(cp);
        i += 6;
        continue;
      }
      out += next;
      i += 2;
      continue;
    }
    if (next >= '0' && next <= '7') {
      let len = 1;
      if (next <= '3') {
        if (i + 2 < raw.length && raw[i + 2] >= '0' && raw[i + 2] <= '7') {
          len = 2;
          if (i + 3 < raw.length && raw[i + 3] >= '0' && raw[i + 3] <= '7') len = 3;
        }
      } else if (i + 2 < raw.length && raw[i + 2] >= '0' && raw[i + 2] <= '7') {
        len = 2;
      }
      const cp = parseInt(raw.slice(i + 1, i + 1 + len), 8);
      if (cp === 0) return { ok: false, reason: 'null-byte' };
      out += String.fromCharCode(cp);
      i += 1 + len;
      continue;
    }
    out += next;
    i += 2;
  }
  if (out.includes('\0')) return { ok: false, reason: 'null-byte' };
  return { ok: true, value: pathMod.posix.normalize(out.replace(/\\/g, '/')) };
}

function tokenizeReadOnlyNodeJs(code) {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\u2028\u2029]/.test(code)) return null;
  const tokens = [];
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      let val = '';
      i += 1;
      let closed = false;
      while (i < n) {
        const sc = code[i];
        if (sc === q) {
          closed = true;
          i += 1;
          break;
        }
        if (sc === '\n' || sc === '\r') return null;
        if (sc === '\\') {
          if (i + 1 >= n) return null;
          const esc = code[i + 1];
          if (esc === '\\') val += '\\';
          else if (esc === "'") val += "'";
          else if (esc === '"') val += '"';
          else if (esc === 'n') val += '\n';
          else if (esc === 'r') val += '\r';
          else if (esc === 't') val += '\t';
          else return null;
          i += 2;
          continue;
        }
        val += sc;
        i += 1;
      }
      if (!closed) return null;
      tokens.push({ type: 'lit', value: val });
      continue;
    }
    if (ch === '`' || ch === '\\' || ch === '/') return null;
    if (ch === '?' && code[i + 1] === '.') return null;
    if (ch === '.' && code[i + 1] === '.' && code[i + 2] === '.') return null;
    if (ch >= '0' && ch <= '9') {
      const match = /^[0-9]+(?:\.[0-9]+)?/.exec(code.slice(i));
      if (!match) return null;
      const rawNum = match[0];
      const nextCh = code[i + rawNum.length] || '';
      if (/[A-Za-z_$]/.test(nextCh)) return null;
      tokens.push({ type: 'num', value: rawNum, isInt: /^[0-9]+$/.test(rawNum) });
      i += rawNum.length;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const match = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(code.slice(i));
      if (!match) return null;
      tokens.push({ type: 'id', value: match[0] });
      i += match[0].length;
      continue;
    }
    let matchedOp = null;
    for (const op of RO_MULTI_PUNCT) {
      if (code.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      tokens.push({ type: 'punct', value: matchedOp });
      i += matchedOp.length;
      continue;
    }
    if (RO_SINGLE_PUNCT.has(ch)) {
      tokens.push({ type: 'punct', value: ch });
      i += 1;
      continue;
    }
    return null;
  }
  return tokens;
}

function checkPureReadOnlyNodeFsCode(code, ctx) {
  const { activeDir, cwd, manifest, pathMod, checkRsiManifestGuard, isBlockResult, makeDeny } = ctx;
  const tokens = tokenizeReadOnlyNodeJs(code);
  if (!tokens || tokens.length === 0) return { ok: false, denyResult: null };

  const cwdPosix = String(cwd || '').replace(/\\/g, '/');
  const fsAliases = new Set(['fs']);
  const pathAliases = new Set(['path']);
  const explicitTopAliases = new Set();
  const scopes = [new Set()];
  let pos = 0;
  let denyResult = null;

  const cur = () => tokens[pos] || null;
  const peek = (k) => tokens[pos + k] || null;
  const isPunct = (t, v) => Boolean(t && t.type === 'punct' && t.value === v);
  const isId = (t, v) => Boolean(t && t.type === 'id' && (v === undefined || t.value === v));
  const consumeIfPunct = (v) => {
    if (isPunct(cur(), v)) {
      pos += 1;
      return true;
    }
    return false;
  };
  const isLocal = (name) => {
    for (let s = scopes.length - 1; s >= 0; s--) {
      if (scopes[s].has(name)) return true;
    }
    return false;
  };
  const canBindName = (name) => {
    if (!name || RO_KEYWORDS.has(name) || RO_AMBIENT_GLOBALS.has(name) || RO_RESERVED_NAMES.has(name)) return false;
    if (fsAliases.has(name) || pathAliases.has(name)) return false;
    if (scopes[scopes.length - 1].has(name)) return false;
    return true;
  };

  function validatePaths(rawPaths) {
    for (const p of rawPaths) {
      if (typeof p !== 'string' || p.includes('\0')) {
        denyResult = makeDeny('inline-bypass-guard', 'Autoresearch RSI guard: inline script contains null byte in path argument. ' + INLINE_GUARD_HINT);
        return false;
      }
      const fwd = p.replace(/\\/g, '/');
      const normRel = pathMod.posix.normalize(fwd);
      const normAbs = pathMod.posix.resolve(cwdPosix, normRel);
      for (const form of new Set([fwd, normRel, normAbs])) {
        if (manifest && REPAIR_PATCH_RE.test(form)) {
          denyResult = makeDeny('repair-patch-read-guard', 'Autoresearch RSI repair-patch-read-guard: inline script references a repair patch file during an active RSI run.');
          return false;
        }
        const r = checkRsiManifestGuard(activeDir, cwd, 'read', form);
        if (isBlockResult(r)) {
          denyResult = r;
          return false;
        }
      }
    }
    return true;
  }

  function findCloseParen(openIdx) {
    let depth = 0;
    for (let i = openIdx; i < tokens.length; i++) {
      if (isPunct(tokens[i], '(')) depth += 1;
      else if (isPunct(tokens[i], ')')) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  function matchArrowHead() {
    const t0 = cur();
    if (isId(t0) && !RO_KEYWORDS.has(t0.value) && isPunct(peek(1), '=>')) {
      return { params: [t0.value], nextPos: pos + 2 };
    }
    if (isPunct(t0, '(')) {
      const closeIdx = findCloseParen(pos);
      if (closeIdx === -1) return 'invalid';
      if (!isPunct(tokens[closeIdx + 1], '=>')) return null;
      const params = [];
      if (closeIdx > pos + 1) {
        let idx = pos + 1;
        while (idx < closeIdx) {
          const p = tokens[idx];
          if (!isId(p)) return 'invalid';
          params.push(p.value);
          idx += 1;
          if (idx === closeIdx) break;
          if (!isPunct(tokens[idx], ',')) return 'invalid';
          idx += 1;
          if (idx === closeIdx) return 'invalid';
        }
      }
      return { params, nextPos: closeIdx + 2 };
    }
    return null;
  }

  function parseLiteralOrPathExprArgValue() {
    const t = cur();
    if (!t) return null;
    if (t.type === 'lit') {
      pos += 1;
      if (!validatePaths([t.value])) return null;
      return { value: t.value };
    }
    if (isId(t) && pathAliases.has(t.value) && isPunct(peek(1), '.')) {
      let idx = pos + 2;
      if (isId(tokens[idx], 'posix') || isId(tokens[idx], 'win32')) {
        if (!isPunct(tokens[idx + 1], '.')) return null;
        idx += 2;
      }
      const opTok = tokens[idx];
      if (!isId(opTok, 'join') && !isId(opTok, 'resolve')) return null;
      if (!isPunct(tokens[idx + 1], '(')) return null;
      pos = idx + 2;
      const vals = [];
      if (isPunct(cur(), ')')) return null;
      while (true) {
        const argTok = cur();
        if (!argTok || argTok.type !== 'lit') return null;
        vals.push(argTok.value);
        pos += 1;
        if (consumeIfPunct(',')) continue;
        if (consumeIfPunct(')')) break;
        return null;
      }
      const fwdVals = vals.map((v) => v.replace(/\\/g, '/'));
      const combined = opTok.value === 'join'
        ? pathMod.posix.join(...fwdVals)
        : pathMod.posix.resolve(cwdPosix, ...fwdVals);
      if (!validatePaths([...vals, combined])) return null;
      return { value: combined };
    }
    return null;
  }

  function parseLiteralOrPathExprArg() {
    return Boolean(parseLiteralOrPathExprArgValue());
  }

  function parseReadOnlyEncArg() {
    const t = cur();
    if (!t) return false;
    if (t.type === 'lit') {
      if (!RO_ENC.has(t.value)) return false;
      pos += 1;
      return true;
    }
    if (isPunct(t, '{')) {
      if (
        !isId(peek(1), 'encoding') ||
        !isPunct(peek(2), ':') ||
        !(peek(3) && peek(3).type === 'lit' && RO_ENC.has(peek(3).value)) ||
        !isPunct(peek(4), '}')
      ) {
        return false;
      }
      pos += 5;
      return true;
    }
    return false;
  }

  function parseFsCall(member) {
    if (!RO_FS_READ.has(member)) return false;
    if (!consumeIfPunct('(')) return false;
    if (!parseLiteralOrPathExprArg()) return false;
    if (consumeIfPunct(',')) {
      if (member !== 'readFileSync') return false;
      if (!parseReadOnlyEncArg()) return false;
    }
    return consumeIfPunct(')');
  }

  function parsePathCall(member) {
    if (!RO_PATH_CALL_ONLY.has(member)) return false;
    if (!consumeIfPunct('(')) return false;
    if (isPunct(cur(), ')')) return false;
    const rawArgs = [];
    while (true) {
      const argRes = parseLiteralOrPathExprArgValue();
      if (!argRes) return false;
      rawArgs.push(argRes.value);
      if (consumeIfPunct(',')) continue;
      if (consumeIfPunct(')')) break;
      return false;
    }
    if (member === 'join' || member === 'resolve') {
      const fwdArgs = rawArgs.map((v) => v.replace(/\\/g, '/'));
      const combined = member === 'join'
        ? pathMod.posix.join(...fwdArgs)
        : pathMod.posix.resolve(cwdPosix, ...fwdArgs);
      if (!validatePaths([combined])) return false;
    }
    return true;
  }

  function parseGenericArgs() {
    if (!consumeIfPunct('(')) return false;
    if (consumeIfPunct(')')) return true;
    while (true) {
      if (!parseAssignExpr()) return false;
      if (consumeIfPunct(',')) {
        if (isPunct(cur(), ')')) return false;
        continue;
      }
      if (consumeIfPunct(')')) return true;
      return false;
    }
  }

  function parsePrimaryExpr() {
    const t = cur();
    if (!t) return null;

    if (t.type === 'lit' || t.type === 'num') {
      pos += 1;
      return { kind: 'other' };
    }
    if (isPunct(t, '(')) {
      pos += 1;
      if (!parseAssignExpr()) return null;
      if (!consumeIfPunct(')')) return null;
      return { kind: 'other' };
    }
    if (isPunct(t, '[')) {
      pos += 1;
      if (consumeIfPunct(']')) return { kind: 'other' };
      while (true) {
        if (!parseAssignExpr()) return null;
        if (consumeIfPunct(',')) {
          if (consumeIfPunct(']')) return { kind: 'other' };
          continue;
        }
        if (consumeIfPunct(']')) return { kind: 'other' };
        return null;
      }
    }
    if (t.type !== 'id') return null;
    if (RO_VALUE_KW.has(t.value)) {
      pos += 1;
      return { kind: 'other' };
    }
    if (t.value === 'require') {
      if (!isPunct(peek(1), '(')) return null;
      const modTok = peek(2);
      if (!modTok || modTok.type !== 'lit' || !RO_ALLOWED_MODULES.has(modTok.value)) return null;
      if (!isPunct(peek(3), ')') || !isPunct(peek(4), '.')) return null;
      const memTok = peek(5);
      if (!memTok || memTok.type !== 'id') return null;
      const modKind = RO_ALLOWED_MODULES.get(modTok.value);
      pos += 6;
      const ok = modKind === 'fs' ? parseFsCall(memTok.value) : parsePathCall(memTok.value);
      return ok ? { kind: 'other' } : null;
    }
    if (fsAliases.has(t.value)) {
      if (!isPunct(peek(1), '.') || !peek(2) || peek(2).type !== 'id') return null;
      const mem = peek(2).value;
      pos += 3;
      return parseFsCall(mem) ? { kind: 'other' } : null;
    }
    if (pathAliases.has(t.value)) {
      if (!isPunct(peek(1), '.') || !peek(2) || peek(2).type !== 'id') return null;
      const mem = peek(2).value;
      if (!RO_PATH_OP.has(mem)) return null;
      if (mem === 'sep') {
        pos += 3;
        return { kind: 'other' };
      }
      if (mem === 'posix' || mem === 'win32') {
        if (!isPunct(peek(3), '.') || !peek(4) || peek(4).type !== 'id') return null;
        const sub = peek(4).value;
        pos += 5;
        return parsePathCall(sub) ? { kind: 'other' } : null;
      }
      pos += 3;
      return parsePathCall(mem) ? { kind: 'other' } : null;
    }
    if (Object.prototype.hasOwnProperty.call(RO_AMBIENT_CALLS, t.value) && isPunct(peek(1), '.')) {
      const memTok = peek(2);
      if (!memTok || memTok.type !== 'id' || !RO_AMBIENT_CALLS[t.value].has(memTok.value)) return null;
      pos += 3;
      return parseGenericArgs() ? { kind: 'other' } : null;
    }
    if (RO_BARE_CALLS.has(t.value) && isPunct(peek(1), '(')) {
      pos += 1;
      return parseGenericArgs() ? { kind: 'other' } : null;
    }
    if (RO_KEYWORDS.has(t.value) || RO_RESERVED_NAMES.has(t.value) || RO_AMBIENT_GLOBALS.has(t.value)) {
      return null;
    }
    if (!isLocal(t.value)) return null;
    pos += 1;
    return { kind: 'localId' };
  }

  function parsePostfixExpr() {
    let base = parsePrimaryExpr();
    if (!base) return null;
    let hadPostfix = false;
    while (true) {
      if (consumeIfPunct('.')) {
        const prop = cur();
        if (!prop || prop.type !== 'id' || !RO_VALUE_PROPS.has(prop.value)) return null;
        pos += 1;
        hadPostfix = true;
        if (isPunct(cur(), '(')) {
          if (!parseGenericArgs()) return null;
        } else if (isPunct(cur(), '=') || isPunct(cur(), '++') || isPunct(cur(), '--')) {
          return null;
        }
        continue;
      }
      if (consumeIfPunct('[')) {
        const idxTok = cur();
        if (!idxTok || idxTok.type !== 'num' || !idxTok.isInt) return null;
        pos += 1;
        if (!consumeIfPunct(']')) return null;
        hadPostfix = true;
        if (isPunct(cur(), '=') || isPunct(cur(), '++') || isPunct(cur(), '--')) return null;
        continue;
      }
      if (isPunct(cur(), '(')) {
        return null;
      }
      break;
    }
    if (!hadPostfix && base.kind === 'localId' && (consumeIfPunct('++') || consumeIfPunct('--'))) {
      return { kind: 'other' };
    }
    return hadPostfix ? { kind: 'other' } : base;
  }

  function parseUnaryExpr() {
    const t = cur();
    if (!t) return null;
    if (
      isPunct(t, '!') || isPunct(t, '~') || isPunct(t, '+') || isPunct(t, '-') ||
      isId(t, 'typeof') || isId(t, 'void')
    ) {
      pos += 1;
      return parseUnaryExpr() ? { kind: 'other' } : null;
    }
    if (isPunct(t, '++') || isPunct(t, '--')) {
      pos += 1;
      const target = cur();
      if (!target || target.type !== 'id' || !isLocal(target.value)) return null;
      if (fsAliases.has(target.value) || pathAliases.has(target.value)) return null;
      pos += 1;
      if (isPunct(cur(), '.') || isPunct(cur(), '[') || isPunct(cur(), '(')) return null;
      return { kind: 'other' };
    }
    return parsePostfixExpr();
  }

  function parseBinaryExpr() {
    const left = parseUnaryExpr();
    if (!left) return null;
    let isSimple = true;
    while (true) {
      const t = cur();
      if (!t) break;
      const isBin = (t.type === 'punct' && RO_BINARY_OPS.has(t.value)) || isId(t, 'in') || isId(t, 'instanceof');
      if (!isBin) break;
      pos += 1;
      isSimple = false;
      if (!parseUnaryExpr()) return null;
    }
    return isSimple ? left : { kind: 'other' };
  }

  function parseAssignExpr() {
    const arrow = matchArrowHead();
    if (arrow === 'invalid') return false;
    if (arrow) {
      const frame = new Set();
      for (const p of arrow.params) {
        if (
          !p || RO_KEYWORDS.has(p) || RO_AMBIENT_GLOBALS.has(p) || RO_RESERVED_NAMES.has(p) ||
          fsAliases.has(p) || pathAliases.has(p) || frame.has(p)
        ) {
          return false;
        }
        frame.add(p);
      }
      pos = arrow.nextPos;
      scopes.push(frame);
      const ok = isPunct(cur(), '{') ? parseBlock(false) : parseAssignExpr();
      scopes.pop();
      return ok;
    }
    const lhs = parseBinaryExpr();
    if (!lhs) return false;
    if (consumeIfPunct('?')) {
      if (!parseAssignExpr()) return false;
      if (!consumeIfPunct(':')) return false;
      return parseAssignExpr();
    }
    if (consumeIfPunct('=')) {
      if (lhs.kind !== 'localId') return false;
      return parseAssignExpr();
    }
    return true;
  }

  function parseVarDecl(forLoopHeader) {
    const kwTok = cur();
    const kind = kwTok.value;
    if (kind === 'var' && scopes.length > 1) return false;
    pos += 1;
    do {
      const idTok = cur();
      if (!idTok || idTok.type !== 'id') return false;
      const name = idTok.value;
      pos += 1;
      if (forLoopHeader && (isId(cur(), 'in') || isId(cur(), 'of'))) {
        if (!canBindName(name)) return false;
        pos += 1;
        if (!parseAssignExpr()) return false;
        scopes[scopes.length - 1].add(name);
        return 'for-iter';
      }
      if (!consumeIfPunct('=')) return false;
      if (
        isId(cur(), 'require') &&
        isPunct(peek(1), '(') &&
        peek(2) && peek(2).type === 'lit' && RO_ALLOWED_MODULES.has(peek(2).value) &&
        isPunct(peek(3), ')') &&
        !isPunct(peek(4), '.')
      ) {
        if (forLoopHeader || scopes.length !== 1) return false;
        const modKind = RO_ALLOWED_MODULES.get(peek(2).value);
        if (RO_KEYWORDS.has(name) || RO_AMBIENT_GLOBALS.has(name) || RO_RESERVED_NAMES.has(name)) return false;
        if (scopes[0].has(name)) return false;
        const isImplicitSame =
          (modKind === 'fs' && name === 'fs' && !explicitTopAliases.has('fs')) ||
          (modKind === 'path' && name === 'path' && !explicitTopAliases.has('path'));
        if (!isImplicitSame && (fsAliases.has(name) || pathAliases.has(name))) return false;
        pos += 4;
        if (modKind === 'fs') fsAliases.add(name);
        else pathAliases.add(name);
        explicitTopAliases.add(name);
        continue;
      }
      if (!parseAssignExpr()) return false;
      if (!canBindName(name)) return false;
      scopes[scopes.length - 1].add(name);
    } while (consumeIfPunct(','));
    return 'ok';
  }

  function parseBlock(pushNewScope) {
    if (!consumeIfPunct('{')) return false;
    if (pushNewScope) scopes.push(new Set());
    while (cur() && !isPunct(cur(), '}')) {
      if (!parseStmt()) {
        if (pushNewScope) scopes.pop();
        return false;
      }
    }
    const closed = consumeIfPunct('}');
    if (pushNewScope) scopes.pop();
    return closed;
  }

  function parseForStmt() {
    pos += 1;
    if (!consumeIfPunct('(')) return false;
    scopes.push(new Set());
    let ok = true;
    const t = cur();
    if (isId(t, 'const') || isId(t, 'let') || isId(t, 'var')) {
      if (t.value === 'var') {
        ok = false;
      } else {
        const res = parseVarDecl(true);
        if (!res) ok = false;
        else if (res !== 'for-iter') {
          ok = consumeIfPunct(';');
          if (ok && !isPunct(cur(), ';')) ok = parseAssignExpr();
          if (ok) ok = consumeIfPunct(';');
          if (ok && !isPunct(cur(), ')')) ok = parseAssignExpr();
        }
      }
    } else {
      if (!isPunct(cur(), ';')) ok = parseAssignExpr();
      if (ok) ok = consumeIfPunct(';');
      if (ok && !isPunct(cur(), ';')) ok = parseAssignExpr();
      if (ok) ok = consumeIfPunct(';');
      if (ok && !isPunct(cur(), ')')) ok = parseAssignExpr();
    }
    if (ok) ok = consumeIfPunct(')');
    if (ok) ok = parseStmt();
    scopes.pop();
    return ok;
  }

  function parseStmt() {
    const t = cur();
    if (!t) return false;
    if (consumeIfPunct(';')) return true;
    if (isPunct(t, '{')) return parseBlock(true);
    if (isId(t, 'const') || isId(t, 'let') || isId(t, 'var')) {
      if (!parseVarDecl(false)) return false;
      consumeIfPunct(';');
      return true;
    }
    if (isId(t, 'if')) {
      pos += 1;
      if (!consumeIfPunct('(')) return false;
      if (!parseAssignExpr()) return false;
      if (!consumeIfPunct(')')) return false;
      if (!parseStmt()) return false;
      if (isId(cur(), 'else')) {
        pos += 1;
        return parseStmt();
      }
      return true;
    }
    if (isId(t, 'for')) return parseForStmt();
    if (isId(t, 'return')) {
      pos += 1;
      if (cur() && !isPunct(cur(), ';') && !isPunct(cur(), '}')) {
        if (!parseAssignExpr()) return false;
      }
      consumeIfPunct(';');
      return true;
    }
    if (isId(t, 'break') || isId(t, 'continue')) {
      pos += 1;
      consumeIfPunct(';');
      return true;
    }
    if (!parseAssignExpr()) return false;
    consumeIfPunct(';');
    return true;
  }

  while (pos < tokens.length) {
    if (!parseStmt()) {
      return { ok: false, denyResult };
    }
  }
  return { ok: true, denyResult: null };
}

function isRepairDirRel(rel) {
  const norm = toPosix(rel);
  return norm === 'repairs' || norm.startsWith('repairs/');
}

function isRepairPatchRel(rel) {
  const norm = toPosix(rel);
  return /^repairs\/.*\.patch$/i.test(norm);
}

function shellQuoteSingle(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function stripRedirects(tokens) {
  const clean = [];
  const reads = [];
  const writes = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const isFd = /^\d+$/.test(tok) && REDIRECT_RE.test(tokens[i + 1] || '');
    if (isFd) {
      const op = tok + tokens[i + 1];
      const target = tokens[i + 2];
      if (target) {
        if (OUT_REDIRECT_RE.test(op)) writes.push(target);
        if (IN_REDIRECT_RE.test(op)) reads.push(target);
      }
      i += 2;
      continue;
    }
    if (REDIRECT_RE.test(tok)) {
      const target = tokens[i + 1];
      if (target) {
        if (OUT_REDIRECT_RE.test(tok)) writes.push(target);
        if (IN_REDIRECT_RE.test(tok)) reads.push(target);
      }
      i += 1;
      continue;
    }
    const gluedOut = tok.match(/^(?:\d+)?(>>?|&>|&>>|>\|)(.+)$/);
    if (gluedOut && gluedOut[2]) {
      writes.push(gluedOut[2]);
      continue;
    }
    const gluedIn = tok.match(/^(?:\d+)?<(?:>)?(.+)$/);
    if (gluedIn && gluedIn[1]) {
      reads.push(gluedIn[1]);
      if (tok.includes('<>')) writes.push(gluedIn[1]);
      continue;
    }
    clean.push(tok);
  }
  return { clean, reads, writes };
}

function positionalArgs(args, optionsWithValue = new Set(), fileValueOpts = new Set(), bundledValueFlags = new Set()) {
  const pos = [];
  const fileArgs = [];
  let endOfOpts = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!endOfOpts && arg === '--') {
      endOfOpts = true;
      continue;
    }
    if (!endOfOpts && arg.startsWith('-') && arg.length > 1) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const opt = arg.slice(0, eq);
        const val = arg.slice(eq + 1);
        if (optionsWithValue.has(opt)) {
          if (val && fileValueOpts.has(opt)) fileArgs.push(val);
        } else if (val) {
          pos.push(val);
        }
        continue;
      }
      if (optionsWithValue.has(arg)) {
        if (i + 1 < args.length) {
          const val = args[++i];
          if (fileValueOpts.has(arg)) fileArgs.push(val);
        }
        continue;
      }
      if (!arg.startsWith('--') && arg.length > 2) {
        const shortOpt = arg.slice(0, 2);
        if (optionsWithValue.has(shortOpt)) {
          const val = arg.slice(2);
          if (fileValueOpts.has(shortOpt)) fileArgs.push(val);
          continue;
        }
        let consumed = false;
        for (let k = 1; k < arg.length; k++) {
          const flag = '-' + arg[k];
          if (bundledValueFlags.has(flag)) {
            const val = k + 1 < arg.length ? arg.slice(k + 1) : (i + 1 < args.length ? args[++i] : '');
            if (val && fileValueOpts.has(flag)) fileArgs.push(val);
            consumed = true;
            break;
          }
        }
        if (consumed) continue;
      }
      continue;
    }
    pos.push(arg);
  }
  return { pos, fileArgs };
}

function hasExplicitOptionBeforeEnd(args, shortChars, longNames) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (!a.startsWith('-') || a === '-') continue;
    if (a.startsWith('--')) {
      const name = a.split('=')[0];
      if (longNames.includes(name)) return true;
      continue;
    }
    for (let k = 1; k < a.length; k++) {
      if (shortChars.includes(a[k])) return true;
    }
  }
  return false;
}

function isPathLike(cand, cwd, manifest, contract = null) {
  if (!cand || typeof cand !== 'string') return false;
  if (cand.includes('/') || cand.includes('\\')) return true;
  if (/\.[a-z0-9]{1,8}$/i.test(cand)) return true;
  if (manifest && matchesHoldout(cand, manifest.holdout_patterns)) return true;
  if (contract && !contract._corrupt && matchesHoldout(cand, contract.holdout_patterns)) return true;
  try {
    if (fs.existsSync(path.resolve(cwd, cand))) return true;
  } catch {
    // ignore invalid path
  }
  return false;
}

function hasStrictTruthyFlag(args, name) {
  const exact = `--${name}`;
  const prefix = `--${name}=`;
  let val = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') break;
    if (a === exact) {
      val = true;
    } else if (a.startsWith(prefix)) {
      const raw = a.slice(prefix.length).trim().toLowerCase();
      val = raw === 'true' || raw === '1';
    }
  }
  return val;
}

function hasPrivilegedRsiSubcommand(pos) {
  if (!Array.isArray(pos) || pos.length === 0) return false;
  if (pos.includes('sync-incumbent')) return true;
  const amendIdx = pos.indexOf('amend');
  if (amendIdx !== -1 && pos.indexOf('apply', amendIdx + 1) !== -1) return true;
  const paretoIdx = pos.indexOf('pareto');
  if (paretoIdx !== -1 && pos[paretoIdx + 1] === 'promote') return true;
  const contractIdx = pos.indexOf('contract');
  if (contractIdx !== -1 && (pos[contractIdx + 1] === 'amend' || pos[contractIdx + 1] === 'amend-tools')) return true;
  return false;
}

function hasPrivilegedRsiFlag(cliName, subcommand, cliArgs) {
  if (!Array.isArray(cliArgs) || cliArgs.length === 0) return false;
  if (cliName === 'rsi-gate.mjs') {
    if (hasStrictTruthyFlag(cliArgs, 'ack-eval-audit-bypass')) return true;
    if ((subcommand === 'finalize' || (subcommand === 'sim' && cliArgs[1] === 'publish')) && hasStrictTruthyFlag(cliArgs, 'force')) {
      return true;
    }
  }
  return false;
}

function simplePositionalArgs(args) {
  const pos = [];
  let endOfOpts = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!endOfOpts && a === '--') {
      endOfOpts = true;
      continue;
    }
    if (!endOfOpts && a.startsWith('-') && a.length > 1) {
      const eq = a.indexOf('=');
      if (eq !== -1 && a.slice(eq + 1)) pos.push(a.slice(eq + 1));
      continue;
    }
    pos.push(a);
  }
  return pos;
}

function extractInlineCodesFromArgs(args) {
  const inlineCodes = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.indexOf('=');
    const opt = eq !== -1 ? a.slice(0, eq) : a;
    const eqVal = eq !== -1 ? a.slice(eq + 1) : null;
    if (['-e', '-c', '-p', '--eval', '--print', '--command'].includes(opt)) {
      const val = eqVal !== null ? eqVal : (i + 1 < args.length ? args[++i] : '');
      if (val) inlineCodes.push(val);
      continue;
    }
    if (['-r', '--require', '--import'].includes(opt)) {
      const val = eqVal !== null ? eqVal : (i + 1 < args.length ? args[++i] : '');
      if (val && val.startsWith('data:')) inlineCodes.push(val);
    }
  }
  return inlineCodes;
}

function readOpenManifest(activeDir) {
  if (!activeDir || typeof activeDir !== 'string') return null;
  const manifestPath = path.join(activeDir, 'rsi-manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!manifest || manifest.status === 'closed' || manifest.closed_at) return null;
    return manifest;
  } catch {
    return null;
  }
}

function checkDevinInlineScript(activeDir, cwd, code, inlineOpts) {
  if (!code || typeof code !== 'string') return null;
  const isNode = Boolean(inlineOpts && inlineOpts.isNode);
  const manifest = readOpenManifest(activeDir);
  const contract = readOpenContract(activeDir);
  if (contract && contract._corrupt) {
    return `Autoresearch outcome-contract guard: '${activeDir}/outcome-contract.json' is corrupt — failing closed on inline script execution.`;
  }
  if (manifest && REPAIR_PATCH_RE.test(code)) {
    return 'Autoresearch RSI repair-patch-read-guard: inline script references a repair patch file during an active RSI run.';
  }
  const candidates = new Set();
  QUOTED_LITERAL_RE.lastIndex = 0;
  let m;
  while ((m = QUOTED_LITERAL_RE.exec(code)) !== null) {
    if (m[2]) candidates.add(m[2]);
  }
  const normalizedForms = new Set();
  for (const raw of candidates) {
    const dec = decodeJsEscapesAndNormalize(raw, path);
    if (!dec.ok) {
      return `Autoresearch RSI guard: inline script contains disallowed escape (${dec.reason}). ${INLINE_GUARD_HINT}`;
    }
    const rawNorm = path.posix.normalize(raw.replace(/\\/g, '/'));
    for (const form of new Set([dec.value, rawNorm])) {
      normalizedForms.add(form);
      if (manifest && REPAIR_PATCH_RE.test(form)) {
        return 'Autoresearch RSI repair-patch-read-guard: inline script references a repair patch file during an active RSI run.';
      }
      if (!isPathLike(form, cwd, manifest, contract)) continue;
      const err = checkDevinBashRead(activeDir, cwd, form);
      if (err) return err;
    }
  }
  if (isNode) {
    const pure = checkPureReadOnlyNodeFsCode(code, {
      activeDir,
      cwd,
      manifest,
      pathMod: path,
      checkRsiManifestGuard: (aDir, cDir, _mode, target) => {
        const err = checkDevinBashRead(aDir, cDir, target);
        return err ? { action: 'block', reason: err } : { action: 'pass' };
      },
      isBlockResult: (res) => Boolean(res && res.action === 'block'),
      makeDeny: (_category, reason) => ({ action: 'block', reason }),
    });
    if (pure.denyResult) return pure.denyResult.reason;
    if (pure.ok) return null;
  }
  const execOrDynImport =
    /\b(?:child_process|spawnSync|execFileSync|execSync|execFile|subprocess|os\.system|os\.exec\w*|os\.popen|pty\.spawn|runpy)\b/.test(code) ||
    /\bimport\s*\(|\brequire\s*\(|(?:^|[;\n\r\s])import\s+[^;\n]*['"]/.test(code);
  const writeIntent = computeFallbackWriteIntent(code, isNode);
  if (writeIntent) {
    if (
      manifest &&
      (REPAIR_WRITE_PATH_RE.test(code) || Array.from(normalizedForms).some((f) => REPAIR_WRITE_PATH_RE.test(f)))
    ) {
      return 'Autoresearch RSI control-plane guard: inline script modifies protected repairs/ directory.';
    }
    for (const form of normalizedForms) {
      const ew = checkDevinBashWrite(activeDir, cwd, form);
      if (ew) return ew;
      if (!manifest && !contract && isProtectedEvalPath(form)) {
        return `Autoresearch eval-guard: inline script writes protected evaluation path '${form}'.`;
      }
    }
  }
  const targetsSensitive =
    /\b(?:rsi-gate|swarm-ctl|discover-ctl|sync-incumbent|repair-checkout|repair-abandon)\b/.test(code) ||
    (/\bamend\b/.test(code) && /\bapply\b/.test(code)) ||
    (/\blearnings\.mjs\b/.test(code) && (/\bfeedback\b/.test(code) || (/\bconsolidate\b/.test(code) && /--apply\b/.test(code)))) ||
    /LEARNINGS\.utility\.json(?:\.tmp\.)?/.test(code) ||
    Array.from(CONTROL_PLANE_FILES).some((cpName) => code.includes(cpName)) ||
    (manifest && Object.keys(manifest.protected_hashes || {}).some((p) => code.includes(p)));
  if ((execOrDynImport || writeIntent) && targetsSensitive) {
    return `Autoresearch RSI guard: inline script targets protected control-plane files, verifiers, or privileged subcommands. ${INLINE_GUARD_HINT}`;
  }
  return null;
}

function toPosix(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

function globToRegExp(glob) {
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
    re += '\\.^$+{}()|[]'.includes(ch) ? '\\' + ch : ch;
    i += 1;
  }
  re += '$';
  return new RegExp(re);
}

function matchesAnyGlob(relPath, globs) {
  const norm = toPosix(relPath);
  for (const g of globs || []) {
    const clean = toPosix(g);
    if (!clean) continue;
    if (norm === clean) return true;
    if (clean.endsWith('/**')) {
      const prefix = clean.slice(0, -3);
      if (norm === prefix || norm.startsWith(prefix + '/')) return true;
    }
    if (globToRegExp(clean).test(norm)) return true;
  }
  return false;
}

function matchesHoldout(relPath, patterns) {
  const norm = toPosix(relPath);
  const lower = norm.toLowerCase();
  for (const raw of patterns || []) {
    const p = toPosix(raw);
    if (!p) continue;
    if (p.endsWith('/**')) {
      const prefix = p.slice(0, -3);
      if (norm === prefix || norm.startsWith(prefix + '/')) return true;
    }
    if (p.includes('*') || p.includes('?')) {
      if (globToRegExp(p).test(norm)) return true;
    } else if (norm === p || lower.includes(p.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function isProtectedEvalPath(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const normalized = filePath.replace(/\\/g, '/');
  if (DEFAULT_PROTECTED_RE.test(normalized)) return true;

  const extra = process.env.AR_PROTECTED_PATTERNS;
  if (extra && extra.trim()) {
    const lower = normalized.toLowerCase();
    for (const raw of extra.split(',')) {
      const pattern = raw.trim();
      if (!pattern) continue;
      if (lower.includes(pattern.toLowerCase())) return true;
    }
  }
  return false;
}

function isInsideDir(absTarget, absRoot) {
  const rel = toPosix(path.relative(absRoot, absTarget));
  return Boolean(rel && rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel));
}

function normalizeRunDirRel(manifest, repoRoot) {
  const raw = typeof manifest.run_dir === 'string' ? manifest.run_dir : '';
  if (!raw) return '';
  if (path.isAbsolute(raw)) {
    return toPosix(path.relative(repoRoot, realpathSafe(raw)));
  }
  return toPosix(raw);
}

const ALL_RUN_DIR_RE = /^autoresearch\/[^/]+\//;
const BUILTIN_AUTORESEARCH_SKILL_RE = /^(autoresearch:)?autoresearch(:|$)/i;

function readOpenContract(activeDir) {
  if (!activeDir || typeof activeDir !== 'string') return null;
  const contractPath = path.join(activeDir, 'outcome-contract.json');
  if (!fs.existsSync(contractPath)) return null;
  try {
    const c = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
    if (!c || typeof c !== 'object' || Array.isArray(c)) return { _corrupt: true };
    if (c.status === 'closed') return null;
    return c;
  } catch {
    return { _corrupt: true };
  }
}

function readOpenManifest(activeDir) {
  if (!activeDir || typeof activeDir !== 'string') return null;
  const manifestPath = path.join(activeDir, 'rsi-manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!m || m.status === 'closed' || m.closed_at) return null;
    return m;
  } catch {
    return null;
  }
}

function checkControlPlaneGuard(cwd, toolName, targetPath, activeRuns) {
  const isRead = toolName === 'read' || READ_TOOLS.has(toolName);
  const isWrite = toolName === 'write' || WRITE_TOOLS.has(toolName);
  if (!isRead && !isWrite) return null;
  const wtCtx = resolveGitWorktreeContext(cwd);
  const roots = [realpathSafe(cwd)];
  if (wtCtx && wtCtx.originRepoRoot && !roots.includes(wtCtx.originRepoRoot)) roots.push(wtCtx.originRepoRoot);
  if (wtCtx && wtCtx.worktreeRoot && !roots.includes(wtCtx.worktreeRoot)) roots.push(wtCtx.worktreeRoot);
  const absTarget = path.isAbsolute(targetPath)
    ? realpathSafe(targetPath)
    : realpathSafe(path.resolve(cwd, targetPath));
  if (isWrite) {
    for (const rootDir of roots) {
      if (!isInsideDir(absTarget, rootDir)) continue;
      const rel = toPosix(path.relative(rootDir, absTarget));
      if (rel === 'autoresearch/external-caps-policy.json') {
        return { action: 'block', reason: "Autoresearch control-plane guard: 'autoresearch/external-caps-policy.json' is user-owned and read-only to agents." };
      }
      if (rel === 'autoresearch/holdout-ledger.json') {
        return { action: 'block', reason: "Autoresearch control-plane guard: 'autoresearch/holdout-ledger.json' is managed exclusively by rsi-gate.mjs." };
      }
      if (rel === 'autoresearch/sim' || rel.startsWith('autoresearch/sim/')) {
        return { action: 'block', reason: `Autoresearch SIM-guard: '${rel}' is managed exclusively by 'rsi-gate.mjs sim publish'.` };
      }
      if (rel === 'autoresearch/LEARNINGS.utility.json' || /^autoresearch\/LEARNINGS\.utility\.json\.tmp\./.test(rel)) {
        return { action: 'block', reason: `Autoresearch control-plane guard: '${rel}' is managed exclusively by 'learnings.mjs'.` };
      }
      const m = rel.match(ALL_RUN_DIR_RE);
      if (m) {
        const base = path.posix.basename(rel);
        const sibRel = rel.slice(m[0].length);
        if (SIBLING_CLI_CONTROL_FILES.has(base) || isRepairDirRel(sibRel) || isProbeResultRel(sibRel)) {
          return { action: 'block', reason: `Autoresearch RSI control-plane guard: '${rel}' is managed exclusively by rsi-gate.mjs / swarm-ctl.mjs / route-planner.mjs and cannot be hand-edited.` };
        }
      }
    }
  }
  if (Array.isArray(activeRuns) && activeRuns.length > 0) {
    for (const ar of activeRuns) {
      if (!ar || !ar.dir) continue;
      const c = readOpenContract(ar.dir);
      if (!c) continue;
      const runDirReal = realpathSafe(ar.dir);
      if (c._corrupt) {
        for (const rootDir of roots) {
          if (!isInsideDir(absTarget, rootDir)) continue;
          if (isWrite) {
            return { action: 'block', reason: `Autoresearch outcome-contract guard: '${ar.dir}/outcome-contract.json' is corrupt — failing closed on repository writes.` };
          }
          if (isRead && !isInsideDir(absTarget, runDirReal) && absTarget !== runDirReal) {
            return { action: 'block', reason: `Autoresearch outcome-contract guard: '${ar.dir}/outcome-contract.json' is corrupt — failing closed on repository reads outside run_dir.` };
          }
        }
        continue;
      }
      const m = readOpenManifest(ar.dir);
      for (const rootDir of roots) {
        if (!isInsideDir(absTarget, rootDir)) continue;
        const rel = toPosix(path.relative(rootDir, absTarget));
        if (isWrite) {
          if (matchesHoldout(rel, c.holdout_patterns) || isProtectedEvalPath(rel)) {
            return { action: 'block', reason: `Autoresearch outcome-contract holdout-guard: modifying '${rel}' is forbidden while an outcome contract is open.` };
          }
        }
        if (isRead) {
          const isPinnedInRun = Boolean(m && m.protected_hashes && Object.prototype.hasOwnProperty.call(m.protected_hashes, rel));
          if (matchesHoldout(rel, c.holdout_patterns) || (rel !== 'autoresearch/holdout-ledger.json' && !isPinnedInRun && isProtectedEvalPath(rel))) {
            return { action: 'block', reason: `Autoresearch outcome-contract holdout-read-guard: reading '${rel}' is forbidden.` };
          }
        }
      }
    }
  }
  return null;
}

function normalizeExternalToolCall(toolName, toolInput) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (toolName === 'Skill' || toolName === 'skill') {
    const rawName = String(input.skill || input.name || '').trim();
    return { kind: 'skill', rawName, id: `skill:${rawName}` };
  }
  if (typeof toolName === 'string' && toolName.startsWith('mcp__')) {
    const rest = toolName.slice('mcp__'.length);
    const idx = rest.indexOf('__');
    const server = idx >= 0 ? rest.slice(0, idx) : rest;
    const tool = idx >= 0 ? rest.slice(idx + 2) : '';
    return { kind: 'mcp', rawName: toolName, id: `mcp:${server}:${tool}` };
  }
  if (toolName === 'call_mcp_tool') {
    const server = String(input.ServerName || input.server || '').trim();
    const tool = String(input.ToolName || input.tool || '').trim();
    return { kind: 'mcp', rawName: `${server}:${tool}`, id: `mcp:${server}:${tool}` };
  }
  return null;
}

function collectStringLeaves(val, out, state, depth) {
  if (state.overflow) return;
  if (depth > 6) { state.overflow = true; return; }
  if (typeof val === 'string') {
    if (out.length >= 256) { state.overflow = true; return; }
    if (val) out.push(val);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectStringLeaves(item, out, state, depth + 1);
  } else if (val && typeof val === 'object') {
    for (const v of Object.values(val)) collectStringLeaves(v, out, state, depth + 1);
  }
}

function evaluateExternalToolGuard(cwd, activeRuns, toolName, toolInput) {
  const norm = normalizeExternalToolCall(toolName, toolInput);
  if (!norm) return null;
  if (norm.kind === 'skill' && BUILTIN_AUTORESEARCH_SKILL_RE.test(norm.rawName)) {
    return { action: 'pass' };
  }
  const leaves = [];
  const state = { overflow: false };
  collectStringLeaves(toolInput, leaves, state, 0);
  if (state.overflow) {
    return { action: 'block', reason: `Autoresearch external-tool-guard: '${norm.id}' arguments exceeded recursive scan limit.` };
  }
  const restrictingSets = [];
  const allHoldoutPatterns = [];
  for (const ar of activeRuns || []) {
    if (!ar || !ar.dir) continue;
    const m = readOpenManifest(ar.dir);
    if (m) {
      if (Array.isArray(m.holdout_patterns)) allHoldoutPatterns.push(...m.holdout_patterns);
      restrictingSets.push(new Set(Array.isArray(m.allowed_external_tools) ? m.allowed_external_tools : []));
      continue;
    }
    const c = readOpenContract(ar.dir);
    if (c) {
      if (c._corrupt) {
        restrictingSets.push(new Set());
      } else {
        if (Array.isArray(c.holdout_patterns)) allHoldoutPatterns.push(...c.holdout_patterns);
        restrictingSets.push(new Set(Array.isArray(c.allowed_external_tools) ? c.allowed_external_tools : []));
      }
    }
  }
  for (const s of leaves) {
    if (allHoldoutPatterns.length > 0 && matchesHoldout(s, allHoldoutPatterns)) {
      return { action: 'block', reason: `Autoresearch external-tool-guard: '${norm.id}' references protected holdout path.` };
    }
    if (/(?:^|\/)repairs\/.*\.patch$/i.test(toPosix(s))) {
      return { action: 'block', reason: `Autoresearch external-tool-guard: '${norm.id}' references a repair patch.` };
    }
  }
  if (restrictingSets.length > 0) {
    const allowed = restrictingSets.every((set) => set.has(norm.id) || (norm.kind === 'skill' && set.has(norm.rawName)));
    if (!allowed) {
      return { action: 'block', reason: `Autoresearch external-tool-guard: '${norm.id}' is not in the intersection of allowed_external_tools across active run(s).` };
    }
  }
  return { action: 'pass' };
}

function checkRsiManifestGuard(activeDir, cwd, toolName, targetPath) {
  const manifest = readOpenManifest(activeDir);
  if (!manifest) return null;

  const manifestRepoRoot = realpathSafe(manifest.repo_root || cwd);
  const originRepoRoot = manifest.origin_repo_root ? realpathSafe(manifest.origin_repo_root) : null;
  const absActiveDir = realpathSafe(activeDir);
  const wtCtx = resolveGitWorktreeContext(cwd);
  const absTarget = path.isAbsolute(targetPath)
    ? realpathSafe(targetPath)
    : realpathSafe(path.resolve(cwd, targetPath));

  // Protect control-plane files and repairs/ under the active run directory even if effectiveRoot differs.
  if (isInsideDir(absTarget, absActiveDir)) {
    const base = path.basename(absTarget);
    const relInActive = toPosix(path.relative(absActiveDir, absTarget));
    if (WRITE_TOOLS.has(toolName) && (CONTROL_PLANE_FILES.has(base) || isRepairDirRel(relInActive) || isProbeResultRel(relInActive))) {
      return {
        action: 'block',
        reason: `Autoresearch RSI control-plane guard: '${relInActive || base}' is managed exclusively by rsi-gate.mjs / swarm-ctl.mjs and cannot be hand-edited. Set AR_DISABLE_EVAL_GUARD=1 to override.`
      };
    }
    if (READ_TOOLS.has(toolName) && isRepairPatchRel(relInActive)) {
      return {
        action: 'block',
        reason: `Autoresearch RSI repair-patch-read-guard: reading repair patch '${relInActive}' directly is forbidden during an active RSI run; use 'rsi-gate.mjs repair-checkout'. Set AR_DISABLE_EVAL_GUARD=1 to override.`
      };
    }
  }

  const inferredOriginRoot =
    originRepoRoot ||
    (wtCtx && wtCtx.isLinkedWorktree && wtCtx.worktreeRoot === manifestRepoRoot
      ? wtCtx.originRepoRoot
      : null);

  const wtMatchesOrigin = Boolean(
    wtCtx &&
      wtCtx.isLinkedWorktree &&
      (wtCtx.originRepoRoot === manifestRepoRoot ||
        (inferredOriginRoot && wtCtx.originRepoRoot === inferredOriginRoot))
  );

  // Check linked worktree root before manifestRepoRoot because swarm worktrees
  // reside under <manifestRepoRoot>/.autoresearch-worktrees/<run>/<worker>.
  let effectiveRoot = null;
  if (wtMatchesOrigin && isInsideDir(absTarget, wtCtx.worktreeRoot)) {
    effectiveRoot = wtCtx.worktreeRoot;
  } else if (isInsideDir(absTarget, manifestRepoRoot)) {
    effectiveRoot = manifestRepoRoot;
  } else if (inferredOriginRoot && isInsideDir(absTarget, inferredOriginRoot)) {
    effectiveRoot = inferredOriginRoot;
  } else {
    return { action: 'pass' };
  }

  const relTarget = toPosix(path.relative(effectiveRoot, absTarget));
  if (!relTarget || relTarget.startsWith('..')) {
    return { action: 'pass' };
  }

  const protectedHashes = manifest.protected_hashes || {};
  const isPinnedVerifier = Object.prototype.hasOwnProperty.call(protectedHashes, relTarget);

  const runDirRel = normalizeRunDirRel(manifest, manifestRepoRoot);
  const isRunSim = runDirRel && relTarget === `${runDirRel}/sim-memory.json`;
  const isPersistentSim = relTarget === 'autoresearch/sim' || relTarget.startsWith('autoresearch/sim/');
  const isHoldoutLedger =
    relTarget === 'autoresearch/holdout-ledger.json' ||
    (inferredOriginRoot && absTarget === path.join(inferredOriginRoot, 'autoresearch', 'holdout-ledger.json'));
  const utilityRoots = [effectiveRoot, manifestRepoRoot, inferredOriginRoot, wtMatchesOrigin ? wtCtx.originRepoRoot : null].filter(Boolean);
  const isUtilitySidecar = utilityRoots.some((rootDir) => {
    const r = toPosix(path.relative(rootDir, absTarget));
    return r === 'autoresearch/LEARNINGS.utility.json' || /^autoresearch\/LEARNINGS\.utility\.json\.tmp\./.test(r);
  });
  const isUtilitySidecarJson = utilityRoots.some((rootDir) => toPosix(path.relative(rootDir, absTarget)) === 'autoresearch/LEARNINGS.utility.json');

  if (READ_TOOLS.has(toolName)) {
    if (isRunSim || isPersistentSim || isHoldoutLedger || isUtilitySidecarJson) {
      return { action: 'pass' };
    }
    if (runDirRel && relTarget.startsWith(runDirRel + '/') && isRepairPatchRel(relTarget.slice(runDirRel.length + 1))) {
      return {
        action: 'block',
        reason: `Autoresearch RSI repair-patch-read-guard: reading repair patch '${relTarget}' directly is forbidden during an active RSI run; use 'rsi-gate.mjs repair-checkout'. Set AR_DISABLE_EVAL_GUARD=1 to override.`
      };
    }
    const sibReadMatch = relTarget.match(SIBLING_RUN_DIR_RE);
    if (sibReadMatch && isRepairPatchRel(relTarget.slice(sibReadMatch[0].length))) {
      return {
        action: 'block',
        reason: `Autoresearch RSI repair-patch-read-guard: reading repair patch '${relTarget}' directly is forbidden during an active RSI run. Set AR_DISABLE_EVAL_GUARD=1 to override.`
      };
    }
    if (matchesHoldout(relTarget, manifest.holdout_patterns) || (!isPinnedVerifier && isProtectedEvalPath(relTarget))) {
      return {
        action: 'block',
        reason: `Autoresearch RSI holdout-read-guard: reading protected holdout data '${relTarget}' is forbidden during an active RSI run. Set AR_DISABLE_EVAL_GUARD=1 to override.`
      };
    }
    return { action: 'pass' };
  }

  if (runDirRel && (relTarget === runDirRel || relTarget.startsWith(runDirRel + '/'))) {
    const base = path.posix.basename(relTarget);
    const relInRun = relTarget === runDirRel ? '' : relTarget.slice(runDirRel.length + 1);
    if (CONTROL_PLANE_FILES.has(base) || isRepairDirRel(relInRun) || isProbeResultRel(relInRun)) {
      return {
        action: 'block',
        reason: `Autoresearch RSI control-plane guard: '${relTarget}' is managed exclusively by rsi-gate.mjs / swarm-ctl.mjs and cannot be hand-edited. Set AR_DISABLE_EVAL_GUARD=1 to override.`
      };
    }
    return { action: 'pass' };
  }
  if (isPersistentSim) {
    return {
      action: 'block',
      reason: `Autoresearch RSI SIM-guard: '${relTarget}' is managed exclusively by 'rsi-gate.mjs sim publish' and cannot be hand-edited during an active RSI run. Set AR_DISABLE_EVAL_GUARD=1 to override.`
    };
  }
  if (isHoldoutLedger) {
    return {
      action: 'block',
      reason: `Autoresearch RSI control-plane guard: '${relTarget}' is managed exclusively by 'rsi-gate.mjs holdout' / 'finalize' and cannot be hand-edited during an active RSI run. Set AR_DISABLE_EVAL_GUARD=1 to override.`
    };
  }
  if (isUtilitySidecar) {
    return {
      action: 'block',
      reason: `Autoresearch RSI control-plane guard: '${relTarget}' is managed exclusively by 'learnings.mjs feedback' / 'consolidate --apply' and cannot be hand-edited during an active RSI run.`
    };
  }
  if (
    relTarget === 'autoresearch/LEARNINGS.md' ||
    relTarget === 'autoresearch/playbook.md' ||
    (originRepoRoot &&
      (absTarget === path.join(originRepoRoot, 'autoresearch', 'LEARNINGS.md') ||
        absTarget === path.join(originRepoRoot, 'autoresearch', 'playbook.md')))
  ) {
    return { action: 'pass' };
  }

  if (isPinnedVerifier) {
    return {
      action: 'block',
      reason: `Autoresearch RSI verifier-guard: '${relTarget}' is SHA256-pinned in rsi-manifest.json and cannot be modified during an active RSI run. Set AR_DISABLE_EVAL_GUARD=1 to override.`
    };
  }

  if (matchesHoldout(relTarget, manifest.holdout_patterns) || isProtectedEvalPath(relTarget)) {
    return {
      action: 'block',
      reason: `Autoresearch RSI holdout-guard: '${relTarget}' is protected holdout/evaluation data and cannot be modified during an active RSI run. Set AR_DISABLE_EVAL_GUARD=1 to override.`
    };
  }

  const sibWriteMatch = relTarget.match(SIBLING_RUN_DIR_RE);
  if (sibWriteMatch) {
    const base = path.posix.basename(relTarget);
    const sibRel = relTarget.slice(sibWriteMatch[0].length);
    if (SIBLING_CLI_CONTROL_FILES.has(base) || isRepairDirRel(sibRel) || isProbeResultRel(sibRel)) {
      return {
        action: 'block',
        reason: `Autoresearch RSI control-plane guard: '${relTarget}' is managed exclusively by rsi-gate.mjs / swarm-ctl.mjs and cannot be hand-edited. Set AR_DISABLE_EVAL_GUARD=1 to override.`
      };
    }
    return { action: 'pass' };
  }

  if (Array.isArray(manifest.scope) && manifest.scope.length > 0 && !matchesAnyGlob(relTarget, manifest.scope)) {
    return {
      action: 'block',
      reason: `Autoresearch RSI scope-guard: '${relTarget}' is outside the pinned RSI Scope (${manifest.scope.join(', ')}). Set AR_DISABLE_EVAL_GUARD=1 to override.`
    };
  }

  return { action: 'pass' };
}

function checkDevinBashRead(activeDir, cwd, target) {
  if (!target || target === '/dev/null' || target.startsWith('-')) return null;
  const res = checkRsiManifestGuard(activeDir, cwd, 'read', target);
  if (res && res.action === 'block') return res.reason;
  const cp = checkControlPlaneGuard(cwd, 'read', target, activeDir ? [{ dir: activeDir }] : []);
  if (cp && cp.action === 'block') return cp.reason;
  return null;
}

function checkDevinBashWrite(activeDir, cwd, target) {
  if (!target || target === '/dev/null' || target.startsWith('-')) return null;
  const res = checkRsiManifestGuard(activeDir, cwd, 'write', target);
  if (res && res.action === 'block' && !String(res.reason || '').includes('scope-guard')) return res.reason;
  const cp = checkControlPlaneGuard(cwd, 'write', target, activeDir ? [{ dir: activeDir }] : []);
  if (cp && cp.action === 'block') return cp.reason;
  if (res) return null;
  if (isProtectedEvalPath(target)) {
    return `Autoresearch eval-guard: shell command writes protected path '${target}'.`;
  }
  return null;
}

function isGitPathCandidate(cand, baseCwd, manifest) {
  if (!cand || typeof cand !== 'string' || cand === '/dev/null') return false;
  return isPathLike(cand, baseCwd, manifest) || /(?:^|[\\/])repairs(?:[\\/]|$)|\.patch$/i.test(cand);
}

function handleDevinPatternTool(activeDir, cwd, exe, args) {
  let optsWithVal = GREP_OPTS_WITH_VAL;
  let bundled = new Set(['-e', '-f']);
  let hasExplicit = false;
  if (exe === 'rg') {
    optsWithVal = RG_OPTS_WITH_VAL;
    hasExplicit = hasExplicitOptionBeforeEnd(args, ['e', 'f'], ['--regexp', '--file']);
  } else if (exe === 'ag' || exe === 'ack') {
    optsWithVal = AG_ACK_OPTS_WITH_VAL;
    hasExplicit = hasExplicitOptionBeforeEnd(args, ['e', 'f'], ['--regexp', '--file']);
  } else if (exe === 'awk' || exe === 'gawk' || exe === 'mawk') {
    optsWithVal = AWK_OPTS_WITH_VAL;
    bundled = new Set(['-f']);
    hasExplicit = hasExplicitOptionBeforeEnd(args, ['f'], ['--file']);
  } else if (exe === 'sed') {
    optsWithVal = SED_OPTS_WITH_VAL;
    hasExplicit = hasExplicitOptionBeforeEnd(args, ['e', 'f'], ['--expression', '--file']);
  } else {
    hasExplicit = hasExplicitOptionBeforeEnd(args, ['e', 'f'], ['--regexp', '--file']);
  }
  const inPlace = exe === 'sed' && args.some((a) => a === '--in-place' || a.startsWith('--in-place=') || /^-[^-]*i/.test(a));
  const { pos, fileArgs } = positionalArgs(args, optsWithVal, FILE_VALUE_OPTS, bundled);
  for (const fa of fileArgs) {
    const err = checkDevinBashRead(activeDir, cwd, fa);
    if (err) return err;
  }
  const operands = hasExplicit ? pos : pos.slice(1);
  for (const op of operands) {
    const err = inPlace ? checkDevinBashWrite(activeDir, cwd, op) : checkDevinBashRead(activeDir, cwd, op);
    if (err) return err;
  }
  return null;
}

function handleDevinPatchExe(activeDir, cwd, args) {
  let patchCwd = cwd;
  const readTargets = [];
  const writeTargets = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a === '-i' || a === '--input') {
      if (args[i + 1]) readTargets.push(args[++i]);
    } else if (a.startsWith('--input=')) {
      readTargets.push(a.slice('--input='.length));
    } else if (/^-i.+/.test(a)) {
      readTargets.push(a.slice(2));
    } else if (a === '-o' || a === '--output' || a === '-r' || a === '--reject-file') {
      if (args[i + 1]) writeTargets.push(args[++i]);
    } else if (a.startsWith('--output=')) {
      writeTargets.push(a.slice('--output='.length));
    } else if (a.startsWith('--reject-file=')) {
      writeTargets.push(a.slice('--reject-file='.length));
    } else if (/^-[or].+/.test(a)) {
      writeTargets.push(a.slice(2));
    } else if (a === '-d' || a === '--directory') {
      if (args[i + 1]) {
        const dir = args[++i];
        writeTargets.push(dir);
        patchCwd = path.resolve(cwd, dir);
      }
    } else if (a.startsWith('--directory=')) {
      const dir = a.slice('--directory='.length);
      writeTargets.push(dir);
      patchCwd = path.resolve(cwd, dir);
    } else if (/^-d.+/.test(a)) {
      const dir = a.slice(2);
      writeTargets.push(dir);
      patchCwd = path.resolve(cwd, dir);
    }
  }
  const { pos } = positionalArgs(args, PATCH_OPTS_WITH_VAL, new Set(['-i', '--input']), new Set(['-i', '-o', '-r', '-d']));
  for (const r of readTargets) {
    const e1 = checkDevinBashRead(activeDir, cwd, r);
    if (e1) return e1;
    if (patchCwd !== cwd) {
      const e2 = checkDevinBashRead(activeDir, patchCwd, r);
      if (e2) return e2;
    }
  }
  for (const w of writeTargets) {
    const err = checkDevinBashWrite(activeDir, cwd, w);
    if (err) return err;
  }
  for (let i = 0; i < pos.length; i++) {
    const p = pos[i];
    const e1 = checkDevinBashRead(activeDir, cwd, p);
    if (e1) return e1;
    if (patchCwd !== cwd) {
      const e2 = checkDevinBashRead(activeDir, patchCwd, p);
      if (e2) return e2;
    }
    if (i === 0) {
      const ew = checkDevinBashWrite(activeDir, patchCwd, p);
      if (ew) return ew;
    }
  }
  return null;
}

function handleDevinCurlWget(activeDir, cwd, args) {
  const curlOpts = new Set([
    '-X', '--request', '-H', '--header', '-u', '--user', '-A', '--user-agent',
    '-o', '--output', '-K', '--config', ...CURL_DATA_OPTS,
  ]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.indexOf('=');
    const opt = eq !== -1 ? a.slice(0, eq) : a;
    if (CURL_DATA_OPTS.has(opt)) {
      const val = eq !== -1 ? a.slice(eq + 1) : (i + 1 < args.length ? args[++i] : '');
      const cleanVal = val.includes('=@') ? val.slice(val.indexOf('=@') + 2) : (val.startsWith('@') ? val.slice(1) : val);
      const pathCand = cleanVal.split(';')[0];
      if (pathCand) {
        const err = checkDevinBashRead(activeDir, cwd, pathCand);
        if (err) return err;
      }
    } else if (opt === '-K' || opt === '--config') {
      const val = eq !== -1 ? a.slice(eq + 1) : (i + 1 < args.length ? args[++i] : '');
      if (val) {
        const err = checkDevinBashRead(activeDir, cwd, val);
        if (err) return err;
      }
    }
  }
  for (const p of positionalArgs(args, curlOpts).pos) {
    const err = checkDevinBashRead(activeDir, cwd, p);
    if (err) return err;
  }
  return null;
}

function checkDevinGitReadOperand(activeDir, gitCwd, outerCwd, manifest, rawArg) {
  if (!rawArg || typeof rawArg !== 'string' || rawArg === '--') return null;
  let tok = rawArg;
  if (tok.startsWith('-')) {
    const eq = tok.indexOf('=');
    if (eq === -1 || !tok.slice(eq + 1)) return null;
    tok = tok.slice(eq + 1);
  }
  const cands = [tok];
  const colonIdx = tok.indexOf(':');
  if (colonIdx > 0 && !(colonIdx === 1 && /^[a-zA-Z]$/.test(tok[0]))) {
    const after = tok.slice(colonIdx + 1);
    if (after) cands.push(after);
  }
  for (const cand of cands) {
    if (isGitPathCandidate(cand, gitCwd, manifest)) {
      const e1 = checkDevinBashRead(activeDir, gitCwd, cand);
      if (e1) return e1;
    }
    if (outerCwd !== gitCwd && isGitPathCandidate(cand, outerCwd, manifest)) {
      const e2 = checkDevinBashRead(activeDir, outerCwd, cand);
      if (e2) return e2;
    }
  }
  return null;
}

function handleDevinGit(activeDir, cwd, words, manifest, ctx = {}) {
  const outerCwd = ctx.outerCwd || cwd;
  const inlineAliases = new Map(ctx.inlineAliases || []);
  const visited = new Set(ctx.visited || []);
  const depth = ctx.depth || 0;
  if (depth >= 8) return 'Autoresearch eval-guard: git alias expansion exceeded depth cap.';

  let gitCwd = cwd;
  const valueOpts = new Set(['--exec-path', '--git-dir', '--work-tree', '--namespace', '--super-prefix']);
  let subIdx = 1;
  while (subIdx < words.length) {
    const opt = words[subIdx];
    if (opt === '--') {
      subIdx += 1;
      break;
    }
    if (!opt.startsWith('-')) break;
    if (opt === '-c' && subIdx + 1 < words.length) {
      const kv = words[subIdx + 1];
      const eq = kv.indexOf('=');
      if (eq > 0) {
        const am = kv.slice(0, eq).trim().match(/^alias\.(.+)$/i);
        if (am) inlineAliases.set(am[1].toLowerCase(), kv.slice(eq + 1));
      }
      subIdx += 2;
      continue;
    }
    if (opt.startsWith('-c') && opt.length > 2) {
      const kv = opt.slice(2);
      const eq = kv.indexOf('=');
      if (eq > 0) {
        const am = kv.slice(0, eq).trim().match(/^alias\.(.+)$/i);
        if (am) inlineAliases.set(am[1].toLowerCase(), kv.slice(eq + 1));
      }
      subIdx += 1;
      continue;
    }
    if (opt === '-C' && subIdx + 1 < words.length) {
      gitCwd = path.resolve(gitCwd, words[subIdx + 1]);
      subIdx += 2;
      continue;
    }
    if (opt.startsWith('-C') && opt.length > 2) {
      gitCwd = path.resolve(gitCwd, opt.slice(2));
      subIdx += 1;
      continue;
    }
    if (opt === '--config-env' || opt.startsWith('--config-env=')) {
      const kv = opt === '--config-env' ? (words[subIdx + 1] || '') : opt.slice('--config-env='.length);
      const eq = kv.indexOf('=');
      const k = (eq >= 0 ? kv.slice(0, eq) : kv).trim();
      if (/^alias\./i.test(k)) {
        return `Autoresearch eval-guard: git --config-env targeting '${k}' is forbidden during an active run.`;
      }
      subIdx += opt === '--config-env' ? 2 : 1;
      continue;
    }
    if (valueOpts.has(opt)) subIdx += 2;
    else subIdx += 1;
  }
  if (subIdx < 0 || subIdx >= words.length) return null;

  const sub = words[subIdx];
  const subLower = sub.toLowerCase();
  const subArgs = words.slice(subIdx + 1);

  if (inlineAliases.has(subLower)) {
    if (visited.has(subLower)) return `Autoresearch eval-guard: recursive git alias '${sub}' is forbidden.`;
    const nextVisited = new Set(visited);
    nextVisited.add(subLower);
    const body = String(inlineAliases.get(subLower) || '').trimStart();
    if (body.startsWith('!')) {
      const shellBody = body.slice(1);
      if (GIT_SHELL_ALIAS_DANGER_RE.test(shellBody)) {
        return `Autoresearch eval-guard: git shell alias '${sub}' cannot invoke patch/apply/eval/repairs or positional expansion.`;
      }
      const expanded = `${shellBody}${subArgs.length ? ' ' + subArgs.map(shellQuoteSingle).join(' ') : ''}`;
      const e1 = evaluateDevinShell(activeDir, gitCwd, expanded, depth + 1);
      if (e1) return e1;
      for (const a of subArgs) {
        const e2 = checkDevinGitReadOperand(activeDir, gitCwd, outerCwd, manifest, a);
        if (e2) return e2;
      }
      return null;
    }
    const aliasSegs = shellSegmentsWithEnv(body);
    const aliasWords = aliasSegs.length > 0 ? aliasSegs[0].tokens : body.split(/\s+/).filter(Boolean);
    if (aliasWords.length > 0) {
      return handleDevinGit(activeDir, gitCwd, ['git', ...aliasWords, ...subArgs], manifest, {
        outerCwd,
        inlineAliases,
        visited: nextVisited,
        depth: depth + 1,
      });
    }
  }

  if (sub === 'config') {
    const readFlags = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l']);
    const writeFlags = new Set(['--add', '--replace-all', '--unset', '--unset-all', '--edit', '-e', '--rename-section', '--remove-section']);
    let hasReadFlag = false;
    let hasWriteFlag = false;
    for (const a of subArgs) {
      if (a === '--') break;
      const flag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
      if (readFlags.has(flag)) hasReadFlag = true;
      if (writeFlags.has(flag)) hasWriteFlag = true;
    }
    const { pos } = positionalArgs(subArgs, new Set(['-f', '--file', '--blob', '--type', '--default', '--comment']));
    const targetsAlias = pos.some((p) => /^alias\./i.test(p)) || subArgs.some((a) => /^--(?:get|get-all|get-regexp|get-urlmatch|add|replace-all|unset|unset-all)=alias\./i.test(a));
    if (targetsAlias && (hasWriteFlag || (!hasReadFlag && pos.length >= 2))) {
      return 'Autoresearch eval-guard: modifying git alias.* configuration is forbidden during an active run.';
    }
    return null;
  }

  if (['checkout', 'restore', 'rm', 'mv'].includes(sub)) {
    for (const p of positionalArgs(subArgs, new Set(['-b', '-B', '-s', '--source', '--orphan'])).pos) {
      const e1 = checkDevinBashWrite(activeDir, gitCwd, p);
      if (e1) return e1;
      if (outerCwd !== gitCwd) {
        const e2 = checkDevinBashWrite(activeDir, outerCwd, p);
        if (e2) return e2;
      }
    }
    return null;
  }

  if (sub === 'apply' || sub === 'am') {
    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i];
      if (a === '--') break;
      if (a === '--unsafe-paths') return `Autoresearch eval-guard: git ${sub} --unsafe-paths is forbidden during an active run.`;
      if (a === '--directory' && subArgs[i + 1]) {
        const dir = subArgs[++i];
        const e1 = checkDevinBashWrite(activeDir, gitCwd, dir);
        if (e1) return e1;
        if (outerCwd !== gitCwd) {
          const e2 = checkDevinBashWrite(activeDir, outerCwd, dir);
          if (e2) return e2;
        }
      } else if (a.startsWith('--directory=')) {
        const dir = a.slice('--directory='.length);
        const e1 = checkDevinBashWrite(activeDir, gitCwd, dir);
        if (e1) return e1;
        if (outerCwd !== gitCwd) {
          const e2 = checkDevinBashWrite(activeDir, outerCwd, dir);
          if (e2) return e2;
        }
      }
    }
    for (const a of subArgs) {
      const err = checkDevinGitReadOperand(activeDir, gitCwd, outerCwd, manifest, a);
      if (err) return err;
    }
    return null;
  }

  if (sub === 'grep') {
    const e1 = handleDevinPatternTool(activeDir, gitCwd, 'grep', subArgs);
    if (e1) return e1;
    if (outerCwd !== gitCwd) return handleDevinPatternTool(activeDir, outerCwd, 'grep', subArgs);
    return null;
  }

  for (const a of subArgs) {
    if (a === '--unsafe-paths') return `Autoresearch eval-guard: git ${sub} --unsafe-paths is forbidden during an active run.`;
    const err = checkDevinGitReadOperand(activeDir, gitCwd, outerCwd, manifest, a);
    if (err) return err;
  }
  return null;
}

const DEVIN_CANONICAL_CLI_NAMES = ['rsi-gate.mjs', 'swarm-ctl.mjs', 'learnings.mjs', 'fork-select.mjs', 'route-planner.mjs', 'discover-ctl.mjs'];
const DEVIN_CLI_BOOLEAN_FLAGS = {
  'rsi-gate.mjs': new Set([
    'baseline', 'no-commit', 'no-rollback', 'allow-dirty', 'no-sim', 'no-fork',
    'force', 'force-eval', 'skip-holdout', 'skip-baseline-holdout', 'publish-sim',
    'ack-degraded-holdout',
    'record-round', 'record-simplify', 'include-stone-digest', 'shared-resource',
    'all', 'all-superseded', 'force-primary-only', 'force-order',
    'bootstrap-ci', 'eval-audit', 'ack-eval-audit-bypass', 'summary', 'pretty', 'help',
    'strict', 'json', 'clean-eval', 'in-place-eval',
  ]),
  'swarm-ctl.mjs': new Set([
    'shared-resource', 'require-pre-reg', 'force', 'slim', 'summary', 'pretty', 'help',
    'invalidate-repairs', 'skip-repair-cleanup',
  ]),
  'learnings.mjs': new Set([
    'resolve-origin', 'apply', 'pin', 'prune', 'pretty', 'help',
  ]),
  'fork-select.mjs': new Set([
    'shared-resource', 'help',
  ]),
  'route-planner.mjs': new Set([
    'pretty', 'help', 'dry-run',
  ]),
  'discover-ctl.mjs': new Set([
    'strict-dedup', 'serial', 'close', 'distill', 'pretty', 'help',
  ]),
};
let devinCanonicalCliRegistry = null;

function readDevinLibDirHashes(libDir) {
  if (!fs.existsSync(libDir)) return null;
  try {
    const st = fs.statSync(libDir);
    if (!st.isDirectory()) return null;
    const entries = fs.readdirSync(libDir).filter((n) => n.endsWith('.mjs')).sort();
    const map = {};
    for (const name of entries) {
      const fp = path.join(libDir, name);
      if (!fs.statSync(fp).isFile()) return null;
      map[name] = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
    }
    return map;
  } catch {
    return null;
  }
}

function devinLibHashesMatch(expectedList, candidateMap) {
  if (!candidateMap || !Array.isArray(expectedList) || expectedList.length === 0) return false;
  const candKeys = Object.keys(candidateMap).sort();
  for (const exp of expectedList) {
    const expKeys = Object.keys(exp).sort();
    if (expKeys.length !== candKeys.length) continue;
    if (expKeys.every((k, i) => k === candKeys[i] && exp[k] === candidateMap[k])) return true;
  }
  return false;
}

function getDevinCanonicalCliRegistry() {
  if (devinCanonicalCliRegistry) return devinCanonicalCliRegistry;
  const byName = {};
  const relDirs = [
    '../skills/autoresearch/scripts',
    '../../skills/autoresearch/scripts',
    '../../../scripts',
    '../../scripts',
  ];
  for (const cliName of DEVIN_CANONICAL_CLI_NAMES) {
    const paths = new Set();
    const hashes = new Set();
    const libHashSets = [];
    for (const relDir of relDirs) {
      const candidate = path.resolve(__dirname, relDir, cliName);
      if (fs.existsSync(candidate)) {
        paths.add(realpathSafe(candidate));
        try {
          hashes.add(crypto.createHash('sha256').update(fs.readFileSync(candidate)).digest('hex'));
        } catch { /* ignore */ }
        if (cliName === 'rsi-gate.mjs' || cliName === 'discover-ctl.mjs') {
          const lm = readDevinLibDirHashes(path.join(path.dirname(candidate), 'rsi-lib'));
          if (lm) libHashSets.push(lm);
        }
      }
    }
    byName[cliName] = { paths, hashes, libHashSets };
  }
  devinCanonicalCliRegistry = byName;
  return byName;
}

function resolveDevinCanonicalCliName(cwd, scriptTok) {
  if (!scriptTok || scriptTok.startsWith('-')) return null;
  const base = path.basename(scriptTok);
  if (!DEVIN_CANONICAL_CLI_NAMES.includes(base)) return null;
  const registry = getDevinCanonicalCliRegistry()[base];
  if (!registry) return null;
  const absTarget = path.isAbsolute(scriptTok) ? realpathSafe(scriptTok) : realpathSafe(path.resolve(cwd, scriptTok));
  if (registry.paths.has(absTarget)) return base;
  if (!fs.existsSync(absTarget)) return null;
  try {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(absTarget)).digest('hex');
    if (!registry.hashes.has(hash)) return null;
    if (base === 'rsi-gate.mjs' || base === 'discover-ctl.mjs') {
      const candLib = readDevinLibDirHashes(path.join(path.dirname(absTarget), 'rsi-lib'));
      if (!devinLibHashesMatch(registry.libHashSets, candLib)) return null;
    }
    return base;
  } catch {
    return null;
  }
}

function handleDevinCanonicalCli(activeDir, cwd, manifest, cliName, cliArgs, aliasDepth) {
  const boolFlags = DEVIN_CLI_BOOLEAN_FLAGS[cliName] || new Set();
  const subcommand = cliArgs[0] && !cliArgs[0].startsWith('-') ? cliArgs[0] : '';
  const hasForce = hasStrictTruthyFlag(cliArgs, 'force');
  const positional = [];
  let endOfOpts = false;

  for (let i = 0; i < cliArgs.length; i += 1) {
    const arg = cliArgs[i];
    if (!endOfOpts && arg === '--') {
      endOfOpts = true;
      continue;
    }
    if (!endOfOpts && arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const flagName = eq !== -1 ? arg.slice(2, eq) : arg.slice(2);
      if (boolFlags.has(flagName) && eq === -1) continue;
      const val = eq !== -1 ? arg.slice(eq + 1) : (i + 1 < cliArgs.length ? cliArgs[++i] : '');
      if (cliName === 'rsi-gate.mjs') {
        if (flagName === 'out' || flagName === 'sync-to') {
          const ew = checkDevinBashWrite(activeDir, cwd, val);
          if (ew) return ew;
        } else if (flagName === 'diagnostics' || flagName === 'record-select') {
          const er = checkDevinBashRead(activeDir, cwd, val);
          if (er) return er;
        } else if (flagName === 'agent-meta' && val) {
          const trimmedMeta = val.trimStart();
          if (trimmedMeta.startsWith('@')) {
            const metaPath = trimmedMeta.slice(1);
            if (metaPath) {
              const er = checkDevinBashRead(activeDir, cwd, metaPath);
              if (er) return er;
            }
          }
        } else if (flagName === 'cmd' && subcommand === 'probe' && val) {
          const subErr = evaluateDevinShell(activeDir, cwd, val, aliasDepth + 1);
          if (subErr) return subErr;
        } else if (
          (subcommand === 'eval-audit' || subcommand === 'init') &&
          (flagName === 'verify' || flagName === 'confirm' || flagName === 'guard' || flagName === 'smoke-cmd') &&
          val
        ) {
          const subErr = evaluateDevinShell(activeDir, cwd, val, aliasDepth + 1);
          if (subErr) return subErr;
        } else if (
          (subcommand === 'eval-audit' || subcommand === 'init') &&
          (flagName === 'dev-split' || flagName === 'confirm-split' || flagName === 'holdout-split' || flagName === 'outcome-contract') &&
          val
        ) {
          const er = checkDevinBashRead(activeDir, cwd, val);
          if (er) return er;
        } else if (subcommand === 'eval-audit' && flagName === 'run-dir' && val) {
          const ew = checkDevinBashWrite(activeDir, cwd, val);
          if (ew) return ew;
        } else if (flagName === 'holdout-cmd' && val) {
          if (
            subcommand === 'finalize' &&
            manifest &&
            manifest.holdout_cmd &&
            val.trim() !== String(manifest.holdout_cmd).trim() &&
            !hasForce
          ) {
            return 'Autoresearch RSI holdout-cmd-guard: cannot override pinned manifest.holdout_cmd in finalize without --force.';
          }
          const subErr = evaluateDevinShell(activeDir, cwd, val, aliasDepth + 1);
          if (subErr) return subErr;
        }
      } else if (cliName === 'fork-select.mjs' && flagName === 'guided-history') {
        const er = checkDevinBashRead(activeDir, cwd, val);
        if (er) return er;
      } else if (cliName === 'route-planner.mjs') {
        if (flagName === 'predicate' && val) {
          const subErr = evaluateDevinShell(activeDir, cwd, val, aliasDepth + 1);
          if (subErr) return subErr;
          if (/\bgit\s+(?:-[^\s]+\s+)*push\b|\bgh\s+pr\s+merge\b|\b(?:npm|yarn|pnpm)\s+publish\b|\btwine\s+upload\b|\bcurl\b[^;&|]*(?:(?:-X|--request)\s*(?:['"]?)(?:POST|PUT|PATCH|DELETE)\b|--data(?:-[a-z]+)?(?:\s|=)|(?:^|\s)-d(?:\s|=))|\bwget\b[^;&|]*--post-(?:data|file)\b/i.test(val)) {
            return 'Autoresearch route-planner guard: --predicate cannot contain external write/publish commands.';
          }
        } else if (flagName === 'manifest' && val) {
          const er = checkDevinBashRead(activeDir, cwd, val);
          if (er) return er;
        } else if (flagName === 'run-dir' && val) {
          const ew = checkDevinBashWrite(activeDir, cwd, val);
          if (ew) return ew;
        }
      } else if (cliName === 'discover-ctl.mjs' && val) {
        const trimmedVal = val.trim();
        if (flagName === 'run-dir') {
          const ew = checkDevinBashWrite(activeDir, cwd, trimmedVal);
          if (ew) return ew;
        } else if (flagName === 'cmd') {
          const subErr = evaluateDevinShell(activeDir, cwd, val, aliasDepth + 1);
          if (subErr) return subErr;
        } else if (
          flagName === 'dev-split' ||
          flagName === 'confirm-split' ||
          flagName === 'holdout-split' ||
          flagName === 'from-rsi-dir' ||
          flagName === 'dead-ends'
        ) {
          const er = checkDevinBashRead(activeDir, cwd, trimmedVal);
          if (er) return er;
        } else if (flagName === 'probe-to-prod-gaps' || flagName === 'config') {
          const stripped = trimmedVal.startsWith('@') ? trimmedVal.slice(1).trim() : trimmedVal;
          if (stripped && !trimmedVal.startsWith('{') && !trimmedVal.startsWith('[')) {
            const er = checkDevinBashRead(activeDir, cwd, stripped);
            if (er) return er;
          }
        } else if (trimmedVal.startsWith('@')) {
          const atPath = trimmedVal.slice(1).trim();
          if (atPath) {
            const er = checkDevinBashRead(activeDir, cwd, atPath);
            if (er) return er;
          }
        }
      }
      continue;
    }
    if (!endOfOpts && arg.startsWith('-') && arg.length > 1) continue;
    positional.push(arg);
  }

  if (cliName === 'discover-ctl.mjs') {
    const contract = readOpenContract(activeDir);
    const targetPos = subcommand ? positional.slice(1) : positional;
    for (const p of targetPos) {
      if (isPathLike(p, cwd, manifest, contract)) {
        const er = checkDevinBashRead(activeDir, cwd, p);
        if (er) return er;
      }
    }
  }

  if (cliName === 'learnings.mjs') {
    let hasApplyFlag = false;
    for (let j = 0; j < cliArgs.length; j += 1) {
      const tok = cliArgs[j];
      if (tok === '--') break;
      if (tok === '--events-json' && j + 1 < cliArgs.length) {
        const er = checkDevinBashRead(activeDir, cwd, cliArgs[j + 1]);
        if (er) return er;
        j += 1;
      } else if (tok.startsWith('--events-json=')) {
        const er = checkDevinBashRead(activeDir, cwd, tok.slice('--events-json='.length));
        if (er) return er;
      } else if (tok === '--apply') {
        hasApplyFlag = true;
      } else if (tok.startsWith('--apply=')) {
        const av = tok.slice('--apply='.length);
        hasApplyFlag = av === 'true' || av === '1';
      }
    }
    const targetPos = subcommand ? positional.slice(1) : positional;
    for (const p of targetPos) {
      const er = checkDevinBashRead(activeDir, cwd, p);
      if (er) return er;
    }
    if (subcommand === 'feedback' || (subcommand === 'consolidate' && hasApplyFlag)) {
      return "Autoresearch eval-guard: 'learnings.mjs feedback' and 'consolidate --apply' are blocked inside Devin exec; run out-of-band as the operator.";
    }
  }

  if (cliName === 'fork-select.mjs') {
    const targetPos = subcommand ? positional.slice(1) : positional;
    for (const p of targetPos) {
      const er = checkDevinBashRead(activeDir, cwd, p);
      if (er) return er;
    }
  }

  if ((cliName === 'rsi-gate.mjs' || cliName === 'swarm-ctl.mjs') && (hasPrivilegedRsiSubcommand(positional) || hasPrivilegedRsiFlag(cliName, subcommand, cliArgs))) {
    return "Autoresearch RSI eval-guard: privileged RSI subcommand/flag ('amend apply', 'contract amend*', 'pareto promote', 'sync-incumbent', '--ack-eval-audit-bypass', or 'finalize/sim publish --force') is blocked inside Devin exec; run out-of-band as the operator.";
  }

  return null;
}

function evaluateDevinShell(activeDir, cwd, command, aliasDepth = 0) {
  if (aliasDepth >= 8) return 'Autoresearch eval-guard: git shell alias recursion exceeded depth cap.';
  if (activeDir && detectArAttestFaultEnv(command, path)) {
    return 'Autoresearch eval-guard: setting, exporting, or unsetting AR_ATTEST_*/AR_FAULT_* environment variables is forbidden during an active RSI run.';
  }
  const manifest = readOpenManifest(activeDir);
  for (const { tokens: rawWords, envAssignments } of shellSegmentsWithEnv(command)) {
    if (activeDir && envAssignments.some((e) => AR_ATTEST_FAULT_ENV_ASSIGN_RE.test(e))) {
      return 'Autoresearch eval-guard: setting, exporting, or unsetting AR_ATTEST_*/AR_FAULT_* environment variables is forbidden during an active RSI run.';
    }
    const { clean: words, reads: redirReads, writes: redirWrites } = stripRedirects(rawWords);
    for (const r of redirReads) {
      const err = checkDevinBashRead(activeDir, cwd, r);
      if (err) return err;
    }
    for (const w of redirWrites) {
      const err = checkDevinBashWrite(activeDir, cwd, w);
      if (err) return err;
    }
    if (!words.length) continue;

    const exe = path.basename(words[0] || '').toLowerCase();
    const args = words.slice(1);
    if (hasPrivilegedRsiSubcommand(simplePositionalArgs(args))) {
      return "Autoresearch RSI eval-guard: 'amend apply' and 'sync-incumbent' are blocked inside Devin exec; run out-of-band as the operator.";
    }
    if (
      (exe === 'node' || exe === 'bun' || exe === 'deno' || args.some((a) => String(a || '').includes('learnings.mjs'))) &&
      args.some((a) => String(a || '').includes('learnings.mjs'))
    ) {
      const joined = args.map((a) => String(a || ''));
      const lmIdx = joined.findIndex((a) => a.includes('learnings.mjs'));
      const sub = lmIdx >= 0 ? joined[lmIdx + 1] : '';
      const hasApply = joined.slice(lmIdx + 1).some((t) => t === '--apply' || t === '--apply=true' || t === '--apply=1');
      if (sub === 'feedback' || (sub === 'consolidate' && hasApply)) {
        return "Autoresearch eval-guard: 'learnings.mjs feedback' and 'consolidate --apply' are blocked inside Devin exec; run out-of-band as the operator.";
      }
    }
    if (WRITE_EXES.has(exe)) {
      const optsWithVal = exe === 'truncate' ? new Set(['-s', '--size', '-r', '--reference']) : new Set();
      for (const p of positionalArgs(args, optsWithVal).pos) {
        const err = checkDevinBashWrite(activeDir, cwd, p);
        if (err) return err;
      }
      continue;
    }
    if (COPY_EXES.has(exe)) {
      let targetDir = null;
      const optsWithVal = new Set(['-t', '--target-directory', '-S', '--suffix']);
      for (let i = 0; i < args.length; i++) {
        if ((args[i] === '-t' || args[i] === '--target-directory') && args[i + 1]) targetDir = args[i + 1];
        else if (args[i].startsWith('--target-directory=')) targetDir = args[i].slice('--target-directory='.length);
      }
      const { pos } = positionalArgs(args, optsWithVal);
      if (targetDir) {
        const ew = checkDevinBashWrite(activeDir, cwd, targetDir);
        if (ew) return ew;
        for (const src of pos) {
          const er = checkDevinBashRead(activeDir, cwd, src);
          if (er) return er;
          if (exe === 'mv') {
            const es = checkDevinBashWrite(activeDir, cwd, src);
            if (es) return es;
          }
          const ed = checkDevinBashWrite(activeDir, cwd, path.join(targetDir, path.basename(src)));
          if (ed) return ed;
        }
      } else if (pos.length >= 2) {
        const dest = pos[pos.length - 1];
        const ew = checkDevinBashWrite(activeDir, cwd, dest);
        if (ew) return ew;
        for (const src of pos.slice(0, -1)) {
          const er = checkDevinBashRead(activeDir, cwd, src);
          if (er) return er;
          if (exe === 'mv') {
            const es = checkDevinBashWrite(activeDir, cwd, src);
            if (es) return es;
          }
          if (dest.endsWith('/') || (fs.existsSync(path.resolve(cwd, dest)) && fs.statSync(path.resolve(cwd, dest)).isDirectory())) {
            const ed = checkDevinBashWrite(activeDir, cwd, path.join(dest, path.basename(src)));
            if (ed) return ed;
          }
        }
      }
      continue;
    }
    if (exe === 'dd') {
      for (const arg of args) {
        if (arg.startsWith('of=')) {
          const ew = checkDevinBashWrite(activeDir, cwd, arg.slice(3));
          if (ew) return ew;
        }
        if (arg.startsWith('if=')) {
          const er = checkDevinBashRead(activeDir, cwd, arg.slice(3));
          if (er) return er;
        }
      }
      continue;
    }
    if (PATTERN_TOOLS.has(exe) || exe === 'sed') {
      const err = handleDevinPatternTool(activeDir, cwd, exe, args);
      if (err) return err;
      continue;
    }
    if (exe === 'git') {
      if (envAssignments.some((e) => GIT_CONFIG_ENV_RE.test(e))) {
        return 'Autoresearch eval-guard: GIT_CONFIG* environment overrides are forbidden with git during an active run.';
      }
      const err = handleDevinGit(activeDir, cwd, words, manifest, { outerCwd: cwd, depth: aliasDepth });
      if (err) return err;
      continue;
    }
    if (PATCH_EXES.has(exe)) {
      const err = handleDevinPatchExe(activeDir, cwd, args);
      if (err) return err;
      continue;
    }
    if (exe === 'curl' || exe === 'wget') {
      const err = handleDevinCurlWget(activeDir, cwd, args);
      if (err) return err;
      continue;
    }
    if (EXPLICIT_READ_EXES.has(exe)) {
      for (const p of positionalArgs(args).pos) {
        const err = checkDevinBashRead(activeDir, cwd, p);
        if (err) return err;
      }
      continue;
    }
    if (INTERPRETER_EXES.has(exe)) {
      if (exe === 'node') {
        let safeForCanonical = true;
        let scriptIdx = -1;
        for (let i = 0; i < args.length; i += 1) {
          const tok = args[i];
          if (tok === '--') { scriptIdx = i + 1; break; }
          if (!tok.startsWith('-')) { scriptIdx = i; break; }
          const opt = tok.includes('=') ? tok.slice(0, tok.indexOf('=')) : tok;
          if (['--no-warnings', '--no-deprecation', '--trace-warnings', '--enable-source-maps'].includes(opt)) continue;
          if (opt === '--conditions') { if (!tok.includes('=')) i += 1; continue; }
          safeForCanonical = false;
          if (['-e', '--eval', '-p', '--print', '-r', '--require', '--import', '--loader', '--experimental-loader'].includes(opt) && !tok.includes('=')) {
            i += 1;
          }
        }
        if (safeForCanonical && scriptIdx >= 0 && scriptIdx < args.length) {
          const cliName = resolveDevinCanonicalCliName(cwd, args[scriptIdx]);
          if (cliName) {
            const cliErr = handleDevinCanonicalCli(activeDir, cwd, manifest, cliName, args.slice(scriptIdx + 1), aliasDepth);
            if (cliErr) return cliErr;
            continue;
          }
        }
      }
      const inPlace = (exe === 'perl' || exe === 'ruby') && args.some((a) => /^-[^-]*i/.test(a));
      for (const code of extractInlineCodesFromArgs(args)) {
        const inlineErr = checkDevinInlineScript(activeDir, cwd, code, { isNode: exe === 'node' });
        if (inlineErr) return inlineErr;
      }
      for (const p of positionalArgs(args).pos) {
        if (inPlace) {
          const ew = checkDevinBashWrite(activeDir, cwd, p);
          if (ew) return ew;
        } else if (isPathLike(p, cwd, manifest)) {
          const er = checkDevinBashRead(activeDir, cwd, p);
          if (er) return er;
        }
      }
      continue;
    }
    // Generic positional read catch-all (e.g., base64, cut, tac)
    for (const p of positionalArgs(args).pos) {
      if (isPathLike(p, cwd, manifest) || /(?:^|[\\/])repairs(?:[\\/]|$)|\.patch$/i.test(p)) {
        const err = checkDevinBashRead(activeDir, cwd, p);
        if (err) return err;
      }
    }
  }
  return null;
}

try {
  if (!isEnabled(HOOK_NAME)) emitPass();

  const stdin = readStdinJson();
  if (!stdin || typeof stdin.tool_name !== 'string') emitPass();

  const toolName = stdin.tool_name;
  const cwd = getProjectDir(stdin);
  const activeRuns = findActiveRuns(cwd);

  const extRes = evaluateExternalToolGuard(cwd, activeRuns, toolName, stdin.tool_input);
  if (extRes) {
    if (extRes.action === 'block') emitBlock(extRes.reason);
    emitPass();
  }

  const isShell = SHELL_TOOLS.has(toolName);
  if (!isShell && !READ_TOOLS.has(toolName) && !WRITE_TOOLS.has(toolName)) emitPass();

  if (isShell) {
    const command = typeof stdin.tool_input?.command === 'string' ? stdin.tool_input.command : '';
    if (!command) emitPass();
    const dirsToCheck = activeRuns.length > 0 ? activeRuns.map((r) => r.dir) : [null];
    for (const dir of dirsToCheck) {
      const shellErr = evaluateDevinShell(dir, cwd, command, 0);
      if (shellErr) emitBlock(shellErr);
    }
    emitPass();
  }

  const targetPaths = extractToolPaths(toolName, stdin.tool_input);
  if (targetPaths.length === 0) emitPass();

  for (const targetPath of targetPaths) {
    const cpCheck = checkControlPlaneGuard(cwd, toolName, targetPath, activeRuns);
    if (cpCheck && cpCheck.action === 'block') emitBlock(cpCheck.reason);
    if (activeRuns.length === 0) continue;

    let anyManifest = false;
    for (const ar of activeRuns) {
      const rsiCheck = checkRsiManifestGuard(ar.dir, cwd, toolName, targetPath);
      if (rsiCheck) {
        anyManifest = true;
        if (rsiCheck.action === 'block') emitBlock(rsiCheck.reason);
      }
    }
    if (anyManifest) continue;

    if (WRITE_TOOLS.has(toolName) && isProtectedEvalPath(targetPath)) {
      emitBlock('Autoresearch eval-guard: editing a protected holdout/evaluation file during an active experiment run is forbidden. Set AR_DISABLE_EVAL_GUARD=1 to override.');
    }
  }

  emitPass();
} catch {
  emitPass();
}
