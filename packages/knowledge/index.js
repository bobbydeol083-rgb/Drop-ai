// Drop AI — @drop-ai/knowledge public surface.
// Copyright by Dork Industry.
//
// Local RAG for Premiere Pro knowledge and user rulebooks: headers-aware
// Markdown chunking, LanceDB embedded vector store, and local embeddings
// (deterministic test embedder or transformers.js, no network at runtime).

export { createKnowledgeStore } from './store.js';
export { createTestEmbedder, createTransformersEmbedder } from './embedder.js';
export { chunkMarkdown } from './chunk.js';
