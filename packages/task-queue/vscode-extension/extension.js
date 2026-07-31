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
 * This file notices that and performs the submit via
 * `kiroAgent.focusChatInput({ prompt, submit: true })`, which drives Kiro's own
 * composer exactly as if the user had typed it.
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

const CONFIG_ROOT = 'kiroTaskQueue';
const INSTANCE_ID = `${process.pid}-${crypto.randomBytes(3).toString('hex')}`;

let statusItem;
let treeProvider;
let watcher;
let pollTimer;
let settleTimer;
let output;
let dispatchInFlight = false;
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

function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Shape the prompt for `insertContent`.
 *
 * The chat composer is a TipTap editor. Handed a bare string, `insertContent`
 * parses it as HTML, which silently eats newlines and would interpret any `<`
 * in the text. So:
 *
 *   nodes  (default) ProseMirror JSON -- one paragraph per blank-line block,
 *                    hard breaks for single newlines. Nothing is re-parsed.
 *   br               HTML-escaped text with <br> for newlines.
 *   raw              the string as-is, warts and all.
 */
function buildPromptPayload(text, mode) {
  if (mode === 'raw') return text;
  if (mode === 'br') return escapeHtml(text).replace(/\r?\n/g, '<br>');

  const blocks = text.split(/\r?\n\s*\r?\n/);
  return blocks.map((block) => {
    const content = [];
    const lines = block.split(/\r?\n/);
    lines.forEach((line, i) => {
      if (i > 0) content.push({ type: 'hardBreak' });
      if (line.length) content.push({ type: 'text', text: line });
    });
    return { type: 'paragraph', content };
  });
}

/**
 * Hand one task to Kiro.
 *
 * Returns true only when the submit call resolved, because the caller uses that
 * to decide between `confirmDispatch` and putting the task back.
 */
async function submitToChat(text, sessionId) {
  const mode = config().get('dispatchMode') || 'chatInput';

  if (mode === 'acp') {
    // Exact text, no editor round-trip. Needs the session id the hooks saw.
    if (!sessionId) throw new Error('dispatchMode "acp" needs a session id; none recorded yet');
    await vscode.commands.executeCommand('kiroAgent.sessions.sendPrompt', sessionId, text);
    return 'acp';
  }

  const payload = {
    prompt: buildPromptPayload(text, config().get('multilineMode') || 'nodes'),
    submit: true,
    clear: true,
    ensureSession: true,
    // Suppress Kiro's default behaviour of appending a reference built from the
    // current editor selection. '' is falsy in the webview handler but survives
    // the extension's `?? buildSelectionReference(...)` fallback.
    reference: '',
  };
  await vscode.commands.executeCommand('kiroAgent.focusChatInput', payload);
  return 'chatInput';
}

/**
 * The whole point of the extension: if a hand-off is parked and the agent is
 * idle, submit it.
 *
 * Every guard here exists because submitting at the wrong moment would cancel
 * the user's running turn -- the exact thing the queue is supposed to prevent.
 */
async function tryDispatch({ reason = 'poll' } = {}) {
  if (dispatchInFlight) return;
  if (!config().get('enabled')) return;

  const t = target();
  if (!t) return;

  let state = store.readState(t.statePath, t.workspaceRoot);
  if (state.paused) return;
  if (state.agent.busy) return;

  // Nothing parked? Promote here, so "queue something while idle" starts it
  // without waiting for a turn to end.
  if (!state.dispatch) {
    if (!config().get('autoStart')) return;
    if (!queue.pendingTasks(state).length) return;
    if (queue.activeTask(state)) return;
    const promoted = store.update(t, (s) => queue.promoteNext(s, { at: Date.now() }));
    state = promoted.state;
    if (!promoted.result.ok) return;
    log(`promoted ${promoted.result.task.id} (${reason}, agent idle)`);
  }

  const staleSeconds = Number(config().get('staleDispatchSeconds')) || 120;
  const claim = store.update(t, (s) => {
    queue.reapStaleDispatch(s, { staleMs: staleSeconds * 1000 });
    if (!s.dispatch) return { ok: false, reason: 'no_dispatch' };
    return queue.claimDispatch(s, { owner: INSTANCE_ID });
  });
  if (!claim.result.ok) {
    if (claim.result.reason === 'claimed_elsewhere') log(`dispatch held by another window (${claim.result.heldBy})`);
    refresh();
    return;
  }

  const { taskId, text, sessionId } = claim.result.dispatch;
  dispatchInFlight = true;
  try {
    const via = await submitToChat(text, sessionId);
    store.update(t, (s) => queue.confirmDispatch(s, { taskId }));
    log(`dispatched ${taskId} via ${via} (${reason})`);
    if (config().get('notifyOnStart')) {
      const label = text.split('\n')[0].slice(0, 60);
      vscode.window.setStatusBarMessage(`$(rocket) Queue → ${label}`, 4000);
    }
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    log(`dispatch FAILED for ${taskId}: ${message}`);
    store.update(t, (s) => queue.failDispatch(s, { taskId, error: message, retry: true }));
    vscode.window.showErrorMessage(`Kiro Task Queue: could not submit the queued prompt (${message}). It stays in the queue.`);
  } finally {
    dispatchInFlight = false;
    refresh();
  }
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
  statusItem.text = `${icon} Queue ${s.pending}${s.active ? ' +1 running' : ''}`;

  const md = new vscode.MarkdownString();
  md.isTrusted = false;
  md.supportThemeIcons = true;
  md.appendMarkdown(`**Kiro Task Queue** — ${s.paused ? 'paused' : 'active'}, agent ${s.busy ? 'busy' : 'idle'}\n\n`);
  if (s.active) md.appendMarkdown(`$(sync) **now** ${s.active.label}\n\n`);
  const pending = queue.pendingTasks(state);
  if (pending.length) {
    md.appendMarkdown(`---\n\n`);
    pending.slice(0, 8).forEach((t, i) => md.appendMarkdown(`${i + 1}. ${t.label}\n\n`));
    if (pending.length > 8) md.appendMarkdown(`_…and ${pending.length - 8} more_\n\n`);
  } else {
    md.appendMarkdown(`_Queue empty._\n\n`);
  }
  md.appendMarkdown(`---\n\nClick to manage. Add a task with the **Add Task to Queue** command.`);

  statusItem.tooltip = md;
  statusItem.command = `${CONFIG_ROOT}.show`;
  statusItem.backgroundColor = s.paused ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  statusItem.show();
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

    const items = [];
    const active = queue.activeTask(state);
    if (active) {
      const item = new vscode.TreeItem(active.label, vscode.TreeItemCollapsibleState.None);
      item.description = active.status;
      item.iconPath = new vscode.ThemeIcon(active.status === 'running' ? 'sync~spin' : 'debug-start');
      item.tooltip = active.text;
      item.id = active.id;
      item.contextValue = 'queueActive';
      items.push(item);
    }

    const pending = queue.pendingTasks(state);
    pending.forEach((t, i) => {
      const item = new vscode.TreeItem(t.label, vscode.TreeItemCollapsibleState.None);
      item.description = `#${i + 1}`;
      item.iconPath = new vscode.ThemeIcon('circle-outline');
      item.tooltip = t.text;
      item.id = t.id;
      item.contextValue = 'queuePending';
      items.push(item);
    });

    if (!items.length) {
      const item = new vscode.TreeItem(
        state.paused ? 'Queue paused and empty' : 'Queue empty',
        vscode.TreeItemCollapsibleState.None,
      );
      item.iconPath = new vscode.ThemeIcon('add');
      item.command = { command: `${CONFIG_ROOT}.add`, title: 'Add Task to Queue' };
      item.contextValue = 'queueEmpty';
      items.push(item);
    }
    return items;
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
    title: front ? 'Run next in the Kiro queue' : 'Add to the Kiro queue',
    prompt: 'This is queued, not sent. It runs after the current task finishes. Use \\n for line breaks.',
    placeHolder: 'e.g. now add tests for the queue engine',
    ignoreFocusOut: true,
  });
  if (text === undefined) return;
  // showInputBox is single-line; let people express newlines explicitly.
  addTask(text.replace(/\\n/g, '\n'), { front });
}

async function showManager() {
  const { state } = readState();
  if (!state) {
    vscode.window.showWarningMessage('Kiro Task Queue: open a folder first.');
    return;
  }
  const pending = queue.pendingTasks(state);
  const active = queue.activeTask(state);

  const picks = [];
  picks.push({ label: '$(add) Add task…', action: 'add' });
  if (pending.length) picks.push({ label: '$(rocket) Run next now', action: 'runNext', description: 'ignores the idle check' });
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
    title: `Kiro Task Queue — ${pending.length} pending, agent ${state.agent.busy ? 'busy' : 'idle'}`,
    placeHolder: 'Pick an action',
  });
  if (!chosen) return;

  switch (chosen.action) {
    case 'add': return promptForTask();
    case 'runNext': return runNextNow();
    case 'pause': return setPaused(true);
    case 'resume': return setPaused(false);
    case 'clear': return clearQueue();
    case 'openState': return openStateFile();
    case 'task': return taskActions(chosen.taskId);
    default: return undefined;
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
    store.update(t, (s) => {
      s.agent.busy = false;
      return { ok: true };
    });
  }
  store.update(t, (s) => queue.promoteNext(s, { force: true }));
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
 * on every hook and we only care when the queue's shape actually changed.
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
  if (signature === lastSeenSignature) return;
  lastSeenSignature = signature;
  refresh();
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

  register('add', () => promptForTask());
  register('addNext', () => promptForTask({ front: true }));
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
    buildPromptPayload,
    escapeHtml,
    tryDispatch,
    addTask,
    target,
    get dispatchInFlight() {
      return dispatchInFlight;
    },
  },
};
