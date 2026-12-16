// Drop AI — MCP text-envelope helpers (host-agnostic, core).
// Copyright by Dork Industry.
//
// Pure helpers shared by every tool module: core (knowledge, reference,
// asset store) and host plugins (e.g. plugins/premiere/mcp). Envelope
// conventions: handlers return `{ content: [{ type: 'text', text }] }` with a
// JSON payload; argument-validation errors are thrown so the MCP SDK reports
// them as tool-call errors, everything else is an `{ error }` envelope.

export const textEnvelope = (envelope) => ({
  content: [{ type: 'text', text: JSON.stringify(envelope) }],
});

export const errorEnvelope = (message) => textEnvelope({ error: String(message) });
