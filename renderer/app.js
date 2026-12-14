/* global rtc, jam, openSong */
const $ = (id) => document.getElementById(id);
const PORT = 7777;
// The same page runs in the desktop app (preload.js gives window.pingFloyd) and as the web app on the room server,
// for phones: there, desktop-only parts (hosting, zoom, app sound, updates; screen share on phones) are hidden.
const desktop = !!window.pingFloyd;
const NATIVE = ['guitar', 'vocal']; // the mixer's native (pf-host) strip types, which are also their pf-host strip ids
document.body.classList.toggle('web', !desktop);
const iphone = !desktop && (/iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1));
// Phones: the tab bar shows one section at a time (style.css, by body[data-tab]); hidden on wider screens.
document.body.dataset.tab = 'chat';
document.querySelectorAll('.tabs button').forEach((b) => {
  b.onclick = () => {
    document.body.dataset.tab = b.dataset.tab;
    document.querySelectorAll('.tabs button').forEach((x) => x.setAttribute('aria-current', x === b));
    openDrawer(false);
  };
});
const showTab = (tab) => document.querySelector(`.tabs [data-tab="${tab}"]`).click(); // phones; it also closes the drawer
// Phones, like Discord's app: a drawer with your rooms (the rail) and the channel list (style.css, body.drawer-open).
// ☰ or a swipe right from the left edge opens it; the scrim, a swipe left or a pick (showTab) closes it.
function openDrawer(open) {
  if (open) document.activeElement?.blur(); // the keyboard goes down (typing-open off): a swipe, or a tap on ☰ on an iPhone, keeps the focus
  document.body.classList.toggle('drawer-open', open);
  $('menu-btn').setAttribute('aria-expanded', open);
}
$('menu-btn').onclick = $('voice-pick').onclick = () => openDrawer(true);
$('scrim').onclick = () => openDrawer(false);
let swipe = null; // where a touch began: at the left edge, or anywhere while the drawer is open
document.addEventListener('touchstart', (e) => {
  const { clientX: x, clientY: y } = e.touches[0];
  swipe = e.touches.length === 1 && (x < 24 || document.body.classList.contains('drawer-open')) ? { x, y } : null;
}, { passive: true });
document.addEventListener('touchend', (e) => {
  const { clientX: x, clientY: y } = e.changedTouches[0];
  const dx = swipe ? x - swipe.x : 0;
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(y - swipe.y)) openDrawer(dx > 0); // sideways, not a scroll
  swipe = null;
}, { passive: true });
// Browsers start sound only from a tap: wake the audio engine on every tap (also after a phone call paused it).
document.addEventListener('pointerdown', () => rtc.actx?.resume());

const state = {
  ws: null, joined: false, me: null, channels: [], channel: 'general', history: {},
  members: [], inVoice: false, muted: false, deafened: false,
  voiceChannels: [], voice: false, // the room's voice channels; the one we're in (false: none)
  speaking: new Set(),
  pics: new Map(), // member id -> profile picture (data: URL)
  latency: new Map(), // peerId -> one-way ms
  latencyLog: new Map(), // peerId -> [{ t, ms }] for the last LOG_MS, drawn in the person dialog
  media: new Map(), // streamId -> { el, peerId, stopLevel }
  stopMicLevel: null,
};

const send = (msg) => state.ws?.readyState === 1 && state.ws.send(JSON.stringify(msg));
const nameOf = (id) => state.members.find((m) => m.id === id)?.name ?? 'someone';

// ---------- zoom: the select, or Ctrl/Cmd + = - 0 like Discord ----------
const ZOOMS = [0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
const setZoom = (z) => { window.pingFloyd?.setZoom(z); localStorage.zoom = z; $('zoom').value = z; };
$('zoom').append(...ZOOMS.map((z) => new Option(`${Math.round(z * 100)}%`, z)));
$('zoom').onchange = (e) => setZoom(Number(e.target.value));
setZoom(ZOOMS.includes(Number(localStorage.zoom)) ? Number(localStorage.zoom) : 1);
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || !desktop) return; // a browser zooms by itself
  const i = ZOOMS.indexOf(Number(localStorage.zoom));
  const next = { '=': i + 1, '+': i + 1, '-': i - 1, 0: ZOOMS.indexOf(1) }[e.key];
  if (next === undefined) return;
  e.preventDefault(); // also stops the built-in View-menu zoom from stepping a second time
  setZoom(ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, next))]);
});

// ---------- updates (main.js checkForUpdates): version, download progress, then a Restart button like Discord's ----------
// On the connect card and in the sidebar footer: someone who can't connect needs the update most.
function renderUpdate(u) {
  document.querySelectorAll('.version').forEach((el) => { el.textContent = `v${u.current}`; });
  document.querySelectorAll('.update').forEach((el) => {
    el.hidden = !u.state;
    if (u.state === 'downloading') return el.replaceChildren(`Downloading update ${u.next}… ${u.percent}%`);
    const b = document.createElement('button');
    b.type = 'button'; // the connect card is a form: don't submit it
    b.textContent = u.state === 'ready' ? `Restart to update to ${u.next}` : `Download Ping Floyd ${u.next}`;
    b.onclick = () => window.pingFloyd.installUpdate();
    el.replaceChildren(b);
    if (u.reason) el.append(u.reason); // a Mac that can't update in the app says why (main's own text)
  });
}
window.pingFloyd?.onUpdate(renderUpdate); // the web app is updated by reloading it
// The web app shows the release it was deployed with (stamped by the deploy, like <meta name="build">)
if (!desktop) renderUpdate({ current: document.querySelector('meta[name="version"]')?.content ?? 'dev' });

// The web app stays on the deployed version: phones keep tabs for days and can restore one with old files. The deploy
// stamps <meta name="build"> (and ?v= on the script and style links, so a page always gets its own files). When the tab
// comes back (or every 5 min) it checks the live page; on a new build it reloads, rejoining the room, unless that would
// interrupt a call or a half-typed password: then a "tap to reload" button.
async function checkBuild() {
  const mine = document.querySelector('meta[name="build"]')?.content;
  if (desktop || !mine || mine === 'dev' || !$('web-update').hidden) return;
  let live;
  try { live = (await (await fetch('/', { cache: 'no-store' })).text()).match(/<meta name="build" content="([^"]+)"/)?.[1]; } catch { return; }
  if (!live || live === mine) return;
  const typed = $('password').value && $('password').value !== savedRoom($('address').value)?.password; // a saved one comes back
  if (state.inVoice || (!state.joined && typed)) $('web-update').hidden = false;
  else reloadForUpdate();
}
function reloadForUpdate() {
  if (state.joined) saveRetry(state.address);
  location.reload();
}
// A reload that rejoins (a dropped connection, an update) is the same session on the same output: it keeps voice, mute,
// deafen and Listen (never restored at launch: Listen on speakers would feed back).
function saveRetry(address) {
  sessionStorage.retry = JSON.stringify({ address, password: $('password').value, voice: state.voice, muted: state.muted, deafened: state.deafened,
    listen: rtc.inputs.flatMap((x, i) => (x.listen && !rtc.onMic(x) ? [i] : [])), mixer: $('mixer').open, song: $('jam-dialog').open ? jam.openId : null, n: 0 });
}
$('web-update').onclick = reloadForUpdate;
if (!desktop) {
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && checkBuild());
  addEventListener('pageshow', (e) => e.persisted && checkBuild()); // restored from the back/forward cache
  setInterval(checkBuild, 5 * 60 * 1000);
}

// ---------- connect ----------
// The room server (server/), on Cloudflare. The web app uses the server that served it (also wrangler dev).
const SERVER = desktop ? 'wss://ping.shittydev.com' : location.origin.replace(/^http/, 'ws');
$('name').value = localStorage.name ?? '';
$('address').value = localStorage.address ?? '';
if (!desktop) $('address').placeholder = 'your room name';
// Sharing a screen from a browser works on computers; phone browsers can't (no getDisplayMedia, or touch only).
$('share-btn').hidden = !desktop && !(navigator.mediaDevices?.getDisplayMedia && matchMedia('(pointer: fine)').matches);

$('connect-form').onsubmit = (e) => {
  e.preventDefault();
  const address = $('address').value.trim();
  const bad = addressError(address);
  if (bad) return showConnectError(bad);
  stopRetry();
  connect(address);
};
function addressError(address) { // also for the room switcher's Join another room
  if (!address) return 'Enter a room name or the host\'s address, or host a server yourself.';
  if (!/[.:]/.test(address) && !/^[a-z0-9-]{1,40}$/i.test(address)) return 'Room names use letters, numbers and dashes (up to 40).';
  // an https page may not open ws://, so a friend's hosted server is out of reach here
  if (!desktop && !isRoom(address)) return 'In the browser, join by room name. A server on someone\'s computer needs the desktop app.';
  return '';
}

$('host-btn').onclick = async () => {
  if (!$('name').reportValidity()) return;
  stopRetry();
  try {
    const { ips } = await window.pingFloyd.startHost($('password').value);
    $('host-ip').textContent = ips[0] ?? 'no network found';
    $('host-info').hidden = false;
    connect('127.0.0.1');
  } catch (e) {
    showConnectError(e.message);
  }
};
$('copy-ip').onclick = () => navigator.clipboard.writeText($('host-ip').textContent);

// Rooms joined on this device, newest first, with the password that worked: the password is typed once, and a room
// is one tap after that. The name stays a free field, so another device (or this one) can join under another name.
// shortcut: the password is kept as typed in localStorage (like the admin key); Forget (×) removes it from this device.
const roomId = (address) => { const a = address.trim(); return isRoom(a) ? a.toLowerCase() : a; };
function savedRooms() { try { return JSON.parse(localStorage.rooms ?? '[]'); } catch { return []; } }
const savedRoom = (address) => savedRooms().find((r) => r.address === roomId(address));
function saveRooms(rooms) { localStorage.rooms = JSON.stringify(rooms.slice(0, 10)); renderRooms(); }
function saveRoom(address, password) {
  if (address === '127.0.0.1') return; // hosting: friends use this computer's address, not this one
  saveRooms([{ address: roomId(address), password }, ...savedRooms().filter((r) => r.address !== roomId(address))]);
}
function renderRooms() {
  const rooms = savedRooms();
  $('recent').hidden = !rooms.length;
  $('recent-list').replaceChildren(...rooms.map(({ address, password }) => {
    const go = el('button', { type: 'button', className: 'secondary', textContent: address });
    go.onclick = () => { $('address').value = address; $('password').value = password; $('connect-form').requestSubmit(); };
    const forget = el('button', { type: 'button', className: 'link', textContent: '×', title: 'Forget this room' });
    forget.setAttribute('aria-label', `Forget ${address}`);
    forget.onclick = () => {
      saveRooms(savedRooms().filter((r) => r.address !== address));
      if (roomId($('address').value) === address) $('password').value = '';
    };
    return el('li', {}, go, forget);
  }));
}

function showConnectError(msg) { $('connect-error').textContent = msg; }
const stopRetry = () => { clearTimeout(state.retryTimer); delete sessionStorage.retry; };

// A name is a room on the room server; a dot or colon means a friend hosting (Tailscale or LAN); ws:// is used as is.
const isRoom = (address) => !/[.:]/.test(address);
function urlFor(address) {
  if (/^wss?:\/\//.test(address)) return address;
  if (isRoom(address)) return `${SERVER}/room/${address.toLowerCase()}`;
  return address.includes(':') ? `ws://${address}` : `ws://${address}:${PORT}`;
}

// A room admin's key, kept per room: the room server knows admins only by it.
const keyFor = (address) => `adminKey:${urlFor(address)}`;
// who made what (jam songs and takes), per install: 32 random url-safe characters; the servers keep only its hash
const ownerKey = () => (localStorage.ownerKey ??= btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, '-').replace(/\//g, '_'));

$('password').value = savedRoom($('address').value)?.password ?? '';
$('address').oninput = () => { const r = savedRoom($('address').value); if (r) $('password').value = r.password; };
renderRooms();

function connect(address) {
  state.ws?.close(); // an earlier attempt still connecting must not join (or reload us) later
  localStorage.name = $('name').value.trim();
  if (address !== '127.0.0.1') localStorage.address = address;
  showConnectError('Connecting…');
  state.address = address;
  const ws = new WebSocket(urlFor(address));
  state.ws = ws;
  const ping = setInterval(() => ws.readyState === 1 && ws.send('ping'), 30000); // so a quiet connection isn't dropped as idle
  ws.onopen = () => ws.send(JSON.stringify({ t: 'join', name: $('name').value.trim(), password: $('password').value, key: localStorage[keyFor(address)], ownerKey: ownerKey() }));
  ws.onmessage = (e) => { if (state.ws === ws && e.data !== 'pong') { handle(JSON.parse(e.data)); renderAdmin(); } };
  ws.onclose = () => {
    clearInterval(ping);
    if (state.ws !== ws) return; // replaced by a newer attempt
    if (state.joined) {
      // Start clean: reload, then join again (and rejoin voice) from sessionStorage, which lasts until the app closes.
      saveRetry(address);
      return location.reload();
    }
    let retry = sessionStorage.retry && JSON.parse(sessionStorage.retry);
    if (retry?.switch) { stopRetry(); retry = null; } // a failed switch to another room: the join screen, no retrying
    if (retry) {
      const wait = Math.min(60, 2 ** retry.n); // 1, 2, 4 … 60 s, so a server that's down isn't hammered
      sessionStorage.retry = JSON.stringify({ ...retry, n: retry.n + 1 });
      showConnectError(`Lost the connection. Trying again in ${wait} s…`);
      state.retryTimer = setTimeout(() => connect(address), wait * 1000);
    } else if ($('connect-error').textContent === 'Connecting…') {
      showConnectError(isRoom(address) ? 'Could not reach the room server. Check your internet connection.'
        : `Could not reach ${address}. Is the host's app open and Tailscale on?`);
    }
  };
}

if (sessionStorage.removed) { showConnectError(sessionStorage.removed); delete sessionStorage.removed; }
const resume = sessionStorage.retry && JSON.parse(sessionStorage.retry);
if (resume) { $('password').value = resume.password; connect(resume.address); }

function handle(msg) {
  switch (msg.t) {
    case 'error':
      stopRetry();
      if (!state.joined) return showConnectError(msg.msg);
      // removed by an admin: start clean on the join screen, without rejoining
      sessionStorage.removed = msg.msg;
      state.ws = null; // so its close doesn't reconnect
      return location.reload();
    case 'key':
      localStorage[keyFor(state.address)] = msg.key;
      return;
    case 'drive': // the room's Google Drive for jam audio (server/drive.js): its status, or the sign-in page for an admin
      if (msg.url) { window.open(msg.url, '_blank'); $('set-drive-go').href = msg.url; $('set-drive-go').hidden = false; } // desktop: main opens the browser
      else state.drive = { linked: msg.linked, email: msg.email, error: msg.error };
      window.paintMove?.(); // an open song's Move to Google Drive button
      return renderAdmin();
    case 'notice':
      window.gotJamNotice?.(msg.text); // a refused jam change: said in the song too
      return notice(msg.text);
    case 'channels':
      state.channels = msg.channels;
      for (const c of msg.channels) state.history[c] ??= [];
      if (!msg.channels.includes(state.channel)) state.channel = msg.channels[0];
      renderChannels();
      renderMessages();
      return;
    case 'welcome':
      if (msg.key) localStorage[keyFor(state.address)] = msg.key; // a new room: whoever made it is its admin
      saveRoom(state.address, $('password').value);
      state.joined = true;
      state.drive = null;
      if (isRoom(state.address)) send({ t: 'drive', do: 'status' }); // only the room server has Drive
      state.me = msg.id;
      rtc.myId = msg.id;
      state.channels = msg.channels;
      state.history = msg.history;
      if (!msg.channels.includes(state.channel)) state.channel = msg.channels[0];
      loadUnread();
      $('connect').hidden = true;
      $('app').hidden = false;
      $('me-name').textContent = $('name').value.trim();
      $('room-name').textContent = state.address === '127.0.0.1' ? 'Your hosted room' : roomId(state.address);
      document.title = `${$('room-name').textContent} · Ping Floyd`;
      renderChannels();
      renderMessages();
      renderRail();
      if (!phoneLayout.matches) $('chat-input').focus(); // phones: no keyboard comes up here, and the focus would hide the tabs (typing-open)
      if (msg.iceServers) rtc.iceServers = msg.iceServers; // the room server's TURN logins
      state.pics = new Map(Object.entries(msg.pics ?? {}).map(([id, pic]) => [Number(id), pic]));
      if (localStorage.pic) send({ t: 'avatar', pic: localStorage.pic });
      gotProfiles(msg.profiles);
      state.board = msg.board ?? []; // the soundboard
      state.jamStart = [msg.jams ?? [], msg.jamKey]; // the jam room: jam.js may still be loading (it picks this up)
      window.gotJams?.(...state.jamStart);
      state.voiceChannels = msg.voiceChannels ?? ['lounge']; // an older host has one
      renderVoiceChannels();
      { // rejoin the voice channel we were in (true: an older app's, the first one), after the roster, as muted, deafened
        // and listening as before (saveRetry)
        const { voice: v, muted, deafened, listen = [], mixer, song } = JSON.parse(sessionStorage.retry ?? '{}');
        Object.assign(state, { muted: !!muted, deafened: !!deafened });
        applyMicState();
        listen.forEach((i) => { if (rtc.inputs[i] && !rtc.inputs[i].aux) rtc.inputs[i].listen = true; }); // never a mic (rtc.onMic)
        if (v) setTimeout(() => joinVoice(state.voiceChannels.includes(v) ? v : state.voiceChannels[0]));
        // the mixer and an open song come back too (desktop: Electron resumes audio without a tap), so monitoring goes on
        if (desktop && song && window.openSong && jam.list.some((s) => s.id === song)) openSong(song);
        if (desktop && mixer) $('mixer-open').click();
      }
      stopRetry();
      return;
    case 'members': {
      for (const m of msg.members) if (m.voice === true) m.voice = state.voiceChannels[0]; // an older host
      rosterChanged(msg.members);
      // cues and calls: only people in our own voice channel
      const was = new Set(state.members.filter((m) => sameVoice(m) && m.id !== state.me).map((m) => m.id));
      const now = new Set(msg.members.filter((m) => sameVoice(m) && m.id !== state.me).map((m) => m.id));
      if (state.inVoice && !state.deafened) {
        if ([...now].some((id) => !was.has(id))) playCue('join');
        else if ([...was].some((id) => !now.has(id))) playCue('leave');
      }
      state.members = msg.members;
      renderMembers();
      renderVoice();
      window.gotJamRoster?.(); // the record lock (rec)
      // start calls only once the room has us in this channel: it sends this roster to everyone before relaying our
      // offers, so theirs accept them. A roster with us elsewhere (an older one after a quick switch back and forth)
      // makes the others hang up on us, so hang up too, or the next roster would find our stale ends and not redial.
      if (state.inVoice) rtc.syncPeers(sameVoice(msg.members.find((m) => m.id === state.me)) ? [...now] : []);
      return;
    }
    case 'avatar':
      if (msg.pic) state.pics.set(msg.id, msg.pic); else state.pics.delete(msg.id);
      renderMembers();
      renderVoice();
      return;
    case 'profile':
      return gotProfile(msg);
    case 'chat':
      state.history[msg.msg.channel].push(msg.msg);
      if (msg.msg.channel === state.channel && !state.dm) appendMessage(msg.msg);
      noteChat(msg.msg);
      return;
    case 'signal':
      if (msg.data?.file) return fileSignal(msg.from, msg.data.file);
      // calls only with people in our voice channel: anyone else must not get our mic by sending an offer. The room must
      // have us there too: until it does, an offer is a late one from before our switch
      return [msg.from, state.me].every((id) => sameVoice(state.members.find((m) => m.id === id))) && rtc.handleSignal(msg.from, msg.data);
    case 'gifs':
      return gotGifs(msg);
    case 'dm':
      return gotDm(msg.msg);
    case 'typing':
      return gotTyping(msg);
    case 'search':
      return gotSearch(msg);
    case 'update':
      return messageUpdate(msg.msg);
    case 'pins':
      return showPins(msg);
    case 'sounds':
      return gotSounds(msg);
    case 'board':
      state.board = msg.sounds;
      return renderBoard();
    case 'sound':
      return gotSound(msg);
    case 'jams': // the jam room (jam.js)
      return window.gotJams?.(msg.jams);
    case 'jamSong':
      return window.gotJamSong?.(msg);
    case 'jamTicket':
      return window.gotJamTicket?.(msg);
    case 'voiceChannels':
      state.voiceChannels = msg.voiceChannels;
      if (state.voice && !msg.voiceChannels.includes(state.voice)) { // ours was deleted: the room has us out of voice
        $('leave-btn').click();
        notice('Your voice channel was deleted, so you left voice.');
      }
      renderVoiceChannels();
      return;
  }
}

rtc.sendSignal = (to, data) => send({ t: 'signal', to, data });

// ---------- room switcher: your rooms in a rail like Discord's servers (computers), in the drawer (phones) ----------
// Switching reloads into the other room through the reconnect path (sessionStorage.retry), so nothing of this room
// (call, peers, media) is torn down by hand. A failed switch lands on the join screen with that room filled in.
// Sorted by name, not newest first like the join screen: the rail would reshuffle on every switch.
function renderRail() {
  const here = roomId(state.address);
  $('rail-rooms').replaceChildren(...savedRooms().sort((a, b) => a.address.localeCompare(b.address)).map(({ address }) => {
    const av = el('span', { className: 'avatar' }, railLabel(address));
    av.style.setProperty('--color', colorOf(address));
    const b = el('button', { type: 'button', className: 'rail-room', title: address }, av);
    b.setAttribute('aria-label', address);
    b.setAttribute('aria-current', address === here);
    b.onclick = () => address !== here && switchRoom(address, savedRoom(address)?.password ?? '');
    return el('li', {}, b);
  }));
}
// up to 2 words' first letters and the last digits, so "band" and "band2" differ: "B", "B2"; "movie-night-3": "MN3"
const railLabel = (address) => address.split(/[-._\s]+/).filter((w) => /\D/.test(w)).slice(0, 2).map((w) => [...w][0]).join('').toUpperCase()
  + (address.match(/\d+$/)?.[0].slice(-2) ?? '');
function switchRoom(address, password) {
  const go = () => {
    localStorage.address = address; // the join screen shows this room if the switch fails
    sessionStorage.retry = JSON.stringify({ address, password, voice: false, n: 0, switch: true });
    state.ws = null; // so this room's socket closing during the reload doesn't rejoin it (ws.onclose)
    location.reload();
  };
  if (state.inVoice) askLeaveCall(roomId(state.address), go); else go();
}
const askLeaveCall = (room, then) => ask(`You'll leave the call in ${room}.`, 'Leave call', then);
$('rail-add').onclick = () => { $('room-form').reset(); $('room-error').textContent = ''; $('room-dialog').showModal(); };
$('room-cancel').onclick = () => $('room-dialog').close(); // type="button": Enter submits with the form's first submit button, Join
$('room-address').oninput = () => { const r = savedRoom($('room-address').value); if (r) $('room-password').value = r.password; };
$('room-form').onsubmit = (e) => {
  e.preventDefault();
  const address = $('room-address').value.trim();
  const bad = addressError(address) || (roomId(address) === roomId(state.address) ? 'You\'re in this room already.' : '');
  if (bad) $('room-error').textContent = bad;
  else switchRoom(address, $('room-password').value);
};

// ---------- text chat ----------
function renderChannels() {
  $('channels').replaceChildren(...state.channels.map((c) => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.className = 'channel';
    b.textContent = `# ${c}`;
    unreadBadge(b, c);
    b.setAttribute('aria-current', c === state.channel && (phoneLayout.matches || document.body.dataset.view !== 'call'));
    b.onclick = () => { state.channel = c; setView('chat'); renderMessages(); showTab('chat'); };
    li.append(b);
    return li;
  }));
  $('channel-title').textContent = `# ${state.channel}`;
  $('chat-input').placeholder = `Message #${state.channel}`;
  renderDms();
}

function renderMessages() {
  if (state.dm) return renderDm();
  $('messages').replaceChildren();
  state.history[state.channel].forEach(appendMessage);
  chatShown();
}

function appendMessage(m) {
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const li = document.createElement('li');
  markMessage(li, m);
  const who = document.createElement('strong');
  who.textContent = m.name;
  byline(li, who, m, box.lastElementChild); // their picture; their name in their color and font
  const time = document.createElement('time');
  time.textContent = new Date(m.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const text = document.createElement('p');
  text.append(formatText(m.text)); // DOM nodes, never innerHTML: text comes from other people
  li.append(who, time);
  const fileId = m.text.match(FILE_TAG)?.[1];
  if (fileId) text.replaceChildren(formatText(m.text.replace(FILE_TAG, '')), fileButton(m, fileId));
  const sent = m.image?.startsWith('data:image/jpeg;base64,') ? [{ src: m.image, w: m.w, h: m.h, link: '', host: '' }] : []; // a shared picture
  const linked = imagesIn(m.text);
  const images = [...sent, ...linked].slice(0, MAX_PICS);
  // a message that is only image links shows just the images (the link text comes back if they all fail)
  const links = m.text.match(/https:\/\/\S+/g) ?? [];
  const onlyLinks = linked.length && linked.length === links.length && !m.text.replace(/https:\/\/\S+/g, '').trim(); // every link a picture
  if (!onlyLinks) li.append(text);
  if (images.length) {
    const wrap = el('div', { className: images.length > 1 ? 'pics grid' : 'pics' });
    for (const pic of images) {
      const img = el('img', { src: pic.src, alt: pic.q ? `GIF: ${pic.q}` : pic.gif ? 'GIF' : 'Image', loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer' });
      if (pic.w && pic.h) { img.width = pic.w; img.height = pic.h; } // reserves its space, so the chat doesn't jump
      img.onload = () => { if (nearBottom || m.from === state.me) box.scrollTop = box.scrollHeight; }; // size wasn't known
      img.onerror = () => { // gone, blocked or not an image: fall back to the link
        fig.remove();
        if (!wrap.children.length) { wrap.remove(); if (!text.isConnected) li.append(text); }
      };
      img.onclick = () => viewImage(pic);
      const fig = el('figure', { className: pic.gif ? 'pic gif' : 'pic' }, img);
      // where a picture comes from, when its link isn't shown (the GIF services are obvious)
      if (onlyLinks && !pic.gif) fig.append(el('figcaption', { textContent: pic.host }));
      if (pic.q) fig.append(el('figcaption', { textContent: pic.q })); // what the sender searched for
      wrap.append(fig);
    }
    li.append(wrap);
  }
  messageTools(li, m);
  box.append(li);
  if (nearBottom || m.from === state.me) box.scrollTop = box.scrollHeight;
}

// ---------- images and GIFs in chat ----------
// Messages stay plain text. An https link to an image shows as the image, loaded by each friend's app straight from
// that site (nothing is stored; the site sees who loads it). What counts as an image link: a GIF service link
// (KLIPY static.klipy.com/ii/…, Giphy media*/i.giphy.com, Tenor media/c.tenor.com, or a giphy.com/gifs/name-ID page,
// which becomes its GIF), any https URL whose path ends in .png .jpg .jpeg .gif .webp .avif, or a known image host (imageHost). Not http (and the CSP
// allows https images only), not SVG, at most 4 per message. Size hints ?ww=&hh= and the search ?gq= (the GIF picker adds them).
const MAX_PICS = 4;
function imageOf(link) {
  let u;
  try { u = new URL(link); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const host = u.hostname;
  let src = null, gif = false;
  if (host === 'static.klipy.com' && u.pathname.startsWith('/ii/')) { src = u.href; gif = true; }
  else if (/^(www\.)?giphy\.com$/.test(host)) {
    const id = u.pathname.match(/^\/(?:gifs|stickers)\/(?:[\w-]*-)?([a-zA-Z0-9]{8,})\/?$/)?.[1];
    if (id) { src = `https://media.giphy.com/media/${id}/giphy.gif`; gif = true; }
  } else if (/\.(png|jpe?g|gif|webp|avif)$/i.test(u.pathname) || imageHost(u)) {
    src = u.href;
    gif = /(^|\.)(giphy|tenor)\.com$/.test(host);
  }
  if (!src) return null;
  const size = (k) => { const n = Number(u.searchParams.get(k)); return n > 0 && n < 5000 ? n : 0; };
  const q = gif ? (u.searchParams.get('gq') ?? '').trim().slice(0, 100) : '';
  return { link, src, gif, q, host: host.replace(/^www\./, ''), w: size('ww'), h: size('hh') };
}
// Image hosts whose links have no file extension: Google image results, Google Photos/Drive, X, Unsplash
function imageHost(u) {
  return (/^encrypted-tbn\d\.gstatic\.com$/.test(u.hostname) && u.pathname === '/images')
    || /^lh\d\.googleusercontent\.com$/.test(u.hostname)
    || (u.hostname === 'pbs.twimg.com' && u.pathname.startsWith('/media/'))
    || (u.hostname === 'images.unsplash.com' && u.pathname.length > 1);
}
function imagesIn(text) {
  const links = (text.match(/https:\/\/\S+/g) ?? []).map((l) => l.replace(/[)\]}>.,!?;:'"]+$/, '')); // "(see https://x/a.png)."
  return [...new Set(links)].filter((l) => l.length <= 1000).map(imageOf).filter(Boolean).slice(0, MAX_PICS);
}

// Tap a picture: full size (fit to the window), with its link to copy. Tap anywhere or Esc to close.
function viewImage(pic) {
  $('viewer-img').src = pic.src;
  $('viewer-img').alt = pic.gif ? 'GIF' : 'Image';
  $('viewer-link').textContent = pic.link;
  $('viewer').showModal();
}
$('viewer').onclick = (e) => { if (e.target !== $('viewer-link')) $('viewer').close(); };
$('viewer').onclose = () => { $('viewer-img').removeAttribute('src'); };

const gifCache = new Map(); // search + page -> { results, next }, for this session
let gifQuery = '';
let gifTimer = 0;
// pos: where the next page starts (More GIFs), '' for the first
function searchGifs(q, pos = '') {
  gifQuery = q;
  $('gif-error').textContent = '';
  const hit = gifCache.get(`${q}\n${pos}`);
  if (hit) return showGifs(hit, !!pos);
  if (!pos) $('gif-results').replaceChildren(el('p', { className: 'hint', textContent: 'Searching…' }));
  send({ t: 'gifs', q, pos });
}
function gotGifs(msg) {
  const page = { results: msg.results, next: msg.next };
  if (msg.results) gifCache.set(`${msg.q}\n${msg.pos ?? ''}`, page);
  if (msg.q !== gifQuery || !$('gif-dialog').open) return;
  if (msg.error) {
    if (msg.pos) $('gif-results').querySelector('.gif-more')?.remove(); else $('gif-results').replaceChildren(); // keep what's shown
    $('gif-error').textContent = msg.error;
    return;
  }
  showGifs(page, !!msg.pos);
}
function showGifs({ results, next }, more) {
  if (!results.length && !more) return $('gif-results').replaceChildren(el('p', { className: 'hint', textContent: 'No GIFs found.' }));
  $('gif-results').querySelector('.gif-more')?.remove();
  const q = gifQuery; // '' for trending: no caption
  const picks = results.map((r) => {
    const b = el('button', { type: 'button', className: 'gif-pick', title: r.title || 'GIF' });
    b.setAttribute('aria-label', r.title || 'GIF');
    b.append(el('img', { src: r.preview, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer' }));
    b.onclick = () => {
      let link = r.url;
      try {
        const u = new URL(r.url);
        if (r.w && r.h) { u.searchParams.set('ww', r.w); u.searchParams.set('hh', r.h); }
        if (q) u.searchParams.set('gq', q);
        link = u.href;
      } catch {}
      send({ t: 'chat', channel: state.channel, text: link });
      $('gif-dialog').close();
    };
    return b;
  });
  if (more) $('gif-results').append(...picks); else { $('gif-results').replaceChildren(...picks); $('gif-results').scrollTop = 0; }
  if (!next) return;
  // a button, not endless scrolling: each page is a KLIPY search, and those are rationed
  const b = el('button', { type: 'button', className: 'secondary gif-more', textContent: 'More GIFs' });
  b.onclick = () => { b.disabled = true; b.textContent = 'Loading…'; searchGifs(gifQuery, next); };
  $('gif-results').append(b);
}
$('gif-btn').onclick = () => {
  $('gif-search').value = '';
  $('gif-dialog').showModal();
  searchGifs(''); // trending
  if (matchMedia('(pointer: fine)').matches) $('gif-search').focus(); // phones: don't pop the keyboard over the GIFs
};
// wait for a pause in typing: the server's GIF searches are rationed
$('gif-search').oninput = () => {
  clearTimeout(gifTimer);
  const q = $('gif-search').value.trim().toLowerCase();
  gifTimer = setTimeout(() => searchGifs(q.length >= 2 ? q : ''), 600);
};
$('gif-search').onkeydown = (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault(); // the dialog form would close
  clearTimeout(gifTimer);
  const q = $('gif-search').value.trim().toLowerCase();
  searchGifs(q.length >= 2 ? q : '');
};

$('chat-form').onsubmit = (e) => {
  e.preventDefault();
  const text = $('chat-input').value;
  if (!text.trim()) return;
  if (!runCommand(text.trim())) send(state.dm ? { t: 'dm', to: state.dm, text } : { t: 'chat', channel: state.channel, text, ...takeReply() });
  $('chat-input').value = '';
  $('suggest').hidden = true;
};

// ---------- admin commands: type / in chat (with suggestions), or the buttons on a person and by Text channels ----------
const COMMANDS = [
  { name: 'kick', arg: 'person', help: 'Remove someone (they can join again)' },
  { name: 'ban', arg: 'person', help: 'Remove someone and keep their internet connection out' },
  { name: 'unban', help: 'Let everyone banned join again' },
  { name: 'admin', arg: 'person', help: 'Make someone a room admin' },
  { name: 'unadmin', arg: 'person', help: 'Take away an admin' },
  { name: 'newchannel', arg: 'name', help: 'Add a text channel' },
  { name: 'deletechannel', arg: 'channel', help: 'Delete a text channel and its messages' },
  { name: 'newvoice', arg: 'name', help: 'Add a voice channel' },
  { name: 'deletevoice', arg: 'voice channel', help: 'Delete a voice channel (its people leave voice)' },
  { name: 'password', arg: 'new password', help: 'Change the room password (people here stay)' },
  { name: 'claim', help: 'Become the admin of a room that has none', anyone: true },
];
const amAdmin = () => !!state.members.find((m) => m.id === state.me)?.admin;
const myCommands = () => COMMANDS.filter((c) => (c.anyone ? !state.members.some((m) => m.admin) : amAdmin()));
const admin = (what, extra) => send({ t: 'admin', do: what, ...extra });
function notice(text) {
  const li = el('li', { className: 'notice', textContent: text });
  if ($('settings-dialog').open) $('settings-status').textContent = text; // e.g. "Admins can't be removed", seen where you clicked
  $('messages').append(li);
  li.scrollIntoView({ block: 'end' });
}

// What to suggest for the text so far: commands while typing the first word, then a person's or channel's name.
function suggestions(text) {
  const m = /^\/(\S*)(?: (.*))?$/s.exec(text);
  if (!m) return mentionSuggestions(text) ?? [];
  const [, word, rest] = m;
  if (rest === undefined) {
    return myCommands().filter((c) => c.name.startsWith(word.toLowerCase()))
      .map((c) => ({ text: `/${c.name}${c.arg ? ' ' : ''}`, label: `/${c.name}${c.arg ? ` <${c.arg}>` : ''}`, help: c.help }))
      .filter((s) => s.text !== text);
  }
  const cmd = myCommands().find((c) => c.name === word.toLowerCase());
  const pool = cmd?.arg === 'person' ? state.members.filter((x) => x.id !== state.me || cmd.name === 'unadmin').map((x) => x.name)
    : cmd?.arg === 'channel' ? state.channels : cmd?.arg === 'voice channel' ? state.voiceChannels : [];
  return pool.filter((s) => s.toLowerCase().startsWith(rest.toLowerCase()) && s !== rest)
    .map((s) => ({ text: `/${cmd.name} ${s}`, label: s, help: '' }));
}
// A known command runs (true); anything else, even starting with /, is sent as chat.
function runCommand(text) {
  const [, word = '', rest = ''] = /^\/(\S+)(?: (.*))?$/s.exec(text) ?? [];
  const cmd = COMMANDS.find((c) => c.name === word.toLowerCase());
  if (!cmd) return false;
  const arg = rest.trim();
  if (cmd.arg && !arg) notice(`Type /${cmd.name} <${cmd.arg}>`);
  else if (cmd.arg === 'person') {
    const who = state.members.find((m) => m.name.toLowerCase() === arg.toLowerCase());
    if (who) admin(cmd.name, { id: who.id }); else notice(`Nobody called "${arg}" is in the room.`);
  } else if (cmd.name === 'password') changePassword(arg);
  else admin(cmd.name, { name: arg });
  return true;
}
function changePassword(password) {
  admin('password', { password });
  if (amAdmin()) { $('password').value = password; saveRoom(state.address, password); } // our own reconnects need the new one
}
// kick, ban, admin or unadmin someone (person dialog, room settings); asks first before a ban or dropping your own admin
function act(what, m, done) {
  if (!m) return;
  const go = () => { admin(what, { id: m.id }); done?.(); };
  if (what === 'ban') ask(`Ban ${m.name}? Nobody on their internet connection can join until you let everyone banned back in.`, 'Ban', go);
  else if (what === 'unadmin' && m.id === state.me) ask("Remove your own admin? You'll lose admin in this room.", 'Remove my admin', go);
  else go();
}
// The page's own "are you sure?" (#confirm-dialog): then() runs only on its red button.
function ask(text, yes, then) {
  const d = $('confirm-dialog');
  $('confirm-text').textContent = text;
  $('confirm-yes').textContent = yes;
  $('confirm-yes').onclick = then; // on the click itself (the close event was sometimes missed); the form then closes the dialog
  d.showModal();
}

let pick = 0;
function showSuggest() {
  const list = suggestions($('chat-input').value);
  pick = Math.min(pick, Math.max(0, list.length - 1));
  $('suggest').hidden = !list.length;
  $('suggest').replaceChildren(...list.map((s, i) => {
    const li = el('li', { role: 'option', className: 'suggest-item' }, el('strong', { textContent: s.label }), el('span', { textContent: s.help }));
    li.setAttribute('aria-selected', i === pick);
    li.onmousedown = (e) => { e.preventDefault(); choose(s); }; // before the input's blur hides the list
    return li;
  }));
  return list;
}
function choose(s) {
  $('chat-input').value = s.text;
  pick = 0;
  showSuggest();
  $('chat-input').focus();
}
$('chat-input').addEventListener('input', () => { pick = 0; showSuggest(); });
$('chat-input').addEventListener('blur', () => { $('suggest').hidden = true; });
$('chat-input').addEventListener('keydown', (e) => {
  if ($('suggest').hidden) return;
  const list = suggestions($('chat-input').value);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    pick = (pick + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length;
    showSuggest();
  } else if (e.key === 'Tab' || e.key === 'Enter') {
    e.preventDefault();
    choose(list[pick]);
  } else if (e.key === 'Escape') $('suggest').hidden = true;
});
$('add-channel').onclick = () => {
  showTab('chat');
  setView('chat');
  $('chat-input').value = '/newchannel ';
  $('chat-input').focus();
  showSuggest();
};
const personMember = () => state.members.find((m) => m.id === personId);
$('person-kick').onclick = () => act('kick', personMember(), () => $('person-dialog').close());
$('person-ban').onclick = () => act('ban', personMember(), () => $('person-dialog').close());
$('person-op').onclick = () => act(personMember()?.admin ? 'unadmin' : 'admin', personMember());

// ---------- room settings: what the admin commands do, as a dialog (the gear by the room name), like Discord's ----------
// renderAdmin runs after every message from the room (signals and chat too, several a second in a call), so the open
// dialog is rebuilt only when what it shows changed: a rebuild between press and release would swallow the click.
let adminShown = '';
function renderAdmin() {
  $('settings-btn').hidden = !amAdmin();
  $('cmd-btn').hidden = !myCommands().length;
  if (!$('settings-dialog').open) return;
  if (!amAdmin()) return $('settings-dialog').close();
  const shown = JSON.stringify([state.me, state.address, state.channels, state.voiceChannels, state.members.map((m) => [m.id, m.name, m.admin]), state.drive]);
  if (shown === adminShown) return;
  adminShown = shown;
  const focused = document.activeElement?.dataset.key; // keep keyboard focus across the redraw
  const row = (name, ...buttons) => el('li', {}, el('span', { className: 'set-name', textContent: name }), ...buttons);
  const button = (key, text, label, onclick, className = 'secondary') => {
    const b = el('button', { type: 'button', className, textContent: text, title: label, onclick });
    b.setAttribute('aria-label', label);
    b.dataset.key = key;
    return b;
  };
  const trash = (key, label, question, then) =>
    setIcon(button(key, '', label, () => ask(question, 'Delete', then), 'link set-del'), 'trash-2', label);
  $('set-channels').replaceChildren(...state.channels.map((c) => row(`# ${c}`,
    trash(`text:${c}`, `Delete #${c}`, `Delete #${c}? Its messages are deleted too.`, () => admin('deletechannel', { name: c })))));
  // voice channels come from another change (state.voiceChannels); without it, there's nothing to manage here
  $('set-voice-section').hidden = !Array.isArray(state.voiceChannels);
  $('set-voice').replaceChildren(...(state.voiceChannels ?? []).map((v) => row(`🔊 ${v}`,
    trash(`voice:${v}`, `Delete voice channel ${v}`, `Delete the voice channel ${v}?`, () => admin('deletevoice', { name: v })))));
  $('set-members').replaceChildren(...state.members.map((m) => {
    const op = m.admin ? button(`${m.id}:unadmin`, 'Remove admin', `Remove admin from ${m.name}`, () => act('unadmin', m))
      : button(`${m.id}:admin`, 'Make admin', `Make ${m.name} admin`, () => act('admin', m));
    // admins can't be kicked or banned (take their admin first); you can only drop your own admin
    return row(`${m.name}${m.id === state.me ? ' (you)' : ''}${m.admin ? ' 👑' : ''}`, op, ...(m.admin ? [] : [
      button(`${m.id}:kick`, 'Kick', `Kick ${m.name}`, () => act('kick', m)),
      button(`${m.id}:ban`, 'Ban', `Ban ${m.name}`, () => act('ban', m), 'danger')]));
  }));
  $('set-password-section').hidden = !isRoom(state.address); // a hosted room's password is set in the host's app
  const drive = state.drive;
  $('set-drive-section').hidden = !drive;
  if (drive) {
    $('set-drive-status').textContent = drive.linked ? `Linked${drive.email ? ` to ${drive.email}` : ''}: new jam recordings go to its "Ping Floyd: <room>" folder.`
      : drive.error ?? 'Not linked: jam recordings use the room server\'s storage (200 MB).';
    $('set-drive-link').textContent = drive.linked ? 'Unlink Google Drive' : 'Link Google Drive';
    if (drive.linked) $('set-drive-go').hidden = true;
  }
  if (focused) $('settings-dialog').querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
}
$('settings-btn').onclick = () => {
  $('settings-status').textContent = '';
  adminShown = '';
  $('settings-dialog').showModal();
  renderAdmin();
};
$('settings-close').onclick = () => $('settings-dialog').close();
const addFrom = (input, what) => (e) => { e.preventDefault(); admin(what, { name: $(input).value }); $(input).value = ''; };
$('set-channel-form').onsubmit = addFrom('set-channel-name', 'newchannel');
$('set-voice-form').onsubmit = addFrom('set-voice-name', 'newvoice');
$('set-password-form').onsubmit = (e) => {
  e.preventDefault();
  if ($('set-password').value !== $('set-password2').value) return ($('settings-status').textContent = "The passwords don't match.");
  changePassword($('set-password').value);
  $('set-password-form').reset();
};
$('set-unban').onclick = () => admin('unban');
$('set-drive-link').onclick = () => {
  if (!state.drive?.linked) return send({ t: 'drive', do: 'link' });
  ask('Unlink Google Drive? Recordings already there stay in that Drive, but won\'t play here until it is linked again.', 'Unlink', () => send({ t: 'drive', do: 'unlink' }));
};
// the commands you can use, each with its help: the same list as typing "/"; picking one fills the message box
$('cmd-btn').onclick = () => {
  setView('chat');
  $('chat-input').value = '/';
  $('chat-input').focus();
  showSuggest();
};

// ---------- chat extras: formatting, mentions, unread, typing, search ----------
// Discord-style markdown, built from DOM nodes (never innerHTML: text comes from other people). The leftmost match
// wins, and at the same spot the earlier alternative: code first (nothing inside is formatted), then links (so * and _
// in a URL stay), then spoiler, bold, strike, italic, which are formatted inside too. \x60 is the backquote.
const FORMAT = new RegExp([
  String.raw`\x60\x60\x60(?:([\w+#-]+)\n)?\n?([\s\S]+?)\n?\x60\x60\x60`, // ```lang (1) newline code (2)```
  String.raw`\x60([^\x60\n]+)\x60`, // `code` (3)
  String.raw`(https?:\/\/\S*[^\s)\]}>.,!?;:'"])`, // a link (4), minus trailing punctuation, like imagesIn
  String.raw`\|\|([\s\S]+?)\|\|`, // ||spoiler|| (5)
  String.raw`\*\*([\s\S]+?)\*\*`, // **bold** (6)
  String.raw`~~([\s\S]+?)~~`, // ~~strike~~ (7)
  String.raw`\*(?![\s*])([^*\n]+?)(?<!\s)\*`, // *italic* (8), not "2 * 3 * 4"
  String.raw`(?<!\w)_([^_\n]+?)_(?!\w)`, // _italic_ (9), not snake_case_names
].join('|'), 'g');
function formatText(text) {
  const out = document.createDocumentFragment();
  let last = 0;
  for (const m of text.matchAll(FORMAT)) {
    out.append(mentionsIn(text.slice(last, m.index)));
    last = m.index + m[0].length;
    const [, lang, block, code, link, spoiler, bold, strike, i1, i2] = m;
    if (block !== undefined) out.append(codeBlock(block, lang));
    else if (code !== undefined) out.append(el('code', { textContent: code }));
    // a new window: the desktop app's main.js sends https links to the browser (shell.openExternal); never navigates
    else if (link) out.append(el('a', { href: link, textContent: link, target: '_blank', rel: 'noopener noreferrer' }));
    else if (spoiler !== undefined) {
      const s = el('span', { className: 'spoiler', tabIndex: 0, title: 'Spoiler: click to show' }, formatText(spoiler));
      s.setAttribute('role', 'button');
      const show = () => { s.classList.add('shown'); s.removeAttribute('role'); s.removeAttribute('tabindex'); s.removeAttribute('title'); };
      s.onclick = (e) => { if (!s.classList.contains('shown')) { e.stopPropagation(); show(); } };
      s.onkeydown = (e) => { if ((e.key === 'Enter' || e.key === ' ') && !s.classList.contains('shown')) { e.preventDefault(); show(); } };
      out.append(s);
    } else out.append(el(bold !== undefined ? 'b' : strike !== undefined ? 's' : 'i', {}, formatText(bold ?? strike ?? i1 ?? i2)));
  }
  out.append(mentionsIn(text.slice(last)));
  return out;
}
// ```lang blocks: colored by Highlight (highlight.js), the language in the corner, a Copy button
function codeBlock(code, lang = '') {
  const copy = el('button', { type: 'button', className: 'code-copy', textContent: 'Copy' });
  copy.setAttribute('aria-label', 'Copy code');
  copy.onclick = () => navigator.clipboard.writeText(code).then(() => {
    copy.textContent = 'Copied';
    setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
  }, () => {});
  return el('div', { className: 'code-block' }, el('div', { className: 'code-head' }, el('span', { textContent: lang.toLowerCase() }), copy),
    el('pre', {}, el('code', {}, Highlight.highlight(code, lang))));
}

// @mentions: @name of someone here (names may have spaces), or @everyone. Yours are highlighted and notify you.
const myName = () => state.members.find((m) => m.id === state.me)?.name ?? ($('name').value.trim().slice(0, 32) || 'anon'); // as the server names us
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mentionOf = (names) => new RegExp(String.raw`(?<!\w)@(${names.map(escapeRe).join('|')})(?!\w)`, 'gi');
const mentionsMe = (m) => m.from !== state.me && mentionOf(['everyone', myName()]).test(m.text);
let mentionCache = { key: null };
function mentionsIn(s) {
  const names = [...new Set(['everyone', myName(), ...state.members.map((m) => m.name)])].sort((a, b) => b.length - a.length); // longest first
  if (mentionCache.key !== names.join('\n')) mentionCache = { key: names.join('\n'), re: mentionOf(names) };
  const out = document.createDocumentFragment();
  let last = 0;
  for (const m of s.matchAll(mentionCache.re)) {
    const me = /^(everyone)$/i.test(m[1]) || m[1].toLowerCase() === myName().toLowerCase();
    out.append(s.slice(last, m.index), el('span', { className: me ? 'mention me' : 'mention', textContent: m[0] }));
    last = m.index + m[0].length;
  }
  out.append(s.slice(last));
  return out;
}
// in the suggestion list: @ then the start of a name (called by suggestions())
function mentionSuggestions(text) {
  const typed = /(?:^|\s)@([^\s@]*)$/.exec(text)?.[1];
  if (typed === undefined) return null;
  return ['everyone', ...state.members.filter((m) => m.id !== state.me).map((m) => m.name)]
    .filter((n) => n.toLowerCase().startsWith(typed.toLowerCase()))
    .map((n) => ({ text: `${text.slice(0, text.length - typed.length)}${n} `, label: `@${n}`, help: n === 'everyone' ? 'Notify everyone here' : '' }));
}
function markMessage(li, m) {
  li.dataset.ts = m.ts; // search results find their message by time
  if (mentionsMe(m)) li.classList.add('mentioned');
}

// Unread: per channel, messages newer than the last one seen (by ts, saved per room), and how many mention you.
const unread = new Map(); // channel -> { n, mentions }
let seen = {}; // channel -> ts of the newest message seen
const seenKey = () => `seen:${urlFor(state.address)}`;
const newest = (c) => state.history[c]?.at(-1)?.ts ?? 0;
const chatInView = () => !state.dm && document.visibilityState === 'visible' && (phoneLayout.matches ? document.body.dataset.tab === 'chat' : document.body.dataset.view !== 'call');
function loadUnread() { // on welcome
  try { seen = JSON.parse(localStorage[seenKey()]); } catch { seen = null; }
  seen ??= Object.fromEntries(state.channels.map((c) => [c, newest(c)])); // a room new on this device: nothing is new
  unread.clear();
  for (const c of state.channels) for (const m of state.history[c] ?? []) if (m.ts > (seen[c] ?? 0) && m.from !== state.me) countUnread(c, m);
  chatShown();
  paintUnread();
  askToNotify();
}
function countUnread(c, m) {
  const u = unread.get(c) ?? { n: 0, mentions: 0 };
  u.n++;
  if (mentionsMe(m)) u.mentions++;
  unread.set(c, u);
}
function chatShown() { // the open channel counts as seen while it's on screen
  paintTyping();
  if (!state.joined || !chatInView()) return;
  seen[state.channel] = Math.max(seen[state.channel] ?? 0, newest(state.channel));
  localStorage[seenKey()] = JSON.stringify(seen);
  if (unread.delete(state.channel)) { renderChannels(); paintUnread(); }
}
function unreadBadge(b, c) { // called by renderChannels
  const u = unread.get(c);
  b.classList.toggle('unread', !!u);
  if (u?.mentions) b.append(el('span', { className: 'badge', textContent: u.mentions, title: `${u.mentions} mentioning you` }));
}
function paintUnread() {
  const n = [...unread].reduce((sum, [c, u]) => sum + (state.channels.includes(c) ? u.n : 0), 0);
  document.title = `${n ? `(${n}) ` : ''}${document.title.replace(/^\(\d+\) /, '')}`; // keeps whatever title the page has
  document.querySelector('.tabs [data-tab="chat"]').classList.toggle('unread', n > 0 || [...dms.values()].some((c) => c.unread)); // phones (and ☰)
}
function noteChat(m) { // every chat message that arrives
  typing.delete(m.from);
  if (m.channel === state.channel && chatInView()) chatShown();
  else if (m.from !== state.me) { countUnread(m.channel, m); renderChannels(); paintUnread(); paintTyping(); }
  notify(m);
}
document.addEventListener('visibilitychange', chatShown);
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', chatShown));

// Desktop notifications while the window is hidden or in the background: mentions, or every message (the bell).
// The web app asks for permission once, on the first click after joining (browsers want a click for it).
function notify(m) {
  if (!('Notification' in window) || Notification.permission !== 'granted' || m.from === state.me) return;
  if (!document.hidden && document.hasFocus()) return;
  if (localStorage.notify !== 'all' && !mentionsMe(m)) return;
  let n;
  try { n = new Notification(`${m.name} in #${m.channel}`, { body: m.text.replace(FILE_TAG, '').slice(0, 200), tag: `chat-${m.channel}` }); }
  catch { return; } // Android Chrome throws: it shows notifications only from a service worker
  n.onclick = () => { window.focus(); openChannel(m.channel, m.ts); n.close(); };
}
function askToNotify() {
  if (desktop || !('Notification' in window) || Notification.permission !== 'default' || localStorage.notifyAsked) return;
  addEventListener('click', () => { localStorage.notifyAsked = 1; Notification.requestPermission()?.catch(() => {}); }, { once: true });
}
const paintNotify = () => { setIcon($('notify-btn'), localStorage.notify === 'all' ? 'bell-ring' : 'bell', 'Notify me of every message'); setPressed($('notify-btn'), localStorage.notify === 'all'); };
paintNotify();
$('notify-btn').onclick = () => {
  localStorage.notify = localStorage.notify === 'all' ? 'mentions' : 'all';
  paintNotify();
  notice(localStorage.notify === 'all' ? 'Notifications for every message while Ping Floyd is in the background.' : 'Notifications only when someone mentions you.');
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission()?.catch(() => {});
};
// Opens a channel (from a notification or a search result) and shows that message if it is loaded.
function openChannel(c, ts) {
  if (!state.channels.includes(c)) return;
  if ($('search-dialog').open) $('search-dialog').close();
  state.channel = c;
  document.querySelector('.tabs [data-tab="chat"]').click(); // phones
  setView('chat');
  renderMessages();
  const li = [...$('messages').children].find((x) => x.dataset.ts === String(ts));
  if (!li) return;
  li.scrollIntoView({ block: 'center' });
  li.classList.add('flash');
  setTimeout(() => li.classList.remove('flash'), 2000);
}

// Typing: a note to the room at most every 3 s while typing; others show it for 5 s or until that person's message.
const typing = new Map(); // member id -> { channel, until }
let typingSent = 0;
function gotTyping(msg) {
  typing.set(msg.id, { channel: msg.channel, until: Date.now() + 5000 });
  setTimeout(paintTyping, 5100);
  paintTyping();
}
function paintTyping() {
  for (const [id, t] of typing) if (t.until <= Date.now() || !state.members.some((m) => m.id === id)) typing.delete(id);
  const names = [...typing].filter(([, t]) => t.channel === state.channel).map(([id]) => nameOf(id));
  $('typing').textContent = names.length > 2 ? 'Several people are typing…'
    : names.length ? `${names.join(' and ')} ${names.length > 1 ? 'are' : 'is'} typing…` : '';
}
const fitInput = () => { const t = $('chat-input'); t.style.height = 'auto'; if (t.scrollHeight) t.style.height = `${t.scrollHeight}px`; }; // 0 while hidden (sent from another tab)
// phones: the keyboard takes half the screen, so the voice bar and tabs make way while typing (like Discord)
$('chat-input').addEventListener('focus', () => document.body.classList.toggle('typing-open', phoneLayout.matches));
$('chat-input').addEventListener('blur', () => document.body.classList.remove('typing-open'));
// Android's Back hides the keyboard but keeps the focus: the page growing back (interactive-widget) ends the typing
let shortest = innerHeight;
$('chat-input').addEventListener('focus', () => { shortest = innerHeight; });
addEventListener('resize', () => {
  shortest = Math.min(shortest, innerHeight);
  if (document.activeElement === $('chat-input') && innerHeight > shortest + 150) $('chat-input').blur();
});
$('chat-input').addEventListener('input', () => {
  fitInput();
  const text = $('chat-input').value;
  if (!text.trim() || text.startsWith('/') || Date.now() - typingSent < 3000) return;
  typingSent = Date.now();
  if (!state.dm) send({ t: 'typing', channel: state.channel }); // DMs show no typing (the channel would see it)
});
// Enter sends; Shift+Enter, or Enter inside an unclosed ``` block, is a new line, like Discord
$('chat-input').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.defaultPrevented) return; // defaultPrevented: a suggestion was picked
  if ((($('chat-input').value.slice(0, $('chat-input').selectionStart)).match(/```/g) ?? []).length % 2) return;
  e.preventDefault();
  $('chat-form').requestSubmit();
});
$('chat-form').addEventListener('submit', () => { typingSent = 0; fitInput(); });

// Search: all channels on the server (stored chat, not only what's loaded), newest first.
let searchTimer = 0;
$('search-btn').onclick = () => { $('search-dialog').showModal(); $('search-input').select(); };
function runSearch() {
  clearTimeout(searchTimer);
  const q = $('search-input').value.trim();
  $('search-error').textContent = '';
  if (q.length >= 2) send({ t: 'search', q }); else $('search-results').replaceChildren();
}
$('search-input').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 400); };
$('search-input').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); runSearch(); } }; // the dialog form would close
function gotSearch(msg) {
  if (msg.q !== $('search-input').value.trim().slice(0, 100)) return; // an older search
  if (msg.error) { $('search-error').textContent = msg.error; return; }
  if (!msg.results.length) return $('search-results').replaceChildren(el('li', { className: 'hint', textContent: 'No messages found.' }));
  $('search-results').replaceChildren(...msg.results.map((r) => {
    const when = new Date(r.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const go = el('button', { type: 'button', className: 'link search-go', textContent: `# ${r.channel} · ${r.name} · ${when}` });
    go.setAttribute('aria-label', `Go to ${r.name}'s message in #${r.channel}, ${when}`);
    go.onclick = () => openChannel(r.channel, r.ts);
    const li = el('li', {}, go, el('p', {}, formatText(r.text.replace(FILE_TAG, ''))));
    li.onclick = (e) => { if (!e.target.closest('a, button, .spoiler')) openChannel(r.channel, r.ts); };
    return li;
  }));
}

// ---------- files: drop one in chat; friends download it straight from you ----------
// The chat message only names it ("[file:<id>]" on its last line); the bytes go over a data channel of their own (one
// RTCPeerConnection per download, signalled through the room like calls), so the room server stores nothing and anyone
// in the room can fetch it, in voice or not. 16 KiB messages work in every browser's data channel.
// shortcut: the sender must stay in the room, and the receiver holds the file in memory (1 GB cap); store files on
// Cloudflare R2 if people need them later (R2 needs a card on the Cloudflare account).
const FILE_MAX = 1024 ** 3, CHUNK = 16 * 1024, FILE_TAG = /\n?\[file:([\w-]{8,64})\]$/;
const sharedFiles = new Map(); // id -> File: ours, while we're in the room
const downloads = new Map(); // transfer id -> { pc, fail }
const fileSize = (n) => (n < 1e6 ? `${Math.ceil(n / 1e3)} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(2)} GB`);
// whole offers and answers, network candidates included: no trickling for a one-off transfer
const gathered = (pc) => new Promise((r) => {
  if (pc.iceGatheringState === 'complete') return r();
  pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && r());
  setTimeout(r, 3000);
});

setIcon($('file-btn'), 'paperclip', 'Send a file');
$('file-btn').onclick = () => $('file-input').click();
$('file-input').onchange = () => {
  const file = $('file-input').files[0];
  $('file-input').value = '';
  if (file) sendFile(file);
};
// Drop a file anywhere on the window to send it, like the paperclip. Every drop is cancelled either way: left alone,
// the window would open the file in place of the app (the call drops).
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files[0];
  if (file && state.joined) sendFile(file);
});
// Paste a picture (a screenshot, a copied image) or a copied file into the message box to send it, like Discord.
$('chat-input').addEventListener('paste', (e) => {
  const file = e.clipboardData?.files[0];
  // plain text pastes as usual; Excel and Word copy a picture of the text alongside it, and the text is what's meant
  if (!file || e.clipboardData.getData('text/plain')) return;
  e.preventDefault();
  sendFile(file);
});
async function sendFile(file) {
  if (state.dm) return notice('Files go in a text channel: direct messages are text only.');
  if (file.size > FILE_MAX) return alert(`${file.name} is over 1 GB, too big to send here.`);
  const id = crypto.randomUUID();
  sharedFiles.set(id, file);
  send({ t: 'chat', channel: state.channel, text: `📎 ${file.name} (${fileSize(file.size)})\n[file:${id}]`, ...(await previewOf(file)) });
}

// A picture also goes in the chat as a small preview everyone sees, now and later (the room keeps the newest 20 per
// channel): a JPEG of up to 800 px, under the room's 100 KB limit. The full file is still the Download.
async function previewOf(file) {
  if (!file.type.startsWith('image/')) return {};
  let bmp;
  try {
    bmp = await createImageBitmap(file);
    for (const [max, q] of [[800, 0.75], [800, 0.55], [600, 0.55], [400, 0.5]]) {
      const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
      const c = el('canvas', { width: Math.max(1, Math.round(bmp.width * k)), height: Math.max(1, Math.round(bmp.height * k)) });
      const g = c.getContext('2d');
      g.fillStyle = '#2b2d31'; // JPEG has no transparency
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(bmp, 0, 0, c.width, c.height);
      const image = c.toDataURL('image/jpeg', q);
      if (image.length <= 100000) return { image, w: c.width, h: c.height };
    }
  } catch {} // a picture this browser can't read (e.g. HEIC): just the file
  finally { bmp?.close(); } // a big photo is hundreds of MB decoded
  return {};
}

function fileButton(m, id) {
  if (m.from === state.me) return el('span', { className: 'file-note', textContent: sharedFiles.has(id) ? 'Friends download it from you while you stay in the room.' : '' });
  const b = el('button', { type: 'button', className: 'secondary file-get', textContent: 'Download' });
  const name = m.text.match(/^📎 (.*) \([^)]*\)\n\[file:/)?.[1]; // the name the chat shows
  b.onclick = () => downloadFile(m.from, id, b, name);
  return b;
}

async function downloadFile(from, id, b, name) {
  if (!state.members.some((x) => x.id === from)) { b.textContent = 'They left: ask them to send it again'; return; }
  b.disabled = true;
  b.textContent = 'Connecting…';
  const xfer = crypto.randomUUID();
  const pc = new RTCPeerConnection({ iceServers: rtc.iceServers });
  const dc = pc.createDataChannel('file');
  dc.binaryType = 'arraybuffer';
  let meta = null, got = 0;
  const parts = [];
  const fail = (why) => {
    if (!downloads.delete(xfer)) return;
    pc.close();
    b.disabled = false;
    b.textContent = `${why}. Try again`;
  };
  const finish = () => {
    downloads.delete(xfer);
    pc.close();
    const url = URL.createObjectURL(new Blob(parts, { type: meta.type }));
    el('a', { href: url, download: meta.name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    b.disabled = false;
    b.textContent = 'Download again';
  };
  downloads.set(xfer, { pc, fail });
  setTimeout(() => !meta && fail("Couldn't connect"), 20000); // the sender never answered (asleep, left, signal lost)
  dc.onmessage = ({ data }) => {
    if (!downloads.has(xfer)) return;
    if (typeof data === 'string' && data.startsWith('ping:')) return dc.send(data); // the sender times these
    if (typeof data === 'string') {
      try { meta = JSON.parse(data); } catch { return fail('Download went wrong'); }
      // the file must be the one the chat shows: a modified sender could post photo.jpg and send photo.jpg.exe
      if (!(meta?.size >= 0 && meta.size <= FILE_MAX) || typeof meta.name !== 'string' || (name && meta.name !== name)) return fail('Download went wrong');
      return meta.size === 0 && finish();
    }
    if (!meta) return fail('Download went wrong');
    parts.push(data);
    got += data.byteLength;
    if (got > meta.size) return fail('Download went wrong');
    const pct = `Downloading ${Math.floor((got / meta.size) * 100)}%`;
    if (b.textContent !== pct) b.textContent = pct;
    if (got === meta.size) finish();
  };
  dc.onclose = () => fail('Connection lost');
  pc.onconnectionstatechange = () => pc.connectionState === 'failed' && fail("Couldn't connect");
  await pc.setLocalDescription();
  await gathered(pc);
  rtc.sendSignal(from, { file: { want: id, xfer, description: pc.localDescription, voice: state.inVoice, pings: true } });
}

// Signals for files: a friend asks for one of ours (want), or the sender answers our ask.
async function fileSignal(from, f) {
  if (typeof f.xfer !== 'string') return;
  if (typeof f.want === 'string') return serveFile(from, f);
  const d = downloads.get(f.xfer);
  if (!d) return;
  if (f.error) return d.fail(f.error === 'gone' ? 'No longer shared' : 'Download went wrong');
  try { await d.pc.setRemoteDescription(f.description); } catch { d.fail("Couldn't connect"); }
}

// While either side is in a call, a file must not fill the line: voice then waits behind it in a router's queue and
// cuts out. So, like LEDBAT (BitTorrent's background mode): 4 pings a second ride the transfer and the receiver sends
// them straight back. Back as fast as the quickest so far: the line is clear, speed up; 25 ms later or more: a queue is
// building (the one voice waits in), slow down. Several downloads at once each back off. Receivers from before pings
// (0.2.18) get the old fixed ~2.4 Mbps.
const FILE_RATE_IN_CALL = 300 * 1024; // bytes per second, without pings
const PACE = { start: 64 * 1024, min: 16 * 1024, max: 4 << 20, queued: 25 }; // bytes/s; ms of extra round trip
const nextRate = (rate, extraMs) => (extraMs > PACE.queued ? Math.max(PACE.min, rate * 0.7) : Math.min(PACE.max, rate * 1.25));
async function serveFile(from, { want, xfer, description, voice, pings }) {
  const file = sharedFiles.get(want);
  if (!file) return rtc.sendSignal(from, { file: { xfer, error: 'gone' } });
  const pc = new RTCPeerConnection({ iceServers: rtc.iceServers });
  pc.ondatachannel = ({ channel: dc }) => {
    dc.bufferedAmountLowThreshold = 1 << 20;
    dc.onclose = () => pc.close(); // they have it all, or gave up
    const go = async () => {
      try {
        dc.send(JSON.stringify({ name: file.name, size: file.size, type: file.type }));
        let rate = PACE.start, base = Infinity, next = performance.now(); // bytes/s; quickest ping; when the next piece may go
        if (pings === true) {
          dc.onmessage = ({ data }) => {
            const rtt = performance.now() - Number(String(data).slice(5));
            if (!(rtt >= 0)) return;
            base = Math.min(base, rtt);
            rate = nextRate(rate, rtt - base);
          };
          const timer = setInterval(() => (dc.readyState === 'open' ? dc.send(`ping:${performance.now()}`) : clearInterval(timer)), 250);
        }
        for (let off = 0; off < file.size; off += 1 << 20) {
          const buf = await file.slice(off, off + (1 << 20)).arrayBuffer();
          for (let i = 0; i < buf.byteLength; i += CHUNK) {
            if (dc.bufferedAmount > 8 << 20) await new Promise((r) => { dc.onbufferedamountlow = r; });
            if (voice === true || state.inVoice) {
              next = Math.max(next, performance.now()) + (CHUNK / (pings === true ? rate : FILE_RATE_IN_CALL)) * 1000;
              const wait = next - performance.now();
              if (wait > 20) await new Promise((r) => setTimeout(r, wait));
            }
            dc.send(buf.slice(i, i + CHUNK));
          }
        }
      } catch { pc.close(); } // the channel closed under us
    };
    if (dc.readyState === 'open') go(); else dc.onopen = go;
  };
  pc.onconnectionstatechange = () => pc.connectionState === 'failed' && pc.close();
  try {
    await pc.setRemoteDescription(description);
    await pc.setLocalDescription();
    await gathered(pc);
    rtc.sendSignal(from, { file: { xfer, description: pc.localDescription } });
  } catch {
    pc.close();
    rtc.sendSignal(from, { file: { xfer, error: 'failed' } });
  }
}

// ---------- messages: reactions, replies, edits, pins ----------
// Each message has an id from its server (older stored ones have none and get no controls). Changes come back to
// everyone as {t:'update', msg}: the message as it is now (or deleted), redrawn in place. Hover a message for its tools;
// touch screens have a ⋯ button instead.
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🔥']; // the same list as rules.js
let replyTo = null; // { id, name, text, channel }

function messageTools(li, m) {
  if (!m.id) return;
  li.dataset.id = m.id;
  const change = (t, extra) => send({ t, channel: m.channel, id: m.id, ...extra });
  const tool = (label, text, onclick) => {
    const b = el('button', { type: 'button', textContent: text, title: label, onclick });
    b.setAttribute('aria-label', label);
    return b;
  };
  const time = li.querySelector('time');
  if (m.edited) time.after(el('span', { className: 'edited', textContent: '(edited)' }));
  if (m.pinned) time.after(el('span', { className: 'pinned-mark', textContent: '📌', title: 'Pinned' }));
  if (m.reply) {
    // the quoted message as it is now when loaded here; missing but newer than the oldest loaded means deleted (ids only grow)
    const h = state.history[m.channel] ?? [];
    const now = h.find((x) => x.id === m.reply.id);
    const gone = !now && m.reply.id > (h.find((x) => x.id)?.id ?? Infinity);
    const text = now ? now.text.replace(FILE_TAG, '').trim().slice(0, 100) : gone ? 'Original message was deleted' : m.reply.text;
    const quote = el('button', { type: 'button', className: 'reply-quote', title: 'Show the message this replies to', onclick: () => jumpTo(m.reply.id) },
      el('strong', { textContent: m.reply.name }), text);
    li.prepend(quote);
  }
  // the history is drawn before the roster arrives: then our name is the one we joined with (as the server trims it)
  const me = state.members.find((x) => x.id === state.me)?.name ?? ($('name').value.trim().slice(0, 32) || 'anon');
  const reacted = Object.entries(m.reactions ?? {});
  if (reacted.length) {
    li.append(el('div', { className: 'reactions' }, ...reacted.map(([emoji, names]) => {
      const chip = tool(`${emoji} ${names.join(', ')}`, `${emoji} ${names.length}`, () => change('react', { emoji }));
      chip.className = 'reaction';
      chip.title = names.join(', ');
      chip.setAttribute('aria-pressed', names.includes(me));
      return chip;
    })));
  }
  const mine = m.from === state.me; // ids change every join: "mine" is what you sent this visit
  const tools = el('div', { className: 'msg-tools' });
  // built when shown, not drawn: whether we're an admin is known only once the roster is in
  const fill = () => tools.replaceChildren(
    ...REACTIONS.map((emoji) => tool(`React ${emoji}`, emoji, () => change('react', { emoji }))),
    tool('Reply', '↩', () => startReply(m)),
    tool(m.pinned ? 'Unpin' : 'Pin', '📌', () => change('pin', { pinned: !m.pinned })),
    ...(mine && !FILE_TAG.test(m.text) ? [tool('Edit', '✏️', () => startEdit(li, m))] : []),
    ...(mine || amAdmin() ? [tool('Delete', '🗑', () => askDelete(() => change('delete')))] : []));
  // not on touch: a tap also fires pointerenter, and rebuilding the tools swapped the button under the finger (two taps to Reply)
  // (built once on a touch, though: a touch laptop shows them on :hover)
  li.addEventListener('pointerenter', (e) => (e.pointerType !== 'touch' || !tools.childElementCount) && fill());
  li.addEventListener('focusin', (e) => tools.contains(e.target) || fill());
  // touch screens show it; elsewhere it's there for the keyboard (seen when focused)
  const more = tool('Message actions', '⋯', () => { fill(); li.classList.toggle('tools-open'); });
  more.className = 'tools-toggle';
  tools.addEventListener('click', () => li.classList.remove('tools-open')); // a tool was picked: the bar goes
  li.append(more, tools);
}

const askDelete = (then) => ask('Delete this message?', 'Delete', then);

function messageUpdate(m) {
  // only changes that can touch the list: a reaction burst must not resend it (each costs reads and the change ration)
  if ($('pins-dialog').open && m.channel === state.channel && (m.deleted || 'pinned' in m)) send({ t: 'pins', channel: m.channel });
  const h = state.history[m.channel] ?? [];
  const i = h.findIndex((x) => x.id === m.id);
  if (i < 0) return; // not loaded here
  if (m.deleted && h[i].from === state.me) sharedFiles.delete(h[i].text.match(FILE_TAG)?.[1]); // a deleted file stops being served
  if (m.deleted) h.splice(i, 1); else h[i] = m;
  if (m.channel !== state.channel) return;
  redraw(m);
  h.filter((x) => x.reply?.id === m.id).forEach(redraw); // replies quote it as it is now
}

// A message drawn again in its place (or removed), keeping the scroll. Not while it's being edited: that redraws when it ends.
function redraw(m) {
  const box = $('messages');
  const old = box.querySelector(`li[data-id="${m.id}"]`);
  if (!old || m.deleted) return old?.remove();
  if (old.querySelector('.edit-box')) return;
  const top = box.scrollTop;
  appendMessage(m); // drawn like any message, then moved into the old one's place
  const li = box.lastElementChild;
  li.querySelectorAll('img').forEach((img) => { img.onload = null; }); // its size is known: no jump to the bottom
  old.replaceWith(li);
  box.scrollTop = top;
}

function jumpTo(id) {
  const li = $('messages').querySelector(`li[data-id="${Number(id)}"]`);
  if (!li) return; // deleted, or older than the history loaded
  li.scrollIntoView({ block: 'center', behavior: 'smooth' });
  li.classList.add('flash');
  setTimeout(() => li.classList.remove('flash'), 1500);
}

function startReply(m) {
  replyTo = { id: m.id, name: m.name, text: m.text.replace(FILE_TAG, '').trim().slice(0, 100), channel: m.channel };
  $('reply-name').textContent = m.name;
  $('reply-bar').hidden = false;
  $('chat-input').focus();
}
function cancelReply() { replyTo = null; $('reply-bar').hidden = true; }
// the reply for the message being sent ({} if none), and the reply bar goes
function takeReply() {
  const r = replyTo?.channel === state.channel && replyTo;
  cancelReply();
  return r ? { reply: { id: r.id, name: r.name, text: r.text } } : {};
}
$('reply-cancel').onclick = cancelReply;
$('channels').addEventListener('click', cancelReply); // a reply belongs to its channel
$('chat-input').addEventListener('keydown', (e) => { if (e.key === 'Escape' && replyTo && $('suggest').hidden) cancelReply(); });

// Inline: Enter saves, Shift+Enter is a new line, Esc cancels. The server's update redraws the message.
function startEdit(li, m) {
  li.classList.remove('tools-open');
  if (li.querySelector('.edit-box')) return;
  const text = li.querySelector(':scope > p');
  const box = el('textarea', { className: 'edit-box', value: m.text, rows: Math.min(8, m.text.split('\n').length) });
  box.setAttribute('aria-label', 'Edit message');
  const done = () => {
    box.remove();
    if (text) text.hidden = false;
    const now = state.history[m.channel]?.find((x) => x.id === m.id);
    if (now && now !== m) redraw(now); // changed (e.g. a reaction) while we typed
  };
  box.onkeydown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); done(); }
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    if (box.value.trim() && box.value !== m.text) send({ t: 'edit', channel: m.channel, id: m.id, text: box.value });
    done();
  };
  if (text) { text.hidden = true; text.after(box); } else li.querySelector('time').after(box);
  box.focus();
}

$('pins-btn').onclick = () => {
  $('pins-title').textContent = `Pinned in #${state.channel}`;
  $('pins-list').replaceChildren(el('li', { className: 'hint', textContent: 'Loading…' }));
  $('pins-dialog').showModal();
  send({ t: 'pins', channel: state.channel });
};
function showPins(msg) {
  if (!$('pins-dialog').open || msg.channel !== state.channel) return;
  $('pins-list').replaceChildren(...msg.msgs.map((m) => {
    const when = new Date(m.ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    const b = el('button', { type: 'button', className: 'pin-item', title: 'Show it in the chat' },
      el('strong', { textContent: m.name }), el('time', { textContent: when }), el('span', { textContent: m.text.replace(FILE_TAG, '') }));
    b.onclick = () => { $('pins-dialog').close(); jumpTo(m.id); };
    return el('li', {}, b);
  }));
  if (!msg.msgs.length) $('pins-list').append(el('li', { className: 'hint', textContent: 'Nothing is pinned here yet. Pin a message with its 📌 button.' }));
}

// ---------- members ----------
function renderMembers() {
  $('members').replaceChildren(...state.members.map((m) => {
    const li = el('li', {}, paintAvatar(el('span', { className: 'avatar mini' }), m.name, state.pics.get(m.id)),
      styleName(el('span', { className: 'member-name', textContent: m.name }), m.id, m.name), // one line, cut with …: a wide name font wrapped it
      el('span', { className: 'member-tags', textContent: [m.id === state.me && '(you)', m.admin && '👑', m.voice && '🔊'].filter(Boolean).join(' ') }));
    if (m.voice) li.title = `In 🔊 ${voiceTitle(m.voice)}`;
    li.className = 'tappable';
    li.onclick = () => (m.id === state.me ? openProfile() : openPerson(m.id)); // volume; kick for admins
    return li;
  }));
  $('add-channel').hidden = $('add-voice').hidden = !amAdmin();
  renderVoiceChannels(); // who's in which voice channel (pictures too)
  if ($('person-dialog').open) showPerson();
  restyleNames(); // older messages find their sender by name once the roster is here
}

// Who's in voice, two ways, both kept between renders (renderVoice runs several times a second while people talk):
// - a compact list in the sidebar (computers): name and delay; click a name for their volume;
// - a grid of tiles, like Discord: their camera when it's on, else a colored initial; a green ring while they talk;
//   tap one for their volume. Phones show it on the Voice tab (instead of the list); computers in the call view
//   (setView). Cameras live only here (screen shares are the big #stage tiles).
const voiceRows = new Map();
const voiceTiles = new Map();
const COLORS = ['#5865f2', '#3ba55c', '#e67e22', '#ed4245', '#eb459e', '#9b59b6', '#1abc9c', '#f0b232'];
const colorOf = (name) => COLORS[[...name].reduce((h, c) => (h * 31 + c.codePointAt(0)) >>> 0, 7) % COLORS.length];
// A colored initial, or their profile picture. Only redrawn when it changes: renderVoice runs several times a second.
function paintAvatar(av, name, pic = null) {
  const key = `${name}\n${pic}`;
  if (av.painted === key) return av;
  av.painted = key;
  av.style.setProperty('--color', colorOf(name));
  av.replaceChildren(pic ? el('img', { src: pic, alt: '' }) : ([...name.trim()][0] ?? '?').toUpperCase());
  return av;
}
const phoneLayout = matchMedia('(max-width: 700px), (pointer: coarse) and (max-height: 500px)'); // as in style.css
phoneLayout.addEventListener?.('change', () => renderVoice());
const mutedBadge = () => setIcon(el('span', { className: 'muted-badge' }), 'volume-x', 'Muted for you');

// ---------- profile picture
// Picked on the join screen (or by clicking your own in the sidebar), kept on this device, sent on every join.
async function avatarFrom(file) { // a 128 px square JPEG from the middle of the picture
  const bmp = await createImageBitmap(file);
  try {
    const s = Math.min(bmp.width, bmp.height);
    const c = el('canvas', { width: 128, height: 128 });
    const g = c.getContext('2d');
    g.fillStyle = '#2b2d31'; // JPEG has no transparency
    g.fillRect(0, 0, 128, 128);
    g.drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, 0, 0, 128, 128);
    return c.toDataURL('image/jpeg', 0.85); // ~10 KB; the rooms take up to 40,000 characters
  } finally { bmp.close(); }
}
function paintOwnAvatar() {
  const name = $('name').value.trim() || '?';
  paintAvatar($('pic-btn'), name, localStorage.pic);
  paintAvatar($('me-pic'), name, localStorage.pic);
  paintAvatar($('profile-pic'), name, localStorage.pic);
  $('pic-remove').hidden = $('profile-pic-remove').hidden = !localStorage.pic;
}
function setAvatar(pic) {
  if (pic) localStorage.pic = pic; else delete localStorage.pic;
  paintOwnAvatar();
  if (state.joined) send({ t: 'avatar', pic: pic ?? null });
}
$('pic-btn').onclick = $('profile-pic').onclick = () => $('pic-file').click();
$('pic-remove').onclick = $('profile-pic-remove').onclick = () => setAvatar(null);
$('pic-file').onchange = async () => {
  const file = $('pic-file').files[0];
  $('pic-file').value = ''; // the same file again still fires
  if (!file) return;
  try { setAvatar(await avatarFrom(file)); } catch { (state.joined ? notice : showConnectError)("Couldn't read that picture. Try a JPEG or PNG."); }
};
$('name').addEventListener('input', paintOwnAvatar);
paintOwnAvatar();

// ---------- profiles: name color and font, about me (everyone sees them); your chat font (only you)
// Each name color has contrast >= 4.5:1 (WCAG AA) on both --bg #313338 and --bg-2 #2b2d31; host.test.js checks that,
// and that these are the keys the room servers take (rules.js).
const NAME_COLORS = { red: '#ff7b7b', orange: '#ff9f43', gold: '#f5c542', lime: '#a3e635', green: '#4ade80', teal: '#2dd4bf', sky: '#38bdf8', blue: '#7fa7ff', violet: '#b69bff', purple: '#d68cff', pink: '#ff7eb6', silver: '#c7ccd4' };
// Installed fonts only (the CSP allows no font downloads): Windows, macOS/iOS, Linux and Android each find one, and
// the last is a generic every system has.
const NAME_FONTS = {
  serif: 'Georgia, Cambria, "Times New Roman", "Noto Serif", "DejaVu Serif", serif',
  mono: 'ui-monospace, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", "Roboto Mono", monospace',
  rounded: 'ui-rounded, "SF Pro Rounded", "Arial Rounded MT Bold", "Varela Round", Nunito, system-ui, sans-serif',
  hand: '"Segoe Print", "Bradley Hand", "Comic Sans MS", "Comic Neue", cursive',
  narrow: '"Arial Narrow", "Avenir Next Condensed", "Roboto Condensed", "sans-serif-condensed", "Liberation Sans Narrow", "DejaVu Sans Condensed", sans-serif',
};
const CHAT_FONTS = { serif: NAME_FONTS.serif, mono: NAME_FONTS.mono, readable: '"Atkinson Hyperlegible", OpenDyslexic, Verdana, "DejaVu Sans", "Noto Sans", sans-serif' };
const profiles = new Map(); // member id -> { color, font, about }
const myProfile = () => { try { return JSON.parse(localStorage.profile ?? '{}'); } catch { return {}; } };
// ids change every join (and host.js counts from 1 again after a restart, keeping the chat): an older message's sender
// is the member with that id and name, else someone with that name, else nobody (never whoever has that id now)
const whoIs = (id, name) => (state.members.find((m) => m.id === id && m.name === name) ?? state.members.find((m) => m.name === name))?.id;
function paintName(node, p) {
  node.style.setProperty('color', NAME_COLORS[p.color] ?? '');
  node.style.setProperty('font-family', NAME_FONTS[p.font] ?? '');
  node.style.setProperty('font-size-adjust', NAME_FONTS[p.font] ? '0.5' : ''); // the default font's x-height: no font looks bigger or smaller
}
const restyleName = (n) => paintName(n, profiles.get(whoIs(n.who.id, n.who.name)) ?? {});
const restyleAvatar = (av) => paintAvatar(av, av.who.name, state.pics.get(whoIs(av.who.id, av.who.name)));
// A name drawn anywhere (chat, members, voice, the person card), kept in its owner's color and font as profiles change.
function styleName(node, id, name) {
  node.classList.add('styled-name');
  node.who = { id, name };
  restyleName(node);
  return node;
}
function restyleNames() {
  document.querySelectorAll('.styled-name').forEach(restyleName);
  document.querySelectorAll('.msg-avatar').forEach(restyleAvatar);
}
// A chat message's sender, like Discord: their picture and name (click either for their card, or your own profile).
// A message from the same person within 5 minutes of the last one goes under it without them (.cont).
function byline(li, who, m, prev) {
  const av = el('span', { className: 'avatar msg-avatar' });
  av.who = { id: m.from, name: m.name };
  av.setAttribute('aria-hidden', 'true'); // the name says who
  restyleAvatar(av);
  styleName(who, m.from, m.name);
  who.tabIndex = 0;
  who.setAttribute('role', 'button');
  const open = () => { const id = whoIs(m.from, m.name); if (id === state.me) openProfile(); else openPerson(id); };
  av.onclick = who.onclick = open;
  who.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
  const p = prev?.sender;
  li.sender = { from: m.from, name: m.name, ts: m.ts };
  li.classList.toggle('cont', !!p && p.from === m.from && p.name === m.name && m.ts - p.ts < 5 * 60000);
  li.append(av);
}
function showProfileOf(m) { // in the person card, under their name
  styleName($('person-name'), m.id, m.name);
  $('person-about').textContent = profiles.get(m.id)?.about ?? '';
  $('person-about').hidden = !$('person-about').textContent;
}
function gotProfiles(all) { // welcome
  profiles.clear();
  for (const [id, p] of Object.entries(all ?? {})) profiles.set(Number(id), p);
  styleName($('me-name'), state.me, $('me-name').textContent);
  restyleNames(); // the chat was drawn before the pictures and profiles came
  sentProfile = '{}'; // a new connection: the room has nothing of ours yet
  sendProfile();
}
function gotProfile(msg) {
  profiles.set(msg.id, msg.profile);
  restyleNames();
  if ($('person-dialog').open) showPerson();
}
let sentProfile = '{}', profileAt = 0, profileTimer = null;
function sendProfile() {
  clearTimeout(profileTimer);
  const p = localStorage.profile ?? '{}';
  if (!state.joined || p === sentProfile) return;
  // the room server takes one change per 2 s
  profileTimer = setTimeout(() => { sentProfile = p; profileAt = Date.now(); send({ t: 'profile', profile: JSON.parse(p) }); },
    Math.max(0, profileAt + 2100 - Date.now()));
}
function applyChatFont() {
  const f = CHAT_FONTS[localStorage.chatFont];
  if (f) document.documentElement.style.setProperty('--chat-font', f); else document.documentElement.style.removeProperty('--chat-font');
}
applyChatFont();
const capital = (s) => s[0].toUpperCase() + s.slice(1);
$('profile-colors').append(...['', ...Object.keys(NAME_COLORS)].map((key) => {
  const radio = el('input', { type: 'radio', name: 'name-color', value: key });
  radio.setAttribute('aria-label', key ? capital(key) : 'Default');
  const swatch = el('label', { className: 'swatch', title: key ? capital(key) : 'Default' }, radio);
  swatch.style.setProperty('--swatch', NAME_COLORS[key] ?? 'var(--text)');
  return swatch;
}));
function previewProfile() {
  $('profile-preview').textContent = $('me-name').textContent || $('name').value.trim() || 'You';
  paintName($('profile-preview'), myProfile());
}
function openProfile() {
  const p = myProfile();
  for (const r of document.getElementsByName('name-color')) r.checked = r.value === (p.color ?? '');
  $('profile-font').value = p.font ?? '';
  $('profile-about').value = p.about ?? '';
  $('chat-font').value = localStorage.chatFont ?? '';
  previewProfile();
  $('profile-dialog').showModal();
}
$('me-pic').onclick = openProfile;
$('profile-dialog').oninput = () => { // kept as you go; sent when the dialog closes
  const color = document.querySelector('input[name="name-color"]:checked')?.value;
  const p = Object.fromEntries(Object.entries({ color, font: $('profile-font').value, about: $('profile-about').value.trim() }).filter(([, v]) => v));
  localStorage.profile = JSON.stringify(p);
  if ($('chat-font').value) localStorage.chatFont = $('chat-font').value; else delete localStorage.chatFont;
  applyChatFont();
  previewProfile();
  if (state.joined) { profiles.set(state.me, p); restyleNames(); }
};
$('profile-dialog').addEventListener('close', sendProfile);

function voiceRow(m) {
  const latency = el('span', { className: 'latency', title: 'Estimated one-way delay from them to you (network + buffer)' });
  const muted = mutedBadge();
  const av = el('span', { className: 'avatar mini' }); // painted by renderVoice; a green ring while they talk
  const li = el('li', {}, av, styleName(el('span', { textContent: m.name }), m.id, m.name), muted, latency);
  if (m.id !== state.me) { li.classList.add('tappable'); li.title = `${m.name}: volume, mute`; li.onclick = () => openPerson(m.id); }
  return { li, av, latency, muted };
}
function voiceTile(m) {
  const me = m.id === state.me;
  const av = paintAvatar(el('div', { className: 'avatar' }), m.name, state.pics.get(m.id));
  const video = el('video', { autoplay: true, playsInline: true, muted: true }); // cameras have no sound
  const latency = el('span', { className: 'latency' });
  const muted = mutedBadge();
  const tile = el('figure', { className: 'ptile' }, av, video,
    el('figcaption', {}, styleName(el('span', { textContent: me ? `${m.name} (you)` : m.name }), m.id, m.name), muted, latency));
  let flip = null;
  if (me) {
    flip = setIcon(el('button', { type: 'button', className: 'flip' }), 'switch-camera', phoneCameras ? 'Flip camera' : 'Next camera');
    flip.onclick = () => flipCamera(flip);
    tile.append(flip);
  } else {
    tile.classList.add('tappable');
    tile.tabIndex = 0;
    tile.setAttribute('role', 'button');
    tile.setAttribute('aria-label', `${m.name}: volume, mute`);
    tile.onclick = () => openPerson(m.id);
    tile.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPerson(m.id); } };
  }
  return { tile, av, video, latency, muted, flip };
}
// peerId -> camera stream (ours too)
function cameraStreams() {
  const cams = new Map();
  state.media.forEach((m) => { if (m.camera) cams.set(m.peerId, m.stream); });
  return cams;
}
const sameChildren = (box, kids) => kids.length === box.children.length && kids.every((k, i) => box.children[i] === k);

function renderVoice() {
  const inVoice = state.members.filter(sameVoice); // our channel only; renderVoiceChannels lists the others
  const here = new Set(inVoice.map((m) => m.id));
  for (const map of [voiceRows, voiceTiles]) for (const id of map.keys()) if (!here.has(id)) map.delete(id);
  const cams = cameraStreams();
  const rows = [], tiles = [];
  for (const m of inVoice) {
    if (!voiceRows.has(m.id)) voiceRows.set(m.id, voiceRow(m));
    if (!voiceTiles.has(m.id)) voiceTiles.set(m.id, voiceTile(m));
    const row = voiceRows.get(m.id), t = voiceTiles.get(m.id);
    const ms = state.latency.get(m.id);
    const speaking = state.speaking.has(m.id);
    const mutedForMe = m.id !== state.me && person(m.name).muted;
    row.latency.textContent = t.latency.textContent = ms == null ? '' : `${ms} ms`;
    paintAvatar(t.av, m.name, state.pics.get(m.id));
    paintAvatar(row.av, m.name, state.pics.get(m.id));
    row.li.classList.toggle('speaking', speaking);
    t.tile.classList.toggle('speaking', speaking);
    row.muted.hidden = t.muted.hidden = !mutedForMe;
    const cam = cams.get(m.id) ?? null;
    if (t.video.srcObject !== cam) t.video.srcObject = cam;
    t.tile.classList.toggle('has-video', !!cam);
    t.tile.classList.toggle('mirror', !!cam && m.id === state.me && !isBack(cam.getVideoTracks()[0]));
    if (t.flip) t.flip.hidden = !cam || !state.canFlip;
    rows.push(row.li);
    tiles.push(t.tile);
  }
  if (!sameChildren(voiceMembers, rows)) voiceMembers.replaceChildren(...rows);
  $('call-grid').hidden = !tiles.length || !(phoneLayout.matches || state.inVoice);
  if (!sameChildren($('call-grid'), tiles)) { $('call-grid').replaceChildren(...tiles); fitGrid(); }
  showCall();
  if ($('person-dialog').open) showPerson();
}

// The call area holds the screen shares and the grid; with a share up, the grid is a strip under it (style.css).
function showCall() {
  const sharing = !$('stage').hidden;
  $('call').hidden = !sharing && $('call-grid').hidden;
  $('call').classList.toggle('sharing', sharing);
}
// Like Discord: the column count that gives the biggest tiles with all of them in view (they scroll only past ~120 px).
function fitGrid() {
  const g = $('call-grid'), n = g.children.length, gap = 8;
  const ar = parseFloat(getComputedStyle(g).getPropertyValue('--ar')) || 16 / 9;
  let best = 0, cols = 1;
  for (let c = 1; c <= n; c++) {
    const rows = Math.ceil(n / c);
    const w = Math.min((g.clientWidth - gap * (c - 1)) / c, ((g.clientHeight - gap * (rows - 1)) / rows) * ar);
    if (w > best) { best = w; cols = c; }
  }
  g.style.setProperty('--cols', cols);
  g.style.setProperty('--tile-w', `${Math.floor(Math.max(best, 120))}px`);
}
new ResizeObserver(fitGrid).observe($('call-grid'));
// Computers, like Discord: in voice, the main column shows the call (your voice channel) or a text channel's chat, not both stacked
// (style.css). Joining voice shows the call; a text channel shows its chat. Phones switch with their tabs instead.
function setView(view) {
  document.body.dataset.view = view;
  renderVoiceChannels();
  renderChannels();
}
// iPhone Safari can put only a video itself in full screen (webkitEnterFullscreen), not an element
const fullScreen = (v) => (v.requestFullscreen ? v.requestFullscreen().catch(() => {}) : v.webkitEnterFullscreen?.());

// One person's volume and mute, only for you (tap their tile or name); for an admin, also kick, ban and admin.
let personId = null;
function openPerson(id) {
  if (id === state.me || !state.members.some((m) => m.id === id)) return;
  personId = id;
  graphX = null;
  showPerson();
  $('person-dialog').showModal();
}
function showPerson() {
  const m = state.members.find((x) => x.id === personId);
  if (!m) return $('person-dialog').close();
  $('person-voice').hidden = $('person-mute').hidden = !m.voice;
  $('person-admin').hidden = !amAdmin();
  $('person-kick').hidden = $('person-ban').hidden = !!m.admin;
  $('person-op').textContent = m.admin ? 'Remove admin' : 'Make admin';
  const p = person(m.name);
  $('person-name').textContent = m.name;
  showProfileOf(m);
  paintAvatar($('person-avatar'), m.name, state.pics.get(m.id));
  const ms = state.latency.get(m.id);
  $('person-latency').textContent = ms == null ? '' : `${ms} ms away`;
  // ~40 ms is the floor between two copies on one computer (npm run latency): past 50 the network adds enough to matter.
  // The graph's 2-min average, not the last sample: a LAN reads ~40-55, and a tip blinking every 2 s moved the buttons under it.
  const log = state.latencyLog.get(m.id) ?? [];
  $('person-tip').hidden = !(log.reduce((a, s) => a + s.ms, 0) / log.length > 50);
  drawGraph();
  if (document.activeElement !== $('person-volume')) $('person-volume').value = Math.round(p.volume * 100);
  $('person-volume-out').textContent = `${Math.round(p.volume * 100)}%`;
  setPressed($('person-mute'), p.muted);
  $('person-mute').textContent = p.muted ? 'Unmute' : 'Mute for me';
  $('person-full').hidden = !m.voice || !voiceTiles.get(m.id)?.video.srcObject;
  $('person-guitar').hidden = ![...state.media.values()].some((x) => x.guitar && x.peerId === m.id);
  if (document.activeElement !== $('person-guitar-volume')) $('person-guitar-volume').value = Math.round(p.guitarVolume * 100);
  $('person-guitar-out').textContent = `${Math.round(p.guitarVolume * 100)}%`;
  setToggle($('person-guitar-mute'), p.guitarMuted, ['volume-x', 'Unmute guitar'], ['volume-2', 'Mute guitar']);
}
// Their delay over the last 2 minutes: a line, and the value under the pointer (or finger) while it's on the graph.
const LOG_MS = 120000, GW = 296, GH = 72;
let graphX = null; // pointer position in graph units, null when off the graph
function drawGraph() {
  const log = state.latencyLog.get(personId) ?? [];
  $('person-graph').hidden = log.length < 2;
  if (log.length < 2) return;
  const now = Date.now(), all = log.map((s) => s.ms);
  const top = Math.max(50, ...all) * 1.2; // room above the highest point; a 50 ms floor keeps small wobbles small
  const x = (t) => GW - ((now - t) / LOG_MS) * GW, y = (ms) => GH - 2 - (ms / top) * (GH - 4);
  $('person-line').setAttribute('points', log.map((s) => `${x(s.t).toFixed(1)},${y(s.ms).toFixed(1)}`).join(' '));
  const summary = `Last 2 min: low ${Math.min(...all)}, avg ${Math.round(all.reduce((a, b) => a + b) / all.length)}, high ${Math.max(...all)} ms`;
  $('person-graph').querySelector('svg').setAttribute('aria-label', summary);
  const pick = graphX == null ? null : log.reduce((a, b) => (Math.abs(x(b.t) - graphX) < Math.abs(x(a.t) - graphX) ? b : a));
  $('person-dot').style.display = $('person-cursor').style.display = pick ? '' : 'none';
  if (pick) {
    $('person-dot').setAttribute('cx', x(pick.t)); $('person-dot').setAttribute('cy', y(pick.ms));
    $('person-cursor').setAttribute('x1', x(pick.t)); $('person-cursor').setAttribute('x2', x(pick.t));
  }
  $('person-graph-text').textContent = pick ? `${pick.ms} ms, ${Math.round((now - pick.t) / 1000)} s ago` : summary;
}
{
  const svg = $('person-graph').querySelector('svg');
  const at = (e) => { const r = svg.getBoundingClientRect(); graphX = ((e.clientX - r.left) / r.width) * GW; drawGraph(); };
  svg.onpointermove = svg.onpointerdown = at;
  svg.onpointerleave = () => { graphX = null; drawGraph(); };
}
const personName = () => state.members.find((x) => x.id === personId)?.name;
$('person-volume').oninput = () => { if (personName()) setPerson(personName(), { volume: $('person-volume').value / 100 }); renderVoice(); };
$('person-mute').onclick = () => { if (personName()) setPerson(personName(), { muted: !person(personName()).muted }); renderVoice(); };
$('person-guitar-volume').oninput = () => { if (personName()) setPerson(personName(), { guitarVolume: $('person-guitar-volume').value / 100, guitarMuted: false }); showPerson(); };
$('person-guitar-mute').onclick = () => { if (personName()) setPerson(personName(), { guitarMuted: !person(personName()).guitarMuted }); showPerson(); };
$('person-full').onclick = () => {
  const v = voiceTiles.get(personId)?.video;
  $('person-dialog').close();
  if (v) fullScreen(v);
};

// ---------- direct messages: live only (the owner's choice). The room passes them on and stores nothing; each app keeps
// them in memory per friend's member id, so they're gone when either side leaves or reloads (ids change every join).
// Shown in the main column like a channel (state.dm = their id; null for channels), as plain text.
const dms = new Map(); // member id -> { name, msgs, unread, left }
state.dm = null;
const chatTab = document.querySelector('.tabs [data-tab="chat"]');
const dmOf = (id) => {
  if (!dms.has(id)) dms.set(id, { name: nameOf(id), msgs: [], unread: false, left: false });
  return dms.get(id);
};
// on screen now: the open conversation, in the chat view (computers) or on the Chat tab (phones)
const dmVisible = (id) => state.dm === id && (phoneLayout.matches ? document.body.dataset.tab === 'chat' : document.body.dataset.view !== 'call');
function openDm(id) {
  dmOf(id);
  state.dm = id;
  cancelReply(); // a reply is to a channel message
  if (phoneLayout.matches) chatTab.click();
  setView('chat'); // also draws the list (renderChannels)
  renderMessages();
  $('chat-input').focus();
}
function closeDm(id) {
  dms.delete(id);
  if (state.dm !== id) return renderDms();
  state.dm = null;
  renderChannels();
  renderMessages();
}
function gotDm(m) {
  const peer = m.from === state.me ? m.to : m.from;
  const c = dmOf(peer);
  if (m.from === peer) c.name = m.name;
  c.msgs.push(m);
  if (state.dm === peer) appendDm(m);
  if (!dmVisible(peer) && m.from === peer) c.unread = true;
  renderDms();
}
// The list (sidebar; the drawer on phones), and the title and message box while one is open.
let shownDm = null;
function renderDms() {
  if (shownDm !== state.dm && shownDm !== null) $('chat-input').value = ''; // a half-typed DM must not go to a channel or someone else
  shownDm = state.dm;
  const open = dms.get(state.dm);
  if (open && dmVisible(state.dm)) open.unread = false;
  $('dm-head').hidden = $('dms').hidden = !dms.size;
  $('dms').replaceChildren(...[...dms].map(([id, c]) => {
    const b = el('button', { type: 'button', className: c.unread ? 'channel dm unread' : 'channel dm', textContent: `@${c.name}` });
    b.setAttribute('aria-label', `Direct messages with ${c.name}${c.unread ? ', new message' : ''}`);
    b.setAttribute('aria-current', id === state.dm && (phoneLayout.matches || document.body.dataset.view !== 'call'));
    b.onclick = () => openDm(id);
    const x = el('button', { type: 'button', className: 'link', textContent: '×' });
    x.setAttribute('aria-label', `Close the conversation with ${c.name}`);
    x.onclick = () => closeDm(id);
    return el('li', { className: 'dm-row' }, b, x);
  }));
  paintUnread(); // the Chat tab's dot: channels and DMs in one place (each used to clear the other's)
  $('chat-input').disabled = !!open?.left;
  $('gif-btn').hidden = $('file-btn').hidden = !!open; // text only
  if (!open) return;
  $('channel-title').textContent = `@${open.name}`;
  $('chat-input').placeholder = open.left ? `${open.name} left` : `Message @${open.name}`;
  $('channels').querySelectorAll('.channel').forEach((b) => b.setAttribute('aria-current', false));
}
function renderDm() {
  const c = dms.get(state.dm);
  $('messages').replaceChildren(el('li', { className: 'notice', textContent: "Direct messages aren't saved: they're gone when either of you leaves or reloads." }));
  c.msgs.forEach(appendDm);
  if (c.left) notice(`${c.name} left.`);
}
function appendDm(m) {
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const li = el('li'), who = el('strong', { textContent: m.name });
  byline(li, who, m, box.lastElementChild); // their picture; their name in their color and font
  li.append(who, el('time', { textContent: new Date(m.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) }),
    el('p', {}, formatText(m.text))); // like a channel message: links, formatting; DOM nodes, never innerHTML
  box.append(li);
  if (nearBottom || m.from === state.me) box.scrollTop = box.scrollHeight;
}
// A text channel closes the conversation: capture runs before the channel button's own click
$('channels').addEventListener('click', (e) => { if (e.target.closest('button')) state.dm = null; }, true);
chatTab.addEventListener('click', () => renderDms()); // phones: the Chat tab shows the open one, so it's read
$('person-dm').onclick = () => { const id = personId; $('person-dialog').close(); openDm(id); };

// The roster changed: follow renames (your own name; the volume you saved for them by name; open conversations)
// and mark conversations with people who left.
function rosterChanged(members) {
  const now = new Map(members.map((m) => [m.id, m]));
  for (const old of state.members) {
    const m = now.get(old.id);
    if (!m || m.name === old.name) continue;
    voiceRows.delete(m.id); // their name is drawn once per row and tile
    voiceTiles.delete(m.id);
    queueMicrotask(() => state.media.forEach(applyVolume)); // once state.members has the new name (handle stores it next)
    if (m.id === state.me) { localStorage.name = $('name').value = $('me-name').textContent = m.name; paintOwnAvatar(); }
    else if (people[old.name] && !people[m.name]) {
      people[m.name] = people[old.name];
      delete people[old.name];
      localStorage.people = JSON.stringify(people);
    }
  }
  let redraw = false;
  for (const [id, c] of dms) {
    const name = now.get(id)?.name ?? c.name;
    if (name === c.name && (c.left || now.has(id))) continue;
    Object.assign(c, { name, left: c.left || !now.has(id) });
    redraw ||= id === state.dm;
  }
  renderDms();
  if (redraw) renderMessages();
}

// ---------- rename: click your own name (sidebar; the People tab on phones) to change it in the room
$('me-name').onclick = () => {
  $('rename-input').value = $('me-name').textContent;
  $('me-name').hidden = true;
  $('rename-input').hidden = false;
  $('rename-input').focus();
  $('rename-input').select();
};
function endRename(save) {
  if ($('rename-input').hidden) return;
  const name = $('rename-input').value.trim();
  $('rename-input').hidden = true;
  $('me-name').hidden = false;
  // the room answers with the roster (rosterChanged saves it for reconnects) or a notice why not
  if (save && name && name !== $('me-name').textContent) send({ t: 'rename', name });
}
$('rename-input').onkeydown = (e) => {
  if (e.key === 'Enter') { e.preventDefault(); endRename(true); } else if (e.key === 'Escape') endRename(false);
};
$('rename-input').onblur = () => endRename(true);

// ---------- voice ----------
function watchLevel(stream, id) {
  const actx = rtc.audio();
  const analyser = actx.createAnalyser();
  analyser.fftSize = 512;
  const src = actx.createMediaStreamSource(stream);
  src.connect(analyser);
  const buf = new Uint8Array(analyser.fftSize);
  const timer = setInterval(() => {
    analyser.getByteTimeDomainData(buf);
    let peak = 0;
    for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
    const on = peak > 8; // about -24 dBFS
    if (on !== state.speaking.has(id)) { on ? state.speaking.add(id) : state.speaking.delete(id); renderVoice(); }
  }, 100);
  return () => { clearInterval(timer); src.disconnect(); state.speaking.delete(id); renderVoice(); };
}

async function joinVoice(channel) {
  if (state.voice === channel) return setView('call');
  if (state.inVoice) return switchVoice(channel);
  if (state.joiningVoice) return; // a double tap would open a second mic that is never stopped
  rtc.audio().resume(); // inside the tap, before the mic prompt: a browser keeps an engine started later silent
  state.joiningVoice = true;
  try {
    // macOS: with the app's mic access off (or stale after an update: it's ad-hoc signed), Electron records silence
    // ask(), not alert(): alert() stops the page (the room socket, a reconnect's rejoin, a test driving it) until clicked
    if (await window.pingFloyd?.micAccess() === false) ask('Ping Floyd may not use your microphone, so friends will hear silence. Allow it in System Settings › Privacy & Security › Microphone, then join again.', 'OK');
    const mic = await rtc.hold('voice'); // the mixer's running mix if it's open: no rebuild, the interface stays open
    state.stopMicLevel = watchLevel(mic, state.me);
  } catch (e) {
    rtc.release('voice');
    return alert(`Could not use your microphone: ${e.message}`);
  } finally {
    state.joiningVoice = false;
  }
  if (!state.voiceChannels.includes(channel)) { // deleted while the mic was opening: the room ignores a join to it
    $('leave-btn').click();
    return notice('That voice channel was deleted.');
  }
  state.inVoice = true;
  state.voice = channel;
  document.body.classList.add('in-voice');
  $('voice-bar').hidden = false;
  send({ t: 'voice', joined: true, channel });
  setView('call');
  keepAwake();
}

// Web app on a phone: keep the screen on during a call, since a phone browser may cut the mic when it sleeps.
// The lock ends when the page is hidden, so take it again when it comes back.
let wakeLock = null;
async function keepAwake() {
  if (desktop || !state.inVoice || document.visibilityState !== 'visible') return;
  wakeLock = await navigator.wakeLock?.request('screen').catch(() => null);
}
document.addEventListener('visibilitychange', keepAwake);

$('leave-btn').onclick = () => {
  rtc.leave();
  state.stopMicLevel?.();
  state.inVoice = false;
  state.voice = false;
  document.body.classList.remove('in-voice');
  wakeLock?.release();
  wakeLock = null;
  $('voice-bar').hidden = true;
  send({ t: 'voice', joined: false });
  setView('chat');
};

// ---------- voice channels: a room has several (state.voiceChannels, default ['lounge']); calls only within one
const voiceTitle = (c) => c[0].toUpperCase() + c.slice(1).replace(/[-_]/g, ' '); // "movie-night" -> "Movie night"
const sameVoice = (m) => !!m && !!state.voice && m.voice === state.voice; // in our voice channel (us too)
const voiceMembers = $('voice-members'); // our channel's rows (renderVoice); moved under our channel's button
const voiceLis = new Map(); // channel -> { li, btn, names }, kept so a roster change doesn't steal focus
// The sidebar list (the Voice tab on phones): each channel, and who's in it. Ours shows the rich rows (delay, muted).
function renderVoiceChannels() {
  for (const c of voiceLis.keys()) if (!state.voiceChannels.includes(c)) voiceLis.delete(c);
  const lis = state.voiceChannels.map((c, i) => {
    if (!voiceLis.has(c)) {
      const btn = el('button', { type: 'button', className: 'channel voice-channel', textContent: `🔊 ${voiceTitle(c)}` });
      btn.onclick = () => { showTab('voice'); joinVoice(c); };
      voiceLis.set(c, { li: el('li', {}, btn), btn, names: el('ul', { className: 'voice-members' }) });
    }
    const { li, btn, names } = voiceLis.get(c);
    if (i === 0) btn.id = 'voice-channel'; else btn.removeAttribute('id'); // tests know the first one by this id
    btn.classList.toggle('mine', c === state.voice);
    btn.setAttribute('aria-current', c === state.voice && document.body.dataset.view === 'call');
    if (c !== state.voice) names.replaceChildren(...state.members.filter((m) => m.voice === c)
      .map((m) => el('li', {}, paintAvatar(el('span', { className: 'avatar mini' }), m.name, state.pics.get(m.id)), m.name)));
    const list = c === state.voice ? voiceMembers : names;
    if (li.lastChild !== list) li.replaceChildren(btn, list);
    return li;
  });
  if (!sameChildren($('voice-channels'), lis)) $('voice-channels').replaceChildren(...lis);
  $('call-title').textContent = state.voice ? `🔊 ${voiceTitle(state.voice)}` : '';
}
// Another channel while in one: hang up these calls; the roster that has us in the new one starts its calls.
function switchVoice(channel) {
  rtc.syncPeers([]);
  state.voice = channel;
  send({ t: 'voice', joined: true, channel });
  renderVoice();
  setView('call');
}
$('add-voice').onclick = () => {
  showTab('chat');
  setView('chat');
  $('chat-input').value = '/newvoice ';
  $('chat-input').focus();
  showSuggest();
};

function setPressed(btn, on) { btn.setAttribute('aria-pressed', on); }
// An icon button (sprite in index.html): the label is its tooltip and what screen readers say.
function iconOf(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}
function setIcon(btn, name, label) {
  btn.replaceChildren(iconOf(name));
  btn.title = label;
  btn.setAttribute('aria-label', label);
  return btn;
}
// For call controls: the icon and label show what the button does now; aria-pressed shows the state.
function setToggle(btn, on, [onIcon, onLabel], [offIcon, offLabel]) {
  setPressed(btn, on);
  setIcon(btn, on ? onIcon : offIcon, on ? onLabel : offLabel);
}
function applyMicState() {
  rtc.setMicOn(!state.muted && !state.deafened);
  rtc.deaf = state.deafened; // Deafen silences Listen and Solo too
  if (rtc.monitor) rtc.applyMonitor();
  setToggle($('mute-btn'), state.muted || state.deafened, ['mic-off', 'Unmute'], ['mic', 'Mute']);
  setToggle($('deafen-btn'), state.deafened, ['headphone-off', 'Undeafen'], ['headphones', 'Deafen']);
  setPressed($('master-mute'), state.muted || state.deafened);
  state.media.forEach(applyVolume);
}

// Your own mix: a volume (0–100%) and mute per person, only on your side. Saved by name (ids change every join).
// Their screen share's sound has its own (shareVolume, shareMuted), like Discord's stream volume; their guitar track
// too (guitarVolume, guitarMuted), under their volume.
let people = {};
try {
  const saved = JSON.parse(localStorage.people ?? '{}');
  for (const [name, p] of Object.entries(saved ?? {})) {
    const level = (v) => Math.min(1, Math.max(0, Number.isFinite(+v) ? +v : 1));
    people[name] = { volume: level(p?.volume), muted: !!p?.muted, shareVolume: level(p?.shareVolume), shareMuted: !!p?.shareMuted,
      guitarVolume: level(p?.guitarVolume), guitarMuted: !!p?.guitarMuted };
  }
} catch { people = {}; } // bad saved value: everyone at 100%
const person = (name) => ({ volume: 1, muted: false, shareVolume: 1, shareMuted: false, guitarVolume: 1, guitarMuted: false, ...people[name] });
function setPerson(name, change) {
  people[name] = { ...person(name), ...change };
  localStorage.people = JSON.stringify(people);
  state.media.forEach(applyVolume);
}
// What you hear of one stream: Deafen wins, then that person's mute and volume (for a screen share: the share's own;
// for their guitar track: also its own mute, its volume times theirs, and Mute friends' guitars).
function applyVolume(m) {
  if (m.camera || m.el?.dataset.local) return; // cameras have no sound; never play our own shared audio back to us
  const p = person(nameOf(m.peerId));
  const [muted, volume] = m.tile ? [p.shareMuted, p.shareVolume]
    : m.guitar ? [p.muted || p.guitarMuted || state.guitarsOff, p.volume * p.guitarVolume] : [p.muted, p.volume];
  const v = state.deafened || muted ? 0 : volume;
  if (m.gain) m.gain.gain.value = v;
  else { m.el.volume = v; m.el.muted = v === 0; }
}
$('mute-btn').onclick = () => { state.muted = !state.muted; applyMicState(); };

// Mute friends' guitars: every friend's guitar track (guitar, backing track, jam playback) off for you; voices stay.
// In the jam room's transport and the mixer's footer.
state.guitarsOff = localStorage.guitarsOff === 'on';
const showGuitarsOff = () => ['jam-guitars-off', 'mixer-guitars-off'].forEach((id) => setPressed($(id), state.guitarsOff));
showGuitarsOff();
$('jam-guitars-off').onclick = $('mixer-guitars-off').onclick = () => {
  state.guitarsOff = !state.guitarsOff;
  localStorage.guitarsOff = state.guitarsOff ? 'on' : 'off';
  showGuitarsOff();
  state.media.forEach(applyVolume);
};

// iPhone: loudspeaker (on, the default) or earpiece. Replays friends' voices through the other path (see onRemoteStream).
state.speaker = localStorage.speaker !== 'off';
$('speaker-btn').hidden = !iphone;
const showSpeaker = () => setToggle($('speaker-btn'), state.speaker,
  ['volume-2', 'Loudspeaker (tap for the earpiece)'], ['ear', 'Earpiece (tap for the loudspeaker)']);
showSpeaker();
$('speaker-btn').onclick = () => {
  state.speaker = !state.speaker;
  localStorage.speaker = state.speaker ? 'on' : 'off';
  showSpeaker();
  [...state.media].forEach(([id, m]) => { if (!m.tile && !m.camera) { removeMedia(id); rtc.onRemoteStream(m.peerId, m.stream); } });
};
$('deafen-btn').onclick = () => { state.deafened = !state.deafened; applyMicState(); };

async function swapMic(change) {
  try {
    const mic = await change();
    if (mic && state.inVoice) { state.stopMicLevel?.(); state.stopMicLevel = watchLevel(mic, state.me); } // your speaking light
  } catch (err) {
    alert(`Could not update your inputs: ${err.message}`);
  }
}
$('stereo').onchange = (e) => swapMic(() => rtc.setStereo(e.target.checked)).then(renderMixer);

// ---------- mixer ----------
// Inputs (one or more, mixed) and output. A virtual cable (VB-Cable, BlackHole) as an input
// sends a DAW mix; as the output it lets a DAW record friends.
try {
  const saved = JSON.parse(localStorage.inputs ?? 'null');
  if (Array.isArray(saved) && saved.length) {
    rtc.inputs = saved.map((i) => ({ id: String(i?.id ?? ''), label: typeof i?.label === 'string' ? i.label : undefined, app: i?.app ? String(i.app) : undefined, gain: Number.isFinite(+i?.gain) ? +i.gain : 1, muted: !!i?.muted, send: i?.send !== false, channel: [0, 1].includes(i?.channel) ? i.channel : null, ...noiseSaved(i), ...guitarSaved(i) })); // Listen/Solo aren't restored: Listen on speakers would feed back at launch
    // 0.2.32 allowed several In-app guitars; one native one now (one interface): the others would get the same feed twice
    for (const t of NATIVE) rtc.inputs.filter((x) => x.type === t).slice(1).forEach((x) => { delete x.type; x.channel = null; });
  }
} catch {} // bad saved value: keep the default input
const saveInputs = () => { localStorage.inputs = JSON.stringify(rtc.inputs); };
state.outputId = localStorage.outputId ?? '';
rtc.setOutput(state.outputId);
state.devices = [];
state.apps = []; // [{ name, label }] open apps whose sound can be mixed (Windows)

async function fillDevices() {
  window.pingFloyd?.listApps().then((apps) => { state.apps = apps; renderMixer(); }).catch(() => {}); // Windows only; slow-ish, so not awaited
  state.devices = await navigator.mediaDevices.enumerateDevices();
  await listNative();
  $('output-device').replaceChildren(...state.devices.filter((d) => d.kind === 'audiooutput')
    .map((d) => new Option(d.label || 'Unnamed device', d.deviceId, false, d.deviceId === state.outputId)));
  renderMixer();
}
// An unplugged device's track ends; a saved device plugged back in isn't in the mix yet (a guitar sat silent, a voice on
// the default): either way, rebuild the mix. Also run when the mixer opens. On Linux the event can come before
// PulseAudio/PipeWire has made the source, and no second one follows: so look once more 2 s later.
navigator.mediaDevices.ondevicechange = async (e) => {
  if (e) setTimeout(() => navigator.mediaDevices.ondevicechange(), 2000);
  await fillDevices();
  const stale = rtc.inputs.some((x) => {
    const track = rtc.part(x)?.stream?.getAudioTracks()[0];
    return track?.readyState === 'ended' || (x.id && state.devices.some((d) => d.deviceId === x.id) && track?.getSettings().deviceId !== x.id);
  });
  if (rtc.mic && stale) swapMic(() => rtc.restartMic()).then(renderMixer);
};
const routeOutput = (el) => state.outputId && el.setSinkId(state.outputId).catch((e) => console.warn('setSinkId', e));

// ---------- join / leave sounds ----------
// While you're in voice: a knock on a wooden door when someone joins, a door shutting when someone leaves. Made here
// with Web Audio (no sound files), in their own AudioContext so they go to your chosen output like friends' voices.
let cueCtx = null;
function playCue(kind, ctx) {
  if (!ctx) {
    ctx = cueCtx ??= new AudioContext();
    if (state.outputId && ctx.sinkId !== state.outputId) ctx.setSinkId?.(state.outputId).catch(() => {});
    ctx.resume();
  }
  const t = ctx.currentTime + 0.03;
  if (kind === 'join') [0, 0.16, 0.31].forEach((at, i) => thump(ctx, t + at, { freq: 170, decay: 0.09, band: 900, gain: [0.5, 0.42, 0.47][i] }));
  else {
    thump(ctx, t, { freq: 75, drop: 0.6, decay: 0.32, band: 260, gain: 0.7 }); // the door hits the frame
    thump(ctx, t + 0.075, { freq: 420, decay: 0.035, band: 3200, q: 6, gain: 0.18 }); // the latch
  }
}
// One hit: a low sine that dies away (the wood's body) plus a band of noise (the contact)
function thump(ctx, t, { freq, drop = 0.8, decay, band, q = 2, gain }) {
  const out = new GainNode(ctx, { gain });
  out.connect(ctx.destination);
  const fade = (peak, len) => {
    const g = new GainNode(ctx, { gain: 0 });
    g.gain.setValueAtTime(peak, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    g.connect(out);
    return g;
  };
  const body = new OscillatorNode(ctx, { frequency: freq });
  body.frequency.exponentialRampToValueAtTime(freq * drop, t + decay);
  body.connect(fade(0.9, decay));
  body.start(t);
  body.stop(t + decay + 0.05);
  const noise = new AudioBufferSourceNode(ctx, { buffer: noiseOf(ctx) });
  noise.connect(new BiquadFilterNode(ctx, { type: 'bandpass', frequency: band, Q: q })).connect(fade(1.2, decay * 0.4));
  noise.start(t);
  noise.stop(t + decay);
}
const noises = new WeakMap();
function noiseOf(ctx) {
  if (!noises.has(ctx)) {
    const buf = new AudioBuffer({ length: ctx.sampleRate / 2, sampleRate: ctx.sampleRate });
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    noises.set(ctx, buf);
  }
  return noises.get(ctx);
}

// ---------- soundboard: the room's shared board of MyInstants sounds (rules.js) ----------
// A tap sends {t:'sound'}; the room server relays it to everyone in your voice channel (you too), and each app plays
// the MP3 straight from myinstants.com in an <audio> (the site sends no CORS headers, so Web Audio would hear silence),
// routed to your chosen output like friends' voices. Search results can be previewed (only you hear them) and added.
const SOUND_MAX = 3; // playing at once; the oldest stops for a new one
const SOUND_MS = 15000; // longer sounds are cut
const playing = new Set();
let soundVolume = Number.isFinite(+localStorage.soundVolume) ? Math.min(1, Math.max(0, +localStorage.soundVolume)) : 0.5;
function playSound(url, name) {
  if (playing.size >= SOUND_MAX) stopSound(playing.values().next().value);
  const audio = new Audio(url);
  audio.url = url; // .src may be normalized
  audio.volume = soundVolume;
  routeOutput(audio);
  audio.onended = () => stopSound(audio);
  // shown in the soundboard only: nothing about sounds goes to chat
  audio.onerror = () => { if (playing.has(audio) && $('sound-dialog').open) $('sound-error').textContent = `Couldn't play ${name}.`; stopSound(audio); };
  audio.timer = setTimeout(() => stopSound(audio), SOUND_MS);
  playing.add(audio);
  audio.play().catch(() => {}); // a failed load also fires onerror
  paintPlaying();
}
function stopSound(audio) {
  playing.delete(audio);
  clearTimeout(audio.timer);
  audio.pause();
  paintPlaying();
}
const stopSounds = () => playing.forEach(stopSound);
const isPlaying = (url) => [...playing].some((a) => a.url === url);
// Tiles and previews show what's playing; Stop shows only then
function paintPlaying() {
  $('sound-stop').hidden = !playing.size;
  document.querySelectorAll('#sound-dialog [data-url]').forEach((b) => b.classList.toggle('playing', isPlaying(b.dataset.url)));
  document.querySelectorAll('#sound-results .sb-preview').forEach((b) => {
    b.textContent = isPlaying(b.dataset.url) ? '■' : '▶';
  });
}
function gotSound(msg) {
  if (!state.inVoice || state.deafened || person(nameOf(msg.from)).muted) return; // Mute for me covers their sounds too
  playSound(msg.url, msg.name);
}
$('leave-btn').addEventListener('click', stopSounds);
$('deafen-btn').addEventListener('click', () => state.deafened && stopSounds()); // after its own handler flipped it

let soundEditing = false;
function renderBoard() {
  $('sound-board').classList.toggle('editing', soundEditing);
  $('sound-edit').setAttribute('aria-pressed', soundEditing);
  $('sound-edit').textContent = soundEditing ? 'Done' : 'Edit';
  $('sound-edit').hidden = !state.board.length;
  $('sound-board').replaceChildren(...state.board.map((s) => {
    const play = el('button', { type: 'button', className: 'sound-play', textContent: s.name, title: `Play ${s.name} for your voice channel` });
    play.dataset.url = s.url;
    play.style.setProperty('--c', colorOf(s.name));
    play.onclick = () => (soundEditing ? null : send({ t: 'sound', url: s.url, name: s.name }));
    const remove = el('button', { type: 'button', className: 'sound-remove', textContent: '×', title: `Remove ${s.name} from the board` });
    remove.setAttribute('aria-label', remove.title);
    remove.onclick = () => send({ t: 'board', do: 'remove', ...s });
    return el('div', { className: 'sound' }, play, remove);
  }));
  if (!state.board.length) {
    soundEditing = false;
    const find = el('button', { type: 'button', className: 'sb-pill', textContent: 'Find sounds' });
    find.onclick = () => soundTab('add');
    $('sound-board').append(el('div', { className: 'sb-empty' }, el('p', { textContent: 'No sounds yet.' }), find));
  }
  paintPlaying();
  if (shownSounds) showSounds(shownSounds); // Add / Added
}
function soundTab(tab) {
  const add = tab === 'add';
  $('sound-tab-board').setAttribute('aria-selected', !add);
  $('sound-tab-add').setAttribute('aria-selected', add);
  $('sound-board-view').hidden = add;
  $('sound-add-view').hidden = !add;
  $('sound-error').textContent = '';
  if (add) {
    if (soundQuery === null) findSounds(''); // MyInstants' top list
    if (!phoneLayout.matches) $('sound-search').focus(); // a phone keyboard would cover the results
  }
}
$('sound-tab-board').onclick = () => soundTab('board');
$('sound-tab-add').onclick = () => soundTab('add');
$('sound-edit').onclick = () => { soundEditing = !soundEditing; renderBoard(); };

const soundCache = new Map(); // search -> results, for this session
let soundQuery = null;
let soundTimer = 0;
let shownSounds = null; // the results on screen
function findSounds(q) {
  soundQuery = q;
  $('sound-error').textContent = '';
  if (soundCache.has(q)) return showSounds(soundCache.get(q));
  shownSounds = null;
  $('sound-results').replaceChildren(el('li', { className: 'hint', textContent: 'Searching…' }));
  send({ t: 'sounds', q });
}
function gotSounds(msg) {
  if (msg.results) soundCache.set(msg.q, msg.results);
  if (msg.q !== soundQuery || !$('sound-dialog').open) return;
  if (!msg.results) { shownSounds = null; $('sound-results').replaceChildren(); $('sound-error').textContent = msg.error; return; }
  showSounds(msg.results);
}
function showSounds(results) {
  shownSounds = results;
  if (!results.length) return $('sound-results').replaceChildren(el('li', { className: 'hint', textContent: 'No sounds found.' }));
  $('sound-results').replaceChildren(...results.map((s) => {
    const added = state.board.some((b) => b.url === s.url);
    const preview = el('button', { type: 'button', className: 'sb-preview', textContent: '▶', title: `Preview ${s.name} (only you hear it)` });
    preview.dataset.url = s.url;
    preview.setAttribute('aria-label', preview.title);
    preview.onclick = () => (isPlaying(s.url) ? [...playing].filter((a) => a.url === s.url).forEach(stopSound) : playSound(s.url, s.name));
    const add = el('button', { type: 'button', className: added ? 'sb-add added' : 'sb-add', textContent: added ? '✓ Added' : '+ Add', disabled: added, title: `Add ${s.name} to the board` });
    add.setAttribute('aria-label', add.title);
    add.onclick = () => { add.disabled = true; send({ t: 'board', do: 'add', ...s }); };
    return el('li', {}, preview, el('span', { textContent: s.name, title: s.name }), add);
  }));
  paintPlaying();
}
$('sound-btn').onclick = () => {
  $('sound-search').value = '';
  $('sound-volume').value = Math.round(soundVolume * 100);
  soundEditing = false;
  soundQuery = null;
  shownSounds = null;
  renderBoard();
  $('sound-dialog').showModal(); // first: a closed dialog's search box can't take focus
  soundTab(state.board.length ? 'board' : 'add'); // an empty board: straight to finding some
};
$('sound-dialog').addEventListener('close', () => { soundEditing = false; });
$('sound-volume').oninput = () => {
  soundVolume = $('sound-volume').value / 100;
  localStorage.soundVolume = soundVolume;
  playing.forEach((a) => { a.volume = soundVolume; });
};
$('sound-stop').onclick = stopSounds;
// wait for a pause in typing: searches are rationed on the room server
$('sound-search').oninput = () => {
  clearTimeout(soundTimer);
  const q = $('sound-search').value.trim().toLowerCase();
  soundTimer = setTimeout(() => findSounds(q.length >= 2 ? q : ''), 600);
};
$('sound-search').onkeydown = (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault(); // the dialog form would close
  clearTimeout(soundTimer);
  const q = $('sound-search').value.trim().toLowerCase();
  findSounds(q.length >= 2 ? q : '');
};

// Every strip has a fader and its own Mute, except a lone plain input: it is sent as-is
const hasFaders = () => rtc.inputs.length > 1 || rtc.inputs.some((x) => x.app || x.type);
// A strip made Guitar (or Vocal) never starts muted: an old Mute carried through left friends hearing nothing. Its ASIO
// driver is picked now, or by listNative once one is listed. Each type keeps its own rack key (keys), so a guitar made
// Vocal and back finds its tone, and the vocal's rack never overwrites it.
const asNative = (input, type) => {
  input.keys ??= input.key ? { guitar: input.key } : {}; // a key from before vocal strips is the guitar's
  input.keys[type] ??= crypto.randomUUID();
  Object.assign(input, { type, channel: input.channel ?? 0, key: input.keys[type], muted: false, native: input.native ?? {} });
  useNative(input);
  return input;
};
const asGuitar = (input) => asNative(input, 'guitar');
function changeInputs(edit) {
  edit();
  if (!rtc.inputs.length) rtc.inputs.push({ id: '', gain: 1, muted: false }); // a lone app strip removed: the default mic
  if (!hasFaders()) Object.assign(rtc.inputs[0], { gain: 1, muted: false });
  if (!rtc.inputs.some((x) => x.type)) rtc.inputs.forEach((x) => { x.gain = Math.min(x.gain, 2); }); // faders stop at +6 dB without a guitar
  rtc.inputs.forEach((x) => { x.label = state.devices.find((d) => d.kind === 'audioinput' && d.deviceId === x.id)?.label ?? x.label; }); // the device's name finds it on another port
  saveInputs();
  renderMixer();
  return swapMic(() => rtc.restartMic()).then(renderMixer);
}

const toDb = (gain) => (gain <= 0.001 ? -60 : 20 * Math.log10(gain));
const fromDb = (db) => (db <= -60 ? 0 : 10 ** (db / 20));
const dbText = (db) => (db <= -60 ? '−∞' : `${db > 0 ? '+' : db < 0 ? '−' : ''}${Math.abs(db).toFixed(1)} dB`);
const shortLabel = (label) => label.replace(/^(Default|Communications) - /, '').replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)$/i, '').replace(/\s*\((Built-in|Virtual|Bluetooth|Aggregate)\)$/, '').replace(/ Microphone$/, ' Mic').replace(/^MacBook (Pro|Air) /, '');

let meters = []; // [{ el, analyser }] while the mixer is open
let streamTaps = []; // analysers we made on whole streams, disconnected on re-render

function tap(stream) {
  const actx = rtc.audio();
  const analyser = new AnalyserNode(actx, { fftSize: 512 });
  const src = actx.createMediaStreamSource(stream);
  src.connect(analyser);
  streamTaps.push(src);
  return analyser;
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function lamp(kind, label, title, pressed, toggle) {
  const b = el('button', { className: `lamp ${kind}`, textContent: label, title });
  b.setAttribute('aria-pressed', !!pressed);
  b.onclick = () => { toggle(); saveInputs(); renderMixer(); };
  return b;
}

// Listen on a mic in pf-host (rtc.onMic) plays on the default output, usually speakers: ask first, once per mic per session
const heardMics = new Set();
function listenTo(input, i) {
  const rack = rtc.part(input)?.native?.rack;
  if (input.listen || !rtc.onMic(input) || heardMics.has(rack.aux)) return rtc.setListen(i, !input.listen);
  const out = rack.outputs.map((c) => rack.outputNames[c]).join(' + ');
  ask(`Hear ${rack.aux} on ${out}? Use headphones: speakers feed back into the mic.`, 'Listen', () => { heardMics.add(rack.aux); rtc.setListen(i, true); saveInputs(); renderMixer(); });
}
// A mic pf-host resampled, or its open's warning
function micNotes(part) {
  const n = part?.native, rate = n?.rack?.auxRate ?? n?.auxRate;
  return [rate && rate !== 48000 && n.rack?.aux && `${n.rack.aux} runs at ${rate / 1000} kHz: resampled to 48 kHz.`, n?.warning]
    .filter(Boolean).map((t) => el('p', { className: 'hint', textContent: t }));
}

// The devices to pick for a voice input (a guitar's tape lists ASIO drivers: nativeOptions)
function micOptions(input, mics) {
  const id = input.id || 'default';
  return mics.map((d) => new Option(shortLabel(d.label || 'Unnamed device'), d.deviceId, false, d.deviceId === id));
}

// One live region for the mixer (the error lines are re-made on every render, so they can't be their own)
const announce = (text) => { if ($('mixer-status').textContent !== text) $('mixer-status').textContent = text; };

function renderMixer() {
  if (!$('mixer').open) return;
  // the strips and rows are re-made: keep the keyboard on the control it was on (by name, else by place)
  const controls = () => [...$('mixer').querySelectorAll('button, select, input')];
  const focused = document.activeElement, name = focused?.getAttribute('aria-label'), at = controls().indexOf(focused);
  streamTaps.forEach((s) => s.disconnect());
  streamTaps = [];
  meters = [];
  trackLines = [];
  const mics = state.devices.filter((d) => d.kind === 'audioinput');
  const mixing = hasFaders(); // a guitar is always in Web Audio: it gets a fader
  const guitar = rtc.inputs.some((x) => x.type);

  const strips = rtc.inputs.map((input, i) => {
    const n = i + 1;
    const meter = el('div', { className: 'meter', ariaHidden: 'true' }, el('i'));
    const analyser = rtc.direct() ? rtc.mic && tap(rtc.mic) : rtc.part(input)?.meter; // post-fader: Send off still shows
    if (analyser) meters.push({ el: meter, analyser });

    const body = el('div', { className: 'strip-body' }, meter);
    const error = rtc.part(input)?.error;
    if (error && !input.type) body.append(el('p', { className: 'strip-error', textContent: error })); // a guitar's shows in its row below
    let readout = null;
    if (mixing) {
      const db = toDb(input.gain);
      readout = el('output', { className: 'db', value: dbText(db), ariaHidden: 'true' }); // the fader says it (aria-valuetext)
      // +18 dB with a guitar: a quiet capture (no loudness in the file) needs ~+13 to sit with voices; the bus soft-clips.
      // Every strip then, so 0 dB sits at one height across the console.
      const fader = el('input', { type: 'range', className: 'fader', min: -60, max: guitar ? 18 : 6, step: 0.5, value: db, ariaLabel: `Input ${n} level`, ariaValueText: dbText(db) });
      fader.oninput = () => {
        rtc.setGain(i, fromDb(+fader.value));
        readout.value = fader.ariaValueText = dbText(+fader.value);
        saveInputs();
      };
      fader.ondblclick = () => { fader.value = 0; fader.oninput(); }; // console habit: double-click resets to unity
      body.append(el('div', { className: 'fader-slot' }, fader));
    } else {
      body.append(el('p', { className: 'direct', textContent: rtc.direct() ? 'Sent direct, no mixing delay. Add an input to mix.' : input.send === false ? 'Send is off: only you hear it.'
        : `Through Web Audio for ${rtc.processed(input) ? 'noise processing' : 'its channel pick'} (a little delay).` }));
    }

    const strip = el('section', { className: 'strip', ariaLabel: `Input ${n}` }, el('span', { className: 'strip-num', ariaHidden: 'true', textContent: n }));
    const top = input.type && nativeTop(input, n); // a guitar: its inserts, amp and backing track above the fader, like a DAW strip
    if (top) strip.classList.add('native');
    if (rtc.inputs.length > 1 || input.app) {
      const rm = el('button', { className: 'strip-remove', textContent: '×', ariaLabel: `Remove input ${n}`, title: 'Remove input' });
      rm.onclick = () => changeInputs(() => {
        rtc.inputs.splice(i, 1);
        if (rtc.nativeOk) Object.entries(input.keys ?? (input.key ? { guitar: input.key } : {})).forEach(([strip, key]) => window.pingFloyd.native.call('forget', { key, strip }).catch(() => {}));
      });
      strip.append(rm);
    }
    strip.append(...(top ? [top] : []), body);
    if (readout) strip.append(readout);
    // Send: in what friends hear in voice (off: practise privately, still heard with Listen). Listen and Solo change only
    // what you hear yourself; Mute changes what friends hear
    const send = lamp('send', '', 'Send to voice: friends hear this input. Off: only you hear it (Listen), to practise privately.', input.send !== false,
      () => swapMic(() => rtc.setSend(i, input.send === false)).then(renderMixer));
    send.replaceChildren(iconOf('send'));
    send.setAttribute('aria-label', `Input ${n} send to voice`);
    strip.append(
      send,
      lamp('listen', 'Listen', input.type ? 'Hear yourself (and the backing track) on your interface\'s outputs, at the driver\'s latency. Not sent to friends.'
        : 'Hear this input yourself, after its fader. Not sent to friends. Use headphones.', input.listen, () => listenTo(input, i)),
      lamp('solo', 'Solo', 'Hear only soloed inputs yourself, before fader and mute. Friends still hear the normal mix.', input.solo, () => rtc.setSolo(i, !input.solo)),
      mixing
        ? lamp('mute', 'Mute', 'Friends stop hearing this input.', input.muted, () => rtc.setInputMuted(i, !input.muted))
        : lamp('mute', 'Mute', 'Friends stop hearing you (same as the master Mute).', state.muted || state.deafened, () => { state.muted = !state.muted; applyMicState(); }),
    );
    // the console tape doubles as the device picker
    const tape = el('select', { className: 'tape', ariaLabel: `Input ${n} ${input.app ? 'app' : 'device'}`, title: `Choose the ${input.app ? 'app' : 'device'} for this input` });
    if (input.app) {
      const apps = state.apps.some((a) => a.name === input.app) ? state.apps : [{ name: input.app, label: input.app }, ...state.apps];
      tape.append(...apps.map((a) => new Option(`♪ ${a.label}`, a.name, false, a.name === input.app)));
      tape.onchange = () => changeInputs(() => { input.app = tape.value; });
    } else if (input.type) {
      const owner = engineOf(input); // a vocal strip shows the guitar's interface: one interface
      tape.append(...nativeOptions(owner));
      if (owner !== input) Object.assign(tape, { disabled: true, title: 'The guitar\'s interface: change it on the guitar strip' });
      tape.onchange = () => changeInputs(() => pickNative(input, tape.value));
    } else {
      tape.append(...micOptions(input, mics));
      tape.onchange = () => changeInputs(() => { input.id = tape.value; });
    }
    strip.append(tape);
    return strip;
  });

  // Windows lists one mic as "default", "communications" and its own name: skip hardware already in the mix
  const unusedMic = () => {
    const groupOf = (id) => mics.find((d) => d.deviceId === (id || 'default'))?.groupId;
    const used = new Set(rtc.inputs.map((x) => groupOf(x.id)).filter(Boolean));
    return mics.find((d) => !['default', 'communications'].includes(d.deviceId)
      && !rtc.inputs.some((x) => x.id === d.deviceId) && !used.has(d.groupId))?.deviceId ?? '';
  };
  const add = el('button', { className: 'strip add', ariaLabel: 'Add input to the mix' }, el('span', { textContent: '+' }), 'Add input');
  add.onclick = () => changeInputs(() => rtc.inputs.push({ id: unusedMic(), gain: 1, muted: false }));
  // only with the native engine (pf-host: the Windows desktop app for now), one at a time (one interface)
  const addGuitar = el('button', { className: 'strip add', ariaLabel: 'Add guitar to the mix', disabled: guitar, title: guitar ? 'One guitar at a time' : '' }, el('span', {}, iconOf('guitar')), 'Add guitar');
  // its setup is in its row under the console, off screen at 150% zoom: show it
  addGuitar.onclick = () => changeInputs(() => rtc.inputs.push(asGuitar({ id: unusedMic(), gain: 1, muted: false })))
    .then(() => [...$('noise').querySelectorAll('.guitar-row')].at(-1)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  const vocal = rtc.inputs.some((x) => x.type === 'vocal');
  const addVocal = el('button', { className: 'strip add', ariaLabel: 'Add vocal to the mix', disabled: vocal, title: vocal ? 'One vocal at a time' : 'A mic through your interface or your computer\'s own, recorded in the jam room' },
    el('span', {}, iconOf('mic-vocal')), 'Add vocal');
  addVocal.onclick = () => changeInputs(() => rtc.inputs.push(asNative({ id: unusedMic(), gain: 1, muted: false }, 'vocal')))
    .then(() => [...$('noise').querySelectorAll('.guitar-row')].at(-1)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  const addApp = el('button', { className: 'strip add', ariaLabel: 'Add app to the mix' }, el('span', { textContent: '♪' }), 'Add app');
  addApp.onclick = async () => {
    try { state.apps = await window.pingFloyd.listApps(); } catch (e) { return alert(e.message); }
    const unused = state.apps.find((a) => !rtc.inputs.some((x) => x.app === a.name));
    if (!unused) return alert('No other open apps found. Open the app (Apple Music, Chrome…) and try again.');
    changeInputs(() => rtc.inputs.push({ id: '', app: unused.name, gain: 1, muted: false }));
  };
  $('strips').replaceChildren(...strips, add, ...(rtc.nativeOk ? [addGuitar, addVocal] : []), ...(desktop ? [addApp] : []));

  // after the bus soft clip (tops out at 0.89) its LED means squashing: the bus driven ~3 dB over full scale
  if (rtc.mic) meters.push({ el: $('master-meter'), analyser: tap(rtc.mic), clip: rtc.direct() ? 0.99 : 0.88 });
  $('master-mute').setAttribute('aria-pressed', state.muted || state.deafened);
  $('stereo').checked = rtc.stereo;
  const stereoLamp = $('stereo').parentElement;
  stereoLamp.dataset.title ??= stereoLamp.title;
  stereoLamp.title = (rtc.guitarStereo ? 'On because a Guitar input is in the mix. ' : '') + stereoLamp.dataset.title;
  renderNoise();
  announce([...$('mixer').querySelectorAll('.strip-error')].map((p) => p.textContent).join(' '));
  if (at >= 0 && !$('mixer').contains(document.activeElement)) (name && $('mixer').querySelector(`[aria-label="${CSS.escape(name)}"]`) || controls()[at])?.focus();
}

const meterBuf = new Float32Array(512);
let lateAt = 0;
function drawMeters() {
  if (!$('mixer').open) return;
  const now = performance.now();
  for (const m of meters) {
    m.analyser.getFloatTimeDomainData(meterBuf);
    if (m.gate) { // a gate's level bar: RMS, as the gate measures; green while it's open
      let sum = 0;
      for (const v of meterBuf) sum += v * v;
      const db = 10 * Math.log10(sum / meterBuf.length || 1e-12);
      m.el.style.setProperty('--level', Math.min(1, Math.max(0, 1 - db / GATE_MIN)).toFixed(3));
      m.el.classList.toggle('open', db > +m.gate.value);
      continue;
    }
    let peak = 0;
    for (const v of meterBuf) peak = Math.max(peak, Math.abs(v));
    const level = Math.min(1, Math.max(0, (20 * Math.log10(peak || 1e-6) + 60) / 60)); // -60..0 dBFS
    m.shown = Math.max(level, (m.shown ?? 0) - 0.025); // fast attack, slow fall, like a real meter
    if (level >= (m.hold ?? 0) || now - m.holdAt > 1000) Object.assign(m, { hold: level, holdAt: now }); // peak hold, 1 s
    if (peak >= (m.clip ?? 0.99)) {
      if (m.clipped && now - clipSaid > 5000) { announce(m.clipped); clipSaid = now; } // the meters are visual only
      m.clipAt = now; // at full scale: the clip LED holds 1 s
    }
    m.el.style.setProperty('--level', m.shown.toFixed(3));
    m.el.style.setProperty('--peak', m.hold.toFixed(3));
    m.el.classList.toggle('clip', now - (m.clipAt ?? -1e9) < 1000);
  }
  if (now - lateAt > 1000) { lateAt = now; lateLines.forEach((show) => show()); }
  requestAnimationFrame(drawMeters);
}
let clipSaid = 0;

// Opens any time on desktop (the footer's button; the web app's only in voice): the open mixer holds the mix, so inputs,
// meters, Listen and the guitar's interface work without voice (rtc.hold)
$('mixer-btn').onclick = $('mixer-open').onclick = async () => {
  rtc.audio().resume(); // inside the tap: Listen must be heard
  $('mixer').showModal();
  await navigator.mediaDevices.ondevicechange(); // renders the mixer; a re-plugged interface the system was late with comes back
  if ($('mixer').open) await swapMic(() => rtc.hold('mixer')); // after the devices: a guitar picks its interface first
  renderMixer();
  requestAnimationFrame(drawMeters);
};
$('mixer-close').onclick = () => $('mixer').close();
$('mixer').onclose = () => { streamTaps.forEach((s) => s.disconnect()); streamTaps = []; meters = []; rtc.release('mixer'); };
$('master-mute').onclick = () => { state.muted = !state.muted; applyMicState(); };

$('output-device').onchange = (e) => {
  state.outputId = localStorage.outputId = e.target.value;
  state.media.forEach(({ el }) => el && routeOutput(el));
  rtc.setOutput(state.outputId); // Listen and Solo too
};

// ---------- noise suppression
// A row per mic input under the mixer's console: suppression Off / Standard / Strong, and the gate with its threshold
// over a live level, like Discord's input sensitivity. Saved on the input (localStorage.inputs); music mode keeps its
// own suppression choice (rtc.noise). Changes rebuild the mic through the queue; the threshold applies live.
function noiseSaved(i) {
  const ns = (v) => (['off', 'standard', 'strong'].includes(v) ? v : undefined);
  const db = i?.threshold == null ? NaN : Number(i.threshold);
  return { ns: ns(i?.ns), nsMusic: ns(i?.nsMusic), gate: i?.gate === true, threshold: Number.isFinite(db) ? Math.min(0, Math.max(-100, db)) : undefined };
}
const GATE_MIN = -80; // dB at the threshold slider's left end

function renderNoise() {
  lateLines = [];
  const rows = rtc.inputs.map((input, i) => {
    const n = i + 1;
    if (input.app) { // the track you jam to belongs on the guitar strip: friends get it there in sync with you
      return rtc.nativeOk && el('div', { className: 'noise-row' }, el('span', { className: 'noise-name', textContent: `Input ${n}` }),
        el('p', { className: 'hint', textContent: 'Jamming to a track? Load it as a Backing track on your guitar strip; it stays in sync for friends.' }));
    }
    const head = [el('span', { className: 'noise-name', textContent: `Input ${n}` })];
    if (rtc.nativeOk || input.type) { // Guitar needs the native engine (pf-host); a saved guitar elsewhere can go back to Voice
      const type = el('select', { ariaLabel: `Input ${n} type`, title: `Voice, a guitar through your interface (${DRIVER}) and the TONE3000 plug-in, or a vocal mic the jam room records` },
        new Option('Voice', 'voice'), new Option('Guitar', 'guitar'), new Option('Vocal', 'vocal'));
      type.value = input.type ?? 'voice';
      // one of each at a time (one interface)
      NATIVE.forEach((t, k) => { type.options[k + 1].disabled = !rtc.nativeOk || rtc.inputs.some((x) => x !== input && x.type === t); });
      type.onchange = () => changeInputs(() => {
        if (type.value !== 'voice') asNative(input, type.value);
        else { delete input.type; input.channel = null; } // keeps its key: back to Guitar finds its tone; a voice's channel pick is opt-in
      });
      head.push(type);
    }
    if (input.type) return nativeRow(input, i, head);
    const key = rtc.stereo ? 'nsMusic' : 'ns';
    const pick = el('select', { ariaLabel: `Input ${n} noise suppression`, title: 'Noise suppression' },
      new Option('Off', 'off'), new Option('Standard', 'standard'), new Option('Strong (RNNoise)', 'strong'));
    pick.value = input[key] ?? (rtc.stereo ? 'off' : 'standard');
    pick.onchange = () => changeInputs(() => { input[key] = pick.value; });
    // music mode opens 2 channels: a vocal mic on an interface's In 2 would carry the guitar on In 1 too. A mono device
    // (a laptop mic) has no inputs to pick.
    const mono = rtc.part(input)?.stream?.getAudioTracks()[0]?.getSettings().channelCount === 1 && input.channel !== 1;
    if (rtc.stereo && !mono) head.push(channelPick(input, n, 'In 1 + 2 (stereo)'));
    return el('div', { className: 'noise-row' }, ...head, el('label', {}, 'Noise suppression ', pick), ...gateControls(input, i, n));
  }).filter(Boolean);
  const note = rtc.noiseError ? `Strong and the gate couldn't load here (${rtc.noiseError}), so Standard is used.`
    : `Standard is ${desktop ? 'the app\'s' : 'your browser\'s'} own. Strong (RNNoise) removes more, but delays you ~20 ms${rtc.stereo ? ' and can color music' : ''}. Strong and the gate send your mic through Web Audio, a little more delay. The gate sends silence while you're below its line: set it just above your level when quiet.`;
  // a guitar turns music mode on for every input: say what that does to a voice mic (it used to happen silently)
  const voiceToo = rtc.guitarStereo && rtc.inputs.some((x) => !x.type && !x.app)
    && el('p', { className: 'hint', textContent: 'Guitar mode turns off echo cancellation on voice mics: use headphones.',
      title: 'A Guitar input put you in music mode, so voice inputs have no echo cancellation or auto gain, and their noise suppression is music mode\'s (Off unless you pick one).' });
  $('noise').replaceChildren(...rows, ...(voiceToo ? [voiceToo] : []), el('p', { className: 'hint', textContent: note }));
}

// The gate's checkbox, and while on, its threshold slider over the live level (rtc.denoise).
function gateControls(input, i, n) {
  const gate = el('input', { type: 'checkbox', checked: !!input.gate, ariaLabel: `Input ${n} noise gate` });
  gate.onchange = () => changeInputs(() => { input.gate = gate.checked; });
  const parts = [el('label', { className: 'gate-toggle' }, gate, ' Noise gate')];
  if (input.gate) {
    const db = input.threshold ?? -50;
    const out = el('output', { value: `${db} dB`, ariaHidden: 'true' });
    const slider = el('input', { type: 'range', min: GATE_MIN, max: 0, step: 1, value: db, ariaLabel: `Input ${n} gate threshold`, ariaValueText: `${db} dB`, title: 'Below this level friends hear silence' });
    slider.oninput = () => { rtc.setThreshold(i, +slider.value); out.value = slider.ariaValueText = `${slider.value} dB`; saveInputs(); };
    const bar = el('div', { className: 'gate-level' }, el('i'), slider); // the level under the slider; its thumb marks the threshold
    if (rtc.part(input)?.level) meters.push({ el: bar, analyser: rtc.part(input).level, gate: slider }); // drawn by drawMeters
    parts.push(el('div', { className: 'gate' }, bar, out));
  }
  return parts;
}

// Which input of a 2-channel device (rtc.pick): In 1, In 2, or both (stereo)
function channelPick(input, n, both) {
  const channel = el('select', { ariaLabel: `Input ${n} channel`, title: 'The input of your audio interface it is plugged into' },
    new Option('In 1', '0'), new Option('In 2', '1'), new Option(both, 'both'));
  channel.value = input.channel ?? 'both';
  channel.onchange = () => changeInputs(() => { input.channel = channel.value === 'both' ? null : +channel.value; });
  return channel;
}

// ---------- native guitar engine
// A Guitar strip (desktop, only where main.js found pf-host: Windows and macOS) runs in pf-host: the interface (ASIO
// on Windows, CoreAudio on macOS) and the strip's rack (PRE effects, the TONE3000 plug-in or none, POST effects) in the driver's callback, a few
// ms to hear yourself (rtc.openNative). One guitar strip at a time (one interface). main.js saves the rack (channels,
// effects, plug-in states) per strip (input.key) and restores it; the page only draws main's answer (part.native.rack).
const T3K_PLUGIN = 'https://www.tone3000.com/plugin/download';
const DRIVER = /^Mac/.test(navigator.platform) ? 'CoreAudio' : 'ASIO'; // what pf-host opens (main.js)
const nativeState = { devices: null, stats: null, dropAt: -1e9, note: '', track: null }; // devices: [{ type, name }], listed when the mixer opens; track: pf-host's last track event
let lateLines = []; // the guitar row's latency and dropout lines, refreshed each second by drawMeters
window.pingFloyd?.native?.available().then((ok) => {
  rtc.nativeOk = ok;
  if (ok) window.pingFloyd.native.onEvent(nativeEvent);
  renderMixer();
}).catch(() => {});

// A saved guitar strip. Saved In-app ones (engine 'app' or none, no ASIO device) become native: listNative picks their
// driver by the interface they were on.
function guitarSaved(i) {
  const keys = Object.fromEntries(NATIVE.filter((t) => typeof i?.keys?.[t] === 'string').map((t) => [t, i.keys[t]]));
  const kept = { ...(typeof i?.key === 'string' && { key: i.key }), ...(Object.keys(keys).length && { keys }) };
  if (!desktop || !NATIVE.includes(i?.type)) return kept; // a guitar made Voice keeps its keys
  const n = i.native ?? {};
  return { ...kept, type: i.type, key: kept.key ?? crypto.randomUUID(), ...(i.type === 'vocal' && typeof i.aux === 'string' && { aux: i.aux }),
    native: { type: String(n.type ?? 'ASIO'), device: typeof n.device === 'string' ? n.device : '', buffer: [64, 128, 256].includes(n.buffer) ? n.buffer : 64 } };
}

// shortcut: moves a plug-in state saved by 0.2.32 or older (IndexedDB 'tones') to main.js once; drop after a few releases
rtc.legacyState = (input) => new Promise((ok) => {
  const req = indexedDB.open('tones');
  req.onupgradeneeded = () => req.transaction.abort(); // no such database: don't make one
  req.onerror = () => ok(null);
  req.onsuccess = () => {
    const db = req.result;
    try {
      const get = db.transaction('tones').objectStore('tones').get(`native:${input.key}`);
      get.onsuccess = () => { db.close(); if (get.result) indexedDB.deleteDatabase('tones'); ok(typeof get.result === 'string' ? get.result : null); };
      get.onerror = () => { db.close(); ok(null); };
    } catch { db.close(); ok(null); }
  };
});

async function listNative() {
  if (!rtc.nativeOk) return;
  const list = await window.pingFloyd.native.call('list').catch(() => []);
  nativeState.devices = (list.types ?? list).flatMap((t) => t.inputs.map((name) => ({ type: t.type, name })));
  // a guitar with no driver yet (new, or saved In-app) gets one as soon as one is listed (plugged in later)
  const fresh = rtc.inputs.filter((x) => x.type && !x.native?.device);
  fresh.forEach(useNative);
  if (fresh.some((x) => x.native?.device)) await changeInputs(() => {});
}

function nativeEvent(ev) {
  window.gotJamEngine?.(ev); // jam.js sees every engine event (its own, restarts, errors, stats)
  if (ev.event === 'jam' || ev.event === 'take.done' || ev.event === 'levels') return; // levels: 20x a second, never a re-render
  if (ev.event === 'track') {
    const was = nativeState.track;
    nativeState.track = ev;
    if (was?.playing !== ev.playing || was?.loop !== ev.loop || was?.name !== ev.name) renderMixer(); else trackLines.forEach((f) => f());
  } else if (ev.event === 'stats') {
    if (ev.dropouts > (nativeState.stats?.dropouts ?? ev.dropouts)) nativeState.dropAt = performance.now(); // counts since the device opened
    nativeState.stats = ev; // drawn by the row's lateLines
  } else if (ev.event !== 'editor') {
    nativeState.note = { restarting: 'The guitar engine stopped: restarting it…', restarted: '', closed: 'Your interface stopped (unplugged?). Plug it back in, then pick it again.' }[ev.event] ?? ev.message ?? '';
    if (ev.event === 'restarted' || ev.event === 'closed') nativeState.stats = null;
    if (ev.event === 'closed') rtc.nativeAux = null; // the next build opens it again
    if (ev.event === 'restarted') { // pf-host gave the effects new ids
      rtc.mixParts.filter((x) => x.native).forEach((part) => window.pingFloyd.native.call('rack', { strip: part.input.type }).then((r) => { part.native.rack = r; renderMixer(); }, () => {}));
    }
    renderMixer();
  }
}

// The ASIO driver for a Windows input name: the one sharing the most brand words with it ("Focusrite USB ASIO" for "Analogue
// 1 + 2 (Focusrite USB Audio)"), else the first matching any other input (a guitar added on the webcam mic), else the first
const ASIO_NOISE = new Set(['asio', 'audio', 'usb', 'driver', 'microphone', 'mic', 'input', 'line', 'analogue', 'analog', 'generic', 'low', 'latency', 'device', 'virtual', 'default', 'communications']);
const brandWords = (s) => String(s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !ASIO_NOISE.has(w));
function asioFor(label, devices, others = []) {
  // the most brand words in common; "usb" only breaks a tie (Focusrite USB vs Focusrite Thunderbolt for a USB interface)
  const score = (d, words) => brandWords(d.name).filter((w) => words.includes(w)).length * 2 + (/\busb\b/i.test(d.name) && words.includes('usb'));
  const match = (labels) => {
    const words = labels.flatMap((l) => String(l ?? '').toLowerCase().split(/[^a-z0-9]+/));
    return devices.reduce((best, d) => (score(d, words) > (best ? score(best, words) : 1) ? d : best), null);
  };
  return match([label]) ?? match(others) ?? devices[0];
}

// The driver of the strip's interface (tests list only the null device). Never muted: a strip made Guitar that stayed
// muted sent friends nothing.
function useNative(input) {
  const devices = devicesFor(input);
  if (!devices.length) return;
  const mics = state.devices.filter((x) => x.kind === 'audioinput');
  const d = asioFor(mics.find((x) => x.deviceId === input.id)?.label ?? input.label, devices, mics.map((x) => x.label));
  input.muted = false;
  input.native = { buffer: 64, ...input.native, type: d.type, device: d.name };
}

// A muted guitar says so in its row: the strip's small Mute lamp was missed and friends heard nothing
function mutedLine(input, i, n) {
  if (!input.muted) return [];
  const un = el('button', { type: 'button', className: 'file-btn', textContent: 'Unmute', ariaLabel: `Input ${n} unmute` });
  un.onclick = () => { rtc.setInputMuted(i, false); saveInputs(); renderMixer(); };
  return [el('p', { className: 'muted-line' }, `Muted: friends can't hear your ${input.type === 'vocal' ? 'vocal' : 'guitar'}. `, un)];
}

// The interfaces to pick (the strip's tape and its row), the saved one first if it's gone
// Guitar: the interface types only (never Windows Audio); a Vocal strip may also run on the computer's own mic
const devicesFor = (input) => (nativeState.devices ?? []).filter((d) => input.type === 'vocal' || d.type !== 'Windows Audio');
// The strip whose interface (input.native) a strip runs on: a vocal strip uses the guitar's (rtc.openNative)
const engineOf = (input) => (input.type === 'vocal' && rtc.inputs.find((x) => x.type === 'guitar')) || input;
function nativeOptions(input) {
  const { device } = input.native ?? {}, devices = devicesFor(input);
  const options = devices.map((d) => new Option(d.name, d.name, false, d.name === device));
  if (device && !devices.some((d) => d.name === device)) options.unshift(new Option(`${device} (not found)`, device, true, true));
  return options.length ? options : [new Option(`No ${DRIVER} device found`, '')];
}
function pickNative(input, name) {
  const d = devicesFor(input).find((x) => x.name === name);
  if (d) Object.assign(input.native, { type: d.type, device: d.name });
}

function nativeRow(input, i, head) {
  const n = i + 1, part = rtc.part(input), guitar = input.type === 'guitar';
  if (!rtc.nativeOk) return el('div', { className: 'noise-row guitar-row' }, ...head, el('p', { className: 'hint', textContent: `${guitar ? 'Guitar' : 'Vocal'} runs in the Windows and Mac desktop apps. Make this input Voice, or remove it.` }));
  // with a guitar strip too, the vocal's row leaves the interface's settings (outputs, buffer, latency) to the guitar's
  if (engineOf(input) !== input) {
    const row = el('div', { className: 'noise-row guitar-row' }, ...head, el('p', { className: 'hint', textContent: part?.native ? 'On your guitar\'s interface.' : 'Your effects show on the strip once your interface opens.' }), ...micNotes(part), ...mutedLine(input, i, n));
    const error = part?.error ?? nativeState.note;
    if (error) row.append(el('p', { className: 'strip-error', textContent: error }));
    return row;
  }
  const native = input.native ??= {}, rack = part?.native?.rack;
  const buffer = el('select', { ariaLabel: `Input ${n} buffer`, title: 'Smaller is less late; bigger if you hear clicks' },
    ...[64, 128, 256].map((b) => new Option(`${b} samples`, b, false, b === (native.buffer ?? 64))));
  buffer.onchange = () => changeInputs(() => { native.buffer = +buffer.value; });
  // what doesn't fit on the strip: the monitor outputs, the buffer, the readouts and prompts
  const row = el('div', { className: 'noise-row guitar-row' }, ...head, ...(rack ? [el('label', {}, 'Hear on ', routePick(input, n, rack, 'outputs'))] : []),
    el('label', {}, 'Buffer ', buffer), el('div', { className: 'row-break' }));
  if (!nativeState.devices?.length) {
    row.append(el('p', { className: 'strip-error', textContent: !guitar ? 'Vocal needs an input device.' : DRIVER === 'ASIO' ? 'Guitar needs an audio interface with an ASIO driver.' : 'Guitar needs an audio interface.' }),
      el('p', { className: 'hint', textContent: DRIVER === 'ASIO' ? 'Install your interface\'s driver from its maker (Focusrite, Behringer, PreSonus…), plug it in, then open the mixer again.'
        : 'Plug it in (most need no driver on a Mac), set it to 48 kHz in Audio MIDI Setup, then open the mixer again.' }));
    return row;
  }
  if (rack?.ampOn !== false && part?.native?.missing) {
    const check = el('button', { type: 'button', className: 'file-btn', textContent: 'Check again', ariaLabel: `Input ${n} check for TONE3000` });
    check.onclick = () => changeInputs(() => {});
    row.append(el('a', { className: 'file-btn primary big', href: T3K_PLUGIN, target: '_blank', textContent: 'Install the TONE3000 plug-in (free)' }), check,
      el('span', { textContent: 'Friends hear your dry guitar until it\'s installed.' }), el('div', { className: 'row-break' }));
  } else if (part?.native && rack?.ampOn !== false) row.append(el('span', { className: 'powered', textContent: 'Powered by TONE3000' }));
  if (!part?.native) row.append(el('p', { className: 'hint', textContent: guitar ? 'Your effects and backing track show on the strip once your interface opens.' : 'Your effects show on the strip once your interface opens.' }));

  // the driver's own figures (in + out + the plug-ins), not a cable measurement
  const late = el('p', { className: 'hint late' });
  const drops = el('p', { className: 'cpu-warn', hidden: true, textContent: 'Dropouts (clicks): pick a bigger buffer.' });
  const show = () => {
    const s = nativeState.stats?.open ? nativeState.stats : part?.native, ms = s?.roundTripMs;
    late.textContent = ms ? `You hear yourself ${ms.toFixed(1)} ms late: ${ms < 10 ? 'feels instant' : ms < 15 ? 'playable' : ms < 25 ? 'OK' : 'laggy'}` : '';
    late.title = ms ? `The driver's figure at ${s.buffer} samples (in + out + plug-ins), not a cable measurement` : '';
    const hide = performance.now() - nativeState.dropAt > 10000;
    if (drops.hidden && !hide) announce(drops.textContent);
    drops.hidden = hide;
  };
  show();
  lateLines.push(show);
  row.append(late, drops);
  if (rack) {
    if (!rack.pre.length && !rack.post.length) row.append(el('div', { className: 'hint fx-empty' }, 'Add effects: chorus, delay, reverb… (any VST3 you\'ve installed) ', freeEffects()));
    const slow = [...rack.pre, ...rack.post].filter((s) => s.latencySamples > 0);
    if (slow.length) {
      row.append(el('p', { className: 'cpu-warn', textContent: `Adds delay to what you hear: ${slow.map((s) => `${s.name} +${(s.latencySamples / 48).toFixed(1)} ms`).join(', ')}. Bypassing keeps it; remove it for the least delay.` }));
    }
  }
  if (guitar && nativeState.track?.loaded) {
    const sync = el('span', { className: 'track-sync', title: 'Friends get the track this much later, the time your playing takes to come back through your interface and plug-ins, so it lines up with you' });
    trackLines.push(() => { sync.textContent = `Track synced (+${nativeState.track.syncMs.toFixed(1)} ms)`; });
    row.append(sync);
    if (!input.listen) row.append(el('p', { className: 'hint', textContent: 'Turn on Listen to hear yourself and the track.' }));
  }
  row.append(...micNotes(part), ...mutedLine(input, i, n));
  const error = part?.error ?? nativeState.note;
  if (error) row.append(el('p', { className: 'strip-error', textContent: error }));
  trackLines.forEach((f) => f());
  return row;
}

// The guitar's input (one, or a stereo pair kept stereo) or the output pair you hear it on, by the driver's names
// A vocal's IN also lists Other inputs (rack.auxDevices: the computer's own mic…), opened beside the interface (aux).
function routePick(input, n, rack, which) {
  const pairs = (names) => names.slice(0, -1).flatMap((x, c) => (c % 2 ? [] : [new Option(`${x} + ${names[c + 1]}`, `${c},${c + 1}`)]));
  const main = rack.inputNames.slice(0, rack.mainInputs ?? rack.inputNames.length); // the interface's own (an aux's channels follow)
  const vocal = input.type === 'vocal', aux = vocal ? [...new Set([...(rack.auxDevices ?? []), ...(rack.aux ? [rack.aux] : [])])] : [];
  const route = (inputs) => rackDo(input, 'route', { inputs: rack.inputs, outputs: rack.outputs, [which]: inputs });
  const pick = which !== 'inputs'
    ? el('select', { ariaLabel: `Input ${n} monitor outputs`, title: 'The outputs you hear yourself and the backing track on' }, ...pairs(rack.outputNames))
    : vocal ? el('select', { ariaLabel: `Input ${n} input channels`, title: 'Where your mic is: an input of your interface (or a stereo pair), or another input device' },
      el('optgroup', { label: 'Interface' }, ...main.map((x, c) => new Option(x, `${c}`)), ...pairs(main)),
      ...(aux.length ? [el('optgroup', { label: 'Other inputs' }, ...aux.map((d) => new Option(d, `aux:${d}`)))] : []))
      : el('select', { ariaLabel: `Input ${n} input channels`, title: 'Where your guitar is plugged in: one input, or a stereo pair (kept stereo)' },
        el('optgroup', { label: 'One input' }, ...main.map((x, c) => new Option(x, `${c}`))), el('optgroup', { label: 'Stereo pair' }, ...pairs(main)));
  pick.value = which === 'inputs' && rack.aux && rack.inputs[0] >= rack.mainInputs ? `aux:${rack.aux}` : rack[which].join(',');
  pick.onchange = async () => {
    const [, device] = pick.value.match(/^aux:(.*)$/s) ?? [];
    if (device) { // open it, then route its first channel (after the interface's)
      if (!await rackDo(input, 'aux', { device })) return;
      rtc.nativeAux = input.aux = device;
      saveInputs();
      return route([rtc.part(input).native.rack.mainInputs]);
    }
    if (rack.aux && vocal) { // only a vocal strip can be on it (a guitar's IN lists the interface only)
      if (!await rackDo(input, 'aux', { off: true })) return;
      rtc.nativeAux = input.aux = null;
      saveInputs();
    }
    return route(pick.value.split(',').map(Number));
  };
  return pick;
}

// ---------- the guitar's channel strip (native guitar)
// Like a DAW mixer strip, top to bottom: the input, PRE inserts, the AMP slot, POST inserts, the backing track, Hear
// (then the strip's usual meter, fader, Listen/Solo/Mute and tape). Every change goes through main.js, which answers
// with the whole rack (part.native.rack). Effects are any VST3 the user installed (pf-host --scan), picked by uid.
let drag = null; // the insert being dragged: { s, side, k }
function nativeTop(input, n) {
  const part = rtc.part(input), rack = part?.native?.rack;
  if (!rack) return null;
  const call = window.pingFloyd.native.call, oops = (e) => { nativeState.note = e.message; renderMixer(); };
  const guitar = input.type === 'guitar', strip = input.type; // a vocal strip: no amp, no backing track
  const button = (props, text) => el('button', { type: 'button', textContent: text, ...props });
  // a drop lands before the slot it's on (or last, on +): one place along the chain, across the amp too
  const dropAt = (side, idx) => ({
    ondragover: (e) => { if (drag) { e.preventDefault(); e.currentTarget.classList.add('drop'); } },
    ondragleave: (e) => e.currentTarget.classList.remove('drop'),
    ondrop: (e) => {
      e.preventDefault();
      const d = drag;
      drag = null;
      if (!d) return;
      const index = d.side === side && d.k < idx ? idx - 1 : idx;
      if (d.side !== side || index !== d.k) rackDo(input, 'move', { slot: d.s.slot, side, index });
      else renderMixer();
    },
  });
  const slot = (s, side, k) => {
    const list = rack[side], other = side === 'pre' ? 'post' : 'pre';
    const pos = (side === 'pre' ? k : rack.pre.length + k) + 1;
    const move = (to, index) => () => rackDo(input, 'move', { slot: s.slot, side: to, index });
    const led = button({ className: 'slot-led', ariaLabel: `${s.name} on`, title: s.bypass ? 'Bypassed: click to turn on' : 'On: click to bypass', onclick: () => rackDo(input, 'bypass', { slot: s.slot, on: !s.bypass }) });
    led.setAttribute('aria-pressed', !s.bypass);
    const name = button({ className: 'slot-name', ariaLabel: `Insert ${pos}: ${s.name}, ${s.bypass ? 'bypassed' : 'on'}`, title: s.hasEditor ? `${s.name}: open its window (drag to move)` : `${s.name} has no window`,
      disabled: !s.hasEditor, onclick: () => call('editor', { strip, slot: s.slot, show: true }).catch(oops) }, s.name);
    // the menu: what dragging does, for the keyboard too
    const items = [
      ['Replace…', `Replace ${s.name}`, () => openFx(input, side, s)],
      ['Move up', `Move ${s.name} up`, side === 'pre' ? move('pre', k - 1) : k ? move('post', k - 1) : move('pre', rack.pre.length), side === 'pre' && k === 0],
      ['Move down', `Move ${s.name} down`, side === 'post' ? move('post', k + 1) : k + 1 < list.length ? move('pre', k + 1) : move('post', 0), side === 'post' && k === list.length - 1],
      [`Move to ${other.toUpperCase()}`, `Move ${s.name} to ${other.toUpperCase()}`, move(other, side === 'pre' ? 0 : rack.pre.length), rack[other].length >= 6],
      ['Remove', `Remove ${s.name}`, () => rackDo(input, 'remove', { slot: s.slot })],
    ];
    const pop = el('div', { className: 'slot-pop', popover: 'auto' }, ...items.map(([text, ariaLabel, onclick, disabled]) =>
      button({ ariaLabel, disabled: !!disabled, onclick: () => { pop.hidePopover(); onclick(); } }, text)));
    const menu = button({ className: 'slot-menu', ariaLabel: `${s.name} options`, title: 'Replace, move, remove' }, '▾');
    menu.popoverTargetElement = pop;
    pop.ontoggle = (e) => {
      menu.ariaExpanded = e.newState === 'open';
      if (e.newState !== 'open') return;
      const r = menu.getBoundingClientRect();
      Object.assign(pop.style, { left: `${Math.min(r.left, innerWidth - pop.offsetWidth - 8)}px`, top: `${r.bottom + 2}px` });
      pop.querySelector('button:not(:disabled)')?.focus();
    };
    return el('div', { className: `slot${s.bypass ? ' off' : ''}`, draggable: true, ondragstart: (e) => { drag = { s, side, k }; e.dataTransfer.setData('text/plain', String(s.slot)); }, ondragend: () => { drag = null; }, ...dropAt(side, k) },
      led, name, menu, pop);
  };
  const inserts = (side) => {
    const add = button({ className: 'slot-add', ariaLabel: guitar ? `Add an effect ${side === 'pre' ? 'before' : 'after'} the amp` : `Add a vocal effect to ${side.toUpperCase()}`,
      title: !guitar ? (side === 'pre' ? 'First: EQ, compressor, de-esser…' : 'Then: delay, reverb…') : side === 'pre' ? 'Before the amp: drive, compressor, wah…' : 'After the amp: chorus, delay, reverb…',
      disabled: rack[side].length >= 6, onclick: () => openFx(input, side), ...dropAt(side, rack[side].length) }, '+');
    return [el('b', { className: 'ins-label', textContent: side.toUpperCase() }), ...rack[side].map((s, k) => slot(s, side, k)), add];
  };
  const amp = el('select', { className: 'amp-pick', ariaLabel: `Input ${n} amp`, title: 'TONE3000\'s plug-in, or none when you play through a hardware amp or modeler' },
    new Option('TONE3000', 'on', false, rack.ampOn), new Option('None (hardware amp)', 'off', false, !rack.ampOn));
  amp.onchange = () => rackDo(input, 'amp', { on: amp.value === 'on' });
  const ampName = !rack.ampOn ? el('span', { className: 'slot-name', textContent: 'None (hardware amp)' })
    : part.native.missing ? el('span', { className: 'slot-name', textContent: 'TONE3000 (not installed)' })
      : button({ className: 'slot-name', ariaLabel: `Input ${n} open TONE3000`, title: 'The TONE3000 plug-in\'s window: pick a tone, set the amp', onclick: () => call('editor', { strip, show: true }).catch(oops) }, 'TONE3000');
  const hear = el('select', { className: 'strip-select', ariaLabel: `Input ${n} hear`, title: 'What Listen plays on your interface. Track only: your hardware amp or modeler already lets you hear your guitar' },
    new Option('Guitar + track', 'both', false, rack.hear === 'both'), new Option('Track only', 'track', false, rack.hear === 'track'));
  hear.onchange = () => rackDo(input, 'hear', { mode: hear.value });
  const inBox = el('label', { className: 'strip-in' }, el('b', { className: 'ins-label', textContent: 'IN' }), routePick(input, n, rack, 'inputs'));
  if (!guitar) return el('div', { className: 'strip-top' }, inBox, el('div', { className: 'inserts', role: 'group', ariaLabel: `Input ${n} effects` }, ...inserts('pre'), ...inserts('post')));
  return el('div', { className: 'strip-top' }, inBox,
    el('div', { className: 'inserts', role: 'group', ariaLabel: `Input ${n} effects` },
      ...inserts('pre'), el('div', { className: `amp-slot${rack.ampOn ? '' : ' none'}` }, el('b', { className: 'ins-label', textContent: 'AMP' }), ampName,
        el('span', { className: 'amp-menu', title: 'Change the amp: TONE3000, or none for a hardware amp' }, '▾', amp)), ...inserts('post')),
    trackStrip(), el('label', { className: 'strip-in' }, el('b', { className: 'ins-label', textContent: 'HEAR' }), hear));
}

// ---------- backing track (native guitar)
// A song to play along to, picked in main's file dialog and played by pf-host after the rack: on your monitor outputs,
// and in the call delayed by your round trip, so friends hear it in time with your playing ("Track synced").
let trackLines = []; // refresh the time, position and sync readout from pf-host's track events (4x a second)
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
async function trackDo(args, file) {
  try { nativeState.track = await window.pingFloyd.native.call(file ? 'trackFile' : 'track', args); nativeState.note = ''; } catch (e) { nativeState.note = e.message; }
  renderMixer();
}
function trackStrip() {
  const t = nativeState.track, button = (props, text) => el('button', { type: 'button', textContent: text, ...props });
  if (!t?.loaded) {
    return el('div', { className: 'strip-track' }, button({ className: 'slot-add', ariaLabel: 'Load a backing track', title: 'A song to play along to (WAV, AIFF, FLAC, Ogg or MP3): friends hear it in time with you', onclick: () => trackDo({}, true) }, '+ Backing track'));
  }
  const name = button({ className: 'track-name', ariaLabel: 'Change the backing track', title: `${t.name}: click to pick another song`, onclick: () => trackDo({}, true) }, t.name);
  const play = button({ className: 'track-btn', ariaLabel: 'Backing track play', title: t.playing ? 'Pause' : 'Play', onclick: () => trackDo({ play: !t.playing }) }, t.playing ? '❚❚' : '▶');
  play.setAttribute('aria-pressed', !!t.playing);
  const loop = button({ className: 'track-btn', ariaLabel: 'Backing track loop', title: 'Play it again from the start when it ends', onclick: () => trackDo({ loop: !t.loop }) }, '⟳');
  loop.setAttribute('aria-pressed', !!t.loop);
  const remove = button({ className: 'track-btn', ariaLabel: 'Remove the backing track', title: 'Remove', onclick: () => trackDo({ unload: true }) }, '×');
  const seek = el('input', { type: 'range', className: 'track-seek', min: 0, max: t.dur || 0, step: 0.1, value: t.pos, ariaLabel: 'Backing track position' });
  const time = el('span', { className: 'track-time', ariaHidden: 'true' });
  let dragging = false;
  seek.oninput = () => { dragging = true; time.textContent = `${clock(+seek.value)} / ${clock(t.dur)}`; };
  seek.onchange = () => { dragging = false; trackDo({ seek: +seek.value }); };
  const volume = el('input', { type: 'range', className: 'track-seek', min: 0, max: 1, step: 0.01, value: t.volume, ariaLabel: 'Backing track volume', title: 'Its level for you and for friends' });
  volume.setAttribute('aria-valuetext', `${Math.round(t.volume * 100)}%`);
  volume.oninput = () => { volume.setAttribute('aria-valuetext', `${Math.round(volume.value * 100)}%`); window.pingFloyd.native.call('track', { volume: +volume.value }).catch(() => {}); };
  trackLines.push(() => {
    const now = nativeState.track;
    if (!now?.loaded || dragging) return;
    seek.max = now.dur;
    seek.value = now.pos;
    time.textContent = `${clock(now.pos)} / ${clock(now.dur)}`;
    seek.setAttribute('aria-valuetext', `${clock(now.pos)} of ${clock(now.dur)}`);
  });
  return el('div', { className: 'strip-track', role: 'group', ariaLabel: 'Backing track' }, el('div', { className: 'strip-in' }, el('b', { className: 'ins-label', textContent: 'TRACK' }), name),
    el('div', { className: 'track-controls' }, play, loop, time, remove), seek, el('label', { className: 'track-vol', title: 'Volume' }, el('span', { ariaHidden: 'true', textContent: 'VOL' }), volume));
}

// ---------- effects (native guitar)
const FREE_EFFECTS = [ // official download pages, for the empty rack
  ['BYOD (amps and pedals)', 'https://github.com/Chowdhury-DSP/BYOD/releases'],
  ['Dragonfly Reverb', 'https://github.com/michaelwillis/dragonfly-reverb/releases'],
  ['Airwindows Consolidated', 'https://www.airwindows.com/consolidated/'],
  ['Surge XT (its effects)', 'https://surge-synth-team.org/surge-xt/'],
  ['TAL-Chorus-LX', 'https://tal-software.com/products/tal-chorus-lx'],
  ['Valhalla Supermassive', 'https://valhalladsp.com/shop/reverb/valhalla-supermassive/'],
  ['Kilohearts Essentials', 'https://kilohearts.com/products/kilohearts_essentials'],
];
// Install free effects: main.js downloads its own pinned list (fx-install.js) into the per-user VST3 folder, then a rescan
const FX_INSTALLS = DRIVER === 'CoreAudio' ? 'BYOD (amps and pedals), ChowTapeModel, Dragonfly Reverb and Surge XT Effects'
  : 'Dragonfly Reverb and Surge XT Effects';
const fxGet = { busy: false, text: '' }; // its progress or result, on every free-effects box
const freeEffects = () => el('details', { className: 'free-fx', open: fxGet.busy || !!fxGet.text }, el('summary', { textContent: 'Get free effects' }),
  el('p', {}, el('button', { type: 'button', className: 'file-btn', textContent: 'Install free effects', disabled: fxGet.busy, onclick: installFx }),
    ` ${FX_INSTALLS} (chorus, phaser, flanger, delay, reverb…), from their makers, for you only.`),
  el('p', { className: 'fx-status', role: 'status', textContent: fxGet.text }), el('p', { textContent: 'More from their sites:' }),
  el('ul', {}, ...FREE_EFFECTS.map(([name, href]) => el('li', {}, el('a', { href, target: '_blank', textContent: name })))));
async function installFx() {
  const show = (text) => { fxGet.text = text; document.querySelectorAll('.fx-status').forEach((s) => { s.textContent = text; }); };
  fxGet.busy = true;
  document.querySelectorAll('.free-fx button').forEach((b) => { b.disabled = true; });
  try {
    const r = await window.pingFloyd.native.installFx(show);
    show([r.installed.length && `Installed ${r.installed.join(', ')}: pick one with +.`, r.skipped.length && `Already there: ${r.skipped.join(', ')}.`,
      ...r.failed.map((f) => `Couldn't install ${f}.`)].filter(Boolean).join(' '));
    if (r.installed.length) await loadFx(true); // the rescan, so + lists them
  } catch (e) { show(e.message); }
  fxGet.busy = false;
  renderMixer();
}
const fx = { input: null, side: 'pre', replace: null, list: null }; // the effects dialog: for which strip, side and insert; list: the scanned effects

async function rackDo(input, cmd, args) {
  const part = rtc.part(input);
  try {
    const rack = await window.pingFloyd.native.call(cmd, { ...args, strip: input.type }); // 'guitar' | 'vocal'
    if (part?.native) part.native.rack = rack;
    if (cmd === 'route') rtc.applyMonitor(); // moved onto a mic: its Listen goes off (rtc.listenFor)
    nativeState.note = '';
  } catch (e) { nativeState.note = e.message; }
  renderMixer();
  return !nativeState.note;
}

function openFx(input, side, replace = null) {
  Object.assign(fx, { input, side, replace });
  $('fx-title').textContent = replace ? `Replace ${replace.name}` : input.type === 'vocal' ? `Add a vocal effect to ${side.toUpperCase()}` : side === 'pre' ? 'Add an effect before the amp' : 'Add an effect after the amp';
  $('fx-search').value = '';
  $('fx-dialog').showModal();
  loadFx(false);
}
async function loadFx(rescan) {
  $('fx-error').textContent = '';
  if (!fx.list || rescan) {
    $('fx-list').replaceChildren(el('p', { className: 'hint', textContent: 'Looking for your plug-ins…' }));
    fx.list = await window.pingFloyd.native.call('plugins', { rescan }).catch((e) => { $('fx-error').textContent = e.message; return null; });
  }
  drawFx();
}
// a pick: added at the end of its side, or in the replaced insert's place. The old one goes only once the new one
// loaded (a plug-in that fails to load lost it and its settings), unless the side is full.
async function pickFx(p) {
  $('fx-dialog').close();
  const { input, side, replace } = fx, rack = rtc.part(input)?.native?.rack;
  const index = replace ? rack?.[side].findIndex((s) => s.slot === replace.slot) : 6, full = rack?.[side].length >= 6;
  if (replace && full && !await rackDo(input, 'remove', { slot: replace.slot })) return;
  if (await rackDo(input, 'add', { side, index, uid: p.uid }) && replace && !full) rackDo(input, 'remove', { slot: replace.slot });
}
// the scanned effects, grouped by their VST3 category, filtered by the search
function drawFx() {
  const q = $('fx-search').value.trim().toLowerCase();
  const kind = (p) => p.category.split('|').find((c) => !['Fx', 'Stereo', 'Mono', 'Surround'].includes(c)) ?? 'Other';
  const hits = (fx.list ?? []).filter((p) => `${p.name} ${p.vendor} ${p.category}`.toLowerCase().includes(q));
  const groups = [...Map.groupBy(hits, kind)].sort(([a], [b]) => a.localeCompare(b));
  $('fx-list').replaceChildren(...groups.map(([group, list]) => el('section', {}, el('h3', { textContent: group }),
    ...list.map((p) => el('button', { type: 'button', className: 'fx-pick', ariaLabel: `Add ${p.name}`, onclick: () => pickFx(p) },
      el('b', { textContent: p.name }), el('small', { textContent: p.vendor }))))));
  if (fx.list && !fx.list.length) $('fx-list').append(el('p', { className: 'hint', textContent: 'No VST3 effects found. Install one, then Rescan.' }), freeEffects());
  else if (fx.list && !hits.length) $('fx-list').append(el('p', { className: 'hint', textContent: 'No effect matches.' }));
}
$('fx-search').oninput = drawFx;
$('fx-search').onkeydown = (e) => { if (e.key === 'Enter') e.preventDefault(); }; // the dialog form would close
$('fx-rescan').onclick = () => loadFx(true);

// ---------- remote media ----------
rtc.onRemoteStream = (peerId, stream) => {
  const existing = state.media.get(stream.id);
  const hasVideo = stream.getVideoTracks().length > 0;
  if (existing && (existing.camera || existing.el?.tagName === 'VIDEO' || !hasVideo)) return; // (iPhone audio has no element)
  if (existing) removeMedia(stream.id); // an audio-only stream gained video: show it as a tile
  // their guitar strip (guitar, backing track, jam playback) on its own track: played like a voice, no speaking ring
  const guitar = !hasVideo && rtc.remoteKinds.get(stream.id) === 'guitar';
  const level = () => (guitar ? undefined : watchLevel(stream, peerId));

  if (hasVideo && rtc.remoteKinds.get(stream.id) === 'camera') {
    state.media.set(stream.id, { camera: true, stream, peerId }); // shown in their tile in the call grid
    return renderVoice();
  } else if (hasVideo) {
    addTile(stream.id, stream, `${nameOf(peerId)}'s screen`, peerId);
  } else if (iphone && state.speaker) {
    // iPhone/iPad: an <audio> element plays from the earpiece during a call (WebKit bug 230902); Web Audio plays
    // from the loudspeaker. So the Speaker button picks the path. Android has no choice: it uses the loudspeaker.
    const gain = new GainNode(rtc.audio());
    const src = rtc.actx.createMediaStreamSource(stream);
    src.connect(gain).connect(rtc.actx.destination);
    const stop = () => { src.disconnect(); gain.disconnect(); };
    state.media.set(stream.id, { gain, stop, stream, peerId, guitar, stopLevel: level() });
  } else {
    const el = document.createElement('audio');
    el.autoplay = true;
    el.srcObject = stream;
    routeOutput(el);
    $('audio-sink').append(el);
    state.media.set(stream.id, { el, stream, peerId, guitar, stopLevel: level() });
  }
  applyVolume(state.media.get(stream.id));
  if (guitar && $('person-dialog').open) showPerson(); // its Guitar row
};
rtc.onRemoteStreamEnded = (_peerId, stream) => removeMedia(stream.id);
rtc.onPeerClosed = (peerId) => state.media.forEach((m, id) => { if (m.peerId === peerId) removeMedia(id); });

function addTile(key, stream, label, peerId, { local = false } = {}) {
  const tile = document.createElement('figure');
  tile.className = 'tile';
  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.srcObject = stream;
  video.muted = local; // never play our own shared audio back to us; others: applyVolume
  if (!local) routeOutput(video);
  if (local) video.dataset.local = '1';
  video.title = 'Click for full screen';
  video.onclick = () => fullScreen(video);
  const cap = document.createElement('figcaption');
  cap.textContent = label;
  tile.append(video, cap);
  if (!local) tile.append(shareSound(peerId));
  $('stage').append(tile);
  $('stage').hidden = false;
  showCall();
  state.media.set(key, { el: video, tile, peerId });
  return tile;
}

// The volume and mute on a share's tile: only what you hear of that share, not their voice.
function shareSound(peerId) {
  const name = () => nameOf(peerId);
  const mute = el('button', { type: 'button', className: 'share-mute' });
  const volume = el('input', { type: 'range', min: 0, max: 100, step: 5, className: 'share-volume', title: 'Stream volume' });
  volume.setAttribute('aria-label', 'Stream volume');
  const show = () => {
    const p = person(name());
    volume.value = Math.round(p.shareVolume * 100);
    setIcon(mute, p.shareMuted ? 'volume-x' : 'volume-2', p.shareMuted ? 'Unmute stream' : 'Mute stream');
    setPressed(mute, p.shareMuted);
  };
  mute.onclick = () => { setPerson(name(), { shareMuted: !person(name()).shareMuted }); show(); };
  volume.oninput = () => { setPerson(name(), { shareVolume: volume.value / 100, shareMuted: false }); show(); };
  show();
  return el('div', { className: 'share-sound' }, mute, volume);
}

function removeMedia(key) {
  const m = state.media.get(key);
  if (!m) return;
  m.stopLevel?.();
  m.stop?.();
  if (m.guitar && $('person-dialog').open) queueMicrotask(showPerson); // after the delete: hide its Guitar row
  if (m.camera) { state.media.delete(key); return renderVoice(); }
  if (!m.el) return state.media.delete(key);
  m.el.srcObject = null;
  (m.tile ?? m.el).remove();
  state.media.delete(key);
  $('stage').hidden = !$('stage').children.length;
  showCall();
}

// ---------- screen share ----------
let selectedSource = null;

$('share-btn').onclick = async () => {
  if (rtc.share) return rtc.stopShare();
  selectedSource = null;
  $('share-start').disabled = true;
  $('share-error').textContent = '';
  $('sources').replaceChildren();
  $('share-dialog').showModal();
  if (!desktop) { $('share-start').disabled = false; return; } // Go live opens the browser's own picker
  try {
    const sources = await window.pingFloyd.listSources();
    if (!sources.length) {
      $('share-error').textContent = 'No screens or windows to share. If a system picker opened, choose a screen there. On macOS, allow Screen Recording for Ping Floyd in System Settings.';
    }
    $('sources').replaceChildren(...sources.map((s) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'source';
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', 'false');
      const img = document.createElement('img');
      img.src = s.thumb;
      img.alt = '';
      const span = document.createElement('span');
      span.textContent = s.name;
      b.append(img, span);
      b.onclick = () => {
        selectedSource = { id: s.id, name: s.name };
        $('sources').querySelectorAll('.source').forEach((x) => x.setAttribute('aria-selected', x === b));
        $('share-start').disabled = false;
      };
      return b;
    }));
  } catch (e) {
    $('share-error').textContent = `Could not list screens: ${e.message}. On macOS, allow Screen Recording in System Settings.`;
  }
};

$('share-start').onclick = async () => {
  $('share-start').disabled = true; // a second click would start a second share that Stop never ends
  try {
    const stream = await rtc.startShare(selectedSource, {
      height: Number($('res').value) || null,
      fps: Number($('fps').value),
      motion: $('optimize').value === 'motion',
      sound: $('share-sound').checked,
    });
    addTile('local-share', stream, 'Your screen', state.me, { local: true });
    setToggle($('share-btn'), true, ['screen-share-off', 'Stop sharing'], []);
    $('share-dialog').close();
  } catch (e) {
    $('share-error').textContent = `Could not start sharing: ${e.message}`;
    $('share-start').disabled = false;
  }
};

rtc.onShareEnded = () => {
  removeMedia('local-share');
  setToggle($('share-btn'), false, [], ['screen-share', 'Share screen']);
};

// ---------- camera ----------
// Computers pick a camera by device (a Mac also lists a nearby iPhone: Continuity Camera). Phones pick front or back,
// since they list several back lenses by name. The dialog's preview stream is the one sent, so the camera opens once.
const phoneCameras = !desktop && matchMedia('(pointer: coarse)').matches;
let cameraPrefs = {};
try { cameraPrefs = JSON.parse(localStorage.camera ?? '{}') ?? {}; } catch {}
if (![480, 720, 1080].includes(cameraPrefs.height)) cameraPrefs.height = 720;
$('camera-res').value = cameraPrefs.height;
let preview = null; // the dialog's camera, until Turn on hands it to rtc
let previewTurn = 0; // only the newest open wins when the choice changes quickly

const stopPreview = () => { preview?.getTracks().forEach((t) => t.stop()); preview = null; $('camera-preview').srcObject = null; };
const isBack = (track) => track?.getSettings().facingMode === 'environment';
function cameraError(e) {
  if (e.name === 'NotAllowedError') return desktop && /Mac/.test(navigator.platform)
    ? 'Camera access is off. Allow Ping Floyd in System Settings → Privacy & Security → Camera.'
    : 'Camera access was blocked. Allow the camera for this site in your browser\'s settings.';
  if (e.name === 'NotFoundError' || e.name === 'OverconstrainedError') return 'No camera found.';
  if (e.name === 'NotReadableError') return 'The camera is busy in another app, or turned off.';
  if (e.name === 'AbortError') return 'The camera didn\'t start in time. Close other apps that use it, then pick it again.';
  return `Could not open the camera: ${e.message}`;
}
function cameraChoice() {
  const v = $('camera-device').value;
  const height = Number($('camera-res').value);
  if (phoneCameras) return { facing: v || cameraPrefs.facing || 'user', height };
  return { deviceId: v || cameraPrefs.deviceId || '', height };
}

async function fillCameras() {
  if (phoneCameras) {
    const facing = isBack(preview?.getVideoTracks()[0]) ? 'environment' : cameraPrefs.facing ?? 'user';
    return $('camera-device').replaceChildren(new Option('Front', 'user', false, facing === 'user'), new Option('Back', 'environment', false, facing === 'environment'));
  }
  const current = preview?.getVideoTracks()[0]?.getSettings().deviceId;
  const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  $('camera-device').replaceChildren(...cams.map((d, i) => new Option(d.label || `Camera ${i + 1}`, d.deviceId, false, d.deviceId === current)));
}

// One open at a time: opening a webcam again before the last open finished timed out ("Timeout starting video source",
// Logitech BRIO on Windows); queued opens that a newer choice replaced are skipped.
let cameraQueue = Promise.resolve();
function showPreview() {
  const turn = ++previewTurn;
  return (cameraQueue = cameraQueue.then(() => openPreview(turn)));
}
async function openPreview(turn) {
  if (turn !== previewTurn || !$('camera-dialog').open) return;
  stopPreview(); // phones can't open a second camera while one is open
  $('camera-start').disabled = true;
  $('camera-error').textContent = '';
  try {
    const stream = await rtc.openCamera(cameraChoice());
    if (turn !== previewTurn || !$('camera-dialog').open) return stream.getTracks().forEach((t) => t.stop());
    preview = stream;
    $('camera-preview').srcObject = stream;
    $('camera-preview').classList.toggle('back', isBack(stream.getVideoTracks()[0]));
    $('camera-start').disabled = false;
    await fillCameras(); // device names show only once the camera is allowed
  } catch (e) {
    if (turn === previewTurn) $('camera-error').textContent = cameraError(e);
  }
}

$('camera-btn').onclick = async () => {
  if (rtc.camera) return rtc.stopCamera();
  $('camera-device').replaceChildren();
  $('camera-dialog').showModal();
  await fillCameras();
  showPreview();
};
$('camera-device').onchange = showPreview;
$('camera-res').onchange = showPreview;
$('camera-dialog').onclose = () => { previewTurn++; stopPreview(); };

$('camera-start').onclick = () => {
  if (!preview) return;
  const track = preview.getVideoTracks()[0];
  cameraPrefs = phoneCameras ? { facing: isBack(track) ? 'environment' : 'user', height: Number($('camera-res').value) }
    : { deviceId: track.getSettings().deviceId ?? '', height: Number($('camera-res').value) };
  localStorage.camera = JSON.stringify(cameraPrefs);
  const stream = rtc.startCamera(preview);
  preview = null; // rtc owns it now
  showLocalCamera(stream);
  setToggle($('camera-btn'), true, ['video-off', 'Stop camera'], []);
  $('camera-dialog').close();
};

function showLocalCamera(stream) {
  state.media.set('local-camera', { camera: true, local: true, stream, peerId: state.me }); // your own tile shows it
  state.canFlip = phoneCameras;
  if (!phoneCameras) navigator.mediaDevices.enumerateDevices().then((ds) => { state.canFlip = ds.filter((d) => d.kind === 'videoinput').length > 1; renderVoice(); });
  renderVoice();
}

// Phones: front <-> back. Computers: the next camera in the list.
async function flipCamera(btn) {
  const height = cameraPrefs.height;
  const track = rtc.camera?.stream.getVideoTracks()[0];
  const now = phoneCameras ? { facing: isBack(track) ? 'environment' : 'user', height } : { deviceId: track?.getSettings().deviceId, height };
  let next;
  if (phoneCameras) next = { facing: now.facing === 'user' ? 'environment' : 'user', height };
  else {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const i = cams.findIndex((d) => d.deviceId === now.deviceId);
    next = { deviceId: cams[(i + 1) % cams.length]?.deviceId ?? '', height };
  }
  btn.disabled = true;
  try {
    const stream = await rtc.switchCamera(next, now);
    if (stream) {
      cameraPrefs = { ...next };
      localStorage.camera = JSON.stringify(cameraPrefs);
    }
  } catch (e) {
    alert(cameraError(e));
  } finally {
    btn.disabled = false;
  }
  const own = voiceTiles.get(state.me);
  if (own) own.video.srcObject = null; // same stream, new track: renderVoice sets it again so every browser picks it up
  renderVoice();
}

rtc.onCameraEnded = () => {
  removeMedia('local-camera');
  setToggle($('camera-btn'), false, [], ['video', 'Camera']);
};

setInterval(async () => {
  if (!state.inVoice) { state.latencyLog.clear(); return state.latency.clear(); }
  for (const [id, peer] of rtc.peers) {
    const ms = await rtc.latency(peer).catch(() => null);
    if (ms == null) continue;
    state.latency.set(id, ms);
    const log = state.latencyLog.get(id) ?? [];
    log.push({ t: Date.now(), ms });
    while (Date.now() - log[0].t > LOG_MS) log.shift();
    state.latencyLog.set(id, log);
  }
  for (const map of [state.latency, state.latencyLog]) for (const id of map.keys()) if (!rtc.peers.has(id)) map.delete(id);
  renderVoice();
}, 2000);
