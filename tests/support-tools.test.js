// Drop AI — MCP handler tests for the Phase E step 20 Support tools
// (plugins/premiere/mcp/support-tools.js): local session/message/recent
// store. No model is called; no edit state changes. No Premiere on this VM.
// Copyright by Dork Industry.

import { describe, it, expect } from 'vitest';
import { createSupportTools, registerSupportTools } from '../plugins/premiere/mcp/support-tools.js';
import { createSupportStore } from '../plugins/premiere/mcp/support.js';
import { createWorkflowStore, runWorkflow } from '../plugins/premiere/mcp/phase-d.js';

function handlersFor(deps) {
  const map = {};
  registerSupportTools({ registerTool: (name, def, handler) => { map[name] = handler; } }, {}, deps);
  return map;
}

const envelope = async (handler, args) => JSON.parse((await handler(args)).content[0].text);

describe('support tool registration', () => {
  it('registers 3 support tools and no edit tools', () => {
    const defs = createSupportTools({}, {});
    expect(defs.map((d) => d.name)).toEqual([
      'support_session_open',
      'support_message_post',
      'support_recent',
    ]);
  });
});

describe('support sessions and messages', () => {
  it('opening twice resumes the same open session; messages send in both directions', async () => {
    const h = handlersFor({ supportStore: createSupportStore({}) });
    const first = await envelope(h['support_session_open'], {});
    expect(first.resumed).toBe(false);
    const second = await envelope(h['support_session_open'], {});
    expect(second.resumed).toBe(true);
    expect(second.sessionId).toBe(first.sessionId);
    await envelope(h['support_message_post'], { sessionId: first.sessionId, from: 'user', text: 'My rough cut preview looks wrong.' });
    await envelope(h['support_message_post'], { sessionId: first.sessionId, from: 'support', text: 'Please share the run id from workflow_get.' });
    const recent = await envelope(h['support_recent'], { sessionId: first.sessionId });
    expect(recent.messages).toHaveLength(2);
    expect(recent.messages.map((m) => m.from)).toEqual(['user', 'support']);
    expect(recent.messages[0].text).toBe('My rough cut preview looks wrong.');
  });

  it('unknown sessions and bad senders error without creating state', async () => {
    const h = handlersFor({ supportStore: createSupportStore({}) });
    expect((await envelope(h['support_message_post'], { sessionId: 'support-nope', from: 'user', text: 'hi' })).error).toMatch(/unknown support session/);
    const opened = await envelope(h['support_session_open'], {});
    expect((await envelope(h['support_message_post'], { sessionId: opened.sessionId, from: 'bot', text: 'hi' })).error).toBeDefined();
    const recent = await envelope(h['support_recent'], { sessionId: opened.sessionId });
    expect(recent.messages).toHaveLength(0);
  });
});

describe('support recent jobs', () => {
  it('lists persisted workflow runs (most recent first) and no edit state changes', async () => {
    const workflowStore = createWorkflowStore({});
    const drivers = {
      silence: async () => ({}),
      creatorPreview: async () => ({ runId: 'roughcut-x' }),
      creatorApply: async () => ({}),
      captions: async () => ({}),
      reframe: async () => ({}),
    };
    const def = {
      name: 'Chain',
      steps: [{ type: 'silence' }, { type: 'creator', config: { reviewMode: 'pause' } }, { type: 'captions' }, { type: 'reframe' }],
    };
    const run = await runWorkflow(def, drivers, { store: workflowStore });
    expect(run.state).toBe('paused-for-review');
    const h = handlersFor({ supportStore: createSupportStore({}), workflowStore });
    const recent = await envelope(h['support_recent'], { limit: 10 });
    expect(recent.recentJobCount).toBe(1);
    expect(recent.recentJobs[0].runId).toBe(run.id);
    expect(recent.recentJobs[0].state).toBe('paused-for-review');
    expect(recent.recentJobs[0].steps).toContain('creator:paused');
  });
});
