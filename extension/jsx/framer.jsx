/**
 * Framer - Premiere Pro host script (ExtendScript / ES3)
 * -----------------------------------------------------
 * Everything that touches the Premiere DOM lives here. The panel does the
 * geometry and hands over a plan; this file creates the vertical sequence,
 * stacks one copy of the source clip per layer, and writes Crop and Motion
 * values onto each copy.
 *
 * Every entry point returns a JSON string: {"ok":true, ...} or
 * {"ok":false,"error":"..."} plus a "log" array, so failures surface in the
 * panel instead of in a modal alert nobody can copy out of.
 *
 * Deliberately defensive: names of effects and parameters are localised, and
 * several APIs came and went across versions, so lookups try a few spellings
 * and fall back to documented parameter ordering.
 */

// @include "json2.jsx"
// @include "mp4dims.jsx"

// ---------------------------------------------------------------------------
// Small helpers (ES3 - no forEach/map/indexOf on arrays, no let/const)
// ---------------------------------------------------------------------------

var FRAMER_VERSION = '1.3.1';

function fLog(log, msg) {
    if (log) { log.push(String(msg)); }
}

function fIndexOf(arr, value) {
    for (var i = 0; i < arr.length; i++) { if (arr[i] === value) { return i; } }
    return -1;
}

function fSafe(fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
}

function fStr(v) {
    if (v === undefined || v === null) { return ''; }
    return String(v);
}

function fResult(obj, log) {
    obj.log = log || [];
    obj.version = FRAMER_VERSION;
    return JSON.stringify(obj);
}

function fError(message, log) {
    return fResult({ ok: false, error: fStr(message) }, log);
}

/** Lowercase, strip spaces - so "Gaussian Blur" matches "gaussianblur". */
function fKey(s) {
    return fStr(s).toLowerCase().replace(/[\s_\-]/g, '');
}

// ---------------------------------------------------------------------------
// Project item / source discovery
// ---------------------------------------------------------------------------

/** Depth-first walk of the project panel, collecting every footage item. */
function fAllProjectItems(root, out) {
    out = out || [];
    var children = fSafe(function () { return root.children; }, null);
    if (!children) { return out; }
    for (var i = 0; i < children.numItems; i++) {
        var item = children[i];
        out.push(item);
        fAllProjectItems(item, out);
    }
    return out;
}

function fFindProjectItemByNodeId(nodeId) {
    var items = fAllProjectItems(app.project.rootItem, []);
    for (var i = 0; i < items.length; i++) {
        if (fSafe(function () { return items[i].nodeId; }, null) === nodeId) { return items[i]; }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Whole sequences as the source
// ---------------------------------------------------------------------------

var TICKS_PER_SECOND = 254016000000;

function fTicksToSeconds(ticks) {
    var n = Number(ticks);
    return isFinite(n) ? n / TICKS_PER_SECOND : 0;
}

/** Length of a sequence in seconds: the end of its last clip. */
function fSequenceSeconds(seq) {
    return fTicksToSeconds(fSafe(function () { return seq.end; }, 0));
}

function fSequenceById(id) {
    if (!id) { return null; }
    var all = fSafe(function () { return app.project.sequences; }, null);
    var n = all ? fSafe(function () { return all.numSequences; }, 0) : 0;
    for (var i = 0; i < n; i++) {
        var seq = fSafe(function () { return all[i]; }, null);
        if (seq && fStr(fSafe(function () { return seq.sequenceID; }, '')) === fStr(id)) { return seq; }
    }
    return null;
}

/** The project item behind a sequence - what gets placed to nest it. */
function fSequenceProjectItem(seq) {
    var item = fSafe(function () { return seq.projectItem; }, null);
    if (item) { return item; }
    var name = fSafe(function () { return seq.name; }, null);
    var items = fAllProjectItems(app.project.rootItem, []);
    for (var i = 0; i < items.length; i++) {
        if (fSafe(function () { return items[i].isSequence(); }, false) &&
            fSafe(function () { return items[i].name; }, '') === name) { return items[i]; }
    }
    return null;
}

/**
 * Source pixel dimensions for a project item. The DOM has no direct property,
 * so try, in order:
 *   1. XMP videoFrameSize - written either as attributes or as child elements
 *   2. the project's Video Info column, e.g. "1920 x 1080 (1.0)"
 *   3. the MP4/MOV header itself, which needs no metadata at all
 * Returns null when none of those work; the panel then falls back to the size
 * of the frame Premiere renders, and says so.
 */
function fSourceDimensions(projectItem, log) {
    var xmp = fSafe(function () { return projectItem.getXMPMetadata(); }, '');
    if (xmp) {
        var w = xmp.match(/stDim:w\s*=\s*"(\d+)"/) || xmp.match(/<stDim:w>\s*(\d+)\s*</);
        var h = xmp.match(/stDim:h\s*=\s*"(\d+)"/) || xmp.match(/<stDim:h>\s*(\d+)\s*</);
        if (w && h && fPlausibleSize(w[1], h[1])) {
            fLog(log, 'source dimensions from XMP: ' + w[1] + 'x' + h[1]);
            return { width: parseInt(w[1], 10), height: parseInt(h[1], 10), from: 'xmp' };
        }
        fLog(log, 'XMP carries no frame size');
    } else {
        fLog(log, 'no XMP metadata on this item');
    }

    var meta = fSafe(function () { return projectItem.getProjectMetadata(); }, '');
    if (meta) {
        var m = meta.match(/Column\.Intrinsic\.(?:VideoInfo|ImageSize)[^>]*>\s*(\d+)\s*[xX×]\s*(\d+)/);
        if (m && fPlausibleSize(m[1], m[2])) {
            fLog(log, 'source dimensions from project metadata: ' + m[1] + 'x' + m[2]);
            return { width: parseInt(m[1], 10), height: parseInt(m[2], 10), from: 'projectMetadata' };
        }
        fLog(log, 'project metadata carries no Video Info size');
    }

    var mediaPath = fMediaPath(projectItem);
    if (mediaPath) {
        var header = fIsoVideoSizeOfFile(mediaPath);
        if (header && fPlausibleSize(header.width, header.height)) {
            fLog(log, 'source dimensions from the file header: ' + header.width + 'x' + header.height +
                      (header.rotated ? ' (rotated track)' : ''));
            return { width: header.width, height: header.height, from: 'fileHeader' };
        }
        fLog(log, 'file header unreadable (not MP4/MOV, or no video track)');
    }

    fLog(log, 'could not determine source dimensions');
    return null;
}

function fPlausibleSize(w, h) {
    var width = Number(w), height = Number(h);
    return width >= 16 && height >= 16 && width <= 16384 && height <= 16384;
}

function fMediaPath(projectItem) {
    return fSafe(function () { return projectItem.getMediaPath(); }, '');
}

/**
 * What should we reframe? Preference order:
 *   1. a clip selected on the active sequence (keeps its trim)
 *   2. a single item selected in the project panel
 */
function fResolveSource(log) {
    var seq = fSafe(function () { return app.project.activeSequence; }, null);

    if (seq) {
        var selection = fSafe(function () { return seq.getSelection(); }, null);
        if (selection && selection.length > 0) {
            for (var i = 0; i < selection.length; i++) {
                var trackItem = selection[i];
                var pItem = fSafe(function () { return trackItem.projectItem; }, null);
                if (!pItem) { continue; }
                fLog(log, 'source: clip selected on sequence "' + fSafe(function () { return seq.name; }, '?') + '"');
                return {
                    projectItem: pItem,
                    trackItem: trackItem,
                    origin: 'sequenceSelection',
                    inPoint: fSafe(function () { return trackItem.inPoint.seconds; }, 0),
                    outPoint: fSafe(function () { return trackItem.outPoint.seconds; }, 0),
                    // Sequence time, which is what a rendered still is addressed by.
                    seqStart: fSafe(function () { return trackItem.start.seconds; }, null),
                    seqEnd: fSafe(function () { return trackItem.end.seconds; }, null),
                    sequence: seq
                };
            }
        }
    }

    var projSel = fSafe(function () { return app.project.getSelection(); }, null);
    if (projSel && projSel.length > 0) {
        for (var j = 0; j < projSel.length; j++) {
            var candidate = projSel[j];
            var clipType = fSafe(function () { return ProjectItemType.CLIP; }, 1);
            if (fSafe(function () { return candidate.type; }, -1) === clipType ||
                fMediaPath(candidate)) {
                fLog(log, 'source: item selected in the project panel');
                return {
                    projectItem: candidate,
                    trackItem: null,
                    origin: 'projectSelection',
                    inPoint: fSafe(function () { return candidate.getInPoint().seconds; }, 0),
                    outPoint: fSafe(function () { return candidate.getOutPoint().seconds; }, 0),
                    sequence: seq
                };
            }
        }
    }

    return null;
}

// ---------------------------------------------------------------------------
// Entry point: diagnostics
// ---------------------------------------------------------------------------

function framerDiagnostics() {
    var log = [];
    try {
        var qeOk = false;
        try { app.enableQE(); qeOk = (typeof qe !== 'undefined' && !!qe.project); } catch (e) { qeOk = false; }

        var seq = fSafe(function () { return app.project.activeSequence; }, null);
        var caps = {
            createNewSequenceFromClips: fSafe(function () { return typeof app.project.createNewSequenceFromClips === 'function'; }, false),
            createNewSequence: fSafe(function () { return typeof app.project.createNewSequence === 'function'; }, false),
            sequenceGetSettings: !!(seq && fSafe(function () { return typeof seq.getSettings === 'function'; }, false)),
            sequenceSetSettings: !!(seq && fSafe(function () { return typeof seq.setSettings === 'function'; }, false)),
            exportFramePNG: !!(seq && fSafe(function () { return typeof seq.exportFramePNG === 'function'; }, false)),
            exportFrameJPEG: !!(seq && fSafe(function () { return typeof seq.exportFrameJPEG === 'function'; }, false)),
            qe: qeOk
        };

        return fResult({
            ok: true,
            app: {
                version: fSafe(function () { return app.version; }, '?'),
                build: fSafe(function () { return app.build; }, '?'),
                locale: fSafe(function () { return $.locale; }, '?')
            },
            project: {
                open: !!fSafe(function () { return app.project; }, null),
                name: fSafe(function () { return app.project.name; }, ''),
                path: fSafe(function () { return app.project.path; }, ''),
                sequenceCount: fSafe(function () { return app.project.sequences.numSequences; }, 0)
            },
            activeSequence: seq ? {
                name: fSafe(function () { return seq.name; }, ''),
                width: fSafe(function () { return seq.frameSizeHorizontal; }, null),
                height: fSafe(function () { return seq.frameSizeVertical; }, null),
                videoTracks: fSafe(function () { return seq.videoTracks.numTracks; }, 0),
                audioTracks: fSafe(function () { return seq.audioTracks.numTracks; }, 0)
            } : null,
            capabilities: caps
        }, log);
    } catch (e) {
        return fError('diagnostics failed: ' + e, log);
    }
}

// ---------------------------------------------------------------------------
// Entry point: inspect the current selection
// ---------------------------------------------------------------------------

/** framerInspect in whole-sequence mode: the active sequence is the source. */
function fInspectSequence(log) {
    var seq = fSafe(function () { return app.project.activeSequence; }, null);
    if (!seq) { return fError('Open the edited horizontal sequence in the timeline first.', log); }

    var name = fSafe(function () { return seq.name; }, '');
    var item = fSequenceProjectItem(seq);
    if (!item) { return fError('Premiere did not expose the project item for "' + name + '".', log); }

    var length = fSequenceSeconds(seq);
    if (!(length > 0)) { return fError('"' + name + '" is empty - there is nothing to reframe.', log); }

    var width = fSafe(function () { return seq.frameSizeHorizontal; }, null);
    var height = fSafe(function () { return seq.frameSizeVertical; }, null);
    if (width && height && Number(height) > Number(width)) {
        // Most likely the vertical sequence a build just opened.
        return fError('"' + name + '" is already vertical (' + width + 'x' + height + '). Open the horizontal ' +
                      'sequence in the timeline, then press Use whole sequence.', log);
    }
    fLog(log, 'source: the whole sequence "' + name + '", ' + length.toFixed(2) + 's, ' + width + 'x' + height);

    return fResult({
        ok: true,
        source: {
            kind: 'sequence',
            name: name,
            nodeId: fSafe(function () { return item.nodeId; }, ''),
            sequenceId: fStr(fSafe(function () { return seq.sequenceID; }, '')),
            mediaPath: '',
            // A nested sequence is exactly its frame size, whatever the clips inside are.
            width: width,
            height: height,
            dimensionsFrom: 'sequence frame',
            origin: 'activeSequence',
            inPoint: 0,
            outPoint: length,
            clipDuration: length,
            seqStart: 0,
            seqEnd: length,
            mediaDuration: length,
            hasAudio: null,
            hasVideo: true
        },
        sequence: { name: name, width: width, height: height }
    }, log);
}

/**
 * framerInspect(argJson)
 *
 * args = { mode: 'clip' | 'sequence' }. 'clip' (the default) reads the
 * selected clip; 'sequence' takes the whole active sequence as the source.
 */
function framerInspect(argJson) {
    var log = [];
    try {
        if (!app.project) { return fError('No project is open.', log); }

        var args = {};
        if (argJson) { try { args = JSON.parse(argJson) || {}; } catch (eArgs) { args = {}; } }
        if (args.mode === 'sequence') { return fInspectSequence(log); }

        var src = fResolveSource(log);
        if (!src) {
            return fError('Select the horizontal clip first - either on a sequence or in the Project panel.', log);
        }

        var dims = fSourceDimensions(src.projectItem, log);
        var duration = fSafe(function () { return src.projectItem.getOutPoint().seconds - src.projectItem.getInPoint().seconds; }, 0);

        return fResult({
            ok: true,
            source: {
                kind: 'clip',
                name: fSafe(function () { return src.projectItem.name; }, ''),
                nodeId: fSafe(function () { return src.projectItem.nodeId; }, ''),
                mediaPath: fMediaPath(src.projectItem),
                width: dims ? dims.width : null,
                height: dims ? dims.height : null,
                dimensionsFrom: dims ? dims.from : null,
                origin: src.origin,
                inPoint: src.inPoint,
                outPoint: src.outPoint,
                clipDuration: src.outPoint - src.inPoint,
                seqStart: (src.seqStart === undefined) ? null : src.seqStart,
                seqEnd: (src.seqEnd === undefined) ? null : src.seqEnd,
                mediaDuration: duration,
                hasAudio: fSourceHasAudio(src.projectItem),
                hasVideo: fSafe(function () { return src.projectItem.hasVideo(); }, true)
            },
            sequence: src.sequence ? {
                name: fSafe(function () { return src.sequence.name; }, ''),
                width: fSafe(function () { return src.sequence.frameSizeHorizontal; }, null),
                height: fSafe(function () { return src.sequence.frameSizeVertical; }, null)
            } : null
        }, log);
    } catch (e) {
        return fError('inspect failed: ' + e, log);
    }
}

// ---------------------------------------------------------------------------
// Entry point: render reference stills from the active sequence
// ---------------------------------------------------------------------------

var STILL_PREFIX = 'framer_still_';

function fIsWindows() {
    return fStr(fSafe(function () { return $.os; }, '')).indexOf('Windows') !== -1;
}

/**
 * Remove stills left over from earlier renders; they are only ever temporary.
 * Only stills with the same tag go, so a safe-zone refresh cannot delete a
 * reference frame the panel is still loading, or the other way round.
 */
function fCleanStills(folder, tag) {
    var old = fSafe(function () { return folder.getFiles(STILL_PREFIX + tag + '_*'); }, null);
    if (!old) { return; }
    for (var i = 0; i < old.length; i++) {
        fSafe(function () { old[i].remove(); return true; }, false);
    }
}

/**
 * Wait for Premiere to finish writing one of `paths`. The export call can
 * return before the file is on disk, and a file that is still growing would
 * load as a broken image, so it has to exist and hold its size across a check.
 */
function fWaitForFile(paths, timeoutMs) {
    var waited = 0;
    var step = 100;
    var lastSize = -1;
    while (waited <= timeoutMs) {
        for (var i = 0; i < paths.length; i++) {
            var f = new File(paths[i]);
            if (f.exists && f.length > 0) {
                if (f.length === lastSize) { return f; }
                lastSize = f.length;
            }
        }
        $.sleep(step);
        waited += step;
    }
    return null;
}

/**
 * Render the frame under the playhead (optionally moving it first).
 *
 * Premiere exposes frame export on the QE sequence, not the DOM one:
 * exportFramePNG(timecode, path) takes a timecode string and a path WITHOUT an
 * extension, and appends ".png" itself. That is the call Adobe's own sample
 * panel makes. The DOM Sequence.exportFramePNG is tried afterwards only
 * because it has appeared in some builds.
 */
function fRenderFrame(seq, qeSeq, seconds, folder, index, log, tag, quiet) {
    if (seconds !== null && seconds !== undefined) {
        var target = new Time();
        target.seconds = Number(seconds);
        fSafe(function () { seq.setPlayerPosition(target.ticks); return true; }, false);
    }
    var at = fSafe(function () { return seq.getPlayerPosition().seconds; }, seconds);

    var sep = fIsWindows() ? '\\' : '/';
    var base = folder.fsName + sep + STILL_PREFIX + (tag || 'ref') + '_' + (new Date()).getTime() + '_' + index;

    var attempts = [];
    if (qeSeq) {
        attempts.push({ label: 'QE exportFramePNG', outputs: [base + '.png', base], run: function () {
            qeSeq.exportFramePNG(qeSeq.CTI.timecode, base);
        } });
        attempts.push({ label: 'QE exportFrameJPEG', outputs: [base + '.jpg', base], run: function () {
            qeSeq.exportFrameJPEG(qeSeq.CTI.timecode, base);
        } });
    }
    attempts.push({ label: 'Sequence.exportFramePNG', outputs: [base + '.png'], run: function () {
        var t = seq.getPlayerPosition();
        seq.exportFramePNG(t.ticks, base + '.png');
    } });

    for (var i = 0; i < attempts.length; i++) {
        var attempt = attempts[i];
        try {
            attempt.run();
        } catch (e) {
            fLog(log, attempt.label + ' unavailable: ' + e);
            continue;
        }
        var file = fWaitForFile(attempt.outputs, 8000);
        if (file) {
            if (index === 0 && !quiet) { fLog(log, 'stills rendered with ' + attempt.label); }
            return { path: file.fsName, seconds: at };
        }
        fLog(log, attempt.label + ' ran but no file appeared');
    }
    return null;
}

/**
 * framerExportStills({times: [seconds, ...], tag: 'ref' | 'safe'})
 *
 * Render frames of the active sequence to disk, at sequence times. With no
 * times, renders the frame under the playhead. The playhead is put back where
 * it was afterwards.
 *
 * This is the primary way the panel gets a reference frame: Premiere decodes
 * whatever it can import, while the panel's embedded browser cannot decode
 * most camera and capture codecs.
 */
function framerExportStills(argJson) {
    var log = [];
    var seq = null;
    var original = null;
    try {
        var args = JSON.parse(argJson || '{}');
        seq = fSafe(function () { return app.project.activeSequence; }, null);
        if (!seq) { return fError('No active sequence to render a still from.', log); }
        if (args.sequenceId &&
            fStr(fSafe(function () { return seq.sequenceID; }, '')) !== fStr(args.sequenceId)) {
            var wanted = fSequenceById(args.sequenceId);
            var wantedName = wanted ? fSafe(function () { return wanted.name; }, '') : '';
            seq = null;   // nothing was moved, so nothing to put back
            return fError('Open ' + (wantedName ? '"' + wantedName + '"' : 'the source sequence') +
                          ' in the timeline to render its frames.', log);
        }

        var qeSeq = fSafe(function () { app.enableQE(); return qe.project.getActiveSequence(); }, null);
        if (!qeSeq) { fLog(log, 'QE is unavailable - trying the standard DOM only'); }

        var folder = new Folder(Folder.temp.fsName + '/framer');
        if (!folder.exists) { folder.create(); }
        // What the stills are for: 'ref' (reference frames) or 'safe' (safe zones).
        var tag = String(args.tag || 'ref').replace(/[^a-z]/g, '') || 'ref';
        fCleanStills(folder, tag);

        var times = (args.times && args.times.length) ? args.times : [null];
        // Only remember (and later restore) the playhead if we are going to move it.
        if (times[0] !== null) { original = fSafe(function () { return seq.getPlayerPosition(); }, null); }

        var stills = [];
        for (var i = 0; i < times.length; i++) {
            var rendered = fRenderFrame(seq, qeSeq, times[i], folder, i, log, tag, !!args.quiet);
            if (rendered) { stills.push(rendered); }
            else if (i === 0) { break; }           // if the first fails, the rest will too
        }

        if (!stills.length) {
            return fError('Premiere would not render a still frame from the active sequence.', log);
        }
        if (stills.length < times.length) {
            fLog(log, 'rendered ' + stills.length + ' of ' + times.length + ' stills');
        }

        return fResult({
            ok: true,
            stills: stills,
            sequence: fSafe(function () { return seq.name; }, ''),
            width: fSafe(function () { return seq.frameSizeHorizontal; }, null),
            height: fSafe(function () { return seq.frameSizeVertical; }, null)
        }, log);
    } catch (e) {
        return fError('still export failed: ' + e, log);
    } finally {
        if (seq && original) {
            fSafe(function () { seq.setPlayerPosition(original.ticks); return true; }, false);
        }
    }
}

// ---------------------------------------------------------------------------
// Sequence creation
// ---------------------------------------------------------------------------

function fClearAllTrackItems(seq, log) {
    var removed = 0;
    var tracks = ['videoTracks', 'audioTracks'];
    for (var t = 0; t < tracks.length; t++) {
        var collection = fSafe(function () { return seq[tracks[t]]; }, null);
        if (!collection) { continue; }
        for (var i = 0; i < collection.numTracks; i++) {
            var track = collection[i];
            // Walk backwards: removing shifts the collection.
            for (var c = fSafe(function () { return track.clips.numItems; }, 0) - 1; c >= 0; c--) {
                var clip = fSafe(function () { return track.clips[c]; }, null);
                if (!clip) { continue; }
                var done = false;
                try { clip.remove(false, false); done = true; } catch (e1) {}
                if (!done) { try { clip.remove(0, 0); done = true; } catch (e2) {} }
                if (done) { removed++; }
            }
        }
    }
    fLog(log, 'cleared ' + removed + ' clip(s) from the new sequence');
    return removed;
}

function fApplySequenceSettings(seq, width, height, log) {
    if (!fSafe(function () { return typeof seq.getSettings === 'function'; }, false)) {
        fLog(log, 'this build has no Sequence.getSettings - frame size left unchanged');
        return false;
    }
    var settings = fSafe(function () { return seq.getSettings(); }, null);
    if (!settings) { fLog(log, 'could not read sequence settings'); return false; }

    try {
        settings.videoFrameWidth = width;
        settings.videoFrameHeight = height;
    } catch (e) {
        fLog(log, 'could not set frame size on settings object: ' + e);
        return false;
    }

    // Keep previews at the sequence size, otherwise some builds reject the
    // settings or render previews at the old aspect.
    fSafe(function () { settings.previewFrameWidth = width; return true; }, false);
    fSafe(function () { settings.previewFrameHeight = height; return true; }, false);
    fSafe(function () { settings.videoPixelAspectRatio = 1; return true; }, false);

    var applied = false;
    try { seq.setSettings(settings); applied = true; } catch (e2) { fLog(log, 'setSettings failed: ' + e2); }

    if (applied) {
        var nowW = fSafe(function () { return seq.frameSizeHorizontal; }, null);
        var nowH = fSafe(function () { return seq.frameSizeVertical; }, null);
        fLog(log, 'sequence frame size is now ' + nowW + 'x' + nowH);
        if (nowW && nowH && (Number(nowW) !== Number(width) || Number(nowH) !== Number(height))) {
            fLog(log, 'WARNING: requested ' + width + 'x' + height + ' but Premiere reports ' + nowW + 'x' + nowH);
        }
    }
    return applied;
}

function fCreateVerticalSequence(name, projectItem, width, height, log) {
    var seq = null;

    if (fSafe(function () { return typeof app.project.createNewSequenceFromClips === 'function'; }, false)) {
        seq = fSafe(function () {
            return app.project.createNewSequenceFromClips(name, [projectItem], app.project.rootItem);
        }, null);
        if (!seq) {
            seq = fSafe(function () { return app.project.createNewSequenceFromClips(name, [projectItem]); }, null);
        }
        if (seq) { fLog(log, 'created sequence via createNewSequenceFromClips'); }
    }

    if (!seq && fSafe(function () { return typeof app.project.createNewSequence === 'function'; }, false)) {
        seq = fSafe(function () { return app.project.createNewSequence(name, ''); }, null);
        if (seq) { fLog(log, 'created sequence via createNewSequence'); }
    }

    if (!seq) { return null; }

    fSafe(function () { app.project.activeSequence = seq; return true; }, false);
    fClearAllTrackItems(seq, log);
    fApplySequenceSettings(seq, width, height, log);
    return seq;
}

/** Make sure the sequence has at least `needed` video tracks. */
function fEnsureVideoTracks(seq, needed, log) {
    var have = fSafe(function () { return seq.videoTracks.numTracks; }, 0);
    if (have >= needed) { return have; }

    var missing = needed - have;
    try {
        app.enableQE();
        var qeSeq = qe.project.getActiveSequence();
        // QE: addTracks(videoCount, videoInsertIndex, audioCount, audioType, audioInsertIndex)
        var added = false;
        try { qeSeq.addTracks(missing, have, 0, 1, 0); added = true; } catch (e1) {}
        if (!added) { try { qeSeq.addTracks(missing); added = true; } catch (e2) {} }
        if (added) { fLog(log, 'added ' + missing + ' video track(s)'); }
    } catch (e) {
        fLog(log, 'could not add video tracks: ' + e);
    }

    have = fSafe(function () { return seq.videoTracks.numTracks; }, have);
    if (have < needed) {
        fLog(log, 'WARNING: wanted ' + needed + ' video tracks, sequence has ' + have);
    }
    return have;
}

// ---------------------------------------------------------------------------
// Effects: add via QE, set parameters via the standard DOM
// ---------------------------------------------------------------------------

/**
 * The n-th real clip on a QE video track (QE counts gaps as items too), in
 * the same left-to-right order as the DOM's track.clips.
 */
function fQEClipOnTrack(qeTrack, n) {
    var wanted = n || 0;
    var seen = 0;
    var count = fSafe(function () { return qeTrack.numItems; }, 0);
    for (var i = 0; i < count; i++) {
        var item = fSafe(function () { return qeTrack.getItemAt(i); }, null);
        if (!item) { continue; }
        var type = fKey(fSafe(function () { return item.type; }, ''));
        // Older builds do not report a type: fall back to anything named.
        var isClip = (type === 'clip') || (!type && fSafe(function () { return item.name; }, ''));
        if (!isClip) { continue; }
        if (seen === wanted) { return item; }
        seen++;
    }
    return null;
}

/** Add a video effect to the clipIndex-th clip (default the first) on a track. */
function fAddVideoEffect(trackIndex, effectNames, log, clipIndex) {
    app.enableQE();
    var qeSeq = qe.project.getActiveSequence();
    if (!qeSeq) { fLog(log, 'QE has no active sequence'); return false; }

    var qeTrack = fSafe(function () { return qeSeq.getVideoTrackAt(trackIndex); }, null);
    if (!qeTrack) { fLog(log, 'QE could not reach video track ' + trackIndex); return false; }

    var qeClip = fQEClipOnTrack(qeTrack, clipIndex);
    if (!qeClip) { fLog(log, 'QE found no clip on video track ' + trackIndex); return false; }

    for (var i = 0; i < effectNames.length; i++) {
        var fx = fSafe(function () { return qe.project.getVideoEffectByName(effectNames[i]); }, null);
        if (!fx) { continue; }
        var ok = fSafe(function () { qeClip.addVideoEffect(fx); return true; }, false);
        if (ok) { fLog(log, 'applied effect "' + effectNames[i] + '" to V' + (trackIndex + 1)); return true; }
    }

    fLog(log, 'WARNING: could not apply effect (' + effectNames.join(' / ') + ') to V' + (trackIndex + 1) +
              ' - it may be named differently in this language');
    return false;
}

function fFindComponent(trackItem, names) {
    var comps = fSafe(function () { return trackItem.components; }, null);
    if (!comps) { return null; }
    var wanted = [];
    for (var n = 0; n < names.length; n++) { wanted.push(fKey(names[n])); }

    for (var i = 0; i < comps.numItems; i++) {
        var c = comps[i];
        var display = fKey(fSafe(function () { return c.displayName; }, ''));
        var match = fKey(fSafe(function () { return c.matchName; }, ''));
        if (fIndexOf(wanted, display) >= 0 || fIndexOf(wanted, match) >= 0) { return c; }
        // matchName often carries a prefix, e.g. "AE.ADBE Gaussian Blur 2".
        for (var w = 0; w < wanted.length; w++) {
            if (match && match.length && match.indexOf(wanted[w]) >= 0) { return c; }
        }
    }
    return null;
}

/**
 * Find a parameter by name, falling back to its documented position in the
 * effect's parameter list. The fallback is what keeps this working on
 * non-English installations, where displayName is localised.
 */
function fFindProperty(component, names, fallbackIndex) {
    var props = fSafe(function () { return component.properties; }, null);
    if (!props) { return null; }
    var wanted = [];
    for (var n = 0; n < names.length; n++) { wanted.push(fKey(names[n])); }

    for (var i = 0; i < props.numItems; i++) {
        var p = props[i];
        var display = fKey(fSafe(function () { return p.displayName; }, ''));
        if (fIndexOf(wanted, display) >= 0) { return p; }
    }
    if (fallbackIndex !== undefined && fallbackIndex !== null) {
        var byIndex = fSafe(function () { return props[fallbackIndex]; }, null);
        if (byIndex) { return byIndex; }
    }
    return null;
}

function fSetProperty(component, names, fallbackIndex, value, label, log) {
    var prop = fFindProperty(component, names, fallbackIndex);
    if (!prop) {
        fLog(log, 'WARNING: parameter not found: ' + label);
        return false;
    }
    var ok = fSafe(function () { prop.setValue(value, true); return true; }, false);
    if (!ok) { ok = fSafe(function () { prop.setValue(value); return true; }, false); }
    if (!ok) { fLog(log, 'WARNING: could not set ' + label); }
    return ok;
}

var FX_NAMES = {
    motion:  ['Motion', 'AE.ADBE Motion', 'ADBE Motion'],
    opacity: ['Opacity', 'AE.ADBE Opacity', 'ADBE Opacity'],
    crop:    ['Crop', 'AE.ADBE Crop', 'ADBE Crop'],
    blur:    ['Gaussian Blur', 'AE.ADBE Gaussian Blur 2', 'ADBE Gaussian Blur 2', 'Gaussian Blur (Legacy)'],
    shadow:  ['Drop Shadow', 'AE.ADBE Drop Shadow', 'ADBE Drop Shadow']
};

/** Motion parameter order, used when displayName is localised. */
var MOTION_INDEX = { position: 0, scale: 1, scaleWidth: 2, uniformScale: 3, rotation: 4, anchor: 5 };
/** Crop parameter order: Left, Top, Right, Bottom, Zoom, Edge Feather. */
var CROP_INDEX = { left: 0, top: 1, right: 2, bottom: 3 };

function fApplyLayerTransform(trackItem, layer, cropUnits, log) {
    var applied = { crop: false, scale: false, position: false, blur: false, shadow: false };

    // --- Crop -------------------------------------------------------------
    // A layer with no crop still has any existing Crop zeroed, so switching a
    // clip to a full-frame framing really does show the whole frame.
    var cropComp = fFindComponent(trackItem, FX_NAMES.crop);
    if (layer.crop && !cropComp) {
        fLog(log, 'WARNING: Crop effect not present on the ' + layer.role + ' layer');
    } else if (cropComp) {
        var crop = layer.crop || { left: 0, top: 0, right: 0, bottom: 0 };
        var k = (cropUnits === 'normalized') ? 0.01 : 1;
        var a = fSetProperty(cropComp, ['Left'], CROP_INDEX.left, crop.left * k, 'Crop > Left', log);
        var b = fSetProperty(cropComp, ['Top'], CROP_INDEX.top, crop.top * k, 'Crop > Top', log);
        var c = fSetProperty(cropComp, ['Right'], CROP_INDEX.right, crop.right * k, 'Crop > Right', log);
        var d = fSetProperty(cropComp, ['Bottom'], CROP_INDEX.bottom, crop.bottom * k, 'Crop > Bottom', log);
        applied.crop = a && b && c && d;
    }

    // --- Motion -----------------------------------------------------------
    var motion = fFindComponent(trackItem, FX_NAMES.motion);
    if (!motion) {
        fLog(log, 'WARNING: Motion not found on the ' + layer.role + ' layer - cannot scale or position it');
    } else {
        // Uniform scale first, so setting Scale drives both axes.
        fSetProperty(motion, ['Uniform Scale'], MOTION_INDEX.uniformScale, true, 'Motion > Uniform Scale', log);
        applied.scale = fSetProperty(motion, ['Scale'], MOTION_INDEX.scale, layer.scale, 'Motion > Scale', log);
        applied.position = fSetProperty(motion, ['Position'], MOTION_INDEX.position,
                                        [layer.position[0], layer.position[1]], 'Motion > Position', log);
    }

    // --- Optional looks ---------------------------------------------------
    if (layer.blur > 0) {
        var blurComp = fFindComponent(trackItem, FX_NAMES.blur);
        if (blurComp) {
            applied.blur = fSetProperty(blurComp, ['Blurriness'], 0, layer.blur, 'Gaussian Blur > Blurriness', log);
            // Without this the blurred edges pull in transparency.
            fSetProperty(blurComp, ['Repeat Edge Pixels'], 2, true, 'Gaussian Blur > Repeat Edge Pixels', log);
        }
    }

    if (layer.shadow) {
        var shadowComp = fFindComponent(trackItem, FX_NAMES.shadow);
        if (shadowComp) {
            fSetProperty(shadowComp, ['Opacity'], 1, 55, 'Drop Shadow > Opacity', log);
            fSetProperty(shadowComp, ['Distance'], 3, 14, 'Drop Shadow > Distance', log);
            fSetProperty(shadowComp, ['Softness'], 4, 40, 'Drop Shadow > Softness', log);
            applied.shadow = true;
        }
    }

    return applied;
}

// ---------------------------------------------------------------------------
// Placing the source: a video-only copy per layer, the audio exactly once
// ---------------------------------------------------------------------------

/** The project's "Framer" bin, where the subclips go. Created on first use. */
function fFramerBin(log) {
    var root = fSafe(function () { return app.project.rootItem; }, null);
    if (!root) { return null; }
    var binType = fSafe(function () { return ProjectItemType.BIN; }, 2);

    function find() {
        var n = fSafe(function () { return root.children.numItems; }, 0);
        for (var i = 0; i < n; i++) {
            var child = fSafe(function () { return root.children[i]; }, null);
            if (child && fSafe(function () { return child.type; }, -1) === binType &&
                fSafe(function () { return child.name; }, '') === 'Framer') { return child; }
        }
        return null;
    }

    var bin = find();
    if (bin) { return bin; }
    var made = fSafe(function () { return root.createBin('Framer'); }, null);
    // Some builds create the bin but return nothing.
    bin = (made && fSafe(function () { return made.name; }, '')) ? made : find();
    if (!bin) { fLog(log, 'could not create a "Framer" bin - subclips stay next to the source'); }
    return bin;
}

/** `base`, or `base` with a number on it if the project already has that name. */
function fUniqueName(base, taken) {
    if (!taken) { taken = fNamesInProject(); }
    var name = base;
    if (taken[name]) {
        for (var n = 2; n < 1000; n++) {
            var candidate = base.replace(/\)$/, ' ' + n + ')');
            if (candidate === base) { candidate = base + ' ' + n; }
            if (!taken[candidate]) { name = candidate; break; }
        }
    }
    taken[name] = true;
    return name;
}

/** Every name in the project, as a lookup. Walk it once per build and share it. */
function fNamesInProject() {
    var items = fAllProjectItems(app.project.rootItem, []);
    var taken = {};
    for (var i = 0; i < items.length; i++) {
        taken[fStr(fSafe(function () { return items[i].name; }, ''))] = true;
    }
    return taken;
}

/** A bin called `name` inside `parent`, made if it is not there yet. */
function fChildBin(parent, name, log) {
    if (!parent) { return null; }
    var binType = fSafe(function () { return ProjectItemType.BIN; }, 2);
    function find() {
        var n = fSafe(function () { return parent.children.numItems; }, 0);
        for (var i = 0; i < n; i++) {
            var child = fSafe(function () { return parent.children[i]; }, null);
            if (child && fSafe(function () { return child.type; }, -1) === binType &&
                fSafe(function () { return child.name; }, '') === name) { return child; }
        }
        return null;
    }
    var bin = find();
    if (bin) { return bin; }
    var made = fSafe(function () { return parent.createBin(name); }, null);
    bin = (made && fSafe(function () { return made.name; }, '')) ? made : find();
    if (!bin) { fLog(log, 'could not create the bin "' + name + '"'); }
    return bin;
}

/**
 * A subclip of `projectItem` covering `range` (seconds), holding only video,
 * only audio, or both. It goes in the Framer bin. Returns null when this build
 * cannot make one; the caller then falls back to the clip itself.
 */
function fCreateSubclip(projectItem, baseName, range, takeVideo, takeAudio, log, opts) {
    opts = opts || {};
    if (!fCanSubclip(projectItem)) {
        fLog(log, 'this build has no ProjectItem.createSubClip');
        return null;
    }
    var name = fUniqueName(baseName, opts.taken);
    var start = new Time();
    start.seconds = Number(range.inPoint);
    var end = new Time();
    end.seconds = Number(range.outPoint);

    // Adobe's sample passes ticks; some builds want Time objects.
    var forms = [[start.ticks, end.ticks], [start, end]];
    var sub = null;
    for (var i = 0; i < forms.length && !sub; i++) {
        sub = fSafe(function () {
            return projectItem.createSubClip(name, forms[i][0], forms[i][1], 0, takeVideo ? 1 : 0, takeAudio ? 1 : 0);
        }, null);
    }
    if (!sub) {
        // Created but not returned? Look it up by its (unique) name.
        var items = fAllProjectItems(app.project.rootItem, []);
        for (var j = 0; j < items.length && !sub; j++) {
            if (fSafe(function () { return items[j].name; }, '') === name) { sub = items[j]; }
        }
    }
    if (!sub) {
        fLog(log, 'could not create the subclip "' + name + '"');
        return null;
    }

    var bin = opts.bin || fFramerBin(log);
    if (bin) { fSafe(function () { sub.moveBin(bin); return true; }, false); }
    if (!opts.quiet) { fLog(log, 'created subclip "' + name + '"'); }
    return sub;
}

function fCanSubclip(projectItem) {
    return fSafe(function () { return typeof projectItem.createSubClip === 'function'; }, false);
}

// ---------------------------------------------------------------------------
// Whole sequence, clip by clip
// ---------------------------------------------------------------------------

/** Half a frame at 30 fps: close enough to call two times the same. */
var F_TIME_TOLERANCE = 0.017;

/** The clip on `track` that starts at `at` seconds, and its index there. */
function fClipStartingAt(track, at) {
    var clips = fSafe(function () { return track.clips; }, null);
    var n = clips ? fSafe(function () { return clips.numItems; }, 0) : 0;
    for (var i = 0; i < n; i++) {
        var clip = fSafe(function () { return clips[i]; }, null);
        var start = clip ? fSafe(function () { return clip.start.seconds; }, null) : null;
        if (start !== null && Math.abs(start - at) < F_TIME_TOLERANCE) { return { item: clip, index: i }; }
    }
    return null;
}

/**
 * Overwrite `item` onto `track` at `at` seconds. Builds differ on whether the
 * time is seconds or a Time object, so try seconds and check where it landed,
 * then a Time object. Returns {item, index} of the placed clip, or null.
 */
function fPlaceAt(track, item, at) {
    if (fClipStartingAt(track, at)) { return null; }   // something is already there
    fSafe(function () { track.overwriteClip(item, at); return true; }, false);
    var placed = fClipStartingAt(track, at);
    if (placed) { return placed; }
    var t = new Time();
    t.seconds = at;
    fSafe(function () { track.overwriteClip(item, t); return true; }, false);
    return fClipStartingAt(track, at);
}

/**
 * The clips of a sequence, as pieces to rebuild: every clip on the lowest
 * video track that has any (the edit), and every clip on every audio track.
 * Clips the rebuild cannot copy are counted, not silently dropped.
 */
function fSequencePieces(seq, log) {
    var out = { video: [], audio: [], skipped: { otherTracks: 0, noMedia: 0, nested: 0, disabled: 0 }, editTrack: -1 };

    function piece(ti, kind, trackIndex) {
        if (fSafe(function () { return ti.disabled; }, false) === true) { out.skipped.disabled++; return null; }
        var pItem = fSafe(function () { return ti.projectItem; }, null);
        if (!pItem) { out.skipped.noMedia++; return null; }
        if (fSafe(function () { return pItem.isSequence(); }, false) === true) { out.skipped.nested++; return null; }
        var p = {
            projectItem: pItem,
            name: fSafe(function () { return ti.name; }, '') || fSafe(function () { return pItem.name; }, 'clip'),
            inPoint: fSafe(function () { return ti.inPoint.seconds; }, 0),
            outPoint: fSafe(function () { return ti.outPoint.seconds; }, 0),
            start: fSafe(function () { return ti.start.seconds; }, 0),
            end: fSafe(function () { return ti.end.seconds; }, 0),
            track: trackIndex,
            kind: kind
        };
        if (!(p.outPoint > p.inPoint) || !(p.end > p.start)) { out.skipped.noMedia++; return null; }
        // A speed change makes the source span differ from the time it fills.
        p.speedChanged = Math.abs((p.outPoint - p.inPoint) - (p.end - p.start)) > 2 * F_TIME_TOLERANCE;
        return p;
    }

    function clipsOf(track) {
        var clips = fSafe(function () { return track.clips; }, null);
        var n = clips ? fSafe(function () { return clips.numItems; }, 0) : 0;
        var list = [];
        for (var c = 0; c < n; c++) {
            var ti = fSafe(function () { return clips[c]; }, null);
            if (ti) { list.push(ti); }
        }
        return list;
    }

    var nV = fSafe(function () { return seq.videoTracks.numTracks; }, 0);
    for (var v = 0; v < nV; v++) {
        var vClips = clipsOf(seq.videoTracks[v]);
        if (!vClips.length) { continue; }
        if (out.editTrack < 0) {
            out.editTrack = v;
            for (var i = 0; i < vClips.length; i++) {
                var vp = piece(vClips[i], 'video', v);
                if (vp) { out.video.push(vp); }
            }
        } else {
            out.skipped.otherTracks += vClips.length;
        }
    }

    var nA = fSafe(function () { return seq.audioTracks.numTracks; }, 0);
    for (var a = 0; a < nA; a++) {
        var aClips = clipsOf(seq.audioTracks[a]);
        for (var j = 0; j < aClips.length; j++) {
            var ap = piece(aClips[j], 'audio', a);
            if (ap) { out.audio.push(ap); }
        }
    }

    function byStart(x, y) { return x.start - y.start; }
    out.video.sort(byStart);
    out.audio.sort(byStart);
    return out;
}

/** Make sure the sequence has at least `needed` audio tracks. */
function fEnsureAudioTracks(seq, needed, log) {
    var have = fSafe(function () { return seq.audioTracks.numTracks; }, 0);
    if (have >= needed) { return have; }
    var missing = needed - have;
    try {
        app.enableQE();
        var qeSeq = qe.project.getActiveSequence();
        // QE: addTracks(videoCount, videoInsertIndex, audioCount, audioType, audioInsertIndex)
        qeSeq.addTracks(0, 0, missing, 1, have);
        fLog(log, 'added ' + missing + ' audio track(s)');
    } catch (e) {
        fLog(log, 'could not add audio tracks: ' + e);
    }
    return fSafe(function () { return seq.audioTracks.numTracks; }, have);
}

/**
 * Copy every source audio clip once, onto the same audio track at the same
 * time, as an audio-only subclip. Returns how many went in.
 */
function fCopySequenceAudio(seq, pieces, subOpts, log) {
    if (!pieces.length) { fLog(log, 'the source sequence has no audio'); return 0; }
    var needed = 0;
    for (var i = 0; i < pieces.length; i++) { needed = Math.max(needed, pieces[i].track + 1); }
    var have = fEnsureAudioTracks(seq, needed, log);

    var placed = 0, failed = 0;
    for (var j = 0; j < pieces.length; j++) {
        var p = pieces[j];
        var t = (p.track < have) ? p.track : have - 1;
        var track = fSafe(function () { return seq.audioTracks[t]; }, null);
        var sub = track ? fCreateSubclip(p.projectItem, p.name + ' - A' + (p.track + 1) + ' audio',
                                         { inPoint: p.inPoint, outPoint: p.outPoint }, false, true, log, subOpts) : null;
        if (sub && fPlaceAt(track, sub, p.start)) { placed++; } else { failed++; }
    }
    fLog(log, 'copied ' + placed + ' audio clip(s) across ' + needed + ' track(s)' +
              (failed ? ' - WARNING: ' + failed + ' could not be placed' : ''));
    return placed;
}

/** Put `item` at the start of an empty track. Overwrite, so nothing else shifts. */
function fPlaceOnTrack(track, item) {
    function count() { return fSafe(function () { return track.clips.numItems; }, 0); }
    var before = count();
    fSafe(function () { track.overwriteClip(item, 0); return true; }, false);
    if (count() > before) { return true; }
    fSafe(function () { track.insertClip(item, 0); return true; }, false);
    return count() > before;
}

/**
 * true / false when the source clip says whether it has audio, null when it
 * cannot tell. ProjectItem has no hasAudio() in Premiere's ExtendScript DOM,
 * so "unknown" is the normal answer and must not be read as "no audio".
 */
function fSourceHasAudio(projectItem) {
    if (fSafe(function () { return typeof projectItem.hasAudio === 'function'; }, false)) {
        var v = fSafe(function () { return projectItem.hasAudio(); }, null);
        if (v === true || v === false) { return v; }
    }
    return null;
}

/** Every clip on the sequence's audio tracks, bottom track first. */
function fAudioClips(seq) {
    var found = [];
    var n = fSafe(function () { return seq.audioTracks.numTracks; }, 0);
    for (var a = 0; a < n; a++) {
        var clips = fSafe(function () { return seq.audioTracks[a].clips; }, null);
        var count = clips ? fSafe(function () { return clips.numItems; }, 0) : 0;
        for (var c = 0; c < count; c++) {
            var item = fSafe(function () { return clips[c]; }, null);
            if (item) { found.push({ track: a, item: item }); }
        }
    }
    return found;
}

function fVideoClipCount(seq) {
    var total = 0;
    var n = fSafe(function () { return seq.videoTracks.numTracks; }, 0);
    for (var v = 0; v < n; v++) {
        total += fSafe(function () { return seq.videoTracks[v].clips.numItems; }, 0);
    }
    return total;
}

/**
 * Unlink the audio from the video it came in with, so removing a spare
 * audio copy cannot take a video layer with it.
 */
function fUnlinkEverything(seq, log) {
    if (!fSafe(function () { return typeof seq.unlinkSelection === 'function'; }, false)) { return false; }
    var groups = ['videoTracks', 'audioTracks'];
    var selected = [];
    for (var g = 0; g < groups.length; g++) {
        var n = fSafe(function () { return seq[groups[g]].numTracks; }, 0);
        for (var t = 0; t < n; t++) {
            var clips = fSafe(function () { return seq[groups[g]][t].clips; }, null);
            var count = clips ? fSafe(function () { return clips.numItems; }, 0) : 0;
            for (var c = 0; c < count; c++) {
                var item = fSafe(function () { return clips[c]; }, null);
                if (item && fSafe(function () { item.setSelected(true, true); return true; }, false)) { selected.push(item); }
            }
        }
    }
    var ok = fSafe(function () { seq.unlinkSelection(); return true; }, false);
    for (var s = 0; s < selected.length; s++) {
        fSafe(function () { selected[s].setSelected(false, true); return true; }, false);
    }
    if (ok) { fLog(log, 'unlinked audio from the video layers'); }
    return ok;
}

function fRemoveTrackItem(item) {
    if (fSafe(function () { item.remove(false, false); return true; }, false)) { return true; }
    return fSafe(function () { item.remove(0, 0); return true; }, false);
}

/**
 * Leave the new sequence with exactly one copy of the source audio (or none).
 * With video-only layers there is nothing to remove, so an audio-only subclip
 * goes on A1. If the layers had to be placed from the clip itself, each one
 * brought its audio along: the lowest copy stays and the rest are removed.
 */
function fSettleAudio(seq, projectItem, sourceName, range, wantAudio, log, isSequence) {
    var clips = fAudioClips(seq);

    if (wantAudio && !clips.length && isSequence) {
        // A nest brings its audio with it; none came, so the sequence has none.
        fLog(log, 'the source sequence has no audio');
        return { count: 0 };
    }
    if (wantAudio && !clips.length) {
        var audioItem = (range.outPoint > range.inPoint)
            ? fCreateSubclip(projectItem, sourceName + ' (Framer audio)', range, false, true, log)
            : null;
        var a1 = fSafe(function () { return seq.audioTracks[0]; }, null);
        if (audioItem && a1 && fPlaceOnTrack(a1, audioItem)) {
            fLog(log, 'placed the audio once, on A1');
        } else if (audioItem && fSourceHasAudio(projectItem) === null) {
            // The audio-only subclip came out empty: the source has no audio.
            fLog(log, 'the source clip has no audio');
        } else {
            fLog(log, 'WARNING: could not add the audio - drag the clip\'s audio onto A1 by hand');
        }
        return { count: fAudioClips(seq).length };
    }

    var keep = wantAudio ? 1 : 0;
    if (clips.length > keep) {
        fUnlinkEverything(seq, log);
        var videoBefore = fVideoClipCount(seq);
        var removed = 0;
        for (var i = keep; i < clips.length; i++) {
            if (fRemoveTrackItem(clips[i].item)) { removed++; }
        }
        var videoAfter = fVideoClipCount(seq);
        fLog(log, 'removed ' + removed + ' extra audio cop' + (removed === 1 ? 'y' : 'ies') +
                  (keep ? ', kept one on A' + (clips[0].track + 1) : ''));
        if (videoAfter < videoBefore) {
            fLog(log, 'WARNING: removing the extra audio also removed ' + (videoBefore - videoAfter) +
                      ' video layer(s) linked to it. Undo, and remove the extra audio by hand.');
        }
    } else if (clips.length && keep) {
        fLog(log, 'audio came across with the video, once');
    }
    return { count: fAudioClips(seq).length };
}

// ---------------------------------------------------------------------------
// Entry point: build the vertical sequence
// ---------------------------------------------------------------------------

/**
 * After placing a sequence on a track: did it go in as one nested clip? With
 * the timeline's "Insert and overwrite sequences as nests or individual clips"
 * switched off, Premiere lays out the clips inside it one by one instead.
 */
function fPlacedAsNest(track) {
    var count = fSafe(function () { return track.clips.numItems; }, 0);
    if (count !== 1) { return false; }
    var placed = fSafe(function () { return track.clips[0].projectItem; }, null);
    // Only a definite "not a sequence" counts against it; unknown is fine.
    return fSafe(function () { return placed.isSequence(); }, null) !== false;
}

/**
 * framerBuild(planJson)
 *
 * plan = {
 *   output: {width, height},
 *   layers: [ {role, track, crop|null, scale, position:[x,y], blur, shadow}, ... ],
 *   source: {nodeId}            // optional; falls back to the current selection
 *         | {kind:'sequence', sequenceId, nodeId},  // the whole sequence, nested
 *   trim:   {inPoint, outPoint}, // seconds, optional
 *   options:{ sequenceName, includeAudio, cropUnits, colorLabels }
 * }
 *
 * Every layer is a video-only subclip of the source, so the sequence carries
 * the source audio exactly once, on A1. A whole sequence is nested instead: one
 * nest per layer, so every cut in it is reframed the same way in one build.
 */
function framerBuild(planJson) {
    var log = [];
    var restore = null;
    try {
        if (!app.project) { return fError('No project is open.', log); }

        var plan = JSON.parse(planJson);
        if (!plan || !plan.layers || !plan.layers.length) { return fError('The plan has no layers.', log); }

        var options = plan.options || {};
        var cropUnits = options.cropUnits || 'percent';

        // --- resolve the source clip -------------------------------------
        var projectItem = null;
        var src = null;
        var isSequence = !!(plan.source && plan.source.kind === 'sequence');
        if (isSequence) {
            var sourceSeq = fSequenceById(plan.source.sequenceId);
            projectItem = sourceSeq ? fSequenceProjectItem(sourceSeq) : null;
            if (!projectItem && plan.source.nodeId) { projectItem = fFindProjectItemByNodeId(plan.source.nodeId); }
            if (!projectItem) {
                return fError('Could not find the source sequence. Open it and press Use whole sequence again.', log);
            }
        } else if (plan.source && plan.source.nodeId) {
            projectItem = fFindProjectItemByNodeId(plan.source.nodeId);
            if (projectItem) { fLog(log, 'source resolved by nodeId'); }
        }
        if (!projectItem) {
            src = fResolveSource(log);
            if (!src) { return fError('Select the horizontal clip first, then build again.', log); }
            projectItem = src.projectItem;
        }

        var sourceName = fSafe(function () { return projectItem.name; }, 'clip');
        // Only a definite "no audio" skips it: on Premiere's real DOM the
        // answer is unknown, and treating that as "none" dropped the audio.
        var wantAudio = options.includeAudio !== false && fSourceHasAudio(projectItem) !== false;

        // --- the span of the source to use -------------------------------
        var trim = (!isSequence && plan.trim && plan.trim.outPoint > plan.trim.inPoint) ? plan.trim : null;
        var range = isSequence ? { inPoint: 0, outPoint: sourceSeq ? fSequenceSeconds(sourceSeq) : 0 } : trim || {
            inPoint: fSafe(function () { return projectItem.getInPoint().seconds; }, 0),
            outPoint: fSafe(function () { return projectItem.getOutPoint().seconds; }, 0)
        };

        // --- what goes on each layer track -------------------------------
        // A list of pieces {item, at}: one for a clip, one per cut for a whole
        // sequence. Every layer track gets the same pieces at the same times.
        var pieces = [];
        var videoItem = null;
        var nested = false;
        var seqPieces = null;
        var subOpts = null;

        if (isSequence) {
            seqPieces = sourceSeq ? fSequencePieces(sourceSeq, log) : { video: [], audio: [], skipped: {} };
            var first = seqPieces.video.length ? seqPieces.video[0].projectItem : null;
            if (!first) {
                return fError('"' + sourceName + '" has no video clips Framer can copy.', log);
            }
            if (fCanSubclip(first)) {
                subOpts = { taken: fNamesInProject(), quiet: true, bin: null };
                subOpts.bin = fChildBin(fFramerBin(log), options.sequenceName || (sourceName + ' - Vertical'), log);
                for (var k = 0; k < seqPieces.video.length; k++) {
                    var vp = seqPieces.video[k];
                    var sub = fCreateSubclip(vp.projectItem, vp.name + ' - cut ' + (k + 1),
                                             { inPoint: vp.inPoint, outPoint: vp.outPoint }, true, false, log, subOpts);
                    if (!sub) { fLog(log, 'WARNING: could not copy cut ' + (k + 1) + ' (' + vp.name + ') - left out'); continue; }
                    if (vp.speedChanged) {
                        fLog(log, 'WARNING: cut ' + (k + 1) + ' (' + vp.name + ') has a speed change, which is not ' +
                                  'copied - it plays at 100% and may be cut short or leave a gap');
                    }
                    pieces.push({ item: sub, at: vp.start });
                }
                fLog(log, 'source: the whole sequence "' + sourceName + '", ' + pieces.length + ' cut(s) from V' +
                          (seqPieces.editTrack + 1) + ', rebuilt clip by clip');
            } else {
                // No subclips on this build: nest the sequence instead, one clip per layer.
                nested = true;
                pieces.push({ item: projectItem, at: 0 });
                fLog(log, 'WARNING: this Premiere cannot make subclips, so the sequence is nested on each ' +
                          'layer instead of rebuilt clip by clip');
            }
            var sk = seqPieces.skipped;
            if (sk.otherTracks) { fLog(log, 'WARNING: ' + sk.otherTracks + ' clip(s) above V' + (seqPieces.editTrack + 1) + ' were left out'); }
            if (sk.noMedia) { fLog(log, 'WARNING: ' + sk.noMedia + ' clip(s) with no media (titles, graphics) were left out'); }
            if (sk.nested) { fLog(log, 'WARNING: ' + sk.nested + ' nested sequence clip(s) were left out'); }
            if (sk.disabled) { fLog(log, sk.disabled + ' disabled clip(s) were left out'); }
        } else {
            // Placing the clip itself brings its audio along on every layer, so the
            // layers use a video-only subclip and the audio goes in exactly once.
            videoItem = (range.outPoint > range.inPoint)
                ? fCreateSubclip(projectItem, sourceName + ' (Framer video)', range, true, false, log)
                : null;
            pieces.push({ item: videoItem || projectItem, at: 0 });
            if (videoItem) {
                fLog(log, 'layers use a video-only subclip, ' + range.inPoint.toFixed(3) + 's - ' +
                          range.outPoint.toFixed(3) + 's');
            } else {
                fLog(log, 'no video-only subclip - placing the clip itself and removing the extra audio afterwards');
                if (trim) {
                    // Without a subclip, the trim is applied to the project item and restored afterwards.
                    restore = {
                        item: projectItem,
                        inPoint: fSafe(function () { return projectItem.getInPoint().seconds; }, null),
                        outPoint: fSafe(function () { return projectItem.getOutPoint().seconds; }, null)
                    };
                    var setIn = fSafe(function () { projectItem.setInPoint(trim.inPoint, 4); return true; }, false);
                    if (!setIn) { setIn = fSafe(function () { projectItem.setInPoint(trim.inPoint); return true; }, false); }
                    var setOut = fSafe(function () { projectItem.setOutPoint(trim.outPoint, 4); return true; }, false);
                    if (!setOut) { setOut = fSafe(function () { projectItem.setOutPoint(trim.outPoint); return true; }, false); }
                    fLog(log, (setIn && setOut)
                        ? ('trimmed source to ' + trim.inPoint.toFixed(3) + 's - ' + trim.outPoint.toFixed(3) + 's')
                        : 'WARNING: could not apply the trim - the full clip will be used');
                }
            }
        }
        if (!pieces.length) { return fError('None of the clips in "' + sourceName + '" could be copied.', log); }
        var many = pieces.length > 1;

        // --- create the vertical sequence ---------------------------------
        var out = plan.output || { width: 1080, height: 1920 };
        var seqName = options.sequenceName || (sourceName + ' - Vertical');
        var seq = fCreateVerticalSequence(seqName, projectItem, out.width, out.height, log);
        if (!seq) { return fError('Premiere would not create a new sequence.', log); }

        fEnsureVideoTracks(seq, plan.layers.length, log);

        // --- lay the pieces on every layer track ---------------------------
        var results = [];
        var placed = 0;

        for (var i = 0; i < plan.layers.length; i++) {
            var layer = plan.layers[i];
            var trackIndex = (layer.track === undefined) ? i : layer.track;
            var track = fSafe(function () { return seq.videoTracks[trackIndex]; }, null);

            if (!track) {
                fLog(log, 'WARNING: no video track ' + (trackIndex + 1) + ' for the ' + layer.role + ' layer - skipped');
                results.push({ role: layer.role, track: trackIndex + 1, placed: false, reason: 'track missing' });
                continue;
            }

            var starts = [];
            for (var q = 0; q < pieces.length; q++) {
                var got = (!many && pieces[q].at === 0) ? fPlaceOnTrack(track, pieces[q].item) : !!fPlaceAt(track, pieces[q].item, pieces[q].at);
                if (got) { starts.push(pieces[q].at); }
            }
            if (!starts.length) {
                fLog(log, 'WARNING: could not place the ' + layer.role + ' layer on V' + (trackIndex + 1));
                results.push({ role: layer.role, track: trackIndex + 1, placed: false, reason: 'insert failed' });
                continue;
            }
            if (nested && !fPlacedAsNest(track)) {
                return fError('Premiere put the clips from "' + sourceName + '" in one by one instead of nesting ' +
                              'the sequence. In the timeline, switch on "Insert and overwrite sequences as nests ' +
                              'or individual clips" (the first button under the timecode), delete the ' +
                              'half-built "' + seqName + '", and build again.', log);
            }
            placed++;

            var transformedAll = true, firstApplied = null, total = 0;
            for (var r = 0; r < starts.length; r++) {
                var at = fClipStartingAt(track, starts[r]);
                if (!at) { transformedAll = false; continue; }

                // Effects must exist before their parameters can be written.
                // With many cuts, keep only the warnings from each clip.
                var fxLog = many ? [] : log;
                if (layer.crop) { fAddVideoEffect(trackIndex, FX_NAMES.crop, fxLog, at.index); }
                if (layer.blur > 0) { fAddVideoEffect(trackIndex, FX_NAMES.blur, fxLog, at.index); }
                if (layer.shadow) { fAddVideoEffect(trackIndex, FX_NAMES.shadow, fxLog, at.index); }
                if (many) {
                    for (var w = 0; w < fxLog.length; w++) {
                        if (/WARNING|could not|found no/.test(fxLog[w])) { fLog(log, fxLog[w]); }
                    }
                }

                // Read it back after the effects went on.
                var trackItem = fSafe(function () { return track.clips[at.index]; }, null) || at.item;
                var applied = fApplyLayerTransform(trackItem, layer, cropUnits, log);
                if (!firstApplied) { firstApplied = applied; }
                if (!(applied.scale && applied.position)) { transformedAll = false; }

                if (options.colorLabels !== false) {
                    var label = (layer.role === 'webcam') ? 4 : (layer.role === 'gameplay' ? 2 : 8);
                    fSafe(function () { trackItem.setColorLabel(label); return true; }, false);
                }
                total += fSafe(function () { return trackItem.end.seconds - trackItem.start.seconds; }, 0);
            }
            if (many) {
                fLog(log, layer.role + ' layer: ' + starts.length + ' of ' + pieces.length + ' cut(s) on V' + (trackIndex + 1));
            }

            results.push({
                role: layer.role,
                track: trackIndex + 1,
                placed: true,
                pieces: starts.length,
                missing: pieces.length - starts.length,
                transformed: transformedAll,
                applied: firstApplied,
                cropped: !!layer.crop,
                duration: total
            });
        }

        // --- audio: exactly one copy, or none -----------------------------
        var audio;
        if (isSequence && !nested) {
            audio = { count: wantAudio ? fCopySequenceAudio(seq, seqPieces.audio, subOpts, log) : 0 };
        } else {
            audio = fSettleAudio(seq, projectItem, sourceName, range, wantAudio, log, isSequence);
        }
        if (!placed) { return fError('No layers could be placed in the new sequence.', log); }

        return fResult({
            ok: true,
            sequence: {
                id: fStr(fSafe(function () { return seq.sequenceID; }, '')),
                name: fSafe(function () { return seq.name; }, seqName),
                width: fSafe(function () { return seq.frameSizeHorizontal; }, out.width),
                height: fSafe(function () { return seq.frameSizeVertical; }, out.height),
                videoTracks: fSafe(function () { return seq.videoTracks.numTracks; }, 0)
            },
            layers: results,
            placed: placed,
            audio: audio.count > 0,
            audioClips: audio.count,
            subclip: !!videoItem || (isSequence && !nested),
            source: isSequence ? 'sequence' : 'clip',
            nested: nested,
            cuts: pieces.length,
            skipped: seqPieces ? seqPieces.skipped : null,
            duration: range.outPoint - range.inPoint
        }, log);

    } catch (e) {
        return fError('build failed: ' + e + (e.line ? (' (line ' + e.line + ')') : ''), log);
    } finally {
        // Leave the project item's in/out the way we found it.
        if (restore && restore.inPoint !== null) {
            fSafe(function () { restore.item.setInPoint(restore.inPoint, 4); return true; }, false);
            fSafe(function () { restore.item.setOutPoint(restore.outPoint, 4); return true; }, false);
        }
    }
}

// ---------------------------------------------------------------------------
// Entry point: focus a moment on one layer
// ---------------------------------------------------------------------------

/** Where a track item sits: its video track and its index on that track. */
function fLocateVideoItem(seq, item) {
    var n = fSafe(function () { return seq.videoTracks.numTracks; }, 0);
    var id = fSafe(function () { return item.nodeId; }, null);
    var start = fSafe(function () { return item.start.ticks; }, null);
    for (var t = 0; t < n; t++) {
        var clips = fSafe(function () { return seq.videoTracks[t].clips; }, null);
        var count = clips ? fSafe(function () { return clips.numItems; }, 0) : 0;
        for (var c = 0; c < count; c++) {
            var clip = fSafe(function () { return clips[c]; }, null);
            if (!clip) { continue; }
            if (clip === item ||
                (id !== null && fSafe(function () { return clip.nodeId; }, undefined) === id &&
                 fSafe(function () { return clip.start.ticks; }, undefined) === start)) {
                return { track: t, index: c, item: clip };
            }
        }
    }
    return null;
}

/** The clip on video track t that spans exactly [start, end] seconds, give or take a frame. */
function fClipSpanning(seq, t, start, end) {
    var clips = fSafe(function () { return seq.videoTracks[t].clips; }, null);
    var count = clips ? fSafe(function () { return clips.numItems; }, 0) : 0;
    var tolerance = 0.02;
    var covering = null;
    for (var c = 0; c < count; c++) {
        var clip = fSafe(function () { return clips[c]; }, null);
        if (!clip) { continue; }
        var s = fSafe(function () { return clip.start.seconds; }, null);
        var e = fSafe(function () { return clip.end.seconds; }, null);
        if (s === null || e === null) { continue; }
        if (Math.abs(s - start) < tolerance && Math.abs(e - end) < tolerance) {
            return { track: t, index: c, item: clip, exact: true };
        }
        if (s < start + tolerance && e > end - tolerance) { covering = { track: t, index: c, item: clip, exact: false }; }
    }
    return covering;
}

function fSetEnabled(item, enabled, log, label) {
    var ok = fSafe(function () { item.disabled = !enabled; return true; }, false);
    if (ok && fSafe(function () { return item.disabled; }, !enabled) === !enabled) { return true; }
    fLog(log, 'WARNING: could not ' + (enabled ? 'enable' : 'disable') + ' the ' + label +
              ' clip - select it and press Shift+E to toggle it by hand');
    return false;
}

/**
 * framerFocus({mode, records, fallback, cropUnits})
 *
 * Switch the selected part of a Framer-built sequence to one layer:
 *   mode 'gameplay' - gameplay fills the frame, webcam clip disabled
 *   mode 'webcam'   - webcam fills the frame, gameplay clip disabled
 *   mode 'layout'   - back to the layout it was built with, everything enabled
 *
 * The user cuts the moment out first (Add Edit to All Tracks) and selects any
 * piece of it; the pieces on the other layer tracks with the same in and out
 * are found here. records maps sequence IDs to what the panel built there:
 * { name, layers:[{role, track, crop, scale, position, blur, shadow}], focus:{gameplay, webcam} }.
 */
function framerFocus(argJson) {
    var log = [];
    try {
        var args = JSON.parse(argJson || '{}');
        var mode = args.mode;
        var cropUnits = args.cropUnits || 'percent';
        if (mode !== 'gameplay' && mode !== 'webcam' && mode !== 'layout') {
            return fError('Unknown focus mode: ' + mode, log);
        }

        var seq = fSafe(function () { return app.project.activeSequence; }, null);
        if (!seq) { return fError('Open the vertical sequence Framer built, then try again.', log); }

        // --- which build is this? ----------------------------------------
        var records = args.records || {};
        var seqId = fStr(fSafe(function () { return seq.sequenceID; }, ''));
        var seqName = fStr(fSafe(function () { return seq.name; }, ''));
        var record = (seqId && records[seqId]) ? records[seqId] : null;
        if (!record) {
            for (var key in records) {
                if (records.hasOwnProperty(key) && records[key] && records[key].name === seqName) { record = records[key]; }
            }
        }
        if (!record && args.fallback) {
            record = args.fallback;
            fLog(log, 'no record of building "' + seqName + '" in this panel - using the current panel layout');
        }
        if (!record || !record.layers || !record.layers.length) {
            return fError('"' + seqName + '" was not built by Framer. Open the vertical sequence Framer made.', log);
        }

        var byTrack = {};
        var roles = {};
        for (var l = 0; l < record.layers.length; l++) {
            byTrack[record.layers[l].track] = record.layers[l];
            roles[record.layers[l].role] = record.layers[l];
        }
        if (mode !== 'layout' && !roles[mode]) {
            return fError('This sequence has no ' + mode + ' layer.', log);
        }
        if (mode !== 'layout' && !(record.focus && record.focus[mode])) {
            return fError('No full-frame framing was recorded for the ' + mode + ' layer. Build again.', log);
        }

        // --- the moments: spans of the selected layer clips ----------------
        var selection = fSafe(function () { return seq.getSelection(); }, null) || [];
        var spans = [];
        for (var i = 0; i < selection.length; i++) {
            var where = fLocateVideoItem(seq, selection[i]);
            if (!where || !byTrack[where.track]) { continue; }
            var start = fSafe(function () { return where.item.start.seconds; }, null);
            var end = fSafe(function () { return where.item.end.seconds; }, null);
            if (start === null || end === null) { continue; }
            var dup = false;
            for (var d = 0; d < spans.length; d++) {
                if (Math.abs(spans[d].start - start) < 0.02 && Math.abs(spans[d].end - end) < 0.02) { dup = true; }
            }
            if (!dup) { spans.push({ start: start, end: end }); }
        }
        if (!spans.length) {
            return fError('Select the part of the vertical sequence to change: cut it out first ' +
                          '(Sequence > Add Edit to All Tracks at each end), then click the piece.', log);
        }

        // --- apply ---------------------------------------------------------
        var changed = 0;
        var warnings = 0;
        for (var m = 0; m < spans.length; m++) {
            var span = spans[m];
            for (var r = 0; r < record.layers.length; r++) {
                var layer = record.layers[r];
                var hit = fClipSpanning(seq, layer.track, span.start, span.end);
                var label = layer.role + ' (V' + (layer.track + 1) + ')';
                if (!hit) { continue; }
                if (!hit.exact) {
                    fLog(log, 'WARNING: the ' + label + ' clip is not cut at ' + span.start.toFixed(2) + 's - ' +
                              span.end.toFixed(2) + 's, so it was left alone. Use Sequence > Add Edit to All Tracks.');
                    warnings++;
                    continue;
                }

                var target = null;
                var enabled = true;
                if (mode === 'layout') {
                    target = layer;
                } else if (layer.role === mode) {
                    target = record.focus[mode];
                } else if (layer.role === 'gameplay' || layer.role === 'webcam') {
                    enabled = false;
                } else {
                    continue;               // a background stays as it is, hidden underneath
                }

                if (target) {
                    var shape = {
                        role: layer.role, crop: target.crop || null, scale: target.scale, position: target.position,
                        blur: layer.blur || 0, shadow: false
                    };
                    if (shape.crop && !fFindComponent(hit.item, FX_NAMES.crop)) {
                        fAddVideoEffect(layer.track, FX_NAMES.crop, log, hit.index);
                    }
                    var applied = fApplyLayerTransform(hit.item, shape, cropUnits, log);
                    if (!(applied.scale && applied.position)) { warnings++; }
                }
                if (!fSetEnabled(hit.item, enabled, log, label)) { warnings++; }
                changed++;
            }
        }

        if (!changed) {
            return fError('None of the selected clips are Framer layers of this sequence.', log);
        }
        fLog(log, 'focus "' + mode + '" applied to ' + spans.length + ' moment(s), ' + changed + ' clip(s)');
        return fResult({
            ok: true, mode: mode, moments: spans.length, clips: changed, warnings: warnings,
            sequence: { id: seqId, name: seqName }
        }, log);
    } catch (e) {
        return fError('focus failed: ' + e + (e.line ? (' (line ' + e.line + ')') : ''), log);
    }
}

// ---------------------------------------------------------------------------
// Entry point: Crop unit calibration
// ---------------------------------------------------------------------------

/**
 * Premiere's Crop parameters read as percentages in Effect Controls, but the
 * value a script writes has been reported as both 0-100 and 0-1 across
 * versions. This applies Crop to the selected clip and sets Left using the
 * panel's current assumption, so the user can confirm what Effect Controls
 * shows and flip the setting once if needed.
 */
function framerCalibrateCrop(argJson) {
    var log = [];
    try {
        var args = JSON.parse(argJson || '{}');
        var units = args.cropUnits || 'percent';
        var probe = (args.probe === undefined) ? 25 : Number(args.probe);

        var seq = fSafe(function () { return app.project.activeSequence; }, null);
        if (!seq) { return fError('Open a sequence and select a clip to calibrate against.', log); }

        var selection = fSafe(function () { return seq.getSelection(); }, null);
        if (!selection || !selection.length) {
            return fError('Select a clip on the timeline first, then calibrate.', log);
        }
        var trackItem = selection[0];

        // Which track and position is it at? Needed for the QE lookup that adds the effect.
        var where = fLocateVideoItem(seq, trackItem);
        if (!where) { return fError('Select a video clip on the timeline, then calibrate.', log); }
        trackItem = where.item;

        if (!fFindComponent(trackItem, FX_NAMES.crop)) {
            fAddVideoEffect(where.track, FX_NAMES.crop, log, where.index);
        }
        var cropComp = fFindComponent(trackItem, FX_NAMES.crop);
        if (!cropComp) { return fError('Could not apply the Crop effect to that clip.', log); }

        var written = probe * ((units === 'normalized') ? 0.01 : 1);
        fSetProperty(cropComp, ['Left'], CROP_INDEX.left, written, 'Crop > Left', log);
        var readBack = fSafe(function () {
            return fFindProperty(cropComp, ['Left'], CROP_INDEX.left).getValue();
        }, null);

        return fResult({
            ok: true, probe: probe, units: units, wrote: written, readBack: readBack,
            message: 'Crop > Left was set on "' + fSafe(function () { return trackItem.name; }, 'the clip') +
                     '". Effect Controls should read ' + probe + '%.'
        }, log);
    } catch (e) {
        return fError('calibration failed: ' + e, log);
    }
}

/** Lets the panel confirm the host script actually loaded. */
function framerPing() {
    return fResult({ ok: true, pong: true, appVersion: fSafe(function () { return app.version; }, '?') }, []);
}
