// Drop AI — minimal JSON-RPC 2.0 MCP client over stdio (newline-delimited JSON).
// Copyright by Dork Industry.
//
// Used to talk to `cua-driver mcp` (see cua-driver-process.js). The client
// owns framing + routing ONLY — it does not decide what may be called
// (that is cua-harness.js) and it does not own permissions (the launcher
// fixes those in the spawned env before this client ever runs).
//
// Protocol (MCP over stdio):
// - initialize: client proposes protocolVersion + capabilities + clientInfo;
//   server answers with its protocolVersion + capabilities + serverInfo;
//   client then sends notifications/initialized (no response expected).
//   The client accepts whatever version the server returns (negotiation,
//   not a hard-coded version — the driver's exact version is discovered
//   at handshake time, not assumed here).
// - tools/call: {name, arguments} -> {content: [...]} or an error. A tool
//   error may arrive as a JSON-RPC error OR as result.isError=true with
//   content — both are surfaced as thrown Errors here.
// - Server notifications (method, no id): delivered to onNotification, else
//   ignored. Server requests (id + method): answered Method-not-found —
//   this client serves nothing (no sampling, no roots).
// - Malformed lines are counted and ignored (never crash the client on
//   one bad line); a late response after its call timed out is ignored
//   (unknown id), not routed.
// - Close: end stdin (on Windows/Linux the driver exits on stdin EOF),
//   wait for exit up to graceMs, then SIGKILL. Pending calls reject on
//   exit or on close.

import { spawn } from 'node:child_process';

export class McpStdioClient {
  constructor({ command, args = [], env = {}, onNotification = null, onExit = null, logger = null } = {}) {
    if (!command) throw new Error('McpStdioClient requires a command');
    this.command = command;
    this.args = args;
    // Used VERBATIM (no parent-env merge) — the caller (cua-driver-process)
    // builds the full child env, including filtering out any widening vars.
    this.env = env;
    this.onNotification = onNotification;
    this.onExit = onExit;
    this.logger = logger;
    this.child = null;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.ready = false;
    this.closed = false;
    this.exitInfo = null;
    this.serverInfo = null;
    this.negotiatedVersion = null;
    this.malformedCount = 0;
  }

  spawn() {
    if (this.child) throw new Error('already spawned');
    this.child = spawn(this.command, this.args, { stdio: ['pipe', 'pipe', 'pipe'], env: this.env });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this._onData(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      if (typeof this.logger === 'function') {
        try { this.logger(`[mcp stderr] ${String(chunk)}`); } catch {}
      }
    });
    this.child.on('exit', (code, signal) => {
      this.exitInfo = { code, signal };
      this.closed = true;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('MCP client closed (server exited)'));
      }
      this.pending.clear();
      if (typeof this.onExit === 'function') {
        try { this.onExit(this.exitInfo); } catch {}
      }
    });
    this.child.on('error', (err) => {
      this.closed = true;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
    });
    return this.child;
  }

  _onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.malformedCount++;
        continue;
      }
      this._onMessage(msg);
    }
  }

  _onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    // Response to one of our requests (id + result/error, no method).
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return; // Late response after timeout — ignore.
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || 'MCP error');
        err.code = msg.error.code;
        err.data = msg.error.data;
        p.reject(err);
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    // Server request (id + method): we serve nothing.
    if (msg.id !== undefined && msg.method) {
      this._send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    // Server notification (method, no id): deliver to hook, else ignore.
    if (msg.method) {
      if (typeof this.onNotification === 'function') {
        try { this.onNotification(msg); } catch {}
      }
    }
  }

  _send(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('MCP client stdin unavailable');
    }
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  _request(method, params, { timeoutMs = 60000 } = {}) {
    if (!this.child) throw new Error('MCP client not spawned');
    if (this.closed) throw new Error('MCP client closed');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out (${method}, ${timeoutMs}ms)`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async initialize({ timeoutMs = 30000 } = {}) {
    if (!this.child) this.spawn();
    const result = await this._request(
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'drop-ai-cua', version: '1.0.0' },
      },
      { timeoutMs }
    );
    this.serverInfo = result?.serverInfo ?? null;
    this.negotiatedVersion = result?.protocolVersion ?? null;
    // Fire-and-forget (no response expected).
    try {
      this._send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    } catch {}
    this.ready = true;
    return result;
  }

  async callTool(name, args = {}, { timeoutMs = 60000 } = {}) {
    if (!this.ready) throw new Error('MCP client not initialized — call initialize() first');
    const result = await this._request('tools/call', { name, arguments: args }, { timeoutMs });
    if (result && result.isError) {
      const text = Array.isArray(result.content)
        ? result.content.filter((c) => c.type === 'text').map((c) => c.text).join(' ')
        : 'tool reported an error';
      throw new Error(`Tool ${name} failed: ${text}`);
    }
    return result;
  }

  async close({ graceMs = 5000 } = {}) {
    if (!this.child) return { code: null, signal: null, alreadyClosed: true };
    if (this.closed && this.exitInfo) return this.exitInfo;
    try {
      this.child.stdin.end();
    } catch {}
    return new Promise((resolve) => {
      if (this.exitInfo) {
        resolve(this.exitInfo);
        return;
      }
      const timer = setTimeout(() => {
        try {
          this.child.kill('SIGKILL');
        } catch {}
        setTimeout(() => resolve(this.exitInfo || { code: null, signal: 'SIGKILL' }), 500);
      }, graceMs);
      if (timer.unref) timer.unref();
      this.child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
  }
}
