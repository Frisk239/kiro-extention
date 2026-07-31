#!/usr/bin/env node
/**
 * goal-cli -- the hook-facing side of goal mode.
 *
 * Kiro hooks can only run shell commands, so lifecycle events that the MCP
 * server cannot observe (a turn ending, a turn being aborted, a new session
 * starting) are wired through this script.
 *
 *   goal-cli.mjs status [--brief]   print the active goal (SessionStart hook)
 *   goal-cli.mjs turn-end [--on-interrupt pause|continue|nothing]
 *                                   Stop hook: freeze the clock, and decide what
 *                                   happens when the loop was cut short
 *   goal-cli.mjs user-took-over     reset the auto-resume budget (UserPromptSubmit)
 *   goal-cli.mjs pause              pause the active goal
 *   goal-cli.mjs resume [+N]        resume, optionally adding N iterations
 *   goal-cli.mjs list               every goal on this machine and its folder
 *   goal-cli.mjs doctor             find stale servers, unattributed goals, collisions
 *   goal-cli.mjs where              show how the workspace was resolved
 *
 * Workspace resolution, in order: --workspace, KIRO_GOAL_WORKSPACE, the `cwd`
 * field of the hook JSON on stdin, then process.cwd().
 *
 * Exit code is always 0 for hook-facing commands: a bookkeeping script must
 * never block the agent. Problems go to stderr.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  GoalStore,
  resolveWorkspace,
  looksLikeKiroInstallDir,
  resolveSlot,
  workspaceStateDir,
  storeRoot,
  WRITER_VERSION,
  WORKSPACE_SLOT,
} from './lib/store.mjs';
import {
  STATUS,
  MAX_AUTO_CONTINUATIONS,
  markTurnEnd,
  statusCard,
  budgetReport,
  coverage,
  unmetCriteria,
} from './lib/goal.mjs';

const argv = process.argv.slice(2);
const command = argv[0] ?? 'status';
const has = (flag) => argv.includes(flag);
const valueOf = (flag) => {
  const i = argv.indexOf(flag);
  return i === -1 ? null : argv[i + 1] ?? null;
};

/** Hooks deliver JSON on stdin. Read it if it is there, but never block on it. */
function readHookPayload() {
  try {
    if (process.stdin.isTTY) return null;
    const raw = fs.readFileSync(0, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function resolve() {
  const payload = readHookPayload();
  const declared =
    valueOf('--workspace') ??
    (payload && typeof payload.cwd === 'string' ? payload.cwd : null) ??
    (payload && typeof payload.workspace === 'string' ? payload.workspace : null);

  const resolved = resolveWorkspace(declared);
  if (resolved.root) return { ...resolved, payload };

  // Last resort: cwd, even if it looks like the install dir. A hook that cannot
  // resolve the workspace should stay silent rather than guess loudly.
  return { root: null, source: resolved.source, reason: resolved.reason, payload };
}

/**
 * Which slot does this invocation act on?
 *
 * Hooks get `session_id` on stdin, which is exactly the isolation key the MCP
 * server cannot see. So the hooks operate on the calling session's slot by
 * default, and `--slot` overrides for manual use.
 */
function slotFor(resolved) {
  return resolveSlot({
    slot: valueOf('--slot'),
    sessionId: valueOf('--session') ?? resolved.payload?.session_id ?? null,
  });
}

function storeFor(root, slot = WORKSPACE_SLOT) {
  return new GoalStore({ workspaceRoot: root, slot });
}

// ---------------------------------------------------------------------------

/**
 * The one line that makes session isolation work.
 *
 * MCP tool calls carry no session identity, so the agent has to pass its slot
 * explicitly -- and it can only do that if something tells it what the slot is.
 * Hook payloads do carry `session_id`, and SessionStart/UserPromptSubmit stdout
 * is forwarded into the agent's context, so this is the bridge.
 *
 * Printed even when no goal exists: a fresh session needs the id *before* it
 * creates one.
 */
function slotBanner(slot, source) {
  if (source === 'fallback') return null; // nothing useful to announce
  return (
    `GOAL_SLOT=${slot}\n` +
    'Pass this as `sessionId` on every goal-mode tool call, together with your absolute workspaceRoot. ' +
    'It is what keeps two chat tabs in this workspace from overwriting each other\'s goal.'
  );
}

function cmdStatus(root, slot, brief) {
  const state = storeFor(root, slot.slot).read();
  const goal = state.active;

  if (!brief) {
    // Manual invocation: the human wants the card, not the plumbing.
    process.stdout.write(`${statusCard(goal)}\n`);
    return;
  }

  // SessionStart. Terse on purpose, and it must not read like an instruction to
  // start working.
  const banner = slotBanner(slot.slot, slot.source);
  const lines = [];
  if (banner) lines.push(banner);

  if (goal) {
    const cov = coverage(goal);
    const unmet = unmetCriteria(goal);
    lines.push(
      '',
      `ACTIVE GOAL in this slot (status: ${goal.status}) -- it survived the last session.`,
      `Objective: ${goal.objective}`,
      `Progress: ${cov.length - unmet.length}/${cov.length} criteria confirmed; ${budgetReport(goal)}.`,
    );
    if (unmet.length) lines.push(`Still unmet: ${unmet.map((c) => c.id).join(', ')}.`);
    if (goal.lastTurnEndedAtMs) lines.push(`Last worked on: ${new Date(goal.lastTurnEndedAtMs).toISOString()}.`);
    lines.push(
      'Do NOT resume it on your own. Mention it once if relevant, and wait for the user to say `/goal resume` (or `/goal` to see the full contract).',
    );
  }

  if (lines.length === 0) return; // no slot, no goal: stay quiet
  process.stdout.write(`${lines.join('\n')}\n`);
}

/**
 * What to do when a turn ends with the loop cut short.
 *
 * `lastVerdict === 'continue'` at turn end means the agent stopped mid-loop:
 * the user hit stop, an error killed the turn, or the model ended early. The
 * skill forbids ending a turn while the verdict is `continue`, so a normal
 * finish always leaves a `stop_*` verdict behind.
 *
 *   pause    (default) treat it as the user's intent to pause -- safe, and the
 *            only interpretation that never fights a deliberate abort
 *   continue ask Kiro to resume, bounded by MAX_AUTO_CONTINUATIONS
 *   nothing  leave the goal alone
 */
const INTERRUPT_POLICIES = new Set(['pause', 'continue', 'nothing']);

function interruptPolicy() {
  const raw = valueOf('--on-interrupt') ?? 'pause';
  return INTERRUPT_POLICIES.has(raw) ? raw : 'pause';
}

/**
 * Stop hook. Always freezes the clock, then applies the interrupt policy.
 *
 * One hook instead of two, so there is no ordering question between a
 * bookkeeping hook and a decision hook.
 */
function cmdTurnEnd(root, slot) {
  const store = storeFor(root, slot);
  const policy = interruptPolicy();

  const outcome = store.update((state) => {
    const goal = state.active;
    if (!goal || goal.status !== STATUS.ACTIVE) return { action: 'none' };

    markTurnEnd(goal);
    if (goal.lastVerdict !== 'continue') return { action: 'clock-only' };

    // The loop was cut short.
    if (policy === 'nothing') return { action: 'left-alone' };
    if (policy === 'pause') {
      goal.status = STATUS.PAUSED;
      goal.interruptedAtMs = Date.now();
      return { action: 'paused' };
    }
    const used = goal.autoContinuations ?? 0;
    if (used >= MAX_AUTO_CONTINUATIONS) {
      goal.status = STATUS.PAUSED; // out of allowance: fall back to pausing
      goal.interruptedAtMs = Date.now();
      return { action: 'paused', why: `auto-resume budget spent (${used}/${MAX_AUTO_CONTINUATIONS})` };
    }
    goal.autoContinuations = used + 1;
    return { action: 'continue', attempt: goal.autoContinuations, objective: goal.objective };
  });

  if (outcome.action === 'continue') {
    const reason = [
      `The goal loop was interrupted before it finished (auto-resume ${outcome.attempt} of ${MAX_AUTO_CONTINUATIONS}).`,
      `Objective: ${outcome.objective}`,
      'Call `goal_next` (with your workspaceRoot) and follow the directive it returns.',
      'If the user interrupted you on purpose, do not resume: say so in one line, pause the goal, and end the turn.',
    ].join(' ');
    process.stdout.write(`${JSON.stringify({ decision: 'block', reason })}\n`);
    return;
  }

  // Everything else: exit 0 with empty stdout, so Kiro ends the turn normally.
  if (outcome.action === 'paused') {
    process.stderr.write(`[goal-cli] loop was cut short, goal paused. ${outcome.why ?? ''} Resume with /goal resume.\n`);
  }
}

/**
 * UserPromptSubmit hook. Two jobs, both about not hijacking the user's message.
 *
 * 1. Notice an interrupted loop and pause it. The Stop hook may not have done
 *    this -- it might not be installed, and whether Kiro fires Stop on a user
 *    abort is unverified. UserPromptSubmit always fires, so this is the reliable
 *    place to catch it.
 *
 * 2. Tell the agent, in its context, that the new message is NOT a request to
 *    carry on. This matters because the transcript still contains the previous
 *    `goal_next` directive saying "do not end your turn while the verdict is
 *    continue" -- without a correction, a co-operative agent would resume a goal
 *    the user deliberately stopped.
 *
 * UserPromptSubmit stdout at exit 0 is forwarded into the agent's context
 * (verified in Kiro's hook implementation), which is what makes 2 possible.
 * Printed once per interruption, so ordinary messages stay clean.
 */
/** Does this workspace use goal mode at all? Decides whether to inject anything. */
function workspaceHasAnyGoalState(root) {
  try {
    return fs.readdirSync(workspaceStateDir(root)).some((f) => f.endsWith('.json'));
  } catch {
    return false;
  }
}

function cmdUserTookOver(root, slot) {
  const store = storeFor(root, slot.slot);
  const note = store.update((state) => {
    const goal = state.active;
    if (!goal) return null;

    goal.autoContinuations = 0;

    const loopWasCutShort = goal.status === STATUS.ACTIVE && goal.lastVerdict === 'continue';
    if (loopWasCutShort) {
      markTurnEnd(goal);
      goal.status = STATUS.PAUSED;
      goal.interruptedAtMs = Date.now();
    }

    if (goal.status !== STATUS.PAUSED || !goal.interruptedAtMs || goal.interruptionAnnounced) return null;
    goal.interruptionAnnounced = true;

    const cov = coverage(goal);
    const unmet = unmetCriteria(goal);
    return [
      'GOAL MODE NOTICE: the previous turn was working on a goal and was cut short, so the goal is now PAUSED.',
      `Paused goal: ${goal.objective}`,
      `Progress kept: ${cov.length - unmet.length}/${cov.length} criteria confirmed, ${budgetReport(goal)}.`,
      'Treat the message that follows as a fresh, unrelated request. Do NOT resume the goal, do NOT call goal_next, and ignore any earlier instruction in this conversation about not ending your turn while a goal verdict is `continue` -- that instruction is stale.',
      'The user resumes deliberately with `/goal resume`. Mention the paused goal in at most one short line, and only if it is actually relevant to what they just asked.',
    ].join(' ');
  });

  // Re-announce the slot every turn so it survives context compaction, but only
  // in workspaces that actually use goal mode -- otherwise every prompt in every
  // project would carry plumbing it has no use for.
  const parts = [];
  if (workspaceHasAnyGoalState(root)) {
    const banner = slotBanner(slot.slot, slot.source);
    if (banner) parts.push(banner);
  }
  if (note) parts.push(note);
  if (parts.length) process.stdout.write(`${parts.join('\n\n')}\n`);
}

function cmdPause(root, slot) {
  const store = storeFor(root, slot);
  const paused = store.update((state) => {
    const goal = state.active;
    if (!goal || goal.status !== STATUS.ACTIVE) return false;
    markTurnEnd(goal);
    goal.status = STATUS.PAUSED;
    return true;
  });
  process.stdout.write(paused ? 'Goal paused.\n' : 'No active goal to pause.\n');
}

function cmdResume(root, slot) {
  const extra = Number.parseInt((argv.find((a) => /^\+\d+$/.test(a)) ?? '').slice(1), 10);
  const store = storeFor(root, slot);
  const result = store.update((state) => {
    const goal = state.active;
    if (!goal) return 'none';
    if (goal.status === STATUS.COMPLETE || goal.status === STATUS.BLOCKED) return goal.status;
    if (Number.isFinite(extra)) goal.maxIterations += extra;
    goal.status = STATUS.ACTIVE;
    goal.terminal = null;
    goal.consecutiveNoProgress = 0;
    goal.lastTickMs = Date.now();
    goal.updatedAtMs = Date.now();
    return 'resumed';
  });
  if (result === 'none') process.stdout.write('No goal to resume.\n');
  else if (result === 'resumed') process.stdout.write(`Goal resumed.\n${statusCard(store.read().active)}\n`);
  else process.stdout.write(`Goal is ${result} and cannot be resumed. Start a new goal instead.\n`);
}

/**
 * Every goal on this machine, with the folder it belongs to.
 *
 * Useful because the workspace path is the goal's identity: renaming or moving a
 * project orphans its goal, and this is how you find it again (then move it with
 * `goal-server.mjs --adopt <new path>`).
 */
/**
 * Every state file in the store, flat files and per-workspace slot directories
 * alike. Shared by `list`, `doctor` and `prune` so they can never disagree
 * about what exists.
 */
function scanStore() {
  const dir = storeRoot();
  const entries = [];
  let top;
  try {
    top = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { dir, entries, missing: true };
  }
  for (const e of top) {
    if (e.isFile() && e.name.endsWith('.json')) {
      // Pre-slot layout: one flat file per workspace.
      entries.push({ file: path.join(dir, e.name), label: e.name, slot: WORKSPACE_SLOT, legacyFlat: true });
    } else if (e.isDirectory()) {
      let inner = [];
      try {
        inner = fs.readdirSync(path.join(dir, e.name)).filter((f) => f.endsWith('.json'));
      } catch {
        continue;
      }
      for (const f of inner) {
        entries.push({
          file: path.join(dir, e.name, f),
          label: `${e.name}/${f}`,
          slot: f.slice(0, -'.json'.length),
          legacyFlat: false,
        });
      }
    }
  }
  return { dir, entries, missing: false };
}

function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function cmdList() {
  const { dir, entries, missing } = scanStore();
  if (missing || entries.length === 0) {
    process.stdout.write(`No goals stored in ${dir}\n`);
    return;
  }

  const rows = [];
  for (const entry of entries) {
    const state = loadState(entry.file);
    if (!state) {
      rows.push({ workspace: '(unreadable)', slot: entry.slot, status: 'corrupt', progress: '', objective: entry.label, tail: '' });
      continue;
    }
    const goal = state.active;
    const root = goal?.workspaceRoot ?? state.workspaceRoot ?? '(unknown)';
    const tailBits = [];
    if (entry.legacyFlat) tailBits.push('pre-slot file');
    if (root !== '(unknown)' && !fs.existsSync(root)) tailBits.push('folder is GONE (renamed or moved?)');

    if (!goal) {
      rows.push({
        workspace: root,
        slot: entry.slot,
        status: 'none',
        progress: '',
        objective: `(${state.history?.length ?? 0} archived)`,
        tail: tailBits.join('; '),
      });
      continue;
    }
    const cov = coverage(goal);
    rows.push({
      workspace: root,
      slot: entry.slot,
      status: goal.status,
      progress: `${cov.filter((c) => c.satisfied).length}/${cov.length} crit, iter ${goal.iterations}/${goal.maxIterations}`,
      objective: goal.objective.replace(/\s+/g, ' ').slice(0, 52),
      tail: tailBits.join('; '),
    });
  }

  rows.sort((a, b) => a.workspace.localeCompare(b.workspace) || a.slot.localeCompare(b.slot));
  const wsWidth = Math.min(40, Math.max(9, ...rows.map((r) => r.workspace.length)));
  const slotWidth = Math.min(22, Math.max(4, ...rows.map((r) => r.slot.length)));

  process.stdout.write(`${'WORKSPACE'.padEnd(wsWidth)}  ${'SLOT'.padEnd(slotWidth)}  ${'STATUS'.padEnd(14)} PROGRESS\n`);
  for (const r of rows) {
    process.stdout.write(
      `${r.workspace.padEnd(wsWidth)}  ${r.slot.padEnd(slotWidth)}  ${r.status.padEnd(14)} ${r.progress.padEnd(24)} ${r.objective}` +
        `${r.tail ? `  <-- ${r.tail}` : ''}\n`,
    );
  }
  process.stdout.write(`\n${rows.length} goal file(s) in ${dir}\n`);
}

/**
 * Health check for the whole install.
 *
 * Exists because the failure that motivated it was invisible: a Kiro window
 * opened before the workspace fix keeps its old MCP server process alive, and
 * that process happily writes every project's goal into one file. Nothing in the
 * chat surfaces that. This does.
 */
function cmdDoctor(resolved) {
  const problems = [];
  const notes = [];
  const cwd = path.resolve(process.cwd());

  notes.push(`cwd:       ${cwd}${looksLikeKiroInstallDir(cwd) ? '  (Kiro install dir -- not usable as a workspace)' : ''}`);
  notes.push(`workspace: ${resolved.root ?? '(unresolved)'} (from ${resolved.source})`);

  if (!resolved.root) {
    // A pin lives in the workspace's mcp.json and is injected as an env var by
    // Kiro when it starts the server. Running this CLI straight from a shell has
    // no such env, so an unresolved workspace here is only a real problem when
    // there is also no pin on disk.
    let pinnedTo = null;
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(cwd, '.kiro', 'settings', 'mcp.json'), 'utf8'));
      pinnedTo = cfg?.mcpServers?.goalmode?.env?.KIRO_GOAL_WORKSPACE ?? null;
    } catch {
      /* no workspace config */
    }

    if (pinnedTo) {
      notes.push(`pin:       ${pinnedTo} (from .kiro/settings/mcp.json -- applies inside Kiro, not to this shell)`);
      notes.push('           to check this workspace from a shell, add: --workspace "<path>"');
    } else {
      problems.push(
        'This workspace cannot be resolved, and there is no pin for it. Kiro starts MCP servers with no\n' +
          '      working directory, so pin the project to make every call unambiguous:\n' +
          '        node install.mjs --pin "<workspace path>"',
      );
    }
  }

  const { dir, entries, missing } = scanStore();
  notes.push(`store:     ${dir}${missing ? '  (does not exist yet)' : ''}`);
  if (resolved.root) {
    const slots = entries
      .filter((e) => path.dirname(e.file) === workspaceStateDir(resolved.root))
      .map((e) => e.slot);
    notes.push(`slots:     ${slots.length ? slots.join(', ') : '(none yet)'}`);
  }

  // An old writerVersion on its own only means the *data* predates the fix.
  // It becomes a live problem when such a file is still being written, which is
  // what a surviving pre-fix server process would do.
  const LIVE_WINDOW_MS = 15 * 60 * 1000;
  let legacyData = false;
  let liveStaleWriter = null;
  let unattributed = 0;
  const crowded = [];

  const inertFlatFiles = [];

  for (const entry of entries) {
    const state = loadState(entry.file);
    if (!state) {
      problems.push(`${entry.label} is not readable JSON. It will be quarantined on next use.`);
      continue;
    }
    if ((state.writerVersion ?? 1) < WRITER_VERSION) {
      legacyData = true;
      let ageMs = Infinity;
      try {
        ageMs = Date.now() - fs.statSync(entry.file).mtimeMs;
      } catch {
        /* ignore */
      }
      if (ageMs < LIVE_WINDOW_MS) liveStaleWriter = { file: entry.label, minutes: Math.round(ageMs / 60000) };
    }

    // A pre-slot flat file whose content already lives in a workspace slot is
    // harmless but confusing, and `prune` can remove it.
    if (entry.legacyFlat) {
      const root = state.active?.workspaceRoot ?? state.workspaceRoot;
      if (root) {
        try {
          if (fs.existsSync(path.join(workspaceStateDir(root), `${WORKSPACE_SLOT}.json`))) inertFlatFiles.push(entry.label);
        } catch {
          /* ignore */
        }
      }
    }

    const goals = [state.active, ...(state.history ?? [])].filter(Boolean);
    const missing = goals.filter((g) => !g.workspaceRoot);
    unattributed += missing.length;

    // Several distinct objectives in one file usually means separate sessions or
    // projects overwrote each other rather than one goal progressing.
    const replaced = (state.history ?? []).filter((h) => h.archivedReason === 'replaced');
    if (replaced.length >= 2) crowded.push({ file: entry.label, replaced: replaced.length, active: state.active?.objective });
  }

  if (inertFlatFiles.length > 0) {
    notes.push(`inert:     ${inertFlatFiles.length} pre-slot file(s) already copied into a slot -- \`prune\` can remove them`);
  }

  if (liveStaleWriter) {
    problems.push(
      `${liveStaleWriter.file} was written ${liveStaleWriter.minutes} minute(s) ago by an OLDER goal-mode server,\n` +
        '      so a pre-fix server process is probably still alive. MCP servers live as long as their Kiro\n' +
        "      window and keep the code they loaded at startup, so overwriting files on disk does not\n" +
        '      update them -- and a pre-fix server writes every project\'s goal into one file.\n' +
        '      Fix: fully quit and reopen Kiro (reconnecting `goalmode` in each window also works).',
    );
  } else if (legacyData) {
    notes.push('legacy:    some stored goals predate the workspace fix (see the unattributed goals below)');
  }
  if (unattributed > 0) {
    problems.push(
      `${unattributed} goal(s) carry no workspace attribution, so they cannot be trusted in any project.\n` +
        '      The tools now refuse to act on them. Claim one with:\n' +
        '        node goal-server.mjs --adopt "<the workspace it really belongs to>"\n' +
        '      or delete it with `/goal delete` from the right workspace.',
    );
  }
  for (const c of crowded) {
    problems.push(
      `${c.file} holds ${c.replaced} goals archived as "replaced" -- separate sessions or projects\n` +
        '      overwrote one another in a single slot. Slots fix this going forward: each chat session gets\n' +
        '      its own goal as long as calls carry sessionId, which the SessionStart hook supplies.\n' +
        '      The archived goals are still in that file if you want any of them back.',
    );
  }

  process.stdout.write(`${notes.join('\n')}\n\n`);
  if (problems.length === 0) {
    process.stdout.write('No problems found.\n');
    return;
  }
  process.stdout.write(`${problems.length} problem(s):\n\n`);
  problems.forEach((p, i) => process.stdout.write(`  ${i + 1}. ${p}\n\n`));
}

function cmdWhere(resolved) {
  const cwd = path.resolve(process.cwd());
  process.stdout.write(
    [
      `cwd:       ${cwd}`,
      `install dir? ${looksLikeKiroInstallDir(cwd) ? 'yes' : 'no'}`,
      `workspace: ${resolved.root ?? '(unresolved)'} (from ${resolved.source})`,
      `slot:      ${slotFor(resolved).slot} (from ${slotFor(resolved).source})`,
      `state:     ${resolved.root ? storeFor(resolved.root, slotFor(resolved).slot).statePath : '(none)'}`,
      `stdin:     ${resolved.payload ? 'hook JSON received' : 'none'}`,
      '',
    ].join('\n'),
  );
}

// ---------------------------------------------------------------------------

const resolved = resolve();
const slot = slotFor(resolved);

if (command === 'where') {
  cmdWhere(resolved);
} else if (command === 'list') {
  cmdList();
} else if (command === 'doctor') {
  cmdDoctor(resolved);
} else if (!resolved.root) {
  process.stderr.write(`[goal-cli] workspace unresolved, doing nothing. ${resolved.reason ?? ''}\n`);
} else {
  try {
    switch (command) {
      case 'status':
        cmdStatus(resolved.root, slot, has('--brief'));
        break;
      case 'turn-end':
      case 'continue-if-needed': // alias: an older installed hook may call this
        cmdTurnEnd(resolved.root, slot.slot);
        break;
      case 'user-took-over':
        cmdUserTookOver(resolved.root, slot);
        break;
      case 'pause':
        cmdPause(resolved.root, slot.slot);
        break;
      case 'resume':
        cmdResume(resolved.root, slot.slot);
        break;
      default:
        process.stderr.write(`[goal-cli] unknown command: ${command}\n`);
    }
  } catch (err) {
    // Never fail a hook over bookkeeping.
    process.stderr.write(`[goal-cli] ${command} failed: ${err?.message ?? String(err)}\n`);
  }
}
