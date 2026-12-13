"use strict";

// The track count. Tracks are positions in three parallel arrays: the audio
// channels, the volume levels and the sequencer rows. Adding appends; removing
// an empty track splices all three and rewrites every channel's index, because
// the gate, the level and the stem name are all looked up by that index.

const assert = require("assert");
const { load, boot } = require("./harness");

const RATE = 48000;
const LENGTH = 48000;   // 1 s, enough for a buffer that holds audio

const tests = [];

tests.push({
  name: "tracks: adding a track grows the state and the audio graph",
  async fn() {
    const t = load({ sampleRate: RATE });
    await boot(t);
    assert.strictEqual(t.state.trackCount, t.DEFAULT_TRACK_COUNT);
    assert.strictEqual(t.state.channels.length, t.DEFAULT_TRACK_COUNT);

    t.addTrack();
    assert.strictEqual(t.state.trackCount, t.DEFAULT_TRACK_COUNT + 1);
    assert.strictEqual(t.state.channels.length, t.DEFAULT_TRACK_COUNT + 1);
    assert.strictEqual(t.state.volumes.length, t.DEFAULT_TRACK_COUNT + 1);
    assert.strictEqual(t.state.seqRows.length, t.DEFAULT_TRACK_COUNT + 1);
    assert.strictEqual(t.state.channels[t.DEFAULT_TRACK_COUNT].index, t.DEFAULT_TRACK_COUNT);
    assert.strictEqual(t.state.selected, t.DEFAULT_TRACK_COUNT);
  },
});

tests.push({
  name: "tracks: adding never stops",
  async fn() {
    const t = load({ sampleRate: RATE });
    await boot(t);
    const addTrack = t.__document.getElementById("addTrack");

    // Well past the eight tracks there used to be a cap at.
    while (t.state.trackCount < 40) {
      t.addTrack();
      t.render();
      assert.strictEqual(addTrack.disabled, false, "+ Add track switched off");
    }
    assert.strictEqual(t.state.trackCount, 40);
    assert.strictEqual(t.state.channels.length, 40);
    assert.strictEqual(t.state.volumes.length, 40);
    assert.strictEqual(t.state.seqRows.length, 40);
    // Every parallel array followed, and every channel knows its position.
    assert.strictEqual(t.state.channels[39].index, 39);
  },
});

tests.push({
  name: "tracks: a long track list survives a project round trip",
  async fn() {
    const t = load({ sampleRate: RATE });
    await boot(t);
    while (t.state.trackCount < 12) t.addTrack();
    t.state.channels[11].buffer = t.__ctx.createBuffer(1, LENGTH, RATE);
    t.state.channels[11].state = "playing";
    t.state.loopLength = LENGTH;

    // Reading it back is the check: the reader used to refuse more than eight.
    const project = t.readProject(t.encodeProjectBytes());
    assert.strictEqual(project.manifest.tracks.length, 12);
    assert.ok(project.manifest.tracks[11].audio, "the twelfth track lost its audio");
  },
});

tests.push({
  name: "tracks: the palette repeats once the tracks outnumber its colours",
  async fn() {
    const t = load({ sampleRate: RATE });
    await boot(t);
    while (t.state.trackCount < 10) t.addTrack();

    assert.strictEqual(t.trackHue(0), t.trackHue(8));
    assert.strictEqual(t.trackHue(1), t.trackHue(9));
    assert.notStrictEqual(t.trackHue(0), t.trackHue(1));
  },
});

tests.push({
  name: "tracks: the arrow keys move the selection and stay inside the list",
  async fn() {
    const t = load({ sampleRate: RATE });
    await boot(t);
    while (t.state.trackCount < 12) t.addTrack();
    t.selectTrack(0);

    t.moveSelection(1);
    t.moveSelection(1);
    assert.strictEqual(t.state.selected, 2);
    t.moveSelection(-1);
    assert.strictEqual(t.state.selected, 1);

    // Past either end the selection holds at the nearest track.
    t.moveSelection(-5);
    assert.strictEqual(t.state.selected, 0);
    t.selectTrack(11);
    t.moveSelection(1);
    assert.strictEqual(t.state.selected, 11);

    // A track beyond the number keys is still reachable.
    t.selectTrack(10);
    assert.strictEqual(t.state.selected, 10);
  },
});

tests.push({
  name: "tracks: a track added before the graph exists is created on boot",
  async fn() {
    const t = load({ sampleRate: RATE });
    t.addTrack();
    assert.strictEqual(t.state.trackCount, t.DEFAULT_TRACK_COUNT + 1);
    assert.strictEqual(t.state.channels.length, 0);

    await boot(t);
    assert.strictEqual(t.state.channels.length, t.state.trackCount);
    assert.strictEqual(t.state.channels[t.DEFAULT_TRACK_COUNT].index, t.DEFAULT_TRACK_COUNT);
  },
});

tests.push({
  name: "tracks: removing an empty track reindexes rows and levels",
  async fn() {
    const t = load({ sampleRate: RATE });
    await boot(t);
    const ch2 = t.state.channels[2];
    ch2.buffer = t.__ctx.createBuffer(1, LENGTH, RATE);
    ch2.state = "playing";
    t.toggleSeqRow(2);
    t.toggleSeqStep(2, 1);
    t.setVolume(2, 0.4);

    t.removeTrack(0);
    assert.strictEqual(t.state.trackCount, 3);
    assert.strictEqual(t.state.channels.length, 3);
    assert.strictEqual(t.state.channels[1], ch2);
    assert.strictEqual(ch2.index, 1);
    assert.strictEqual(t.state.volumes[1], 0.4);
    assert.ok(t.state.seqRows[1], "the row did not move with the track");
    assert.strictEqual(t.state.seqRows[1].steps[1], true);
    assert.strictEqual(t.state.seqRows[0], null);
    assert.strictEqual(t.state.seqRows.length, 3);
  },
});

tests.push({
  name: "tracks: a track with audio cannot be removed",
  async fn() {
    const t = load({ sampleRate: RATE });
    await boot(t);
    const ch = t.state.channels[0];
    ch.buffer = t.__ctx.createBuffer(1, LENGTH, RATE);
    ch.state = "playing";

    t.removeTrack(0);
    assert.strictEqual(t.state.trackCount, t.DEFAULT_TRACK_COUNT);
    assert.strictEqual(t.state.channels[0], ch);
  },
});

tests.push({
  name: "tracks: the last track cannot be removed",
  async fn() {
    const t = load({ sampleRate: RATE });
    await boot(t);
    while (t.state.trackCount > 1) t.removeTrack(t.state.trackCount - 1);
    assert.strictEqual(t.state.trackCount, 1);
    assert.strictEqual(t.state.channels.length, 1);

    t.removeTrack(0);
    assert.strictEqual(t.state.trackCount, 1);
    assert.strictEqual(t.state.channels.length, 1);
  },
});

module.exports = tests;
