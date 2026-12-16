// Drop AI — ExtendScript danger scanner for the execute_extendscript escape hatch.
// Copyright by Dork Industry.
//
// Conservative static scan: blocks known-dangerous constructs before a script
// is ever sent to Premiere Pro. The scan is intentionally conservative — a
// blocked construct inside a string literal or comment is still blocked, and
// the reason tells the user exactly why.
//
// Allowed by design (the hatch must stay useful): bounded for/while loops,
// File()/Folder() reads, and any app.project / sequence / timeline mutation.

/**
 * Detect `.remove()` invoked on a File/Folder object. Covers:
 *   - direct chaining:  new File("/tmp/a.mov").remove()
 *   - variables assigned from a File/Folder constructor:
 *       var f = new File("/tmp/a.mov");
 *       f.remove();
 *
 * `.remove()` on other ExtendScript objects (clips, markers, project items)
 * is NOT blocked — project mutation is allowed.
 */
function fileOrFolderRemove(jsx) {
  // Direct chaining: File(...).remove() / new Folder(...).remove()
  // [^;{}]* keeps the match inside one statement/expression.
  if (/(?:new\s+)?\b(?:File|Folder)\s*\([^;{}]*\)\s*\.\s*remove\s*\(/.test(jsx)) {
    return true;
  }
  // Track simple `name = new File(...)` / `name = Folder(...)` assignments,
  // then look for `name.remove(`.
  const names = new Set();
  const assignRe = /\b([A-Za-z_$][\w$]*)\s*=\s*(?:new\s+)?(?:File|Folder)\s*\(/g;
  let m;
  while ((m = assignRe.exec(jsx)) !== null) {
    names.add(m[1]);
  }
  if (names.size === 0) return false;
  const alt = [...names].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`\\b(?:${alt})\\s*\\.\\s*remove\\s*\\(`).test(jsx);
}

export const BLOCKED_PATTERNS = [
  {
    id: 'app-quit',
    pattern: /\bapp\s*\.\s*(?:quit|exit)\s*\(/,
    reason:
      'app.quit()/app.exit() would terminate Premiere Pro mid-session; quitting the host application is not allowed.',
  },
  {
    id: 'filesystem-remove',
    pattern: fileOrFolderRemove,
    reason:
      'File/Folder .remove() is a destructive filesystem operation and is out of scope for Phase 1.',
  },
  {
    id: 'call-system',
    pattern: /\bcallSystem\s*\(/,
    reason:
      'system.callSystem() executes raw shell commands on the host; shell execution is not in Phase 1 scope.',
  },
  {
    id: 'nested-eval',
    pattern: /\beval\s*\(/,
    reason:
      'eval() defeats static scanning — nested evaluation can hide payloads. The panel evaluates the script once; nested eval is not allowed.',
  },
  {
    id: 'infinite-while',
    pattern: /\bwhile\s*\(\s*(?:true|1)\s*\)/,
    reason:
      "Infinite loops (while(true), for(;;)) would hang Premiere Pro's single-threaded ExtendScript engine; use bounded loops instead.",
  },
  {
    id: 'infinite-for',
    pattern: /\bfor\s*\(\s*;\s*;\s*\)/,
    reason:
      "Infinite loops (while(true), for(;;)) would hang Premiere Pro's single-threaded ExtendScript engine; use bounded loops instead.",
  },
];

/**
 * Scan an ExtendScript snippet for dangerous constructs.
 * @param {string} jsx
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function scanJsx(jsx) {
  if (typeof jsx !== 'string' || jsx.length === 0) {
    return { allowed: false, reason: 'Script must be a non-empty string.' };
  }
  for (const entry of BLOCKED_PATTERNS) {
    const hit =
      typeof entry.pattern === 'function' ? entry.pattern(jsx) : entry.pattern.test(jsx);
    if (hit) {
      return { allowed: false, reason: entry.reason };
    }
  }
  return { allowed: true };
}
