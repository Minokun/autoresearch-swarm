import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { toPosix, writeJsonAtomic } from './locks.mjs';

export function loadStageLedger(ledgerPath, runDirLabel) {
  if (!fs.existsSync(ledgerPath)) {
    return {
      exists: false,
      ledger: {
        schema_version: 1,
        run_dir: runDirLabel,
        stages: [],
      },
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to parse stage-ledger.json (${ledgerPath}): ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.stages)) {
    throw new Error(`Invalid stage-ledger.json schema in ${ledgerPath}`);
  }
  return {
    exists: true,
    ledger: {
      schema_version: parsed.schema_version ?? 1,
      run_dir: parsed.run_dir || runDirLabel,
      stages: parsed.stages,
    },
  };
}

export function saveStageLedgerAtomic(ledgerPath, ledger) {
  writeJsonAtomic(ledgerPath, ledger);
}

export function holdoutLedgerPathForRoot(projectRoot) {
  return path.join(projectRoot, 'autoresearch', 'holdout-ledger.json');
}

export function deriveHoldoutId(manifest, holdoutCmd, explicitId) {
  if (explicitId && String(explicitId).trim()) {
    return String(explicitId).trim();
  }
  if (manifest?.holdout_id && String(manifest.holdout_id).trim()) {
    return String(manifest.holdout_id).trim();
  }
  if (Array.isArray(manifest?.holdout_patterns) && manifest.holdout_patterns.length > 0) {
    const norm = Array.from(new Set(manifest.holdout_patterns.map(toPosix).filter(Boolean))).sort();
    if (norm.length > 0) return norm.join(',');
  }
  if (holdoutCmd && String(holdoutCmd).trim()) {
    const hash = crypto.createHash('sha256').update(String(holdoutCmd).trim()).digest('hex').slice(0, 12);
    return `cmd:${hash}`;
  }
  return 'default_holdout';
}

export function loadHoldoutLedger(ledgerPath) {
  if (!fs.existsSync(ledgerPath)) {
    return {
      exists: false,
      ledger: {
        schema_version: 1,
        holdouts: {},
      },
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to parse holdout-ledger.json (${ledgerPath}): ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.holdouts !== 'object' || Array.isArray(parsed.holdouts)) {
    throw new Error(`Invalid holdout-ledger.json schema in ${ledgerPath}`);
  }
  return {
    exists: true,
    ledger: {
      schema_version: parsed.schema_version ?? 1,
      holdouts: parsed.holdouts,
    },
  };
}

export function saveHoldoutLedgerAtomic(ledgerPath, ledger) {
  writeJsonAtomic(ledgerPath, ledger);
}

export function getHoldoutEntry(projectRoot, holdoutId) {
  const ledgerPath = holdoutLedgerPathForRoot(projectRoot);
  const { ledger } = loadHoldoutLedger(ledgerPath);
  const entry = ledger.holdouts[holdoutId] || null;
  return { ledgerPath, entry };
}

export function recordHoldoutOpen(projectRoot, opts) {
  const ledgerPath = holdoutLedgerPathForRoot(projectRoot);
  const { ledger } = loadHoldoutLedger(ledgerPath);
  const holdoutId = String(opts.holdoutId || 'default_holdout').trim();
  const prev = ledger.holdouts[holdoutId] && typeof ledger.holdouts[holdoutId] === 'object'
    ? ledger.holdouts[holdoutId]
    : { holdout_id: holdoutId, opens_count: 0, degraded: false, history: [] };
  const history = Array.isArray(prev.history) ? [...prev.history] : [];
  const openedAt = new Date().toISOString();
  history.push({
    opened_at: openedAt,
    run_dir: opts.runDir ? toPosix(opts.runDir) : null,
    source: opts.source || 'manual',
    ...(opts.command ? { command: String(opts.command).trim() } : {}),
    ...(typeof opts.metric === 'number' && Number.isFinite(opts.metric) ? { metric: opts.metric } : {}),
    ...(typeof opts.ok === 'boolean' ? { ok: opts.ok } : {}),
    ...(opts.notes ? { notes: String(opts.notes).trim() } : {}),
  });
  const opensCount = history.length;
  const degraded = opensCount >= 2;
  const sealStatus = degraded ? 'DEGRADED_REUSED' : 'SINGLE_SHOT_SEALED';
  const entry = {
    holdout_id: holdoutId,
    opens_count: opensCount,
    degraded,
    seal_status: sealStatus,
    last_opened_at: openedAt,
    history,
  };
  ledger.holdouts[holdoutId] = entry;
  saveHoldoutLedgerAtomic(ledgerPath, ledger);
  const priorRuns = history
    .map((h) => h.run_dir || h.opened_at)
    .filter(Boolean)
    .join(', ');
  const warning = degraded
    ? `Adaptive holdout reuse detected: '${holdoutId}' has now been opened ${opensCount} times across runs (${priorRuns}). Statistical validity is degraded to validation-set level; rotate to a fresh untouched split before treating as a sealed holdout.`
    : null;
  return {
    ledger_path: ledgerPath,
    holdout_id: holdoutId,
    opens_count: opensCount,
    degraded,
    seal_status: sealStatus,
    warning,
    entry,
  };
}

export function parseStageDatasetHashes(raw, splitListValues) {
  if (raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`Invalid --dataset-hashes JSON: ${err.message}`);
    }
  }
  return typeof splitListValues === 'function' ? splitListValues([trimmed], ',') : trimmed.split(',').map((s) => s.trim()).filter(Boolean);
}

export function parseStageDumbBaseline(raw) {
  if (raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`Invalid --dumb-baseline JSON: ${err.message}`);
    }
  }
  return trimmed;
}
