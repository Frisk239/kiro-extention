'use strict';
/**
 * Kiro Prompt Dispatcher Adapter -- the only place allowed to call Kiro's
 * private chat commands.
 *
 * Kiro's private commands (kiroAgent.focusChatInput, kiroAgent.sessions
 * .sendPrompt) are an external dependency with no compatibility promise, so
 * they live behind this seam: version tolerance, downgrade hints and prompt
 * shaping are maintained here and nowhere else. The production adapter is
 * wired to `vscode.commands.executeCommand` by the extension; tests inject a
 * fake executor, or use a fake adapter at the controller level.
 *
 * The seam is a real one -- the controller and the UI never mention
 * `kiroAgent.*` (there is a search-based test that asserts exactly that).
 */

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

/** A typed failure the controller can act on instead of guessing. */
function typedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** Kiro's private commands change between versions; a missing one is its own
 *  failure class so the UI can point at the compatibility doc instead of
 *  pretending the queue is broken. */
function typedFromExecution(command, err) {
  const message = err && err.message ? err.message : String(err);
  if (/command .* not found|not registered/i.test(message) || /Unknown command/i.test(message)) {
    return typedError('command_not_found', `Kiro no longer has the private command "${command}" — a Kiro update may have changed it. See docs/COMPATIBILITY.md.`);
  }
  return err && err.code ? err : typedError('command_rejected', message);
}

/**
 * @param {{ executeCommand: (cmd: string, ...args: any[]) => Promise<any> }} deps
 * @returns {{ inspect(): object, submit(opts): Promise<{via: string}> }}
 */
function createPromptDispatcher({ executeCommand }) {
  if (typeof executeCommand !== 'function') {
    throw new Error('createPromptDispatcher needs an executeCommand function');
  }
  return {
    /** Diagnostics for the compatibility layer: what this adapter can do. */
    inspect() {
      return {
        modes: ['chatInput', 'acp'],
        commands: ['kiroAgent.focusChatInput', 'kiroAgent.sessions.sendPrompt'],
      };
    },

    /**
     * Hand one prompt to Kiro.
     *
     * Resolves with a receipt only when the command resolved; throws with a
     * `.code` when the outcome is a definite failure. An adapter that cannot
     * know whether the command was delivered throws an error with
     * `unknown: true` (used by the controller to pick delivery_unknown).
     */
    async submit({ text, sessionId = null, mode = 'chatInput', multilineMode = 'nodes' }) {
      if (mode === 'acp') {
        // Exact text, no editor round-trip. Needs the session id the hooks saw.
        if (!sessionId) throw typedError('acp_needs_session', 'dispatchMode "acp" needs a session id; none recorded yet');
        try {
          await executeCommand('kiroAgent.sessions.sendPrompt', sessionId, text);
        } catch (err) {
          throw typedFromExecution('kiroAgent.sessions.sendPrompt', err);
        }
        return { via: 'acp', accepted: true };
      }
      if (mode !== 'chatInput') throw typedError('unknown_mode', `unknown dispatchMode: ${mode}`);

      const payload = {
        prompt: buildPromptPayload(text, multilineMode),
        submit: true,
        clear: true,
        ensureSession: true,
        // Suppress Kiro's default behaviour of appending a reference built from
        // the current editor selection. '' is falsy in the webview handler but
        // survives the extension's `?? buildSelectionReference(...)` fallback.
        reference: '',
      };
      try {
        await executeCommand('kiroAgent.focusChatInput', payload);
      } catch (err) {
        throw typedFromExecution('kiroAgent.focusChatInput', err);
      }
      return { via: 'chatInput', accepted: true };
    },
  };
}

module.exports = { createPromptDispatcher, buildPromptPayload, escapeHtml, typedError };
