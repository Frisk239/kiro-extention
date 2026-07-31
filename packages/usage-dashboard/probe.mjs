// Throwaway probe: what does a messages.jsonl turn actually look like?
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const root = path.join(os.homedir(), '.kiro', 'sessions');
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name === 'messages.jsonl') files.push(p);
  }
})(root);

// pick the file with the most usage_summary records
let best = null;
for (const f of files) {
  const n = fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.includes('usage_summary')).length;
  if (!best || n > best.n) best = { f, n };
}
console.log('probing', best.f, 'usage_summary count', best.n);

const lines = fs.readFileSync(best.f, 'utf8').split('\n').filter(Boolean);
const recs = [];
for (const L of lines) {
  try { recs.push(JSON.parse(L)); } catch { recs.push({ __unparsed: L.slice(0, 80) }); }
}

console.log('\n=== payload type histogram ===');
const hist = {};
for (const r of recs) {
  const t = r.__unparsed ? '__unparsed' : (r.payload?.type ?? 'none');
  hist[t] = (hist[t] || 0) + 1;
}
console.table(hist);

console.log('\n=== full key shape per payload type (first occurrence) ===');
const seen = new Set();
for (const r of recs) {
  const t = r.payload?.type;
  if (!t || seen.has(t)) continue;
  seen.add(t);
  const keys = Object.keys(r.payload);
  console.log(`\n[${t}] keys: ${keys.join(', ')}`);
  const dump = JSON.stringify(r.payload, (k, v) =>
    typeof v === 'string' && v.length > 160 ? v.slice(0, 160) + `…(len=${v.length})` : v
  );
  console.log('  ' + dump.slice(0, 900));
}

console.log('\n=== timeline around one turn (first usage_summary) ===');
const uIdx = recs.findIndex((r) => r.payload?.type === 'usage_summary');
const start = Math.max(0, uIdx - 26);
for (let i = start; i <= uIdx; i++) {
  const r = recs[i];
  const p = r.payload ?? {};
  const label =
    p.type === 'tool_call' ? `tool_call:${p.toolName}(${p.status})`
    : p.type === 'assistant_message' || p.type === 'text' ? `${p.type} len=${(p.text || p.content || '').length}`
    : p.type;
  console.log(`${r.timestamp}  ${label}`);
}
