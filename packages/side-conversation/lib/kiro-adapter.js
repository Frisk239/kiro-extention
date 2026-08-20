'use strict';

const CREATE = 'kiroAgent.sessions.create';
const SEND = 'kiroAgent.sessions.sendPrompt';
const VIEW = 'kiroAgent.viewSession';
const FOCUSED = 'kiro.config.getWorkspaceState';

function createAdapter(executeCommand) {
  return {
    async createSession() {
      return executeCommand(CREATE);
    },
    async sendPrompt(sessionId, text) {
      return executeCommand(SEND, sessionId, text);
    },
    async viewSession(sessionId, title) {
      return executeCommand(VIEW, sessionId, title);
    },
    async getFocusedId() {
      try {
        return await executeCommand(FOCUSED, 'sessionPanels.focused');
      } catch {
        return null;
      }
    },
  };
}

module.exports = { createAdapter, CREATE, SEND, VIEW, FOCUSED };
