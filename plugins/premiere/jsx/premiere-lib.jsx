/* Drop AI - Premiere Pro ExtendScript library.
 *
 * Loaded once by the CEP panel (see CSXS/manifest.xml ScriptPath) so that
 * `__dropai.*` is available to evalScript() calls from js/main.js.
 *
 * EXTENDSCRIPT = ES3. Do NOT use any post-ES3 language features (the JSON
 * object does not exist in ExtendScript at all). This file is written in
 * strict ES3: var, plain functions, manual loops, and a hand-written
 * stringify replacement (__dropaiStringify, stringify only) defined below.
 *
 * CONTRACT: every function returns a JSON string and NEVER throws. An
 * uncaught exception inside evalScript returns an empty string and breaks
 * the message router in main.js, so each body is wrapped in try/catch.
 */

// ---------------------------------------------------------------------------
// Minimal stringify replacement (stringify only).
// Handles: objects, arrays, strings (with escaping), numbers, booleans, null.
// undefined/function values are skipped in objects and become null in arrays,
// matching the standard stringify behaviour.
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
        if (!Object.prototype.hasOwnProperty.call(value, k)) {
            continue;
        }
        v = value[k];
        s = __dropaiStringify(v);
        if (s !== undefined) {
            out.push(__dropaiQuoteString(k) + ":" + s);
        }
    }
    return "{" + out.join(",") + "}";
}

// ---------------------------------------------------------------------------
// Recursive project-item search (descends into bins).
// Returns the first non-bin item whose name matches, or null.
// ---------------------------------------------------------------------------
function __dropaiFindProjectItem(root, name) {
    var i, child, found, childCount;
    childCount = 0;
    try {
        childCount = root.children.numItems;
    } catch (e) {
        childCount = 0;
    }
    for (i = 0; i < childCount; i++) {
        child = root.children[i];
        if (String(child.name) === name) {
            var isBin = false;
            try {
                isBin = (typeof ProjectItemType !== "undefined") &&
                        (child.type === ProjectItemType.BIN);
            } catch (e2) {
                isBin = false;
            }
            if (!isBin) {
                return child;
            }
        }
        found = __dropaiFindProjectItem(child, name);
        if (found !== null) {
            return found;
        }
    }
    return null;
}

// Find a project item by its media path (normalized: backslashes to
// forward slashes, lowercased) — the path-based sibling of
// __dropaiFindProjectItem (which matches by name). Used after importFiles,
// which returns a BOOLEAN (not items), so the imported item must be found
// by walking the project tree (same pattern as the panel's dropaiFindItem).
function __dropaiFindItemByPath(root, fsName) {
    var needle = String(fsName).split("\\").join("/").toLowerCase();
    var i, child, found, childCount;
    childCount = 0;
    try {
        childCount = root.children.numItems;
    } catch (e) {
        childCount = 0;
    }
    for (i = 0; i < childCount; i++) {
        child = root.children[i];
        try {
            var mp = child.getMediaPath();
            if (mp && String(mp).split("\\").join("/").toLowerCase() === needle) {
                return child;
            }
        } catch (e2) {
            // Items without a media path (bins, sequences) — skip, recurse below.
        }
        found = __dropaiFindItemByPath(child, fsName);
        if (found !== null) {
            return found;
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Timeline clip search (video tracks only).
// Returns the first clip whose name matches, or null.
// ---------------------------------------------------------------------------
function __dropaiFindTimelineClip(seq, name) {
    var ti, ci, track, clips, clip;
    try {
        for (ti = 0; ti < seq.videoTracks.numTracks; ti++) {
            track = seq.videoTracks[ti];
            clips = track.clips;
            for (ci = 0; ci < clips.numItems; ci++) {
                clip = clips[ci];
                if (String(clip.name) === name) {
                    return clip;
                }
            }
        }
    } catch (e) {
        return null;
    }
    return null;
}

// ---------------------------------------------------------------------------
// Export-job state (Phase 3 — job-based AME export).
//
// A per-panel table of Adobe Media Encoder jobs, keyed by the job-ID string
// returned by app.encoder.encodeSequence(). Encoder events are bound once
// (via __dropaiEnsureEncoderEvents()) and update this table; the MCP server
// polls it through __dropai.getExportStatus().
//
// Verified API facts (see docs/EXPORT.md for sources):
//   - app.encoder.encodeSequence(sequence, outputPath, presetPath, workArea,
//     removeUponCompletion) returns a job-ID String, or 0 when unsuccessful.
//   - workArea: 0 = ENCODE_ENTIRE, 1 = ENCODE_IN_TO_OUT, 2 = ENCODE_WORK_AREA
//     (constants also live on app.encoder as app.encoder.ENCODE_*).
//   - Events are subscribed with app.encoder.bind(eventName, handler); known
//     event names: onEncoderJobQueued, onEncoderJobProgress,
//     onEncoderJobComplete, onEncoderJobError, onEncoderJobCanceled.
//   - The documented Encoder API has NO cancel/remove-job method.
// ---------------------------------------------------------------------------
var __dropaiExportJobs = {};
var __dropaiEncoderEventsBound = false;

// Premiere ticks per second (matches @drop-ai/common TICKS_PER_SECOND).
var __dropaiTicksPerSecond = 254016000000;

// ---------------------------------------------------------------------------
// Find a sequence by name (app.project.sequences is a flat index).
// ---------------------------------------------------------------------------
function __dropaiFindSequence(name) {
    var i, n = 0;
    try {
        n = app.project.sequences.numSequences;
    } catch (e) {
        return null;
    }
    for (i = 0; i < n; i++) {
        try {
            if (String(app.project.sequences[i].name) === name) {
                return app.project.sequences[i];
            }
        } catch (e2) {
            // skip unreadable entries
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Work-area constant for encodeSequence: prefer app.encoder.ENCODE_*, fall
// back to the documented integer values (0 = ENCODE_ENTIRE, 1 = ENCODE_IN_TO_OUT).
// ---------------------------------------------------------------------------
function __dropaiWorkAreaConstant(wantInToOut) {
    try {
        if (wantInToOut && typeof app.encoder.ENCODE_IN_TO_OUT !== "undefined") {
            return app.encoder.ENCODE_IN_TO_OUT;
        }
        if (!wantInToOut && typeof app.encoder.ENCODE_ENTIRE !== "undefined") {
            return app.encoder.ENCODE_ENTIRE;
        }
    } catch (e) {
        // fall through to the integer literals
    }
    return wantInToOut ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Encoder event dispatcher. Runs on host callbacks — NEVER throws.
// ---------------------------------------------------------------------------
function __dropaiExportHandler(event, jobId, detail) {
    try {
        var key = String(jobId);
        var job = __dropaiExportJobs[key];
        if (!job) {
            return;
        }
        if (event === "queued") {
            job.state = "queued";
        } else if (event === "progress") {
            job.state = "encoding";
            var pct = Number(detail);
            if (isFinite(pct)) {
                if (pct < 0) { pct = 0; }
                if (pct > 100) { pct = 100; }
                job.progress = pct;
            }
        } else if (event === "complete") {
            job.state = "done";
            job.progress = 100;
        } else if (event === "error") {
            job.state = "failed";
            job.note = (detail !== null && detail !== undefined) ? String(detail) : "";
        } else if (event === "canceled") {
            job.state = "cancelled";
        }
    } catch (e) {
        // Host callbacks must never throw back into Premiere.
    }
}

// ---------------------------------------------------------------------------
// Register the encoder callbacks once per panel lifetime. Feature-detects
// app.encoder.bind; returns true when the callbacks are (now) registered.
// ---------------------------------------------------------------------------
function __dropaiEnsureEncoderEvents() {
    if (__dropaiEncoderEventsBound) {
        return true;
    }
    try {
        if (!app.encoder || typeof app.encoder.bind !== "function") {
            return false;
        }
    } catch (e) {
        return false;
    }
    try {
        app.encoder.bind("onEncoderJobQueued",
            function (jobId) { __dropaiExportHandler("queued", jobId); });
        app.encoder.bind("onEncoderJobProgress",
            function (jobId, progress) { __dropaiExportHandler("progress", jobId, progress); });
        app.encoder.bind("onEncoderJobComplete",
            function (jobId) { __dropaiExportHandler("complete", jobId); });
        app.encoder.bind("onEncoderJobError",
            function (jobId, message) { __dropaiExportHandler("error", jobId, message); });
        app.encoder.bind("onEncoderJobCanceled",
            function (jobId) { __dropaiExportHandler("canceled", jobId); });
        __dropaiEncoderEventsBound = true;
        return true;
    } catch (e2) {
        return false;
    }
}

//---------------------------------------------------------------------------
// Add a video effect to a timeline clip via the QE DOM.
//
// The OFFICIAL ExtendScript DOM has no API for adding effects to clips —
// clip.components is read/mutate-existing-only. The QE (Quality Engineering)
// DOM is the only scriptable path; it is UNOFFICIAL (undocumented by Adobe,
// see knowledge/adobe-extendscript/premiere-api.md "Gotchas") but is the
// same mechanism production Premiere automation scripts use. This helper
// is strictly feature-detected: it never throws and reports qeAvailable:
// false when the host does not expose it, so callers can fail honestly
// instead of pretending the effect was applied.
//
// Mapping: ExtendScript track.clips[clipIndex] <-> qeTrack.getItemAt(clipIndex)
// (both enumerate the track in timeline order).
//---------------------------------------------------------------------------
function __dropaiAddEffectToClip(trackIndex, clipIndex, effectDisplayName) {
    var out = { qeAvailable: false, ok: false };
    try {
        try {
            if (typeof app.enableQE === "function") {
                app.enableQE();
            }
        } catch (e0) {
            // enableQE itself failed; fall through to the qe probe
        }
        if (typeof qe === "undefined" || !qe || !qe.project ||
                typeof qe.project.getActiveSequence !== "function") {
            return out;
        }
        out.qeAvailable = true;
        var qeSeq = qe.project.getActiveSequence();
        if (!qeSeq || typeof qeSeq.getVideoTrackAt !== "function") {
            out.error = "QE active sequence unavailable";
            return out;
        }
        var qeTrack = qeSeq.getVideoTrackAt(Number(trackIndex));
        if (!qeTrack || typeof qeTrack.getItemAt !== "function") {
            out.error = "QE video track " + trackIndex + " unavailable";
            return out;
        }
        var qeItem = qeTrack.getItemAt(Number(clipIndex));
        if (!qeItem || typeof qeItem.addVideoEffect !== "function") {
            out.error = "QE track item does not support addVideoEffect";
            return out;
        }
        var fx = null;
        try {
            fx = qe.project.getVideoEffectByName(String(effectDisplayName));
        } catch (e1) {
            fx = null;
        }
        if (!fx) {
            out.error = "effect not found: '" + effectDisplayName + "'" +
                " — check the exact name in the Effects panel (names are localized)";
            return out;
        }
        qeItem.addVideoEffect(fx);
        out.ok = true;
        return out;
    } catch (e) {
        out.qeAvailable = true;
        out.error = String(e);
        return out;
    }
}

//---------------------------------------------------------------------------
// Phase A foundations — track discipline, native MOGRT placement harness,
// and QE transition helpers (roadmap Phases A-B, reimplemented here from
// the roadmap descriptions — no AutoEdit code, templates, or assets).
//
// Design rules:
// - Nothing below throws to the caller. Internal helpers return result
//   objects; the __dropai methods wrap them in __dropaiStringify with a
//   try/catch that yields {error}. A placement that cannot be verified
//   is reported as an error, never claimed.
// - Track discipline: a track is "free from an insertion point onward"
//   only when every clip on it ends at or before that point. Locked
//   tracks count as busy when the lock state can be read; when it
//   cannot be read the track is assumed unlocked and the result says
//   so (lockCheck "unknown") — a placement error then surfaces
//   honestly instead of silently corrupting a locked track.
// - importMGT placement: ticks are ALWAYS a decimal string. A Number
//   lands the template at 0:00 (documented landmine). The call is
//   seq.importMGT(fsName, ticksString, videoTrackIndex, audioTrackIndex).
//   A null return is a friendly typed error, never a throw.
// - QE transition helpers are feature-detected (QE is unofficial):
//   qeAvailable false means "cannot do this on this build", never a
//   faked success. Transition name lookups are validated by a
//   non-empty name, because the lookup returns an object even for
//   unknown names and an unknown name is otherwise a silent no-op.
// - Named-bin creation is deliberately NOT done here: createBin/moveBin
//   behaviour must be confirmed on a real Premiere build before Drop AI
//   creates bins in a user's project. The discipline enforced here is
//   reuse-if-imported (find by media path, never blind re-import)
//   plus landed-clip verification. Bin creation is a documented
//   Phase C hardening item.
//---------------------------------------------------------------------------

// Clip end in ticks, or NaN when unreadable (caller treats NaN as busy).
function __dropaiClipEndTicks(clip) {
    try {
        if (clip.end && typeof clip.end.ticks !== "undefined") {
            return Number(clip.end.ticks);
        }
    } catch (e) {}
    return NaN;
}

// Lock probe. Returns {locked, lockCheck} where lockCheck is "api",
// "property", or "unknown" (unknown = assumed unlocked, said plainly).
function __dropaiTrackIsLocked(track) {
    try {
        if (typeof track.isLocked === "function") {
            return { locked: !!track.isLocked(), lockCheck: "api" };
        }
    } catch (e) {}
    try {
        if (typeof track.locked !== "undefined") {
            return { locked: !!track.locked, lockCheck: "property" };
        }
    } catch (e2) {}
    return { locked: false, lockCheck: "unknown" };
}

// Plain array of a track's clips (ExtendScript collections expose
// numItems + index access, not Array methods).
function __dropaiTrackClips(track) {
    var out = [], i, n = 0;
    try {
        n = track.clips.numItems;
    } catch (e) {
        return out;
    }
    for (i = 0; i < n; i++) {
        try {
            out.push(track.clips[i]);
        } catch (e2) {}
    }
    return out;
}

// Free-from-insertion rule: every clip ends at or before the insertion
// point, and the track is not locked. An unreadable clip end fails
// closed (track treated as busy) — never place blindly over unknown data.
function __dropaiTrackIsFreeFrom(track, insertionTicks) {
    var clips = __dropaiTrackClips(track), i, end;
    var lock = __dropaiTrackIsLocked(track);
    if (lock.locked) {
        return { free: false, lockCheck: lock.lockCheck };
    }
    for (i = 0; i < clips.length; i++) {
        end = __dropaiClipEndTicks(clips[i]);
        if (!(end <= insertionTicks)) {
            return { free: false, lockCheck: lock.lockCheck };
        }
    }
    return { free: true, lockCheck: lock.lockCheck };
}

// Topmost free track first (highest index). Returns the index, or -1.
function __dropaiFindFreeTrack(seq, trackType, insertionTicks) {
    var tracks, nTracks, ti, res;
    try {
        tracks = (trackType === "audio") ? seq.audioTracks : seq.videoTracks;
        nTracks = tracks.numTracks;
    } catch (e) {
        return -1;
    }
    for (ti = nTracks - 1; ti >= 0; ti--) {
        try {
            res = __dropaiTrackIsFreeFrom(tracks[ti], insertionTicks);
        } catch (e2) {
            res = { free: false };
        }
        if (res.free) {
            return ti;
        }
    }
    return -1;
}

// Best-effort QE track creation. The addTracks argument order
// (video, audio) is verified by count growth on the expected side:
// if the expected count did not grow, added is false and the caller
// falls back to the free-track scan. Never throws.
function __dropaiTryAddTrack(seq, trackType) {
    var out = { attempted: false, added: false, videoBefore: -1, videoAfter: -1, audioBefore: -1, audioAfter: -1, note: "" };
    var qeSeq = null, vBefore = -1, aBefore = -1, vAfter = -1, aAfter = -1;
    try {
        if (typeof app.enableQE === "function") {
            app.enableQE();
        }
    } catch (e0) {}
    try {
        if (typeof qe === "undefined" || !qe || !qe.project ||
                typeof qe.project.getActiveSequence !== "function") {
            return out;
        }
        qeSeq = qe.project.getActiveSequence();
        if (!qeSeq || typeof qeSeq.addTracks !== "function") {
            return out;
        }
        vBefore = seq.videoTracks.numTracks;
        aBefore = seq.audioTracks.numTracks;
        out.videoBefore = vBefore;
        out.audioBefore = aBefore;
        out.attempted = true;
        if (trackType === "audio") {
            qeSeq.addTracks(0, 1);
        } else {
            qeSeq.addTracks(1, 0);
        }
        vAfter = seq.videoTracks.numTracks;
        aAfter = seq.audioTracks.numTracks;
        out.videoAfter = vAfter;
        out.audioAfter = aAfter;
        if (trackType === "audio") {
            out.added = (aAfter > aBefore);
        } else {
            out.added = (vAfter > vBefore);
        }
        if (!out.added) {
            out.note = "QE addTracks ran but the expected track count did not grow — falling back to free-track scan";
        }
    } catch (e) {
        out.note = "QE addTracks failed: " + String(e);
    }
    return out;
}

// Locate a placed clip: (1) object identity (same convention as
// ensureLumetri's clip search), (2) exact start match topmost-first,
// (3) range containment topmost-first. Returns
// {trackIndex, clip, verification} or null.
function __dropaiFindClipByIdentity(seq, trackType, placedItem, insertionTicks) {
    var tracks, nTracks, ti, clips, ci, clip, start, end;
    try {
        tracks = (trackType === "audio") ? seq.audioTracks : seq.videoTracks;
        nTracks = tracks.numTracks;
    } catch (e) {
        return null;
    }
    for (ti = 0; ti < nTracks; ti++) {
        clips = __dropaiTrackClips(tracks[ti]);
        for (ci = 0; ci < clips.length; ci++) {
            if (clips[ci] === placedItem) {
                return { trackIndex: ti, clip: clips[ci], verification: "returned-item" };
            }
        }
    }
    for (ti = nTracks - 1; ti >= 0; ti--) {
        clips = __dropaiTrackClips(tracks[ti]);
        for (ci = 0; ci < clips.length; ci++) {
            clip = clips[ci];
            try {
                start = Number(clip.start.ticks);
            } catch (e2) {
                continue;
            }
            if (start === insertionTicks) {
                return { trackIndex: ti, clip: clip, verification: "exact-start" };
            }
        }
    }
    for (ti = nTracks - 1; ti >= 0; ti--) {
        clips = __dropaiTrackClips(tracks[ti]);
        for (ci = 0; ci < clips.length; ci++) {
            clip = clips[ci];
            try {
                start = Number(clip.start.ticks);
                end = Number(clip.end.ticks);
            } catch (e3) {
                continue;
            }
            if (start <= insertionTicks && insertionTicks < end) {
                return { trackIndex: ti, clip: clip, verification: "range" };
            }
        }
    }
    return null;
}

// Find a clip on one track by exact start ticks. Returns the clip or null.
function __dropaiFindClipOnTrackByStart(track, startTicks) {
    var clips = __dropaiTrackClips(track), i, s;
    for (i = 0; i < clips.length; i++) {
        try {
            s = Number(clips[i].start.ticks);
        } catch (e) {
            continue;
        }
        if (s === Number(startTicks)) {
            return clips[i];
        }
    }
    return null;
}

// Seconds -> decimal ticks string, or null for bad input.
function __dropaiSecToTicksString(sec) {
    var n = Number(sec);
    if (!isFinite(n) || n < 0) {
        return null;
    }
    return String(Math.round(n * __dropaiTicksPerSecond));
}

// Snap ticks to the frame grid at fps. Returns {ticks, snapped};
// fps missing/invalid means "skip snapping", never a guess.
function __dropaiSnapTicksToFrame(ticks, fps) {
    var f = Number(fps);
    var frameTicks, snapped;
    if (!isFinite(f) || f <= 0) {
        return { ticks: String(ticks), snapped: false };
    }
    frameTicks = __dropaiTicksPerSecond / f;
    snapped = Math.round(Number(ticks) / frameTicks) * frameTicks;
    return { ticks: String(Math.round(snapped)), snapped: true };
}

// ES3 string surgery (no JSON object in ExtendScript): replace ONLY the
// value of "field" inside a JSON wrapper string with the JSON-escaped new
// value. Returns the new string, or null when the field is absent or the
// value is not a parseable quoted string. On null the caller must SKIP
// the write — never corrupt the original value.
function __dropaiReplaceJsonStringField(wrapper, field, newValue) {
    var key, ki, i, ch, valStart, valEnd, out;
    key = "\"" + field + "\"";
    ki = wrapper.indexOf(key);
    if (ki < 0) {
        return null;
    }
    i = ki + key.length;
    while (i < wrapper.length && (wrapper.charAt(i) === " " || wrapper.charAt(i) === "\t" ||
            wrapper.charAt(i) === "\n" || wrapper.charAt(i) === "\r")) {
        i++;
    }
    if (wrapper.charAt(i) !== ":") {
        return null;
    }
    i++;
    while (i < wrapper.length && (wrapper.charAt(i) === " " || wrapper.charAt(i) === "\t" ||
            wrapper.charAt(i) === "\n" || wrapper.charAt(i) === "\r")) {
        i++;
    }
    if (wrapper.charAt(i) !== "\"") {
        return null;
    }
    valStart = i;
    i++;
    while (i < wrapper.length) {
        ch = wrapper.charAt(i);
        if (ch === "\\") {
            i += 2;
            continue;
        }
        if (ch === "\"") {
            break;
        }
        i++;
    }
    if (i >= wrapper.length) {
        return null;
    }
    valEnd = i;
    out = wrapper.substring(0, valStart) + __dropaiQuoteString(String(newValue)) +
        wrapper.substring(valEnd + 1);
    return out;
}

// MGT component lookup, feature-detected. Returns the component or null.
function __dropaiGetMgtComponent(clip) {
    var comp = null, i, comps, c;
    try {
        if (typeof clip.getMGTComponent === "function") {
            comp = clip.getMGTComponent();
            if (comp) {
                return comp;
            }
        }
    } catch (e) {}
    try {
        comps = clip.components;
        for (i = 0; i < comps.numItems; i++) {
            c = comps[i];
            try {
                if (typeof c.getParamForDisplayName === "function") {
                    return c;
                }
            } catch (e2) {}
            try {
                if (c.properties && typeof c.properties.getParamForDisplayName === "function") {
                    return c;
                }
            } catch (e3) {}
        }
    } catch (e4) {}
    return null;
}

// One MGT param by display name, or null. Tries the direct getter, the
// properties-collection getter, then a scan by displayName.
function __dropaiGetMgtParam(comp, displayName) {
    var param = null, props, i, p;
    try {
        if (typeof comp.getParamForDisplayName === "function") {
            param = comp.getParamForDisplayName(String(displayName));
            if (param) {
                return param;
            }
        }
    } catch (e) {}
    try {
        if (comp.properties && typeof comp.properties.getParamForDisplayName === "function") {
            param = comp.properties.getParamForDisplayName(String(displayName));
            if (param) {
                return param;
            }
        }
    } catch (e2) {}
    try {
        props = comp.properties;
        for (i = 0; i < props.numItems; i++) {
            p = props[i];
            try {
                if (String(p.displayName) === String(displayName)) {
                    return p;
                }
            } catch (e3) {}
        }
    } catch (e4) {}
    return null;
}

// Wrapper-preserving text writes, non-fatal by design: any failure
// degrades to partial/unavailable, never to a throw and never to a lost
// placement. textParams is a plain object {displayName: newText}.
// Returns {support: "ok"|"partial"|"unavailable", written: [...], errors: [...]}.
function __dropaiWriteMgtTextParams(clip, textParams) {
    var comp, written, errors, name, param, current, next, replaced, okAll;
    written = [];
    errors = [];
    okAll = true;
    if (textParams === null || textParams === undefined || typeof textParams !== "object") {
        return { support: "unavailable", written: written, errors: ["no text params given"] };
    }
    comp = __dropaiGetMgtComponent(clip);
    if (!comp) {
        return { support: "unavailable", written: written, errors: ["no MGT component API on this clip/build"] };
    }
    for (name in textParams) {
        if (!Object.prototype.hasOwnProperty.call(textParams, name)) {
            continue;
        }
        try {
            param = __dropaiGetMgtParam(comp, name);
            if (!param) {
                errors.push("param not found: " + name);
                okAll = false;
                continue;
            }
            try {
                current = param.getValue();
            } catch (e0) {
                current = null;
            }
            next = String(textParams[name]);
            if (typeof current === "string" && current.length > 0 && current.charAt(0) === "{" &&
                    current.indexOf("textEditValue") >= 0) {
                replaced = __dropaiReplaceJsonStringField(current, "textEditValue", next);
                if (replaced !== null) {
                    next = replaced;
                } else {
                    errors.push("wrapper parse failed, skipped param: " + name);
                    okAll = false;
                    continue;
                }
            }
            param.setValue(next, true);
            written.push(name);
        } catch (e) {
            errors.push("param " + name + ": " + String(e));
            okAll = false;
        }
    }
    if (written.length === 0) {
        return { support: "unavailable", written: written, errors: errors };
    }
    return { support: okAll ? "ok" : "partial", written: written, errors: errors };
}

// Native MOGRT placement core. opts (all optional):
//   preferredVideoTrack — index used when free at insertion (captions
//     reuse one track across pages); otherwise topmost-free wins.
//   audioTrackOverride — index used as-is (caption templates carry no
//     audio, so caption callers pass 0); otherwise first free audio
//     track, falling back to track 0 with audioTrackFallback true
//     (refusing every MOGRT whenever a voiceover spans the timeline
//     would break the common case for templates without audio; the
//     fallback is reported plainly and placement is still verified).
// Returns a result object (not a JSON string); __dropai methods wrap it.
function __dropaiPlaceMogrtCore(mogrtPath, ticksStr, opts) {
    var o = opts || {};
    var f, seq, ticks, insertion, addRes, vidIdx, audIdx, audioFallback, audioSource, placed, found, clipName, startTicks, endTicks, pref, prefTrack;
    try {
        f = new File(String(mogrtPath));
    } catch (e0) {
        return { error: "invalid MOGRT path: " + String(mogrtPath), code: "bad-path" };
    }
    try {
        if (!f.exists) {
            return { error: "file not found: " + String(mogrtPath), code: "file-not-found" };
        }
    } catch (e1) {
        return { error: "cannot stat MOGRT file: " + String(mogrtPath), code: "bad-path" };
    }
    if (!/\.mogrt$/i.test(String(mogrtPath))) {
        return { error: "not a .mogrt file: " + String(mogrtPath), code: "not-a-mogrt" };
    }
    try {
        seq = app.project.activeSequence;
    } catch (e2) {
        seq = null;
    }
    if (!seq) {
        return { error: "no active sequence", code: "no-active-sequence" };
    }
    ticks = String(ticksStr);
    insertion = Number(ticks);
    if (!isFinite(insertion) || insertion < 0 || !/^\d+$/.test(ticks)) {
        return { error: "bad position ticks (must be a decimal ticks string): " + ticks, code: "bad-ticks" };
    }
    if (typeof seq.importMGT !== "function") {
        return { error: "Sequence.importMGT is unavailable on this Premiere build — place the template from Essential Graphics by hand", code: "importMGT-unavailable" };
    }
    // Track selection: try to grow a new video track (QE, best-effort),
    // then take the preferred track when free, else the topmost track
    // free from the insertion point onward. Never an occupied track.
    addRes = __dropaiTryAddTrack(seq, "video");
    vidIdx = -1;
    // Null/undefined means "no preference" — NOT track 0 (Number(null)
    // is 0, which would wrongly prefer the bottom track).
    pref = (o.preferredVideoTrack === null || o.preferredVideoTrack === undefined)
        ? NaN : Number(o.preferredVideoTrack);
    if (isFinite(pref) && pref >= 0 && Math.floor(pref) === pref) {
        try {
            prefTrack = seq.videoTracks[pref];
            if (prefTrack && __dropaiTrackIsFreeFrom(prefTrack, insertion).free) {
                vidIdx = pref;
            }
        } catch (e3) {}
    }
    if (vidIdx < 0) {
        vidIdx = __dropaiFindFreeTrack(seq, "video", insertion);
    }
    if (vidIdx < 0) {
        return { error: "no free video track at this position — add a track or move the playhead past existing clips", code: "no-free-video-track", trackAdded: !!addRes.added };
    }
    audioFallback = false;
    audioSource = "free-track";
    if (typeof o.audioTrackOverride !== "undefined" && o.audioTrackOverride !== null) {
        audIdx = Number(o.audioTrackOverride);
        audioSource = "override";
    } else {
        audIdx = __dropaiFindFreeTrack(seq, "audio", insertion);
        if (audIdx < 0) {
            audIdx = 0;
            audioFallback = true;
            audioSource = "fallback-a1";
        }
    }
    try {
        placed = seq.importMGT(f.fsName, ticks, vidIdx, audIdx);
    } catch (e4) {
        return { error: "importMGT failed: " + String(e4), code: "importMGT-failed", track: vidIdx, trackAdded: !!addRes.added };
    }
    if (placed === null || placed === undefined) {
        return { error: "importMGT returned nothing — this template may need an After Effects runtime this build lacks", code: "importMGT-null", track: vidIdx, trackAdded: !!addRes.added };
    }
    found = __dropaiFindClipByIdentity(seq, "video", placed, insertion);
    if (!found) {
        return { error: "MOGRT placement could not be verified on the timeline — nothing was claimed as placed", code: "placement-not-verified", track: vidIdx, trackAdded: !!addRes.added };
    }
    try {
        clipName = String(found.clip.name);
    } catch (e5) {
        clipName = "";
    }
    try {
        startTicks = String(found.clip.start.ticks);
    } catch (e6) {
        startTicks = ticks;
    }
    try {
        endTicks = String(found.clip.end.ticks);
    } catch (e7) {
        endTicks = "";
    }
    return {
        ok: true,
        placed: true,
        assetKind: "mogrt",
        track: found.trackIndex,
        requestedTrack: vidIdx,
        trackAdded: !!addRes.added,
        audioTrack: audIdx,
        audioTrackFallback: audioFallback,
        audioTrackSource: audioSource,
        clipName: clipName,
        startTicks: startTicks,
        endTicks: endTicks,
        verification: found.verification
    };
}

// QE active sequence, or null when QE is unavailable. Never throws.
function __dropaiQeSequence() {
    try {
        if (typeof app.enableQE === "function") {
            app.enableQE();
        }
    } catch (e0) {}
    try {
        if (typeof qe === "undefined" || !qe || !qe.project ||
                typeof qe.project.getActiveSequence !== "function") {
            return null;
        }
        return qe.project.getActiveSequence();
    } catch (e1) {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Phase B — caption placement on top of the Phase A harness.
// Identity uses Drop AI's own param names (dropaiCaptionId /
// dropaiCaptionFmt) — never another tool's uuid/fmtVer names, so a user
// template from another tool cannot collide with Drop AI's identity.
// When the template does not define those params, identity lives only
// in the JS-side placement record and identitySupport reports
// "placement-only": the template change still needed is a Drop AI
// caption template defining those two text params. Nothing is faked.
// ---------------------------------------------------------------------------

// Frame-snap a placed clip's out-point, best-effort, verified by
// read-back. Tries the outPoint assignment first (the trim pattern the
// b-roll builder uses), then a direct end.ticks write. Returns
// {applied, method} where method is "outPoint", "end", or "none".
function __dropaiSnapClipOutPoint(clip, outTicksStr) {
    var outT, back;
    try {
        outT = new Time();
        outT.ticks = String(outTicksStr);
        clip.outPoint = outT;
        try {
            back = String(clip.outPoint.ticks);
        } catch (e0) {
            back = "";
        }
        if (back === String(outTicksStr)) {
            return { applied: true, method: "outPoint" };
        }
    } catch (e1) {}
    try {
        clip.end.ticks = String(outTicksStr);
        try {
            back = String(clip.end.ticks);
        } catch (e2) {
            back = "";
        }
        if (back === String(outTicksStr)) {
            return { applied: true, method: "end" };
        }
    } catch (e3) {}
    return { applied: false, method: "none" };
}

// Caption placement core. inSec/outSec are seconds; captionId is the
// caller-supplied page identity (pageKey); textParams carries the page
// text under the caller's text field plus any style params; formatVersion
// is Drop AI's own caption wire version; fps frame-snaps the out-point
// when valid, otherwise the raw out-point is used. opts:
// preferredVideoTrack (reuse one track across pages),
// audioTrackOverride (captions default 0 — templates carry no audio).
// Returns a result object (not a JSON string).
function __dropaiPlaceCaptionMogrtCore(templatePath, inSec, outSec, captionId, textParams, formatVersion, fps, opts) {
    var o = opts || {};
    var inTicks = __dropaiSecToTicksString(inSec);
    var outTicks = __dropaiSecToTicksString(outSec);
    if (inTicks === null || outTicks === null) {
        return { error: "bad caption time (want seconds): in=" + String(inSec) + " out=" + String(outSec), code: "bad-caption-time" };
    }
    var outSnapped = false;
    var snap = __dropaiSnapTicksToFrame(outTicks, fps);
    if (snap.snapped && Number(snap.ticks) > Number(inTicks)) {
        outTicks = snap.ticks;
        outSnapped = true;
    }
    var coreOpts = { preferredVideoTrack: o.preferredVideoTrack, audioTrackOverride: 0 };
    if (o.audioTrackOverride !== null && o.audioTrackOverride !== undefined) {
        coreOpts.audioTrackOverride = o.audioTrackOverride;
    }
    var placed = __dropaiPlaceMogrtCore(templatePath, inTicks, coreOpts);
    if (placed.error) {
        return placed;
    }
    // Re-find the placed clip for out-snap + param writes (core already
    // verified placement; if the re-find fails, placement still stands
    // and the shortfall is reported, never hidden).
    var clip = null, seq = null, track = null;
    try {
        seq = app.project.activeSequence;
        track = seq.videoTracks[placed.track];
        clip = __dropaiFindClipOnTrackByStart(track, placed.startTicks);
    } catch (e0) {
        clip = null;
    }
    var outSnap = { applied: false, method: "none" };
    var paramsSupport = { support: "unavailable", written: [], errors: ["placed clip not re-found for param writes"] };
    var identitySupport = "placement-only";
    var refreshed = false;
    if (clip) {
        outSnap = __dropaiSnapClipOutPoint(clip, outTicks);
        var allParams = {};
        var k;
        if (textParams) {
            for (k in textParams) {
                if (Object.prototype.hasOwnProperty.call(textParams, k)) {
                    allParams[k] = textParams[k];
                }
            }
        }
        allParams.dropaiCaptionId = String(captionId);
        allParams.dropaiCaptionFmt = String(formatVersion);
        paramsSupport = __dropaiWriteMgtTextParams(clip, allParams);
        var w = paramsSupport.written || [], wi;
        for (wi = 0; wi < w.length; wi++) {
            if (w[wi] === "dropaiCaptionId") {
                identitySupport = "template";
                break;
            }
        }
        try {
            if (typeof clip.refreshMedia === "function") {
                clip.refreshMedia();
                refreshed = true;
            }
        } catch (e1) {}
    }
    placed.captionId = String(captionId);
    placed.formatVersion = String(formatVersion);
    placed.inSec = Number(inSec);
    placed.outSec = Number(outSec);
    placed.outTicks = outTicks;
    placed.outSnapped = outSnapped;
    placed.outPointSnapped = outSnap.applied;
    placed.outPointMethod = outSnap.method;
    placed.identitySupport = identitySupport;
    placed.paramsSupport = paramsSupport;
    placed.refreshed = refreshed;
    return placed;
}

// Caption update core: rewrite params (incl. identity) on the clip at
// (trackIndex, startTicks); optionally re-snap the out-point. Returns a
// result object; clip-not-found is typed so the caller falls back to a
// fresh place instead of failing the whole render.
function __dropaiUpdateCaptionMogrtCore(trackIndex, startTicks, textParams, captionId, formatVersion, outSec, fps) {
    var seq = null, track = null, clip = null;
    try {
        seq = app.project.activeSequence;
    } catch (e0) {
        seq = null;
    }
    if (!seq) {
        return { error: "no active sequence", code: "no-active-sequence" };
    }
    try {
        track = seq.videoTracks[Number(trackIndex)];
    } catch (e1) {
        track = null;
    }
    if (!track) {
        return { error: "video track not found: " + trackIndex, code: "track-not-found" };
    }
    clip = __dropaiFindClipOnTrackByStart(track, startTicks);
    if (!clip) {
        return { error: "caption clip not found at track " + trackIndex + " start " + startTicks + " — it may have been moved or deleted", code: "clip-not-found" };
    }
    var outSnap = { applied: false, method: "none" };
    if (outSec !== null && outSec !== undefined) {
        var outTicks = __dropaiSecToTicksString(outSec);
        if (outTicks !== null) {
            var snap = __dropaiSnapTicksToFrame(outTicks, fps);
            if (snap.snapped && Number(snap.ticks) > Number(startTicks)) {
                outTicks = snap.ticks;
            }
            outSnap = __dropaiSnapClipOutPoint(clip, outTicks);
        }
    }
    var allParams = {};
    var k;
    if (textParams) {
        for (k in textParams) {
            if (Object.prototype.hasOwnProperty.call(textParams, k)) {
                allParams[k] = textParams[k];
            }
        }
    }
    if (captionId !== null && captionId !== undefined) {
        allParams.dropaiCaptionId = String(captionId);
    }
    if (formatVersion !== null && formatVersion !== undefined) {
        allParams.dropaiCaptionFmt = String(formatVersion);
    }
    var paramsSupport = __dropaiWriteMgtTextParams(clip, allParams);
    var identitySupport = "placement-only";
    var w = paramsSupport.written || [], wi;
    for (wi = 0; wi < w.length; wi++) {
        if (w[wi] === "dropaiCaptionId") {
            identitySupport = "template";
            break;
        }
    }
    var refreshed = false;
    try {
        if (typeof clip.refreshMedia === "function") {
            clip.refreshMedia();
            refreshed = true;
        }
    } catch (e2) {}
    var clipName = "";
    try {
        clipName = String(clip.name);
    } catch (e3) {}
    return {
        ok: true,
        updated: true,
        track: Number(trackIndex),
        clipName: clipName,
        startTicks: String(startTicks),
        identitySupport: identitySupport,
        paramsSupport: paramsSupport,
        outPointSnapped: outSnap.applied,
        outPointMethod: outSnap.method,
        refreshed: refreshed
    };
}

// DOM transition counter for a QE item, or null when unreadable.
function __dropaiQeTransitionCount(qeItem) {
    try {
        if (qeItem && qeItem.transitions && typeof qeItem.transitions.numItems !== "undefined") {
            return Number(qeItem.transitions.numItems);
        }
    } catch (e) {}
    return null;
}

// ---------------------------------------------------------------------------
// Phase B step 5 — preview-before-apply core (roadmap section 6.1 steps
// 4-5). Reimplemented from the roadmap's mechanism descriptions only:
// razor-split at every decision boundary, DISABLE cut spans for preview,
// delete ONLY the still-disabled spans on apply, ripple closed, relink
// A/V pairs. Zero disabled spans is an error, never a silent success.
//
// Drop AI's OWN cut-plan format (field names are Drop AI's, not copied
// from any other tool's decisions schema):
//   plan = {
//     scope: "full" | "in-out",      // default "full"
//     inPointSec: <number>,         // required when scope is "in-out"
//     segments: [{ id, startMs, endMs, action }],  // action: "cut" | "keep"
//     protectedRanges: [{ startMs, endMs }]        // explicit input, v1
//   }
// Time-base rule: segment and protected-range times are SCOPE times.
// For scope "full" they are timeline times. For scope "in-out" they are
// relative to the in-point and the core adds inPointSec to reach timeline
// time (the in/out offset rule from the roadmap).
//
// HONEST MECHANISM NOTES — read before claiming anything about preview:
// 1. PROTECTED RANGES ARE EXPLICIT INPUT IN V1. No keep-marker reader
//    exists in this repo (the only marker mentions are a comment in the
//    silence code), so v1 does NOT claim to read timeline keep markers.
//    Marker-reading is a follow-up; until then the caller passes the
//    protected ranges it wants honoured, and the core honours them.
// 2. DISABLE IS SPLIT + RUN-RECORD, with a native attempt. The repo's
//    QE probing covers tracks, items, transitions and effects — no
//    disable entry point was found in it, so this core does NOT claim
//    a QE disable it did not implement. Preview razor-splits at every
//    cut boundary and marks exactly the clips inside each cut span in
//    the run record; where a clip object itself exposes a writable
//    disabled flag (or a setDisabled function) that flag is set
//    best-effort and the per-span mechanism reports "native", otherwise
//    "run-record". Either way durations and positions are provably
//    unchanged by preview (splitting a clip does not move anything),
//    and the result says which mechanism was used. Wiring a real
//    Premiere disable entry point, if the boss's build exposes one,
//    is a follow-up — it must be probed on that build, not asserted
//    here. Consequence, stated plainly: on a build with no native
//    disable flag, preview marks the cut spans in the run record but
//    does NOT visually grey them out in the Premiere UI; the record
//    is the source of truth for toggle/apply/discard.
// 3. DISCARD RESTORES ENABLED STATE, NOT PRE-SPLIT BOUNDARIES. There
//    is no "unsplit" primitive, so discarding a preview re-enables
//    every preview-disabled span and deletes nothing, but the razor
//    splits made by preview remain (splits change clip count, never
//    durations or positions). Apply and discard both report this.
// 4. APPLY RIPPLES ALL UNLOCKED TRACKS, including tracks that held
//    no disabled clip, so overlays/captions after a cut do not drift.
//    Locked tracks are skipped and reported, never force-edited.
// ---------------------------------------------------------------------------

var __dropaiRoughcutRuns = {};
var __dropaiRoughcutSeq = 0;
var __dropaiRoughcutEPS = 0.001;

function __dropaiRoughcutIsArray(v) {
    return Object.prototype.toString.call(v) === "[object Array]";
}

function __dropaiRoughcutFinite(n) {
    return typeof n === "number" && isFinite(n);
}

// Seconds for one end of a clip, or NaN when unreadable.
function __dropaiRoughcutClipSec(clip, which) {
    try {
        var ticks = (which === "end") ? clip.end.ticks : clip.start.ticks;
        return parseFloat(ticks) / __dropaiTicksPerSecond;
    } catch (e) {
        return NaN;
    }
}

// All tracks of the sequence as {type, index, track} (video first).
function __dropaiRoughcutTracks(seq) {
    var out = [], ti, kinds, ki, tracks;
    kinds = [["video", seq.videoTracks], ["audio", seq.audioTracks]];
    for (ki = 0; ki < kinds.length; ki++) {
        tracks = kinds[ki][1];
        if (!tracks) {
            continue;
        }
        for (ti = 0; ti < tracks.numTracks; ti++) {
            try {
                out.push({ type: kinds[ki][0], index: ti, track: tracks[ti] });
            } catch (e) {}
        }
    }
    return out;
}

// Flat clip snapshot: [{type, index, name, startSec, endSec}] plus the
// timeline duration (max clip end) and total clip count.
function __dropaiRoughcutSnapshot(seq) {
    var tracks = __dropaiRoughcutTracks(seq), clips = [], ti, entry, list, ci;
    var duration = 0, count = 0, cs, ce;
    for (ti = 0; ti < tracks.length; ti++) {
        entry = tracks[ti];
        list = __dropaiTrackClips(entry.track);
        for (ci = 0; ci < list.length; ci++) {
            cs = __dropaiRoughcutClipSec(list[ci], "start");
            ce = __dropaiRoughcutClipSec(list[ci], "end");
            if (isNaN(cs) || isNaN(ce)) {
                continue;
            }
            clips.push({ type: entry.type, index: entry.index, name: String(list[ci].name), startSec: cs, endSec: ce });
            count++;
            if (ce > duration) {
                duration = ce;
            }
        }
    }
    return { clips: clips, durationSec: duration, clipCount: count };
}

// Best-effort native disable. Returns "native" only when a flag was
// actually written (and read back, where a flag exists); otherwise
// "run-record". Never throws, never claims more than it did.
function __dropaiRoughcutTrySetDisabled(clip, want) {
    try {
        if (typeof clip.setDisabled === "function") {
            clip.setDisabled(want);
            return "native";
        }
    } catch (e) {}
    try {
        if (typeof clip.disabled !== "undefined") {
            clip.disabled = want;
            if (clip.disabled === want) {
                return "native";
            }
        }
    } catch (e2) {}
    return "run-record";
}

// Public copy of one span (clip object references are never serialised).
function __dropaiRoughcutPublicSpan(span) {
    var tracks = [], i, t;
    for (i = 0; i < span.tracks.length; i++) {
        t = span.tracks[i];
        tracks.push({ type: t.type, index: t.index, clipName: t.clipName, startSec: t.startSec, endSec: t.endSec });
    }
    return {
        id: span.id, startMs: span.startMs, endMs: span.endMs,
        startSec: span.startSec, endSec: span.endSec,
        state: span.state, tracks: tracks, disableMechanism: span.disableMechanism
    };
}

// Public copy of a run (no clip references, no internal fields).
function __dropaiRoughcutPublicRun(run) {
    var spans = [], i;
    for (i = 0; i < run.spans.length; i++) {
        spans.push(__dropaiRoughcutPublicSpan(run.spans[i]));
    }
    return {
        runId: run.runId, state: run.state, scope: run.scope,
        inPointSec: run.inPointSec, spans: spans,
        protectedSkipped: run.protectedSkipped,
        disableMechanism: run.disableMechanism
    };
}

// Validate a cut plan. Returns {ok:true, scope, inPointSec, offsetMs,
// cuts, protected} or {ok:false, error, code}. cuts carry BOTH scope
// times (startMs/endMs) and timeline times (startSec/endSec).
function __dropaiRoughcutValidatePlan(plan) {
    var scope, inPointSec, offsetMs, segs, i, j, seg, id, cuts, keeps, prot, seen;
    if (!plan || typeof plan !== "object") {
        return { ok: false, error: "cut plan must be an object with a segments array", code: "bad-plan" };
    }
    scope = (plan.scope === undefined || plan.scope === null) ? "full" : String(plan.scope);
    if (scope !== "full" && scope !== "in-out") {
        return { ok: false, error: "scope must be \"full\" or \"in-out\", got \"" + scope + "\"", code: "bad-plan" };
    }
    inPointSec = 0;
    if (scope === "in-out") {
        if (!__dropaiRoughcutFinite(plan.inPointSec) || plan.inPointSec < 0) {
            return { ok: false, error: "in-out scope requires a finite inPointSec >= 0", code: "bad-plan" };
        }
        inPointSec = plan.inPointSec;
    }
    offsetMs = inPointSec * 1000;
    if (!__dropaiRoughcutIsArray(plan.segments)) {
        return { ok: false, error: "cut plan segments must be an array", code: "bad-plan" };
    }
    segs = plan.segments;
    cuts = [];
    keeps = [];
    seen = {};
    for (i = 0; i < segs.length; i++) {
        seg = segs[i];
        if (!seg || typeof seg !== "object") {
            return { ok: false, error: "segment " + i + " is not an object", code: "bad-plan" };
        }
        id = (seg.id === undefined || seg.id === null || String(seg.id).length === 0) ? ("seg-" + i) : String(seg.id);
        if (seen[id]) {
            return { ok: false, error: "duplicate segment id \"" + id + "\"", code: "bad-plan" };
        }
        seen[id] = true;
        if (!__dropaiRoughcutFinite(seg.startMs) || !__dropaiRoughcutFinite(seg.endMs) ||
            seg.endMs <= seg.startMs || seg.startMs < 0) {
            return { ok: false, error: "segment \"" + id + "\" has invalid startMs/endMs", code: "bad-plan" };
        }
        if (seg.action !== "cut" && seg.action !== "keep") {
            return { ok: false, error: "segment \"" + id + "\" action must be \"cut\" or \"keep\"", code: "bad-plan" };
        }
        var entry = {
            id: id, startMs: seg.startMs + offsetMs, endMs: seg.endMs + offsetMs,
            startSec: (seg.startMs + offsetMs) / 1000, endSec: (seg.endMs + offsetMs) / 1000
        };
        if (seg.action === "cut") {
            cuts.push(entry);
        } else {
            keeps.push(entry);
        }
    }
    for (i = 0; i < cuts.length; i++) {
        for (j = i + 1; j < cuts.length; j++) {
            if (cuts[i].startMs < cuts[j].endMs && cuts[j].startMs < cuts[i].endMs) {
                return { ok: false, error: "cut segments \"" + cuts[i].id + "\" and \"" + cuts[j].id + "\" overlap — merge them in the plan", code: "overlapping-cut-segments" };
            }
        }
        for (j = 0; j < keeps.length; j++) {
            if (cuts[i].startMs < keeps[j].endMs && keeps[j].startMs < cuts[i].endMs) {
                return { ok: false, error: "cut segment \"" + cuts[i].id + "\" overlaps a keep segment — a span cannot be both", code: "conflicting-segments" };
            }
        }
    }
    prot = [];
    if (plan.protectedRanges !== undefined && plan.protectedRanges !== null) {
        if (!__dropaiRoughcutIsArray(plan.protectedRanges)) {
            return { ok: false, error: "protectedRanges must be an array", code: "bad-plan" };
        }
        for (i = 0; i < plan.protectedRanges.length; i++) {
            var pr = plan.protectedRanges[i];
            if (!pr || !__dropaiRoughcutFinite(pr.startMs) || !__dropaiRoughcutFinite(pr.endMs) ||
                pr.endMs <= pr.startMs || pr.startMs < 0) {
                return { ok: false, error: "protected range " + i + " has invalid startMs/endMs", code: "bad-plan" };
            }
            prot.push({ startMs: pr.startMs + offsetMs, endMs: pr.endMs + offsetMs,
                startSec: (pr.startMs + offsetMs) / 1000, endSec: (pr.endMs + offsetMs) / 1000 });
        }
    }
    return { ok: true, scope: scope, inPointSec: inPointSec, offsetMs: offsetMs, cuts: cuts, protected: prot };
}

// Clips lying fully inside a span on unlocked tracks.
function __dropaiRoughcutSpanClips(tracks, span) {
    var out = [], ti, entry, list, ci, cs, ce, lock;
    for (ti = 0; ti < tracks.length; ti++) {
        entry = tracks[ti];
        lock = __dropaiTrackIsLocked(entry.track);
        if (lock.locked) {
            continue;
        }
        list = __dropaiTrackClips(entry.track);
        for (ci = 0; ci < list.length; ci++) {
            cs = __dropaiRoughcutClipSec(list[ci], "start");
            ce = __dropaiRoughcutClipSec(list[ci], "end");
            if (isNaN(cs) || isNaN(ce)) {
                continue;
            }
            if (cs >= span.startSec - __dropaiRoughcutEPS && ce <= span.endSec + __dropaiRoughcutEPS) {
                out.push({ type: entry.type, index: entry.index, clip: list[ci],
                    clipName: String(list[ci].name), startSec: cs, endSec: ce });
            }
        }
    }
    return out;
}

// Razor-split at a span's boundaries on every unlocked track (same
// feature-detected pattern as silenceRippleDelete: a boundary strictly
// inside a clip gets one razorClip call; failures are swallowed per clip
// because a later resolution check decides success, not the razor count).
function __dropaiRoughcutRazorSpan(tracks, span) {
    var razored = 0, ti, entry, list, ci, cs, ce, t, lock;
    var bounds = [span.startSec, span.endSec];
    var bi, b;
    for (bi = 0; bi < bounds.length; bi++) {
        b = bounds[bi];
        for (ti = 0; ti < tracks.length; ti++) {
            entry = tracks[ti];
            lock = __dropaiTrackIsLocked(entry.track);
            if (lock.locked) {
                continue;
            }
            if (typeof entry.track.razorClip !== "function") {
                continue;
            }
            list = __dropaiTrackClips(entry.track);
            for (ci = 0; ci < list.length; ci++) {
                cs = __dropaiRoughcutClipSec(list[ci], "start");
                ce = __dropaiRoughcutClipSec(list[ci], "end");
                if (isNaN(cs) || isNaN(ce)) {
                    continue;
                }
                if (b > cs + __dropaiRoughcutEPS && b < ce - __dropaiRoughcutEPS) {
                    try {
                        t = new Time();
                        t.ticks = String(Math.round(b * __dropaiTicksPerSecond));
                        entry.track.razorClip(list[ci], t);
                        razored++;
                    } catch (e) {}
                }
            }
        }
    }
    return razored;
}

// Locked-track report entries (unique by type+index).
function __dropaiRoughcutLockedList(tracks) {
    var out = [], ti, lock, k, found;
    for (ti = 0; ti < tracks.length; ti++) {
        lock = __dropaiTrackIsLocked(tracks[ti].track);
        if (!lock.locked) {
            continue;
        }
        found = false;
        for (k = 0; k < out.length; k++) {
            if (out[k].type === tracks[ti].type && out[k].index === tracks[ti].index) {
                found = true;
            }
        }
        if (!found) {
            out.push({ type: tracks[ti].type, index: tracks[ti].index });
        }
    }
    return out;
}

// Preview core. Returns a result object (not a JSON string).
function __dropaiRoughcutPreviewCore(plan) {
    var seq = app.project.activeSequence;
    if (!seq) {
        return { error: "no active sequence", code: "no-active-sequence" };
    }
    var v = __dropaiRoughcutValidatePlan(plan);
    if (!v.ok) {
        return { error: v.error, code: v.code };
    }
    var tracks = __dropaiRoughcutTracks(seq);
    if (tracks.length === 0) {
        return { error: "sequence has no tracks", code: "no-tracks" };
    }
    var before = __dropaiRoughcutSnapshot(seq);
    var lockedSkipped = __dropaiRoughcutLockedList(tracks);
    // Classify cuts against protected ranges (touching at an edge is
    // not an intersection — a cut ending exactly where protection
    // starts is still cuttable).
    var protectedSkipped = [], activeCuts = [], i, j, cut, hit;
    for (i = 0; i < v.cuts.length; i++) {
        cut = v.cuts[i];
        hit = false;
        for (j = 0; j < v.protected.length; j++) {
            if (cut.startMs < v.protected[j].endMs && v.protected[j].startMs < cut.endMs) {
                hit = true;
            }
        }
        if (hit) {
            protectedSkipped.push({ id: cut.id, startMs: cut.startMs, endMs: cut.endMs });
        } else {
            activeCuts.push(cut);
        }
    }
    if (activeCuts.length === 0) {
        return { error: "zero-change: no cut span would be disabled (no cuts in the plan, or every cut falls inside a protected range) — timeline unchanged", code: "zero-change", protectedSkipped: protectedSkipped };
    }
    // Feature detection up front, before touching anything: the probe
    // mirrors silenceRippleDelete (first track with a razorClip).
    var probeTrack = null, ti;
    for (ti = 0; ti < tracks.length; ti++) {
        if (!__dropaiTrackIsLocked(tracks[ti].track).locked) {
            probeTrack = tracks[ti].track;
            break;
        }
    }
    if (!probeTrack || typeof probeTrack.razorClip !== "function") {
        return { error: "Track.razorClip is not available in this Premiere version — cannot split clips for roughcut preview", code: "razor-unavailable" };
    }
    // Razor every active cut, then resolve each one to fully-inside
    // clips. A cut that resolves to no clip (empty timeline region, or
    // a razor that silently failed) is an error BEFORE any marking, so
    // a failed preview never leaves a half-marked run behind. The razor
    // splits themselves are non-destructive and remain — splitting
    // changes clip count, never durations or positions.
    var spans = [], unresolved = [], razored = 0, ci, entries, span, mech, nativeCount;
    for (i = 0; i < activeCuts.length; i++) {
        cut = activeCuts[i];
        razored += __dropaiRoughcutRazorSpan(tracks, cut);
        entries = __dropaiRoughcutSpanClips(tracks, cut);
        if (entries.length === 0) {
            unresolved.push({ id: cut.id, startMs: cut.startMs, endMs: cut.endMs });
            continue;
        }
        span = { id: cut.id, startMs: cut.startMs, endMs: cut.endMs,
            startSec: cut.startSec, endSec: cut.endSec, state: "disabled",
            tracks: [], clips: [], disableMechanism: "run-record" };
        nativeCount = 0;
        for (ci = 0; ci < entries.length; ci++) {
            mech = __dropaiRoughcutTrySetDisabled(entries[ci].clip, true);
            if (mech === "native") {
                nativeCount++;
            }
            span.tracks.push({ type: entries[ci].type, index: entries[ci].index,
                clipName: entries[ci].clipName, startSec: entries[ci].startSec, endSec: entries[ci].endSec });
            span.clips.push(entries[ci].clip);
        }
        if (nativeCount === entries.length) {
            span.disableMechanism = "native";
        } else if (nativeCount > 0) {
            span.disableMechanism = "mixed";
        } else {
            span.disableMechanism = "run-record";
        }
        spans.push(span);
    }
    if (unresolved.length > 0) {
        return { error: "preview could not resolve cut span(s) to timeline clips — no run was stored; razor splits made so far are non-destructive (durations unchanged)", code: "span-not-resolved", unresolved: unresolved };
    }
    if (spans.length === 0) {
        return { error: "zero-change: no cut span was disabled — timeline unchanged", code: "zero-change", protectedSkipped: protectedSkipped };
    }
    // Backup/run-record guard: an existing preview run is discarded
    // FIRST (its spans re-enabled unless the same clip object is also
    // disabled by the new run), with a held-discard report. Applied or
    // discarded runs never block a new preview.
    var heldDiscard = null, runId, oldRun, oi, os, oc, stillDisabled;
    for (runId in __dropaiRoughcutRuns) {
        if (!Object.prototype.hasOwnProperty.call(__dropaiRoughcutRuns, runId)) {
            continue;
        }
        oldRun = __dropaiRoughcutRuns[runId];
        if (oldRun.state === "preview") {
            for (oi = 0; oi < oldRun.spans.length; oi++) {
                os = oldRun.spans[oi];
                if (os.state !== "disabled") {
                    continue;
                }
                for (oc = 0; oc < os.clips.length; oc++) {
                    stillDisabled = false;
                    var ni, ns, nc;
                    for (ni = 0; ni < spans.length; ni++) {
                        ns = spans[ni];
                        for (nc = 0; nc < ns.clips.length; nc++) {
                            if (ns.clips[nc] === os.clips[oc]) {
                                stillDisabled = true;
                            }
                        }
                    }
                    if (!stillDisabled) {
                        __dropaiRoughcutTrySetDisabled(os.clips[oc], false);
                    }
                }
                os.state = "restored";
            }
            oldRun.state = "discarded";
            heldDiscard = { runId: oldRun.runId, spansDiscarded: oldRun.spans.length };
        }
    }
    __dropaiRoughcutSeq++;
    var newRunId = "roughcut-" + __dropaiRoughcutSeq;
    var runMechanism = "run-record", allNative = true, anyNative = false, mi;
    for (mi = 0; mi < spans.length; mi++) {
        if (spans[mi].disableMechanism === "native" || spans[mi].disableMechanism === "mixed") {
            anyNative = true;
        }
        if (spans[mi].disableMechanism !== "native") {
            allNative = false;
        }
    }
    if (allNative) {
        runMechanism = "native";
    } else if (anyNative) {
        runMechanism = "mixed";
    }
    var run = { runId: newRunId, state: "preview", scope: v.scope, inPointSec: v.inPointSec,
        spans: spans, protectedSkipped: protectedSkipped, disableMechanism: runMechanism };
    __dropaiRoughcutRuns[newRunId] = run;
    var after = __dropaiRoughcutSnapshot(seq);
    var disabledPublic = [], di;
    for (di = 0; di < spans.length; di++) {
        disabledPublic.push(__dropaiRoughcutPublicSpan(spans[di]));
    }
    return {
        ok: true, runId: newRunId, state: "preview", scope: v.scope, inPointSec: v.inPointSec,
        disabledSpans: disabledPublic, protectedSkipped: protectedSkipped,
        lockedTracksSkipped: lockedSkipped, heldDiscard: heldDiscard,
        clipsRazored: razored, disableMechanism: runMechanism,
        durationBeforeSec: before.durationSec, durationAfterSec: after.durationSec,
        clipsBefore: before.clipCount, clipsAfter: after.clipCount,
        note: (runMechanism === "run-record")
            ? "Preview is split + run-record on this build: cut spans are razor-split and marked disabled in the run record, but no native Premiere disable flag was available, so the spans are NOT visually disabled in the UI. Durations and positions are unchanged. Toggle/apply/discard read the run record."
            : "Preview disabled the cut spans (mechanism: " + runMechanism + "). Durations and positions are unchanged."
    };
}

// Toggle one preview-disabled span back to enabled. Returns a result object.
function __dropaiRoughcutToggleCore(runId, segmentId) {
    var run = __dropaiRoughcutRuns[String(runId)];
    if (!run) {
        return { error: "unknown roughcut run \"" + String(runId) + "\"", code: "run-not-found" };
    }
    if (run.state !== "preview") {
        return { error: "run \"" + run.runId + "\" is " + run.state + ", not in preview — only a preview run can be toggled", code: "run-not-preview" };
    }
    var i, span = null, remaining = 0, ci;
    for (i = 0; i < run.spans.length; i++) {
        if (run.spans[i].id === String(segmentId)) {
            span = run.spans[i];
        }
    }
    if (!span) {
        return { error: "segment \"" + String(segmentId) + "\" is not part of run \"" + run.runId + "\"", code: "span-not-found" };
    }
    if (span.state !== "disabled") {
        return { error: "segment \"" + span.id + "\" is already " + span.state + " — only a disabled span can be toggled back", code: "span-not-disabled" };
    }
    for (ci = 0; ci < span.clips.length; ci++) {
        __dropaiRoughcutTrySetDisabled(span.clips[ci], false);
    }
    span.state = "enabled";
    for (i = 0; i < run.spans.length; i++) {
        if (run.spans[i].state === "disabled") {
            remaining++;
        }
    }
    return { ok: true, runId: run.runId, segmentId: span.id, state: "enabled",
        disabledRemaining: remaining, span: __dropaiRoughcutPublicSpan(span) };
}

// Optional finishing crossfade via the existing QE clip-form path
// (same validation discipline as addAudioCrossfade: name must resolve,
// duration must be seconds.frames, success counted off the DOM counter).
// Crossfade failure never fails an apply — it is reported, not hidden.
function __dropaiRoughcutTryCrossfade(trackIndex, clipIndex, transitionName, durationSSFF) {
    var base = { track: trackIndex, clipIndex: clipIndex, applied: false, verified: false, reason: "" };
    if (!/^\d+\.\d+$/.test(String(durationSSFF))) {
        base.reason = "bad-duration-format";
        return base;
    }
    var qeSeq = __dropaiQeSequence();
    if (!qeSeq || typeof qeSeq.getAudioTrackAt !== "function") {
        base.reason = "qe-unavailable";
        return base;
    }
    var qeTrack = null, qeItem = null;
    try {
        qeTrack = qeSeq.getAudioTrackAt(Number(trackIndex));
        qeItem = qeTrack.getItemAt(Number(clipIndex));
    } catch (e) {
        base.reason = "qe-item-unavailable";
        return base;
    }
    if (!qeItem || typeof qeItem.addTransition !== "function") {
        base.reason = "qe-item-unavailable";
        return base;
    }
    var list = null, trans = null, count = 0, i, cand;
    try {
        if (typeof qe.project.getAudioTransitionList !== "function") {
            base.reason = "qe-unavailable";
            return base;
        }
        list = qe.project.getAudioTransitionList();
    } catch (e2) {
        base.reason = "qe-unavailable";
        return base;
    }
    try {
        count = (typeof list.length === "number") ? list.length : list.numItems;
    } catch (e3) {
        count = 0;
    }
    for (i = 0; i < count; i++) {
        try {
            cand = list[i];
            if (cand && String(cand.name) === String(transitionName)) {
                trans = cand;
                break;
            }
        } catch (e4) {}
    }
    if (!trans) {
        base.reason = "transition-not-found";
        return base;
    }
    var before = __dropaiQeTransitionCount(qeItem), after = null;
    try {
        qeItem.addTransition(trans, true, String(durationSSFF));
    } catch (e5) {
        base.reason = "addTransition failed: " + String(e5);
        return base;
    }
    after = __dropaiQeTransitionCount(qeItem);
    base.applied = true;
    base.verified = (before !== null && after !== null && after > before);
    base.transitionsBefore = before;
    base.transitionsAfter = after;
    if (!base.verified) {
        base.reason = "counter-unconfirmed";
    }
    return base;
}

// Apply core: delete ONLY still-disabled spans, ripple closed, relink
// A/V pairs. Returns a result object.
function __dropaiRoughcutApplyCore(runId, opts) {
    var run = __dropaiRoughcutRuns[String(runId)];
    if (!run) {
        return { error: "unknown roughcut run \"" + String(runId) + "\"", code: "run-not-found" };
    }
    if (run.state !== "preview") {
        return { error: "run \"" + run.runId + "\" is " + run.state + ", not in preview — only a preview run can be applied", code: "run-not-preview" };
    }
    var seq = app.project.activeSequence;
    if (!seq) {
        return { error: "no active sequence", code: "no-active-sequence" };
    }
    var disabled = [], kept = [], i, span;
    for (i = 0; i < run.spans.length; i++) {
        if (run.spans[i].state === "disabled") {
            disabled.push(run.spans[i]);
        } else if (run.spans[i].state === "enabled") {
            kept.push(run.spans[i]);
        }
    }
    if (disabled.length === 0) {
        return { error: "zero-change: every preview span was toggled back to enabled, so apply would delete nothing — timeline unchanged", code: "zero-change" };
    }
    var tracks = __dropaiRoughcutTracks(seq);
    // Feature probes BEFORE deleting anything: remove and move must
    // both exist, or the run is refused with the timeline untouched.
    var ci, ti, entry, list;
    for (i = 0; i < disabled.length; i++) {
        for (ci = 0; ci < disabled[i].clips.length; ci++) {
            if (typeof disabled[i].clips[ci].remove !== "function") {
                return { error: "TrackItem.remove is not available in this Premiere version — cannot delete preview spans", code: "remove-unavailable" };
            }
        }
    }
    for (ti = 0; ti < tracks.length; ti++) {
        entry = tracks[ti];
        if (__dropaiTrackIsLocked(entry.track).locked) {
            continue;
        }
        list = __dropaiTrackClips(entry.track);
        if (list.length > 0 && typeof list[0].move !== "function") {
            return { error: "TrackItem.move is not available in this Premiere version — cannot ripple the timeline closed", code: "move-unavailable" };
        }
    }
    var before = __dropaiRoughcutSnapshot(seq);
    // A/V pairs before apply, tracked by CLIP OBJECT identity (not by
    // name or time alone — preview splits leave same-named pieces at
    // different times, so time-matching would pair the wrong pieces
    // after the ripple). A video clip and an audio clip sharing start
    // and end are treated as a linked pair (greedy, by order).
    var pairsBefore = [], vi, ai, vLive = [], aLive = [], used = {};
    for (ti = 0; ti < tracks.length; ti++) {
        entry = tracks[ti];
        list = __dropaiTrackClips(entry.track);
        for (ci = 0; ci < list.length; ci++) {
            var liveEntry = { clip: list[ci], name: String(list[ci].name),
                startSec: __dropaiRoughcutClipSec(list[ci], "start"),
                endSec: __dropaiRoughcutClipSec(list[ci], "end") };
            if (isNaN(liveEntry.startSec) || isNaN(liveEntry.endSec)) {
                continue;
            }
            if (entry.type === "video") {
                vLive.push(liveEntry);
            } else {
                aLive.push(liveEntry);
            }
        }
    }
    for (vi = 0; vi < vLive.length; vi++) {
        for (ai = 0; ai < aLive.length; ai++) {
            if (used[ai]) {
                continue;
            }
            if (Math.abs(vLive[vi].startSec - aLive[ai].startSec) <= __dropaiRoughcutEPS &&
                Math.abs(vLive[vi].endSec - aLive[ai].endSec) <= __dropaiRoughcutEPS) {
                used[ai] = true;
                pairsBefore.push({ videoClip: vLive[vi].name, audioClip: aLive[ai].name,
                    videoObj: vLive[vi].clip, audioObj: aLive[ai].clip,
                    startSecBefore: vLive[vi].startSec, endSecBefore: vLive[vi].endSec });
                break;
            }
        }
    }
    // Process LAST span first so earlier positions stay valid.
    var ordered = [];
    for (i = 0; i < disabled.length; i++) {
        ordered.push(disabled[i]);
    }
    ordered.sort(function (a, b) { return b.startSec - a.startSec; });
    var removed = 0, shifted = 0, oi, gap, cs, ce;
    for (oi = 0; oi < ordered.length; oi++) {
        span = ordered[oi];
        gap = span.endSec - span.startSec;
        for (ti = 0; ti < tracks.length; ti++) {
            entry = tracks[ti];
            if (__dropaiTrackIsLocked(entry.track).locked) {
                continue;
            }
            list = __dropaiTrackClips(entry.track);
            for (ci = 0; ci < list.length; ci++) {
                cs = __dropaiRoughcutClipSec(list[ci], "start");
                ce = __dropaiRoughcutClipSec(list[ci], "end");
                if (isNaN(cs) || isNaN(ce)) {
                    continue;
                }
                if (cs >= span.startSec - __dropaiRoughcutEPS && ce <= span.endSec + __dropaiRoughcutEPS) {
                    try {
                        if (typeof list[ci].remove === "function") {
                            list[ci].remove();
                            removed++;
                        }
                    } catch (e) {}
                }
            }
            list = __dropaiTrackClips(entry.track);
            for (ci = 0; ci < list.length; ci++) {
                cs = __dropaiRoughcutClipSec(list[ci], "start");
                if (isNaN(cs)) {
                    continue;
                }
                if (cs >= span.endSec - __dropaiRoughcutEPS) {
                    try {
                        if (typeof list[ci].move === "function") {
                            list[ci].move(String(Math.round((cs - gap) * __dropaiTicksPerSecond)));
                            shifted++;
                        }
                    } catch (e2) {}
                }
            }
        }
    }
    var after = __dropaiRoughcutSnapshot(seq);
    var removedSec = 0, removedMs = 0;
    for (i = 0; i < disabled.length; i++) {
        removedSec += (disabled[i].endSec - disabled[i].startSec);
        removedMs += (disabled[i].endMs - disabled[i].startMs);
    }
    var durationCheck = Math.abs(after.durationSec - (before.durationSec - removedSec)) <= __dropaiRoughcutEPS;
    // Gap / overlap audit on the post-apply timeline, per track.
    var gaps = [], overlaps = [], trackKeys = {}, tk, tClips, si, prev, cur;
    for (i = 0; i < after.clips.length; i++) {
        tk = after.clips[i].type + ":" + after.clips[i].index;
        if (!trackKeys[tk]) {
            trackKeys[tk] = [];
        }
        trackKeys[tk].push(after.clips[i]);
    }
    for (tk in trackKeys) {
        if (!Object.prototype.hasOwnProperty.call(trackKeys, tk)) {
            continue;
        }
        tClips = trackKeys[tk];
        tClips.sort(function (a, b) { return a.startSec - b.startSec; });
        for (si = 1; si < tClips.length; si++) {
            prev = tClips[si - 1];
            cur = tClips[si];
            if (cur.startSec > prev.endSec + __dropaiRoughcutEPS) {
                gaps.push({ type: prev.type, index: prev.index, fromSec: prev.endSec, toSec: cur.startSec });
            } else if (cur.startSec < prev.endSec - __dropaiRoughcutEPS) {
                overlaps.push({ type: prev.type, index: prev.index, atSec: cur.startSec, overlapSec: prev.endSec - cur.startSec });
            }
        }
    }
    // Relink audit: each pre-apply pair whose clips SURVIVED the apply
    // (cut-span pieces were deleted by design and are not relinked)
    // must still have both halves at the same start and the same end.
    // Identity is by clip object, so shifted keep pieces are tracked
    // exactly instead of being re-matched by time.
    var relinkedPairs = [], pi, vCur, aCur, vS, vE, aS, aE;
    var pairsRemoved = 0;
    for (pi = 0; pi < pairsBefore.length; pi++) {
        vCur = null;
        aCur = null;
        for (ti = 0; ti < tracks.length; ti++) {
            entry = tracks[ti];
            list = __dropaiTrackClips(entry.track);
            for (ci = 0; ci < list.length; ci++) {
                if (list[ci] === pairsBefore[pi].videoObj) {
                    vCur = list[ci];
                }
                if (list[ci] === pairsBefore[pi].audioObj) {
                    aCur = list[ci];
                }
            }
        }
        if (!vCur || !aCur) {
            pairsRemoved++;
            continue;
        }
        vS = __dropaiRoughcutClipSec(vCur, "start");
        vE = __dropaiRoughcutClipSec(vCur, "end");
        aS = __dropaiRoughcutClipSec(aCur, "start");
        aE = __dropaiRoughcutClipSec(aCur, "end");
        relinkedPairs.push({
            videoClip: pairsBefore[pi].videoClip, audioClip: pairsBefore[pi].audioClip,
            startSecBefore: pairsBefore[pi].startSecBefore, startSec: vS,
            inSync: (Math.abs(vS - aS) <= __dropaiRoughcutEPS &&
                Math.abs(vE - aE) <= __dropaiRoughcutEPS)
        });
    }
    // Optional finishing crossfades (roadmap section 6.14): only via
    // the QE clip-form helper above, only at joins created by this
    // apply, and never fatal to the apply itself.
    var crossfades = [];
    var wantCross = opts && opts.crossfades === true;
    var crossName = (opts && opts.crossfadeName) ? String(opts.crossfadeName) : "Constant Power";
    var crossDur = (opts && opts.crossfadeDuration) ? String(opts.crossfadeDuration) : "0.04";
    if (wantCross) {
        var joinSec, removedBeforeJoin, q, curList, qeIdx;
        for (oi = 0; oi < disabled.length; oi++) {
            span = disabled[oi];
            removedBeforeJoin = 0;
            for (i = 0; i < disabled.length; i++) {
                if (disabled[i].endSec <= span.startSec + __dropaiRoughcutEPS && disabled[i] !== span) {
                    removedBeforeJoin += (disabled[i].endSec - disabled[i].startSec);
                }
            }
            joinSec = span.startSec - removedBeforeJoin;
            for (ti = 0; ti < tracks.length; ti++) {
                entry = tracks[ti];
                if (entry.type !== "audio") {
                    continue;
                }
                if (__dropaiTrackIsLocked(entry.track).locked) {
                    continue;
                }
                curList = __dropaiTrackClips(entry.track);
                for (qeIdx = 0; qeIdx + 1 < curList.length; qeIdx++) {
                    var endA = __dropaiRoughcutClipSec(curList[qeIdx], "end");
                    var startB = __dropaiRoughcutClipSec(curList[qeIdx + 1], "start");
                    if (Math.abs(endA - joinSec) <= __dropaiRoughcutEPS &&
                        Math.abs(startB - joinSec) <= __dropaiRoughcutEPS) {
                        var xf = __dropaiRoughcutTryCrossfade(entry.index, qeIdx, crossName, crossDur);
                        xf.joinSec = joinSec;
                        crossfades.push(xf);
                    }
                }
            }
        }
    }
    for (i = 0; i < disabled.length; i++) {
        disabled[i].state = "applied";
    }
    run.state = "applied";
    var appliedIds = [], keptIds = [];
    for (i = 0; i < disabled.length; i++) {
        appliedIds.push(disabled[i].id);
    }
    for (i = 0; i < kept.length; i++) {
        keptIds.push(kept[i].id);
    }
    return {
        ok: true, runId: run.runId, state: "applied",
        spansApplied: appliedIds, spansKept: keptIds,
        removedSec: removedSec, removedMs: removedMs,
        durationBeforeSec: before.durationSec, durationAfterSec: after.durationSec,
        durationCheck: durationCheck, gaps: gaps, overlaps: overlaps,
        relinkedPairs: relinkedPairs, avPairsRemoved: pairsRemoved, clipsRemoved: removed, clipsShifted: shifted,
        disabledSpansRemaining: 0, crossfades: crossfades,
        note: "Apply deleted only the still-disabled spans and rippled the timeline closed. Toggled-back spans were kept. Razor splits from preview remain as ordinary edit points."
    };
}

// Discard core: re-enable all preview-disabled spans, delete nothing.
function __dropaiRoughcutDiscardCore(runId) {
    var run = __dropaiRoughcutRuns[String(runId)];
    if (!run) {
        return { error: "unknown roughcut run \"" + String(runId) + "\"", code: "run-not-found" };
    }
    if (run.state !== "preview") {
        return { error: "run \"" + run.runId + "\" is " + run.state + ", not in preview — only a preview run can be discarded", code: "run-not-preview" };
    }
    var seq = app.project.activeSequence;
    if (!seq) {
        return { error: "no active sequence", code: "no-active-sequence" };
    }
    var before = __dropaiRoughcutSnapshot(seq);
    var restored = [], i, span, ci;
    for (i = 0; i < run.spans.length; i++) {
        span = run.spans[i];
        if (span.state !== "disabled") {
            continue;
        }
        for (ci = 0; ci < span.clips.length; ci++) {
            __dropaiRoughcutTrySetDisabled(span.clips[ci], false);
        }
        span.state = "restored";
        restored.push(span.id);
    }
    run.state = "discarded";
    var after = __dropaiRoughcutSnapshot(seq);
    var unchanged = (before.clipCount === after.clipCount &&
        Math.abs(before.durationSec - after.durationSec) <= __dropaiRoughcutEPS);
    if (unchanged) {
        for (i = 0; i < before.clips.length; i++) {
            var bc = before.clips[i], ac = after.clips[i];
            if (!ac || bc.name !== ac.name || Math.abs(bc.startSec - ac.startSec) > __dropaiRoughcutEPS ||
                Math.abs(bc.endSec - ac.endSec) > __dropaiRoughcutEPS) {
                unchanged = false;
            }
        }
    }
    return {
        ok: true, runId: run.runId, state: "discarded", restoredSpans: restored,
        clipsRemoved: 0, durationBeforeSec: before.durationSec, durationAfterSec: after.durationSec,
        timelineUnchanged: unchanged,
        note: "Discard re-enabled every preview-disabled span and deleted nothing. Razor splits made by preview remain as ordinary edit points (there is no unsplit primitive); durations and positions are unchanged."
    };
}

// ---------------------------------------------------------------------------
// Phase C helpers (roadmap sections 6.5-6.14, reimplemented from the
// roadmap descriptions). ES3 like the rest of this file. Every helper
// is feature-detected and never throws: a Premiere build that lacks a
// QE entry point, a keyframe API, or a writable clip name reports
// that honestly instead of faking the write.
//
// Live-Premiere caveats (all pending boss-machine validation):
// - The QE component/param accessors probed here (components scan,
//   setValueAtKey/addKey) are the documented ExtendScript ComponentParam
//   pattern; whether the boss's build exposes them on QE-added effects
//   must be confirmed there — the writers report keyframesApplied and
//   the method used, never a bare success.
// - Clip.name may be read-only on some builds: zoom/stack clips are
//   tracked by object identity in-session AND by name prefix when the
//   name write succeeds, so a failed name write degrades wipe to the
//   in-session store instead of silently losing track.
// ---------------------------------------------------------------------------

var __dropaiPhaseCZoomClips = [];
var __dropaiPhaseCStackClips = [];

function __dropaiPhaseCIsArray(v) {
    return Object.prototype.toString.call(v) === "[object Array]";
}

function __dropaiPhaseCFinite(n) {
    return typeof n === "number" && isFinite(n);
}

function __dropaiPhaseCTicks(sec) {
    return String(Math.round(Number(sec) * __dropaiTicksPerSecond));
}

function __dropaiPhaseCSec(ticks) {
    return Number(ticks) / __dropaiTicksPerSecond;
}

// Dedicated video track: grow a new top track via QE when possible,
// else the topmost track free from the insertion point onward. Never
// an occupied track. Returns {trackIndex, added} or {error, code}.
function __dropaiPhaseCDedicatedTrack(seq, insertionTicks) {
    var addRes = __dropaiTryAddTrack(seq, "video");
    if (addRes.added) {
        return { trackIndex: seq.videoTracks.numTracks - 1, added: true };
    }
    var idx = __dropaiFindFreeTrack(seq, "video", insertionTicks);
    if (idx >= 0) {
        return { trackIndex: idx, added: false };
    }
    return { error: "no free video track at this position and no track could be added — add a track or move the playhead past existing clips", code: "no-free-video-track" };
}

// Resolve an adjustment-layer project item: a caller-supplied item name
// wins; otherwise a donor project file is imported (reuse-if-imported)
// and the item named "Adjustment Layer" (or the supplied name) is used.
// No donor project ships in this repo (a real .prproj cannot be built
// on this VM); see plugins/premiere/donor/README.md for how to build
// one. Returns {item} or {error, code}.
function __dropaiPhaseCAdjustmentItem(donorPath, adjustmentClipName) {
    var root = app.project.rootItem, item = null, f = null, okImp = false, i, child, nm;
    try {
        if (adjustmentClipName) {
            item = __dropaiFindProjectItem(root, String(adjustmentClipName));
            if (item) {
                return { item: item, source: "project-item" };
            }
        }
        if (!donorPath) {
            return { error: "no adjustment-layer source: pass donorPath (a project containing an adjustment layer) or adjustmentClipName (an item already in the project)", code: "no-adjustment-source" };
        }
        f = new File(String(donorPath));
        if (!f.exists) {
            return { error: "donor project not found: " + String(donorPath), code: "donor-not-found" };
        }
        // Importing a donor project brings its items (including the
        // adjustment layer) into this project; the layer itself is then
        // found BY NAME, never assumed to be the imported file's item.
        try {
            okImp = app.project.importFiles([f.fsName]);
        } catch (e0) {
            okImp = false;
        }
        if (!okImp) {
            return { error: "donor project import failed: " + String(donorPath), code: "donor-import-failed" };
        }
        var want = adjustmentClipName ? String(adjustmentClipName) : "Adjustment Layer";
        item = __dropaiFindProjectItem(root, want);
        if (item) {
            return { item: item, source: "donor" };
        }
        return { error: "donor project imported but no adjustment-layer item named \"" + want + "\" was found in it", code: "donor-no-layer" };
    } catch (e) {
        return { error: String(e), code: "adjustment-resolve-failed" };
    }
}

// Import a media file with reuse-if-imported, or return {error}.
function __dropaiPhaseCImportReuse(mediaPath) {
    var f = null, item = null, okImp = false;
    try {
        f = new File(String(mediaPath));
        if (!f.exists) {
            return { error: "file not found: " + String(mediaPath), code: "file-not-found" };
        }
        item = __dropaiFindItemByPath(app.project.rootItem, f.fsName);
        if (item) {
            return { item: item, imported: false };
        }
        try {
            okImp = app.project.importFiles([f.fsName]);
        } catch (e0) {
            okImp = false;
        }
        if (!okImp) {
            return { error: "import failed: " + String(mediaPath), code: "import-failed" };
        }
        item = __dropaiFindItemByPath(app.project.rootItem, f.fsName);
        if (!item) {
            return { error: "imported item not found in project: " + String(mediaPath), code: "import-not-found" };
        }
        return { item: item, imported: true };
    } catch (e) {
        return { error: String(e), code: "import-failed" };
    }
}

// Insert a project item on one video track at a Time, then locate the
// placed clip by exact start ticks. Returns {clip, clipIndex} or {error}.
function __dropaiPhaseCInsertOnTrack(seq, trackIndex, item, timeTicks) {
    var track = null, t = null, clips = [], i, found = null, foundIdx = -1;
    try {
        track = seq.videoTracks[Number(trackIndex)];
        if (!track) {
            return { error: "video track not found: " + trackIndex, code: "track-not-found" };
        }
        if (typeof track.insertClip !== "function") {
            return { error: "track insertClip is not available on this build", code: "insert-unavailable" };
        }
        t = new Time();
        t.ticks = String(timeTicks);
        track.insertClip(item, t);
        clips = __dropaiTrackClips(track);
        for (i = 0; i < clips.length; i++) {
            try {
                if (Number(clips[i].start.ticks) === Number(timeTicks)) {
                    found = clips[i];
                    foundIdx = i;
                    break;
                }
            } catch (e0) {}
        }
        if (!found) {
            return { error: "inserted clip could not be verified on the timeline at " + String(timeTicks), code: "placement-not-verified" };
        }
        return { clip: found, clipIndex: foundIdx, track: track };
    } catch (e) {
        return { error: String(e), code: "insert-failed" };
    }
}

// Find an effect component + one of its params on an ExtendScript clip.
// Tries the properties-collection getter, then a scan by displayName.
// Returns {component, param} or {component: null, param: null, reason}.
function __dropaiPhaseCFindParam(clip, effectNames, propertyName) {
    var comps = null, i, j, comp = null, props = null, p = null, found = null;
    try {
        comps = clip.components;
        for (i = 0; i < comps.numItems; i++) {
            comp = comps[i];
            try {
                if (effectNames.indexOf(String(comp.displayName)) >= 0) {
                    found = comp;
                    break;
                }
            } catch (e0) {}
        }
    } catch (e1) {
        return { component: null, param: null, reason: "components-unreadable" };
    }
    if (!found) {
        return { component: null, param: null, reason: "effect-not-found" };
    }
    try {
        if (typeof found.getParamForDisplayName === "function") {
            p = found.getParamForDisplayName(String(propertyName));
            if (p) {
                return { component: found, param: p };
            }
        }
    } catch (e2) {}
    try {
        props = found.properties;
        for (j = 0; j < props.numItems; j++) {
            p = props[j];
            try {
                if (String(p.displayName) === String(propertyName)) {
                    return { component: found, param: p };
                }
            } catch (e3) {}
        }
    } catch (e4) {}
    return { component: found, param: null, reason: "param-not-found" };
}

// Static param write with readback. Returns {written, readback, method, reason}.
function __dropaiPhaseCWriteParamValue(clip, effectNames, propertyName, value) {
    var found = __dropaiPhaseCFindParam(clip, effectNames, propertyName);
    if (!found.param) {
        return { written: false, readback: null, method: "none", reason: found.reason };
    }
    var param = found.param, back = null;
    try {
        param.setValue(value);
    } catch (e0) {
        try {
            param.setValue(value, true);
        } catch (e1) {
            return { written: false, readback: null, method: "none", reason: "setValue failed: " + String(e1) };
        }
    }
    try {
        back = param.getValue();
    } catch (e2) {
        back = null;
    }
    return { written: true, readback: back, method: "setValue", reason: "" };
}

// Keyframe writes for one param. keys: [{timeSec, value}]. When the
// build exposes setValueAtKey the keys land as keyframes; otherwise the
// write is reported, never faked. Returns {written, method, reason, readback}.
function __dropaiPhaseCWriteParamKeyframes(clip, effectNames, propertyName, keys) {
    var found = __dropaiPhaseCFindParam(clip, effectNames, propertyName);
    if (!found.param) {
        return { written: 0, method: "none", reason: found.reason, readback: null };
    }
    var param = found.param, written = 0, method = "none", k, t = null, back = null, usedAddKey = false;
    for (k = 0; k < keys.length; k++) {
        try {
            t = new Time();
            t.ticks = __dropaiPhaseCTicks(keys[k].timeSec);
        } catch (e0) {
            continue;
        }
        var done = false;
        try {
            if (typeof param.setValueAtKey === "function") {
                param.setValueAtKey(t, keys[k].value);
                method = "setValueAtKey";
                done = true;
            }
        } catch (e1) {}
        if (!done) {
            try {
                if (typeof param.addKey === "function") {
                    param.addKey(t);
                    usedAddKey = true;
                    try {
                        param.setValue(keys[k].value);
                    } catch (e2) {}
                    method = "addKey+setValue";
                    done = true;
                }
            } catch (e3) {}
        }
        if (done) {
            written++;
        } else {
            return { written: written, method: method, reason: "keyframe-api-unavailable", readback: null };
        }
    }
    if (usedAddKey && method === "addKey+setValue") {
        method = "addKey+setValue";
    }
    try {
        back = param.getValue();
    } catch (e4) {
        back = null;
    }
    return { written: written, method: method, reason: "", readback: back };
}

// Sample Transform Scale keyframes for a zoom moment (same shape as
// the JS-side zoomKeyframes in plugins/premiere/mcp/zooms.js).
function __dropaiPhaseCZoomKeys(startSec, endSec, peakScale, easing) {
    var dur = endSec - startSec, ramp = dur * 0.25;
    if (ramp > 0.5) {
        ramp = 0.5;
    }
    return [
        { timeSec: startSec, value: 100 },
        { timeSec: startSec + ramp, value: peakScale },
        { timeSec: endSec - ramp, value: peakScale },
        { timeSec: endSec, value: 100 }
    ];
}

// Remove stored + name-prefixed zoom/stack clips from a clip store.
// store: array of {clip}; prefix: name prefix. Returns removed count.
function __dropaiPhaseCWipeClips(store, prefix) {
    var removed = 0, i, entry;
    for (i = 0; i < store.length; i++) {
        entry = store[i];
        try {
            if (entry && entry.clip && typeof entry.clip.remove === "function") {
                entry.clip.remove();
                removed++;
            }
        } catch (e0) {}
    }
    store.length = 0;
    return removed;
}

// Remove clips whose name starts with prefix from all unlocked video
// tracks of seq. Returns removed count.
function __dropaiPhaseCWipeByName(seq, prefix) {
    var removed = 0, ti, track, clips, i, clip, nm;
    if (!seq) {
        return 0;
    }
    for (ti = 0; ti < seq.videoTracks.numTracks; ti++) {
        try {
            track = seq.videoTracks[ti];
            if (__dropaiTrackIsLocked(track).locked) {
                continue;
            }
            clips = __dropaiTrackClips(track);
            for (i = 0; i < clips.length; i++) {
                clip = clips[i];
                try {
                    nm = String(clip.name);
                } catch (e0) {
                    continue;
                }
                if (nm.indexOf(prefix) === 0) {
                    try {
                        if (typeof clip.remove === "function") {
                            clip.remove();
                            removed++;
                        }
                    } catch (e1) {}
                }
            }
        } catch (e2) {}
    }
    return removed;
}

// Try to name a clip (best-effort: name may be read-only). Returns true
// when the read-back matches.
function __dropaiPhaseCTryName(clip, name) {
    try {
        clip.name = String(name);
        return String(clip.name) === String(name);
    } catch (e) {
        return false;
    }
}

// Sequence frame size via getSettings, or nulls when unreadable.
function __dropaiPhaseCSeqSize(seq) {
    var w = null, h = null;
    try {
        var st = seq.getSettings();
        if (st) {
            if (typeof st.videoFrameWidth !== "undefined") {
                w = Number(st.videoFrameWidth);
            }
            if (typeof st.videoFrameHeight !== "undefined") {
                h = Number(st.videoFrameHeight);
            }
        }
    } catch (e) {}
    return { width: w, height: h };
}

// ---------------------------------------------------------------------------
// Public API. Called from the CEP panel via csInterface.evalScript() as e.g.
//   __dropai.getProjectInfo()
// Each function returns a JSON string; on failure: {"error": "..."}.
// ---------------------------------------------------------------------------
var __dropai = {

    ping: function () {
        try {
            return __dropaiStringify({ version: String(app.version) });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    getProjectInfo: function () {
        try {
            var seqs = [];
            var i;
            var n = app.project.sequences.numSequences;
            for (i = 0; i < n; i++) {
                seqs.push({ name: String(app.project.sequences[i].name) });
            }
            var p = "";
            try {
                p = app.project.path ? String(app.project.path) : "";
            } catch (e0) {
                p = "";
            }
            return __dropaiStringify({
                name: String(app.project.name),
                path: p,
                sequences: seqs
            });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    getActiveSequenceInfo: function () {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence" });
            }
            return __dropaiStringify({
                name: String(seq.name),
                timebase: String(seq.timebase),
                durationTicks: String(seq.end.ticks),
                videoTracks: seq.videoTracks.numTracks,
                audioTracks: seq.audioTracks.numTracks
            });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    listTimelineClips: function () {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence" });
            }
            var tracks = [];
            var ti, ci, track, clips, clip, arr;
            for (ti = 0; ti < seq.videoTracks.numTracks; ti++) {
                track = seq.videoTracks[ti];
                arr = [];
                clips = track.clips;
                for (ci = 0; ci < clips.numItems; ci++) {
                    clip = clips[ci];
                    arr.push({
                        name: String(clip.name),
                        startTicks: String(clip.start.ticks),
                        endTicks: String(clip.end.ticks),
                        inTicks: String(clip.inPoint.ticks),
                        outTicks: String(clip.outPoint.ticks)
                    });
                }
                tracks.push({ type: "video", index: ti, clips: arr });
            }
            for (ti = 0; ti < seq.audioTracks.numTracks; ti++) {
                track = seq.audioTracks[ti];
                arr = [];
                clips = track.clips;
                for (ci = 0; ci < clips.numItems; ci++) {
                    clip = clips[ci];
                    arr.push({
                        name: String(clip.name),
                        startTicks: String(clip.start.ticks),
                        endTicks: String(clip.end.ticks),
                        inTicks: String(clip.inPoint.ticks),
                        outTicks: String(clip.outPoint.ticks)
                    });
                }
                tracks.push({ type: "audio", index: ti, clips: arr });
            }
            return __dropaiStringify({ tracks: tracks });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    importMedia: function (paths) {
        try {
            app.project.importFiles(paths);
            return __dropaiStringify({ imported: paths.length, errors: [] });
        } catch (e) {
            return __dropaiStringify({ imported: 0, errors: [String(e)] });
        }
    },

    insertClip: function (clipName, trackType, trackIndex, positionTicks) {
        try {
            var item = __dropaiFindProjectItem(app.project.rootItem, String(clipName));
            if (item === null) {
                return __dropaiStringify({ error: "clip not found: " + clipName });
            }
            // MOGRT guard — this is the choke point for every insertClip
            // caller (panel generic path, MCP timeline tool). File-inserting
            // a template produces an export-unsafe instance (proven
            // 2026-10-22: export dies at frame 0). Templates go through
            // __dropai.placeMogrt (native importMGT) instead. getMediaPath
            // may throw for non-file items; only a positive .mogrt match
            // refuses — an unreadable path cannot prove it is a template.
            try {
                var mp = item.getMediaPath();
                if (mp && /\.mogrt$/i.test(String(mp))) {
                    return __dropaiStringify({ error: "refusing to file-insert a MOGRT (" + clipName + ") — place it with __dropai.placeMogrt (native importMGT) instead; file-inserted MOGRTs break export at frame 0" });
                }
            } catch (eGuard) {}
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence" });
            }
            var ticks = String(positionTicks);
            // FEATURE DETECTION for the insert API:
            //   Modern Premiere (Sequence.insertClip exists): call
            //       seq.insertClip(projectItem, timeTicksString)
            //   which inserts the item at the given tick position on the
            //   sequence's targeted tracks.
            //   Older Premiere: Sequence.insertClip does not exist, so fall
            //   back to the per-track API:
            //       track.insertClip(projectItem, ticksString)
            //   on the explicitly requested video/audio track object.
            var hasSeqInsert = false;
            try {
                hasSeqInsert = (typeof seq.insertClip === "function");
            } catch (e0) {
                hasSeqInsert = false;
            }
            if (hasSeqInsert) {
                seq.insertClip(item, ticks);
            } else {
                var track = (String(trackType) === "audio")
                    ? seq.audioTracks[Number(trackIndex)]
                    : seq.videoTracks[Number(trackIndex)];
                if (!track) {
                    return __dropaiStringify({
                        error: "track not found: " + trackType + " " + trackIndex
                    });
                }
                track.insertClip(item, ticks);
            }
            return __dropaiStringify({ ok: true, clipName: String(clipName) });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    applyLut: function (clipName, lookName) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence" });
            }
            var clip = __dropaiFindTimelineClip(seq, String(clipName));
            if (clip === null) {
                return __dropaiStringify({ error: "clip not found: " + clipName });
            }
            // Find the Lumetri Color effect on the clip.
            var lumetri = null;
            var i, comp;
            var comps = clip.components;
            for (i = 0; i < comps.numItems; i++) {
                comp = comps[i];
                if (String(comp.displayName) === "Lumetri Color") {
                    lumetri = comp;
                    break;
                }
            }
            if (lumetri === null) {
                return __dropaiStringify({
                    error: "clip '" + clipName + "' has no Lumetri Color effect — apply it once in Premiere, then retry"
                });
            }
            // Find the Look property on the Lumetri effect.
            var lookProp = null;
            var p;
            var props = lumetri.properties;
            for (i = 0; i < props.numItems; i++) {
                p = props[i];
                if (/look/i.test(String(p.displayName))) {
                    lookProp = p;
                    break;
                }
            }
            var applied = false;
            var note;
            if (lookProp !== null) {
                try {
                    lookProp.setValue(String(lookName), true);
                    applied = true;
                    note = "Look property set to the installed LUT name";
                } catch (e2) {
                    note = "found the Look property but failed to set it: " + String(e2);
                }
            } else {
                note = "Lumetri Color is present but no Look property was found — apply the LUT manually from the Creative > Look dropdown";
            }
            return __dropaiStringify({
                clipFound: true,
                lumetriFound: true,
                lookApplied: applied,
                lookName: String(lookName),
                note: note
            });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Playhead position in ticks (decimal string).
    getPlayheadTicks: function () {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence" });
            }
            return __dropaiStringify({ ticks: String(seq.getPlayerPosition().ticks) });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Audio clips of the active sequence with their source media paths and
    // timeline mapping — the input for silence detection / transcription.
    // {sources: [{trackIndex, clipName, mediaPath, startSec, inPointSec, durationSec}]}
    getAudioClipSources: function () {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence" });
            }
            var TPS = __dropaiTicksPerSecond;
            var sources = [];
            var ti, ci, track, clip, mp, startTicks, endTicks;
            for (ti = 0; ti < seq.audioTracks.numTracks; ti++) {
                track = seq.audioTracks[ti];
                for (ci = 0; ci < track.clips.numItems; ci++) {
                    clip = track.clips[ci];
                    mp = "";
                    try {
                        mp = String(clip.projectItem.getMediaPath() || "");
                    } catch (e0) {
                        mp = "";
                    }
                    startTicks = parseFloat(clip.start.ticks);
                    endTicks = parseFloat(clip.end.ticks);
                    sources.push({
                        trackIndex: ti,
                        clipName: String(clip.name),
                        mediaPath: mp,
                        startSec: startTicks / TPS,
                        inPointSec: parseFloat(clip.inPoint.ticks) / TPS,
                        durationSec: (endTicks - startTicks) / TPS
                    });
                }
            }
            return __dropaiStringify({ sources: sources });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Ripple-delete time ranges from the active sequence.
    //
    // spans: [{start, end}] in TIMELINE seconds. Spans are processed from the
    // LAST to the FIRST so earlier timeline positions stay valid.
    //
    // Per span, on EVERY video and audio track:
    //   1. razorClip at each span boundary that falls inside a clip,
    //   2. remove() clips lying fully inside the span,
    //   3. move() every clip at/after the span end left by the span duration
    //      (closes the gap — the ripple).
    //
    // This is a REAL ripple delete built from documented primitives
    // (Track.razorClip, TrackItem.remove, TrackItem.move). Honest limits:
    //   - the range is removed from ALL tracks (video included), keeping
    //     sync — designed for talking-head / A-roll dead-air removal, NOT
    //     for multi-cam music edits where video must keep playing;
    //   - markers, keyframes outside clips, and nested-sequence internals
    //     are not shifted;
    //   - feature-detected: reports an honest error when razorClip / remove /
    //     move are unavailable instead of a fake "success".
    silenceRippleDelete: function (spans) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence" });
            }
            var TPS = __dropaiTicksPerSecond;
            function secToTicks(s) {
                return Math.round(s * TPS).toString();
            }
            // Normalize + merge overlapping spans.
            var list = [], i, a, b;
            var arr = (Object.prototype.toString.call(spans) === "[object Array]") ? spans : [];
            for (i = 0; i < arr.length; i++) {
                a = Number(arr[i].start);
                b = Number(arr[i].end);
                if (isFinite(a) && isFinite(b) && b > a) {
                    list.push({ start: a, end: b });
                }
            }
            list.sort(function (x, y) { return x.start - y.start; });
            var merged = [];
            for (i = 0; i < list.length; i++) {
                var last = merged[merged.length - 1];
                if (last && list[i].start <= last.end + 0.001) {
                    if (list[i].end > last.end) {
                        last.end = list[i].end;
                    }
                } else {
                    merged.push(list[i]);
                }
            }
            if (merged.length === 0) {
                return __dropaiStringify({ ok: true, spansProcessed: 0, note: "no spans to delete" });
            }
            // Feature detection up front — fail honestly before touching anything.
            var probeTrack = seq.videoTracks.numTracks > 0 ? seq.videoTracks[0] :
                (seq.audioTracks.numTracks > 0 ? seq.audioTracks[0] : null);
            if (!probeTrack) {
                return __dropaiStringify({ error: "sequence has no tracks" });
            }
            if (typeof probeTrack.razorClip !== "function") {
                return __dropaiStringify({
                    error: "Track.razorClip is not available in this Premiere version — cannot cut clips for silence removal"
                });
            }
            var removed = 0, shifted = 0, razored = 0, mi, tt, ti, ci, j;
            var EPS = 0.001;
            for (mi = merged.length - 1; mi >= 0; mi--) {
                var sp = merged[mi];
                var gap = sp.end - sp.start;
                var trackKinds = [seq.videoTracks, seq.audioTracks];
                for (tt = 0; tt < trackKinds.length; tt++) {
                    var tracks = trackKinds[tt];
                    for (ti = 0; ti < tracks.numTracks; ti++) {
                        var track = tracks[ti];
                        var snapshot = function () {
                            var out = [], k;
                            for (k = 0; k < track.clips.numItems; k++) {
                                out.push(track.clips[k]);
                            }
                            return out;
                        };
                        var inSec = function (clip, which) {
                            return parseFloat(which === "end" ? clip.end.ticks : clip.start.ticks) / TPS;
                        };
                        // 1) razor at span boundaries inside clips
                        var clips = snapshot();
                        for (j = 0; j < clips.length; j++) {
                            try {
                                var cs = inSec(clips[j], "start");
                                var ce = inSec(clips[j], "end");
                                if (sp.start > cs + EPS && sp.start < ce - EPS) {
                                    var t1 = new Time();
                                    t1.ticks = secToTicks(sp.start);
                                    track.razorClip(clips[j], t1);
                                    razored++;
                                }
                            } catch (e1) {}
                        }
                        clips = snapshot();
                        for (j = 0; j < clips.length; j++) {
                            try {
                                var cs2 = inSec(clips[j], "start");
                                var ce2 = inSec(clips[j], "end");
                                if (sp.end > cs2 + EPS && sp.end < ce2 - EPS) {
                                    var t2 = new Time();
                                    t2.ticks = secToTicks(sp.end);
                                    track.razorClip(clips[j], t2);
                                    razored++;
                                }
                            } catch (e2) {}
                        }
                        // 2) remove clips fully inside the span
                        clips = snapshot();
                        for (j = 0; j < clips.length; j++) {
                            try {
                                var cs3 = inSec(clips[j], "start");
                                var ce3 = inSec(clips[j], "end");
                                if (cs3 >= sp.start - EPS && ce3 <= sp.end + EPS) {
                                    if (typeof clips[j].remove === "function") {
                                        clips[j].remove();
                                        removed++;
                                    }
                                }
                            } catch (e3) {}
                        }
                        // 3) close the gap: shift everything at/after the span end
                        clips = snapshot();
                        for (j = 0; j < clips.length; j++) {
                            try {
                                var cs4 = inSec(clips[j], "start");
                                if (cs4 >= sp.end - EPS) {
                                    if (typeof clips[j].move === "function") {
                                        clips[j].move(secToTicks(cs4 - gap));
                                        shifted++;
                                    }
                                }
                            } catch (e4) {}
                        }
                    }
                }
            }
            return __dropaiStringify({
                ok: true,
                spansProcessed: merged.length,
                clipsRazored: razored,
                clipsRemoved: removed,
                clipsShifted: shifted,
                note: "Removed the ranges from ALL tracks (video + audio) and closed the gaps. " +
                    "Designed for talking-head / A-roll dead-air removal."
            });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Apply the Auto Reframe effect to video clips of the active sequence.
    //
    // target: "all" or an array of timeline clip names.
    //
    // HONEST CAPABILITY REPORT (also returned in the result):
    //   - Applying the effect per clip: REAL, via the feature-detected QE DOM
    //     (the official ExtendScript DOM cannot add effects; see
    //     __dropaiAddEffectToClip). If QE is unavailable the result reports
    //     qeAvailable: false and nothing is applied — no fake success.
    //   - Changing the SEQUENCE frame size (e.g. 1920x1080 -> 1080x1920):
    //     NOT scriptable. Sequence.getSettings() is read-only in practice
    //     (no setSettings in the official DOM); the result reports the
    //     current frame size plus settingsWritable: false. For a true
    //     vertical sequence use Premiere's Sequence > Auto Reframe Sequence
    //     (creates a new sequence — a modal workflow ExtendScript cannot drive).
    applyAutoReframe: function (target) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence" });
            }
            var onlyNames = (Object.prototype.toString.call(target) === "[object Array]") ? target : null;
            var results = [];
            var ti, ci, k;
            for (ti = 0; ti < seq.videoTracks.numTracks; ti++) {
                var track = seq.videoTracks[ti];
                for (ci = 0; ci < track.clips.numItems; ci++) {
                    var clip = track.clips[ci];
                    var nm = String(clip.name);
                    if (onlyNames && onlyNames.indexOf(nm) < 0) {
                        continue;
                    }
                    var entry = { clip: nm, track: ti };
                    try {
                        var has = false;
                        for (k = 0; k < clip.components.numItems; k++) {
                            if (String(clip.components[k].displayName) === "Auto Reframe") {
                                has = true;
                                break;
                            }
                        }
                        if (has) {
                            entry.skipped = "already has the Auto Reframe effect";
                        } else {
                            var add = __dropaiAddEffectToClip(ti, ci, "Auto Reframe");
                            if (add.ok) {
                                entry.applied = true;
                            } else if (!add.qeAvailable) {
                                entry.error = "QE DOM unavailable in this Premiere version — the official " +
                                    "ExtendScript API cannot add effects; apply Auto Reframe manually " +
                                    "from Effects > Video Effects > Transform";
                            } else {
                                entry.error = add.error || "failed to add the effect";
                            }
                        }
                    } catch (e1) {
                        entry.error = String(e1);
                    }
                    results.push(entry);
                }
            }
            // Read-only sequence settings probe.
            var frameW = null, frameH = null, writable = false;
            try {
                writable = (typeof seq.setSettings === "function");
            } catch (e2) {
                writable = false;
            }
            try {
                var st = seq.getSettings();
                if (st) {
                    if (typeof st.videoFrameWidth !== "undefined") {
                        frameW = Number(st.videoFrameWidth);
                    }
                    if (typeof st.videoFrameHeight !== "undefined") {
                        frameH = Number(st.videoFrameHeight);
                    }
                }
            } catch (e3) {
                // settings unreadable; leave null
            }
            return __dropaiStringify({
                results: results,
                sequenceFrameSize: (frameW && frameH) ? { width: frameW, height: frameH } : null,
                sequenceSettingsWritable: writable,
                honestNote: "Auto Reframe was applied per clip (it reframes WITHIN the current " +
                    "sequence frame). Changing the sequence itself to vertical " +
                    "(1080x1920) is NOT scriptable via ExtendScript — use Sequence > " +
                    "Auto Reframe Sequence in Premiere, which builds a new sequence " +
                    "for you. Adjust each clip's reframing in Effect Controls."
            });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Ensure a timeline clip has the Lumetri Color effect (adds it via the
    // feature-detected QE DOM when missing).
    ensureLumetri: function (clipName) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence" });
            }
            var clip = __dropaiFindTimelineClip(seq, String(clipName));
            if (clip === null) {
                return __dropaiStringify({ error: "clip not found: " + clipName });
            }
            var k, lumetri = null;
            for (k = 0; k < clip.components.numItems; k++) {
                if (String(clip.components[k].displayName) === "Lumetri Color") {
                    lumetri = clip.components[k];
                    break;
                }
            }
            if (lumetri !== null) {
                return __dropaiStringify({ clip: String(clipName), lumetriPresent: true, added: false });
            }
            // Find the clip's track/index for the QE call.
            var foundTi = -1, foundCi = -1, ti, ci;
            for (ti = 0; ti < seq.videoTracks.numTracks && foundTi < 0; ti++) {
                var track = seq.videoTracks[ti];
                for (ci = 0; ci < track.clips.numItems; ci++) {
                    if (track.clips[ci] === clip) {
                        foundTi = ti;
                        foundCi = ci;
                        break;
                    }
                }
            }
            if (foundTi < 0) {
                return __dropaiStringify({ error: "clip is not on a video track: " + clipName });
            }
            var add = __dropaiAddEffectToClip(foundTi, foundCi, "Lumetri Color");
            if (!add.qeAvailable) {
                return __dropaiStringify({
                    clip: String(clipName),
                    lumetriPresent: false,
                    added: false,
                    note: "QE DOM unavailable — the official ExtendScript API cannot add effects; " +
                        "apply Lumetri Color to the clip once in Premiere, then retry"
                });
            }
            if (!add.ok) {
                return __dropaiStringify({
                    clip: String(clipName),
                    lumetriPresent: false,
                    added: false,
                    note: add.error || "failed to add Lumetri Color"
                });
            }
            return __dropaiStringify({ clip: String(clipName), lumetriPresent: true, added: true });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Apply a Lumetri Look (installed LUT name, e.g. from installLutFile) to
    // multiple clips. target: "all" or an array of timeline clip names.
    // Ensures Lumetri Color exists on each clip first (QE, feature-detected).
    applyLutToClips: function (target, lookName) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence" });
            }
            var onlyNames = (Object.prototype.toString.call(target) === "[object Array]") ? target : null;
            var results = [];
            var ti, ci, k, p;
            for (ti = 0; ti < seq.videoTracks.numTracks; ti++) {
                var track = seq.videoTracks[ti];
                for (ci = 0; ci < track.clips.numItems; ci++) {
                    var clip = track.clips[ci];
                    var nm = String(clip.name);
                    if (onlyNames && onlyNames.indexOf(nm) < 0) {
                        continue;
                    }
                    var entry = { clip: nm, track: ti };
                    try {
                        var lumetri = null;
                        for (k = 0; k < clip.components.numItems; k++) {
                            if (String(clip.components[k].displayName) === "Lumetri Color") {
                                lumetri = clip.components[k];
                                break;
                            }
                        }
                        if (lumetri === null) {
                            var add = __dropaiAddEffectToClip(ti, ci, "Lumetri Color");
                            entry.lumetriAdded = !!add.ok;
                            if (!add.ok) {
                                entry.lumetriNote = !add.qeAvailable
                                    ? "QE DOM unavailable — apply Lumetri Color manually once"
                                    : (add.error || "could not add Lumetri Color");
                            }
                            for (k = 0; k < clip.components.numItems; k++) {
                                if (String(clip.components[k].displayName) === "Lumetri Color") {
                                    lumetri = clip.components[k];
                                    break;
                                }
                            }
                        }
                        if (lumetri === null) {
                            entry.error = "no Lumetri Color effect: " + (entry.lumetriNote || "unknown reason");
                        } else {
                            var lookProp = null;
                            for (p = 0; p < lumetri.properties.numItems; p++) {
                                if (/look/i.test(String(lumetri.properties[p].displayName))) {
                                    lookProp = lumetri.properties[p];
                                    break;
                                }
                            }
                            if (lookProp === null) {
                                entry.error = "Lumetri present but no Look property found";
                            } else {
                                lookProp.setValue(String(lookName), true);
                                entry.lookApplied = true;
                            }
                        }
                    } catch (e1) {
                        entry.error = String(e1);
                    }
                    results.push(entry);
                }
            }
            return __dropaiStringify({
                lookName: String(lookName),
                results: results,
                note: "The Look must be visible in Lumetri's Creative > Look dropdown. " +
                    "installLutFile copies the .cube into Premiere's user Creative LUTs folder; " +
                    "if the Look is missing from the dropdown, restart Premiere so it rescans the folder."
            });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Import a media file and insert it on a video track at an exact tick
    // position. Used for overlay-style transitions (whip, glitch, flash —
    // real video files, not NLE transitions) and caption overlays.
    // NOTE (2026-10-22): importFiles returns a BOOLEAN, not items — the
    // old code read items[0] off the boolean and always threw, so every
    // overlay transition via this helper failed. The item is found by its
    // media path after import, never indexed off the return value.
    importAndInsertOnTrack: function (mediaPath, trackIndex, positionTicks) {
        try {
            // MOGRT guard (same reason as insertClip above): refuse before
            // even importing, so a template never pollutes the project
            // through this generic media path.
            if (/\.mogrt$/i.test(String(mediaPath))) {
                return __dropaiStringify({ error: "refusing to file-insert a MOGRT (" + mediaPath + ") — place it with __dropai.placeMogrt (native importMGT) instead; file-inserted MOGRTs break export at frame 0" });
            }
            var f = new File(String(mediaPath));
            if (!f.exists) {
                return __dropaiStringify({ error: "file not found: " + mediaPath });
            }
            var okImp = app.project.importFiles([f.fsName]);
            if (!okImp) {
                return __dropaiStringify({ error: "import failed: " + mediaPath });
            }
            var item = __dropaiFindItemByPath(app.project.rootItem, f.fsName);
            if (!item) {
                return __dropaiStringify({ error: "imported item not found in project: " + mediaPath });
            }
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence" });
            }
            var track = seq.videoTracks[Number(trackIndex)];
            if (!track) {
                return __dropaiStringify({ error: "video track not found: " + trackIndex });
            }
            track.insertClip(item, String(positionTicks));
            return __dropaiStringify({ ok: true, track: Number(trackIndex), atTicks: String(positionTicks) });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Queue an Adobe Media Encoder export for the named sequence.
    //
    // Arguments: sequenceName (string), presetPath (string, .epr),
    // outputPath (string), inTicks/outTicks (decimal-string ticks, or null).
    //
    // encodeSequence() only queues — it returns the Adobe job-ID string
    // immediately (never blocks; ExtendScript is single-threaded). Progress is
    // delivered asynchronously through the onEncoderJob* callbacks, which
    // update the panel-side __dropaiExportJobs table. launchEncoder() makes
    // sure AME is up and startBatch() starts its queue rendering.
    //
    // When in/out ticks are supplied, the sequence's in/out points are set
    // (in SECONDS — Adobe's PProPanel sample passes seconds, not ticks) with
    // ENCODE_IN_TO_OUT, then restored immediately after the call, mirroring
    // the sample. Otherwise ENCODE_ENTIRE is used.
    exportSequence: function (sequenceName, presetPath, outputPath, inTicks, outTicks) {
        try {
            var seq = __dropaiFindSequence(String(sequenceName));
            if (!seq) {
                return __dropaiStringify({ error: "sequence not found: " + sequenceName });
            }
            var encoder = null;
            try {
                encoder = app.encoder;
            } catch (e0) {
                encoder = null;
            }
            if (!encoder) {
                return __dropaiStringify({
                    error: "app.encoder is not available in this Premiere Pro version"
                });
            }
            __dropaiEnsureEncoderEvents();

            // Optional range: ticks strings -> seconds.
            var wantRange = false;
            var inSec = 0, outSec = 0;
            try {
                var inS = (inTicks === null || inTicks === undefined) ? "" : String(inTicks);
                var outS = (outTicks === null || outTicks === undefined) ? "" : String(outTicks);
                if (inS.length > 0 && outS.length > 0) {
                    inSec = parseFloat(inS) / __dropaiTicksPerSecond;
                    outSec = parseFloat(outS) / __dropaiTicksPerSecond;
                    wantRange = isFinite(inSec) && isFinite(outSec) && inSec >= 0 && outSec > inSec;
                }
            } catch (e1) {
                wantRange = false;
            }

            // Only touch in/out points when the host supports reading them back
            // for restore (setInPoint/setOutPoint take seconds; the sample
            // restores with oldInPoint.seconds).
            var canRange = wantRange;
            if (canRange) {
                try {
                    canRange = (typeof seq.setInPoint === "function") &&
                               (typeof seq.setOutPoint === "function") &&
                               (typeof seq.getInPointAsTime === "function") &&
                               (typeof seq.getOutPointAsTime === "function");
                } catch (e2) {
                    canRange = false;
                }
            }

            var oldInSec = null, oldOutSec = null, rangeSet = false;
            if (canRange) {
                try {
                    oldInSec = seq.getInPointAsTime().seconds;
                    oldOutSec = seq.getOutPointAsTime().seconds;
                    seq.setInPoint(inSec);
                    seq.setOutPoint(outSec);
                    rangeSet = true;
                } catch (e3) {
                    rangeSet = false;
                }
            }

            var jobId = null, queueErr = null;
            try {
                if (typeof encoder.launchEncoder === "function") {
                    encoder.launchEncoder();
                }
                jobId = encoder.encodeSequence(
                    seq,
                    String(outputPath),
                    String(presetPath),
                    __dropaiWorkAreaConstant(canRange),
                    1 // removeUponCompletion: 1 -> job is removed from the AME queue once complete
                );
            } catch (e4) {
                queueErr = String(e4);
            }

            // Restore the previous in/out points immediately after the call,
            // mirroring Adobe's own PProPanel sample.
            if (rangeSet) {
                try {
                    seq.setInPoint(oldInSec);
                    seq.setOutPoint(oldOutSec);
                } catch (e5) {
                    // non-fatal
                }
            }

            if (queueErr !== null) {
                return __dropaiStringify({ error: "encodeSequence failed: " + queueErr });
            }
            jobId = String(jobId);
            if (jobId === "0" || jobId.length === 0) {
                return __dropaiStringify({
                    error: "encodeSequence returned no job id — Adobe Media Encoder did not queue the job"
                });
            }

            // encodeSequence only queues; startBatch starts the AME queue rendering.
            try {
                if (typeof encoder.startBatch === "function") {
                    encoder.startBatch();
                }
            } catch (e6) {
                // non-fatal
            }

            __dropaiExportJobs[jobId] = { state: "queued", progress: 0, note: "" };
            return __dropaiStringify({ jobId: jobId });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Read the panel-side export table: {state, progress} or {error}.
    getExportStatus: function (jobId) {
        try {
            var key = String(jobId);
            var job = __dropaiExportJobs[key];
            if (!job) {
                return __dropaiStringify({ error: "unknown job: " + jobId });
            }
            return __dropaiStringify({
                state: job.state,
                progress: job.progress
            });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // The documented ExtendScript Encoder API exposes NO cancel or remove-job
    // method, so cancellation is honest about its limits: this always returns
    // an error. The MCP layer marks the job cancelled in its own registry;
    // the encode keeps running in Adobe Media Encoder until stopped there.
    cancelExport: function (jobId) {
        try {
            return __dropaiStringify({
                error: "cancel not supported by the ExtendScript encoder API — job " +
                    String(jobId) + " keeps encoding in Adobe Media Encoder; " +
                    "stop it from the AME queue UI"
            });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase A — native MOGRT placement (Sequence.importMGT, never
    // file-insert). positionTicks MUST be a decimal ticks string.
    // Returns {ok, placed, track, clipName, startTicks, endTicks,
    // verification} or a typed {error, code}.
    placeMogrt: function (mogrtPath, positionTicks) {
        try {
            return __dropaiStringify(__dropaiPlaceMogrtCore(mogrtPath, positionTicks, null));
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase A — native MOGRT placement + Essential Graphics text-param
    // writes. Param writes are non-fatal: placement stands even when
    // the template exposes no writable params on this build (the EG
    // param path is build-sensitive — AutoEdit's own code marks it
    // unverified across builds, and Drop AI must verify on its own
    // target builds). Result carries paramsSupport
    // {support: "ok"|"partial"|"unavailable", written, errors}.
    placeMogrtWithParams: function (mogrtPath, positionTicks, textParams) {
        try {
            var res = __dropaiPlaceMogrtCore(mogrtPath, positionTicks, null);
            if (res.error) {
                return __dropaiStringify(res);
            }
            var clip = null, seq = null, track = null;
            try {
                seq = app.project.activeSequence;
                track = seq.videoTracks[res.track];
                clip = __dropaiFindClipOnTrackByStart(track, res.startTicks);
            } catch (e0) {
                clip = null;
            }
            if (clip) {
                res.paramsSupport = __dropaiWriteMgtTextParams(clip, textParams);
            } else {
                res.paramsSupport = { support: "unavailable", written: [], errors: ["placed clip not found for param writes"] };
            }
            return __dropaiStringify(res);
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase A — QE audio crossfade (clip form). durationSSFF is a
    // "seconds.frames" string (e.g. "0.04" = 4 frames) — NOT ticks,
    // NOT decimal seconds. Name validation guards the silent no-op:
    // the lookup returns an object even for unknown names. Success is
    // counted off the DOM transitions counter; a call that does not
    // throw but does not move the counter is reported verified:false
    // with a note to confirm in Effect Controls, never as a success.
    addAudioCrossfade: function (trackIndex, clipIndex, transitionName, durationSSFF) {
        try {
            if (!/^\d+\.\d+$/.test(String(durationSSFF))) {
                return __dropaiStringify({ error: "bad crossfade duration (want seconds.frames, e.g. 0.04): " + String(durationSSFF), code: "bad-duration-format" });
            }
            var qeSeq = __dropaiQeSequence();
            if (!qeSeq) {
                return __dropaiStringify({ error: "QE DOM unavailable on this build — apply the crossfade by hand in Premiere", code: "qe-unavailable", qeAvailable: false });
            }
            if (typeof qeSeq.getAudioTrackAt !== "function") {
                return __dropaiStringify({ error: "QE audio tracks unavailable on this build", code: "qe-unavailable", qeAvailable: false });
            }
            var qeTrack = null, qeItem = null, qeNext = null;
            try {
                qeTrack = qeSeq.getAudioTrackAt(Number(trackIndex));
                qeItem = qeTrack.getItemAt(Number(clipIndex));
                qeNext = qeTrack.getItemAt(Number(clipIndex) + 1);
            } catch (e0) {
                return __dropaiStringify({ error: "audio track/clip not found: track " + trackIndex + " clip " + clipIndex, code: "clip-not-found" });
            }
            if (!qeItem || !qeNext) {
                return __dropaiStringify({ error: "crossfade needs two adjacent clips on the same track", code: "clip-not-found" });
            }
            // Adjacency policy: the two clips must meet at a cut.
            // Handle length itself is a live-build check (Premiere
            // reports insufficient handles in Effect Controls); the
            // DOM counter below proves the transition landed, and a
            // counter that does not move is an error, never a
            // silent shorten.
            try {
                var endA = Number(qeItem.end.ticks);
                var startB = Number(qeNext.start.ticks);
                if (endA !== startB) {
                    return __dropaiStringify({ error: "clips are not adjacent (no shared cut) — crossfade refused", code: "clips-not-adjacent" });
                }
            } catch (e1) {
                // QE items without readable ticks: proceed; the
                // counter check below still proves or refuses the result.
            }
            var list = null, trans = null, i, cand, count = 0, before = null, after = null, verified = false;
            try {
                if (typeof qe.project.getAudioTransitionList !== "function") {
                    return __dropaiStringify({ error: "audio transition list unavailable on this build", code: "qe-unavailable", qeAvailable: false });
                }
                list = qe.project.getAudioTransitionList();
            } catch (e2) {
                return __dropaiStringify({ error: "audio transition list unavailable: " + String(e2), code: "qe-unavailable", qeAvailable: false });
            }
            // The list may be a JS array or an ExtendScript collection.
            try {
                count = (typeof list.length === "number") ? list.length : list.numItems;
            } catch (e3) {
                count = 0;
            }
            for (i = 0; i < count; i++) {
                try {
                    cand = list[i];
                    if (cand && String(cand.name) === String(transitionName)) {
                        trans = cand;
                        break;
                    }
                } catch (e4) {}
            }
            if (!trans) {
                return __dropaiStringify({ error: "transition not found: " + String(transitionName), code: "transition-not-found" });
            }
            before = __dropaiQeTransitionCount(qeItem);
            try {
                qeItem.addTransition(trans, true, String(durationSSFF));
            } catch (e5) {
                return __dropaiStringify({ error: "addTransition failed: " + String(e5), code: "transition-failed" });
            }
            after = __dropaiQeTransitionCount(qeItem);
            verified = (before !== null && after !== null && after > before);
            return __dropaiStringify({
                ok: true,
                transition: String(transitionName),
                duration: String(durationSSFF),
                track: Number(trackIndex),
                clip: Number(clipIndex),
                transitionsBefore: before,
                transitionsAfter: after,
                verified: verified,
                note: verified ? "" : "call did not throw but the DOM counter could not confirm it on this build — confirm in Effect Controls"
            });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase A — QE video transition (track form, for caption cuts).
    // durationTicks is a decimal ticks STRING — a different form from
    // the audio clip form; the two forms are NOT interchangeable.
    // Unknown names are refused (the lookup returns an object even for
    // unknown names, so a non-empty name is required as proof).
    addVideoTransition: function (trackIndex, clipIndex, transitionName, durationTicks) {
        try {
            var dur = String(durationTicks);
            if (!/^\d+$/.test(dur)) {
                return __dropaiStringify({ error: "bad video transition duration (want decimal ticks string): " + dur, code: "bad-duration-format" });
            }
            var qeSeq = __dropaiQeSequence();
            if (!qeSeq) {
                return __dropaiStringify({ error: "QE DOM unavailable on this build", code: "qe-unavailable", qeAvailable: false });
            }
            if (typeof qeSeq.getVideoTrackAt !== "function") {
                return __dropaiStringify({ error: "QE video tracks unavailable on this build", code: "qe-unavailable", qeAvailable: false });
            }
            var qeTrack = null;
            try {
                qeTrack = qeSeq.getVideoTrackAt(Number(trackIndex));
            } catch (e0) {
                return __dropaiStringify({ error: "video track not found: " + trackIndex, code: "track-not-found" });
            }
            if (!qeTrack || typeof qeTrack.addTransition !== "function") {
                return __dropaiStringify({ error: "QE track transitions unavailable on this build", code: "qe-unavailable", qeAvailable: false });
            }
            var trans = null, transName = "";
            try {
                if (typeof qe.project.getVideoTransitionByName !== "function") {
                    return __dropaiStringify({ error: "video transition lookup unavailable on this build", code: "qe-unavailable", qeAvailable: false });
                }
                trans = qe.project.getVideoTransitionByName(String(transitionName));
            } catch (e1) {
                return __dropaiStringify({ error: "video transition lookup failed: " + String(e1), code: "qe-unavailable", qeAvailable: false });
            }
            try {
                transName = trans ? String(trans.name) : "";
            } catch (e2) {
                transName = "";
            }
            if (!trans || transName.length === 0) {
                return __dropaiStringify({ error: "transition not found: " + String(transitionName), code: "transition-not-found" });
            }
            var qeItem = null, before = null, after = null, verified = false;
            try {
                if (typeof qeTrack.getItemAt === "function") {
                    qeItem = qeTrack.getItemAt(Number(clipIndex));
                    before = __dropaiQeTransitionCount(qeItem);
                }
            } catch (e3) {}
            try {
                qeTrack.addTransition(trans, true, dur, Number(clipIndex));
            } catch (e4) {
                return __dropaiStringify({ error: "addTransition failed: " + String(e4), code: "transition-failed" });
            }
            try {
                if (qeItem) {
                    after = __dropaiQeTransitionCount(qeItem);
                }
            } catch (e5) {}
            verified = (before !== null && after !== null && after > before);
            return __dropaiStringify({
                ok: true,
                transition: transName,
                durationTicks: dur,
                track: Number(trackIndex),
                clip: Number(clipIndex),
                transitionsBefore: before,
                transitionsAfter: after,
                verified: verified,
                note: verified ? "" : "call did not throw but the DOM counter could not confirm it on this build — confirm in Effect Controls"
            });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase B — caption MOGRT placement (see
    // __dropaiPlaceCaptionMogrtCore). fps frame-snaps the out-point;
    // pass null/0 to skip snapping. preferredVideoTrack reuses one
    // track across pages (pass null for the first page). Returns the
    // placement result or a typed error.
    placeCaptionMogrt: function (templatePath, inSec, outSec, captionId, textParams, formatVersion, fps, preferredVideoTrack) {
        try {
            if (captionId === null || captionId === undefined || String(captionId).length === 0) {
                return __dropaiStringify({ error: "captionId is required", code: "bad-caption-id" });
            }
            var fmt = (formatVersion === null || formatVersion === undefined) ? "1" : String(formatVersion);
            var opts = {};
            if (preferredVideoTrack !== null && preferredVideoTrack !== undefined) {
                opts.preferredVideoTrack = preferredVideoTrack;
            }
            return __dropaiStringify(__dropaiPlaceCaptionMogrtCore(templatePath, inSec, outSec, captionId, textParams, fmt, fps, opts));
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase B — caption MOGRT update in place (see
    // __dropaiUpdateCaptionMogrtCore). clip-not-found is typed so the
    // caller falls back to a fresh place.
    updateMogrtTextParams: function (trackIndex, startTicks, textParams, captionId, formatVersion, outSec, fps) {
        try {
            return __dropaiStringify(__dropaiUpdateCaptionMogrtCore(trackIndex, startTicks, textParams, captionId, formatVersion, outSec, fps));
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase B step 5 — preview-before-apply core (see
    // __dropaiRoughcutPreviewCore and friends above). plan is Drop AI's
    // own cut-plan object: {scope, inPointSec, segments:[{id, startMs,
    // endMs, action}], protectedRanges:[{startMs, endMs}]}. Returns the
    // disabled-span list + run id, or a typed error (zero-change and
    // razor-unavailable included — neither is a silent success).
    previewCutPlan: function (plan) {
        try {
            return __dropaiStringify(__dropaiRoughcutPreviewCore(plan));
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase B step 5 — re-enable one preview-disabled span of a run.
    toggleSpan: function (runId, segmentId) {
        try {
            return __dropaiStringify(__dropaiRoughcutToggleCore(runId, segmentId));
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase B step 5 — delete only the still-disabled spans of a preview
    // run, ripple closed, relink A/V pairs. opts is optional:
    // {crossfades, crossfadeName, crossfadeDuration} — crossfades are
    // optional finishing via the QE clip-form helper only, never fatal.
    applyPreview: function (runId, opts) {
        try {
            return __dropaiStringify(__dropaiRoughcutApplyCore(runId, opts));
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase B step 5 — restore a preview run without deleting anything.
    discardPreview: function (runId) {
        try {
            return __dropaiStringify(__dropaiRoughcutDiscardCore(runId));
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase B step 5 — read a run record back (public copy only).
    getRoughcutRun: function (runId) {
        try {
            var run = __dropaiRoughcutRuns[String(runId)];
            if (!run) {
                return __dropaiStringify({ error: "unknown roughcut run \"" + String(runId) + "\"", code: "run-not-found" });
            }
            return __dropaiStringify(__dropaiRoughcutPublicRun(run));
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase C step 9 — landed verification for media placement: does a
    // clip start exactly at positionTicks on the given track, or cover
    // that position? Returns {landed} plus the clip, never a bare ok.
    verifyClipAt: function (trackType, trackIndex, positionTicks) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence", code: "no-active-sequence" });
            }
            var tracks = (String(trackType) === "audio") ? seq.audioTracks : seq.videoTracks;
            var track = tracks[Number(trackIndex)];
            if (!track) {
                return __dropaiStringify({ error: "track not found: " + trackType + " " + trackIndex, code: "track-not-found" });
            }
            var clips = __dropaiTrackClips(track), i, clip, s, e, pos = Number(positionTicks);
            for (i = 0; i < clips.length; i++) {
                clip = clips[i];
                try {
                    s = Number(clip.start.ticks);
                    e = Number(clip.end.ticks);
                } catch (e0) {
                    continue;
                }
                if (s === pos) {
                    return __dropaiStringify({ landed: true, trackType: String(trackType), track: Number(trackIndex), clipName: String(clip.name), startTicks: String(clip.start.ticks), endTicks: String(clip.end.ticks), verification: "exact-start" });
                }
            }
            for (i = 0; i < clips.length; i++) {
                clip = clips[i];
                try {
                    s = Number(clip.start.ticks);
                    e = Number(clip.end.ticks);
                } catch (e1) {
                    continue;
                }
                if (s <= pos && pos < e) {
                    return __dropaiStringify({ landed: true, trackType: String(trackType), track: Number(trackIndex), clipName: String(clip.name), startTicks: String(clip.start.ticks), endTicks: String(clip.end.ticks), verification: "range" });
                }
            }
            return __dropaiStringify({ landed: false, trackType: String(trackType), track: Number(trackIndex), clipName: null, verification: "none" });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase C step 9 — undo for one placement: lift (never ripple) the
    // clip starting at (or covering) positionTicks on the given track.
    // Lifting never shifts other clips.
    removeClipAt: function (trackType, trackIndex, positionTicks) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence", code: "no-active-sequence" });
            }
            var tracks = (String(trackType) === "audio") ? seq.audioTracks : seq.videoTracks;
            var track = tracks[Number(trackIndex)];
            if (!track) {
                return __dropaiStringify({ error: "track not found: " + trackType + " " + trackIndex, code: "track-not-found" });
            }
            var clips = __dropaiTrackClips(track), i, clip, s, e, pos = Number(positionTicks), target = null;
            for (i = 0; i < clips.length; i++) {
                clip = clips[i];
                try {
                    s = Number(clip.start.ticks);
                } catch (e0) {
                    continue;
                }
                if (s === pos) {
                    target = clip;
                    break;
                }
            }
            if (!target) {
                for (i = 0; i < clips.length; i++) {
                    clip = clips[i];
                    try {
                        s = Number(clip.start.ticks);
                        e = Number(clip.end.ticks);
                    } catch (e1) {
                        continue;
                    }
                    if (s <= pos && pos < e) {
                        target = clip;
                        break;
                    }
                }
            }
            if (!target) {
                return __dropaiStringify({ error: "no clip at " + String(positionTicks) + " on " + trackType + " " + trackIndex, code: "clip-not-found" });
            }
            var nm = "";
            try {
                nm = String(target.name);
            } catch (e2) {}
            if (typeof target.remove !== "function") {
                return __dropaiStringify({ error: "TrackItem.remove is not available on this build", code: "remove-unavailable" });
            }
            target.remove();
            return __dropaiStringify({ ok: true, removed: true, clipName: nm, trackType: String(trackType), track: Number(trackIndex), lifted: true, note: "Lifted (not rippled): no other clip moved." });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase C step 9 — trim a placed clip so its timeline end lands
    // exactly at endTicks (source outPoint = inPoint + timeline length).
    // Verified by reading the clip end back.
    trimClipToEnd: function (trackType, trackIndex, positionTicks, endTicks) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence", code: "no-active-sequence" });
            }
            var tracks = (String(trackType) === "audio") ? seq.audioTracks : seq.videoTracks;
            var track = tracks[Number(trackIndex)];
            if (!track) {
                return __dropaiStringify({ error: "track not found: " + trackType + " " + trackIndex, code: "track-not-found" });
            }
            var clip = __dropaiFindClipOnTrackByStart(track, String(positionTicks));
            if (!clip) {
                return __dropaiStringify({ error: "no clip at " + String(positionTicks) + " on " + trackType + " " + trackIndex, code: "clip-not-found" });
            }
            var start = Number(positionTicks), end = Number(endTicks);
            if (!(end > start)) {
                return __dropaiStringify({ error: "endTicks must be after positionTicks", code: "bad-range" });
            }
            var inTicks = 0;
            try {
                inTicks = Number(clip.inPoint.ticks);
            } catch (e0) {
                inTicks = 0;
            }
            var newOut = inTicks + (end - start), outT = null, applied = false, method = "none";
            try {
                outT = new Time();
                outT.ticks = String(newOut);
                clip.outPoint = outT;
                try {
                    if (Number(clip.end.ticks) === end) {
                        applied = true;
                        method = "outPoint";
                    }
                } catch (e1) {}
            } catch (e2) {}
            if (!applied) {
                try {
                    clip.end.ticks = String(end);
                    if (Number(clip.end.ticks) === end) {
                        applied = true;
                        method = "end";
                    }
                } catch (e3) {}
            }
            return __dropaiStringify({ ok: applied, trimmed: applied, method: method, trackType: String(trackType), track: Number(trackIndex), startTicks: String(positionTicks), endTicks: String(clip.end.ticks), requestedEndTicks: String(endTicks), verified: applied });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase C step 9 (§6.10) — paste an image at the playhead: import
    // (reuse-if-imported) into the project, place on an empty/top video
    // track, set scale-to-frame-size BEFORE the still is framed (the
    // ordering the roadmap calls load-bearing — here the flag is set
    // on the placed clip before trimming, and reported honestly when
    // the build does not expose it), then trim to durationSec.
    // imagePath is the clipboard PNG the panel saved to a temp file;
    // a missing path is the clipboard-empty error, never a blank clip.
    placeImageAtPlayhead: function (imagePath, positionTicks, durationSec) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence", code: "no-active-sequence" });
            }
            if (!imagePath) {
                return __dropaiStringify({ error: "clipboard holds no image — copy an image first, then paste", code: "clipboard-empty" });
            }
            var imp = __dropaiPhaseCImportReuse(imagePath);
            if (imp.error) {
                return __dropaiStringify(imp);
            }
            var ded = __dropaiPhaseCDedicatedTrack(seq, Number(positionTicks));
            if (ded.error) {
                return __dropaiStringify(ded);
            }
            var ins = __dropaiPhaseCInsertOnTrack(seq, ded.trackIndex, imp.item, String(positionTicks));
            if (ins.error) {
                return __dropaiStringify(ins);
            }
            var clip = ins.clip, scaleApplied = false, scaleMethod = "none";
            try {
                if (typeof clip.setScaleToFrameSize === "function") {
                    clip.setScaleToFrameSize();
                    scaleApplied = true;
                    scaleMethod = "clip";
                }
            } catch (e0) {}
            if (!scaleApplied) {
                try {
                    if (typeof imp.item.setScaleToFrameSize === "function") {
                        imp.item.setScaleToFrameSize();
                        scaleApplied = true;
                        scaleMethod = "item";
                    }
                } catch (e1) {}
            }
            var dur = Number(durationSec);
            var trimmed = false, endTicks = String(clip.end.ticks);
            if (__dropaiPhaseCFinite(dur) && dur > 0) {
                var start = Number(positionTicks);
                var wantEnd = start + Math.round(dur * __dropaiTicksPerSecond);
                var inTicks = 0;
                try {
                    inTicks = Number(clip.inPoint.ticks);
                } catch (e2) {
                    inTicks = 0;
                }
                try {
                    var outT = new Time();
                    outT.ticks = String(inTicks + (wantEnd - start));
                    clip.outPoint = outT;
                    if (Number(clip.end.ticks) === wantEnd) {
                        trimmed = true;
                        endTicks = String(wantEnd);
                    } else {
                        endTicks = String(clip.end.ticks);
                    }
                } catch (e3) {
                    endTicks = String(clip.end.ticks);
                }
            }
            var nm = "";
            try {
                nm = String(clip.name);
            } catch (e4) {}
            return __dropaiStringify({ ok: true, placed: true, track: ded.trackIndex, trackAdded: ded.added, clipName: nm, startTicks: String(positionTicks), endTicks: endTicks, durationSec: dur, scaleApplied: scaleApplied, scaleMethod: scaleMethod, trimmed: trimmed, verification: "exact-start", note: scaleApplied ? "" : "Scale-to-frame-size is not exposed on this build — frame the still manually in Effect Controls (Motion > Scale)." });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase C step 10 (§6.11) — Auto Reframe via the NATIVE sequence
    // call: seq.autoReframeSequence(numerator, denominator, motion
    // preset, new name, nested-sequences off). Premiere drops the new
    // sequence into the project; this method then resizes the report
    // (sequence settings are read-only, so the requested size vs the
    // actual size are both reported, never conflated), rescales clip
    // motion/position values on the new sequence by the size ratio
    // (keyframed properties via keyframe writes, static via plain
    // writes, never mixed), and reports the sequence's own
    // analysis-done flag when the build exposes one.
    autoReframeSequenceNative: function (opts) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence", code: "no-active-sequence" });
            }
            var o = opts || {};
            var num = Number(o.numerator), den = Number(o.denominator);
            if (!__dropaiPhaseCFinite(num) || !__dropaiPhaseCFinite(den) || num <= 0 || den <= 0) {
                return __dropaiStringify({ error: "numerator and denominator must be positive numbers (aspect ratio)", code: "bad-aspect" });
            }
            var motion = (o.motionPreset === undefined || o.motionPreset === null) ? "default" : String(o.motionPreset);
            var newName = (o.newName === undefined || o.newName === null || String(o.newName).length === 0)
                ? (String(seq.name) + " reframed") : String(o.newName);
            var newSeq = null, method = "";
            try {
                if (typeof seq.autoReframeSequence === "function") {
                    newSeq = seq.autoReframeSequence(num, den, motion, newName, false);
                    method = "autoReframeSequence";
                } else if (typeof seq.autoReframe === "function") {
                    newSeq = seq.autoReframe(num, den, motion, newName, false);
                    method = "autoReframe";
                }
            } catch (e0) {
                return __dropaiStringify({ error: "native reframe call failed: " + String(e0), code: "reframe-failed" });
            }
            if (!newSeq) {
                // The call may return nothing while still creating the
                // sequence: look it up by name in the project.
                try {
                    var nSeq = 0, si;
                    try {
                        nSeq = app.project.sequences.numSequences;
                    } catch (e1) {
                        nSeq = 0;
                    }
                    for (si = 0; si < nSeq; si++) {
                        try {
                            if (String(app.project.sequences[si].name) === newName) {
                                newSeq = app.project.sequences[si];
                                method = "autoReframeSequence+lookup";
                                break;
                            }
                        } catch (e2) {}
                    }
                } catch (e3) {}
            }
            if (!newSeq) {
                return __dropaiStringify({ error: "native Auto Reframe is not available on this Premiere build (no autoReframeSequence entry point) — use Sequence > Auto Reframe Sequence by hand", code: "native-reframe-unavailable", method: method });
            }
            var origSize = __dropaiPhaseCSeqSize(seq);
            var reqW = null, reqH = null;
            if (__dropaiPhaseCFinite(Number(o.targetWidth)) && __dropaiPhaseCFinite(Number(o.targetHeight)) &&
                    Number(o.targetWidth) > 0 && Number(o.targetHeight) > 0) {
                reqW = Number(o.targetWidth);
                reqH = Number(o.targetHeight);
            } else if (origSize.width && origSize.height) {
                // Keep the sequence height, derive the width from the
                // requested aspect (a 1920x1080 source at 9:16 becomes
                // 608x1080 — the height-preserving resize).
                reqH = origSize.height;
                reqW = Math.round(origSize.height * num / den);
            }
            var actualSize = __dropaiPhaseCSeqSize(newSeq);
            var ratioX = (origSize.width && reqW) ? reqW / origSize.width : 1;
            var ratioY = (origSize.height && reqH) ? reqH / origSize.height : 1;
            // Rescale motion/position on every clip of the new sequence.
            var rescaled = [], ti, track, clips, ci, clip, comps, ki, comp, props, pi, prop, pname, val, isScale, isPos;
            for (ti = 0; ti < newSeq.videoTracks.numTracks; ti++) {
                track = newSeq.videoTracks[ti];
                clips = __dropaiTrackClips(track);
                for (ci = 0; ci < clips.length; ci++) {
                    clip = clips[ci];
                    var entry = { clip: "", track: ti, rescaled: [], skipped: [] };
                    try {
                        entry.clip = String(clip.name);
                    } catch (e4) {}
                    try {
                        comps = clip.components;
                        for (ki = 0; ki < comps.numItems; ki++) {
                            comp = comps[ki];
                            if (String(comp.displayName) !== "Motion") {
                                continue;
                            }
                            try {
                                props = comp.properties;
                                for (pi = 0; pi < props.numItems; pi++) {
                                    prop = props[pi];
                                    pname = String(prop.displayName);
                                    isScale = (pname === "Scale");
                                    isPos = (pname === "Position");
                                    if (!isScale && !isPos) {
                                        continue;
                                    }
                                    try {
                                        val = prop.getValue();
                                    } catch (e5) {
                                        entry.skipped.push(pname);
                                        continue;
                                    }
                                    var nv = null;
                                    if (__dropaiPhaseCIsArray(val) && val.length >= 2) {
                                        nv = [val[0] * ratioX, val[1] * ratioY];
                                    } else if (typeof val === "number") {
                                        nv = val * ratioX;
                                    } else {
                                        entry.skipped.push(pname);
                                        continue;
                                    }
                                    // Keyframed properties must be written
                                    // via keyframe writes, never a static
                                    // write onto a keyframed property.
                                    var keyed = false, wrote = false;
                                    try {
                                        if (typeof prop.getKeys === "function") {
                                            var keys = prop.getKeys();
                                            if (keys && keys.length > 0) {
                                                keyed = true;
                                            }
                                        } else if (prop.keys && prop.keys.length > 0) {
                                            keyed = true;
                                        }
                                    } catch (e6) {}
                                    if (keyed) {
                                        try {
                                            if (typeof prop.setValueAtKey === "function") {
                                                var allKeys = null;
                                                try {
                                                    allKeys = prop.getKeys();
                                                } catch (e7) {
                                                    allKeys = null;
                                                }
                                                if (allKeys) {
                                                    var qi;
                                                    for (qi = 0; qi < allKeys.length; qi++) {
                                                        var kv = null;
                                                        try {
                                                            kv = prop.getValueAtKey(allKeys[qi]);
                                                        } catch (e8) {
                                                            kv = null;
                                                        }
                                                        if (kv !== null && kv !== undefined) {
                                                            var nkv = null;
                                                            if (__dropaiPhaseCIsArray(kv) && kv.length >= 2) {
                                                                nkv = [kv[0] * ratioX, kv[1] * ratioY];
                                                            } else if (typeof kv === "number") {
                                                                nkv = kv * ratioX;
                                                            }
                                                            if (nkv !== null) {
                                                                prop.setValueAtKey(allKeys[qi], nkv);
                                                            }
                                                        }
                                                    }
                                                    wrote = true;
                                                }
                                            }
                                        } catch (e9) {}
                                        if (!wrote) {
                                            entry.skipped.push(pname + ":keyframed-no-keyframe-write");
                                            continue;
                                        }
                                    } else {
                                        try {
                                            prop.setValue(nv);
                                            wrote = true;
                                        } catch (e10) {
                                            try {
                                                prop.setValue(nv, true);
                                                wrote = true;
                                            } catch (e11) {}
                                        }
                                    }
                                    if (wrote) {
                                        entry.rescaled.push(pname);
                                    } else {
                                        entry.skipped.push(pname);
                                    }
                                }
                            } catch (e12) {}
                        }
                    } catch (e13) {}
                    rescaled.push(entry);
                }
            }
            // Analysis state: probe the sequence's own flag names; when
            // none is exposed, say so — never claim "done".
            var analysisState = "not-exposed", analysisFlag = "";
            var flagNames = ["autoReframeAnalysisDone", "isAutoReframeComplete", "autoReframeComplete", "reframeAnalysisDone"];
            var fi;
            for (fi = 0; fi < flagNames.length; fi++) {
                try {
                    var fv = newSeq[flagNames[fi]];
                    if (typeof fv === "boolean") {
                        analysisFlag = flagNames[fi];
                        analysisState = fv ? "done" : "running";
                        break;
                    }
                } catch (e14) {}
            }
            var frameChanged = null;
            if (actualSize.width && reqW) {
                frameChanged = (actualSize.width === reqW && actualSize.height === reqH);
            }
            return __dropaiStringify({ ok: true, method: method, newSequenceName: String(newSeq.name), originalSequenceName: String(seq.name), aspect: { numerator: num, denominator: den }, motionPreset: motion, requestedFrameSize: (reqW && reqH) ? { width: reqW, height: reqH } : null, actualFrameSize: (actualSize.width && actualSize.height) ? actualSize : null, frameSizeChanged: frameChanged, rescaledClips: rescaled, analysisState: analysisState, analysisFlag: analysisFlag, note: frameChanged === false ? "The new sequence's frame size differs from the requested size (sequence settings are read-only via ExtendScript) — resize it in Sequence Settings by hand." : (analysisState === "running" ? "Auto Reframe analysis is still running on the new sequence." : "") });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase C step 8 (§6.5) — build a selects sequence from a plan:
    // {sequenceName, items: [{sourcePath, startSec, endSec}], stabilize}.
    // Creates the sequence (feature-detected), imports each source
    // (reuse-if-imported), inserts on V0 at the running position, trims
    // to the source range, and verifies each landing. Per-clip skips
    // are reported, never hidden; an all-skipped plan is an error.
    buildSelectsSequence: function (plan) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence — open a sequence before building selects", code: "no-active-sequence" });
            }
            if (!plan || !__dropaiPhaseCIsArray(plan.items) || plan.items.length === 0) {
                return __dropaiStringify({ error: "selects plan needs at least one item", code: "bad-plan" });
            }
            var name = (plan.sequenceName && String(plan.sequenceName).length > 0) ? String(plan.sequenceName) : "DropAI Selects";
            var newSeq = null;
            try {
                if (typeof app.project.createNewSequence !== "function") {
                    return __dropaiStringify({ error: "app.project.createNewSequence is not available on this build — create the selects sequence by hand", code: "sequence-create-unavailable" });
                }
                newSeq = app.project.createNewSequence(name);
            } catch (e0) {
                return __dropaiStringify({ error: "createNewSequence failed: " + String(e0), code: "sequence-create-failed" });
            }
            if (!newSeq) {
                return __dropaiStringify({ error: "createNewSequence returned nothing", code: "sequence-create-failed" });
            }
            var track = newSeq.videoTracks[0];
            if (!track) {
                return __dropaiStringify({ error: "the new sequence has no video track", code: "no-video-track" });
            }
            var placed = [], skipped = [], runningSec = 0, i, it, imp, ins, clip, inT, outT;
            for (i = 0; i < plan.items.length; i++) {
                it = plan.items[i];
                if (!it || !it.sourcePath || !__dropaiPhaseCFinite(Number(it.startSec)) || !__dropaiPhaseCFinite(Number(it.endSec)) || !(Number(it.endSec) > Number(it.startSec))) {
                    skipped.push({ index: i, reason: "item has an invalid sourcePath or range" });
                    continue;
                }
                imp = __dropaiPhaseCImportReuse(it.sourcePath);
                if (imp.error) {
                    skipped.push({ index: i, sourcePath: it.sourcePath, reason: imp.error });
                    continue;
                }
                ins = __dropaiPhaseCInsertOnTrack(newSeq, 0, imp.item, __dropaiPhaseCTicks(runningSec));
                if (ins.error) {
                    skipped.push({ index: i, sourcePath: it.sourcePath, reason: ins.error });
                    continue;
                }
                clip = ins.clip;
                try {
                    inT = new Time();
                    inT.ticks = __dropaiPhaseCTicks(it.startSec);
                    outT = new Time();
                    outT.ticks = __dropaiPhaseCTicks(it.endSec);
                    clip.inPoint = inT;
                    clip.outPoint = outT;
                } catch (e1) {}
                var stab = { requested: !!plan.stabilize, applied: false, reason: "" };
                if (plan.stabilize) {
                    try {
                        var qeSeq = __dropaiQeSequence();
                        if (!qeSeq) {
                            stab.reason = "qe-unavailable";
                        } else {
                            var add = __dropaiAddEffectToClip(0, ins.clipIndex, "Warp Stabilizer");
                            if (add.ok) {
                                stab.applied = true;
                            } else {
                                stab.reason = add.error || "stabilizer not added";
                            }
                        }
                    } catch (e2) {
                        stab.reason = String(e2);
                    }
                }
                var cnm = "";
                try {
                    cnm = String(clip.name);
                } catch (e3) {}
                placed.push({ index: i, sourcePath: it.sourcePath, startSec: runningSec, endSec: runningSec + (Number(it.endSec) - Number(it.startSec)), track: 0, clipIndex: ins.clipIndex, clipName: cnm, stabilize: stab });
                runningSec += (Number(it.endSec) - Number(it.startSec));
            }
            if (placed.length === 0) {
                return __dropaiStringify({ error: "no selects could be placed — every item was skipped", code: "no-selects-placed", skipped: skipped });
            }
            return __dropaiStringify({ ok: true, sequenceName: name, placed: placed, skipped: skipped, totalDurationSec: Math.round(runningSec * 1000) / 1000, note: "Open the new sequence to review the selects; the source sequence is untouched." });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase C step 8 (§6.5) — place selects at markers on the ACTIVE
    // sequence: markers [{timeSec}] paired with items [{sourcePath,
    // startSec, endSec}] onto an empty/top video track (never an
    // occupied one), video only so no audio routing is involved.
    placeSelectsAtMarkers: function (markers, items) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence", code: "no-active-sequence" });
            }
            if (!__dropaiPhaseCIsArray(markers) || markers.length === 0) {
                return __dropaiStringify({ error: "placeSelectsAtMarkers needs at least one marker time", code: "bad-markers" });
            }
            if (!__dropaiPhaseCIsArray(items) || items.length === 0) {
                return __dropaiStringify({ error: "placeSelectsAtMarkers needs at least one select item", code: "bad-items" });
            }
            var earliest = Number(markers[0].timeSec);
            var mi;
            for (mi = 1; mi < markers.length; mi++) {
                if (Number(markers[mi].timeSec) < earliest) {
                    earliest = Number(markers[mi].timeSec);
                }
            }
            var ded = __dropaiPhaseCDedicatedTrack(seq, __dropaiPhaseCTicks(earliest));
            if (ded.error) {
                return __dropaiStringify(ded);
            }
            var placed = [], skipped = [], n = Math.min(markers.length, items.length), i, it, imp, ins, clip, inT, outT, cnm;
            for (i = 0; i < n; i++) {
                it = items[i];
                if (!it || !it.sourcePath || !__dropaiPhaseCFinite(Number(it.startSec)) || !__dropaiPhaseCFinite(Number(it.endSec)) || !(Number(it.endSec) > Number(it.startSec))) {
                    skipped.push({ index: i, reason: "item has an invalid sourcePath or range" });
                    continue;
                }
                imp = __dropaiPhaseCImportReuse(it.sourcePath);
                if (imp.error) {
                    skipped.push({ index: i, sourcePath: it.sourcePath, reason: imp.error });
                    continue;
                }
                ins = __dropaiPhaseCInsertOnTrack(seq, ded.trackIndex, imp.item, __dropaiPhaseCTicks(markers[i].timeSec));
                if (ins.error) {
                    skipped.push({ index: i, sourcePath: it.sourcePath, reason: ins.error });
                    continue;
                }
                clip = ins.clip;
                try {
                    inT = new Time();
                    inT.ticks = __dropaiPhaseCTicks(it.startSec);
                    outT = new Time();
                    outT.ticks = __dropaiPhaseCTicks(it.endSec);
                    clip.inPoint = inT;
                    clip.outPoint = outT;
                } catch (e0) {}
                try {
                    cnm = String(clip.name);
                } catch (e1) {
                    cnm = "";
                }
                placed.push({ index: i, markerSec: Number(markers[i].timeSec), sourcePath: it.sourcePath, track: ded.trackIndex, clipIndex: ins.clipIndex, clipName: cnm });
            }
            if (placed.length === 0) {
                return __dropaiStringify({ error: "no selects could be placed at markers — every item was skipped", code: "no-selects-placed", skipped: skipped });
            }
            return __dropaiStringify({ ok: true, track: ded.trackIndex, trackAdded: ded.added, placed: placed, skipped: skipped });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase C step 11 (§6.12) — apply zoom moments on adjustment-layer
    // clips: WIPE-then-re-add (prior Drop AI zoom clips are removed
    // first, by in-session identity and by name prefix, so scales
    // never compound), insert donor adjustment-layer clips on a
    // dedicated track, and keyframe the Transform effect's Scale.
    // Motion Scale is deliberately NOT used: it scales the layer's own
    // bounds and leaves the picture unchanged, while Transform scales
    // the composited result (the actual punch-in). Cover scale: when
    // the sequence frame is larger than the donor frame (default
    // 1920x1080), the base scale grows by the cover ratio so the
    // punch-in still covers the frame.
    applyZooms: function (moments, opts) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence", code: "no-active-sequence" });
            }
            var o = opts || {};
            if (!__dropaiPhaseCIsArray(moments) || moments.length === 0) {
                return __dropaiStringify({ error: "no zoom moments to apply — detection returned nothing", code: "no-moments" });
            }
            var scalePercent = (__dropaiPhaseCFinite(Number(o.scalePercent)) && Number(o.scalePercent) > 100) ? Number(o.scalePercent) : 115;
            var easing = (o.easing === "linear") ? "linear" : "smooth-in-ramp-out";
            var effectNames = __dropaiPhaseCIsArray(o.effectNames) && o.effectNames.length > 0 ? o.effectNames : ["Transform"];
            var donorW = __dropaiPhaseCFinite(Number(o.donorWidth)) ? Number(o.donorWidth) : 1920;
            var donorH = __dropaiPhaseCFinite(Number(o.donorHeight)) ? Number(o.donorHeight) : 1080;
            // Sort + merge overlaps (the same merge the JS picker does).
            var sorted = [], i, m;
            for (i = 0; i < moments.length; i++) {
                m = moments[i];
                if (m && __dropaiPhaseCFinite(Number(m.startSec)) && __dropaiPhaseCFinite(Number(m.endSec)) && Number(m.endSec) > Number(m.startSec)) {
                    sorted.push({ startSec: Number(m.startSec), endSec: Number(m.endSec) });
                }
            }
            sorted.sort(function (a, b) { return a.startSec - b.startSec; });
            var merged = [];
            for (i = 0; i < sorted.length; i++) {
                var last = merged[merged.length - 1];
                if (last && sorted[i].startSec <= last.endSec) {
                    if (sorted[i].endSec > last.endSec) {
                        last.endSec = sorted[i].endSec;
                    }
                } else {
                    merged.push(sorted[i]);
                }
            }
            if (merged.length === 0) {
                return __dropaiStringify({ error: "no valid zoom moments to apply", code: "no-moments" });
            }
            var wipedStore = __dropaiPhaseCWipeClips(__dropaiPhaseCZoomClips, "DropAI-Zoom");
            var wipedByName = __dropaiPhaseCWipeByName(seq, "DropAI-Zoom");
            var adj = __dropaiPhaseCAdjustmentItem(o.donorPath, o.adjustmentClipName);
            if (adj.error) {
                return __dropaiStringify(adj);
            }
            var ded = __dropaiPhaseCDedicatedTrack(seq, __dropaiPhaseCTicks(merged[0].startSec));
            if (ded.error) {
                return __dropaiStringify(ded);
            }
            var size = __dropaiPhaseCSeqSize(seq);
            var coverScale = 100;
            if (size.width && size.height && (size.width > donorW || size.height > donorH)) {
                var rx = size.width / donorW, ry = size.height / donorH;
                coverScale = Math.max(rx, ry) * 100;
            }
            var peakScale = coverScale * scalePercent / 100;
            var applied = [], skipped = [], qeSeq = __dropaiQeSequence();
            for (i = 0; i < merged.length; i++) {
                var mm = merged[i];
                var ins = __dropaiPhaseCInsertOnTrack(seq, ded.trackIndex, adj.item, __dropaiPhaseCTicks(mm.startSec));
                if (ins.error) {
                    skipped.push({ index: i, startSec: mm.startSec, endSec: mm.endSec, reason: ins.error });
                    continue;
                }
                var clip = ins.clip;
                // Trim the adjustment clip to the moment.
                try {
                    var inT2 = new Time();
                    inT2.ticks = __dropaiPhaseCTicks(0);
                    var outT2 = new Time();
                    outT2.ticks = __dropaiPhaseCTicks(mm.endSec - mm.startSec);
                    clip.inPoint = inT2;
                    clip.outPoint = outT2;
                } catch (e0) {}
                __dropaiPhaseCTryName(clip, "DropAI-Zoom-" + (i + 1));
                __dropaiPhaseCZoomClips.push({ clip: clip });
                var fxAdded = false, fxError = "";
                if (qeSeq && typeof qeSeq.getVideoTrackAt === "function") {
                    try {
                        var qeTrack = qeSeq.getVideoTrackAt(ded.trackIndex);
                        var qeItem = qeTrack.getItemAt(ins.clipIndex);
                        if (qeItem && typeof qeItem.addVideoEffect === "function") {
                            var fx = null, ei;
                            for (ei = 0; ei < effectNames.length; ei++) {
                                try {
                                    fx = qe.project.getVideoEffectByName(String(effectNames[ei]));
                                } catch (e1) {
                                    fx = null;
                                }
                                if (fx) {
                                    break;
                                }
                            }
                            if (fx) {
                                qeItem.addVideoEffect(fx);
                                fxAdded = true;
                            } else {
                                fxError = "Transform effect not found under any supplied name (" + effectNames.join(", ") + ") — check the Effects panel (names are localised)";
                            }
                        } else {
                            fxError = "QE track item does not support addVideoEffect";
                        }
                    } catch (e2) {
                        fxError = String(e2);
                    }
                } else {
                    fxError = "QE DOM unavailable on this build — the official ExtendScript API cannot add effects";
                }
                var keys = __dropaiPhaseCZoomKeys(mm.startSec, mm.endSec, peakScale, easing);
                var kw = { written: 0, method: "none", reason: "effect-not-added" };
                if (fxAdded) {
                    kw = __dropaiPhaseCWriteParamKeyframes(clip, effectNames, "Scale", keys);
                }
                applied.push({ index: i, startSec: mm.startSec, endSec: mm.endSec, track: ded.trackIndex, clipIndex: ins.clipIndex, effectAdded: fxAdded, effectError: fxError, peakScale: Math.round(peakScale * 100) / 100, keyframesWritten: kw.written, keyframesExpected: keys.length, keyframeMethod: kw.method, keyframeReason: kw.reason });
            }
            if (applied.length === 0) {
                return __dropaiStringify({ error: "no zooms could be applied — every moment was skipped", code: "no-zooms-applied", skipped: skipped });
            }
            return __dropaiStringify({ ok: true, track: ded.trackIndex, trackAdded: ded.added, wipedFromStore: wipedStore, wipedByName: wipedByName, coverScale: Math.round(coverScale * 100) / 100, scalePercent: scalePercent, peakScale: Math.round(peakScale * 100) / 100, applied: applied, skipped: skipped, note: "Re-applying wipes prior Drop AI zoom clips first, so the peak scale is the same on every apply — scales never compound." });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase C step 11 — remove only Drop AI zoom clips (in-session
    // identity + name prefix). Anything else on the timeline is left
    // exactly where it is.
    removeZooms: function () {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence", code: "no-active-sequence" });
            }
            var fromStore = __dropaiPhaseCWipeClips(__dropaiPhaseCZoomClips, "DropAI-Zoom");
            var byName = __dropaiPhaseCWipeByName(seq, "DropAI-Zoom");
            return __dropaiStringify({ ok: true, removedFromStore: fromStore, removedByName: byName, removed: fromStore + byName });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    },

    // Phase C step 12 (§6.13) — apply a Drop AI effect stack
    // (format dropai-effect-stack/1) via the QE effect API: add each
    // recorded effect (lookup by display name, match name as fallback),
    // write values and keyframes through component parameters, and
    // read values back for comparison. Target: either an existing clip
    // (trackIndex + clipIndex) or a fresh adjustment-layer clip from a
    // donor (donorPath / adjustmentClipName + startSec + durationSec).
    // Re-applying does not duplicate effects: an effect already on the
    // clip is updated in place and reported as updated.
    applyEffectStack: function (stack, opts) {
        try {
            var seq = app.project.activeSequence;
            if (!seq) {
                return __dropaiStringify({ error: "no active sequence", code: "no-active-sequence" });
            }
            var o = opts || {};
            if (!stack || stack.format !== "dropai-effect-stack/1" || !__dropaiPhaseCIsArray(stack.effects) || stack.effects.length === 0) {
                return __dropaiStringify({ error: "effect stack must be Drop AI format dropai-effect-stack/1 with at least one effect", code: "bad-stack" });
            }
            var clip = null, clipIndex = -1, trackIndex = -1, clipStartSec = 0, clipEndSec = null, isAdjustment = false;
            if (typeof o.trackIndex === "number" && typeof o.clipIndex === "number") {
                trackIndex = o.trackIndex;
                clipIndex = o.clipIndex;
                var tr = seq.videoTracks[trackIndex];
                if (!tr) {
                    return __dropaiStringify({ error: "video track not found: " + trackIndex, code: "track-not-found" });
                }
                var tclips = __dropaiTrackClips(tr);
                clip = tclips[clipIndex];
                if (!clip) {
                    return __dropaiStringify({ error: "clip not found: track " + trackIndex + " index " + clipIndex, code: "clip-not-found" });
                }
                clipStartSec = __dropaiPhaseCSec(clip.start.ticks);
                clipEndSec = __dropaiPhaseCSec(clip.end.ticks);
            } else {
                if (!__dropaiPhaseCFinite(Number(o.startSec)) || !__dropaiPhaseCFinite(Number(o.durationSec)) || !(Number(o.durationSec) > 0)) {
                    return __dropaiStringify({ error: "adjustment-layer stacks need startSec and a positive durationSec (or an existing trackIndex + clipIndex)", code: "bad-target" });
                }
                var adj = __dropaiPhaseCAdjustmentItem(o.donorPath, o.adjustmentClipName);
                if (adj.error) {
                    return __dropaiStringify(adj);
                }
                var ded = __dropaiPhaseCDedicatedTrack(seq, __dropaiPhaseCTicks(o.startSec));
                if (ded.error) {
                    return __dropaiStringify(ded);
                }
                var ins = __dropaiPhaseCInsertOnTrack(seq, ded.trackIndex, adj.item, __dropaiPhaseCTicks(o.startSec));
                if (ins.error) {
                    return __dropaiStringify(ins);
                }
                clip = ins.clip;
                clipIndex = ins.clipIndex;
                trackIndex = ded.trackIndex;
                isAdjustment = true;
                clipStartSec = Number(o.startSec);
                clipEndSec = Number(o.startSec) + Number(o.durationSec);
                try {
                    var inT3 = new Time();
                    inT3.ticks = __dropaiPhaseCTicks(0);
                    var outT3 = new Time();
                    outT3.ticks = __dropaiPhaseCTicks(o.durationSec);
                    clip.inPoint = inT3;
                    clip.outPoint = outT3;
                } catch (e0) {}
                __dropaiPhaseCTryName(clip, "DropAI-Stack-" + String(stack.name));
                __dropaiPhaseCStackClips.push({ clip: clip });
            }
            var settleSec = (o.intro === true) ? ((__dropaiPhaseCFinite(Number(o.settleSec)) && Number(o.settleSec) >= 0) ? Number(o.settleSec) : 0.5) : 0;
            var qeSeq = __dropaiQeSequence();
            var effectsOut = [], duplicatesSkipped = 0, totalDropped = 0, ei, fx, names, already, qeItem, fxObj, added;
            for (ei = 0; ei < stack.effects.length; ei++) {
                fx = stack.effects[ei];
                if (!fx || !fx.displayName) {
                    effectsOut.push({ displayName: "", error: "effect without a displayName" });
                    continue;
                }
                names = [String(fx.displayName)];
                if (fx.matchName && String(fx.matchName) !== String(fx.displayName)) {
                    names.push(String(fx.matchName));
                }
                already = false;
                try {
                    var comps = clip.components;
                    var ci2;
                    for (ci2 = 0; ci2 < comps.numItems; ci2++) {
                        if (names.indexOf(String(comps[ci2].displayName)) >= 0) {
                            already = true;
                            break;
                        }
                    }
                } catch (e1) {}
                added = false;
                var addError = "";
                if (!already) {
                    if (qeSeq && typeof qeSeq.getVideoTrackAt === "function") {
                        try {
                            qeItem = qeSeq.getVideoTrackAt(trackIndex).getItemAt(clipIndex);
                            if (qeItem && typeof qeItem.addVideoEffect === "function") {
                                fxObj = null;
                                var ni;
                                for (ni = 0; ni < names.length; ni++) {
                                    try {
                                        fxObj = qe.project.getVideoEffectByName(names[ni]);
                                    } catch (e2) {
                                        fxObj = null;
                                    }
                                    if (fxObj) {
                                        break;
                                    }
                                }
                                if (fxObj) {
                                    qeItem.addVideoEffect(fxObj);
                                    added = true;
                                } else {
                                    addError = "effect not found under " + names.join(" / ");
                                }
                            } else {
                                addError = "QE track item does not support addVideoEffect";
                            }
                        } catch (e3) {
                            addError = String(e3);
                        }
                    } else {
                        addError = "QE DOM unavailable on this build";
                    }
                    if (!already && !added && addError) {
                        effectsOut.push({ displayName: String(fx.displayName), added: false, updated: false, error: addError });
                        continue;
                    }
                } else {
                    duplicatesSkipped++;
                }
                var valuesOut = [], vi, vw;
                var vals = __dropaiPhaseCIsArray(fx.values) ? fx.values : [];
                for (vi = 0; vi < vals.length; vi++) {
                    vw = __dropaiPhaseCWriteParamValue(clip, names, vals[vi].name, vals[vi].value);
                    valuesOut.push({ name: vals[vi].name, written: vw.written, readback: vw.readback, reason: vw.reason });
                }
                var keysOut = [], dropped = 0, kfs = __dropaiPhaseCIsArray(fx.keyframes) ? fx.keyframes : [], kf, ki2, absKeys;
                for (ki2 = 0; ki2 < kfs.length; ki2++) {
                    kf = kfs[ki2];
                    if (!kf || !__dropaiPhaseCIsArray(kf.times) || !__dropaiPhaseCIsArray(kf.values) || kf.times.length !== kf.values.length) {
                        keysOut.push({ property: kf ? kf.property : "", error: "keyframe times/values must be parallel arrays" });
                        continue;
                    }
                    absKeys = [];
                    var ti2;
                    for (ti2 = 0; ti2 < kf.times.length; ti2++) {
                        var at = clipStartSec + Number(kf.times[ti2]) - settleSec;
                        if (at < clipStartSec) {
                            at = clipStartSec;
                        }
                        if (clipEndSec !== null && at > clipEndSec) {
                            dropped++;
                            continue;
                        }
                        absKeys.push({ timeSec: Math.round(at * 1000) / 1000, value: kf.values[ti2] });
                    }
                    if (absKeys.length > 0) {
                        var kw2 = __dropaiPhaseCWriteParamKeyframes(clip, names, kf.property, absKeys);
                        keysOut.push({ property: kf.property, written: kw2.written, expected: absKeys.length, method: kw2.method, reason: kw2.reason });
                    }
                }
                totalDropped += dropped;
                effectsOut.push({ displayName: String(fx.displayName), added: added, updated: already, values: valuesOut, keyframes: keysOut, droppedKeys: dropped });
            }
            return __dropaiStringify({ ok: true, stack: String(stack.name), track: trackIndex, clipIndex: clipIndex, isAdjustment: isAdjustment, clipStartSec: clipStartSec, clipEndSec: clipEndSec, intro: o.intro === true, settleSec: settleSec, effects: effectsOut, duplicatesSkipped: duplicatesSkipped, droppedKeys: totalDropped });
        } catch (e) {
            return __dropaiStringify({ error: String(e) });
        }
    }
};
