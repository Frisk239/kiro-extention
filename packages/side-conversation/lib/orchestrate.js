/**
 * Create a side conversation: snapshot main at T0, open a new Kiro session,
 * seed it, do not viewSession (Focus Mode must keep the main chat in the center).
 */

'use strict';

const os = require('node:os');
const discover = require('./discover');
const snapshot = require('./snapshot');
const origin = require('./origin-snapshot');

function pickMain({ home, root, focusedId, askUser }) {
  const found = discover.findMainSession({ home, root, focusedId });
  if (!found.session) return { error: 'no_main', found };
  if (found.ambiguous) {
    if (typeof askUser !== 'function') return { error: 'ambiguous', found };
    return { error: null, found, needsPick: true };
  }
  return { error: null, found, needsPick: false };
}

async function createSideConversation({
  home = os.homedir(),
  root,
  focusedId = null,
  askUser,
  adapter,
}) {
  if (!root) return { ok: false, error: 'no_workspace' };
  if (!adapter || typeof adapter.createSession !== 'function' || typeof adapter.sendPrompt !== 'function') {
    return { ok: false, error: 'no_adapter' };
  }

  const picked = pickMain({ home, root, focusedId, askUser });
  if (picked.error === 'no_main') return { ok: false, error: 'no_main', found: picked.found };
  if (picked.error === 'ambiguous') return { ok: false, error: 'ambiguous', found: picked.found };

  let main = picked.found.session;
  if (picked.needsPick) {
    const chosen = await askUser(picked.found.candidates);
    if (!chosen) return { ok: false, error: 'cancelled', found: picked.found };
    main = chosen;
  }

  let created;
  try {
    created = await adapter.createSession();
  } catch (err) {
    return { ok: false, error: 'create_failed', detail: String(err && err.message ? err.message : err) };
  }

  const auxSessionId = created && (created.sessionId || created.id || created);
  if (typeof auxSessionId !== 'string' || !auxSessionId.startsWith('sess_')) {
    return { ok: false, error: 'create_bad_id', detail: JSON.stringify(created) };
  }

  let snap;
  try {
    snap = snapshot.createSnapshot({
      home,
      root,
      mainSessionId: main.id,
      auxSessionId,
    });
  } catch (err) {
    return { ok: false, error: 'snapshot_failed', auxSessionId, detail: String(err && err.message ? err.message : err) };
  }

  const seed = origin.buildSeedPrompt(origin.buildOriginSnapshot(snap.events));
  try {
    await adapter.sendPrompt(auxSessionId, seed);
  } catch (err) {
    return {
      ok: false,
      error: 'seed_failed',
      auxSessionId,
      snapshotDir: snap.dir,
      detail: String(err && err.message ? err.message : err),
    };
  }

  const title = `↳ ${main.title || 'side conversation'}`;
  if (typeof adapter.viewSession === 'function') {
    try {
      await adapter.viewSession(auxSessionId, title);
    } catch (err) {
      return {
        ok: false,
        error: 'view_failed',
        auxSessionId,
        snapshotDir: snap.dir,
        detail: String(err && err.message ? err.message : err),
      };
    }
  }

  return {
    ok: true,
    auxSessionId,
    mainSessionId: main.id,
    mainTitle: main.title || '',
    snapshotDir: snap.dir,
    title,
    digestText: snap.digestText,
    originText: origin.buildOriginSnapshot(snap.events),
  };
}

module.exports = { pickMain, createSideConversation };
