// Drop AI — ExtendScript danger scanner for the aftereffects_execute_jsx escape hatch.
// Copyright by Dork Industry.
//
// Conservative static scan in the style of plugins/premiere/mcp/danger.js:
// blocks known-dangerous constructs before a snippet is ever sent to the
// After Effects panel. Intentionally conservative — a blocked construct
// inside a string literal or comment is still blocked, and the reason says
// exactly why.
//
// Allowed by design (the hatch must stay useful): bounded for/while loops,
// File()/Folder() reads, and any app.project / comp / layer / render-queue
// mutation. AE-specific additions over the Premiere scanner: $.evalFile()
// (loads and runs an external script file, escaping the scan) and
// File.execute() (opens a file in its associated application).

/**
 * Detect `.remove()` invoked on a File/Folder object. Covers:
 *   - direct chaining:  new File("/tmp/a.mov").remove()
 *   - variables assigned from a File/Folder constructor:
 *       var f = new File("/tmp/a.mov");
 *       f.remove();
 *
 * `.remove()` on other ExtendScript objects (layers, project items) is NOT
 * blocked — project mutation is allowed.
 */
function fileOrFolderRemove(jsx) {
  if (/(?:new\s+)?\b(?:File|Folder)\s*\([^;{}]*\)\s*\.\s*remove\s*\(/.test(jsx)) {
    return true;
  }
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
      'app.quit()/app.exit() would terminate After Effects mid-session; quitting the host application is not allowed.',
  },
  {
    id: 'filesystem-remove',
    pattern: fileOrFolderRemove,
    reason:
      'File/Folder .remove() is a destructive filesystem operation and is out of scope for the execute hatch.',
  },
  {
    id: 'call-system',
    pattern: /\bcallSystem\s*\(/,
    reason:
      'system.callSystem() executes raw shell commands on the host; shell execution is not in scope for the execute hatch.',
  },
  {
    id: 'eval-file',
    pattern: /\$\s*\.\s*evalFile\s*\(/,
    reason:
      '$.evalFile() loads and runs an external script file, escaping the static scan; only inline ExtendScript is allowed.',
  },
  {
    id: 'file-execute',
    pattern: /\bFile\s*\([^;{}]*\)\s*\.\s*execute\s*\(/,
    reason:
      'File.execute() opens a file in its associated application, escaping the panel context; it is not allowed.',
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
      "Infinite loops (while(true), for(;;)) would hang After Effects' single-threaded ExtendScript engine; use bounded loops instead.",
  },
  {
    id: 'infinite-for',
    pattern: /\bfor\s*\(\s*;\s*;\s*\)/,
    reason:
      "Infinite loops (while(true), for(;;)) would hang After Effects' single-threaded ExtendScript engine; use bounded loops instead.",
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
