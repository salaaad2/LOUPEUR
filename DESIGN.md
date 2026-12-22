# Design invariants

`README.md` covers what the app does and how to run it. This file covers only
the decisions that are easy to undo by accident, each with the failure it
prevents. If you change one of these, change the reasoning here too.

## Time is measured in samples

Loop length, capture windows and offsets are integer samples. Seconds are
derived for display only. Never convert seconds to samples at playback time.

`loopSamples()` is the musical grid: `bars × 4 × (60/BPM) × sampleRate`. In Free
Mode it returns the length the first take defined.

## The grid is never shortened by the seam

Every take is captured `seamSamples(L)` (8 ms) **longer** than the loop.
`foldSeam()` crossfades that extra tail into the head and returns exactly `L`
samples, so the loop point is continuous in value and no audio is lost.

Do not subtract the seam from the grid. Doing so makes the loop 8 ms short of
the bar grid and cuts the tail of the last beat on every pass. At 100 BPM / 4
bars the loop must be 9.600 s (460800 samples at 48 kHz), not 9.592 s.

The fold weights are **linear**, not equal-power. Both halves are the same
signal, so the weights must sum to 1; equal-power weights sum to 1.41 at the
midpoint and put a 20% amplitude bump on every sustained note at the loop point.

## An imported WAV is the loop, untouched

A WAV may be imported only while the app holds no material: `importBlocked()` is
true if any channel has a buffer, a take is live, or the transport runs. Once a
loop exists, a second import would have to match it, so the simple rule is that
the file starts the session.

An imported file is **one loop**. It is the loop, so it cannot also be several
of them: a track that lasts two or four loops is made by recording it.

The decoded buffer's **exact** sample count becomes `state.loopLength`, and the
app is put in Free Mode. Tempo Lock's length is derived from
`bars × 4 × (60/BPM) × sampleRate`; routing an import through that grid would
trim or pad every file that is not exactly a whole number of bars, which is not
what "the loop fits the file" means. The BPM the user enters is stored in
`state.bpm` and drives the click and later takes; it never changes the imported
length. A later BPM change does not move the loop either, because Free Mode owns
the length.

The file is not seam-folded, faded, trimmed or padded. `foldSeam()` exists for
takes that were captured with an extra tail; an imported file is assumed to be
authored as a loop, and crossfading it would alter the material.

Mono stays mono and stereo stays stereo (channels above two are ignored). The
buffer is copied at `ctx.sampleRate` because `decodeAudioData` has already
resampled it. `commitOverdub()` preserves `old.numberOfChannels` and sums the
mono overdub into every channel, so the first overdub on an imported stereo
track does not silently drop its right channel. The waveform envelope takes the
peak across channels for the same reason: a hard-panned mix still draws a wave.

The import button is disabled by `render()` whenever `canImport()` is false;
`importDecodedBuffer()` repeats the guard because a test or a shortcut can reach
it directly. Clearing the last track drops `loopLength` and makes import
available again.

`state.freshLoop` is set by an import and cleared by `startTransport()`. The
first Space after an import starts at `now`, not at `nextBoundaryTime()`: a
stopped transport still holds the previous `t0`, and the next multiple of a
long imported loop can be most of a loop away. Waiting there is indistinguishable
from a broken import.

Import also sets `state.playMode` to `"loop"`. A fresh track has no sequencer
row, so SEQUENCE would gate it off; the user can switch back after copying it to
the grid.

## A project is one self-contained file

A `.loupeur` project is a dependency-free binary container:

```
0..7    "LOUPEURP"
8..11   uint32 LE format version
12..15  uint32 LE manifest length
16..    UTF-8 JSON manifest
..      one 16-bit WAV per non-empty track
```

The manifest carries the persistent GUI: BPM, bars, Free/Tempo mode, click
settings, reverb, master, LOOP/SEQUENCE, slot count, loop-pattern, selected
track, track count, per-track volume/mute/layers/length, the sequencer rows and
the loop length. It does **not** carry the microphone, the per-device latency
calibration, the transport position, the phase of a track or the waveform
envelopes: those belong to the machine, are derived, or start again from the
top on load.

There is no upper bound on the track count. The file may hold as many tracks
as it carries WAVs for.

The format version is 2. It added how many loops each track lasts (`loops` on
every track). A version 1 file, written before a track could be longer than
one loop, still opens: it says nothing about length, so every track in it is
one loop. A file from a newer version is refused, which is what keeps an
older copy of the app from opening a version 2 file as though every long
track in it were one loop.

Audio is encoded with `encodeWavBytes()`, the same 16-bit PCM the exports use,
and decoded with `decodeAudioData()`. The project is therefore playable at the
current AudioContext rate: a 48 kHz project opened at 44.1 kHz is resampled by
the decoder, and every track is resampled the same way. The `encoding` field is
per track so a later version can add float or compressed payloads without
changing the container.

`readProject()` validates the header, version, manifest, audio
offsets/lengths, sequencer arrays and every numeric range **before** decoding
anything. `applyProject()` then builds the new channel graph before retiring the
old one. A malformed or truncated file must leave the current session intact:
that is the reason both steps are separated from `loadProjectFile()`'s file read.

Tracks in one file may have different lengths, so the loop is never read off
the tracks. It is the manifest's, and `decodeProjectTracks()` checks each
track on its own: it has to be as long as the loop times the number of loops
it says it lasts. Reading the loop off the first track would make the loop
four times too long in a session whose first track lasts four loops.

A loaded project is stopped and has `state.freshLoop = true`, so the first Space
starts it immediately. If the manifest says Tempo Lock but the decoded loop
length no longer equals `bars × 4 × (60/BPM) × sampleRate`, the project loads in
Free Mode instead. Loading must not let a stale grid redefine the loop under the
audio.

Saving and loading are disabled while a take is live, calibration/import/export
is running, or the other project operation is in flight. The Project buttons are
the only writers of the `.loupeur` format; the export buttons still render the
live mix, not the project file.

## Offsets are taken against the buffer, and from the track's phase

`loopOffset()` reduces modulo `ch.buffer.length`, the only length the source
actually loops on, and it counts from the track's phase, not from `t0` alone.
The waveform playhead measures the same way, so it sits where the audio is.

A track of several loops does not start on every loop, so where its first
sample falls has to be remembered. `ch.phase` is the loop of the grid, counted
in loops from `t0`, that the buffer's first sample plays on. A 2-loop track
whose take began on the second loop of the grid plays its first half on the odd
loops and its second half on the even ones.

There are two phases, because under the sequencer a long track does not play
from where it was recorded. Its block plays it from the first sample on
whichever slot the block starts on, so its source starts on another loop of the
grid.

- `ch.phase` is the track's own: where LOOP mode has it, which is where it was
  recorded. `takePhase()` sets it when the take commits, and apart from
  `rebasePhases()` nothing changes it.
- `ch.sourcePhase` is the source's: where the source that is running or queued
  has put the track's first sample. `scheduleChannel()` is the only writer. It
  records the phase of every source it starts, however the offset was chosen.

`sourceMismatch()` compares where the source will be with where the mode needs
the track, and `refreshSeqGates()` moves the source wherever the two differ.
That is what puts a long track back where it was recorded when the playback
mode returns to LOOP. Without it a visit to the sequencer would leave two long
tracks sitting against each other differently from how they were played, and
nothing would put them right: Export Mix would follow.

`rebasePhases()` moves every phase when the transport starts, because starting
the transport moves `t0`:

- onto a boundary of the old grid, which is what a resume is: each phase moves
  by the number of loops the origin moved, so every track sounds as it would
  have without the stop;
- onto an arbitrary time, a restart from the top: every phase becomes zero, so
  every track starts from its own first sample.

A wrong phase is silent. The halves of a long track swap, and they swap again
on every stop and resume, with nothing in the UI to say why.

## `loopOffset()` returns samples; `start()` wants seconds

`scheduleChannel()` is the only caller of `AudioBufferSourceNode.start()`, and it
divides the offset by `ctx.sampleRate`. Nothing else may convert.

Passing the sample count straight through is silent and expensive. The number is
thousands of seconds, far past the buffer duration, and the API clamps it to the
end of the buffer: the source starts at its head at `when` instead of at the
phase `when` represents. Every track entered mid-loop then landed
`(when − t0) mod L` late — 330 ms for a take that had just committed — and stayed
there, because a looping source is never re-scheduled. The metronome is scheduled
directly on the grid, so it stayed correct, which is what made the error look
like "the playback is shifted" rather than "the capture is shifted": a track
recorded from the metronome landed on the beat, and a track recorded from another
track's playback landed late by the same amount.

## A committed take is entered at the loop position the transport reached

`finishCapture()` enters every take through `schedulePending()`, which starts it
at `max(now, t0)` with the offset the transport has already reached.

It must not start it at `rec.startTime`. That boundary is always in the past by
the time the take commits: the window opens at `boundary + shift` and runs the
take, the seam and `CAPTURE_SLACK`, so `finishCapture` fires
`shift + L + seam + CAPTURE_SLACK` after the boundary. `start(rec.startTime, 0)`
clamps to "now" and plays the buffer from its head at whatever phase the loop
happens to be at, so the take lands `shift + seam + CAPTURE_SLACK` late — and
stays there, because a looping source is never re-scheduled. That is the "track
2 is late, track 1 is fine" report: track 1 had been re-entered by a stop/start
in the meantime, and only the freshly committed take carried the error.

Waiting for the *next* boundary instead would be exact but skips up to a whole
loop of silence — the "full loop of silence after punch-out" symptom. Entering
at the current position is what a stop/start and an overdub already do, so all
three agree.

For a track of several loops the loop position includes its phase.
`takePhase()` sets the phase as the take commits: the loop of the grid the take
began on, counted from `t0`. A take that began on loop 1 plays its first sample
on loops 1, 3, 5, and is entered that way. Deriving the phase from the entry
instead would keep whatever phase the track had before it had a buffer, which
is always zero.

## A looping source is never re-scheduled

`scheduleAhead()` skips channels that already have a source. A source with
`loop = true` loops on its own; restarting it at every boundary cuts the take
and re-enters it at the wrong offset. `scheduleChannel` clears `ch.source` in
`onended`, so a source that stopped on its own is treated as pending again.

The one exception is a track of several loops in SEQUENCE mode. Its block plays
it from the first sample on whichever slot the block starts on, and a source
that has been running since an earlier slot is somewhere else in the buffer by
then. `seqRestartAt()` replaces the source at a loop boundary, but only where
the row needs the track somewhere it is not: `sourceMismatch()` compares
where the source will be at that boundary with where its block has it. Where
the slot before the block is covered too, the source is already back at its
first sample and is left alone, so a row that is filled end to end is one
unbroken source.

When the row or the playback mode changes while the transport is running, a
long track's source can be somewhere the mode does not want it: inside a
sequencer block whose start it missed, or still where a block left it after
the return to LOOP mode. The source is moved at once rather than at the next
boundary, or the track would play the wrong part of itself until then. That
move is a jump in audio that is sounding, so `refreshSeqGates()` fades the gate
down and back up around it.

## The sequencer is a gate, not a second clock

A slot is one full loop, so the step is `floor((now − t0) / L) mod state.seqSteps`.
There is no second timer: the grid is read off the transport clock, which is the
only clock the audio is scheduled on. A separate interval would drift against
the loop, and the drift would be audible as a track entering a few milliseconds
late on every pass.

The gate is a `seqGain` node in front of the channel gain:

```
buffer → BufferSource → seqGain (sequencer) → gain (mute × volume) → dry/reverb
```

It is a **third, independent factor**, not a third term in `channelTarget()`.
Folding it into the channel gain would have made "the channel gain is mute times
volume" false, and the level tests exist to keep that true. The gate is ramped
with the same hold-then-ramp shape as `rampChannelGain`, so a slot change is a
10 ms fade rather than a click.

The gate is re-evaluated at every loop boundary by `scheduleAhead()`, which
already walks the boundaries for the sources: one `rampSeqGain` per track per
boundary, in SEQUENCE mode only, and for a track of several loops one
`seqRestartAt` beside it.

`channelAudible()` is the single place that decides what a mode means:

- LOOP: every track, every loop. The grid is inert.
- SEQUENCE: a track with no row is silent; a track with a row is heard on the
  slots it has filled.
- A stopped transport answers true. Nothing is playing, so the gate only has to
  be right once the transport starts, and `startTransport()` re-applies it
  against the new `t0`. Reading a stale `t0` would gate a track off before the
  first boundary.

`seqStepIndex()` clamps at zero before wrapping. A time before `t0` is a
negative step, and `-1 % 4` is `-1`, which would read as the last slot instead
of the first.

Two things about that clock are easy to get wrong, and both were audible as a
track playing on the wrong slot:

- A boundary is `t0 + n·L`, and floating point can leave `(when − t0) / L` a
  hair below `n`. A plain floor then reads the previous slot at the boundary,
  which is a whole slot of the wrong gate. `seqStepAt()` adds a `1e-9` epsilon,
  far below one sample and far above the rounding error.
- The gate has two writers: `scheduleAhead()` queues the next boundary, and
  `refreshSeqGates()` re-applies the current slot when the mode, a slot, a row
  or a take changes. A `cancelScheduledValues(now)` in the second writer wipes
  the boundary the first one queued, and `nextBoundaryIndex` has already moved
  past it, so nothing puts it back. `refreshSeqGates()` therefore re-schedules
  the next boundary in the same pass, and `rampSeqGain()` cancels from the
  boundary rather than from `now`, so an immediate ramp survives.

A pattern that does not loop ends at `t0 + seqSteps·L`. The gate has already
ramped every track to silence at that boundary, so `stopTransport()` cannot cut
a tail; it only releases the sources.

The row is a **view** of the track, not a copy of its samples. An overdub is
heard through the row without copying again, and `clearChannel()` drops the row
with the track. A snapshot would go stale the moment the track was overdubbed,
and nothing in the UI would say so.

A track of one loop fills one slot per click. A track of `loops` loops fills
`loops` slots at once: one **block**, which plays the track from its first
sample on the slot the block starts on. `toggleSeqStep()` fills the clicked slot
and the ones after it, and empties the whole block whichever of its slots is
clicked. A block has to fit inside the row and cannot overlap another. A click
that would break either rule is refused with a message that says why, and
nothing is left half filled: a half block would play part of a track and then
stop.

The row stores only which slots are covered (`row.steps`). That is all the gate
asks on every boundary, and it is the shape a row has always had. The blocks
are read back off it with `rowBlocks()`, in one pass from the left: the
leftmost covered slot that no block has reached yet has to start one, because a
block that started earlier would cover the slot before it, and that slot is
empty. So one array serves tracks of every length.

A row is rebuilt from its blocks whenever it or the pattern gets shorter
(`setSeqSteps()`, `normalizeProjectManifest()`). A block that no longer fits is
dropped whole, and the slots it covered are freed. A row is never left holding
a covered slot that no block can cover: the gate would open for a slot that the
track has no way to play.

Recording is a LOOP mode action. A take recorded in SEQUENCE mode would be
silent until it was copied to the grid, which reads as a broken take, so the
button is disabled and `onPrimary()` refuses the `R` shortcut too.

## The grid shows only the tracks in the sequence

A track appears in the grid exactly when `state.seqRows[i]` exists. COPY TO SEQ
creates the row; clearing the track drops it. Do not list tracks that are not
in the sequence: the grid is the arrangement, not a picker, and a greyed-out
row is a row the user cannot edit.

Every visible row is a track in the sequence and is washed with its hue, even
in empty slots. The grid is one table: `.seq-ruler` and every `.seq-row` share
`--seq-label-w` and `--seq-cols`, and the cells share their borders. A track of
several loops is a contiguous band: the block cells drop the border between
them, while the last cell keeps the edge so the next block starts on a line. Do
not go back to per-cell gaps or wrapped rows; both break the column alignment
and the block reading.

The playhead is read off the same transport clock as `seqStepIndex()`. The
integer part selects the column to tint; the fraction positions
`.seq-playhead` through `--pos`, so the line is sub-slot accurate. It is hidden
when the transport is stopped and in LOOP mode. The status pill reads PLAYING
only in SEQUENCE while the transport runs, PAUSED when SEQUENCE is stopped, and
INACTIVE in LOOP mode; the play button still controls the global transport in
either mode.

A user pause is a **real pause**, not a hard stop. `toggleTransport()` records
the paused transport position and loop length, and resumes by moving `t0` back
by that position with `keepPhases` so the grid and every track continue where
they stopped. A hard stop (mode switch, project load, pattern end, or a stop
during a live take) clears the pause and starts on the next boundary as before.
Do not resume a pause by waiting for the next boundary: a playhead that sits
still for a full loop after PLAY reads as a bug.

## Capture is anchored to a predicted frame, not the first block

`armCapture` stores `startFramePredicted = round(startTime × sampleRate)`, shifted
**forward** by the capture shift. `onCaptureFrame` drops blocks that end at or
before it, and the take is anchored to `startFramePredicted` itself:

```js
rec.startFrame = rec.startFramePredicted;
```

The worklet delivers blocks on its own schedule, so the first block that
overlaps the window almost always starts *after* the prediction. Anchoring to
that block instead would discard the latency correction and slide the whole
take, and `endFrame` with it. The samples between the prediction and the first
block stay zero, which is correct: they are the audio the window was opened for.

The worklet stamps a block with the render frame it was processed at, but the
samples inside it were captured earlier. A sound the player meant for render
frame `f` is therefore stamped at `f + shift`, where `shift` is the whole round
trip. The window opens at `boundary + shift`, so the audio of the boundary is
scratch index 0. Opening it at `boundary - shift` instead put the take
`2 * shift` late, which is why a calibrated offset had no audible effect. The
shift is applied to the **window**, not the buffer, so the loop length, the seam
fold and the boundary alignment are untouched. `startFrame` and `lastFrame` are
therefore already mic frames: do not subtract the latency a second time.

**Both sides matter.** An earlier version of this file claimed `outputLatency`
cancels out because the click and the recorded audio share the render clock.
That is wrong. The click is *scheduled* on the render clock but *heard*
`outputLatency` later, so the player plays `outputLatency` late, and the take
lands that much late. `captureShift()` is the one place that number comes from:

```js
function captureShift() {
  return Math.max(0, offsetFor(state.micId));
}
```

A measured round trip wins over the estimate, because the estimate cannot see
buffering the browser does not report: a phone used as a mic over ADB, a
Bluetooth bridge, a virtual loopback. Those add tens to hundreds of
milliseconds that no API exposes. The estimate is a lower bound.

## The shift is measured, not guessed

The estimate above is a lower bound, and a lower bound is not a fix: a take that
lands 500 ms late is still 500 ms late if the correction only removes 49 ms of
it. So the shift is measured, per device, by a loopback calibration.

`calibrate()` plays five 2 kHz, 10 ms bursts straight to `ctx.destination` -- not
through the master gain or the reverb, which would colour them -- and records the
mic into one window that covers all five. Each burst gets its own search window,
`CAL_MARGIN` before it was scheduled and `CAL_MAX_DELAY` after, so a burst that
comes back late is still inside its own window and cannot be confused with the
next one. The measurement is the index of the highest short-window energy in
that window: the round trip, output latency plus air plus input latency, all of
it.

Energy, not the first crossing. A single stray sample cannot win a window, and
the energy window is shorter than the burst, so the peak is its onset.

Five bursts, not one, and the median of the five with values far from it
dropped. A single measurement cannot tell a late block from a late room; the
robust estimate can.

A window with nothing above `CAL_MIN_AMPLITUDE` resolves to `null`, never to
zero. A silent room must not be stored as "this device has no latency".

`calibration` is a module-level variable that owns the mic while it runs:
`onCaptureFrame` hands every block to `onCalibrationFrame` and returns, so a
measurement can never be spliced into a take that happens to be open.

### One offset, and calibration is the only writer

There is exactly one number per device, stored under `loupeur.offset.v1` and
read by `offsetFor()`. Calibration writes it and `captureShift()` reads it.
`render()` shows it in the readout next to the Latency label, and the help line
under it says whether it is measured or still the estimate.

The number is **not** editable. It is a measurement of the device, not a
preference: a hand-set value is a guess the user has no way to verify, and the
only thing that can produce a correct one is playing a burst and hearing it
back. The readout exists so the measurement is visible, not so it can be
overridden.

An earlier version kept two numbers: a measured round trip and a separate manual
offset added on top. That was wrong for a reason that has nothing to do with
arithmetic. The slider showed only the manual half, so after a calibration it
still read 0 while a hidden value did the work. The user could not tell whether
calibration had done anything, could not see what was in force, and had no way
to know whether the number applied to the first take or only later ones. A
control that does not show the value it controls is worse than no control.

The offset applies to **every** take on **every** track, including the first
one. It is a property of the input device, not of the take: `armCapture` reads
it when the window opens, and every window opens through `armCapture`.

`captureShift()` clamps the result at zero: a negative shift would open the
window after the boundary and lose the head of the take.

`finishCapture` also logs `[loupeur] take offset: … ms` for every take that
started on a boundary, so a wrong shift is visible in the console without
exporting a WAV and measuring it in an editor.

## The window is the take plus slack

`cap = take + CAPTURE_SLACK`. Without the slack the last wanted sample sits at
the final element of the buffer, so the block that carries it is also the block
that fills the buffer, and any rounding or late delivery cuts the tail.

The take closes at `stopFrame`, the end of the window, not at `endFrame`, the
end of the wanted samples. The block carrying the last wanted sample has to be
written before the take commits. The check is against the block's own end:

```js
const blockEnd = frame + data.length;
if (blockEnd >= rec.stopFrame) { finishCapture(); return; }
```

Testing the clamped write bound instead (`to = min(blockEnd, endFrame)`) can
never fire: past `endFrame` every block clamps to the same value, so the take
never closes at all. That was a real bug, caught by the tail tests.

`take` is computed once in `finishCapture` and used by the length, the Free Mode
validation and the slice. It is not re-derived from the frames at each site.

## ARMED is driven by the clock, not by audio

`promoteArmed()` flips `armed → recording` when `ctx.currentTime` reaches the
punch-in time, on its own 25 ms timer. It does not run from `scheduleAhead`,
because an armed take must still promote if the transport is stopped underneath
it. Keying off the first captured block would flip the label a few milliseconds
late and make the state invisible.

## A take of known length is drawn as a timeline

When `rec.lengthSamples` is set (Tempo Lock, overdub), `drawEnvelopeTimeline`
maps the canvas to the take length: bucket `b` sits at `(b * per - origin) / length`
of the width, so the wave grows left to right and the part not yet recorded
stays empty.

`origin` is the **scratch index** the take starts at, not a mic frame: `0` once
the anchor is resolved, `shift` before that. The audio is written at
`micFrame - rec.startFrame`, so the display and the audio share one origin. An
earlier version passed `rec.shift` and multiplied it by the take scale, mixing
two frame spaces; the waveform then disagreed with the audio by exactly the
amount the anchor moved.

The canvas spans the take, not the window. The window carries `CAPTURE_SLACK`
samples past the end of the take, and drawing those would squeeze the take into
the left of the picture.

The envelope is a fixed grid over the whole scratch buffer, so a bucket is
`scratch.length / WAVE_BUCKETS` samples wide and a sample lands somewhere inside
its bucket. That bucket width is the resolution of the display; the display test
allows half a bucket, not an absolute tolerance.

Stretching the captured fraction to full width instead re-scaled the whole
picture on every block, which read as peaks arriving from the right and
compressing the space.

The first Free Mode take has no length until punch-out, so it keeps the stretch:
its scratch buffer is the full 8-minute maximum, and drawing all of it would
shrink the picture to a sliver at the left edge.

## The live envelope is a fixed grid over the scratch buffer

`liveEnv` has `WAVE_BUCKETS` buckets spanning the whole scratch buffer, and
`onCaptureFrame` updates only the buckets the incoming block covers. Cost is
O(block) per block.

Do not rescale the envelope to the captured length on every block. That version
rescanned the entire take each time, which is quadratic: a 2-minute take cost
~11M operations per 128-sample block, on the main thread, every ~2.7 ms. It
glitches capture, which is the one failure this app cannot tolerate.

`drawWave` draws the live envelope through `drawEnvelopeTimeline` when the take
length is known, and through the stretched `filled / scratch.length` fraction
otherwise. Never draw the whole envelope stretched: in Free Mode the scratch
buffer is the full 8-minute maximum, which shrinks the picture to a sliver at the
left edge.

## A track lasts a whole number of loops

A track lasts 1, 2, 4 or 8 loops (`LOOP_OPTIONS`), chosen with the Length
control on its tile before recording.

**Powers of two, not any whole number.** By the time the longest track has
played once, every shorter one has played a whole number of times. So Export
Mix can be exactly that long and end cleanly for every track at once, and a
long track always meets the start of the pattern. A 3-loop track beside a
2-loop one would need a mix six loops long. The cost is that a form such as 12
bars over 4-bar loops is not one track; it is three placements of a 4-bar
track.

**The length is chosen before the take, not by stopping it.** A take has always
stopped by itself after a fixed length, and it still does: it records exactly
the loops asked for. Stopping a take by hand would leave a partial loop at the
end that has to be either rounded up, as silence, or dropped.

The control is disabled once the track holds audio, and shows the length the
track was recorded at. Changing a recorded track's length is not a feature: see
the deliberate non-features below.

The first Free Mode take is one loop whatever the control says, because its
length is what defines the loop. Until a loop exists in Free Mode the control
offers only that.

`lengthFits()` keeps a length that would run past the limit on a take (eight
minutes) from being offered or recorded. Eight loops of a long loop can run
past it.

## One buffer per channel, replaced at the boundary

A channel holds a single `AudioBuffer` of exactly `ch.loops` loops end to end:
one loop unless the take was recorded with a longer Length. An overdub records
into a scratch buffer; at the next boundary the scratch is summed into a **copy**
of the channel buffer and the copy replaces it. Buffers are never mutated while a
source is playing them. The consequence — an overdub is audible one boundary
after punch-out — is accepted.

The seam is folded at the end of the track, not at the end of each loop inside
it. The loops inside a track were recorded in one go and are continuous; the
track repeats only as a whole, so the end of the track is the only loop point
it has.

An overdub covers the whole track. Its first sample belongs on the loop boundary
the overdub started on, and a track of several loops can be part-way through its
buffer on that boundary. `overdubShift()` gives that position, and
`commitOverdub()` sums the layer in from there. The layer was played over what
was sounding at the time, so it has to land where the track was. Summing it in
from index 0 would put it a whole loop out in a track that was in its second
half.

## State

`state.loopLength` is what marks "a loop exists", in both modes. It is set by the
first take in either mode and dropped when the last track is cleared. In Tempo
Lock the grid is derived from BPM and bars, but the flag still has to follow the
buffers or the next record press arms against a loop with nothing in it.

It is the length of **one** loop, and it is never read off a track's buffer,
because a track may last several loops. In Free Mode, when tracks are cleared,
it is the length of a remaining track divided by the number of loops that track
lasts.

`state.playMode` is the playback mode, not the recording mode: `"loop"` or
`"sequence"`. `state.seqSteps` is the pattern length: 4, 8, 16 or 32 slots, one
full loop each. `state.seqRows` is a sparse array indexed by track, holding
`{ steps }` for a copied track and `null` for one that was never copied. It is
indexed by track rather than kept as a list so the gate lookup is one array
index, and so a row cannot outlive the track it belongs to.

`state.trackCount` is the number of tracks, and it has no cap: "+ Add track"
never switches off. `state.channels`, `state.volumes`, `state.lengths` and
`state.seqRows` are parallel arrays indexed by track position. `state.lengths[i]`
is how many loops the next take on track `i` lasts; once the track holds audio,
`ch.loops` is its length and `state.lengths[i]` follows it.

Each track is drawn in one of eight hues, which repeat from the ninth track on.
The hue is set from `trackHue()` on the tile and on the sequencer row when they
are built, not in a stylesheet rule per track: a list with no end cannot have a
rule for every member.

`pendingRecord.definesLoop` is true only for the first Free Mode take, which
defines the loop length instead of matching it. `isLockedTake()` is the single
place that decides whether a take can be punched out; `render()` and `punchOut()`
both use it so they cannot disagree.

## Track indices are positions, not identities

Adding a track appends to all four parallel arrays. Removing an empty track
splices all four and rewrites `ch.index` for every channel after the gap. The
gate, the level, the row and the stem name are all looked up by that index, so a
removal that skips the rewrite makes the gate read the next track's row and the
volume slider write the next track's level.

A track that holds audio is never removed: the UI disables the control and
`removeTrack()` refuses. The last remaining track is kept for the same reason the
app always has at least one record target.

## The channel gain is mute times volume

`channelTarget()` is the only place the two per-track levels are combined:
`muted ? 0 : state.volumes[index]`. `toggleMute()` and `setVolume()` both write
the gain through `rampChannelGain()`, so the latch and the slider cannot
disagree about what the gain should be.

They land at different times on purpose. A mute waits for the next loop
boundary, because it is a performance move: the track has to drop in and out on
the beat. The volume slider lands immediately, because it is a mix move, and a
slider that waits a whole loop reads as broken. `ch.muteAt` remembers a mute
that is still waiting, so a volume move during the wait is scheduled on the same
boundary instead of cancelling it and muting early.

`state.volumes` is indexed by track and lives in `state`, not on the channel,
because the slider has to work before the audio graph exists: the channels are
created in `initAudio()`, and a level set before the first record would
otherwise be lost while the slider still showed it.

`exportMix()` applies the same number through a gain node per track. An export
that ignored the sliders would not be the mix the user hears.

## Export Mix is as long as the longest track

`mixFrames()` is the length of the longest of the tracks in the mix. The shorter
tracks repeat underneath until it ends, and because the lengths are powers of
two every track has then played a whole number of times. A long track cut off
after one loop would lose most of what was recorded on it.

`mixEntries()` starts each track where LOOP mode has it at the top of the loop,
phase included, so the file is what LOOP mode plays from a loop boundary.
Starting every track from its first sample instead would be a different mix
from the one in the room whenever a long track was recorded beginning on a
later loop of the grid.

A muted track is not in the mix, so it does not lengthen the mix.

## A stem is the mix, one track at a time

`renderChannels()` builds the export graph and is the only place it is built. It
renders the frame count it is given, and decides where each track's source
starts and from which position of its buffer. `exportMix()` hands it every
unmuted track; `exportStems()` hands it one track at a time; `exportSequence()`
hands it the tracks with filled rows and a gate schedule. A stem therefore
carries the same per-track level, reverb send and master as the mix, and the
stems sum to the mix when nothing is muted.

Every stem is also as long as the mix (`stemFrames()`), with the track repeated
if it is shorter, so that stays true when the tracks have different lengths.
A muted track still gets a stem, so when every track is muted the longest one
sets the length.

Mute is not applied to a stem. It is a performance state, not part of the
material: a track that is muted right now still holds a take worth exporting,
and the file is the take.

`stemFiles()` numbers by track index, not by position in the list. Clearing
track 2 must not renumber track 3: `track3.wav` is the third track whether or
not the second one exists.

The folder write is the File System Access API. Firefox and Safari have no
`showDirectoryPicker`, and Brave ships it turned off, so a missing picker is not
a reason to refuse: `downloadStems()` writes the same files through the existing
download path, and the banner names the Brave flag so the folder path can be
recovered. The names and the numbering are identical either way, which is what
makes the fallback a fallback and not a second feature.

The checkbox is the trigger, not a mode: it opens the picker, writes the files
and unchecks itself, so a second export is one click away and a cancelled picker
leaves nothing behind. `exportingStems` keeps `render()` from re-enabling the
box while the writes are in flight.

## The sequence export is one pass of the gate

`exportSequence()` renders `state.seqSteps × L` frames, one pass of the pattern.
A gain node in front of the level applies the row's covered slots, using the
same slot length as the live sequencer. The gate holds through runs and ramps
only when the value changes, so a filled run is continuous.

`sequenceEntries()` starts one source on each run of covered slots, from the
first sample of the track. A run begins where a block begins, and the blocks
that follow it directly carry on from there, so one source plays the whole
run: the same rule the live sequencer follows in `seqRestartAt()`. The sources
loop rather than run out at the end of the track, so that a run ends under the
gate's fade. A source that ran out would stop dead on the last sample of the
track.

Mute is applied like Export Mix; stems still ignore it. The reverb tail is
rendered and trimmed exactly like Export Mix, so the file ends at the pattern
boundary.

`Loop pattern` is a playback setting: the export always contains one pass, not a
fixed number of repeats. A track with no row, an all-empty row, or a muted track
is not in the file.

## Signal graph

```
mic → AudioWorklet capture → ring buffer → track buffers (never to destination)

track buffer → BufferSource → seqGain (sequencer) → channel Gain (mute × volume) ─┐
                                                                                 ├→ master Gain → dry ──────────────┐
click synth ─────────────────────────────────────────────────────────────────────┤                                  ├→ destination
                                                                                 └→ reverb send → convolver → wet ─┘
```

The click enters after the channel gains and before master, so it is audible but
never recorded or exported. Reverb ON/OFF is a 20 ms wet/dry crossfade, not a
node disconnect, so toggling never clicks.

## Deliberate non-features

- **No `ScriptProcessorNode` fallback.** A main-thread fallback glitches under UI
  load, which is the one failure this app cannot tolerate. Without AudioWorklet
  the app shows a banner and disables recording.
- **No live monitoring.** The mic is not routed to the destination.
- **No stretching or padding.** A later Free Mode take must match `L` within
  50 ms or it is rejected.
- **No BPM quantisation of imports.** An imported WAV's exact duration is the
  loop; the BPM prompt only configures the click and later takes.
- **No compressed project container.** A project is the versioned header, JSON
  manifest and 16-bit WAV payloads; adding ZIP/FLAC would mean a dependency or a
  second parser for no gain at loop-length sizes.
- **No punch-out of a fixed-length take.** A later Free Mode track and an overdub
  both run to the end of the track.
- **No looping sequence export.** `Export Sequence` renders one pass of the
  pattern. `Loop pattern` is a playback setting; the file is the arrangement.
- **No length other than 1, 2, 4 and 8.** Powers of two keep every long track
  aligned with the pattern and with every shorter track, and keep Export Mix as
  long as the longest track. A whole number of any size would need a common
  multiple for the mix and a numeric control in place of four buttons.
- **No changing a recorded track's length.** A track lasts what it was recorded
  at. Repeating or trimming a take afterwards would be a second way for a
  track to come about, with its own rules for the seam, the overdub and the
  phase. To change a length, record the track again.
- **No importing a WAV as several loops.** An imported file is one loop: it is
  the loop.
