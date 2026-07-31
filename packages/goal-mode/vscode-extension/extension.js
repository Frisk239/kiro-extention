/**
 * Goal Mode Status -- a read-only view of the active goal.
 *
 * Plain CommonJS on purpose: no build step, no dependencies. Package it with
 * `npx @vscode/vsce package` if you want a .vsix, or point Kiro's extension
 * development host at this folder.
 *
 * READ-ONLY BY DESIGN. The MCP server owns the state file; a second writer
 * would race it. Lifecycle changes go through chat (`/goal pause` etc.).
 */

const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

let statusItem;
let watcher;
let timer;
let output;

function config() {
  return vscode.workspace.getConfiguration('goalMode');
}

function workspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return null;
  return folders[0].uri.fsPath;
}

/** Mirrors resolveStatePath() in mcp/lib/store.mjs. Keep the two in sync. */
function resolveStatePath() {
  const override = (config().get('stateFile') || '').trim();
  if (override) return override;

  const root = workspaceRoot();
  if (!root) return null;

  const inRepo = path.join(root, '.kiro', 'goal', 'state.json');
  if (fs.existsSync(inRepo)) return inRepo;

  const normalised = root.split(path.sep).join('/').toLowerCase();
  const hash = crypto.createHash('sha1').update(normalised).digest('hex').slice(0, 10);
  const label = (path.basename(root) || 'workspace').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40);
  return path.join(os.homedir(), '.kiro', 'goals', `${label}-${hash}.json`);
}

function readGoal() {
  const statePath = resolveStatePath();
  if (!statePath) return { statePath: null, goal: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return { statePath, goal: parsed?.active ?? null };
  } catch {
    // Missing file is the normal "no goal yet" case; a torn read resolves on the
    // next poll because the server writes atomically via rename.
    return { statePath, goal: null };
  }
}

function coverage(goal) {
  const criteria = goal?.contract?.acceptanceCriteria ?? [];
  const evidence = Array.isArray(goal?.evidence) ? goal.evidence : [];
  return criteria.map((c) => ({
    id: c.id,
    text: c.text,
    verify: c.verify || '',
    satisfied: evidence.some((e) => e.criterionId === c.id && e.status === 'confirmed'),
  }));
}

const STATUS_ICON = {
  active: '$(target)',
  paused: '$(debug-pause)',
  budget_limited: '$(watch)',
  blocked: '$(circle-slash)',
  complete: '$(pass-filled)',
};

function render() {
  if (!statusItem) return;
  if (!config().get('statusBar.enabled')) {
    statusItem.hide();
    return;
  }

  const { goal } = readGoal();
  if (!goal) {
    statusItem.hide();
    return;
  }

  const cov = coverage(goal);
  const done = cov.filter((c) => c.satisfied).length;
  const icon = STATUS_ICON[goal.status] ?? '$(target)';

  statusItem.text = `${icon} Goal ${done}/${cov.length} · iter ${goal.iterations}/${goal.maxIterations}`;

  const md = new vscode.MarkdownString();
  md.isTrusted = false;
  md.supportThemeIcons = true;
  md.appendMarkdown(`**Goal** — \`${goal.status}\`\n\n`);
  md.appendMarkdown(`${goal.objective}\n\n`);
  md.appendMarkdown(`---\n\n`);
  for (const c of cov) {
    md.appendMarkdown(`${c.satisfied ? '$(check)' : '$(circle-large-outline)'} **${c.id}** ${c.text}\n\n`);
  }
  const timeLine = goal.timeBudgetSeconds
    ? `${goal.timeUsedSeconds}s of ${goal.timeBudgetSeconds}s`
    : `${goal.timeUsedSeconds}s (no time budget)`;
  md.appendMarkdown(`---\n\nIterations ${goal.iterations}/${goal.maxIterations} · time ${timeLine} · evidence ${goal.evidence?.length ?? 0}\n\n`);
  if (goal.terminal?.reason) md.appendMarkdown(`_${goal.terminal.kind}: ${goal.terminal.reason}_\n\n`);
  md.appendMarkdown(`Lifecycle is controlled from chat: \`/goal\`, \`/goal pause\`, \`/goal resume\`, \`/goal clear\`.`);

  statusItem.tooltip = md;
  statusItem.command = 'goalMode.showStatus';
  statusItem.backgroundColor =
    goal.status === 'blocked' || goal.status === 'budget_limited'
      ? new vscode.ThemeColor('statusBarItem.warningBackground')
      : undefined;
  statusItem.show();
}

function showStatus() {
  const { statePath, goal } = readGoal();
  if (!output) output = vscode.window.createOutputChannel('Goal Mode');
  output.clear();

  if (!goal) {
    output.appendLine(`No active goal.`);
    output.appendLine(`State file: ${statePath ?? '(no workspace folder open)'}`);
    output.show(true);
    return;
  }

  const cov = coverage(goal);
  output.appendLine(`Goal (${goal.status}): ${goal.objective}`);
  output.appendLine(`Iterations ${goal.iterations}/${goal.maxIterations} · evidence entries ${goal.evidence?.length ?? 0}`);
  output.appendLine('');
  output.appendLine('Criteria:');
  for (const c of cov) {
    output.appendLine(`  [${c.satisfied ? 'x' : ' '}] ${c.id} ${c.text}${c.verify ? `   (verify: ${c.verify})` : ''}`);
  }
  output.appendLine('');
  output.appendLine('Evidence ledger:');
  for (const e of goal.evidence ?? []) {
    output.appendLine(`  #${e.seq} ${e.criterionId} [${e.status}] iter ${e.iteration}`);
    if (e.route) output.appendLine(`      route: ${e.route}`);
    if (e.surface) output.appendLine(`      surface: ${e.surface}`);
    if (e.uncertainty) output.appendLine(`      uncertainty: ${e.uncertainty}`);
  }
  if (goal.terminal) {
    output.appendLine('');
    output.appendLine(`Terminal (${goal.terminal.kind}): ${goal.terminal.reason ?? ''}`);
    if (goal.terminal.report) output.appendLine(goal.terminal.report);
  }
  output.appendLine('');
  output.appendLine(`State file: ${statePath}`);
  output.show(true);
}

function rewatch(context) {
  if (watcher) {
    watcher.close();
    watcher = undefined;
  }
  const statePath = resolveStatePath();
  if (!statePath) return;
  const dir = path.dirname(statePath);
  if (!fs.existsSync(dir)) return;
  try {
    // Watch the directory, not the file: the server writes to a temp file and
    // renames, which breaks a direct file watch.
    watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
      if (!filename || filename === path.basename(statePath)) render();
    });
    context.subscriptions.push({ dispose: () => watcher?.close() });
  } catch {
    /* polling still covers us */
  }
}

function restartTimer(context) {
  if (timer) clearInterval(timer);
  const seconds = Math.max(1, Number(config().get('statusBar.pollSeconds')) || 5);
  timer = setInterval(render, seconds * 1000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
}

function activate(context) {
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusItem.name = 'Goal Mode';
  context.subscriptions.push(statusItem);

  context.subscriptions.push(
    vscode.commands.registerCommand('goalMode.showStatus', showStatus),
    vscode.commands.registerCommand('goalMode.refresh', () => {
      rewatch(context);
      render();
    }),
    vscode.commands.registerCommand('goalMode.openStateFile', async () => {
      const statePath = resolveStatePath();
      if (!statePath || !fs.existsSync(statePath)) {
        vscode.window.showInformationMessage('No goal state file yet for this workspace.');
        return;
      }
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(statePath));
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('goalMode')) {
        restartTimer(context);
        rewatch(context);
        render();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      rewatch(context);
      render();
    }),
  );

  rewatch(context);
  restartTimer(context);
  render();
}

function deactivate() {
  watcher?.close();
  if (timer) clearInterval(timer);
}

module.exports = { activate, deactivate };
