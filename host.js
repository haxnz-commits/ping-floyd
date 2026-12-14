// Host relay: runs inside the hosting user's app. Passes WebRTC signaling between
// peers and keeps the text chat. Voice/video never touch it (they go peer to peer).
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { JAM, ownerKeyOf, jamList, jamChange, jamAdd, jamLocksOf, recOf } = require('./rules');
const { CHANNELS, VOICE_CHANNELS, voiceOf, KEEP, SEND, PIC_KEEP, avatarOf, profileOf, isChat, chatEntry, adminError, channelChange, isMessageChange, messageChange, boardChange, searchSounds, soundOf, LIMITS, nameFrom, renameError, dmEntry, limited } = require('./rules');
const { TYPING_GAP, isTyping, SEARCH_MAX, searchQuery, searchHit } = require('./rules');
const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
const requirePassword = (p) => {
  // the relay listens on every network the host is on, not only Tailscale, so a blank password is an open room
  if (!p) throw new Error('Set a room password to host.');
  return String(p);
};

const BOARD = '!board'; // the soundboard's key in chat.json: never a channel name (the other keys are the channels)
const JAMS = '!jam'; // the jam room's songs, likewise

// host: the address to listen on; default is every network (friends join over Tailscale). Tests pass 127.0.0.1.
function startHost({ port = 7777, host, password, dataFile }) {
  password = requirePassword(password);
  let history = Object.fromEntries(CHANNELS.map((c) => [c, []])); // its keys are the channels, in order
  // The voice channels go in the same file under "!voice", a key no text channel can have (files from before have none).
  let voiceChannels = VOICE_CHANNELS;
  try {
    ({ '!voice': voiceChannels = VOICE_CHANNELS, ...history } = JSON.parse(fs.readFileSync(dataFile, 'utf8')));
  } catch (e) {
    if (e.code !== 'ENOENT') {
      // unreadable (e.g. a crash mid-write): keep it aside instead of overwriting it with the next message
      console.error('chat history unreadable, kept as', `${dataFile}.bad`, e);
      try { fs.renameSync(dataFile, `${dataFile}.bad`); } catch {}
    }
  }
  let board = Array.isArray(history[BOARD]) ? history[BOARD].map(soundOf).filter(Boolean) : [];
  delete history[BOARD];
  // jam songs (rules.js) under "!jam"; their audio as files in a jam folder beside chat.json, named by blob id
  let jams = Array.isArray(history[JAMS]) ? history[JAMS].filter((s) => s?.id && Array.isArray(s.tracks)) : [];
  delete history[JAMS];
  const jamDir = path.join(path.dirname(dataFile), 'jam');
  const save = () => {
    // shortcut: rewrites the whole file per message, fine for a few friends; move to sqlite if it gets busy
    try {
      fs.writeFileSync(`${dataFile}.tmp`, JSON.stringify({ ...history, '!voice': voiceChannels, ...(board.length && { [BOARD]: board }), ...(jams.length && { [JAMS]: jams }) }));
      fs.renameSync(`${dataFile}.tmp`, dataFile); // all-or-nothing, so a crash never leaves a half-written file
    } catch (e) {
      console.error('chat save failed', e);
    }
  };

  // One port for both: the WebSocket relay, and HTTP for jam audio (POST …/jam/<ticket>, GET …/jam/blob/<id>?key=).
  const server = http.createServer((req, res) => jamHttp(req, res));
  server.on('clientError', (e, socket) => socket.destroy()); // a malformed request must not take the host down
  const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });
  wss.on('error', () => {}); // the server's errors are re-emitted here; `ready` reports a failed listen
  server.listen(port, host);
  const members = new Map(); // id -> { id, ws, name, voice, admin, ip, jamKey, byKey?, jamLock? }
  // ids after any in the chat: after a restart, a new member must not own (edit) an older visit's messages
  const stored = Object.values(history).flat();
  let nextId = 1 + Math.max(0, ...stored.map((m) => m.from ?? 0));
  let nextMsg = 1 + Math.max(0, ...stored.map((m) => m.id ?? 0)); // message ids (deletes leave a tombstone: never reused)

  const send = (ws, msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
  const broadcast = (msg) => members.forEach((m) => send(m.ws, msg));
  const pics = () => Object.fromEntries([...members].filter(([, m]) => m.pic).map(([id, m]) => [id, m.pic]));
  const profiles = () => Object.fromEntries([...members].filter(([, m]) => m.profile).map(([id, m]) => [id, m.profile]));
  const roster = () => [...members].map(([id, m]) => ({ id, name: m.name, voice: m.voice, admin: m.admin, ...recOf(m) }));
  const pushRoster = () => broadcast({ t: 'members', members: roster() });

  // The relay listens on every network (LAN friends, the Docker test), so slow down password guessing per address.
  const fails = new Map(); // ip -> { n, until }
  const bans = new Set(); // shortcut: bans last until the host closes the app; store them with the chat if that bites
  const notice = (ws, text) => send(ws, { t: 'notice', text });
  const dmTimes = new Map(), renameTimes = new Map(); // ip -> recent times (LIMITS)
  const soundAt = new Map(); // ip -> when it last played a sound (per address: one person can open many sockets)
  const jamUploads = new Map(); // ip -> recent upload tickets (LIMITS.jamUpload)
  const jamTickets = new Map(); // ticket -> { ...upload, by, byKey, id, until }: one use, JAM.TICKETS open per member

  // ---------- jam room: the same rules as the room server (rules.js); songs in chat.json, audio in jamDir
  function jamDone({ song, removed, freed = [] }, me, created) {
    jams = removed ? jams.filter((s) => s.id !== removed) : jams.some((s) => s.id === song.id) ? jams.map((s) => (s.id === song.id ? song : s)) : [...jams, song];
    save();
    for (const blob of freed) fs.unlink(path.join(jamDir, blob), () => {});
    broadcast({ t: 'jamSong', song: song ?? { id: removed, deleted: true }, from: me.id, ...(created && { created }) });
    broadcast({ t: 'jams', jams: jamList(jams) });
  }
  function jam(ws, me, msg) {
    if (msg.do === 'open') return send(ws, { t: 'jamSong', song: jams.find((s) => s.id === msg.song) ?? { id: String(msg.song).slice(0, 40), deleted: true } });
    const upload = msg.do === 'upload';
    const req = Number.isInteger(msg.req) ? msg.req : undefined;
    const change = upload && limited(jamUploads, me.ip, LIMITS.jamUpload) ? { error: LIMITS.jamUpload.error } : jamChange(jams, msg, me, { locks: jamLocksOf([...members.values()]) });
    if (change.error) return send(ws, upload ? { t: 'jamTicket', req, error: change.error } : { t: 'notice', text: change.error });
    if (change.lock || change.unlock) { me.jamLock = change.lock; return pushRoster(); } // the record lock: rec in the roster
    if (!upload) return jamDone(change, me, msg.do === 'new');
    const now = Date.now();
    for (const [k, t] of jamTickets) if (now > t.until) jamTickets.delete(k);
    if ([...jamTickets.values()].filter((t) => t.id === me.id).length >= JAM.TICKETS) return send(ws, { t: 'jamTicket', req, error: `You have ${JAM.TICKETS} uploads going: wait for one to finish.` });
    const ticket = crypto.randomUUID();
    jamTickets.set(ticket, { ...change.upload, by: me.name, ...(me.byKey && { byKey: me.byKey }), id: me.id, until: now + JAM.TICKET_MS });
    send(ws, { t: 'jamTicket', req, ticket });
  }
  function jamHttp(req, res) {
    req.on('error', () => {});
    res.on('error', () => {});
    const reply = (status, body, type = 'application/json', etag) => {
      if (res.headersSent) return;
      res.writeHead(status, { 'Access-Control-Allow-Origin': '*', 'Content-Type': type, // the desktop app's page is a file
        ...(etag && { 'Cache-Control': 'public, max-age=31536000, immutable', ETag: etag }) }); // blob ids are never reused
      res.end(body);
    };
    const no = (status, error) => reply(status, JSON.stringify({ error }));
    let url;
    try { url = new URL(req.url, 'http://host'); } catch { return no(400, 'Bad request.'); }
    const blob = url.pathname.match(/\/jam\/blob\/([\w-]{1,40})$/)?.[1];
    if (blob && req.method === 'GET') {
      const key = url.searchParams.get('key');
      if (!key || ![...members.values()].some((m) => m.jamKey === key)) return no(403, 'Join the room first.');
      return fs.readFile(path.join(jamDir, blob), (e, bytes) => (e ? no(404, 'That recording is gone.') : reply(200, bytes, 'application/octet-stream', `"${blob}"`)));
    }
    const ticket = url.pathname.match(/\/jam\/([\w-]{1,40})$/)?.[1];
    if (!ticket || req.method !== 'POST') return no(404, 'Not found.');
    const up = jamTickets.get(ticket);
    if (!up) return no(403, 'That upload ticket was used, or is unknown.');
    jamTickets.delete(ticket); // one use
    if (Date.now() > up.until) return no(403, 'That upload ticket expired.');
    if (Number(req.headers['content-length']) > up.size) return no(413, 'Bigger than announced.');
    const me = { id: up.id, name: up.by, ...(up.byKey && { byKey: up.byKey }) }; // who asked for it (they may have left since)
    const parts = [];
    let got = 0;
    req.on('data', (c) => {
      got += c.length;
      if (got <= up.size) return parts.push(c);
      no(413, 'Bigger than announced.');
      req.destroy();
    });
    req.on('end', () => {
      if (got !== up.size) return no(400, 'The upload was cut short, or not the size announced.');
      const id = crypto.randomUUID(); // never reused
      const file = path.join(jamDir, id);
      fs.mkdir(jamDir, { recursive: true }, () => fs.writeFile(file, Buffer.concat(parts), (e) => {
        if (e) return no(500, "Couldn't save the recording on the host.");
        const change = jamAdd(jams, up, id, me); // after the write: the songs as they are now
        if (change.error) { fs.unlink(file, () => {}); return no(409, change.error); }
        jamDone(change, me);
        reply(200, JSON.stringify({ blob: id }));
      }));
    });
  }

  // The host is the admin (it connects from this machine), plus anyone it makes admin while they stay connected.
  function admin(me, msg) {
    const target = members.get(msg.id);
    const error = adminError(me, msg, target) ?? (msg.do === 'ban' && target.ip === me.ip ? "They share your internet connection: kick them instead." : null);
    if (error) return notice(me.ws, error);
    if (msg.do === 'kick' || msg.do === 'ban') {
      if (msg.do === 'ban') bans.add(target.ip);
      send(target.ws, { t: 'error', msg: `${me.name} removed you from the room.` });
      target.ws.close();
      members.delete(msg.id);
      pushRoster();
      return broadcast({ t: 'notice', text: `${me.name} ${msg.do === 'ban' ? 'banned' : 'removed'} ${target.name}.` });
    }
    if (msg.do === 'unban') { bans.clear(); return notice(me.ws, 'Everyone banned can join again.'); }
    if (msg.do === 'admin' || msg.do === 'unadmin') {
      target.admin = msg.do === 'admin';
      pushRoster();
      return broadcast({ t: 'notice', text: `${target.name} ${target.admin ? 'is now an admin' : 'is no longer an admin'}.` });
    }
    if (msg.do === 'newchannel' || msg.do === 'deletechannel') {
      const change = channelChange(Object.keys(history), msg);
      if (change.error) return notice(me.ws, change.error);
      if (msg.do === 'newchannel') history[change.name] = []; else delete history[change.name];
      save();
      broadcast({ t: 'channels', channels: change.channels });
      return broadcast({ t: 'notice', text: `${me.name} ${msg.do === 'newchannel' ? 'added' : 'deleted'} #${change.name}.` });
    }
    if (msg.do === 'newvoice' || msg.do === 'deletevoice') {
      const change = channelChange(voiceChannels, msg);
      if (change.error) return notice(me.ws, change.error);
      voiceChannels = change.channels;
      save();
      members.forEach((m) => { if (m.voice === change.name) m.voice = false; }); // their apps leave on voiceChannels
      broadcast({ t: 'voiceChannels', voiceChannels });
      if (msg.do === 'deletevoice') pushRoster();
      return broadcast({ t: 'notice', text: `${me.name} ${msg.do === 'newvoice' ? 'added' : 'deleted'} 🔊 ${change.name}.` });
    }
    notice(me.ws, msg.do === 'password' ? "Change a hosted room's password in the host's app." : msg.do === 'claim' ? 'The host is the admin here.' : 'Unknown command.');
  }

  wss.on('connection', (ws, req) => {
    const ip = req.socket.remoteAddress;
    let id = null;
    ws.on('error', () => ws.terminate()); // e.g. a message over maxPayload; unhandled, it would crash the host
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (id === null) {
        if (msg.t !== 'join') return;
        const fail = fails.get(ip) ?? { n: 0, until: 0 };
        if (bans.has(ip)) {
          send(ws, { t: 'error', msg: 'You are banned from this room.' });
          return ws.close();
        }
        if (Date.now() < fail.until) {
          send(ws, { t: 'error', msg: 'Too many wrong passwords. Wait a minute, then try again.' });
          return ws.close();
        }
        if (!crypto.timingSafeEqual(hash(msg.password ?? ''), hash(password))) {
          fails.set(ip, ++fail.n >= 5 ? { n: 0, until: Date.now() + 60000 } : fail); // 5 tries, then 1 minute out
          send(ws, { t: 'error', msg: 'Wrong password' });
          return ws.close();
        }
        fails.delete(ip);
        id = nextId++;
        const jamKey = crypto.randomUUID(); // lets this member download jam audio while connected
        const owner = ownerKeyOf(msg.ownerKey); // the app's, once per install: who made which jam songs, tracks and takes
        members.set(id, { id, ws, name: nameFrom(msg.name) || 'anon', voice: false, admin: LOOPBACK.includes(ip), ip, jamKey,
          ...(owner && { byKey: crypto.createHash('sha256').update(owner).digest('hex') }) });
        send(ws, {
          t: 'welcome', id, channels: Object.keys(history), voiceChannels,
          history: Object.fromEntries(Object.entries(history).map(([c, h]) => [c, h.filter((m) => !m.deleted).slice(-SEND)])), pics: pics(), profiles: profiles(), board,
          jams: jamList(jams), jamKey,
        });
        return pushRoster();
      }

      const me = members.get(id);
      if (!me) return; // removed by an admin; its socket is closing
      if (isChat(msg, Object.keys(history))) {
        const entry = { ...chatEntry(msg, { id, name: me.name }), id: nextMsg++ };
        const h = history[msg.channel] = [...history[msg.channel], entry].filter((m, i, all) => i >= all.length - KEEP || m.pinned); // pins stay
        for (let i = h.length - 1, pics = 0; i >= 0; i--) if (h[i].image && ++pics > PIC_KEEP) { const { image, w, h: hh, ...rest } = h[i]; h[i] = rest; }
        save();
        broadcast({ t: 'chat', msg: entry });
      } else if (msg.t === 'voice') {
        const voice = voiceOf(msg, voiceChannels);
        if (voice !== undefined) { me.voice = voice; pushRoster(); }
      } else if (msg.t === 'avatar' && avatarOf(msg.pic) !== undefined) {
        me.pic = msg.pic;
        broadcast({ t: 'avatar', id, pic: msg.pic });
      } else if (msg.t === 'profile' && profileOf(msg.profile)) {
        me.profile = profileOf(msg.profile);
        broadcast({ t: 'profile', id, profile: me.profile });
      } else if (msg.t === 'signal' && members.has(msg.to)) {
        send(members.get(msg.to).ws, { t: 'signal', from: id, data: msg.data });
      } else if (msg.t === 'admin') {
        admin(me, msg);
      } else if (msg.t === 'gifs') {
        // the search key lives on the room server only; pasted GIF links still show here
        send(ws, { t: 'gifs', q: String(msg.q ?? ''), error: 'GIF search works in rooms on the room server. Pasted GIF links still show.' });
      } else if (isTyping(msg, Object.keys(history))) {
        if (Date.now() - (me.typedAt ?? 0) < TYPING_GAP) return;
        me.typedAt = Date.now();
        members.forEach((m) => m.id !== id && send(m.ws, { t: 'typing', id, channel: msg.channel }));
      } else if (msg.t === 'search' && searchQuery(msg.q)) {
        const q = searchQuery(msg.q).toLowerCase();
        const found = Object.values(history).flat().filter((e) => !e.deleted && e.text?.toLowerCase().includes(q));
        send(ws, { t: 'search', q: searchQuery(msg.q), results: found.sort((a, b) => b.ts - a.ts).slice(0, SEARCH_MAX).map(searchHit) });
      } else if (isMessageChange(msg, Object.keys(history))) {
        const h = history[msg.channel];
        const i = h.findIndex((m) => m.id === msg.id);
        const change = messageChange(h[i], msg, me, () => h.filter((m) => m.pinned).length);
        if (change.error) return notice(ws, change.error);
        h[i] = change.entry;
        save();
        broadcast({ t: 'update', msg: change.entry });
      } else if (msg.t === 'pins' && Object.keys(history).includes(msg.channel)) {
        send(ws, { t: 'pins', channel: msg.channel, msgs: history[msg.channel].filter((m) => m.pinned).map(({ image, w, h, ...m }) => m) }); // the list shows no pictures
      } else if (msg.t === 'sounds') { // shortcut: no cache or ration here (a few friends with the password); copy the room server's if abused
        const q = String(msg.q ?? '').trim().toLowerCase().slice(0, 50);
        searchSounds(q, process.env.MYINSTANTS).then((found) => send(ws, { t: 'sounds', q, ...found })); // MYINSTANTS: tests use a fake
      } else if (msg.t === 'board') { // anyone may edit the board
        const change = boardChange(board, msg);
        if (change.error) return notice(ws, change.error);
        board = change.board;
        save();
        broadcast({ t: 'board', sounds: board });
      } else if (msg.t === 'sound') { // to the sender's voice channel, one per 2 s per address
        const sound = me.voice && board.find((s) => s.url === msg.url);
        if (!sound) return;
        if (Date.now() - (soundAt.get(ip) ?? 0) < 2000) return notice(ws, 'Wait a moment between sounds.');
        soundAt.set(ip, Date.now());
        members.forEach((m) => m.voice === me.voice && send(m.ws, { t: 'sound', from: id, ...sound }));
      } else if (msg.t === 'dm') {
        const to = members.get(msg.to);
        if (!to) return notice(ws, "They aren't in the room anymore.");
        const entry = dmEntry(msg, me, to);
        const error = entry && limited(dmTimes, ip, LIMITS.message);
        if (error) return notice(ws, error);
        if (entry) [to.ws, ws].forEach((w) => send(w, { t: 'dm', msg: entry })); // never stored
      } else if (msg.t === 'jam' && typeof msg.do === 'string') {
        jam(ws, me, msg);
      } else if (msg.t === 'rename') {
        const name = nameFrom(msg.name);
        const error = renameError(me, name, [...members.values()]) ?? limited(renameTimes, ip, LIMITS.rename);
        if (error) return notice(ws, error);
        const old = me.name;
        me.name = name;
        pushRoster();
        broadcast({ t: 'notice', text: `${old} is now ${name}.` });
      }
    });
    ws.on('close', () => {
      if (id !== null && members.delete(id)) pushRoster();
    });
  });

  return {
    setPassword: (p) => { password = requirePassword(p); }, // affects new joins; people already in stay
    ready: new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); }),
    close: () => new Promise((res) => { members.forEach((m) => m.ws.terminate()); wss.close(); server.close(res); server.closeAllConnections(); }),
  };
}

module.exports = { startHost };
