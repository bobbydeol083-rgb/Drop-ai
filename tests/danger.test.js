// Drop AI — unit tests for the execute_extendscript danger scanner.
import { describe, it, expect } from 'vitest';
import { scanJsx, BLOCKED_PATTERNS } from '../plugins/premiere/mcp/danger.js';

describe('danger scanner — blocked constructs', () => {
  const blocked = [
    ['app.quit()', /quit|terminate/i],
    ['app.exit()', /quit|terminate|exit/i],
    ['new File("/tmp/a.mov").remove()', /destructive/i],
    ['var f = new File("/tmp/a.mov");\nf.remove();', /destructive/i],
    ['var d = new Folder("/tmp/x"); d.remove();', /destructive/i],
    ['app.system.callSystem("rm -rf /")', /shell/i],
    ['eval("app.project.name")', /eval/i],
    ['while(true) { x(); }', /[Ii]nfinite/],
    ['while (1) {}', /[Ii]nfinite/],
    ['for(;;) { x(); }', /[Ii]nfinite/],
  ];
  for (const [jsx, reasonRe] of blocked) {
    it(`blocks: ${jsx.slice(0, 40)}`, () => {
      const r = scanJsx(jsx);
      expect(r.allowed).toBe(false);
      expect(r.reason).toMatch(reasonRe);
    });
  }
  it('documents every pattern with a reason', () => {
    expect(BLOCKED_PATTERNS.length).toBeGreaterThan(0);
    for (const p of BLOCKED_PATTERNS) {
      expect(p.id).toMatch(/^[a-z-]+$/);
      expect(p.reason.length).toBeGreaterThan(20);
    }
  });
});

describe('danger scanner — allowed constructs', () => {
  const allowed = [
    'app.project.name',
    '__dropai.getProjectInfo()',
    'for (var i = 0; i < clips.numItems; i++) { process(clips[i]); }',
    'var i = 0; while (i < 10) { i++; }',
    'var f = new File("/tmp/a.mov"); app.project.importFiles([f.fsName]);',
    'var t = track.clips; t[0].remove();', // clip remove() is project mutation, allowed
    'app.project.activeSequence.name;',
  ];
  for (const jsx of allowed) {
    it(`allows: ${jsx.slice(0, 50)}`, () => {
      expect(scanJsx(jsx)).toEqual({ allowed: true });
    });
  }
  it('rejects empty input', () => {
    expect(scanJsx('').allowed).toBe(false);
    expect(scanJsx(null).allowed).toBe(false);
  });
});
