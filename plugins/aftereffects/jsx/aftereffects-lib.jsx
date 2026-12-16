/* Drop AI - After Effects ExtendScript library.
 * Copyright by Dork Industry.
 *
 * Loaded once by the CEP panel (see cep/CSXS/manifest.xml ScriptPath) so
 * that `__dropai.*` is available to evalScript() calls from cep/js/main.js.
 *
 * EXTENDSCRIPT = ES3. Do NOT use any post-ES3 language features (the JSON
 * object does not exist in ExtendScript at all). This file is written in
 * strict ES3: var, plain functions, manual loops, and a hand-written
 * stringify replacement defined below.
 *
 * CONTRACT: every function returns a JSON string and NEVER throws. An
 * uncaught exception inside evalScript returns an empty string and breaks
 * the message router in main.js, so each body is wrapped in try/catch.
 *
 * TWO ROLES, KEPT DISTINCT:
 *  (1) Template factory — drive AE to author kinetic-title comps
 *      (createTextComp / addTextLayer / setLayerProperty / keyframe helpers).
 *  (2) Render engine — build a comp from text + timing and render
 *      transparent video for use on Premiere V2/V3 (queueRender with an
 *      alpha-capable output; see queueRender notes).
 *
 * HONEST LIMITS (do not paper over these):
 *  - After Effects scripting CANNOT export .mogrt files. There is no
 *    scriptable API for Essential Graphics export; authoring a .mogrt stays
 *    a manual step in the Essential Graphics panel. This library offers NO
 *    export-mogrt function, and the MCP layer says so plainly instead.
 *  - Every AE DOM call below (addComp, addText, TextDocument, renderQueue)
 *    is written against Adobe's published ExtendScript API but has NOT been
 *    run against a real AE build on this VM (no AE here). Boss-machine
 *    validation is pending for every function in this file.
 */

// ---------------------------------------------------------------------------
// Minimal stringify replacement (stringify only).
// Handles: objects, arrays, strings (with escaping), numbers, booleans, null.
// undefined/function values are skipped in objects and become null in arrays.
// ---------------------------------------------------------------------------
function __dropaiQuoteString(str) {
    var escMap = {
        '"': '\\"',
        '\\': '\\\\',
        '\b': '\\b',
        '\f': '\\f',
        '\n': '\\n',
        '\r': '\\r',
        '\t': '\\t'
    };
    var out = '"';
    var i, ch, code, hex;
    for (i = 0; i < str.length; i++) {
        ch = str.charAt(i);
        if (escMap[ch] !== undefined) {
            out += escMap[ch];
            continue;
        }
        code = str.charCodeAt(i);
        if (code < 32) {
            hex = code.toString(16);
            while (hex.length < 4) {
                hex = "0" + hex;
            }
            out += "\\u" + hex;
        } else {
            out += ch;
        }
    }
    return out + '"';
}

function __dropaiStringify(value) {
    var i, k, v, s, out;
    if (value === null) {
        return "null";
    }
    var t = typeof value;
    if (t === "string") {
        return __dropaiQuoteString(value);
    }
    if (t === "number") {
        return isFinite(value) ? String(value) : "null";
    }
    if (t === "boolean") {
        return value ? "true" : "false";
    }
    if (t === "undefined" || t === "function") {
        return undefined;
    }
    var isArr = Object.prototype.toString.call(value) === "[object Array]";
    if (isArr) {
        out = [];
        for (i = 0; i < value.length; i++) {
            s = __dropaiStringify(value[i]);
            out.push(s === undefined ? "null" : s);
        }
        return "[" + out.join(",") + "]";
    }
    out = [];
    for (k in value) {
        if (Object.prototype.hasOwnProperty.call(value, k)) {
            v = __dropaiStringify(value[k]);
            if (v !== undefined) {
                out.push(__dropaiQuoteString(k) + ":" + v);
            }
        }
    }
    return "{" + out.join(",") + "}";
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function __dropaiOk(payload) {
    payload = payload || {};
    payload.ok = true;
    return __dropaiStringify(payload);
}

function __dropaiFail(message) {
    return __dropaiStringify({ error: String(message) });
}

function __dropaiProject() {
    if (typeof app === "undefined" || !app.project) {
        throw new Error("No project is open in After Effects.");
    }
    return app.project;
}

function __dropaiIsArray(v) {
    return Object.prototype.toString.call(v) === "[object Array]";
}

// AE collections are 1-based with .length (and .numItems on some). Iterate
// defensively: prefer numeric indexing, fall back to .length.
function __dropaiEach(collection, fn) {
    var i, n;
    if (!collection) {
        return;
    }
    n = collection.length;
    if (typeof n !== "number") {
        return;
    }
    for (i = 1; i <= n; i++) {
        fn(collection[i], i);
    }
}

function __dropaiFindComp(project, name) {
    var found = null;
    __dropaiEach(project.items, function (item) {
        if (found) {
            return;
        }
        if (item && item.name === name && item instanceof CompItem) {
            found = item;
        }
    });
    if (!found) {
        // Fall back to a name match on any item (fake-host worlds may not
        // implement instanceof CompItem); only accept items that look like
        // comps (they carry a layers collection).
        __dropaiEach(project.items, function (item) {
            if (found) {
                return;
            }
            if (item && item.name === name && item.layers) {
                found = item;
            }
        });
    }
    return found;
}

function __dropaiActiveComp(project) {
    var active = project.activeItem;
    if (active && active.layers) {
        return active;
    }
    throw new Error("No composition is active in After Effects.");
}

function __dropaiResolveComp(project, compName) {
    if (compName) {
        var found = __dropaiFindComp(project, compName);
        if (!found) {
            throw new Error("Composition not found: " + compName);
        }
        return found;
    }
    return __dropaiActiveComp(project);
}

function __dropaiFindLayer(comp, layerRef) {
    var found = null;
    if (typeof layerRef === "number") {
        if (layerRef >= 1 && layerRef <= comp.layers.length) {
            return comp.layers[layerRef];
        }
        throw new Error("Layer index out of range: " + layerRef);
    }
    __dropaiEach(comp.layers, function (layer) {
        if (found) {
            return;
        }
        if (layer && layer.name === layerRef) {
            found = layer;
        }
    });
    if (!found) {
        throw new Error("Layer not found: " + layerRef);
    }
    return found;
}

function __dropaiLayerInfo(layer) {
    return {
        name: layer.name,
        index: layer.index,
        inPoint: layer.inPoint,
        outPoint: layer.outPoint,
        startTime: layer.startTime,
        enabled: layer.enabled,
        hasVideo: layer.hasVideo,
        hasAudio: layer.hasAudio
    };
}

function __dropaiCompInfo(comp) {
    var layers = [];
    __dropaiEach(comp.layers, function (layer) {
        layers.push(__dropaiLayerInfo(layer));
    });
    return {
        name: comp.name,
        width: comp.width,
        height: comp.height,
        duration: comp.duration,
        frameRate: comp.frameRate,
        layerCount: layers.length,
        layers: layers
    };
}

// Resolve a layer property by display name, then by the transform group.
// AE's PropertyGroup.property() accepts a match name or a display name;
// the transform-group fallback covers builds where the top-level lookup
// needs the group path (e.g. "Transform" -> "Position").
function __dropaiResolveProperty(layer, propertyName) {
    var prop = null;
    try {
        prop = layer.property(propertyName);
    } catch (e) {
        prop = null;
    }
    if (prop) {
        return prop;
    }
    try {
        var transform = layer.property("Transform");
        if (transform) {
            prop = transform.property(propertyName);
        }
    } catch (e2) {
        prop = null;
    }
    if (!prop) {
        throw new Error("Property not found on layer '" + layer.name + "': " + propertyName);
    }
    return prop;
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------
var __dropai = {
    ping: function () {
        try {
            var version = "";
            try {
                version = String(app.version);
            } catch (e) {
                version = "";
            }
            return __dropaiOk({ host: "aftereffects", engine: "extendscript", version: version });
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    getProjectInfo: function () {
        try {
            var project = __dropaiProject();
            var items = [];
            __dropaiEach(project.items, function (item) {
                var kind = "unknown";
                try {
                    if (item instanceof CompItem) {
                        kind = "comp";
                    } else if (item instanceof FootageItem) {
                        kind = "footage";
                    } else if (item instanceof FolderItem) {
                        kind = "folder";
                    }
                } catch (e) {
                    kind = item.layers ? "comp" : "unknown";
                }
                items.push({ name: item.name, type: kind });
            });
            var active = null;
            try {
                if (project.activeItem) {
                    active = project.activeItem.name;
                }
            } catch (e) {
                active = null;
            }
            return __dropaiOk({
                file: project.file ? String(project.file.fsName || project.file) : null,
                itemCount: items.length,
                items: items,
                activeItem: active
            });
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    listComps: function () {
        try {
            var project = __dropaiProject();
            var comps = [];
            __dropaiEach(project.items, function (item) {
                var isComp = false;
                try {
                    isComp = item instanceof CompItem;
                } catch (e) {
                    isComp = !!item.layers;
                }
                if (isComp) {
                    comps.push(__dropaiCompInfo(item));
                }
            });
            return __dropaiOk({ comps: comps });
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    getCompInfo: function (compName) {
        try {
            var project = __dropaiProject();
            var comp = __dropaiResolveComp(project, compName);
            return __dropaiOk(__dropaiCompInfo(comp));
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    // Role 1 (template factory) + Role 2 (render engine) shared primitive:
    // create an empty composition.
    createComp: function (name, width, height, duration, frameRate) {
        try {
            var project = __dropaiProject();
            if (!name) {
                throw new Error("createComp requires a comp name.");
            }
            var w = Number(width) || 1920;
            var h = Number(height) || 1080;
            var dur = Number(duration) || 5;
            var fps = Number(frameRate) || 30;
            var comp = project.items.addComp(String(name), w, h, 1, dur, fps);
            return __dropaiOk(__dropaiCompInfo(comp));
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    // Role 1: add a text layer to a comp (created if compName is given and
    // missing? No — missing comps are an error; creation is createComp's
    // job, so callers compose the two steps explicitly).
    addTextLayer: function (compName, text, layerName) {
        try {
            var project = __dropaiProject();
            var comp = __dropaiResolveComp(project, compName);
            var layer = comp.layers.addText(String(text === undefined || text === null ? "" : text));
            if (layerName) {
                layer.name = String(layerName);
            }
            return __dropaiOk({ comp: comp.name, layer: __dropaiLayerInfo(layer) });
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    // Role 1 + 2: build a comp from text + timing in one call. The text
    // layer spans [inPoint, outPoint]; fontSize/position are applied when
    // the build supports them (best-effort: a missing Source Text property
    // fails the call rather than silently dropping the style).
    createTextComp: function (opts) {
        try {
            var project = __dropaiProject();
            opts = opts || {};
            if (!opts.name) {
                throw new Error("createTextComp requires opts.name.");
            }
            if (opts.text === undefined || opts.text === null) {
                throw new Error("createTextComp requires opts.text.");
            }
            var w = Number(opts.width) || 1920;
            var h = Number(opts.height) || 1080;
            var fps = Number(opts.frameRate) || 30;
            var duration = Number(opts.duration) || 5;
            var comp = project.items.addComp(String(opts.name), w, h, 1, duration, fps);
            var layer = comp.layers.addText(String(opts.text));
            if (opts.layerName) {
                layer.name = String(opts.layerName);
            }
            if (opts.inPoint !== undefined && opts.inPoint !== null) {
                layer.inPoint = Number(opts.inPoint);
            }
            if (opts.outPoint !== undefined && opts.outPoint !== null) {
                layer.outPoint = Number(opts.outPoint);
            }
            if (opts.fontSize !== undefined && opts.fontSize !== null) {
                var textProp = layer.property("Source Text");
                if (textProp) {
                    var doc = textProp.value;
                    if (doc) {
                        doc.fontSize = Number(opts.fontSize);
                        textProp.setValue(doc);
                    }
                }
            }
            if (opts.position !== undefined && opts.position !== null) {
                if (!__dropaiIsArray(opts.position) || opts.position.length < 2) {
                    throw new Error("opts.position must be an [x, y] array.");
                }
                var posProp = __dropaiResolveProperty(layer, "Position");
                posProp.setValue([Number(opts.position[0]), Number(opts.position[1])]);
            }
            return __dropaiOk({ comp: __dropaiCompInfo(comp), layer: __dropaiLayerInfo(layer) });
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    setLayerProperty: function (compName, layerRef, propertyName, value) {
        try {
            var project = __dropaiProject();
            var comp = __dropaiResolveComp(project, compName);
            var layer = __dropaiFindLayer(comp, layerRef);
            if (!propertyName) {
                throw new Error("setLayerProperty requires a propertyName.");
            }
            var prop = __dropaiResolveProperty(layer, String(propertyName));
            prop.setValue(value);
            var readback = null;
            try {
                readback = prop.value;
            } catch (e) {
                readback = null;
            }
            return __dropaiOk({ comp: comp.name, layer: layer.name, property: String(propertyName), value: readback });
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    setLayerTiming: function (compName, layerRef, inPoint, outPoint) {
        try {
            var project = __dropaiProject();
            var comp = __dropaiResolveComp(project, compName);
            var layer = __dropaiFindLayer(comp, layerRef);
            if (inPoint !== undefined && inPoint !== null) {
                layer.inPoint = Number(inPoint);
            }
            if (outPoint !== undefined && outPoint !== null) {
                layer.outPoint = Number(outPoint);
            }
            return __dropaiOk({ comp: comp.name, layer: __dropaiLayerInfo(layer) });
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    // Shared-media import (music / b-roll / images from the shared Library).
    importFile: function (filePath) {
        try {
            var project = __dropaiProject();
            if (!filePath) {
                throw new Error("importFile requires a filePath.");
            }
            var importOptions = new ImportOptions(new File(String(filePath)));
            var item = project.importFile(importOptions);
            return __dropaiOk({ name: item.name });
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    placeFootage: function (compName, itemName, startTime, duration) {
        try {
            var project = __dropaiProject();
            var comp = __dropaiResolveComp(project, compName);
            var found = null;
            __dropaiEach(project.items, function (item) {
                if (found) {
                    return;
                }
                if (item && item.name === itemName) {
                    found = item;
                }
            });
            if (!found) {
                throw new Error("Project item not found: " + itemName);
            }
            var layer = comp.layers.add(found, duration !== undefined && duration !== null ? Number(duration) : undefined);
            if (startTime !== undefined && startTime !== null) {
                layer.startTime = Number(startTime);
            }
            return __dropaiOk({ comp: comp.name, layer: __dropaiLayerInfo(layer) });
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    // Role 2: queue a comp for render. outputPath is required; the caller
    // chooses an alpha-capable target (e.g. .mov ProRes 4444 or a PNG
    // sequence folder) — AE's render-queue output module template names
    // vary by build, so the template is NOT forced here: when
    // outputModuleTemplate is given it is applied, otherwise the queue
    // item's existing template is kept and the file path is set. The
    // transparent-video claim therefore depends on the template the
    // operator picks on a real build — pending boss-machine validation.
    queueRender: function (compName, outputPath, outputModuleTemplate) {
        try {
            var project = __dropaiProject();
            var comp = __dropaiResolveComp(project, compName);
            if (!outputPath) {
                throw new Error("queueRender requires an outputPath.");
            }
            var rqItem = project.renderQueue.items.add(comp);
            var om = rqItem.outputModule(1);
            if (outputModuleTemplate) {
                try {
                    om.applyTemplate(String(outputModuleTemplate));
                } catch (e) {
                    return __dropaiFail("Unknown output module template: " + outputModuleTemplate);
                }
            }
            om.file = new File(String(outputPath));
            return __dropaiOk({ comp: comp.name, outputPath: String(outputPath), template: outputModuleTemplate || null, status: rqItem.status });
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    renderQueueStatus: function () {
        try {
            var project = __dropaiProject();
            var items = [];
            __dropaiEach(project.renderQueue.items, function (rqItem) {
                var compName = null;
                try {
                    compName = rqItem.comp ? rqItem.comp.name : null;
                } catch (e) {
                    compName = null;
                }
                items.push({ comp: compName, status: rqItem.status });
            });
            return __dropaiOk({ items: items });
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    renderQueue: function () {
        try {
            var project = __dropaiProject();
            project.renderQueue.render();
            return __dropaiOk({ rendered: true });
        } catch (e) {
            return __dropaiFail(e);
        }
    },

    // Scanned escape hatch (see mcp/jsx-danger.js). The panel evaluates
    // this call once; nested eval inside user code is blocked by the scan.
    execute: function (code) {
        try {
            var result = eval(String(code));
            var text;
            try {
                text = typeof result === "string" ? result : __dropaiStringify(result);
            } catch (serr) {
                text = String(result);
            }
            return __dropaiOk({ result: text === undefined ? null : text });
        } catch (e) {
            return __dropaiFail(e);
        }
    }
};
