// Probe 2: what marks the start/end of a single LLM generation in kiro.log?
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const logRoot = path.join(os.homedir(), '.kiro', 'logs');
const logs = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name === 'kiro.log') logs.push(p);
  }
})(logRoot);

// gather all lines that carry a turnId, grouped by rootTurnId
const byTurn = new Map();
let total = 0;
for (const f of logs) {
  for (const L of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!L) continue;
    let j;
    try { j = JSON.parse(L); } catch { continue; }
    total++;
    const rt = j.rootTurnId;
    if (!rt) continue;
    if (!byTurn.has(rt)) byTurn.set(rt, []);
    byTurn.get(rt).push(j);
  }
}
console.log('log lines parsed:', total, 'distinct rootTurnIds:', byTurn.size);

// find a turn that has a Sending line, and print its full ordered event trace (deduped noise)
const NOISE = /SessionPersistence|Steering|tool-call-emitter|ACPModelConfigProvider|RemoteToolsDiscovery|DiscloseContext/;
let picked = null;
for (const [rt, arr] of byTurn) {
  const sends = arr.filter((x) => x.message.includes('Sending GenerateAssistantResponse')).length;
  if (sends >= 2 && sends <= 5) { picked = [rt, arr]; break; }
}
if (!picked) picked = [...byTurn.entries()].find(([, a]) => a.some((x) => x.message.includes('Sending Generate')));

const [rt, arr] = picked;
arr.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
console.log('\n=== ordered trace for rootTurnId', rt, '===');
let prev = null;
for (const j of arr) {
  if (NOISE.test(j.message)) continue;
  const t = Date.parse(j.timestamp);
  const d = prev == null ? 0 : t - prev;
  prev = t;
  console.log(`+${String(d).padStart(6)}ms  ${j.timestamp.slice(11, 23)}  ${j.message.slice(0, 150).replace(/\s+/g, ' ')}`);
}

// how many distinct message shapes exist overall, so nothing is missed
console.log('\n=== all distinct normalized messages seen on turn-scoped lines ===');
const shapes = new Map();
for (const [, a] of byTurn) {
  for (const j of a) {
    const k = j.message
      .replace(/\{[\s\S]*$/, '')
      .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')
      .replace(/\d+/g, 'N')
      .slice(0, 110)
      .trim();
    shapes.set(k, (shapes.get(k) || 0) + 1);
  }
}
[...shapes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 45).forEach(([k, v]) => console.log(String(v).padStart(6), k));
