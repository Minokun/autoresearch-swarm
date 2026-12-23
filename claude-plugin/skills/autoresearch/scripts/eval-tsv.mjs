#!/usr/bin/env node

// Deterministic TSV analyzer, anti-amnesia tailer, cross-run comparator, and multi-run auditor for autoresearch evals.
// Usage:
//   node scripts/eval-tsv.mjs analyze <results.tsv> [--format text|json|md] [--pretty]
//   node scripts/eval-tsv.mjs compare <baseline.tsv> <candidate.tsv> [--format text|json|md] [--force] [--pretty]
//   node scripts/eval-tsv.mjs tail <results.tsv> [--rows 5] [--format text|json|md] [--pretty]
//   node scripts/eval-tsv.mjs audit-runs [root_dir] [--since <24h|7d|YYYY-MM-DD>] [--type <csv>] [--format md|text|json] [--pretty]

import fs from 'node:fs';
import path from 'node:path';

function usage() {
  console.error(
    'Usage:\n' +
    '  eval-tsv.mjs analyze <results.tsv> [--format text|json|md] [--pretty]\n' +
    '  eval-tsv.mjs compare <baseline.tsv> <candidate.tsv> [--format text|json|md] [--force] [--pretty]\n' +
    '  eval-tsv.mjs tail <results.tsv> [--rows 5] [--format text|json|md] [--pretty]\n' +
    '  eval-tsv.mjs audit-runs [root_dir] [--since <24h|7d|YYYY-MM-DD>] [--type <csv>] [--format md|text|json] [--pretty]'
  );
  process.exit(2);
}

function parseSinceMs(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('Empty --since value');
  const relMatch = s.match(/^(\d+(?:\.\d+)?)([hd])$/i);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error(`Invalid --since duration: ${raw}`);
    }
    const mult = unit === 'h' ? 3600 * 1000 : 86400 * 1000;
    return Date.now() - amount * mult;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const ms = Date.parse(`${s}T00:00:00.000Z`);
    if (Number.isNaN(ms) || !new Date(ms).toISOString().startsWith(s)) {
      throw new Error(`Invalid --since date: ${raw}`);
    }
    return ms;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const ms = Date.parse(s);
    if (Number.isNaN(ms)) {
      throw new Error(`Invalid --since timestamp: ${raw}`);
    }
    return ms;
  }
  throw new Error(`Invalid --since: ${raw} (expected 24h, 7d, <N>h, <N>d, or YYYY-MM-DD)`);
}

function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.length < 1) usage();
  const cmd = args[0];
  if (cmd !== 'audit-runs' && args.length < 2) usage();
  let format = null;
  let force = false;
  let rows = 5;
  let pretty = process.env.AR_PRETTY_JSON === '1';
  let sinceRaw = null;
  let typeRaw = null;
  const positional = [];

  for (let i = 1; i < args.length; i++) {
    const tok = args[i];
    if (tok === '--format' && args[i + 1] !== undefined) {
      format = args[++i];
    } else if (tok.startsWith('--format=')) {
      format = tok.slice('--format='.length);
    } else if (tok === '--rows' && args[i + 1] !== undefined) {
      rows = Number(args[++i]);
    } else if (tok.startsWith('--rows=')) {
      rows = Number(tok.slice('--rows='.length));
    } else if (tok === '--since' && args[i + 1] !== undefined) {
      sinceRaw = args[++i];
    } else if (tok.startsWith('--since=')) {
      sinceRaw = tok.slice('--since='.length);
    } else if (tok === '--type' && args[i + 1] !== undefined) {
      typeRaw = args[++i];
    } else if (tok.startsWith('--type=')) {
      typeRaw = tok.slice('--type='.length);
    } else if (tok === '--force') {
      force = true;
    } else if (tok === '--pretty') {
      pretty = true;
    } else if (tok.startsWith('--pretty=')) {
      const v = tok.slice('--pretty='.length);
      pretty = v === 'true' || v === '1';
    } else if (tok.startsWith('-')) {
      console.error(`Unknown option: ${tok}`);
      process.exit(2);
    } else {
      positional.push(tok);
    }
  }

  if (format === null) {
    format = cmd === 'audit-runs' ? 'md' : 'text';
  }
  if (!['text', 'json', 'md'].includes(format)) {
    console.error(`Invalid --format: ${format}`);
    process.exit(2);
  }
  if (!Number.isInteger(rows) || rows < 1) {
    console.error(`Invalid --rows: ${rows} (must be integer >= 1)`);
    process.exit(2);
  }

  let sinceMs = null;
  if (sinceRaw !== null) {
    try {
      sinceMs = parseSinceMs(sinceRaw);
    } catch (err) {
      console.error(err.message);
      process.exit(2);
    }
  }

  let types = null;
  if (typeRaw !== null) {
    const list = typeRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (list.length === 0) {
      console.error('Invalid --type: must be a non-empty comma-separated list');
      process.exit(2);
    }
    types = new Set(list);
  }

  return { cmd, positional, format, force, rows, pretty, sinceRaw, sinceMs, types };
}

function parseTsv(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing TSV file: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    throw new Error(`Empty TSV file: ${filePath}`);
  }

  let direction = null;
  let headerIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#')) {
      const m = line.match(/metric_direction\s*:\s*(higher_is_better|lower_is_better)/i);
      if (m) direction = m[1].toLowerCase();
      continue;
    }
    headerIdx = i;
    break;
  }

  if (headerIdx === -1) {
    throw new Error(`No header row found in TSV: ${filePath}`);
  }

  const headers = lines[headerIdx].split('\t').map((h) => h.trim());
  if (headers.length < 2) {
    throw new Error(`TSV header must be tab-separated (>=2 columns): ${filePath}`);
  }

  const colIndex = new Map();
  headers.forEach((h, idx) => colIndex.set(h, idx));
  // Legacy aliases
  if (!colIndex.has('metric')) {
    if (colIndex.has('metric_value')) colIndex.set('metric', colIndex.get('metric_value'));
    else if (colIndex.has('error_count')) colIndex.set('metric', colIndex.get('error_count'));
  }

  if (!direction) {
    const base = path.basename(filePath).toLowerCase();
    if (colIndex.has('error_count') || base.includes('fix')) {
      direction = 'lower_is_better';
    } else {
      direction = 'higher_is_better';
    }
  }

  const rows = [];
  const rawDataLines = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#')) continue;
    rawDataLines.push(line);
    const cols = line.split('\t');
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = cols[idx] !== undefined ? cols[idx].trim() : '';
    });
    if (!obj.metric && colIndex.has('metric')) {
      const idx = colIndex.get('metric');
      obj.metric = cols[idx] !== undefined ? cols[idx].trim() : '';
    }
    rows.push(obj);
  }

  if (rows.length === 0) {
    throw new Error(`No data rows in TSV: ${filePath}`);
  }

  return { filePath, direction, headers, rows, rawHeaderLine: lines[headerIdx], rawDataLines };
}

function isBetter(a, b, direction) {
  return direction === 'lower_is_better' ? a < b : a > b;
}

function fmtNum(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return 'N/A';
  if (Number.isInteger(n)) return String(n);
  return Number(n.toPrecision(6)).toString();
}

function analyzeTsv(filePath) {
  const parsed = parseTsv(filePath);
  const { direction, rows } = parsed;

  const statusCounts = {};
  const numericPoints = [];
  const keptChanges = [];
  let currentKeepStreak = 0;
  let longestKeepStreak = 0;

  rows.forEach((row, idx) => {
    const status = (row.status || 'unknown').toLowerCase();
    statusCounts[status] = (statusCounts[status] || 0) + 1;

    if (status === 'keep' || status === 'keep (reworked)') {
      currentKeepStreak += 1;
      if (currentKeepStreak > longestKeepStreak) longestKeepStreak = currentKeepStreak;
    } else if (status !== 'baseline' && status !== 'amend') {
      currentKeepStreak = 0;
    }

    const mVal = row.metric !== undefined && row.metric !== '' && row.metric !== '-'
      ? Number(row.metric)
      : NaN;
    if (Number.isFinite(mVal)) {
      numericPoints.push({
        index: idx,
        iteration: row.iteration || String(idx),
        value: mVal,
        status,
        description: row.description || ''
      });
    }
  });

  const nonBaseline = rows.filter((r) => {
    const st = (r.status || '').toLowerCase();
    return st !== 'baseline' && st !== 'amend';
  });
  const keptCount = (statusCounts.keep || 0) + (statusCounts['keep (reworked)'] || 0);
  const keepRate = nonBaseline.length > 0 ? keptCount / nonBaseline.length : 0;

  let confirmAttempted = 0;
  let confirmFailed = 0;
  for (const r of nonBaseline) {
    const stLower = (r.status || '').toLowerCase();
    if (stLower === 'crash' || stLower === 'amend') continue;
    const cf = (r.confirm || '').toLowerCase();
    if (cf === 'pass' || cf === 'fail') {
      confirmAttempted += 1;
      if (cf === 'fail') confirmFailed += 1;
    }
  }
  const confirmFailRate = confirmAttempted > 0
    ? Number((confirmFailed / confirmAttempted).toFixed(4))
    : null;
  const proxyDrift = confirmAttempted >= 5 && confirmFailRate >= 0.70;

  let startMetric = null;
  let finalMetric = null;
  let bestMetric = null;
  let bestIteration = null;
  let iterationsToBest = 0;
  let mean = null;
  let stddev = null;
  let netImprovement = null;
  let improvementPct = null;
  let biggestGain = null;
  let plateauStartIter = null;
  let plateauLength = 0;

  if (numericPoints.length > 0) {
    startMetric = numericPoints[0].value;
    finalMetric = numericPoints[numericPoints.length - 1].value;

    let bestPt = numericPoints[0];
    let runningBest = numericPoints[0].value;
    let nonImprovingRun = 0;
    let runStartIter = null;

    for (let i = 0; i < numericPoints.length; i++) {
      const pt = numericPoints[i];
      if (isBetter(pt.value, bestPt.value, direction)) {
        bestPt = pt;
      }
      if (i > 0) {
        const prev = numericPoints[i - 1];
        const rawDelta = pt.value - prev.value;
        const gain = direction === 'lower_is_better' ? -rawDelta : rawDelta;
        if (gain > 0 && (!biggestGain || gain > biggestGain.gain)) {
          biggestGain = {
            iteration: pt.iteration,
            gain,
            from: prev.value,
            to: pt.value,
            description: pt.description
          };
        }
        if (pt.status === 'keep' || pt.status === 'keep (reworked)') {
          keptChanges.push({
            iteration: pt.iteration,
            gain,
            metric: pt.value,
            description: pt.description
          });
        }
        if (isBetter(pt.value, runningBest, direction)) {
          runningBest = pt.value;
          nonImprovingRun = 0;
          runStartIter = null;
        } else {
          if (nonImprovingRun === 0) runStartIter = pt.iteration;
          nonImprovingRun += 1;
          if (nonImprovingRun >= 3 && nonImprovingRun > plateauLength) {
            plateauLength = nonImprovingRun;
            plateauStartIter = runStartIter;
          }
        }
      }
    }

    bestMetric = bestPt.value;
    bestIteration = bestPt.iteration;
    iterationsToBest = numericPoints.findIndex((p) => p === bestPt);

    const vals = numericPoints.map((p) => p.value);
    mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const variance = vals.reduce((acc, v) => acc + (v - mean) ** 2, 0) / vals.length;
    stddev = Math.sqrt(variance);

    netImprovement = direction === 'lower_is_better'
      ? startMetric - bestMetric
      : bestMetric - startMetric;
    if (startMetric !== 0) {
      improvementPct = (netImprovement / Math.abs(startMetric)) * 100;
    }
  }

  keptChanges.sort((a, b) => b.gain - a.gain);

  return {
    file: filePath,
    direction,
    total_rows: rows.length,
    iterations_executed: nonBaseline.length,
    status_counts: statusCounts,
    keep_rate: Number((keepRate * 100).toFixed(2)),
    longest_keep_streak: longestKeepStreak,
    numeric_samples: numericPoints.length,
    start_metric: startMetric,
    final_metric: finalMetric,
    best_metric: bestMetric,
    best_iteration: bestIteration,
    iterations_to_best: iterationsToBest,
    mean_metric: mean,
    stddev_metric: stddev,
    net_improvement: netImprovement,
    improvement_pct: improvementPct !== null ? Number(improvementPct.toFixed(2)) : null,
    plateau_detected: plateauLength >= 3,
    plateau_start_iteration: plateauStartIter,
    plateau_length: plateauLength,
    confirm_attempted: confirmAttempted,
    confirm_failed: confirmFailed,
    confirm_fail_rate: confirmFailRate,
    proxy_drift: proxyDrift,
    biggest_gain: biggestGain,
    top_kept_changes: keptChanges.slice(0, 3)
  };
}

function compareTsvs(baselinePath, candidatePath, force) {
  const base = analyzeTsv(baselinePath);
  const cand = analyzeTsv(candidatePath);

  if (!force && base.direction !== cand.direction) {
    throw new Error(
      `Metric direction mismatch: baseline=${base.direction}, candidate=${cand.direction} (pass --force to compare anyway)`
    );
  }
  if (base.best_metric === null || cand.best_metric === null) {
    throw new Error('Cannot compare TSVs without numeric metric columns.');
  }

  const dir = cand.direction;
  const bestDiff = dir === 'lower_is_better'
    ? base.best_metric - cand.best_metric
    : cand.best_metric - base.best_metric;
  const bestPct = base.best_metric !== 0
    ? Number(((bestDiff / Math.abs(base.best_metric)) * 100).toFixed(2))
    : null;

  const combinedStd = Math.sqrt(
    ((base.stddev_metric || 0) ** 2 + (cand.stddev_metric || 0) ** 2) / 2
  );
  const significant = combinedStd > 0 ? Math.abs(bestDiff) >= 1.5 * combinedStd : bestDiff !== 0;

  let verdict = 'TIE_OR_NOISE';
  if (bestDiff > 0 && significant) verdict = 'BETTER';
  else if (bestDiff < 0 && significant) verdict = 'WORSE';

  return {
    direction: dir,
    verdict,
    best_improvement_over_baseline: bestDiff,
    best_improvement_pct: bestPct,
    combined_stddev: combinedStd,
    exceeds_1_5_sigma: significant,
    keep_rate_delta_pct: Number((cand.keep_rate - base.keep_rate).toFixed(2)),
    baseline: base,
    candidate: cand
  };
}

function formatAnalyzeText(res, asMd) {
  const h = asMd ? '## ' : '';
  const s = asMd ? '### ' : '';
  const lines = [
    `${h}Evals Summary (${path.basename(res.file)})`,
    `- Direction: ${res.direction} | Rows: ${res.total_rows} (executed: ${res.iterations_executed})`,
    `- Statuses: ${Object.entries(res.status_counts).map(([k, v]) => `${k}=${v}`).join(', ')} | Keep rate: ${res.keep_rate}% | Longest keep streak: ${res.longest_keep_streak}`,
    `${s}Metrics`,
    `- Start: ${fmtNum(res.start_metric)} | Best: ${fmtNum(res.best_metric)} (iter ${res.best_iteration ?? 'N/A'}) | Final: ${fmtNum(res.final_metric)}`,
    `- Net improvement: ${fmtNum(res.net_improvement)} (${res.improvement_pct !== null ? res.improvement_pct + '%' : 'N/A'}) | Mean±Std: ${fmtNum(res.mean_metric)} ± ${fmtNum(res.stddev_metric)}`,
    `- Plateau: ${res.plateau_detected ? `YES (len=${res.plateau_length} starting iter ${res.plateau_start_iteration})` : 'NO'}`
  ];
  if (res.confirm_attempted > 0) {
    const passed = res.confirm_attempted - res.confirm_failed;
    lines.push(`- Confirm: ${passed}/${res.confirm_attempted} passed (fail rate: ${(res.confirm_fail_rate * 100).toFixed(1)}%)${res.proxy_drift ? ' [PROXY_DRIFT]' : ''}`);
  }
  if (res.biggest_gain) {
    lines.push(`- Biggest single gain: iter ${res.biggest_gain.iteration} (+${fmtNum(res.biggest_gain.gain)}, ${res.biggest_gain.description})`);
  }
  if (res.top_kept_changes.length > 0) {
    lines.push(`${s}Top Kept Changes`);
    res.top_kept_changes.forEach((c, idx) => {
      lines.push(`${idx + 1}. iter ${c.iteration} (+${fmtNum(c.gain)} → ${fmtNum(c.metric)}): ${c.description}`);
    });
  }
  return lines.join('\n') + '\n';
}

function formatCompareText(res, asMd) {
  const h = asMd ? '## ' : '';
  const lines = [
    `${h}Evals Comparison Verdict: ${res.verdict}`,
    `- Direction: ${res.direction}`,
    `- Baseline (${path.basename(res.baseline.file)}): best=${fmtNum(res.baseline.best_metric)} (iter ${res.baseline.best_iteration}), mean±std=${fmtNum(res.baseline.mean_metric)}±${fmtNum(res.baseline.stddev_metric)}, keep_rate=${res.baseline.keep_rate}%`,
    `- Candidate (${path.basename(res.candidate.file)}): best=${fmtNum(res.candidate.best_metric)} (iter ${res.candidate.best_iteration}), mean±std=${fmtNum(res.candidate.mean_metric)}±${fmtNum(res.candidate.stddev_metric)}, keep_rate=${res.candidate.keep_rate}%`,
    `- Best delta (candidate vs baseline): ${fmtNum(res.best_improvement_over_baseline)} (${res.best_improvement_pct !== null ? res.best_improvement_pct + '%' : 'N/A'})`,
    `- Significance check (|delta| >= 1.5 * combined_std=${fmtNum(res.combined_stddev)}): ${res.exceeds_1_5_sigma ? 'YES' : 'NO'}`,
    `- Keep rate delta: ${res.keep_rate_delta_pct >= 0 ? '+' : ''}${res.keep_rate_delta_pct}%`
  ];
  return lines.join('\n') + '\n';
}

function summarizePriorNegatives(priorRows) {
  const negativeCounts = {};
  const failedItems = [];
  let negativeTotal = 0;

  for (const r of priorRows) {
    const st = String(r.status || '').toLowerCase().trim();
    if (!st || st === 'baseline' || st === 'amend' || st === 'keep' || st === 'keep (reworked)') continue;
    negativeTotal += 1;
    negativeCounts[st] = (negativeCounts[st] || 0) + 1;
    const iter = String(r.iteration || '?').trim();
    const desc = String(r.description || '').replace(/[\t\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    const shortDesc = desc.length > 60 ? desc.slice(0, 57) + '...' : desc;
    failedItems.push(`r${iter}(${st})${shortDesc ? `:${shortDesc}` : ''}`);
  }

  if (negativeTotal === 0) {
    return {
      summary: '[Prior negative/dead-ends: none]',
      counts: {},
      total: 0,
      items: [],
    };
  }

  const countPairs = Object.entries(negativeCounts)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
  const preview = [];
  let len = 0;
  for (let i = failedItems.length - 1; i >= 0; i--) {
    const item = failedItems[i];
    if (preview.length >= 6 || (preview.length > 0 && len + item.length + 2 > 260)) break;
    preview.unshift(item);
    len += item.length + 2;
  }
  const omitted = failedItems.length - preview.length;
  const descPart = preview.join('; ') + (omitted > 0 ? `; +${omitted} earlier` : '');
  return {
    summary: `[Prior negative/dead-ends: ${negativeTotal} (${countPairs}) — ${descPart}]`,
    counts: negativeCounts,
    total: negativeTotal,
    items: failedItems,
  };
}

function tailTsv(filePath, rowCount) {
  const parsed = parseTsv(filePath);
  const { headers, rows, rawHeaderLine, rawDataLines } = parsed;
  const tailCount = Math.min(rows.length, Math.max(1, rowCount));
  const splitIdx = rows.length - tailCount;
  const priorRows = rows.slice(0, splitIdx);
  const tailRows = rows.slice(splitIdx);
  const tailRawLines = rawDataLines.slice(splitIdx);
  const priorNeg = summarizePriorNegatives(priorRows);

  return {
    file: filePath,
    total_rows: rows.length,
    tail_rows_count: tailRows.length,
    prior_rows_count: priorRows.length,
    prior_negative_total: priorNeg.total,
    prior_negative_counts: priorNeg.counts,
    prior_negative_summary: priorNeg.summary,
    headers,
    header_line: rawHeaderLine,
    tail_lines: tailRawLines,
    rows: tailRows,
  };
}

function formatTailText(res, asMd) {
  if (asMd) {
    return [
      `## Evals Tail (${path.basename(res.file)}, last ${res.tail_rows_count} of ${res.total_rows} rows)`,
      res.prior_negative_summary,
      '```tsv',
      res.header_line,
      ...res.tail_lines,
      '```',
      '',
    ].join('\n');
  }
  return [
    res.header_line,
    ...res.tail_lines,
    res.prior_negative_summary,
    '',
  ].join('\n');
}

function stringifyJson(obj, pretty) {
  return JSON.stringify(obj, null, pretty ? 2 : undefined);
}

const KNOWN_RUN_TYPES = new Set([
  'rsi', 'discover', 'reason', 'loop', 'debug', 'fix', 'improve', 'plan',
  'probe', 'orchestrate', 'staged', 'security', 'predict', 'scenario',
  'regression', 'learn', 'ship',
]);

const RECOGNIZED_ARTIFACT_FILES = new Set([
  'rsi-manifest.json',
  'discovery-state.json',
  'stage-ledger.json',
  'handoff.json',
  'orchestrator-state.json',
  'task-brief.md',
]);

const MTIME_ARTIFACT_FILES = new Set([
  ...RECOGNIZED_ARTIFACT_FILES,
  'critic-report.json',
  'swarm-state.json',
  'sim-memory.json',
  'discovery-report.md',
  'stage-report.md',
  'promotion-brief.md',
  'summary.md',
  'lineage.md',
  'last_diagnostics.json',
  '.ar-active',
  'probe-ledger.tsv',
]);

function isRecognizedArtifactName(name) {
  return RECOGNIZED_ARTIFACT_FILES.has(name) || /-results\.tsv$/i.test(name);
}

function realpathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function truncateText(str, maxLen) {
  const clean = String(str || '').replace(/[\t\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, Math.max(1, maxLen - 3)) + '...';
}

function mdCell(str, maxLen = 48) {
  const s = truncateText(str, maxLen);
  return (s || '-').replace(/\|/g, '\\|');
}

function readJsonFailSoft(dirPath, filename, blockers) {
  const filePath = path.join(dirPath, filename);
  if (!fs.existsSync(filePath)) return { exists: false, corrupt: false, data: null };
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) {
      blockers.push(`corrupt/incomplete:${filename}`);
      return { exists: true, corrupt: true, data: null };
    }
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') {
      blockers.push(`corrupt/incomplete:${filename}`);
      return { exists: true, corrupt: true, data: null };
    }
    return { exists: true, corrupt: false, data };
  } catch {
    blockers.push(`corrupt/incomplete:${filename}`);
    return { exists: true, corrupt: true, data: null };
  }
}

function parseTsvFailSoft(filePath, filename, blockers) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) {
      return { direction: 'higher_is_better', headers: [], rows: [] };
    }
    let direction = null;
    let headerIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('#')) {
        const m = line.match(/metric_direction\s*:\s*(higher_is_better|lower_is_better)/i);
        if (m) direction = m[1].toLowerCase();
        continue;
      }
      headerIdx = i;
      break;
    }
    if (headerIdx === -1) {
      return { direction: direction || 'higher_is_better', headers: [], rows: [] };
    }
    const headers = lines[headerIdx].split('\t').map((h) => h.trim());
    const colIndex = new Map();
    headers.forEach((h, idx) => colIndex.set(h, idx));
    if (!colIndex.has('metric')) {
      if (colIndex.has('metric_value')) colIndex.set('metric', colIndex.get('metric_value'));
      else if (colIndex.has('error_count')) colIndex.set('metric', colIndex.get('error_count'));
    }
    if (!direction) {
      const base = path.basename(filePath).toLowerCase();
      direction = (colIndex.has('error_count') || base.includes('fix')) ? 'lower_is_better' : 'higher_is_better';
    }
    const rows = [];
    for (let i = headerIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('#')) continue;
      const cols = line.split('\t');
      const obj = {};
      headers.forEach((h, idx) => {
        obj[h] = cols[idx] !== undefined ? cols[idx].trim() : '';
      });
      if (!obj.metric && colIndex.has('metric')) {
        const idx = colIndex.get('metric');
        obj.metric = cols[idx] !== undefined ? cols[idx].trim() : '';
      }
      rows.push(obj);
    }
    return { direction, headers, rows };
  } catch {
    blockers.push(`corrupt/incomplete:${filename}`);
    return { direction: 'higher_is_better', headers: [], rows: [] };
  }
}

function summarizeTsvRows(tsv) {
  const rows = tsv.rows || [];
  const direction = tsv.direction || 'higher_is_better';
  const statusCounts = {};
  let keepCount = 0;
  let nonBaselineCount = 0;
  let baselineMetric = null;
  let bestMetric = null;
  let lastMetric = null;
  let latestStatus = null;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const st = String(r.status || '').toLowerCase().trim();
    if (st) {
      statusCounts[st] = (statusCounts[st] || 0) + 1;
      latestStatus = st;
    }
    if (st !== 'baseline') {
      nonBaselineCount += 1;
    }
    if (st === 'keep' || st === 'keep (reworked)') {
      keepCount += 1;
    }
    const m = r.metric !== undefined && r.metric !== '' && r.metric !== '-' ? Number(r.metric) : NaN;
    if (Number.isFinite(m)) {
      if (st === 'baseline' && baselineMetric === null) baselineMetric = m;
      if (i === 0 && baselineMetric === null) baselineMetric = m;
      lastMetric = m;
      if (bestMetric === null || isBetter(m, bestMetric, direction)) {
        bestMetric = m;
      }
    }
  }

  return {
    total_rows: rows.length,
    executed: nonBaselineCount,
    keep_count: keepCount,
    status_counts: statusCounts,
    latest_status: latestStatus,
    baseline_metric: baselineMetric,
    best_metric: bestMetric,
    last_metric: lastMetric,
    direction,
    last_row: rows.length > 0 ? rows[rows.length - 1] : null,
  };
}

function formatMetricDelta(startVal, targetVal) {
  if (!Number.isFinite(startVal) || !Number.isFinite(targetVal)) return '-';
  const diff = targetVal - startVal;
  const sign = diff > 0 ? '+' : '';
  return `${fmtNum(startVal)} -> ${fmtNum(targetVal)} (${sign}${fmtNum(diff)})`;
}

function inferRunType(dirName, files, handoffData) {
  if (handoffData && typeof handoffData.source === 'string' && handoffData.source.trim()) {
    return handoffData.source.trim().toLowerCase();
  }
  const fileSet = new Set(files);
  if (fileSet.has('orchestrator-state.json')) return 'orchestrate';
  if (fileSet.has('discovery-state.json')) return 'discover';
  if (fileSet.has('rsi-manifest.json')) return 'rsi';
  if (fileSet.has('reason-results.tsv')) return 'reason';
  if (
    handoffData &&
    (handoffData.selected_direction !== undefined ||
      handoffData.next_recommended_stage !== undefined ||
      handoffData.rounds_completed !== undefined)
  ) {
    return 'reason';
  }
  const tsvFiles = files.filter((f) => /-results\.tsv$/i.test(f)).sort();
  if (tsvFiles.length > 0) {
    const prefix = tsvFiles[0].replace(/-results\.tsv$/i, '').toLowerCase();
    if (KNOWN_RUN_TYPES.has(prefix)) return prefix;
  }
  if (fileSet.has('stage-ledger.json')) return 'staged';

  const dirPrefix = dirName.toLowerCase().split(/[-_]/)[0];
  if (KNOWN_RUN_TYPES.has(dirPrefix)) return dirPrefix;
  if (tsvFiles.length > 0) return 'loop';
  return 'unknown';
}

function summarizeStageLedger(stageData, blockers) {
  const stages = Array.isArray(stageData?.stages) ? stageData.stages : [];
  if (stages.length === 0) return { summary: '', hasKilled: false };
  let hasKilled = false;
  let latestStage = null;
  for (const s of stages) {
    if (!s || typeof s !== 'object') continue;
    const st = String(s.status || '').toUpperCase();
    const id = String(s.stage_id || 'stage');
    if (st === 'KILLED') {
      hasKilled = true;
      blockers.push(`stage:${id}:KILLED`);
    }
    latestStage = { id, status: st };
  }
  if (!latestStage) return { summary: '', hasKilled };
  const shortId = latestStage.id.split('_')[0];
  return { summary: `${shortId} ${latestStage.status}`, hasKilled };
}

function inspectRunDir(candidate) {
  const dirPath = candidate.dirPath;
  const dirName = path.basename(dirPath);
  const blockers = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath);
  } catch {
    blockers.push('corrupt/incomplete:dir');
  }

  let latestMtimeMs = 0;
  for (const f of entries) {
    if (MTIME_ARTIFACT_FILES.has(f) || /-results\.tsv$/i.test(f)) {
      try {
        const st = fs.statSync(path.join(dirPath, f));
        if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
      } catch {
        // ignore stat failure
      }
    }
  }
  if (latestMtimeMs === 0) {
    try {
      latestMtimeMs = fs.statSync(dirPath).mtimeMs;
    } catch {
      latestMtimeMs = Date.now();
    }
  }

  const fileSet = new Set(entries);
  const hasArActive = fileSet.has('.ar-active');

  const manifestRes = readJsonFailSoft(dirPath, 'rsi-manifest.json', blockers);
  const discoveryRes = readJsonFailSoft(dirPath, 'discovery-state.json', blockers);
  const stageRes = readJsonFailSoft(dirPath, 'stage-ledger.json', blockers);
  const handoffRes = readJsonFailSoft(dirPath, 'handoff.json', blockers);
  const orchRes = readJsonFailSoft(dirPath, 'orchestrator-state.json', blockers);
  const criticRes = readJsonFailSoft(dirPath, 'critic-report.json', blockers);
  const swarmRes = readJsonFailSoft(dirPath, 'swarm-state.json', blockers);

  const tsvFiles = entries.filter((f) => /-results\.tsv$/i.test(f)).sort();
  const primaryTsvName = fileSet.has('rsi-results.tsv')
    ? 'rsi-results.tsv'
    : fileSet.has('reason-results.tsv')
      ? 'reason-results.tsv'
      : tsvFiles[0] || null;
  const tsvSummary = primaryTsvName
    ? summarizeTsvRows(parseTsvFailSoft(path.join(dirPath, primaryTsvName), primaryTsvName, blockers))
    : null;

  const type = inferRunType(dirName, entries, handoffRes.data);
  const hasCorrupt = blockers.some((b) => b.startsWith('corrupt/incomplete:'));

  // Always surface TSV anomalies when a TSV is present (especially rsi-results.tsv)
  let hasHardBlocker = false;
  if (tsvSummary) {
    const sc = tsvSummary.status_counts;
    if (sc['verifier-tampered'] > 0) {
      blockers.push(`verifier-tampered(${sc['verifier-tampered']})`);
      hasHardBlocker = true;
    }
    if (sc['guard-fail'] > 0) {
      blockers.push(`guard-fail(${sc['guard-fail']})`);
    }
    if (sc['baseline-guard-fail'] > 0) {
      blockers.push(`baseline-guard-fail(${sc['baseline-guard-fail']})`);
      hasHardBlocker = true;
    }
    if (sc.crash > 0) {
      blockers.push(`crash(${sc.crash})`);
    }
    if (sc['metric-error'] > 0) {
      blockers.push(`metric-error(${sc['metric-error']})`);
    }
    if (
      tsvSummary.latest_status &&
      ['guard-fail', 'baseline-guard-fail', 'verifier-tampered', 'crash', 'metric-error'].includes(
        tsvSummary.latest_status
      )
    ) {
      blockers.push(`latest:${tsvSummary.latest_status}`);
      hasHardBlocker = true;
    }
  }

  // Critic verdict check
  const criticVerdict = criticRes.data?.verdict ? String(criticRes.data.verdict).toUpperCase() : null;
  if (criticVerdict && (/^REJECT_/i.test(criticVerdict) || criticVerdict === 'REVISE')) {
    blockers.push(`critic:${criticVerdict}`);
    hasHardBlocker = true;
  } else if (criticVerdict === 'NEEDS_HUMAN_REVIEW') {
    blockers.push('critic:NEEDS_HUMAN_REVIEW');
  }

  // Swarm state check
  let pivotRecommended = false;
  if (swarmRes.data) {
    const ss = swarmRes.data;
    const probesUsed = Number(ss.probes_used) || 0;
    const probeBudget = Number(ss.probe_budget) || 0;
    const localStreak = Number(ss.local_discard_streak) || 0;
    const pivotAfter = Number(ss.pivot_after) || 5;
    if (
      ss.pivot_recommended === true ||
      String(ss.action || '').toUpperCase() === 'PIVOT_RECOMMENDED' ||
      (ss.status === 'active' &&
        (localStreak >= pivotAfter || (probeBudget > 0 && probesUsed >= probeBudget)))
    ) {
      pivotRecommended = true;
      blockers.push('PIVOT_RECOMMENDED');
      hasHardBlocker = true;
    }
  }

  // Stage ledger check
  const stageInfo = stageRes.data ? summarizeStageLedger(stageRes.data, blockers) : { summary: '', hasKilled: false };
  if (stageInfo.hasKilled) hasHardBlocker = true;

  // Holdout check from manifest
  const manifest = manifestRes.data;
  if (manifest?.holdout_result && manifest.holdout_result.skipped !== true && manifest.holdout_result.ok === false) {
    blockers.push('holdout-fail');
    hasHardBlocker = true;
  }
  if (manifest?.loop_control?.early_stop_triggered) {
    blockers.push('early-stop');
  }

  // Discovery scope exhausted check
  const disc = discoveryRes.data;
  const scopeExhausted = Boolean(
    disc &&
      (String(disc.status || '').toUpperCase() === 'SCOPE_EXHAUSTED' ||
        disc.scope_exhausted === true ||
        (Array.isArray(disc.frontier_axes) &&
          disc.frontier_axes.some((a) => String(a?.status || '').toUpperCase() === 'SCOPE_EXHAUSTED')))
  );
  if (scopeExhausted) {
    blockers.push('SCOPE_EXHAUSTED');
    hasHardBlocker = true;
  }

  // Orchestrator state blockers
  const orch = orchRes.data;
  if (orch) {
    if (Number(orch.errors_remaining) > 0) blockers.push(`errors(${orch.errors_remaining})`);
    if (Number(orch.untested_gaps) > 0) blockers.push(`gaps(${orch.untested_gaps})`);
    if (orch.pending_verify === true) blockers.push('pending-verify');
    const tc = String(orch.terminal_choice || '').toUpperCase();
    if (tc === 'BLOCKED' || tc === 'PLATEAU' || tc === 'CEILING') {
      blockers.push(`orchestrator:${tc}`);
      hasHardBlocker = true;
    }
  }

  // Determine status
  const handoff = handoffRes.data;
  const handoffStatus = handoff?.status ? String(handoff.status).toUpperCase() : null;
  if (handoffStatus && ['ERROR', 'USER_INTERRUPT', 'BLOCKED', 'FAILED'].includes(handoffStatus)) {
    blockers.push(`handoff:${handoffStatus}`);
    hasHardBlocker = true;
  }

  const manifestClosed = Boolean(manifest && (manifest.status === 'closed' || manifest.closed_at));
  const discClosed = Boolean(disc && (String(disc.status || '').toLowerCase() === 'closed' || disc.closed_at));
  const manifestActive = Boolean(manifest && manifest.status === 'active' && !manifest.closed_at);
  const swarmActive = Boolean(swarmRes.data && swarmRes.data.status === 'active');

  let status = 'active';
  if (hasCorrupt) {
    status = 'corrupt';
  } else if (hasHardBlocker) {
    status = 'needs-attention';
  } else if (manifestClosed) {
    status = 'closed';
  } else if (handoffStatus) {
    if (handoffStatus.startsWith('CONVERGED')) status = 'converged';
    else if (['COMPLETE', 'SATURATED', 'BOUNDED', 'DRY_RUN'].includes(handoffStatus)) status = 'completed';
    else if (hasArActive || manifestActive || swarmActive) status = 'active';
    else status = handoffStatus.toLowerCase();
  } else if (discClosed) {
    status = 'closed';
  } else if (orch) {
    const tc = String(orch.terminal_choice || '').toUpperCase();
    if (tc === 'COMPLETE' || tc === 'CONVERGED') status = tc === 'CONVERGED' ? 'converged' : 'completed';
    else status = 'active';
  } else if (hasArActive || manifestActive || swarmActive) {
    status = 'active';
  } else if (type === 'reason' && tsvSummary) {
    status = 'active';
  } else if (tsvSummary && tsvSummary.total_rows > 0) {
    status = 'completed';
  }

  // Build progress, headline_delta, next_action
  let progress = '-';
  let headlineDelta = '-';
  let nextAction = '-';

  if (type === 'rsi') {
    const parts = [];
    if (tsvSummary) {
      parts.push(`iter ${tsvSummary.executed} (${tsvSummary.keep_count} keep)`);
    } else if (manifest) {
      parts.push(manifestClosed ? 'closed' : 'initialized');
    }
    if (stageInfo.summary) parts.push(stageInfo.summary);
    progress = parts.join('; ') || '-';

    const startM = Number.isFinite(manifest?.baseline?.metric)
      ? manifest.baseline.metric
      : tsvSummary?.baseline_metric ?? null;
    const endM = Number.isFinite(manifest?.incumbent?.metric)
      ? manifest.incumbent.metric
      : tsvSummary?.best_metric ?? tsvSummary?.last_metric ?? null;
    headlineDelta = formatMetricDelta(startM, endM);

    if (hasCorrupt) nextAction = 'inspect corrupt JSON';
    else if (blockers.some((b) => b.startsWith('verifier-tampered'))) nextAction = 'restore verifier & audit';
    else if (criticVerdict && /^REJECT_/i.test(criticVerdict)) nextAction = 'revert tainted commits';
    else if (criticVerdict === 'REVISE') nextAction = 'address critic findings';
    else if (pivotRecommended) nextAction = 'pivot via discover';
    else if (stageInfo.hasKilled) nextAction = 'review killed stage';
    else if (manifest?.holdout_result && manifest.holdout_result.skipped !== true && manifest.holdout_result.ok === false) {
      nextAction = 'investigate holdout fail';
    } else if (tsvSummary?.latest_status === 'crash') nextAction = 'debug crash & retry';
    else if (status === 'active') {
      nextAction = manifest?.loop_control?.early_stop_triggered ? 'run critic & finalize' : 'continue rsi loop';
    } else if (!criticRes.exists) nextAction = 'run critic / review';
    else nextAction = 'review promotion brief';
  } else if (type === 'discover') {
    const parts = [];
    if (disc) {
      if (disc.mode === 'audit') {
        const chkCnt = Array.isArray(disc.audit_checks) ? disc.audit_checks.length : 0;
        const factCnt = Array.isArray(disc.verified_facts) ? disc.verified_facts.length : 0;
        parts.push(`audit: ${chkCnt} checks, ${factCnt} facts`);
      } else {
        const doneProbes = Number.isFinite(Number(disc.probes_completed))
          ? Number(disc.probes_completed)
          : Array.isArray(disc.verified_facts)
            ? disc.verified_facts.length
            : null;
        const totalProbes = Number.isFinite(Number(disc.probes_total))
          ? Number(disc.probes_total)
          : doneProbes !== null && Array.isArray(disc.open_hypotheses)
            ? doneProbes + disc.open_hypotheses.length
            : null;
        if (doneProbes !== null && totalProbes !== null && totalProbes > 0) {
          parts.push(`${doneProbes}/${totalProbes} probes`);
        } else if (doneProbes !== null) {
          parts.push(`${doneProbes} facts`);
        }
      }
    }
    if (stageInfo.summary) parts.push(stageInfo.summary);
    progress = parts.join('; ') || (handoff?.findings ? `${handoff.findings.length} tracks` : '-');

    if (disc?.oracle_headroom && typeof disc.oracle_headroom === 'object') {
      const oh = disc.oracle_headroom;
      if (Number.isFinite(oh.baseline) && Number.isFinite(oh.oracle)) {
        headlineDelta = `oracle ${formatMetricDelta(oh.baseline, oh.oracle)}`;
      } else if (oh.summary) {
        headlineDelta = truncateText(oh.summary, 40);
      }
    } else if (disc?.oracle_headroom !== undefined && disc?.oracle_headroom !== null) {
      headlineDelta = truncateText(String(disc.oracle_headroom), 40);
    } else if (handoff?.findings?.[0]?.summary) {
      headlineDelta = truncateText(handoff.findings[0].summary, 40);
    }

    if (hasCorrupt) nextAction = 'inspect corrupt JSON';
    else if (stageInfo.hasKilled) nextAction = 'pivot killed stage';
    else if (scopeExhausted) nextAction = 'escalate scope upstream';
    else if (handoff) {
      const target = handoff.recommended_executor || handoff.next_recommended_stage || 'track';
      nextAction = handoff.user_approved_launch ? `launch ${target}` : `approve & launch ${target}`;
    } else if (discClosed) {
      nextAction = 'review closed discovery';
    } else {
      nextAction = 'finish discovery & handoff';
    }
  } else if (type === 'reason') {
    const stopReason = handoff?.stop_reason || handoff?.config?.stop_reason || null;
    if (stopReason && String(stopReason).toUpperCase().startsWith('CONVERGED') && status === 'completed') {
      status = 'converged';
    }
    const rounds = Number.isFinite(Number(handoff?.rounds_completed))
      ? Number(handoff.rounds_completed)
      : Number.isFinite(Number(handoff?.config?.rounds_completed))
        ? Number(handoff.config.rounds_completed)
        : tsvSummary
          ? tsvSummary.total_rows
          : null;
    const convCount = tsvSummary?.last_row?.convergence_count;
    if (rounds !== null) {
      progress = `round ${rounds}${stopReason ? ` (${stopReason})` : convCount ? ` (conv ${convCount})` : ''}`;
    } else if (stopReason) {
      progress = stopReason;
    }

    if (handoff?.selected_direction) {
      headlineDelta = truncateText(handoff.selected_direction, 42);
    } else if (Array.isArray(handoff?.findings) && handoff.findings.length > 0) {
      const f0 = handoff.findings[0];
      headlineDelta = truncateText(f0?.summary || f0?.title || f0?.id || '', 42) || '-';
    } else if (tsvSummary?.last_row) {
      const lr = tsvSummary.last_row;
      headlineDelta = truncateText(
        `${lr.candidate_label || 'winner'}: ${lr.description || lr.judge_verdict || ''}`,
        42
      ) || '-';
    }

    if (hasCorrupt) nextAction = 'inspect corrupt JSON';
    else if (handoff?.next_recommended_stage) nextAction = `-> ${handoff.next_recommended_stage}`;
    else if (handoff) nextAction = 'proceed to plan/impl';
    else nextAction = 'continue debate';
  } else if (type === 'staged') {
    progress = stageInfo.summary || '-';
    if (hasCorrupt) nextAction = 'inspect corrupt JSON';
    else if (stageInfo.hasKilled) nextAction = 'pivot killed stage';
    else nextAction = 'run next stage';
  } else if (type === 'orchestrate') {
    const units = Array.isArray(orch?.units_remaining) && orch.units_remaining.length > 0
      ? orch.units_remaining[orch.units_remaining.length - 1]
      : null;
    progress = `cycle ${orch?.cycle ?? 0}${units !== null ? ` (units ${units})` : ''}`;
    headlineDelta = orch?.terminal_choice || orch?.archetype || '-';
    if (hasCorrupt) nextAction = 'inspect corrupt JSON';
    else if (orch?.pending_verify) nextAction = 'run verify check';
    else nextAction = orch?.terminal_choice && orch.terminal_choice !== 'continue' ? `review (${orch.terminal_choice})` : 'continue next-hop';
  } else {
    if (tsvSummary) {
      progress = `iter ${tsvSummary.executed} (${tsvSummary.keep_count} keep)`;
      if (Number.isFinite(tsvSummary.baseline_metric) && Number.isFinite(tsvSummary.best_metric)) {
        headlineDelta = formatMetricDelta(tsvSummary.baseline_metric, tsvSummary.best_metric);
      } else if (tsvSummary.last_row?.description) {
        headlineDelta = truncateText(tsvSummary.last_row.description, 40);
      }
    } else if (Array.isArray(handoff?.findings)) {
      progress = `${handoff.findings.length} findings`;
      if (handoff.findings[0]?.summary) headlineDelta = truncateText(handoff.findings[0].summary, 40);
    }
    if (hasCorrupt) nextAction = 'inspect corrupt JSON';
    else if (status === 'active') nextAction = `continue ${type}`;
    else if (handoff?.next_recommended_stage) nextAction = `-> ${handoff.next_recommended_stage}`;
    else nextAction = status === 'needs-attention' ? 'resolve blockers' : 'review results';
  }

  const dedupedBlockers = Array.from(new Set(blockers));
  return {
    run: dirName,
    dir: realpathSafe(dirPath),
    type,
    status,
    worktree: Boolean(candidate.worktree),
    ...(candidate.repo_root ? { repo_root: candidate.repo_root } : {}),
    updated_at: new Date(latestMtimeMs).toISOString(),
    updated_ms: latestMtimeMs,
    progress,
    headline_delta: headlineDelta,
    blockers: dedupedBlockers,
    next_action: nextAction,
  };
}

function cmdAuditRuns(rootDirInput, opts) {
  const rootDirRaw = rootDirInput || 'autoresearch';
  const rootResolved = path.resolve(rootDirRaw);
  const byRealPath = new Map();
  const warnings = [];

  if (fs.existsSync(rootResolved)) {
    let rootStat;
    try {
      rootStat = fs.statSync(rootResolved);
    } catch (err) {
      throw new Error(`Cannot stat root_dir ${rootDirRaw}: ${err.message}`);
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`root_dir is not a directory: ${rootDirRaw}`);
    }

    const entries = fs.readdirSync(rootResolved, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'sim') continue;
      const fullPath = path.join(rootResolved, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(fullPath).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      let children = [];
      try {
        children = fs.readdirSync(fullPath);
      } catch {
        continue;
      }
      if (!children.some(isRecognizedArtifactName)) continue;
      const real = realpathSafe(fullPath);
      if (!byRealPath.has(real)) {
        byRealPath.set(real, { dirPath: fullPath, worktree: false, repo_root: null });
      }
    }

    const wtRegistryPath = path.join(rootResolved, '.worktree-runs.json');
    if (fs.existsSync(wtRegistryPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(wtRegistryPath, 'utf8'));
        if (!Array.isArray(parsed)) {
          warnings.push(`worktree_registry_corrupt: non-array JSON in ${wtRegistryPath}`);
        } else {
          for (const item of parsed) {
            if (!item || typeof item.run_dir_abs !== 'string' || !item.run_dir_abs.trim()) continue;
            let existsDir = false;
            try {
              existsDir = fs.existsSync(item.run_dir_abs) && fs.statSync(item.run_dir_abs).isDirectory();
            } catch {
              existsDir = false;
            }
            if (!existsDir) continue;
            const real = realpathSafe(item.run_dir_abs);
            const existing = byRealPath.get(real);
            if (existing) {
              existing.worktree = true;
              if (typeof item.repo_root === 'string' && item.repo_root.trim()) {
                existing.repo_root = item.repo_root;
              }
            } else {
              byRealPath.set(real, {
                dirPath: item.run_dir_abs,
                worktree: true,
                repo_root: typeof item.repo_root === 'string' ? item.repo_root : null,
              });
            }
          }
        }
      } catch (err) {
        warnings.push(`worktree_registry_corrupt: ${wtRegistryPath}: ${err?.message || err}`);
      }
    }
  }

  let runs = Array.from(byRealPath.values()).map(inspectRunDir);

  if (opts.sinceMs !== null) {
    runs = runs.filter((r) => r.updated_ms >= opts.sinceMs);
  }
  if (opts.types !== null) {
    runs = runs.filter((r) => opts.types.has(r.type.toLowerCase()));
  }

  runs.sort((a, b) => b.updated_ms - a.updated_ms || a.run.localeCompare(b.run));

  const cleanedRuns = runs.map(({ updated_ms, ...rest }) => rest);
  const activeCount = cleanedRuns.filter((r) => r.status === 'active').length;
  const needsAttentionCount = cleanedRuns.filter(
    (r) => r.status === 'needs-attention' || r.status === 'corrupt'
  ).length;

  return {
    root_dir: rootDirRaw,
    scanned_at: new Date().toISOString(),
    total: cleanedRuns.length,
    active: activeCount,
    needs_attention: needsAttentionCount,
    runs: cleanedRuns,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function formatAuditRunsMd(res, opts) {
  const filters = [];
  if (opts.sinceRaw) filters.push(`since=${opts.sinceRaw}`);
  if (opts.types) filters.push(`type=${Array.from(opts.types).join(',')}`);
  const filterNote = filters.length > 0 ? ` | filter: ${filters.join(' ')}` : '';
  const header = `Autoresearch Audit (${res.root_dir}): ${res.total} runs | ${res.active} active | ${res.needs_attention} needs-attention${filterNote}`;

  if (res.runs.length === 0) {
    return `${header}\n\nNo matching runs found.\n`;
  }

  const lines = [
    header,
    '',
    '| Run | Type | Status | Progress | Headline Delta | Blockers / Warnings | Next Action |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const r of res.runs) {
    const runLabel = r.worktree ? `${r.run} [wt]` : r.run;
    const blockersStr = r.blockers.length > 0 ? r.blockers.join(', ') : '-';
    lines.push(
      `| ${mdCell(runLabel, 32)} | ${mdCell(r.type, 14)} | ${mdCell(r.status, 16)} | ${mdCell(r.progress, 28)} | ${mdCell(r.headline_delta, 40)} | ${mdCell(blockersStr, 42)} | ${mdCell(r.next_action, 32)} |`
    );
  }
  return lines.join('\n') + '\n';
}

function formatAuditRunsText(res, opts) {
  const filters = [];
  if (opts.sinceRaw) filters.push(`since=${opts.sinceRaw}`);
  if (opts.types) filters.push(`type=${Array.from(opts.types).join(',')}`);
  const filterNote = filters.length > 0 ? ` (${filters.join(', ')})` : '';
  const lines = [
    `Autoresearch Audit (${res.root_dir})${filterNote}: total=${res.total} active=${res.active} needs_attention=${res.needs_attention}`,
  ];
  if (res.runs.length === 0) {
    lines.push('No matching runs found.');
    return lines.join('\n') + '\n';
  }
  for (const r of res.runs) {
    const wt = r.worktree ? ' [wt]' : '';
    const blk = r.blockers.length > 0 ? ` blockers=${r.blockers.join(',')}` : '';
    lines.push(
      `- ${r.run}${wt} [${r.type}] status=${r.status} progress="${r.progress}" delta="${r.headline_delta}"${blk} next="${r.next_action}"`
    );
  }
  return lines.join('\n') + '\n';
}

try {
  const opts = parseArgs(process.argv);
  const { cmd, positional, format, force, rows, pretty } = opts;
  if (cmd === 'analyze') {
    if (positional.length !== 1) usage();
    const res = analyzeTsv(positional[0]);
    if (format === 'json') process.stdout.write(stringifyJson(res, pretty) + '\n');
    else process.stdout.write(formatAnalyzeText(res, format === 'md'));
  } else if (cmd === 'compare') {
    if (positional.length !== 2) usage();
    const res = compareTsvs(positional[0], positional[1], force);
    if (format === 'json') process.stdout.write(stringifyJson(res, pretty) + '\n');
    else process.stdout.write(formatCompareText(res, format === 'md'));
  } else if (cmd === 'tail') {
    if (positional.length !== 1) usage();
    const res = tailTsv(positional[0], rows);
    if (format === 'json') process.stdout.write(stringifyJson(res, pretty) + '\n');
    else process.stdout.write(formatTailText(res, format === 'md'));
  } else if (cmd === 'audit-runs') {
    if (positional.length > 1) usage();
    const res = cmdAuditRuns(positional[0] || 'autoresearch', opts);
    if (format === 'json') process.stdout.write(stringifyJson(res, pretty) + '\n');
    else if (format === 'text') process.stdout.write(formatAuditRunsText(res, opts));
    else process.stdout.write(formatAuditRunsMd(res, opts));
  } else {
    usage();
  }
} catch (err) {
  console.error(`ERROR: ${err.message}`);
  process.exit(2);
}
