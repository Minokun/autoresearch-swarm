import fs from 'node:fs';
import crypto from 'node:crypto';
import { toPosix, writeJsonAtomic } from './locks.mjs';

export const DEFAULT_PROTECTED_EVAL_RE = /(^|[\/_-])(holdout|heldout|ground[-_]?truth|golden|eval[-_]?set|test[-_]?labels)([\/._-]|$)/i;
export const REPAIR_PATCH_REL_RE = /(?:^|\/)repairs\/.*\.patch$/i;
export const BEHAVIOR_SIG_MAX_BYTES = 1536;
export const BEHAVIOR_SIG_MAX_FAILED_HASHES = 64;
export const BEHAVIOR_SIG_MAX_BUCKETS = 8;
export const STEPPING_STONE_DIGEST_MAX_CHARS = 1200;

export function inferOrthogonalDirection(metricName, explicitDir, sampleVal = null) {
  if (explicitDir === 'lower' || explicitDir === 'lower_is_better') return 'lower_is_better';
  if (explicitDir === 'higher' || explicitDir === 'higher_is_better') return 'higher_is_better';
  const low = String(metricName || '').toLowerCase();
  if (/(dd|drawdown)/.test(low) && typeof sampleVal === 'number' && sampleVal < 0) {
    return 'higher_is_better';
  }
  if (/(recall|f1|miou|iou|cagr|sharpe|calmar|precision|pass|acc|coverage|score|return)/.test(low)) {
    return 'higher_is_better';
  }
  if (/(dd|drawdown|latency|ms|sec|runtime|error|loss|oversize|partial|fp|fn|nnr|turnover|cost)/.test(low)) {
    return 'lower_is_better';
  }
  return 'higher_is_better';
}

export function parseOrthogonalMetricSpec(rawSpec, onError = null) {
  const fail = (msg) => {
    if (typeof onError === 'function') onError(msg);
    throw new Error(msg);
  };
  const s = String(rawSpec || '').trim();
  const eqIdx = s.indexOf('=');
  if (eqIdx <= 0) {
    fail(`Invalid --orthogonal-metric "${s}". Expected <name>=<num>[:higher|:lower]`);
  }
  const name = s.slice(0, eqIdx).trim();
  const rest = s.slice(eqIdx + 1).trim();
  const parts = rest.split(':');
  const numVal = Number(parts[0]);
  if (!Number.isFinite(numVal)) {
    fail(`Invalid numeric value in --orthogonal-metric "${s}"`);
  }
  const direction = inferOrthogonalDirection(name, parts[1] ? parts[1].trim().toLowerCase() : '', numVal);
  return { name, value: numVal, direction };
}

export function isStrictlyBetterOrthogonal(candVal, existingVal, direction) {
  return direction === 'lower_is_better' ? candVal < existingVal : candVal > existingVal;
}

export function loadSteppingStones(archivePath, moduleName) {
  if (!fs.existsSync(archivePath)) {
    return {
      version: '1.0.0',
      module: moduleName,
      niche_mode: 'orthogonal',
      max_capacity: 4,
      stones: [],
    };
  }
  const raw = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
  return {
    version: raw.version || '1.0.0',
    module: raw.module || moduleName,
    niche_mode: raw.niche_mode === 'pareto' ? 'pareto' : 'orthogonal',
    max_capacity: Number.isInteger(raw.max_capacity) ? raw.max_capacity : 4,
    stones: Array.isArray(raw.stones) ? raw.stones : [],
  };
}

export function saveSteppingStones(archivePath, archive) {
  writeJsonAtomic(archivePath, archive);
}

export function isProtectedEvalPath(relOrName, matchesHoldoutFn = null) {
  const norm = toPosix(relOrName);
  if (!norm) return false;
  if (DEFAULT_PROTECTED_EVAL_RE.test(norm)) return true;
  const extraRaw = String(process.env.AR_PROTECTED_PATTERNS || '').trim();
  if (extraRaw && typeof matchesHoldoutFn === 'function') {
    const extras = extraRaw.split(',').map((s) => s.trim()).filter(Boolean);
    if (extras.length > 0 && matchesHoldoutFn(norm, extras)) return true;
  }
  return false;
}

export function shortSha12(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex').slice(0, 12);
}

export function round4Plain(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return Number(v.toFixed(4));
}

export function buildBehaviorSig(diagJson, extractItemScoresFn = null) {
  const empty = {
    basis: 'none',
    weight_basis: null,
    bucket_hashes: {},
    other_mass: 0,
    failed_hash_set: [],
    failed_truncated: false,
    failed_basis_complete: false,
    indeterminate_count: 0,
    failed_count: 0,
    total_count: 0,
  };
  if (!diagJson || typeof diagJson !== 'object' || Array.isArray(diagJson)) return empty;

  const sig = { ...empty, bucket_hashes: {}, failed_hash_set: [] };
  const itemInfo = typeof extractItemScoresFn === 'function' ? extractItemScoresFn(diagJson) : null;
  if (itemInfo && itemInfo.present && !itemInfo.exceededCap && !itemInfo.hasDuplicateId && itemInfo.items.length > 0) {
    const hasDeterminate = itemInfo.items.some((it) => it.passed !== null && typeof it.passed === 'boolean');
    if (hasDeterminate) {
      let indeterminateCount = 0;
      const failedHashes = [];
      for (const it of itemInfo.items) {
        if (it.passed === false) failedHashes.push(shortSha12(it.id));
        else if (it.passed === null || typeof it.passed !== 'boolean') indeterminateCount += 1;
      }
      failedHashes.sort();
      const truncated = failedHashes.length > BEHAVIOR_SIG_MAX_FAILED_HASHES;
      sig.basis = itemInfo.source === 'case_outcomes' ? 'case_outcomes' : 'item_scores';
      sig.failed_hash_set = failedHashes.slice(0, BEHAVIOR_SIG_MAX_FAILED_HASHES);
      sig.failed_truncated = truncated;
      sig.failed_basis_complete = indeterminateCount === 0;
      sig.indeterminate_count = indeterminateCount;
      sig.failed_count = failedHashes.length;
      sig.total_count = itemInfo.items.length;
    }
  }

  const rawBuckets = Array.isArray(diagJson.top_error_buckets) ? diagJson.top_error_buckets : [];
  if (rawBuckets.length > 0) {
    const weightKeys = ['share', 'count', 'value'];
    let chosenBasis = null;
    for (const wk of weightKeys) {
      const valid = rawBuckets.every((b) => (
        b && typeof b === 'object' &&
        typeof b[wk] === 'number' && Number.isFinite(b[wk]) && b[wk] >= 0
      ));
      if (valid) {
        chosenBasis = wk;
        break;
      }
    }
    if (chosenBasis) {
      let sumAll = 0;
      const entries = [];
      for (const b of rawBuckets) {
        const w = b[chosenBasis];
        const name = String(b.bucket || b.name || '').trim();
        if (!name) continue;
        sumAll += w;
        entries.push({ h: `b_${shortSha12(name)}`, w });
      }
      if (sumAll > 0 && (chosenBasis !== 'share' || sumAll <= 1 + 1e-6)) {
        const merged = new Map();
        for (const e of entries) merged.set(e.h, (merged.get(e.h) || 0) + e.w);
        const sorted = Array.from(merged.entries()).sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
        const top = sorted.slice(0, BEHAVIOR_SIG_MAX_BUCKETS);
        const bucketHashes = {};
        let topSum = 0;
        const scale = chosenBasis === 'share'
          ? (sumAll > 1 ? (1 / sumAll) : 1)
          : (1 / sumAll);
        for (const [h, w] of top) {
          const p = round4Plain(w * scale);
          bucketHashes[h] = p;
          topSum += p;
        }
        sig.other_mass = round4Plain(Math.max(0, 1 - topSum));
        sig.weight_basis = chosenBasis;
        sig.bucket_hashes = bucketHashes;
        if (sig.basis === 'none') sig.basis = 'top_error_buckets';
      }
    }
  }

  let serialized = JSON.stringify(sig);
  while (serialized.length > BEHAVIOR_SIG_MAX_BYTES && sig.failed_hash_set.length > 0) {
    sig.failed_hash_set.pop();
    sig.failed_truncated = true;
    serialized = JSON.stringify(sig);
  }
  while (serialized.length > BEHAVIOR_SIG_MAX_BYTES && Object.keys(sig.bucket_hashes).length > 0) {
    const keys = Object.keys(sig.bucket_hashes);
    const lastK = keys[keys.length - 1];
    sig.other_mass = round4Plain(Math.min(1, sig.other_mass + (sig.bucket_hashes[lastK] || 0)));
    delete sig.bucket_hashes[lastK];
    serialized = JSON.stringify(sig);
  }
  return sig;
}

export function stoneComplementarity(a, b) {
  const sa = a?.behavior_sig;
  const sb = b?.behavior_sig;
  if (!sa || !sb) return null;
  if (
    sa.failed_basis_complete && !sa.failed_truncated && Array.isArray(sa.failed_hash_set) && sa.failed_hash_set.length > 0 &&
    sb.failed_basis_complete && !sb.failed_truncated && Array.isArray(sb.failed_hash_set) && sb.failed_hash_set.length > 0
  ) {
    const setA = new Set(sa.failed_hash_set);
    const setB = new Set(sb.failed_hash_set);
    let inter = 0;
    for (const h of setA) if (setB.has(h)) inter += 1;
    const union = setA.size + setB.size - inter;
    return union > 0 ? round4Plain(1 - inter / union) : null;
  }
  const ba = sa.bucket_hashes && typeof sa.bucket_hashes === 'object' ? sa.bucket_hashes : {};
  const bb = sb.bucket_hashes && typeof sb.bucket_hashes === 'object' ? sb.bucket_hashes : {};
  const keysA = Object.keys(ba);
  const keysB = Object.keys(bb);
  if (keysA.length > 0 && keysB.length > 0 && sa.weight_basis && sa.weight_basis === sb.weight_basis) {
    const allKeys = new Set([...keysA, ...keysB]);
    let l1 = 0;
    for (const k of allKeys) l1 += Math.abs((ba[k] || 0) - (bb[k] || 0));
    l1 += Math.abs((sa.other_mass || 0) - (sb.other_mass || 0));
    return round4Plain(Math.max(0, Math.min(1, 0.5 * l1)));
  }
  return null;
}

export function stoneBucketOverlap(a, b) {
  const ba = a?.behavior_sig?.bucket_hashes;
  const bb = b?.behavior_sig?.bucket_hashes;
  if (!ba || !bb || !a.behavior_sig.weight_basis || a.behavior_sig.weight_basis !== b.behavior_sig.weight_basis) return null;
  const keysA = Object.keys(ba);
  const keysB = Object.keys(bb);
  if (keysA.length === 0 || keysB.length === 0) return null;
  const allKeys = new Set([...keysA, ...keysB]);
  let overlap = 0;
  for (const k of allKeys) overlap += Math.min(ba[k] || 0, bb[k] || 0);
  overlap += Math.min(a.behavior_sig.other_mass || 0, b.behavior_sig.other_mass || 0);
  return round4Plain(Math.max(0, Math.min(1, overlap)));
}

export function normPrimaryForDirection(val, direction) {
  return direction === 'lower_is_better' ? -Number(val) : Number(val);
}

export function normOrthForDirection(val, orthDir) {
  return orthDir === 'lower_is_better' ? -Number(val) : Number(val);
}

export function paretoDominates(a, b, primaryDir) {
  const pa = normPrimaryForDirection(a.primary_metric, primaryDir);
  const pb = normPrimaryForDirection(b.primary_metric, primaryDir);
  const oa = normOrthForDirection(a.orthogonal_metric_value, a.orthogonal_direction);
  const ob = normOrthForDirection(b.orthogonal_metric_value, b.orthogonal_direction);
  const noWorse = pa >= pb - 1e-12 && oa >= ob - 1e-12;
  const strictlyBetter = pa > pb + 1e-12 || oa > ob + 1e-12;
  return noWorse && strictlyBetter;
}

export function computeDisjointStonePairs(stones) {
  const pairs = [];
  for (let i = 0; i < stones.length; i += 1) {
    for (let j = i + 1; j < stones.length; j += 1) {
      const fA = new Set(stones[i].files || []);
      const fB = stones[j].files || [];
      const overlaps = fB.filter((f) => fA.has(f));
      pairs.push({
        a: stones[i].sha,
        b: stones[j].sha,
        axes: [stones[i].axis, stones[j].axis],
        disjoint: overlaps.length === 0 && (fA.size > 0 || fB.length > 0),
        overlapping_files: overlaps,
        behavior_complementarity: stoneComplementarity(stones[i], stones[j]),
        bucket_overlap: stoneBucketOverlap(stones[i], stones[j]),
      });
    }
  }
  return pairs;
}

export function estimateCjkTokens(text) {
  let cjk = 0;
  let other = 0;
  for (const ch of String(text || '')) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0xac00 && cp <= 0xd7af)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 1.5 + other * 0.25);
}

export function buildSteppingStoneDigest(archive, maxTokens = 300) {
  const stones = Array.isArray(archive?.stones) ? archive.stones.slice(0, 4) : [];
  if (stones.length === 0) return '';
  const maxChars = Math.min(STEPPING_STONE_DIGEST_MAX_CHARS, Math.max(120, Math.floor(maxTokens * 4)));
  const pairs = computeDisjointStonePairs(stones)
    .sort((a, b) => {
      const da = a.disjoint ? 1 : 0;
      const db = b.disjoint ? 1 : 0;
      if (da !== db) return db - da;
      const ca = a.behavior_complementarity ?? -1;
      const cb = b.behavior_complementarity ?? -1;
      return cb - ca;
    })
    .slice(0, 3);
  const lines = ['Stepping-Stone Digest (Advisory only; single-writer incumbent_sha):'];
  for (const s of stones) {
    const shortSum = String(s.summary || '').slice(0, 40);
    lines.push(`- ${String(s.sha).slice(0, 12)} [${s.axis}] m=${s.primary_metric} ${s.orthogonal_metric_name}=${s.orthogonal_metric_value} ${shortSum}`);
  }
  if (pairs.length > 0) {
    lines.push('Pairs:');
    for (const p of pairs) {
      const compStr = p.behavior_complementarity !== null ? `comp=${p.behavior_complementarity}` : 'comp=na';
      lines.push(`- ${String(p.a).slice(0, 8)}+${String(p.b).slice(0, 8)} disjoint=${p.disjoint} ${compStr}`);
    }
  }
  let out = lines.join('\n');
  if (out.length > maxChars) out = out.slice(0, Math.max(0, maxChars - 3)) + '...';
  while (estimateCjkTokens(out) > maxTokens && out.length > 40) {
    out = out.slice(0, out.length - 16) + '...';
  }
  return out;
}
