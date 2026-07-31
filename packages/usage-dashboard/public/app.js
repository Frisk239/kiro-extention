/* Kiro usage dashboard — no dependencies, inline SVG charts. */

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, kids = []) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k === 'html') n.innerHTML = v;
    else if (v != null) n.setAttribute(k, v);
  }
  for (const c of [].concat(kids)) n.append(c);
  return n;
};

const NA = '—';
const fmt = (v, d = 1) =>
  v == null || !Number.isFinite(v) ? NA : v.toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });
const int = (v) => (v == null || !Number.isFinite(v) ? NA : Math.round(v).toLocaleString('zh-CN'));
const ms = (v) =>
  v == null || !Number.isFinite(v) ? NA : v >= 60000 ? `${(v / 60000).toFixed(1)}min` : v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${Math.round(v)}ms`;
const pct = (v) => (v == null || !Number.isFinite(v) ? NA : `${(v * 100).toFixed(0)}%`);
const hrs = (v) => (v == null || !Number.isFinite(v) ? NA : `${v.toFixed(2)}h`);

const badge = (kind) => `<b class="badge ${kind}">${{ measured: '实测', derived: '推算', estimated: '估算', attributed: '归因' }[kind] ?? kind}</b>`;

let STATS = null;

/* ------------------------------------------------------------------ charts */

function barChart(rows, { valueKey, labelKey = 'label', unit = '', barClass = 'barA', height = 26, format = fmt }) {
  const usable = rows.filter((r) => Number.isFinite(r[valueKey]) && r[valueKey] > 0);
  if (!usable.length) return el('p', { class: 'empty' }, '暂无足够数据(这些轮次的计时已随 Kiro 日志轮转丢失)');

  const padL = 168, padR = 96, top = 8;
  const w = 760;
  const h = top + rows.length * height + 8;
  const max = Math.max(...usable.map((r) => r[valueKey]));
  const scale = (v) => ((w - padL - padR) * v) / max;

  const parts = [`<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="bar chart">`];
  rows.forEach((r, i) => {
    const y = top + i * height;
    const v = r[valueKey];
    const ok = Number.isFinite(v) && v > 0;
    parts.push(`<text class="lbl" x="0" y="${y + 15}">${escapeHtml(r[labelKey])}</text>`);
    if (ok) {
      parts.push(`<rect class="${r.muted ? 'barMuted' : barClass}" x="${padL}" y="${y + 5}" width="${Math.max(1, scale(v)).toFixed(1)}" height="${height - 12}" rx="2"/>`);
      parts.push(`<text x="${padL + scale(v) + 7}" y="${y + 15}">${format(v)}${unit}</text>`);
    } else {
      parts.push(`<text x="${padL}" y="${y + 15}">${NA} <tspan fill="#6b7683">无计时样本</tspan></text>`);
    }
  });
  parts.push('</svg>');
  return el('div', { html: parts.join('') });
}

function lineChart(rows, { xKey, yKey, unit = '', format = fmt }) {
  const pts = rows.filter((r) => Number.isFinite(r[yKey]));
  if (pts.length < 1) return el('p', { class: 'empty' }, '暂无数据');
  const w = 760, h = 240, padL = 52, padR = 14, padT = 14, padB = 34;
  const max = Math.max(...pts.map((r) => r[yKey])) || 1;
  const n = pts.length;
  const x = (i) => padL + (n === 1 ? (w - padL - padR) / 2 : ((w - padL - padR) * i) / (n - 1));
  const y = (v) => h - padB - ((h - padT - padB) * v) / max;

  const parts = [`<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="line chart">`];
  for (let g = 0; g <= 4; g++) {
    const gv = (max * g) / 4;
    parts.push(`<line class="grid" x1="${padL}" y1="${y(gv)}" x2="${w - padR}" y2="${y(gv)}"/>`);
    parts.push(`<text x="0" y="${y(gv) + 4}">${format(gv, 0)}</text>`);
  }
  const d = pts.map((r, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(r[yKey]).toFixed(1)}`).join(' ');
  parts.push(`<path d="${d}" fill="none" stroke="var(--derived)" stroke-width="2"/>`);
  pts.forEach((r, i) => {
    parts.push(`<circle cx="${x(i).toFixed(1)}" cy="${y(r[yKey]).toFixed(1)}" r="3.2" fill="var(--derived)"/>`);
    if (n <= 14 || i % Math.ceil(n / 12) === 0)
      parts.push(`<text x="${x(i).toFixed(1)}" y="${h - 12}" text-anchor="middle">${escapeHtml(String(r[xKey]).slice(5))}</text>`);
  });
  parts.push(`<text x="${w - padR}" y="${padT}" text-anchor="end">${unit}</text>`);
  parts.push('</svg>');
  return el('div', { html: parts.join('') });
}

/** Stacked horizontal bars: where the wall clock went. */
function stackChart(rows) {
  const usable = rows.filter((r) => r.total > 0);
  if (!usable.length) return el('p', { class: 'empty' }, '暂无计时样本');
  const padL = 168, padR = 20, top = 8, height = 30;
  const w = 760, h = top + usable.length * height + 26;
  const max = Math.max(...usable.map((r) => r.total));
  const sc = (v) => ((w - padL - padR) * v) / max;
  const segs = [
    ['reasoning', 'var(--attributed)', '思考流'],
    ['say', 'var(--measured)', '正文流'],
    ['other', '#39414d', '工具与等待'],
  ];
  const parts = [`<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="time breakdown">`];
  usable.forEach((r, i) => {
    const y = top + i * height;
    parts.push(`<text class="lbl" x="0" y="${y + 17}">${escapeHtml(r.label)}</text>`);
    let acc = 0;
    for (const [k, color] of segs) {
      const v = r[k] ?? 0;
      if (v <= 0) continue;
      parts.push(`<rect x="${padL + sc(acc)}" y="${y + 6}" width="${Math.max(0.6, sc(v)).toFixed(1)}" height="${height - 14}" fill="${color}"/>`);
      acc += v;
    }
    parts.push(`<text x="${padL + sc(acc) + 6}" y="${y + 17}">${ms(r.total)}</text>`);
  });
  const lx = padL;
  segs.forEach(([, color, name], i) => {
    parts.push(`<rect x="${lx + i * 130}" y="${h - 16}" width="10" height="10" fill="${color}"/>`);
    parts.push(`<text x="${lx + i * 130 + 15}" y="${h - 7}">${name}</text>`);
  });
  parts.push('</svg>');
  return el('div', { html: parts.join('') });
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* -------------------------------------------------------------- rendering */

function renderKpis(st) {
  const t = st.totals;
  const m = st.meta;
  const items = [
    ['总积分消耗', fmt(t.credits, 2), 'credits', 'measured'],
    ['总轮次', int(t.turns), `${m.turnsWithLogData} 轮有计时`, 'measured'],
    ['总占用时长', hrs(t.elapsedHours), '', 'measured'],
    ['平均每轮积分', fmt(t.creditsPerTurn, 2), 'credit/turn', 'derived'],
    ['积分燃烧速率', fmt(t.creditsPerMinute, 2), 'credit/min', 'derived'],
    ['输出速度', fmt(t.outputCharsPerSec, 0), 'chars/s', 'measured'],
    ['输出速度', fmt(t.estTokensPerSec, 1), 'tok/s', 'estimated'],
    ['观测字符/token', fmt(m.observedBlendedCharsPerToken, 2), 'chars/tok', 'estimated'],
  ];
  $('kpis').replaceChildren(
    ...items.map(([k, v, u, kind]) =>
      el('div', { class: 'kpi' }, [
        el('div', { class: 'k', html: `${escapeHtml(k)} ${badge(kind)}` }),
        el('div', { class: 'v', html: `${v}<span class="u">${escapeHtml(u)}</span>` }),
      ])
    )
  );
}

function renderDecision(st) {
  const allowance = st.meta.creditAllowance;
  const rank = (n) => (n == null ? '' : `<span class="rank ${n === 1 ? 'r1' : ''}">#${n}</span>`);
  const cards = st.ranking.map((r) => {
    const noSpeed = r.speedSamples === 0;
    const rows = [
      ['输出速度', 'measured', `${fmt(r.outputCharsPerSec, 0)} <span class="u">chars/s</span>`, r.speedRank],
      ['输出速度(估)', 'estimated', `${fmt(r.estTokensPerSec, 1)} <span class="u">tok/s</span>`, null],
      ['首字延迟 p50', 'measured', ms(r.ttftMsMedian), r.ttftRank],
      ['思考流占比', 'measured', pct(r.reasoningShare), null],
      ['每轮积分', 'measured', fmt(r.creditsPerTurn, 2), r.cheapRank],
      ['每千输出 tok 积分', 'estimated', fmt(r.estCreditsPer1kOutputTokens, 2), r.efficiencyRank],
      ['积分/分钟', 'derived', fmt(r.creditsPerMinute, 2), null],
    ];
    if (allowance) {
      rows.push([`${int(allowance)} 积分约可跑`, 'derived', `${int(r.estTurnsPerAllowance)} <span class="u">轮</span>`, null]);
      rows.push([`${int(allowance)} 积分约可跑`, 'derived', hrs(r.estHoursPerAllowance), null]);
    }
    return el('div', { class: `mcard${noSpeed ? ' dim' : ''}` }, [
      el('h3', {}, [
        el('span', {}, r.modelId),
        el('span', { class: 'share', html: `${pct(r.shareOfCredits)} 积分占比` }),
      ]),
      ...rows.map(([lbl, kind, val, rk]) =>
        el('div', { class: 'mrow' }, [
          el('span', { class: 'lbl', html: `${escapeHtml(lbl)} ${badge(kind)}` }),
          el('span', { class: 'val', html: `${val}${rank(rk)}` }),
        ])
      ),
      el('div', {
        class: 'conf',
        html:
          `样本 · 成本 ${r.creditSamples} 轮(<span class="${r.creditConfidence}">${r.creditConfidence}</span>) · ` +
          `速度 ${r.speedSamples} 轮(<span class="${r.speedConfidence}">${r.speedConfidence}</span>) · ` +
          `日志覆盖 ${pct(r.logCoverage)}` +
          (noSpeed ? ' — <b>该模型没有任何计时样本,速度栏不可用</b>' : ''),
      }),
    ]);
  });
  $('decision').replaceChildren(...(cards.length ? cards : [el('p', { class: 'empty' }, '暂无数据')]));
}

function table(cols, rows) {
  const thead = el('thead', {}, el('tr', {}, cols.map((c) => el('th', { html: c.h }))));
  const tbody = el(
    'tbody',
    {},
    rows.map((r) =>
      el(
        'tr',
        {},
        cols.map((c) => {
          const v = c.f(r);
          return el('td', { class: v === NA ? 'na' : c.cls ?? '', html: String(v) });
        })
      )
    )
  );
  return el('table', {}, [thead, tbody]);
}

function renderMatrix(st) {
  const rows = st.modelEffort;
  $('matrix').replaceChildren(
    rows.length
      ? table(
          [
            { h: '模型 · 思考等级', f: (r) => escapeHtml(r.key) },
            { h: `轮次 ${badge('measured')}`, f: (r) => int(r.turns) },
            { h: `积分 ${badge('measured')}`, f: (r) => fmt(r.credits, 2) },
            { h: `每轮积分 ${badge('derived')}`, f: (r) => fmt(r.creditsPerTurn, 2) },
            { h: `每轮中位 ${badge('derived')}`, f: (r) => fmt(r.creditsPerTurnMedian, 2) },
            { h: `积分/分 ${badge('derived')}`, f: (r) => fmt(r.creditsPerMinute, 2) },
            { h: `chars/s ${badge('measured')}`, f: (r) => fmt(r.outputCharsPerSec, 0), cls: 'mea' },
            { h: `tok/s ${badge('estimated')}`, f: (r) => fmt(r.estTokensPerSec, 1), cls: 'est' },
            { h: `TTFT p50 ${badge('measured')}`, f: (r) => ms(r.ttftMsMedian) },
            { h: `TTFT p90 ${badge('measured')}`, f: (r) => ms(r.ttftMsP90) },
            { h: `思考流占比 ${badge('measured')}`, f: (r) => pct(r.reasoningShare) },
            { h: `往返/轮 ${badge('measured')}`, f: (r) => fmt(r.llmCallsPerTurn, 1) },
            { h: `输出字符/轮 ${badge('measured')}`, f: (r) => int(r.outputCharsPerTurn) },
            { h: '速度样本', f: (r) => `${r.speedSamples}/${r.turns}` },
          ],
          rows
        )
      : el('p', { class: 'empty' }, '暂无数据')
  );
}

function renderSessions(st) {
  const rows = st.sessions.slice(0, 60);
  $('sessions').replaceChildren(
    rows.length
      ? table(
          [
            { h: '会话', f: (r) => escapeHtml((r.title ?? r.sessionId ?? '').slice(0, 42) || r.sessionId) },
            { h: '模型', f: (r) => escapeHtml(r.modelId) },
            { h: '等级', f: (r) => escapeHtml(r.effortLevel) },
            { h: '轮次', f: (r) => int(r.turns) },
            { h: '积分', f: (r) => fmt(r.credits, 2) },
            { h: '每轮', f: (r) => fmt(r.creditsPerTurn, 2) },
            { h: '时长', f: (r) => hrs(r.elapsedHours) },
            { h: '积分/分', f: (r) => fmt(r.creditsPerMinute, 2) },
            { h: 'chars/s', f: (r) => fmt(r.outputCharsPerSec, 0), cls: 'mea' },
            { h: 'TTFT p50', f: (r) => ms(r.ttftMsMedian) },
            { h: '工具调用', f: (r) => int(r.toolCalls) },
            { h: '失败轮', f: (r) => int(r.failedTurns) },
            { h: '最后活动', f: (r) => (r.endedAt ? new Date(r.endedAt).toLocaleString('zh-CN', { hour12: false }) : NA) },
          ],
          rows
        )
      : el('p', { class: 'empty' }, '暂无数据')
  );
}

function renderTools(st) {
  const rows = st.toolCosts.slice(0, 18);
  $('tools').replaceChildren(
    rows.length
      ? table(
          [
            { h: '工具', f: (r) => escapeHtml(r.tool) },
            { h: '出现轮次', f: (r) => int(r.turns) },
            { h: '调用次数', f: (r) => int(r.calls) },
            { h: '分摊积分', f: (r) => fmt(r.credits, 2) },
            { h: '分摊积分/轮', f: (r) => fmt(r.creditsPerTurn, 2) },
          ],
          rows
        )
      : el('p', { class: 'empty' }, '暂无数据')
  );
}

function renderMetrics(meta) {
  const rows = Object.entries(meta).map(([k, v]) => ({ k, ...v }));
  $('metrics').replaceChildren(
    table(
      [
        { h: '指标', f: (r) => `<code>${escapeHtml(r.k)}</code>` },
        { h: '口径', f: (r) => badge(r.kind) },
        { h: '名称', f: (r) => escapeHtml(r.label) },
        { h: '单位', f: (r) => escapeHtml(r.unit || NA) },
        { h: '来源', f: (r) => `<code>${escapeHtml(r.source)}</code>` },
        { h: '说明', f: (r) => escapeHtml(r.note || '') },
      ],
      rows
    )
  );
}

function renderCharts(st) {
  const speedRows = st.models.map((m) => ({
    label: `${m.key} (${m.speedSamples}样本)`,
    v: m.outputCharsPerSec,
    muted: m.speedSamples < 4,
  }));
  $('chartSpeed').replaceChildren(barChart(speedRows, { valueKey: 'v', unit: ' chars/s', format: (v) => fmt(v, 0) }));

  const ttftRows = st.models.map((m) => ({
    label: `${m.key} (${m.speedSamples}样本)`,
    v: m.ttftMsMedian,
    muted: m.speedSamples < 4,
  }));
  $('chartTtft').replaceChildren(barChart(ttftRows, { valueKey: 'v', barClass: 'barD', unit: '', format: (v) => ms(v) }));

  $('chartDays').replaceChildren(lineChart(st.days, { xKey: 'day', yKey: 'credits', unit: 'credits/day', format: (v, d) => fmt(v, d ?? 0) }));

  const timeRows = st.modelEffort
    .filter((m) => m.speedSamples > 0)
    .map((m) => {
      const reasoning = m.reasoningMs ?? 0;
      const say = m.sayMs ?? 0;
      const total = m.elapsedMs ?? reasoning + say;
      return { label: m.key, reasoning, say, other: Math.max(0, total - reasoning - say), total };
    });
  $('chartTime').replaceChildren(stackChart(timeRows));
}

/* ------------------------------------------------------------------- boot */

async function load() {
  const a = $('allowance').value.trim();
  const q = a ? `?allowance=${encodeURIComponent(a)}` : '';
  $('sub').textContent = '加载中…';
  const res = await fetch(`/api/stats${q}`);
  if (!res.ok) {
    $('sub').textContent = `加载失败 HTTP ${res.status}`;
    return;
  }
  const st = (STATS = await res.json());
  const m = st.meta;
  $('sub').innerHTML =
    `数据源 <code>${escapeHtml(m.kiroHome)}</code> · ` +
    `${m.sessionsFound} 会话 / ${m.turnsFound} 轮 · ` +
    `${m.turnsWithLogData} 轮有计时数据 · 只读,不写入 Kiro`;

  renderKpis(st);
  renderDecision(st);
  renderCharts(st);
  renderMatrix(st);
  renderSessions(st);
  renderTools(st);
  renderMetrics(st.metricMeta);

  const ar = m.archive ?? {};
  $('footmeta').textContent =
    `生成于 ${new Date(m.generatedAt).toLocaleString('zh-CN', { hour12: false })} · ` +
    `读取 ${m.logFilesRead} 个日志文件 / ${int(m.logLinesParsed)} 行 · ` +
    `计时归档 ${ar.mergedExecutions ?? 0} 个执行(其中 ${ar.recoveredFromArchiveOnly ?? 0} 个已从轮转日志中救回) · ` +
    `字符→token 换算 CJK/${m.charsPerToken.cjk} + 其他/${m.charsPerToken.other}`;
}

$('refresh').addEventListener('click', load);
$('allowance').addEventListener('change', () => {
  localStorage.setItem('kud.allowance', $('allowance').value);
  load();
});
$('allowance').value = localStorage.getItem('kud.allowance') ?? '';
load();
