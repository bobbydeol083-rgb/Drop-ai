// Drop AI — JSFL danger scanner for the animate_execute_jsfl escape hatch.
// Copyright by Dork Industry.
//
// Conservative static scan in the style of packages/mcp-server/danger.js:
// blocks known-dangerous JSFL constructs before a snippet is ever sent to the
// Animate panel. Intentionally conservative — a blocked construct inside a
// string literal or comment is still blocked, and the reason says exactly why.
//
// Allowed by design (the hatch must stay useful): bounded for/while loops,
// timeline/library/document mutation, doc.save(), FLfile reads, and
// FLfile writes that stay inside the project directory.

/** Normalize a JSFL URI or OS path to a comparable absolute form. */
function normalizeUri(uri) {
  let s = String(uri).replace(/\\/g, '/');
  s = s.replace(/^file:\/\//i, '');
  // file:///C|/x -> C:/x
  s = s.replace(/^\/([A-Za-z])\|(\/|$)/, '$1:/');
  // Collapse duplicate slashes (but keep the drive colon).
  s = s.replace(/\/{2,}/g, '/');
  return s.toLowerCase();
}

/** True when the URI is absolute (drive path, leading slash, or file://). */
function isAbsoluteUri(uri) {
  const s = String(uri);
  return (
    /^(file:\/\/)?[A-Za-z]:[\\/]/.test(s) ||
    /^file:\/\//i.test(s) ||
    /^\//.test(s.replace(/^file:\/\//i, ''))
  );
}

/**
 * Detect FLfile.write()/FLfile.copy() targeting an absolute URI outside the
 * project directory. Covers:
 *   - FLfile.write("file:///C|/evil/x.txt", ...)
 *   - FLfile.copy("C:/a.png", "file:///C|/evil/b.png")
 * Relative URIs are allowed (project-relative by definition). When the
 * caller supplies { projectDir }, absolute URIs under it are allowed.
 */
function flfileWriteOutsideProject(code, projectDir) {
  const callRe = /\bFLfile\s*\.\s*(?:write|copy)\s*\(\s*("([^"\\]|\\.)*"|'([^'\\]|\\.)*')/g;
  let m;
  while ((m = callRe.exec(code)) !== null) {
    const raw = m[1];
    const uri = raw.slice(1, -1); // strip quotes
    if (!isAbsoluteUri(uri)) continue; // project-relative: allowed
    if (projectDir) {
      const base = normalizeUri(projectDir);
      const target = normalizeUri(uri);
      if (target === base || target.startsWith(base.endsWith('/') ? base : base + '/')) {
        continue; // inside the project: allowed
      }
    }
    return true;
  }
  return false;
}

export const BLOCKED_PATTERNS = [
  {
    id: 'jsfl-quit',
    pattern: /\bfl\s*\.\s*quit\s*\(/,
    reason:
      'fl.quit() would terminate Adobe Animate mid-session; quitting the host application is not allowed.',
  },
  {
    id: 'nested-eval',
    pattern: /\beval\s*\(/,
    reason:
      'eval() defeats static scanning — nested evaluation can hide payloads. The panel evaluates the script once; nested eval is not allowed.',
  },
  {
    id: 'mm-execute',
    pattern: /\bMMExecute\s*\(/,
    reason:
      'MMExecute() executes a JSFL string like eval() and defeats static scanning; it is not allowed.',
  },
  {
    id: 'run-script',
    pattern: /\bfl\s*\.\s*runScript\s*\(/,
    reason:
      'fl.runScript() executes an external script file, escaping the static scan; only inline JSFL is allowed.',
  },
  {
    id: 'flfile-remove',
    pattern: /\bFLfile\s*\.\s*remove\s*\(/,
    reason:
      'FLfile.remove() is a destructive filesystem operation and is out of scope for the execute hatch.',
  },
  {
    id: 'flfile-write-outside-project',
    pattern: (code, opts) => flfileWriteOutsideProject(code, opts && opts.projectDir),
    reason:
      'FLfile.write()/FLfile.copy() to an absolute path outside the project directory is not allowed; keep file writes project-relative or inside the project dir.',
  },
  {
    id: 'infinite-while',
    pattern: /\bwhile\s*\(\s*(?:true|1)\s*\)/,
    reason:
      "Infinite loops (while(true), for(;;)) would hang Animate's single-threaded JSFL engine; use bounded loops instead.",
  },
  {
    id: 'infinite-for',
    pattern: /\bfor\s*\(\s*;\s*;\s*\)/,
    reason:
      "Infinite loops (while(true), for(;;)) would hang Animate's single-threaded JSFL engine; use bounded loops instead.",
  },
];

/**
 * Scan a JSFL snippet for dangerous constructs.
 * @param {string} code
 * @param {{ projectDir?: string }} [opts] - when given, absolute FLfile
 *   write/copy targets under this directory are allowed.
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function scanJsfl(code, opts = {}) {
  if (typeof code !== 'string' || code.length === 0) {
    return { allowed: false, reason: 'Script must be a non-empty string.' };
  }
  for (const entry of BLOCKED_PATTERNS) {
    const hit =
      typeof entry.pattern === 'function'
        ? entry.pattern(code, opts)
        : entry.pattern.test(code);
    if (hit) {
      return { allowed: false, reason: entry.reason };
    }
  }
  return { allowed: true };
}
