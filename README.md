# kiro-extension

Four independent add-ons for the [Kiro](https://kiro.dev) IDE, built by reading
what Kiro actually does rather than what its docs describe. Each package installs
on its own; nothing here patches Kiro itself.

All of it is verified against **Kiro 1.0.428 / Windows / Node 24** unless a
package says otherwise.

## The packages

| Package | What it does | State |
| --- | --- | --- |
| [`goal-mode`](packages/goal-mode) | A Codex-style `/goal`: one persistent objective with a completion contract, an evidence ledger and a budget. Completion is refused until every acceptance criterion has confirmed evidence. | Working, installed, 47 unit + 26 contract tests |
| [`task-queue`](packages/task-queue) | Queue prompts instead of interrupting the running turn. Each queued task is submitted when the previous turn ends. | Working, has a `.vsix` |
| [`side-session`](packages/side-session) | A side session that inherits the main conversation's context the moment it opens, and is destroyed on close. | Feasibility proven, see [FINDINGS.md](packages/side-session/docs/FINDINGS.md) |
| [`usage-dashboard`](packages/usage-dashboard) | A standalone local dashboard for model speed, credit consumption and cost-efficiency, built from Kiro's own session and log files. Does not touch Kiro's UI. | Working, runs as its own server |

Each package has its own README, its own `install.mjs`, and its own tests. Read
the package README before installing it.

## Install

Node 18+ (24 recommended). None of the packages need a build step or npm
dependencies.

```bash
git clone https://github.com/Frisk239/kiro-extention.git
cd kiro-extention/packages/<package>
node install.mjs --dry-run   # every installer shows its changes first
node install.mjs
```

Installers write to `~/.kiro/` and, where a package needs per-project wiring, to
that project's `.kiro/`. They back up any file they modify.

## What we learned about Kiro

These four packages exist because Kiro's extension surface is narrower than a
plugin author would like, and its documentation is wrong in places that matter.
The findings are shared property; each is recorded where it is used.

- **MCP tool calls carry no session or workspace identity.** Kiro starts MCP
  servers with no working directory, so a server inherits Kiro's install
  directory for every window. Getting a workspace requires pinning it in that
  workspace's `mcp.json` or having the agent pass it. Kiro's MCP client does not
  implement the `roots` capability, and `mcp.json` does not substitute
  `${workspaceFolder}`. → [goal-mode README](packages/goal-mode/README.md)
- **`Stop` hooks can request continuation, contrary to the docs.** For a
  `command` action: exit 0 with `{"decision":"block","reason":"..."}` on stdout,
  or exit 1 with the reason on stderr, makes Kiro inject a message and restart
  the turn. There is no recursion guard anywhere in that path, so the bound has
  to come from the hook. → [goal-mode README](packages/goal-mode/README.md)
- **`SessionStart` and `UserPromptSubmit` hook stdout reaches the model.** At
  exit 0 those two triggers forward stdout into the agent's context, wrapped in
  `<HOOK_INSTRUCTION>`. Every other trigger discards it. This is the only
  documented-by-code channel from a shell script into the conversation.
- **Hook payloads carry `session_id` and `cwd`** on stdin as JSON, and session
  ids are durable: sessions persist under
  `~/.kiro/sessions/<workspaceHash>/sess_<uuid>/`, with `messages.jsonl` appended
  live. → [side-session FINDINGS.md](packages/side-session/docs/FINDINGS.md)
- **kiro-agent registers around 50 commands that are not declared in its
  `package.json`,** several of which amount to a session-orchestration API. An
  extension can submit a prompt with
  `kiroAgent.focusChatInput({ prompt, submit: true })`. Undeclared means
  unsupported: it can change without notice, so treat it as a private API.
  → [task-queue README](packages/task-queue/README.md),
  [side-session FINDINGS.md](packages/side-session/docs/FINDINGS.md)

## Development

```bash
npm test           # runs every package's tests
```

No dependencies to install. Each package can also be tested on its own:

```bash
cd packages/goal-mode && npm test
```

## A caution about where you clone this

If you keep the clone inside Kiro's own installation directory, a Kiro update can
remove it. Committing and pushing protects the history; uncommitted work is on
its own.

## License

MIT. See [LICENSE](LICENSE).
