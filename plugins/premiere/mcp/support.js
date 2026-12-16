// Drop AI — Phase E step 20 Support, LOCAL store only (roadmap §6.19).
// Copyright by Dork Industry.
//
// HONEST LIMIT, stated in every tool description: this is a local
// support log, NOT an AI assistant. It creates/resumes sessions, records
// messages in both directions (user messages and support-side replies,
// each posted explicitly by a human — no model generates replies here),
// and lists recent workflow runs as job context. It makes NO model
// call, sends nothing anywhere, and changes NO edit state. The
// "receive" half of §6.19 is therefore a recorded support-side message,
// not a generated answer; claiming an assistant reply would be fake.

import fs from 'node:fs';
import path from 'node:path';

export function createSupportStore({ dir } = {}) {
  const memory = new Map();
  const fileFor = (id) => path.join(dir, `${id}.json`);
  function save(session) {
    memory.set(session.id, session);
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(fileFor(session.id), JSON.stringify(session, null, 2), 'utf8');
    }
    return session;
  }
  function get(id) {
    if (memory.has(id)) return memory.get(id);
    if (dir) {
      try {
        const parsed = JSON.parse(fs.readFileSync(fileFor(id), 'utf8'));
        memory.set(id, parsed);
        return parsed;
      } catch { return null; }
    }
    return null;
  }
  function list() {
    const ids = new Set(memory.keys());
    if (dir) {
      try {
        for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) ids.add(f.slice(0, -'.json'.length));
      } catch { /* missing dir */ }
    }
    return [...ids].sort();
  }
  return {
    openSession({ surface = 'premiere-plugin' } = {}) {
      // Resume the most recent open session, else create one. A 404-style
      // "none" is not an error: a fresh store simply has no session yet.
      const ids = list();
      for (let i = ids.length - 1; i >= 0; i--) {
        const s = get(ids[i]);
        if (s && s.status === 'open') return { session: s, resumed: true };
      }
      const now = new Date().toISOString();
      const session = { id: `support-${Date.now()}`, surface, status: 'open', messages: [], createdAt: now, updatedAt: now };
      save(session);
      return { session, resumed: false };
    },
    postMessage(sessionId, { from, text }) {
      const session = get(sessionId);
      if (!session) throw new Error(`unknown support session "${sessionId}"`);
      if (from !== 'user' && from !== 'support') throw new Error('message "from" must be "user" or "support"');
      if (typeof text !== 'string' || text.trim().length === 0) throw new Error('support message text must be non-empty');
      const msg = { from, text, at: new Date().toISOString() };
      session.messages.push(msg);
      session.updatedAt = msg.at;
      save(session);
      return { session, message: msg };
    },
    getSession: get,
    listSessions: list,
    closeSession(sessionId) {
      const session = get(sessionId);
      if (!session) throw new Error(`unknown support session "${sessionId}"`);
      session.status = 'closed';
      session.updatedAt = new Date().toISOString();
      save(session);
      return session;
    },
  };
}
