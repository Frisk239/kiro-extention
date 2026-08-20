'use strict';

const os = require('node:os');
const vscode = require('vscode');
const snapshot = require('./lib/snapshot');
const { createAdapter } = require('./lib/kiro-adapter');
const { createSideConversation } = require('./lib/orchestrate');

function workspaceRoot() {
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  return folder ? folder.uri.fsPath : null;
}

function homeDir() {
  return os.homedir();
}

async function askUser(candidates) {
  const picked = await vscode.window.showQuickPick(
    candidates.map((c) => ({
      label: c.title || c.id,
      description: c.status || '',
      detail: c.id,
      session: c,
    })),
    { title: 'Which session should the side conversation inherit?', ignoreFocusOut: true },
  );
  return picked ? picked.session : null;
}

function explain(created) {
  const map = {
    no_main: 'No Kiro session found for this folder.',
    ambiguous: 'Several live sessions — pick one in the list.',
    cancelled: 'Cancelled.',
    create_failed: `Kiro would not create a session: ${created.detail || ''}`,
    create_bad_id: 'Kiro create returned no session id.',
    snapshot_failed: created.detail || 'snapshot failed',
    seed_failed: created.detail || 'could not seed the new session',
    view_failed: created.detail || 'could not open the Kiro chat tab',
    no_adapter: 'internal adapter missing',
    no_workspace: 'no workspace',
  };
  return map[created.error] || created.error;
}

async function openSideConversation() {
  const root = workspaceRoot();
  if (!root) {
    vscode.window.showErrorMessage('Open a folder before starting a side conversation.');
    return;
  }
  const adapter = createAdapter((...args) => vscode.commands.executeCommand(...args));
  const focusedId = await adapter.getFocusedId();
  const created = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Opening side conversation…' },
    () =>
      createSideConversation({
        home: homeDir(),
        root,
        focusedId,
        askUser,
        adapter,
      }),
  );
  if (!created.ok) {
    vscode.window.showErrorMessage(explain(created));
    return;
  }
  vscode.window.showInformationMessage(
    `Side conversation opened as a Kiro chat tab (${created.title}). Right-click the tab → Open in Editor if you want it beside the code.`,
  );
}

async function endActive() {
  const root = workspaceRoot();
  const live = snapshot.liveEntries(homeDir(), root);
  if (live.length === 0) {
    vscode.window.showInformationMessage('No live side conversation.');
    return;
  }
  const picked =
    live.length === 1
      ? live[0]
      : (
          await vscode.window.showQuickPick(
            live.map((e) => ({ label: e.mainTitle || e.auxSessionId, description: e.auxSessionId, entry: e })),
          )
        )?.entry;
  if (!picked) return;
  snapshot.destroySnapshot({
    home: homeDir(),
    root,
    auxSessionId: picked.auxSessionId,
    removeKiroSession: true,
  });
  vscode.window.showInformationMessage('Side conversation ended.');
}

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand('kiroSideConversation.open', () => openSideConversation()),
    vscode.commands.registerCommand('kiroSideConversation.end', () => endActive()),
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
