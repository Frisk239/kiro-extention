#!/usr/bin/env node
/**
 * goal-mode MCP server -- persistent, evidence-checked objectives for Kiro.
 *
 * Speaks MCP over stdio directly (newline-delimited JSON-RPC 2.0), with no npm
 * dependencies, so the whole pack installs by copying files. Requires Node 18+.
 *
 * stdout carries protocol traffic ONLY. Everything human-readable goes to
 * stderr, which Kiro surfaces in the MCP logs.
 *
 * Usage:
 *   node goal-server.mjs              # normal MCP stdio mode
 *   node goal-server.mjs --selftest   # offline smoke test, no stdio protocol
 *   node goal-server.mjs --where      # print the resolved state file path
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  GoalStore,
  resolveStatePath,
  resolveWorkspace,
  legacyStatePath,
  looksLikeKiroInstallDir,
  workspaceStateDir,
  WORKSPACE_SLOT,
} from './lib/store.mjs';
import { TOOLS, TOOLS_BY_NAME } from './lib/tools.mjs';

const SERVER_NAME = 'goal-mode';
const SERVER_VERSION = '0.1.0';
const DEFAULT_PROTOCOL = '2024-11-05';
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

const INSTRUCTIONS = [
  'This server holds one persistent goal per workspace: an objective plus a completion contract, a budget and an evidence ledger.',
  'Only create a goal when the user explicitly asks for one. Never infer a goal from an ordinary task.',
  'The loop is: act -> verify -> goal_record_evidence -> goal_next. Keep going in the same turn while goal_next returns verdict "continue".',
  'goal_complete is rejected unless every acceptance criterion has confirmed evidence. Evidence decides completion, not confidence.',
  'goal_pause / goal_resume / goal_clear are user-controlled: call them only on an explicit user request.',
  'Pass workspaceRoot (your absolute workspace path) on every call: Kiro starts MCP servers without a working directory, so the server cannot infer which project you are in and will refuse to guess.',
].join(' ');

function log(...args) {
  process.stderr.write(`[goal-mode] ${args.join(' ')}\n`);
}

// ---------------------------------------------------------------------------
// JSON-RPC plumbing
// ---------------------------------------------------------------------------

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function respondError(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } });
}

function textResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

// ---------------------------------------------------------------------------
// Request handling
// ---------------------------------------------------------------------------

function createHandlers(ctx) {
  return {
    initialize(params) {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : DEFAULT_PROTOCOL;
      return {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: INSTRUCTIONS,
      };
    },

    'tools/list'() {
      return {
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      };
    },

    'tools/call'(params) {
      const name = params?.name;
      const tool = TOOLS_BY_NAME.get(name);
      if (!tool) {
        return textResult({ ok: false, error: 'unknown_tool', message: `No such tool: ${name}`, available: TOOLS.map((t) => t.name) }, true);
      }
      const args = params.arguments ?? {};
      try {
        const result = tool.handler(args, ctx);
        return textResult(result, result?.ok === false);
      } catch (err) {
        log(`tool ${name} threw:`, err?.stack ?? String(err));
        return textResult(
          {
            ok: false,
            error: 'tool_failed',
            message: `${name} failed: ${err?.message ?? String(err)}`,
            hint: 'Tell the user the goal store may be unwritable, and check the MCP logs.',
          },
          true,
        );
      }
    },

    ping() {
      return {};
    },

    'resources/list'() {
      return { resources: [] };
    },

    'prompts/list'() {
      return { prompts: [] };
    },
  };
}

function handleMessage(raw, handlers) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    respondError(null, -32700, 'Parse error: message was not valid JSON.');
    return;
  }
  if (Array.isArray(message)) {
    // Batches are legal JSON-RPC; handle each element independently.
    for (const item of message) handleSingle(item, handlers);
    return;
  }
  handleSingle(message, handlers);
}

function handleSingle(message, handlers) {
  if (!message || typeof message !== 'object') return;
  const isRequest = message.id !== undefined && message.id !== null;
  const handler = handlers[message.method];

  if (!handler) {
    // Notifications (no id) are never answered -- including notifications/initialized.
    if (isRequest) respondError(message.id, -32601, `Method not found: ${message.method}`);
    return;
  }

  try {
    const result = handler(message.params ?? {});
    if (isRequest) respond(message.id, result);
  } catch (err) {
    log(`method ${message.method} threw:`, err?.stack ?? String(err));
    if (isRequest) respondError(message.id, -32603, `Internal error: ${err?.message ?? String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/**
 * One store per workspace, cached. The workspace is resolved per call because
 * a single server process can legitimately be asked about different projects
 * when Kiro gives it no working directory to go on.
 */
function createStoreFactory() {
  const cache = new Map();
  return {
    resolveWorkspace,

    storeFor(workspaceRoot, slot = WORKSPACE_SLOT) {
      const key = `${workspaceRoot}\u0000${slot}`;
      let store = cache.get(key);
      if (!store) {
        store = new GoalStore({ workspaceRoot, slot });
        cache.set(key, store);
      }
      return store;
    },

    /** Slots that already exist for a workspace. Used to warn about collisions. */
    listSlots(workspaceRoot) {
      try {
        return fs
          .readdirSync(workspaceStateDir(workspaceRoot))
          .filter((f) => f.endsWith('.json'))
          .map((f) => f.slice(0, -'.json'.length));
      } catch {
        return [];
      }
    },
  };
}

function main() {
  const argv = process.argv.slice(2);
  const ctx = createStoreFactory();
  const handlers = createHandlers(ctx);

  if (argv.includes('--where')) {
    const resolved = resolveWorkspace();
    process.stdout.write(
      [
        `cwd:        ${process.cwd()}`,
        `cwd is a Kiro install dir: ${looksLikeKiroInstallDir(process.cwd()) ? 'yes -- cwd cannot be trusted as a workspace' : 'no'}`,
        `workspace:  ${resolved.root ?? '(unresolved)'} (from ${resolved.source})`,
        `state:      ${resolved.root ? resolveStatePath(resolved.root) : '(none until a workspace is known)'}`,
        `legacy:     ${legacyStatePath()}`,
        '',
      ].join('\n'),
    );
    return;
  }

  if (argv.includes('--adopt')) {
    adoptLegacyState(argv[argv.indexOf('--adopt') + 1]);
    return;
  }

  if (argv.includes('--selftest')) {
    runSelfTest(ctx);
    return;
  }

  const resolved = resolveWorkspace();
  log(`v${SERVER_VERSION} cwd=${process.cwd()}`);
  log(
    resolved.root
      ? `workspace=${resolved.root} (from ${resolved.source})`
      : 'workspace unresolved -- callers must pass workspaceRoot (Kiro starts MCP servers without a cwd)',
  );

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) handleMessage(line, handlers);
    }
  });
  process.stdin.on('end', () => process.exit(0));
  process.stdin.resume();
}

/**
 * Move a goal that a pre-fix install stranded in the shared, install-dir-keyed
 * state file into the file for the workspace it actually belongs to.
 *
 * Explicit and one-shot on purpose: the legacy file cannot be attributed
 * automatically, because goals written before the fix carry no workspaceRoot.
 */
function adoptLegacyState(target) {
  if (!target) {
    process.stderr.write('Usage: node goal-server.mjs --adopt "<absolute workspace path>"\n');
    process.exitCode = 1;
    return;
  }
  const workspaceRoot = path.resolve(target);
  const from = legacyStatePath();
  const to = resolveStatePath(workspaceRoot);

  if (!fs.existsSync(from)) {
    process.stdout.write(`Nothing to adopt: ${from} does not exist.\n`);
    return;
  }
  if (from === to) {
    process.stdout.write(`Already correct: ${workspaceRoot} maps to the legacy file itself.\n`);
    return;
  }

  const state = JSON.parse(fs.readFileSync(from, 'utf8'));
  state.workspaceRoot = workspaceRoot;
  if (state.active) state.active.workspaceRoot = workspaceRoot;

  if (fs.existsSync(to)) {
    const backup = `${to}.bak-${Date.now()}`;
    fs.copyFileSync(to, backup);
    process.stdout.write(`Backed up existing target to ${backup}\n`);
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(from, `${from}.adopted-${Date.now()}`);

  process.stdout.write(
    [
      `Adopted the legacy goal into ${workspaceRoot}`,
      `  objective:  ${state.active?.objective?.slice(0, 90) ?? '(no active goal)'}`,
      `  iterations: ${state.active?.iterations ?? 0} of ${state.active?.maxIterations ?? '?'}`,
      `  evidence:   ${state.active?.evidence?.length ?? 0} entries`,
      `  written to: ${to}`,
      `  legacy file renamed aside, not deleted`,
      '',
    ].join('\n'),
  );
}

/** Offline smoke test: exercises the protocol handlers without a client. */
function runSelfTest(ctx) {
  const handlers = createHandlers(ctx);
  const out = [];
  const init = handlers.initialize({ protocolVersion: '2025-06-18' });
  out.push(`initialize -> protocol ${init.protocolVersion}, server ${init.serverInfo.name}@${init.serverInfo.version}`);
  const list = handlers['tools/list']();
  out.push(`tools/list -> ${list.tools.length} tools: ${list.tools.map((t) => t.name).join(', ')}`);

  const resolved = resolveWorkspace();
  const bare = JSON.parse(handlers['tools/call']({ name: 'goal_get', arguments: {} }).content[0].text);
  out.push(
    resolved.root
      ? `goal_get (no workspaceRoot) -> ok=${bare.ok}, workspace=${bare.workspace?.root}`
      : `goal_get (no workspaceRoot) -> refused as designed: ${bare.error}`,
  );

  const probe = path.resolve(process.cwd());
  const declared = JSON.parse(
    handlers['tools/call']({ name: 'goal_get', arguments: { workspaceRoot: probe } }).content[0].text,
  );
  out.push(`goal_get (workspaceRoot=${probe}) -> ok=${declared.ok}, activeGoal=${declared.goal ? 'yes' : 'none'}`);
  if (declared.workspaceMismatch) out.push(`  warning: ${declared.workspaceMismatch}`);

  process.stdout.write(`${out.join('\n')}\n`);
}

main();
