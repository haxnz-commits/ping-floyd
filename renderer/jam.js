/* global state, send, el, $, colorOf, urlFor, roomId, amAdmin, ask, setIcon, desktop, phoneLayout, openDrawer, myName, rtc, takePlace, ownerKey */
// ---------- jam room: a shared, stripped-down DAW timeline per song (rules.js jamChange). Anyone adds tracks, imports
// files and records takes; everyone in the room sees each change live. Metadata goes over the socket (welcome.jams,
// {t:'jams'}, {t:'jamSong'}, {t:'jamTicket'}, the roster's `rec`: the record lock), audio over HTTP (an upload ticket,
// then POST …/jam/<ticket>; GET …/jam/blob/<id>?key=<welcome.jamKey>).
// Two players: pf-host (desktop, while a Guitar or Vocal strip has the interface open: rtc.nativeUsers) plays the timeline
// on its track bus, so you hear it on your interface and the call carries it like the backing track (listen-along), and it
// records takes from every native strip's rack in one take; otherwise Web Audio plays it (the web app, or no native strip).
// The open song holds the mix (rtc.hold('jam')) when you have a native strip, so the interface opens without voice or the mixer.
// Positions are 48 kHz samples, as in pf-host. main.js keeps the files (jamFile: by blob or take id, never a path).
const RATE = 48000;
const TRACKS = 16, CLIPS = 128; // rules.js JAM: a song's tracks (pf-host's) and takes
const JAM_FILE_MAX = 50 * 2 ** 20; // rules.js JAM.FILE_MAX
const JAM_EXTS = ['flac', 'wav', 'mp3', 'ogg', 'aif', 'aiff']; // rules.js JAM.EXTS
const HEAD_W = 300; // the track heads column (computers), as in style.css
const jam = {
  list: [], key: null, openId: null, song: null,
  ctx: null, master: null, clickGain: null, clicks: null, chains: new Map(),
  buffers: new Map(), // blob id -> Promise<AudioBuffer>, decoded once
  peaks: new Map(), // blob id -> loudest sample per 5 ms (the waveform)
  downloads: new Map(), // desktop: blob id -> Promise (the file is in the disk cache)
  known: new Map(), // song id -> its clips as last seen (a deleted song's files leave the cache)
  tray: [], trayTo: {}, keeping: false, // your takes not kept yet (main's jamFile pending); strip -> the track to keep onto; compiling/uploading
  audition: null, // a tray pass playing with the song: { take, end }
  nudge: null, // a clip moved by the arrow keys: { c, t, from, timer }, sent once the keys rest
  fetches: 0, // downloads from the room server (tests: a reopened song comes from the local cache)
  pps: phoneLayout.matches ? 24 : 40, pos: 0, playing: null, timer: 0,
  click: localStorage.jamClick === 'on', countIn: Number(localStorage.jamCountIn ?? 1), snap: true, solo: new Set(), armed: {}, // armed: strip ('guitar' | 'vocal') -> track id
  loop: { on: false, from: 1, to: 5 },
  eng: null, // pf-host's player: { key (the clips it has), pos, playing, recording, at (when pos was true) }
  queue: Promise.resolve(), // pf-host commands, one at a time
  rec: null, // { state: 'locking' | 'recording' | 'stopping', song, tracks: {strip: track id?}, take, takes: [{strip, take}] }
  reqs: new Map(), nextReq: 1, rows: new Map(),
};
const ncall = (cmd, args) => window.pingFloyd.native.call(cmd, args);
const jamFile = (cmd, args) => window.pingFloyd.jamFile(cmd, args);
const engineOn = () => desktop && rtc.nativeOk && rtc.nativeUsers > 0; // a Guitar or Vocal strip has the interface open
// the native strips in the running mix, guitar first. shortcut: at most one Guitar and one Vocal strip (pf-host has 16)
const nativeStrips = () => { const s = rtc.nativeStrips?.(); return s?.length ? s : ['guitar']; };
const STRIP = { guitar: 'Guitar', vocal: 'Vocal' };
const stripList = (ss) => ss.map((x) => STRIP[x] ?? x).join(' and ');
const beat = () => (RATE * 60) / (jam.song?.bpm ?? 120); // samples
const bar = () => beat() * (jam.song?.beats ?? 4);
const clips = () => jam.song?.tracks.flatMap((t) => t.clips) ?? [];
const songEnd = () => Math.max(0, ...clips().map((c) => c.start + c.length));
const barOf = (pos) => Math.floor(pos / bar()) + 1;
const loopRange = () => ({ start: Math.round((jam.loop.from - 1) * bar()), end: Math.round((jam.loop.to - 1) * bar()) });
const httpBase = () => urlFor(state.address).replace(/^ws/, 'http'); // wss://…/room/x -> https://…/room/x; ws://ip:7777 -> http://ip:7777
const jamStatus = (text) => { $('jam-status').textContent = text; };
// The record locks (the roster's rec: the song; recTracks: its tracks a take lands on, none: the whole song, older apps)
const recorders = () => state.members.filter((m) => m.rec);
const othersIn = () => recorders().filter((m) => m.id !== state.me && m.rec === jam.song?.id); // others recording in the open song
const myRec = () => recorders().some((m) => m.id === state.me);
const songBusy = () => othersIn().length > 0; // the tempo, meter and Delete song wait
const heldBy = (id) => othersIn().find((m) => !m.recTracks || m.recTracks.includes(id)); // who has this track locked
const canEdit = () => desktop && !othersIn().some((m) => !m.recTracks); // a whole-song lock (an older app) stops everything
// the existing tracks your next take lands on (rules.js lock's tracks)
const armedIds = () => [...new Set(nativeStrips().map(armedTrack).filter((id) => id !== undefined))];
const recBlock = () => { const ids = armedIds(); return othersIn().find((m) => !m.recTracks || m.recTracks.some((id) => ids.includes(id))); };
const px = (samples) => (samples / RATE) * jam.pps;

// ---------- the list (sidebar; phones: in the drawer), with a dot on songs changed since you last opened them
const jamSeenKey = () => `jamSeen:${roomId(state.address)}`;
function seenAll() { try { return JSON.parse(localStorage[jamSeenKey()] ?? '{}'); } catch { return {}; } }
function markSeen(song) {
  const all = seenAll();
  if ((all[song.id] ?? 0) >= song.changed) return;
  for (const id of Object.keys(all)) if (!jam.list.some((s) => s.id === id)) delete all[id];
  all[song.id] = song.changed;
  localStorage[jamSeenKey()] = JSON.stringify(all);
  renderJams();
}
function gotJams(list, key) {
  jam.list = list;
  if (key !== undefined) jam.key = key;
  renderJams();
}
function renderJams() {
  const seen = seenAll(), recs = recorders();
  $('jams').replaceChildren(...jam.list.map((s) => {
    const b = el('button', { type: 'button', className: 'channel jam-song', title: `${s.bpm} BPM · ${s.trackCount} track${s.trackCount === 1 ? '' : 's'} · by ${s.by}` },
      el('span', { className: 'jam-song-name', textContent: `♫ ${s.name}` }));
    const here = recs.filter((m) => m.rec === s.id);
    if (here.length) b.append(el('span', { className: 'jam-rec-dot', textContent: 'REC', title: `${here.map((m) => m.name).join(', ')} ${here.length > 1 ? 'are' : 'is'} recording` }));
    b.append(el('span', { className: 'jam-count', textContent: String(s.trackCount) }), el('span', { className: 'jam-count-long', textContent: `${s.trackCount} track${s.trackCount === 1 ? '' : 's'}` }));
    b.dataset.id = s.id;
    b.classList.toggle('unread', (seen[s.id] ?? 0) < s.changed);
    b.setAttribute('aria-current', s.id === jam.openId);
    b.onclick = () => openSong(s.id);
    return el('li', {}, b);
  }));
  if (!jam.list.length) $('jams').append(el('li', { className: 'jam-empty', textContent: desktop ? 'No songs yet: + starts one.' : 'No songs yet.' }));
}
$('add-jam').onclick = () => send({ t: 'jam', do: 'new', name: 'New song', bpm: 120 });

// ---------- the song view (a dialog filling the window)
function openSong(id, song = null) {
  if (jam.openId !== id) { stopPlayback(); resetChains(); jam.solo.clear(); jam.armed = {}; jam.pos = 0; jam.rows.clear(); jam.downloads.clear(); $('jam-rows').replaceChildren(); jam.tray = []; jam.trayTo = {}; }
  // decoded audio is ~23 MB a stereo minute: keep only the open song's (every song's could run a phone tab out of memory)
  if (jam.decodedFor !== id) { jam.buffers.clear(); jam.decodedFor = id; }
  jam.openId = id;
  jam.song = song;
  openDrawer(false); // phones: the list was in the drawer
  if (!$('jam-dialog').open) {
    $('jam-dialog').showModal();
    $('jam-play').focus(); // not the name: it would stop updating
    if (desktop && rtc.nativeOk && rtc.inputs.some((i) => i.type === 'guitar' || i.type === 'vocal')) {
      rtc.audio().resume(); // inside the tap
      rtc.hold('jam').then(paintTransport, (e) => jamStatus(`Your interface didn't open: ${e.message}`));
    }
  }
  jamStatus('');
  if (song) { markSeen(song); renderSong(); } else {
    $('jam-name').value = jam.list.find((s) => s.id === id)?.name ?? '';
    send({ t: 'jam', do: 'open', song: id });
  }
  paintTransport();
  renderJams();
  checkPending();
}
function closeSong() {
  if (jam.rec) return ask('Stop recording? The take so far is kept.', 'Stop', () => { stopRecording(); $('jam-dialog').close(); });
  $('jam-dialog').close();
}
$('jam-close').onclick = closeSong;
$('jam-dialog').addEventListener('cancel', (e) => { e.preventDefault(); closeSong(); }); // Escape
$('jam-dialog').addEventListener('close', () => {
  if ($('jam-dialog').open) return; // the close event comes later: the song was opened again meanwhile
  stopPlayback();
  rtc.release('jam'); // the interface closes unless voice or the mixer still holds the mix
  const id = jam.openId;
  jam.openId = jam.song = null;
  renderJams();
  $('jams').querySelector(`[data-id="${CSS.escape(id ?? '')}"]`)?.focus(); // back where the song was opened
});
// Space plays and stops (outside text fields)
$('jam-dialog').addEventListener('keydown', (e) => {
  if (e.key !== ' ' || e.target.closest('input, select, textarea, button, [role="button"]')) return;
  e.preventDefault();
  togglePlay();
});
function gotJamSong({ song, from, created }) {
  if (song.deleted) {
    if (desktop && jam.known.has(song.id)) jamFile('forget', { clips: jam.known.get(song.id) }).catch(() => {});
    jam.known.delete(song.id);
  } else { // files that left the song (a deleted take, a take moved to the Drive) leave the cache
    const now = song.tracks.flatMap((t) => t.clips.map(({ blob, ext }) => ({ blob, ext })));
    const gone = (jam.known.get(song.id) ?? []).filter((c) => !now.some((x) => x.blob === c.blob));
    if (desktop && gone.length) jamFile('forget', { clips: gone }).catch(() => {});
    jam.known.set(song.id, now);
  }
  if (from === state.me && !song.deleted) markSeen(song);
  if (created && from === state.me) return openSong(song.id, song);
  if (song.id !== jam.openId) return;
  if (song.deleted) return $('jam-dialog').close();
  const was = jam.song;
  jam.song = song;
  markSeen(song);
  renderSong();
  if (!was) checkPending(); // just opened: a take of yours not uploaded yet?
  const tempo = was && (was.bpm !== song.bpm || was.beats !== song.beats); // the loop's bars and the click move with it
  if (tempo) paintLoop();
  if (engHas()) {
    if (tempo && jam.rec?.started) jam.stale = true; // pf-host's loop is fixed mid-take (the room refuses it anyway)
    else if (tempo) eng(async () => { await syncTempo(true); await syncLoop(); }).catch(engError);
    cacheAll().then(() => eng(engineSync)).catch(engError); // downloads first, then pf-host: a moved or new clip reloads it
  } else if (jam.playing) {
    const placed = (s) => JSON.stringify(s?.tracks.map((t) => t.clips.map((c) => [c.blob, c.start, c.in, c.length])));
    if (tempo || placed(was) !== placed(song)) browserPlay(nowPos()); else applyMix();
  }
}
function gotJamNotice(text) { if ($('jam-dialog').open && /jam|record|take|track|song|tempo|bar|room is full|pass/i.test(text)) jamStatus(text); }
function gotJamRoster() {
  renderJams();
  if (!$('jam-dialog').open) return;
  renderSong();
  paintTransport();
}
const editSong = (change) => send({ t: 'jam', do: 'edit', song: jam.song.id, ...change });
$('jam-name').onchange = () => canEdit() && jam.song && editSong({ name: $('jam-name').value });
$('jam-bpm').onchange = () => canEdit() && !songBusy() && jam.song && editSong({ bpm: Number($('jam-bpm').value) });
$('jam-beats').onchange = () => canEdit() && !songBusy() && jam.song && editSong({ beats: Number($('jam-beats').value) });
$('jam-delete').onclick = () => jam.song && ask(`Delete “${jam.song.name}” and all its takes, for everyone?`, 'Delete song', () => send({ t: 'jam', do: 'delsong', song: jam.song.id }));
$('jam-add-track').onclick = () => jam.song && canEdit() && send({ t: 'jam', do: 'addtrack', song: jam.song.id });
const editTrack = (t, change) => send({ t: 'jam', do: 'track', song: jam.song.id, track: t.id, ...change });
// a song, track or take I may delete (the servers' rule): its byKey is my ownerKey's SHA-256, or older items by my name, or I'm an admin
const mine = (x) => desktop && (amAdmin() || (x.byKey ? x.byKey === jam.byKey : x.by === myName()));
crypto.subtle.digest('SHA-256', new TextEncoder().encode(ownerKey())).then((h) => {
  jam.byKey = [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (jam.song) { jam.rows.clear(); $('jam-rows').replaceChildren(); renderSong(); }
});

// ---------- drawing
function renderSong() {
  const s = jam.song;
  if (!s) return;
  const ro = !canEdit();
  for (const [id, v] of [['jam-name', s.name], ['jam-bpm', s.bpm], ['jam-beats', s.beats]]) if (document.activeElement !== $(id)) $(id).value = v;
  $('jam-name').readOnly = ro;
  $('jam-bpm').readOnly = $('jam-beats').readOnly = ro || songBusy(); // the take's bars
  $('jam-add-track').disabled = $('jam-import').disabled = ro;
  $('jam-delete').hidden = !mine(s);
  $('jam-delete').disabled = ro || songBusy();
  paintLock();
  const box = $('jam-tracks');
  const head = phoneLayout.matches ? 0 : HEAD_W;
  const len = Math.max(30 * RATE, songEnd() + 2 * bar(), ((box.clientWidth - head) / jam.pps) * RATE);
  box.style.setProperty('--lane', `${Math.ceil(px(len))}px`);
  box.style.setProperty('--beat', `${px(beat())}px`);
  box.style.setProperty('--bar', `${px(bar())}px`);
  box.style.setProperty('--view', `${box.clientWidth}px`);
  const every = [1, 2, 4, 8, 16].find((n) => n * px(bar()) >= 36) ?? 32; // bar numbers that fit
  const band = $('jam-loop-band');
  $('jam-ruler').replaceChildren(band, ...Array.from({ length: Math.ceil(len / bar() / every) }, (_, i) => {
    const sp = el('span', { textContent: String(i * every + 1) });
    sp.style.left = `${px(i * every * bar())}px`;
    return sp;
  }));
  paintLoop();
  const rows = s.tracks.map((t, i) => {
    const held = ro || !!heldBy(t.id); // its takes and R wait for someone's take on it; its mix and name don't
    const key = JSON.stringify([t, i, jam.pps, s.bpm, s.beats, jam.solo.has(t.id), nativeStrips().map((x) => jam.armed[x] === t.id), ro, held, mine(t), t.clips.map(mine)]);
    const had = jam.rows.get(t.id);
    if (had && (had.key === key || had.row.contains(document.activeElement) && document.activeElement.matches('input'))) return had.row; // keep a row being typed in
    const row = trackRow(t, i, ro, held);
    jam.rows.set(t.id, { key, row });
    return row;
  });
  for (const id of jam.rows.keys()) if (!s.tracks.some((t) => t.id === id)) jam.rows.delete(id);
  if (!rows.length) rows.push(el('p', { className: 'jam-empty', textContent: desktop ? 'No tracks yet: import a file, add a track, or press Record.' : 'Nothing recorded yet.' }));
  if (rows.some((r, i) => $('jam-rows').children[i] !== r) || $('jam-rows').children.length !== rows.length) {
    // a rebuilt row keeps the keyboard where it was: the same clip (data-f), else the control with the same name
    const a = document.activeElement, focus = a?.dataset.f ?? a?.getAttribute('aria-label');
    $('jam-rows').replaceChildren(...rows);
    if (focus && !$('jam-rows').contains(document.activeElement)) [...$('jam-rows').querySelectorAll('[data-f], [aria-label]')].find((x) => (x.dataset.f ?? x.getAttribute('aria-label')) === focus)?.focus();
  }
  paintHead();
  paintMove();
  paintTray();
}
// The banner: who records where, and what waits for their take (rules.js jamChange); everything else stays open
function paintLock() {
  const quote = (ids) => ids.map((id) => `“${jam.song?.tracks.find((t) => t.id === id)?.name ?? 'a track'}”`).join(' and ');
  $('jam-lock').textContent = recorders().map((m) => {
    if (m.id === state.me) return 'You are recording: the room hears you in voice.';
    if (m.rec !== jam.openId) return `${m.name} is recording in “${jam.list.find((x) => x.id === m.rec)?.name ?? 'another song'}”.`;
    if (!m.recTracks) return `${m.name} is recording. Nothing can change until they stop; join their voice channel to hear them live.`; // an older app
    if (!m.recTracks.length) return `${m.name} is recording: the tempo and meter wait for the take.`;
    return `${m.name} is recording on ${quote(m.recTracks)}: ${m.recTracks.length > 1 ? 'those tracks' : 'that track'}, the tempo and the meter wait for the take.`;
  }).join(' ');
  $('jam-dialog').classList.toggle('locked', recorders().some((m) => m.rec === jam.openId));
  if (!songBusy() && / is recording/.test($('jam-status').textContent)) jamStatus(''); // a refusal from while it was locked
}
const pct = (g) => `${Math.round(g * 100)}%`;
const panText = (p) => (Math.abs(p) < 0.01 ? 'Centre' : `${Math.round(Math.abs(p) * 100)}% ${p < 0 ? 'left' : 'right'}`);
function toggle(cls, text, title, label, pressed, onclick, disabled) {
  const b = el('button', { type: 'button', className: `jam-tog ${cls}`, textContent: text, title, disabled });
  b.setAttribute('aria-pressed', !!pressed);
  b.setAttribute('aria-label', label);
  b.onclick = onclick;
  return b;
}
function trackRow(t, i, ro, held) {
  const color = colorOf(t.by), name = t.name;
  const label = el('input', { className: 'jam-label', value: name, maxLength: 40, readOnly: ro, autocomplete: 'off' });
  label.setAttribute('aria-label', `Name of track ${i + 1}`);
  label.onchange = () => editTrack(t, { name: label.value });
  const who = el('span', { className: 'jam-who', textContent: t.by });
  const range = (cls, min, max, value, aria, text, live, done) => {
    const r = el('input', { type: 'range', className: cls, min, max, step: 1, value, disabled: ro });
    r.setAttribute('aria-label', aria);
    r.setAttribute('aria-valuetext', text(Number(value)));
    r.oninput = () => { r.setAttribute('aria-valuetext', text(Number(r.value))); live(Number(r.value)); };
    r.onchange = () => done(Number(r.value));
    return r;
  };
  const vol = range('jam-vol', 0, 200, Math.round(t.gain * 100), `Volume of ${name}`, (v) => pct(v / 100), (v) => { t.gain = v / 100; applyMix(); }, (v) => editTrack(t, { gain: v / 100 }));
  const pan = range('jam-pan', -100, 100, Math.round(t.pan * 100), `Pan of ${name}`, (v) => panText(v / 100), (v) => { t.pan = v / 100; applyMix(); }, (v) => editTrack(t, { pan: v / 100 }));
  vol.title = 'Volume (for everyone)';
  pan.title = 'Pan (for everyone)';
  const ctl = el('div', { className: 'jam-ctl' },
    toggle('st', t.stereo ? 'ST' : 'MO', 'Stereo or mono (for everyone)', `Mono ${name}`, !t.stereo, () => editTrack(t, { stereo: !t.stereo }), ro),
    toggle('m', 'M', 'Mute (for everyone)', `Mute ${name}`, t.mute, () => editTrack(t, { mute: !t.mute }), ro),
    toggle('s', 'S', 'Solo (only for you)', `Solo ${name}`, jam.solo.has(t.id), () => { jam.solo.has(t.id) ? jam.solo.delete(t.id) : jam.solo.add(t.id); applyMix(); renderSong(); }));
  if (desktop) { // one native strip: R toggles it here; two: a menu picks which strip records here
    const ss = nativeStrips(), on = ss.filter((x) => jam.armed[x] === t.id);
    const arm = (x, id) => { if (id) jam.armed[x] = id; else delete jam.armed[x]; renderSong(); paintHow(); };
    const r = toggle('r', 'R', ss.length > 1 ? `Record your next take here: ${on.length ? stripList(on) : 'nothing armed'} (else a new track per strip)` : 'Record your next take onto this track (else a new track)',
      `Record onto ${name}`, on.length, ss.length > 1
        ? () => openMenu(r, [...ss.map((x) => [`Record ${x} here`, () => arm(x, t.id)]), ['Disarm', () => on.forEach((x) => arm(x, null))]])
        : () => arm(ss[0], on.length ? null : t.id), held);
    if (ss.length > 1) r.setAttribute('aria-haspopup', 'menu');
    ctl.append(r);
  }
  if (desktop && t.clips.every(mine)) {
    const del = el('button', { type: 'button', className: 'jam-del', textContent: '×', title: 'Delete this track', disabled: held });
    del.setAttribute('aria-label', `Delete ${name}`);
    del.onclick = () => ask(`Delete “${name}”${t.clips.length ? ' and its takes' : ''} for everyone?`, 'Delete', () => send({ t: 'jam', do: 'deltrack', song: jam.song.id, track: t.id }));
    ctl.append(del);
  }
  const cell = el('div', { className: 'jam-head-cell' }, el('div', { className: 'jam-title' }, label, who), el('div', { className: 'jam-faders' }, vol, pan), ctl);
  const lane = el('div', { className: 'jam-lane' });
  lane.onpointerdown = (e) => e.target === lane && seekAt(e, lane);
  for (const c of t.clips) lane.append(clipBox(t, c, color, held, lane));
  const row = el('div', { className: `jam-row${t.mute ? ' muted' : ''}` }, cell, lane);
  row.dataset.id = t.id;
  row.style.setProperty('--c', color);
  return row;
}
// A clip: a slider (its place, by bar) holding the waveform; beside it, not inside, a loop take's pass buttons and the
// tools (× and ⋯, shown on hover or focus). The wrapper moves as one.
function clipBox(t, c, color, ro, lane) {
  const w = el('div', { className: 'jam-clipw' });
  w.style.width = `${Math.max(2, px(c.length))}px`;
  const box = el('div', { className: 'jam-clip', tabIndex: 0, title: `Take by ${c.by}${ro ? '' : ': drag to move (snaps to beats; Alt or Shift: free)'}` });
  box.setAttribute('role', 'slider');
  box.dataset.f = `clip-${c.id}`;
  box.setAttribute('aria-label', `Take by ${c.by}, ${(c.length / RATE).toFixed(1)} s${c.lanes ? `, pass ${c.lane + 1} of ${c.lanes.length}` : ''}`);
  box.setAttribute('aria-valuemin', 1);
  box.setAttribute('aria-valuemax', Math.ceil((RATE * 3600) / bar()));
  if (ro) box.setAttribute('aria-readonly', 'true');
  else box.setAttribute('aria-description', `Left and right arrows move it a beat (Shift: a bar, Alt: 10 ms)${mine(c) ? '; Delete deletes it' : ''}; the menu key for more.`);
  const place = () => {
    w.style.left = `${px(c.start)}px`;
    box.setAttribute('aria-valuenow', barOf(c.start));
    box.setAttribute('aria-valuetext', `bar ${barOf(c.start)}`);
  };
  place();
  const canvas = el('canvas');
  box.append(canvas);
  w.append(box);
  if (c.lanes) { // a loop take: one button per pass, the playing one lit; pick another (for everyone)
    const lanes = el('div', { className: 'jam-lanes', role: 'group' });
    lanes.setAttribute('aria-label', `Passes of the take at bar ${barOf(c.start)}`);
    c.lanes.forEach((_, k) => {
      const b = toggle('lane', String(k + 1), `Pass ${k + 1}`, `Pass ${k + 1} of the take at bar ${barOf(c.start)}`, k === c.lane,
        () => { if (k !== c.lane) send({ t: 'jam', do: 'clip', song: jam.song.id, track: t.id, clip: c.id, lane: k }); }, ro);
      b.dataset.f = `pass-${c.id}-${k}`;
      lanes.append(b);
    });
    w.append(lanes);
    w.classList.add('has-lanes');
  }
  drawWave(canvas, c, color);
  loadWave(w, box, canvas, c, color);
  if (ro) { box.onpointerdown = (e) => seekAt(e, lane); return w; }
  const del = () => ask(`Delete this take by ${c.by} for everyone?`, 'Delete', () => send({ t: 'jam', do: 'delclip', song: jam.song.id, track: t.id, clip: c.id }));
  const items = () => [['Move to the playhead', () => moveClip(t, c, Math.max(0, Math.round(nowPos())))], ...(mine(c) ? [['Delete take', del]] : [])];
  const tools = el('div', { className: 'jam-clip-tools' });
  if (mine(c)) {
    const x = el('button', { type: 'button', className: 'jam-tool', textContent: '×', title: 'Delete this take', onclick: del });
    x.setAttribute('aria-label', `Delete the take by ${c.by} at bar ${barOf(c.start)}`);
    tools.append(x);
  }
  const more = el('button', { type: 'button', className: 'jam-tool', textContent: '⋯', title: 'More' });
  more.setAttribute('aria-label', `More for the take by ${c.by} at bar ${barOf(c.start)}`);
  more.setAttribute('aria-haspopup', 'menu');
  more.onclick = () => openMenu(more, items());
  tools.append(more);
  w.append(tools);
  draggable(box, w, t, c, lane);
  box.oncontextmenu = (e) => { e.preventDefault(); openMenu(box, items()); };
  const arrow = (e) => e.key === 'ArrowLeft' || e.key === 'ArrowRight';
  box.onkeydown = (e) => {
    if (arrow(e)) { // moves here at once; sent once the keys rest
      e.preventDefault();
      if (jam.nudge?.c !== c) { commitNudge(); jam.nudge = { c, t, from: c.start }; }
      const step = e.shiftKey ? bar() : e.altKey ? RATE / 100 : beat();
      c.start = Math.max(0, Math.round(c.start + (e.key === 'ArrowLeft' ? -step : step)));
      place();
      clearTimeout(jam.nudge.timer);
      jam.nudge.timer = setTimeout(commitNudge, 300);
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && mine(c)) {
      e.preventDefault();
      del();
    } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      openMenu(box, items());
    }
  };
  box.onkeyup = (e) => arrow(e) && commitNudge();
  return w;
}
function commitNudge() {
  const n = jam.nudge;
  if (!n) return;
  clearTimeout(n.timer);
  jam.nudge = null;
  if (n.c.start !== n.from) send({ t: 'jam', do: 'clip', song: jam.song.id, track: n.t.id, clip: n.c.id, start: n.c.start });
}
// a small menu (a popover) under its button: [[text, action]]
const menu = el('div', { className: 'jam-menu', role: 'menu' });
menu.popover = 'auto';
$('jam-dialog').append(menu);
function openMenu(anchor, items) {
  menu.replaceChildren(...items.map(([text, act]) => {
    const b = el('button', { type: 'button', role: 'menuitem', textContent: text });
    b.onclick = () => { menu.hidePopover(); anchor.focus(); act(); };
    return b;
  }));
  menu.showPopover();
  const at = anchor.getBoundingClientRect();
  menu.style.left = `${Math.min(at.left, innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${at.bottom + 4}px`;
  menu.querySelector('button')?.focus();
}
menu.onkeydown = (e) => { // up and down through the items
  const all = [...menu.querySelectorAll('button')], i = all.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus(); }
};
// The waveform of the clip's part of its file: the loudest sample per pixel column, mirrored around the middle
function drawWave(canvas, c, color) {
  const w = Math.max(2, px(c.length)), h = 52, dpr = devicePixelRatio || 1;
  canvas.width = Math.min(4096, Math.round(w * dpr)); // past that it's stretched (a long take, zoomed in): canvases have a memory cap
  canvas.height = h * dpr;
  canvas.style.width = `${w}px`;
  const peaks = jam.peaks.get(c.blob);
  if (!peaks) return;
  const g = canvas.getContext('2d');
  g.fillStyle = color;
  const from = c.in / 240, per = c.length / 240 / canvas.width, mid = canvas.height / 2; // a peak per 240 samples (5 ms)
  for (let x = 0; x < canvas.width; x++) {
    let a = 0;
    for (let i = Math.floor(from + x * per), end = Math.max(i + 1, Math.floor(from + (x + 1) * per)); i < end && i < peaks.length; i++) a = Math.max(a, peaks[i]);
    const y = Math.max(dpr / 2, Math.min(1, a) * mid * 0.95);
    g.fillRect(x, mid - y, 1, 2 * y);
  }
}
// The clip's waveform. A take that won't download or decode says why on the clip itself (the status line gets
// overwritten), with Retry: it drops the failed download, the cached file and the buffer, and loads it again.
function loadWave(w, box, canvas, c, color) {
  if (jam.peaks.has(c.blob)) return;
  bufferOf(c).then(() => drawWave(canvas, c, color)).catch((e) => {
    const label = box.getAttribute('aria-label'), why = `Couldn't load: ${e.message}`;
    const msg = el('span', { className: 'jam-clip-err', textContent: why });
    const retry = el('button', { type: 'button', className: 'jam-retry', textContent: 'Retry' });
    retry.setAttribute('aria-label', `Retry loading the take by ${c.by} at bar ${barOf(c.start)}`);
    retry.onclick = async () => {
      msg.remove();
      retry.remove();
      box.setAttribute('aria-label', label);
      box.focus();
      jam.downloads.delete(c.blob); // a download that worked but won't decode (a failed one is dropped already)
      if (desktop) await jamFile('forget', { clips: [{ blob: c.blob, ext: c.ext }] }).catch(() => {}); // maybe a broken file
      loadWave(w, box, canvas, c, color);
      if (engHas()) cacheAll().then(() => eng(engineSync)).catch(engError); // pf-host skipped it: load the song again
    };
    box.setAttribute('aria-label', `${label}. ${why}`);
    box.append(msg);
    w.append(retry);
  });
}
function seekAt(e, lane) {
  if (jam.rec) return;
  seek(Math.max(0, Math.round(((e.clientX - lane.getBoundingClientRect().left) / jam.pps) * RATE)));
}
$('jam-ruler').onpointerdown = (e) => seekAt(e, $('jam-ruler'));
// Drag a clip sideways: its start for everyone. Snapping moves it by whole beats, so a take keeps its own timing.
function draggable(box, w, t, c, lane) {
  box.onpointerdown = (e) => {
    if (e.button !== 0) return;
    try { box.setPointerCapture(e.pointerId); } catch {}
    const x0 = e.clientX;
    let moved = false, start = c.start;
    box.onpointermove = (ev) => {
      if (!moved && Math.abs(ev.clientX - x0) < 3) return;
      moved = true;
      const dx = ((ev.clientX - x0) / jam.pps) * RATE;
      const free = !jam.snap || ev.altKey || ev.shiftKey;
      start = Math.max(0, Math.round(c.start + (free ? dx : Math.round(dx / beat()) * beat())));
      w.style.left = `${px(start)}px`;
    };
    box.onpointerup = box.onpointercancel = () => {
      box.onpointermove = box.onpointerup = box.onpointercancel = null;
      if (!moved) return seekAt(e, lane);
      moveClip(t, c, start);
    };
  };
}

// ---------- audio files: from the local disk cache (desktop) or the room server, decoded once
async function fetchBlob(c) {
  jam.fetches++;
  const res = await fetch(`${httpBase()}/jam/blob/${encodeURIComponent(c.blob)}?key=${encodeURIComponent(jam.key ?? '')}`);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `download failed (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}
// desktop: the clip's file in the disk cache (pf-host plays it from there), downloaded once
function cacheOf(c) {
  if (!jam.downloads.has(c.blob)) {
    const p = (async () => {
      if ((await jamFile('has', { clips: [{ blob: c.blob, ext: c.ext }] })).length) return;
      await jamFile('put', { blob: c.blob, ext: c.ext, bytes: await fetchBlob(c) });
    })();
    p.catch(() => jam.downloads.delete(c.blob)); // tried again next time
    jam.downloads.set(c.blob, p);
  }
  return jam.downloads.get(c.blob);
}
const cacheAll = () => Promise.allSettled(clips().map(cacheOf));
async function bytesOf(c) {
  if (!desktop) return fetchBlob(c);
  try { await cacheOf(c); return await jamFile('get', { blob: c.blob, ext: c.ext }); } catch { return fetchBlob(c); } // e.g. a full disk
}
function bufferOf(c) {
  if (!jam.buffers.has(c.blob)) {
    const p = bytesOf(c).then((b) => ctxOf().decodeAudioData(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))).then((buf) => {
      jam.peaks.set(c.blob, peaksOf(buf));
      if (engineOn()) jam.buffers.delete(c.blob); // pf-host plays it: only the waveform stays (decoded on demand for Web Audio)
      return buf;
    });
    p.catch(() => jam.buffers.delete(c.blob)); // a later render tries again
    jam.buffers.set(c.blob, p);
  }
  return jam.buffers.get(c.blob);
}
// the loudest sample per 240 (5 ms at 48 kHz) over every channel
function peaksOf(buf) {
  const chans = Array.from({ length: buf.numberOfChannels }, (_, k) => buf.getChannelData(k));
  const out = new Float32Array(Math.ceil(buf.length / 240));
  for (const d of chans) for (let i = 0; i < d.length; i++) { const v = Math.abs(d[i]); if (v > out[(i / 240) | 0]) out[(i / 240) | 0] = v; }
  return out;
}

// ---------- playback. play/stop/seek go to pf-host when it plays the song, else to Web Audio.
// pf-host has the open song (and is still there: the interface closes when nothing holds the mix)
const engHas = () => engineOn() && !!jam.eng?.loaded && jam.eng.loaded === jam.openId;
const engPlaying = () => engHas() && (jam.eng.playing || jam.eng.recording);
function nowPos() {
  if (jam.playing?.next && jam.ctx.currentTime >= jam.playing.next.t0) jam.playing = jam.playing.next; // the loop wrapped
  if (engPlaying()) {
    let p = jam.eng.pos + ((performance.now() - jam.eng.at) * RATE) / 1000;
    const l = jam.eng.loop;
    if (l && p >= l.end) p = l.start + ((p - l.start) % (l.end - l.start));
    return p;
  }
  if (engHas() && !jam.playing) return jam.eng.pos;
  return jam.playing ? (jam.playing.from + Math.max(0, jam.ctx.currentTime - jam.playing.t0)) * RATE : jam.pos;
}
const jamPlaying = () => !!jam.playing || engPlaying();
function togglePlay() {
  if (jam.rec) return stopRecording();
  if (jamPlaying()) return stopPlayback();
  play();
}
async function play(from = nowPos()) {
  if (engineOn()) {
    return eng(async () => {
      if (!(await engineSync())) return;
      await syncTempo(true); // no count-in for playing
      engState(await ncall('jam.seek', { pos: Math.round(from) }));
      engState(await ncall('jam.play'));
    }).catch(engError);
  }
  browserPlay(from);
}
function stopPlayback() {
  if (engPlaying() && !jam.rec) eng(async () => engState(await ncall('jam.stop'))).catch(engError);
  if (jam.audition) { jam.audition = null; eng(engineSync).catch(engError); } // the song back into pf-host
  browserStop();
}
function seek(pos) {
  jam.pos = pos;
  if (engHas()) eng(async () => engState(await ncall('jam.seek', { pos: Math.round(pos) }))).catch(engError);
  else if (jam.playing) browserPlay(pos);
  paintHead();
}
$('jam-play').onclick = togglePlay;
$('jam-start').onclick = () => !jam.rec && seek(jam.loop.on ? loopRange().start : 0);
$('jam-click').onclick = () => { jam.click = !jam.click; localStorage.jamClick = jam.click ? 'on' : 'off'; paintTransport(); syncTempo(); };
// Recording offset (ms, per interface): moves takes earlier (+) for converter delay the driver doesn't report
const guitarDevice = () => (rtc.inputs.find((i) => i.type === 'guitar') ?? rtc.inputs.find((i) => i.type === 'vocal'))?.native?.device || 'default'; // they share pf-host's device
const offsetMs = () => Number(localStorage[`jamOffset:${guitarDevice()}`]) || 0;
$('jam-offset').onchange = () => {
  const ms = Math.max(-1000, Math.min(1000, Number($('jam-offset').value) || 0));
  localStorage[`jamOffset:${guitarDevice()}`] = ms;
  $('jam-offset').value = ms;
};
$('jam-countin').onchange = () => { jam.countIn = Number($('jam-countin').value); localStorage.jamCountIn = jam.countIn; }; // sent when a take starts
$('jam-snap').onclick = () => { jam.snap = !jam.snap; paintTransport(); };
$('jam-loop').onclick = () => { jam.loop.on = !jam.loop.on; loopChanged(); };
$('jam-loop-from').onchange = $('jam-loop-to').onchange = () => {
  const from = Math.max(1, Math.round(Number($('jam-loop-from').value)) || 1);
  jam.loop = { ...jam.loop, from, to: Math.max(from, Math.round(Number($('jam-loop-to').value)) || from) + 1 };
  loopChanged();
};
function loopChanged() {
  paintLoop();
  paintTransport();
  if (engHas()) eng(syncLoop).catch(engError);
  else if (jam.playing) browserPlay(nowPos());
}
function paintLoop() {
  $('jam-loop-from').value = jam.loop.from;
  $('jam-loop-to').value = jam.loop.to - 1;
  const { start, end } = loopRange(), band = $('jam-loop-band'), box = $('jam-tracks');
  band.hidden = !jam.loop.on;
  band.style.left = `${px(start)}px`;
  band.style.width = `${px(end - start)}px`;
  box.classList.toggle('looping', jam.loop.on); // shaded down every lane too
  box.style.setProperty('--loop-l', `${px(start)}px`);
  box.style.setProperty('--loop-w', `${px(end - start)}px`);
  $('jam-loop').title = `Loop bars ${jam.loop.from}–${jam.loop.to - 1} (record a loop: a take per pass)`;
}
const zoom = (f) => { jam.pps = Math.min(200, Math.max(8, jam.pps * f)); jam.rows.clear(); renderSong(); };
$('jam-zoom-in').onclick = () => zoom(1.5);
$('jam-zoom-out').onclick = () => zoom(1 / 1.5);
addEventListener('resize', () => $('jam-dialog').open && renderSong());

function frame() {
  jam.raf = 0;
  paintHead();
  // the transport stops at the end of the last clip (not while looping or recording)
  if (jamPlaying() && !jam.rec && !jam.audition && !jam.loop.on && songEnd() > 0 && nowPos() > songEnd() + 0.3 * RATE) { stopPlayback(); seek(0); }
  if (jam.audition && engPlaying() && nowPos() > jam.audition.end + RATE / 2) stopPlayback(); // a tray pass heard through
  if ((jamPlaying() || jam.rec) && $('jam-dialog').open) jam.raf = requestAnimationFrame(frame);
}
const jamClock = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
function paintHead() {
  const pos = Math.max(0, nowPos());
  $('jam-tracks').style.setProperty('--ph', `${px(pos)}px`);
  $('jam-time').textContent = jamClock(pos / RATE);
  $('jam-bar').textContent = engPlaying() && jam.eng.counting ? 'count-in' : `${Math.floor(pos / bar()) + 1}.${Math.floor((pos % bar()) / beat()) + 1}`;
}
function paintTransport() {
  const on = jamPlaying() || !!jam.rec;
  setIcon($('jam-play'), on ? 'pause' : 'play', jam.rec ? 'Stop recording' : on ? 'Stop' : 'Play');
  $('jam-click').setAttribute('aria-pressed', jam.click);
  $('jam-snap').setAttribute('aria-pressed', jam.snap);
  $('jam-loop').setAttribute('aria-pressed', jam.loop.on);
  $('jam-countin').value = String(jam.countIn);
  $('jam-loop-from').disabled = $('jam-loop-to').disabled = $('jam-loop').disabled = $('jam-start').disabled = !!jam.rec;
  const recBtn = $('jam-rec');
  recBtn.setAttribute('aria-pressed', !!jam.rec);
  recBtn.textContent = !jam.rec ? 'Record' : jam.rec.state === 'locking' ? 'Cancel' : jam.rec.state === 'stopping' ? 'Saving…' : 'Stop';
  const block = recBlock();
  recBtn.disabled = !jam.rec && (!engineOn() || !!block || !jam.song) || jam.rec?.state === 'stopping';
  const why = jam.rec || !desktop ? '' : !rtc.nativeOk ? 'Needs the Windows or macOS app' : !engineOn() ? 'Needs a Guitar or Vocal strip (Mixer → Add guitar / Add vocal)'
    : block ? `${block.name} is recording ${block.recTracks ? 'on the track you armed' : 'in this song'}` : '';
  $('jam-rec-why').textContent = why;
  recBtn.title = why || (jam.rec?.state === 'locking' ? 'Stop starting the take' : `Record a take from your ${stripList(nativeStrips())} strip${nativeStrips().length > 1 ? 's' : ''}`);
  paintHow();
  paintTray();
  if (on && !jam.raf) jam.raf = requestAnimationFrame(frame);
}
function paintHow() {
  if (!desktop || !jam.song) return;
  const ss = nativeStrips(), onto = (x) => { const t = jam.song.tracks.find((k) => k.id === jam.armed[x]); return t ? `“${t.name}”` : 'a new track'; };
  if (document.activeElement !== $('jam-offset')) $('jam-offset').value = offsetMs(); // this interface's
  $('jam-how').textContent = !rtc.nativeOk ? 'Recording needs the guitar engine (the Windows or macOS app).'
    : !engineOn() ? 'To record: add a Guitar strip or a Vocal strip (Mixer → Add guitar / Add vocal), then open the song again. It then plays through your interface, and in voice the room hears it too.'
      : `${ss.length > 1 ? `Record takes your ${stripList(ss)} strips (their racks) at once: ${ss.map((x) => `${STRIP[x] ?? x} onto ${onto(x)}`).join(', ')}; in voice the room hears the song and you (unless a strip's Send is off).`
        : `Record takes your ${STRIP[ss[0]] ?? ss[0]} strip (its rack) onto ${onto(ss[0])}; in voice the room hears the song and you (unless the strip's Send is off).`}${state.drive?.linked ? '' : ' A take can be up to about 4 minutes (the room\'s storage: 50 MB a file; a linked Google Drive allows far more).'}`;
}

// ---------- pf-host (desktop, a Guitar strip open): the song is loaded into it from the local cache
const eng = (fn) => (jam.queue = jam.queue.catch(() => {}).then(fn)); // one command chain at a time
function engState(r) {
  if (!r || typeof r !== 'object') return;
  jam.eng = { ...jam.eng, pos: r.pos ?? jam.eng?.pos ?? 0, playing: !!r.playing, recording: !!r.recording, counting: !!r.counting, loop: r.loop ?? null, at: performance.now() };
  paintTransport();
}
function engError(e) { jamStatus(`Guitar engine: ${e.message}`); paintTransport(); }
const clipOf = ({ blob, ext, start, in: at, length }) => ({ blob, ext, start, in: at, length });
const mixOf = (t) => ({ gain: t.gain, pan: t.pan, mute: t.mute, solo: jam.solo.has(t.id), stereo: t.stereo });
// The open song into pf-host if its clips changed (downloading what isn't cached), else just the mix. false: no engine.
async function engineSync() {
  const s = jam.song;
  if (!engineOn() || !s) return false;
  const key = JSON.stringify([s.id, s.tracks.map((t) => t.clips.map((c) => [c.blob, c.start, c.in, c.length]))]);
  if (jam.eng?.key !== key && jam.rec?.started) { jam.stale = true; await applyEngineMix(); return true; } // pf-host refuses jam.load mid-take: takeEnded
  if (jam.eng?.key !== key) {
    const all = clips(), slow = setTimeout(() => jamStatus('Downloading takes…'), 300);
    const got = await Promise.allSettled(all.map(cacheOf)); // done already, except for Play's first load
    clearTimeout(slow);
    const ok = new Set(all.filter((_, i) => got[i].status === 'fulfilled')), skipped = all.filter((c) => !ok.has(c));
    if (skipped.length || /^(Downloading takes|Couldn't download)/.test($('jam-status').textContent)) {
      jamStatus(skipped.length ? `Couldn't download ${skipped.map((c) => `the take by ${c.by} at bar ${barOf(c.start)}`).join(', ')}: playing without ${skipped.length === 1 ? 'it' : 'them'}.` : '');
    }
    const was = jam.eng?.loaded === s.id && jam.eng.playing ? nowPos() : null;
    engState(await ncall('jam.load', { tracks: s.tracks.map((t) => ({ ...mixOf(t), clips: t.clips.filter((c) => ok.has(c)).map(clipOf) })) }));
    jam.eng = { ...jam.eng, key: skipped.length ? null : key, loaded: s.id, ids: s.tracks.map((t) => t.id).join() }; // null: tried again on the next change or play
    await syncTempo(true);
    await syncLoop();
    if (was !== null) { engState(await ncall('jam.seek', { pos: Math.round(was) })); engState(await ncall('jam.play')); } // someone changed the song: play on
  } else await applyEngineMix();
  return true;
}
async function applyEngineMix() { // jam.mix is by index: only while pf-host has the same tracks in the same order
  if (jam.eng?.ids !== jam.song.tracks.map((t) => t.id).join()) return;
  for (const [i, t] of jam.song.tracks.entries()) await ncall('jam.mix', { track: i, ...mixOf(t) });
}
// The room's tempo and meter, your click and count-in (pf-host's metronome: your monitor only, never the call or a take)
// your take ended (or never began): what others changed meanwhile goes to pf-host once
function takeEnded() {
  if (!jam.stale) return;
  jam.stale = false;
  if (jam.eng) jam.eng.key = null;
  if (engHas()) cacheAll().then(() => eng(engineSync)).catch(engError);
}
async function syncTempo(now, countIn = 0) { // countIn: only for a take (Play never counts in)
  if (!jam.song || !engHas()) return;
  const run = () => ncall('jam.tempo', { bpm: jam.song.bpm, beats: jam.song.beats, click: jam.click, level: 0.5, countIn }).catch(() => {}); // an older engine has none
  return now ? run() : eng(run);
}
async function syncLoop() {
  const { start, end } = loopRange();
  engState(await ncall('jam.loop', jam.loop.on ? { start, end } : {}));
}
function gotJamEngine(ev) {
  if (ev.event === 'jam') return engState(ev);
  if (ev.event === 'stats') return $('jam-dialog').open && paintTransport(); // the interface is open: Record can go
  if (ev.event === 'take.done') return gotTake(ev);
  if (ev.event === 'restarting' || ev.event === 'closed' || ev.event === 'restarted' || ev.event === 'error' && /keeps stopping|couldn't restart/.test(ev.message)) {
    jam.eng = null; // loaded again on the next play
    if (jam.rec && ev.event !== 'restarted') { // the take so far is kept (main: pending), offered to upload
      jam.rec = null;
      unlock();
      jamStatus('The guitar engine stopped while you recorded: the take so far is in your takes below.');
      checkPending();
    }
    paintTransport();
  }
}

// ---------- Web Audio (the web app; the desktop app without a Guitar strip): one AudioContext at 48 kHz on your chosen output
function ctxOf() {
  if (!jam.ctx) {
    jam.ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: RATE });
    jam.master = new GainNode(jam.ctx);
    jam.master.connect(jam.ctx.destination);
    jam.clickGain = new GainNode(jam.ctx, { gain: 0.5 });
    jam.clickGain.connect(jam.master);
    jam.clicks = [clickBuffer(jam.ctx, 1760), clickBuffer(jam.ctx, 1320)]; // the bar's first beat, the others
  }
  if (state.outputId && jam.ctx.sinkId !== state.outputId) jam.ctx.setSinkId?.(state.outputId).catch(() => {}); // like friends' voices
  return jam.ctx;
}
function clickBuffer(ctx, freq) { // a short decaying sine
  const n = Math.round(ctx.sampleRate * 0.03), buf = new AudioBuffer({ length: n, sampleRate: ctx.sampleRate }), d = buf.getChannelData(0);
  for (let i = 0; i < n; i++) d[i] = Math.sin((2 * Math.PI * freq * i) / ctx.sampleRate) * Math.exp(-i / (ctx.sampleRate * 0.004)) * 0.9;
  return buf;
}
// a track: its gain (mono: one channel, the sum) into a panner
function chainOf(id) {
  if (!jam.chains.has(id)) {
    const gain = new GainNode(ctxOf(), { channelCountMode: 'explicit', channelCount: 2 });
    const pan = new StereoPannerNode(jam.ctx);
    gain.connect(pan).connect(jam.master);
    jam.chains.set(id, { gain, pan });
  }
  return jam.chains.get(id);
}
function resetChains() { jam.chains.forEach(({ gain, pan }) => { gain.disconnect(); pan.disconnect(); }); jam.chains.clear(); }
function applyMix() {
  if (engHas()) eng(applyEngineMix).catch(engError);
  if (!jam.ctx || !jam.song) return;
  for (const t of jam.song.tracks) {
    const on = !t.mute && (!jam.solo.size || jam.solo.has(t.id)), c = chainOf(t.id);
    c.gain.channelCount = t.stereo ? 2 : 1;
    c.gain.gain.setTargetAtTime(on ? t.gain : 0, jam.ctx.currentTime, 0.01);
    c.pan.pan.setTargetAtTime(t.pan, jam.ctx.currentTime, 0.01);
  }
}
// Play from `from` (samples)
async function browserPlay(from = jam.pos) {
  const ctx = ctxOf();
  await ctx.resume();
  browserStop();
  const p = jam.playing = pass(from / RATE, ctx.currentTime + 0.08);
  applyMix();
  jam.timer = setInterval(tick, 25);
  tick();
  paintTransport();
}
// Song time from `from` (s) at context time t0: its clips (each from when it's decoded), up to the loop's end while looping
function pass(from, t0) {
  const { end } = loopRange();
  const p = { from, t0, sources: [], beat: Math.ceil((from * RATE) / beat() - 1e-6), until: jam.loop.on && from * RATE < end ? end / RATE : Infinity };
  for (const t of jam.song?.tracks ?? []) for (const c of t.clips) bufferOf(c).then((buf) => schedule(p, t, c, buf)).catch(() => {});
  return p;
}
function schedule(p, t, c, buf) {
  if (jam.playing !== p && jam.playing?.next !== p) return; // stopped (or restarted) before this clip finished loading
  const start = c.start / RATE, end = Math.min(p.until, start + Math.min(c.length / RATE, buf.duration - c.in / RATE));
  const at = Math.max(start, p.from + Math.max(0, jam.ctx.currentTime + 0.05 - p.t0)); // the song position it starts playing from
  if (at >= end) return;
  const src = new AudioBufferSourceNode(jam.ctx, { buffer: buf });
  src.connect(chainOf(t.id).gain);
  src.start(p.t0 + (at - p.from), c.in / RATE + (at - start), end - at);
  p.sources.push(src);
}
function browserStop() {
  const p = jam.playing;
  if (!p) return;
  jam.pos = Math.max(0, nowPos());
  jam.playing = null;
  clearInterval(jam.timer);
  [...p.sources, ...(p.next?.sources ?? [])].forEach((s) => { try { s.stop(); } catch {} s.disconnect(); });
  paintTransport();
  paintHead();
}
// Every 25 ms: the metronome's next clicks (scheduled 200 ms ahead), and the loop
function tick() {
  nowPos(); // takes the next loop pass once it plays
  const p = jam.playing, ctx = jam.ctx;
  if (!p) return;
  const ahead = ctx.currentTime + 0.2;
  if (p.until < Infinity && !p.next && p.t0 + (p.until - p.from) < ahead) p.next = pass(loopRange().start / RATE, p.t0 + (p.until - p.from));
  for (const q of [p, p.next]) {
    if (!q) continue;
    const b = beat() / RATE, stop = Math.min(ahead, q.t0 + (q.until - q.from));
    for (let at; (at = q.t0 + (q.beat * b - q.from)) < stop; q.beat++) {
      if (jam.click && at >= ctx.currentTime) {
        const src = new AudioBufferSourceNode(ctx, { buffer: jam.clicks[q.beat % (jam.song?.beats ?? 4) === 0 ? 0 : 1] });
        src.connect(jam.clickGain);
        src.start(at);
        q.sources.push(src);
      }
    }
  }
  if (jam.loop.on && p.until === Infinity && nowPos() >= loopRange().end) browserPlay(loopRange().start); // past the loop: jump in
}

// ---------- recording (desktop, pf-host): take the room's record lock, arm a take file, record from the playhead
// (pf-host counts in and loops); the take comes back as take.done, which unlocks and puts it in your tray.
function armedTrack(strip) { return jam.song?.tracks.find((t) => t.id === jam.armed[strip])?.id; }
function unlock() { send({ t: 'jam', do: 'unlock' }); }
const waitFor = (ok, ms) => new Promise((res) => {
  const end = Date.now() + ms;
  const check = () => (ok() ? res(true) : Date.now() > end ? res(false) : setTimeout(check, 50));
  check();
});
// what the room would refuse anyway, said before taking the lock (rules.js's words)
function recordRefusal(strips) {
  const fresh = strips.filter((x) => !armedTrack(x)).length; // a new track each
  if (fresh && jam.song.tracks.length + fresh > TRACKS) return `A song holds ${TRACKS} tracks. Delete one first.`;
  if (clips().length + strips.length > CLIPS) return `A song holds ${CLIPS} takes. Delete some first.`;
  return '';
}
async function record() {
  if (jam.rec) return stopRecording();
  const song = jam.song;
  if (!song || !engineOn() || recBlock()) return paintTransport();
  const strips = nativeStrips(), no = recordRefusal(strips);
  jamStatus(no);
  if (no) return;
  if (jam.audition) stopPlayback(); // the song goes back into pf-host first (engineSync below)
  const rec = jam.rec = { state: 'locking', song: song.id, tracks: Object.fromEntries(strips.map((x) => [x, armedTrack(x)])) };
  paintTransport();
  const giveUp = (text, locked = true) => { // Cancel, a failure, or no lock
    if (jam.rec === rec) jam.rec = null;
    if (locked) unlock(); // also a lock that comes after we stopped waiting
    if (text) jamStatus(text);
    paintTransport();
    takeEnded();
  };
  try { // the song into pf-host first, so nobody waits on the lock for downloads
    await cacheAll();
    await eng(engineSync);
  } catch (e) { return giveUp(`Couldn't record: ${e.message}`, false); }
  if (rec.cancel) return giveUp('', false);
  send({ t: 'jam', do: 'lock', song: song.id, tracks: [...new Set(Object.values(rec.tracks).filter((id) => id !== undefined))] });
  const refused = () => / is recording/.test($('jam-status').textContent); // the room's notice: someone took the track first
  if (!(await waitFor(() => myRec() || refused() || rec.cancel, 5000)) || !myRec() || rec.cancel) {
    return giveUp(rec.cancel || $('jam-status').textContent ? '' : 'Couldn\'t start recording: the room server didn\'t answer.');
  }
  browserStop();
  try {
    await eng(async () => {
      // takes start on a bar line (the metronome's grid starts at 0): the loop's start, else the playhead's bar (with Snap)
      const from = jam.loop.on ? loopRange().start : jam.snap ? Math.floor(Math.max(0, nowPos()) / bar()) * bar() : nowPos();
      const at = Math.round(engPlaying() ? nowPos() : from); // where the take starts (a punch-in: where it is)
      if (!engPlaying()) engState(await ncall('jam.seek', { pos: Math.round(from) }));
      if (rec.cancel) return;
      await syncTempo(true, jam.countIn);
      const armed = await ncall('jam.arm', { strips, adjust: Math.round(offsetMs() * RATE / 1000) }); // one take, a file per strip
      rec.take = armed.take;
      rec.takes = armed.takes ?? [{ strip: strips[0], take: armed.take }];
      if (rec.cancel) return void (await ncall('jam.arm', { off: true }));
      // for a take pf-host never finishes (it stopped): which song and track, and where it started. A new track is named
      // after its strip, except guitar alone (the room's "<name>'s track", as before vocals)
      const n = 1 + Math.max(0, ...jam.tray.map((x) => x.n ?? 0)); // "Take N" in your tray: one number per Record press
      for (const { strip, take } of rec.takes) {
        const name = strips.length > 1 || strip !== 'guitar' ? STRIP[strip] : undefined;
        localStorage[`jamTake:${take}`] = JSON.stringify({ song: rec.song, track: rec.tracks[strip], start: at, name, strip, n });
      }
      engState(await ncall('jam.record', { on: true }));
      rec.started = true;
    });
  } catch (e) {
    ncall('jam.arm', { off: true }).catch(() => {});
    return giveUp(`Couldn't record: ${e.message}`);
  }
  if (!rec.started) return giveUp('');
  rec.state = 'recording';
  paintTransport();
  if (rec.cancel) stopRecording(); // Cancel came as it started
}
async function stopRecording() {
  if (jam.rec?.state === 'locking') { jam.rec.cancel = true; return; } // record() stops at its next step
  if (!jam.rec || jam.rec.state !== 'recording') return;
  jam.rec.state = 'stopping';
  paintTransport();
  await eng(async () => engState(await ncall('jam.stop'))).catch(engError); // take.done follows
}
$('jam-rec').onclick = record;
// ---------- the take tray (desktop, only you see it): takes stay on this computer after Stop, across Record presses and loop
// passes. Audition any pass with the song; per strip one pass is used and checked ones go along as alternates: Keep or
// Bounce compiles them into one take (main jamFile compile: a lane per part, the used one first) and uploads it; the
// rest are discarded. The tray is main's pending takes for the open song plus each one's meta in
// localStorage['jamTake:<id>'] ({song, track, start, name, strip, n, passes, use, alts}), so it survives a restart.
const takeMeta = (take) => { try { return JSON.parse(localStorage[`jamTake:${take}`]); } catch { return null; } };
const setMeta = (take, patch) => { localStorage[`jamTake:${take}`] = JSON.stringify({ ...takeMeta(take), ...patch }); };
async function forgetTake(take) {
  if (jam.audition) { stopPlayback(); await jam.queue.catch(() => {}); } // pf-host lets go of the file first
  await jamFile('drop', { take }).catch(() => {});
  localStorage.removeItem(`jamTake:${take}`);
}
function gotTake(ev) {
  const rec = jam.rec;
  jam.rec = null;
  unlock();
  paintTransport();
  takeEnded();
  // a take per strip (takes[]: its own passes); an older take.done has only the top
  const takes = ev.takes?.length ? ev.takes : ev.take ? [ev] : [];
  (async () => {
    for (const t of takes) {
      const strip = t.strip ?? 'guitar', passes = (t.passes ?? []).map((q) => ({ start: q.start, in: q.in, length: q.length }));
      if (!passes.some((q) => q.length >= RATE / 10)) { await forgetTake(t.take); jamStatus('Stopped before the take began.'); continue; } // in the count-in
      setMeta(t.take, { song: rec?.song ?? jam.openId, track: rec?.tracks?.[strip], strip, passes });
    }
    if (ev.dropped > 0) jamStatus('Your disk fell behind: the take has gaps, and what came after a gap is out of time.');
    checkPending();
  })();
}
// The tray: main's pending takes (done, compiled, or cut short when pf-host stopped) for the open song
async function checkPending() {
  if (!desktop || !jam.song) return paintTray();
  const song = jam.openId, all = await jamFile('pending').catch(() => []), tray = [];
  for (const p of all) {
    const m = takeMeta(p.take) ?? {};
    if ((m.song ?? song) !== song) continue;
    let passes = m.passes?.length ? m.passes : p.passes;
    if (!passes?.length) { // cut short: its length from the file, placed where Record was pressed
      try {
        const b = await jamFile('take', { take: p.take, ext: p.ext });
        passes = [{ start: m.start ?? 0, in: 0, length: (await ctxOf().decodeAudioData(b.slice().buffer)).length }];
        setMeta(p.take, { song, passes });
      } catch { passes = []; }
    }
    tray.push({ take: p.take, ext: p.ext, strip: m.strip ?? 'guitar', n: m.n, track: m.track, name: m.name, passes, use: m.use, alts: m.alts ?? [] });
  }
  if (jam.openId !== song) return;
  for (const x of tray) if (!x.n) setMeta(x.take, { n: x.n = 1 + Math.max(0, ...tray.map((y) => y.n ?? 0)) });
  jam.tray = tray.sort((x, y) => x.n - y.n);
  paintTray();
}
// per strip: the pass to use (picked, else the newest take's last full pass)
function chosenOf(xs) {
  const x = xs.findLast((y) => Number.isInteger(y.use) && y.passes[y.use]);
  if (x) return { x, k: x.use };
  const last = xs.findLast((y) => y.passes.length);
  return last && { x: last, k: takePlace(last.passes).lane ?? 0 };
}
const trayTo = (strip, use) => jam.trayTo[strip] ?? (jam.song?.tracks.some((t) => t.id === use?.x.track) ? use.x.track : ''); // '': a new track
function paintTray() {
  const box = $('jam-tray'), tray = desktop && jam.song ? jam.tray : [];
  const key = JSON.stringify([tray, jam.song?.tracks.map((t) => [t.id, t.name]), jam.trayTo, jam.keeping, engineOn(), !!jam.rec, canEdit()]);
  if (key === jam.trayKey) return;
  jam.trayKey = key;
  box.hidden = !tray.length;
  const focus = box.contains(document.activeElement) ? document.activeElement.getAttribute('aria-label') : null;
  box.replaceChildren(el('p', { className: 'jam-tray-head', textContent: 'Your takes: only you have them until you keep one.' }),
    ...[...new Set(tray.map((x) => x.strip))].map(stripTray));
  if (focus) [...box.querySelectorAll('[aria-label]')].find((x) => x.getAttribute('aria-label') === focus)?.focus();
}
function stripTray(strip) {
  const xs = jam.tray.filter((x) => x.strip === strip), use = chosenOf(xs), name = STRIP[strip] ?? strip, busy = jam.keeping || !!jam.rec;
  const said = (x, k) => `take ${x.n}${x.passes.length > 1 ? ` pass ${k + 1}` : ''}`;
  const aria = (node, label) => { node.setAttribute('aria-label', label); return node; };
  const rows = xs.flatMap((x) => (x.passes.length ? x.passes : [null]).map((p, k) => {
    const row = el('li', { className: 'jam-tray-row' });
    if (p) {
      const play = aria(el('button', { type: 'button', className: 'jam-pill', textContent: '▶', title: engineOn() ? 'Hear it with the song (only you)' : 'Needs a Guitar or Vocal strip', disabled: !engineOn() || busy }), `Audition ${said(x, k)}`);
      play.onclick = () => audition(x, p);
      const radio = aria(el('input', { type: 'radio', name: `jam-use-${strip}`, checked: use?.x === x && use.k === k, disabled: busy }), `Use ${said(x, k)}`);
      radio.onchange = () => { for (const y of xs) { y.use = y === x ? k : undefined; setMeta(y.take, { use: y.use }); } paintTray(); };
      const chosen = use?.x === x && use.k === k;
      const alt = aria(el('input', { type: 'checkbox', checked: !chosen && x.alts.includes(k), disabled: chosen || busy }), `Keep ${said(x, k)} as alternate`);
      alt.onchange = () => { x.alts = alt.checked ? [...x.alts, k] : x.alts.filter((j) => j !== k); setMeta(x.take, { alts: x.alts }); paintTray(); };
      row.append(play, el('label', { className: 'jam-tray-opt', title: 'The pass that plays' }, radio, 'Use'),
        el('label', { className: 'jam-tray-opt', title: 'Upload it too, as a pass others can switch to' }, alt, 'Alternate'),
        el('span', { className: 'jam-tray-name', textContent: `Take ${x.n}${x.passes.length > 1 ? ` · pass ${k + 1}` : ''}` }),
        el('span', { className: 'jam-tray-len', textContent: `${(p.length / RATE).toFixed(1)} s` }));
    } else row.append(el('span', { className: 'jam-tray-name', textContent: `Take ${x.n}: couldn't read it` }));
    if (k === 0) {
      const del = aria(el('button', { type: 'button', className: 'jam-tool', textContent: '×', title: 'Discard this take', disabled: busy }), `Discard take ${x.n}`);
      del.onclick = () => ask(`Discard take ${x.n}? It is deleted from this computer.`, 'Discard', async () => { await forgetTake(x.take); checkPending(); });
      row.append(del);
    }
    return row;
  }));
  const sel = aria(el('select', { disabled: busy }), `Where to keep your ${name} take`);
  sel.append(el('option', { value: '', textContent: 'New track' }), ...jam.song.tracks.map((t) => el('option', { value: t.id, textContent: t.name })));
  sel.value = trayTo(strip, use);
  sel.onchange = () => { jam.trayTo[strip] = sel.value; paintTray(); };
  const keep = aria(el('button', { type: 'button', className: 'jam-pill', textContent: 'Keep on track', disabled: busy || !use || !canEdit() }), `Keep your ${name} take on the track`);
  keep.onclick = () => keepTray(strip, sel.value || undefined);
  const bounce = aria(el('button', { type: 'button', className: 'jam-pill', textContent: 'Bounce to new track', disabled: busy || !use || !canEdit() }), `Bounce your ${name} take to a new track`);
  bounce.onclick = () => keepTray(strip, undefined);
  const drop = aria(el('button', { type: 'button', className: 'link', textContent: 'Discard all', disabled: busy }), `Discard all your ${name} takes`);
  drop.onclick = () => ask(`Discard all your ${name} takes? They are deleted from this computer.`, 'Discard', async () => { for (const x of xs) await forgetTake(x.take); checkPending(); });
  const group = aria(el('section', { className: 'jam-tray-strip' }, el('h3', { textContent: name }), el('ul', {}, ...rows),
    el('div', { className: 'jam-tray-foot' }, el('label', { className: 'jam-field' }, el('span', { textContent: 'Onto' }), sel), keep, bounce, drop)), `Your ${name} takes`);
  return group;
}
// Keep: the used pass and the checked alternates (tray order) compiled into one take, uploaded onto `track` (none: a new
// one), each lane at its own pass's start, the used one playing; every take of the strip leaves the tray (asked first when that discards passes)
function keepTray(strip, track) {
  const xs = jam.tray.filter((x) => x.strip === strip), use = chosenOf(xs);
  if (!use || jam.keeping) return;
  const parts = [{ ...use.x.passes[use.k], take: use.x.take },
    ...xs.flatMap((x) => x.alts.filter((k) => x.passes[k] && !(x === use.x && k === use.k)).map((k) => ({ ...x.passes[k], take: x.take })))];
  const lost = xs.reduce((n, x) => n + x.passes.length, 0) - parts.length, go = () => keepParts(xs, parts, track, use.x);
  if (lost > 0) ask(`Discard the other ${lost} take${lost === 1 ? '' : 's'}?`, 'Keep and discard', go); else go();
}
async function keepParts(xs, parts, track, x) {
  const song = jam.openId;
  jam.keeping = true;
  paintTray();
  jamStatus('Saving your take…');
  try {
    if (jam.audition) { stopPlayback(); await jam.queue.catch(() => {}); }
    const c = await jamFile('compile', { parts: parts.map((p) => ({ take: p.take, in: p.in, length: p.length })) });
    const passes = parts.map((p, i) => ({ start: p.start, in: c.lanes[i].in, length: c.lanes[i].length }));
    setMeta(c.take, { song, track, name: x.name, strip: x.strip, n: x.n, passes, use: 0 }); // in the tray if the upload fails
    for (const y of xs) await forgetTake(y.take);
    const blob = await upload(song, { track, name: track ? undefined : x.name, ext: c.ext, size: c.size, ...passes[0], ...(passes.length > 1 && { lanes: passes, lane: 0 }) }, { file: { take: c.take, ext: c.ext } });
    await jamFile('keep', { take: c.take, blob, ext: c.ext });
    localStorage.removeItem(`jamTake:${c.take}`);
    jamStatus('');
  } catch (e) {
    jamStatus(`Your take wasn't saved: ${e.message} It's still in your takes.`);
  }
  jam.keeping = false;
  await checkPending();
}
// Hear a tray pass in place: the song with it on its target track (that track's own takes left out), from a bar before
// it, no count-in or loop; it stops by itself after the pass, and stopping loads the song again (engineSync)
function audition(x, p) {
  if (jam.rec || !engineOn() || !jam.song) return;
  const to = trayTo(x.strip, chosenOf(jam.tray.filter((y) => y.strip === x.strip)));
  browserStop();
  jam.audition = { take: x.take, end: p.start + p.length };
  eng(async () => {
    if (!(await engineSync())) return;
    const s = jam.song, all = clips(), got = await Promise.allSettled(all.map(cacheOf)), ok = new Set(all.filter((_, i) => got[i].status === 'fulfilled'));
    const clip = { take: x.take, start: p.start, in: p.in, length: p.length };
    const tracks = s.tracks.map((t) => (t.id === to ? { ...mixOf(t), mute: false, clips: [clip] } : { ...mixOf(t), clips: t.clips.filter((c) => ok.has(c)).map(clipOf) }));
    if (!s.tracks.some((t) => t.id === to)) tracks.push({ gain: 1, pan: 0, mute: false, solo: false, stereo: true, clips: [clip] });
    engState(await ncall('jam.load', { tracks }));
    jam.eng.key = null; // the song goes back in when it stops
    engState(await ncall('jam.loop', {}));
    engState(await ncall('jam.seek', { pos: Math.max(0, Math.round(p.start - bar())) }));
    engState(await ncall('jam.play'));
  }).catch((e) => { jam.audition = null; engError(e); });
}
// A ticket over the socket (the server checks the lock, size, room and member budgets, the ration), then the bytes over HTTP
// a jam message the room answers with a jamTicket of the same req
async function roomAsk(msg, ms = 15000) {
  const req = jam.nextReq++;
  const answer = new Promise((res, rej) => { jam.reqs.set(req, res); setTimeout(() => rej(new Error('The room server did not answer. Try again.')), ms); });
  send({ t: 'jam', req, ...msg });
  const out = await answer.finally(() => jam.reqs.delete(req));
  if (out.error) throw new Error(out.error);
  return out;
}
// src: the file main has ({ take, ext } or { blob, ext }), and its bytes when read already
async function upload(song, meta, { file, bytes }) {
  const ticket = await roomAsk({ do: 'upload', song, ...meta });
  if (ticket.drive) { // the room's Google Drive: main PUTs it there from disk (no CORS in main), then the room checks the file
    const id = await drivePut(ticket, file);
    return (await roomAsk({ do: 'uploaded', ticket: ticket.ticket, file: id }, 30000)).blob;
  }
  // a bare byte body has no Content-Type, so the desktop app's file: page needs no CORS preflight
  const body = bytes ?? await jamFile(file.take ? 'take' : 'get', file);
  const res = await fetch(`${httpBase()}/jam/${encodeURIComponent(ticket.ticket)}`, { method: 'POST', body });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error ?? `The upload failed (${res.status}).`);
  return out.blob;
}
function gotJamTicket(msg) { jam.reqs.get(msg.req)?.(msg); }
// main PUTs a file to the ticket's Drive session; a failed PUT gives the ticket back (an empty file: no Google call)
const drivePut = (ticket, file) => jamFile('drive', { url: ticket.drive, ...file })
  .catch((e) => { roomAsk({ do: 'uploaded', ticket: ticket.ticket, file: '' }).catch(() => {}); throw e; });

// ---------- takes in the room's own storage (recorded before a Google Drive was linked) to the Drive, one at a time:
// main PUTs each from the disk cache, the room swaps the clip to the Drive file and frees its rows (rules.js jamMove).
// Others' apps download it again once (their cache is by blob id); ours renames its cached file.
function paintMove() {
  const n = clips().filter((c) => !c.drive).length, m = jam.moving;
  $('jam-move').hidden = !m && !(desktop && state.drive?.linked && n);
  $('jam-move-text').textContent = m ? `Moving ${m.at} of ${m.total}…` : '';
  $('jam-move-go').textContent = m ? (m.cancel ? 'Stopping after this take…' : 'Cancel') : `Move ${n} take${n === 1 ? '' : 's'} to Google Drive`;
  $('jam-move-go').disabled = !!m?.cancel || (!m && (!canEdit() || songBusy()));
}
$('jam-move-go').onclick = async () => {
  if (jam.moving) { jam.moving.cancel = true; return paintMove(); }
  const song = jam.song?.id, todo = clips().filter((c) => !c.drive).map((c) => c.id);
  if (!song || !todo.length || !canEdit() || songBusy()) return;
  const m = jam.moving = { at: 0, total: todo.length, cancel: false };
  jamStatus('');
  try {
    for (const id of todo) {
      if (m.cancel || jam.openId !== song) break;
      m.at++;
      paintMove();
      const t = jam.song.tracks.find((x) => x.clips.some((c) => c.id === id)), c = t?.clips.find((x) => x.id === id);
      try {
        if (c && !c.drive) await moveTake(song, t, c, m); // else deleted, or moved by someone else meanwhile
      } catch (e) { if (!/moved already|is gone|on the Drive already/.test(e.message)) throw e; } // the same, meanwhile
    }
    jamStatus(m.cancel ? 'Stopped: the other takes stay in the room.' : '');
  } catch (e) { jamStatus(`Moving takes to Google Drive stopped: ${e.message}`); }
  jam.moving = null;
  paintMove();
};
async function moveTake(song, t, c, m) {
  await cacheOf(c); // downloaded first if this computer doesn't have it
  let ticket;
  for (;;) { // the room's upload ration (10 a minute): wait it out
    try { ticket = await roomAsk({ do: 'upload', song, track: t.id, clip: c.id, name: t.name }); break; } catch (e) {
      if (m.cancel || !/Slow down/.test(e.message)) throw e;
      jamStatus('Waiting for the room\'s upload limit…');
      await new Promise((r) => setTimeout(r, 10000));
    }
  }
  const file = { blob: c.blob, ext: c.ext }, id = await drivePut(ticket, file);
  // the cached file and the waveform under the new id before the room answers: its jamSong comes first
  const renamed = await jamFile('move', { ...file, to: id }).then(() => true, () => false); // in use (pf-host): downloaded again
  if (jam.peaks.has(c.blob)) jam.peaks.set(id, jam.peaks.get(c.blob));
  try { await roomAsk({ do: 'uploaded', ticket: ticket.ticket, file: id }, 30000); } catch (e) {
    if (renamed) await jamFile('move', { blob: id, ext: c.ext, to: c.blob }).catch(() => {});
    throw e;
  }
  jamStatus('');
}
// Import a file as a new track (from the start of the song), after checking that it decodes here
$('jam-import').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file || !jam.song || !canEdit()) return;
  const ext = file.name.split('.').pop().toLowerCase();
  if (!JAM_EXTS.includes(ext)) return jamStatus('WAV, AIFF, FLAC, Ogg or MP3 only.');
  if (file.size > (state.drive?.linked ? 2 ** 30 : JAM_FILE_MAX)) return jamStatus(state.drive?.linked ? 'A file can be up to 1 GB.' : 'A file can be up to 50 MB.');
  try {
    jamStatus('Checking the file…');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const buf = await ctxOf().decodeAudioData(bytes.slice().buffer).catch(() => { throw new Error("That file doesn't play here."); });
    jamStatus('Uploading…');
    const tmp = `import-${crypto.randomUUID()}`; // in the cache under a local name until the room names it
    await jamFile('put', { blob: tmp, ext, bytes });
    const blob = await upload(jam.song.id, { name: file.name.replace(/\.[^.]+$/, ''), ext, size: bytes.byteLength, start: 0, in: 0, length: buf.length }, { file: { blob: tmp, ext }, bytes })
      .catch((e) => { jamFile('forget', { clips: [{ blob: tmp, ext }] }).catch(() => {}); throw e; });
    await jamFile('move', { blob: tmp, ext, to: blob });
    jam.peaks.set(blob, peaksOf(buf));
    if (!engineOn()) jam.buffers.set(blob, Promise.resolve(buf));
    jamStatus('');
    renderSong();
  } catch (err) { jamStatus(err.message); }
};
if (state.jamStart) gotJams(...state.jamStart); // the welcome came while this file was loading
