// pf-host's JSON-lines protocol against its null device (no audio I/O, internal clock, test tones): part of npm test.
// Skipped when pf-host isn't built (npm run native:build); the plug-in parts are skipped when TONE3000 (or any other
// VST3 effect) isn't installed.
const test = require('node:test');
const assert = require('node:assert');
const { spawn, execFileSync } = require('child_process');
const { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, 'engine/build/out/pf-host_artefacts/Release', process.platform === 'win32' ? 'pf-host.exe' : 'pf-host');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function start() {
  const p = spawn(EXE, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map(), events = [], eventWaiters = [];
  let id = 0, buf = '', pcm = [];
  p.stdout.on('data', (d) => pcm.push(d));
  p.stderr.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      let m;
      try { m = JSON.parse(buf.slice(0, i)); } catch { continue; }
      if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
      else if (m.event) { events.push(m); eventWaiters.splice(0).forEach((f) => f()); }
    }
  });
  const send = (cmd, args = {}) => new Promise((resolve, reject) => {
    const n = ++id;
    waiting.set(n, resolve);
    p.stdin.write(JSON.stringify({ id: n, cmd, ...args }) + '\n');
    setTimeout(() => reject(new Error(`no reply to ${cmd}`)), 15000);
  });
  const event = async (name) => {
    for (const t = Date.now(); Date.now() - t < 10000;) {
      const e = events.find((x) => x.event === name);
      if (e) { events.splice(events.indexOf(e), 1); return e; }
      await new Promise((r) => { eventWaiters.push(r); setTimeout(r, 200); });
    }
    throw new Error(`no ${name} event`);
  };
  const takePcm = () => { const b = Buffer.concat(pcm); pcm = []; return b; };
  const feed = async (ms) => { takePcm(); await sleep(ms); return takePcm(); };
  // the next event after the one under way (older ones are dropped): it covers only what happened from now on
  const fresh = async (name) => { for (let i; (i = events.findIndex((x) => x.event === name)) >= 0;) events.splice(i, 1); await event(name); return event(name); };
  return { p, send, event, takePcm, feed, fresh };
}

// a channel of the 16-bit PCM (4 channels: bus 0 L R, bus 1 L R) as numbers
const side = (b, c) => Array.from({ length: Math.floor(b.length / 8) }, (_, i) => b.readInt16LE(i * 8 + c * 2));
// its frequency, from rising zero crossings (the null device's inputs 1 and 2 are 110 and 220 Hz)
const hz = (x) => { let n = 0; for (let i = 1; i < x.length; i++) if (x[i - 1] < 0 && x[i] >= 0) n++; return Math.round((n * 48000) / x.length / 10) * 10; };
// a mono 16-bit WAV at `rate` with a full-scale-ish click every `every` samples
function clickWav(file, rate, seconds, every) {
  const n = rate * seconds, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i += every) b.writeInt16LE(29000, 44 + i * 2);
  writeFileSync(file, b);
}
// where the clicks land in a channel: local peaks well above the test tone (min 12000 in 16-bit, 0.35 in float)
const clicks = (x, min = 12000) => x.reduce((a, v, i) => (v > min && v >= (x[i - 1] ?? 0) && v > (x[i + 1] ?? 0) && (!a.length || i - a.at(-1) > 100) ? [...a, i] : a), []);
// a 32-bit float WAV (a take pf-host wrote) as one Float32Array per channel
function readWav(file) {
  const b = readFileSync(file);
  let ch = 0, bits = 0, data;
  for (let o = 12; o + 8 <= b.length; o += 8 + b.readUInt32LE(o + 4) + (b.readUInt32LE(o + 4) & 1)) {
    const id = b.toString('ascii', o, o + 4);
    if (id === 'fmt ') { ch = b.readUInt16LE(o + 10); bits = b.readUInt16LE(o + 22); }
    if (id === 'data') data = b.subarray(o + 8, o + 8 + b.readUInt32LE(o + 4));
  }
  assert.strictEqual(bits, 32, `${file}: a float WAV`);
  const frames = data.length / 4 / ch;
  return Array.from({ length: ch }, (_, c) => Float32Array.from({ length: frames }, (_, i) => data.readFloatLE((i * ch + c) * 4)));
}
// where sounds start after 2000 quiet samples (the metronome's clicks start at full level)
const onsets = (x, thr) => { const a = []; let quiet = Infinity; for (let i = 0; i < x.length; i++) { if (Math.abs(x[i]) > thr) { if (quiet > 2000) a.push(i); quiet = 0; } else quiet++; } return a; };
// a take's clicks as timeline positions: file sample offset + k plays at start + k
// a take that isn't a loop take is one clip: its one pass
const one = (take) => { assert.strictEqual(take.passes.length, 1, JSON.stringify(take)); return take.passes[0]; };
const takeClicks = (take, ch = 0) => { const c = one(take); return clicks(readWav(take.file)[ch], 0.35).map((k) => c.start + k - c.in); };

test('pf-host protocol on the null device', { skip: !existsSync(EXE) && 'pf-host not built (npm run native:build)' }, async (t) => {
  const h = start();
  t.after(() => h.p.kill());
  const ready = await h.event('ready');
  assert.match(ready.version, /^\d+\.\d+\.\d+$/);

  const list = await h.send('list');
  assert.ok(list.ok && list.types.some((x) => x.type === 'null'), 'null device listed');

  assert.strictEqual((await h.send('open', { type: 'null', rate: 44100 })).ok, false, 'only 48 kHz');
  const open = await h.send('open', { type: 'null', buffer: 64 });
  assert.ok(open.ok, open.error);
  assert.strictEqual(open.rate, 48000);
  assert.strictEqual(open.buffer, 64);
  assert.ok(open.roundTripMs > 0);
  assert.deepStrictEqual([open.inputNames.length, open.outputNames.length], [4, 4], 'the null device has 4 inputs and 4 outputs');

  await t.test('PCM flows: 16-bit 4 channels (two stereo buses) 48 kHz, input 1 (110 Hz) on both sides of bus 0, bus 1 silent', async () => {
    const b = await h.feed(1000);
    const frames = b.length / 8;
    assert.ok(side(b, 2).every((v) => v === 0) && side(b, 3).every((v) => v === 0), 'no bus-1 strip: bus 1 is silence');
    assert.ok(frames > 48000 * 0.6 && frames < 48000 * 1.4, `${frames} frames in 1 s`);
    assert.deepStrictEqual([hz(side(b, 0)), hz(side(b, 1))], [110, 110]);
    const stats = await h.event('stats');
    assert.ok(stats.callbacks > 500 && stats.open && stats.dropouts === 0, JSON.stringify(stats));
  });

  await t.test('routing: a mono input on both sides, a stereo pair kept stereo, monitoring on the chosen output pair', async () => {
    assert.ok((await h.send('route', { inputs: [1], outputs: [0] })).ok);
    let b = await h.feed(500);
    assert.deepStrictEqual([hz(side(b, 0)), hz(side(b, 1))], [220, 220], 'input 2 alone');
    assert.ok((await h.send('route', { inputs: [0, 1], outputs: [2] })).ok);
    assert.ok((await h.send('monitor', { on: true })).ok);
    b = await h.feed(500);
    assert.deepStrictEqual([hz(side(b, 0)), hz(side(b, 1))], [110, 220], 'inputs 1 + 2 as a stereo pair');
    const { outPeaks } = await h.fresh('stats');
    assert.ok(outPeaks[0] === 0 && outPeaks[1] === 0 && outPeaks[2] > 0.01 && outPeaks[3] > 0.01, `monitor on outputs 3 + 4 only: ${outPeaks}`);
    assert.ok((await h.send('monitor', { on: false })).ok);
    assert.strictEqual((await h.send('route', { inputs: [99] })).ok, false, 'no such channel');
    assert.ok((await h.send('route', { inputs: [0], outputs: [0] })).ok);
  });

  await t.test('monitor and bad input', async () => {
    const bad = await h.send('nope');
    assert.strictEqual(bad.ok, false);
    h.p.stdin.write('not json\n');
    assert.ok((await h.send('stats')).ok, 'still answering after a bad line');
  });

  await t.test('backing track: mixed into the feed, clicks exactly on time (48 kHz as is, 44.1 kHz resampled), never on the outputs while monitoring is off, transport', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-track-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    clickWav(path.join(dir, 'a.wav'), 48000, 3, 4800);
    clickWav(path.join(dir, 'b.wav'), 44100, 3, 4410);
    assert.strictEqual((await h.send('track', { load: path.join(dir, 'nope.wav') })).ok, false, 'a missing file is refused');
    for (const f of ['a.wav', 'b.wav']) {
      const loaded = await h.send('track', { load: path.join(dir, f), volume: 1, loop: true, seek: 0 });
      assert.ok(loaded.ok && loaded.name === f && Math.abs(loaded.dur - 3) < 0.01 && !loaded.playing, JSON.stringify(loaded));
      assert.ok((await h.send('track', { play: true })).ok);
      const b = await h.feed(1500);
      const at = clicks(side(b, 0));
      const gaps = at.slice(1).map((v, i) => v - at[i]);
      assert.ok(gaps.length >= 8 && gaps.every((g) => Math.abs(g - 4800) <= (f === 'a.wav' ? 0 : 1)), `${f}: clicks every 4800 samples in the feed: ${gaps}`);
      assert.deepStrictEqual(clicks(side(b, 1)), at, 'same on both sides');
      const ev = await h.event('track');
      assert.ok(ev.playing && ev.pos > 0 && ev.loop && Math.abs(ev.syncMs - 128 / 48) < 0.01, JSON.stringify(ev));
      const { outPeaks } = await h.fresh('stats');
      assert.ok(outPeaks.every((x) => x === 0), `monitoring off: exact silence on every output: ${outPeaks}`);
    }
    const paused = await h.send('track', { play: false, seek: 2.5, loop: false });
    assert.ok(!paused.playing && Math.abs(paused.pos - 2.5) < 0.05 && !paused.loop, JSON.stringify(paused));
    await sleep(200); // what was already on its way
    assert.strictEqual(clicks(side(await h.feed(300), 0)).length, 0, 'paused: no track');
    await h.send('track', { play: true });
    await sleep(800);
    assert.strictEqual((await h.send('track', {})).playing, false, 'stops at the end without loop');
    assert.ok((await h.send('track', { unload: true })).ok);
    assert.strictEqual((await h.send('track', {})).ok, false, 'unloaded');
  });

  await t.test('backing track in sync for friends: the feed delays it by the round trip, so a player in time with it lines up exactly', async () => {
    // inputs 3 + 4 are outputs 1 + 2 back after in + out latency (128 samples): the "guitar" plays the track exactly as heard
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-sync-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    clickWav(path.join(dir, 'c.wav'), 48000, 3, 4800);
    assert.ok((await h.send('route', { inputs: [2, 3], outputs: [0, 1] })).ok);
    assert.ok((await h.send('monitor', { on: true, guitar: false })).ok, 'track only: the guitar is not on the outputs (no loop)');
    assert.ok((await h.send('track', { load: path.join(dir, 'c.wav'), volume: 0.5, loop: true, seek: 0, play: true })).ok);
    await sleep(300);
    const b = await h.feed(1500);
    const x = side(b, 0), at = clicks(x);
    const gaps = at.slice(1).map((v, i) => v - at[i]);
    assert.ok(gaps.length >= 8 && gaps.every((g) => g === 4800), `one click every 4800 samples, not two 128 apart: ${gaps}`);
    assert.ok(at.every((i) => x[i] > 27000), `each click is the track and the played-back track summed: ${at.map((i) => x[i])}`);
    const stats = await h.fresh('stats');
    assert.strictEqual(stats.trackDelaySamples, 128, 'delayed by the null device\'s in + out latency');
    assert.ok(stats.outPeaks[0] > 0.4 && stats.outPeaks[2] === 0, `the track on the monitor outputs, not delayed there: ${stats.outPeaks}`);
    await h.send('track', { unload: true });
    await h.send('monitor', { on: false });
    assert.ok((await h.send('route', { inputs: [0], outputs: [0, 1] })).ok);
  });

  await t.test('jam room: the timeline plays, and a take recorded to it lands sample-accurately (a take of a take too, a 44.1 kHz clip, punch in)', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-jam-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const f = (n) => path.join(dir, n);
    clickWav(f('a.wav'), 48000, 3, 4800);
    clickWav(f('c.wav'), 44100, 3, 4410);
    const onA = (p) => (p - 2400) % 4800 === 0; // where a.wav's clicks are on the timeline
    // a take: armed, recorded from `pos` for `ms`, stopped
    const take = async (arm, pos, ms) => {
      assert.ok((await h.send('jam.arm', arm)).ok);
      assert.ok((await h.send('jam.seek', { pos })).ok);
      const rec = await h.send('jam.record', { on: true });
      assert.ok(rec.ok && rec.recording && rec.playing, JSON.stringify(rec));
      await sleep(ms);
      assert.ok((await h.send('jam.stop')).ok);
      const done = await h.event('take.done');
      t.diagnostic(`take ${path.basename(done.file)}: ${JSON.stringify(done.passes)}, underruns ${done.underruns}`);
      assert.strictEqual(done.dropped, 0, 'nothing dropped on the way to disk');
      return done;
    };

    assert.strictEqual((await h.send('jam.load', { tracks: [{ clips: [{ file: f('nope.wav'), start: 0 }] }] })).ok, false, 'a missing file is refused');
    assert.strictEqual((await h.send('jam.load', { tracks: [{ clips: [{ file: 'a.wav', start: 0 }] }] })).ok, false, 'a relative path is refused');
    assert.strictEqual((await h.send('jam.record', { on: true })).ok, false, 'nothing armed');
    // track 1: a.wav from 2400 (a click every 4800); track 2: c.wav, 44.1 kHz, its first 0.1 s skipped, from 7000 (muted for now)
    const loaded = await h.send('jam.load', { tracks: [{ clips: [{ file: f('a.wav'), start: 2400 }] }, { mute: true, clips: [{ file: f('c.wav'), start: 7000, in: 4800 }] }] });
    assert.ok(loaded.ok && loaded.tracks === 2 && !loaded.playing, JSON.stringify(loaded));
    // the player plays exactly what they hear: the timeline on outputs 1 + 2 comes back on inputs 3 + 4 after 128 samples
    assert.ok((await h.send('route', { inputs: [2, 3], outputs: [0, 1] })).ok);
    assert.ok((await h.send('monitor', { on: true, guitar: false })).ok);

    const t1 = await take({ file: f('take1.flac'), dry: f('dry1.wav') }, 24000, 1500);
    assert.deepStrictEqual([one(t1).start, one(t1).in, t1.latencySamples], [24000 - 128, 0, 128], 'placed one round trip before where it was recorded');
    assert.ok(one(t1).length > 48000, JSON.stringify(t1));
    assert.deepStrictEqual(t1.dry.passes, t1.passes);
    assert.ok(t1.file === f('take1.flac') && existsSync(t1.file) && !existsSync(f('take1.flac.wav')), 'recorded as WAV, converted to FLAC, the WAV gone');
    const dry = readWav(t1.dry.file);
    assert.strictEqual(dry.length, 2, 'a stereo input pair: a stereo dry take');
    const hits = takeClicks(t1.dry);
    assert.ok(hits.length >= 8 && hits.every(onA), `every click of the take on the timeline's: ${hits}`);
    assert.deepStrictEqual(takeClicks(t1.dry, 1), hits, 'both sides');

    // another buffer size: another round trip (2 x 256), still in place
    assert.ok((await h.send('open', { type: 'null', buffer: 256 })).ok);
    assert.ok((await h.send('monitor', { on: true, guitar: false })).ok);
    const t2 = await take({ file: f('take2.wav') }, 48000, 1200);
    assert.deepStrictEqual([one(t2).start, t2.latencySamples], [48000 - 512, 512]);
    assert.ok(takeClicks(t2).length >= 6 && takeClicks(t2).every(onA), `at 256: ${takeClicks(t2)}`);
    assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
    assert.ok((await h.send('monitor', { on: true, guitar: false })).ok);

    // the 44.1 kHz clip, resampled; recorded from 0, so the take's first 128 samples (before the timeline) are skipped
    assert.ok((await h.send('jam.mix', { track: 0, mute: true })).ok && (await h.send('jam.mix', { track: 1, mute: false })).ok);
    const t3 = await take({ file: f('take3.wav') }, 0, 1200);
    assert.deepStrictEqual([one(t3).start, one(t3).in], [0, 128]);
    const errs = takeClicks(t3).map((p) => p - (7000 + 4800 * Math.round((p - 7000) / 4800)));
    t.diagnostic(`44.1 kHz clip, click errors in samples: ${errs}`);
    assert.ok(errs.length >= 6 && errs.every((e) => Math.abs(e) <= 2), `${errs}`);

    // the take as a clip of a new timeline, recorded over again: its clicks still on a.wav's (no drift over generations)
    assert.ok((await h.send('jam.load', { tracks: [{ clips: [{ file: t1.file, start: one(t1).start, in: one(t1).in }] }] })).ok, 'the FLAC take loads');
    const t4 = await take({ file: f('take4.wav') }, 30000, 1000);
    assert.ok(takeClicks(t4).length >= 6 && takeClicks(t4).every(onA), `a take of the take: ${takeClicks(t4)}`);

    // punch in and out while playing; the timeline is locked while recording
    assert.ok((await h.send('jam.seek', { pos: 30000 })).ok && (await h.send('jam.play')).ok);
    assert.ok((await h.send('jam.arm', { file: f('take5.wav') })).ok);
    await sleep(300);
    assert.ok((await h.send('jam.record', { on: true })).ok);
    assert.strictEqual((await h.send('jam.seek', { pos: 0 })).ok, false, 'no seeking while recording');
    assert.strictEqual((await h.send('jam.load', { tracks: [] })).ok, false, 'no new timeline while recording');
    await sleep(800);
    const out = await h.send('jam.record', { on: false });
    assert.ok(out.ok && out.playing && !out.recording, JSON.stringify(out));
    const t5 = await h.event('take.done');
    assert.ok(one(t5).start > 30000 && takeClicks(t5).length >= 4 && takeClicks(t5).every(onA), `punched in: ${one(t5).start}: ${takeClicks(t5)}`);
    assert.ok((await h.send('jam.stop')).ok);

    // loop, mixer, disarm
    assert.ok((await h.send('jam.loop', { start: 24000, end: 33600 })).ok);
    assert.strictEqual((await h.send('jam.loop', { start: 0, end: 100 })).ok, false, 'a loop under 0.1 s');
    assert.ok((await h.send('jam.arm', { file: f('take6.wav') })).ok && existsSync(f('take6.wav')));
    assert.ok((await h.send('jam.seek', { pos: 24000 })).ok && (await h.send('jam.play')).ok);
    await sleep(500);
    const ev = await h.fresh('jam');
    assert.ok(ev.playing && ev.pos >= 24000 && ev.pos < 33600 && ev.loop.end === 33600, `wraps at the loop's end: ${JSON.stringify(ev)}`);
    const looped = clicks(side(await h.feed(600), 0));
    assert.ok(looped.length >= 4 && looped.slice(1).every((v, i) => v - looped[i] === 4800), `one click every 4800 samples, across the loop seam too: ${looped}`);
    assert.strictEqual((await h.send('jam.mix', { track: 3 })).ok, false, 'no such track');
    assert.ok((await h.send('jam.arm', { file: null })).ok && !existsSync(f('take6.wav')), 'disarmed: the empty file goes');
    assert.ok((await h.send('jam.loop', {})).ok && (await h.send('jam.stop')).ok && (await h.send('jam.load', { tracks: [] })).ok);
    await h.send('monitor', { on: false });
    assert.ok((await h.send('route', { inputs: [0], outputs: [0, 1] })).ok);
  });

  await t.test('jam room: loop recording: one file, a pass per loop, each placed with 0 samples of error (also across the wrap)', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-loop-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const f = (n) => path.join(dir, n);
    clickWav(f('a.wav'), 48000, 3, 4800);
    assert.ok((await h.send('jam.load', { tracks: [{ clips: [{ file: f('a.wav'), start: 2400 }] }] })).ok); // clicks at 2400 + 4800m
    assert.ok((await h.send('route', { inputs: [2, 3], outputs: [0, 1] })).ok);
    assert.ok((await h.send('monitor', { on: true, guitar: false })).ok);
    // a click 64 samples after the loop's start and one 32 before its end: both inside the round trip (128), so each
    // comes back after the wrap and must still belong to its own pass
    const loop = { start: 26400 - 64, end: 40800 + 32 }, len = loop.end - loop.start, inLoop = [26400, 31200, 36000, 40800];
    assert.ok((await h.send('jam.loop', loop)).ok);
    assert.ok((await h.send('jam.arm', { file: f('loop.wav'), dry: f('loopdry.wav') })).ok);
    assert.ok((await h.send('jam.seek', { pos: loop.start })).ok);
    const rec = await h.send('jam.record', { on: true });
    assert.ok(rec.ok && rec.recording && rec.loop, JSON.stringify(rec));
    assert.strictEqual((await h.send('jam.loop', {})).ok, false, 'the loop is locked while recording');
    await sleep(1700);
    assert.ok((await h.send('jam.stop')).ok);
    const done = await h.event('take.done');
    t.diagnostic(`loop take: ${JSON.stringify(done.passes)}`);
    assert.strictEqual(done.dropped, 0);
    for (const take of [done, done.dry]) {
      const { passes } = take, x = readWav(take.file)[0];
      assert.ok(passes.length >= 4, `${passes.length} passes`);
      assert.deepStrictEqual(passes[0], { in: 128, start: loop.start, length: len }, 'from the loop start: a full first pass, the round trip skipped');
      passes.forEach((p, i) => {
        if (i) assert.strictEqual(p.in, passes[i - 1].in + passes[i - 1].length, 'passes follow each other in the file');
        assert.strictEqual(p.start, loop.start);
        assert.ok(i < passes.length - 1 ? p.length === len : p.length >= 12000 && p.length <= len, `pass ${i}: ${p.length}`);
        const hits = clicks(x.subarray(p.in, p.in + p.length), 0.35).map((k) => p.start + k);
        if (p.length === len) assert.deepStrictEqual(hits, inLoop, `pass ${i}: every click in place`);
        else assert.deepStrictEqual(hits, inLoop.slice(0, hits.length), `last pass ${i}: its clicks in place`);
      });
    }
    assert.deepStrictEqual(done.dry.passes, done.passes, 'no plug-ins: the dry take has the same passes');
    assert.ok((await h.send('jam.loop', {})).ok && (await h.send('jam.load', { tracks: [] })).ok);
  });

  await t.test('metronome: a click on each beat on the monitor outputs only (accent on beat 1), exact across loop wraps; never in the call or a take', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-click-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const f = (n) => path.join(dir, n);
    for (const bad of [{ bpm: 19 }, { bpm: 301 }, { bpm: '120' }, { beats: 0 }, { beats: 13 }, { beats: 2.5 }, { level: 1.5 }, { level: -0.1 }, { countIn: 3 }, { countIn: 1.5 }, { click: 'yes' }, { bpm: 100, beats: 0 }])
      assert.strictEqual((await h.send('jam.tempo', bad)).ok, false, `refused: ${JSON.stringify(bad)}`);
    assert.deepStrictEqual((await h.send('jam.state')).tempo, { bpm: 120, beats: 4, click: false, level: 0.5, countIn: 0 }, 'the defaults, unchanged by the refusals');
    const tempo = await h.send('jam.tempo', { bpm: 120, beats: 4, click: true, level: 0.75 });
    assert.deepStrictEqual(tempo.tempo, { bpm: 120, beats: 4, click: true, level: 0.75, countIn: 0 });
    // the player's input is the monitor output coming back: a take of it shows where on the timeline the click sounded
    assert.ok((await h.send('jam.load', { tracks: [] })).ok);
    assert.ok((await h.send('route', { inputs: [2, 3], outputs: [0, 1] })).ok);
    assert.ok((await h.send('monitor', { on: true, guitar: false })).ok);
    const heard = (take, x, from = 0, to = x.length) => onsets(x.subarray(from, to), 0.2).map((k) => ({ at: one(take).start + from + k - one(take).in, v: x[from + k] }));
    const level = ({ at, v }) => Math.abs(v - ((at / 24000) % 4 === 0 ? 0.75 : 0.45)) < 1e-3; // beat 1: full level, the rest 0.6x

    assert.ok((await h.send('jam.arm', { file: f('m1.wav') })).ok);
    assert.ok((await h.send('jam.seek', { pos: 30000 })).ok);
    assert.ok((await h.send('jam.record', { on: true })).ok);
    await sleep(2700);
    assert.ok((await h.send('jam.stop')).ok);
    const m1 = await h.event('take.done');
    const beats = heard(m1, readWav(m1.file)[0]);
    t.diagnostic(`clicks: ${beats.map((b) => `${b.at}:${b.v.toFixed(2)}`)}`);
    assert.ok(beats.length >= 4 && beats.every((b) => b.at % 24000 === 0), `on the beat, to the sample: ${beats.map((b) => b.at)}`);
    assert.ok(beats.some((b) => (b.at / 24000) % 4 === 0) && beats.every(level), 'beat 1 accented');

    // in a loop: the same clicks in every pass (the grid comes from the playhead, not a count)
    assert.ok((await h.send('jam.loop', { start: 94000, end: 130000 })).ok);
    assert.ok((await h.send('jam.arm', { file: f('m2.wav') })).ok);
    assert.ok((await h.send('jam.seek', { pos: 94000 })).ok);
    assert.ok((await h.send('jam.record', { on: true })).ok);
    await sleep(2600);
    assert.ok((await h.send('jam.stop')).ok);
    const m2 = await h.event('take.done'), x2 = readWav(m2.file)[0];
    assert.ok(m2.passes.filter((p) => p.length === 36000).length >= 3, JSON.stringify(m2.passes));
    for (const p of m2.passes) {
      const hits = onsets(x2.subarray(p.in, p.in + p.length), 0.2).map((k) => ({ at: p.start + k, v: x2[p.in + k] }));
      assert.deepStrictEqual(hits.map((b) => b.at), [96000, 120000].slice(0, hits.length), `pass at ${p.in}`);
      assert.ok(hits.length === (p.length === 36000 ? 2 : hits.length) && hits.every(level), `pass at ${p.in}: ${JSON.stringify(hits)}`);
    }
    assert.ok((await h.send('jam.loop', {})).ok);

    // the guitar alone (no loopback): no click in the call's PCM or in the take, but on the monitor outputs
    assert.ok((await h.send('route', { inputs: [0], outputs: [0, 1] })).ok);
    assert.ok((await h.send('monitor', { on: true })).ok);
    assert.ok((await h.send('jam.arm', { file: f('m3.wav') })).ok);
    assert.ok((await h.send('jam.seek', { pos: 0 })).ok && (await h.send('jam.record', { on: true })).ok);
    const pcm = await h.feed(1500);
    const { outPeaks } = await h.fresh('stats');
    assert.ok((await h.send('jam.stop')).ok);
    const m3 = await h.event('take.done');
    const peak = (x) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    assert.ok(peak(side(pcm, 0)) < 3000 && peak(side(pcm, 1)) < 3000, `the call: only the 0.05 test tone: ${peak(side(pcm, 0))}`);
    assert.ok(peak(readWav(m3.file)[0]) < 0.1, 'the take: only the test tone');
    assert.ok(outPeaks[0] > 0.4 && outPeaks[1] > 0.4, `the click on the monitor outputs: ${outPeaks}`);
    // monitoring off: the click is off too
    assert.ok((await h.send('monitor', { on: false })).ok && (await h.send('jam.play')).ok);
    const off = await h.fresh('stats');
    assert.ok(off.outPeaks.every((x) => x === 0), `monitor off: exact silence: ${off.outPeaks}`);
    assert.ok((await h.send('jam.stop')).ok);
  });

  await t.test('count-in: countIn bars of clicks before the record point (click off or not), then recording exactly there', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-count-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const f = (n) => path.join(dir, n);
    clickWav(f('a.wav'), 48000, 3, 4800);
    const P = 108000, L = 2 * 3 * (60 / 240) * 48000; // 3 bars of 3/4 at 240 bpm; 2 bars of count-in: 72000 samples
    assert.ok((await h.send('jam.load', { tracks: [{ clips: [{ file: f('a.wav'), start: P }] }] })).ok); // clicks at P + 4800m
    assert.ok((await h.send('jam.tempo', { bpm: 240, beats: 3, click: false, level: 0.75, countIn: 2 })).ok);
    assert.ok((await h.send('route', { inputs: [2, 3], outputs: [0, 1] })).ok);
    assert.ok((await h.send('monitor', { on: true, guitar: false })).ok);

    // jam.play counts in too; stopped during the count-in, the playhead goes back to where it was
    assert.ok((await h.send('jam.seek', { pos: P })).ok);
    const play = await h.send('jam.play');
    assert.ok(play.playing && play.counting && play.pos >= P - L && play.pos < P, JSON.stringify(play));
    assert.ok((await h.send('jam.stop')).ok);
    const stopped = await h.send('jam.state');
    assert.ok(stopped.pos === P && !stopped.counting && !stopped.playing, JSON.stringify(stopped));

    assert.ok((await h.send('jam.arm', { file: f('c1.wav') })).ok);
    await sleep(100);
    h.takePcm();
    const rec = await h.send('jam.record', { on: true });
    assert.ok(rec.recording && rec.counting && rec.pos >= P - L && rec.pos < P, JSON.stringify(rec));
    await sleep(2600);
    const pcm = h.takePcm();
    assert.ok((await h.send('jam.stop')).ok);
    const done = await h.event('take.done');
    assert.deepStrictEqual([one(done).start, one(done).in], [P - 128, 0], 'placed as without a count-in');
    const hits = takeClicks(done);
    assert.ok(hits[0] === P && hits.length >= 6 && hits.every((p) => (p - P) % 4800 === 0), `recording began at the record point: ${hits}`);
    // the call (the loopback carries the monitor): the count-in's clicks, then the timeline's first click at the record point
    const x = side(pcm, 0), on = onsets(x, 0.2 * 32768);
    t.diagnostic(`call onsets: ${on.slice(0, 8).map((i, k) => (k ? i - on[0] : 0))}`);
    assert.deepStrictEqual(on.slice(0, 7).map((i) => i - on[0]), [0, 1, 2, 3, 4, 5, 6].map((k) => k * 12000), 'six beats of count-in, then the record point');
    assert.strictEqual(on[6] - on[0], L, 'the count-in is countIn x beats x 60/bpm x 48000 samples');
    assert.ok(x[on[0]] > 24000 && x[on[3]] > 24000 && [1, 2, 4, 5].every((k) => x[on[k]] < 16000), `accent on each bar's first beat: ${on.slice(0, 6).map((i) => x[i])}`);

    // a new loop or timeline during a count-in: back at the record point, never left in the pre-roll
    assert.ok((await h.send('jam.seek', { pos: P })).ok && (await h.send('jam.play')).counting);
    const looped = await h.send('jam.loop', { start: P, end: P + 96000 });
    assert.ok(looped.ok && !looped.counting && looped.pos >= P && looped.pos < P + 96000, JSON.stringify(looped));
    assert.ok((await h.send('jam.stop')).ok && (await h.send('jam.loop', {})).ok);
    assert.ok((await h.send('jam.seek', { pos: P })).ok && (await h.send('jam.play')).counting);
    const loaded = await h.send('jam.load', { tracks: [] });
    assert.ok(loaded.ok && !loaded.counting && !loaded.playing && loaded.pos === P, JSON.stringify(loaded));

    assert.ok((await h.send('jam.tempo', { countIn: 0, click: false })).ok && (await h.send('jam.load', { tracks: [] })).ok);
    await h.send('monitor', { on: false });
    assert.ok((await h.send('route', { inputs: [0], outputs: [0, 1] })).ok);
  });

  await t.test('jam room: arm never touches an existing file; adjust shifts placement exactly; a mono route gives a mono dry take; bad commands refused', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-arm-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const f = (n) => path.join(dir, n);
    clickWav(f('a.wav'), 48000, 3, 4800);
    const onA = (p) => (p - 2400) % 4800 === 0;
    writeFileSync(f('mine.wav'), 'mine');
    writeFileSync(f('x.flac.wav'), 'mine');
    for (const arm of [{ file: f('mine.wav') }, { file: f('t.wav'), dry: f('mine.wav') }, { file: f('same.wav'), dry: f('same.wav') }, { file: f('x.flac') }])
      assert.strictEqual((await h.send('jam.arm', arm)).ok, false, `refused: ${JSON.stringify(arm)}`);
    assert.ok(readFileSync(f('mine.wav'), 'utf8') === 'mine' && readFileSync(f('x.flac.wav'), 'utf8') === 'mine', 'existing files untouched');
    assert.ok(!existsSync(f('t.wav')) && !existsSync(f('same.wav')), 'what a refused arm made is gone');
    for (const adjust of [48001, -48001, 1.5, '5', true])
      assert.strictEqual((await h.send('jam.arm', { file: f('adj.wav'), adjust })).ok, false, `adjust ${adjust} refused`);

    // adjust: added to the compensation, so placement moves by exactly that many samples
    assert.ok((await h.send('jam.load', { tracks: [{ clips: [{ file: f('a.wav'), start: 2400 }] }] })).ok);
    assert.ok((await h.send('route', { inputs: [2, 3], outputs: [0, 1] })).ok);
    assert.ok((await h.send('monitor', { on: true, guitar: false })).ok);
    const take = async (arm) => {
      assert.ok((await h.send('jam.arm', arm)).ok);
      assert.ok((await h.send('jam.seek', { pos: 24000 })).ok && (await h.send('jam.record', { on: true })).ok);
      await sleep(700);
      assert.ok((await h.send('jam.stop')).ok);
      return h.event('take.done');
    };
    for (const adjust of [100, -50]) {
      const a = await take({ file: f(`adj${adjust}.wav`), adjust });
      assert.deepStrictEqual([one(a).start, a.latencySamples], [24000 - 128 - adjust, 128 + adjust]);
      const hits = takeClicks(a);
      assert.ok(hits.length >= 4 && hits.every((p) => onA(p + adjust)), `adjust ${adjust}: every click moved by exactly that: ${hits}`);
    }

    // one input routed: a mono dry take
    assert.ok((await h.send('route', { inputs: [2], outputs: [0, 1] })).ok);
    const m = await take({ file: f('m.wav'), dry: f('mdry.wav') });
    assert.strictEqual(readWav(m.dry.file).length, 1, 'a 1-channel dry file');
    assert.ok(takeClicks(m.dry).length >= 4 && takeClicks(m.dry).every(onA), `${takeClicks(m.dry)}`);
    assert.strictEqual(readWav(m.file).length, 2, 'the processed take stays stereo');

    for (const [cmd, args] of [
      ['jam.load', { tracks: [1, null, { clips: [null, 5] }] }], ['jam.load', { tracks: [1] }], ['jam.load', { tracks: [null] }],
      ['jam.load', { tracks: [{ clips: [null] }] }], ['jam.load', { tracks: [{ clips: [5] }] }], ['jam.load', { tracks: [{ clips: 'x' }] }],
      ['jam.load', { tracks: 'x' }], ['jam.load', {}], ['jam.load', { tracks: [{ clips: [{ file: f('a.wav'), start: '0' }] }] }],
      ['jam.load', { tracks: [{ clips: [{ file: f('a.wav'), start: 0, length: 'all' }] }] }], ['jam.load', { tracks: [{ clips: [{ file: f('a.wav'), start: 0, in: [] }] }] }],
      ['jam.seek', { pos: '5' }], ['jam.seek', { pos: null }], ['jam.seek', {}], ['jam.seek', { pos: -1 }], ['jam.seek', { pos: {} }],
      ['jam.loop', { start: 'a', end: 96000 }], ['jam.loop', { start: 0, end: '96000' }],
      ['jam.mix', { track: '0', gain: 1 }], ['jam.mix', {}], ['jam.mix', { track: 99 }],
      ['jam.arm', { file: 5 }], ['jam.arm', { file: 'rel.wav' }], ['jam.arm', { file: f('a.mp3') }], ['jam.arm', { file: f('ok.wav'), dry: 7 }],
    ]) assert.strictEqual((await h.send(cmd, args)).ok, false, `refused: ${cmd} ${JSON.stringify(args)}`);
    assert.ok((await h.send('jam.state')).tracks === 1, 'the timeline unchanged');
    assert.ok((await h.send('stats')).ok, 'still answering');
    assert.ok((await h.send('jam.load', { tracks: [] })).ok);
    await h.send('monitor', { on: false });
    assert.ok((await h.send('route', { inputs: [0], outputs: [0, 1] })).ok);
  });

  await t.test('jam room: closing the device mid-take keeps the take so far', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-close-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'close.flac');
    assert.ok((await h.send('jam.arm', { file })).ok);
    assert.ok((await h.send('jam.seek', { pos: 0 })).ok && (await h.send('jam.record', { on: true })).ok);
    await sleep(1000);
    assert.ok((await h.send('close')).ok);
    const done = await h.event('take.done');
    assert.ok(done.file === file && existsSync(file) && !existsSync(file + '.wav') && one(done).length > 24000, JSON.stringify(done));
    assert.ok((await h.send('jam.load', { tracks: [] })).ok, 'the timeline unlocked');
    assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
  });

  const amp = !!ready.plugin && await h.send('load');
  await t.test('TONE3000 plug-in: load, state round trip, amp off', { skip: !ready.plugin && 'TONE3000 not installed' }, async () => {
    assert.ok(amp.ok, amp.error);
    assert.strictEqual(amp.name, 'TONE3000');
    assert.strictEqual(amp.slot, 0);
    const a = await h.send('getState');
    assert.ok(a.ok && a.state.length > 10);
    assert.ok((await h.send('setState', { state: a.state })).ok);
    const b = await h.send('getState', { slot: 0 });
    assert.strictEqual(b.state, a.state);
    assert.strictEqual((await h.send('setState', { state: '***' })).ok, false, 'bad base64 refused');
    assert.ok((await h.feed(500)).length > 48000 * 4 * 0.3, 'PCM keeps flowing through the plug-in');
    assert.ok((await h.send('amp', { on: false })).ok);
    assert.strictEqual((await h.send('rack')).ampOn, false);
    assert.strictEqual(hz(side(await h.feed(500), 0)), 110, 'amp off: the dry input again');
    // a bigger buffer while the amp is off (it used to keep its 64-frame buffers: heap corruption, pf-host crashed at quit)
    assert.ok((await h.send('open', { type: 'null', buffer: 256 })).ok);
    assert.ok((await h.send('amp', { on: true })).ok);
    assert.ok((await h.feed(500)).length > 48000 * 4 * 0.3, 'PCM flows through the amp at 256');
    assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
  });

  // pf-host --scan, as main.js runs it: its own process
  const scanned = execFileSync(EXE, ['--scan'], { timeout: 60000 }).toString().trim().split('\n').map((l) => JSON.parse(l));
  const effects = scanned.filter((x) => x.plugin).map((x) => x.plugin);
  await t.test('scan: JSON lines, every file announced before it is read, done at the end', () => {
    assert.deepStrictEqual(scanned.at(-1), { done: true });
    for (const e of effects) assert.ok(e.name && e.uid && e.file && typeof e.category === 'string', JSON.stringify(e));
    if (ready.plugin) assert.ok(effects.some((e) => e.name === 'TONE3000'), 'TONE3000 found');
    const skipped = execFileSync(EXE, ['--scan', ...scanned.filter((x) => x.scanning).flatMap((x) => ['--skip', x.scanning])], { timeout: 60000 }).toString().trim();
    assert.strictEqual(skipped, '{"done": true}', '--skip leaves those files out');
  });

  const fx = effects.find((e) => e.name !== 'TONE3000') ?? effects[0];
  await t.test('effects rack: add, move, bypass, state, remove, 6 per side; the feed keeps flowing', { skip: !fx && 'no VST3 effect installed' }, async () => {
    const a = await h.send('add', { side: 'pre', index: 0, file: fx.file, uid: fx.uid });
    assert.ok(a.ok && a.slot > 0 && a.name === fx.name && a.uid === fx.uid && a.latencySamples >= 0, JSON.stringify(a));
    const b = await h.send('add', { side: 'post', index: 5, file: fx.file, uid: fx.uid });
    assert.ok(b.ok && b.slot > a.slot);
    assert.strictEqual((await h.send('add', { side: 'pre', index: 0, file: fx.file, uid: 'VST3-nope' })).ok, false, 'another uid in that file is refused');
    assert.strictEqual((await h.send('add', { side: 'middle', file: fx.file, uid: fx.uid })).ok, false);
    let rack = await h.send('rack');
    assert.deepStrictEqual([rack.pre.map((s) => s.slot), rack.post.map((s) => s.slot)], [[a.slot], [b.slot]]);
    rack = await h.send('move', { slot: a.slot, side: 'post', index: 1 });
    assert.deepStrictEqual([rack.pre.length, rack.post.map((s) => s.slot)], [0, [b.slot, a.slot]], 'moved after the amp, last');
    assert.ok((await h.send('bypass', { slot: b.slot, on: true })).ok);
    assert.strictEqual((await h.send('rack')).post[0].bypass, true);
    const s1 = await h.send('getState', { slot: a.slot });
    assert.ok(s1.ok && s1.state.length > 0);
    assert.ok((await h.send('setState', { slot: a.slot, state: s1.state })).ok);
    assert.strictEqual((await h.send('getState', { slot: a.slot })).state, s1.state, 'state round trip');
    assert.strictEqual((await h.send('getState', { slot: 999 })).ok, false);
    assert.ok((await h.feed(500)).length > 48000 * 4 * 0.3, 'PCM keeps flowing through the rack');
    const stats = await h.event('stats');
    assert.strictEqual(stats.pluginLatencySamples, rack.latencySamples, 'the readout counts the plug-ins\' latency');
    rack = await h.send('remove', { slot: a.slot });
    assert.deepStrictEqual(rack.post.map((s) => s.slot), [b.slot]);
    assert.ok((await h.send('remove', { slot: b.slot })).ok);
    assert.strictEqual((await h.send('remove', { slot: b.slot })).ok, false, 'gone');
    for (let k = 0; k < 7; k++) await h.send('add', { side: 'pre', index: 0, file: fx.file, uid: fx.uid });
    assert.strictEqual((await h.send('rack')).pre.length, 6, '6 per side at most');
  });

  // Editor windows pop up on screen: only with PF_EDITOR_TEST=1 (CI). PF_EDITOR_SHOT=<file.png> screenshots it (macOS).
  const noEditor = !process.env.PF_EDITOR_TEST && 'editor windows only with PF_EDITOR_TEST=1';
  await t.test('editor windows: the amp\'s and an effect\'s open and hide', { skip: (!ready.plugin && 'TONE3000 not installed') || noEditor }, async () => {
    const fxSlot = (await h.send('rack')).pre[0]?.slot;
    if (fxSlot) assert.ok((await h.send('editor', { slot: fxSlot, show: true })).ok, 'an effect\'s window');
    const show = await h.send('editor', { show: true });
    assert.ok(show.ok, show.error);
    await new Promise((r) => setTimeout(r, 3000)); // let it draw
    try { if (process.env.PF_EDITOR_SHOT) require('child_process').execFileSync('screencapture', ['-x', process.env.PF_EDITOR_SHOT]); }
    catch (e) { t.diagnostic(`no screenshot: ${e.message}`); }
    const hide = await h.send('editor', { show: false });
    assert.ok(hide.ok);
    if (fxSlot) assert.ok((await h.send('editor', { slot: fxSlot, show: false })).ok);
  });

  // Other plug-ins as the amp, by path (CI: the free effects we recommend, TONE3000's AU): PF_TEST_PLUGINS=<path><path.delimiter>...
  for (const f of (process.env.PF_TEST_PLUGINS ?? '').split(path.delimiter).filter(Boolean)) {
    await t.test(`plug-in ${path.basename(f)}: load, state, PCM, editor`, async () => {
      const load = await h.send('load', { path: f });
      assert.ok(load.ok, load.error);
      const a = await h.send('getState');
      assert.ok(a.ok && (await h.send('setState', { state: a.state })).ok);
      assert.ok((await h.feed(500)).length > 48000 * 4 * 0.3, 'PCM keeps flowing through the plug-in');
      if (noEditor) return;
      const ed = await h.send('editor', { show: true });
      assert.ok(ed.ok, ed.error);
      assert.ok((await h.send('editor', { show: false })).ok);
    });
  }

  await t.test('closing stdin quits cleanly, also with a backing track playing (Electron quitting mid-song)', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-quit-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    clickWav(path.join(dir, 'q.wav'), 48000, 3, 4800);
    assert.ok((await h.send('track', { load: path.join(dir, 'q.wav'), play: true })).ok);
    const exited = new Promise((r) => h.p.once('exit', r));
    h.p.stdin.end();
    assert.strictEqual(await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 10000))]), 0);
  });
});

test('pf-host killed mid-take: the take\'s WAV keeps all but about the last second', { skip: !existsSync(EXE) && 'pf-host not built (npm run native:build)' }, async (t) => {
  const h = start();
  t.after(() => h.p.kill());
  await h.event('ready');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-crash-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
  assert.ok((await h.send('route', { inputs: [0, 1] })).ok);
  assert.ok((await h.send('jam.arm', { file: path.join(dir, 'crash.flac') })).ok);
  const t0 = Date.now();
  assert.ok((await h.send('jam.record', { on: true })).ok);
  await sleep(3200);
  const exited = new Promise((r) => h.p.once('exit', r));
  h.p.kill('SIGKILL');
  await exited;
  const secs = (Date.now() - t0) / 1000;
  const x = readWav(path.join(dir, 'crash.flac.wav')); // the FLAC take records to this WAV until punch-out
  t.diagnostic(`${x[0].length} frames kept of ~${Math.round(secs * 48000)}`);
  assert.ok(x.length === 2 && x[0].length >= (secs - 1.6) * 48000 && x[0].length <= secs * 48000, `${x[0].length} frames after ${secs} s`);
  assert.strictEqual(hz(Array.from(x[0].subarray(0, 48000), (v) => v * 32768)), 110, 'the test tone, readable');
});

// ---------- the console: several strips on one interface (null device: inputs 1 + 2 are 110 and 220 Hz tones at 0.05)
// a tone's amplitude in a channel of 16-bit PCM (0-1): one DFT bin over whole periods (4800 samples hold whole
// periods of 110 and 220 Hz), so the other tone adds nothing
const amp = (x, f) => {
  const n = Math.floor(x.length / 4800) * 4800;
  let re = 0, im = 0;
  for (let i = 0; i < n; i++) { const w = (2 * Math.PI * f * i) / 48000; re += x[i] * Math.cos(w); im += x[i] * Math.sin(w); }
  return (2 * Math.hypot(re, im)) / n / 32768;
};
const near = (v, want, tol = 0.001) => Math.abs(v - want) <= tol;

test('console: strips with their own inputs; send, monitor, mute, solo and pan route exactly; gain ramps; levels', { skip: !existsSync(EXE) && 'pf-host not built (npm run native:build)' }, async (t) => {
  const h = start();
  t.after(() => h.p.kill());
  await h.event('ready');
  assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
  const sixteen = Array.from({ length: 16 }, (_, i) => ({ id: `s${i}`, inputs: [i % 4] }));
  for (const list of [undefined, [], 'x', [...sixteen, { id: 'x', inputs: [0] }], [{ id: 'a' }], [{ id: '', inputs: [0] }], [{ id: 'a'.repeat(33), inputs: [0] }],
    [{ id: 'a', inputs: [0] }, { id: 'a', inputs: [1] }], [{ id: 'a', inputs: [0, 1, 2] }], [{ id: 'a', inputs: [64] }], [{ id: 'a', inputs: [-1] }], [{ id: 'a', inputs: ['0'] }], [{ id: 5, inputs: [0] }], [null]])
    assert.strictEqual((await h.send('strips', { list })).ok, false, `refused: ${JSON.stringify(list)?.slice(0, 80)}`);
  assert.strictEqual((await h.send('strips', { list: sixteen })).strips.length, 16, '16 strips');
  const s = await h.send('strips', { list: [{ id: 'a', inputs: [0] }, { id: 'b', inputs: [1] }] });
  assert.deepStrictEqual(s.strips, [{ id: 'a', inputs: [0], bus: 0 }, { id: 'b', inputs: [1], bus: 0 }]);
  for (const bad of [{ strip: 'nope' }, { strip: 'a', gain: 18.1 }, { strip: 'a', gain: '0' }, { strip: 'a', pan: 1.1 }, { strip: 'a', pan: -2 }, { strip: 'a', mute: 1 }, { strip: 'a', send: 'no' }, { strip: 'a', gain: 0, monitor: null }])
    assert.strictEqual((await h.send('mix', bad)).ok, false, `refused: ${JSON.stringify(bad)}`);
  const { id: _, ...defaults } = await h.send('mix', { strip: 'b' });
  assert.deepStrictEqual(defaults, { ok: true, strip: 'b', gain: 0, pan: 0, mute: false, solo: false, send: true, monitor: false }, 'the defaults, unchanged by the refusals');

  // the call: every strip sent at unity by default
  const call = async () => { await sleep(100); const b = await h.feed(600); return [side(b, 0), side(b, 1)]; };
  let [L, R] = await call();
  assert.ok([L, R].every((x) => near(amp(x, 110), 0.05) && near(amp(x, 220), 0.05)), `both strips in the call, both sides: ${amp(L, 110)} ${amp(L, 220)}`);
  assert.ok((await h.fresh('stats')).outPeaks.every((x) => x === 0), 'monitoring off: silence on every output');

  // send off: that strip is gone from the call; gain and pan: exact
  assert.ok((await h.send('mix', { strip: 'b', send: false })).ok);
  const ga = await h.send('mix', { strip: 'a', gain: 6, pan: -1 });
  assert.ok(ga.ok && ga.gain === 6 && ga.pan === -1, JSON.stringify(ga));
  [L, R] = await call();
  assert.ok(amp(L, 220) < 2e-4 && amp(R, 220) < 2e-4, `b not sent: ${amp(L, 220)}`);
  assert.ok(near(amp(L, 110), 0.05 * 10 ** (6 / 20)) && amp(R, 110) < 2e-4, `a at +6 dB, panned left: ${amp(L, 110)} ${amp(R, 110)}`);
  assert.ok((await h.send('mix', { strip: 'a', mute: true })).ok);
  [L, R] = await call();
  assert.ok(L.every((v) => v === 0) && R.every((v) => v === 0), 'a muted, b not sent: the call is exact silence');

  // the monitor: the strips with monitor on, panned apart (a left, b right), under the master switch
  assert.ok((await h.send('mix', { strip: 'a', mute: false, monitor: true })).ok && (await h.send('mix', { strip: 'b', pan: 1, monitor: true })).ok);
  assert.ok((await h.send('monitor', { on: true })).ok);
  let { outPeaks } = await h.fresh('stats');
  assert.ok(near(outPeaks[0], 0.0998, 0.002) && near(outPeaks[1], 0.05, 0.002) && outPeaks[2] === 0 && outPeaks[3] === 0, `a on out 1, b on out 2: ${outPeaks}`);
  const lv = await h.fresh('levels');
  assert.ok(near(lv.strips.a.peak, -20, 0.3) && near(lv.strips.b.peak, -26, 0.3) && lv.strips.a.rms < lv.strips.a.peak, `post-fader levels in dBFS: ${JSON.stringify(lv)}`);
  // solo: the monitor plays only the soloed strip (b, though a has monitor on); the call is unchanged
  assert.ok((await h.send('mix', { strip: 'b', solo: true })).ok);
  ({ outPeaks } = await h.fresh('stats'));
  assert.ok(outPeaks[0] === 0 && near(outPeaks[1], 0.05, 0.002), `solo b: ${outPeaks}`);
  [L, R] = await call();
  assert.ok(near(amp(L, 110), 0.0998, 0.002) && amp(L, 220) < 2e-4, 'solo leaves the call alone');
  assert.ok((await h.send('mix', { strip: 'b', solo: false, monitor: false })).ok);
  ({ outPeaks } = await h.fresh('stats'));
  assert.ok(near(outPeaks[0], 0.0998, 0.002) && outPeaks[1] === 0, `b's monitor off: ${outPeaks}`);
  assert.ok((await h.send('monitor', { on: false })).ok);
  ({ outPeaks } = await h.fresh('stats'));
  assert.ok(outPeaks.every((x) => x === 0), `master off: exact silence: ${outPeaks}`);
  assert.ok((await h.send('mix', { strip: 'b', mute: true })).ok);
  assert.strictEqual((await h.fresh('levels')).strips.b.peak, -100, 'a muted strip meters silence');

  // gain ramps: muting and unmuting a loud strip (+18 dB: 0.4) never steps (a 110 Hz sine moves < 190 a sample, a
  // block's ramp < 210 more); unramped, each toggle would jump up to 13000
  assert.ok((await h.send('mix', { strip: 'a', gain: 18, pan: 0 })).ok);
  await sleep(100);
  h.takePcm();
  for (let k = 0; k < 8; k++) { await sleep(120); assert.ok((await h.send('mix', { strip: 'a', mute: k % 2 === 0 })).ok); }
  await sleep(150);
  const x = side(h.takePcm(), 0);
  const steps = x.slice(1).map((v, i) => Math.abs(v - x[i]));
  t.diagnostic(`largest step: ${Math.max(...steps)}, peak ${Math.max(...x)}`);
  assert.ok(Math.max(...x) > 12000 && x.filter((v) => v === 0).length > 2000, 'loud, and muted stretches');
  assert.ok(Math.max(...steps) < 600, `no step: ${Math.max(...steps)}`);
  const st = await h.fresh('stats');
  assert.deepStrictEqual(st.strips.map((x) => [x.id, x.plugins, x.latencySamples]), [['a', 0, 0], ['b', 0, 0]], JSON.stringify(st.strips));
});

test('console: a take of two strips: two files, sample-aligned with each other, each placed exactly', { skip: !existsSync(EXE) && 'pf-host not built (npm run native:build)' }, async (t) => {
  const h = start();
  t.after(() => h.p.kill());
  await h.event('ready');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-takes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = (n) => path.join(dir, n);
  clickWav(f('a.wav'), 48000, 3, 4800);
  const onA = (p) => (p - 2400) % 4800 === 0;
  assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
  // the player plays what they hear: the timeline on outputs 1 + 2 comes back on inputs 3 + 4 after 128 samples
  assert.ok((await h.send('strips', { list: [{ id: 'a', inputs: [2] }, { id: 'b', inputs: [2, 3] }, { id: 'c', inputs: [3] }] })).ok);
  assert.ok((await h.send('jam.load', { tracks: [{ clips: [{ file: f('a.wav'), start: 2400 }] }] })).ok);
  assert.ok((await h.send('monitor', { on: true })).ok, 'the track only: no strip monitored');
  for (const arm of [{ takes: 'x' }, { takes: [{ strip: 'a', file: f('x.wav') }, { strip: 'a', file: f('y.wav') }] }, { takes: [{ strip: 'nope', file: f('x.wav') }] },
    { takes: [{ strip: 'a', file: f('x.wav') }, { strip: 'b', file: f('x.wav') }] }, { takes: [{ strip: 'a', file: f('x.flac') }, { strip: 'b', file: f('x.flac.wav') }] }, { takes: [null] }])
    assert.strictEqual((await h.send('jam.arm', arm)).ok, false, `refused: ${JSON.stringify(arm)}`);
  assert.ok(!existsSync(f('x.wav')) && !existsSync(f('x.flac.wav')), 'refused arms leave no files');
  const armed = await h.send('jam.arm', { takes: [{ strip: 'a', file: f('ta.wav') }, { strip: 'b', file: f('tb.wav'), dry: f('tbdry.wav') }, { strip: 'c', file: f('tc.flac') }] });
  assert.ok(armed.ok && armed.armed, armed.error);
  assert.strictEqual((await h.send('strips', { list: [{ id: 'a', inputs: [2] }, { id: 'b', inputs: [2, 3] }] })).ok, false, 'an armed strip stays');
  assert.ok((await h.send('jam.seek', { pos: 24000 })).ok && (await h.send('jam.record', { on: true })).ok);
  await sleep(1500);
  assert.ok((await h.send('jam.stop')).ok);
  const done = await h.event('take.done');
  t.diagnostic(JSON.stringify(done.takes.map((x) => [x.strip, x.passes])));
  assert.strictEqual(done.dropped, 0);
  assert.deepStrictEqual(done.takes.map((x) => x.strip), ['a', 'b', 'c']);
  assert.deepStrictEqual([done.file, done.latencySamples, done.passes], [done.takes[0].file, done.takes[0].latencySamples, done.takes[0].passes], 'the first take\'s fields at the top');
  for (const k of done.takes) assert.deepStrictEqual([one(k).start, one(k).in, k.latencySamples, one(k).length], [24000 - 128, 0, 128, one(done).length], `${k.strip}: placed one round trip early, same length`);
  assert.ok(done.takes[2].file === f('tc.flac') && existsSync(f('tc.flac')) && !existsSync(f('tc.flac.wav')), 'a FLAC take converted at punch-out');
  const [A, B, D] = [readWav(f('ta.wav')), readWav(f('tb.wav')), readWav(done.takes[1].dry.file)];
  assert.deepStrictEqual([A.length, B.length, D.length], [2, 2, 2], 'stereo takes; b\'s stereo input: a stereo dry take');
  assert.ok(A[0].length === B[0].length && A[0].every((v, i) => v === B[0][i]), 'a and b recorded the same input from the same sample: identical, 0 samples apart');
  const hits = takeClicks(done.takes[0]);
  assert.ok(hits.length >= 8 && hits.every(onA), `every click on the timeline's: ${hits}`);
  assert.deepStrictEqual(takeClicks(done.takes[1]), hits);
  assert.deepStrictEqual(takeClicks(done.takes[1].dry), hits);
  assert.deepStrictEqual(clicks(B[1], 0.35), clicks(A[0], 0.35), 'b\'s right side (input 4) in step with its left (input 3)');
  assert.ok((await h.send('strips', { list: [{ id: 'a', inputs: [0] }] })).ok, 'disarmed after the take: strips can go');
});

test('jam.compile: parts of two takes back to back in one FLAC, sample-exact, with their lanes; refusals leave no file', { skip: !existsSync(EXE) && 'pf-host not built (npm run native:build)' }, async (t) => {
  const h = start();
  t.after(() => h.p.kill());
  await h.event('ready');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-compile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = (n) => path.join(dir, n);
  clickWav(f('a.wav'), 48000, 4, 4800);
  assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
  assert.ok((await h.send('jam.load', { tracks: [{ clips: [{ file: f('a.wav'), start: 2400 }] }] })).ok);
  assert.ok((await h.send('route', { inputs: [2, 3], outputs: [0, 1] })).ok);
  assert.ok((await h.send('monitor', { on: true, guitar: false })).ok);
  const take = async (arm, pos, ms) => {
    assert.ok((await h.send('jam.arm', arm)).ok && (await h.send('jam.seek', { pos })).ok && (await h.send('jam.record', { on: true })).ok);
    await sleep(ms);
    assert.ok((await h.send('jam.stop')).ok);
    const done = await h.event('take.done');
    assert.strictEqual(done.dropped, 0);
    return done;
  };
  // take A: a loop take (stereo FLAC, 2+ passes); take B: a plain take with a mono dry file
  assert.ok((await h.send('jam.loop', { start: 24000, end: 72000 })).ok);
  const A = await take({ file: f('A.flac') }, 24000, 2600);
  assert.ok(A.passes.length >= 2 && A.file === f('A.flac'), JSON.stringify(A));
  assert.ok((await h.send('jam.loop', {})).ok && (await h.send('route', { inputs: [2], outputs: [0, 1] })).ok);
  const B = await take({ file: f('B.wav'), dry: f('Bdry.wav') }, 24000, 1200);
  const a2 = A.passes[1], b1 = one(B.dry);
  const parts = [{ file: A.file, in: a2.in + 1000, length: a2.length - 1000 }, { file: B.dry.file, in: b1.in + 333, length: 30000 }];

  const c = await h.send('jam.compile', { parts, out: f('C.flac') });
  assert.ok(c.ok, c.error);
  assert.deepStrictEqual([c.file, c.lanes], [f('C.flac'), [{ in: 0, length: parts[0].length }, { in: parts[0].length, length: 30000 }]]);
  assert.ok(!existsSync(f('C.part.flac')), 'the part file renamed');

  // FLACs are read back by playing them on the timeline and recording that (loopback: 0 samples off), so A's clicks
  // (file positions) come from its replay, B's mono dry file is a WAV; C's replay must have both parts' clicks in place.
  const replay = async (file, len, name) => {
    assert.ok((await h.send('route', { inputs: [2, 3], outputs: [0, 1] })).ok);
    assert.ok((await h.send('jam.load', { tracks: [{ clips: [{ file, start: 48000 }] }] })).ok);
    const r = await take({ file: f(name) }, 48000, Math.ceil(len / 48) + 600);
    return [0, 1].map((ch) => takeClicks(r, ch).map((p) => p - 48000).filter((x) => x < len));
  };
  const [aL, aR] = await replay(A.file, a2.in + a2.length, 'rA.wav'); // A's clicks, as file positions
  const bdry = readWav(B.dry.file);
  assert.strictEqual(bdry.length, 1, 'a mono part');
  const inPart = (xs, p, at) => xs.filter((k) => k >= p.in && k < p.in + p.length).map((k) => at + k - p.in);
  const bClicks = inPart(clicks(bdry[0], 0.35), parts[1], parts[0].length);
  const want = [inPart(aL, parts[0], 0).concat(bClicks), inPart(aR, parts[0], 0).concat(bClicks)];
  const got = await replay(c.file, parts[0].length + 30000, 'rC.wav');
  t.diagnostic(`C clicks: ${JSON.stringify(got[0])}`);
  assert.ok(want[0].length >= 12 && bClicks.length >= 5, JSON.stringify(want));
  assert.deepStrictEqual(got, want, 'every click of both parts in place on both sides (the mono part duplicated)');

  // refusals: nothing written, the existing out untouched
  const size = readFileSync(f('C.flac')).length;
  const before = require('fs').readdirSync(dir).sort();
  for (const [args, why] of [
    [{ parts, out: f('C.flac') }, 'an existing out'],
    [{ parts, out: 'D.flac' }, 'a relative out'],
    [{ parts, out: f('D.wav') }, 'not .flac'],
    [{ parts: [], out: f('D.flac') }, 'no parts'],
    [{ parts: Array(33).fill(parts[1]), out: f('D.flac') }, '33 parts'],
    [{ parts: [{ ...parts[1], file: f('nope.wav') }], out: f('D.flac') }, 'a missing file'],
    [{ parts: [{ ...parts[1], in: -1 }], out: f('D.flac') }, 'a negative in'],
    [{ parts: [{ ...parts[1], length: 0 }], out: f('D.flac') }, 'an empty part'],
    [{ parts: [{ ...parts[1], in: 1.5 }], out: f('D.flac') }, 'a fraction'],
    [{ parts: [{ ...parts[1], length: bdry[0].length - parts[1].in + 1 }], out: f('D.flac') }, 'past the file\'s end'],
    [{ parts: [{ ...parts[1], file: f('a.txt') }], out: f('D.flac') }, 'not .flac or .wav'],
    [{ parts, out: f('no/such/D.flac') }, 'an unwritable out (refused by the thread)'],
  ]) assert.strictEqual((await h.send('jam.compile', args)).ok, false, `refused: ${why}`);
  assert.deepStrictEqual(require('fs').readdirSync(dir).sort(), before, 'no files left');
  assert.strictEqual(readFileSync(f('C.flac')).length, size);
});

const scanFx = () => existsSync(EXE) && execFileSync(EXE, ['--scan'], { timeout: 60000 }).toString().trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.plugin).map((x) => x.plugin);
const fxs = scanFx() || [];
const fx2 = fxs.find((e) => e.name !== 'TONE3000') ?? fxs[0];
test('console: each strip has its own rack; a strip keeps it when its id survives', { skip: (!existsSync(EXE) && 'pf-host not built') || (!fx2 && 'no VST3 effect installed') }, async (t) => {
  const h = start();
  t.after(() => h.p.kill());
  await h.event('ready');
  assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
  assert.ok((await h.send('strips', { list: [{ id: 'a', inputs: [0] }, { id: 'b', inputs: [1] }] })).ok);
  const a = await h.send('add', { strip: 'a', side: 'pre', index: 0, file: fx2.file, uid: fx2.uid });
  assert.ok(a.ok, a.error);
  assert.strictEqual((await h.send('add', { strip: 'nope', side: 'pre', index: 0, file: fx2.file, uid: fx2.uid })).ok, false, 'no such strip');
  assert.deepStrictEqual((await h.send('rack')).pre.map((x) => x.slot), [a.slot], 'no strip: the first');
  assert.deepStrictEqual((await h.send('rack', { strip: 'b' })).pre, [], 'b\'s rack is its own');
  assert.strictEqual((await h.send('bypass', { strip: 'b', slot: a.slot, on: true })).ok, false, 'a\'s effect is not in b');
  assert.strictEqual((await h.send('getState', { strip: 'b', slot: a.slot })).ok, false);
  assert.ok((await h.send('getState', { strip: 'a', slot: a.slot })).ok);
  for (let k = 0; k < 7; k++) await h.send('add', { strip: 'b', side: 'post', index: 0, file: fx2.file, uid: fx2.uid });
  assert.deepStrictEqual([(await h.send('rack', { strip: 'b' })).post.length, (await h.send('rack', { strip: 'a' })).pre.length], [6, 1], '6 per side, per strip');
  assert.ok((await h.feed(500)).length > 48000 * 4 * 0.3, 'PCM keeps flowing through both racks');
  const st = await h.fresh('stats');
  assert.deepStrictEqual(st.strips.map((x) => [x.id, x.plugins]), [['a', 1], ['b', 6]], JSON.stringify(st.strips));
  // reordered, b gone, c new: a keeps its rack, b's plug-ins are released
  assert.ok((await h.send('strips', { list: [{ id: 'c', inputs: [1] }, { id: 'a', inputs: [0] }] })).ok);
  assert.deepStrictEqual((await h.send('rack', { strip: 'a' })).pre.map((x) => x.slot), [a.slot], 'a kept its rack');
  assert.strictEqual((await h.send('rack', { strip: 'b' })).ok, false, 'b is gone');
  assert.deepStrictEqual((await h.send('rack')).pre, [], 'the first strip is c now, with an empty rack');
  assert.ok((await h.feed(300)).length > 0, 'still flowing');
});

test('console: no levels without strips; the call bus\'s peak before the clamp shows clipping', { skip: !existsSync(EXE) && 'pf-host not built (npm run native:build)' }, async (t) => {
  const h = start();
  t.after(() => h.p.kill());
  await h.event('ready');
  let levels = 0;
  h.p.stderr.on('data', (d) => { levels += String(d).split('"event": "levels"').length - 1; });
  assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
  await sleep(300);
  assert.strictEqual(levels, 0, 'the one-strip protocol has no levels events (today\'s page re-renders on any unknown event)');
  // three strips of the 0.05 tone at +18 dB: 1.19 summed, past full scale
  assert.ok((await h.send('strips', { list: ['a', 'b', 'c'].map((id) => ({ id, inputs: [0] })) })).ok);
  for (const id of ['a', 'b', 'c']) assert.ok((await h.send('mix', { strip: id, gain: 18 })).ok);
  const lv = await h.fresh('levels');
  assert.ok(near(lv.bus.call.peak, 20 * Math.log10(3 * 0.05 * 10 ** (18 / 20)), 0.3) && lv.bus.monitor.peak === -100, `call bus over 0 dBFS, monitor off: ${JSON.stringify(lv.bus)}`);
  assert.ok(Math.max(...side(await h.feed(300), 0)) === 32767, 'the PCM itself is clamped');
});

test('console: 16 strips with dry files record 5 s with nothing dropped', { skip: !existsSync(EXE) && 'pf-host not built (npm run native:build)' }, async (t) => {
  const h = start();
  t.after(() => h.p.kill());
  await h.event('ready');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-16-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
  const ids = Array.from({ length: 16 }, (_, k) => `s${k}`);
  assert.ok((await h.send('strips', { list: ids.map((id, k) => ({ id, inputs: k % 2 ? [k % 4] : [0, 1] })) })).ok);
  assert.ok((await h.send('jam.arm', { takes: ids.map((strip) => ({ strip, file: path.join(dir, `${strip}.wav`), dry: path.join(dir, `${strip}-dry.wav`) })) })).ok);
  assert.ok((await h.send('jam.record', { on: true })).ok);
  await sleep(5000);
  const t0 = Date.now();
  assert.ok((await h.send('jam.stop')).ok);
  t.diagnostic(`jam.stop answered in ${Date.now() - t0} ms`);
  const done = await h.event('take.done');
  assert.strictEqual(done.dropped, 0, 'nothing dropped on the way to disk');
  assert.strictEqual(done.takes.length, 16);
  const lens = done.takes.flatMap((k) => [readWav(k.file)[0].length, readWav(k.dry.file)[0].length]);
  assert.ok(lens.every((n) => n === lens[0]) && lens[0] > 4 * 48000, `32 files, ${lens[0]} frames each`);
});

const lagFx = async (h) => { // a scanned effect that reports plug-in latency, added to strip a's rack
  for (const f of fxs) {
    const a = await h.send('add', { strip: 'a', side: 'pre', index: 0, file: f.file, uid: f.uid });
    if (a.ok && a.latencySamples > 0) return a;
    if (a.ok) await h.send('remove', { strip: 'a', slot: a.slot });
  }
  return null;
};
test('console: a strip\'s plug-in latency delays the track (sent or not) and places only its own take', { skip: (!existsSync(EXE) && 'pf-host not built') || (!fxs.length && 'no VST3 effect installed') }, async (t) => {
  const h = start();
  t.after(() => h.p.kill());
  await h.event('ready');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-lag-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
  assert.ok((await h.send('strips', { list: [{ id: 'a', inputs: [2] }, { id: 'b', inputs: [2] }] })).ok);
  const fx = await lagFx(h);
  if (!fx) return t.skip('no installed effect reports latency');
  const L = fx.latencySamples;
  t.diagnostic(`${fx.name}: ${L} samples`);
  assert.strictEqual((await h.fresh('stats')).trackDelaySamples, 128 + L, 'the track waits for the slowest rack');
  assert.ok((await h.send('mix', { strip: 'a', send: false })).ok);
  assert.strictEqual((await h.fresh('stats')).trackDelaySamples, 128 + L, 'Send off doesn\'t move the track');
  assert.ok((await h.send('jam.arm', { takes: [{ strip: 'a', file: path.join(dir, 'a.wav') }, { strip: 'b', file: path.join(dir, 'b.wav') }] })).ok);
  assert.ok((await h.send('jam.seek', { pos: 48000 })).ok && (await h.send('jam.record', { on: true })).ok);
  await sleep(700);
  assert.ok((await h.send('jam.stop')).ok);
  const done = await h.event('take.done');
  assert.deepStrictEqual(done.takes.map((k) => [k.strip, k.latencySamples, one(k).start]), [['a', 128 + L, 48000 - 128 - L], ['b', 128, 48000 - 128]], 'each take placed by its own rack');
});

test('console: a quit right after punch-out still finishes the FLAC (or leaves the whole WAV)', { skip: !existsSync(EXE) && 'pf-host not built (npm run native:build)' }, async (t) => {
  const h = start();
  t.after(() => h.p.kill());
  await h.event('ready');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-quit-flac-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, 'q.flac');
  assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
  assert.ok((await h.send('jam.arm', { file: f })).ok && (await h.send('jam.record', { on: true })).ok);
  await sleep(2000);
  assert.ok((await h.send('jam.stop')).ok);
  const exited = new Promise((r) => h.p.once('exit', r));
  h.p.stdin.end();
  assert.strictEqual(await Promise.race([exited, sleep(10000).then(() => 'timeout')]), 0);
  assert.ok((existsSync(f) && !existsSync(`${f}.wav`)) || readWav(`${f}.wav`)[0].length > 48000, 'the FLAC, or the whole WAV');
  assert.ok(!existsSync(path.join(dir, 'q.part.flac')), 'no half FLAC left');
});

test('voice bus: a bus-1 strip only on stdout channels 3 + 4, a bus-0 strip and the track only on 1 + 2', { skip: !existsSync(EXE) && 'pf-host not built (npm run native:build)' }, async (t) => {
  const h = start();
  t.after(() => h.p.kill());
  await h.event('ready');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-bus-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  clickWav(path.join(dir, 'a.wav'), 48000, 3, 4800);
  assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
  for (const bus of [2, -1, '1', 0.5, true]) assert.strictEqual((await h.send('strips', { list: [{ id: 'a', inputs: [0], bus }] })).ok, false, `bus ${bus} refused`);
  const s = await h.send('strips', { list: [{ id: 'guitar', inputs: [0] }, { id: 'vocal', inputs: [1], bus: 1 }] });
  assert.deepStrictEqual(s.strips, [{ id: 'guitar', inputs: [0], bus: 0 }, { id: 'vocal', inputs: [1], bus: 1 }]);
  await sleep(100);
  const b = await h.feed(600);
  const [L0, R0, L1, R1] = [0, 1, 2, 3].map((c) => side(b, c));
  assert.ok([L0, R0].every((x) => near(amp(x, 110), 0.05) && amp(x, 220) < 2e-4), `bus 0: the guitar (110 Hz) alone: ${amp(L0, 110)} ${amp(L0, 220)}`);
  assert.ok([L1, R1].every((x) => near(amp(x, 220), 0.05) && amp(x, 110) < 2e-4), `bus 1: the vocal (220 Hz) alone: ${amp(L1, 220)} ${amp(L1, 110)}`);
  const lv = await h.fresh('levels');
  assert.ok(near(lv.bus.call.peak, -26, 0.3) && near(lv.bus.voice.peak, -26, 0.3), JSON.stringify(lv.bus));
  // the jam timeline (the track bus) rides bus 0 only
  assert.ok((await h.send('mix', { strip: 'guitar', send: false })).ok && (await h.send('mix', { strip: 'vocal', send: false })).ok);
  assert.ok((await h.send('jam.load', { tracks: [{ clips: [{ file: path.join(dir, 'a.wav'), start: 0 }] }] })).ok && (await h.send('jam.play')).ok);
  await sleep(200);
  const c = await h.feed(800);
  assert.ok(clicks(side(c, 0)).length >= 5, 'the track on bus 0');
  assert.ok(side(c, 2).every((v) => v === 0) && side(c, 3).every((v) => v === 0), 'bus 1: exact silence (no track, the vocal not sent)');
  assert.ok((await h.send('jam.stop')).ok);
});

test('aux device: the null aux (its clock 0.1% fast) beside the null device: inputs after the main ones, drift-corrected with no underruns, takes placed in time with the guitar, off and close', { skip: !existsSync(EXE) && 'pf-host not built (npm run native:build)' }, async (t) => {
  const h = start();
  t.after(() => h.p.kill());
  await h.event('ready');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-aux-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = (n) => path.join(dir, n);
  clickWav(f('a.wav'), 48000, 3, 4800);
  const onA = (p) => (p - 2400) % 4800 === 0;
  const open = await h.send('open', { type: 'null', buffer: 64 });
  assert.ok(open.ok && open.mainInputs === 4 && open.aux === null && open.auxLatencySamples === 0 && open.inputNames.length === 4, JSON.stringify(open));
  assert.strictEqual((await h.send('aux', { type: 'nope', device: 'x' })).ok, false, 'no such type');
  const aux = await h.send('aux', { type: 'null', device: 'Test mic' });
  assert.ok(aux.ok, aux.error);
  assert.deepStrictEqual([aux.mainInputs, aux.aux, aux.inputNames.slice(4)], [4, 'Test mic', ['Test mic: 330 Hz', 'Test mic: 440 Hz + Out 1']]);
  assert.deepStrictEqual(aux.inputNames.slice(0, 4), open.inputNames);
  assert.ok(aux.auxLatencySamples > 64, JSON.stringify(aux));
  t.diagnostic(`auxLatencySamples ${aux.auxLatencySamples}`);

  // a strip on aux channel 1 (input 4): the 330 Hz tone at the engine's clock, continuously
  assert.ok((await h.send('strips', { list: [{ id: 'guitar', inputs: [0] }, { id: 'vocal', inputs: [4], bus: 1 }] })).ok);
  await sleep(3000); // settling
  const before = (await h.fresh('stats')).aux;
  const b = await h.feed(10500);
  const after = (await h.fresh('stats')).aux;
  t.diagnostic(`aux before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`);
  const v = side(b, 2), g = side(b, 0);
  assert.ok(v.length > 48000 * 9.5, `${v.length} frames`);
  const wins = Array.from({ length: Math.floor(v.length / 4800) }, (_, k) => amp(v.slice(k * 4800, (k + 1) * 4800), 330));
  t.diagnostic(`330 Hz per 0.1 s: min ${Math.min(...wins).toFixed(4)} max ${Math.max(...wins).toFixed(4)} over ${wins.length}`);
  assert.ok(wins.every((a) => near(a, 0.05, 0.003)), `the vocal: 330 Hz in every 0.1 s, no gap: ${wins.filter((a) => !near(a, 0.05, 0.003)).length} bad windows`);
  assert.strictEqual(hz(v), 330, '330 Hz at 48 kHz: the drift resampled away');
  assert.ok(near(amp(g, 110), 0.05) && amp(g, 330) < 2e-4, 'the guitar on bus 0 untouched');
  assert.deepStrictEqual([after.underruns - before.underruns, after.overruns - before.overruns], [0, 0], 'no underruns or overruns after settling');
  assert.ok(Math.abs(after.ratio - 1.001) < 3e-4, `the ratio follows the aux clock (0.1% fast): ${after.ratio}`);

  // a take of two strips: the guitar on the main loopback (input 3: out 1 back), the vocal on the aux mic (input 6: it
  // hears out 1 too, on its own clock): the timeline's clicks land in the same place in both
  assert.ok((await h.send('strips', { list: [{ id: 'guitar', inputs: [2] }, { id: 'vocal', inputs: [5], bus: 1 }] })).ok);
  assert.ok((await h.send('jam.load', { tracks: [{ clips: [{ file: f('a.wav'), start: 2400 }] }] })).ok);
  assert.ok((await h.send('monitor', { on: true })).ok, 'the track on out 1, no strip monitored');
  await sleep(500);
  assert.ok((await h.send('jam.arm', { takes: [{ strip: 'guitar', file: f('g.wav') }, { strip: 'vocal', file: f('v.wav') }] })).ok);
  assert.ok((await h.send('jam.seek', { pos: 24000 })).ok && (await h.send('jam.record', { on: true })).ok);
  await sleep(1500);
  assert.ok((await h.send('jam.stop')).ok);
  const done = await h.event('take.done');
  assert.strictEqual(done.dropped, 0);
  const [gt, vt] = done.takes;
  t.diagnostic(`guitar ${gt.latencySamples} ${JSON.stringify(gt.passes)}, vocal ${vt.latencySamples} ${JSON.stringify(vt.passes)}`);
  const gh = takeClicks(gt);
  assert.ok(gh.length >= 8 && gh.every(onA), `the guitar's clicks exactly on the timeline's: ${gh}`);
  const vh = (() => { const c = one(vt); return clicks(readWav(vt.file)[0], 0.15).map((k) => c.start + k - c.in); })();
  const err = vh.map((p) => p - (2400 + 4800 * Math.round((p - 2400) / 4800)));
  t.diagnostic(`vocal placement error (samples): ${err}`);
  assert.ok(vh.length >= 8 && err.every((e) => Math.abs(e) <= 96), `the vocal's within 2 ms of the guitar's: ${err}`);

  // aux off and close while the vocal uses it: it goes silent, nothing breaks
  const off = await h.send('aux', { off: true });
  assert.ok(off.ok && off.aux === null && off.inputNames.length === 4, JSON.stringify(off));
  await sleep(100);
  const s = await h.feed(500);
  assert.ok(side(s, 2).every((x) => x === 0) && side(s, 0).length > 48000 * 0.3, 'the vocal silent, the feed flowing');
  assert.ok((await h.send('aux', { type: 'null' })).ok);
  assert.ok((await h.send('close')).ok);
  assert.strictEqual((await h.send('stats')).aux, null, 'close closes the aux device too');
  assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok && (await h.send('aux', { type: 'null' })).ok);
  assert.ok((await h.feed(300)).length > 0, 'reopened');
});

test('aux device at 44.1 kHz (a Windows mic set so): opened at its own rate and resampled to 48 kHz: the tone at its pitch, continuous, takes in time', { skip: !existsSync(EXE) && 'pf-host not built (npm run native:build)' }, async (t) => {
  const h = start();
  t.after(() => h.p.kill());
  await h.event('ready');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-aux44-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = (n) => path.join(dir, n);
  clickWav(f('a.wav'), 48000, 3, 4800);
  assert.ok((await h.send('open', { type: 'null', buffer: 64 })).ok);
  const aux = await h.send('aux', { type: 'null', device: 'Null aux 44.1' });
  assert.ok(aux.ok && aux.auxRate === 44100 && aux.aux === 'Null aux 44.1' && aux.mainInputs === 4, JSON.stringify(aux));
  t.diagnostic(`auxLatencySamples ${aux.auxLatencySamples}`);

  assert.ok((await h.send('strips', { list: [{ id: 'guitar', inputs: [0] }, { id: 'vocal', inputs: [4], bus: 1 }] })).ok);
  await sleep(3000); // settling
  const before = (await h.fresh('stats')).aux;
  const b = await h.feed(5500);
  const after = (await h.fresh('stats')).aux;
  t.diagnostic(`aux before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`);
  const v = side(b, 2);
  assert.ok(v.length > 48000 * 5, `${v.length} frames`);
  // the frequency from the first and last rising zero crossings (interpolated)
  const ups = [];
  for (let i = 1; i < v.length; i++) if (v[i - 1] < 0 && v[i] >= 0) ups.push(i - 1 + -v[i - 1] / (v[i] - v[i - 1]));
  const freq = ((ups.length - 1) * 48000) / (ups.at(-1) - ups[0]);
  t.diagnostic(`vocal ${freq.toFixed(3)} Hz over ${(v.length / 48000).toFixed(2)} s`);
  assert.ok(Math.abs(freq - 330) <= 0.5, `330 Hz after resampling from 44.1 kHz: ${freq}`);
  const wins = Array.from({ length: Math.floor(v.length / 4800) }, (_, k) => amp(v.slice(k * 4800, (k + 1) * 4800), 330));
  t.diagnostic(`330 Hz per 0.1 s: min ${Math.min(...wins).toFixed(4)} max ${Math.max(...wins).toFixed(4)}`);
  assert.ok(wins.every((a) => near(a, 0.05, 0.003)), `no gap: ${wins.filter((a) => !near(a, 0.05, 0.003)).length} bad windows`);
  assert.deepStrictEqual([after.underruns - before.underruns, after.overruns - before.overruns], [0, 0], 'no underruns or overruns after settling');
  assert.ok(after.rate === 44100 && Math.abs(after.ratio - 0.91875 * 1.001) < 3e-4, `device frames per 48 kHz frame: ${after.ratio}`);

  // a take from it (input 5: it hears out 1) lands where the guitar's does (on the main loopback)
  assert.ok((await h.send('strips', { list: [{ id: 'guitar', inputs: [2] }, { id: 'vocal', inputs: [5], bus: 1 }] })).ok);
  assert.ok((await h.send('jam.load', { tracks: [{ clips: [{ file: f('a.wav'), start: 2400 }] }] })).ok);
  assert.ok((await h.send('monitor', { on: true })).ok);
  await sleep(500);
  assert.ok((await h.send('jam.arm', { takes: [{ strip: 'guitar', file: f('g.wav') }, { strip: 'vocal', file: f('v.wav') }] })).ok);
  assert.ok((await h.send('jam.seek', { pos: 24000 })).ok && (await h.send('jam.record', { on: true })).ok);
  await sleep(1500);
  assert.ok((await h.send('jam.stop')).ok);
  const td = await h.event('take.done'), [gt, vt] = td.takes;
  t.diagnostic(`take: underruns ${td.underruns}, stats ${JSON.stringify((await h.send('stats')).aux)}, guitar ${gt.latencySamples}, vocal ${vt.latencySamples} ${JSON.stringify(vt.passes)}`);
  const gh = takeClicks(gt);
  assert.ok(gh.length >= 8 && gh.every((p) => (p - 2400) % 4800 === 0), `the guitar's clicks on the timeline's: ${gh}`);
  const vh = (() => { const c = one(vt); return clicks(readWav(vt.file)[0], 0.15).map((k) => c.start + k - c.in); })();
  const err = vh.map((p) => p - (2400 + 4800 * Math.round((p - 2400) / 4800)));
  t.diagnostic(`vocal (44.1 kHz aux) placement error (samples): ${err}`);
  assert.ok(vh.length >= 8 && err.every((e) => Math.abs(e) <= 96), `within 2 ms of the guitar's: ${err}`);
});
