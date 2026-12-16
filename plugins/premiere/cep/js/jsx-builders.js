/* Drop AI - ExtendScript string builders (pure logic, no DOM).
 *
 * Shared between the CEP panel (loaded as a classic script, exposes
 * window.DropAiJsxBuilders) and vitest (required as a CommonJS module).
 * Keeps the one-click place flow's ExtendScript string building testable
 * without a browser.
 *
 * CSP: this file contains no inline styles and no DOM access at all.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.DropAiJsxBuilders = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * Escape a string for embedding inside a double-quoted ExtendScript
   * string literal.
   */
  function escapeJsDoubleQuoted(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  /**
   * ExtendScript helper: locate an imported project item by media path.
   * app.project.importFiles() returns a BOOLEAN, not the imported items —
   * the previous code did insertClip(items[0]) with items[0] === undefined,
   * which threw "Illegal Parameter type" on every audio/video placement
   * (boss, 2026-10-20). The item must be found by walking the project.
   * Paths are compared slash-normalized + lowercased via split/join (no
   * regex-escaping traps). Bins (type 2) are searched recursively.
   */
  function findItemFn() {
    return (
      'function dropaiFindItem(parent, needle, depth) {' +
      ' if (!parent || !parent.children || depth > 6) return null;' +
      ' for (var i = 0; i < parent.children.numItems; i++) {' +
      '  var c = parent.children[i];' +
      '  try { var mp = c.getMediaPath();' +
      '   if (mp && mp.split("\\\\").join("/").toLowerCase() === needle) return c;' +
      '  } catch(e) {}' +
      '  if (c.type === 2) { var r = dropaiFindItem(c, needle, depth + 1); if (r) return r; }' +
      ' } return null; }' +
      'function dropaiImport(localPath) {' +
      ' var p = new File(localPath);' +
      ' if (!p.exists) throw "file not found: " + localPath;' +
      ' var okImp = app.project.importFiles([p.fsName]);' +
      ' if (!okImp) throw "import failed";' +
      ' var item = dropaiFindItem(app.project.rootItem, p.fsName.split("\\\\").join("/").toLowerCase(), 0);' +
      ' if (!item) throw "imported item not found in project";' +
      ' return item; }'
    );
  }

  /**
   * Build the ExtendScript for the one-click place flow: import via
   * importFiles, then insert at the playhead on V2. The file path goes
   * through JSON.stringify (safe for spaces, @, parentheses, quotes);
   * the human-readable error message uses escapeJsDoubleQuoted.
   */
  function buildPlaceJsx(localPath) {
    var isMogrt = /\.mogrt$/i.test(localPath);
    if (isMogrt) {
      // MOGRTs: placed natively via Sequence.importMGT
      // (__dropai.placeMogrt) at the playhead — never file-inserted.
      // File-inserting a MOGRT via insertClip produces an instance the
      // export renderer cannot resolve (proven 2026-10-22: export dies
      // at frame 0). __dropai.* functions already return a JSON string,
      // so the snippet returns it directly: the panel parses it once
      // (no double-stringify) and routes on placed/assetKind.
      // Playhead ticks use the same expression as __dropai.getPlayheadTicks.
      return (
        'try { var seq = app.project.activeSequence;' +
        ' if (!seq) throw "no active sequence";' +
        ' var ticks = String(seq.getPlayerPosition().ticks);' +
        ' __dropai.placeMogrt(' + JSON.stringify(localPath) + ', ticks); } catch(e) { JSON.stringify({__error:String(e)}); }'
      );
    }
    // Audio files MUST go on an audio track — inserting audio onto a video
    // track throws "Illegal Parameter type" (boss, 2026-10-20, SFX place).
    var isAudio = /\.(mp3|wav|aac|m4a|ogg|flac|aif|aiff)$/i.test(localPath);
    if (isAudio) {
      return (
        findItemFn() +
        'try { var item = dropaiImport(' + JSON.stringify(localPath) + ');' +
        ' var seq = app.project.activeSequence;' +
        ' if (!seq) throw "no active sequence";' +
        ' var track = seq.audioTracks[0];' +
        ' if (!track) throw "no audio track in sequence";' +
        ' var t = seq.getPlayerPosition();' +
        ' track.insertClip(item, t);' +
        ' JSON.stringify({ok:true, audio:true}); } catch(e) { JSON.stringify({__error:String(e)}); }'
      );
    }
    // .prfpset files are effect presets, not clips — inserting one throws
    // "Illegal Parameter type". Importing the file registers the presets in
    // Premiere's Effects panel; there is nothing to put on the timeline.
    var isPrfpset = /\.prfpset$/i.test(localPath);
    if (isPrfpset) {
      return (
        'try { var p = new File(' + JSON.stringify(localPath) + ');' +
        ' if (!p.exists) throw "file not found: ' + escapeJsDoubleQuoted(localPath) + '";' +
        ' app.project.importFiles([p.fsName]);' +
        ' JSON.stringify({ok:true, preset:true}); } catch(e) { JSON.stringify({__error:String(e)}); }'
      );
    }
    // LUTs (.cube) are applied from the Lumetri Color panel, not placed.
    var isLut = /\.cube$/i.test(localPath);
    if (isLut) {
      return 'JSON.stringify({ok:true, lut:true});';
    }
    // Fonts are installed on the OS, not placed in Premiere — the panel
    // shows install guidance instead of importing (importing a .ttf into
    // the project is meaningless and errors).
    var isFont = /\.(ttf|otf|woff|woff2)$/i.test(localPath);
    if (isFont) {
      return 'JSON.stringify({ok:true, font:true});';
    }
    return (
      findItemFn() +
      'try { var item = dropaiImport(' + JSON.stringify(localPath) + ');' +
      ' var seq = app.project.activeSequence;' +
      ' if (!seq) throw "no active sequence";' +
      ' var track = seq.videoTracks[1] || seq.videoTracks[0];' +
      ' var t = seq.getPlayerPosition();' +
      ' track.insertClip(item, t);' +
      ' JSON.stringify({ok:true}); } catch(e) { JSON.stringify({__error:String(e)}); }'
    );
  }

  /**
   * Build the ExtendScript for b-roll "Insert at Playhead": import the source
   * file if needed, insert at the playhead on V2, then trim the inserted clip
   * to the detected segment range [start, end) in seconds.
   *
   * Two past bugs are fixed here:
   *  1. The inserted clip was found via track.clips[numItems-1], but
   *     insertClip() ripples — the new clip is NOT necessarily last when the
   *     track already has clips after the playhead. We now find it by its
   *     timeline start ticks.
   *  2. Backslash normalization: JSON.stringify() doubles backslashes, so the
   *     search path needs /\\\\/g; the raw getMediaPath() string has single
   *     backslashes, so it needs /\\/g. Mixing them up made the project-item
   *     lookup silently miss every time (harmless re-imports).
   *
   * The script reads back inPoint/outPoint so the caller can verify the trim
   * actually took and report honestly instead of claiming success.
   */
  var TICKS_PER_SECOND = 254016000000;

  function buildBrollInsertJsx(seg) {
    var sourcePath = String((seg && seg.sourcePath) || '');
    var startSec = Number(seg && seg.start);
    var endSec = Number(seg && seg.end);
    if (!sourcePath) throw new Error('b-roll segment needs sourcePath');
    if (/\.mogrt$/i.test(sourcePath)) throw new Error('b-roll source is a .mogrt — place templates via __dropai.placeMogrt, never file-insert');
    if (!(endSec > startSec)) throw new Error('b-roll segment needs end > start');
    var inTicks = String(Math.round(startSec * TICKS_PER_SECOND));
    var outTicks = String(Math.round(endSec * TICKS_PER_SECOND));
    return (
      'try { var seq = app.project.activeSequence;' +
      ' if (!seq) throw "no active sequence";' +
      ' var targetItem = null;' +
      ' var searchPath = ' + JSON.stringify(sourcePath).replace(/\\\\/g, '/').toLowerCase() + ';' +
      ' var root = app.project.rootItem;' +
      ' for (var i = 0; i < root.children.numItems; i++) {' +
      '   try { var pi = root.children[i];' +
      '     var mp = pi.getMediaPath();' +
      '     if (mp && mp.replace(/\\/g, "/").toLowerCase() === searchPath) { targetItem = pi; break; }' +
      '   } catch(e) {}' +
      ' }' +
      ' if (!targetItem) {' +
      '   var p = new File(' + JSON.stringify(sourcePath) + ');' +
      '   if (!p.exists) throw "source file not found: ' + escapeJsDoubleQuoted(sourcePath) + '";' +
      '   var okImp2 = app.project.importFiles([p.fsName]);' +
      '   if (!okImp2) throw "import failed";' +
      // importFiles returns a Boolean, not items — find the item by path.
      '   for (var j = 0; j < root.children.numItems; j++) {' +
      '     try { var pj = root.children[j];' +
      '       var mj = pj.getMediaPath();' +
      '       if (mj && mj.replace(/\\/g, "/").toLowerCase() === searchPath) { targetItem = pj; break; }' +
      '     } catch(e) {}' +
      '   }' +
      '   if (!targetItem) throw "imported item not found in project";' +
      ' }' +
      ' var track = seq.videoTracks[1] || seq.videoTracks[0];' +
      ' var t = seq.getPlayerPosition();' +
      ' var tTicks = String(t.ticks);' +
      ' track.insertClip(targetItem, t);' +
      ' var clip = null;' +
      ' for (var ci = 0; ci < track.clips.numItems; ci++) {' +
      '   try { if (String(track.clips[ci].start.ticks) === tTicks) { clip = track.clips[ci]; break; } } catch(e2) {}' +
      ' }' +
      ' if (!clip) throw "inserted clip not found at playhead";' +
      ' var inT = new Time(); inT.ticks = "' + inTicks + '";' +
      ' var outT = new Time(); outT.ticks = "' + outTicks + '";' +
      ' clip.inPoint = inT; clip.outPoint = outT;' +
      ' JSON.stringify({ok:true' +
      ', inPoint: String(clip.inPoint.ticks), outPoint: String(clip.outPoint.ticks)' +
      ', start: String(clip.start.ticks), durationTicks: String(clip.duration.ticks)' +
      ', expectIn: "' + inTicks + '", expectOut: "' + outTicks + '"});' +
      ' } catch(e) { JSON.stringify({__error:String(e)}); }'
    );
  }

  return {
    escapeJsDoubleQuoted: escapeJsDoubleQuoted,
    buildPlaceJsx: buildPlaceJsx,
    buildBrollInsertJsx: buildBrollInsertJsx,
  };
});
