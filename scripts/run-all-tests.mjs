#!/usr/bin/env node
/**
 * Run every package's test suite and report one summary.
 *
 * Packages are independent and some have no tests yet, so a missing `test`
 * script is reported as skipped rather than treated as a failure. Anything that
 * does run must pass.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES_DIR = path.join(ROOT, 'packages');

const packages = fs
  .readdirSync(PACKAGES_DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

const results = [];

for (const name of packages) {
  const dir = path.join(PACKAGES_DIR, name);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    results.push({ name, status: 'skipped', detail: 'no package.json' });
    continue;
  }
  const script = manifest.scripts?.test;
  if (!script) {
    results.push({ name, status: 'skipped', detail: 'no test script' });
    continue;
  }

  process.stdout.write(`\n=== ${name}\n`);
  // Run the declared script through a shell rather than spawning npm: Node 18+
  // on Windows refuses to spawn `npm.cmd` directly, and going through the shell
  // also avoids depending on npm being on PATH at all.
  const run = spawnSync(script, {
    cwd: dir,
    shell: true,
    stdio: 'inherit',
    env: process.env,
  });
  results.push({
    name,
    status: run.status === 0 ? 'passed' : 'FAILED',
    detail: run.status === 0 ? '' : `exit ${run.status}`,
  });
}

process.stdout.write('\n--- summary\n');
for (const r of results) {
  process.stdout.write(`  ${r.status.padEnd(8)} ${r.name}${r.detail ? `  (${r.detail})` : ''}\n`);
}

const failed = results.filter((r) => r.status === 'FAILED');
process.stdout.write(
  `\n${results.filter((r) => r.status === 'passed').length} passed, ${failed.length} failed, ` +
    `${results.filter((r) => r.status === 'skipped').length} skipped\n`,
);
process.exit(failed.length > 0 ? 1 : 0);
