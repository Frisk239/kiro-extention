#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect } from './lib/collect.mjs';
import { aggregate } from './lib/aggregate.mjs';
import { METRIC_META } from './lib/metrics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, 'public');

const argv = process.argv.slice(2);
const flag = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i === -1 ? d : argv[i + 1];
};

const PORT = Number(flag('port', process.env.PORT || 7391));
// Loopback only. This server exposes local usage analytics with no auth, which is
// safe only because nothing outside this machine can reach it. Do not change
// this to 0.0.0.0 without adding authentication.
const HOST = '127.0.0.1';
const KIRO_HOME = flag('kiro-home');
const DEFAULT_ALLOWANCE = flag('allowance') ? Number(flag('allowance')) : null;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// Cache the dataset briefly so hammering refresh does not re-read every log file.
let cache = { at: 0, stats: null, allowance: undefined };
const TTL_MS = 4000;

function buildStats(allowance) {
  const now = Date.now();
  if (cache.stats && now - cache.at < TTL_MS && cache.allowance === allowance) return cache.stats;
  const ds = collect({ kiroHome: KIRO_HOME });
  const stats = aggregate(ds, { creditAllowance: allowance });
  cache = { at: now, stats, allowance };
  return stats;
}

function sendJson(res, code, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
  });
  res.end(buf);
}

function sendFile(res, file) {
  let data;
  try {
    data = fs.readFileSync(file);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'content-length': data.length,
    'cache-control': 'no-store',
  });
  res.end(data);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;

  try {
    if (p === '/api/stats') {
      const a = url.searchParams.get('allowance');
      const allowance = a != null && a !== '' && Number.isFinite(Number(a)) ? Number(a) : DEFAULT_ALLOWANCE;
      return sendJson(res, 200, buildStats(allowance));
    }
    if (p === '/api/metrics') {
      return sendJson(res, 200, METRIC_META);
    }
    if (p === '/api/turns') {
      const ds = collect({ kiroHome: KIRO_HOME });
      return sendJson(res, 200, { meta: ds.meta, turns: ds.turns });
    }
    if (p === '/api/health') {
      return sendJson(res, 200, { ok: true, port: PORT, host: HOST });
    }

    // static files, path-traversal safe
    const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    const file = path.join(PUBLIC, rel);
    if (!file.startsWith(PUBLIC)) {
      res.writeHead(403);
      return res.end('forbidden');
    }
    return sendFile(res, file);
  } catch (e) {
    return sendJson(res, 500, { error: String(e && e.stack ? e.stack : e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`kiro-usage-dashboard  ->  http://${HOST}:${PORT}`);
  console.log(`reads ${KIRO_HOME ?? '~/.kiro'} read-only; loopback only, no auth (do not expose)`);
});
