// Drop AI — real OS font installation (per-user, no admin required).
// Copyright by Dork Industry.
//
// The panel's "Install" button for fonts used to only DOWNLOAD the font
// file into the presets folder and then tell the user to install it by
// hand (right-click -> Install). That left every MOGRT's font missing on
// the machine even though the library "had" it — one of the two halves of
// the export failure (the other half is Essential Graphics registration).
// These functions do the actual OS install so a font lands on the machine
// the moment its Install button is pressed.
//
// Windows (per-user, no admin): copy to
//   %LOCALAPPDATA%\Microsoft\Windows\Fonts
// and register it under
//   HKCU\Software\Microsoft\Windows NT\CurrentVersion\Fonts
// via reg.exe (built into Windows). System-wide install (C:\Windows\Fonts)
// needs admin and is deliberately NOT attempted.
// macOS: copy to ~/Library/Fonts (no registry step; the system picks it
// up from that folder). Linux: ~/.local/share/fonts (best-effort;
// Premiere does not run on Linux).
// Every install reports restartRequired: true — Premiere only sees a new
// font after it restarts, so the panel must say so, not imply otherwise.
// .woff/.woff2 are web-font wrappers, not desktop font files: Windows and
// macOS do not install them as system fonts, so they fail with a clear
// message (convert to .ttf/.otf first) instead of a silent no-op.

import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const FONT_EXTS = new Set(['.ttf', '.otf', '.woff', '.woff2']);

/** Recursively collect font files under a directory (preset dirs can nest). */
export function findFontFiles(dir) {
  const out = [];
  if (!dir || !existsSync(dir)) return out;
  const walk = (d) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else if (e.isFile() && FONT_EXTS.has(path.extname(e.name).toLowerCase())) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

function windowsFontsDir() {
  const local = process.env.LOCALAPPDATA;
  if (local) return path.join(local, 'Microsoft', 'Windows', 'Fonts');
  const roaming = process.env.APPDATA;
  if (roaming) return path.join(roaming, '..', 'Local', 'Microsoft', 'Windows', 'Fonts');
  throw new Error('cannot locate the per-user Windows Fonts folder (LOCALAPPDATA unset)');
}

function fontsDirForPlatform() {
  const platform = os.platform();
  if (platform === 'win32') return windowsFontsDir();
  if (platform === 'darwin') return path.join(os.homedir(), 'Library', 'Fonts');
  return path.join(os.homedir(), '.local', 'share', 'fonts');
}

function displayNameFor(file) {
  const base = path.basename(file, path.extname(file));
  const ext = path.extname(file).toLowerCase();
  if (ext === '.ttf') return `${base} (TrueType)`;
  if (ext === '.otf') return `${base} (OpenType)`;
  return base;
}

/**
 * Install one font file on the OS (per-user, no admin).
 * Returns { installed, alreadyInstalled, destPath, displayName, restartRequired }.
 * Throws on a clear failure (missing file, unsupported wrapper format,
 * copy failure, registry failure). A registry failure after a successful
 * copy removes the copied file again so no half-installed font is left.
 */
export async function installFontFile(fontPath) {
  if (!fontPath || !existsSync(fontPath)) {
    throw new Error(`font file not found: ${fontPath}`);
  }
  const ext = path.extname(fontPath).toLowerCase();
  if (ext === '.woff' || ext === '.woff2') {
    throw new Error(
      `${path.basename(fontPath)} is a web-font wrapper (.woff) — convert it to .ttf/.otf first; Windows and macOS do not install .woff as a system font`
    );
  }
  if (!FONT_EXTS.has(ext)) {
    throw new Error(`not a font file: ${fontPath}`);
  }

  const destDir = fontsDirForPlatform();
  mkdirSync(destDir, { recursive: true });
  const destPath = path.join(destDir, path.basename(fontPath));

  if (existsSync(destPath)) {
    try {
      if (statSync(destPath).size === statSync(fontPath).size) {
        return {
          installed: true,
          alreadyInstalled: true,
          destPath,
          displayName: displayNameFor(fontPath),
          restartRequired: true,
        };
      }
    } catch {
      // Fall through to a fresh copy if the size check itself fails.
    }
  }

  copyFileSync(fontPath, destPath);

  if (os.platform() === 'win32') {
    try {
      await execFileAsync(
        'reg',
        [
          'add',
          'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
          '/v',
          displayNameFor(fontPath),
          '/t',
          'REG_SZ',
          '/d',
          path.basename(fontPath),
          '/f',
        ],
        { windowsHide: true }
      );
    } catch (err) {
      try {
        unlinkSync(destPath);
      } catch {
        // Best-effort rollback only.
      }
      throw new Error(`font registry entry failed for ${path.basename(fontPath)}: ${err.message}`);
    }
  }

  return {
    installed: true,
    alreadyInstalled: false,
    destPath,
    displayName: displayNameFor(fontPath),
    restartRequired: true,
  };
}
