// Drop AI — Phase E step 20 Support MCP tools (roadmap §6.19, local only).
// Copyright by Dork Industry.
//
// LOCAL support log, NOT an AI assistant: no model is called, no reply
// is generated, nothing is sent anywhere, and no edit state changes.
// Messages are records posted explicitly (user or support side); recent
// jobs are the persisted Phase D workflow runs (Premiere-session
// roughcut runs are not persisted and are honestly not listed here).

import { z } from 'zod';
import path from 'node:path';
import { getDropAiDataDir } from '@drop-ai/common';
import { textEnvelope, errorEnvelope } from './tools.js';
import { createSupportStore } from './support.js';
import { createWorkflowStore } from './phase-d.js';

function getDataDir(deps) {
  if (deps && deps.dataDir) return deps.dataDir;
  return getDropAiDataDir();
}

function getSupportStore(deps) {
  if (deps && deps.supportStore) return deps.supportStore;
  return createSupportStore({ dir: path.join(getDataDir(deps), 'support') });
}

function getWorkflowStore(deps) {
  if (deps && deps.workflowStore) return deps.workflowStore;
  return createWorkflowStore({ dir: path.join(getDataDir(deps), 'workflows') });
}

export function createSupportTools(relayClient, deps = {}) {
  void relayClient; // Support touches no timeline and needs no relay.
  return [
    {
      name: 'support_session_open',
      description:
        'Phase E Support (§6.19, local only): create or resume the open ' +
        'support session (a fresh store has none — that is a normal ' +
        'empty state, not an error). This is a local message log, NOT ' +
        'an AI assistant: no model answers here, and no edit state changes.',
      inputSchema: z.object({}),
      handler: async () => {
        try {
          const store = getSupportStore(deps);
          const { session, resumed } = store.openSession({});
          return textEnvelope({ sessionId: session.id, resumed, status: session.status, messageCount: session.messages.length, note: 'Local log only — replies are recorded when a human posts them via support_message_post; no AI reply is generated.' });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
    {
      name: 'support_message_post',
      description:
        'Phase E Support (§6.19, local only): post a message to a ' +
        'support session, from "user" or "support". Both directions are ' +
        'explicit records — a "support" message is a human support ' +
        'reply recorded here, never a model-generated answer. Messages ' +
        'are listed via support_recent.',
      inputSchema: z.object({
        sessionId: z.string().min(1),
        from: z.enum(['user', 'support']),
        text: z.string().min(1),
      }),
      handler: async (args) => {
        try {
          const store = getSupportStore(deps);
          const { session, message } = store.postMessage(args.sessionId, { from: args.from, text: args.text });
          return textEnvelope({ sessionId: session.id, message, messageCount: session.messages.length });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
    {
      name: 'support_recent',
      description:
        'Phase E Support (§6.19, local only): show a session\'s messages ' +
        'plus recent jobs — the persisted Phase D workflow runs (most ' +
        'recent first, default limit 10) — so a support conversation ' +
        'shares the same job context as the edit. Premiere-session ' +
        'roughcut runs are not persisted and are not listed; that limit ' +
        'is stated, not papered over. No edit state changes.',
      inputSchema: z.object({
        sessionId: z.string().optional(),
        limit: z.number().int().positive().default(10),
      }),
      handler: async (args) => {
        try {
          const supportStore = getSupportStore(deps);
          const workflowStore = getWorkflowStore(deps);
          let messages = [];
          let sessionId = args.sessionId || null;
          if (sessionId) {
            const session = supportStore.getSession(sessionId);
            if (!session) return errorEnvelope(`unknown support session "${sessionId}"`);
            messages = session.messages;
          } else {
            const { session } = supportStore.openSession({});
            sessionId = session.id;
            messages = session.messages;
          }
          const runs = workflowStore.listRuns()
            .map((id) => workflowStore.getRun(id))
            .filter(Boolean)
            .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
            .slice(0, args.limit ?? 10)
            .map((r) => ({ runId: r.id, state: r.state, steps: (r.steps || []).map((s) => `${s.type}:${s.status}`), failedStep: r.failedStep || null, createdAt: r.createdAt }));
          return textEnvelope({ sessionId, messages, recentJobs: runs, recentJobCount: runs.length, note: 'Recent jobs are persisted workflow runs only; live Premiere roughcut runs are session-lived and not listed.' });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
  ];
}

export function registerSupportTools(server, relayClient, deps = {}) {
  for (const tool of createSupportTools(relayClient, deps)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      tool.handler
    );
  }
}
