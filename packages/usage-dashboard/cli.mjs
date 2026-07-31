#!/usr/bin/env node
import { collect, independentCreditTotal } from './lib/collect.mjs';
import { aggregate } from './lib/aggregate.mjs';
import { METRIC_META } from './lib/metrics.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0] ?? 'report';
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
};
const has = (name) => argv.includes(`--${name}`);

const kiroHome = flag('kiro-home');
const allowance = flag('allowance') ? Number(flag('allowance')) : null;

const n = (v, d = 1) =>
  v == null || !Number.isFinite(v) ? '—' : v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const ms = (v) => (v == null || !Number.isFinite(v) ? '—' : v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${Math.round(v)}ms`);
const pct = (v) => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(0)}%`);

function pad(s, w, right = false) {
  s = String(s);
  // account for double-width CJK so the tables line up in a terminal
  let width = 0;
  for (const ch of s) width += /[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]/.test(ch) ? 2 : 1;
  const fill = ' '.repeat(Math.max(0, w - width));
  return right ? fill + s : s + fill;
}

function table(rows, cols) {
  const widths = cols.map((c) => Math.max(c.h.length, ...rows.map((r) => String(c.f(r)).length)));
  const line = (cells) => cells.map((c, i) => pad(c, widths[i], cols[i].right)).join('  ');
  console.log('  ' + line(cols.map((c) => c.h)));
  console.log('  ' + widths.map((w) => '─'.repeat(w)).join('  '));
  for (const r of rows) console.log('  ' + line(cols.map((c) => String(c.f(r)))));
}

switch (cmd) {
  case 'collect': {
    const ds = collect({ kiroHome });
    if (has('json')) {
      process.stdout.write(JSON.stringify(ds, null, 2));
    } else {
      console.log(`sessions=${ds.meta.sessionsFound} turns=${ds.meta.turnsFound} withLog=${ds.meta.turnsWithLogData}`);
    }
    break;
  }

  case 'stats': {
    const ds = collect({ kiroHome });
    process.stdout.write(JSON.stringify(aggregate(ds, { creditAllowance: allowance }), null, 2));
    break;
  }

  case 'verify': {
    const ds = collect({ kiroHome });
    const pipeline = ds.turns.reduce((a, t) => a + t.credits, 0);
    const indep = independentCreditTotal(kiroHome);
    const drift = Math.abs(pipeline - indep.total);
    console.log('credit total via collect() pipeline :', pipeline.toFixed(10));
    console.log('credit total via independent scan   :', indep.total.toFixed(10));
    console.log('turn count via pipeline             :', ds.turns.length);
    console.log('usage_summary blocks via scan       :', indep.count);
    console.log('drift                               :', drift.toExponential(3));
    const countOk = ds.turns.length === indep.count;
    const driftOk = drift < 1e-9;

    // every turn must carry the fields AC1 promises
    const required = ['modelId', 'credits', 'elapsedMs', 'llmCalls'];
    const bad = ds.turns.filter((t) => required.some((k) => t[k] === undefined));
    console.log('turns missing required fields        :', bad.length);
    const withAll = ds.turns.filter((t) => t.modelId && t.modelId !== 'unknown' && t.credits > 0 && t.elapsedMs > 0 && t.llmCalls > 0);
    console.log('turns with modelId+credits+elapsed+llmCalls all populated:', withAll.length);

    // the join itself: turns whose modelId came from the log
    const joined = ds.turns.filter((t) => t.modelAttribution === 'log');
    console.log('turns joined to kiro.log (exact modelId):', joined.length);

    const ok = countOk && driftOk && bad.length === 0 && withAll.length >= 1 && joined.length >= 1;
    console.log(ok ? '\nVERIFY OK' : '\nVERIFY FAILED');
    process.exitCode = ok ? 0 : 1;
    break;
  }

  case 'report': {
    const ds = collect({ kiroHome });
    const st = aggregate(ds, { creditAllowance: allowance });

    console.log('');
    console.log(`Kiro usage report  —  ${st.meta.kiroHome}`);
    console.log(
      `sessions ${st.meta.sessionsFound} · turns ${st.meta.turnsFound} · with log timing ${st.meta.turnsWithLogData} · ` +
        `total ${st.totals.credits.toFixed(2)} credits · ${(st.totals.elapsedMs / 3600000).toFixed(2)} h`
    );
    console.log(
      `char→token estimate: CJK/${st.meta.charsPerToken.cjk} + other/${st.meta.charsPerToken.other} ` +
        `(observed blend ${n(st.meta.observedBlendedCharsPerToken, 2)} chars/token)`
    );

    console.log('\n── per model ───────────────────────────────────────────────────────────');
    table(st.models, [
      { h: 'model', f: (r) => r.key },
      { h: 'turns', f: (r) => r.turns, right: true },
      { h: 'credits', f: (r) => n(r.credits, 2), right: true },
      { h: 'cr/turn', f: (r) => n(r.creditsPerTurn, 2), right: true },
      { h: 'cr/min', f: (r) => n(r.creditsPerMinute, 2), right: true },
      { h: 'chars/s*', f: (r) => n(r.outputCharsPerSec, 1), right: true },
      { h: 'tok/s~', f: (r) => n(r.estTokensPerSec, 1), right: true },
      { h: 'TTFT p50', f: (r) => ms(r.ttftMsMedian), right: true },
      { h: 'think%', f: (r) => pct(r.reasoningShare), right: true },
      { h: 'calls/turn', f: (r) => n(r.llmCallsPerTurn, 1), right: true },
      { h: 'speed n', f: (r) => `${r.speedSamples}/${r.turns}`, right: true },
      { h: 'conf', f: (r) => r.speedConfidence },
    ]);

    console.log('\n── per thinking level (effortLevel) ────────────────────────────────────');
    table(st.effortLevels, [
      { h: 'effort', f: (r) => r.key },
      { h: 'turns', f: (r) => r.turns, right: true },
      { h: 'credits', f: (r) => n(r.credits, 2), right: true },
      { h: 'cr/turn', f: (r) => n(r.creditsPerTurn, 2), right: true },
      { h: 'chars/s*', f: (r) => n(r.outputCharsPerSec, 1), right: true },
      { h: 'tok/s~', f: (r) => n(r.estTokensPerSec, 1), right: true },
      { h: 'TTFT p50', f: (r) => ms(r.ttftMsMedian), right: true },
      { h: 'TTFT p90', f: (r) => ms(r.ttftMsP90), right: true },
      { h: 'think%', f: (r) => pct(r.reasoningShare), right: true },
      { h: 'conf', f: (r) => r.speedConfidence },
    ]);

    console.log('\n── model × thinking level ──────────────────────────────────────────────');
    table(st.modelEffort, [
      { h: 'model · effort', f: (r) => r.key },
      { h: 'turns', f: (r) => r.turns, right: true },
      { h: 'credits', f: (r) => n(r.credits, 2), right: true },
      { h: 'cr/turn', f: (r) => n(r.creditsPerTurn, 2), right: true },
      { h: 'chars/s*', f: (r) => n(r.outputCharsPerSec, 1), right: true },
      { h: 'TTFT p50', f: (r) => ms(r.ttftMsMedian), right: true },
      { h: 'conf', f: (r) => r.speedConfidence },
    ]);

    console.log('\n── decision ranking ───────────────────────────────────────────────────');
    table(st.ranking, [
      { h: 'model', f: (r) => r.modelId },
      { h: 'speed#', f: (r) => r.speedRank ?? '—', right: true },
      { h: 'ttft#', f: (r) => r.ttftRank ?? '—', right: true },
      { h: 'cheap#', f: (r) => r.cheapRank ?? '—', right: true },
      { h: 'eff#', f: (r) => r.efficiencyRank ?? '—', right: true },
      { h: 'cr/1k tok~', f: (r) => n(r.estCreditsPer1kOutputTokens, 2), right: true },
      { h: 'share', f: (r) => pct(r.shareOfCredits), right: true },
      ...(allowance
        ? [{ h: `turns@${allowance}cr~`, f: (r) => n(r.estTurnsPerAllowance, 0), right: true }]
        : []),
      { h: 'data', f: (r) => r.dataConfidence },
    ]);

    if (!allowance) {
      console.log('\n  tip: pass --allowance <credits> to see estimated turns remaining per model');
    }

    console.log('\n  * chars/s and TTFT are MEASURED from kiro.log timestamps');
    console.log('  ~ tok/s and cr/1k tok are ESTIMATED via the char→token model above');
    console.log('  effortLevel is attributed per session, not per turn (Kiro does not record it per turn)\n');
    break;
  }

  case 'metrics': {
    for (const [k, v] of Object.entries(METRIC_META)) {
      console.log(`${pad(k, 30)} ${pad(v.kind, 11)} ${v.label}${v.unit ? ` (${v.unit})` : ''}`);
      console.log(`${' '.repeat(30)} src: ${v.source}`);
      if (v.note) console.log(`${' '.repeat(30)} note: ${v.note}`);
      console.log('');
    }
    break;
  }

  default:
    console.log(`kiro-usage — Kiro model speed & credit analytics (reads ~/.kiro only, never writes)

usage:
  node cli.mjs report  [--allowance <credits>] [--kiro-home <dir>]
  node cli.mjs collect [--json]
  node cli.mjs stats   [--allowance <credits>]
  node cli.mjs verify
  node cli.mjs metrics
  node server.mjs      [--port 7391] [--allowance <credits>]
`);
    process.exitCode = cmd === 'help' || cmd === '--help' ? 0 : 1;
}
