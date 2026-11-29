/**
 * framerBuild against a fake Premiere, focused on the audio.
 *
 * The field report: the vertical sequence came out with the video layers and
 * no audio. The fake matches the real DOM where it matters:
 *
 *   - ProjectItem has no hasAudio() (it is not part of Premiere's ExtendScript DOM)
 *   - createNewSequenceFromClips places linked video on V1 and audio on A1
 *   - a video track's overwriteClip/insertClip lays video only
 *   - insertClip ripples every track from the insert point (sync lock on)
 */
'use strict';

var path = require('path');
var h = require('./harness');
var shim = require('./extendscript-shim');
var test = h.test, assert = h.assert;

var JSX = path.join(__dirname, '..', 'extension', 'jsx');
var SCRIPTS = [path.join(JSX, 'json2.jsx'), path.join(JSX, 'mp4dims.jsx'), path.join(JSX, 'framer.jsx')]
  .filter(function (f) { return require('fs').existsSync(f); });

var CLIP_SECONDS = 12;

function seconds(s) { var t = new shim.Time(); t.seconds = s; return t; }

/** Premiere collections: indexable, with numItems. */
function coll(list) { var c = list.slice(); c.numItems = list.length; return c; }

function motion() {
  function prop(name) {
    return { displayName: name, value: null,
             setValue: function (v) { this.value = v; }, getValue: function () { return this.value; } };
  }
  return { displayName: 'Motion', matchName: 'AE.ADBE Motion',
           properties: coll([prop('Position'), prop('Scale'), prop('Scale Width'), prop('Uniform Scale'),
                             prop('Rotation'), prop('Anchor Point')]) };
}

/**
 * opts:
 *   noCreateFromClips   only createNewSequence exists (empty sequence)
 *   removeTakesLinked   removing a clip removes its linked partner too
 *   audioBringsVideo    an audio track's overwrite/insert also lays video on V1
 *   videoBringsAudio    a video track's overwrite/insert also lays audio on the matching A track
 *   hasAudio            give the project item a hasAudio() returning this
 *   insertRipples       insertClip pushes every track's later clips along (sync lock)
 */
function premiere(opts) {
  opts = opts || {};
  var nextLink = 1;

  var projectItem = {
    name: 'stream.mp4', nodeId: 'node-1',
    getMediaPath: function () { return ''; },
    getXMPMetadata: function () { return ''; },
    getProjectMetadata: function () { return ''; },
    getInPoint: function () { return seconds(0); },
    getOutPoint: function () { return seconds(CLIP_SECONDS); },
    setInPoint: function () {}, setOutPoint: function () {}
  };
  if (opts.hasAudio !== undefined) { projectItem.hasAudio = function () { return opts.hasAudio; }; }

  function makeTrack(kind, index, seq) {
    var track = { kind: kind, index: index, muted: false, items: [] };
    track.clips = {};
    Object.defineProperty(track.clips, 'numItems', { get: function () { return track.items.length; } });
    for (var i = 0; i < 8; i++) {
      (function (i) {
        Object.defineProperty(track.clips, i, { get: function () { return track.items[i]; } });
      })(i);
    }
    track.setMute = function (m) { track.muted = !!m; };
    function lay(at, mode, link) {
      var start = Number(at) || 0;
      if (mode === 'insert' && opts.insertRipples) { seq._ripple(start, CLIP_SECONDS); }
      else {
        track.items = track.items.filter(function (c) { return c._end <= start || c._start >= start + CLIP_SECONDS; });
      }
      var clip = seq._clip(track, start, link);
      track.items.push(clip);
      track.items.sort(function (a, b) { return a._start - b._start; });
      return clip;
    }
    function place(item, at, mode) {
      var link = nextLink++;
      lay(at, mode, link);
      if (kind === 'audio' && opts.audioBringsVideo) { seq._vt[0]._lay(at, 'overwrite', link); }
      if (kind === 'video' && opts.videoBringsAudio && seq._at[index]) { seq._at[index]._lay(at, 'overwrite', link); }
    }
    track._lay = lay;
    track.overwriteClip = function (item, at) { place(item, at, 'overwrite'); };
    track.insertClip = function (item, at) { place(item, at, 'insert'); };
    return track;
  }

  function makeSequence(name, nV, nA) {
    var seq = { name: name, frameSizeHorizontal: 1920, frameSizeVertical: 1080, _vt: [], _at: [] };
    seq._ripple = function (from, by) {
      seq._vt.concat(seq._at).forEach(function (t) {
        t.items.forEach(function (c) { if (c._start >= from) { c._start += by; c._end += by; } });
      });
    };
    seq._clip = function (track, start, link) {
      var clip = { _track: track, _start: start, _end: start + CLIP_SECONDS, _link: link,
                   name: projectItem.name, projectItem: projectItem,
                   components: coll(track.kind === 'video' ? [{ displayName: 'Opacity', properties: coll([]) }, motion()] : []),
                   setColorLabel: function () {} };
      Object.defineProperty(clip, 'start', { get: function () { return seconds(clip._start); } });
      Object.defineProperty(clip, 'end', { get: function () { return seconds(clip._end); } });
      clip.remove = function () {
        var gone = [clip];
        if (opts.removeTakesLinked) {
          seq._vt.concat(seq._at).forEach(function (t) {
            t.items.forEach(function (c) { if (c !== clip && c._link === clip._link) { gone.push(c); } });
          });
        }
        gone.forEach(function (g) { g._track.items = g._track.items.filter(function (c) { return c !== g; }); });
      };
      return clip;
    };
    for (var v = 0; v < nV; v++) { seq._vt.push(makeTrack('video', v, seq)); }
    for (var a = 0; a < nA; a++) { seq._at.push(makeTrack('audio', a, seq)); }
    function collection(list) {
      var c = {};
      Object.defineProperty(c, 'numTracks', { get: function () { return list.length; } });
      for (var i = 0; i < 8; i++) {
        (function (i) { Object.defineProperty(c, i, { get: function () { return list[i]; } }); })(i);
      }
      return c;
    }
    seq.videoTracks = collection(seq._vt);
    seq.audioTracks = collection(seq._at);
    seq.getSettings = function () { return {}; };
    seq.setSettings = function (s) { seq.frameSizeHorizontal = s.videoFrameWidth; seq.frameSizeVertical = s.videoFrameHeight; };
    return seq;
  }

  var created = null;
  var project = {
    rootItem: { children: { numItems: 1, 0: projectItem } },
    activeSequence: null,
    getSelection: function () { return [projectItem]; },
    createNewSequence: function (name) { created = makeSequence(name, 3, 3); return created; }
  };
  if (!opts.noCreateFromClips) {
    project.createNewSequenceFromClips = function (name) {
      created = makeSequence(name, 3, 3);
      var link = nextLink++;
      created._vt[0]._lay(0, 'overwrite', link);
      created._at[0]._lay(0, 'overwrite', link);
      return created;
    };
  }

  var host = shim.createHost({
    scripts: SCRIPTS,
    app: { version: '26.0.1', project: project, enableQE: function () {} },
    qe: { project: {
      getActiveSequence: function () { return { getVideoTrackAt: function () { return { numItems: 0 }; } }; },
      getVideoEffectByName: function () { return null; }
    } }
  });
  host.ProjectItemType = { CLIP: 1 };
  projectItem.type = 1;

  return {
    build: function (plan) { return JSON.parse(host.framerBuild(JSON.stringify(plan))); },
    seq: function () { return created; }
  };
}

function plan(extra) {
  var p = {
    output: { width: 1080, height: 1920 },
    source: { nodeId: 'node-1' },
    layers: [
      { role: 'background', track: 0, crop: null, scale: 180, position: [540, 960], blur: 0, shadow: false },
      { role: 'gameplay', track: 1, crop: null, scale: 100, position: [540, 1300], blur: 0, shadow: false },
      { role: 'webcam', track: 2, crop: null, scale: 150, position: [540, 400], blur: 0, shadow: false }
    ],
    options: { includeAudio: true }
  };
  return Object.assign(p, extra || {});
}

function audible(seq) {
  return seq._at.filter(function (t) { return t.items.length && !t.muted; });
}

function checkLayers(seq, res) {
  assert.equal(res.placed, 3, 'all three layers placed');
  seq._vt.forEach(function (t, i) {
    assert.equal(t.items.length, 1, 'V' + (i + 1) + ' holds exactly one clip');
    assert.equal(t.items[0]._start, 0, 'V' + (i + 1) + ' starts at 0');
  });
  assert.equal(seq._vt[1].items[0].components[1].properties[1].value, 100, 'V2 layer got its scale');
}

function checkOneAudio(seq, res) {
  assert.ok(res.audio, 'build reports audio: ' + JSON.stringify(res.log));
  var a = audible(seq);
  assert.equal(a.length, 1, 'exactly one audible audio track');
  assert.equal(a[0].items.length, 1, 'one audio clip');
  assert.equal(a[0].items[0]._start, 0, 'audio starts at 0, in sync with the video');
}

[
  { name: 'keeps the audio when the project item has no hasAudio() (the field bug)', opts: {} },
  { name: 'keeps the audio when removing the video takes the linked audio with it', opts: { removeTakesLinked: true } },
  { name: 'places audio on A1 when the sequence is created empty', opts: { noCreateFromClips: true } },
  { name: 'a stray video copy from the audio insert is replaced by the V1 layer',
    opts: { noCreateFromClips: true, audioBringsVideo: true } },
  { name: 'mutes the duplicate audio when every layer brings its own', opts: { videoBringsAudio: true } },
  { name: 'layers and audio stay at 0 when an insert would ripple the other tracks', opts: { insertRipples: true } },
  { name: 'trusts hasAudio() when a build does provide it', opts: { hasAudio: true, removeTakesLinked: true } }
].forEach(function (c) {
  test('build: ' + c.name, function () {
    var p = premiere(c.opts);
    var res = p.build(plan());
    assert.ok(res.ok, 'build ok: ' + res.error + ' ' + JSON.stringify(res.log));
    checkLayers(p.seq(), res);
    checkOneAudio(p.seq(), res);
  });
});

test('build: no audio when "Keep audio" is off', function () {
  var p = premiere({ videoBringsAudio: true });
  var res = p.build(plan({ options: { includeAudio: false } }));
  assert.ok(res.ok, 'build ok');
  checkLayers(p.seq(), res);
  assert.equal(res.audio, false, 'reports no audio');
  assert.equal(audible(p.seq()).length, 0, 'nothing audible');
});

test('build: a source that reports no audio gets none', function () {
  var p = premiere({ noCreateFromClips: true, hasAudio: false });
  var res = p.build(plan());
  assert.ok(res.ok, 'build ok');
  assert.equal(res.audio, false, 'reports no audio');
});
