'use strict';
/**
 * Kiro Task Queue -- the half that can actually talk to the chat.
 *
 * Kiro has no queue: submitting while a turn is running dispatches the chat
 * composer's `interrupt` intent, which cancels the live turn and re-prompts.
 * (See `case "interrupt"` in the chat webview bundle.) We cannot change what
 * Enter does inside that webview, so this extension gives queueing its own
 * front door -- a keybinding, a status bar item and a tree view -- and none of
 * those paths go anywhere near the running turn.
 *
 * The hook CLI decides *what* runs next and parks it in `state.dispatch`.
 * This file notices that and hands the submit to the Prompt Dispatcher
 * Adapter (core/dispatcher.js), which drives Kiro's own composer exactly as
 * if the user had typed it. No other code mentions Kiro's private commands.
 *
 * Plain CommonJS, zero dependencies, no build step.
 */

const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// The shared core sits next to the extension once installed, and one level up
// in the source tree. Try both so the repo runs unbuilt.
function loadCore(name) {
  const candidates = [path.join(__dirname, 'core', name), path.join(__dirname, '..', 'core', name)];
  let lastErr;
  for (const c of candidates) {
    try {
      return require(c);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

const store = loadCore('store.js');
const queue = loadCore('queue.js');
const { createPromptDispatcher } = loadCore('dispatcher.js');
const { createDispatchController } = loadCore('controller.js');

const CONFIG_ROOT = 'kiroTaskQueue';
const INSTANCE_ID = `${process.pid}-${crypto.randomBytes(3).toString('hex')}`;

let statusItem;
let treeProvider;
let watcher;
let pollTimer;
let settleTimer;
let output;
let controller;
let lastSeenSignature = '';

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

function config() {
  return vscode.workspace.getConfiguration(CONFIG_ROOT);
}

function log(message) {
  if (!output) output = vscode.window.createOutputChannel('Kiro Task Queue');
  output.appendLine(`[${new Date().toISOString()}] ${message}`);
}

function workspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return null;
  return folders[0].uri.fsPath;
}

/** Must resolve to the same file the hook CLI resolves. Both call into core. */
function target() {
  const root = workspaceRoot();
  if (!root) return null;
  const stateFile = (config().get('stateFile') || '').trim();
  return store.resolveTarget({ workspaceRoot: root, stateFile: stateFile || undefined });
}

function readState() {
  const t = target();
  if (!t) return { target: null, state: null };
  return { target: t, state: store.readState(t.statePath, t.workspaceRoot) };
}

function mutate(mutator) {
  const t = target();
  if (!t) {
    vscode.window.showWarningMessage('Kiro Task Queue: open a folder first — the queue is per workspace.');
    return null;
  }
  const out = store.update(t, mutator);
  refresh();
  return out;
}

// ---------------------------------------------------------------------------
// Turning a queued task into a chat submission
// ---------------------------------------------------------------------------

/**
 * Build the dispatch controller for the current configuration. Rebuilt when
 * the settings change; the controller owns the claim/dispatch mechanics and
 * talks to Kiro only through the Prompt Dispatcher Adapter.
 */
function configSignature() {
  return [
    'enabled',
    'autoStart',
    'staleDispatchSeconds',
    'awaitingStartSeconds',
    'dispatchMode',
    'multilineMode',
    'stateFile',
  ].map((k) => `${k}=${JSON.stringify(config().get(k))}`).join('|');
}

let lastConfigSignature = '';

function makeController() {
  const dispatcher = createPromptDispatcher({
    executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
  });
  controller = createDispatchController({
    store,
    queue,
    dispatcher,
    owner: INSTANCE_ID,
    config: {
      enabled: config().get('enabled'),
      autoStart: config().get('autoStart'),
      staleDispatchSeconds: config().get('staleDispatchSeconds'),
      awaitingStartSeconds: config().get('awaitingStartSeconds'),
      dispatchMode: config().get('dispatchMode'),
      multilineMode: config().get('multilineMode'),
      stateFile: (config().get('stateFile') || '').trim(),
    },
  });
  lastConfigSignature = configSignature();
  return controller;
}

/** The controller follows the settings even if the change event was missed. */
function currentController() {
  if (!controller || configSignature() !== lastConfigSignature) makeController();
  return controller;
}

/**
 * The whole point of the extension: if a hand-off is parked and the agent is
 * idle, submit it through the controller (which owns every guard and every
 * write). This wrapper only translates the controller's action into UI.
 */
async function tryDispatch({ reason = 'poll' } = {}) {
  const t = target();
  if (!t) return { action: 'no_workspace' };
  const out = await currentController().tryDispatch({ reason, target: t });
  switch (out.action) {
    case 'dispatched': {
      log(`dispatched ${out.taskId} via ${out.via} (${reason})`);
      if (config().get('notifyOnStart')) {
        const text = out.taskId ? (store.readState(t.statePath, t.workspaceRoot).tasks.find((x) => x.id === out.taskId)?.text || '') : '';
        const label = text.split('\n')[0].slice(0, 60);
        vscode.window.setStatusBarMessage(`$(rocket) Queue → ${label}`, 4000);
      }
      break;
    }
    case 'failed': {
      log(`dispatch FAILED: ${out.error}`);
      if (out.code === 'command_not_found') {
        vscode.window.showWarningMessage(
          `Kiro Task Queue: a Kiro command this extension relies on is gone (${out.error}). The task stays in the queue. Check docs/COMPATIBILITY.md — a Kiro update may have changed the private commands.`,
        );
      } else {
        vscode.window.showErrorMessage(
          `Kiro Task Queue: could not submit the queued prompt (${out.error}). It stays in the queue.`,
        );
      }
      break;
    }
    case 'delivery_unknown': {
      log(`dispatch OUTCOME UNKNOWN for ${out.taskId}: ${out.error}`);
      vscode.window.showWarningMessage(
        'Kiro Task Queue: the prompt may or may not have reached Kiro. It will not be sent again automatically — review it in the Task Queue view.',
      );
      break;
    }
    case 'claim_refused': {
      if (out.reason === 'claimed_elsewhere') log(`dispatch held by another window (${out.heldBy})`);
      break;
    }
    default:
      break;
  }
  refresh();
  return out;
}

/** Wait for the UI to settle after a turn ends before submitting. */
function scheduleDispatch(reason) {
  if (settleTimer) clearTimeout(settleTimer);
  const delay = Math.max(0, Number(config().get('settleMs')) || 0);
  settleTimer = setTimeout(() => {
    settleTimer = undefined;
    void tryDispatch({ reason });
  }, delay);
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

function renderStatusBar(state) {
  if (!statusItem) return;
  if (!config().get('statusBar.enabled') || !state) {
    statusItem.hide();
    return;
  }
  const s = queue.stats(state);
  if (!s.pending && !s.active && !s.paused) {
    if (config().get('statusBar.alwaysShow')) {
      statusItem.text = '$(list-ordered) Queue 0';
      statusItem.tooltip = 'Kiro Task Queue — empty. Click to add a task.';
      statusItem.command = `${CONFIG_ROOT}.add`;
      statusItem.backgroundColor = undefined;
      statusItem.show();
    } else {
      statusItem.hide();
    }
    return;
  }

  const icon = s.paused ? '$(debug-pause)' : s.active ? '$(sync~spin)' : '$(list-ordered)';
  const attention = s.counts.delivery_unknown || 0;
  statusItem.text = `${icon} Queue ${s.pending}${s.active ? ' +1 running' : ''}${attention ? ` !${attention}` : ''}`;

  const md = new vscode.MarkdownString();
  md.isTrusted = false;
  md.supportThemeIcons = true;
  md.appendMarkdown(`**Kiro Task Queue** — ${s.paused ? 'paused' : 'active'}, agent ${s.busy ? 'busy' : 'idle'}\n\n`);
  if (s.active) md.appendMarkdown(`$(sync) **now** ${s.active.label} (${s.active.status})\n\n`);
  const pending = queue.pendingTasks(state);
  if (pending.length) {
    md.appendMarkdown(`---\n\n`);
    pending.slice(0, 8).forEach((t, i) => md.appendMarkdown(`${i + 1}. ${t.label}\n\n`));
    if (pending.length > 8) md.appendMarkdown(`_…and ${pending.length - 8} more_\n\n`);
  } else {
    md.appendMarkdown(`_Queue empty._\n\n`);
  }
  if (s.counts.awaiting_start) md.appendMarkdown(`$(clock) ${s.counts.awaiting_start} submitted, waiting to start\n\n`);
  if (attention) md.appendMarkdown(`$(warning) ${attention} need${attention === 1 ? 's' : ''} attention — review in the Task Queue view\n\n`);
  md.appendMarkdown(`---\n\nClick to manage. Queue with the **Queue for After Current Turn** command.\n\n_One queue per workspace — every chat tab in this workspace shares it._`);

  statusItem.tooltip = md;
  statusItem.command = `${CONFIG_ROOT}.show`;
  statusItem.backgroundColor = s.paused ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  statusItem.show();
}

const SECTION_ORDER = [
  ['pending', 'Waiting for current turn', 'list-ordered'],
  ['awaiting_start', 'Waiting to start', 'clock'],
  ['running', 'Running', 'sync~spin'],
  ['delivery_unknown', 'Needs attention', 'warning'],
  ['recent', 'Recent', 'history'],
];

const TASK_ICONS = {
  pending: 'circle-outline',
  awaiting_start: 'clock',
  running: 'sync~spin',
  delivery_unknown: 'warning',
  done: 'check',
  cancelled: 'close',
  failed: 'error',
};

const TASK_CONTEXT = {
  pending: 'queuePending',
  awaiting_start: 'queueAwaiting',
  running: 'queueRunning',
  delivery_unknown: 'queueUnknown',
};

function taskDescription(t, pendingIndex) {
  switch (t.status) {
    case 'pending': return `#${pendingIndex + 1}`;
    case 'awaiting_start': return 'waiting to start';
    case 'running': return 'running';
    case 'delivery_unknown': return 'needs attention';
    default: return t.status;
  }
}

function taskTooltip(t) {
  const lines = [t.text];
  if (t.attempt) {
    const a = t.attempt;
    if (a.intent === 'immediate') lines.push('Sent immediately at your request.');
    if (a.sessionId) lines.push(`session: ${a.sessionId}`);
    if (a.submitResolvedAt) lines.push(`submitted: ${new Date(a.submitResolvedAt).toLocaleTimeString()}`);
    if (a.startObservedAt) lines.push(`start observed: ${new Date(a.startObservedAt).toLocaleTimeString()}`);
    if (a.unknownReason) lines.push(`why it needs attention: ${a.unknownReason}`);
    for (const ev of (a.evidence || []).slice(-3)) {
      lines.push(`· ${new Date(ev.at).toLocaleTimeString()} ${ev.kind}${ev.detail ? ` (${ev.detail})` : ''}`);
    }
    if (a.lastError) lines.push(`last error: ${a.lastError}`);
  }
  for (const h of (t.history || []).slice(-4)) {
    lines.push(`· ${new Date(h.at).toLocaleTimeString()} ${h.kind}${h.detail ? ` (${h.detail})` : ''}`);
  }
  return lines.join('\n');
}

class QueueTreeProvider {
  constructor() {
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._emitter.event;
  }

  fire() {
    this._emitter.fire();
  }

  getTreeItem(element) {
    return element;
  }

  getChildren() {
    const { state } = readState();
    if (!state) {
      const item = new vscode.TreeItem('No folder open', vscode.TreeItemCollapsibleState.None);
      item.contextValue = 'queueEmpty';
      return [item];
    }

    const buckets = { pending: [], awaiting_start: [], running: [], delivery_unknown: [], recent: [] };
    for (const t of state.tasks) {
      if (buckets[t.status]) buckets[t.status].push(t);
      else if (['done', 'cancelled', 'failed'].includes(t.status)) buckets.recent.push(t);
    }
    buckets.recent = buckets.recent.slice(-5);

    const items = [];
    for (const [status, title, icon] of SECTION_ORDER) {
      const list = buckets[status];
      if (!list.length) continue;
      const header = new vscode.TreeItem(`${title}`, vscode.TreeItemCollapsibleState.None);
      header.description = String(list.length);
      header.iconPath = new vscode.ThemeIcon(icon);
      header.contextValue = 'queueSection';
      items.push(header);
      list.forEach((t, i) => items.push(this.taskItem(t, i)));
    }

    if (!items.length) {
      const item = new vscode.TreeItem(
        state.paused ? 'Queue paused and empty' : 'Queue empty',
        vscode.TreeItemCollapsibleState.None,
      );
      item.iconPath = new vscode.ThemeIcon('add');
      item.command = { command: `${CONFIG_ROOT}.add`, title: 'Queue for after the current turn' };
      item.description = 'one queue per workspace';
      item.tooltip = 'One queue shared by every chat tab in this workspace. Tasks are not tied to a single conversation.';
      item.contextValue = 'queueEmpty';
      items.push(item);
    }
    return items;
  }

  taskItem(t, pendingIndex = -1) {
    const item = new vscode.TreeItem(t.label, vscode.TreeItemCollapsibleState.None);
    item.description = taskDescription(t, pendingIndex);
    item.iconPath = new vscode.ThemeIcon(TASK_ICONS[t.status] || 'circle-outline');
    item.tooltip = taskTooltip(t);
    item.id = t.id;
    item.contextValue = TASK_CONTEXT[t.status] || 'queueRecent';
    return item;
  }
}

function refresh() {
  const { state } = readState();
  renderStatusBar(state);
  treeProvider?.fire();
  void vscode.commands.executeCommand(
    'setContext',
    `${CONFIG_ROOT}.paused`,
    Boolean(state && state.paused),
  );
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/**
 * Add a task. Deliberately nothing here can reach the agent: it is a lock,
 * a JSON write, and a status bar repaint. That is what makes queueing safe to
 * do while a turn is running.
 */
function addTask(text, { front = false, source = 'manual', silent = false } = {}) {
  if (!text || !text.trim()) return null;
  const out = mutate((s) => queue.addTask(s, { text, front, source }));
  if (!out || !out.result.ok) return null;
  const pending = queue.pendingTasks(out.state).length;
  if (!silent) {
    const busy = out.state.agent.busy;
    vscode.window.setStatusBarMessage(
      busy
        ? `$(list-ordered) Queued (${pending} waiting) — runs when the current task finishes`
        : `$(list-ordered) Queued (${pending} waiting)`,
      4000,
    );
  }
  // Idle + autoStart means this can start right away.
  scheduleDispatch('add');
  return out.result.task;
}

async function promptForTask({ front = false } = {}) {
  const text = await vscode.window.showInputBox({
    title: front ? 'Run next in the Kiro queue' : 'Queue — after current turn finishes',
    prompt: 'This is queued, not sent. It runs when the current turn ends, without interrupting it. Use \\n for line breaks.',
    placeHolder: 'e.g. now add tests for the queue engine',
    ignoreFocusOut: true,
  });
  if (text === undefined) return;
  // showInputBox is single-line; let people express newlines explicitly.
  addTask(text.replace(/\\n/g, '\n'), { front });
}

/**
 * "Send to Kiro now" -- the explicit, risky override.
 *
 * Creates a persistent task with intent 'immediate' and hands it to the
 * controller through the normal promote/dispatch path (no temporary bypass).
 * If a turn is running, the user is told in plain words that it will be
 * interrupted, and must confirm.
 */
async function sendNow() {
  const text = await vscode.window.showInputBox({
    title: 'Send to Kiro now',
    prompt: 'Submits immediately through the chat input. If Kiro is mid-turn, the running task is interrupted.',
    placeHolder: 'e.g. fix the failing test',
    ignoreFocusOut: true,
  });
  if (text === undefined) return;
  const trimmed = text.replace(/\\n/g, '\n').trim();
  if (!trimmed) return;

  const t = target();
  if (!t) return;
  const state = store.readState(t.statePath, t.workspaceRoot);
  if (state.agent.busy) {
    const answer = await vscode.window.showWarningMessage(
      'Kiro looks busy. Sending now cancels the running turn and starts this prompt instead. The interrupted work is not lost, but it stops.',
      { modal: true },
      'Send anyway',
    );
    if (answer !== 'Send anyway') return;
  }

  // Create the persistent task and attempt first; only then hand it to the
  // controller. Promote while `busy` still reflects the running turn, so the
  // attempt knows an old-turn Stop is expected; then release the flag.
  const out = mutate((s) => {
    const added = queue.addTask(s, { text: trimmed, intent: 'immediate', source: 'sendNow' });
    if (!added.ok) return { ok: false, reason: added.reason };
    const promoted = queue.promoteNext(s, { force: true });
    if (!promoted.ok) return { ok: false, reason: promoted.reason };
    s.agent.busy = false;
    return { ok: true, task: added.task };
  });
  if (!out || !out.result.ok) {
    if (out && out.result.reason === 'task_active') {
      vscode.window.showInformationMessage(
        'Kiro Task Queue: a queued task is already running. Your message stays at the front of the queue and goes next.',
      );
    }
    return;
  }
  await tryDispatch({ reason: 'send-now' });
}

/** Show why a delivery_unknown task needs attention. */
async function explainUnknown(item) {
  const { state } = readState();
  const task = state && item && item.id ? queue.findTask(state, item.id) : null;
  if (!task) return;
  const a = task.attempt;
  const bits = [
    task.text,
    '',
    `status: ${task.status}`,
    a && a.unknownReason ? `why: ${a.unknownReason}` : 'why: unknown',
  ];
  if (a && a.submitResolvedAt) bits.push(`submitted at: ${new Date(a.submitResolvedAt).toLocaleTimeString()}`);
  if (a && a.lastError) bits.push(`last error: ${a.lastError}`);
  if (a && a.evidence.length) {
    bits.push('', 'events:');
    for (const ev of a.evidence) bits.push(`  ${new Date(ev.at).toLocaleTimeString()} ${ev.kind}${ev.detail ? ` — ${ev.detail}` : ''}`);
  }
  bits.push('', 'It is never sent again automatically. Retry it explicitly, or dismiss it.');
  vscode.window.showInformationMessage(bits.join('\n'), { modal: true });
}

/** Explicit user retry: back to pending, a fresh attempt at next promotion. */
function retryUnknown(item) {
  if (!item || !item.id) return;
  const out = mutate((s) => queue.retryDeliveryUnknown(s, { taskId: item.id }));
  if (out && out.result.ok) {
    vscode.window.setStatusBarMessage('$(rocket) Retried — goes next time the queue advances', 4000);
    scheduleDispatch('retry-unknown');
  }
}

/** Explicit dismissal: the unknown delivery is cancelled for good. */
function dismissUnknown(item) {
  if (!item || !item.id) return;
  const out = mutate((s) => queue.dismissDeliveryUnknown(s, { taskId: item.id }));
  if (out && out.result.ok) {
    vscode.window.setStatusBarMessage('$(trash) Dismissed', 3000);
  }
}

async function showManager() {
  const { state } = readState();
  if (!state) {
    vscode.window.showWarningMessage('Kiro Task Queue: open a folder first.');
    return;
  }
  const pending = queue.pendingTasks(state);
  const active = queue.activeTask(state);
  const unknown = state.tasks.filter((t) => t.status === 'delivery_unknown');

  const picks = [];
  picks.push({ label: '$(add) Queue — after current turn', action: 'add' });
  picks.push({ label: '$(rocket) Send to Kiro now', action: 'sendNow', description: 'may interrupt the running turn' });
  if (pending.length) picks.push({ label: '$(play) Run next now', action: 'runNext', description: 'ignores the idle check; may interrupt' });
  picks.push({
    label: state.paused ? '$(play) Resume queue' : '$(debug-pause) Pause queue',
    action: state.paused ? 'resume' : 'pause',
  });
  if (pending.length) picks.push({ label: '$(trash) Clear pending', action: 'clear', description: `${pending.length} task(s)` });
  picks.push({ label: '$(json) Open state file', action: 'openState' });

  if (active) {
    picks.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    picks.push({ label: `$(sync~spin) ${active.label}`, description: active.status, action: 'noop' });
  }
  if (unknown.length) {
    picks.push({ label: 'Needs attention', kind: vscode.QuickPickItemKind.Separator });
    unknown.forEach((t) => {
      picks.push({
        label: `$(warning) ${t.label}`,
        description: t.attempt && t.attempt.unknownReason ? t.attempt.unknownReason.slice(0, 40) : 'outcome unknown',
        detail: '$(sync) retry   $(trash) dismiss  — pick to choose',
        action: 'unknownTask',
        taskId: t.id,
      });
    });
  }
  if (pending.length) {
    picks.push({ label: 'Pending', kind: vscode.QuickPickItemKind.Separator });
    pending.forEach((t, i) => {
      picks.push({
        label: `${i + 1}. ${t.label}`,
        description: t.text.includes('\n') ? 'multi-line' : '',
        detail: '$(chevron-up) up   $(chevron-down) down   $(trash) remove  — pick to choose',
        action: 'task',
        taskId: t.id,
      });
    });
  }

  const chosen = await vscode.window.showQuickPick(picks, {
    title: `Kiro Task Queue (one per workspace, shared by all chat tabs) — ${pending.length} pending, agent ${state.agent.busy ? 'busy' : 'idle'}`,
    placeHolder: 'Pick an action',
  });
  if (!chosen) return;

  switch (chosen.action) {
    case 'add': return promptForTask();
    case 'sendNow': return sendNow();
    case 'runNext': return runNextNow();
    case 'pause': return setPaused(true);
    case 'resume': return setPaused(false);
    case 'clear': return clearQueue();
    case 'openState': return openStateFile();
    case 'unknownTask': return unknownTaskActions(chosen.taskId);
    case 'task': return taskActions(chosen.taskId);
    default: return undefined;
  }
}

async function unknownTaskActions(taskId) {
  const { state } = readState();
  const task = state && queue.findTask(state, taskId);
  if (!task) return;
  const chosen = await vscode.window.showQuickPick(
    [
      { label: '$(info) Why is it unknown?', action: 'explain' },
      { label: '$(sync) Retry sending', action: 'retry' },
      { label: '$(trash) Dismiss', action: 'dismiss' },
    ],
    { title: `${task.label} — outcome unknown`, placeHolder: 'It will never be sent again automatically.' },
  );
  if (!chosen) return;
  switch (chosen.action) {
    case 'explain': return explainUnknown({ id: taskId });
    case 'retry': return retryUnknown({ id: taskId });
    case 'dismiss': return dismissUnknown({ id: taskId });
    default: break;
  }
}

async function taskActions(taskId) {
  const { state } = readState();
  const task = state && queue.findTask(state, taskId);
  if (!task) return;
  const chosen = await vscode.window.showQuickPick(
    [
      { label: '$(chevron-up) Move up', action: 'up' },
      { label: '$(chevron-down) Move down', action: 'down' },
      { label: '$(star-full) Move to front', action: 'front' },
      { label: '$(edit) Edit text', action: 'edit' },
      { label: '$(trash) Remove', action: 'remove' },
    ],
    { title: task.label, placeHolder: 'What should happen to this task?' },
  );
  if (!chosen) return;
  switch (chosen.action) {
    case 'up': mutate((s) => queue.moveTask(s, taskId, -1)); break;
    case 'down': mutate((s) => queue.moveTask(s, taskId, 1)); break;
    case 'front': mutate((s) => queue.moveTask(s, taskId, -state.tasks.length)); break;
    case 'remove': mutate((s) => queue.removeTask(s, taskId)); break;
    case 'edit': {
      const next = await vscode.window.showInputBox({
        title: 'Edit queued task',
        value: task.text.replace(/\n/g, '\\n'),
        ignoreFocusOut: true,
      });
      if (next === undefined) break;
      const text = next.replace(/\\n/g, '\n').trim();
      if (!text) break;
      mutate((s) => {
        const t = queue.findTask(s, taskId);
        if (!t || t.status !== 'pending') return { ok: false, skipWrite: true };
        t.text = text;
        t.label = text.split('\n')[0].slice(0, 80);
        return { ok: true };
      });
      break;
    }
    default: break;
  }
}

function setPaused(paused) {
  mutate((s) => queue.setPaused(s, paused));
  vscode.window.setStatusBarMessage(paused ? '$(debug-pause) Queue paused' : '$(play) Queue resumed', 3000);
  if (!paused) scheduleDispatch('resume');
}

async function clearQueue() {
  const { state } = readState();
  const n = state ? queue.pendingTasks(state).length : 0;
  if (!n) return;
  const answer = await vscode.window.showWarningMessage(
    `Cancel ${n} pending queued task(s)?`,
    { modal: true },
    'Clear',
  );
  if (answer !== 'Clear') return;
  mutate((s) => queue.clearPending(s));
}

async function runNextNow() {
  const t = target();
  if (!t) return;
  const state = store.readState(t.statePath, t.workspaceRoot);
  if (state.agent.busy) {
    const answer = await vscode.window.showWarningMessage(
      'Kiro looks busy. Submitting now would cancel the running turn and start the queued task instead.',
      { modal: true },
      'Submit anyway',
    );
    if (answer !== 'Submit anyway') return;
  }
  store.update(t, (s) => {
    // Promote first, while `busy` still reflects the running turn, so the
    // attempt records submittedWhileBusy and the old turn's Stop is ignored.
    // Then release the flag so the dispatch below is allowed to run.
    const promoted = queue.promoteNext(s, { force: true });
    if (promoted.ok) {
      s.agent.busy = false;
      return { ok: true };
    }
    return { ok: false, reason: promoted.reason };
  });
  await tryDispatch({ reason: 'manual' });
}

async function addFromSelection() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) {
    vscode.window.showInformationMessage('Kiro Task Queue: select some text first.');
    return;
  }
  const selected = editor.document.getText(editor.selection);
  const note = await vscode.window.showInputBox({
    title: 'Queue this selection',
    prompt: 'Optional instruction to put above the selected text',
    value: '',
    ignoreFocusOut: true,
  });
  if (note === undefined) return;
  const rel = vscode.workspace.asRelativePath(editor.document.uri);
  const body = `${note ? `${note}\n\n` : ''}${rel}:\n\n${selected}`;
  addTask(body, { source: 'selection' });
}

async function addFromClipboard() {
  const text = await vscode.env.clipboard.readText();
  if (!text || !text.trim()) {
    vscode.window.showInformationMessage('Kiro Task Queue: clipboard is empty.');
    return;
  }
  addTask(text, { source: 'clipboard' });
}

async function openStateFile() {
  const t = target();
  if (!t) return;
  if (!fs.existsSync(t.statePath)) {
    vscode.window.showInformationMessage(`Kiro Task Queue: no state file yet (${t.statePath}).`);
    return;
  }
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(t.statePath));
  await vscode.window.showTextDocument(doc, { preview: true });
}

// ---------------------------------------------------------------------------
// Watching
// ---------------------------------------------------------------------------

/**
 * React to the CLI writing the state file.
 *
 * The signature is what we act on, not the raw event: the file gets rewritten
 * on every hook and we only repaint when the queue's shape actually changed.
 * The controller, however, gets a pass on every tick: its recovery work
 * (stale hand-offs, awaiting_start timeouts, orphaned submits) must run even
 * when the visible state is static.
 */
function onStateChanged() {
  const { state } = readState();
  if (!state) return;
  const signature = [
    state.dispatch ? state.dispatch.taskId : '-',
    state.agent.busy ? 'busy' : 'idle',
    state.paused ? 'paused' : 'live',
    queue.pendingTasks(state).length,
    queue.activeTask(state)?.id || '-',
  ].join('|');
  if (signature !== lastSeenSignature) {
    lastSeenSignature = signature;
    refresh();
  }
  if (!state.agent.busy && !state.paused) scheduleDispatch('state-change');
}

function rewatch(context) {
  if (watcher) {
    watcher.close();
    watcher = undefined;
  }
  const t = target();
  if (!t) return;
  const dir = path.dirname(t.statePath);
  try {
    fs.mkdirSync(dir, { recursive: true });
    // Watch the directory: the store writes a temp file and renames, which
    // breaks a watch bound directly to the state file.
    watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
      if (!filename || filename === path.basename(t.statePath)) onStateChanged();
    });
    context.subscriptions.push({ dispose: () => watcher?.close() });
  } catch (err) {
    log(`could not watch ${dir}: ${err?.message || err}`);
  }
}

function restartPoll(context) {
  if (pollTimer) clearInterval(pollTimer);
  const seconds = Math.max(1, Number(config().get('pollSeconds')) || 3);
  pollTimer = setInterval(onStateChanged, seconds * 1000);
  context.subscriptions.push({ dispose: () => clearInterval(pollTimer) });
}

// ---------------------------------------------------------------------------

function activate(context) {
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  statusItem.name = 'Kiro Task Queue';
  context.subscriptions.push(statusItem);

  treeProvider = new QueueTreeProvider();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider(`${CONFIG_ROOT}.views.queue`, treeProvider),
  );

  const register = (name, handler) =>
    context.subscriptions.push(vscode.commands.registerCommand(`${CONFIG_ROOT}.${name}`, handler));

  makeController();

  register('add', () => promptForTask());
  register('addNext', () => promptForTask({ front: true }));
  register('sendNow', sendNow);
  register('addFromSelection', addFromSelection);
  register('addFromClipboard', addFromClipboard);
  register('show', showManager);
  register('runNext', runNextNow);
  register('pause', () => setPaused(true));
  register('resume', () => setPaused(false));
  register('toggle', () => {
    const { state } = readState();
    setPaused(!(state && state.paused));
  });
  register('clear', clearQueue);
  register('openStateFile', openStateFile);
  register('explainUnknown', explainUnknown);
  register('retryUnknown', retryUnknown);
  register('dismissUnknown', dismissUnknown);
  register('refresh', () => {
    rewatch(context);
    lastSeenSignature = '';
    onStateChanged();
    refresh();
  });
  // Tree item context menu entries hand us the TreeItem, whose id is the task id.
  register('removeTask', (item) => {
    if (item?.id) mutate((s) => queue.removeTask(s, item.id));
  });
  register('moveUp', (item) => {
    if (item?.id) mutate((s) => queue.moveTask(s, item.id, -1));
  });
  register('moveDown', (item) => {
    if (item?.id) mutate((s) => queue.moveTask(s, item.id, 1));
  });
  register('editTask', (item) => {
    if (item?.id) return taskActions(item.id);
    return undefined;
  });
  // Escape hatch: forget a stuck busy flag without editing JSON by hand.
  register('markIdle', () => {
    mutate((s) => {
      s.agent.busy = false;
      return { ok: true };
    });
    scheduleDispatch('mark-idle');
  });

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(CONFIG_ROOT)) return;
      makeController();
      restartPoll(context);
      rewatch(context);
      refresh();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      rewatch(context);
      lastSeenSignature = '';
      refresh();
    }),
  );

  rewatch(context);
  restartPoll(context);
  refresh();
  log(`activated (instance ${INSTANCE_ID}); state file: ${target()?.statePath ?? 'no workspace'}`);

  // Leftover tasks from a previous window are shown, not fired. Submitting at
  // startup would be a surprise, and the chat view may not exist yet. Any
  // ordinary turn's Stop hook picks the queue back up; `dispatchOnStartup`
  // exists for people who would rather it resume by itself.
  if (config().get('dispatchOnStartup')) {
    scheduleDispatch('activate');
  } else {
    const { state } = readState();
    const waiting = state ? queue.pendingTasks(state).length : 0;
    if (waiting) {
      vscode.window.setStatusBarMessage(
        `$(list-ordered) ${waiting} queued task(s) waiting — run one from the Task Queue view`,
        6000,
      );
    }
  }

  void checkHooksInstalled(context);
}

/**
 * The queue cannot advance without the turn-boundary hooks: nothing else tells
 * us a turn ended. A missing hook file is silent, and the symptom -- tasks that
 * sit there forever -- looks like a bug in the extension. So say it out loud,
 * once per workspace.
 */
async function checkHooksInstalled(context) {
  const root = workspaceRoot();
  if (!root) return;

  const hookFile = path.join(root, '.kiro', 'hooks', 'task-queue.json');
  let wired = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(hookFile, 'utf8'));
    const triggers = new Set((parsed.hooks || []).filter((h) => h.enabled !== false).map((h) => h.trigger));
    wired = triggers.has('Stop') && triggers.has('UserPromptSubmit');
  } catch {
    wired = false;
  }
  if (wired) return;

  const key = `kiroTaskQueue.hookWarningShown:${root}`;
  if (context.globalState?.get(key)) return;
  await context.globalState?.update(key, true);

  const choice = await vscode.window.showWarningMessage(
    'Kiro Task Queue: this project has no turn-boundary hooks, so queued tasks will never start on their own.',
    'How do I fix it?',
    'Not now',
  );
  if (choice !== 'How do I fix it?') return;
  await vscode.window.showInformationMessage(
    'Run this once, from the kiro-task-queue folder:\n\n' +
      `node install.mjs --hook "${root}"\n\n` +
      'Then reload the window. The hooks appear in the Agent Hooks view.',
    { modal: true },
  );
}

function deactivate() {
  watcher?.close();
  if (pollTimer) clearInterval(pollTimer);
  if (settleTimer) clearTimeout(settleTimer);
}

module.exports = {
  activate,
  deactivate,
  // Exposed for the headless harness in test/run-tests.mjs.
  __test: {
    tryDispatch,
    addTask,
    target,
    get dispatchInFlight() {
      return Boolean(controller && controller.inFlight);
    },
  },
};
