// Drop AI — knowledge tool handler tests with a fake server and a fake
// store (the @drop-ai/knowledge package is injected via deps.store).
// Copyright by Dork Industry.

import { describe, it, expect } from 'vitest';
import { registerKnowledgeTools } from '../packages/mcp-server/knowledge-tools.js';

function makeHarness(store) {
  const registered = {};
  registerKnowledgeTools(
    {
      registerTool: (name, def, handler) => {
        registered[name] = { def, handler };
      },
    },
    null, // relayClient unused by knowledge tools
    { store }
  );
  return registered;
}

const fakeStore = {
  calls: [],
  async search(query, { topK } = {}) {
    this.calls.push(['search', query, topK]);
    return [
      { source: 'extendscript-ref', title: 'Sequence', section: 'insertClip', text: 'body', score: 0.91 },
      { source: 'rulebook', title: 'Style', section: null, text: 'rules', score: 0.42 },
    ];
  },
  async importUpload(filePath) {
    this.calls.push(['importUpload', filePath]);
    return { source: 'file:guide.pdf', title: 'Guide', chunks: 12 };
  },
  async addText({ title, text }) {
    this.calls.push(['addText', title, text]);
    return { source: 'text:note', title, chunks: 2 };
  },
  async listSources() {
    this.calls.push(['listSources']);
    return [
      { source: 'extendscript-ref', title: 'ExtendScript Ref', chunks: 120, updatedAt: '2026-10-06T00:00:00.000Z' },
    ];
  },
};

const envelope = async (tools, name, args) =>
  JSON.parse((await tools[name].handler(args)).content[0].text);

describe('knowledge tool handlers', () => {
  it('registers all five knowledge tools', () => {
    const tools = makeHarness(fakeStore);
    expect(Object.keys(tools).sort()).toEqual([
      'knowledge_add',
      'knowledge_get_bundle',
      'knowledge_get_image',
      'knowledge_list_sources',
      'knowledge_search',
    ]);
  });

  it('knowledge_search returns mapped results', async () => {
    const tools = makeHarness(fakeStore);
    const out = await envelope(tools, 'knowledge_search', { query: 'insertClip' });
    expect(out.results).toHaveLength(2);
    expect(out.results[0]).toEqual({
      source: 'extendscript-ref',
      title: 'Sequence',
      section: 'insertClip',
      text: 'body',
      score: 0.91,
    });
    expect(fakeStore.calls.at(-1)).toEqual(['search', 'insertClip', 5]); // default topK
  });

  it('knowledge_search passes topK through', async () => {
    const tools = makeHarness(fakeStore);
    await envelope(tools, 'knowledge_search', { query: 'x', topK: 3 });
    expect(fakeStore.calls.at(-1)).toEqual(['search', 'x', 3]);
  });

  it('knowledge_add with title+text calls addText', async () => {
    const tools = makeHarness(fakeStore);
    const out = await envelope(tools, 'knowledge_add', { title: 'Note', text: 'hello' });
    expect(out).toEqual({ source: 'text:note', title: 'Note', chunks: 2 });
  });

  it('knowledge_add with filePath calls importUpload with a normalized path', async () => {
    const tools = makeHarness(fakeStore);
    const out = await envelope(tools, 'knowledge_add', { filePath: '~/docs/guide.pdf' });
    expect(out).toEqual({ source: 'file:guide.pdf', title: 'Guide', chunks: 12 });
    const [, sent] = fakeStore.calls.at(-1);
    expect(sent).not.toContain('~'); // expanded
    expect(sent.endsWith('guide.pdf')).toBe(true);
  });

  it('knowledge_add rejects ambiguous input via its zod schema', () => {
    const tools = makeHarness(fakeStore);
    const schema = tools.knowledge_add.def.inputSchema;
    expect(() => schema.parse({})).toThrow(); // neither source
    expect(() => schema.parse({ filePath: '/a.pdf', title: 'T', text: 'x' })).toThrow(); // both
    expect(() => schema.parse({ title: 'T' })).toThrow(); // title without text
    expect(schema.parse({ title: 'T', text: 'x' })).toBeTruthy();
  });

  it('knowledge_list_sources returns mapped sources', async () => {
    const tools = makeHarness(fakeStore);
    const out = await envelope(tools, 'knowledge_list_sources', {});
    expect(out.sources).toEqual([
      {
        source: 'extendscript-ref',
        title: 'ExtendScript Ref',
        chunks: 120,
        updatedAt: '2026-10-06T00:00:00.000Z',
        status: 'ready',
        packets: 0,
      },
    ]);
  });
});
