// Drop AI — Premiere Pro built-in plugin contract tests.
// Copyright by Dork Industry.
//
// Covers docs/plugin-architecture.md §11 for Chunk C:
//   1. plugins/premiere/plugin.json validates against the @drop-ai/plugin-host
//      validator.
//   2. The manifest's integrity.sha256 block verifies: every file under
//      plugins/premiere/ is listed and its digest recomputes. The plugin.json
//      self-entry follows the established convention (same as
//      plugins/animate): sha256 of the compact JSON.stringify of the manifest
//      with its OWN integrity entry blanked to ''.
//   3. registerPluginTools registers the exact expected tool names —
//      byte-identical to the pre-plugin build (Claude Desktop configs depend
//      on them).
//   4. hostId is 'premiere'; the plugin is discoverable via plugin-host.
//
// NOTE on tool count: the task doc's "23" is stale (it predates the current
// tool set). The Premiere plugin owns the 51 Premiere-ExtendScript tools
// below (24 pre-Phase-C + 13 Phase C + 11 Phase D + 3 Support). Knowledge, reference, and the
// asset store tools are host-agnostic and stay registered in core.

import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateManifest, discoverPlugins, verifyIntegrity } from '@drop-ai/plugin-host';
import { registerPluginTools } from '../plugins/premiere/mcp/index.js';

const PLUGIN_DIR = path.resolve('plugins/premiere');
const MANIFEST_PATH = path.join(PLUGIN_DIR, 'plugin.json');

const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));

// The 51 Premiere-ExtendScript tools, in registration order:
// tools.js (7) + export-tools.js (4) + asset-place.js (1) +
// edit-tools.js (12) + phase-c-tools.js (13, Phase C) +
// phase-d-tools.js (11, Phase D) + support-tools.js (3, Phase E step 20).
const EXPECTED_TOOL_NAMES = [
  'premiere_ping',
  'get_project_info',
  'get_active_sequence_info',
  'list_timeline_clips',
  'import_media',
  'insert_clip_to_timeline',
  'execute_extendscript',
  'export_sequence_start',
  'export_job_status',
  'export_job_cancel',
  'export_job_list',
  'asset_place',
  // One-click edit features ({feature}_{action} convention — see
  // docs/PANEL_FEATURES.md). The 12 names above are byte-identical to the
  // pre-plugin build and must never change; the edit tools below are the
  // current createEditTools order (Phase B step 5 added the roughcut_* set).
  'silence_detect',
  'silence_ripple_delete',
  'reframe_apply',
  'lut_apply',
  'transcribe_sequence',
  'captions_create',
  'captions_mogrt_create',
  'transitions_apply',
  'roughcut_preview',
  'roughcut_toggle',
  'roughcut_apply',
  'roughcut_discard',
  // Phase C tools (phase-c-tools.js order).
  'silence_preview',
  'filler_detect',
  'filler_preview',
  'broll_selects',
  'broll_place_at_markers',
  'sfx_place',
  'music_fill',
  'paste_image_place',
  'zooms_detect',
  'zooms_apply',
  'zooms_remove',
  'effect_stack_apply',
  'intro_apply',
  // Phase D tools (phase-d-tools.js order).
  'creator_templates_list',
  'creator_prompt_build',
  'creator_plan_validate',
  'creator_plan_preview',
  'chat_edit_preview',
  'highlights_select',
  'highlights_build',
  'workflow_validate',
  'workflow_run',
  'workflow_resume',
  'workflow_get',
  // Phase E step 20 Support tools (support-tools.js order).
  'support_session_open',
  'support_message_post',
  'support_recent',
];

/** Every file under dir, as sorted posix relative paths. */
function listFilesRecursive(dir, base = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(abs, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

/**
 * Canonical bytes hashed for an integrity entry: raw file bytes, except
 * plugin.json which is hashed with its own integrity entry blanked (the
 * self-reference convention shared with the animate plugin).
 */
function canonicalBytes(rel) {
  if (rel === 'plugin.json') {
    const copy = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    copy.integrity.sha256['plugin.json'] = '';
    return Buffer.from(JSON.stringify(copy), 'utf8');
  }
  return fs.readFileSync(path.join(PLUGIN_DIR, ...rel.split('/')));
}

const sha256hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

describe('premiere plugin manifest', () => {
  it('validates against the plugin-host validator', () => {
    const { ok, errors } = validateManifest(manifest);
    expect(errors).toEqual([]);
    expect(ok).toBe(true);
  });

  it("hostId and id are 'premiere'", () => {
    expect(manifest.hostId).toBe('premiere');
    expect(manifest.id).toBe('premiere');
  });

  it('is a built-in extendscript plugin with the unchanged CEP install target', () => {
    expect(manifest.builtin).toBe(true);
    expect(manifest.jsEngine).toBe('extendscript');
    expect(manifest.cepPanel.dirName).toBe('DropAI');
    expect(manifest.cepPanel.dir).toBe('cep');
    expect(manifest.mcp.module).toBe('mcp/index.js');
    expect(manifest.mcp.registerExport).toBe('registerPluginTools');
    expect(manifest.ui.sectionTitle).toBe('Premiere Pro');
  });

  it('declares asset types with premiere-only and shared host compatibility', () => {
    const byType = Object.fromEntries(manifest.assetTypes.map((t) => [t.type, t.compatibleHosts]));
    for (const t of ['mogrt', 'caption-styles', 'lut', 'export-presets']) {
      expect(byType[t]).toEqual(['premiere']);
    }
    for (const t of ['music', 'broll', 'images']) {
      expect(byType[t]).toEqual(['premiere', 'animate']);
    }
  });

  it('is discoverable as a built-in plugin via plugin-host', () => {
    const found = discoverPlugins({ builtinDir: path.resolve('plugins') });
    const premiere = found.find((p) => p.manifest.id === 'premiere');
    expect(premiere).toBeDefined();
    expect(premiere.builtin).toBe(true);
    expect(premiere.manifest.hostId).toBe('premiere');
    expect(path.resolve(premiere.dir)).toBe(PLUGIN_DIR);
  });
});

describe('premiere plugin integrity', () => {
  it('lists every file in the plugin dir and every digest recomputes', () => {
    const table = manifest.integrity.sha256;
    const onDisk = listFilesRecursive(PLUGIN_DIR);
    expect(Object.keys(table).sort()).toEqual(onDisk);
    for (const rel of onDisk) {
      expect(sha256hex(canonicalBytes(rel))).toBe(table[rel]);
    }
  });

  it('passes plugin-host verifyIntegrity end to end', () => {
    // The plugin-host verifier implements the same self-hash convention for
    // the plugin.json entry (blank its own integrity entry, hash the
    // canonical compact JSON), so the whole installed tree verifies cleanly.
    const res = verifyIntegrity(PLUGIN_DIR, manifest);
    expect(res).toMatchObject({ ok: true, mismatches: [], unverified: false });
  });
});

describe('premiere plugin MCP tools', () => {
  it('registerPluginTools registers exactly the 51 expected tool names, byte-identical', () => {
    const names = [];
    const fakeServer = {
      registerTool: (name) => {
        names.push(name);
      },
    };
    const fakeRelayClient = {
      exec: async () => '{}',
      ping: async () => ({ premiere: true }),
    };
    registerPluginTools(fakeServer, fakeRelayClient);
    expect(names).toEqual(EXPECTED_TOOL_NAMES);
  });

  it('exports registerPluginTools from the manifest-declared module', async () => {
    const mod = await import('../plugins/premiere/mcp/index.js');
    expect(typeof mod[manifest.mcp.registerExport]).toBe('function');
  });
});
