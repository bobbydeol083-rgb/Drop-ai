// Drop AI — unit tests for @drop-ai/common wire protocol helpers.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  DEFAULT_RELAY_PORT,
  RELAY_PORT_ENV,
  DEFAULT_EXEC_TIMEOUT_MS,
  getRelayPort,
  getExecTimeoutMs,
  createExecMessage,
  createExecResult,
  createPing,
  createPong,
  validateMessage,
  parseMessage,
} from '../packages/common/protocol.js';

describe('port / timeout config', () => {
  const OLD_PORT = process.env[RELAY_PORT_ENV];
  const OLD_TIMEOUT = process.env.DORK_PREMIERE_EXEC_TIMEOUT_MS;
  afterEach(() => {
    if (OLD_PORT === undefined) delete process.env[RELAY_PORT_ENV];
    else process.env[RELAY_PORT_ENV] = OLD_PORT;
    if (OLD_TIMEOUT === undefined) delete process.env.DORK_PREMIERE_EXEC_TIMEOUT_MS;
    else process.env.DORK_PREMIERE_EXEC_TIMEOUT_MS = OLD_TIMEOUT;
  });
  it('defaults the relay port to 3040', () => {
    delete process.env[RELAY_PORT_ENV];
    expect(getRelayPort()).toBe(3040);
    expect(DEFAULT_RELAY_PORT).toBe(3040);
  });
  it('honors a valid env port', () => {
    process.env[RELAY_PORT_ENV] = '4040';
    expect(getRelayPort()).toBe(4040);
  });
  it('falls back on invalid env ports', () => {
    for (const bad of ['abc', '0', '99999', '-1']) {
      process.env[RELAY_PORT_ENV] = bad;
      expect(getRelayPort()).toBe(3040);
    }
  });
  it('defaults exec timeout to 30000ms', () => {
    delete process.env.DORK_PREMIERE_EXEC_TIMEOUT_MS;
    expect(getExecTimeoutMs()).toBe(30000);
    expect(DEFAULT_EXEC_TIMEOUT_MS).toBe(30000);
  });
});

describe('message factories', () => {
  it('createExecMessage (defaults to premiere/extendscript)', () => {
    expect(createExecMessage('a1', 'app.version')).toEqual({
      id: 'a1',
      type: 'exec',
      jsx: 'app.version',
      timeoutMs: 30000,
      hostId: 'premiere',
      engine: 'extendscript',
    });
    expect(createExecMessage('a2', 'x', { hostId: 'animate', engine: 'jsfl' })).toEqual({
      id: 'a2',
      type: 'exec',
      jsx: 'x',
      timeoutMs: 30000,
      hostId: 'animate',
      engine: 'jsfl',
    });
  });
  it('createExecResult ok/error', () => {
    expect(createExecResult('a1', 'ok', '{"v":1}')).toEqual({
      id: 'a1',
      type: 'execResult',
      status: 'ok',
      result: '{"v":1}',
    });
    expect(createExecResult('a1', 'error', 'boom')).toEqual({
      id: 'a1',
      type: 'execResult',
      status: 'error',
      error: 'boom',
    });
  });
  it('createPing / createPong', () => {
    expect(createPing('p1')).toEqual({ id: 'p1', type: 'ping' });
    expect(createPing('p1', { hostId: 'animate' })).toEqual({
      id: 'p1',
      type: 'ping',
      hostId: 'animate',
    });
    expect(createPong('p1', { premiere: true, busy: false, version: '25.1' })).toEqual({
      id: 'p1',
      type: 'pong',
      premiere: true,
      busy: false,
      version: '25.1',
    });
    expect(createPong('p1', { premiere: true, busy: false, hostId: 'animate' })).toEqual({
      id: 'p1',
      type: 'pong',
      premiere: true,
      busy: false,
      version: null,
      hostId: 'animate',
    });
  });
});

describe('hostId/engine wire fields', () => {
  it('accepts valid hostId/engine when present, tolerates absence', () => {
    for (const m of [
      { id: '1', type: 'exec', jsx: 'x', hostId: 'premiere', engine: 'extendscript' },
      { id: '1', type: 'exec', jsx: 'x', hostId: 'animate', engine: 'jsfl' },
      { id: '1', type: 'exec', jsx: 'x' }, // legacy: no host fields
      { id: '1', type: 'ping', hostId: 'animate' },
      { id: '1', type: 'ping' },
      { id: '1', type: 'pong', premiere: true, busy: false, hostId: 'animate' },
      { id: '1', type: 'pong', premiere: true, busy: false },
    ]) {
      expect(validateMessage(m).valid, JSON.stringify(m)).toBe(true);
    }
  });
  it('rejects invalid hostId/engine when present', () => {
    const bad = [
      { id: '1', type: 'exec', jsx: 'x', hostId: '' },
      { id: '1', type: 'exec', jsx: 'x', hostId: 42 },
      { id: '1', type: 'exec', jsx: 'x', engine: 'lua' },
      { id: '1', type: 'exec', jsx: 'x', engine: '' },
      { id: '1', type: 'ping', hostId: '' },
      { id: '1', type: 'pong', premiere: true, busy: false, hostId: '' },
    ];
    for (const m of bad) {
      expect(validateMessage(m).valid, JSON.stringify(m)).toBe(false);
    }
  });
  it('round-trips host fields through parseMessage', () => {
    const r = parseMessage(
      '{"id":"1","type":"exec","jsx":"x","hostId":"animate","engine":"jsfl"}'
    );
    expect(r.ok).toBe(true);
    expect(r.message.hostId).toBe('animate');
    expect(r.message.engine).toBe('jsfl');
  });
});

describe('validateMessage', () => {
  it('accepts well-formed messages', () => {
    for (const m of [
      { id: '1', type: 'exec', jsx: 'x' },
      { id: '1', type: 'execResult', status: 'ok', result: 'y' },
      { id: '1', type: 'execResult', status: 'error', error: 'y' },
      { id: '1', type: 'ping' },
      { id: '1', type: 'pong', premiere: true, busy: false, version: null },
    ]) {
      expect(validateMessage(m)).toEqual({ valid: true });
    }
  });
  it('rejects malformed messages', () => {
    const bad = [
      null,
      'string',
      [],
      {},
      { id: '', type: 'ping' },
      { id: '1', type: 'nope' },
      { id: '1', type: 'exec' },
      { id: '1', type: 'exec', jsx: '' },
      { id: '1', type: 'exec', jsx: 'x', timeoutMs: -5 },
      { id: '1', type: 'execResult', status: 'maybe' },
      { id: '1', type: 'pong', premiere: 'yes', busy: false },
    ];
    for (const m of bad) {
      expect(validateMessage(m).valid, JSON.stringify(m)).toBe(false);
    }
  });
});

describe('parseMessage', () => {
  it('parses and validates', () => {
    const r = parseMessage('{"id":"1","type":"ping"}');
    expect(r.ok).toBe(true);
    expect(r.message.type).toBe('ping');
  });
  it('reports invalid JSON without throwing', () => {
    const r = parseMessage('{not json');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/invalid JSON/);
  });
  it('reports schema violations without throwing', () => {
    const r = parseMessage('{"id":"1","type":"exec"}');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/jsx/);
  });
});
