// Room server on Cloudflare: one Durable Object per room name, speaking the same messages as host.js, so the app
// talks to either. Voice/video never touch it (peer to peer, or Cloudflare TURN when a direct path fails).
// The room sleeps between messages (WebSocket hibernation), so idle members cost nothing; 'ping' is answered without waking it.
import { DurableObject } from 'cloudflare:workers';
import { lockoutKey } from './ip.js';
import { driveMessage, driveLinked, oauthCallback, startUpload, verifyUpload, deleteFile, streamFile, accessToken } from './drive.js'; // Google Drive for jam audio: the hooks are marked "drive"
import { CHANNELS, VOICE_CHANNELS, voiceOf, KEEP, SEND, PIC_KEEP, avatarOf, profileOf, isChat, chatEntry, adminError, channelChange, isMessageChange, messageChange, boardChange, searchSounds, LIMITS, nameFrom, renameError, dmEntry, limited } from '../rules.js';
import { TYPING_GAP, isTyping, SEARCH_MAX, SEARCH_PER_MINUTE, searchQuery, searchHit } from '../rules.js';
import { JAM, ownerKeyOf, jamList, jamChange, jamAdd, jamMove, jamLocksOf, recOf } from '../rules.js';
const IDLE_MS = 90 * 864e5; // a room nobody joins for 90 days is deleted (chat, password, admins): anyone can make rooms
const MAX_MESSAGE = 256 * 1024;
const TRASH_EACH = 40; // Drive files trashed per jam message (driveTrash)

const REPO = 'awgibson/ping-floyd';

// GIF search (KLIPY, its Tenor-style v2 API). The key is a server secret (KLIPY_API_KEY), so it never ships in the app,
// and only room members can search: it goes over the room's socket. A test key allows ~100 searches an hour in all,
// so results are cached per room and each member gets a few searches a minute (the app also waits for a typing pause).
const KLIPY = 'https://api.klipy.com/v2';
const GIF_LIMIT = 50; // results per search (KLIPY's most); More GIFs asks for the next 50 (pos)
const GIF_CACHE_MS = 30 * 60 * 1000;
const GIF_PER_MINUTE = 10; // per member
async function searchGifs(env, q, pos) {
  if (!env.KLIPY_API_KEY) return { error: "GIF search isn't set up on this server yet." };
  const url = new URL(`${env.KLIPY_API ?? KLIPY}/${q ? 'search' : 'featured'}`); // KLIPY_API: tests point it at a fake
  for (const [k, v] of Object.entries({ key: env.KLIPY_API_KEY, client_key: 'ping-floyd', limit: GIF_LIMIT,
    media_filter: 'tinygif,mediumgif,gif', contentfilter: 'medium', ...(q && { q }), ...(pos && { pos }) })) url.searchParams.set(k, v);
  let res;
  try { res = await fetch(url, { signal: AbortSignal.timeout(8000) }); } catch { return { error: 'GIF search is not answering. Try again.' }; }
  if (res.status === 429) return { error: 'Too many GIF searches for now. Try again in a while.' };
  if (!res.ok) return { error: `GIF search failed (${res.status}).` };
  const body = await res.json().catch(() => ({}));
  const results = [];
  for (const r of Array.isArray(body.results) ? body.results : []) {
    const f = r?.media_formats ?? {};
    const full = f.mediumgif ?? f.gif;
    const small = f.tinygif ?? full;
    if (typeof full?.url !== 'string' || typeof small?.url !== 'string') continue; // e.g. an ad
    const [w, h] = Array.isArray(full.dims) ? full.dims.map(Number) : [];
    results.push({ title: String(r.content_description ?? r.title ?? '').slice(0, 100), preview: small.url, url: full.url,
      w: w > 0 ? w : undefined, h: h > 0 ? h : undefined });
  }
  const next = typeof body.next === 'string' && body.next && body.next !== '0' ? body.next.slice(0, 200) : undefined; // where the next page starts
  return { results, next };
}

// Soundboard (rules.js): MyInstants searches are cached and rationed like GIFs (MYINSTANTS: tests point it at a fake);
// the room's board is one storage value, written only when someone edits it. Plays are relayed, never stored.
const SOUND_CACHE_MS = 30 * 60 * 1000;
const SOUND_SEARCHES_PER_MINUTE = 10; // per address

// Rooms that have had people in voice, kept by one extra Durable Object (not a room: room names have no "!").
const registry = (env) => env.ROOMS.get(env.ROOMS.idFromName('registry!'));

export default {
  async fetch(req, env) {
    const { pathname } = new URL(req.url);
    // How many people are in voice right now, in all rooms: the release waits for 0 before deploying, because a deploy
    // restarts every room and drops calls. A number, no names.
    // shortcut: open to anyone and asks each known room; put it behind a secret if someone hammers it.
    if (pathname === '/busy') return Response.json({ inVoice: await registry(env).inVoice() }, { headers: { 'Cache-Control': 'no-store' } });
    if (pathname === '/oauth/google') return oauthCallback(req, env); // drive: an admin linking Google Drive comes back here
    // App updates (electron-updater's generic provider, "publish" in the app's package.json): /update/<file> goes to that
    // file of the public repo's latest release; GitHub redirects on to the asset, or 404s a file the release lacks.
    const file = pathname.match(/^\/update\/([\w.-]+)$/)?.[1];
    if (file) return Response.redirect(`https://github.com/${REPO}/releases/latest/download/${file}`, 302);
    const [, room, jam] = pathname.match(/^\/room\/([a-z0-9-]{1,40})(\/jam\/.*)?$/) ?? []; // jam: audio up/downloads (Room.jamHttp)
    if (!room) return new Response('Ping Floyd room server. Rooms are at /room/<name>.', { status: 404 });
    if (!jam && req.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket.', { status: 426 });
    return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(req);
  },
};

const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))]
  .map((b) => b.toString(16).padStart(2, '0')).join('');

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.schema();
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  schema() {
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS chat (n INTEGER PRIMARY KEY, channel TEXT, msg TEXT);
      CREATE TABLE IF NOT EXISTS fails (ip TEXT PRIMARY KEY, n INTEGER, until INTEGER);
      CREATE TABLE IF NOT EXISTS bans (ip TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS admins (hash TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pics (id INTEGER PRIMARY KEY, pic TEXT);
      CREATE TABLE IF NOT EXISTS profiles (id INTEGER PRIMARY KEY, profile TEXT);
      CREATE TABLE IF NOT EXISTS jam_songs (id TEXT PRIMARY KEY, song TEXT);
      CREATE TABLE IF NOT EXISTS jam_chunks (blob TEXT, n INTEGER, data BLOB, PRIMARY KEY (blob, n)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS chat_by_channel ON chat (channel, n);
      CREATE INDEX IF NOT EXISTS chat_pins ON chat (channel, n) WHERE json_extract(msg, '$.pinned') IS 1`); // only pinned rows
  }
  async channels() { return (await this.ctx.storage.get('channels')) ?? CHANNELS; }
  async voiceChannels() { return (await this.ctx.storage.get('voiceChannels')) ?? VOICE_CHANNELS; }

  async alarm() {
    if (this.ctx.getWebSockets().length) return this.ctx.storage.setAlarm(Date.now() + (Number(this.env.ROOM_IDLE_MS) || IDLE_MS));
    await this.ctx.storage.deleteAll();
    this.schema(); // deleteAll drops the tables too; this object may get the next join
  }

  fetch(req) {
    const jam = new URL(req.url).pathname.match(/^\/room\/[a-z0-9-]+(\/jam\/.*)$/)?.[1]; // checked by the Worker
    if (jam) return this.jamHttp(req, jam);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const room = new URL(req.url).pathname.slice(6); // /room/<name>, checked by the Worker
    server.serializeAttachment({ ip: lockoutKey(req.headers.get('CF-Connecting-IP') ?? 'local'), room });
    return new Response(null, { status: 101, webSocket: client });
  }

  sql(query, ...args) { return this.ctx.storage.sql.exec(query, ...args).toArray(); }
  send(ws, msg) { try { ws.send(JSON.stringify(msg)); } catch {} } // closing sockets throw; nothing to do
  // Members live in their sockets' attachments, so they survive the room going to sleep.
  members(except) {
    return this.ctx.getWebSockets().filter((ws) => ws !== except)
      .map((ws) => ({ ws, ...ws.deserializeAttachment() })).filter((m) => m.id).sort((a, b) => a.id - b.id); // join order, like host.js
  }
  pushRoster(except) {
    const members = this.members(except);
    const msg = { t: 'members', members: members.map((m) => ({ id: m.id, name: m.name, voice: m.voice, admin: !!m.admin, ...recOf(m) })) };
    members.forEach((m) => this.send(m.ws, msg));
  }
  reject(ws, msg) { this.send(ws, { t: 'error', msg }); ws.close(1008, 'rejected'); }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > MAX_MESSAGE) return ws.close(1009, 'too big');
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const me = ws.deserializeAttachment();
    if (!me.id) return msg.t === 'join' && this.join(ws, me, msg);

    if (isChat(msg, await this.channels())) {
      // per address: friends never hit it; a script would use up the free plan's daily writes
      const error = limited(this.chatTimes ??= new Map(), me.ip, LIMITS.message);
      if (error) return this.send(ws, { t: 'notice', text: error });
      // the row's n is the message's id, stored in it too (deletes leave a tombstone row, so the newest n is never reused)
      const [{ n }] = this.sql('SELECT COALESCE(MAX(n), 0) + 1 AS n FROM chat');
      const entry = { ...chatEntry(msg, me), id: n };
      this.sql('INSERT INTO chat (n, channel, msg) VALUES (?, ?, ?)', n, msg.channel, JSON.stringify(entry));
      if (entry.image) this.sql(`UPDATE chat SET msg = json_remove(msg, '$.image', '$.w', '$.h') WHERE channel = ? AND json_extract(msg, '$.image') IS NOT NULL
        AND n < (SELECT n FROM chat WHERE channel = ? AND json_extract(msg, '$.image') IS NOT NULL ORDER BY n DESC LIMIT 1 OFFSET ?)`, msg.channel, msg.channel, PIC_KEEP - 1);
      // trimmed every 50th message, not every one: each trim reads ~KEEP rows, and the free plan counts rows read per day
      if (n % 50 === 0) this.sql(`DELETE FROM chat WHERE channel = ? AND n <= (SELECT n FROM chat WHERE channel = ? ORDER BY n DESC LIMIT 1 OFFSET ?)
        AND json_extract(msg, '$.pinned') IS NOT 1`, msg.channel, msg.channel, KEEP); // pins stay
      this.members().forEach((m) => this.send(m.ws, { t: 'chat', msg: entry }));
    } else if (msg.t === 'voice') {
      const voice = voiceOf(msg, await this.voiceChannels());
      if (voice === undefined) return;
      ws.serializeAttachment({ ...me, voice });
      this.pushRoster();
      if (voice && me.room) await registry(this.env).note(me.room);
    } else if (msg.t === 'avatar') {
      const pic = avatarOf(msg.pic);
      const now = Date.now();
      this.picTimes ??= new Map();
      if (pic === undefined || now - (this.picTimes.get(me.ip) ?? 0) < 2000) return; // each change is a write
      this.picTimes.set(me.ip, now);
      if (pic) this.sql('INSERT OR REPLACE INTO pics VALUES (?, ?)', me.id, pic);
      else this.sql('DELETE FROM pics WHERE id = ?', me.id);
      this.members().forEach((m) => this.send(m.ws, { t: 'avatar', id: me.id, pic }));
    } else if (msg.t === 'profile') {
      const profile = profileOf(msg.profile);
      const now = Date.now();
      this.profileTimes ??= new Map();
      // each change is a write; a member's first is free (its join wrote too), so housemates joining together both show
      if (!profile || (me.profiled && now - (this.profileTimes.get(me.ip) ?? 0) < 2000)) return;
      if (!me.profiled) ws.serializeAttachment({ ...me, profiled: true });
      this.profileTimes.set(me.ip, now);
      this.sql('INSERT OR REPLACE INTO profiles VALUES (?, ?)', me.id, JSON.stringify(profile));
      this.members().forEach((m) => this.send(m.ws, { t: 'profile', id: me.id, profile }));
    } else if (msg.t === 'signal') {
      const to = this.members().find((m) => m.id === msg.to);
      if (to) this.send(to.ws, { t: 'signal', from: me.id, data: msg.data });
    } else if (msg.t === 'admin') {
      await this.admin(ws, me, msg);
    } else if (msg.t === 'drive') {
      await driveMessage(this, ws, me, msg); // drive: status (anyone), link and unlink (admins)
    } else if (msg.t === 'gifs') {
      const q = String(msg.q ?? '').trim().toLowerCase().slice(0, 50);
      const pos = String(msg.pos ?? '').slice(0, 200);
      this.send(ws, { t: 'gifs', q, pos, ...(await this.gifs(me.ip, q, pos)) }); // rationed per address: a stranger's many sockets share one ration
    } else if (isTyping(msg, await this.channels())) {
      // relayed, never stored: no writes. In memory per member; a sleeping room forgets, which only lets one more through
      this.typedAt ??= new Map();
      if (Date.now() - (this.typedAt.get(me.id) ?? 0) < TYPING_GAP) return;
      this.typedAt.set(me.id, Date.now());
      this.members(ws).forEach((m) => this.send(m.ws, { t: 'typing', id: me.id, channel: msg.channel }));
    } else if (msg.t === 'search' && searchQuery(msg.q)) {
      this.send(ws, { t: 'search', q: searchQuery(msg.q), ...this.search(me.ip, searchQuery(msg.q)) });
    } else if (isMessageChange(msg, await this.channels()) || (msg.t === 'pins' && (await this.channels()).includes(msg.channel))) {
      this.messageChange(ws, me, msg);
    } else if (msg.t === 'sounds') {
      const q = String(msg.q ?? '').trim().toLowerCase().slice(0, 50);
      this.send(ws, { t: 'sounds', q, ...(await this.sounds(me.ip, q)) });
    } else if (msg.t === 'board') {
      await this.editBoard(ws, me, msg);
    } else if (msg.t === 'sound') {
      await this.playSound(ws, me, msg);
    } else if (msg.t === 'dm') {
      const to = this.members().find((m) => m.id === msg.to);
      if (!to) return this.send(ws, { t: 'notice', text: "They aren't in the room anymore." });
      const entry = dmEntry(msg, me, to);
      const error = entry && limited(this.dmTimes ??= new Map(), me.ip, LIMITS.message);
      if (error) return this.send(ws, { t: 'notice', text: error });
      if (entry) [to.ws, ws].forEach((w) => this.send(w, { t: 'dm', msg: entry })); // never stored
    } else if (msg.t === 'jam' && typeof msg.do === 'string') {
      await this.jam(ws, me, msg);
      await this.driveTrash();
    } else if (msg.t === 'rename') {
      const name = nameFrom(msg.name);
      const error = renameError(me, name, this.members()) ?? limited(this.renameTimes ??= new Map(), me.ip, LIMITS.rename);
      if (error) return this.send(ws, { t: 'notice', text: error });
      ws.serializeAttachment({ ...me, name });
      this.pushRoster();
      this.members().forEach((m) => this.send(m.ws, { t: 'notice', text: `${me.name} is now ${name}.` }));
    }
  }

  // Reactions, edits, deletes and pins: each is a 1-row read and a 1-row write. The pins list (and the pin cap) reads
  // only pinned rows, ≤ 50: the chat_pins index, which SQLite uses only for the same WHERE term. Same ration as chat, its own count.
  messageChange(ws, me, msg) {
    const now = Date.now();
    this.changeTimes ??= new Map();
    const times = (this.changeTimes.get(me.ip) ?? []).filter((t) => now - t < 2000);
    if (times.length >= 10) return this.send(ws, { t: 'notice', text: 'Slow down: too many changes at once.' });
    this.changeTimes.set(me.ip, [...times, now]);
    // without picture previews: the list doesn't show them (up to 20 × 100 KB)
    const pinned = () => this.sql("SELECT json_remove(msg, '$.image', '$.w', '$.h') AS msg FROM chat WHERE channel = ? AND json_extract(msg, '$.pinned') IS 1 ORDER BY n", msg.channel);
    if (msg.t === 'pins') return this.send(ws, { t: 'pins', channel: msg.channel, msgs: pinned().map((r) => JSON.parse(r.msg)) });
    const row = this.sql('SELECT msg FROM chat WHERE n = ?', msg.id)[0];
    const change = messageChange(row && JSON.parse(row.msg), msg, me, () => pinned().length);
    if (change.error) return this.send(ws, { t: 'notice', text: change.error });
    this.sql('UPDATE chat SET msg = ? WHERE n = ?', JSON.stringify(change.entry), msg.id);
    this.members().forEach((m) => this.send(m.ws, { t: 'update', msg: change.entry }));
  }

  // In memory: a sleeping room forgets the cache, which only costs a search.
  async gifs(member, q, pos) {
    const key = `${q}\n${pos}`;
    const now = Date.now();
    this.gifCache ??= new Map();
    const hit = this.gifCache.get(key);
    if (hit && now - hit.at < GIF_CACHE_MS) return hit.found;
    this.gifTimes ??= new Map();
    const times = (this.gifTimes.get(member) ?? []).filter((t) => now - t < 60000);
    if (times.length >= GIF_PER_MINUTE) return { error: 'Slow down a little: too many GIF searches this minute.' };
    this.gifTimes.set(member, [...times, now]);
    const found = await searchGifs(this.env, q, pos);
    if (found.results) {
      if (this.gifCache.size > 200) this.gifCache.delete(this.gifCache.keys().next().value);
      this.gifCache.set(key, { at: now, found });
    }
    return found;
  }

  // Newest first, stopping at SEARCH_MAX hits: rows read (the free plan's daily budget) are the rows scanned until then,
  // at most every stored message (KEEP per channel). Rationed per address like GIF searches.
  search(ip, q) {
    const now = Date.now();
    this.searchTimes ??= new Map();
    const times = (this.searchTimes.get(ip) ?? []).filter((t) => now - t < 60000);
    if (times.length >= SEARCH_PER_MINUTE) return { error: 'Slow down a little: too many searches this minute.' };
    this.searchTimes.set(ip, [...times, now]);
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    return { results: this.sql(`SELECT json_extract(msg, '$.channel') AS channel, json_extract(msg, '$.name') AS name,
      json_extract(msg, '$.text') AS text, json_extract(msg, '$.ts') AS ts FROM chat
      WHERE json_extract(msg, '$.text') LIKE ? ESCAPE '\\' ORDER BY n DESC LIMIT ?`, like, SEARCH_MAX).map(searchHit) };
  }

  async sounds(member, q) {
    const now = Date.now();
    this.soundCache ??= new Map();
    const hit = this.soundCache.get(q);
    if (hit && now - hit.at < SOUND_CACHE_MS) return hit.found;
    this.soundSearches ??= new Map();
    const times = (this.soundSearches.get(member) ?? []).filter((t) => now - t < 60000);
    if (times.length >= SOUND_SEARCHES_PER_MINUTE) return { error: 'Slow down a little: too many sound searches this minute.' };
    this.soundSearches.set(member, [...times, now]);
    const found = await searchSounds(q, this.env.MYINSTANTS);
    if (found.results) {
      if (this.soundCache.size > 200) this.soundCache.delete(this.soundCache.keys().next().value);
      this.soundCache.set(q, { at: now, found });
    }
    return found;
  }
  async boardList() { return (await this.ctx.storage.get('board')) ?? []; }
  // Anyone in the room may add or remove sounds; 5 changes per 10 s per address, since each is a write.
  async editBoard(ws, me, msg) {
    const now = Date.now();
    this.boardTimes ??= new Map();
    const times = (this.boardTimes.get(me.ip) ?? []).filter((t) => now - t < 10000);
    if (times.length >= 5) return this.send(ws, { t: 'notice', text: 'Slow down: too many soundboard changes at once.' });
    this.boardTimes.set(me.ip, [...times, now]);
    const change = boardChange(await this.boardList(), msg);
    if (change.error) return this.send(ws, { t: 'notice', text: change.error });
    await this.ctx.storage.put('board', change.board);
    this.members().forEach((m) => this.send(m.ws, { t: 'board', sounds: change.board }));
  }
  // A sound from the board, to everyone in the sender's voice channel (the sender too): one per 2 s per address.
  async playSound(ws, me, msg) {
    const sound = me.voice && (await this.boardList()).find((s) => s.url === msg.url);
    if (!sound) return;
    const now = Date.now();
    this.playTimes ??= new Map();
    if (now - (this.playTimes.get(me.ip) ?? 0) < 2000) return this.send(ws, { t: 'notice', text: 'Wait a moment between sounds.' });
    this.playTimes.set(me.ip, now);
    this.members().filter((m) => m.voice === me.voice).forEach((m) => this.send(m.ws, { t: 'sound', from: me.id, ...sound }));
  }

  async join(ws, me, msg) {
    const now = Date.now();
    if (this.sql('SELECT 1 FROM bans WHERE ip = ?', me.ip).length) return this.reject(ws, 'You are banned from this room.');
    const fail = this.sql('SELECT n, until FROM fails WHERE ip = ?', me.ip)[0] ?? { n: 0, until: 0 };
    if (now < fail.until) return this.reject(ws, 'Too many wrong passwords. Wait a minute, then try again.');
    const password = String(msg.password ?? '');
    const hash = await sha(`${this.ctx.id}:${password}`);
    let stored = await this.ctx.storage.get('password');
    let key = null;
    if (!stored) {
      // shortcut: the first person into a new room name sets its password; pick a room name strangers won't guess.
      if (!password) return this.reject(ws, 'Set a room password: the first person into a new room picks it.');
      await this.ctx.storage.put('password', (stored = hash));
      key = await this.newAdmin(); // whoever makes the room is its admin
    }
    if (hash !== stored) {
      const n = fail.n + 1; // 5 tries, then 1 minute out
      this.sql('INSERT OR REPLACE INTO fails VALUES (?, ?, ?)', me.ip, n >= 5 ? 0 : n, n >= 5 ? now + 60000 : 0);
      return this.reject(ws, 'Wrong password');
    }
    this.sql('DELETE FROM fails WHERE ip = ?', me.ip);
    const iceServers = await this.ice(); // before taking an id, so no roster reaches this socket ahead of its welcome
    const id = ((await this.ctx.storage.get('nextId')) ?? 1);
    await this.ctx.storage.put('nextId', id + 1);
    // an admin's app keeps its key per room (localStorage) and sends it with every join
    const keyHash = key ? await sha(key) : typeof msg.key === 'string' ? await sha(msg.key) : null;
    const admin = !!keyHash && this.sql('SELECT 1 FROM admins WHERE hash = ?', keyHash).length > 0;
    const jamKey = crypto.randomUUID(); // lets this member download the room's jam audio while connected
    const owner = ownerKeyOf(msg.ownerKey); // the app's, once per install: who made which jam songs, tracks and takes
    // an attachment holds at most 2 KB (room.test.js checks the worst case): hashes, no tickets
    ws.serializeAttachment({ ...me, id, name: nameFrom(msg.name) || 'anon', voice: false, admin, keyHash: admin ? keyHash : null, jamKey, ...(owner && { byKey: await sha(owner) }) });
    await this.ctx.storage.setAlarm(now + (Number(this.env.ROOM_IDLE_MS) || IDLE_MS));
    const channels = await this.channels();
    const history = Object.fromEntries(channels.map((c) => [c, this.sql(
      "SELECT msg FROM (SELECT n, msg FROM chat WHERE channel = ? AND json_extract(msg, '$.deleted') IS NULL ORDER BY n DESC LIMIT ?) ORDER BY n", c, SEND,
    ).map((r) => JSON.parse(r.msg))]));
    // pictures of members who left without a close (e.g. a deploy) go now
    const here = JSON.stringify(this.members().map((m) => m.id));
    this.sql('DELETE FROM pics WHERE id NOT IN (SELECT value FROM json_each(?))', here);
    this.sql('DELETE FROM profiles WHERE id NOT IN (SELECT value FROM json_each(?))', here);
    // jam audio rows no song lists (an upload cut off by a restart); not while one is coming in (its rows aren't listed yet)
    if (!this.jamUploading) this.sql('DELETE FROM jam_chunks WHERE blob NOT IN (SELECT value FROM json_each(?))',
      JSON.stringify(this.jamSongs().flatMap((s) => s.tracks.flatMap((t) => t.clips.filter((c) => !c.drive).map((c) => c.blob)))));
    const pics = Object.fromEntries(this.sql('SELECT id, pic FROM pics').map((r) => [r.id, r.pic]));
    const profiles = Object.fromEntries(this.sql('SELECT id, profile FROM profiles').map((r) => [r.id, JSON.parse(r.profile)]));
    this.send(ws, { t: 'welcome', id, channels, voiceChannels: await this.voiceChannels(), history, iceServers, pics, profiles, board: await this.boardList(), jams: jamList(this.jamSongs()), jamKey, ...(key && { key }) });
    this.pushRoster();
  }

  // ---------- jam room (rules.js jamChange/jamAdd): songs are rows of jam_songs (≤ 20, each edit rewrites one), audio is
  // 1 MB rows of jam_chunks (WITHOUT ROWID: no extra index writes). Bytes come over HTTP, streamed a row at a time (an
  // isolate has 128 MB): the socket hands out a one-time ticket, then POST /room/<name>/jam/<ticket>, or with a Drive
  // the app PUTs to Google and says { do: 'uploaded', ticket, file }. Nothing goes over the socket per chunk. Tickets are
  // room storage 'jamUp:<ticket>' = { ...upload, by, byKey, id, until } (not the attachment: 2 KB), deleted on use,
  // JAM.TICKETS open per member.
  jamSongs() { return this.sql('SELECT song FROM jam_songs').map((r) => JSON.parse(r.song)).sort((a, b) => a.ts - b.ts); }
  // The room's budget for audio (JAM_ROOM_MAX: tests make it small). shortcut: per room and per member only; the free
  // plan's 5 GB is for the whole account, so a ledger Durable Object reserving bytes across rooms (~3.5 GB) goes here.
  jamBudget() { return { roomMax: Number(this.env.JAM_ROOM_MAX) || undefined }; }
  async driveOn() { return !!(await this.ctx.storage.get('drive'))?.enc; } // a Google Drive linked: the audio goes there
  async jam(ws, me, msg) {
    if (msg.do === 'uploaded') return this.jamUploaded(ws, me, msg);
    const songs = this.jamSongs();
    if (msg.do === 'open') {
      const song = songs.find((s) => s.id === msg.song);
      return this.send(ws, { t: 'jamSong', song: song ?? { id: String(msg.song).slice(0, 40), deleted: true } });
    }
    const upload = msg.do === 'upload';
    const req = Number.isInteger(msg.req) ? msg.req : undefined; // the app's own number for this upload
    const fail = (error) => this.send(ws, upload ? { t: 'jamTicket', req, error } : { t: 'notice', text: error });
    const limit = limited(upload ? (this.jamUploads ??= new Map()) : (this.jamEdits ??= new Map()), me.ip, upload ? LIMITS.jamUpload : LIMITS.jamEdit);
    if (limit) return fail(limit);
    const drive = upload && (await this.driveOn());
    const change = jamChange(songs, msg, me, { ...this.jamBudget(), drive, locks: jamLocksOf(this.members()) });
    if (change.error) return fail(/room is full/.test(change.error) ? `${change.error} Or a room admin can link a Google Drive (Room settings).` : change.error);
    if (change.lock || change.unlock) { // the record lock lives in the recorder's attachment; the roster tells everyone (rec)
      const { jamLock, ...rest } = me;
      ws.serializeAttachment(change.lock ? { ...rest, jamLock: change.lock } : rest);
      return this.pushRoster();
    }
    if (upload) {
      const now = Date.now();
      const open = await this.ctx.storage.list({ prefix: 'jamUp:' });
      const spent = [...open].filter(([, t]) => now > t.until).map(([k]) => k);
      if (spent.length) await this.ctx.storage.delete(spent.slice(0, 128)); // the most one delete takes
      if ([...open.values()].filter((t) => t.id === me.id && now <= t.until).length >= JAM.TICKETS) return fail(`You have ${JAM.TICKETS} uploads going: wait for one to finish.`);
      const ticket = crypto.randomUUID();
      // Drive: the member's app PUTs the bytes to Google's resumable session, then says { do: 'uploaded', ticket, file }
      const session = drive && (await startUpload(this, { name: `${change.upload.name || 'take'}.${change.upload.ext}`, size: change.upload.size, type: `audio/${change.upload.ext}` }));
      if (session?.error) return fail(session.error);
      const until = Date.now() + (drive ? Number(this.env.JAM_DRIVE_TICKET_MS) || JAM.DRIVE_TICKET_MS : JAM.TICKET_MS); // JAM_DRIVE_TICKET_MS: tests
      await this.ctx.storage.put(`jamUp:${ticket}`, { ...change.upload, by: me.name, ...(me.byKey && { byKey: me.byKey }), id: me.id, until });
      return this.send(ws, { t: 'jamTicket', req, ticket, ...(session && { drive: session.url }) });
    }
    await this.jamDone(change, me, msg.do === 'new');
  }
  // The member who held a ticket (it may have reconnected since: another id), for jamAdd and jamDone
  ticketOwner(up) { return { id: up.id, name: up.by, ...(up.byKey && { byKey: up.byKey }) }; }
  // A Drive upload finished: the file must be the one announced (a move: the stored take's size), in the room's
  // folder, and not already in the room (a move: jamMove swaps the clip's blob to it, keeping its place).
  // A refused one goes to the Drive's trash, unless a take uses that file.
  async jamUploaded(ws, me, msg) {
    const req = Number.isInteger(msg.req) ? msg.req : undefined;
    const fail = (error) => this.send(ws, { t: 'jamTicket', req, error });
    const key = `jamUp:${String(msg.ticket).slice(0, 40)}`;
    const up = await this.ctx.storage.get(key);
    if (!up?.drive) return fail('That upload ticket was used, or is unknown.');
    await this.ctx.storage.delete(key); // one use
    const file = String(msg.file ?? '');
    const has = (songs) => songs.some((s) => s.tracks.some((t) => t.clips.some((c) => c.blob === file)));
    const refuse = async (error) => { if (!has(this.jamSongs())) await deleteFile(this, file); return fail(error); };
    if (Date.now() > up.until) return refuse('That upload ticket expired.');
    const ok = await verifyUpload(this, file, up.size);
    if (ok.error) return refuse(ok.error);
    // a move: the very bytes stored (anyone may move a take, so nobody may swap it for other audio); ~60 ms of CPU for 50 MB
    if (up.move) {
      const md5 = await this.blobMd5(up.blob);
      if (md5 === null) return refuse('That take is gone, or was moved already.'); // deleted, or another move landed first
      if (!ok.md5 || ok.md5 !== md5) return refuse('That upload is not the take it replaces.');
    }
    const songs = this.jamSongs(); // as they are now; no await from here to jamAdd, so one file can't land twice
    if (has(songs)) return fail('That file is already in the room.');
    // a move (a stored take to the Drive): its clip now plays the file and its rows go (jamDone's freed)
    const change = up.move ? jamMove(songs, up, file, { locks: jamLocksOf(this.members()) }) : jamAdd(songs, up, file, this.ticketOwner(up), this.jamBudget());
    if (change.error) return refuse(change.error);
    await this.jamDone(change, this.ticketOwner(up));
    this.send(ws, { t: 'jamTicket', req, blob: file });
  }
  // A stored blob's MD5 (hex, as Drive's md5Checksum), a 1 MB row at a time; null: no rows (gone)
  async blobMd5(blob) {
    const d = new crypto.DigestStream('MD5'), w = d.getWriter();
    let n = 0;
    for (let row; (row = this.sql('SELECT data FROM jam_chunks WHERE blob = ? AND n = ?', blob, n)[0]); n++) await w.write(new Uint8Array(row.data));
    if (!n) return null;
    await w.close();
    return [...new Uint8Array(await d.digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Store a change and tell everyone: the song (or that it's gone), then the list.
  async jamDone({ song, removed, freed = [], trash = [] }, me, created) {
    if (removed) this.sql('DELETE FROM jam_songs WHERE id = ?', removed);
    else this.sql('INSERT OR REPLACE INTO jam_songs VALUES (?, ?)', song.id, JSON.stringify(song));
    for (const blob of freed) this.sql('DELETE FROM jam_chunks WHERE blob = ?', blob);
    const all = this.members();
    const out = { t: 'jamSong', song: song ?? { id: removed, deleted: true }, from: me.id, ...(created && { created }) };
    all.forEach((m) => this.send(m.ws, out));
    const list = { t: 'jams', jams: jamList(this.jamSongs()) };
    all.forEach((m) => this.send(m.ws, list));
    // Drive files go to its trash (30 days to restore) after this message (driveTrash)
    if (trash.length) await this.ctx.storage.put('driveTrash', [...((await this.ctx.storage.get('driveTrash')) ?? []), ...trash]);
  }
  // Trash the deleted takes' Drive files: TRASH_EACH per jam message (a song can have 128; the free plan allows 50
  // subrequests per event), one call each (ids from the room's own takes need no metadata read); the rest wait in
  // storage 'driveTrash' for the next jam messages.
  async driveTrash() {
    const all = (await this.ctx.storage.get('driveTrash')) ?? [];
    if (!all.length) return;
    if (all.length > TRASH_EACH) await this.ctx.storage.put('driveTrash', all.slice(TRASH_EACH));
    else await this.ctx.storage.delete('driveTrash');
    for (const id of all.slice(0, TRASH_EACH)) {
      const r = await deleteFile(this, id, true);
      if (r.error) console.error('jam: a Drive file was not trashed', id, r.error);
    }
  }
  async jamHttp(req, path) {
    const cors = { 'Access-Control-Allow-Origin': '*' }; // the desktop app's page is a file; the ticket or key is the secret
    const no = (status, error) => Response.json({ error }, { status, headers: cors });
    const blob = path.match(/^\/jam\/blob\/([\w-]{1,100})$/)?.[1]; // a stored blob's id, or a Drive file's
    if (blob && req.method === 'GET') {
      const key = new URL(req.url).searchParams.get('key');
      if (!key || !this.members().some((m) => m.jamKey === key)) return no(403, 'Join the room first.');
      const row = (n) => this.sql('SELECT data FROM jam_chunks WHERE blob = ? AND n = ?', blob, n)[0];
      let next = row(0), n = 1;
      if (!next) { // in the room's Google Drive? streamed through from there
        if (!this.jamSongs().some((s) => s.tracks.some((t) => t.clips.some((c) => c.drive && c.blob === blob)))) return no(404, 'That recording is gone.');
        const auth = await accessToken(this);
        return auth.error ? no(502, auth.error) : streamFile(this.env, auth, blob, req.headers.get('Range'));
      }
      const body = new ReadableStream({ pull: (c) => { // one 1 MB row per pull
        if (!next) return c.close();
        c.enqueue(new Uint8Array(next.data));
        next = row(n++);
      } });
      // blob ids are never reused, so a stored copy never goes stale
      return new Response(body, { headers: { ...cors, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'public, max-age=31536000, immutable', ETag: `"${blob}"` } });
    }
    const ticket = path.match(/^\/jam\/([\w-]{1,40})$/)?.[1];
    if (!ticket || req.method !== 'POST') return no(404, 'Not found.');
    const up = await this.ctx.storage.get(`jamUp:${ticket}`);
    if (!up) return no(403, 'That upload ticket was used, or is unknown.');
    if (up.drive) return no(403, 'That upload goes to Google Drive.'); // a Drive ticket skips the room's caps
    await this.ctx.storage.delete(`jamUp:${ticket}`); // one use
    if (Date.now() > up.until) return no(403, 'That upload ticket expired.');
    if (Number(req.headers.get('Content-Length')) > up.size) return no(413, 'Bigger than announced.');
    const me = this.ticketOwner(up);
    this.jamUploading = (this.jamUploading ?? 0) + 1; // join's cleanup waits
    const id = crypto.randomUUID(); // never reused
    const buf = new Uint8Array(JAM.CHUNK);
    let n = 0, fill = 0, got = 0;
    const flush = () => { if (fill) this.sql('INSERT INTO jam_chunks VALUES (?, ?, ?)', id, n++, buf.slice(0, fill).buffer); fill = 0; };
    try {
      // rows are written as they come, unlisted (no song names this blob) until jamDone; any failure deletes them
      for (const reader = req.body?.getReader(); reader;) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((got += value.length) > up.size) throw { status: 413, error: 'Bigger than announced.' };
        for (let at = 0; at < value.length;) {
          const k = Math.min(value.length - at, JAM.CHUNK - fill);
          buf.set(value.subarray(at, at + k), fill);
          fill += k;
          at += k;
          if (fill === JAM.CHUNK) flush();
        }
      }
      flush();
      if (got !== up.size) throw { status: 400, error: 'The upload was cut short, or not the size announced.' };
      const change = jamAdd(this.jamSongs(), up, id, me, this.jamBudget()); // the songs as they are now
      if (change.error) throw { status: 409, error: change.error };
      await this.jamDone(change, me);
      return Response.json({ blob: id }, { headers: cors });
    } catch (e) {
      try { this.sql('DELETE FROM jam_chunks WHERE blob = ?', id); } catch {}
      if (e.status) return no(e.status, e.error);
      console.error('jam upload failed', e); // e.g. SQLITE_FULL: the account's storage is used up
      return no(507, 'The room is full: delete a song or some takes, then try again.');
    } finally {
      this.jamUploading--;
    }
  }

  async newAdmin() {
    const key = crypto.randomUUID();
    this.sql('INSERT INTO admins VALUES (?)', await sha(key));
    return key;
  }

  async admin(ws, me, msg) {
    const tell = (text) => this.send(ws, { t: 'notice', text });
    const all = (m) => this.members().forEach((x) => this.send(x.ws, m));
    const target = this.members().find((m) => m.id === msg.id);
    if (msg.do === 'claim') { // a room made before admins existed: its first claimer
      if (this.sql('SELECT 1 FROM admins LIMIT 1').length) return tell('This room already has an admin.');
      msg = { do: 'admin', id: me.id };
      me = { ...me, admin: true };
    }
    const self = msg.do === 'admin' && msg.id === me.id; // only through claim
    const error = self ? null : adminError(me, msg, target) ?? (msg.do === 'ban' && target.ip === me.ip ? 'They share your internet connection: kick them instead.' : null);
    if (error) return tell(error);
    const { ws: tws, ...them } = target ?? {};
    switch (msg.do) {
      case 'kick': case 'ban':
        if (msg.do === 'ban') this.sql('INSERT OR IGNORE INTO bans VALUES (?)', them.ip);
        tws.serializeAttachment({ ip: them.ip }); // out of the roster now, not when the close lands
        this.reject(tws, `${me.name} removed you from the room.`);
        this.pushRoster(tws);
        return all({ t: 'notice', text: `${me.name} ${msg.do === 'ban' ? 'banned' : 'removed'} ${them.name}.` });
      case 'unban':
        this.sql('DELETE FROM bans');
        return tell('Everyone banned can join again.');
      case 'admin': case 'unadmin': {
        if (them.keyHash) this.sql('DELETE FROM admins WHERE hash = ?', them.keyHash);
        const key = msg.do === 'admin' ? await this.newAdmin() : null;
        tws.serializeAttachment({ ...them, admin: !!key, keyHash: key && await sha(key) });
        if (key) this.send(tws, { t: 'key', key });
        this.pushRoster();
        return all({ t: 'notice', text: `${them.name} ${key ? 'is now an admin' : 'is no longer an admin'}.` });
      }
      case 'newchannel': case 'deletechannel': {
        const change = channelChange(await this.channels(), msg);
        if (change.error) return tell(change.error);
        await this.ctx.storage.put('channels', change.channels);
        if (msg.do === 'deletechannel') this.sql('DELETE FROM chat WHERE channel = ?', change.name);
        all({ t: 'channels', channels: change.channels });
        return all({ t: 'notice', text: `${me.name} ${msg.do === 'newchannel' ? 'added' : 'deleted'} #${change.name}.` });
      }
      case 'password': {
        const password = String(msg.password ?? '');
        if (!password) return tell('The new password is empty.');
        await this.ctx.storage.put('password', await sha(`${this.ctx.id}:${password}`));
        return tell('Password changed. People here stay; new joins need the new one.');
      }
      case 'newvoice': case 'deletevoice': {
        const change = channelChange(await this.voiceChannels(), msg);
        if (change.error) return tell(change.error);
        await this.ctx.storage.put('voiceChannels', change.channels);
        // people in a deleted channel are out of voice; their apps leave the call on voiceChannels
        for (const { ws: mws, ...m } of this.members()) if (m.voice === change.name) mws.serializeAttachment({ ...m, voice: false });
        all({ t: 'voiceChannels', voiceChannels: change.channels });
        if (msg.do === 'deletevoice') this.pushRoster();
        return all({ t: 'notice', text: `${me.name} ${msg.do === 'newvoice' ? 'added' : 'deleted'} 🔊 ${change.name}.` });
      }
    }
    tell('Unknown command.');
  }

  // Short-lived Cloudflare TURN logins, for calls that can't connect directly. Without the secrets, calls use STUN only.
  async ice() {
    if (!this.env.TURN_KEY_ID || !this.env.TURN_KEY_API_TOKEN) return undefined;
    try {
      const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${this.env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 }), // a day: new calls after that fall back to STUN until the next join
      });
      if (res.ok) return (await res.json()).iceServers;
      console.error('TURN credentials failed', res.status, await res.text());
    } catch (e) {
      console.error('TURN credentials failed', e);
    }
  }

  webSocketClose(ws) {
    try { ws.close(1000); } catch {} // answer the close, or the app waits ~10 s for it before reconnecting
    const { id } = ws.deserializeAttachment() ?? {};
    if (!id) return;
    this.sql('DELETE FROM pics WHERE id = ?', id);
    this.sql('DELETE FROM profiles WHERE id = ?', id);
    this.pushRoster(ws);
  }

  driveLinked(...args) { return driveLinked(this, ...args); } // drive: the OAuth callback, by RPC from the Worker
  voiceCount() { return this.members().filter((m) => m.voice).length; }
  // On the registry object only:
  async note(room) { await this.ctx.storage.put(`room:${room}`, 1); }
  async inVoice() {
    let n = 0;
    for (const key of (await this.ctx.storage.list({ prefix: 'room:' })).keys()) {
      const here = await this.env.ROOMS.get(this.env.ROOMS.idFromName(key.slice(5))).voiceCount();
      if (here) n += here; else await this.ctx.storage.delete(key); // empty now; noted again at its next voice join
    }
    return n;
  }
  webSocketError(ws) { this.webSocketClose(ws); }
}
