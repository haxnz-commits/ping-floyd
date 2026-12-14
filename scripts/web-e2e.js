// npm run e2e:web: the web app (phones). wrangler dev serves renderer/ and rooms; two headless Chrome tabs (fake mic,
// muted) at iPhone size open it, join, chat and talk. Tab A claims to be an iPhone (Speaker button, Web Audio path).
// Chrome: set CHROME if it isn't in the usual place. Screenshots: set SHOTS to a folder.
const path = require('path'), fs = require('fs'), os = require('os');
const { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..');
const WebSocket = require(path.join(ROOT, 'node_modules', 'ws'));
const { TONE } = require('./e2e.js');
const CHROME = process.env.CHROME ?? { win32: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }[process.platform] ?? 'google-chrome';
// PF_PORT_OFFSET=<n> shifts every port, so several runs (parallel agents) don't collide
const P = (port) => port + (Number(process.env.PF_PORT_OFFSET) || 0);
const SITE = `http://127.0.0.1:${P(8799)}`;
const SHOTS = process.env.SHOTS;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const TINY_GIF = 'R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=='; // 1×1
// A fake KLIPY (Tenor-style v2 API) for the room server's GIF search; it records what was asked.
const klipyCalls = [];
const klipy = require('http').createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const q = u.searchParams.get('q') ?? '';
  klipyCalls.push(`${u.pathname} ${q}`);
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ results: Array.from({ length: 6 }, (_, i) => ({ id: `${q || 'top'}${i}`, content_description: `${q || 'trending'} ${i}`,
    media_formats: { tinygif: { url: `https://static.klipy.com/ii/${q || 'top'}${i}/tiny.gif`, dims: [100, 100] },
      mediumgif: { url: `https://static.klipy.com/ii/${q || 'top'}${i}/medium.gif`, dims: [240, 180] } } })) }));
}).listen(P(8798), '127.0.0.1');
// A fake MyInstants for the soundboard search: its HTML (a top list, or results for "bruh"); records what was asked.
const instantsCalls = [];
const instant = (title, file) => `<div class="instant"><button class="small-button" onclick="play('/media/sounds/${file}.mp3', 'loader-1', '${file}')" type="button"></button>
  <a href="/en/instant/${file}/" class="instant-link link-secondary">${title}</a></div>`;
const instants = require('http').createServer((req, res) => {
  instantsCalls.push(req.url);
  res.end(req.url.startsWith('/en/index/') ? ['vine-boom', 'airhorn', 'sad-trombone'].map((f) => instant(f.toUpperCase(), f)).join('')
    : instant('BRUH', 'bruh') + instant('Bruh 2', 'bruh2'));
}).listen(P(8797), '127.0.0.1');
// a second of silent MP3 (MPEG-1 Layer III frames, 128 kbps, 44.1 kHz, empty side info) for the sound files
const SILENT_MP3 = Buffer.concat(Array.from({ length: 40 }, () => Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(413)]))).toString('base64');
const check = (name, ok, info = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${info}`); };
// polls a tab until expr returns something truthy or time runs out (a busy machine delivers late; fixed sleeps flaked)
const waitFor = async (t, expr, ms = 10000) => { for (const end = Date.now() + ms; ; await sleep(100)) { const v = await t.run(expr).catch(() => null); if (v || Date.now() > end) return v; } };

async function tab(port) {
  for (let i = 0; i < 60; i++) {
    try {
      const t = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page');
      if (t) {
        const ws = new WebSocket(t.webSocketDebuggerUrl);
        await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
        let n = 0; const pending = new Map(); const errors = [];
        ws.on('message', (raw) => {
          const m = JSON.parse(raw);
          // GIF hosts aren't reachable from a test: answer them with a small GIF (MyInstants sounds: a silent MP3)
          if (m.method === 'Fetch.requestPaused') {
            const mp3 = m.params.request.url.startsWith('https://www.myinstants.com/');
            ws.send(JSON.stringify({ id: ++n, method: 'Fetch.fulfillRequest', params: { requestId: m.params.requestId, responseCode: 200,
              responseHeaders: [{ name: 'Content-Type', value: mp3 ? 'audio/mpeg' : 'image/gif' }], body: mp3 ? SILENT_MP3 : TINY_GIF } }));
          }
          if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
          pending.get(m.id)?.(m);
        });
        const cdp = (method, params = {}) => { const id = ++n; ws.send(JSON.stringify({ id, method, params })); return new Promise((r) => pending.set(id, r)); };
        const run = async (expr) => {
          const m = await cdp('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true, userGesture: true });
          if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description);
          return m.result?.result?.value;
        };
        await cdp('Runtime.enable');
        await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
        await cdp('Fetch.enable', { patterns: [{ urlPattern: 'https://static.klipy.com/*' }, { urlPattern: 'https://media.giphy.com/*' }, { urlPattern: 'https://example.com/*' }, { urlPattern: 'https://encrypted-tbn0.gstatic.com/*' }, { urlPattern: 'https://www.myinstants.com/*' }] });
        return { cdp, run, errors };
      }
    } catch {}
    await sleep(500);
  }
  throw new Error(`chrome on ${port} did not start`);
}
const shot = async (t, name) => SHOTS && fs.writeFileSync(path.join(SHOTS, name), Buffer.from((await t.cdp('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'));

(async () => {
  const wrangler = spawn('npx', ['wrangler', 'dev', '--port', String(P(8799)), '--inspector-port', String(P(9229)), '--ip', '127.0.0.1', '--persist-to', fs.mkdtempSync(path.join(os.tmpdir(), 'pf-wd-')),
    '--var', 'KLIPY_API_KEY:test', '--var', `KLIPY_API:http://127.0.0.1:${P(8798)}/v2`, '--var', `MYINSTANTS:http://127.0.0.1:${P(8797)}`],
    { cwd: path.join(ROOT, 'server'), shell: true, stdio: 'ignore', detached: process.platform !== 'win32' }); // own group, to stop it whole
  const procs = [];
  try {
    for (let i = 0; i < 120; i++) { try { if ((await fetch(SITE)).ok) break; } catch {} await sleep(500); }
    for (const port of [P(9511), P(9512)]) {
      procs.push(spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), 'pf-chrome-'))}`,
        '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
        '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' }));
    }
    const [A, B] = [await tab(P(9511)), await tab(P(9512))];
    for (const t of [A, B]) {
      // A: an iPhone 15-sized screen. B: a browser on a computer (can share a screen).
      if (t === A) {
        await t.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
        await t.cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
      } else await t.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      if (t === A) await t.cdp('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' });
      await t.cdp('Page.navigate', { url: SITE });
    }
    await sleep(2000);
    await shot(A, 'web-1-connect-phone.png');
    const ui = await A.run(`return { web: document.body.classList.contains('web'), host: getComputedStyle($('host-btn')).display,
      share: getComputedStyle($('share-btn')).display, placeholder: $('address').placeholder, overflow: document.documentElement.scrollWidth }`);
    check('browser mode: web class, Host and Share hidden', ui.web && ui.host === 'none' && ui.share === 'none', JSON.stringify(ui));
    check('connect card fits a 390 px phone', ui.overflow <= 390, `page width ${ui.overflow}`);

    const ipError = await A.run(`$('name').value='ann'; $('password').value='pw'; $('address').value='100.64.0.5'; $('connect-form').requestSubmit(); return $('connect-error').textContent`);
    check('an IP address is refused with a clear message', /join by room name/.test(ipError), ipError);

    for (const [t, n] of [[A, 'ann'], [B, 'bob']]) {
      await t.run(`$('name').value='${n}'; $('password').value='pw'; $('address').value='webtest'; $('connect-form').requestSubmit();`);
      await waitFor(t, `return !$('app').hidden`);
    }
    const roomTitle = await B.run(`return [$('room-name').textContent, document.title]`);
    check('the sidebar header and window title show the room name', roomTitle[0] === 'webtest' && roomTitle[1] === 'webtest · Ping Floyd', JSON.stringify(roomTitle));
    check('both joined the room through the same server', (await A.run(`return !$('app').hidden`)) && (await B.run(`return !$('app').hidden`)));
    const joinedTabs = await A.run(`return { typing: document.body.classList.contains('typing-open'), tabs: getComputedStyle(document.querySelector('.tabs')).display }`);
    check('phone: joining leaves the message box unfocused, so the tabs show', !joinedTabs.typing && joinedTabs.tabs !== 'none', JSON.stringify(joinedTabs));
    await A.run(`$('chat-input').value = 'hello from a phone'; $('chat-form').requestSubmit();`);
    await waitFor(B, `return $('messages').textContent.includes('hello from a phone')`);
    const got = await B.run(`return [...document.querySelectorAll('#messages p')].map((p) => p.textContent).join('|')`);
    check('chat delivered', got.includes('hello from a phone'), got);
    await shot(B, 'web-0-computer.png');

    // code: Enter inside an open ``` fence doesn't send (a new line, like Discord); closed, it sends; friends see colors and Copy
    const fence = await A.run(`const t = $('chat-input'); const enter = () => t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      t.value = '\`\`\`py\\ndef f():'; enter(); const kept = t.value;
      t.value = '\`\`\`py\\ndef f():\\n    return 1  # one\\n\`\`\`'; enter(); return { kept, sent: t.value === '' }`);
    await waitFor(B, `return !!document.querySelector('#messages .code-block')`);
    const code = await B.run(`const b = [...document.querySelectorAll('#messages .code-block')].at(-1);
      return b && { lang: b.querySelector('.code-head span').textContent, copy: b.querySelector('.code-copy').getAttribute('aria-label'),
        toks: [...b.querySelectorAll('[class^="tok-"]')].map((s) => s.className + ':' + s.textContent).join(), wraps: getComputedStyle(b.querySelector('pre')).whiteSpace }`);
    check('a ```py block: Enter inside the fence is a new line; friends see it colored, with its language and Copy',
      fence.kept.endsWith('def f():') && fence.sent && code?.lang === 'py' && code.copy === 'Copy code' && code.wraps === 'pre'
        && code.toks === 'tok-keyword:def,tok-fn:f,tok-keyword:return,tok-number:1,tok-comment:# one', JSON.stringify({ fence, code }));
    // the phone: the Chat tab shows a dot for a message that came while on another tab, gone when back
    const dot = await A.run(`document.querySelector('.tabs [data-tab="people"]').click(); return document.querySelector('.tabs [data-tab="chat"]').classList.contains('unread')`);
    await B.run(`$('chat-input').value = '||secret|| for @ann'; $('chat-form').requestSubmit();`);
    await waitFor(A, `return !!document.querySelector('#messages .spoiler')`);
    const dotted = await A.run(`const tab = document.querySelector('.tabs [data-tab="chat"]'); const r = { dot: tab.classList.contains('unread'), title: document.title };
      const sp = [...document.querySelectorAll('#messages .spoiler')].at(-1); r.hidden = getComputedStyle(sp).color === 'rgba(0, 0, 0, 0)'; sp.click(); r.shown = sp.classList.contains('shown');
      const menuDot = () => getComputedStyle($('menu-btn'), '::after').content !== 'none'; renderDms(); r.menu = menuDot(); // renderDms (any roster change) used to clear it
      tab.click(); r.cleared = !tab.classList.contains('unread') && !menuDot() && document.title === 'webtest · Ping Floyd'; return r`);
    check('phone: a dot on the Chat tab and on ☰ while away, cleared on return; a spoiler hides until tapped', !dot && dotted.dot && dotted.menu && dotted.title === '(1) webtest · Ping Floyd' && dotted.hidden && dotted.shown && dotted.cleared, JSON.stringify(dotted));
    // phones, like Discord's app: ☰ opens a drawer with the rooms rail and the channel list (as on a computer), inside the screen
    const WAIT = `const wait = (ms) => new Promise((r) => setTimeout(r, ms));`;
    const ON = `${WAIT} const on = (e) => { const r = e.getBoundingClientRect(); return e.checkVisibility({ visibilityProperty: true }) && r.width > 0 && r.left >= -1 && r.right <= innerWidth + 1 && r.top >= -1 && r.bottom <= innerHeight + 1; };
      const isOpen = () => document.body.classList.contains('drawer-open');`;
    const drawer = await A.run(`${ON} document.querySelector('.tabs [data-tab="people"]').click();
      const r = { closed: !on($('drawer')) && !on($('rail')), menu: on($('menu-btn')) }; $('menu-btn').click(); await wait(400);
      r.open = isOpen() && ['rail', 'rail-add', 'drawer', 'room-name', 'channels', 'voice-channel'].filter((id) => !on($(id))).join() || 'all on screen';
      r.heads = [...document.querySelectorAll('#drawer h2')].filter(on).map((h) => h.firstChild.textContent.trim()).join();
      r.taps = [...document.querySelectorAll('#drawer .channel, #rail button')].every((b) => b.getBoundingClientRect().height >= 40);
      r.rail = $('rail').getBoundingClientRect().width; r.right = $('drawer').getBoundingClientRect().right; r.expanded = $('menu-btn').getAttribute('aria-expanded');
      r.room = $('room-name').textContent; r.label = document.querySelector('#rail-rooms .avatar').textContent; return r`);
    await shot(A, 'web-2d-drawer-phone.png');
    const picked = await A.run(`${ON} $('scrim').click(); await wait(400); const r = { scrim: !isOpen() && !on($('drawer')) && !on($('rail')) };
      $('menu-btn').click(); await wait(400); [...$('channels').querySelectorAll('.channel')].find((b) => b.textContent.startsWith('# random')).click(); await wait(400);
      Object.assign(r, { closed: !isOpen() && !on($('drawer')), tab: document.body.dataset.tab, title: $('channel-title').textContent, box: on($('chat-form')) });
      $('menu-btn').click(); await wait(400); $('channels').querySelector('.channel').click(); await wait(400); r.back = $('channel-title').textContent; return r`);
    check('phone: ☰ opens the drawer: the rooms rail (72 px, round icons) and the channel list (with Jams) like a computer\'s, inside the screen, tap targets ≥ 40 px',
      drawer.closed && drawer.menu && drawer.open === 'all on screen' && drawer.heads === 'Text channels,Voice channels,Jams' && drawer.taps && drawer.rail === 72 && drawer.right <= 390 - 48
        && drawer.expanded === 'true' && drawer.room === 'webtest' && drawer.label === 'W', JSON.stringify(drawer));
    check('phone: the scrim closes the drawer; picking a channel there closes it and shows that channel on the Chat tab',
      picked.scrim && picked.closed && picked.tab === 'chat' && picked.title === '# random' && picked.box && picked.back === '# general', JSON.stringify(picked));
    // a swipe right from the left edge opens it, a swipe left closes it (real touch events)
    const swipe = async (x0, x1) => { await A.cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: 400 }] });
      for (let i = 1; i <= 5; i++) await A.cdp('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 + (x1 - x0) * i / 5, y: 400 }] });
      await A.cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await sleep(400); return A.run(`return document.body.classList.contains('drawer-open')`); };
    await A.run(`$('chat-input').focus()`); // the keyboard is up: the drawer must put it away (typing-open hides the tabs)
    const swiped = { middle: await swipe(150, 300), edge: await swipe(5, 160), typing: await A.run(`return document.body.classList.contains('typing-open')`), left: await swipe(300, 120) };
    check('phone: a swipe right from the left edge opens the drawer (not from the middle) and puts the keyboard away, a swipe left closes it', !swiped.middle && swiped.edge && !swiped.typing && !swiped.left, JSON.stringify(swiped));
    // messages: B (a computer) reacts and replies to the phone's message; the phone edits and pins it; B deletes its reply
    const LAST = `const li = [...document.querySelectorAll('#messages li[data-id]')].find((x) => x.textContent.includes('hello from a phone'));`;
    const HOVER = (li) => `${li}.dispatchEvent(new PointerEvent('pointerenter'));`; // the tools are built when shown
    const tool = (label) => `${HOVER('li')} li.querySelector('.msg-tools [aria-label="${label}"]').click();`;
    await B.run(`${LAST} ${tool('React 👍')} ${tool('Reply')} $('chat-input').value = 'same here'; $('chat-form').requestSubmit();`);
    await waitFor(A, `${LAST} return !!li?.querySelector('.reaction') && !![...document.querySelectorAll('#messages li')].at(-1)?.querySelector('.reply-quote')`);
    // a thrown step reports FAIL and the run goes on
    const asFail = (e) => ({ error: e.message });
    const reacted = await A.run(`${LAST} const chip = li.querySelector('.reaction'); const reply = [...document.querySelectorAll('#messages li')].at(-1);
      const q = reply.querySelector('.reply-quote'); q?.click();
      return { chip: chip?.textContent, who: chip?.title, mine: chip?.getAttribute('aria-pressed'), quote: q?.textContent, flash: li.classList.contains('flash'),
        toggle: getComputedStyle(li.querySelector('.tools-toggle')).display, pinsBtn: getComputedStyle($('pins-btn')).display, replyBar: $('reply-bar').hidden }`).catch(asFail);
    check('a reaction shows as a chip with who reacted; a reply quotes the message and jumps to it', reacted.chip === '👍 1' && reacted.who === 'bob' && reacted.mine === 'false'
      && reacted.quote === 'annhello from a phone' && reacted.flash && reacted.pinsBtn !== 'none', JSON.stringify(reacted));
    const touch = await A.run(`${LAST} li.querySelector('.tools-toggle').click(); const btn = li.querySelector('.msg-tools [aria-label="Reply"]');
      li.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'touch' })); const same = li.querySelector('.msg-tools [aria-label="Reply"]') === btn;
      btn.click(); const r = { same, closed: !li.classList.contains('tools-open'), replying: !$('reply-bar').hidden };
      $('chat-input').focus(); r.typing = getComputedStyle(document.querySelector('.tabs')).display === 'none' && getComputedStyle($('voice-bar')).display === 'none';
      $('chat-input').blur(); r.back = getComputedStyle(document.querySelector('.tabs')).display !== 'none'; $('reply-cancel').click(); return r`).catch(asFail);
    check('phone: a tap on Reply works the first time (a touch doesn\'t rebuild the tools) and closes them; typing hides the tabs and voice bar',
      touch.same && touch.closed && touch.replying && touch.typing && touch.back, JSON.stringify(touch));
    // Android: the keyboard shrinks the page (interactive-widget); Back hides it but keeps the focus
    await A.run(`$('chat-input').focus()`);
    await A.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 450, deviceScaleFactor: 2, mobile: true });
    await sleep(300);
    const kbUp = await A.run(`return document.body.classList.contains('typing-open')`);
    await A.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(300);
    const kbDown = await A.run(`return { focused: document.activeElement === $('chat-input'), typing: document.body.classList.contains('typing-open') }`);
    check('phone: the keyboard going away (the page grows back) brings back the tabs and voice bar', kbUp && !kbDown.focused && !kbDown.typing, JSON.stringify({ kbUp, kbDown }));
    const edited = await A.run(`${LAST} ${tool('Edit')} const box = li.querySelector('.edit-box'); box.value = 'hello from a phone, edited';
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); await new Promise((r) => setTimeout(r, 600));
      ${LAST.replace('const li', 'const li2')} ${HOVER('li2')} li2.querySelector('.msg-tools [aria-label="Pin"]').click(); await new Promise((r) => setTimeout(r, 600));
      return { text: li2?.querySelector('p').textContent, edited: !!li2?.querySelector('.edited'), editable: !!li2?.querySelector('[aria-label="Edit"]') }`);
    check('your own message: Edit (inline, Enter saves) shows "(edited)"', edited.text === 'hello from a phone, edited' && edited.edited && edited.editable, JSON.stringify(edited));
    const pins = await B.run(`${LAST} ${HOVER('li')} const r = { edited: li?.querySelector('p').textContent, pinned: !!li?.querySelector('.pinned-mark'), noEdit: !li?.querySelector('[aria-label="Edit"]') };
      $('pins-btn').click(); await new Promise((res) => setTimeout(res, 600)); r.list = [...$('pins-list').querySelectorAll('.pin-item')].map((b) => b.textContent);
      $('pins-dialog').close();
      const reply = [...document.querySelectorAll('#messages li[data-id]')].at(-1); ${HOVER('reply')} reply.querySelector('[aria-label="Delete"]').click(); $('confirm-yes').click();
      await new Promise((res) => setTimeout(res, 600)); r.gone = !document.querySelector('.reply-quote'); return r`);
    check('B sees the edit and the pin; the pin list shows it; B deletes its own reply', pins.edited === 'hello from a phone, edited' && pins.pinned && pins.noEdit
      && pins.list.length === 1 && pins.list[0].startsWith('ann') && pins.list[0].endsWith('hello from a phone, edited') && pins.gone, JSON.stringify(pins));
    check('the reply is gone for the phone too', await A.run(`return !document.querySelector('.reply-quote') && !$('messages').textContent.includes('same here')`));
    // Room settings on the phone: ann made the room, so she's its admin; the gear is on the People tab (no header on Chat)
    const setA = await A.run(`const wait = (ms) => new Promise((r) => setTimeout(r, ms)); const r = {};
      const until = async (f) => { for (let i = 0; i < 100 && !f(); i++) await wait(100); }; // the server's reply
      const tab = (t) => document.querySelector('.tabs [data-tab="' + t + '"]').click();
      r.closed = !$('settings-btn').checkVisibility({ visibilityProperty: true }); $('menu-btn').click(); await wait(400); r.drawer = $('settings-btn').checkVisibility({ visibilityProperty: true });
      $('settings-btn').click(); const box = $('settings-dialog').getBoundingClientRect(); r.fits = box.left >= 0 && box.right <= 390;
      $('set-password').value = 'pw2'; $('set-password2').value = 'pw3'; $('set-password-form').requestSubmit(); r.mismatch = $('settings-status').textContent;
      $('set-password2').value = 'pw2'; $('set-password-form').requestSubmit(); await until(() => /Password changed/.test($('settings-status').textContent));
      r.status = $('settings-status').textContent; r.saved = savedRoom('webtest')?.password; r.cleared = !$('set-password').value;
      $('set-password').value = $('set-password2').value = 'pw'; $('set-password-form').requestSubmit();
      r.back = savedRoom('webtest')?.password; $('set-unban').click(); await until(() => /banned can join/.test($('settings-status').textContent)); r.unban = $('settings-status').textContent;
      r.voice = $('set-voice-section').hidden === !Array.isArray(state.voiceChannels);
      $('settings-dialog').close(); tab('chat'); return r`);
    check('phone room settings: gear by the room name in the drawer, fits, password changed (confirm field) and saved, unban, replies shown',
      setA.closed && setA.drawer && setA.fits && /match/.test(setA.mismatch) && /Password changed/.test(setA.status) && setA.saved === 'pw2' && setA.cleared && setA.back === 'pw' && /banned can join/.test(setA.unban) && setA.voice, JSON.stringify(setA));
    check('a member who is not admin sees no gear', await B.run(`return $('settings-btn').hidden`));

    // a file: B (a computer) drops one in chat; the phone downloads it straight from B, byte for byte
    const FILE_BYTES = 300 * 1024 + 7; // not a whole number of 16 KiB pieces
    await B.run(`const bytes = new Uint8Array(${FILE_BYTES}).map((_, i) => (i * 31 + 7) & 255);
      const dt = new DataTransfer(); dt.items.add(new File([bytes], 'demo take.wav', { type: 'audio/wav' }));
      $('file-input').files = dt.files; $('file-input').dispatchEvent(new Event('change'))`);
    await sleep(700);
    const offer = await A.run(`const li = [...document.querySelectorAll('#messages li')].pop();
      window.saved = null; const mk = URL.createObjectURL; URL.createObjectURL = (x) => { window.blob = x; return mk(x); }; HTMLAnchorElement.prototype.click = function () { window.saved = { href: this.href, name: this.download }; };
      li.querySelector('.file-get')?.click(); return li.querySelector('p').textContent`);
    let saved = null;
    for (let i = 0; i < 30 && !saved; i++) { await sleep(300); saved = await A.run('return window.saved'); }
    const same = saved && await A.run(`const b = new Uint8Array(await window.blob.arrayBuffer()); // (the CSP blocks fetching blob: links)
      return b.length === ${FILE_BYTES} && b.every((v, i) => v === ((i * 31 + 7) & 255))`);
    check('a file shared in chat downloads straight from the sender, byte for byte', offer.startsWith('📎 demo take.wav (308 KB)') && saved?.name === 'demo take.wav' && same,
      JSON.stringify({ offer, saved: saved?.name, same }));
    // pasting a picture into the message box sends it like the paperclip; pasting text stays text
    const pasteIn = await B.run(`const c = Object.assign(document.createElement('canvas'), { width: 40, height: 30 }); c.getContext('2d').fillRect(0, 0, 40, 30);
      const png = await new Promise((r) => c.toBlob(r, 'image/png')); const dt = new DataTransfer(); dt.items.add(new File([png], 'image.png', { type: 'image/png' }));
      const ev = new ClipboardEvent('paste', { clipboardData: dt, cancelable: true }); $('chat-input').dispatchEvent(ev);
      const t = new DataTransfer(); t.setData('text/plain', 'hi'); t.items.add(new File([png], 'cells.png', { type: 'image/png' })); const plain = $('chat-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: t, cancelable: true }));
      return { cancelled: ev.defaultPrevented, plain }`);
    await sleep(1000);
    const pastedSeen = await A.run(`const li = [...document.querySelectorAll('#messages li')].at(-1); return { text: li.querySelector('p')?.textContent ?? '', pic: !!li.querySelector('.pic img') }`);
    check('pasting a picture sends it with a preview; pasted text stays text', pasteIn.cancelled && pasteIn.plain && pastedSeen.text.startsWith('📎 image.png') && pastedSeen.pic, JSON.stringify({ pasteIn, pastedSeen }));

    // GIFs: the picker (trending, then a search after a typing pause) sends a KLIPY link; friends see the GIF itself
    const pick = await A.run(`$('gif-btn').click(); for (let i = 0; i < 30 && !document.querySelector('.gif-pick'); i++) await new Promise((r) => setTimeout(r, 100));
      const trending = document.querySelectorAll('.gif-pick').length;
      $('gif-search').value = 'cat'; $('gif-search').dispatchEvent(new Event('input'));
      for (let i = 0; i < 40 && !document.querySelector('.gif-pick img[src*="/cat0/"]'); i++) await new Promise((r) => setTimeout(r, 100));
      const found = document.querySelectorAll('.gif-pick img[src*="/cat"]').length;
      return { trending, found, powered: $('gif-dialog').textContent.includes('Powered by KLIPY'), error: $('gif-error').textContent,
        overflow: $('gif-dialog').scrollWidth > $('gif-dialog').clientWidth }`);
    await shot(A, 'web-2b-gif-picker-phone.png');
    check('GIF picker: trending, then search results after a pause, with KLIPY credit', pick.trending === 6 && pick.found === 6 && pick.powered && !pick.error && !pick.overflow, JSON.stringify(pick));
    await A.run(`document.querySelector('.gif-pick').click()`);
    await sleep(1200);
    const seen = await B.run(`const li = [...document.querySelectorAll('#messages li')].at(-1); const img = li.querySelector('.pic.gif img');
      return img && { src: img.src, w: img.getAttribute('width'), h: img.getAttribute('height'), loaded: img.complete && img.naturalWidth > 0, text: !!li.querySelector('p'), dialogOpen: false }`);
    check('a picked GIF arrives as the GIF (no link text), sized before it loads', seen?.src.startsWith('https://static.klipy.com/ii/cat0/medium.gif') && seen.w === '240' && seen.h === '180' && seen.loaded && !seen.text, JSON.stringify(seen));
    check('the picker closes after sending, and KLIPY was asked once per search', !(await A.run(`return $('gif-dialog').open`)) && klipyCalls.join() === '/v2/featured ,/v2/search cat', klipyCalls.join());
    await B.run(`$('chat-input').value = 'lol https://giphy.com/gifs/funny-cat-JIX9t2j0ZTN9S'; $('chat-form').requestSubmit();`);
    await sleep(800);
    const pasted = await A.run(`const li = [...document.querySelectorAll('#messages li')].at(-1); const img = li.querySelector('.pic img');
      return { text: li.querySelector('p')?.textContent, src: img?.src, loaded: img?.complete && img.naturalWidth > 0 }`);
    check('a pasted Giphy page link shows its GIF under the text', pasted.src === 'https://media.giphy.com/media/JIX9t2j0ZTN9S/giphy.gif' && pasted.loaded && /^lol /.test(pasted.text), JSON.stringify(pasted));
    // any https image link shows (loaded from its own site); captioned with the site when the link is hidden
    const say = async (text) => { await B.run(`$('chat-input').value = ${JSON.stringify(text)}; $('chat-form').requestSubmit();`); await sleep(800);
      return A.run(`const li = [...document.querySelectorAll('#messages li')].at(-1); const imgs = [...li.querySelectorAll('.pic img')];
        return { text: li.querySelector('p')?.textContent ?? null, imgs: imgs.map((i) => i.src), loaded: imgs.every((i) => i.complete && i.naturalWidth > 0),
          caption: li.querySelector('.pic figcaption')?.textContent ?? null, grid: !!li.querySelector('.pics.grid') }`); };
    const photo = await say('https://example.com/photo.jpg?size=large');
    check('an image link from any https site shows the image, captioned with the site', photo.text === null && photo.imgs[0] === 'https://example.com/photo.jpg?size=large' && photo.loaded && photo.caption === 'example.com', JSON.stringify(photo));
    const two = await say('look (https://example.com/a.png) and https://example.com/b.webp!');
    check('text with two image links: the text, then both in a grid', two.text?.startsWith('look') && two.imgs.join() === 'https://example.com/a.png,https://example.com/b.webp' && two.grid && !two.caption, JSON.stringify(two));
    const google = await say('https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcTpp8&s=10');
    check('a Google image-result link (no file extension) shows too', google.imgs.length === 1 && google.loaded && google.caption === 'encrypted-tbn0.gstatic.com', JSON.stringify(google));
    const page = await say('https://example.com/page');
    const plain = await say('http://example.com/x.png');
    const svg = await say('https://example.com/x.svg');
    check('not images: a page link, http, SVG', [page, plain, svg].every((r) => !r.imgs.length && r.text), JSON.stringify([page, plain, svg].map((r) => r.text)));
    const viewer = await A.run(`[...document.querySelectorAll('.pic img')].find((i) => i.src.includes('photo.jpg')).click();
      const r = { open: $('viewer').open, src: $('viewer-img').src, link: $('viewer-link').textContent }; $('viewer').click(); r.closed = !$('viewer').open; return r`);
    check('tapping a picture opens it full size with its link, tapping again closes', viewer.open && viewer.src.includes('photo.jpg') && viewer.link === 'https://example.com/photo.jpg?size=large' && viewer.closed, JSON.stringify(viewer));
    await shot(A, 'web-2c-gif-in-chat-phone.png');

    const join = await A.run(`${ON} document.querySelector('.tabs [data-tab="voice"]').click();
      return { hint: on($('voice-hint')), title: getComputedStyle(document.querySelector('.chat-head'), '::after').content }`);
    await shot(A, 'web-2a-voice-tab-before-joining.png');
    join.open = await A.run(`${ON} $('voice-pick').click(); await wait(400); return isOpen() && on($('voice-channel'))`);
    check('Voice tab before joining: a hint whose button opens the drawer at the voice channels', join.hint && join.title === '"Voice"' && join.open, JSON.stringify(join));
    await A.run(`$('voice-channel').click()`); await B.run(`$('voice-channel').click()`);
    const t0 = Date.now(); let st = '';
    while (Date.now() - t0 < 15000 && st !== 'connected') { st = await A.run(`return [...rtc.peers.values()].map((p) => p.pc.connectionState).join()`); await sleep(200); }
    check('voice connects', st === 'connected', `${Date.now() - t0} ms`);
    const inCall = await A.run(`return { tab: document.body.dataset.tab, open: document.body.classList.contains('drawer-open'), hint: $('voice-hint').checkVisibility() }`);
    check('phone: a voice channel picked in the drawer joins it, closes the drawer and shows the Voice tab', inCall.tab === 'voice' && !inCall.open && !inCall.hint, JSON.stringify(inCall));
    // a profile picture: A picks a (wide, red) picture; it's cropped to 128 px and B sees it in the list and on A's tile
    await A.run(`const c = Object.assign(document.createElement('canvas'), { width: 300, height: 200 }); const g = c.getContext('2d');
      g.fillStyle = '#e33'; g.fillRect(0, 0, 300, 200); const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      const dt = new DataTransfer(); dt.items.add(new File([blob], 'me.png', { type: 'image/png' }));
      $('pic-file').files = dt.files; $('pic-file').dispatchEvent(new Event('change'))`);
    await sleep(700);
    const pic = await B.run(`const ann = state.members.find((m) => m.name === 'ann');
      const img = [...document.querySelectorAll('#members li')].find((li) => li.textContent.startsWith('ann'))?.querySelector('img');
      const size = img && await new Promise((r) => { const i = new Image(); i.onload = () => r(i.width + 'x' + i.height); i.src = img.src; });
      return { list: img?.src.slice(0, 23), size, tile: !!document.querySelector('#call-grid .ptile img') }`);
    const own = await A.run(`return { me: !!$('me-pic').querySelector('img'), saved: (localStorage.pic ?? '').length }`);
    check('a profile picture reaches the room: cropped to 128 px, in the list and on the call tile', pic.list === 'data:image/jpeg;base64,' && pic.size === '128x128' && pic.tile && own.me && own.saved > 0,
      JSON.stringify({ ...pic, ...own }));
    // a little profile: ann's own picture opens her Profile dialog; she picks a name color, font and about me, and
    // a chat font only she sees. bob sees her picture beside her message, her name in that color and font, her card.
    const mine = await A.run(`$('me-pic').click(); const r = { open: $('profile-dialog').open, colors: document.getElementsByName('name-color').length };
      document.querySelector('input[name="name-color"][value="teal"]').click();
      $('profile-font').value = 'mono'; $('profile-about').value = 'Bass, mostly.'; $('chat-font').value = 'serif';
      $('profile-dialog').dispatchEvent(new Event('input'));
      const box = $('profile-dialog').getBoundingClientRect(); r.fits = box.left >= 0 && box.right <= 390;
      r.chatFont = getComputedStyle($('messages')).fontFamily; $('profile-dialog').close();
      $('chat-input').value = 'profile check'; $('chat-form').requestSubmit(); return r`);
    await sleep(1000);
    const card = await B.run(`const li = [...document.querySelectorAll('#messages li')].filter((l) => l.querySelector('p')?.textContent === 'profile check').at(-1);
      const who = li.querySelector('strong'); const r = { pic: li.querySelector('.msg-avatar img')?.src.slice(0, 23), color: getComputedStyle(who).color,
        font: getComputedStyle(who).fontFamily, chatFont: getComputedStyle($('messages')).fontFamily };
      const tabNow = document.body.dataset.tab; document.querySelector('.tabs [data-tab="people"]').click();
      const row = [...document.querySelectorAll('#members li')].find((x) => x.querySelector('.member-name')?.textContent === 'ann');
      r.row = !!row && row.querySelector('.member-name').getClientRects().length === 1 && row.getBoundingClientRect().height < 60 && getComputedStyle(row.querySelector('.member-name')).fontFamily === r.font;
      document.querySelector('.tabs [data-tab="' + tabNow + '"]').click();
      who.click(); r.about = $('person-dialog').open && $('person-about').textContent; r.cardColor = getComputedStyle($('person-name')).color;
      $('person-dialog').close(); return r`);
    check('a profile: picture beside the message, name in its color (teal) and font for others, about me on the card; chat font only for its owner',
      mine.open && mine.colors === 13 && mine.fits && /Georgia/.test(mine.chatFont) && card.pic === 'data:image/jpeg;base64,' && card.color === 'rgb(45, 212, 191)'
        && /monospace/.test(card.font) && card.row && card.about === 'Bass, mostly.' && card.cardColor === 'rgb(45, 212, 191)' && !/Georgia/.test(card.chatFont),
      JSON.stringify({ ...mine, ...card }));
    // a newer deploy while in a call: a "tap to reload" button, not a reload (the served page says build "dev")
    const stale = await A.run(`document.querySelector('meta[name="build"]').content = 'old1'; await checkBuild();
      const r = { shown: !$('web-update').hidden, inCall: state.inVoice, box: $('web-update').getBoundingClientRect().width };
      $('web-update').hidden = true; document.querySelector('meta[name="build"]').content = 'dev'; return r`);
    check('web app: a new deploy during a call shows "tap to reload" (no reload mid-call)', stale.shown && stale.inCall && stale.box > 0 && stale.box <= 390, JSON.stringify(stale));
    await A.run(TONE);
    await sleep(3000);
    const energy = await B.run(`let e = 0; for (const p of rtc.peers.values()) (await p.pc.getStats()).forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'audio') e += r.totalAudioEnergy; }); return e`);
    check('voice audio arrives', energy > 0.1, `energy ${energy.toFixed(2)}`);
    // A is the "iPhone" (user agent only: desktop Chrome can't play a WebRTC stream through Web Audio alone, so the
    // sound itself is checked on B's normal path and must be heard on a real iPhone)
    const ios = await A.run(`const remote = () => [...state.media.values()].find((x) => x.peerId !== state.me);
      const m = remote(); const r = { iphone, button: !$('speaker-btn').hidden, webAudio: !!m.gain, audioElements: $('audio-sink').children.length, ctx: rtc.actx.state };
      $('deafen-btn').click(); r.deaf = m.gain.gain.value; $('deafen-btn').click(); r.undeaf = m.gain.gain.value;
      $('speaker-btn').click(); r.earpiece = { el: !!remote().el, gain: !!remote().gain, audioElements: $('audio-sink').children.length, saved: localStorage.speaker };
      $('speaker-btn').click(); r.back = { gain: !!remote().gain, audioElements: $('audio-sink').children.length, pressed: $('speaker-btn').getAttribute('aria-pressed') };
      return r`);
    console.log('info  iPhone', JSON.stringify(ios));
    check('iPhone: Speaker button shown, friends play through Web Audio (loudspeaker)', ios.iphone && ios.button && ios.webAudio && ios.audioElements === 0 && ios.ctx === 'running');
    check('iPhone: Deafen silences it, and undeafen restores it', ios.deaf === 0 && ios.undeaf === 1);
    check('iPhone: Speaker off switches to <audio> (earpiece) and is saved', ios.earpiece.el && !ios.earpiece.gain && ios.earpiece.audioElements === 1 && ios.earpiece.saved === 'off');
    check('iPhone: Speaker on again goes back to Web Audio', ios.back.gain && ios.back.audioElements === 0 && ios.back.pressed === 'true');
    check('other phones: no Speaker button, <audio> as before', await B.run(`return $('speaker-btn').hidden && $('audio-sink').children.length >= 1`));
    // soundboard: the phone opens it from the voice bar, searches the fake MyInstants, previews, adds; a tap plays it for both
    await B.run(`const play = HTMLMediaElement.prototype.play; window.sounds = [];
      HTMLMediaElement.prototype.play = function () { if (this.src.startsWith('https://www.myinstants.com/')) sounds.push(this.src); return play.call(this); }`);
    const until = (cond) => `for (let i = 0; i < 50 && !(${cond}); i++) await new Promise((r) => setTimeout(r, 100));`;
    const sb = await A.run(`document.querySelector('.tabs [data-tab="voice"]').click();
      const row = [...$('voice-bar').querySelectorAll('.buttons button')].filter((b) => getComputedStyle(b).display !== 'none').map((b) => b.getBoundingClientRect());
      const r = { oneRow: row.every((x) => Math.abs(x.top - row[0].top) < 1), right: Math.max(...row.map((x) => x.right)), label: $('sound-btn').getAttribute('aria-label') };
      $('sound-btn').click(); ${until(`$('sound-results').querySelector('li button')`)}
      r.open = $('sound-dialog').open; r.tab = $('sound-tab-add').getAttribute('aria-selected') + !$('sound-add-view').hidden; r.top = [...$('sound-results').querySelectorAll('li span')].map((s) => s.textContent);
      r.empty = $('sound-board').textContent; r.credit = $('sound-dialog').textContent.includes('Sounds from MyInstants');
      $('sound-search').value = 'bruh'; $('sound-search').dispatchEvent(new Event('input'));
      ${until(`$('sound-results').textContent.includes('Bruh 2')`)}
      r.found = [...$('sound-results').querySelectorAll('li span')].map((s) => s.textContent);
      $('sound-results').querySelector('[aria-label^="Preview BRUH"]').click(); r.preview = [...playing].map((a) => a.src); r.previewing = $('sound-results').querySelector('[aria-label^="Preview BRUH"]').textContent; r.stopShown = !$('sound-stop').hidden;
      $('sound-stop').click(); r.stopped = playing.size; r.stopHidden = $('sound-stop').hidden;
      $('sound-results').querySelector('[aria-label="Add BRUH to the board"]').click();
      ${until(`document.querySelector('#sound-board .sound-play')`)}
      r.board = [...document.querySelectorAll('#sound-board .sound-play')].map((b) => b.textContent);
      r.added = $('sound-results').querySelector('[aria-label="Add BRUH to the board"]').textContent;
      r.overflow = $('sound-dialog').scrollWidth > $('sound-dialog').clientWidth;
      $('sound-tab-board').click(); const tile = document.querySelector('#sound-board .sound-play'); r.boardTab = !$('sound-board-view').hidden && $('sound-add-view').hidden;
      r.tile = tile.getBoundingClientRect().height >= 48 && getComputedStyle(document.querySelector('#sound-board .sound-remove')).display === 'none';
      return r`);
    await shot(A, 'web-5b-soundboard-phone.png');
    check('soundboard: a voice-bar button (still one row on a phone) opens it, on Add sounds while the board is empty; MyInstants top list, search, preview (■ while playing) and Stop (only while playing)',
      sb.oneRow && sb.right <= 390 && sb.label === 'Soundboard' && sb.open && sb.tab === 'truetrue' && sb.top.join() === 'VINE-BOOM,AIRHORN,SAD-TROMBONE' && /No sounds yet/.test(sb.empty)
        && sb.credit && sb.found.join() === 'BRUH,Bruh 2' && sb.preview.join() === 'https://www.myinstants.com/media/sounds/bruh.mp3' && sb.stopped === 0 && sb.previewing === '■' && sb.stopShown && sb.stopHidden, JSON.stringify(sb));
    check('soundboard: Add puts the sound on the board (a tile, no remove button until Edit), for everyone', sb.board.join() === 'BRUH' && sb.added === '✓ Added' && !sb.overflow && sb.boardTab && sb.tile
      && (await B.run(`return state.board.map((s) => s.name).join()`)) === 'BRUH', JSON.stringify(sb));
    await A.run(`document.querySelector('#sound-board .sound-play').click()`);
    await sleep(800);
    const heard = await B.run(`return { sounds, chat: [...document.querySelectorAll('#messages li')].some((li) => /BRUH|played/.test(li.textContent)) }`);
    check('soundboard: a tap plays it from MyInstants for everyone in the voice channel, and nothing shows in chat',
      heard.sounds.join() === 'https://www.myinstants.com/media/sounds/bruh.mp3' && !heard.chat, JSON.stringify(heard));
    const edit = await B.run(`$('sound-btn').click(); const r = { tab: $('sound-tab-board').getAttribute('aria-selected') }; $('sound-edit').click();
      const x = document.querySelector('#sound-board .sound-remove'); r.shown = getComputedStyle(x).display !== 'none'; r.label = $('sound-edit').textContent; x.click(); return r`);
    await sleep(700);
    const after = await A.run(`const r = { board: state.board.length, buttons: document.querySelectorAll('#sound-board .sound-play').length,
      add: $('sound-results').querySelector('[aria-label="Add BRUH to the board"]').textContent }; $('sound-dialog').close(); return r`);
    await B.run(`$('sound-dialog').close()`);
    check('soundboard: anyone can remove a sound with Edit (bob removes ann\'s)', edit.tab === 'true' && edit.shown && edit.label === 'Done' && after.board === 0 && after.buttons === 0 && after.add === '+ Add', JSON.stringify({ edit, after }));
    check('soundboard: MyInstants was asked once per search', instantsCalls.join() === '/en/index/us/,/en/search/?name=bruh', instantsCalls.join());
    // jam room, web side: view and listen only. A song with an imported track is made through the protocol (the web app
    // has no record/import controls; the desktop e2e records); the phone opens it, sees the waveform and plays it.
    const jamMade = await B.run(`send({ t: 'jam', do: 'new', name: 'Web jam', bpm: 100 });
      for (let i = 0; i < 40 && !jam.song; i++) await new Promise((r) => setTimeout(r, 100));
      const rate = 48000, n = rate * 2, wav = new DataView(new ArrayBuffer(44 + n * 2)); // a 2 s 16-bit mono WAV drone
      [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']].forEach(([o, t]) => [...t].forEach((ch, k) => wav.setUint8(o + k, ch.charCodeAt(0))));
      [[4, 36 + n * 2, 4], [16, 16, 4], [20, 1, 2], [22, 1, 2], [24, rate, 4], [28, rate * 2, 4], [32, 2, 2], [34, 16, 2], [40, n * 2, 4]].forEach(([o, v, w]) => (w === 4 ? wav.setUint32(o, v, true) : wav.setUint16(o, v, true)));
      for (let i = 0; i < n; i++) wav.setInt16(44 + i * 2, Math.sin(i / 20) * 16000, true);
      const bytes = new Uint8Array(wav.buffer);
      const blob = await upload(jam.song.id, { name: 'Drone', ext: 'wav', size: bytes.length, start: 0, in: 0, length: n }, { bytes });
      for (let i = 0; i < 40 && !jam.song.tracks.length; i++) await new Promise((r) => setTimeout(r, 100));
      return { open: $('jam-dialog').open, blob: jam.song.tracks[0]?.clips[0]?.blob === blob, rec: $('jam-rec').checkVisibility() ? 'shown' : 'none', imp: $('jam-import').closest('label').checkVisibility(), note: getComputedStyle(document.querySelector('.jam-note')).display }`);
    await shot(B, 'web-10-jam-computer.png');
    check('jam (web): a browser on a computer has no Record or import controls, only "record in the desktop app"', jamMade.open && jamMade.blob && jamMade.rec === 'none' && jamMade.imp === false && jamMade.note !== 'none', JSON.stringify(jamMade));
    const jamA = await A.run(`const b = document.querySelector('#jams .jam-song'); const r = { listed: b?.textContent, dot: b?.classList.contains('unread'), badge: $('jams-head').textContent.includes('experimental'), plus: getComputedStyle($('add-jam')).display };
      b.click(); for (let i = 0; i < 50 && !jam.peaks.size; i++) await new Promise((res) => setTimeout(res, 100));
      const shown = [...$('jam-dialog').querySelectorAll('button, input, select')].filter((e) => e.checkVisibility());
      Object.assign(r, { open: $('jam-dialog').open, rows: document.querySelectorAll('#jam-rows .jam-row').length, peaks: jam.peaks.size, readOnly: $('jam-name').readOnly && $('jam-bpm').readOnly && $('jam-beats').readOnly,
        dotAfter: document.querySelector('#jams .jam-song').classList.contains('unread'), drawer: document.body.classList.contains('drawer-open'), note: $('jam-dialog').textContent.includes('record in the desktop app'),
        controls: shown.map((e) => e.getAttribute('aria-label') ?? e.textContent).join(), mixLocked: shown.filter((e) => /^(Volume|Pan|Mono|Mute) /.test(e.getAttribute('aria-label'))).every((e) => e.disabled) });
      const head = document.querySelector('#jam-rows .jam-head-cell').getBoundingClientRect(), play = $('jam-play').getBoundingClientRect();
      r.fits = document.documentElement.scrollWidth <= 390 && head.right <= 391 && play.bottom < innerHeight && $('jam-dialog').getBoundingClientRect().width <= 390;
      $('jam-play').click(); await new Promise((res) => setTimeout(res, 800));
      r.playing = !!jam.playing && jam.playing.sources.length >= 1 && jam.ctx.state === 'running' && nowPos() > 0.3 * 48000; r.label = $('jam-play').getAttribute('aria-label');
      return r`);
    await shot(A, 'web-10-jam-phone.png');
    const paused = await A.run(`$('jam-play').click(); const r = { stopped: !jam.playing, at: jam.pos }; $('jam-close').click(); r.closed = !$('jam-dialog').open; return r`);
    check('jam (phone): the experimental Jams list (no +) shows the song with a dot; it opens read-only (the mix shown, locked), fitting 390 px, with its waveform; Play plays the mix, Stop stops',
      jamA.listed?.includes('Web jam') && jamA.dot && jamA.badge && jamA.plus === 'none' && jamA.open && jamA.rows === 1 && jamA.peaks === 1 && jamA.readOnly && !jamA.dotAfter && !jamA.drawer && jamA.note
        && !/Record|Delete|Import|\+ Track/.test(jamA.controls) && jamA.mixLocked && jamA.fits && jamA.playing && jamA.label === 'Stop' && paused.stopped && paused.at > 0.3 * 48000 && paused.closed, JSON.stringify({ jamA, paused }));
    // the record lock reaches the web app: a banner, and Record stays off
    const lockSeen = await A.run(`$('jams').querySelector('.jam-song').click(); await new Promise((r) => setTimeout(r, 300)); return true`)
      && await B.run(`send({ t: 'jam', do: 'lock', song: jam.song.id }); await new Promise((r) => setTimeout(r, 500)); return true`)
      && await A.run(`return { banner: $('jam-lock').textContent, rec: document.querySelector('#jams .jam-rec-dot')?.textContent, lock: recorders(), open: jam.openId, list: jam.list.map((s) => s.id) }`);
    await B.run(`send({ t: 'jam', do: 'unlock' }); await new Promise((r) => setTimeout(r, 400))`);
    const unlocked = await A.run(`const r = { banner: $('jam-lock').textContent }; $('jam-close').click(); return r`);
    check('jam (phone): while someone records, the song shows "<name> is recording" and the list a REC mark; it goes when they stop',
      /is recording/.test(lockSeen.banner) && lockSeen.rec === 'REC' && unlocked.banner === '', JSON.stringify({ lockSeen, unlocked }));
    await B.run(`send({ t: 'jam', do: 'delsong', song: jam.song.id }); await new Promise((r) => setTimeout(r, 600))`);
    check('jam: deleting the song closes it for its maker and empties everyone\'s list; nothing went to chat', await B.run(`return !$('jam-dialog').open && !jam.list.length`)
      && (await A.run(`return !jam.list.length && ![...document.querySelectorAll('#messages li')].some((li) => /jam/i.test(li.textContent))`)));
    const wake = await A.run(`return { api: 'wakeLock' in navigator, held: !!wakeLock && !wakeLock.released }`);
    console.log('info  wake lock', JSON.stringify(wake), '(headless Chrome may refuse it; a phone is the real test)');
    // phone tabs: each shows its own parts, all inside the 844 px screen; the call controls stay on every tab
    const TAB = (tab) => `document.querySelector('.tabs [data-tab="${tab}"]').click();
      const seen = (id) => { const e = document.querySelector(id); const r = e.getBoundingClientRect(); return e.checkVisibility({ visibilityProperty: true }) && r.height > 0 && r.right > 0 && r.top >= 0 && r.bottom <= innerHeight + 1; };
      return { title: getComputedStyle(document.querySelector('.chat-head'), '::after').content,
        ...Object.fromEntries(['.tabs', '#menu-btn', '#channel-title', '#notify-btn', '#channels', '#messages', '#chat-form', '#call-grid', '#voice-bar', '#mixer-btn', '.members'].map((id) => [id, seen(id)])) };`;
    const chat = await A.run(TAB('chat'));
    await shot(A, 'web-2-chat-tab.png');
    check('Chat tab: ☰ and the channel on top, messages, message box and call controls; no channel list (in the drawer), no call', chat['.tabs'] && chat['#menu-btn'] && chat['#channel-title'] && chat['#notify-btn'] && !chat['#channels'] && chat['#messages'] && chat['#chat-form'] && chat['#voice-bar'] && !chat['#call-grid'] && !chat['.members'], JSON.stringify(chat));
    const voice = await A.run(TAB('voice'));
    await shot(A, 'web-3-voice-tab.png');
    check('Voice tab: ☰ and "Voice" on top, the grid of who is in voice, controls and Mixer; no chat', voice['#menu-btn'] && voice.title === '"Voice"' && !voice['#channel-title'] && !voice['#notify-btn'] && voice['#call-grid'] && voice['#voice-bar'] && voice['#mixer-btn'] && !voice['#messages'] && !voice['#chat-form'], JSON.stringify(voice));
    const people = await A.run(TAB('people'));
    await shot(A, 'web-4-people-tab.png');
    check('People tab: ☰ and "People" on top, the member list', people['#menu-btn'] && people.title === '"People"' && people['.members'] && !people['#messages'] && !people['#call-grid'], JSON.stringify(people));
    // the grid: a tile per person (an initial, no sliders); tap someone for their volume, only for you
    const grid = await A.run(`const tiles = [...$('call-grid').children]; const tileOf = (n) => voiceTiles.get(state.members.find((m) => m.name === n).id).tile;
      const bob = tileOf('bob'); const me = tileOf('ann');
      const tb = [...$('call-grid').children].map((e) => e.getBoundingClientRect()), gb = $('call-grid').getBoundingClientRect(); const fits = tb.every((x, i) => x.top >= gb.top - 1 && x.bottom <= gb.bottom + 1 && tb.every((y, j) => i >= j || x.right <= y.left + 1 || y.right <= x.left + 1 || x.bottom <= y.top + 1 || y.bottom <= x.top + 1));
      const r = { tiles: tiles.length, fits, initial: bob.querySelector('.avatar').textContent,
        sliders: $('call-grid').querySelectorAll('input').length, meTappable: me.classList.contains('tappable') };
      bob.click(); r.open = $('person-dialog').open; r.name = $('person-name').textContent;
      const el = [...state.media.values()].find((m) => nameOf(m.peerId) === 'bob' && (m.el || m.gain));
      $('person-volume').value = 40; $('person-volume').dispatchEvent(new Event('input'));
      r.gain = (el.gain?.gain ?? el.el).value ?? el.el.volume; r.out = $('person-volume-out').textContent;
      $('person-mute').click(); r.badge = !bob.querySelector('.muted-badge').hidden; r.muted = (el.gain?.gain.value ?? el.el.volume) === 0;
      $('person-mute').click(); $('person-volume').value = 100; $('person-volume').dispatchEvent(new Event('input'));
      r.restored = (el.gain?.gain.value ?? el.el.volume) === 1; r.saved = JSON.parse(localStorage.people).bob; return r`);
    await shot(A, 'web-3b-person-dialog.png');
    await A.run(`$('person-dialog').close()`);
    check('Voice tab grid: a tile per person (initials, no sliders); tapping a friend opens their volume, only for you',
      grid.tiles === 2 && grid.fits && grid.initial === 'B' && !grid.sliders && !grid.meTappable && grid.open && grid.name === 'bob'
        && Math.abs(grid.gain - 0.4) < 1e-6 && grid.out === '40%' && grid.badge && grid.muted && grid.restored && grid.saved.volume === 1, JSON.stringify(grid));
    await A.run(TAB('voice'));
    await A.run(`$('mixer-btn').click()`); await sleep(500);
    const addApp = await A.run(`return [...document.querySelectorAll('#strips .strip.add')].map((b) => b.textContent).join('|') + ($('noise').querySelector('[aria-label="Input 1 type"]') ? '|type' : '')`);
    check('mixer has no Add app, Add guitar or Guitar type in the browser (no native engine)', !/Add app|Add guitar|type/.test(addApp), addApp);
    await shot(A, 'web-5-mixer.png');
    // a browser on a computer shares a screen through the browser's own picker (auto-accepted by the test flags)
    const share = await B.run(`const r = { button: !$('share-btn').hidden };
      $('share-btn').click(); r.dialog = $('share-dialog').open;
      r.thumbnails = getComputedStyle($('sources')).display !== 'none'; r.goLive = !$('share-start').disabled;
      return r`);
    await shot(B, 'web-6-share-dialog-computer.png');
    await B.run(`$('share-start').click()`); await sleep(3000);
    Object.assign(share, await B.run(`return { sharing: !!rtc.share, error: $('share-error').textContent, label: $('share-btn').getAttribute('aria-label') }`));
    check('browser on a computer: Share → browser picker → live', share.button && share.dialog && !share.thumbnails && share.goLive && share.sharing && share.label === 'Stop sharing', JSON.stringify(share));
    let frames = 0;
    for (let i = 0; i < 20 && !frames; i++) { await sleep(500); frames = await A.run(`const v = document.querySelector('#stage video'); return v ? v.getVideoPlaybackQuality().totalVideoFrames : 0`); }
    check('the phone sees the shared screen', frames > 0, `${frames} frames`);
    await B.run(`$('share-btn').click()`); await sleep(1000);
    check('stop sharing removes the tile on the phone', await A.run(`return !document.querySelector('#stage video')`));
    // camera: B (a computer) picks a device in the dialog; A (the phone) picks front/back, then flips
    // cameras show in the person's tile in the call grid (by name)
    const tileFrames = (t, name) => t.run(`const m = state.members.find((x) => x.name === ${JSON.stringify(name)}); const v = m && voiceTiles.get(m.id);
      return v && v.tile.classList.contains('has-video') ? { frames: v.video.getVideoPlaybackQuality().totalVideoFrames, w: v.video.videoWidth, camera: true, grid: !$('call-grid').hidden } : null`);
    const waitFrames = async (t, name) => { let r = null; for (let i = 0; i < 30 && !(r?.frames > 0); i++) { await sleep(500); r = await tileFrames(t, name); } return r; };
    const camB = await B.run(`$('camera-btn').click(); for (let i = 0; i < 40 && $('camera-start').disabled; i++) await new Promise((r) => setTimeout(r, 100));
      return { dialog: $('camera-dialog').open, options: [...$('camera-device').options].map((o) => o.text), preview: !!$('camera-preview').srcObject, error: $('camera-error').textContent }`);
    await sleep(500); // let the preview paint
    await shot(B, 'web-7-camera-dialog-computer.png');
    check('computer: Camera opens a dialog with a preview and the device list', camB.dialog && camB.preview && camB.options.length >= 1 && !camB.error, JSON.stringify(camB));
    await B.run(`$('camera-start').click()`);
    const sentB = await B.run(`return { on: !!rtc.camera, label: $('camera-btn').getAttribute('aria-label'), dialog: $('camera-dialog').open, own: voiceTiles.get(state.me)?.tile.classList.contains('has-video'), mirror: voiceTiles.get(state.me)?.tile.classList.contains('mirror'), grid: !$('call-grid').hidden, saved: localStorage.camera }`);
    check('computer: Turn on sends the camera, shown (mirrored) in your own tile; the grid appears above the chat', sentB.on && sentB.label === 'Stop camera' && !sentB.dialog && sentB.own && sentB.mirror && sentB.grid, JSON.stringify(sentB));
    const seenOnA = await waitFrames(A, 'bob');
    check('the phone sees bob\'s camera in his tile (a camera, not a screen share)', seenOnA?.frames > 0 && seenOnA.camera && (await A.run(`return !document.querySelector('#stage video')`)), JSON.stringify(seenOnA));

    const camA = await A.run(`$('mixer').close(); $('camera-btn').click(); for (let i = 0; i < 40 && $('camera-start').disabled; i++) await new Promise((r) => setTimeout(r, 100));
      const r = { options: [...$('camera-device').options].map((o) => o.text), error: $('camera-error').textContent }; $('camera-start').click();
      r.on = !!rtc.camera; r.flip = !voiceTiles.get(state.me)?.flip.hidden; return r`);
    check('phone: Camera offers Front / Back and goes live with a Flip button', camA.on && camA.flip && camA.options.join() === 'Front,Back' && !camA.error, JSON.stringify(camA));
    const seenOnB = await waitFrames(B, 'ann');
    check('the computer sees ann\'s camera in her tile', seenOnB?.frames > 0, JSON.stringify(seenOnB));
    const stage = await A.run(`document.querySelector('.tabs [data-tab="voice"]').click(); const g = $('call-grid').getBoundingClientRect();
      return { videos: $('call-grid').querySelectorAll('.ptile.has-video').length, overflow: document.documentElement.scrollWidth,
        fits: (() => { const tb = [...$('call-grid').children].map((e) => e.getBoundingClientRect()), gb = $('call-grid').getBoundingClientRect(); const fits = tb.every((x, i) => x.top >= gb.top - 1 && x.bottom <= gb.bottom + 1 && tb.every((y, j) => i >= j || x.right <= y.left + 1 || y.right <= x.left + 1 || x.bottom <= y.top + 1 || y.bottom <= x.top + 1)); return fits; })(), onScreen: g.bottom <= $('voice-bar').getBoundingClientRect().top + 1 }`);
    await sleep(1000);
    await shot(A, 'web-8-cameras-phone.png');
    check('phone Voice tab: both cameras in the grid, fitted without overlap, above the call controls', stage.videos === 2 && stage.overflow <= 390 && stage.fits && stage.onScreen, JSON.stringify(stage));
    const flip = await A.run(`const before = rtc.camera.stream.getVideoTracks()[0]; const id = rtc.camera.stream.id;
      await flipCamera(voiceTiles.get(state.me).flip);
      const after = rtc.camera?.stream.getVideoTracks()[0];
      return { newTrack: !!after && after !== before, oldStopped: before.readyState === 'ended', sameStream: rtc.camera?.stream.id === id,
        senders: [...rtc.peers.values()].every((p) => p.cameraSenders.every((s) => s.track === after)), saved: JSON.parse(localStorage.camera).facing }`);
    check('phone: Flip swaps the camera without renegotiating (same stream, senders on the new track)', flip.newTrack && flip.oldStopped && flip.sameStream && flip.senders && flip.saved === 'environment', JSON.stringify(flip));
    const f0 = (await tileFrames(B, 'ann'))?.frames ?? 0; await sleep(1500); const f1 = (await tileFrames(B, 'ann'))?.frames ?? 0;
    check('the computer keeps getting frames after the flip, same tile', f1 > f0, `${f0} → ${f1} frames`);
    const camSender = await B.run(`const p = [...rtc.peers.values()][0]; const s = p.cameraSenders[0]; const e = s.getParameters().encodings[0];
      let out = null; (await s.getStats()).forEach((r) => { if (r.type === 'outbound-rtp') out = r; });
      return { maxBitrate: e.maxBitrate, maxFramerate: e.maxFramerate, sent: out ? out.frameWidth + 'x' + out.frameHeight + ' @' + out.framesPerSecond : null }`);
    console.log('info  camera sender', JSON.stringify(camSender));
    check('camera sender is capped (bitrate, at most 30 fps)', camSender.maxBitrate >= 3e5 && camSender.maxBitrate <= 3e6 && camSender.maxFramerate > 0 && camSender.maxFramerate <= 30, JSON.stringify(camSender));
    await B.run(`$('camera-btn').click()`); await sleep(1500);
    check('Stop camera: his tile goes back to his initial on the phone', !(await tileFrames(A, 'bob')) && (await B.run(`return !rtc.camera && $('camera-btn').getAttribute('aria-label') === 'Camera'`)));
    await A.run(`$('mixer').close(); $('leave-btn').click()`); await sleep(1500);
    check('leaving stops the phone\'s camera and its tile goes away for others', !(await A.run(`return !!rtc.camera`)) && !(await tileFrames(B, 'ann')));
    check('iPhone: leaving cleans up', await A.run(`return state.media.size === 0`));
    check('leave works', await A.run(`return $('voice-bar').hidden && !state.inVoice`));
    // direct messages (live only): B opens one from ann's person card; ann, on the Voice tab, gets dots
    const dmSent = await B.run(`openPerson(state.members.find((m) => m.name === 'ann').id); $('person-dm').click();
      $('chat-input').value = 'psst https://example.com/dm'; $('chat-form').requestSubmit(); await new Promise((r) => setTimeout(r, 700));
      return { title: $('channel-title').textContent, texts: [...$('messages').children].map((li) => li.textContent), gif: $('gif-btn').hidden }`);
    check('DM: Message on a person opens @ann, says DMs aren\'t saved, shows the sent copy', dmSent.title === '@ann' && /aren't saved/.test(dmSent.texts[0]) && dmSent.texts.at(-1).endsWith('psst https://example.com/dm') && dmSent.gif, JSON.stringify(dmSent));
    const dmGot = await A.run(`${ON} const r = { tabDot: chatTab.classList.contains('unread'), menuDot: getComputedStyle($('menu-btn'), '::after').content !== 'none', pill: document.querySelector('#dms .dm.unread')?.textContent };
      $('menu-btn').click(); await wait(400); const b = document.querySelector('#dms .dm').getBoundingClientRect(); r.inDrawer = on(document.querySelector('#dms .dm'));
      document.querySelector('#dms .dm').click(); await wait(400);
      return Object.assign(r, { closed: !isOpen(), tab: document.body.dataset.tab, title: $('channel-title').textContent, last: $('messages').lastChild.textContent, link: $('messages').lastChild.querySelector('a')?.target,
        read: !chatTab.classList.contains('unread') && !document.querySelector('#dms .unread'), onScreen: b.right <= 390 && b.bottom <= innerHeight })`);
    await shot(A, 'web-9-dm-phone.png');
    check('DM: the phone gets a dot on the Chat tab, ☰ and @bob (in the drawer); opening it closes the drawer, shows the message and clears them', dmGot.tabDot && dmGot.menuDot && dmGot.inDrawer && dmGot.closed && dmGot.tab === 'chat' && dmGot.pill === '@bob' && dmGot.title === '@bob' && dmGot.last.endsWith('psst https://example.com/dm') && dmGot.link === '_blank' && dmGot.read && dmGot.onScreen, JSON.stringify(dmGot));
    // rename: bob clicks his name; everyone follows, and ann's saved volume for him moves to the new name
    await B.run(`$('me-name').click(); $('rename-input').value = 'bobby'; $('rename-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))`);
    await sleep(700);
    const renamed = { B: await B.run(`return { me: $('me-name').textContent, field: $('name').value, saved: localStorage.name }`),
      A: await A.run(`return { names: state.members.map((m) => m.name), title: $('channel-title').textContent, notice: $('messages').lastChild.textContent, people: Object.keys(JSON.parse(localStorage.people)) }`) };
    check('rename: bob is bobby everywhere, kept for his reconnects; ann\'s volume for him follows', renamed.B.me === 'bobby' && renamed.B.field === 'bobby' && renamed.B.saved === 'bobby'
      && renamed.A.names.includes('bobby') && renamed.A.title === '@bobby' && renamed.A.notice === 'bob is now bobby.' && renamed.A.people.includes('bobby') && !renamed.A.people.includes('bob'), JSON.stringify(renamed));

    // voice channels (bob is still in Lounge; ann made the room, so she's its admin): each is a "tap to join" button on
    // the phone's Voice tab; a different channel doesn't connect, the same one does
    await A.run(`admin('newvoice', { name: 'Jam' })`); await sleep(500);
    const tabs = await A.run(`${ON} $('menu-btn').click(); await wait(400);
      return { list: [...document.querySelectorAll('#voice-channels .voice-channel')].map((b) => [b.textContent, on(b) && b.getBoundingClientRect().height >= 40]),
        who: [...document.querySelectorAll('#voice-channels .voice-members li')].filter(on).map((li) => li.textContent).join() }`);
    await shot(A, 'web-9b-drawer-voice-channels.png');
    check('phone drawer: each voice channel listed (like a computer\'s sidebar), with who is in it', tabs.list.length === 2 && tabs.list.every(([, shown]) => shown) && tabs.list[1][0] === '🔊 Jam' && tabs.who === 'Bbobby', JSON.stringify(tabs));
    await A.run(`[...document.querySelectorAll('.voice-channel')].find((b) => b.textContent === '🔊 Jam').click()`); await sleep(2000);
    const apart = { ann: await A.run(`return rtc.peers.size`), bob: await B.run(`return rtc.peers.size`), lounge: await A.run(`return $('voice-channels').textContent`) };
    check('different voice channels don\'t connect; the list shows who is in Lounge', apart.ann === 0 && apart.bob === 0 && /Lounge.*bob.*Jam/s.test(apart.lounge), JSON.stringify(apart));
    await B.run(`[...document.querySelectorAll('.voice-channel')].find((b) => b.textContent === '🔊 Jam').click()`);
    const t2 = Date.now(); st = '';
    while (Date.now() - t2 < 15000 && st !== 'connected') { st = await A.run(`return [...rtc.peers.values()].map((p) => p.pc.connectionState).join()`); await sleep(200); }
    check('switching into the same channel connects', st === 'connected', `${Date.now() - t2} ms`);
    await A.run(`$('leave-btn').click()`); // B stays in the call: the room switcher below asks before leaving it


    // room switcher: B (a computer, still in voice) has a rail of its rooms; "+" joins another without the join screen.
    // Switching reloads the page, so the clicks run in a setTimeout (the evaluate returns first).
    const where = (t) => t.run(`return { joined: !$('app').hidden, room: state.address, voice: state.inVoice, rail: getComputedStyle($('rail')).display !== 'none',
      rooms: [...document.querySelectorAll('#rail-rooms button')].map((b) => b.getAttribute('aria-label') + (b.getAttribute('aria-current') === 'true' ? '*' : '')).join(),
      labels: [...document.querySelectorAll('#rail-rooms .avatar')].map((a) => a.textContent).join() }`);
    const railB = await where(B);
    const asked = await B.run(`$('rail-add').click();
      $('room-address').value = 'webtest2'; $('room-password').value = 'pw2'; $('room-form').requestSubmit(); const q = $('confirm-dialog').open ? $('confirm-text').textContent : ''; $('confirm-dialog').close(); return { q, room: state.address, open: $('room-dialog').open, enterJoins: $('room-form').querySelector('button:not([type="button"])')?.value === 'join' }`);
    check('computer: a rail of your rooms (this one current); joining another during a call asks first; Enter means Join', railB.rail && railB.rooms === 'webtest*' && /leave the call in webtest/.test(asked.q) && asked.room === 'webtest' && asked.open && asked.enterJoins,
      JSON.stringify({ railB, asked }));
    await B.run(`setTimeout(() => { $('room-form').requestSubmit(); $('confirm-yes').click(); })`); await sleep(3000);
    const movedB = await where(B);
    check('Join another room: lands joined in it, out of the call, both rooms in the rail (labelled W and W2)', movedB.joined && movedB.room === 'webtest2' && !movedB.voice && movedB.rooms === 'webtest,webtest2*' && movedB.labels === 'W,W2', JSON.stringify(movedB));
    const left = await A.run(`return { last: $('messages').lastChild.textContent, disabled: $('chat-input').disabled }`);
    check('DM: when bobby leaves (for another room), the conversation says so and its message box is off', left.last === 'bobby left.' && left.disabled, JSON.stringify(left));
    await B.run(`setTimeout(() => document.querySelector('#rail-rooms [aria-label="webtest"]').click())`); await sleep(3000);
    const backB = await where(B);
    check('clicking a room in the rail switches to it (the rail keeps its order)', backB.joined && backB.room === 'webtest' && backB.rooms === 'webtest*,webtest2', JSON.stringify(backB));
    await B.run(`const r = JSON.parse(localStorage.rooms); r.find((x) => x.address === 'webtest2').password = 'nope'; localStorage.rooms = JSON.stringify(r);
      setTimeout(() => document.querySelector('#rail-rooms [aria-label="webtest2"]').click())`); await sleep(3000);
    const failed = await B.run(`return { app: !$('app').hidden, error: $('connect-error').textContent, address: $('address').value, retry: !!sessionStorage.retry }`);
    check('a switch with a wrong saved password lands on the join screen with the error and that room', !failed.app && failed.error === 'Wrong password' && failed.address === 'webtest2' && !failed.retry, JSON.stringify(failed));
    // phones: the same rail, in the drawer
    const rowA = await A.run(`${ON} const hiddenClosed = !on($('rail')); $('menu-btn').click(); await wait(400);
      const b = document.querySelector('#rail-rooms [aria-current="true"]');
      return { hiddenClosed, current: b?.getAttribute('aria-label'), onScreen: on($('rail')) && !!b && on(b), add: on($('rail-add')), overflow: document.documentElement.scrollWidth }`);
    check('phone: your rooms and "+" in the drawer\'s rail', rowA.hiddenClosed && rowA.current === 'webtest' && rowA.onScreen && rowA.add && rowA.overflow <= 390, JSON.stringify(rowA));
    await A.run(`setTimeout(() => { $('rail-add').click(); $('room-address').value = 'webtest2'; $('room-password').value = 'pw2'; $('room-form').requestSubmit(); })`); await sleep(3000);
    const movedA = await where(A);
    check('phone: Join another room lands joined in it', movedA.joined && movedA.room === 'webtest2' && movedA.rooms === 'webtest,webtest2*', JSON.stringify(movedA));
    const errs = [...A.errors, ...B.errors];
    check('no page errors', !errs.length, errs.join(' / '));
  } catch (e) {
    check('run', false, e.message);
  } finally {
    procs.forEach((p) => p.kill());
    klipy.close();
    instants.close();
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(wrangler.pid), '/t', '/f'], { stdio: 'ignore' });
    else try { process.kill(-wrangler.pid); } catch {}
    await sleep(1500);
  }
  console.log(results.every(Boolean) ? 'all checks passed' : `${results.filter((r) => !r).length} check(s) failed`);
  process.exit(results.every(Boolean) ? 0 : 1);
})();
