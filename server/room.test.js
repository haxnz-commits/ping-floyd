// Runs the room server locally (wrangler's workerd) and checks it the way the app uses it.
const test = require('node:test');
const assert = require('node:assert');
const { unstable_dev } = require('wrangler');
const WS = require('ws'); // the built-in WebSocket can't set headers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// the next notice matching re (others, e.g. "alice added #x", are skipped)
const noticeLike = async (c, re) => { let text; do text = (await c.next('notice')).text; while (!re.test(text)); return text; };

let worker;
test.before(async () => {
  worker = await unstable_dev('worker.js', {
    config: 'wrangler.toml', ip: '127.0.0.1', persist: false, logLevel: 'error',
    vars: { JAM_ROOM_MAX: String(3 * 2 ** 20) }, // a small jam cap, to reach it
    experimental: { disableExperimentalWarning: true },
  });
});
test.after(() => worker?.stop());

// A member of a room: next(type) resolves with the next message of that type.
// ip: as if from that address (Cloudflare's CF-Connecting-IP), for bans
function client(room, { ip, port = worker.port } = {}) {
  const url = `ws://127.0.0.1:${port}/room/${room}`;
  const ws = ip ? new WS(url, { headers: { 'CF-Connecting-IP': ip } }) : new WebSocket(url);
  const inbox = [];
  const waiters = [];
  ws.onmessage = ({ data }) => {
    const msg = data === 'pong' ? { t: 'pong' } : JSON.parse(data);
    const i = waiters.findIndex((w) => w.t === msg.t);
    if (i >= 0) waiters.splice(i, 1)[0].res(msg); else inbox.push(msg);
  };
  const closed = new Promise((res) => { ws.onclose = res; });
  const next = (t) => {
    const i = inbox.findIndex((m) => m.t === t);
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
    return new Promise((res) => waiters.push({ t, res }));
  };
  const opened = new Promise((res) => { ws.onopen = res; });
  const send = async (m) => { await opened; ws.send(typeof m === 'string' ? m : JSON.stringify(m)); };
  return { ws, next, closed, send, join: (name, password, key) => send({ t: 'join', name, password, key }) };
}

test('first join sets the password; members, signaling, chat history, roster on leave, ping', async () => {
  const blank = client('band');
  await blank.join('eve', '');
  assert.match((await blank.next('error')).msg, /first person into a new room picks it/);

  const a = client('band');
  await a.join('alice', 'pw');
  const wa = await a.next('welcome');
  assert.deepEqual(wa.channels, ['general', 'random']);
  assert.equal(wa.iceServers, undefined); // no TURN secrets set

  const bad = client('band');
  await bad.join('mallory', 'nope');
  assert.equal((await bad.next('error')).msg, 'Wrong password');
  await bad.closed;

  const b = client('band');
  await b.join('bob', 'pw');
  const wb = await b.next('welcome');
  assert.notEqual(wa.id, wb.id);
  assert.deepEqual((await b.next('members')).members.map((m) => m.name), ['alice', 'bob']);

  a.send({ t: 'signal', to: wb.id, data: { description: 'offer' } });
  assert.deepEqual(await b.next('signal'), { t: 'signal', from: wa.id, data: { description: 'offer' } });

  a.send({ t: 'chat', channel: 'general', text: 'hello' });
  a.send({ t: 'chat', channel: 'nope', text: 'dropped' });
  assert.equal((await b.next('chat')).msg.text, 'hello');

  b.send({ t: 'voice', joined: true });
  let roster; // alice also has the rosters from her own and bob's joins queued
  do roster = (await a.next('members')).members; while (!roster.find((m) => m.name === 'bob')?.voice);

  b.send('ping');
  await b.next('pong');

  b.ws.close();
  assert.deepEqual((await a.next('members')).members.map((m) => m.name), ['alice']);

  const c = client('band');
  await c.join('carol', 'pw');
  assert.deepEqual((await c.next('welcome')).history.general.map((m) => m.text), ['hello']);
  a.ws.close(); c.ws.close();
});

test('a picture preview is kept with its message (valid JPEG data: URLs only), on the newest 20 per channel', async () => {
  const a = client('pics');
  await a.join('alice', 'pw');
  await a.next('welcome');
  const jpeg = 'data:image/jpeg;base64,/9j/4AAQ';
  a.send({ t: 'chat', channel: 'general', text: 'bad', image: 'data:text/html;base64,PHA+', w: 5, h: 5 });
  assert.equal((await a.next('chat')).msg.image, undefined);
  a.send({ t: 'chat', channel: 'general', text: 'huge', image: jpeg + 'A'.repeat(100000) });
  assert.equal((await a.next('chat')).msg.image, undefined);
  for (let i = 0; i < 21; i++) { a.send({ t: 'chat', channel: 'general', text: `pic ${i}`, image: jpeg, w: 9999, h: 3 }); await sleep(300); } // under the rate limit
  let last;
  for (let i = 0; i < 21; i++) last = (await a.next('chat')).msg;
  assert.deepEqual([last.image, last.w, last.h], [jpeg, 800, 3]);
  const b = client('pics');
  await b.join('bob', 'pw');
  const pics = (await b.next('welcome')).history.general.filter((m) => m.text.startsWith('pic '));
  assert.deepEqual(pics.map((m) => !!m.image), [false, ...Array(20).fill(true)]); // the oldest lost its preview, kept its text
  a.ws.close(); b.ws.close();
});

test('the password lockout key: an IPv4 address, or an IPv6 /64', async () => {
  const { lockoutKey } = await import('./ip.js');
  assert.equal(lockoutKey('203.0.113.7'), '203.0.113.7');
  assert.equal(lockoutKey('2001:db8:aa:bb:1:2:3:4'), '2001:db8:aa:bb::/64');
  assert.equal(lockoutKey('2001:db8:aa:bb::9'), '2001:db8:aa:bb::/64'); // same /64, another address
  assert.equal(lockoutKey('2001:DB8::1'), '2001:db8:0:0::/64');
  assert.equal(lockoutKey('::1'), '0:0:0:0::/64');
  assert.equal(lockoutKey('local'), 'local');
});

test('admins: the maker of a room; kick, admin, channels, password, claim; others are refused', async () => {
  const a = client('adm');
  await a.join('alice', 'pw');
  const wa = await a.next('welcome');
  assert.match(wa.key, /^[0-9a-f-]{36}$/);
  const b = client('adm');
  await b.join('bob', 'pw');
  const wb = await b.next('welcome');
  assert.equal(wb.key, undefined);
  let roster;
  do roster = (await a.next('members')).members; while (roster.length < 2);
  assert.deepEqual(roster.map((m) => [m.name, m.admin]), [['alice', true], ['bob', false]]);

  b.send({ t: 'admin', do: 'kick', id: wa.id });
  assert.equal((await b.next('notice')).text, 'Only room admins can do that.');
  b.send({ t: 'admin', do: 'claim' });
  assert.equal((await b.next('notice')).text, 'This room already has an admin.');

  a.send({ t: 'admin', do: 'newchannel', name: '#Movie Night' });
  assert.deepEqual((await b.next('channels')).channels, ['general', 'random', 'movie-night']);
  b.send({ t: 'chat', channel: 'movie-night', text: 'popcorn' });
  assert.equal((await a.next('chat')).msg.channel, 'movie-night');
  a.send({ t: 'admin', do: 'deletechannel', name: 'random' });
  assert.deepEqual((await b.next('channels')).channels, ['general', 'movie-night']);

  a.send({ t: 'admin', do: 'admin', id: wb.id });
  const { key } = await b.next('key');
  a.send({ t: 'admin', do: 'kick', id: wb.id });
  await noticeLike(a, /bob is now an admin/);
  await noticeLike(a, /Admins can't be removed/);
  a.send({ t: 'admin', do: 'unadmin', id: wb.id });
  await noticeLike(a, /no longer an admin/);
  a.send({ t: 'admin', do: 'kick', id: wb.id });
  assert.equal((await b.next('error')).msg, 'alice removed you from the room.');
  await b.closed;

  // bob's old key no longer works; alice's does
  const b2 = client('adm');
  await b2.join('bob', 'pw', key);
  await b2.next('welcome');
  do roster = (await b2.next('members')).members; while (!roster.some((m) => m.name === 'bob'));
  assert.equal(roster.find((m) => m.name === 'bob').admin, false);

  a.send({ t: 'admin', do: 'password', password: 'new' });
  await noticeLike(a, /Password changed/);
  const old = client('adm');
  await old.join('carol', 'pw');
  assert.equal((await old.next('error')).msg, 'Wrong password');
  a.ws.close(); b2.ws.close();
  const a2 = client('adm');
  await a2.join('alice', 'new', wa.key);
  const back = await a2.next('welcome');
  assert.deepEqual(back.channels, ['general', 'movie-night']);
  do roster = (await a2.next('members')).members; while (!roster.some((m) => m.id === back.id));
  assert.equal(roster.find((m) => m.id === back.id).admin, true);
  a2.ws.close();
});

test('ban keeps that address out until unban; not yourself or your own connection', async () => {
  const a = client('bans', { ip: '203.0.113.1' });
  await a.join('alice', 'pw');
  await a.next('welcome');
  const m = client('bans', { ip: '198.51.100.7' });
  await m.join('mallory', 'pw');
  const wm = await m.next('welcome');
  const housemate = client('bans', { ip: '203.0.113.1' });
  await housemate.join('hal', 'pw');
  const wh = await housemate.next('welcome');
  a.send({ t: 'admin', do: 'ban', id: wh.id });
  assert.match((await a.next('notice')).text, /share your internet connection/);
  a.send({ t: 'admin', do: 'ban', id: wm.id });
  assert.equal((await m.next('error')).msg, 'alice removed you from the room.');
  const again = client('bans', { ip: '198.51.100.7' });
  await again.join('mallory', 'pw');
  assert.equal((await again.next('error')).msg, 'You are banned from this room.');
  a.send({ t: 'admin', do: 'unban' });
  await noticeLike(a, /Everyone banned can join again/);
  const back = client('bans', { ip: '198.51.100.7' });
  await back.join('mallory', 'pw');
  assert.equal((await back.next('welcome')).t, 'welcome');
  a.ws.close(); housemate.ws.close(); back.ws.close();
});

test('message ids, reactions, replies, edits, deletes (own, or an admin), pins', async () => {
  const a = client('msgs'); // the room's maker: admin
  await a.join('alice', 'pw');
  await a.next('welcome');
  const b = client('msgs');
  await b.join('bob', 'pw');
  await b.next('welcome');
  const chat = async () => (await Promise.all([a.next('chat'), b.next('chat')]))[0].msg;
  const update = async () => (await Promise.all([a.next('update'), b.next('update')]))[0].msg; // both see each change

  a.send({ t: 'chat', channel: 'general', text: 'one' });
  const one = await chat();
  b.send({ t: 'chat', channel: 'general', text: 'two', reply: { id: one.id, name: 'alice', text: 'x'.repeat(500) } });
  const two = await chat();
  assert.deepEqual([two.id - one.id, two.reply.id, two.reply.name, two.reply.text.length], [1, one.id, 'alice', 100]);

  b.send({ t: 'react', channel: 'general', id: one.id, emoji: '🔥' });
  assert.deepEqual((await update()).reactions, { '🔥': ['bob'] });
  b.send({ t: 'react', channel: 'general', id: one.id, emoji: '🔥' });
  assert.deepEqual((await update()).reactions, {});
  b.send({ t: 'react', channel: 'random', id: one.id, emoji: '🔥' }); // the wrong channel
  assert.equal((await b.next('notice')).text, 'That message is gone.');

  b.send({ t: 'edit', channel: 'general', id: one.id, text: 'mine' });
  assert.match((await b.next('notice')).text, /only edit your own/);
  b.send({ t: 'delete', channel: 'general', id: one.id });
  assert.match((await b.next('notice')).text, /only delete your own/);
  b.send({ t: 'edit', channel: 'general', id: two.id, text: 'two!' });
  assert.deepEqual([await update()].map((m) => [m.text, m.edited, m.reply.id]), [['two!', true, one.id]]);

  b.send({ t: 'pin', channel: 'general', id: one.id, pinned: true });
  assert.equal((await update()).pinned, true);
  a.send({ t: 'delete', channel: 'general', id: two.id }); // bob's: alice is an admin
  assert.deepEqual(await update(), { id: two.id, channel: 'general', deleted: true });

  // a later join gets the edits but not the deleted message; the pins come on request
  const c = client('msgs');
  await c.join('carol', 'pw');
  const wc = await c.next('welcome');
  assert.deepEqual(wc.history.general.map((m) => [m.id, m.text, !!m.pinned]), [[one.id, 'one', true]]);
  c.send({ t: 'pins', channel: 'general' });
  assert.deepEqual((await c.next('pins')).msgs.map((m) => m.id), [one.id]);
  a.send({ t: 'chat', channel: 'general', text: 'three' });
  assert.equal((await chat()).id, two.id + 1); // the deleted id isn't reused
  c.ws.close(); a.ws.close(); b.ws.close();
});

test('message changes are rate limited per address', async () => {
  const a = client('slow');
  await a.join('alice', 'pw');
  await a.next('welcome');
  a.send({ t: 'chat', channel: 'general', text: 'hi' });
  const { id } = (await a.next('chat')).msg;
  for (let i = 0; i < 11; i++) a.send({ t: 'react', channel: 'general', id, emoji: '👍' });
  assert.equal((await a.next('notice')).text, 'Slow down: too many changes at once.');
  a.ws.close();
});

test('chat is rate limited per address', async () => {
  const a = client('flood');
  await a.join('alice', 'pw');
  await a.next('welcome');
  for (let i = 0; i < 11; i++) a.send({ t: 'chat', channel: 'general', text: `m${i}` });
  assert.equal((await a.next('notice')).text, 'Slow down: too many messages at once.');
  a.ws.close();
});

test('a room nobody joins for its idle time is deleted (chat and password)', async () => {
  const idle = await unstable_dev('worker.js', {
    config: 'wrangler.toml', ip: '127.0.0.1', persist: false, logLevel: 'error', vars: { ROOM_IDLE_MS: '1000' },
    experimental: { disableExperimentalWarning: true },
  });
  try {
    const a = client('old', { port: idle.port });
    await a.join('alice', 'pw');
    await a.next('welcome');
    a.send({ t: 'chat', channel: 'general', text: 'remember me' });
    await a.next('chat');
    a.ws.close();
    await sleep(3000);
    const b = client('old', { port: idle.port });
    await b.join('bob', 'another'); // a new room again: the first join picks the password
    const wb = await b.next('welcome');
    assert.deepEqual(wb.history.general, []);
    assert.ok(wb.key);
    b.ws.close();
  } finally {
    await idle.stop();
  }
});

test('rooms are separate', async () => {
  const a = client('one');
  await a.join('alice', 'pw1');
  await a.next('welcome');
  a.send({ t: 'chat', channel: 'general', text: 'only in one' });
  await a.next('chat');
  const b = client('two');
  await b.join('bob', 'pw2');
  assert.deepEqual((await b.next('welcome')).history.general, []);
  a.ws.close(); b.ws.close();
});

test('5 wrong passwords lock that address out for a minute, even with the right one', async () => {
  const owner = client('locked');
  await owner.join('owner', 'right');
  await owner.next('welcome');
  for (let i = 0; i < 5; i++) {
    const c = client('locked');
    await c.join('mallory', 'wrong');
    assert.equal((await c.next('error')).msg, 'Wrong password');
  }
  const c = client('locked');
  await c.join('mallory', 'right');
  assert.match((await c.next('error')).msg, /Too many wrong passwords/);
  owner.ws.close();
});

test('oversized and junk messages are dropped without taking the room down', async () => {
  const c = client('junk');
  await c.send('x'.repeat(300 * 1024));
  await c.closed;
  const d = client('junk');
  await d.send('not json');
  await d.send('null');
  await d.join('dan', 'pw');
  assert.ok((await d.next('welcome')).id);
  d.ws.close();
});

test('the web app is served at /, beside /room/<name>; other paths are 404', async () => {
  const url = (p) => `http://127.0.0.1:${worker.port}${p}`;
  const page = await fetch(url('/'));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>Ping Floyd<\/title>/);
  assert.equal((await fetch(url('/manifest.webmanifest'))).status, 200);
  assert.equal((await fetch(url('/nope'))).status, 404);
  assert.equal((await fetch(url('/room/Bad_Name'))).status, 404);
  assert.equal((await fetch(url('/room/ok'))).status, 426);
});

test('/update/<file> redirects to that file of the latest GitHub release; only plain file names', async () => {
  const at = (p) => fetch(`http://127.0.0.1:${worker.port}${p}`, { redirect: 'manual' });
  for (const file of ['latest.yml', 'PingFloyd-0.2.33-win-x64.exe.blockmap']) {
    const res = await at(`/update/${file}`);
    assert.equal(res.status, 302, file);
    assert.equal(res.headers.get('Location'), `https://github.com/awgibson/ping-floyd/releases/latest/download/${file}`);
  }
  assert.equal((await at('/update/a%2Fb')).status, 404); // not a file name
  assert.equal((await at('/update/')).status, 404);
});

test('GIF search: members only, no key = a clear error; with a key: KLIPY results trimmed, cached, rationed', async () => {
  const stranger = client('gifs');
  await stranger.send({ t: 'gifs', q: 'cat' }); // not joined: ignored (it would be a join attempt)
  const a = client('gifs');
  await a.join('alice', 'pw');
  await a.next('welcome');
  a.send({ t: 'gifs', q: 'cat' });
  const none = await a.next('gifs');
  assert.equal(none.q, 'cat');
  assert.match(none.error, /isn't set up/);
  a.ws.close(); stranger.ws.close();

  // a fake KLIPY (its Tenor-style v2 API): one result, one ad-like entry without media, counting calls
  const http = require('node:http');
  const calls = [];
  const fake = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    calls.push(`${u.pathname} ${u.searchParams.get('q') ?? ''} key=${u.searchParams.get('key')}${u.searchParams.has('pos') ? ` pos=${u.searchParams.get('pos')}` : ''}`);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ results: [
      { id: '1', content_description: 'a cat', media_formats: {
        tinygif: { url: 'https://static.klipy.com/ii/abc/tiny.gif', dims: [120, 90] },
        mediumgif: { url: 'https://static.klipy.com/ii/abc/medium.gif', dims: [320, 240] } } },
      { id: 'ad', type: 'ad' },
    ], next: '1' }));
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const keyed = await unstable_dev('worker.js', {
    config: 'wrangler.toml', ip: '127.0.0.1', persist: false, logLevel: 'error',
    vars: { KLIPY_API_KEY: 'k123', KLIPY_API: `http://127.0.0.1:${fake.address().port}/v2` },
    experimental: { disableExperimentalWarning: true },
  });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${keyed.port}/room/gifs`);
    const inbox = [];
    let wake;
    ws.onmessage = ({ data }) => { inbox.push(JSON.parse(data)); wake?.(); };
    const next = async (t) => { for (;;) { const i = inbox.findIndex((m) => m.t === t); if (i >= 0) return inbox.splice(i, 1)[0]; await new Promise((r) => { wake = r; }); } };
    await new Promise((r) => { ws.onopen = r; });
    ws.send(JSON.stringify({ t: 'join', name: 'bob', password: 'pw' }));
    await next('welcome');
    ws.send(JSON.stringify({ t: 'gifs', q: '' }));
    const trending = await next('gifs');
    assert.deepEqual(trending.results, [{ title: 'a cat', preview: 'https://static.klipy.com/ii/abc/tiny.gif',
      url: 'https://static.klipy.com/ii/abc/medium.gif', w: 320, h: 240 }]);
    assert.equal(trending.next, '1'); // where More GIFs continues
    ws.send(JSON.stringify({ t: 'gifs', q: '  Cat ' }));
    assert.equal((await next('gifs')).q, 'cat');
    ws.send(JSON.stringify({ t: 'gifs', q: 'cat' })); // cached: no new call
    await next('gifs');
    ws.send(JSON.stringify({ t: 'gifs', q: 'cat', pos: '1' })); // More GIFs: the next page, its own cache entry
    assert.equal((await next('gifs')).pos, '1');
    assert.deepEqual(calls, ['/v2/featured  key=k123', '/v2/search cat key=k123', '/v2/search cat key=k123 pos=1']);
    for (let i = 0; i < 12; i++) ws.send(JSON.stringify({ t: 'gifs', q: `q${i}` }));
    const answers = [];
    for (let i = 0; i < 12; i++) answers.push(await next('gifs'));
    assert.ok(answers.some((m) => /Slow down/.test(m.error ?? '')), 'rationed per member');
    assert.ok(calls.length <= 10, `${calls.length} calls to KLIPY in a minute`);
    ws.close();
  } finally {
    await keyed.stop();
    fake.close();
  }
});

test('profile pictures go to the room and later joiners, and go when their owner leaves; /busy counts people in voice', async () => {
  const pic = 'data:image/jpeg;base64,/9j/AA==';
  const busy = async () => (await (await fetch(`http://127.0.0.1:${worker.port}/busy`)).json()).inVoice;
  const until = async (ok) => { for (let i = 0; i < 50; i++) { if (await ok()) return; await sleep(100); } assert.fail('timed out'); };
  const before = await busy(); // other tests' members may still be in voice

  const a = client('pics');
  await a.join('alice', 'pw');
  const wa = await a.next('welcome');
  assert.deepEqual(wa.pics, {});
  a.send({ t: 'avatar', pic: 'https://example.com/me.png' }); // not a JPEG data: URL: ignored
  a.send({ t: 'avatar', pic });
  assert.deepEqual(await a.next('avatar'), { t: 'avatar', id: wa.id, pic });

  const b = client('pics');
  await b.join('bob', 'pw');
  assert.deepEqual((await b.next('welcome')).pics, { [wa.id]: pic });

  a.send({ t: 'voice', joined: true });
  await until(async () => (await busy()) === before + 1);
  a.ws.close();
  await until(async () => (await busy()) === before);

  const c = client('pics');
  await c.join('carol', 'pw');
  assert.deepEqual((await c.next('welcome')).pics, {});
  b.ws.close();
  c.ws.close();
});

test('direct messages reach only the two of them and are never stored; strangers and floods are refused', async () => {
  const [a, b, c] = [client('dms'), client('dms'), client('dms')];
  await a.join('alice', 'pw');
  const wa = await a.next('welcome');
  await b.join('bob', 'pw');
  const wb = await b.next('welcome');
  await c.join('carol', 'pw');
  await c.next('welcome');
  a.send({ t: 'dm', to: wb.id, text: '  psst  ' });
  const got = await b.next('dm');
  assert.deepEqual(await a.next('dm'), got); // the sender gets the accepted copy
  assert.deepEqual([got.msg.from, got.msg.to, got.msg.name, got.msg.text], [wa.id, wb.id, 'alice', 'psst']);
  a.send({ t: 'dm', to: wa.id, text: 'to myself' }); // ignored
  a.send({ t: 'dm', to: 999, text: 'hello?' });
  assert.match((await a.next('notice')).text, /aren't in the room/);
  a.send({ t: 'chat', channel: 'general', text: 'public' });
  await c.next('chat');
  const d = client('dms');
  await d.join('dave', 'pw');
  const wd = await d.next('welcome');
  assert.deepEqual(wd.history.general.map((m) => m.text), ['public']);
  assert.doesNotMatch(JSON.stringify(wd), /psst/);
  for (let i = 0; i < 10; i++) a.send({ t: 'dm', to: wb.id, text: `m${i}` });
  assert.equal(await noticeLike(a, /Slow down/), 'Slow down: too many messages at once.');
  const seen = [];
  for (let i = 0; i < 9; i++) seen.push((await b.next('dm')).msg.text); // psst + 9 more fit in the 10 per 2 s
  assert.deepEqual(seen, ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8']);
  c.send('ping');
  await c.next('pong');
  assert.equal((await Promise.race([c.next('dm'), sleep(300)])), undefined, 'carol saw no DM');
  [a, b, c, d].forEach((x) => x.ws.close());
});

test('rename: trimmed, unique (case aside), rate limited per address; the roster and a notice tell everyone', async () => {
  const a = client('names', { ip: '203.0.113.5' });
  await a.join('alice', 'pw');
  await a.next('welcome');
  const b = client('names', { ip: '198.51.100.9' });
  await b.join('bob', 'pw');
  await b.next('welcome');
  a.send({ t: 'rename', name: '   ' });
  assert.match(await noticeLike(a, /character/), /at least one character/);
  a.send({ t: 'rename', name: 'BOB' });
  assert.match(await noticeLike(a, /already/), /Someone here is already called BOB/);
  a.send({ t: 'rename', name: ' Alicia ' });
  let roster;
  do roster = (await b.next('members')).members; while (roster[0].name === 'alice');
  assert.deepEqual(roster.map((m) => m.name), ['Alicia', 'bob']);
  assert.equal(await noticeLike(b, /is now/), 'alice is now Alicia.');
  a.send({ t: 'rename', name: 'Al' });
  assert.match(await noticeLike(a, /Wait/), /Wait a few seconds/);
  b.send({ t: 'rename', name: 'Bobby' }); // another address: its own limit
  assert.equal(await noticeLike(a, /bob is now/), 'bob is now Bobby.');
  // the new name is in the socket's attachment: it survives the room sleeping, and a later joiner sees it
  const c = client('names', { ip: '203.0.113.5' }); // alice's address: a new socket shares her limit
  await c.join('carol', 'pw');
  await c.next('welcome');
  assert.deepEqual((await c.next('members')).members.map((m) => m.name), ['Alicia', 'Bobby', 'carol']);
  c.send({ t: 'rename', name: 'Cee' });
  assert.match(await noticeLike(c, /Wait/), /Wait a few seconds/);
  a.ws.close(); b.ws.close(); c.ws.close();
});

test('profiles are checked, go to the room and later joiners, go when their owner leaves, one change per 2 s per address', async () => {
  const a = client('profiles');
  await a.join('alice', 'pw');
  const wa = await a.next('welcome');
  assert.deepEqual(wa.profiles, {});
  a.send({ t: 'profile', profile: 'teal' }); // not an object: ignored, and not counted against the rate
  a.send({ t: 'profile', profile: { color: 'teal', font: 'comic', about: ' bass\u0000 ', pronouns: 'x' } });
  const profile = { color: 'teal', about: 'bass' };
  assert.deepEqual(await a.next('profile'), { t: 'profile', id: wa.id, profile });

  const b = client('profiles');
  await b.join('bob', 'pw');
  const wb = await b.next('welcome');
  assert.deepEqual(wb.profiles, { [wa.id]: profile });
  b.send({ t: 'profile', profile: { color: 'gold' } }); // same address within 2 s, but bob's first: taken
  assert.deepEqual(await a.next('profile'), { t: 'profile', id: wb.id, profile: { color: 'gold' } });
  await b.next('profile');
  a.send({ t: 'profile', profile: { color: 'red' } }); // within 2 s of the last: dropped
  a.send({ t: 'chat', channel: 'general', text: 'after' });
  await b.next('chat');
  assert.equal(await Promise.race([b.next('profile'), sleep(300).then(() => 'none')]), 'none');

  a.ws.close();
  await b.next('members');
  const c = client('profiles');
  await c.join('carol', 'pw');
  assert.deepEqual((await c.next('welcome')).profiles, { [wb.id]: { color: 'gold' } }); // alice's went with her
  b.ws.close();
  c.ws.close();
});

test('typing is relayed to the others (one per member per 2 s, known channels only); search: every channel, newest first, escaped, rationed', async () => {
  const quiet = (c, t) => Promise.race([c.next(t).then(() => t), sleep(300).then(() => 'none')]);
  const a = client('finder', { ip: '203.0.113.50' });
  await a.join('alice', 'pw');
  const wa = await a.next('welcome');
  const b = client('finder', { ip: '203.0.113.51' });
  await b.join('bob', 'pw');
  await b.next('welcome');
  a.send({ t: 'typing', channel: 'general' });
  assert.deepEqual(await b.next('typing'), { t: 'typing', id: wa.id, channel: 'general' });
  a.send({ t: 'typing', channel: 'general' }); // too soon
  a.send({ t: 'typing', channel: 'nope' });
  assert.equal(await quiet(b, 'typing'), 'none');
  assert.equal(await quiet(a, 'typing'), 'none'); // not back to the typer

  for (const [channel, text] of [['general', 'Hello World'], ['random', 'hello again'], ['general', '100% sure'], ['general', 'a_b'], ['general', 'axb']]) {
    a.send({ t: 'chat', channel, text, image: 'data:image/jpeg;base64,/9j/' });
    await a.next('chat');
  }
  b.send({ t: 'search', q: ' HELLO ' });
  const found = await b.next('search');
  assert.equal(found.q, 'HELLO');
  assert.deepEqual(found.results.map((r) => [r.channel, r.name, r.text]), [['random', 'alice', 'hello again'], ['general', 'alice', 'Hello World']]);
  assert.ok(found.results.every((r) => r.ts > 0 && !('image' in r)));
  b.send({ t: 'search', q: '0%' }); // % and _ are text, not LIKE wildcards
  assert.deepEqual((await b.next('search')).results.map((r) => r.text), ['100% sure']);
  b.send({ t: 'search', q: 'a_b' });
  assert.deepEqual((await b.next('search')).results.map((r) => r.text), ['a_b']);
  const answers = [];
  for (let i = 0; i < 8; i++) { b.send({ t: 'search', q: 'hello' }); answers.push(await b.next('search')); }
  assert.match(answers.at(-1).error ?? '', /Slow down/); // 10 a minute per address
  assert.ok(answers.slice(0, 7).every((m) => m.results));
  b.send({ t: 'search', q: 'x' }); // too short: no answer (last: quiet() leaves a waiter)
  assert.equal(await quiet(b, 'search'), 'none');
  a.ws.close(); b.ws.close();
});

test('soundboard: MyInstants search through a fake (parsed, cached, rationed); anyone edits the board (rationed); plays reach the same voice channel only', async () => {
  const http = require('node:http');
  const calls = [];
  const page = (title, file) => `<div class="instant"><button class="small-button" onclick="play('/media/sounds/${file}', 'loader-1', 'x')"></button>
    <a href="/en/instant/x/" class="instant-link link-secondary">${title}</a></div>`;
  const fake = http.createServer((req, res) => {
    calls.push(`${req.url} ${/Mozilla/.test(req.headers['user-agent'])}`);
    if (req.url.includes('nothing')) { res.statusCode = 404; return res.end('no results'); } // MyInstants' "no results"
    res.end(req.url.startsWith('/en/index/') ? page('VINE BOOM', 'vine-boom.mp3')
      : page('BRUH &amp; co', 'bruh.mp3') + page('Elsewhere', '../x.mp3') + `<div class="instant"><button onclick="play('https://evil.example/a.mp3', 'l', 'x')"></button><a class="instant-link">Evil</a></div>`);
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const dev = await unstable_dev('worker.js', {
    config: 'wrangler.toml', ip: '127.0.0.1', persist: false, logLevel: 'error',
    vars: { MYINSTANTS: `http://127.0.0.1:${fake.address().port}` },
    experimental: { disableExperimentalWarning: true },
  });
  const vine = { name: 'VINE BOOM', url: 'https://www.myinstants.com/media/sounds/vine-boom.mp3' };
  const bruh = { name: 'BRUH & co', url: 'https://www.myinstants.com/media/sounds/bruh.mp3' };
  try {
    const a = client('sb', { port: dev.port });
    await a.join('alice', 'pw');
    assert.deepEqual((await a.next('welcome')).board, []);
    a.send({ t: 'sounds', q: '' });
    assert.deepEqual(await a.next('sounds'), { t: 'sounds', q: '', results: [vine] }); // the top list
    a.send({ t: 'sounds', q: ' Bruh ' });
    assert.deepEqual(await a.next('sounds'), { t: 'sounds', q: 'bruh', results: [bruh] }); // only real sound paths, our URL
    a.send({ t: 'sounds', q: 'bruh' }); // cached
    await a.next('sounds');
    a.send({ t: 'sounds', q: 'nothing' });
    assert.deepEqual((await a.next('sounds')).results, []);
    assert.deepEqual(calls, ['/en/index/us/ true', '/en/search/?name=bruh true', '/en/search/?name=nothing true']);
    for (let i = 0; i < 10; i++) a.send({ t: 'sounds', q: `q${i}` });
    const answers = [];
    for (let i = 0; i < 10; i++) answers.push(await a.next('sounds'));
    assert.ok(answers.some((m) => /Slow down/.test(m.error ?? '')), 'rationed per address');

    const b = client('sb', { port: dev.port });
    await b.join('bob', 'pw');
    await b.next('welcome');
    a.send({ t: 'board', do: 'add', ...vine });
    assert.deepEqual((await b.next('board')).sounds, [vine]);
    a.send({ t: 'board', do: 'add', name: 'evil', url: 'https://evil.example/media/sounds/a.mp3' });
    assert.equal(await noticeLike(a, /MyInstants/), "That isn't a MyInstants sound.");
    a.send({ t: 'board', do: 'add', ...vine });
    assert.match(await noticeLike(a, /already/), /already on the board/);
    b.send({ t: 'board', do: 'add', ...bruh });
    assert.deepEqual((await b.next('board')).sounds, [vine, bruh]);
    b.send({ t: 'board', do: 'remove', ...vine }); // bob removes alice's sound: anyone may
    assert.deepEqual((await b.next('board')).sounds, [bruh]);
    a.send({ t: 'board', do: 'add', ...vine }); // the 6th change in 10 s from one address
    assert.match(await noticeLike(a, /Slow down/), /soundboard/);

    const c = client('sb', { port: dev.port }); // in the room, not in voice
    await c.join('carol', 'pw');
    assert.deepEqual((await c.next('welcome')).board, [bruh]);
    a.send({ t: 'voice', joined: true });
    b.send({ t: 'voice', joined: true });
    let roster;
    do roster = (await c.next('members')).members; while (roster.filter((m) => m.voice).length < 2);
    a.send({ t: 'sound', url: vine.url }); // not on the board (any more): ignored
    a.send({ t: 'sound', url: bruh.url, name: 'ignored: the board has the name' });
    const got = await b.next('sound');
    assert.deepEqual(got, { t: 'sound', from: got.from, ...bruh });
    assert.equal((await a.next('sound')).url, bruh.url); // the sender hears it too
    a.send({ t: 'sound', url: bruh.url });
    assert.equal(await noticeLike(a, /moment/), 'Wait a moment between sounds.');
    c.send({ t: 'sound', url: bruh.url }); // not in voice: ignored
    assert.equal(await Promise.race([c.next('sound'), sleep(500).then(() => null)]), null); // and carol hears nothing
    a.ws.close(); b.ws.close(); c.ws.close();
  } finally {
    await dev.stop();
    fake.close();
  }
});

test('voice channels: join one (older apps: the first), admins add/delete (members move out), /busy counts every channel', async () => {
  const busy = async () => (await (await fetch(`http://127.0.0.1:${worker.port}/busy`)).json()).inVoice;
  const until = async (ok) => { for (let i = 0; i < 50; i++) { if (await ok()) return; await sleep(100); } assert.fail('timed out'); };
  const before = await busy();
  const a = client('vc');
  await a.join('alice', 'pw');
  const wa = await a.next('welcome');
  assert.deepEqual(wa.voiceChannels, ['lounge']);
  const b = client('vc');
  await b.join('bob', 'pw');
  const wb = await b.next('welcome');
  const voiceOf = async (id, want) => { let r; do r = (await a.next('members')).members; while (r.find((m) => m.id === id)?.voice !== want); };

  b.send({ t: 'admin', do: 'newvoice', name: 'mine' });
  assert.equal((await b.next('notice')).text, 'Only room admins can do that.');
  a.send({ t: 'admin', do: 'newvoice', name: 'Jam Room' });
  assert.deepEqual((await b.next('voiceChannels')).voiceChannels, ['lounge', 'jam-room']);
  a.send({ t: 'voice', joined: true }); // an older app: the first channel
  await voiceOf(wa.id, 'lounge');
  b.send({ t: 'voice', joined: true, channel: 'nope' }); // no such channel: ignored
  b.send({ t: 'voice', joined: true, channel: 'jam-room' });
  await voiceOf(wb.id, 'jam-room');
  await until(async () => (await busy()) === before + 2); // both, in different channels

  a.send({ t: 'admin', do: 'deletevoice', name: 'jam-room' });
  assert.deepEqual((await b.next('voiceChannels')).voiceChannels, ['lounge']);
  await voiceOf(wb.id, false);
  await until(async () => (await busy()) === before + 1);
  a.send({ t: 'admin', do: 'deletevoice', name: 'lounge' });
  assert.equal(await noticeLike(a, /at least one/), 'A room needs at least one voice channel.');
  a.send({ t: 'admin', do: 'newvoice', name: 'late' });
  await b.next('voiceChannels');

  a.ws.close();
  b.ws.close();
  const c = client('vc');
  await c.join('carol', 'pw');
  assert.deepEqual((await c.next('welcome')).voiceChannels, ['lounge', 'late']); // kept in storage
  c.ws.close();
  await until(async () => (await busy()) === before);
});

test('jam room: the timeline doc, upload tickets (size, room full, rate), upload + download with the member key, permissions, the record lock, delete frees the audio', async () => {
  const http = (p, init) => fetch(`http://127.0.0.1:${worker.port}/room/jamr${p}`, init);
  const a = client('jamr');
  await a.join('alice', 'pw'); // made the room: its admin
  const wa = await a.next('welcome');
  assert.deepEqual(wa.jams, []);
  assert.match(wa.jamKey, /^[\w-]{36}$/);
  const b = client('jamr');
  await b.join('bob', 'pw');
  const wb = await b.next('welcome');
  // the next message of a type that passes ok (each change sends the song and the list to everyone, the changer too)
  const until = async (c, t, ok) => { let m; do m = await c.next(t); while (!ok(m)); return m; };

  b.send({ t: 'jam', do: 'new', name: 'Blues', bpm: 90, beats: 3 });
  const made = await a.next('jamSong');
  assert.deepEqual([made.song.name, made.song.bpm, made.song.beats, made.song.by, made.from, made.created], ['Blues', 90, 3, 'bob', wb.id, true]);
  const s = made.song.id;
  assert.deepEqual((await a.next('jams')).jams.map((j) => [j.name, j.trackCount]), [['Blues', 0]]);
  b.send({ t: 'jam', do: 'addtrack', song: s, name: 'Guitar' });
  const gtr = (await until(a, 'jamSong', (m) => m.song.tracks?.length)).song.tracks[0];
  assert.deepEqual([gtr.name, gtr.by, gtr.clips], ['Guitar', 'bob', []]);

  // a ticket: refused past 50 MB, past the room's cap (3 MB in this test); else a one-time ticket for that size
  const place = { start: 48000, in: 128, length: 96000 };
  const ticket = async (c, size, more = {}, req = 1) => { c.send({ t: 'jam', do: 'upload', song: s, ext: 'flac', size, ...place, req, ...more }); return c.next('jamTicket'); };
  assert.deepEqual(await ticket(b, 51 * 2 ** 20, {}, 7), { t: 'jamTicket', req: 7, error: 'A file can be up to 50 MB.' });
  assert.match((await ticket(b, 4 * 2 ** 20)).error, /room is full \(3 MB/);

  // bob records into his track: the lock is his (the roster's rec), alice can change nothing meanwhile
  b.send({ t: 'jam', do: 'lock', song: s });
  const locked = await until(a, 'members', (m) => m.members.some((x) => x.rec));
  assert.deepEqual(locked.members.map((x) => [x.name, x.rec]), [['alice', undefined], ['bob', s]]);
  a.send({ t: 'jam', do: 'edit', song: s, bpm: 100 });
  assert.match(await noticeLike(a, /recording/), /bob is recording/);
  a.send({ t: 'jam', do: 'lock', song: s });
  assert.match(await noticeLike(a, /recording/), /bob is recording/);
  assert.match((await ticket(a, 10)).error, /bob is recording/);
  const lanes = [0, 1].map((k) => ({ start: 48000, in: 128 + k * 96000, length: 96000 }));
  const big = new Uint8Array(1.5 * 2 ** 20).map((_, i) => (i * 7) & 255); // two 1 MB rows
  const { ticket: t1 } = await ticket(b, big.length, { track: gtr.id, lanes });
  b.send({ t: 'jam', do: 'unlock' });
  await until(a, 'members', (m) => !m.members.some((x) => x.rec));
  assert.equal((await http(`/jam/${t1}x`, { method: 'POST', body: big })).status, 403);
  const up = await http(`/jam/${t1}`, { method: 'POST', body: big });
  assert.equal(up.status, 200);
  assert.equal(up.headers.get('access-control-allow-origin'), '*');
  const { blob } = await up.json();
  assert.equal((await http(`/jam/${t1}`, { method: 'POST', body: big })).status, 403); // one use
  const song = (await until(a, 'jamSong', (m) => m.song.tracks?.[0]?.clips.length)).song;
  const clip = song.tracks[0].clips[0];
  assert.deepEqual([clip.blob, clip.by, clip.ext, clip.size, clip.lane, clip.in, clip.lanes.length], [blob, 'bob', 'flac', big.length, 1, 128 + 96000, 2]);
  await until(a, 'jams', (m) => m.jams[0]?.trackCount === 1);

  const get = (id, key) => http(`/jam/blob/${id}${key === undefined ? '' : `?key=${key}`}`);
  assert.equal((await get(blob)).status, 403);
  assert.equal((await get(blob, 'wrong')).status, 403);
  const down = await get(blob, wa.jamKey);
  assert.equal(down.status, 200);
  assert.deepEqual([down.headers.get('cache-control'), down.headers.get('etag')], ['public, max-age=31536000, immutable', `"${blob}"`]);
  assert.deepEqual(new Uint8Array(await down.arrayBuffer()), big);

  const { ticket: t2 } = await ticket(a, 1000, { name: 'Drums', ext: 'wav' }); // a short body is refused, and spends its ticket
  assert.equal((await http(`/jam/${t2}`, { method: 'POST', body: new Uint8Array(10) })).status, 400);
  const { ticket: t4 } = await ticket(a, 1000, { name: 'Drums', ext: 'wav' }); // a longer body: 413, and its ticket is spent
  assert.equal((await http(`/jam/${t4}`, { method: 'POST', body: new Uint8Array(1001) })).status, 413);
  assert.equal((await http(`/jam/${t4}`, { method: 'POST', body: new Uint8Array(1000) })).status, 403);
  const { ticket: t3 } = await ticket(a, 2 ** 20, { name: 'Drums', ext: 'wav' }); // an imported file: a new track
  assert.equal((await http(`/jam/${t3}`, { method: 'POST', body: new Uint8Array(2 ** 20) })).status, 200);
  const drums = (await until(a, 'jamSong', (m) => m.song.tracks?.length === 2)).song.tracks[1];
  assert.deepEqual([drums.name, drums.by, drums.clips[0].ext], ['Drums', 'alice', 'wav']);
  assert.match((await ticket(a, 2 ** 20)).error, /room is full/); // 2.5 MB of 3 used

  // anyone mixes and moves; deletes: whoever recorded it or an admin
  a.send({ t: 'jam', do: 'track', song: s, track: gtr.id, gain: 0.8, pan: -0.5, stereo: false, mute: true });
  const t = (await until(b, 'jamSong', (m) => m.song.tracks?.[0]?.mute)).song.tracks[0];
  assert.deepEqual([t.gain, t.pan, t.stereo, t.mute], [0.8, -0.5, false, true]);
  a.send({ t: 'jam', do: 'clip', song: s, track: gtr.id, clip: clip.id, lane: 0 });
  assert.equal((await until(b, 'jamSong', (m) => m.song.tracks?.[0]?.clips[0]?.lane === 0)).song.tracks[0].clips[0].in, 128);
  b.send({ t: 'jam', do: 'deltrack', song: s, track: drums.id }); // alice's file
  assert.match(await noticeLike(b, /admin/), /Only an admin/);
  b.send({ t: 'jam', do: 'delclip', song: s, track: gtr.id, clip: clip.id }); // his own take: gone, and its rows with it
  await until(a, 'jamSong', (m) => m.song.tracks?.[0]?.clips.length === 0);
  assert.equal((await get(blob, wa.jamKey)).status, 404);
  assert.ok((await ticket(a, 2 ** 20)).ticket, 'the freed space is free again');

  // a lock goes with its recorder's connection
  b.send({ t: 'jam', do: 'lock', song: s });
  await until(a, 'members', (m) => m.members.some((x) => x.rec));
  b.ws.close();
  await until(a, 'members', (m) => !m.members.some((x) => x.rec) && m.members.length === 1);
  a.send({ t: 'jam', do: 'edit', song: s, name: 'Blues in E' });
  assert.equal((await until(a, 'jamSong', (m) => m.song.name === 'Blues in E')).song.bpm, 90);

  // a later member gets the list in welcome, and the song on open
  const c = client('jamr');
  await c.join('carol', 'pw');
  const wc = await c.next('welcome');
  assert.deepEqual(wc.jams.map((j) => [j.name, j.bpm, j.beats, j.by, j.trackCount]), [['Blues in E', 90, 3, 'bob', 2]]);
  c.send({ t: 'jam', do: 'open', song: s });
  const kept = (await c.next('jamSong')).song.tracks[1].clips[0];
  assert.equal((await get(kept.blob, wc.jamKey)).status, 200);
  c.send({ t: 'jam', do: 'delsong', song: s });
  assert.match(await noticeLike(c, /made the song/), /Only whoever made the song/);
  a.send({ t: 'jam', do: 'delsong', song: s }); // an admin
  assert.deepEqual((await until(c, 'jamSong', (m) => m.song.deleted)).song, { id: s, deleted: true });
  await until(c, 'jams', (m) => !m.jams.length);
  assert.equal((await get(kept.blob, wc.jamKey)).status, 404); // its audio went with it
  c.ws.close();
  assert.equal((await get(kept.blob, wc.jamKey)).status, 403); // a key is good only while its member is here

  // uploads: 4 open tickets per member, 10 tickets a minute per address
  const d = client('jamr', { ip: '198.51.100.9' });
  await d.join('dan', 'pw');
  await d.next('welcome');
  d.send({ t: 'jam', do: 'new', name: 'Rationed' });
  const s2 = (await d.next('jamSong')).song.id;
  const answers = [];
  for (let i = 0; i < 11; i++) { d.send({ t: 'jam', do: 'upload', song: s2, ext: 'flac', size: 10, start: 0, length: 10, req: i }); answers.push(await d.next('jamTicket')); }
  assert.ok(answers.slice(0, 4).every((m) => m.ticket));
  assert.deepEqual(answers.slice(4, 10).map((m) => m.error), Array(6).fill('You have 4 uploads going: wait for one to finish.'));
  assert.match(answers[10].error, /too many uploads/);
  a.ws.close(); d.ws.close();
});

test('jam ownership: byKey (the hash of the join\'s ownerKey) decides deletes, not the name; admins still can', { timeout: 30000 }, async () => {
  const { createHash } = require('node:crypto');
  const hex = (s) => createHash('sha256').update(s).digest('hex');
  const until = async (c, t, ok) => { let m; do m = await c.next(t); while (!ok(m)); return m; };
  const a = client('jamown', { ip: '198.51.100.20' });
  await a.join('alice', 'pw'); // the admin
  await a.next('welcome');
  const as = async (ip, name, ownerKey) => { const c = client('jamown', { ip }); await c.send({ t: 'join', name, password: 'pw', ownerKey }); await c.next('welcome'); return c; };
  const bobKey = 'bob-install-key-0123456789abcdef';
  const b = await as('198.51.100.21', 'bob', bobKey);
  b.send({ t: 'jam', do: 'new', name: "Bob's" });
  const song = (await b.next('jamSong')).song;
  assert.deepEqual([song.by, song.byKey], ['bob', hex(bobKey)]);
  b.send({ t: 'jam', do: 'addtrack', song: song.id });
  assert.equal((await until(b, 'jamSong', (m) => m.song.tracks?.length)).song.tracks[0].byKey, hex(bobKey));

  // another "bob": with his own key, with none, or with junk (ignored: no byKey)
  for (const [ip, key] of [['198.51.100.22', 'another-install-key-0123456789'], ['198.51.100.23', undefined], ['198.51.100.24', 'short']]) {
    const imp = await as(ip, 'bob', key);
    imp.send({ t: 'jam', do: 'delsong', song: song.id });
    assert.match(await noticeLike(imp, /made the song/), /Only whoever made the song/);
    imp.ws.close();
  }
  const bob2 = await as('198.51.100.25', 'bobby', bobKey); // the real one, renamed and reconnected: same install
  bob2.send({ t: 'jam', do: 'delsong', song: song.id });
  assert.deepEqual((await until(a, 'jamSong', (m) => m.song.deleted)).song, { id: song.id, deleted: true });
  a.send({ t: 'jam', do: 'new', name: 'No key' });
  const plain = (await a.next('jamSong')).song;
  assert.equal(plain.byKey, undefined); // alice sent no ownerKey: items fall back to the name
  b.send({ t: 'jam', do: 'delsong', song: plain.id });
  assert.match(await noticeLike(b, /made the song/), /Only whoever made the song/);
  for (const c of [a, b, bob2]) c.ws.close();
});

test('jam: the worst-case member attachment stays well under its 2 KB; a join during an upload keeps its rows', { timeout: 30000 }, async () => {
  const v8 = require('node:v8');
  const until = async (c, t, ok) => { let m; do m = await c.next(t); while (!ok(m)); return m; };
  const http = (p, init) => fetch(`http://127.0.0.1:${worker.port}/room/jamworst${p}`, init);
  // the attachment (worker.js join, jamLock): an admin's keyHash, the byKey, the longest name, voice channel and room,
  // a profile and the record lock; tickets are in room storage, so 32 lanes add nothing here
  const name = '𝄞'.repeat(16), voice = 'v'.repeat(24), ip = '2001:db8:1:2::';
  const att = { ip, room: 'jamworst', id: 1e6, name, voice, admin: true, keyHash: 'f'.repeat(64), jamKey: crypto.randomUUID(), byKey: 'f'.repeat(64),
    profiled: true, jamLock: { song: crypto.randomUUID(), tracks: Array.from({ length: 16 }, (_, k) => 1000 + k), since: Date.now() } };
  assert.ok(v8.serialize(att).length < 1024, `${v8.serialize(att).length} bytes`);

  // the same in the room (workerd refuses an attachment over 2 KB, so each step would fail)
  const w = client('jamworst', { ip: '2001:db8:1:2:3:4:5:6' });
  await w.send({ t: 'join', name: '𝄞'.repeat(40), password: 'pw', ownerKey: 'k'.repeat(64) });
  await w.next('welcome');
  w.send({ t: 'admin', do: 'newvoice', name: voice });
  await w.next('voiceChannels');
  w.send({ t: 'voice', joined: true, channel: voice });
  w.send({ t: 'profile', profile: { color: 'red', font: 'mono', about: 'x'.repeat(190) } });
  await w.next('profile');
  w.send({ t: 'jam', do: 'new', name: 'Worst' });
  const s = (await until(w, 'jamSong', (m) => m.song.name === 'Worst')).song.id;
  w.send({ t: 'jam', do: 'lock', song: s });
  await until(w, 'members', (m) => m.members[0].rec === s && m.members[0].voice === voice);
  const H = 3600 * 48000 - 2;
  const lanes = Array.from({ length: 32 }, () => ({ start: H, in: H, length: 1 }));
  const size = 2 ** 20 + 10; // two rows
  w.send({ t: 'jam', do: 'upload', song: s, name: '𝄞'.repeat(40), ext: 'aiff', size, start: H, in: H, length: 1, lanes, req: 1 });
  const { ticket } = await w.next('jamTicket');
  assert.ok(ticket);
  w.send({ t: 'jam', do: 'unlock' });
  await until(w, 'members', (m) => !m.members[0].rec);

  // the upload streams in; someone joins meanwhile: its first row, not yet in any song, must stay
  let push;
  const body = new ReadableStream({ start: (c) => { push = c; } });
  const bytes = new Uint8Array(size).map((_, i) => (i * 13) & 255);
  const up = http(`/jam/${ticket}`, { method: 'POST', body, duplex: 'half' });
  push.enqueue(bytes.slice(0, 2 ** 20 + 5));
  await sleep(300);
  const j = client('jamworst', { ip: '2001:db8:9::1' });
  await j.join('joiner', 'pw');
  const wj = await j.next('welcome');
  push.enqueue(bytes.slice(2 ** 20 + 5));
  push.close();
  const res = await up;
  assert.equal(res.status, 200);
  const { blob } = await res.json();
  const down = await http(`/jam/blob/${blob}?key=${wj.jamKey}`);
  assert.deepEqual(new Uint8Array(await down.arrayBuffer()), bytes);
  w.ws.close(); j.ws.close();
});
