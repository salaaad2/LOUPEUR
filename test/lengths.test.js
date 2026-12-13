"use strict";

// Tracks of more than one loop. A track lasts 1, 2, 4 or 8 loops: the take is
// that long, the buffer holds that many loops end to end, and the track
// repeats only as a whole.
//
// What has to stay right, and what these tests pin:
//
//   - a take armed for N loops captures N loops and commits N loops;
//   - the track keeps playing each loop where it was played (its phase);
//   - a take, an overdub and a resume land inside the buffer where they belong;
//   - on the sequencer a long track fills its slots together, fits inside the
//     row, and plays from its first sample on the slot its block starts on;
//   - the exports and the project file carry tracks of different lengths.

const assert = require("assert");
const { load, boot } = require("./harness");

const RATE = 48000;
const L = 48000;         // one loop is one second, so a loop is easy to read
const BLOCK = 128;

// A value as the test realm sees it. The app runs in its own context, so an
// array or object it hands back has that context's prototypes and does not
// compare as a deep equal of one made here.
const plain = (value) => JSON.parse(JSON.stringify(value));

// The last automation call of `type` on a param.
function last(param, type) {
  const calls = param.calls.filter((c) => c.type === type);
  return calls[calls.length - 1];
}

// A session in Free Mode on a one-second loop, with the transport running from
// t0 = 10. Free Mode lets a test set the loop length directly instead of
// deriving it from BPM and bars, and a t0 that is not zero is what a real
// session has: zero is the value a session that has never started holds. The
// clock starts at the origin, as it does the moment the transport starts.
async function session() {
  const t = load({ sampleRate: RATE });
  await boot(t);
  t.state.mode = "free";
  t.state.loopLength = L;
  t.state.transport = "running";
  t.state.t0 = 10;
  t.__ctx.__clock.now = 10;
  return t;
}

// A track of `loops` loops whose loops can be told apart: loop j is filled
// with (j + 1) / 10, so the first loop reads 0.1 and the second 0.2.
function longTrack(t, i, loops) {
  const ch = t.state.channels[i];
  const buffer = t.__ctx.createBuffer(1, loops * L, RATE);
  const data = buffer.getChannelData(0);
  for (let j = 0; j < loops; j++) data.fill((j + 1) / 10, j * L, (j + 1) * L);
  ch.buffer = buffer;
  ch.loops = loops;
  ch.state = "playing";
  return ch;
}

// Feeds the worklet blocks of a whole take, with the clock moving with them
// the way it does while a take records, and single-sample clicks where
// `clicks` (mic frames) say.
function feedTake(t, clicks) {
  const rec = t.pendingRecord;
  for (let frame = rec.startFramePredicted; frame < rec.stopFrame + BLOCK; frame += BLOCK) {
    const data = new Float32Array(BLOCK);
    for (const c of clicks) {
      if (c >= frame && c < frame + BLOCK) data[c - frame] = 1;
    }
    t.__ctx.__clock.now = frame / RATE;
    t.onCaptureFrame({ data: { frame, data } });
    if (!t.pendingRecord) break;
  }
}

// Every buffer source the context hands out from now on, in order.
function recordSources(t) {
  const made = [];
  const create = t.__ctx.createBufferSource;
  t.__ctx.createBufferSource = () => {
    const src = create();
    made.push(src);
    return src;
  };
  return made;
}

// Rebuilds a project container around a changed manifest. The audio offsets
// are relative to the first WAV, so moving the manifest does not move them.
function repack(bytes, mutate, version) {
  const view = new DataView(bytes);
  const jsonLength = view.getUint32(12, true);
  const manifest = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 16, jsonLength)));
  mutate(manifest);
  const json = new TextEncoder().encode(JSON.stringify(manifest));
  const payload = new Uint8Array(bytes, 16 + jsonLength);
  const out = new ArrayBuffer(16 + json.byteLength + payload.byteLength);
  const v = new DataView(out);
  new Uint8Array(out).set(new Uint8Array(bytes, 0, 8), 0);
  v.setUint32(8, version, true);
  v.setUint32(12, json.byteLength, true);
  new Uint8Array(out).set(json, 16);
  new Uint8Array(out).set(payload, 16 + json.byteLength);
  return out;
}

// A decoder for the harness: it reads the WAV header and hands back a silent
// buffer of the length the header says, which is all these tests read.
function stubDecoder(t) {
  t.__ctx.decodeAudioData = (data, done) => {
    const view = new DataView(data);
    const channels = view.getUint16(22, true);
    const frames = view.getUint32(40, true) / (channels * 2);
    done(t.__ctx.createBuffer(channels, frames, view.getUint32(24, true)));
  };
}

const tests = [];

// ---------------------------------------------------------------------------
// Recording

tests.push({
  name: "length: a take armed for two loops captures two loops and commits two loops",
  async fn() {
    const t = await session();
    const ch = t.state.channels[0];
    t.armTake(ch, 11, L, 2);
    const rec = t.pendingRecord;
    const seam = t.seamSamples(2 * L);

    // The window is the two loops plus the seam that folds into the head.
    assert.strictEqual(rec.loops, 2);
    assert.strictEqual(rec.lengthSamples, 2 * L + seam);

    // A click just after the start of the take, one on the loop boundary
    // inside it, and one on the last sample the track keeps. The very first
    // samples are where the seam folds in, so the first click sits past them.
    const head = rec.boundaryFrame + rec.shift;
    feedTake(t, [head + 1000, head + L, head + 2 * L - seam - 1]);

    assert.ok(ch.buffer, "the take never finished");
    assert.strictEqual(ch.buffer.length, 2 * L);
    assert.strictEqual(ch.loops, 2);
    assert.strictEqual(t.state.lengths[0], 2);
    const data = ch.buffer.getChannelData(0);
    assert.strictEqual(data[1000], 1, "the head of the take is not where it was played");
    assert.strictEqual(data[L], 1, "the second loop does not start one loop in");
    assert.strictEqual(data[2 * L - seam - 1], 1, "the tail of the take was cut");
  },
});

tests.push({
  name: "length: a take is still one loop when no length is given",
  async fn() {
    const t = await session();
    const ch = t.state.channels[0];
    t.armTake(ch, 11, L);
    const rec = t.pendingRecord;
    assert.strictEqual(rec.loops, 1);
    assert.strictEqual(rec.lengthSamples, L + t.seamSamples(L));
    feedTake(t, [rec.boundaryFrame + rec.shift + 1000]);
    assert.strictEqual(ch.buffer.length, L);
    assert.strictEqual(ch.loops, 1);
  },
});

// A track of two loops does not start on every loop, so where it starts has to
// be remembered: its first loop belongs on the loop of the grid the take began
// on, and its second on the one after. A take that began on loop 1 plays its
// first half on loops 1, 3, 5... and its second on 2, 4, 6...
tests.push({
  name: "length: a two-loop take keeps playing each half on the loop it was played on",
  async fn() {
    const t = await session();
    const ch = t.state.channels[0];
    // The take begins on loop 1 of the grid (t0 + 1 s).
    t.armTake(ch, 11, L, 2);
    feedTake(t, []);

    assert.strictEqual(ch.phase, 1, "the take forgot which loop it began on");
    // Loop 3 is where the take finishes, two loops after it began, and it is
    // an odd loop like the one the take began on: the first half belongs there.
    assert.strictEqual(t.loopOffset(ch, 13), 0);
    assert.strictEqual(t.loopOffset(ch, 14), L);
    assert.strictEqual(t.loopOffset(ch, 15), 0);
    assert.strictEqual(t.loopOffset(ch, 16), L);

    // The take is entered where the transport has got to, a moment after the
    // boundary of loop 3, so it starts in its first half, just past its head.
    const src = ch.source;
    assert.ok(src, "the committed take was never entered");
    const s = src.started[src.started.length - 1];
    const offset = Math.round(s.offset * RATE);
    assert.ok(offset >= 0 && offset < L, `the take was entered at ${offset}, not in its first half`);
  },
});

// A resume moves the grid's origin to the boundary it resumes on. What sounds
// at that boundary has to be what would have sounded without the stop.
tests.push({
  name: "length: a resume keeps a long track on the loop it would have played",
  async fn() {
    const t = await session();
    const ch = longTrack(t, 0, 2);
    ch.phase = 1;
    // Before any stop: loop 14 is even, so the track is in its second half.
    assert.strictEqual(t.loopOffset(ch, 14), L);

    t.stopTransport();
    // Resume on the boundary of loop 14, four loops after the origin at 10.
    t.startTransport(14);
    assert.strictEqual(ch.phase, 1);
    assert.strictEqual(t.loopOffset(ch, 14), L);
    assert.strictEqual(t.loopOffset(ch, 15), 0);
  },
});

tests.push({
  name: "length: a restart from the top starts every long track at its first sample",
  async fn() {
    const t = await session();
    const ch = longTrack(t, 0, 4);
    ch.phase = 3;
    t.stopTransport();
    // Not a boundary of the old grid: a restart from the top.
    t.startTransport(17.3);
    assert.strictEqual(ch.phase, 0);
    // Three tenths of a second in, the track is three tenths into its first loop.
    assert.strictEqual(t.loopOffset(ch, 17.6), Math.round(0.3 * RATE));
  },
});

// The layer of an overdub starts on a loop boundary. A long track can be
// part-way through its buffer on that boundary, and the layer was played over
// what was sounding, so it has to land at that position.
tests.push({
  name: "length: an overdub lands where the track was when the overdub started",
  async fn() {
    const t = await session();
    const ch = longTrack(t, 0, 2);
    ch.phase = 1;
    // Loop 14 is even: the track is in its second half. Loop 15 is odd.
    assert.strictEqual(t.overdubShift(ch, { startTime: 14 }), L);
    assert.strictEqual(t.overdubShift(ch, { startTime: 15 }), 0);

    const scratch = new Float32Array(2 * L);
    scratch[0] = 0.5;
    t.commitOverdub(ch, scratch, 2 * L, t.overdubShift(ch, { startTime: 14 }));
    const data = ch.buffer.getChannelData(0);
    assert.ok(Math.abs(data[0] - 0.1) < 1e-6, "the first loop was changed");
    assert.ok(Math.abs(data[L] - 0.7) < 1e-6, "the layer did not land in the second loop");

    // A track of one loop is never shifted.
    const one = longTrack(t, 1, 1);
    assert.strictEqual(t.overdubShift(one, { startTime: 14 }), 0);
  },
});

tests.push({
  name: "length: the Length control sets the take's length and only offers 1, 2, 4 and 8",
  async fn() {
    const t = await session();
    assert.deepStrictEqual(Array.from(t.LOOP_OPTIONS), [1, 2, 4, 8]);
    assert.strictEqual(t.trackLength(1), 1);

    t.setLength(1, 2);
    assert.strictEqual(t.trackLength(1), 2);
    t.setLength(1, 3);
    t.setLength(1, 0);
    assert.strictEqual(t.trackLength(1), 2, "a length that is not an option was taken");

    // The next take on that track lasts two loops.
    const ch = t.state.channels[1];
    await t.beginRecord(ch);
    const rec = t.pendingRecord;
    assert.ok(rec, "no take was armed");
    assert.strictEqual(rec.channel, ch);
    assert.strictEqual(rec.loops, 2);
    assert.strictEqual(rec.lengthSamples, 2 * L + t.seamSamples(2 * L));
  },
});

tests.push({
  name: "length: the length of a recorded track cannot be changed",
  async fn() {
    const t = await session();
    longTrack(t, 0, 1);
    t.setLength(0, 4);
    assert.strictEqual(t.trackLength(0), 1);
    assert.strictEqual(t.state.channels[0].loops, 1);
  },
});

tests.push({
  name: "length: a length that would run past the limit on a take is not offered",
  async fn() {
    const t = await session();
    // A loop of 100 s: eight of them is longer than the eight-minute limit.
    t.state.loopLength = 100 * RATE;
    assert.strictEqual(t.lengthFits(4), true);
    assert.strictEqual(t.lengthFits(8), false);

    t.setLength(0, 8);
    assert.strictEqual(t.trackLength(0), 1);
    t.setLength(0, 4);
    assert.strictEqual(t.trackLength(0), 4);
  },
});

tests.push({
  name: "length: the first Free Mode take is one loop, whatever the Length control says",
  async fn() {
    const t = load({ sampleRate: RATE });
    await boot(t);
    t.state.mode = "free";
    t.setLength(0, 4);
    await t.beginRecord(t.state.channels[0]);
    const rec = t.pendingRecord;
    assert.ok(rec.definesLoop, "the first take no longer defines the loop");
    assert.strictEqual(rec.loops, 1);
    assert.strictEqual(rec.lengthSamples, 0);
  },
});

// ---------------------------------------------------------------------------
// Blocks

tests.push({
  name: "blocks: the blocks of a row are read off its covered slots",
  async fn() {
    const t = load({ sampleRate: RATE });
    await boot(t);
    const row = (steps) => ({ steps });

    assert.deepStrictEqual(Array.from(t.rowBlocks(row([true, false, true, true, false]), 1)), [0, 2, 3]);
    assert.deepStrictEqual(Array.from(t.rowBlocks(row([true, true, true, true]), 2)), [0, 2]);
    assert.deepStrictEqual(Array.from(t.rowBlocks(row([false, false, true, true, false]), 2)), [2]);
    // A covered slot no block can reach is not the start of one.
    assert.deepStrictEqual(Array.from(t.rowBlocks(row([false, true, true, false, false, true]), 2)), [1]);

    assert.strictEqual(t.coveringBlock(row([false, true, true, false]), 2, 2), 1);
    assert.strictEqual(t.coveringBlock(row([false, true, true, false]), 2, 0), -1);
    assert.deepStrictEqual(Array.from(t.rowCoverage([1, 4], 2, 6)), [false, true, true, false, true, true]);
  },
});

tests.push({
  name: "blocks: placing a two-loop track fills two slots and clicking either empties both",
  async fn() {
    const t = await session();
    longTrack(t, 0, 2);
    t.state.playMode = "sequence";
    t.toggleSeqRow(0);

    t.toggleSeqStep(0, 1);
    assert.deepStrictEqual(Array.from(t.state.seqRows[0].steps), [false, true, true, false]);

    // A block has to fit inside the row.
    t.toggleSeqStep(0, 3);
    assert.deepStrictEqual(Array.from(t.state.seqRows[0].steps), [false, true, true, false]);
    let banner = t.__document.getElementById("banner").textContent;
    assert.ok(banner.includes("fit inside the row"), "the click was refused without saying why: " + banner);

    // Slot 0 is empty, but a block starting there would cover slot 1, which
    // the block already there holds.
    t.toggleSeqStep(0, 0);
    assert.deepStrictEqual(Array.from(t.state.seqRows[0].steps), [false, true, true, false]);
    banner = t.__document.getElementById("banner").textContent;
    assert.ok(banner.includes("already filled"), "the click was refused without saying why: " + banner);

    // Clicking either slot of a block removes the whole block.
    t.toggleSeqStep(0, 2);
    assert.deepStrictEqual(Array.from(t.state.seqRows[0].steps), [false, false, false, false]);
    t.toggleSeqStep(0, 0);
    assert.deepStrictEqual(Array.from(t.state.seqRows[0].steps), [true, true, false, false]);
    t.toggleSeqStep(0, 1);
    assert.deepStrictEqual(Array.from(t.state.seqRows[0].steps), [false, false, false, false]);
  },
});

tests.push({
  name: "blocks: a track longer than the pattern cannot be placed",
  async fn() {
    const t = await session();
    longTrack(t, 0, 8);
    t.state.playMode = "sequence";
    t.toggleSeqRow(0);
    for (let s = 0; s < 4; s++) t.toggleSeqStep(0, s);
    assert.deepStrictEqual(Array.from(t.state.seqRows[0].steps), [false, false, false, false]);
    assert.ok(t.__document.getElementById("banner").textContent.includes("Raise Slots"));
  },
});

tests.push({
  name: "blocks: the slots of a block are marked as joined, and the last of a block as its end",
  async fn() {
    const t = await session();
    longTrack(t, 0, 2);
    t.state.playMode = "sequence";
    t.toggleSeqRow(0);
    t.toggleSeqStep(0, 1);

    assert.deepStrictEqual(plain(t.seqSlotMarks(0)), [
      { on: false, blk: false, end: false },
      { on: true, blk: true, end: false },
      { on: true, blk: true, end: true },
      { on: false, blk: false, end: false },
    ]);
  },
});

tests.push({
  name: "blocks: shrinking the pattern drops the blocks that no longer fit, whole",
  async fn() {
    const t = await session();
    longTrack(t, 0, 2);
    t.setSeqSteps(8);
    t.toggleSeqRow(0);
    t.toggleSeqStep(0, 1);
    t.toggleSeqStep(0, 6);
    assert.deepStrictEqual(
      Array.from(t.state.seqRows[0].steps),
      [false, true, true, false, false, false, true, true]
    );

    t.setSeqSteps(4);
    // The block on slots 7 and 8 is gone, and so are the slots it covered.
    assert.deepStrictEqual(Array.from(t.state.seqRows[0].steps), [false, true, true, false]);
  },
});

// ---------------------------------------------------------------------------
// Playback under the sequencer

// A block plays the track from its first sample on the slot it starts on,
// whichever slot that is. A source that has been running since the top of the
// pattern is somewhere else in the buffer by then, so it is replaced there.
tests.push({
  name: "sequencer: a long track starts from its first sample on the slot its block starts on",
  async fn() {
    const t = await session();
    const ch = longTrack(t, 0, 2);
    t.state.playMode = "sequence";
    t.toggleSeqRow(0);
    t.toggleSeqStep(0, 1);
    const made = recordSources(t);
    t.startTransport(10);

    // Entered at the top of the pattern, where the row has it silent.
    assert.strictEqual(made.length, 1);
    assert.deepStrictEqual(made[0].started, [{ when: 10, offset: 0 }]);

    // The scheduler brings the boundary the block begins on into its lookahead
    // and replaces the source there, at the first sample of the track.
    t.__ctx.__clock.now = 10.95;
    t.scheduleAhead();
    assert.strictEqual(made.length, 2);
    assert.deepStrictEqual(made[1].started, [{ when: 11, offset: 0 }]);
    assert.strictEqual(ch.source, made[1]);
    // The source now starts on the odd slots, where its block begins. That is
    // the source's phase: the track keeps the one it was recorded with.
    assert.strictEqual(ch.sourcePhase, 1);
    assert.strictEqual(ch.phase, 0);

    // On through the block (slots 1 and 2) and past it (slot 3): the source
    // is where the row needs it at each boundary, so none is replaced.
    t.__ctx.__clock.now = 11.95;
    t.scheduleAhead();
    t.__ctx.__clock.now = 12.95;
    t.scheduleAhead();
    assert.strictEqual(made.length, 2);
  },
});

tests.push({
  name: "sequencer: a block that follows another one directly carries on in the same source",
  async fn() {
    const t = await session();
    longTrack(t, 0, 2);
    t.state.playMode = "sequence";
    t.toggleSeqRow(0);
    // Two blocks, side by side: slots 0-1 and 2-3.
    for (const s of [0, 2]) t.toggleSeqStep(0, s);
    const made = recordSources(t);
    t.startTransport(10);
    t.__ctx.__clock.now = 11.95;
    t.scheduleAhead();

    // One source, started at the top: at slot 2 it is back at its first sample.
    assert.strictEqual(made.length, 1);
    assert.deepStrictEqual(made[0].started, [{ when: 10, offset: 0 }]);
  },
});

tests.push({
  name: "sequencer: where a block has the track at a time inside it",
  async fn() {
    const t = await session();
    const ch = longTrack(t, 0, 2);
    t.state.playMode = "sequence";
    t.toggleSeqRow(0);
    t.toggleSeqStep(0, 1);
    const at = (when) => t.seqSourceOffset(ch, when + 10);

    // Silent before its block and after it.
    assert.strictEqual(at(0.5), null);
    assert.strictEqual(at(3.5), null);
    // At the start of its block, part-way into its first loop, and one loop in.
    assert.strictEqual(at(1), 0);
    assert.strictEqual(at(1.5), Math.round(0.5 * RATE));
    assert.strictEqual(at(2), L);
    // The pattern repeats: the same block on the next pass.
    assert.strictEqual(at(5), 0);
  },
});

// A track that is sounding when the playback mode changes, or when a slot is
// filled inside the block it completes, is somewhere its row does not want
// it. It is moved at once, and the gate dips while it moves.
tests.push({
  name: "sequencer: switching to SEQUENCE inside a block moves the track to where the block has it",
  async fn() {
    const t = await session();
    const ch = longTrack(t, 0, 2);
    // Recorded so that its first half sounds on the odd loops of the grid.
    ch.phase = 1;
    t.state.seqRows[0] = { steps: [true, true, false, false] };
    const made = recordSources(t);
    t.startTransport(10);

    // In LOOP mode the track plays its second half over loop 10, an even loop.
    assert.strictEqual(t.loopOffset(ch, 10.5), Math.round(1.5 * RATE));

    t.__ctx.__clock.now = 10.5;
    t.setPlayMode("sequence");
    assert.strictEqual(made.length, 2);
    // Just after the click the track plays from part-way through its first
    // half, as far in as the transport is into the block.
    const swapAt = 10.5 + t.RAMP_SECONDS / 2;
    const s = made[1].started[0];
    assert.strictEqual(s.when, swapAt);
    assert.strictEqual(Math.round(s.offset * RATE), Math.round((swapAt - 10) * RATE));
    assert.strictEqual(ch.sourcePhase, 0);
    // The track itself still belongs where it was recorded.
    assert.strictEqual(ch.phase, 1);

    // The gate faded out to the move and back in after it.
    const ramps = ch.seqGain.gain.calls.filter((c) => c.type === "ramp");
    assert.ok(ramps.some((c) => c.value === 0 && c.time === swapAt), "no fade out around the move");
    assert.ok(ramps.some((c) => c.value === 1 && c.time === swapAt + t.RAMP_SECONDS), "no fade back in");
  },
});

// Under the sequencer a long track starts where its block says. That must not
// become where it starts in LOOP mode: two long tracks recorded against each
// other have to sit together again the way they were played.
tests.push({
  name: "sequencer: back in LOOP mode a long track returns to where it was recorded",
  async fn() {
    const t = await session();
    const ch = longTrack(t, 0, 2);
    ch.phase = 1;
    t.state.seqRows[0] = { steps: [true, true, false, false] };
    const made = recordSources(t);
    t.startTransport(10);

    t.__ctx.__clock.now = 10.5;
    t.setPlayMode("sequence");
    assert.strictEqual(ch.sourcePhase, 0);

    // Half a second into loop 11, an odd loop: the track's first half belongs
    // there, half a second in.
    t.__ctx.__clock.now = 11.5;
    t.setPlayMode("loop");
    assert.strictEqual(made.length, 3);
    const backAt = 11.5 + t.RAMP_SECONDS / 2;
    const s = made[2].started[0];
    assert.strictEqual(s.when, backAt);
    assert.strictEqual(Math.round(s.offset * RATE), Math.round((backAt - 11) * RATE));
    assert.strictEqual(ch.sourcePhase, 1);
    assert.strictEqual(t.sourceOffset(ch, 12), L);
  },
});

tests.push({
  name: "sequencer: filling a slot inside the block it completes moves the track at once",
  async fn() {
    const t = await session();
    const ch = longTrack(t, 0, 2);
    t.state.playMode = "sequence";
    t.toggleSeqRow(0);
    const made = recordSources(t);
    t.startTransport(10);
    assert.deepStrictEqual(made[0].started, [{ when: 10, offset: 0 }]);

    // The transport is half a second into slot 1. Filling it makes a block
    // over slots 1 and 2, which began half a second ago.
    t.__ctx.__clock.now = 11.5;
    t.toggleSeqStep(0, 1);
    assert.strictEqual(made.length, 2);
    const s = made[1].started[0];
    assert.strictEqual(s.when, 11.5 + t.RAMP_SECONDS / 2);
    assert.strictEqual(Math.round(s.offset * RATE), Math.round((s.when - 11) * RATE));
  },
});

// ---------------------------------------------------------------------------
// Exports

// The scheduler, driven the way the app drives it: one tick every 25 ms across
// three passes of the pattern, with the row changed under the transport on the
// way. At every tick, wherever the row has the track sounding, the source that
// is sounding has to be at the exact position the row calls for.
tests.push({
  name: "sequencer: across three passes a long track is always where its row has it",
  async fn() {
    const t = await session();
    // Every source from the outset: setting the track's phase by hand under a
    // running transport is itself a move the app makes.
    const made = recordSources(t);
    const ch = longTrack(t, 0, 2);
    t.setSeqSteps(8);
    t.state.playMode = "sequence";
    t.toggleSeqRow(0);
    // Blocks on slots 0-1, 3-4 and 6-7. Each one begins on the other loop of
    // the grid from the one before it, so the track has to be started again at
    // every one of them.
    t.state.seqRows[0] = { steps: [true, true, false, true, true, false, true, true] };
    t.startTransport(10);

    const len = 2 * L;
    // Where the source has the track at `now`. A source that starts within the
    // next few milliseconds of a tick is counted: those are the moves the gate
    // is already fading down for.
    const sounding = (now) => {
      let current = null;
      for (const src of made) {
        const start = src.started[0];
        if (start && start.when <= now + 0.0051) current = start;
      }
      assert.ok(current, `nothing is sounding at ${now}`);
      return Math.round((current.offset + (now - current.when)) * RATE);
    };

    for (let tick = 0; tick <= 3 * 8 * 40; tick++) {
      const now = 10 + tick * 0.025;
      t.__ctx.__clock.now = now;

      // Half a second into slot 3: a block over slots 5 and 6 would overlap
      // the one on 6 and 7, and is refused.
      if (tick === 140) t.toggleSeqStep(0, 5);
      // Half a second into slot 7: the block on 6 and 7 goes.
      if (tick === 300) t.toggleSeqStep(0, 7);
      // On the second pass, half a second into slot 2: the block on 3 and 4 goes.
      if (tick === 420) t.toggleSeqStep(0, 3);
      // Half a second into slot 3, on the pass after it was removed: it comes
      // back while the transport is already inside it.
      if (tick === 460) t.toggleSeqStep(0, 3);

      t.scheduleAhead();

      if (!t.channelAudible(ch, now)) continue;
      const want = t.seqSourceOffset(ch, now);
      const have = sounding(now);
      const gap = Math.abs(have - want) % len;
      assert.ok(
        Math.min(gap, len - gap) <= 2,
        `at ${now.toFixed(3)} s the track sounds at ${have} and the row wants ${want}`
      );
    }

    // The row ended up with the first block and the one on 3 and 4.
    assert.deepStrictEqual(
      Array.from(t.state.seqRows[0].steps),
      [true, true, false, true, true, false, false, false]
    );
    // The last edit put a block under a transport that was already inside it,
    // so the track was moved part-way into its buffer rather than started.
    const moved = made.filter((src) => src.started[0] && src.started[0].offset > 0);
    assert.strictEqual(moved.length, 1, "no source was ever started part-way into the track");
    assert.ok(Math.abs(moved[0].started[0].offset - 0.505) < 1e-6);
  },
});

tests.push({
  name: "exports: the mix and the stems are as long as the longest track",
  async fn() {
    const t = await session();
    const one = longTrack(t, 0, 1);
    const four = longTrack(t, 1, 4);
    const two = longTrack(t, 2, 2);
    two.muted = true;

    // A muted track is not in the mix, so it does not lengthen the mix.
    const heard = t.state.channels.filter((c) => c.buffer && !c.muted);
    assert.strictEqual(t.mixFrames(heard), 4 * L);
    assert.strictEqual(t.mixFrames([one]), L);

    // A stem is written for a muted track too, at the length of the mix.
    assert.strictEqual(t.stemFrames(), 4 * L);
    one.muted = true;
    four.muted = true;
    assert.strictEqual(t.stemFrames(), 4 * L);

    const saved = [];
    t.download = (blob, name) => saved.push({ blob, name });
    await t.exportStems();
    assert.deepStrictEqual(saved.map((f) => f.name), ["track1.wav", "track2.wav", "track3.wav"]);
  },
});

tests.push({
  name: "exports: every stem is written at the length of the mix",
  async fn() {
    const t = load({ sampleRate: RATE });
    await boot(t);
    t.state.mode = "free";
    t.state.loopLength = 4800;
    longTrack(t, 0, 1);
    longTrack(t, 1, 2);

    let sizes = [];
    t.__sandbox.Blob = function (parts) { sizes.push(parts[0].byteLength); };
    t.download = () => {};
    await t.exportStems();

    // Every file is as long as the two-loop track, the longest one.
    const frames = 2 * L;
    assert.deepStrictEqual(sizes, [44 + frames * 2 * 2, 44 + frames * 2 * 2]);
  },
});

tests.push({
  name: "exports: the mix starts each track where LOOP mode has it at the top of the loop",
  async fn() {
    const t = await session();
    const ch = longTrack(t, 0, 2);
    assert.deepStrictEqual(plain(t.mixEntries(ch)), [{ at: 0, offset: 0 }]);
    // A track that plays its second half on the loop the mix starts from.
    ch.phase = 1;
    assert.deepStrictEqual(plain(t.mixEntries(ch)), [{ at: 0, offset: 1 }]);
  },
});

tests.push({
  name: "exports: the sequence export starts a long track on each run of its slots",
  async fn() {
    const t = await session();
    const ch = longTrack(t, 0, 2);
    // One block on slots 1-2 and one on 5-6 of an eight-slot pattern.
    t.setSeqSteps(8);
    t.state.seqRows[0] = { steps: [false, true, true, false, false, true, true, false] };
    assert.deepStrictEqual(plain(t.sequenceEntries(ch)), [{ at: 1, offset: 0 }, { at: 5, offset: 0 }]);

    // Two blocks side by side are one run.
    t.state.seqRows[0] = { steps: [true, true, true, true, false, false, false, false] };
    assert.deepStrictEqual(plain(t.sequenceEntries(ch)), [{ at: 0, offset: 0 }]);
  },
});

// ---------------------------------------------------------------------------
// Projects

tests.push({
  name: "projects: a long track survives a round trip with its length and its blocks",
  async fn() {
    const t = await session();
    const one = longTrack(t, 0, 1);
    const two = longTrack(t, 1, 2);
    t.setLength(2, 4);
    t.toggleSeqRow(1);
    t.toggleSeqStep(1, 1);

    const bytes = t.encodeProjectBytes();
    const project = t.readProject(bytes);
    assert.strictEqual(project.manifest.version, t.PROJECT_VERSION);
    assert.deepStrictEqual(project.manifest.tracks.map((tr) => tr.loops), [1, 2, 4, 1]);
    assert.deepStrictEqual(Array.from(project.manifest.sequencer.rows[1].steps), [false, true, true, false]);

    // Decoding checks every track against the loop times the loops it says it lasts.
    stubDecoder(t);
    const { decoded, loopLength } = await t.decodeProjectTracks(project);
    assert.strictEqual(loopLength, L);
    assert.strictEqual(decoded[0].length, L);
    assert.strictEqual(decoded[1].length, 2 * L);

    // Loading it back restores the lengths, and the loop is still one loop.
    t.applyProject(
      project.manifest,
      [t.__ctx.createBuffer(1, L, RATE), t.__ctx.createBuffer(1, 2 * L, RATE), null, null]
    );
    assert.strictEqual(t.state.loopLength, L);
    assert.deepStrictEqual(Array.from(t.state.channels, (c) => c.loops), [1, 2, 1, 1]);
    assert.deepStrictEqual(Array.from(t.state.lengths), [1, 2, 4, 1]);
    assert.deepStrictEqual(Array.from(t.state.seqRows[1].steps), [false, true, true, false]);
  },
});

tests.push({
  name: "projects: a track that is not the length it says it lasts is refused",
  async fn() {
    const t = await session();
    longTrack(t, 0, 1);
    longTrack(t, 1, 2);

    // The second track holds two loops but says it lasts one.
    const bytes = repack(t.encodeProjectBytes(), (m) => { m.tracks[1].loops = 1; }, t.PROJECT_VERSION);
    stubDecoder(t);
    await assert.rejects(
      () => t.decodeProjectTracks(t.readProject(bytes)),
      /not the loop it was saved as/i
    );

    // A length that is not one of the options is refused before any decoding.
    const odd = repack(t.encodeProjectBytes(), (m) => { m.tracks[1].loops = 3; }, t.PROJECT_VERSION);
    assert.throws(() => t.readProject(odd), /invalid track length/i);
  },
});

tests.push({
  name: "projects: a covered slot loads with the whole block it belongs to",
  async fn() {
    const t = await session();
    longTrack(t, 0, 2);
    t.toggleSeqRow(0);
    // Slots 0-1 as a block, then slot 2 on its own. The app never writes such a
    // row: a two-loop track fills slots in pairs. Read as blocks, slot 2 can
    // only be the start of one, so the slot after it is filled with it.
    t.state.seqRows[0] = { steps: [true, true, true, false] };
    const project = t.readProject(t.encodeProjectBytes());
    assert.deepStrictEqual(Array.from(project.manifest.sequencer.rows[0].steps), [true, true, true, true]);

    // A slot no block can start or reach is dropped.
    t.state.seqRows[0] = { steps: [true, true, false, true] };
    const stray = t.readProject(t.encodeProjectBytes());
    assert.deepStrictEqual(Array.from(stray.manifest.sequencer.rows[0].steps), [true, true, false, false]);
  },
});

// Version 1 files were written before a track could be longer than one loop,
// so they say nothing about length. They open as they always have.
tests.push({
  name: "projects: a version 1 file opens with every track one loop long",
  async fn() {
    const t = await session();
    longTrack(t, 0, 1);
    longTrack(t, 2, 1);
    t.toggleSeqRow(2);
    t.toggleSeqStep(2, 0);

    const old = repack(
      t.encodeProjectBytes(),
      (m) => {
        m.version = 1;
        for (const tr of m.tracks) delete tr.loops;
      },
      1
    );
    const project = t.readProject(old);
    assert.deepStrictEqual(project.manifest.tracks.map((tr) => tr.loops), [1, 1, 1, 1]);
    assert.deepStrictEqual(Array.from(project.manifest.sequencer.rows[2].steps), [true, false, false, false]);
  },
});

tests.push({
  name: "projects: a file from a newer version is still refused",
  async fn() {
    const t = await session();
    longTrack(t, 0, 1);
    const bytes = repack(t.encodeProjectBytes(), () => {}, t.PROJECT_VERSION + 1);
    assert.throws(() => t.readProject(bytes), /newer version/i);
  },
});

// ---------------------------------------------------------------------------
// Clearing

tests.push({
  name: "length: clearing a one-loop track leaves the loop it was recorded against",
  async fn() {
    const t = await session();
    longTrack(t, 0, 1);
    longTrack(t, 1, 2);

    // The loop is not the length of the track that is left, which lasts two of them.
    t.clearChannel(t.state.channels[0]);
    assert.strictEqual(t.state.loopLength, L);

    t.clearChannel(t.state.channels[1]);
    assert.strictEqual(t.state.loopLength, 0);
  },
});

module.exports = tests;
