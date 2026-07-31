import { median } from './logs.mjs';
import { METRIC_META } from './metrics.mjs';
import { tokensFromCounts, DEFAULT_CHARS_PER_TOKEN } from './tokens.mjs';

const sum = (arr, f) => arr.reduce((a, x) => a + (f(x) ?? 0), 0);
const nums = (arr, f) => arr.map(f).filter((v) => typeof v === 'number' && Number.isFinite(v));
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const p = (a, q) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((s.length - 1) * q)))];
};

/**
 * Confidence in a bucket's numbers. Speed metrics need log coverage; credit
 * metrics only need turns. Reported separately so the UI can grey out the
 * right cells instead of the whole row.
 */
function confidence(turns) {
  const withLog = turns.filter((t) => t.hasLogData && t.genMs > 0);
  const speedSamples = withLog.length;
  const creditSamples = turns.length;
  const level = (n) => (n >= 10 ? 'high' : n >= 4 ? 'medium' : n >= 1 ? 'low' : 'none');
  return {
    creditSamples,
    speedSamples,
    creditConfidence: level(creditSamples),
    speedConfidence: level(speedSamples),
    logCoverage: turns.length ? speedSamples / turns.length : 0,
  };
}

/** Aggregate an arbitrary bucket of turns into the full metric set. */
export function aggregateBucket(key, turns, ratios = DEFAULT_CHARS_PER_TOKEN) {
  const withGen = turns.filter((t) => t.hasLogData && t.genMs > 0);
  const credits = sum(turns, (t) => t.credits);
  const elapsedMs = sum(turns, (t) => t.elapsedMs);
  const outputChars = sum(turns, (t) => t.outputChars);
  const outputCjk = sum(turns, (t) => t.outputCjk);
  const outputOther = sum(turns, (t) => t.outputOther);
  const estOutputTokens = tokensFromCounts(outputCjk, outputOther, ratios);

  // Speed is computed over the log-covered subset only, otherwise the
  // denominator would silently include turns with no timing data.
  const genMs = sum(withGen, (t) => t.genMs);
  const genOutputChars = sum(withGen, (t) => t.outputChars);
  const genOutputTokens = tokensFromCounts(
    sum(withGen, (t) => t.outputCjk),
    sum(withGen, (t) => t.outputOther),
    ratios
  );
  const ttfts = nums(withGen, (t) => t.ttftMsAvg);
  const perTurnCharSpeeds = nums(withGen, (t) => t.outputCharsPerSec);

  return {
    key,
    turns: turns.length,

    // measured
    credits,
    elapsedMs,
    elapsedHours: elapsedMs / 3600000,
    outputChars,
    inputCharsTotal: sum(withGen, (t) => t.inputCharsTotal),
    llmCalls: sum(withGen, (t) => t.llmCalls),
    toolCalls: sum(turns, (t) => t.toolCalls),
    toolFailures: sum(turns, (t) => t.toolFailures),
    genMs,
    reasoningMs: sum(withGen, (t) => t.reasoningMs),
    sayMs: sum(withGen, (t) => t.sayMs),
    ttftMsMean: avg(ttfts),
    ttftMsMedian: median(ttfts),
    ttftMsP90: p(ttfts, 0.9),
    failedTurns: turns.filter((t) => t.status && t.status !== 'success').length,

    // derived (exact arithmetic on measured values)
    creditsPerTurn: turns.length ? credits / turns.length : null,
    creditsPerTurnMedian: median(nums(turns, (t) => t.credits)),
    creditsPerMinute: elapsedMs > 0 ? (credits / elapsedMs) * 60000 : null,
    creditsPerLlmCall: sum(withGen, (t) => t.llmCalls) > 0 ? sum(withGen, (t) => t.credits) / sum(withGen, (t) => t.llmCalls) : null,
    llmCallsPerTurn: withGen.length ? sum(withGen, (t) => t.llmCalls) / withGen.length : null,
    outputCharsPerTurn: turns.length ? outputChars / turns.length : null,
    outputCharsPerSec: genMs > 0 ? (genOutputChars / genMs) * 1000 : null,
    outputCharsPerSecMedian: median(perTurnCharSpeeds),
    reasoningShare: genMs > 0 ? sum(withGen, (t) => t.reasoningMs) / genMs : null,
    genShareOfTurn: elapsedMs > 0 ? genMs / sum(withGen, (t) => t.elapsedMs || 0) : null,
    toolTimeShare: (() => {
      const e = sum(withGen, (t) => t.elapsedMs);
      if (!e) return null;
      return Math.max(0, e - genMs - sum(withGen, (t) => t.ttftMsTotal)) / e;
    })(),

    // estimated (char -> token model)
    estOutputTokens,
    estOutputTokensPerTurn: turns.length ? estOutputTokens / turns.length : null,
    estTokensPerSec: genMs > 0 ? (genOutputTokens / genMs) * 1000 : null,
    estCreditsPer1kOutputTokens: estOutputTokens > 0 ? (credits / estOutputTokens) * 1000 : null,

    ...confidence(turns),
  };
}

function groupBy(turns, keyFn) {
  const m = new Map();
  for (const t of turns) {
    const k = keyFn(t);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(t);
  }
  return m;
}

/**
 * Full stats payload for the dashboard and the CLI report.
 */
export function aggregate(dataset, { ratios = DEFAULT_CHARS_PER_TOKEN, creditAllowance = null } = {}) {
  const turns = dataset.turns;

  const byModel = [...groupBy(turns, (t) => t.modelId)]
    .map(([k, v]) => aggregateBucket(k, v, ratios))
    .sort((a, b) => b.credits - a.credits);

  const byEffort = [...groupBy(turns, (t) => t.effortLevel)]
    .map(([k, v]) => aggregateBucket(k, v, ratios))
    .sort((a, b) => b.turns - a.turns);

  const byModelEffort = [...groupBy(turns, (t) => `${t.modelId} · ${t.effortLevel}`)]
    .map(([k, v]) => {
      const b = aggregateBucket(k, v, ratios);
      b.modelId = v[0].modelId;
      b.effortLevel = v[0].effortLevel;
      return b;
    })
    .sort((a, b) => b.credits - a.credits);

  const bySession = [...groupBy(turns, (t) => t.sessionId)]
    .map(([k, v]) => {
      const b = aggregateBucket(k, v, ratios);
      b.sessionId = k;
      b.title = v[0].sessionTitle;
      b.modelId = v[0].modelId;
      b.effortLevel = v[0].effortLevel;
      b.workspace = v[0].workspace;
      b.startedAt = Math.min(...v.map((t) => t.startedAt ?? Infinity));
      b.endedAt = Math.max(...v.map((t) => t.endedAt ?? 0));
      return b;
    })
    .sort((a, b) => b.endedAt - a.endedAt);

  const byDay = [...groupBy(turns, (t) => new Date(t.endedAt ?? 0).toISOString().slice(0, 10))]
    .map(([k, v]) => {
      const b = aggregateBucket(k, v, ratios);
      b.day = k;
      return b;
    })
    .sort((a, b) => a.day.localeCompare(b.day));

  const totals = aggregateBucket('all', turns, ratios);

  return {
    meta: {
      ...dataset.meta,
      creditAllowance,
    },
    metricMeta: METRIC_META,
    totals,
    models: byModel,
    effortLevels: byEffort,
    modelEffort: byModelEffort,
    sessions: bySession,
    days: byDay,
    ranking: buildRanking(byModel, totals, creditAllowance),
    toolCosts: buildToolCosts(turns),
  };
}

/**
 * The decision table: which model is fastest, which is cheapest per turn, and
 * roughly how many more turns each one buys from a given credit allowance.
 */
export function buildRanking(byModel, totals, creditAllowance) {
  const rank = (arr, field, dir) => {
    const valid = arr.filter((m) => typeof m[field] === 'number' && Number.isFinite(m[field]));
    const sorted = [...valid].sort((a, b) => (dir === 'desc' ? b[field] - a[field] : a[field] - b[field]));
    const pos = new Map(sorted.map((m, i) => [m.key, i + 1]));
    return pos;
  };

  const speedRank = rank(byModel, 'outputCharsPerSec', 'desc');
  const ttftRank = rank(byModel, 'ttftMsMedian', 'asc');
  const cheapRank = rank(byModel, 'creditsPerTurn', 'asc');
  const efficiencyRank = rank(byModel, 'estCreditsPer1kOutputTokens', 'asc');

  return byModel.map((m) => ({
    modelId: m.key,
    turns: m.turns,
    credits: m.credits,

    outputCharsPerSec: m.outputCharsPerSec,
    estTokensPerSec: m.estTokensPerSec,
    ttftMsMedian: m.ttftMsMedian,
    creditsPerTurn: m.creditsPerTurn,
    creditsPerMinute: m.creditsPerMinute,
    estCreditsPer1kOutputTokens: m.estCreditsPer1kOutputTokens,
    reasoningShare: m.reasoningShare,

    speedRank: speedRank.get(m.key) ?? null,
    ttftRank: ttftRank.get(m.key) ?? null,
    cheapRank: cheapRank.get(m.key) ?? null,
    efficiencyRank: efficiencyRank.get(m.key) ?? null,

    // "how much usage does this model give me" -- the question the whole
    // dashboard exists to answer.
    estTurnsPerAllowance:
      creditAllowance && m.creditsPerTurn > 0 ? creditAllowance / m.creditsPerTurn : null,
    estTurnsPerAllowanceMedian:
      creditAllowance && m.creditsPerTurnMedian > 0 ? creditAllowance / m.creditsPerTurnMedian : null,
    estHoursPerAllowance:
      creditAllowance && m.creditsPerMinute > 0 ? creditAllowance / m.creditsPerMinute / 60 : null,

    creditSamples: m.creditSamples,
    speedSamples: m.speedSamples,
    creditConfidence: m.creditConfidence,
    speedConfidence: m.speedConfidence,
    logCoverage: m.logCoverage,
    dataConfidence: m.speedConfidence === 'none' ? m.creditConfidence : m.speedConfidence,
    shareOfCredits: totals.credits > 0 ? m.credits / totals.credits : null,
  }));
}

/** Which tools show up in the most expensive turns. Correlational, not causal. */
function buildToolCosts(turns) {
  const m = new Map();
  for (const t of turns) {
    const tools = t.usedTools?.length ? t.usedTools : t.toolNames ?? [];
    const uniq = [...new Set(tools)];
    if (!uniq.length) continue;
    for (const name of uniq) {
      if (!m.has(name)) m.set(name, { tool: name, turns: 0, credits: 0, calls: 0 });
      const e = m.get(name);
      e.turns++;
      e.credits += t.credits / uniq.length; // even split across the tools present
      e.calls += tools.filter((x) => x === name).length;
    }
  }
  return [...m.values()]
    .map((e) => ({ ...e, creditsPerTurn: e.turns ? e.credits / e.turns : null }))
    .sort((a, b) => b.credits - a.credits)
    .slice(0, 25);
}
