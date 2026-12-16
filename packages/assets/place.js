// Drop AI — place a manifest asset into Premiere Pro.
// Copyright by Dork Industry.
//
// Media assets (mogrt/broll/other) are imported into the project and inserted
// onto a timeline track. LUT assets (.cube) are never timeline media: the file
// is copied into the OS Adobe Creative LUTs folder and applied by name to a
// timeline clip's existing Lumetri Color effect via __dropai.applyLut.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toJsxPath } from '@drop-ai/common';

/**
 * Copy a .cube LUT into the OS Adobe Creative LUTs folder so Premiere's
 * Lumetri "Look" dropdown can see it.
 *
 * Destinations:
 *   Windows: %APPDATA%/Adobe/Common/LUTs/Creative
 *   macOS:   ~/Library/Application Support/Adobe/Common/LUTs/Creative
 *
 * DORK_DROP_AI_LUT_DIR overrides the destination (used by tests/CI; on Linux
 * the override is the only way to run this — without it Linux throws because
 * Premiere Pro does not run there).
 *
 * @param {string} lutPath absolute path to the .cube file
 * @returns {{ destPath: string, lookName: string }} lookName is the name
 *   Premiere shows in the Lumetri Look dropdown (file name without .cube).
 */
export function installLutFile(lutPath) {
  const override = process.env.DORK_DROP_AI_LUT_DIR;
  let destDir;
  if (override && override.trim().length > 0) {
    destDir = override.trim();
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    destDir = path.join(appData, 'Adobe', 'Common', 'LUTs', 'Creative');
  } else if (process.platform === 'darwin') {
    destDir = path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'Adobe',
      'Common',
      'LUTs',
      'Creative'
    );
  } else {
    throw new Error(
      'LUT installation is only supported on Windows and macOS — Premiere Pro does not run on Linux'
    );
  }
  fs.mkdirSync(destDir, { recursive: true });
  const fileName = path.basename(lutPath);
  const destPath = path.join(destDir, fileName);
  fs.copyFileSync(lutPath, destPath);
  const lookName = path.basename(fileName, path.extname(fileName));
  return { destPath, lookName };
}

/**
 * Place an asset into Premiere Pro.
 *
 * @param {object} opts
 * @param {object} opts.store asset store (createAssetStore)
 * @param {(jsx: string) => Promise<object>} opts.exec run JSX through the relay;
 *   must resolve to the parsed JSON result object
 * @param {object|string} opts.asset asset object, id, or search query
 * @param {object} [opts.storage] optional @drop-ai/storage manager. When
 *   provided, remote-backed assets (storage.backend !== 'local') are
 *   downloaded on demand (with progress via opts.onProgress) into the local
 *   cache before placement. When omitted, behavior is exactly as before —
 *   and a remote-backed asset raises a clear error.
 * @param {(p: object) => void} [opts.onProgress] progress callback for
 *   remote downloads: { downloadedBytes, totalBytes, percent }
 * @param {string} [opts.trackType='video'] target track type for media assets
 * @param {number} [opts.trackIndex=0] 0-based track index for media assets
 * @param {string} [opts.positionTicks] insert position in ticks (media assets only)
 * @param {object} [opts.textParams] Essential Graphics text params for MOGRT
 *   placement ({ displayName: newText }); routed to placeMogrtWithParams.
 *   Param writes are non-fatal — placement stands without them.
 * @param {string} [opts.clipName] timeline clip name (LUT assets only)
 * @returns {Promise<object>} placement report
 */

// importMedia reports {imported, errors}. A clear failure (imported: 0 with
// errors) should surface as an error, not a claimed import — the same
// honesty rule as the panel's okImp check. Any other result shape means
// "attempted" (the pre-existing semantics for all media paths).
// Returns the error string, or null.
function importMediaError(res) {
  try {
    const v = typeof res === 'string' ? JSON.parse(res) : res;
    if (v && v.imported === 0 && Array.isArray(v.errors) && v.errors.length > 0) {
      return v.errors.join('; ');
    }
  } catch {
    // Unparseable result — fall back to attempted semantics.
  }
  return null;
}

export async function placeAsset({
  store,
  exec,
  asset,
  storage = null,
  onProgress,
  trackType = 'video',
  trackIndex = 0,
  positionTicks,
  textParams,
  clipName,
}) {
  const resolved = typeof asset === 'string' ? store.resolve(asset) : asset;
  if (!resolved) {
    throw new Error(`no asset found for: ${typeof asset === 'string' ? asset : '(asset object)'}`);
  }

  // After Effects project files are catalogued for reference only — they
  // cannot be imported onto a Premiere timeline. Refuse plainly instead of
  // letting ExtendScript fail cryptically.
  if (String(resolved.type || '').toLowerCase() === 'aep') {
    throw new Error(
      `asset "${resolved.name || resolved.id}" is an After Effects project (.aep) — ` +
        'open it in After Effects; it cannot be placed on a Premiere Pro timeline'
    );
  }

  // Resolve the bytes to a local file. Remote-backed assets are downloaded
  // on demand through the storage manager; local assets keep the manifest
  // path exactly as before.
  let localPath = resolved.path;
  if (storage) {
    localPath = await storage.ensureLocal(resolved, { onProgress });
  } else if (!localPath) {
    const backend = (resolved.storage && resolved.storage.backend) || 'remote';
    throw new Error(
      `asset "${resolved.name || resolved.id}" is stored on "${backend}" — ` +
        'pass a @drop-ai/storage manager as placeAsset({ storage }) to download it first'
    );
  }

  if (resolved.type === 'lut') {
    if (!clipName) {
      throw new Error('clipName is required to apply a LUT');
    }
    const { destPath, lookName } = installLutFile(localPath);
    // applyLutToClips (not applyLut): it ENSURES Lumetri Color exists on
    // the clip first via QE. applyLut fails outright on any clip without
    // pre-existing Lumetri — the same operation with different
    // preconditions. Target is an ARRAY of clip names: a bare string
    // target would apply to ALL clips.
    const applied = await exec(
      `__dropai.applyLutToClips(${JSON.stringify([clipName])}, ${JSON.stringify(lookName)})`
    );
    return {
      ok: true,
      assetId: resolved.id,
      name: resolved.name,
      type: 'lut',
      lut: {
        installed: true,
        destPath,
        lookName,
        applied,
        // The .cube was just copied into a RUNNING Premiere's LUT folder;
        // Premiere rescans that folder on startup, so the Look only
        // appears in the Creative dropdown after a restart. Re-apply
        // after restart if the Look did not stick (the set is by index
        // and is not verified until the CUA dropdown pick lands).
        restartRequired: true,
        note: 'Restart Premiere so the installed Look appears in the Lumetri Creative dropdown; re-apply after restart if the Look did not stick.',
      },
    };
  }

  // MOGRTs (.mogrt) are NOT media — file-inserting one via insertClip
  // produces a timeline instance the export renderer cannot resolve
  // (proven 2026-10-22: export dies at frame 0 with Kinetic MOGRTs on
  // the timeline, while the same MOGRTs preview fine). Phase A placement
  // uses Premiere's native Sequence.importMGT (__dropai.placeMogrt):
  // the template lands on a new top track (or the topmost track free
  // from the insertion point) and placement is verified on the timeline
  // before anything is claimed. Never file-insert a MOGRT; no drag
  // simulation is used. Live export proof on a real Premiere build is
  // still pending (unit/contract tests only on this VM).
  if (
    String(resolved.type || '').toLowerCase() === 'mogrt' ||
    /\.mogrt$/i.test(localPath)
  ) {
    if (!positionTicks) {
      throw new Error('positionTicks is required to place a MOGRT asset');
    }
    const jsxPath = toJsxPath(localPath);
    const ticksStr = String(positionTicks);
    const useParams =
      textParams && typeof textParams === 'object' && Object.keys(textParams).length > 0;
    let placed = await exec(
      useParams
        ? `__dropai.placeMogrtWithParams(${JSON.stringify(jsxPath)}, ${JSON.stringify(ticksStr)}, ${JSON.stringify(textParams)})`
        : `__dropai.placeMogrt(${JSON.stringify(jsxPath)}, ${JSON.stringify(ticksStr)})`
    );
    if (typeof placed === 'string') {
      try {
        placed = JSON.parse(placed);
      } catch {
        // Unparseable result — falls through to the error below.
      }
    }
    if (!placed || typeof placed !== 'object' || placed.error) {
      throw new Error(
        `MOGRT placement failed: ${(placed && placed.error) || 'no result from Premiere'}`
      );
    }
    return {
      ok: true,
      assetId: resolved.id,
      name: resolved.name,
      type: 'mogrt',
      imported: true,
      inserted: true,
      placed: true,
      track: placed.track,
      trackAdded: placed.trackAdded,
      clipName: placed.clipName,
      startTicks: placed.startTicks,
      endTicks: placed.endTicks,
      audioTrackFallback: placed.audioTrackFallback,
      paramsSupport: placed.paramsSupport || null,
      verified: placed.verification || true,
      undo: {
        trackType: 'video',
        trackIndex: placed.track,
        positionTicks: placed.startTicks,
        clipName: placed.clipName,
        jsx: `__dropai.removeClipAt("video", ${placed.track}, ${JSON.stringify(String(placed.startTicks))})`,
      },
      note: placed.audioTrackFallback
        ? 'MOGRT placed via native importMGT. No audio track was free at the playhead, so audio track 0 was passed — check the template audio layer if this template carries audio.'
        : 'MOGRT placed via native importMGT on a new/free video track.',
    };
  }

  // .prfpset files are effect presets, not clips — importing one registers
  // the presets in Premiere's Effects panel; there is nothing to put on
  // the timeline, and attempting insertClip fails with "clip not found"
  // (a misleading failure — registration succeeded). Mirror the panel:
  // import only, say plainly that application is manual until the CUA
  // drag from Effects → Presets lands.
  if (
    String(resolved.type || '').toLowerCase() === 'prfpset' ||
    /\.prfpset$/i.test(localPath)
  ) {
    const jsxPath = toJsxPath(localPath);
    const imp = await exec(`__dropai.importMedia(${JSON.stringify([jsxPath])})`);
    const impErr = importMediaError(imp);
    if (impErr) {
      throw new Error(`Preset import failed: ${impErr}`);
    }
    return {
      ok: true,
      assetId: resolved.id,
      name: resolved.name,
      type: 'prfpset',
      imported: true,
      inserted: false,
      applied: false,
      note: 'Preset imported — find it in the Effects panel under Presets and drag it onto a clip. Automatic application via drag-and-drop is coming (CUA layer).',
    };
  }

  if (!positionTicks) {
    throw new Error('positionTicks is required to place a media asset');
  }
  const jsxPath = toJsxPath(localPath);
  const imp = await exec(`__dropai.importMedia(${JSON.stringify([jsxPath])})`);
  const impErr = importMediaError(imp);
  if (impErr) {
    throw new Error(`Media import failed: ${impErr}`);
  }
  const inserted = await exec(
    `__dropai.insertClip(${JSON.stringify(resolved.name)}, ${JSON.stringify(trackType)}, ${trackIndex}, ${JSON.stringify(String(positionTicks))})`
  );
  if (inserted && typeof inserted === 'object' && inserted.error) {
    throw new Error(`Media insert failed: ${inserted.error}`);
  }
  // Phase C hardening (§6.6/§6.7): landed verification after every
  // overwrite — an insert that no-ops is reported, never hidden — plus
  // an undo record (removeClipAt lifts this clip without rippling).
  // A verify result without a boolean `landed` field (older panel /
  // fake panel) is reported as unconfirmed, not failed: only an
  // explicit landed:false fails the placement.
  let verified = 'unconfirmed';
  let landedClip = null;
  try {
    const check = await exec(
      `__dropai.verifyClipAt(${JSON.stringify(trackType)}, ${trackIndex}, ${JSON.stringify(String(positionTicks))})`
    );
    const v = typeof check === 'string' ? JSON.parse(check) : check;
    if (v && typeof v.landed === 'boolean') {
      verified = v.landed;
      landedClip = v;
      if (!v.landed) {
        throw new Error(
          `placement could not be verified on ${trackType} track ${trackIndex} at ${positionTicks} — the insert no-opped (wrong track, locked track, or out-of-range time)`
        );
      }
    } else if (v && v.error) {
      // Verification itself failed — report, do not claim verified.
      verified = 'unconfirmed';
    }
  } catch (err) {
    if (/could not be verified/.test(err.message)) throw err;
    verified = 'unconfirmed';
  }
  const landedClipName = (landedClip && landedClip.clipName) || resolved.name;
  return {
    ok: true,
    assetId: resolved.id,
    name: resolved.name,
    type: resolved.type,
    imported: true,
    inserted: true,
    track: trackIndex,
    trackType,
    positionTicks: String(positionTicks),
    clipName: landedClipName,
    verified,
    verification: landedClip ? landedClip.verification : null,
    undo: {
      trackType,
      trackIndex,
      positionTicks: String(positionTicks),
      clipName: landedClipName,
      jsx: `__dropai.removeClipAt(${JSON.stringify(trackType)}, ${trackIndex}, ${JSON.stringify(String(positionTicks))})`,
    },
  };
}
