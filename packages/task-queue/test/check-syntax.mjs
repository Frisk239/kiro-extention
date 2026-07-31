#!/usr/bin/env node
/**
 * `node --check` every JavaScript file in the pack.
 *
 * There is no build step and no type checker here, so this is the only thing
 * standing between a typo and a broken hook that fails silently inside the IDE.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', 'dist', '.git']);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(js|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const files = walk(ROOT).sort();
let failed = 0;

for (const file of files) {
  const rel = path.relative(ROOT, file);
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status === 0) {
    console.log(`  ok    ${rel}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${rel}`);
    console.log(`        ${(res.stderr || '').trim().split('\n').slice(0, 4).join('\n        ')}`);
  }
}

console.log(`\n${files.length - failed}/${files.length} files parse cleanly`);
process.exit(failed === 0 ? 0 : 1);
