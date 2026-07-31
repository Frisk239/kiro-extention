#!/usr/bin/env node
/**
 * Remove the goal-mode pack.
 *
 *   node uninstall.mjs               # remove skill, agent, server, mcp.json entry
 *   node uninstall.mjs --dry-run
 *   node uninstall.mjs --keep-state  # leave recorded goals in ~/.kiro/goals alone
 *
 * mcp.json is backed up before the "goalmode" entry is removed. Nothing else in
 * it is touched.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HOME_KIRO = path.join(os.homedir(), '.kiro');
const SERVER_KEY = 'goalmode';
const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const KEEP_STATE = argv.includes('--keep-state');

const changes = [];

function removePath(target, label) {
  if (!fs.existsSync(target)) return;
  changes.push(`remove   ${target}  (${label})`);
  if (DRY) return;
  fs.rmSync(target, { recursive: true, force: true });
}

removePath(path.join(HOME_KIRO, 'skills', 'goal'), '/goal skill');
removePath(path.join(HOME_KIRO, 'agents', 'goal-runner.md'), 'goal-runner agent');
removePath(path.join(HOME_KIRO, 'goal-mode'), 'MCP server');
if (!KEEP_STATE) removePath(path.join(HOME_KIRO, 'goals'), 'recorded goal state and history');

const configPath = path.join(HOME_KIRO, 'settings', 'mcp.json');
if (fs.existsSync(configPath)) {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    console.error(`${configPath} is not valid JSON (${err.message}). Remove the "${SERVER_KEY}" entry by hand.`);
    process.exit(1);
  }
  if (config?.mcpServers?.[SERVER_KEY]) {
    const backup = `${configPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    changes.push(`backup   ${backup}`);
    changes.push(`edit     ${configPath}  (drops mcpServers.${SERVER_KEY})`);
    if (!DRY) {
      fs.copyFileSync(configPath, backup);
      delete config.mcpServers[SERVER_KEY];
      fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    }
  }
}

console.log(`\n${DRY ? 'Planned removals (nothing written):' : 'Removed:'}\n`);
if (changes.length === 0) console.log('  nothing to do -- goal-mode is not installed');
for (const line of changes) console.log(`  ${line}`);
console.log(`
Any .kiro/hooks/goal-continue.json files inside individual workspaces are left in
place; delete them per project if you installed the hook. Restart Kiro to drop
the MCP connection.
`);
