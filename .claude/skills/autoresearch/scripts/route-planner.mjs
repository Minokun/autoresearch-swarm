#!/usr/bin/env node

// Canonical zero-dependency route & cross-skill planner CLI for autoresearch.
// Exclusive writer for route-plan.json and orchestrator-state.json.
// Never persists host-capabilities.json; cap-scan emits SHA-256 snapshot on stdout only.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  canonicalJson,
  realpathSafe,
  sha256Buffer,
  sha256FileChunked,
  toPosix,
  withFileLock,
  writeJsonAtomic,
} from './rsi-lib/locks.mjs';
import { resolveRunDirInsideAutoresearch } from './rsi-lib/contract.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MAX_CAP_FILES = 200;
const MAX_CAP_READ_BYTES = 4096;
const MAX_DAG_NODES = 12;
const MAX_REPLANS = 3;
const MAX_EXPLORE_TO_RSI_SWITCHES = 2;
const VALID_TRIGGERS = new Set(['SCOPE_EXHAUSTED', 'L3_BLOCKED', 'BELOW_MPES', 'PLATEAU', 'EXTERNAL_FAILED']);
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/i;

const FALLBACK_INTERNAL_SUBCOMMANDS = [
  'autoresearch', 'rsi', 'discover', 'plan', 'debug', 'fix', 'security', 'ship',
  'scenario', 'predict', 'learn', 'reason', 'probe', 'improve', 'evals', 'regression',
];

const BOOLEAN_FLAGS = new Set(['pretty', 'help', 'dry-run']);

const EXTERNAL_WRITE_RULES = [
  { name: 'git_push', re: /\bgit\s+(?:-[^\s]+\s+)*push\b/i },
  { name: 'gh_pr_merge', re: /\bgh\s+pr\s+merge\b/i },
  { name: 'pkg_publish', re: /\b(?:npm|yarn|pnpm)\s+publish\b/i },
  { name: 'twine_upload', re: /\btwine\s+upload\b/i },
  { name: 'curl_write', re: /\bcurl\b[^;&|]*(?:(?:-X|--request)\s*(?:['"]?)(?:POST|PUT|PATCH|DELETE)\b|--data(?:-[a-z]+)?(?:\s|=)|(?:^|\s)-d(?:\s|=))/i },
  { name: 'wget_post', re: /\bwget\b[^;&|]*--post-(?:data|file)\b/i },
];

const UNSAFE_PREDICATE_RULES = [
  { name: 'cmd_sub_backtick', re: /`/ },
  { name: 'cmd_sub_dollar', re: /\$\(/ },
  { name: 'rm_rf', re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r/i },
  { name: 'sudo', re: /\bsudo\b/i },
  { name: 'mkfs', re: /\bmkfs(?:\.[a-z0-9]+)?\b/i },
  { name: 'dd_if', re: /\bdd\s+if=/i },
  { name: 'chmod_777', re: /\bchmod\s+(?:-R\s+)?777\b/i },
  { name: 'pipe_to_shell', re: /\|\s*(?:sh|bash|zsh)\b/i },
];

const SIBLING_RUN_MARKERS = [
  'rsi-manifest.json', 'handoff.json', 'discovery-state.json', 'research-charter.md',
  'stage-ledger.json', 'swarm-state.json', 'orchestrator-state.json', 'route-plan.json',
  '.ar-active', 'task-brief.md',
];

function die(msg, code = 2) {
  console.error(`route-planner error: ${msg}`);
  process.exit(code);
}

function emitJson(obj, pretty = false) {
  console.log(JSON.stringify(obj, null, pretty ? 2 : undefined));
}

function parseStrictBool(key, raw) {
  const norm = String(raw ?? '').trim().toLowerCase();
  if (norm === 'true' || norm === '1') return true;
  if (norm === 'false' || norm === '0') return false;
  die(`Invalid boolean value for --${key}: ${raw} (expected true|false|1|0)`, 64);
}

function parseFlags(argv, allowedKeys = []) {
  const allowed = new Set(allowedKeys);
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '-h' || tok === '--help') {
      flags.help = true;
      continue;
    }
    if (!tok.startsWith('--')) die(`Unexpected positional argument: ${tok}`, 64);
    const eq = tok.indexOf('=');
    let key;
    let val;
    if (eq !== -1) {
      key = tok.slice(2, eq);
      val = tok.slice(eq + 1);
      if (BOOLEAN_FLAGS.has(key)) val = parseStrictBool(key, val);
    } else {
      key = tok.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        val = true;
      } else {
        if (i + 1 >= argv.length) die(`Missing value for --${key}`, 64);
        val = argv[++i];
      }
    }
    if (allowed.size > 0 && !allowed.has(key) && key !== 'pretty' && key !== 'help') {
      die(`Unknown flag --${key}`, 64);
    }
    flags[key] = val;
  }
  return flags;
}

function sanitizeText(raw, maxLen = 160) {
  return String(raw || '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[`$(){};|<>\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function readFirstBytes(filePath, maxBytes = MAX_CAP_READ_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return n > 0 ? buf.subarray(0, n).toString('utf8') : '';
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function parseFrontmatter(text) {
  const m = String(text || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1].trim().toLowerCase();
    const val = kv[2].trim().replace(/^["']|["']$/g, '');
    out[key] = sanitizeText(val, 200);
  }
  return out;
}

function collectSkillFiles(repoRoot) {
  const home = os.homedir();
  const baseDirs = [
    path.join(repoRoot, '.claude', 'skills'),
    path.join(home, '.claude', 'skills'),
    path.join(home, '.agents', 'skills'),
    path.join(home, '.gemini', 'config', 'skills'),
  ];
  const pluginsDir = path.join(home, '.gemini', 'config', 'plugins');
  if (fs.existsSync(pluginsDir)) {
    try {
      for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        baseDirs.push(path.join(pluginsDir, entry.name, 'skills'));
      }
    } catch { /* ignore */ }
  }
  const files = [];
  const seen = new Set();
  for (const dir of baseDirs) {
    if (files.length >= MAX_CAP_FILES) break;
    if (!fs.existsSync(dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (files.length >= MAX_CAP_FILES) break;
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const skillMd = path.join(dir, ent.name, 'SKILL.md');
      if (!fs.existsSync(skillMd)) continue;
      const real = realpathSafe(skillMd);
      if (seen.has(real)) continue;
      seen.add(real);
      files.push({ skillDirName: sanitizeText(ent.name, 64), skillMd: real });
    }
  }
  return files;
}

function loadExternalCapsPolicy(repoRoot) {
  const policyPath = path.join(repoRoot, 'autoresearch', 'external-caps-policy.json');
  if (!fs.existsSync(policyPath)) return { loaded: false, skills: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { loaded: false, skills: {} };
    const skills = parsed.skills && typeof parsed.skills === 'object' && !Array.isArray(parsed.skills) ? parsed.skills : {};
    return { loaded: true, skills };
  } catch {
    return { loaded: false, skills: {} };
  }
}

export function runCapScan(repoRoot) {
  const root = realpathSafe(repoRoot);
  const policy = loadExternalCapsPolicy(root);
  const files = collectSkillFiles(root);
  const externalSkills = [];
  for (const f of files) {
    const head = readFirstBytes(f.skillMd, MAX_CAP_READ_BYTES);
    const fm = parseFrontmatter(head);
    const name = sanitizeText(fm.name || f.skillDirName, 64);
    if (!name || name === 'autoresearch' || name.startsWith('autoresearch:')) continue;
    const pol = policy.skills[name] || policy.skills[`skill:${name}`] || null;
    externalSkills.push({
      id: `skill:${name}`,
      name,
      description: sanitizeText(fm.description || '', 160),
      trust_tier: pol && typeof pol.trust_tier === 'string' ? sanitizeText(pol.trust_tier, 32) : 'unverified',
      side_effect: pol && typeof pol.side_effect === 'string' ? sanitizeText(pol.side_effect, 32) : 'unknown',
      execution_gate: pol && typeof pol.execution_gate === 'string' ? sanitizeText(pol.execution_gate, 32) : 'manual_signoff_only',
    });
  }
  externalSkills.sort((a, b) => a.id.localeCompare(b.id));

  let internalSubcommands = [...FALLBACK_INTERNAL_SUBCOMMANDS];
  const skillMdPath = path.join(root, '.claude', 'skills', 'autoresearch', 'SKILL.md');
  if (fs.existsSync(skillMdPath)) {
    const txt = readFirstBytes(skillMdPath, 8192);
    const found = [];
    for (const line of txt.split(/\r?\n/)) {
      const m = line.match(/^\|\s*`autoresearch(?:\s+([a-z-]+))?`\s*\|/);
      if (m) {
        const sub = m[1] ? m[1].trim() : 'autoresearch';
        if (!found.includes(sub)) found.push(sub);
      }
    }
    if (found.length >= 12) internalSubcommands = found;
  }

  const snapshotPayload = {
    internal_subcommands: internalSubcommands,
    external_skills: externalSkills,
    policy_loaded: policy.loaded,
    scanned_files: files.length,
  };
  return {
    ok: true,
    cap_snapshot_sha256: sha256Buffer(canonicalJson(snapshotPayload)),
    ...snapshotPayload,
  };
}

export function screenExternalWrite(cmd) {
  const text = String(cmd || '').trim();
  if (!text) return { ok: false, reason: 'empty_command' };
  for (const rule of EXTERNAL_WRITE_RULES) {
    if (rule.re.test(text)) {
      return { ok: false, reason: `external_write_blocked:${rule.name}` };
    }
  }
  return { ok: true };
}

function screenPredicate(cmd) {
  const text = String(cmd || '').trim();
  if (!text) return { ok: false, reason: 'empty_predicate' };
  for (const rule of UNSAFE_PREDICATE_RULES) {
    if (rule.re.test(text)) return { ok: false, reason: `unsafe_predicate:${rule.name}` };
  }
  return screenExternalWrite(text);
}

function buildInitialDag(goal, capScan, opts = {}) {
  const g = String(goal || '').toLowerCase();
  const hasBugOrSec = /\b(fix|bug|crash|fail|error|broken|cve|security|owasp|audit|harden)\b|报错|修复|崩溃|安全|漏洞/.test(g);
  const hasSecurity = /\b(security|cve|owasp|harden|auth|injection)\b|安全|漏洞/.test(g);
  const hasExplore = /\b(discover|explore|new paradigm|scope_exhausted|axis|gpu|dataset|architecture swap)\b|探索|新路线|范式|突破|到头|重训/.test(g);
  const hasUnmeasurable = /\b(unmeasurable|no metric|l3_blocked|prd|ux)\b|不可验证|没指标/.test(g);
  const hasRsi = /\b(rsi|optimize|sharpe|f1|recall|latency|metric|score|benchmark)\b|优化|自进化|提升指标/.test(g);

  const nodes = [];
  const addNode = (node) => {
    if (nodes.length >= MAX_DAG_NODES) return;
    nodes.push({
      id: node.id,
      kind: node.kind || 'internal',
      target: node.target,
      eval_profile: node.eval_profile ?? null,
      fallback_node: node.fallback_node ?? null,
      trust_tier: node.trust_tier || 'builtin',
      side_effect: node.side_effect || 'repo_scoped',
      execution_gate: node.execution_gate || 'standard',
      status: 'pending',
    });
  };

  if (hasBugOrSec) {
    addNode({ id: 'n_foundation', target: hasSecurity ? 'security' : 'debug', eval_profile: null });
    addNode({ id: 'n_fix', target: 'fix', eval_profile: null, fallback_node: 'n_foundation' });
    addNode({ id: 'n_verify_reg', target: 'regression', eval_profile: null });
  } else if (hasUnmeasurable) {
    addNode({ id: 'n_plan_contract', target: 'plan', eval_profile: 'explore' });
    addNode({ id: 'n_eval_audit_explore', target: 'eval-audit', eval_profile: 'explore', fallback_node: 'n_plan_contract' });
    addNode({ id: 'n_tdd_ladder', target: 'fix', eval_profile: null });
  } else if (hasExplore) {
    addNode({ id: 'n_discover', target: 'discover', eval_profile: 'explore' });
    addNode({ id: 'n_staged', target: 'staged-research', eval_profile: 'explore', fallback_node: 'n_discover' });
    addNode({ id: 'n_reason', target: 'reason', eval_profile: null, fallback_node: 'n_staged' });
    addNode({ id: 'n_eval_audit_strict', target: 'eval-audit', eval_profile: 'strict' });
    addNode({ id: 'n_rsi', target: 'rsi', eval_profile: 'strict', fallback_node: 'n_eval_audit_strict' });
  } else if (hasRsi) {
    addNode({ id: 'n_plan', target: 'plan', eval_profile: null });
    addNode({ id: 'n_eval_audit_strict', target: 'eval-audit', eval_profile: 'strict', fallback_node: 'n_plan' });
    addNode({ id: 'n_rsi', target: 'rsi', eval_profile: 'strict', fallback_node: 'n_eval_audit_strict' });
    addNode({ id: 'n_evals', target: 'evals', eval_profile: 'strict' });
  } else {
    addNode({ id: 'n_probe', target: 'probe', eval_profile: null });
    addNode({ id: 'n_reason', target: 'reason', eval_profile: null, fallback_node: 'n_probe' });
    addNode({ id: 'n_plan', target: 'plan', eval_profile: null });
  }

  if (opts.includeExternal && capScan?.external_skills?.length > 0) {
    const ext = capScan.external_skills[0];
    if (nodes.length < MAX_DAG_NODES) {
      addNode({
        id: 'n_ext_assist',
        kind: 'external',
        target: ext.id,
        eval_profile: null,
        fallback_node: nodes[0]?.id || null,
        trust_tier: ext.trust_tier,
        side_effect: ext.side_effect,
        execution_gate: ext.execution_gate,
      });
    }
  }

  return nodes;
}

function runGit(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
}

function parseGitStatusPorcelainZ(repoRoot) {
  const res = spawnSync('git', ['status', '--porcelain=v1', '-z', '-uall'], {
    cwd: repoRoot,
    encoding: 'buffer',
    maxBuffer: 20 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error((res.stderr ? res.stderr.toString('utf8') : 'git status failed').trim());
  }
  const buf = res.stdout || Buffer.alloc(0);
  const tokens = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      tokens.push(buf.subarray(start, i).toString('utf8'));
      start = i + 1;
    }
  }
  const trackedChanged = [];
  const untracked = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const p1 = toPosix(rec.slice(3));
    if (xy === '??') {
      untracked.push(p1);
    } else {
      trackedChanged.push(p1);
      if ((xy[0] === 'R' || xy[0] === 'C') && i + 1 < tokens.length) {
        const p2 = toPosix(tokens[++i]);
        if (p2) trackedChanged.push(p2);
      }
    }
  }
  return { trackedChanged, untracked };
}

function isIgnoredRunMetaPath(rel, runDirRel) {
  const norm = toPosix(rel);
  if (!norm) return true;
  if (runDirRel && (norm === runDirRel || norm.startsWith(`${runDirRel}/`))) return true;
  if (!norm.startsWith('autoresearch/')) return false;
  if (norm === 'autoresearch/LEARNINGS.md' || norm === 'autoresearch/LEARNINGS.utility.json' || norm === 'autoresearch/playbook.md') return true;
  if (norm === 'autoresearch/holdout-ledger.json' || norm === 'autoresearch/.worktree-runs.json') return true;
  if (norm.startsWith('autoresearch/sim/')) return true;
  for (const marker of SIBLING_RUN_MARKERS) {
    if (norm.endsWith(`/${marker}`)) return true;
  }
  if (/^autoresearch\/[^/]+\//.test(norm)) return true;
  return false;
}

function resolveGitRepoRoot(explicitDir) {
  const base = explicitDir ? path.resolve(process.cwd(), String(explicitDir)) : process.cwd();
  const res = runGit(['rev-parse', '--show-toplevel'], base);
  if (res.status !== 0) die('Directory is not inside a git repository');
  return realpathSafe(res.stdout.trim());
}

function cmdCapScan(argv) {
  const flags = parseFlags(argv, ['repo-root']);
  if (flags.help) {
    console.log('Usage: route-planner.mjs cap-scan [--repo-root <dir>] [--pretty]');
    process.exit(0);
  }
  const repoRoot = resolveGitRepoRoot(flags['repo-root']);
  emitJson(runCapScan(repoRoot), Boolean(flags.pretty));
}

function cmdScreenExternalWrite(argv) {
  const flags = parseFlags(argv, ['cmd']);
  if (flags.help) {
    console.log('Usage: route-planner.mjs screen-external-write --cmd <command>');
    process.exit(0);
  }
  if (!flags.cmd) die('--cmd is required');
  const res = screenExternalWrite(flags.cmd);
  emitJson(res, Boolean(flags.pretty));
  if (!res.ok) process.exit(3);
}

function cmdPlan(argv) {
  const flags = parseFlags(argv, ['goal', 'run-dir', 'repo-root', 'dry-run']);
  if (flags.help) {
    console.log('Usage: route-planner.mjs plan --goal <text> --run-dir <dir> [--repo-root <dir>] [--dry-run] [--pretty]');
    process.exit(0);
  }
  if (!flags.goal) die('--goal is required');
  if (!flags['run-dir']) die('--run-dir is required');
  const repoRoot = resolveGitRepoRoot(flags['repo-root']);
  const rd = resolveRunDirInsideAutoresearch(repoRoot, flags['run-dir']);
  if (!rd.ok) die(rd.error, 3);
  const capScan = runCapScan(repoRoot);
  const nodes = buildInitialDag(flags.goal, capScan);
  const planDoc = {
    schema_version: '1.0',
    goal: sanitizeText(flags.goal, 400),
    run_dir: rd.rel,
    cap_snapshot_sha256: capScan.cap_snapshot_sha256,
    max_dag_nodes: MAX_DAG_NODES,
    max_replans: MAX_REPLANS,
    max_explore_to_rsi_switches: MAX_EXPLORE_TO_RSI_SWITCHES,
    replan_count: 0,
    explore_to_rsi_switches: 0,
    transition_signatures: [],
    transitions: [],
    nodes,
    updated_at: new Date().toISOString(),
  };
  const planPath = path.join(rd.absReal, 'route-plan.json');
  if (!flags['dry-run']) {
    withFileLock(`${planPath}.lock`, () => {
      writeJsonAtomic(planPath, planDoc);
    }, { label: 'route-plan' });
  }
  emitJson({
    ok: true,
    dry_run: Boolean(flags['dry-run']),
    route_plan_path: rd.rel + '/route-plan.json',
    plan: planDoc,
  }, Boolean(flags.pretty));
}

function cmdReplan(argv) {
  const flags = parseFlags(argv, ['run-dir', 'trigger', 'reason', 'repo-root']);
  if (flags.help) {
    console.log('Usage: route-planner.mjs replan --run-dir <dir> --trigger <SCOPE_EXHAUSTED|L3_BLOCKED|BELOW_MPES|PLATEAU|EXTERNAL_FAILED> [--reason <text>] [--repo-root <dir>]');
    process.exit(0);
  }
  if (!flags['run-dir']) die('--run-dir is required');
  if (!flags.trigger) die('--trigger is required');
  const trigger = String(flags.trigger).trim().toUpperCase();
  if (!VALID_TRIGGERS.has(trigger)) die(`Invalid --trigger: ${flags.trigger}`, 64);
  const repoRoot = resolveGitRepoRoot(flags['repo-root']);
  const rd = resolveRunDirInsideAutoresearch(repoRoot, flags['run-dir']);
  if (!rd.ok) die(rd.error, 3);
  const planPath = path.join(rd.absReal, 'route-plan.json');

  const out = withFileLock(`${planPath}.lock`, () => {
    if (!fs.existsSync(planPath)) {
      return { exitCode: 3, payload: { ok: false, reason: 'route_plan_not_found', error: `Missing ${planPath}` } };
    }
    const planDoc = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    const replanCount = Number(planDoc.replan_count || 0);
    const switches = Number(planDoc.explore_to_rsi_switches || 0);
    const sigs = Array.isArray(planDoc.transition_signatures) ? [...planDoc.transition_signatures] : [];
    const reasonText = sanitizeText(flags.reason || trigger, 200);
    const toTarget = (trigger === 'SCOPE_EXHAUSTED' || trigger === 'PLATEAU')
      ? 'staged-research'
      : (trigger === 'L3_BLOCKED' ? 'plan' : (trigger === 'EXTERNAL_FAILED' ? 'fallback' : 'halt'));
    const nextSwitchDelta = trigger === 'SCOPE_EXHAUSTED' || trigger === 'PLATEAU' ? 1 : 0;
    const signature = `${trigger}->${toTarget}:${reasonText}`;

    if (replanCount >= MAX_REPLANS) {
      return { exitCode: 3, payload: { ok: false, reason: 'replan_loop_blocked', detail: `replan_count (${replanCount}) reached max_replans (${MAX_REPLANS})` } };
    }
    if (switches + nextSwitchDelta > MAX_EXPLORE_TO_RSI_SWITCHES) {
      return { exitCode: 3, payload: { ok: false, reason: 'replan_loop_blocked', detail: `explore_to_rsi_switches exceeds ${MAX_EXPLORE_TO_RSI_SWITCHES}` } };
    }
    if (sigs.includes(signature)) {
      return { exitCode: 3, payload: { ok: false, reason: 'replan_loop_blocked', detail: `duplicate transition signature: ${signature}` } };
    }

    const nowIso = new Date().toISOString();
    const nodes = Array.isArray(planDoc.nodes) ? [...planDoc.nodes] : [];
    const newId = `n_replan_${replanCount + 1}`;
    if (nodes.length < MAX_DAG_NODES && toTarget !== 'halt' && toTarget !== 'fallback') {
      nodes.push({
        id: newId,
        kind: 'internal',
        target: toTarget,
        eval_profile: toTarget === 'staged-research' || toTarget === 'plan' ? 'explore' : 'strict',
        fallback_node: nodes[nodes.length - 1]?.id || null,
        trust_tier: 'builtin',
        side_effect: 'repo_scoped',
        execution_gate: 'standard',
        status: 'pending',
      });
    }

    const nextDoc = {
      ...planDoc,
      replan_count: replanCount + 1,
      explore_to_rsi_switches: switches + nextSwitchDelta,
      transition_signatures: [...sigs, signature],
      transitions: [
        ...(Array.isArray(planDoc.transitions) ? planDoc.transitions : []),
        { trigger, to: toTarget, reason: reasonText, signature, at: nowIso },
      ],
      nodes,
      updated_at: nowIso,
    };
    writeJsonAtomic(planPath, nextDoc);
    return { exitCode: 0, payload: { ok: true, trigger, next_target: toTarget, replan_count: nextDoc.replan_count, plan: nextDoc } };
  }, { label: 'route-plan' });

  emitJson(out.payload, Boolean(flags.pretty));
  if (out.exitCode !== 0) process.exit(out.exitCode);
}

function cmdStateUpdate(argv) {
  const flags = parseFlags(argv, ['run-dir', 'predicate', 'status', 'current-node', 'errors-remaining', 'pending-verify', 'repo-root']);
  if (flags.help) {
    console.log('Usage: route-planner.mjs state-update --run-dir <dir> [--predicate <cmd>] [--status <st>] [--current-node <id>] [--errors-remaining <n>] [--pending-verify <bool>] [--repo-root <dir>]');
    process.exit(0);
  }
  if (!flags['run-dir']) die('--run-dir is required');
  if (flags.predicate !== undefined) {
    const scr = screenPredicate(flags.predicate);
    if (!scr.ok) {
      emitJson({ ok: false, reason: scr.reason, error: `Refused unsafe/external-write --predicate (${scr.reason})` });
      process.exit(3);
    }
  }
  const repoRoot = resolveGitRepoRoot(flags['repo-root']);
  const rd = resolveRunDirInsideAutoresearch(repoRoot, flags['run-dir']);
  if (!rd.ok) die(rd.error, 3);
  const statePath = path.join(rd.absReal, 'orchestrator-state.json');

  const updated = withFileLock(`${statePath}.lock`, () => {
    let cur = {
      schema_version: '1.0',
      run_dir: rd.rel,
      status: 'active',
      predicate: null,
      current_node: null,
      errors_remaining: 0,
      pending_verify: false,
    };
    if (fs.existsSync(statePath)) {
      try {
        cur = { ...cur, ...JSON.parse(fs.readFileSync(statePath, 'utf8')) };
      } catch {
        // overwrite only if caller provided valid fields
      }
    }
    if (flags.predicate !== undefined) cur.predicate = String(flags.predicate).trim();
    if (flags.status !== undefined) cur.status = sanitizeText(flags.status, 40);
    if (flags['current-node'] !== undefined) cur.current_node = sanitizeText(flags['current-node'], 64);
    if (flags['errors-remaining'] !== undefined) {
      const n = Number(flags['errors-remaining']);
      if (!Number.isInteger(n) || n < 0) die('Invalid --errors-remaining (must be integer >= 0)', 64);
      cur.errors_remaining = n;
    }
    if (flags['pending-verify'] !== undefined) {
      cur.pending_verify = parseStrictBool('pending-verify', flags['pending-verify']);
    }
    cur.updated_at = new Date().toISOString();
    writeJsonAtomic(statePath, cur);
    return cur;
  }, { label: 'orchestrator-state' });

  emitJson({ ok: true, state_path: `${rd.rel}/orchestrator-state.json`, state: updated }, Boolean(flags.pretty));
}

function cmdSuspendRsi(argv) {
  const flags = parseFlags(argv, ['manifest', 'slug', 'reason', 'dry-run']);
  if (flags.help) {
    console.log('Usage: route-planner.mjs suspend-rsi --manifest <path> --slug <slug> [--reason <text>] [--dry-run]');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  if (!flags.slug) die('--slug is required');
  const slug = String(flags.slug).trim();
  if (!SLUG_RE.test(slug) || slug.includes('..')) die(`Invalid --slug: ${slug}`, 64);

  const manifestAbs = path.resolve(flags.manifest);
  if (!fs.existsSync(manifestAbs)) die(`Manifest not found: ${manifestAbs}`);
  const manifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
  const repoRoot = realpathSafe(manifest.repo_root);
  const runDirRel = toPosix(manifest.run_dir);
  const oldRunDirAbs = path.resolve(repoRoot, runDirRel);

  const tamperedFiles = [];
  const protectedHashes = manifest.protected_hashes && typeof manifest.protected_hashes === 'object'
    ? manifest.protected_hashes
    : {};
  for (const [rel, expected] of Object.entries(protectedHashes)) {
    const abs = path.resolve(repoRoot, rel);
    const actual = fs.existsSync(abs) ? sha256FileChunked(abs) : null;
    if (actual !== expected) {
      tamperedFiles.push({ path: toPosix(rel), expected, actual });
    }
  }
  if (tamperedFiles.length > 0) {
    emitJson({ ok: false, status: 'HaltedTampered', reason: 'protected_file_tampered', tampered_files: tamperedFiles }, Boolean(flags.pretty));
    process.exit(1);
  }

  const initialUntrackedPath = path.join(oldRunDirAbs, manifest.initial_untracked_file || 'initial-untracked.json');
  let initialUntracked = new Set();
  if (fs.existsSync(initialUntrackedPath)) {
    try {
      const arr = JSON.parse(fs.readFileSync(initialUntrackedPath, 'utf8'));
      if (Array.isArray(arr)) initialUntracked = new Set(arr.map(toPosix));
    } catch { /* ignore */ }
  }
  const initialTrackedDirty = manifest.initial_tracked_dirty || {};
  const st = parseGitStatusPorcelainZ(repoRoot);
  const dirtyFiles = [];
  for (const f of st.trackedChanged) {
    if (isIgnoredRunMetaPath(f, runDirRel)) continue;
    const expected = initialTrackedDirty[f];
    if (expected && sha256FileChunked(path.resolve(repoRoot, f)) === expected) continue;
    dirtyFiles.push(f);
  }
  for (const f of st.untracked) {
    if (isIgnoredRunMetaPath(f, runDirRel)) continue;
    if (initialUntracked.has(f)) continue;
    dirtyFiles.push(f);
  }
  if (dirtyFiles.length > 0) {
    emitJson({ ok: false, status: 'HaltedPendingCleanup', reason: 'dirty_working_tree', dirty_files: dirtyFiles }, Boolean(flags.pretty));
    process.exit(3);
  }

  if (flags['dry-run']) {
    emitJson({
      ok: true,
      dry_run: true,
      status: 'WouldSuspendForExplore',
      next_branch: `research/${slug}`,
      next_run_dir: `autoresearch/staged-${slug}`,
    }, Boolean(flags.pretty));
    return;
  }

  const rsiGatePath = path.join(SCRIPT_DIR, 'rsi-gate.mjs');
  const finRes = spawnSync('node', [rsiGatePath, 'finalize', '--manifest', manifestAbs, '--skip-holdout'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  if (finRes.status === 1) {
    emitJson({ ok: false, status: 'HaltedTampered', detail: String(finRes.stdout || finRes.stderr || '').slice(-400) }, Boolean(flags.pretty));
    process.exit(1);
  }
  if (finRes.status !== 0) {
    emitJson({ ok: false, status: 'HaltedPendingCleanup', finalize_exit: finRes.status, detail: String(finRes.stdout || finRes.stderr || '').slice(-400) }, Boolean(flags.pretty));
    process.exit(3);
  }

  // 4 shutdown assertions on old run
  const activeExists = fs.existsSync(path.join(oldRunDirAbs, '.ar-active'));
  const freshManifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
  const closedOk = freshManifest.status === 'closed' && Boolean(freshManifest.closed_at);
  const originRoot = freshManifest.origin_repo_root ? realpathSafe(freshManifest.origin_repo_root) : repoRoot;
  let stillRegistered = false;
  const regPath = path.join(originRoot, 'autoresearch', '.worktree-runs.json');
  if (fs.existsSync(regPath)) {
    try {
      const entries = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      if (Array.isArray(entries)) {
        stillRegistered = entries.some((e) => e && e.run_dir_abs && realpathSafe(e.run_dir_abs) === realpathSafe(oldRunDirAbs));
      }
    } catch { /* ignore */ }
  }
  const activeWorktrees = Object.values(freshManifest.swarm_worktrees || {}).filter((w) => w && w.path && fs.existsSync(w.path));

  if (activeExists || !closedOk || stillRegistered || activeWorktrees.length > 0) {
    emitJson({
      ok: false,
      status: 'HaltedPendingCleanup',
      assertions: {
        active_marker_removed: !activeExists,
        manifest_closed: closedOk,
        worktree_unregistered: !stillRegistered,
        no_active_worktrees: activeWorktrees.length === 0,
      },
    }, Boolean(flags.pretty));
    process.exit(3);
  }

  const handoff = {
    version: '2.1.0',
    source: 'rsi',
    status: 'SUSPENDED_FOR_EXPLORE',
    timestamp: new Date().toISOString(),
    suspended_run_dir: runDirRel,
    reason: sanitizeText(flags.reason || 'Suspended RSI to explore new paradigm', 240),
    next_branch: `research/${slug}`,
    next_run_dir: `autoresearch/staged-${slug}`,
    next_recommended_stage: 'staged-research',
  };
  const handoffPath = path.join(oldRunDirAbs, 'handoff.json');
  writeJsonAtomic(handoffPath, handoff);
  let mirroredHandoffPath = null;
  if (originRoot !== repoRoot) {
    mirroredHandoffPath = path.join(originRoot, runDirRel, 'handoff.json');
    writeJsonAtomic(mirroredHandoffPath, handoff);
  }

  emitJson({
    ok: true,
    status: 'SuspendedForExplore',
    next_branch: handoff.next_branch,
    next_run_dir: handoff.next_run_dir,
    handoff_path: handoffPath,
    mirrored_handoff_path: mirroredHandoffPath,
  }, Boolean(flags.pretty));
}

if (process.argv[1] && realpathSafe(process.argv[1]) === realpathSafe(fileURLToPath(import.meta.url))) {
  const sub = process.argv[2];
  const rest = process.argv.slice(3);
  switch (sub) {
    case 'cap-scan':
      cmdCapScan(rest);
      break;
    case 'screen-external-write':
      cmdScreenExternalWrite(rest);
      break;
    case 'plan':
      cmdPlan(rest);
      break;
    case 'replan':
      cmdReplan(rest);
      break;
    case 'state-update':
      cmdStateUpdate(rest);
      break;
    case 'suspend-rsi':
      cmdSuspendRsi(rest);
      break;
    case '--help':
    case '-h':
    case 'help':
    case undefined:
      console.log('Usage: route-planner.mjs {cap-scan|screen-external-write|plan|replan|state-update|suspend-rsi} [options]');
      process.exit(0);
      break;
    default:
      die(`Unknown subcommand: ${sub}`, 64);
  }
}
