"use strict";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// The number of tracks is not capped: "+ Add track" stays live for as long as
// the machine can hold the buffers. The default is only what a session opens
// with.
const DEFAULT_TRACK_COUNT = 4;
const DEFAULT_SEQ_STEPS = 4;
const SEQ_STEP_OPTIONS = [4, 8, 16, 32];  // slots per sequencer row, one full loop each

// How many loops a track can last. The Length control on each track offers
// these, and a take runs for that many loops before it stops by itself.
// Powers of two, like the bar count, so a long track always lines up with the
// start of the pattern and with every shorter track: by the time the longest
// track has played once, each shorter one has played a whole number of times.
const LOOP_OPTIONS = [1, 2, 4, 8];

// Samples two positions in a buffer may differ by and still be the same
// place. Positions are whole samples computed from times that were rounded
// separately, so a few samples is rounding. Two different places in a track
// are at least one loop apart.
const PHASE_TOLERANCE = 4;

// Transport
const LOOKAHEAD_MS = 25;         // scheduler tick
const SCHEDULE_AHEAD = 0.1;      // seconds scheduled ahead of the clock
const RAMP_SECONDS = 0.01;       // mute / master ramp, avoids clicks
const REVERB_RAMP = 0.02;

// Recording
const SEAM_SECONDS = 0.008;      // crossfade folded into the loop point
const MIN_LOOP_SECONDS = 0.5;
const MAX_TAKE_SECONDS = 8 * 60;
const FREE_TOLERANCE = 0.05;     // seconds a later Free Mode take may miss L by
const LATENCY_MARGIN = 0.005;    // covers the worklet's 128-sample block
// Extra samples at the end of a capture window. The window is exactly the take
// length, so without slack the block that carries the last wanted sample is
// also the block that fills the buffer, and any rounding or late delivery cuts
// the tail. One worklet block would do; 4096 is a safe first experiment.
const CAPTURE_SLACK = 4096;

// Calibration. The round trip is measured by playing short bursts through the
// speakers and finding them in the mic. Five bursts, spaced further apart than
// the longest delay the search window allows, so each window holds exactly one
// and a late block cannot be mistaken for the next burst.
const CAL_BURSTS = 5;
const CAL_SPACING = 0.35;        // seconds between bursts
const CAL_MARGIN = 0.02;         // silence before each burst in its own window
const CAL_MAX_DELAY = 0.3;       // longest round trip a window allows
const CAL_BURST = 0.01;          // burst length
const CAL_WINDOW = 0.006;        // energy window, shorter than the burst
const CAL_GAIN = 0.2;            // burst amplitude
const CAL_MIN_AMPLITUDE = 0.01;  // below this the burst was not heard
const TAKE_MIN_PEAK = 0.02;      // first-transient threshold for takeOffset

// UI
const CLEAR_HOLD_MS = 600;
const WAVE_BUCKETS = 200;
const EXPORT_TAIL = 1;           // seconds of reverb tail

// Projects. One self-contained file: a small header, a UTF-8 JSON manifest,
// then one 16-bit WAV per non-empty track. See DESIGN.md.
//
// Version 2 added how many loops each track lasts. A version 1 file, from
// before tracks could be longer than one loop, still opens: every track in it
// is one loop.
const PROJECT_MAGIC = "LOUPEURP";
const PROJECT_FORMAT = "loupeur-project";
const PROJECT_VERSION = 2;
const PROJECT_VERSION_1 = 1;
const PROJECT_MIME = "application/octet-stream";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  mode: "tempo",         // "free" | "tempo"
  bpm: 100,
  bars: 1,
  clickOn: true,
  clickWhileRecording: false,  // metronome keeps ticking under a take
  reverbOn: false,
  master: 0.85,
  // Playback mode. LOOP is the app's original behaviour: every track plays
  // every loop and the grid is inert. SEQUENCE plays only the slots the grid
  // has filled, and a track with no row is silent.
  playMode: "loop",      // "loop" | "sequence"
  seqLoop: true,         // pattern repeats; false stops the transport after the last slot
  seqSteps: DEFAULT_SEQ_STEPS,  // slots per sequencer row, one full loop each
  seqRows: new Array(DEFAULT_TRACK_COUNT).fill(null),  // one row per copied track, by track index
  // Number of track tiles. The audio channels are created later, in initAudio();
  // this is the count the UI and the parallel volumes/seqRows arrays follow.
  trackCount: DEFAULT_TRACK_COUNT,
  // Per-track level, 0..1, indexed by track. It lives here rather than on the
  // channel because the slider has to work before the audio graph exists: the
  // channels are created in initAudio(), and a level set before the first
  // record would otherwise be lost while the slider still showed it.
  volumes: Array(DEFAULT_TRACK_COUNT).fill(1),
  // How many loops the next take on a track lasts, chosen with the Length
  // control before recording. Indexed by track like the volumes, and for the
  // same reason: the control has to work before the audio graph exists. Once
  // a track holds audio its length is fixed and lives on the channel, as
  // ch.loops; this array follows it there so the two cannot disagree.
  lengths: Array(DEFAULT_TRACK_COUNT).fill(1),
  micId: "",             // "" = system default input
  selected: 0,
  transport: "stopped",  // "stopped" | "running"
  loopLength: 0,         // samples; 0 = no loop exists yet
  t0: 0,                 // AudioContext time of loop sample 0
  freshLoop: false,      // imported but never started: Space starts at once
  channels: [],
};

let ctx = null;
let masterGain = null;
let dryGain = null;
let wetGain = null;
let convolver = null;
let clickGain = null;
let micStream = null;
let captureNode = null;
let captureReady = false;
let inputLatency = 0;        // seconds, mic buffer; see measureInputLatency
let outputLatency = 0;       // seconds, speaker buffer; see measureOutputLatency
let schedulerTimer = null;
let armTimer = null;         // promotes an armed take at its loop boundary
let nextBoundaryIndex = 0;   // next loop index to schedule
let nextBeatIndex = 0;       // next metronome beat to schedule, in beats from t0
let pausedAt = null;         // ctx time of a user pause, for a true resume
let pausedLoop = 0;          // loop length at that pause; a grid change drops it
let pendingRecord = null;    // the take in progress, see armCapture
let liveEnv = null;          // envelope of the take in progress, for the waveform
let countInOscs = [];        // clicks of a count-in that has not finished yet
let calibration = null;      // the round-trip measurement in progress, see calibrate
let exportingStems = false;  // a folder export is running, see exportStems
let importing = false;       // a WAV is being decoded and installed, see importWav
let savingProject = false;   // a project file is being written, see saveProjectFile
let loadingProject = false;  // a project file is being read, see loadProjectFile

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

const el = {
  banner: document.getElementById("banner"),
  header: document.getElementById("header"),
  modeBadge: document.getElementById("modeBadge"),
  tracks: document.getElementById("tracks"),
  bpm: document.getElementById("bpm"),
  bpmOut: document.getElementById("bpmOut"),
  bars: document.getElementById("bars"),
  mode: document.getElementById("mode"),
  click: document.getElementById("click"),
  clickRec: document.getElementById("clickRec"),
  mic: document.getElementById("mic"),
  reverb: document.getElementById("reverb"),
  master: document.getElementById("master"),
  masterOut: document.getElementById("masterOut"),
  exportBtn: document.getElementById("export"),
  exportSeq: document.getElementById("exportSeq"),
  stems: document.getElementById("stems"),
  modeHelp: document.getElementById("modeHelp"),
  calibrate: document.getElementById("calibrate"),
  offsetOut: document.getElementById("offsetOut"),
  offsetHelp: document.getElementById("offsetHelp"),
  playMode: document.getElementById("playMode"),
  seqGridWrap: document.getElementById("seqGridWrap"),
  seqGrid: document.getElementById("seqGrid"),
  seqRuler: document.getElementById("seqRuler"),
  seqRows: document.getElementById("seqRows"),
  seqPlayhead: document.getElementById("seqPlayhead"),
  seqPlay: document.getElementById("seqPlay"),
  seqStatus: document.getElementById("seqStatus"),
  seqStatusText: document.getElementById("seqStatusText"),
  seqLoop: document.getElementById("seqLoop"),
  seqLength: document.getElementById("seqLength"),
  seqHelp: document.getElementById("seqHelp"),
  addTrack: document.getElementById("addTrack"),
  importWav: document.getElementById("importWav"),
  importFile: document.getElementById("importFile"),
  saveProject: document.getElementById("saveProject"),
  loadProject: document.getElementById("loadProject"),
  projectFile: document.getElementById("projectFile"),
};

// ---------------------------------------------------------------------------
// Audio graph
// ---------------------------------------------------------------------------

async function initAudio() {
  if (ctx) {
    if (ctx.state === "suspended") await ctx.resume();
    return;
  }

  ctx = new (window.AudioContext || window.webkitAudioContext)();

  masterGain = ctx.createGain();
  masterGain.gain.value = state.master;

  dryGain = ctx.createGain();
  dryGain.gain.value = 1;

  wetGain = ctx.createGain();
  wetGain.gain.value = 0;

  convolver = ctx.createConvolver();
  convolver.buffer = makeImpulse(1.8, 2.5);

  clickGain = ctx.createGain();
  clickGain.gain.value = 1;
  clickGain.connect(masterGain);

  dryGain.connect(masterGain);
  convolver.connect(wetGain);
  wetGain.connect(masterGain);
  masterGain.connect(ctx.destination);

  for (let i = 0; i < state.trackCount; i++) {
    createChannel(i);
  }

  if (ctx.state === "suspended") await ctx.resume();
}

// Builds one channel and wires it into the graph. Called for every track when
// the audio graph is created, when a track is added, and into a temporary list
// when a project is loaded (so the old session stays intact if this throws).
function createChannel(i, list = state.channels) {
  const gain = ctx.createGain();
  gain.gain.value = 1;
  gain.connect(dryGain);
  gain.connect(convolver);
  // The sequencer gate sits in front of the channel gain, so mute and volume
  // stay exactly what they were: the gate is a third, independent factor and
  // the two existing ones are not rewritten to carry it.
  const seqGain = ctx.createGain();
  seqGain.gain.value = 1;
  seqGain.connect(gain);
  list.push({
    index: i,
    state: "empty",
    buffer: null,
    gain,
    seqGain,
    source: null,
    muted: false,
    muteAt: 0,        // boundary a pending mute lands on, see toggleMute
    layers: 0,
    // How many loops the buffer spans. One unless the take was recorded with a
    // longer Length: the buffer is then that many loops end to end, and it
    // repeats only as a whole.
    loops: 1,
    // Which loop of the grid the buffer's first sample plays on in LOOP mode,
    // counted in loops from t0, 0..loops-1. Set when the take commits and moved
    // when the transport starts; never changed by the sequencer. A track of
    // several loops does not start on every loop, so where it starts has to be
    // remembered. See loopOffset.
    phase: 0,
    // The phase of the source that is running or queued to run. In LOOP mode
    // it is the track's own phase. Under the sequencer a long track starts
    // where its block says, which can be elsewhere in the track, so the source
    // is followed separately. See sourceOffset.
    sourcePhase: 0,
    env: null,        // cached waveform envelope
    envBuffer: null,  // buffer the envelope was computed from
  });
}

function makeImpulse(seconds, decay) {
  const rate = ctx.sampleRate;
  const len = Math.floor(rate * seconds);
  const buf = ctx.createBuffer(2, len, rate);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) {
      d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
  }
  return buf;
}

// ---------------------------------------------------------------------------
// Mic capture
// ---------------------------------------------------------------------------

async function ensureMic() {
  if (captureReady) return true;

  // getUserMedia only exists in a secure context: https://, or http:// on
  // localhost. Any other http:// origin (LAN IP, hostname) has no
  // navigator.mediaDevices at all, and the browser greys out the permission.
  if (!window.isSecureContext) {
    showBanner(
      "Microphone needs a secure origin. Open http://localhost:8000 (not a LAN IP or hostname), or serve over https://."
    );
    return false;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showBanner("This browser does not support microphone capture.");
    return false;
  }
  if (!ctx.audioWorklet) {
    showBanner("This browser does not support AudioWorklet. Recording is disabled.");
    return false;
  }
  if (location.protocol === "file:") {
    showBanner("Open this page over http://localhost (not file://) so the audio worklet can load.");
    return false;
  }

  // Everything below is inside the try: a failure after the permission grant
  // must not leave captureReady false, or the next click re-prompts.
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: micConstraints(),
    });

    await ctx.audioWorklet.addModule("capture-worklet.js");
    const source = ctx.createMediaStreamSource(micStream);
    captureNode = new AudioWorkletNode(ctx, "capture-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
    });
    captureNode.port.onmessage = onCaptureFrame;
    source.connect(captureNode);
    captureReady = true;
    inputLatency = measureInputLatency();
    outputLatency = measureOutputLatency();
    // The measured offset belongs to the device, so it is re-read on every mic
    // open. Reading it once at boot would keep the previous device's number
    // after a switch, with nothing in the UI saying so. captureShift() reads it
    // from the store on every call, so there is no cached copy to go stale.
    logCaptureShift();
    // Labels are only readable once a stream has been granted, so the picker
    // is filled here rather than at boot.
    refreshMicList();
    return true;
  } catch (err) {
    releaseMic();
    if (err && err.name === "NotAllowedError") {
      showBanner("Microphone access was denied. Allow it in your browser settings and try again.");
    } else if (err && err.name === "NotFoundError") {
      showBanner("No microphone found. Connect one and try again.");
    } else if (err && err.name === "OverconstrainedError") {
      // The chosen device was unplugged between selection and capture. Drop
      // it from the picker and fall back to the default input.
      state.micId = "";
      refreshMicList();
      showBanner("That microphone is no longer available. Using the default input.");
    } else {
      showBanner("Could not start the microphone: " + (err && err.message ? err.message : err));
    }
    return false;
  }
}

// How far behind the render clock the mic samples are. The worklet stamps a
// block with the frame it was processed at, but the samples inside it were
// captured `inputLatency` earlier, so a take anchored to that stamp lands late
// by exactly this much. `latency` is the device buffer; the margin covers the
// block the worklet has to fill before it can post anything. Browsers that do
// not report it (Safari) fall back to the context's own base latency.
function measureInputLatency() {
  let device = 0;
  if (micStream) {
    for (const track of micStream.getAudioTracks()) {
      const settings = track.getSettings ? track.getSettings() : null;
      if (settings && settings.latency > 0) device = settings.latency;
    }
  }
  if (!(device > 0)) device = ctx.baseLatency || 0;
  const total = device + LATENCY_MARGIN;
  // The number is invisible otherwise, and every "the take is late" report
  // needs it to be actionable. Logged once per mic open, not per take.
  console.info(
    "[loupeur] input latency: device %s ms + margin %s ms = %s ms (%s samples)",
    (device * 1000).toFixed(1),
    (LATENCY_MARGIN * 1000).toFixed(1),
    (total * 1000).toFixed(1),
    Math.round(total * ctx.sampleRate)
  );
  return total;
}

// How far behind the render clock the speaker is. The player hears a click
// `outputLatency` after the transport says it played, so they play that much
// late and the take lands that much late. It is a guaranteed error on every
// take and it is not part of the input path, so it is measured separately.
function measureOutputLatency() {
  const total = ctx.outputLatency || 0;
  console.info(
    "[loupeur] output latency: %s ms (%s samples)",
    (total * 1000).toFixed(1),
    Math.round(total * ctx.sampleRate)
  );
  return total;
}

// The offset a take is displaced by, in seconds: how far the audio of a sound
// the player meant for a given render frame is stamped from that frame.
//
// There is exactly one number, and it is the one the readout shows. Calibration
// does not keep a separate hidden measurement that the readout is added to: it
// writes its result into the same per-device offset the readout displays. Two
// numbers meant the user could not tell what was in force, and a calibration
// that "did nothing" because the readout still said 0.
//
// Before any calibration the offset falls back to the reported buffers, which
// is a lower bound: it cannot see buffering the browser does not report -- a
// phone used as a mic over ADB, a Bluetooth bridge, a virtual loopback. Those
// add tens to hundreds of milliseconds that no API exposes, and they are the
// reason the two tracks in the bug report were audibly apart.
function captureShift() {
  return Math.max(0, offsetFor(state.micId));
}

// The offset in force for a device, in seconds. One stored number per device,
// written by calibration and read by everything else.
function offsetFor(deviceId) {
  const stored = loadStore(OFFSET_KEY)[deviceId || ""];
  if (typeof stored === "number" && isFinite(stored)) return stored;
  return inputLatency + outputLatency;
}

// True when the offset in force is a real number rather than the estimate.
function offsetIsMeasured(deviceId) {
  const stored = loadStore(OFFSET_KEY)[deviceId || ""];
  return typeof stored === "number" && isFinite(stored);
}

// Measured offsets, keyed by deviceId. Per device, because the offset belongs
// to the interface and not to the app: a value dialled in for the phone must
// not silently apply to the USB mic.
const OFFSET_KEY = "loupeur.offset.v1";

function loadStore(key) {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveStore(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (_) {
    // Private mode or a full quota: the value still applies to this session,
    // it just will not survive a reload.
  }
}

function deviceOffsetFor(deviceId) {
  const value = loadStore(OFFSET_KEY)[deviceId || ""];
  return typeof value === "number" && isFinite(value) ? value : 0;
}

// Writes the offset for a device. Zero is a real value -- a device that needs no
// correction -- so it is stored rather than deleted; only a non-finite value
// clears the entry and falls back to the estimate.
function storeDeviceOffset(deviceId, seconds) {
  const offsets = loadStore(OFFSET_KEY);
  if (typeof seconds === "number" && isFinite(seconds)) offsets[deviceId || ""] = seconds;
  else delete offsets[deviceId || ""];
  saveStore(OFFSET_KEY, offsets);
}

// The shift is invisible otherwise, and a wrong shift is indistinguishable from
// a wrong measurement without it. Logged once per mic open, not per take.
function logCaptureShift() {
  console.info(
    "[loupeur] capture shift: %s ms (%s samples), %s",
    (captureShift() * 1000).toFixed(1),
    Math.round(captureShift() * ctx.sampleRate),
    offsetIsMeasured(state.micId)
      ? "measured"
      : "estimate: input " +
        (inputLatency * 1000).toFixed(1) +
        " ms + output " +
        (outputLatency * 1000).toFixed(1) +
        " ms"
  );
}

// Processing is off so the take is the raw signal. deviceId is only pinned
// when the user picked a specific input; "" lets the browser follow the
// system default, which is what a headset swap should do.
function micConstraints() {
  const audio = {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: 1,
  };
  if (state.micId) audio.deviceId = { exact: state.micId };
  return audio;
}

// Fills the picker from enumerateDevices. Labels are empty until the page
// holds a mic permission, so unnamed inputs fall back to "Microphone N".
async function refreshMicList() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  let devices;
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch (_) {
    return;
  }
  const inputs = devices.filter((d) => d.kind === "audioinput");
  const options = ['<option value="">Default input</option>'];
  inputs.forEach((d, i) => {
    const label = d.label || `Microphone ${i + 1}`;
    options.push(`<option value="${d.deviceId}">${escapeHtml(label)}</option>`);
  });
  el.mic.innerHTML = options.join("");
  // A device that disappeared falls back to the default instead of leaving
  // the select showing a value that no longer exists.
  const known = inputs.some((d) => d.deviceId === state.micId);
  if (!known) state.micId = "";
  el.mic.value = state.micId;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

// ---------------------------------------------------------------------------
// Calibration
// ---------------------------------------------------------------------------

// Measures the round trip of the open input by playing short bursts through the
// speakers and finding them in the mic. This is the only number in the app that
// is measured instead of guessed, and it is the one that makes a take land
// where it was played.
//
// A burst is scheduled at a known render frame. It is heard `outputLatency`
// later, travels through the air, and is stamped by the worklet `inputLatency`
// after it was captured. So the burst sits at
//
//   burstFrame + roundTrip
//
// and `roundTrip` is the whole correction: the player hears the transport late
// by the output side and plays late by that much, and the mic stamps the result
// late by the input side. Both are in the number, which is why it replaces the
// estimate rather than adding to it.
//
// Five bursts, not one: a single measurement cannot tell a late block from a
// late room. The median of the five, with values far from it dropped, is the
// round trip. Each burst gets its own window, `CAL_MARGIN` before it was
// scheduled and `CAL_MAX_DELAY` after, so a burst that comes back late is still
// inside its own window and cannot be confused with the next one.
//
// The measurement is a raw capture, not a take: it does not touch the transport,
// the loop length or any channel, so it can run with tracks playing.
async function calibrate() {
  if (calibration) return;
  const ok = await ensureMic();
  if (!ok) return;

  const deviceId = state.micId;
  // A placeholder so the button reports progress before the window opens.
  calibration = { rec: null };
  render();

  try {
    const delay = await measureRoundTrip();
    if (delay === null) {
      showBanner(
        "Calibration heard nothing. Turn the speakers up, or use headphones " +
          "on the desk next to the mic, and try again."
      );
      return;
    }

    // The measurement replaces the offset outright, and the readout is the same
    // number: it is written here so the control shows what is in force instead
    // of staying at 0 while a hidden value does the work.
    storeDeviceOffset(deviceId, delay / ctx.sampleRate);
    logCaptureShift();
    render();
    showBanner(
      "Calibrated: round trip " +
        (delay / ctx.sampleRate * 1000).toFixed(1) +
        " ms. The input offset is now " +
        Math.round(delay / ctx.sampleRate * 1000) +
        " ms for this microphone, and every take uses it."
    );
  } finally {
    calibration = null;
    render();
  }
}

// Plays the bursts and returns the round trip in samples, or null when nothing
// was heard or the measurements disagreed.
//
// The window is a raw capture: it does not touch the transport, the loop length
// or any channel, so it can run with tracks playing. `calibration` owns the mic
// while it is open, so a take cannot be spliced into it.
async function measureRoundTrip() {
  const rate = ctx.sampleRate;
  const margin = Math.round(CAL_MARGIN * rate);
  const span = Math.round((CAL_MARGIN + CAL_MAX_DELAY) * rate);
  const win = Math.round(CAL_WINDOW * rate);

  const t0 = ctx.currentTime + 0.25;
  const times = [];
  for (let i = 0; i < CAL_BURSTS; i++) times.push(t0 + i * CAL_SPACING);

  // One window covering every burst: from the margin before the first to the
  // longest delay after the last. The bursts are scheduled first; the window
  // opens before the first one sounds, so nothing is missed.
  const windowStart = Math.round(times[0] * rate) - margin;
  const windowEnd = Math.round(times[times.length - 1] * rate) + span;
  const frames = windowEnd - windowStart;

  for (const t of times) playBurst(t);
  const scratch = await captureWindow(windowStart, frames);
  if (!scratch) return null;

  const offsets = [];
  let loudest = 0;
  for (const t of times) {
    const from = Math.round(t * rate) - windowStart - margin;
    const window = scratch.subarray(from, from + span);
    const amp = peakAmplitude(window, 0, window.length);
    if (amp > loudest) loudest = amp;
    const peak = energyPeak(window, 0, window.length, win);
    if (peak < 0) continue;
    offsets.push(peak - margin);
  }

  // Nothing came back: headphones, a muted mic, or a quiet room. Keep the API
  // estimate rather than trusting a measurement of noise.
  if (loudest < CAL_MIN_AMPLITUDE) return null;

  return robustDelay(offsets);
}

// Opens a raw capture window and resolves with its samples once the window is
// full, or null when the worklet stops delivering.
function captureWindow(startFrame, frames) {
  return new Promise((resolve) => {
    const rec = {
      startFrame,
      endFrame: startFrame + frames,
      scratch: new Float32Array(frames),
      lastFrame: null,
      resolve,
    };
    calibration = { rec };
    render();
    // A worklet that stops delivering must not leave the button stuck.
    rec.timer = setTimeout(() => {
      if (calibration && calibration.rec === rec) {
        calibration.rec = null;
        resolve(null);
      }
    }, (frames / ctx.sampleRate + 1) * 1000);
  });
}

// A short tone burst at an exact audio-clock time, straight to the destination
// so the master volume cannot silence the measurement. 10 ms at 2 kHz is loud,
// short, and has an unambiguous onset.
function playBurst(when) {
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = "sine";
  osc.frequency.value = 2000;
  g.gain.setValueAtTime(0, when);
  g.gain.linearRampToValueAtTime(CAL_GAIN, when + 0.001);
  g.gain.setValueAtTime(CAL_GAIN, when + CAL_BURST - 0.001);
  g.gain.linearRampToValueAtTime(0, when + CAL_BURST);
  osc.connect(g);
  g.connect(ctx.destination);
  osc.start(when);
  osc.stop(when + CAL_BURST + 0.01);
  osc.onended = () => {
    osc.disconnect();
    g.disconnect();
  };
}

// Index of the highest short-window energy in [from, to), or -1 when the window
// holds no energy at all (silence) or is too short to scan. Energy rather than
// raw peak, so a single stray sample cannot win.
function energyPeak(samples, from, to, windowSamples) {
  const lo = Math.max(0, from);
  const hi = Math.min(samples.length, to);
  const win = Math.max(1, windowSamples);
  if (hi - lo < win) return -1;

  let bestIndex = -1;
  let bestEnergy = 0;
  let energy = 0;
  for (let i = lo; i < lo + win; i++) energy += samples[i] * samples[i];

  for (let i = lo; i + win <= hi; i++) {
    if (energy > bestEnergy) {
      bestEnergy = energy;
      bestIndex = i;
    }
    const out = samples[i];
    const inc = samples[i + win];
    energy += inc * inc - out * out;
  }
  return bestIndex;
}

// Peak amplitude in [from, to), for deciding whether the burst was heard.
function peakAmplitude(samples, from, to) {
  const lo = Math.max(0, from);
  const hi = Math.min(samples.length, to);
  let peak = 0;
  for (let i = lo; i < hi; i++) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
  }
  return peak;
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// Robust estimate from several measurements. Drops values far from the median
// so one bad detection cannot skew the result. Returns null when there is not
// enough agreement to trust the measurement.
function robustDelay(offsets) {
  if (!offsets || offsets.length < 3) return null;
  const med = median(offsets);
  const tolerance = Math.max(1, Math.abs(med) * 0.25);
  const kept = offsets.filter((v) => Math.abs(v - med) <= tolerance);
  if (kept.length < 3) return null;
  return kept.reduce((a, b) => a + b, 0) / kept.length;
}

// The index of the first sample above `threshold`, or -1. The first crossing,
// not the global peak: a room noise later in the window can be louder than the
// click, and the click is the first thing in it.
function firstCrossing(data, threshold) {
  for (let i = 0; i < data.length; i++) {
    if (Math.abs(data[i]) >= threshold) return i;
  }
  return -1;
}

// Writes a calibration block into the measurement buffer. Mirrors the write in
// onCaptureFrame, minus the envelope and the take bookkeeping.
function onCalibrationFrame(frame, data) {
  const rec = calibration.rec;
  if (!rec) return;
  const from = Math.max(frame, rec.startFrame);
  const to = Math.min(frame + data.length, rec.endFrame);
  if (to > from) {
    rec.scratch.set(data.subarray(from - frame, to - frame), from - rec.startFrame);
    rec.lastFrame = to - 1;
  }
  if (frame + data.length < rec.endFrame) return;

  clearTimeout(rec.timer);
  calibration.rec = null;
  rec.resolve(rec.scratch);
}

// The offset a finished take landed at, in samples: how far the audio of the
// loop boundary sits from the start of the take. Positive means the take is
// late, which is the direction every correction so far has been fighting.
//
// This is the number the user can check without exporting anything. A take
// recorded against a click on the boundary should report ~0.
function takeOffset(rec) {
  if (!rec || rec.startFrame === null) return null;
  const at = firstCrossing(rec.scratch, TAKE_MIN_PEAK);
  if (at < 0) return null;
  return at;
}

// Rebuilds the capture path on the newly chosen input. A take in progress is
// cancelled: its samples came from the old device, so splicing two inputs
// into one buffer would be wrong.
async function switchMic(deviceId) {
  if (deviceId === state.micId) return;
  state.micId = deviceId;

  if (pendingRecord) {
    const ch = pendingRecord.channel;
    pendingRecord = null;
    liveEnv = null;
    stopArmTimer();
    ch.state = "empty";
    showBanner("Recording cancelled: the microphone changed.");
  }

  if (!captureReady) {
    // Nothing has been opened yet; the choice is applied on the first record.
    render();
    return;
  }

  releaseMic();
  const ok = await ensureMic();
  if (!ok) {
    // ensureMic reported the failure and, for a vanished device, already
    // reset micId and rebuilt the list. Re-sync the picker either way so it
    // never shows a device that is not actually open.
    el.mic.value = state.micId;
  }
  render();
}

function releaseMic() {
  if (micStream) {
    for (const track of micStream.getTracks()) track.stop();
    micStream = null;
  }
  if (captureNode) {
    captureNode.port.onmessage = null;
    captureNode.disconnect();
    captureNode = null;
  }
  captureReady = false;
  inputLatency = 0;
  outputLatency = 0;
}

function onCaptureFrame(e) {
  const { frame, data } = e.data;
  // A calibration owns the mic while it runs: it is a raw capture, not a take,
  // and it must not be spliced into a take that happens to be open.
  if (calibration) {
    onCalibrationFrame(frame, data);
    return;
  }
  if (!pendingRecord) return;
  const rec = pendingRecord;

  // The take starts at the first block that overlaps the capture window. For
  // an armed take the window opens `shift` after a loop boundary, so blocks
  // that arrive before it are dropped and the take is anchored to the boundary
  // itself. The window is shifted forward by the round trip, so the block that
  // carries the sound of the boundary is the one that opens the take.
  //
  // The anchor is the prediction, never the first block. The worklet delivers
  // blocks on its own schedule, so the first one to arrive almost always starts
  // after the prediction; anchoring there would discard the latency correction
  // and slide the whole take, and the end with it. The samples between the two
  // stay zero, which is correct: they are the pre-boundary audio the window was
  // opened for.
  if (rec.startFrame === null) {
    if (frame + data.length <= rec.startFramePredicted) return;
    rec.startFrame = rec.startFramePredicted;
    if (rec.endFrame !== Infinity) rec.endFrame = rec.startFrame + rec.lengthSamples;
    if (rec.stopFrame !== Infinity) rec.stopFrame = rec.endFrame + CAPTURE_SLACK;
  }

  const start = rec.startFrame;
  const end = rec.endFrame;
  const blockEnd = frame + data.length;
  const from = Math.max(frame, start);
  const to = Math.min(blockEnd, end);
  // The take closes at the end of the window, not at the end of the wanted
  // samples: the block that carries the last wanted sample has to be written
  // before the take is committed, or the tail is cut by however much of that
  // block lies past `end`. This is tested against the block's own end, not the
  // clamped `to`: past `end` every block clamps to the same value, so a check
  // on `to` can never fire and the take would never close.
  if (blockEnd >= rec.stopFrame) {
    finishCapture();
    return;
  }
  if (to <= from) return;

  const offset = from - frame;
  const count = to - from;
  const target = rec.scratch;
  const writeAt = from - start;
  if (writeAt < 0 || writeAt + count > target.length) return;
  target.set(data.subarray(offset, offset + count), writeAt);
  rec.lastFrame = to - 1;

  // Fold the new samples into the live envelope. The envelope is a fixed grid
  // over the whole scratch buffer, so a block only touches the buckets it
  // covers: cost is O(block), not O(take). Rescaling the envelope to the
  // captured length on every block instead would rescan the entire take each
  // time, which is quadratic and glitches capture on long takes.
  const buckets = liveEnv.length;
  const per = target.length / buckets;
  const firstBucket = Math.floor(writeAt / per);
  const lastBucket = Math.min(buckets - 1, Math.floor((writeAt + count - 1) / per));
  for (let b = firstBucket; b <= lastBucket; b++) {
    const bFrom = Math.max(writeAt, Math.floor(b * per));
    const bTo = Math.min(writeAt + count, Math.floor((b + 1) * per));
    let peak = liveEnv[b];
    for (let i = bFrom; i < bTo; i++) {
      const v = target[i] < 0 ? -target[i] : target[i];
      if (v > peak) peak = v;
    }
    liveEnv[b] = peak;
  }
}
// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

// The musical loop length in samples, derived from BPM and bars. Never
// shortened by the seam: capture runs seamSamples(L) longer and foldSeam
// crossfades that tail into the head, so the buffer is exactly L and the last
// beat is not cut. Free Mode has no grid, so it uses the length the first take
// defined.
function loopSamples() {
  if (state.mode === "tempo") {
    return Math.round(state.bars * 4 * (60 / state.bpm) * ctx.sampleRate);
  }
  return state.loopLength;
}

function seamSamples(length) {
  return Math.min(Math.round(SEAM_SECONDS * ctx.sampleRate), Math.floor(length / 2));
}

// First loop boundary at or after `after`. Used for mute ramps, record starts,
// overdub starts, and resume. Never used to enter a take that has already been
// recorded: its start may be in the past, and the next boundary would then be a
// whole loop away. See schedulePending.
function nextBoundaryTime(after) {
  const L = loopSamples() / ctx.sampleRate;
  if (!L) return after;
  const elapsed = after - state.t0;
  const n = Math.ceil(elapsed / L);
  return state.t0 + n * L;
}

// A track of several loops has its first sample on one loop in `loops`: its
// phase, counted from t0. Every start of the transport moves t0, so the phase
// is counted again from the new origin before t0 changes.
//
// When the new origin is a loop boundary of the old grid, which is what a
// resume is, the tracks have to sound exactly as they would have without the
// stop. The origin has then moved a whole number of loops, and each phase
// moves by that number. When the new origin is arbitrary, a restart from the
// top, there is no old grid to stay true to: every track starts from its own
// first sample, so the phases are zero.
function rebasePhases(atTime) {
  const Lsec = loopSamples() / ctx.sampleRate;
  const moved = Lsec > 0 && state.t0 > 0 ? (atTime - state.t0) / Lsec : NaN;
  const loops = Math.round(moved);
  const onGrid = Number.isFinite(moved) && Math.abs(moved - loops) < 1e-6;
  for (const ch of state.channels) {
    const k = ch.loops > 0 ? ch.loops : 1;
    ch.phase = onGrid ? (((ch.phase - loops) % k) + k) % k : 0;
  }
}

// `keepPhases` is for a real resume: the caller has already moved `atTime`
// back by the paused position, so the track phases are still correct against
// the new origin. A normal start re-bases them: either shifted by the whole
// loops between the old origin and the boundary, or reset to the top.
function startTransport(atTime, keepPhases = false) {
  if (!keepPhases) rebasePhases(atTime);
  pausedAt = null;
  pausedLoop = 0;
  state.transport = "running";
  state.t0 = atTime;
  state.freshLoop = false;
  // t0 may be in the past (Free Mode back-dating), so begin at the first
  // boundary that has not already gone by.
  const Lsec = loopSamples() / ctx.sampleRate;
  nextBoundaryIndex = Lsec ? Math.max(0, Math.ceil((ctx.currentTime - atTime) / Lsec)) : 0;
  // The metronome counts beats from t0, so a transport that starts mid-beat
  // (a resume) picks up on the next whole beat rather than re-clicking one.
  const beatSec = 60 / state.bpm;
  nextBeatIndex = Math.max(0, Math.ceil((ctx.currentTime - atTime) / beatSec));
  startScheduler();
  // Tracks that are already playing have no source after a stop; start them
  // now rather than waiting for the scheduler to reach a boundary.
  schedulePending();
  // The gate is re-applied against the new t0: a track that was silent on the
  // slot the transport stopped on must not stay silent on slot 0.
  refreshSeqGates();
}

// Starts every playing/overdubbing track that has no source yet. Called when
// the transport starts or a take is committed, so a freshly recorded track is
// heard immediately instead of after a full loop of silence.
//
// A take whose start is still ahead (a later track armed at the loop top,
// committed before that boundary arrives) waits for it; one whose start has
// already gone by is entered right away at the position the transport has
// reached. Waiting for the *next* boundary in that case would skip a whole
// loop, which is the "full run before any sound" symptom.
function schedulePending() {
  if (state.transport !== "running" || !ctx) return;
  if (!loopSamples()) return;
  const now = ctx.currentTime;
  // The offset must be measured at the time the source actually starts, not at
  // "now": when t0 is still ahead (a count-in), starting at t0 with the offset
  // of "now" would enter the take partway through instead of at the loop top.
  const when = Math.max(now, state.t0);
  for (const ch of state.channels) {
    if (!ch.buffer || ch.source) continue;
    if (ch.state !== "playing" && ch.state !== "overdubbing") continue;
    scheduleChannel(ch, when, entryOffset(ch, when));
  }
}

// The position a channel's source starts at when it is entered at `when`.
//
// In LOOP mode, and for a track of one loop in either mode, it is the loop
// position. In SEQUENCE mode a track of several loops that is entered inside
// one of its blocks has to start where the block has it, not where the grid
// on its own would put it: see seqSourceOffset. Entered where its row has it
// silent, it can start anywhere; the start of its next block puts it right
// (see seqRestartAt).
function entryOffset(ch, when) {
  if (state.playMode === "sequence" && ch.loops > 1 && ch.buffer) {
    const at = seqSourceOffset(ch, when);
    if (at !== null) return at;
  }
  return loopOffset(ch, when);
}

// Loop position, in samples, that a channel's buffer is at when its source
// starts at `when`. `scheduleChannel` converts it to the seconds `start()`
// wants; nothing else may.
//
// The modulo is taken against the buffer's own length, not loopSamples(): the
// buffer length is the only length the source actually loops on.
//
// It is also taken against the track's phase. A track of one loop begins again
// on every loop, so its first sample is at every boundary. A track of several
// loops begins on one loop in `loops`, and on the others it is part-way
// through its buffer: a 2-loop track whose take began on the second loop of
// the grid plays its first half on the odd loops and its second half on the
// even ones. That is where each half was played, so that is where each plays.
function loopOffset(ch, when) {
  return positionAt(ch, when, ch.phase);
}

// Where the source that is running, or queued to start, has the track at
// `when`. The same measure as loopOffset taken from the source's own phase, so
// the two can be compared to see whether the source is where it should be.
function sourceOffset(ch, when) {
  return positionAt(ch, when, ch.sourcePhase);
}

function positionAt(ch, when, phase) {
  const len = ch.buffer ? ch.buffer.length : loopSamples();
  if (!len) return 0;
  const elapsed = Math.round((when - state.t0) * ctx.sampleRate);
  return (((elapsed - phase * (len / ch.loops)) % len) + len) % len;
}

// Stops the transport. `pause` is set only by the user's Play/Pause gesture:
// it remembers the musical position so the next Play can continue from there
// instead of waiting for the next loop boundary. Every other stop is a hard
// stop and forgets the pause.
function stopTransport(pause = false) {
  pausedAt = pause && ctx ? ctx.currentTime : null;
  pausedLoop = pausedAt === null ? 0 : loopSamples();
  state.transport = "stopped";
  stopScheduler();
  for (const ch of state.channels) {
    if (ch.source) {
      try { ch.source.stop(); } catch (_) {}
      ch.source = null;
    }
  }
}

function rampMaster(target) {
  if (!masterGain) return;
  const now = ctx.currentTime;
  const g = masterGain.gain;
  g.cancelScheduledValues(now);
  g.setValueAtTime(g.value, now);
  g.linearRampToValueAtTime(target, now + RAMP_SECONDS);
}

function startScheduler() {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(scheduleAhead, LOOKAHEAD_MS);
  scheduleAhead();
}

function stopScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

function scheduleAhead() {
  if (state.transport !== "running" || !ctx) return;
  const L = loopSamples();
  if (!L) return;

  const horizon = ctx.currentTime + SCHEDULE_AHEAD;
  const Lsec = L / ctx.sampleRate;
  if (!(Lsec > 0)) return;

  // A pattern that does not loop ends at the boundary that closes its last
  // slot. The gate has already ramped every track to silence there, so the
  // stop cannot cut a tail; it only releases the sources.
  if (!state.seqLoop && state.playMode === "sequence") {
    if (ctx.currentTime >= state.t0 + state.seqSteps * Lsec) {
      stopTransport();
      render();
      return;
    }
  }

  let guard = 0;
  while (state.t0 + nextBoundaryIndex * Lsec < horizon && guard++ < 64) {
    const when = state.t0 + nextBoundaryIndex * Lsec;
    // The gate is a per-boundary decision: the slot changes here, so every
    // track's level is re-evaluated at the instant the loop turns over. A
    // boundary the scheduler reached late still gets its gate: rampSeqGain
    // applies it at `now` rather than leaving the previous slot's value in
    // place for a whole slot.
    if (state.playMode === "sequence") {
      for (const ch of state.channels) {
        if (!ch.buffer) continue;
        rampSeqGain(ch, when);
        seqRestartAt(ch, when);
      }
    }
    if (when >= ctx.currentTime - 0.01) {
      for (const ch of state.channels) {
        if (ch.state !== "playing" && ch.state !== "overdubbing") continue;
        // A source already running loops on its own; restarting it at every
        // boundary would cut the take and re-enter it at the wrong offset. A
        // track of several loops is the one exception, and seqRestartAt above
        // makes it: it restarts the source only where its row needs the track
        // to start or to be somewhere else than it is.
        if (ch.source) continue;
        scheduleChannel(ch, when, entryOffset(ch, when));
      }
    }
    nextBoundaryIndex++;
  }

  scheduleMetronome(horizon);
}

// Metronome under a take. Only runs when the user asked for it, the click
// track is on, and a take is live or armed: the point is to play to the grid
// while recording, not to leave a click running under playback.
//
// Beats are placed on the transport clock (t0 + n * beat) rather than on a
// timer, so they stay locked to the loop even when the scheduler tick is late.
// The accent falls on beat 1 of each bar, which is what makes the grid audible
// while playing into it.
function scheduleMetronome(horizon) {
  if (!state.clickOn || !state.clickWhileRecording) return;
  if (!takeInProgress()) return;
  const beatSec = 60 / state.bpm;
  if (!(beatSec > 0)) return;

  // The cursor only advances while a take is live, so it falls behind whenever
  // the click is paused between takes. Snap it forward to the first beat that
  // has not gone by yet, instead of walking through the beats that elapsed,
  // which would burn the guard and could skip the beat that is due now.
  //
  // The floor is the beat *before* the one due, not the due beat itself: a
  // beat that is still ahead of the clock must be scheduled, and rounding up
  // to the due beat would drop it whenever the scheduler tick lands a few
  // milliseconds early. Beats already in the past are filtered below.
  const due = Math.floor((ctx.currentTime - state.t0) / beatSec);
  if (nextBeatIndex < due) nextBeatIndex = due;

  let guard = 0;
  while (state.t0 + nextBeatIndex * beatSec < horizon && guard++ < 64) {
    const when = state.t0 + nextBeatIndex * beatSec;
    // Skip beats already in the past (a transport started mid-beat).
    if (when >= ctx.currentTime - 0.01) {
      playClick(when, nextBeatIndex % 4 === 0, false);
    }
    nextBeatIndex++;
  }
}

// True while a take is live or waiting to punch in. An armed take counts: the
// grid has to run through the countdown so the punch-in lands on a beat the
// user can hear, rather than the click dropping out and resuming late.
function takeInProgress() {
  return state.channels.some(
    (c) => c.state === "armed" || c.state === "recording" || c.state === "overdubbing"
  );
}

// An armed track becomes RECORDING once the loop top it was waiting for has
// arrived. Driven by the transport clock, not by the first captured block:
// the worklet delivers blocks asynchronously, so keying off audio would flip
// the label a few milliseconds late and make the state invisible.
//
// This runs on its own timer rather than from scheduleAhead, because an armed
// take must still promote if the transport is stopped underneath it.
function promoteArmed() {
  const rec = pendingRecord;
  if (!rec || rec.channel.state !== "armed") return;
  if (ctx.currentTime < rec.startTime) return;
  rec.channel.state = "recording";
  render();
}

function startArmTimer() {
  if (armTimer) return;
  armTimer = setInterval(promoteArmed, LOOKAHEAD_MS);
}

// Beats left before an armed take punches in, for the button label. Counted in
// beats rather than bars because a bar is 2.4 s at 100 BPM: a per-bar number
// sits still long enough to look frozen. Free Mode has no beat grid, so the
// count is in whole loops there. Returns 0 when nothing is armed.
function armCountdown(ch) {
  const rec = pendingRecord;
  if (!rec || rec.channel !== ch || !ctx) return 0;
  const remaining = rec.startTime - ctx.currentTime;
  if (remaining <= 0) return 0;
  const unit = state.mode === "tempo" ? 60 / state.bpm : loopSamples() / ctx.sampleRate;
  if (!(unit > 0)) return 0;
  return Math.max(1, Math.ceil(remaining / unit));
}

function stopArmTimer() {
  if (armTimer) {
    clearInterval(armTimer);
    armTimer = null;
  }
}

// `offsetSamples` is a position in the buffer, in samples; `when` is a time on
// the context clock, in seconds. `start()` takes both in seconds, so the
// conversion happens here and nowhere else. Passing the sample count straight
// through made it larger than the buffer duration, which the API clamps to the
// end of the buffer: the source then started at its head at `when` instead of at
// the phase `when` represents, and a track entered mid-loop landed
// `(when - t0) mod L` late -- permanently, because a looping source is never
// re-scheduled.
function scheduleChannel(ch, when, offsetSamples) {
  if (!ch.buffer) return;
  // Retire the previous source so they do not accumulate.
  if (ch.source) {
    try { ch.source.stop(when); } catch (_) {}
  }
  const src = ctx.createBufferSource();
  src.buffer = ch.buffer;
  src.connect(ch.seqGain);
  // A source entered mid-loop plays the remainder of the buffer and then
  // loops from its head, so the track stays aligned with the transport.
  src.loop = true;
  src.start(when, (offsetSamples || 0) / ctx.sampleRate);
  // Drop the reference once the source ends, so a track that stopped on its
  // own is treated as pending again instead of holding a dead source.
  src.onended = () => {
    if (ch.source === src) ch.source = null;
  };
  ch.source = src;
  setSourcePhase(ch, when, offsetSamples || 0);
}

// Records where the source just started puts the track's first sample: the
// loop of the grid it falls on. Every entry goes through scheduleChannel, so
// the source's phase is always the one of the source that is running or
// queued, whatever way it was entered: on the track's own phase, at the start
// of a sequencer block, or part-way into one.
//
// This is the source's phase and not the track's. The track keeps the phase it
// was recorded with (ch.phase), and LOOP mode puts it back there.
function setSourcePhase(ch, when, offset) {
  if (ch.loops <= 1) {
    ch.sourcePhase = 0;
    return;
  }
  const len = ch.buffer.length;
  if (!(len > 0)) return;
  const elapsed = Math.round((when - state.t0) * ctx.sampleRate);
  const loops = Math.round((elapsed - offset) / (len / ch.loops));
  ch.sourcePhase = ((loops % ch.loops) + ch.loops) % ch.loops;
}

// ---------------------------------------------------------------------------
// Sequencer
// ---------------------------------------------------------------------------

// The step the transport is on at `when`, counted in whole loops from t0. Not
// wrapped: the caller wraps it for the pattern and compares it against
// state.seqSteps to find the end of a pattern that does not loop.
function seqStepAt(when) {
  if (!ctx) return 0;
  const L = loopSamples() / ctx.sampleRate;
  if (!(L > 0)) return 0;
  // A boundary is t0 + n * L, and floating point can leave (when - t0) / L a
  // hair below n. Flooring that reads the previous slot at the boundary, which
  // is a whole slot of the wrong gate. The epsilon is far below one sample and
  // far above the rounding error.
  return Math.floor((when - state.t0) / L + 1e-9);
}

// The slot a time falls in, 0..state.seqSteps-1. Clamped at zero so a time
// before t0 (a transport that has not started yet) reads as the first slot
// instead of wrapping to the last one.
function seqStepIndex(when) {
  return Math.max(0, seqStepAt(when)) % state.seqSteps;
}

// Where the blocks of a row start. A track of one loop fills one slot per
// click, as it always has. A track of `loops` loops fills `loops` slots at
// once, one block, and plays from its first sample on the slot the block
// starts on.
//
// The row stores which slots are covered and nothing more: that is all the
// gate asks on every boundary, and it is the shape a row has always had. The
// blocks are read back off it in one pass from the left. The leftmost covered
// slot that no block has reached yet must start one, because a block that
// started earlier would cover the slot before it, and that slot is empty. So
// the reading is unambiguous, and a row of one-loop blocks reads as one block
// per covered slot.
//
// A covered slot that no block can start on is skipped: a block that would run
// past the end of the row does not exist. Rows are rebuilt from their blocks
// whenever a row or the pattern gets shorter (setSeqSteps, applyProject), so
// this only meets such a slot in a row that was filled by hand.
function rowBlocks(row, loops) {
  const steps = row.steps;
  const out = [];
  let s = 0;
  while (s < steps.length) {
    if (!steps[s] || s + loops > steps.length) {
      s++;
      continue;
    }
    out.push(s);
    s += loops;
  }
  return out;
}

// The block of a row that covers slot `step`, or -1 when none does.
function coveringBlock(row, loops, step) {
  const blocks = rowBlocks(row, loops);
  for (let i = 0; i < blocks.length; i++) {
    if (step >= blocks[i] && step < blocks[i] + loops) return blocks[i];
  }
  return -1;
}

// The slots a list of block starts covers, in a row of `count` slots.
function rowCoverage(blocks, loops, count) {
  const steps = new Array(count).fill(false);
  for (const s of blocks) {
    for (let j = s; j < s + loops && j < count; j++) steps[j] = true;
  }
  return steps;
}

// Where in its buffer a track of several loops has to be at `when` for the
// sequencer to play what its row says. The slot the transport is on has to be
// covered by a block, and the track is as far into its buffer as that slot is
// into the block: a block plays the track from its first sample, whichever
// slot it starts on. Null when the track is silent at `when`.
function seqSourceOffset(ch, when) {
  const row = state.seqRows[ch.index];
  if (!row || !ch.buffer || !(loopSamples() > 0)) return null;
  const n = Math.max(0, seqStepAt(when));
  if (!state.seqLoop && n >= state.seqSteps) return null;
  const slot = n % state.seqSteps;
  const start = coveringBlock(row, ch.loops, slot);
  if (start < 0) return null;
  // The block starts `slot - start` slots further back, in this pass of the
  // pattern or an earlier one.
  const blockStart = state.t0 + (n - slot + start) * (loopSamples() / ctx.sampleRate);
  const len = ch.buffer.length;
  const offset = Math.round((when - blockStart) * ctx.sampleRate);
  return ((offset % len) + len) % len;
}

// Where a track of several loops has to be at `when` for what is playing to be
// right. Under the sequencer that is where its row has it (seqSourceOffset);
// in LOOP mode it is where the grid has it, on the track's own phase.
function wantedOffset(ch, when) {
  return state.playMode === "sequence" ? seqSourceOffset(ch, when) : loopOffset(ch, when);
}

// The position a track of several loops has to be at, when its source is not
// there. Null when the two agree, and under the sequencer when the track is
// silent at `where`: a source that is already in place must be left alone,
// because a looping source that is restarted for no reason only risks a seam
// where the audio is continuous.
//
// `where` is a time on the transport clock, and the source's position is read
// at that time, so the answer is right for a source that is running now and
// for one that is queued to start at `where`.
function sourceMismatch(ch, where) {
  if (ch.loops <= 1 || !ch.buffer) return null;
  const want = wantedOffset(ch, where);
  if (want === null) return null;
  const len = ch.buffer.length;
  const gap = Math.abs(sourceOffset(ch, where) - want) % len;
  if (Math.min(gap, len - gap) <= PHASE_TOLERANCE) return null;
  return want;
}

// Puts a track of several loops where it has to be at `when`, a loop boundary,
// by starting a new source there. Under the sequencer, where the scheduler
// calls it at every boundary, that is at its first sample where a block starts
// and part-way into the buffer where a block started earlier.
//
// The gate is shut on that boundary unless the slot before is covered too.
// When it is, the source is normally already in place: it was put there when
// that block started, and a source started `loops` slots back is at its first
// sample again. So a source is only replaced where it would otherwise be
// somewhere else, and that is only where it was silent, or after the row or
// the playback mode changed under it.
function seqRestartAt(ch, when) {
  const want = sourceMismatch(ch, when);
  if (want === null) return;
  scheduleChannel(ch, when, want);
}

// True when a channel should be heard at `when`.
//
// LOOP mode is the app's original behaviour: every track plays every loop, and
// the grid is inert. SEQUENCE mode is the arrangement: a track is heard only on
// the slots its row has filled, and a track with no row is silent.
//
// A stopped transport answers true. Nothing is playing, so the gate only has to
// be right once the transport starts, and startTransport re-applies it there.
// Reading a stale t0 instead would gate a track off before the first boundary.
function channelAudible(ch, when) {
  if (state.playMode === "loop") return true;
  if (state.transport !== "running") return true;
  const row = state.seqRows[ch.index];
  if (!row) return false;
  const n = seqStepAt(when);
  if (!state.seqLoop && n >= state.seqSteps) return false;
  return row.steps[seqStepIndex(when)];
}

// The sequencer gate for one channel, ramped at `when`. Same shape as
// rampChannelGain: hold the current value, then ramp, so a slot change is a
// 10 ms fade rather than a click.
function rampSeqGain(ch, when) {
  if (!ctx || !ch.seqGain) return;
  const now = ctx.currentTime;
  const at = Math.max(when, now);
  const g = ch.seqGain.gain;
  // Cancel from the boundary, not from now: an immediate ramp that
  // refreshSeqGates queued for the slot that is playing must survive.
  g.cancelScheduledValues(at);
  g.setValueAtTime(g.value, now);
  if (at > now) g.setValueAtTime(g.value, at);
  g.linearRampToValueAtTime(channelAudible(ch, at) ? 1 : 0, at + RAMP_SECONDS);
}

// Re-applies every gate at `when` (now by default). Called whenever the thing
// the gate depends on changes: the mode, a slot, a row, a committed take.
//
// The next boundary is re-scheduled in the same pass. A plain rampSeqGain call
// here would cancel the boundary ramp scheduleAhead had already queued, and
// nextBoundaryIndex has moved past it, so nothing would put it back: the gate
// would then hold the current slot's value for a whole extra slot.
function refreshSeqGates(when) {
  if (!ctx) return;
  const now = when === undefined ? ctx.currentTime : when;
  const next = nextBoundaryTime(now);
  const running = state.transport === "running";
  for (const ch of state.channels) {
    if (!ch.buffer) continue;
    const g = ch.seqGain.gain;
    const here = channelAudible(ch, now) ? 1 : 0;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);

    // A track of several loops can be sounding with its source somewhere in
    // the buffer other than where it belongs. Under the sequencer that happens
    // when the row changes under it (a slot is filled inside the block it
    // completes) or the mode changes; in LOOP mode, when the mode changes
    // back and the track has to return to where it was recorded. The source
    // is moved now. The move is a jump in the audio, so the gate dips to
    // silence around it and the jump is a short fade rather than a click.
    // There has to be room for the dip before the next boundary; without it
    // the move is made on that boundary instead, by the check below.
    const swapAt = now + RAMP_SECONDS / 2;
    const move = running && !(next > now && next < swapAt + RAMP_SECONDS)
      ? sourceMismatch(ch, swapAt)
      : null;
    if (move !== null) {
      g.linearRampToValueAtTime(0, swapAt);
      g.setValueAtTime(0, swapAt);
      g.linearRampToValueAtTime(here, swapAt + RAMP_SECONDS);
      scheduleChannel(ch, swapAt, move);
    } else {
      g.linearRampToValueAtTime(here, now + RAMP_SECONDS);
    }
    if (next > now) {
      const there = channelAudible(ch, next) ? 1 : 0;
      g.setValueAtTime(here, next);
      g.linearRampToValueAtTime(there, next + RAMP_SECONDS);
      if (running) seqRestartAt(ch, next);
    }
  }
}

// Adds or removes a track's row. The row is a view of the track, not a copy of
// its samples: an overdub is heard through the row without copying again, and
// clearing the track drops the row with it.
function toggleSeqRow(i) {
  const ch = state.channels[i];
  if (!ch || !ch.buffer) return;
  state.seqRows[i] = state.seqRows[i]
    ? null
    : { steps: new Array(state.seqSteps).fill(false) };
  refreshSeqGates();
  render();
}

// Changes the pattern length. Growing pads every row with empty slots; shrinking
// drops what no longer fits, permanently, which is the behaviour the control
// promises. For a track of several loops what fits is a block: one that would
// run past the new end is dropped whole, and the slots it covered are freed.
function setSeqSteps(n) {
  if (!SEQ_STEP_OPTIONS.includes(n) || n === state.seqSteps) return;
  state.seqSteps = n;
  for (let i = 0; i < state.seqRows.length; i++) {
    const row = state.seqRows[i];
    if (!row) continue;
    const loops = trackLoops(i);
    const kept = rowBlocks(row, loops).filter((s) => s + loops <= n);
    row.steps = rowCoverage(kept, loops, n);
  }
  // The gate of the slot that is playing may have moved, and a non-looping
  // pattern may now end sooner. Re-apply now; scheduleAhead picks up the rest.
  refreshSeqGates();
  render();
}

// How many loops the track at position `i` lasts. One for a track that holds
// no audio, and for a position that has no channel yet (a track added before
// the audio graph exists).
function trackLoops(i) {
  const ch = state.channels[i];
  return ch && ch.loops > 0 ? ch.loops : 1;
}

// Schedules one row's gate across a whole pattern. `steps` is the row's filled
// slots and `slotSeconds` is one full loop. The gate holds through runs of the
// same value and ramps only when the value changes, so a filled run is one
// continuous gain rather than a ramp at every boundary.
function scheduleSeqGate(param, steps, slotSeconds) {
  let prev = steps[0] ? 1 : 0;
  param.setValueAtTime(prev, 0);
  for (let s = 1; s < steps.length; s++) {
    const value = steps[s] ? 1 : 0;
    if (value === prev) continue;
    const at = s * slotSeconds;
    param.setValueAtTime(prev, at);
    param.linearRampToValueAtTime(value, at + RAMP_SECONDS);
    prev = value;
  }
}

// Fills or empties one slot. The gate for the slot that is playing right now
// changes with the click, so it is applied now: waiting a whole pattern to hear
// a cell you just filled reads as broken. A slot that is not playing yet is
// picked up by the boundary scheduler when its turn comes.
//
// For a track of several loops the unit is the block, not the slot: a click on
// an empty slot fills it and the `loops - 1` slots after it, and a click on
// any slot of a block empties the whole block. A block has to fit inside the
// row and cannot overlap another, so a click that would break either is
// refused and says why. Nothing is left half filled.
function toggleSeqStep(i, step) {
  const row = state.seqRows[i];
  if (!row || step < 0 || step >= state.seqSteps) return;
  const loops = trackLoops(i);

  if (row.steps[step]) {
    const start = coveringBlock(row, loops, step);
    const from = start < 0 ? step : start;
    for (let j = from; j < from + loops && j < row.steps.length; j++) row.steps[j] = false;
    refreshSeqGates();
    render();
    return;
  }

  if (loops > state.seqSteps) {
    showBanner(
      `Track ${i + 1} lasts ${loopsText(loops)}, which is longer than the ` +
        `${state.seqSteps}-slot pattern. Raise Slots to place it.`
    );
    return;
  }
  if (step + loops > state.seqSteps) {
    showBanner(
      `Track ${i + 1} lasts ${loopsText(loops)}, so it has to fit inside the row: ` +
        `start it on slot ${state.seqSteps - loops + 1} or earlier.`
    );
    return;
  }
  for (let j = step; j < step + loops; j++) {
    if (!row.steps[j]) continue;
    showBanner(`Slot ${j + 1} is already filled by track ${i + 1}. Remove that block first.`);
    return;
  }
  for (let j = step; j < step + loops; j++) row.steps[j] = true;

  refreshSeqGates();
  render();
}

// "1 loop" or "2 loops", for the messages that name a track's length.
function loopsText(loops) {
  return loops === 1 ? "1 loop" : `${loops} loops`;
}

// The playback mode. A take in progress owns the transport, so the switch waits
// for it: changing what the tracks are gated by under a live take would make
// the take's own monitoring disagree with what it records.
function setPlayMode(mode) {
  if (mode !== "loop" && mode !== "sequence") return;
  if (state.playMode === mode) return;
  if (takeInProgress()) {
    showBanner("Finish or cancel the take before switching playback mode.");
    return;
  }
  state.playMode = mode;
  refreshSeqGates();
  schedulePending();
  render();
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

async function beginRecord(ch) {
  const ok = await ensureMic();
  if (!ok) return;

  // The take lasts as many loops as the track's Length control says.
  const loops = trackLength(ch.index);

  // A loop already exists: punch in at the loop top, in both modes. The take is
  // armed now and capture opens at the next loop boundary, which is also loop
  // sample 0, so what the user hears while recording is what plays back.
  if (state.loopLength) {
    if (takeTooLong(loops)) return;
    // If the transport is stopped, t0 is stale and there is no boundary to wait
    // for: restart the loop from the top and record from there.
    if (state.transport !== "running") startTransport(ctx.currentTime + 0.05);
    armTake(ch, nextBoundaryTime(ctx.currentTime + 0.05), state.loopLength, loops);
  } else if (state.mode === "tempo") {
    if (takeTooLong(loops)) return;
    // First Tempo Lock take: count in, then start the transport on beat 5.
    const beat = 60 / state.bpm;
    const countInStart = ctx.currentTime + 0.1;
    playCountIn(countInStart, beat);
    const armAt = countInStart + 4 * beat;
    state.loopLength = loopSamples();
    startTransport(armAt);
    armTake(ch, armAt, state.loopLength, loops);
  } else {
    // First Free Mode take: free-running, length fixed at punch-out. Its length
    // is what defines the loop, so it is one loop whatever the Length control
    // says; the control only offers one loop until a loop exists.
    armCapture(ch, ctx.currentTime + 0.05, Infinity, 0);
    ch.state = "recording";
  }
  render();
}

// The length chosen for the next take on a track, in loops.
function trackLength(i) {
  const loops = state.lengths[i];
  return LOOP_OPTIONS.includes(loops) ? loops : 1;
}

// True when a take of `loops` loops fits the limit on a take. Eight loops of a
// long loop can run past it.
function lengthFits(loops) {
  if (!ctx) return true;
  const unit = state.loopLength || loopSamples();
  return loops * unit <= MAX_TAKE_SECONDS * ctx.sampleRate;
}

// Says why a take cannot start when its length would run past the limit.
// Returns true when it could not.
function takeTooLong(loops) {
  if (lengthFits(loops)) return false;
  showBanner(
    `A take of ${loopsText(loops)} would be longer than the ` +
      `${MAX_TAKE_SECONDS / 60}-minute limit. Choose a shorter length.`
  );
  return true;
}

// Chooses how many loops the next take on an empty track lasts. A track that
// holds audio keeps the length it was recorded at: changing a recorded track's
// length afterwards is not a feature, so the choice is refused there.
function setLength(i, loops) {
  if (!LOOP_OPTIONS.includes(loops)) return;
  const ch = state.channels[i];
  if (ch && (ch.buffer || ch.state !== "empty")) return;
  if (!lengthFits(loops)) return;
  state.lengths[i] = loops;
  render();
}

// Arms a take that runs from `startAt` for `loops` loops of `length` samples
// each, plus the seam tail that foldSeam folds back into the head of the
// track. The channel waits in ARMED until the boundary arrives; see
// promoteArmed.
function armTake(ch, startAt, length, loops) {
  const count = Number.isInteger(loops) && loops >= 1 ? loops : 1;
  const full = length * count;
  const raw = full + seamSamples(full);
  armCapture(ch, startAt, startAt + raw / ctx.sampleRate, raw);
  pendingRecord.loops = count;
  ch.state = "armed";
  startArmTimer();
}

function armCapture(ch, startTime, endTime, lengthSamples) {
  const take = lengthSamples || Math.ceil(ctx.sampleRate * MAX_TAKE_SECONDS);
  // The window is the take plus slack. Without the slack the last wanted sample
  // sits at the final element of the buffer, so the block that carries it is
  // also the block that fills the buffer and any rounding or late delivery cuts
  // the tail. The slack is never part of the take: finishCapture slices it off.
  const cap = take + CAPTURE_SLACK;
  // The mic stamps a sound `shift` after the render frame it belongs at: the
  // player hears the transport late by the output side and plays late by that
  // much, and the worklet stamps the result late by the input side again. So
  // the window opens `shift` *after* the boundary, and the audio of the
  // boundary lands at scratch index 0. Opening it `shift` before the boundary
  // instead puts the take `2 * shift` late and the correction does nothing.
  // The window keeps its length, so the loop length and the seam fold are
  // unaffected. `shift` is a measured round trip when one exists, and the sum of
  // the reported buffers otherwise; see captureShift.
  const shift = Math.round(captureShift() * ctx.sampleRate);
  pendingRecord = {
    channel: ch,
    // Resolved from the first captured block; see onCaptureFrame.
    startFrame: null,
    // Frame the capture window opens at. Blocks before it are discarded, so an
    // armed take begins exactly at the loop boundary.
    startFramePredicted: Math.round(startTime * ctx.sampleRate) + shift,
    // Samples the window opens after the boundary. The audio of the boundary is
    // stamped `shift` after it, so the two meet at scratch index 0.
    shift,
    // Render frame the take belongs at.
    boundaryFrame: Math.round(startTime * ctx.sampleRate),
    lastFrame: null,
    // Last scratch index the take wants. The write bound: samples past it are
    // the slack and are dropped.
    endFrame: endTime === Infinity ? Infinity : Math.round(endTime * ctx.sampleRate) + shift,
    // Frame the take finishes at. It is the end of the window, slack included,
    // so the block carrying the last wanted sample has been written before the
    // take closes. Finishing on endFrame instead cut the tail by however much of
    // that block lay past it.
    stopFrame: endTime === Infinity ? Infinity : Math.round(endTime * ctx.sampleRate) + shift + CAPTURE_SLACK,
    lengthSamples: lengthSamples || 0,
    // How many loops the take lasts. armTake sets it; the first Free Mode take
    // sets the loop's length and is one loop by definition.
    loops: 1,
    scratch: new Float32Array(cap),
    // True only for the first Free Mode take, which defines the loop length
    // instead of matching it.
    definesLoop: state.mode === "free" && !state.loopLength,
    overdub: false,
    // AudioContext time the capture window opens. An armed take waits for this
    // before it counts as recording.
    startTime,
    // When the arm began, so the waveform can show the wait as a progress bar.
    armedAt: ctx.currentTime,
  };
  liveEnv = new Float32Array(WAVE_BUCKETS);
}

function finishCapture() {
  const rec = pendingRecord;
  if (!rec) return;
  pendingRecord = null;
  liveEnv = null;
  stopArmTimer();

  const ch = rec.channel;
  const rate = ctx.sampleRate;

  // A rejected take leaves the channel empty and says why.
  const reject = (msg) => {
    ch.state = "empty";
    showBanner(msg);
    render();
  };

  let length;
  // How many samples of the window belong to the take. The window is the take
  // plus CAPTURE_SLACK, so this is the only number that says where the take
  // ends; the length, the Free Mode validation and the slice all use it instead
  // of each re-deriving it from the frames.
  let take;
  if (rec.definesLoop) {
    // The take ends where the user punched out, not where the buffer ends.
    // Both ends are in mic frames, so the latency cancels out of the length; it
    // only moves where the loop sits on the transport clock.
    const start = rec.startFrame === null ? Math.round(ctx.currentTime * rate) : rec.startFrame;
    const recorded = rec.endFrame === Infinity
      ? Math.round(ctx.currentTime * rate) - Math.round(captureShift() * rate) - start
      : rec.endFrame - start;
    take = Math.max(1, Math.min(recorded, rec.scratch.length));
    length = take;
    if (length / rate < MIN_LOOP_SECONDS) {
      return reject("Take too short. Record at least half a second.");
    }
    state.loopLength = length;
    // startFrame is a mic frame, so it is already the render time the take
    // belongs at: the latency correction is baked into the window, not applied
    // again here.
    state.t0 = start / rate;
  } else {
    // The take is as long as it was armed for: a whole number of loops.
    const loops = rec.loops > 0 ? rec.loops : 1;
    length = state.loopLength * loops;
    take = Math.min(rec.scratch.length, length + seamSamples(length));

    // A later Free Mode take must match the existing loop. The capture window is
    // already L + seam samples, so a take that ended early means the user
    // punched out before the loop finished. An armed take that never reached its
    // boundary has no startFrame at all.
    if (state.mode === "free" && rec.endFrame !== Infinity) {
      const got = rec.startFrame === null ? 0 : rec.endFrame - rec.startFrame;
      const want = length + seamSamples(length);
      if (Math.abs(got - want) > FREE_TOLERANCE * rate) {
        return reject("That take did not match the loop length. Try again.");
      }
    }
  }

  if (rec.overdub) {
    commitOverdub(ch, rec.scratch, take, overdubShift(ch, rec));
    ch.state = "playing";
    // The running source still plays the pre-overdub buffer; retire it so the
    // new one, with the added layer, is entered at the current loop position.
    if (ch.source) {
      try { ch.source.stop(); } catch (_) {}
      ch.source = null;
    }
    schedulePending();
    refreshSeqGates();
    render();
    return;
  }

  // In Tempo Lock the capture holds L + seam samples, so fold all of it back to
  // L. In Free Mode the take is exactly what was recorded, and the fold trims
  // its own tail.
  const folded = foldSeam(rec.scratch.subarray(0, take));
  const buf = ctx.createBuffer(1, folded.length, rate);
  buf.getChannelData(0).set(folded);

  // Report where the take landed, so a wrong shift is visible without exporting
  // a WAV and measuring it in an editor. Only for a take that started on a
  // boundary: the first Free Mode take starts wherever the user pressed record,
  // so its first transient says nothing about the latency.
  if (!rec.definesLoop) {
    const offset = takeOffset(rec);
    if (offset !== null) {
      console.info(
        "[loupeur] take offset: %s ms (%s samples) from the boundary",
        (offset / rate * 1000).toFixed(1),
        offset
      );
    }
  }

  // The first Free Mode take defines the loop from its folded length.
  if (rec.definesLoop) {
    state.loopLength = folded.length;
    startTransport(state.t0);
  }
  ch.buffer = buf;
  ch.layers = 1;
  // The buffer is whole loops end to end; see loopOffset for how it is played.
  ch.loops = rec.loops > 0 ? rec.loops : 1;
  ch.phase = takePhase(rec, ch.loops);
  state.lengths[ch.index] = ch.loops;
  ch.state = "playing";

  // Enter the take at the loop position the transport has reached, never at the
  // boundary it was recorded from. That boundary is always in the past by the
  // time the take commits: the window opens at `boundary + shift` and runs the
  // take, the seam and CAPTURE_SLACK, so `start(rec.startTime, 0)` clamps to
  // "now" and plays the buffer from its head at whatever phase the loop happens
  // to be at. The take then sits `shift + seam + CAPTURE_SLACK` late, and stays
  // there, because a looping source is never re-scheduled. Every track recorded
  // over an existing loop landed that far behind the one it was played against.
  //
  // schedulePending enters at `max(now, t0)` with the offset the transport has
  // reached, which is the same rule a stop/start and an overdub use.
  schedulePending();
  refreshSeqGates();
  render();
}

// Which loop of the grid a take began on: the phase of the track it becomes.
//
// A take starts on a loop boundary. A track of one loop begins again on every
// loop, so it makes no difference which one and the phase is zero. A track of
// several loops has to remember: its first loop was played on the loop the
// take began on, and plays there again every `loops` loops.
function takePhase(rec, loops) {
  const unit = loopSamples();
  if (loops <= 1 || !(unit > 0)) return 0;
  const n = Math.round((rec.startTime - state.t0) * ctx.sampleRate / unit);
  return ((n % loops) + loops) % loops;
}

// True while a channel is capturing a take that must run its full length, so
// there is nothing to punch out of. A later Free Mode track is fixed by the
// first take's length; an overdub always runs through the whole track.
function isLockedTake(ch) {
  if (!pendingRecord || pendingRecord.channel !== ch) return false;
  if (ch.state === "overdubbing") return true;
  return ch.state === "recording" && !pendingRecord.definesLoop;
}

function punchOut(ch) {
  if (ch.state === "armed") {
    // Nothing has been captured yet: cancel the take and return to EMPTY.
    if (pendingRecord && pendingRecord.channel === ch) {
      pendingRecord = null;
      liveEnv = null;
      stopArmTimer();
    }
    // A first Tempo Lock take is armed through its count-in, so cancelling it
    // must also silence the clicks still queued and stop the transport that was
    // started for it. A later take is armed against a loop that is already
    // running: the master track keeps playing and only the take is dropped.
    if (state.mode === "tempo") {
      stopCountIn();
      if (!state.channels.some((c) => c.buffer)) {
        state.loopLength = 0;
        stopTransport();
      }
    }
    ch.state = "empty";
    render();
    return;
  }
  if (ch.state === "recording") {
    if (state.mode === "tempo") {
      // Auto-stop is handled by the capture window; nothing to do.
      return;
    }
    if (!pendingRecord) return;
    if (pendingRecord.definesLoop) {
      // First take: the length is whatever was captured up to now. The worklet
      // delivers blocks asynchronously, so the take ends at the last frame we
      // actually received, not at the wall clock. That frame is a mic frame, so
      // it is already latency-corrected like the start.
      const rec = pendingRecord;
      if (rec.startFrame === null) {
        finishCapture();
        return;
      }
      rec.endFrame = rec.lastFrame === null ? rec.startFrame : rec.lastFrame + 1;
      finishCapture();
    } else {
      showBanner(`This track records for ${loopsText(pendingRecord.loops || 1)}. It stops on its own.`);
    }
  } else if (ch.state === "overdubbing") {
    showBanner(`The overdub runs through ${loopsText(ch.loops)}. It stops on its own.`);
  }
}

// Crossfades the last n samples of the take into its first n samples and
// returns a buffer shortened by n. The loop point then lands where the tail
// hands over to the head, so the seam is continuous in value.
//
// The weights are linear, not equal-power: both halves are the same signal, so
// they must sum to 1. Equal-power weights sum to 1.41 at the midpoint, which
// puts a 20% amplitude bump on every sustained note at the loop point.
function foldSeam(data) {
  const n = seamSamples(data.length);
  if (n < 2) return data;

  const out = data.slice(0, data.length - n);
  for (let i = 0; i < n; i++) {
    const t = i / n;
    out[i] = data[i] * t + data[data.length - n + i] * (1 - t);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Overdub
// ---------------------------------------------------------------------------

function beginOverdub(ch) {
  if (!ch.buffer) return;
  const L = ch.buffer.length;
  const startAt = nextBoundaryTime(ctx.currentTime + 0.05);
  armCapture(ch, startAt, startAt + L / ctx.sampleRate, L);
  pendingRecord.overdub = true;
  pendingRecord.loops = ch.loops;
  ch.state = "overdubbing";
  render();
}

// Where in the track's buffer the overdub's first sample belongs, in samples.
//
// The layer's index 0 is the audio of the loop boundary the overdub started
// on. A track of one loop is at its first sample on every boundary, so that is
// index 0. A track of several loops can be part-way through its buffer on that
// boundary, and the layer has to land where the track was: it was played over
// what was sounding at the time. The shift is the track's position on that
// boundary, which its phase gives.
function overdubShift(ch, rec) {
  const len = ch.buffer.length;
  const L = loopSamples();
  if (ch.loops <= 1 || !(len > 0) || !(L > 0)) return 0;
  const n = Math.round((rec.startTime - state.t0) * ctx.sampleRate / L);
  const loops = (((n - ch.phase) % ch.loops) + ch.loops) % ch.loops;
  return loops * (len / ch.loops);
}

// `layerStart` is where in the buffer the layer's first sample belongs; see
// overdubShift. Zero for a track of one loop.
function commitOverdub(ch, scratch, take, layerStart = 0) {
  const old = ch.buffer;
  // Keep the imported track's channel count: a stereo file stays stereo, and
  // the mono overdub is summed into every channel. Collapsing to mono here
  // silently dropped the right channel of an imported mix on its first overdub.
  const buf = ctx.createBuffer(old.numberOfChannels, old.length, old.sampleRate);
  // The take starts at scratch index 0, which is the audio of the loop
  // boundary: the capture window was opened a latency shift after it and the
  // anchor is the prediction, so the layer lines up with what was sounding.
  // `take` is the length of the track, not the whole window, so the slack is
  // not added.
  const add = scratch.subarray(0, Math.min(take, old.length));
  for (let c = 0; c < old.numberOfChannels; c++) {
    const data = buf.getChannelData(c);
    data.set(old.getChannelData(c));
    for (let i = 0; i < add.length; i++) data[(i + layerStart) % old.length] += add[i];
  }
  ch.buffer = buf;
  ch.layers++;
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

// True once there is material in the app: any track buffer or a take that has
// not committed yet. An import is only allowed before that point.
function importBlocked() {
  return (
    state.transport === "running" ||
    Boolean(pendingRecord) ||
    state.channels.some((ch) => ch.buffer)
  );
}

// The button state. `importing` covers the decode/prompt window, where no
// buffer exists yet but a second picker would race the first.
function canImport() {
  return !importing && !loadingProject && !importBlocked();
}

function isWavFilename(name) {
  return /\.wav$/i.test(name || "");
}

// decodeAudioData is promise-based in current browsers and callback-based in
// older ones. Settle on whichever fires first.
function decodeWav(data) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (buffer) => {
      if (settled) return;
      settled = true;
      resolve(buffer);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    try {
      const result = ctx.decodeAudioData(data, done, fail);
      if (result && typeof result.then === "function") result.then(done, fail);
    } catch (err) {
      fail(err);
    }
  });
}

// BPM is metadata for the click and for later takes: the loop itself is always
// the file's exact length. Returns null when the user cancels, and NaN for an
// answer outside the app's range so the caller can prompt again.
function askImportBpm(name) {
  let raw;
  try {
    raw = window.prompt(`BPM of "${name}" (60–180):`, String(state.bpm));
  } catch (_) {
    return null;
  }
  if (typeof raw !== "string") return null;
  const bpm = Math.round(Number(raw));
  if (!Number.isFinite(bpm) || bpm < 60 || bpm > 180) return NaN;
  return bpm;
}

// Copies the decoded file at the audio context's rate. Mono stays mono and
// stereo stays stereo; extra channels are ignored. The exact sample count
// becomes the loop length, so the file is never trimmed or padded.
function importDecodedBuffer(decoded, bpm, index = state.selected) {
  if (!ctx || !decoded) return false;
  if (importBlocked()) return false;
  const safeBpm = Math.round(Number(bpm));
  if (!Number.isFinite(safeBpm) || safeBpm < 60 || safeBpm > 180) return false;
  const seconds = decoded.length / ctx.sampleRate;
  if (seconds < MIN_LOOP_SECONDS || seconds > MAX_TAKE_SECONDS) return false;

  const ch = state.channels[index];
  if (!ch) return false;

  const channels = Math.min(2, decoded.numberOfChannels);
  const buf = ctx.createBuffer(channels, decoded.length, ctx.sampleRate);
  for (let c = 0; c < channels; c++) {
    buf.getChannelData(c).set(decoded.getChannelData(c));
  }

  if (ch.source) {
    try { ch.source.stop(); } catch (_) {}
    ch.source = null;
  }

  state.bpm = safeBpm;
  if (el.bpm) el.bpm.value = String(safeBpm);
  if (el.bpmOut) el.bpmOut.textContent = String(safeBpm);

  // Tempo Lock derives the loop from BPM and bars, which would disagree with
  // the file unless it happens to be a whole number of bars. Free Mode owns the
  // length instead, so the imported file plays at exactly its own duration.
  state.mode = "free";
  for (const b of el.mode.children) b.classList.toggle("on", b.dataset.mode === "free");

  state.loopLength = buf.length;
  // An imported file is one loop, whatever its length: it is the loop.
  ch.loops = 1;
  ch.phase = 0;
  state.lengths[index] = 1;
  // An imported file has no grid to wait for: the first Space should start it
  // now, not at the next multiple of its length measured from a stale t0.
  state.freshLoop = true;
  state.selected = index;
  ch.buffer = buf;
  ch.layers = 1;
  ch.state = "playing";
  ch.muted = false;
  ch.muteAt = 0;
  ch.envBuffer = null;
  ch.env = null;

  // Respect a level set before the graph existed, and clear any gate left from
  // an earlier loop on this tile.
  const now = ctx.currentTime;
  ch.gain.gain.cancelScheduledValues(now);
  ch.gain.gain.setValueAtTime(channelTarget(ch), now);
  ch.seqGain.gain.cancelScheduledValues(now);
  ch.seqGain.gain.setValueAtTime(1, now);

  // With no material there are no sequencer rows, so LOOP makes the import
  // audible immediately instead of leaving it gated off.
  state.playMode = "loop";

  render();
  return true;
}

async function importWav(file) {
  if (!file) return;
  if (!isWavFilename(file.name)) {
    showBanner("Only .wav files can be imported.");
    return;
  }
  if (!canImport()) {
    showBanner("Import is only available before any track holds audio.");
    return;
  }

  importing = true;
  render();
  try {
    await initAudio();
    const data = await file.arrayBuffer();
    const decoded = await decodeWav(data);
    const seconds = decoded.length / ctx.sampleRate;
    if (seconds < MIN_LOOP_SECONDS) {
      showBanner("That WAV is too short. Import at least half a second.");
      return;
    }
    if (seconds > MAX_TAKE_SECONDS) {
      showBanner("That WAV is too long. Import at most 8 minutes.");
      return;
    }

    let bpm = askImportBpm(file.name);
    while (Number.isNaN(bpm)) bpm = askImportBpm(file.name);
    if (bpm === null) return;

    if (!importDecodedBuffer(decoded, bpm)) {
      showBanner("Could not import that WAV.");
      return;
    }
    showBanner(
      `Imported ${file.name} — ${seconds.toFixed(2)} s at ${state.bpm} BPM. Press Space to play.`
    );
  } catch (err) {
    console.warn("[loupeur] import failed:", err);
    showBanner("Could not read that WAV. Choose an uncompressed .wav file.");
  } finally {
    importing = false;
    // The hidden file input keeps focus after the picker closes, and the
    // keyboard shortcuts ignore input elements. Return focus to the page.
    if (el.importFile) el.importFile.blur();
    render();
  }
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

// A project file is one binary container:
//
//   0..7    "LOUPEURP"
//   8..11   uint32 LE format version
//   12..15  uint32 LE manifest length
//   16..    UTF-8 JSON manifest
//   ..      concatenated 16-bit WAV files
//
// Audio offsets in the manifest are relative to the first WAV. The container is
// deliberately dependency-free: the WAVs go through the same encodeWavBytes()
// and decodeAudioData() the rest of the app already uses.
function projectBusy() {
  return (
    savingProject ||
    loadingProject ||
    Boolean(pendingRecord) ||
    Boolean(calibration) ||
    importing ||
    exportingStems
  );
}

function isProjectFilename(name) {
  return /\.loupeur$/i.test(name || "");
}

function projectFileName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `loupeur-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.loupeur`;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Gathers the persistent GUI state and one WAV payload per non-empty track.
// The buffers are raw track material: no volume, mute, reverb or master, which
// all live in the manifest and are applied again on load.
function projectManifest() {
  const tracks = [];
  const payload = [];
  let offset = 0;

  for (let i = 0; i < state.trackCount; i++) {
    const ch = state.channels[i];
    const buffer = ch && ch.buffer;
    let audio = null;
    if (buffer) {
      const bytes = encodeWavBytes(buffer, buffer.length);
      audio = {
        offset,
        length: bytes.byteLength,
        encoding: "wav-pcm16",
        channels: buffer.numberOfChannels,
        frames: buffer.length,
        sampleRate: buffer.sampleRate,
      };
      offset += bytes.byteLength;
      payload.push(bytes);
    }
    tracks.push({
      volume: Number.isFinite(state.volumes[i]) ? state.volumes[i] : 1,
      muted: Boolean(ch && ch.muted),
      layers: buffer ? Math.max(1, Number(ch.layers) || 1) : 0,
      // How many loops the track lasts. For a track with audio it is the
      // length it was recorded at; for an empty one, the length chosen for its
      // next take, so the choice survives a save.
      loops: buffer ? Math.max(1, Number(ch.loops) || 1) : trackLength(i),
      audio,
    });
  }

  return {
    manifest: {
      format: PROJECT_FORMAT,
      version: PROJECT_VERSION,
      savedAt: new Date().toISOString(),
      gui: {
        bpm: state.bpm,
        bars: state.bars,
        mode: state.mode,
        clickOn: state.clickOn,
        clickWhileRecording: state.clickWhileRecording,
        reverbOn: state.reverbOn,
        master: state.master,
        playMode: state.playMode,
        seqLoop: state.seqLoop,
        seqSteps: state.seqSteps,
        selectedTrack: state.selected,
      },
      loop: {
        frames: state.loopLength,
        sampleRate: ctx ? ctx.sampleRate : 0,
      },
      tracks,
      sequencer: {
        rows: Array.from({ length: state.trackCount }, (_, i) => {
          const row = state.seqRows[i];
          return row ? { steps: row.steps.slice(0, state.seqSteps) } : null;
        }),
      },
    },
    payload,
  };
}

function encodeProjectBytes() {
  const { manifest, payload } = projectManifest();
  const json = new TextEncoder().encode(JSON.stringify(manifest));
  const total = 16 + json.byteLength + payload.reduce((n, part) => n + part.byteLength, 0);
  const out = new ArrayBuffer(total);
  const view = new DataView(out);
  for (let i = 0; i < PROJECT_MAGIC.length; i++) {
    view.setUint8(i, PROJECT_MAGIC.charCodeAt(i));
  }
  view.setUint32(8, PROJECT_VERSION, true);
  view.setUint32(12, json.byteLength, true);

  const bytes = new Uint8Array(out);
  bytes.set(json, 16);
  let offset = 16 + json.byteLength;
  for (const part of payload) {
    bytes.set(new Uint8Array(part), offset);
    offset += part.byteLength;
  }
  return out;
}

function encodeProject() {
  return new Blob([encodeProjectBytes()], { type: PROJECT_MIME });
}

// Rejects critical corruption and clamps the harmless ranges. This runs before
// any audio is decoded or any current state is touched.
function normalizeProjectManifest(m, payloadLength) {
  if (!isPlainObject(m)) throw new Error("This project has no manifest.");
  if (m.format !== PROJECT_FORMAT) throw new Error("This is not a Loupeur project.");
  // Both the current format and the one before it open; they differ only in
  // whether a track may say how many loops it lasts.
  if (m.version !== PROJECT_VERSION && m.version !== PROJECT_VERSION_1) {
    throw new Error("This project version is not supported.");
  }

  const gui = m.gui;
  if (!isPlainObject(gui)) throw new Error("This project has no GUI state.");
  const bpm = Number(gui.bpm);
  if (!Number.isFinite(bpm) || bpm < 60 || bpm > 180) throw new Error("This project has an invalid BPM.");
  const bars = Number(gui.bars);
  if (bars !== 1 && bars !== 2 && bars !== 4 && bars !== 8) {
    throw new Error("This project has an invalid bar count.");
  }
  const mode = gui.mode === "tempo" || gui.mode === "free" ? gui.mode : null;
  if (!mode) throw new Error("This project has an invalid recording mode.");
  const master = Number(gui.master);
  if (!Number.isFinite(master) || master < 0 || master > 1) {
    throw new Error("This project has an invalid master level.");
  }
  const playMode = gui.playMode === "loop" || gui.playMode === "sequence" ? gui.playMode : null;
  if (!playMode) throw new Error("This project has an invalid playback mode.");
  const seqSteps = Number(gui.seqSteps);
  if (!SEQ_STEP_OPTIONS.includes(seqSteps)) {
    throw new Error("This project has an invalid sequencer length.");
  }
  const selectedTrack = Number(gui.selectedTrack);
  if (!Number.isFinite(selectedTrack)) throw new Error("This project has an invalid selected track.");

  // No upper bound: the track count is not capped, so a file may hold as many
  // tracks as it carries WAVs for.
  if (!Array.isArray(m.tracks) || m.tracks.length < 1) {
    throw new Error("This project has an invalid track count.");
  }

  const tracks = m.tracks.map((t) => {
    if (!isPlainObject(t)) throw new Error("This project has an invalid track.");
    const volume = Number(t.volume);
    if (!Number.isFinite(volume)) throw new Error("This project has an invalid track level.");
    const layers = Number(t.layers);
    if (!Number.isFinite(layers) || layers < 0) {
      throw new Error("This project has an invalid layer count.");
    }
    // Absent in a version 1 file, where every track is one loop.
    const loops = t.loops === undefined || t.loops === null ? 1 : Number(t.loops);
    if (!LOOP_OPTIONS.includes(loops)) {
      throw new Error("This project has an invalid track length.");
    }

    let audio = null;
    if (t.audio !== null && t.audio !== undefined) {
      if (!isPlainObject(t.audio)) throw new Error("This project has an invalid audio reference.");
      const a = t.audio;
      if (a.encoding !== "wav-pcm16") {
        throw new Error("This project uses an unsupported audio encoding.");
      }
      const offset = Number(a.offset);
      const length = Number(a.length);
      const channels = Number(a.channels);
      const frames = Number(a.frames);
      const sampleRate = Number(a.sampleRate);
      if (!Number.isInteger(offset) || offset < 0) {
        throw new Error("This project has an invalid audio offset.");
      }
      if (!Number.isInteger(length) || length < 44) {
        throw new Error("This project has an invalid audio length.");
      }
      if (offset + length > payloadLength) throw new Error("This project's audio is truncated.");
      if (!Number.isInteger(channels) || channels < 1 || channels > 2) {
        throw new Error("This project has an invalid channel count.");
      }
      if (!Number.isInteger(frames) || frames < 1) {
        throw new Error("This project has an invalid frame count.");
      }
      if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
        throw new Error("This project has an invalid sample rate.");
      }
      audio = { offset, length, encoding: a.encoding, channels, frames, sampleRate };
    }

    return {
      volume: Math.max(0, Math.min(1, volume)),
      muted: Boolean(t.muted),
      layers: Math.max(0, Math.floor(layers)),
      loops,
      audio,
    };
  });

  const loop = m.loop;
  if (!isPlainObject(loop)) throw new Error("This project has no loop information.");
  const loopFrames = Number(loop.frames);
  const loopSampleRate = Number(loop.sampleRate);
  if (!Number.isInteger(loopFrames) || loopFrames < 0) {
    throw new Error("This project has an invalid loop length.");
  }
  if (!Number.isFinite(loopSampleRate) || loopSampleRate < 0) {
    throw new Error("This project has an invalid loop sample rate.");
  }
  if (tracks.some((t) => t.audio) && loopSampleRate <= 0) {
    throw new Error("This project has audio but no sample rate.");
  }

  const rows = new Array(tracks.length).fill(null);
  if (m.sequencer !== undefined) {
    if (!isPlainObject(m.sequencer) || !Array.isArray(m.sequencer.rows)) {
      throw new Error("This project has an invalid sequencer.");
    }
    for (let i = 0; i < tracks.length; i++) {
      const row = m.sequencer.rows[i];
      if (!row) continue;
      if (!tracks[i].audio) continue;
      if (!isPlainObject(row) || !Array.isArray(row.steps)) {
        throw new Error("This project has an invalid sequencer row.");
      }
      const filled = new Array(seqSteps).fill(false);
      for (let s = 0; s < seqSteps; s++) filled[s] = Boolean(row.steps[s]);
      // The row is read as blocks of the track's length, and only whole blocks
      // are kept. A row that does not divide into them, which the app never
      // writes, loads without the slots no block can cover.
      const loops = tracks[i].loops;
      rows[i] = { steps: rowCoverage(rowBlocks({ steps: filled }, loops), loops, seqSteps) };
    }
  }

  return {
    format: PROJECT_FORMAT,
    version: PROJECT_VERSION,
    savedAt: typeof m.savedAt === "string" ? m.savedAt : "",
    gui: {
      bpm,
      bars,
      mode,
      clickOn: Boolean(gui.clickOn),
      clickWhileRecording: Boolean(gui.clickWhileRecording),
      reverbOn: Boolean(gui.reverbOn),
      master,
      playMode,
      seqLoop: Boolean(gui.seqLoop),
      seqSteps,
      selectedTrack: Math.max(0, Math.min(tracks.length - 1, Math.floor(selectedTrack))),
    },
    loop: { frames: loopFrames, sampleRate: loopSampleRate },
    tracks,
    sequencer: { rows },
  };
}

function readProject(data) {
  // Object.prototype.toString rather than instanceof: an ArrayBuffer handed in
  // from another realm (a test harness, an iframe) is still a valid buffer.
  if (Object.prototype.toString.call(data) !== "[object ArrayBuffer]" || data.byteLength < 16) {
    throw new Error("This is not a Loupeur project.");
  }
  const view = new DataView(data);
  let magic = "";
  for (let i = 0; i < PROJECT_MAGIC.length; i++) {
    magic += String.fromCharCode(view.getUint8(i));
  }
  if (magic !== PROJECT_MAGIC) throw new Error("This is not a Loupeur project.");

  const version = view.getUint32(8, true);
  if (version > PROJECT_VERSION) {
    throw new Error("This project was saved by a newer version of Loupeur.");
  }
  if (version !== PROJECT_VERSION && version !== PROJECT_VERSION_1) {
    throw new Error("This project version is not supported.");
  }

  const manifestLength = view.getUint32(12, true);
  if (manifestLength < 2 || 16 + manifestLength > data.byteLength) {
    throw new Error("This project is truncated.");
  }

  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 16, manifestLength)));
  } catch (_) {
    throw new Error("This project's manifest is not valid JSON.");
  }

  const payloadStart = 16 + manifestLength;
  const payloadLength = data.byteLength - payloadStart;
  return {
    manifest: normalizeProjectManifest(parsed, payloadLength),
    payloadStart,
    payloadLength,
    data,
  };
}

// Decodes each WAV at the current AudioContext rate. decodeAudioData resamples,
// so a project saved at 48 kHz still opens at 44.1 kHz with the same duration.
//
// Each track is checked on its own: it has to be as long as the number of
// loops it says it lasts. Tracks may have different lengths, so the loop is
// not read off the tracks; it is the manifest's, and it is what every track's
// length is a multiple of.
async function decodeProjectTracks(project) {
  const tracks = project.manifest.tracks;
  const decoded = new Array(tracks.length).fill(null);
  const lf = project.manifest.loop.frames;
  const lr = project.manifest.loop.sampleRate;
  const hasLoop = lf > 0 && lr > 0;
  // The loop at this context's rate.
  const loopLength = hasLoop ? Math.round(lf * ctx.sampleRate / lr) : 0;

  for (let i = 0; i < tracks.length; i++) {
    const entry = tracks[i].audio;
    if (!entry) continue;
    const start = project.payloadStart + entry.offset;
    const bytes = project.data.slice(start, start + entry.length);
    const buffer = await decodeWav(bytes);
    if (buffer.numberOfChannels !== entry.channels) {
      throw new Error(`Track ${i + 1} has the wrong channel count.`);
    }
    const expected = entry.frames * ctx.sampleRate / entry.sampleRate;
    if (Math.abs(buffer.length - expected) > 2) {
      throw new Error(`Track ${i + 1} does not match its saved duration.`);
    }
    if (hasLoop) {
      const loops = tracks[i].loops;
      if (Math.abs(buffer.length - loops * loopLength) > loops * 2) {
        throw new Error(`Track ${i + 1} is not the ${loops === 1 ? "loop" : loops + " loops"} it was saved as.`);
      }
    }
    decoded[i] = buffer;
  }

  return { decoded, loopLength };
}

function syncProjectControls() {
  el.bpm.value = String(state.bpm);
  el.bpmOut.textContent = String(state.bpm);
  el.bars.value = String(state.bars);
  el.click.checked = state.clickOn;
  el.clickRec.checked = state.clickWhileRecording;
  el.reverb.checked = state.reverbOn;
  const master = Math.round(state.master * 100);
  el.master.value = String(master);
  el.masterOut.textContent = String(master);
  el.seqLoop.checked = state.seqLoop;
  el.seqLength.value = String(state.seqSteps);
  el.stems.checked = false;
  for (const b of el.mode.children) b.classList.toggle("on", b.dataset.mode === state.mode);
}

// Replaces the current session with a validated project. Channels are built
// before the old ones are retired, so a failure while building leaves the
// current session intact.
function applyProject(manifest, decoded) {
  if (!ctx) throw new Error("Audio is not ready.");
  if (!Array.isArray(decoded) || decoded.length !== manifest.tracks.length) {
    throw new Error("This project has an invalid track list.");
  }

  let loopLength = 0;
  const trackLoopsSaved = manifest.tracks.map((t) => (Number(t.loops) >= 1 ? Number(t.loops) : 1));
  for (let i = 0; i < decoded.length; i++) {
    const buffer = decoded[i];
    if (!buffer) continue;
    // The loop is the length of a track divided by the number of loops it
    // lasts. The first track with audio sets it; every other one was checked
    // against it before anything was applied (decodeProjectTracks).
    if (!loopLength) loopLength = Math.round(buffer.length / trackLoopsSaved[i]);
  }

  const nextChannels = [];
  for (let i = 0; i < manifest.tracks.length; i++) createChannel(i, nextChannels);

  stopTransport();
  stopArmTimer();
  stopCountIn();
  pendingRecord = null;
  liveEnv = null;

  for (const ch of state.channels) {
    if (ch.source) {
      try { ch.source.stop(); } catch (_) {}
      ch.source = null;
    }
    if (ch.gain) ch.gain.disconnect();
    if (ch.seqGain) ch.seqGain.disconnect();
  }
  state.channels = nextChannels;

  state.trackCount = manifest.tracks.length;
  state.volumes = manifest.tracks.map((t) => t.volume);
  state.lengths = trackLoopsSaved.slice();
  state.seqRows = manifest.sequencer.rows.map((row, i) => {
    if (!row) return null;
    // Only whole blocks of the track's length are kept; see rowBlocks.
    const loops = trackLoopsSaved[i];
    return { steps: rowCoverage(rowBlocks(row, loops), loops, state.seqSteps) };
  });
  state.bpm = manifest.gui.bpm;
  state.bars = manifest.gui.bars;
  state.mode = manifest.gui.mode;
  state.clickOn = manifest.gui.clickOn;
  state.clickWhileRecording = manifest.gui.clickWhileRecording;
  state.reverbOn = manifest.gui.reverbOn;
  state.master = manifest.gui.master;
  state.playMode = manifest.gui.playMode;
  state.seqLoop = manifest.gui.seqLoop;
  state.seqSteps = manifest.gui.seqSteps;
  state.selected = Math.max(0, Math.min(state.trackCount - 1, manifest.gui.selectedTrack));
  state.loopLength = loopLength;
  state.t0 = 0;
  nextBoundaryIndex = 0;
  nextBeatIndex = 0;
  state.freshLoop = Boolean(loopLength);

  const now = ctx.currentTime;
  for (let i = 0; i < state.trackCount; i++) {
    const ch = state.channels[i];
    const track = manifest.tracks[i];
    const buffer = decoded[i] || null;
    ch.buffer = buffer;
    ch.state = buffer ? "playing" : "empty";
    ch.layers = buffer ? Math.max(1, track.layers) : 0;
    // A loaded project starts from the top: every track plays from its first
    // sample, so no phase is saved and none is set.
    ch.loops = buffer ? trackLoopsSaved[i] : 1;
    ch.phase = 0;
    ch.muted = Boolean(track.muted) && Boolean(buffer);
    ch.muteAt = 0;
    ch.envBuffer = null;
    ch.env = null;
    ch.gain.gain.cancelScheduledValues(now);
    ch.gain.gain.setValueAtTime(channelTarget(ch), now);
    ch.seqGain.gain.cancelScheduledValues(now);
    ch.seqGain.gain.setValueAtTime(1, now);
  }

  // Tempo Lock is only valid while its grid and the audio agree. A project
  // saved at another sample rate, or one whose BPM was changed after recording,
  // must not be allowed to redefine the loop under the audio.
  let modeAdjusted = false;
  if (state.mode === "tempo" && loopLength) {
    const grid = Math.round(state.bars * 4 * (60 / state.bpm) * ctx.sampleRate);
    if (Math.abs(grid - loopLength) > 2) {
      state.mode = "free";
      modeAdjusted = true;
    }
  }

  masterGain.gain.cancelScheduledValues(now);
  masterGain.gain.setValueAtTime(state.master, now);
  wetGain.gain.cancelScheduledValues(now);
  wetGain.gain.setValueAtTime(state.reverbOn ? 0.35 : 0, now);

  rebuildTracks();
  syncProjectControls();
  seqSignature = "";
  seqPlayhead = -1;
  render();

  return { modeAdjusted };
}

function saveProjectFile() {
  if (savingProject || loadingProject) return;
  if (pendingRecord || calibration || importing || exportingStems) {
    showBanner("Wait for the current take or operation to finish before saving a project.");
    return;
  }

  savingProject = true;
  render();
  try {
    const name = projectFileName();
    download(encodeProject(), name);
    showBanner(`Saved ${name}.`);
  } catch (err) {
    console.warn("[loupeur] project save failed:", err);
    showBanner("Could not save project: " + err.message);
  } finally {
    savingProject = false;
    render();
  }
}

async function loadProjectFile(file) {
  if (!file || loadingProject) return;
  if (!isProjectFilename(file.name)) {
    showBanner("Choose a .loupeur project file.");
    return;
  }
  if (savingProject || pendingRecord || calibration || importing || exportingStems) {
    showBanner("Wait for the current take or operation to finish before loading a project.");
    return;
  }
  if (state.channels.some((ch) => ch.buffer) &&
      !window.confirm("Load this project and replace the current session?")) {
    return;
  }

  loadingProject = true;
  render();
  try {
    const data = await file.arrayBuffer();
    const project = readProject(data);
    await initAudio();
    const { decoded, loopLength } = await decodeProjectTracks(project);
    const { modeAdjusted } = applyProject(project.manifest, decoded);
    const tracks = decoded.filter(Boolean).length;
    const seconds = loopLength ? (loopLength / ctx.sampleRate).toFixed(2) : "0.00";
    showBanner(
      `Loaded ${file.name} — ${tracks} track${tracks === 1 ? "" : "s"}, ${seconds} s.` +
      (modeAdjusted ? " The saved grid did not match the audio; loaded in Free mode." : "")
    );
  } catch (err) {
    console.warn("[loupeur] project load failed:", err);
    showBanner("Could not load project: " + err.message);
  } finally {
    loadingProject = false;
    if (el.projectFile) el.projectFile.blur();
    render();
  }
}

// ---------------------------------------------------------------------------
// Level / mute / clear
// ---------------------------------------------------------------------------

// The channel gain is the product of the two things the user controls: the mute
// latch and the volume slider. Both write it through rampChannelGain, so the
// two cannot disagree about what the gain should be.
function channelTarget(ch) {
  return ch.muted ? 0 : state.volumes[ch.index];
}

// `when` is the time the new level lands. A mute waits for the loop boundary so
// the track drops in and out on the beat; the volume slider lands immediately,
// because it is a mix move and a slider that waits a whole loop reads as broken.
function rampChannelGain(ch, when) {
  const now = ctx.currentTime;
  const at = Math.max(when, now);
  const g = ch.gain.gain;
  // Hold the current value until `at`, then ramp. Reading .value here is
  // correct because nothing else is scheduled on this param.
  g.cancelScheduledValues(now);
  g.setValueAtTime(g.value, now);
  if (at > now) g.setValueAtTime(g.value, at);
  g.linearRampToValueAtTime(channelTarget(ch), at + RAMP_SECONDS);
}

function toggleMute(ch) {
  ch.muted = !ch.muted;
  const now = ctx.currentTime;
  ch.muteAt = state.transport === "running" ? nextBoundaryTime(now) : now;
  rampChannelGain(ch, ch.muteAt);
  render();
}

// A mute that is still waiting for its boundary must not be cancelled by a
// volume move: both land on the same boundary, so the latch and the level agree.
function setVolume(i, value) {
  state.volumes[i] = value;
  const ch = state.channels[i];
  if (!ch || !ctx) return;
  const now = ctx.currentTime;
  rampChannelGain(ch, ch.muteAt > now ? ch.muteAt : now);
}

function clearChannel(ch) {
  if (ch.source) {
    try { ch.source.stop(); } catch (_) {}
    ch.source = null;
  }
  ch.buffer = null;
  ch.layers = 0;
  ch.loops = 1;
  ch.phase = 0;
  ch.state = "empty";
  ch.muted = false;
  ch.muteAt = 0;
  ch.envBuffer = null;
  ch.env = null;
  // The row is a view of the track, so it goes with it.
  state.seqRows[ch.index] = null;
  const g = ch.gain.gain;
  g.cancelScheduledValues(ctx.currentTime);
  g.setValueAtTime(channelTarget(ch), ctx.currentTime);
  // The gate is reset too, so a track recorded again does not inherit the
  // silence of the slot it was cleared on.
  const sg = ch.seqGain.gain;
  sg.cancelScheduledValues(ctx.currentTime);
  sg.setValueAtTime(1, ctx.currentTime);

  // loopLength is what marks "a loop exists" in both modes, so it has to follow
  // the buffers. In Free Mode the surviving tracks define the length; in Tempo
  // Lock the grid is derived from BPM and bars, but the flag still has to drop
  // when the last track goes, or the next record press would arm against a loop
  // with nothing in it.
  const remaining = state.channels.filter((c) => c.buffer);
  if (!remaining.length) {
    state.loopLength = 0;
    state.freshLoop = false;
    stopTransport();
  } else if (state.mode === "free") {
    // A track that is left can last several loops, so the loop is its length
    // divided by how many it lasts, not its length.
    state.loopLength = remaining[0].buffer.length / trackLoops(remaining[0].index);
  }
  render();
}

// ---------------------------------------------------------------------------
// Click
// ---------------------------------------------------------------------------

function playCountIn(startTime, beat) {
  if (!state.clickOn) return;
  for (let i = 0; i < 4; i++) {
    playClick(startTime + i * beat, i === 0);
  }
}

// Cancels the clicks of a count-in that has not finished yet. Called when an
// armed Tempo Lock take is cancelled, so the user is not left listening to a
// count-in for a take that no longer exists.
function stopCountIn() {
  const now = ctx.currentTime;
  for (const osc of countInOscs) {
    osc.onended = null;
    try { osc.stop(now); } catch (_) {}
  }
  countInOscs.length = 0;
}

// `cancellable` marks a count-in click, which stopCountIn may silence. The
// metronome passes false: its beats are not part of a count-in, and tracking
// them would let a cancelled take kill the grid and grow the list without bound.
function playClick(when, accent, cancellable = true) {
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.frequency.value = accent ? 1600 : 1000;
  g.gain.setValueAtTime(0, when);
  g.gain.linearRampToValueAtTime(accent ? 0.5 : 0.25, when + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, when + 0.06);
  osc.connect(g);
  g.connect(clickGain);
  osc.start(when);
  osc.stop(when + 0.08);
  if (!cancellable) return;
  // Track the click so a cancelled count-in can silence the ones still ahead.
  countInOscs.push(osc);
  osc.onended = () => {
    const i = countInOscs.indexOf(osc);
    if (i !== -1) countInOscs.splice(i, 1);
  };
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

// Renders `channels` through the export graph: per-track level, reverb send,
// master. `opts.frames` is the length of the file; `opts.gate` inserts the
// sequencer gate in front of the level; `opts.entries` says where each track's
// source starts in the render and from which position of its buffer. The mix,
// the stems and the sequence export all come through here, so a stem is
// exactly the track's contribution to the mix.
async function renderChannels(channels, opts = {}) {
  const rate = ctx.sampleRate;
  const frames = opts.frames || channels[0].buffer.length;
  const tail = Math.round(EXPORT_TAIL * rate);
  const offline = new OfflineAudioContext(2, frames + tail, rate);

  const master = offline.createGain();
  master.gain.value = state.master;
  master.connect(offline.destination);

  const dry = offline.createGain();
  dry.gain.value = 1;
  dry.connect(master);

  const conv = offline.createConvolver();
  conv.buffer = makeImpulse(1.8, 2.5);
  const wet = offline.createGain();
  wet.gain.value = state.reverbOn ? 0.35 : 0;
  conv.connect(wet);
  wet.connect(master);

  for (const ch of channels) {
    // The per-track level is part of the mix, so the render has to apply it: an
    // export that ignored the sliders would not be what the user hears.
    const level = offline.createGain();
    level.gain.value = state.volumes[ch.index];
    let input = level;
    if (opts.gate) {
      const gate = offline.createGain();
      opts.gate(gate, ch);
      gate.connect(level);
      input = gate;
    }
    level.connect(dry);
    level.connect(conv);

    // One looping source per run of the track. It loops, rather than stopping
    // at the end of the buffer, so that a run ends under the gate's fade: a
    // source that ran out would stop dead at the last sample of the track.
    for (const entry of opts.entries(ch)) {
      const src = offline.createBufferSource();
      src.buffer = ch.buffer;
      src.loop = true;
      src.connect(input);
      src.start(entry.at, entry.offset);
    }
  }

  const rendered = await offline.startRendering();
  return encodeWav(rendered, frames);
}

// The length of Export Mix, in samples: as long as the longest of the tracks
// in it, so that every track plays at least once. The shorter ones repeat
// underneath until it ends. The lengths are powers of two, so by then each one
// has played a whole number of times.
function mixFrames(channels) {
  let frames = 0;
  for (const ch of channels) {
    if (ch.buffer && ch.buffer.length > frames) frames = ch.buffer.length;
  }
  return frames;
}

// How a track is played in a render that is not the sequencer's: from the
// position it has at the top of the loop, which is where LOOP mode plays it
// from, and looping for the whole render.
function mixEntries(ch) {
  return [{ at: 0, offset: loopOffset(ch, state.t0) / ctx.sampleRate }];
}

// How a track is played in the sequence export: from its first sample, on each
// run of covered slots its row has. A run begins where a block begins (see
// rowBlocks), and the blocks that follow it inside the run carry on from there,
// so one source plays the whole run.
function sequenceEntries(ch) {
  const row = state.seqRows[ch.index];
  const slot = loopSamples() / ctx.sampleRate;
  const out = [];
  const steps = row ? row.steps : [];
  for (let s = 0; s < steps.length; s++) {
    if (steps[s] && (s === 0 || !steps[s - 1])) out.push({ at: s * slot, offset: 0 });
  }
  return out;
}

// The length every stem is written at: the length of Export Mix, so the stems
// add up to the mix. A muted track is not in the mix, so it does not lengthen
// it; when every track is muted the longest one sets the length.
function stemFrames() {
  const heard = state.channels.filter((c) => c.buffer && !c.muted);
  return mixFrames(heard.length ? heard : state.channels);
}

async function exportMix() {
  const active = state.channels.filter((c) => c.buffer && !c.muted);
  if (!active.length) {
    showBanner("Nothing to export. Record a loop first.");
    return;
  }
  download(
    await renderChannels(active, { frames: mixFrames(active), entries: mixEntries }),
    "loop-mix.wav"
  );
}

// The tracks the sequence mix contains: a buffer, a row with at least one filled
// slot, and not muted. Mute is part of what Export Mix means, so the sequence
// mix follows the same rule.
function sequenceExportTracks() {
  return state.channels.filter((ch) => {
    const row = state.seqRows[ch.index];
    return ch.buffer && !ch.muted && row && row.steps.some(Boolean);
  });
}

// One pass of the sequencer pattern. Each track plays from its first sample on
// every run of filled slots its row has, and the gate opens and closes on the
// slot boundaries, so the file is the same arrangement the live sequencer
// plays. The reverb tail is rendered and trimmed exactly like Export Mix.
async function exportSequence() {
  const active = sequenceExportTracks();
  if (!active.length) {
    showBanner("Nothing to export. Copy a track to the sequencer and fill a slot first.");
    return;
  }
  const L = loopSamples();
  if (!L) {
    showBanner("Nothing to export. Record a loop first.");
    return;
  }
  const frames = state.seqSteps * L;
  const slotSeconds = L / ctx.sampleRate;
  const wav = await renderChannels(active, {
    frames,
    entries: sequenceEntries,
    gate(gate, ch) {
      scheduleSeqGate(gate.gain, state.seqRows[ch.index].steps, slotSeconds);
    },
  });
  download(wav, "sequence-mix.wav");
}

// The tracks that get a file, and the name each one gets. Numbered by track, not
// by position in the list: clearing track 2 must not renumber track 3, so
// track3.wav is the third track whether or not the second one exists.
function stemFiles(channels) {
  return channels
    .filter((c) => c.buffer)
    .map((c) => ({ channel: c, name: `track${c.index + 1}.wav` }));
}

// Brave ships the File System Access API turned off, so the picker is missing
// even though the engine has it. Naming the flag is the only way the user gets
// the folder path back; the downloads below work either way.
function folderPickerHint() {
  return navigator.brave
    ? "Brave turns the folder picker off by default: enable brave://flags/#file-system-access-api and restart."
    : "This browser has no folder picker.";
}

// The fallback for a browser without the picker: the same files, one download
// each. Same names, same numbering and same length, so the two paths cannot
// drift apart.
async function downloadStems(files, frames) {
  for (const file of files) {
    download(
      await renderChannels([file.channel], { frames, entries: mixEntries }),
      file.name
    );
  }
}

// One file per track that holds audio, written into a folder the user picks.
// Mute is not applied: it is a performance state, and the file is the material.
// The level, the reverb send and master are, so the stems sum to the mix. Every
// file is as long as the mix (see stemFrames), with the track repeated if it is
// shorter, so a track that lasts one loop and one that lasts four still line up
// when the files are played together.
async function exportStems() {
  const files = stemFiles(state.channels);
  if (!files.length) {
    showBanner("Nothing to export. Record a loop first.");
    return;
  }

  const count = `${files.length} track${files.length > 1 ? "s" : ""}`;
  const frames = stemFrames();

  // No picker is not a reason to refuse: a browser that cannot write to a
  // folder can still hand the user the same files through the download path.
  if (!window.showDirectoryPicker) {
    await downloadStems(files, frames);
    showBanner(`Saved ${count} as downloads. ${folderPickerHint()}`);
    return;
  }

  let dir;
  try {
    dir = await window.showDirectoryPicker({ mode: "readwrite" });
  } catch (err) {
    // Cancelling the picker is not a failure worth a banner.
    if (err && err.name === "AbortError") return;
    throw err;
  }

  for (const file of files) {
    const wav = await renderChannels([file.channel], { frames, entries: mixEntries });
    const handle = await dir.getFileHandle(file.name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(wav);
    await writable.close();
  }

  showBanner(`Saved ${count} to ${dir.name}.`);
}

function encodeWavBytes(buffer, frames) {
  const channels = buffer.numberOfChannels;
  const rate = buffer.sampleRate;
  const data = [];
  for (let c = 0; c < channels; c++) data.push(buffer.getChannelData(c));

  const bytes = frames * channels * 2;
  const out = new ArrayBuffer(44 + bytes);
  const view = new DataView(out);

  const str = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };

  str(0, "RIFF");
  view.setUint32(4, 36 + bytes, true);
  str(8, "WAVE");
  str(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  str(36, "data");
  view.setUint32(40, bytes, true);

  let off = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const s = Math.max(-1, Math.min(1, data[c][i]));
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      off += 2;
    }
  }
  return out;
}

function encodeWav(buffer, frames) {
  return new Blob([encodeWavBytes(buffer, frames)], { type: "audio/wav" });
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------------------
// Waveform display
// ---------------------------------------------------------------------------

// Reduces a Float32Array to per-bucket peak amplitudes in 0..1. Computed once
// per buffer change, not per frame.
function computeEnvelope(samples, buckets) {
  const out = new Float32Array(buckets);
  if (!samples || !samples.length) return out;
  const per = samples.length / buckets;
  for (let b = 0; b < buckets; b++) {
    const from = Math.floor(b * per);
    const to = Math.min(samples.length, Math.floor((b + 1) * per));
    let peak = 0;
    for (let i = from; i < to; i++) {
      const v = samples[i] < 0 ? -samples[i] : samples[i];
      if (v > peak) peak = v;
    }
    out[b] = peak;
  }
  return out;
}

// Cached envelope per channel, keyed by buffer identity so it is recomputed
// only when the buffer is replaced.
function envelopeFor(ch) {
  if (!ch.buffer) return null;
  if (ch.envBuffer === ch.buffer) return ch.env;
  ch.envBuffer = ch.buffer;
  // Imported tracks may be stereo. Take the peak across channels so a mix that
  // leans to one side still draws a waveform.
  ch.env = computeEnvelope(ch.buffer.getChannelData(0), WAVE_BUCKETS);
  for (let c = 1; c < ch.buffer.numberOfChannels; c++) {
    const other = computeEnvelope(ch.buffer.getChannelData(c), WAVE_BUCKETS);
    for (let b = 0; b < ch.env.length; b++) {
      if (other[b] > ch.env[b]) ch.env[b] = other[b];
    }
  }
  return ch.env;
}

// Transport states own their colour so a live state always reads louder than
// the track's own hue. An idle track draws in its hue, matching the tile.
const WAVE_COLORS = {
  armed: "#5b8def",
  recording: "#e5484d",
  playing: "#30a46c",
  overdubbing: "#f5a524",
};

// The palette every track is drawn in: its tile, its buttons and its sequencer
// row. There are eight hues and they repeat from the ninth track on, so track 9
// wears track 1's colour. This list is the only definition: the colour is set
// on each tile and each row when it is built (see trackHue), not in a
// stylesheet rule per track, which could not cover a list that has no end.
const TRACK_COLORS = [
  "#83e28b", "#98bfe7", "#e6acec", "#c0f1ed",
  "#f6d365", "#c9a7f5", "#f4a6a6", "#a9e5d8",
];

function trackHue(index) {
  return TRACK_COLORS[index % TRACK_COLORS.length];
}

function trackColor(ch) {
  return trackHue(ch.index);
}

function drawWave(ch, canvas) {
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || 200;
  const cssH = canvas.clientHeight || 48;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, cssW, cssH);

  const mid = cssH / 2;
  const color = WAVE_COLORS[ch.state] || trackColor(ch);

  // Centre line.
  g.strokeStyle = "#252a36";
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(0, mid + 0.5);
  g.lineTo(cssW, mid + 0.5);
  g.stroke();

  // While recording, show the take as it arrives.
  let env = envelopeFor(ch);
  if (ch.state === "recording" && pendingRecord && pendingRecord.channel === ch) {
    const rec = pendingRecord;
    const filled = rec.lastFrame === null || rec.startFrame === null
      ? 0
      : rec.lastFrame - rec.startFrame + 1;
    // liveEnv is a fixed grid over the whole scratch buffer, so only the
    // buckets covering the captured region hold anything.
    //
    // A take of known length (Tempo Lock, overdub) is drawn as a timeline: the
    // canvas spans `lengthSamples`, so the wave grows left to right and the
    // part not yet recorded stays empty. Stretching the captured fraction to
    // full width instead made every new block re-scale the whole picture, which
    // read as peaks arriving from the right and compressing the space.
    //
    // The first Free Mode take has no length until punch-out, so it keeps the
    // stretch: its scratch buffer is the full 8-minute maximum, and drawing all
    // of it would shrink the picture to a sliver at the left edge.
    const span = rec.scratch.length;
    const total = rec.lengthSamples || Math.ceil(ctx.sampleRate * MAX_TAKE_SECONDS);
    if (rec.lengthSamples) {
      // The envelope is a grid over the whole scratch buffer, so bucket i sits
      // at scratch index i * per. The audio is written at `micFrame -
      // startFrame`, and the window opens `shift` after the boundary, so
      // scratch index 0 is the boundary's audio: the display and the audio
      // share one origin.
      //
      // The canvas spans the take, not the window: the window carries
      // CAPTURE_SLACK samples past the end of the take, and drawing those would
      // squeeze the take into the left of the picture.
      const per = span / liveEnv.length;
      drawEnvelopeTimeline(g, liveEnv, per, 0, rec.lengthSamples, cssW, cssH, mid, color);
    } else {
      const used = Math.max(1, Math.ceil((filled / span) * liveEnv.length));
      drawEnvelope(g, liveEnv.subarray(0, used), cssW, cssH, mid, color);
    }

    // Progress against the take length, so elapsed time is visible even for the
    // Free Mode take whose waveform fills the width.
    const frac = Math.max(0, Math.min(1, filled / total));
    g.fillStyle = color;
    g.fillRect(0, cssH - 2, cssW * frac, 2);
  } else if (env) {
    drawEnvelope(g, env, cssW, cssH, mid, color);
  }

  // A track of several loops is drawn end to end in the same width, so it
  // would read as one long loop. The loop points inside it are marked, one
  // per loop it lasts.
  if (ch.buffer && ch.loops > 1 && !(ch.state === "recording" && pendingRecord)) {
    g.strokeStyle = "rgba(255,255,255,0.2)";
    g.lineWidth = 1;
    for (let j = 1; j < ch.loops; j++) {
      const x = Math.round((j / ch.loops) * cssW) + 0.5;
      g.beginPath();
      g.moveTo(x, 1);
      g.lineTo(x, cssH - 1);
      g.stroke();
    }
  }

  // Armed: show the wait as a bar filling toward the punch-in, with the beat
  // count on top. The waveform area is otherwise empty, so the countdown is
  // the only thing telling the user when capture opens.
  if (ch.state === "armed" && pendingRecord && pendingRecord.channel === ch) {
    const rec = pendingRecord;
    const total = rec.startTime - rec.armedAt;
    const left = rec.startTime - ctx.currentTime;
    const frac = total > 0 ? Math.max(0, Math.min(1, 1 - left / total)) : 1;
    g.fillStyle = color;
    g.fillRect(0, cssH - 3, cssW * frac, 3);

    const count = armCountdown(ch);
    if (count) {
      g.fillStyle = color;
      g.font = "600 13px system-ui, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(`IN ${count}`, cssW / 2, mid);
    }
  }

  // Playhead during playback. Measured from the phase of the source that is
  // playing, against the buffer's own length (see sourceOffset), so it sits
  // where the audio actually is. A gated-off track has no playhead: it is not
  // playing, and a moving line over a silent track would say it was.
  if (state.transport === "running" && ch.buffer && channelAudible(ch, ctx.currentTime)) {
    const pos = sourceOffset(ch, ctx.currentTime) / ch.buffer.length;
    g.strokeStyle = "rgba(255,255,255,0.55)";
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(Math.round(pos * cssW) + 0.5, 2);
    g.lineTo(Math.round(pos * cssW) + 0.5, cssH - 2);
    g.stroke();
  }
}

function drawEnvelope(g, env, cssW, cssH, mid, color) {
  const barW = cssW / env.length;
  g.fillStyle = color;
  for (let i = 0; i < env.length; i++) {
    const amp = Math.min(1, env[i]) * (mid - 2);
    if (amp <= 0.5) continue;
    g.fillRect(i * barW, mid - amp, Math.max(1, barW - 0.5), amp * 2);
  }
}

// Draws a take of known length as a timeline: the canvas spans `length` samples
// of the take, so a bucket sits at the position of the audio it holds and the
// region not yet captured stays empty.
//
// `env` is a grid over the whole scratch buffer, which starts `shift` samples
// before the take (the latency correction). `per` is the number of scratch
// samples per bucket and `origin` is the scratch index the take starts at, so a
// bucket lands at the same x the audio would: the display and the audio share
// one origin instead of each deriving their own.
function drawEnvelopeTimeline(g, env, per, origin, length, cssW, cssH, mid, color) {
  if (!(length > 0) || !env.length) return;
  const scale = cssW / length;
  g.fillStyle = color;
  for (let i = 0; i < env.length; i++) {
    const amp = Math.min(1, env[i]) * (mid - 2);
    if (amp <= 0.5) continue;
    const x = (i * per - origin) * scale;
    if (x >= cssW) break;
    const w = Math.max(1, per * scale - 0.5);
    g.fillRect(Math.max(0, x), mid - amp, w, amp * 2);
  }
}

let waveRaf = null;

function startWaveLoop() {
  if (waveRaf !== null) return;
  const tick = () => {
    waveRaf = requestAnimationFrame(tick);
    if (!ctx) return;
    let armed = false;
    for (let i = 0; i < state.trackCount; i++) {
      const ch = state.channels[i];
      const tile = el.tracks.children[i];
      if (!ch || !tile) continue;
      if (ch.state === "armed") armed = true;
      const canvas = tile.querySelector("canvas.wave");
      if (canvas) drawWave(ch, canvas);
    }
    // The countdown lives in the button label, which only render() writes, so
    // an armed take needs a repaint per frame to tick. Nothing else does.
    updateSeqPlayhead();
    if (armed) render();
  };
  waveRaf = requestAnimationFrame(tick);
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

function createTrackTile(i) {
  const tile = document.createElement("div");
  tile.className = "track nb-card";
  tile.dataset.index = i;
  const vol = Math.round(state.volumes[i] * 100);
  const len = trackLength(i);
  tile.innerHTML = `
      <div class="track-head">
        <span class="track-name">Track ${i + 1}</span>
        <span class="layers" data-layers="${i}">0</span>
      </div>
      <canvas class="wave" data-wave="${i}"></canvas>
      <div class="track-len">
        <span class="track-len-label">Length</span>
        <div class="segmented len" role="group" aria-label="How many loops a take on track ${i + 1} lasts">
          ${LOOP_OPTIONS.map((n) => `<button type="button" class="nb-button len-opt" data-len="${n}" data-lentrack="${i}" aria-pressed="${n === len}">${n}</button>`).join("")}
        </div>
        <span class="track-len-unit">loops</span>
      </div>
      <button type="button" class="primary nb-button" data-primary="${i}">RECORD</button>
      <div class="track-vol">
        <label class="track-vol-label" for="vol-${i}">Vol</label>
        <input type="range" id="vol-${i}" data-vol="${i}" min="0" max="100" step="1" value="${vol}">
        <output data-volout="${i}">${vol}</output>
      </div>
      <div class="track-foot">
        <button type="button" class="small nb-button" data-mute="${i}">MUTE</button>
        <button type="button" class="small nb-button" data-clear="${i}">CLEAR</button>
        <button type="button" class="small nb-button" data-remove="${i}">REMOVE</button>
      </div>
      <button type="button" class="small nb-button seq-copy" data-seq="${i}">COPY TO SEQ</button>`;
  // The hue lives on the tile itself, so every rule that reads --track inside
  // it follows the track wherever it sits in the list.
  tile.style.setProperty("--track", trackHue(i));
  return tile;
}

function buildTracks() {
  rebuildTracks();
  bindTrackEvents();
}

// Rebuilds the tiles after the track count changes. The event listeners live on
// the container, so replacing the children does not lose them.
function rebuildTracks() {
  el.tracks.innerHTML = "";
  for (let i = 0; i < state.trackCount; i++) {
    el.tracks.appendChild(createTrackTile(i));
  }
}

let tracksBound = false;

function bindTrackEvents() {
  if (tracksBound) return;
  tracksBound = true;

  el.tracks.addEventListener("click", (e) => {
    const t = e.target;
    // Clicking anywhere on a tile makes it the selected track, the one the R
    // key records on. The number keys only reach the first eight tracks, so
    // with no limit on the count this is how any later one is selected.
    const tile = t.closest ? t.closest(".track") : null;
    if (tile && tile.dataset.index !== undefined) {
      selectTrack(Number(tile.dataset.index));
    }
    if (t.dataset.primary !== undefined) onPrimary(Number(t.dataset.primary));
    else if (t.dataset.mute !== undefined) onMute(Number(t.dataset.mute));
    else if (t.dataset.clear !== undefined) onClear(Number(t.dataset.clear));
    else if (t.dataset.remove !== undefined) removeTrack(Number(t.dataset.remove));
    else if (t.dataset.seq !== undefined) toggleSeqRow(Number(t.dataset.seq));
    else if (t.dataset.len !== undefined) setLength(Number(t.dataset.lentrack), Number(t.dataset.len));
  });

  el.tracks.addEventListener("input", (e) => {
    const t = e.target;
    if (t.dataset.vol === undefined) return;
    const i = Number(t.dataset.vol);
    const out = el.tracks.children[i].querySelector("[data-volout]");
    if (out) out.textContent = t.value;
    setVolume(i, Number(t.value) / 100);
  });

  bindClearHold();
}

function bindClearHold() {
  let timer = null;
  let target = null;

  const start = (e) => {
    const btn = e.target.closest("[data-clear]");
    if (!btn) return;
    target = btn;
    btn.classList.add("holding");
    timer = setTimeout(() => {
      onClear(Number(btn.dataset.clear));
      btn.classList.remove("holding");
      timer = null;
    }, CLEAR_HOLD_MS);
  };

  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (target) target.classList.remove("holding");
    target = null;
  };

  el.tracks.addEventListener("pointerdown", start);
  el.tracks.addEventListener("pointerup", cancel);
  el.tracks.addEventListener("pointerleave", cancel);
  el.tracks.addEventListener("pointercancel", cancel);
}

// Appends an empty track. The audio channel is created only if the graph
// already exists; otherwise initAudio() creates every channel on the first
// record press.
function addTrack() {
  const i = state.trackCount;
  state.trackCount++;
  state.volumes.push(1);
  state.lengths.push(1);
  state.seqRows.push(null);
  if (ctx) createChannel(i);
  state.selected = i;
  rebuildTracks();
  render();
}

// Removes a track that holds no audio. The three parallel arrays are spliced
// together and every channel after the gap gets its index rewritten, because a
// row, a volume and a stem name are all looked up by that index.
function removeTrack(i) {
  if (i < 0 || i >= state.trackCount) return;
  if (state.trackCount <= 1) {
    showBanner("Keep at least one track.");
    return;
  }
  const ch = state.channels[i];
  if (ch && (ch.buffer || ch.state !== "empty")) {
    showBanner("Clear the track before removing it.");
    return;
  }
  if (ch) {
    if (ch.source) {
      try { ch.source.stop(); } catch (_) {}
      ch.source = null;
    }
    ch.gain.disconnect();
    ch.seqGain.disconnect();
    state.channels.splice(i, 1);
    for (let j = i; j < state.channels.length; j++) state.channels[j].index = j;
  }
  state.volumes.splice(i, 1);
  state.lengths.splice(i, 1);
  state.seqRows.splice(i, 1);
  state.trackCount--;
  if (state.selected > i) state.selected--;
  else if (state.selected === i) state.selected = Math.min(i, state.trackCount - 1);
  refreshSeqGates();
  rebuildTracks();
  render();
}

// Makes track `i` the selected one: the track the R key records on and the
// tile drawn as active. An index past either end is held at the nearest track,
// so a caller that no longer knows the count (a tile that was just removed)
// cannot select nothing.
function selectTrack(i) {
  const next = Math.max(0, Math.min(state.trackCount - 1, Math.floor(i)));
  if (!Number.isFinite(next)) return;
  state.selected = next;
  render();
}

// Moves the selection one track up or down the list. The list has no end, so
// the number keys cannot reach every track; this can. The selected tile is
// brought into view, or the selection would move below the fold with nothing
// on screen to show for it.
function moveSelection(delta) {
  const i = Math.max(0, Math.min(state.trackCount - 1, state.selected + delta));
  if (i === state.selected) return;
  selectTrack(i);
  const tile = el.tracks.children[i];
  if (tile && tile.scrollIntoView) tile.scrollIntoView({ block: "nearest" });
}

async function onPrimary(i) {
  if (loadingProject) return;
  await initAudio();
  // The button is disabled in SEQUENCE mode, but the R shortcut reaches this
  // directly, so the guard has to live here too.
  if (state.playMode === "sequence") {
    showBanner("Recording is a LOOP mode action. Switch to LOOP to record.");
    return;
  }
  const ch = state.channels[i];
  state.selected = i;

  if (ch.state === "empty") await beginRecord(ch);
  else if (ch.state === "armed") punchOut(ch);
  else if (ch.state === "recording") punchOut(ch);
  else if (ch.state === "playing") beginOverdub(ch);
  else if (ch.state === "overdubbing") punchOut(ch);
  render();
}

function onMute(i) {
  if (!ctx) return;
  toggleMute(state.channels[i]);
}

function onClear(i) {
  if (!ctx) return;
  clearChannel(state.channels[i]);
}

// ---------------------------------------------------------------------------
// Sequencer UI
// ---------------------------------------------------------------------------

// Rebuilds the ruler and the rows of the tracks that are in the sequence.
// Called only when the pattern length or the set of rows changes, so a
// per-frame render does not throw away the buttons under the pointer.
//
// Only a track with a sequencer row appears in the grid. COPY TO SEQ creates
// the row; a track that has not been copied is not part of the pattern and is
// not listed here, so every visible row is one the user can edit.
function buildSeqRows() {
  const ruler = [
    `<span class="seq-ruler-corner">Track</span>`,
    `<span class="seq-ruler-steps">`,
  ];
  for (let s = 0; s < state.seqSteps; s++) {
    ruler.push(`<span class="seq-ruler-step" data-ruler-step="${s}">${s + 1}</span>`);
  }
  ruler.push("</span>");
  if (el.seqRuler) el.seqRuler.innerHTML = ruler.join("");
  if (el.seqGrid) el.seqGrid.style.setProperty("--seq-cols", String(state.seqSteps));

  const html = [];
  for (let i = 0; i < state.trackCount; i++) {
    const row = state.seqRows[i];
    if (!row) continue;
    const marks = seqSlotMarks(i);
    const loops = trackLoops(i);
    const steps = [];
    for (let s = 0; s < state.seqSteps; s++) {
      const mark = marks[s];
      steps.push(
        `<button type="button" class="seq-step${slotClass(mark)}" data-seqrow="${i}" data-step="${s}" aria-pressed="${mark.on}" aria-label="${seqStepLabel(i, s, mark)}"></button>`
      );
    }
    const tag = loops > 1 ? `${loops}×` : "";
    const title = seqRowTitle(i, loops);
    html.push(
      `<div class="seq-row" data-row="${i}" style="--track:${trackHue(i)}">` +
        `<span class="seq-name" title="${title}">` +
          `<span class="seq-dot" aria-hidden="true"></span>` +
          `<span class="seq-name-text">Track ${i + 1}</span>` +
          `<span class="seq-tag">${tag}</span>` +
        `</span>` +
        `<div class="seq-steps">${steps.join("")}</div>` +
      `</div>`
    );
  }
  el.seqRows.innerHTML = html.join("");
}

// For every slot of a row: whether it is covered, whether it belongs to a
// block, and whether it is the last slot of one. Only a track of several loops
// has blocks: its slots are drawn joined, so that it is visible they fill
// together and go together. See the sequencer rules in style.css.
function seqSlotMarks(i) {
  const row = state.seqRows[i];
  const loops = trackLoops(i);
  const out = [];
  for (let s = 0; s < state.seqSteps; s++) {
    const on = Boolean(row && row.steps[s]);
    const blk = on && loops > 1;
    out.push({
      on,
      blk,
      end: blk && (coveringBlock(row, loops, s) + loops === s + 1 || s === state.seqSteps - 1),
    });
  }
  return out;
}

function slotClass(mark) {
  return (mark.on ? " on" : "") + (mark.blk ? " blk" : "") + (mark.end ? " blk-end" : "");
}

// What a slot is, for a screen reader: which track, which slot, and for a
// block, how many slots it fills.
function seqStepLabel(i, s, mark) {
  const name = `Track ${i + 1} slot ${s + 1}`;
  return mark.blk ? `${name}, part of a block that fills ${trackLoops(i)} slots` : name;
}

// The row's tooltip: which track it is, and how long a multi-loop track lasts.
function seqRowTitle(i, loops) {
  return `Track ${i + 1} in the sequencer${loops > 1 ? `, ${loopsText(loops)} long` : ""}`;
}

let seqSignature = "";
let seqPlayhead = -1;
let seqTransportKey = "";

function renderSequencer() {
  const sig = state.seqSteps + ":" + state.seqRows.map((r) => (r ? "1" : "0")).join("");
  if (sig !== seqSignature) {
    seqSignature = sig;
    buildSeqRows();
    // The rows were replaced, so the old .now marker is gone. Force the next
    // playhead tick to mark the current slot even if its number did not change.
    seqPlayhead = -1;
  }
  for (let i = 0; i < state.trackCount; i++) {
    const row = state.seqRows[i];
    if (!row) continue;
    const rowEl = el.seqRows.querySelector(`[data-row="${i}"]`);
    if (!rowEl) continue;
    const loops = trackLoops(i);

    // The tag is the loop count for a long track; a one-loop row has none.
    const tag = rowEl.querySelector(".seq-tag");
    if (tag) tag.textContent = loops > 1 ? `${loops}×` : "";
    const name = rowEl.querySelector(".seq-name");
    if (name) name.title = seqRowTitle(i, loops);

    const steps = rowEl.querySelectorAll(".seq-step");
    const marks = seqSlotMarks(i);
    for (let s = 0; s < state.seqSteps; s++) {
      const btn = steps[s];
      if (!btn) continue;
      const mark = marks[s];
      btn.classList.toggle("on", mark.on);
      btn.classList.toggle("blk", mark.blk);
      btn.classList.toggle("blk-end", mark.end);
      btn.setAttribute("aria-pressed", String(mark.on));
      btn.setAttribute("aria-label", seqStepLabel(i, s, mark));
    }
  }
  // With no tracks in the sequence the grid is just an empty ruler. Hide it
  // and let the help line be the whole state, as it was before the table.
  if (el.seqGridWrap) el.seqGridWrap.hidden = !state.seqRows.some(Boolean);
  el.seqHelp.textContent = seqHelpText();
  updateSeqPlayhead();
}

function seqHelpText() {
  if (!state.seqRows.some(Boolean)) {
    return "Copy a track to the sequencer, then fill its slots.";
  }
  if (state.playMode === "loop") {
    return "Inactive in LOOP mode. Switch the header to SEQUENCE to hear the grid.";
  }
  const bars = state.mode === "tempo"
    ? ` (${state.bars} bar${state.bars > 1 ? "s" : ""} each)`
    : "";
  const text = `Click a slot to fill it. ${state.seqSteps} slots, each one full loop${bars}.`;
  // Said only when the grid holds a track it applies to.
  const hasLong = state.seqRows.some((row, i) => row && trackLoops(i) > 1);
  return hasLong
    ? `${text} A track that lasts several loops fills its slots together and plays from its start on the first of them.`
    : text;
}

// The transport state in the sequencer head. Writing it only when the state
// changes keeps the per-frame playhead tick from touching text nodes.
function updateSeqTransportUi() {
  if (!el.seqStatus) return;
  const running = state.transport === "running";
  const inactive = state.playMode !== "sequence";
  const canPlay = Boolean(state.loopLength) && !loadingProject;
  const key = `${running}|${inactive}|${canPlay}`;
  if (key === seqTransportKey) return;
  seqTransportKey = key;
  const status = inactive ? "inactive" : running ? "playing" : "paused";
  const label = inactive ? "Inactive" : running ? "Playing" : "Paused";
  el.seqStatus.dataset.state = status;
  if (el.seqStatusText) el.seqStatusText.textContent = label;
  if (el.seqPlay) {
    // The button is the transport action, not the sequencer's mode: it stays a
    // green PLAY in LOOP mode even while the status pill reads INACTIVE.
    el.seqPlay.dataset.state = running ? "playing" : "paused";
    el.seqPlay.textContent = running ? "Pause" : "Play";
    el.seqPlay.setAttribute("aria-label", running ? "Pause the transport" : "Play the transport");
    el.seqPlay.disabled = !canPlay;
  }
}

// The continuous playhead. It is driven by the same transport clock as
// seqStepIndex, so the line and the tinted column cannot disagree: the whole
// part picks the column, the fraction positions the line inside it. Only the
// column change writes classes; the line itself is one custom property per
// frame.
function updateSeqPlayhead() {
  updateSeqTransportUi();
  if (!ctx || state.playMode !== "sequence" || state.transport !== "running") {
    clearSeqPlayhead();
    return;
  }
  const L = loopSamples() / ctx.sampleRate;
  if (!(L > 0)) {
    clearSeqPlayhead();
    return;
  }
  const raw = (ctx.currentTime - state.t0) / L;
  if (!Number.isFinite(raw) || (!state.seqLoop && raw >= state.seqSteps)) {
    clearSeqPlayhead();
    return;
  }
  const pos = Math.max(0, raw) % state.seqSteps;
  const step = Math.floor(pos);
  const ratio = pos / state.seqSteps;
  if (el.seqPlayhead) {
    el.seqPlayhead.style.setProperty("--pos", ratio.toFixed(6));
    el.seqPlayhead.classList.add("on");
  }
  if (step !== seqPlayhead) {
    seqPlayhead = step;
    markSeqPlayhead(step);
  }
}

function clearSeqPlayhead() {
  if (seqPlayhead !== -1) {
    seqPlayhead = -1;
    markSeqPlayhead(-1);
  }
  if (el.seqPlayhead) {
    el.seqPlayhead.classList.remove("on");
    el.seqPlayhead.style.setProperty("--pos", "0");
  }
}

// Marks the column the transport is inside, on every row in the grid and on
// the ruler. Called only when the column changes.
function markSeqPlayhead(step) {
  for (let i = 0; i < state.trackCount; i++) {
    const rowEl = el.seqRows.querySelector(`[data-row="${i}"]`);
    if (!rowEl) continue;
    const steps = rowEl.querySelectorAll(".seq-step");
    for (let s = 0; s < steps.length; s++) {
      steps[s].classList.toggle("now", s === step);
    }
  }
  if (el.seqRuler) {
    const rulerSteps = el.seqRuler.querySelectorAll(".seq-ruler-step");
    for (let s = 0; s < rulerSteps.length; s++) {
      rulerSteps[s].classList.toggle("now", s === step);
    }
  }
}

function render() {
  for (let i = 0; i < state.trackCount; i++) {
    const ch = state.channels[i];
    const tile = el.tracks.children[i];
    if (!tile) continue;

    tile.classList.toggle("selected", state.selected === i);

    const removeBtn = tile.querySelector("[data-remove]");
    if (removeBtn) {
      removeBtn.disabled =
        loadingProject ||
        state.trackCount <= 1 ||
        Boolean(ch && (ch.buffer || ch.state !== "empty"));
    }

    // Before the first record press the channels do not exist yet. The tile is
    // still there, so leave its controls at their initial values.
    if (!ch) continue;

    const primary = tile.querySelector("[data-primary]");
    // A take that runs a fixed length cannot be punched out: a later Free Mode
    // track (its length is fixed by the first take) and an overdub (it always
    // runs a full loop). The button only reports progress for those. An armed
    // take is always cancellable, in both modes.
    const locked = isLockedTake(ch);
    // An armed take counts down to its punch-in, so the wait is legible instead
    // of a dead press. Driven by the transport clock, not by audio.
    const countdown = ch.state === "armed" ? armCountdown(ch) : 0;
    const labels = {
      empty: "RECORD",
      armed: countdown ? `IN ${countdown}` : "ARMED",
      recording: locked ? "RECORDING…" : "STOP REC",
      playing: "OVERDUB",
      overdubbing: locked ? "DUBBING…" : "STOP DUB",
    };
    // Recording is a LOOP mode action: a take recorded in SEQUENCE mode would
    // be silent until it was copied to the grid, which reads as a broken take.
    const seqOnly = state.playMode === "sequence";
    primary.textContent = seqOnly ? "LOOP ONLY" : labels[ch.state] || "RECORD";
    primary.dataset.state = ch.state;
    primary.disabled = Boolean(locked) || seqOnly || loadingProject;

    const mute = tile.querySelector("[data-mute]");
    mute.classList.toggle("latched", ch.muted);

    const layers = tile.querySelector("[data-layers]");
    layers.textContent = ch.layers;
    layers.classList.toggle("show", ch.layers > 0);

    // Length: a choice while the track is empty, and the length it was
    // recorded at once it holds audio, which cannot be changed. The first
    // Free Mode take is what sets the loop's length, so until a loop exists
    // there it is one loop and only that is offered. A length that would run
    // past the limit on a take is not offered either.
    const lenRoot = tile.querySelector(".track-len");
    if (lenRoot) {
      const chosen = ch.buffer ? ch.loops : trackLength(i);
      const live = !ch.buffer && ch.state === "empty" && !loadingProject;
      const firstFree = !state.loopLength && state.mode === "free";
      const options = lenRoot.querySelectorAll("[data-len]");
      for (let n = 0; n < options.length; n++) {
        const btn = options[n];
        const loops = Number(btn.dataset.len);
        const on = loops === chosen;
        btn.classList.toggle("on", on);
        btn.setAttribute("aria-pressed", String(on));
        btn.disabled = !live || (firstFree && loops !== 1) || !lengthFits(loops);
      }
    }

    const seqBtn = tile.querySelector("[data-seq]");
    if (seqBtn) {
      const inSeq = Boolean(state.seqRows[i]);
      seqBtn.classList.toggle("on", inSeq);
      seqBtn.textContent = inSeq ? "IN SEQ" : "COPY TO SEQ";
      seqBtn.disabled = !ch.buffer;
    }

    // In SEQUENCE mode a track with no row is not played at all, so its tile is
    // dimmed: the waveform is still the material, but nothing is running.
    tile.classList.toggle("seq-silent", state.playMode === "sequence" && !state.seqRows[i]);
  }

  const sequence = state.playMode === "sequence";
  for (const b of el.playMode.children) {
    const on = b.dataset.playmode === state.playMode;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  }
  // The header badge and border carry the mode at a glance, so the state is
  // visible even when the eye is on the tracks or the sequencer.
  if (el.modeBadge) {
    const modeLabel = sequence ? "SEQUENCE" : "LOOP";
    if (el.modeBadge.textContent !== modeLabel) el.modeBadge.textContent = modeLabel;
    el.modeBadge.classList.toggle("mode-sequence", sequence);
    el.modeBadge.classList.toggle("mode-loop", !sequence);
  }
  if (el.header) {
    el.header.classList.toggle("mode-sequence", sequence);
    el.header.classList.toggle("mode-loop", !sequence);
  }

  const hasAudio = state.channels.some((c) => c.buffer);
  el.exportBtn.disabled = !hasAudio || loadingProject;
  if (el.exportSeq) {
    el.exportSeq.disabled = loadingProject || !sequenceExportTracks().length;
  }
  // The stems checkbox is an action, not a mode: it is only live while there is
  // something to write and no export is already running.
  el.stems.disabled = exportingStems || loadingProject || !hasAudio;
  if (el.addTrack) el.addTrack.disabled = loadingProject;
  if (el.importWav) {
    el.importWav.disabled = !canImport();
    el.importWav.textContent = importing ? "IMPORTING…" : "Import WAV";
  }
  if (el.saveProject) {
    el.saveProject.disabled = projectBusy();
    el.saveProject.textContent = savingProject ? "SAVING…" : "Save";
  }
  if (el.loadProject) {
    el.loadProject.disabled = projectBusy();
    el.loadProject.textContent = loadingProject ? "LOADING…" : "Load";
  }
  if (el.seqLength) el.seqLength.value = String(state.seqSteps);

  // The offset readout shows the number actually in force for the open device:
  // the measured one once calibration has run, the estimate before that. It is
  // the same number captureShift() uses, so what it reads is what the next take
  // is corrected by -- there is no second hidden value, and nothing to edit.
  const offsetMs = Math.round(captureShift() * 1000);
  el.offsetOut.textContent = offsetMs > 0 ? "+" + offsetMs : String(offsetMs);
  el.offsetHelp.textContent = offsetIsMeasured(state.micId)
    ? "Measured for this microphone."
    : "Estimated from the browser's reported buffers. Run Calibrate to measure it.";

  // Calibration owns the mic while it runs, so nothing else may start a take.
  const busy = Boolean(calibration);
  el.calibrate.disabled = busy || loadingProject;
  el.calibrate.textContent = busy ? "Calibrating…" : "Calibrate";

  el.modeHelp.textContent =
    state.mode === "free"
      ? "Free Mode: the first take or an imported WAV sets the loop length. Later tracks last 1, 2, 4 or 8 of them."
      : `Tempo Lock: ${state.bars} bar${state.bars > 1 ? "s" : ""} at ${state.bpm} BPM. Recording snaps to the grid.`;

  renderSequencer();
}

function showBanner(msg) {
  el.banner.textContent = msg;
  el.banner.hidden = false;
  clearTimeout(showBanner.timer);
  showBanner.timer = setTimeout(() => { el.banner.hidden = true; }, 6000);
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

function bindControls() {
  el.bpm.addEventListener("input", () => {
    state.bpm = Number(el.bpm.value);
    el.bpmOut.textContent = state.bpm;
    render();
  });

  el.bars.addEventListener("change", () => {
    state.bars = Number(el.bars.value);
    render();
  });

  el.mode.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-mode]");
    if (!btn) return;
    const busy = state.channels.some((c) => c.buffer) || state.transport === "running";
    if (busy) {
      showBanner("Clear all tracks before switching mode.");
      return;
    }
    state.mode = btn.dataset.mode;
    for (const b of el.mode.children) b.classList.toggle("on", b === btn);
    render();
  });

  el.playMode.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-playmode]");
    if (!btn) return;
    setPlayMode(btn.dataset.playmode);
  });

  el.seqLoop.addEventListener("change", () => {
    state.seqLoop = el.seqLoop.checked;
    render();
  });

  if (el.seqPlay) {
    el.seqPlay.addEventListener("click", () => toggleTransport());
  }

  if (el.seqLength) {
    el.seqLength.addEventListener("change", () => {
      setSeqSteps(Number(el.seqLength.value));
    });
  }

  if (el.addTrack) el.addTrack.addEventListener("click", addTrack);

  if (el.importWav && el.importFile) {
    el.importWav.addEventListener("click", () => {
      if (el.importWav.disabled) return;
      el.importFile.click();
    });
    el.importFile.addEventListener("change", () => {
      const file = el.importFile.files && el.importFile.files[0];
      // Reset so picking the same file again still fires a change event.
      el.importFile.value = "";
      el.importFile.blur();
      if (file) importWav(file).catch((err) => showBanner("Import failed: " + err.message));
    });
  }

  if (el.saveProject) {
    el.saveProject.addEventListener("click", () => saveProjectFile());
  }
  if (el.loadProject && el.projectFile) {
    el.loadProject.addEventListener("click", () => {
      if (el.loadProject.disabled) return;
      el.projectFile.click();
    });
    el.projectFile.addEventListener("change", () => {
      const file = el.projectFile.files && el.projectFile.files[0];
      el.projectFile.value = "";
      el.projectFile.blur();
      if (file) loadProjectFile(file).catch((err) => showBanner("Load failed: " + err.message));
    });
  }

  el.seqRows.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-seqrow]");
    if (!btn) return;
    toggleSeqStep(Number(btn.dataset.seqrow), Number(btn.dataset.step));
  });

  el.click.addEventListener("change", () => {
    state.clickOn = el.click.checked;
  });

  el.clickRec.addEventListener("change", () => {
    state.clickWhileRecording = el.clickRec.checked;
    // Turning the metronome on mid-loop must not replay the beats already
    // behind the playhead, so the cursor is re-seated on the first beat that
    // has not gone by yet. Floor, not ceil: a beat still ahead of the clock
    // must be scheduled, and rounding up would drop it.
    if (ctx && state.transport === "running") {
      const beatSec = 60 / state.bpm;
      nextBeatIndex = Math.max(0, Math.floor((ctx.currentTime - state.t0) / beatSec));
    }
  });

  el.mic.addEventListener("change", () => {
    switchMic(el.mic.value).catch((err) => showBanner("Could not switch microphone: " + err.message));
  });

  el.calibrate.addEventListener("click", () => {
    calibrate().catch((err) => showBanner("Calibration failed: " + err.message));
  });

  // Plugging or unplugging an input changes the list; labels also become
  // readable the moment the permission is granted.
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener("devicechange", () => {
      refreshMicList();
    });
  }

  el.reverb.addEventListener("change", () => {
    state.reverbOn = el.reverb.checked;
    if (!ctx) return;
    const now = ctx.currentTime;
    const g = wetGain.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(state.reverbOn ? 0.35 : 0, now + REVERB_RAMP);
  });

  el.master.addEventListener("input", () => {
    state.master = Number(el.master.value) / 100;
    el.masterOut.textContent = el.master.value;
    if (masterGain) {
      const now = ctx.currentTime;
      const g = masterGain.gain;
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
      g.linearRampToValueAtTime(state.master, now + 0.02);
    }
  });

  el.exportBtn.addEventListener("click", () => {
    exportMix().catch((err) => showBanner("Export failed: " + err.message));
  });

  if (el.exportSeq) {
    el.exportSeq.addEventListener("click", () => {
      exportSequence().catch((err) => showBanner("Export failed: " + err.message));
    });
  }

  // Checking the box is the whole gesture: it opens the folder picker, writes
  // the stems and unchecks itself, so a second export is one click away and a
  // cancelled picker leaves the box clear.
  el.stems.addEventListener("change", () => {
    if (!el.stems.checked) return;
    exportingStems = true;
    render();
    exportStems()
      .catch((err) => showBanner("Export failed: " + err.message))
      .finally(() => {
        exportingStems = false;
        el.stems.checked = false;
        render();
      });
  });

  document.addEventListener("keydown", (e) => {
    const t = e.target;
    if (t && t.matches && t.matches("input, select, textarea")) return;

    if (e.key >= "1" && e.key <= "9") {
      const i = Number(e.key) - 1;
      if (i < state.trackCount) {
        selectTrack(i);
      }
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      // The arrows would scroll the page instead. Moving the selection is the
      // shortcut, and it brings the selected tile into view itself.
      e.preventDefault();
      moveSelection(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "r" || e.key === "R") {
      onPrimary(state.selected);
    } else if (e.code === "Space") {
      // The play button activates itself from the keyboard. Toggling here too
      // would pause and immediately resume, so let the button own its Space.
      if (el.seqPlay && t === el.seqPlay) return;
      e.preventDefault();
      toggleTransport();
    }
  });
}

function toggleTransport() {
  if (!ctx) return;
  if (state.transport === "running") {
    // A live take owns the grid; stopping under it is a hard stop, not a pause
    // that can be resumed mid-take.
    rampMaster(0);
    stopTransport(!takeInProgress());
  } else if (state.loopLength) {
    rampMaster(state.master);
    const resumable =
      pausedAt !== null &&
      !state.freshLoop &&
      pausedLoop === loopSamples();
    if (resumable) {
      // A pause freezes the musical position. Move the origin back by that
      // position and keep the track phases, so the grid and every track pick
      // up exactly where they stopped, without waiting for a boundary.
      const elapsed = Math.max(0, pausedAt - state.t0);
      startTransport(ctx.currentTime + 0.05 - elapsed, true);
    } else {
      // A freshly imported file has no musical grid yet, so waiting for its
      // next boundary could leave the user staring at a silent 38-second loop.
      const at = state.freshLoop ? ctx.currentTime + 0.05 : nextBoundaryTime(ctx.currentTime + 0.05);
      startTransport(at);
    }
  }
  render();
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function boot() {
  buildTracks();
  bindControls();
  render();
  startWaveLoop();

  if (!window.AudioContext && !window.webkitAudioContext) {
    showBanner("This browser does not support the Web Audio API.");
  }
}

boot();
