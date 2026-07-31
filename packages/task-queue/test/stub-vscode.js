'use strict';
/**
 * Just enough of the `vscode` module to activate the extension in plain Node.
 *
 * Two things make this worth having rather than testing the extension by hand:
 *   - every `commands.executeCommand` call is recorded, so "did queueing a task
 *     touch the agent?" becomes an assertion instead of an opinion, and
 *   - configuration defaults are read out of the real package.json, so a
 *     default that exists only in the test cannot drift from the shipped one.
 */

const fs = require('node:fs');
const path = require('node:path');

const EXTENSION_PACKAGE = path.join(__dirname, '..', 'vscode-extension', 'package.json');

function configDefaults() {
  const pkg = JSON.parse(fs.readFileSync(EXTENSION_PACKAGE, 'utf8'));
  const props = pkg.contributes.configuration.properties;
  const defaults = {};
  for (const [key, spec] of Object.entries(props)) defaults[key] = spec.default;
  return defaults;
}

function createStub({ workspaceRoot, configOverrides = {} } = {}) {
  const defaults = configDefaults();
  const overrides = { ...configOverrides };

  const recorded = {
    executeCommand: [],
    registeredCommands: new Map(),
    statusBarMessages: [],
    infoMessages: [],
    warnMessages: [],
    errorMessages: [],
    outputLines: [],
    treeProviders: new Map(),
  };

  // Answers queued up for the next showInputBox / showQuickPick / modal.
  const answers = { inputBox: [], quickPick: [], warning: [] };

  class EventEmitter {
    constructor() {
      this.listeners = [];
      this.event = (listener) => {
        this.listeners.push(listener);
        return { dispose: () => { this.listeners = this.listeners.filter((l) => l !== listener); } };
      };
    }
    fire(value) {
      for (const l of this.listeners) l(value);
    }
    dispose() {
      this.listeners = [];
    }
  }

  class MarkdownString {
    constructor(value = '') {
      this.value = value;
    }
    appendMarkdown(text) {
      this.value += text;
      return this;
    }
  }

  class ThemeIcon {
    constructor(id) {
      this.id = id;
    }
  }
  class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  }

  class TreeItem {
    constructor(label, collapsibleState) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  }

  const disposable = () => ({ dispose() {} });

  const vscode = {
    __recorded: recorded,
    __answers: answers,
    __setConfig(key, value) {
      overrides[key] = value;
    },
    __resetRecorded() {
      recorded.executeCommand.length = 0;
      recorded.statusBarMessages.length = 0;
      recorded.infoMessages.length = 0;
      recorded.warnMessages.length = 0;
      recorded.errorMessages.length = 0;
    },
    __kiroCommandCalls() {
      return recorded.executeCommand.filter((c) => String(c.command).startsWith('kiroAgent.'));
    },

    EventEmitter,
    MarkdownString,
    ThemeIcon,
    ThemeColor,
    TreeItem,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: {
      file: (p) => ({ scheme: 'file', fsPath: p, path: p, toString: () => `file://${p}` }),
    },

    workspace: {
      workspaceFolders: workspaceRoot
        ? [{ uri: vscodeUri(workspaceRoot), name: path.basename(workspaceRoot), index: 0 }]
        : undefined,
      getConfiguration(section) {
        return {
          get(key, fallback) {
            const full = section ? `${section}.${key}` : key;
            if (Object.prototype.hasOwnProperty.call(overrides, full)) return overrides[full];
            if (Object.prototype.hasOwnProperty.call(defaults, full)) return defaults[full];
            return fallback;
          },
        };
      },
      onDidChangeConfiguration: () => disposable(),
      onDidChangeWorkspaceFolders: () => disposable(),
      asRelativePath: (uri) => {
        const p = typeof uri === 'string' ? uri : uri.fsPath;
        return workspaceRoot && p.startsWith(workspaceRoot) ? path.relative(workspaceRoot, p) : p;
      },
      openTextDocument: async (uri) => ({ uri }),
    },

    window: {
      activeTextEditor: undefined,
      createStatusBarItem() {
        return {
          name: '',
          text: '',
          tooltip: undefined,
          command: undefined,
          backgroundColor: undefined,
          shown: false,
          show() { this.shown = true; },
          hide() { this.shown = false; },
          dispose() {},
        };
      },
      createOutputChannel() {
        return {
          appendLine(line) { recorded.outputLines.push(line); },
          clear() {},
          show() {},
          dispose() {},
        };
      },
      registerTreeDataProvider(id, provider) {
        recorded.treeProviders.set(id, provider);
        return disposable();
      },
      showInputBox: async () => (answers.inputBox.length ? answers.inputBox.shift() : undefined),
      showQuickPick: async () => (answers.quickPick.length ? answers.quickPick.shift() : undefined),
      showWarningMessage: async (message) => {
        recorded.warnMessages.push(message);
        return answers.warning.length ? answers.warning.shift() : undefined;
      },
      showErrorMessage: async (message) => {
        recorded.errorMessages.push(message);
        return undefined;
      },
      showInformationMessage: async (message) => {
        recorded.infoMessages.push(message);
        return undefined;
      },
      setStatusBarMessage: (message) => {
        recorded.statusBarMessages.push(message);
        return disposable();
      },
      showTextDocument: async () => ({}),
    },

    commands: {
      registerCommand(id, handler) {
        recorded.registeredCommands.set(id, handler);
        return disposable();
      },
      async executeCommand(command, ...args) {
        recorded.executeCommand.push({ command, args });
        const impl = vscode.__commandImpl && vscode.__commandImpl[command];
        if (typeof impl === 'function') return impl(...args);
        return undefined;
      },
    },

    env: {
      clipboard: {
        readText: async () => vscode.__clipboard || '',
        writeText: async (t) => { vscode.__clipboard = t; },
      },
    },

    // Lets a test make a Kiro command throw, to exercise the failure path.
    __commandImpl: {},
  };

  function vscodeUri(p) {
    return { scheme: 'file', fsPath: p, path: p, toString: () => `file://${p}` };
  }

  return vscode;
}

module.exports = { createStub, configDefaults };
