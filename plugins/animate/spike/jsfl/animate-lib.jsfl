/*
 * Drop AI — Animate JSFL contract.
 * Copyright by Dork Industry.
 *
 * Defines the global `__dropai` object inside Adobe Animate's JSFL engine.
 * The CEP panel (plugins/animate/cep/) loads this file via its CSXS manifest
 * <ScriptPath> (see the panel copy at cep/jsfl/animate-lib.jsfl, which must
 * stay byte-identical to this file — enforced by tests/animate-tools.test.js)
 * and then calls __dropai.* through CSInterface.evalScript().
 *
 * Every function returns a JSON string: { ok, ... } on success, { error }
 * on failure. All bodies are defensive try/catch so a JSFL exception can
 * never leave the panel hanging on a non-JSON payload.
 *
 * NOTES (verified against Adobe's JSFL reference):
 *  - The evalScript JSFL context has no native JSON object: a minimal
 *    JSON.stringify polyfill is installed below (guarded).
 *  - JSFL paths are file:// URIs. toURI() normalises Windows paths
 *    (C:\a\b -> file:///C|/a/b).
 *  - There is NO scriptable JSFL API for File > Export > Export Video
 *    (it is a GUI + Adobe Media Encoder flow). __dropai.exportVideo with
 *    profile "swf" uses the scriptable document.exportSWF(); any other
 *    profile returns an honest { error } explaining the manual path.
 */

(function () {
  // NOTE: no 'use strict' here — the contract is published via `this`,
  // which is the JSFL global object only in non-strict mode.

  // ---------------------------------------------------------------- JSON --
  // Minimal JSON.stringify polyfill for the evalScript JSFL context, which
  // has no native JSON object. Covers the plain data shapes this contract
  // returns (objects, arrays, strings, numbers, booleans, null).
  if (typeof JSON === 'undefined') {
    var __esc = function (s) {
      return String(s)
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t');
    };
    var __str = function (v) {
      if (v === null || v === undefined) return 'null';
      var t = typeof v;
      if (t === 'string') return '"' + __esc(v) + '"';
      if (t === 'number') return isFinite(v) ? String(v) : 'null';
      if (t === 'boolean') return v ? 'true' : 'false';
      if (t === 'object') {
        var parts = [];
        if (v instanceof Array) {
          for (var i = 0; i < v.length; i++) parts.push(__str(v[i]));
          return '[' + parts.join(',') + ']';
        }
        for (var k in v) {
          if (Object.prototype.hasOwnProperty.call(v, k)) {
            parts.push('"' + __esc(k) + '":' + __str(v[k]));
          }
        }
        return '{' + parts.join(',') + '}';
      }
      return 'null'; // functions, etc. are not serialised
    };
    JSON = {
      stringify: __str,
      parse: function () {
        throw new Error('JSON.parse is not available in the JSFL evalScript context');
      },
    };
  }

  // --------------------------------------------------------------- util --
  function ok(payload) {
    payload = payload || {};
    payload.ok = true;
    return JSON.stringify(payload);
  }

  function fail(message) {
    return JSON.stringify({ error: String(message) });
  }

  // Normalise a Windows/mac path to a JSFL file:// URI.
  // "C:\Users\boss\clip.mp4" -> "file:///C|/Users/boss/clip.mp4"
  function toURI(p) {
    var s = String(p).replace(/\\/g, '/');
    if (/^file:\/\//i.test(s)) return s;
    if (/^[A-Za-z]:\//.test(s)) return 'file:///' + s.charAt(0) + '|' + s.slice(2);
    if (s.charAt(0) === '/') return 'file://' + s;
    return s;
  }

  function activeDoc() {
    var doc = fl.getDocumentDOM();
    if (!doc) throw new Error('No document is open in Adobe Animate.');
    return doc;
  }

  function layerIndexByName(timeline, name) {
    for (var i = 0; i < timeline.layers.length; i++) {
      if (timeline.layers[i].name === name) return i;
    }
    return -1;
  }

  // ------------------------------------------------------------ contract --
  var contract = {
    ping: function () {
      try {
        return ok({ host: 'animate', engine: 'jsfl', version: String(fl.version) });
      } catch (e) {
        return fail(e);
      }
    },

    getDocumentInfo: function () {
      try {
        var doc = activeDoc();
        return ok({
          name: doc.name,
          path: doc.pathURI || doc.path || null,
          width: doc.width,
          height: doc.height,
          frameRate: doc.frameRate,
          backgroundColor: doc.backgroundColor,
        });
      } catch (e) {
        return fail(e);
      }
    },

    getTimelineInfo: function () {
      try {
        var doc = activeDoc();
        var timeline = doc.getTimeline();
        var layers = [];
        for (var i = 0; i < timeline.layers.length; i++) {
          var layer = timeline.layers[i];
          var frames = [];
          for (var f = 0; f < layer.frames.length; f++) {
            var frame = layer.frames[f];
            // Only record the start of each span to keep the payload small.
            if (frame.startFrame === f) {
              frames.push({
                startFrame: frame.startFrame,
                duration: frame.duration,
                elements: frame.elements ? frame.elements.length : 0,
              });
            }
          }
          layers.push({
            name: layer.name,
            type: layer.layerType,
            frameCount: layer.frameCount,
            visible: layer.visible,
            locked: layer.locked,
            frames: frames,
          });
        }
        return ok({
          name: timeline.name,
          layerCount: timeline.layerCount,
          frameCount: timeline.frameCount,
          currentFrame: timeline.currentFrame,
          currentLayer: timeline.currentLayer,
          layers: layers,
        });
      } catch (e) {
        return fail(e);
      }
    },

    importToLibrary: function (filePath) {
      try {
        var doc = activeDoc();
        var uri = toURI(filePath);
        var before = {};
        var items = doc.library.items;
        for (var i = 0; i < items.length; i++) before[items[i].name] = true;
        var imported = doc.importFile(uri);
        if (!imported) {
          return fail('Animate could not import: ' + filePath);
        }
        // Diff the library to report the item name Animate assigned.
        var after = doc.library.items;
        var newNames = [];
        for (var j = 0; j < after.length; j++) {
          if (!before[after[j].name]) newNames.push(after[j].name);
        }
        return ok({ imported: true, itemName: newNames.length ? newNames[0] : null });
      } catch (e) {
        return fail(e);
      }
    },

    placeSymbol: function (libraryItemName, layerName, frameNum) {
      try {
        var doc = activeDoc();
        var timeline = doc.getTimeline();
        var targetLayer = layerName || 'DropAI';
        var frame = typeof frameNum === 'number' ? frameNum : 0;

        // Verify the library item exists first.
        var found = false;
        var items = doc.library.items;
        for (var i = 0; i < items.length; i++) {
          if (items[i].name === libraryItemName) {
            found = true;
            break;
          }
        }
        if (!found) {
          return fail('Library item not found: ' + libraryItemName);
        }

        var idx = layerIndexByName(timeline, targetLayer);
        if (idx < 0) {
          timeline.addNewLayer(targetLayer, 'normal', false);
          idx = layerIndexByName(timeline, targetLayer);
        }
        timeline.currentLayer = idx;
        timeline.currentFrame = frame;

        doc.library.addItemToDocument(
          { x: Math.round(doc.width / 2), y: Math.round(doc.height / 2) },
          libraryItemName
        );
        return ok({ placed: libraryItemName, layer: targetLayer, frame: frame });
      } catch (e) {
        return fail(e);
      }
    },

    exportVideo: function (outputPath, profile) {
      try {
        var doc = activeDoc();
        var uri = toURI(outputPath);
        var prof = (profile || 'swf').toLowerCase();
        if (prof === 'swf') {
          // document.exportSWF is the only fully scriptable movie export in JSFL.
          var done = doc.exportSWF(uri);
          if (!done) return fail('exportSWF failed for: ' + outputPath);
          return ok({ exported: true, profile: 'swf', outputPath: outputPath });
        }
        // Honest boundary: Export Video / MP4 is a GUI + Adobe Media Encoder
        // flow with no scriptable JSFL equivalent.
        return fail(
          'Export to "' +
            prof +
            '" has no scriptable JSFL API. In Animate use File > Export > ' +
            'Export Video (optionally via Adobe Media Encoder), or call ' +
            'animate_export with profile "swf" for the scriptable export.'
        );
      } catch (e) {
        return fail(e);
      }
    },

    // Escape hatch: run arbitrary JSFL in the panel's JSFL context.
    // Server-side (mcp/jsfl-danger.js) scans the code BEFORE it is sent.
    execute: function (code) {
      try {
        var result = eval(String(code));
        var text;
        try {
          text = typeof result === 'string' ? result : JSON.stringify(result);
        } catch (serr) {
          text = String(result);
        }
        return ok({ result: text === undefined ? null : text });
      } catch (e) {
        return fail(e);
      }
    },
  };

  // Publish the contract on the JSFL global scope.
  this.__dropai = contract;
})();
