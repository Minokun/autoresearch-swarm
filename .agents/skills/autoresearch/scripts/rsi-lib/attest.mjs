import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  canonicalJson,
  sha256Buffer,
} from './locks.mjs';
import {
  computeContractSha256,
  contractPathForRun,
  loadContract,
} from './contract.mjs';
import {
  EVAL_AUDIT_FILE,
  loadEvalAuditDoc,
} from './eval-audit.mjs';
import { loadStageLedger } from './stage-holdout.mjs';

export const ATTEST_FILE = 'eval-attest.jsonl';
export const ATTEST_VERSION = 1;
export const ATTEST_GENESIS_DIGEST = '0'.repeat(64);
export const ATTEST_MAX_AGENT_META_BYTES = 4096;
export const ATTEST_ENV_SCRUB_RE = /^(?:AR_ATTEST_|AR_FAULT_)/;
export const ATTEST_ENV_ALLOWLIST = Object.freeze([
  'NODE_ENV',
  'PYTHONHASHSEED',
  'TZ',
  'LC_ALL',
  'LANG',
  'CUDA_VISIBLE_DEVICES',
  'OMP_NUM_THREADS',
  'OPENBLAS_NUM_THREADS',
  'MKL_NUM_THREADS',
]);
export const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASS|AUTH|CRED|URL|COOKIE/i;
export const SECRET_VALUE_RE = /(?:sk-|ghp_|AKIA|Bearer\s|-----BEGIN\s|:\/\/[^\s/@]+:[^\s/@]+@)/i;
export const ATTEST_AGENT_META_KEYS = Object.freeze([
  'model',
  'provider',
  'retry_count',
  'temperature',
  'seed',
  'prompt_hash',
]);
const ATTEST_AGENT_META_KEY_SET = new Set(ATTEST_AGENT_META_KEYS);

export const ATTEST_ERROR_CODES = Object.freeze([
  'attest-hmac-key-missing',
  'attest-hmac-key-mode-mismatch',
  'attest-hmac-stripped',
  'attest-hmac-mismatch',
  'attest-sidecar-missing',
  'attest-anchor-count-mismatch',
  'attest-header-mismatch',
  'attest-row-digest-mismatch',
  'attest-tsv-tail-unattested',
  'attest-tampered',
]);
const ATTEST_ERROR_CODE_SET = new Set(ATTEST_ERROR_CODES);

export function isHardAttestFailure(code) {
  return typeof code === 'string' && ATTEST_ERROR_CODE_SET.has(code);
}

export function attestPathForRun(runDirAbs) {
  return path.join(runDirAbs, ATTEST_FILE);
}

export function buildSanitizedSubprocessEnv(baseEnv = process.env) {
  const out = {};
  if (!baseEnv || typeof baseEnv !== 'object') return out;
  for (const key of Object.keys(baseEnv)) {
    if (ATTEST_ENV_SCRUB_RE.test(key)) continue;
    out[key] = baseEnv[key];
  }
  return out;
}

export function hmacSha256Hex(key, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return crypto.createHmac('sha256', String(key)).update(buf).digest('hex');
}

export function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function computeHeadHmac(key, headDigest, rowCount) {
  return hmacSha256Hex(key, canonicalJson({ head: headDigest, count: Number(rowCount) }));
}

let _cachedEnvFp = null;

function readVersionLine(bin, args) {
  try {
    const res = spawnSync(bin, args, {
      encoding: 'utf8',
      timeout: 5000,
      env: buildSanitizedSubprocessEnv(process.env),
    });
    if (res.error || res.status !== 0) return null;
    const raw = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    if (!raw) return null;
    return raw.split(/\r?\n/)[0].trim() || null;
  } catch {
    return null;
  }
}

export function getEnvFingerprint() {
  if (_cachedEnvFp) return _cachedEnvFp;
  const envOut = {};
  for (const k of ATTEST_ENV_ALLOWLIST) {
    if (SECRET_KEY_RE.test(k)) continue;
    const val = process.env[k];
    if (val !== undefined) {
      envOut[k] = String(val);
    }
  }
  const pyVer = readVersionLine('python3', ['--version']) || readVersionLine('python', ['--version']);
  _cachedEnvFp = {
    node_version: process.version,
    git_version: readVersionLine('git', ['--version']),
    python_version: pyVer,
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    env: envOut,
  };
  return _cachedEnvFp;
}

export function computeEnvFingerprintSha(envFp) {
  return sha256Buffer(canonicalJson(envFp));
}

export function computeEnvDriftKeys(baselineEnvFp, currentEnvFp) {
  if (!baselineEnvFp || typeof baselineEnvFp !== 'object' || !currentEnvFp || typeof currentEnvFp !== 'object') {
    return [];
  }
  const drift = [];
  for (const k of ['node_version', 'git_version', 'python_version', 'platform', 'arch', 'release']) {
    if ((baselineEnvFp[k] ?? null) !== (currentEnvFp[k] ?? null)) {
      drift.push(k);
    }
  }
  const bEnv = baselineEnvFp.env && typeof baselineEnvFp.env === 'object' ? baselineEnvFp.env : {};
  const cEnv = currentEnvFp.env && typeof currentEnvFp.env === 'object' ? currentEnvFp.env : {};
  const envKeys = new Set([...Object.keys(bEnv), ...Object.keys(cEnv)]);
  for (const ek of Array.from(envKeys).sort()) {
    if (SECRET_KEY_RE.test(ek)) continue;
    const bv = Object.prototype.hasOwnProperty.call(bEnv, ek) ? bEnv[ek] : undefined;
    const cv = Object.prototype.hasOwnProperty.call(cEnv, ek) ? cEnv[ek] : undefined;
    if (bv !== cv) {
      drift.push(`env.${ek}`);
    }
  }
  return Array.from(new Set(drift)).sort();
}

export function resolveEvalAuditDocForIntent(runDirAbs, stagedEntries) {
  if (Array.isArray(stagedEntries)) {
    const entry = stagedEntries.find((e) => e && e.file === EVAL_AUDIT_FILE);
    if (entry) {
      if (entry.content === null || entry.content === undefined) return null;
      const raw = Buffer.isBuffer(entry.content) ? entry.content.toString('utf8') : String(entry.content);
      return JSON.parse(raw);
    }
  }
  return loadEvalAuditDoc(runDirAbs);
}

export function computeEvaluatorConfigHash(manifest, evalAuditDoc) {
  const sh = manifest?.soft_hurt && typeof manifest.soft_hurt === 'object' ? manifest.soft_hurt : {};
  const staticSoftHurt = {
    mode: sh.mode ?? 'observe',
    max_count: sh.max_count ?? null,
    margin: sh.margin ?? 0,
    noise_floor: sh.noise_floor ?? 0,
    repair_max: sh.repair_max ?? 3,
    scale: sh.scale ?? null,
  };
  const holdoutRaw = manifest?.holdout_cmd && String(manifest.holdout_cmd).trim()
    ? String(manifest.holdout_cmd).trim()
    : null;
  const holdoutCmdSha = holdoutRaw ? sha256Buffer(holdoutRaw) : null;

  // Strictly read by_profile.strict — NEVER fall back to latest
  const strictRec = evalAuditDoc?.by_profile?.strict && typeof evalAuditDoc.by_profile.strict === 'object'
    ? evalAuditDoc.by_profile.strict
    : null;
  const evalAuditStrict = strictRec
    ? {
        profile: strictRec.profile ?? 'strict',
        command_hashes: strictRec.command_hashes ?? null,
        evaluator_script_hashes: strictRec.evaluator_script_hashes ?? null,
        contract_sha256: strictRec.contract_sha256 ?? null,
      }
    : null;

  const payload = {
    verify_cmd: manifest?.verify_cmd ?? null,
    confirm_cmd: manifest?.confirm_cmd ?? null,
    guard_cmd: manifest?.guard_cmd ?? null,
    smoke_cmd: manifest?.smoke_cmd ?? null,
    holdout_cmd_sha256: holdoutCmdSha,
    metric: manifest?.metric ?? null,
    direction: manifest?.direction ?? null,
    min_delta: manifest?.min_delta ?? 0,
    confirm_min_delta: manifest?.confirm_min_delta ?? 0,
    confirm_seeds: manifest?.confirm_seeds ?? null,
    guard_metric_rules: Array.isArray(manifest?.guard_metric_rules) ? manifest.guard_metric_rules : [],
    soft_hurt: staticSoftHurt,
    bootstrap_ci: Boolean(manifest?.bootstrap_ci),
    bootstrap_alpha: manifest?.bootstrap_alpha ?? null,
    objective_mode: manifest?.objective_mode ?? 'scalar',
    objectives: Array.isArray(manifest?.objectives) ? manifest.objectives : null,
    timeout_sec: manifest?.timeout_sec ?? null,
    confirm_timeout_sec: manifest?.confirm_timeout_sec ?? null,
    scope: Array.isArray(manifest?.scope) ? manifest.scope : [],
    holdout_patterns: Array.isArray(manifest?.holdout_patterns) ? manifest.holdout_patterns : [],
    protected_hashes: manifest?.protected_hashes && typeof manifest.protected_hashes === 'object' ? manifest.protected_hashes : {},
    external_tool_hashes: manifest?.external_tool_hashes && typeof manifest.external_tool_hashes === 'object' ? manifest.external_tool_hashes : {},
    eval_audit_strict: evalAuditStrict,
  };

  return {
    hash: sha256Buffer(canonicalJson(payload)),
    eval_audit_slot: evalAuditStrict ? 'strict' : 'none',
  };
}

export function computeDatasetFingerprint(manifest, runDirAbs, evalAuditDoc) {
  // 1) outcome-contract.json
  const cp = contractPathForRun(runDirAbs);
  if (fs.existsSync(cp)) {
    const loaded = loadContract(cp);
    if (loaded.exists && !loaded.corrupt && loaded.contract) {
      const sha = loaded.contract.contract_sha256 || computeContractSha256(loaded.contract);
      return {
        dataset_fingerprint: sha,
        dataset_fp_mode: 'contract',
        dataset_fp_stage_id: null,
      };
    }
  }

  // 2) stage-ledger.json non-null dataset_split_hashes (prefer latest non-KILL_STAGE, fallback to last KILL_STAGE)
  const stagePath = path.join(runDirAbs, 'stage-ledger.json');
  if (fs.existsSync(stagePath)) {
    try {
      const { ledger } = loadStageLedger(stagePath, manifest?.run_dir || '');
      let chosenNonKill = null;
      let chosenKill = null;
      for (const s of ledger.stages || []) {
        if (!s || typeof s !== 'object') continue;
        if (s.dataset_split_hashes === null || s.dataset_split_hashes === undefined) continue;
        if (String(s.status || '').toUpperCase() === 'KILL_STAGE') {
          chosenKill = s;
        } else {
          chosenNonKill = s;
        }
      }
      const chosen = chosenNonKill || chosenKill;
      if (chosen) {
        const val = chosen.dataset_split_hashes;
        let canonicalVal;
        if (Array.isArray(val)) {
          canonicalVal = Array.from(new Set(val.map((x) => String(x ?? '').trim()).filter(Boolean))).sort();
        } else {
          canonicalVal = val;
        }
        return {
          dataset_fingerprint: sha256Buffer(canonicalJson(canonicalVal)),
          dataset_fp_mode: 'stage',
          dataset_fp_stage_id: chosen.stage_id ?? null,
        };
      }
    } catch {
      // fall through if stage-ledger.json is unreadable/corrupt
    }
  }

  // 3) strictly evalAuditDoc?.by_profile?.strict?.check6_receipt?.split_content_hashes (NEVER latest)
  const splitHashes = evalAuditDoc?.by_profile?.strict?.check6_receipt?.split_content_hashes;
  if (splitHashes && typeof splitHashes === 'object' && !Array.isArray(splitHashes) && Object.keys(splitHashes).length > 0) {
    return {
      dataset_fingerprint: sha256Buffer(canonicalJson(splitHashes)),
      dataset_fp_mode: 'eval_audit',
      dataset_fp_stage_id: null,
    };
  }

  // 4) label_only fallback
  return {
    dataset_fingerprint: sha256Buffer(canonicalJson({ dataset: manifest?.dataset || 'default' })),
    dataset_fp_mode: 'label_only',
    dataset_fp_stage_id: null,
  };
}

export function parseAgentMeta(rawInput, deps = {}) {
  if (rawInput === undefined || rawInput === null) return { ok: true, value: null };
  const rawStr = String(rawInput);
  if (!rawStr.trim()) {
    return { ok: false, reason: 'agent-meta-invalid', exitCode: 2, error: '--agent-meta cannot be empty' };
  }

  let parsed;
  if (rawStr.startsWith('@')) {
    const filePath = rawStr.slice(1);
    if (typeof deps.readSafeJson !== 'function') {
      return { ok: false, reason: 'agent-meta-path-denied', exitCode: 3, error: 'Safe JSON reader unavailable for --agent-meta @path' };
    }
    parsed = deps.readSafeJson(filePath, 'agent-meta-path-denied', ATTEST_MAX_AGENT_META_BYTES);
  } else {
    if (Buffer.byteLength(rawStr, 'utf8') > ATTEST_MAX_AGENT_META_BYTES) {
      return {
        ok: false,
        reason: 'agent-meta-invalid',
        exitCode: 2,
        error: `--agent-meta exceeds ${ATTEST_MAX_AGENT_META_BYTES} bytes`,
      };
    }
    try {
      parsed = JSON.parse(rawStr);
    } catch (err) {
      return {
        ok: false,
        reason: 'agent-meta-invalid',
        exitCode: 2,
        error: `Invalid --agent-meta JSON: ${err.message}`,
      };
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: 'agent-meta-invalid',
      exitCode: 2,
      error: '--agent-meta must be a flat JSON object',
    };
  }

  const out = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (SECRET_KEY_RE.test(key)) {
      return {
        ok: false,
        reason: 'agent-meta-invalid',
        exitCode: 2,
        error: `--agent-meta rejected secret-like key '${key}'`,
      };
    }
    if (!ATTEST_AGENT_META_KEY_SET.has(key)) {
      return {
        ok: false,
        reason: 'agent-meta-invalid',
        exitCode: 2,
        error: `--agent-meta key '${key}' is not in allowlist (${ATTEST_AGENT_META_KEYS.join(', ')})`,
      };
    }
    if (val !== null && typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') {
      return {
        ok: false,
        reason: 'agent-meta-invalid',
        exitCode: 2,
        error: `--agent-meta key '${key}' must be a flat primitive (string|number|boolean|null)`,
      };
    }
    if (typeof val === 'number' && !Number.isFinite(val)) {
      return {
        ok: false,
        reason: 'agent-meta-invalid',
        exitCode: 2,
        error: `--agent-meta key '${key}' must be a finite number`,
      };
    }
    if (typeof val === 'string' && SECRET_VALUE_RE.test(val)) {
      return {
        ok: false,
        reason: 'agent-meta-invalid',
        exitCode: 2,
        error: `--agent-meta key '${key}' contains a secret-like value`,
      };
    }
    out[key] = val;
  }

  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > ATTEST_MAX_AGENT_META_BYTES) {
    return {
      ok: false,
      reason: 'agent-meta-invalid',
      exitCode: 2,
      error: `--agent-meta exceeds ${ATTEST_MAX_AGENT_META_BYTES} bytes`,
    };
  }

  return {
    ok: true,
    value: {
      ...out,
      source: 'caller_reported',
    },
  };
}

export function parseTsvRawBuffer(rawBuf) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.alloc(0);
  const lines = [];
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    const end = nl === -1 ? buf.length : nl + 1;
    const rawLine = buf.subarray(pos, end);
    const text = buf.subarray(pos, nl === -1 ? buf.length : nl).toString('utf8').replace(/\r$/, '');
    lines.push({ start: pos, end, rawBuf: rawLine, text });
    pos = end;
  }

  let direction = null;
  let headerLine = null;
  let headerEnd = 0;
  let headerSha256 = null;
  let headerLineIdx = -1;
  const dataRows = [];

  if (lines.length >= 2 && lines[0].text.startsWith('# metric_direction:')) {
    direction = lines[0].text.slice('# metric_direction:'.length).trim();
    headerLine = lines[1].text;
    headerEnd = lines[1].end;
    headerLineIdx = 1;
    const canonicalHeaderBytes = Buffer.from(`# metric_direction: ${direction}\n${headerLine}\n`, 'utf8');
    headerSha256 = sha256Buffer(canonicalHeaderBytes);
    // Also check exact raw header bytes match canonical LF-terminated header (catches flipped spacing/CRLF)
    if (!lines[0].rawBuf.equals(Buffer.from(`# metric_direction: ${direction}\n`, 'utf8'))
      || !lines[1].rawBuf.equals(Buffer.from(`${headerLine}\n`, 'utf8'))) {
      headerSha256 = sha256Buffer(buf.subarray(0, headerEnd));
    }
  }

  const startIdx = headerLineIdx >= 0 ? headerLineIdx + 1 : 0;
  for (let i = startIdx; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln.text.trim() || ln.text.startsWith('#')) continue;
    dataRows.push({
      dataIndex: dataRows.length,
      start: ln.start,
      end: ln.end,
      rawBuf: ln.rawBuf,
      lineText: ln.text,
      lineSha256: sha256Buffer(ln.rawBuf),
      cols: ln.text.split('\t'),
    });
  }

  return {
    byteLength: buf.length,
    rawBuf: buf,
    direction,
    headerLine,
    headerEnd,
    headerSha256,
    dataRows,
  };
}

export function readTsvInfo(tsvPath) {
  if (!fs.existsSync(tsvPath)) {
    return {
      exists: false,
      byteLength: 0,
      rawBuf: Buffer.alloc(0),
      direction: null,
      headerLine: null,
      headerEnd: 0,
      headerSha256: null,
      dataRows: [],
    };
  }
  const rawBuf = fs.readFileSync(tsvPath);
  return {
    exists: true,
    ...parseTsvRawBuffer(rawBuf),
  };
}

export function assertAttestWriteReady(manifest, runDirAbs, hmacKey) {
  const tsvPath = path.join(runDirAbs, 'rsi-results.tsv');
  if (manifest?.attest_initialized === true && manifest.tsv_header_sha256) {
    const tsvInfo = readTsvInfo(tsvPath);
    if (
      !tsvInfo.exists
      || !tsvInfo.headerSha256
      || tsvInfo.direction !== manifest.direction
      || tsvInfo.headerSha256 !== manifest.tsv_header_sha256
    ) {
      return {
        ok: false,
        code: 'attest-header-mismatch',
        error: 'rsi-results.tsv header or # metric_direction does not match manifest anchor.',
      };
    }
  }

  const hmacEnabled = manifest?.attest_hmac_enabled === true;
  const rowCount = Number(manifest?.attest_row_count || 0);
  const hasKey = typeof hmacKey === 'string' && hmacKey.length > 0;

  // Rule 1: HMAC enabled without key
  if (hmacEnabled && !hasKey) {
    return {
      ok: false,
      code: 'attest-hmac-key-missing',
      error: 'Attestation HMAC is enabled for this run, but AR_ATTEST_HMAC_KEY is not set.',
    };
  }
  // Rule 2: Key supplied when !attest_hmac_enabled && attest_row_count > 0
  if (hasKey && !hmacEnabled && rowCount > 0) {
    return {
      ok: false,
      code: 'attest-hmac-key-mode-mismatch',
      error: 'AR_ATTEST_HMAC_KEY was provided, but this run already has unkeyed attested rows.',
    };
  }
  // Rule 3: Key supplied when !attest_hmac_enabled && attest_row_count === 0
  if (hasKey && !hmacEnabled && rowCount === 0) {
    return {
      ok: true,
      enableHmacOnFirstWrite: true,
    };
  }
  // Rule 4: Key supplied when attest_hmac_enabled && attest_row_count > 0
  if (hasKey && hmacEnabled && rowCount > 0) {
    const expectedHmac = manifest?.attest_head_hmac;
    if (typeof expectedHmac !== 'string' || !expectedHmac) {
      return {
        ok: false,
        code: 'attest-hmac-mismatch',
        error: 'manifest.attest_head_hmac is missing while attest_hmac_enabled=true and attest_row_count>0.',
      };
    }
    const computed = computeHeadHmac(hmacKey, manifest?.attest_head_digest || ATTEST_GENESIS_DIGEST, rowCount);
    if (!timingSafeEqualHex(computed, expectedHmac)) {
      return {
        ok: false,
        code: 'attest-hmac-mismatch',
        error: 'AR_ATTEST_HMAC_KEY does not match manifest.attest_head_hmac.',
      };
    }
    return {
      ok: true,
      enableHmacOnFirstWrite: false,
    };
  }

  return {
    ok: true,
    enableHmacOnFirstWrite: false,
  };
}

export function buildAnchorPatch(manifest, runDirAbs, {
  evalConfigHash,
  rubricEpoch,
  iteration,
  status,
  enableHmacOnFirstWrite,
  envFp,
  envFpSha,
  tsvInfo,
}) {
  const epochKey = String(rubricEpoch ?? 1);
  if (!manifest?.attest_initialized) {
    const baselineAnchorSource = (iteration === 0 && status === 'baseline') ? 'baseline' : 'upgrade_first_row';
    const patch = {
      tsv_header_sha256: tsvInfo.headerSha256,
      attest_hmac_enabled: Boolean(enableHmacOnFirstWrite || manifest?.attest_hmac_enabled === true),
      baseline_evaluator_config_hash: evalConfigHash,
      baseline_anchor_source: baselineAnchorSource,
      baseline_env_fp_sha: envFpSha,
      baseline_env_fp: envFp,
      epoch_evaluator_config_hashes: { [epochKey]: evalConfigHash },
    };
    const k = tsvInfo.dataRows.length;
    if (k > 0) {
      const kEnd = tsvInfo.dataRows[k - 1].end;
      patch.attest_legacy_prefix_rows = k;
      patch.attest_legacy_prefix_sha256 = sha256Buffer(tsvInfo.rawBuf.subarray(0, kEnd));
    }
    return {
      anchor_patch: patch,
      evaluator_config_drift: false,
      evaluator_config_drift_reason: null,
    };
  }

  const existingEpochMap = manifest.epoch_evaluator_config_hashes && typeof manifest.epoch_evaluator_config_hashes === 'object'
    ? manifest.epoch_evaluator_config_hashes
    : {};
  const epochBaseline = Object.prototype.hasOwnProperty.call(existingEpochMap, epochKey)
    ? existingEpochMap[epochKey]
    : null;

  if (status === 'amend') {
    const drift = evalConfigHash !== manifest.baseline_evaluator_config_hash;
    return {
      anchor_patch: {
        epoch_evaluator_config_hashes_delta: { [epochKey]: evalConfigHash },
      },
      evaluator_config_drift: drift,
      evaluator_config_drift_reason: drift ? 'amend' : null,
    };
  }

  if (!epochBaseline) {
    const drift = evalConfigHash !== manifest.baseline_evaluator_config_hash;
    return {
      anchor_patch: {
        epoch_evaluator_config_hashes_delta: { [epochKey]: evalConfigHash },
      },
      evaluator_config_drift: drift,
      evaluator_config_drift_reason: drift ? 'evaluator_changed_without_amend' : null,
    };
  }

  const drift = evalConfigHash !== epochBaseline;
  return {
    anchor_patch: null,
    evaluator_config_drift: drift,
    evaluator_config_drift_reason: drift ? 'evaluator_changed_without_amend' : null,
  };
}

export function buildPreparedLedgerIntent({
  freshBeforeMutate,
  draftAfterMutate,
  runDirAbs,
  stagedEntries,
  intentInput,
  hmacKey,
  enableHmacOnFirstWrite,
}) {
  const tsvPath = path.join(runDirAbs, 'rsi-results.tsv');
  const attestPath = attestPathForRun(runDirAbs);
  const tsvInfo = readTsvInfo(tsvPath);
  const tsvOffset = fs.existsSync(tsvPath) ? fs.statSync(tsvPath).size : 0;
  const attestOffset = fs.existsSync(attestPath) ? fs.statSync(attestPath).size : 0;

  const parentSha = intentInput.parent_sha !== undefined
    ? intentInput.parent_sha
    : (freshBeforeMutate?.incumbent?.sha ?? null);

  const evalAuditDoc = resolveEvalAuditDocForIntent(runDirAbs, stagedEntries);
  const { hash: evalConfigHash, eval_audit_slot: evalAuditSlot } = computeEvaluatorConfigHash(draftAfterMutate, evalAuditDoc);
  const { dataset_fingerprint, dataset_fp_mode, dataset_fp_stage_id } = computeDatasetFingerprint(draftAfterMutate, runDirAbs, evalAuditDoc);
  const envFp = getEnvFingerprint();
  const envFpSha = computeEnvFingerprintSha(envFp);
  const baselineEnvFp = freshBeforeMutate?.attest_initialized
    ? freshBeforeMutate.baseline_env_fp
    : envFp;
  const envDriftKeys = freshBeforeMutate?.attest_initialized
    ? computeEnvDriftKeys(baselineEnvFp, envFp)
    : [];

  const rubricEpoch = Number(draftAfterMutate?.rubric_epoch ?? freshBeforeMutate?.rubric_epoch ?? 1);
  const { anchor_patch, evaluator_config_drift, evaluator_config_drift_reason } = buildAnchorPatch(
    freshBeforeMutate,
    runDirAbs,
    {
      evalConfigHash,
      rubricEpoch,
      iteration: intentInput.iteration,
      status: intentInput.status,
      enableHmacOnFirstWrite,
      envFp,
      envFpSha,
      tsvInfo,
    }
  );

  const tsvLine = String(intentInput.tsv_line);
  const tsvLineBuf = Buffer.from(tsvLine, 'utf8');
  const tsvLineSha256 = sha256Buffer(tsvLineBuf);
  const tsvHeaderSha256 = freshBeforeMutate?.attest_initialized && freshBeforeMutate.tsv_header_sha256
    ? freshBeforeMutate.tsv_header_sha256
    : tsvInfo.headerSha256;

  const hmacRequired = Boolean(enableHmacOnFirstWrite || freshBeforeMutate?.attest_hmac_enabled === true || (typeof hmacKey === 'string' && hmacKey.length > 0));

  return {
    tx_id: intentInput.tx_id || crypto.randomUUID(),
    created_at: new Date().toISOString(),
    tsv_line: tsvLine,
    tsv_offset: tsvOffset,
    attest_offset: attestOffset,
    hmac_required: hmacRequired,
    anchor_patch,
    row_fields: {
      iteration: intentInput.iteration,
      status: intentInput.status,
      ts: intentInput.ts,
      tsv_line_sha256: tsvLineSha256,
      parent_sha: parentSha,
      commit_sha: intentInput.commit_sha ?? null,
      from_sha: intentInput.from_sha ?? null,
      rubric_epoch: rubricEpoch,
      metric: (typeof intentInput.metric === 'number' && Number.isFinite(intentInput.metric)) ? intentInput.metric : null,
      evaluator_config_hash: evalConfigHash,
      evaluator_config_drift,
      evaluator_config_drift_reason,
      eval_audit_slot: evalAuditSlot,
      dataset_fingerprint,
      dataset_fp_mode,
      dataset_fp_stage_id,
      tsv_header_sha256: tsvHeaderSha256,
      env_fp_sha: envFpSha,
      env_drift_keys: envDriftKeys,
      policy: draftAfterMutate?.policy || 'unspecified',
      agent_meta: intentInput.agent_meta ?? null,
    },
  };
}

export function finalizeAttestRecord(pendingTx, manifest, hmacKey) {
  const rowIndex = Number(manifest?.attest_row_count || 0);
  const prevDigest = rowIndex === 0
    ? ATTEST_GENESIS_DIGEST
    : String(manifest?.attest_head_digest || ATTEST_GENESIS_DIGEST);

  const rf = pendingTx.row_fields;
  const recordBody = {
    v: ATTEST_VERSION,
    tx_id: pendingTx.tx_id,
    row_index: rowIndex,
    prev_digest: prevDigest,
    iteration: rf.iteration,
    status: rf.status,
    ts: rf.ts,
    tsv_line_sha256: rf.tsv_line_sha256,
    parent_sha: rf.parent_sha ?? null,
    commit_sha: rf.commit_sha ?? null,
    from_sha: rf.from_sha ?? null,
    rubric_epoch: rf.rubric_epoch,
    metric: rf.metric ?? null,
    evaluator_config_hash: rf.evaluator_config_hash,
    evaluator_config_drift: Boolean(rf.evaluator_config_drift),
    evaluator_config_drift_reason: rf.evaluator_config_drift_reason ?? null,
    eval_audit_slot: rf.eval_audit_slot ?? 'none',
    dataset_fingerprint: rf.dataset_fingerprint,
    dataset_fp_mode: rf.dataset_fp_mode,
    dataset_fp_stage_id: rf.dataset_fp_stage_id ?? null,
    tsv_header_sha256: rf.tsv_header_sha256,
    env_fp_sha: rf.env_fp_sha,
    env_drift_keys: Array.isArray(rf.env_drift_keys) ? rf.env_drift_keys : [],
    policy: rf.policy || 'unspecified',
    agent_meta: rf.agent_meta ?? null,
  };
  const recordDigest = sha256Buffer(canonicalJson(recordBody));
  const useHmac = Boolean(
    pendingTx.anchor_patch?.attest_hmac_enabled === true
    || manifest?.attest_hmac_enabled === true
  );
  const hmacSha = useHmac && hmacKey ? hmacSha256Hex(hmacKey, recordDigest) : null;
  const fullRecord = {
    v: recordBody.v,
    tx_id: recordBody.tx_id,
    row_index: recordBody.row_index,
    prev_digest: recordBody.prev_digest,
    record_digest: recordDigest,
    hmac_sha256: hmacSha,
    iteration: recordBody.iteration,
    status: recordBody.status,
    ts: recordBody.ts,
    tsv_line_sha256: recordBody.tsv_line_sha256,
    parent_sha: recordBody.parent_sha,
    commit_sha: recordBody.commit_sha,
    from_sha: recordBody.from_sha,
    rubric_epoch: recordBody.rubric_epoch,
    metric: recordBody.metric,
    evaluator_config_hash: recordBody.evaluator_config_hash,
    evaluator_config_drift: recordBody.evaluator_config_drift,
    evaluator_config_drift_reason: recordBody.evaluator_config_drift_reason,
    eval_audit_slot: recordBody.eval_audit_slot,
    dataset_fingerprint: recordBody.dataset_fingerprint,
    dataset_fp_mode: recordBody.dataset_fp_mode,
    dataset_fp_stage_id: recordBody.dataset_fp_stage_id,
    tsv_header_sha256: recordBody.tsv_header_sha256,
    env_fp_sha: recordBody.env_fp_sha,
    env_drift_keys: recordBody.env_drift_keys,
    policy: recordBody.policy,
    agent_meta: recordBody.agent_meta,
  };
  const headHmac = useHmac && hmacKey ? computeHeadHmac(hmacKey, recordDigest, rowIndex + 1) : null;
  return {
    fullRecord,
    jsonLineBuf: Buffer.from(JSON.stringify(fullRecord) + '\n', 'utf8'),
    nextRowCount: rowIndex + 1,
    nextHeadDigest: recordDigest,
    nextHeadHmac: headHmac,
  };
}

export function applyAnchorPatchToManifest(manifest, anchorPatch) {
  if (!anchorPatch || typeof anchorPatch !== 'object') return;
  for (const [k, v] of Object.entries(anchorPatch)) {
    if (k === 'epoch_evaluator_config_hashes_delta') {
      if (v && typeof v === 'object') {
        const cur = manifest.epoch_evaluator_config_hashes && typeof manifest.epoch_evaluator_config_hashes === 'object'
          ? { ...manifest.epoch_evaluator_config_hashes }
          : {};
        for (const [ek, ev] of Object.entries(v)) {
          cur[ek] = ev;
        }
        manifest.epoch_evaluator_config_hashes = cur;
      }
      continue;
    }
    if (k === 'epoch_evaluator_config_hashes') {
      manifest.epoch_evaluator_config_hashes = v && typeof v === 'object' ? { ...v } : {};
      continue;
    }
    manifest[k] = v;
  }
}

export function appendBufferAtOffsetAtomic(filePath, offset, expectedBuf, label) {
  const exists = fs.existsSync(filePath);
  if (!exists && offset > 0) {
    return {
      ok: false,
      code: 'attest-tampered',
      error: `${label} missing while expected offset=${offset}`,
    };
  }
  const fd = fs.openSync(filePath, exists ? 'r+' : 'w+');
  let wrote = false;
  try {
    const size = fs.fstatSync(fd).size;
    if (size < offset) {
      return {
        ok: false,
        code: 'attest-tampered',
        error: `${label} truncated below expected offset (size=${size} < offset=${offset})`,
      };
    }
    if (size > offset) {
      const tailLen = size - offset;
      const tailBuf = Buffer.allocUnsafe(tailLen);
      let readTotal = 0;
      while (readTotal < tailLen) {
        const n = fs.readSync(fd, tailBuf, readTotal, tailLen - readTotal, offset + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      const actualTail = readTotal === tailLen ? tailBuf : tailBuf.subarray(0, readTotal);
      if (actualTail.equals(expectedBuf)) {
        return { ok: true, written: false, skipped: true };
      }
      if (actualTail.length < expectedBuf.length && expectedBuf.subarray(0, actualTail.length).equals(actualTail)) {
        // Strict prefix (safe mid-multi-byte UTF-8)
        fs.ftruncateSync(fd, offset);
        fs.fsyncSync(fd);
      } else {
        return {
          ok: false,
          code: 'attest-tampered',
          error: `${label} has unexpected bytes beyond offset=${offset} (actualTailLen=${actualTail.length}, expectedLen=${expectedBuf.length})`,
        };
      }
    }
    let written = 0;
    while (written < expectedBuf.length) {
      written += fs.writeSync(fd, expectedBuf, written, expectedBuf.length - written, offset + written);
    }
    fs.fsyncSync(fd);
    wrote = true;
  } finally {
    fs.closeSync(fd);
  }
  if (wrote) {
    try {
      const dfd = fs.openSync(path.dirname(filePath), 'r');
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    } catch {
      // best-effort directory fsync
    }
  }
  return { ok: true, written: wrote, skipped: false };
}

export function verifyAttestation(manifest, runDirAbs, opts = {}) {
  const hmacKey = typeof opts.hmacKey === 'string' && opts.hmacKey.length > 0 ? opts.hmacKey : null;
  const strict = Boolean(opts.strict);
  const tsvPath = path.join(runDirAbs, 'rsi-results.tsv');
  const attestPath = attestPathForRun(runDirAbs);

  const fail = (code, error, extra = {}) => ({
    ok: false,
    status: code,
    code,
    exitCode: 1,
    error,
    ...extra,
  });

  if (manifest?.pending_attest_tx != null) {
    return fail('attest-tampered', 'Unrecovered pending_attest_tx present in rsi-manifest.json');
  }

  const initialized = manifest?.attest_initialized === true;
  const hmacEnabled = manifest?.attest_hmac_enabled === true;
  const rawRowCount = manifest?.attest_row_count;
  const hasRowCountField = rawRowCount !== undefined && rawRowCount !== null;
  const expectedRowCount = hasRowCountField ? Number(rawRowCount) : 0;
  if (hasRowCountField && (!Number.isInteger(expectedRowCount) || expectedRowCount < 0)) {
    return fail('attest-tampered', `Invalid manifest.attest_row_count: ${rawRowCount}`);
  }

  const sidecarExists = fs.existsSync(attestPath);

  if (!initialized && !sidecarExists && !hmacEnabled && expectedRowCount === 0) {
    const tsvInfo = readTsvInfo(tsvPath);
    return {
      ok: true,
      status: 'legacy_unattested',
      code: 'legacy_unattested',
      exitCode: strict ? 1 : 0,
      row_count: 0,
      legacy_prefix_rows: tsvInfo.dataRows.length,
      hmac_enabled: false,
      env_drift_keys: [],
      evaluator_config_drift_rows: 0,
    };
  }

  if (!sidecarExists) {
    return fail('attest-sidecar-missing', `Attestation sidecar missing: ${ATTEST_FILE}`);
  }

  if (!initialized && expectedRowCount === 0) {
    return fail('attest-tampered', 'eval-attest.jsonl exists while manifest.attest_initialized is not true');
  }

  const rawSidecar = fs.readFileSync(attestPath, 'utf8');
  const rawLines = rawSidecar.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const rows = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!line.trim()) {
      return fail('attest-tampered', `Empty line ${i + 1} in ${ATTEST_FILE}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      return fail('attest-tampered', `Malformed JSONL on line ${i + 1} of ${ATTEST_FILE}: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return fail('attest-tampered', `Non-object JSONL record on line ${i + 1} of ${ATTEST_FILE}`);
    }
    rows.push(parsed);
  }

  // Check HMAC stripping BEFORE key-missing so dropped attest_head_hmac / hmac_sha256 / attest_hmac_enabled are caught accurately
  if (hmacEnabled) {
    if (expectedRowCount > 0 && (typeof manifest?.attest_head_hmac !== 'string' || !manifest.attest_head_hmac)) {
      return fail('attest-hmac-stripped', 'manifest.attest_head_hmac is missing while attest_hmac_enabled=true');
    }
    for (let i = 0; i < rows.length; i++) {
      if (typeof rows[i].hmac_sha256 !== 'string' || !rows[i].hmac_sha256) {
        return fail('attest-hmac-stripped', `Row ${i} is missing hmac_sha256 while attest_hmac_enabled=true`);
      }
    }
  } else if (rows.some((r) => typeof r.hmac_sha256 === 'string' && r.hmac_sha256.length > 0)) {
    return fail('attest-hmac-stripped', 'Sidecar rows contain hmac_sha256 but manifest.attest_hmac_enabled is not true');
  }

  if (hmacEnabled && !hmacKey) {
    return fail('attest-hmac-key-missing', 'Attestation HMAC is enabled for this run, but AR_ATTEST_HMAC_KEY is not set');
  }
  if (!hmacEnabled && hmacKey && rows.length > 0) {
    return fail('attest-hmac-key-mode-mismatch', 'AR_ATTEST_HMAC_KEY was provided, but this run has unkeyed attested rows');
  }

  const tsvInfo = readTsvInfo(tsvPath);
  if (!tsvInfo.exists || !tsvInfo.headerSha256) {
    return fail('attest-header-mismatch', 'rsi-results.tsv is missing or lacks valid # metric_direction / header lines');
  }
  if (tsvInfo.direction !== manifest.direction) {
    return fail(
      'attest-header-mismatch',
      `TSV # metric_direction '${tsvInfo.direction}' does not match manifest.direction '${manifest.direction}'`
    );
  }
  if (manifest.tsv_header_sha256 && tsvInfo.headerSha256 !== manifest.tsv_header_sha256) {
    return fail('attest-header-mismatch', 'rsi-results.tsv header SHA-256 does not match manifest.tsv_header_sha256');
  }

  if (rows.length !== expectedRowCount) {
    return fail(
      'attest-anchor-count-mismatch',
      `Sidecar row count (${rows.length}) does not match manifest.attest_row_count (${expectedRowCount})`
    );
  }

  const legacyPrefixRows = Number(manifest?.attest_legacy_prefix_rows || 0);
  if (!Number.isInteger(legacyPrefixRows) || legacyPrefixRows < 0) {
    return fail('attest-tampered', `Invalid manifest.attest_legacy_prefix_rows: ${manifest?.attest_legacy_prefix_rows}`);
  }
  if (legacyPrefixRows > 0) {
    if (tsvInfo.dataRows.length < legacyPrefixRows) {
      return fail('attest-tampered', `TSV has fewer rows (${tsvInfo.dataRows.length}) than attest_legacy_prefix_rows (${legacyPrefixRows})`);
    }
    const kEnd = tsvInfo.dataRows[legacyPrefixRows - 1].end;
    const actualPrefixSha = sha256Buffer(tsvInfo.rawBuf.subarray(0, kEnd));
    if (!manifest.attest_legacy_prefix_sha256 || actualPrefixSha !== manifest.attest_legacy_prefix_sha256) {
      return fail('attest-row-digest-mismatch', 'Legacy TSV prefix bytes do not match manifest.attest_legacy_prefix_sha256');
    }
  }

  const expectedTotalTsvRows = legacyPrefixRows + rows.length;
  if (tsvInfo.dataRows.length < expectedTotalTsvRows) {
    return fail(
      'attest-tampered',
      `TSV has fewer rows (${tsvInfo.dataRows.length}) than expected (${expectedTotalTsvRows})`
    );
  }
  if (tsvInfo.dataRows.length > expectedTotalTsvRows) {
    return fail(
      'attest-tsv-tail-unattested',
      `TSV has ${tsvInfo.dataRows.length - expectedTotalTsvRows} unattested trailing row(s)`
    );
  }

  let expectedPrev = ATTEST_GENESIS_DIGEST;
  const allEnvDriftSet = new Set();
  let lastEnvDriftKeys = [];
  let configDriftRows = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.v !== ATTEST_VERSION) {
      return fail('attest-tampered', `Unsupported attestation record version at row ${i}: ${row.v}`);
    }
    if (row.row_index !== i) {
      return fail('attest-row-digest-mismatch', `Row index mismatch at ${i} (got ${row.row_index})`);
    }
    if (row.prev_digest !== expectedPrev) {
      return fail('attest-row-digest-mismatch', `prev_digest mismatch at row ${i}`);
    }
    if (row.tsv_header_sha256 !== tsvInfo.headerSha256) {
      return fail('attest-header-mismatch', `Row ${i} tsv_header_sha256 mismatches live TSV header`);
    }
    const liveRow = tsvInfo.dataRows[legacyPrefixRows + i];
    if (!liveRow || row.tsv_line_sha256 !== liveRow.lineSha256) {
      return fail('attest-row-digest-mismatch', `Row ${i} tsv_line_sha256 mismatches live rsi-results.tsv row`);
    }
    const body = { ...row };
    delete body.record_digest;
    delete body.hmac_sha256;
    const recomputedDigest = sha256Buffer(canonicalJson(body));
    if (typeof row.record_digest !== 'string' || row.record_digest !== recomputedDigest) {
      return fail('attest-row-digest-mismatch', `Row ${i} record_digest mismatch`);
    }
    if (hmacEnabled) {
      const expectedRowHmac = hmacSha256Hex(hmacKey, row.record_digest);
      if (!timingSafeEqualHex(expectedRowHmac, row.hmac_sha256)) {
        return fail('attest-hmac-mismatch', `Row ${i} hmac_sha256 mismatch`);
      }
    }
    if (Array.isArray(row.env_drift_keys)) {
      lastEnvDriftKeys = row.env_drift_keys;
      for (const dk of row.env_drift_keys) allEnvDriftSet.add(String(dk));
    }
    if (row.evaluator_config_drift === true) {
      configDriftRows += 1;
    }
    expectedPrev = row.record_digest;
  }

  if (rows.length > 0 && expectedPrev !== manifest.attest_head_digest) {
    return fail('attest-row-digest-mismatch', 'Chain head digest does not match manifest.attest_head_digest');
  }
  if (rows.length === 0 && manifest.attest_head_digest && manifest.attest_head_digest !== ATTEST_GENESIS_DIGEST) {
    return fail('attest-row-digest-mismatch', 'Empty sidecar does not match non-genesis manifest.attest_head_digest');
  }
  if (hmacEnabled && rows.length > 0) {
    const expectedHeadHmac = computeHeadHmac(hmacKey, expectedPrev, rows.length);
    if (!timingSafeEqualHex(expectedHeadHmac, manifest.attest_head_hmac)) {
      return fail('attest-hmac-mismatch', 'manifest.attest_head_hmac does not match computed chain head HMAC');
    }
  }

  const finalCode = legacyPrefixRows > 0 ? 'valid_with_legacy_prefix' : 'valid';
  return {
    ok: true,
    status: finalCode,
    code: finalCode,
    exitCode: (finalCode === 'valid_with_legacy_prefix' && strict) ? 1 : 0,
    row_count: rows.length,
    legacy_prefix_rows: legacyPrefixRows,
    hmac_enabled: hmacEnabled,
    head_digest: rows.length > 0 ? expectedPrev : null,
    env_drift_keys: lastEnvDriftKeys,
    all_env_drift_keys: Array.from(allEnvDriftSet).sort(),
    evaluator_config_drift_rows: configDriftRows,
  };
}
