const { app, BrowserWindow, Menu, dialog, ipcMain, desktopCapturer, net, session, shell, systemPreferences } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { driveUpload } = require('./drive-upload');
const { JAM } = require('./rules');
const { execFile, spawn } = require('child_process');
const { autoUpdater } = require('electron-updater');
const { startHost } = require('./host');
const fxInstall = require('./fx-install');
const macUpdate = require('./mac-update');

// Per-app sound for the mixer (Windows 11: WASAPI process loopback). Optional dependency: absent on mac.
let LoopbackCapture = null;
try { ({ LoopbackCapture } = require('loopback-capture')); } catch {}
const captures = new Map(); // key from the renderer -> LoopbackCapture

const PORT = 7777;
let host = null;
let picked = null; // { id, name } chosen in our share picker

function createWindow() {
  const win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 900, minHeight: 600,
    backgroundColor: '#1e1f22',
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  win.setMenuBarVisibility(false);
  win.webContents.on('did-start-loading', () => { // page reloads on disconnect
    [...captures.keys()].forEach(stopCapture);
    if (native.open) nativeRun('editor', { show: false }).then(() => nativeRun('close')).catch(() => {}); // the page reopens it if it rejoins voice
  });
  // Only our own page may load here: a remote page in this window would get window.pingFloyd (screens, app sound, host).
  // Not any file: either (a file dropped on the window would load, an .html one with window.pingFloyd).
  const page = pathToFileURL(path.join(__dirname, 'renderer', 'index.html')).href;
  const ours = (url) => url.split(/[?#]/)[0] === page;
  win.webContents.on('will-navigate', (e, url) => { if (!ours(url)) e.preventDefault(); });
  win.webContents.on('will-redirect', (e, url) => { if (!ours(url)) e.preventDefault(); });
  // A link in chat (target=_blank) opens in the user's browser: http(s) only, so no file:, smb: or app protocols
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {}); // e.g. no default browser
    return { action: 'deny' };
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  if (process.platform === 'darwin') systemPreferences.askForMediaAccess('microphone');
  // Win/Linux hide the menu bar but its shortcuts still fire (Ctrl+R reload drops the call). Mac keeps it for Cmd+C/V.
  else Menu.setApplicationMenu(null);

  // getDisplayMedia() in the page lands here; grant the source the user picked in our own picker.
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    if (!picked) return callback(null);
    // System audio loopback works on Windows and macOS 14.2+; Linux shares video only.
    const audio = request.audioRequested && process.platform !== 'linux' ? 'loopback' : undefined;
    callback({ video: picked, audio });
    picked = null;
  });

  ipcMain.handle('list-sources', async () => {
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 } });
    return sources.map((s) => ({ id: s.id, name: s.name, thumb: s.thumbnail.toDataURL() }));
  });

  ipcMain.handle('pick-source', (_e, src) => {
    picked = { id: String(src.id), name: String(src.name) };
  });

  ipcMain.handle('start-host', async (_e, password) => {
    if (host) {
      host.setPassword(password); // hosting again with a new password: use it instead of silently keeping the old one
    } else {
      const next = startHost({ port: PORT, password, dataFile: path.join(app.getPath('userData'), 'chat.json') });
      try { await next.ready; } catch (e) { throw new Error(`Could not host on port ${PORT}: ${e.message}`); }
      host = next;
    }
    // Tailscale addresses are 100.64.0.0/10; list them first so the host knows what to give friends.
    const ips = Object.values(os.networkInterfaces()).flat()
      .filter((i) => i.family === 'IPv4' && !i.internal).map((i) => i.address)
      .sort((a, b) => isTailscale(b) - isTailscale(a));
    return { ips };
  });

  // Asked when someone first turns their camera on, not at launch: most people never use it.
  ipcMain.handle('camera-access', () => process.platform !== 'darwin' || systemPreferences.askForMediaAccess('camera'));
  // checked on joining voice: with access off, Electron's getUserMedia still succeeds, with silence
  ipcMain.handle('mic-access', () => process.platform !== 'darwin' || systemPreferences.askForMediaAccess('microphone'));

  ipcMain.handle('list-apps', () => listApps());

  // name: an app from listApps, or null for every sound except Ping Floyd's own (screen share, no echo of friends)
  ipcMain.handle('start-app-audio', async (e, key, name) => {
    if (!LoopbackCapture || process.platform !== 'win32') throw new Error(appAudioMissing());
    let app = name && apps.find((a) => a.name === name);
    if (name && !(app && alive(app.pid))) app = (await listApps()).find((a) => a.name === name);
    if (name && !app) throw new Error(`${name} isn't open.`);
    const cap = new LoopbackCapture();
    const send = (chunk) => !e.sender.isDestroyed() && e.sender.send('app-audio', key, chunk);
    // both include child processes: Chrome plays sound from a child, and so does Ping Floyd itself
    try { name ? cap.start(app.pid, send) : cap.startSystemAudio(send, process.pid); } catch (err) {
      const build = Number(os.release().split('.')[2]);
      throw new Error(build < 20348 ? 'Capturing one app\'s sound needs Windows 11.' : `Could not capture ${app?.label ?? 'sound'}: ${err.message}`);
    }
    captures.set(key, cap);
  });

  ipcMain.handle('stop-app-audio', (_e, key) => stopCapture(key));

  ipcMain.handle('native-available', () => !!NATIVE_EXE);
  ipcMain.handle('native-call', (e, cmd, args) => {
    if (!NATIVE_EXE) throw new Error('The native guitar engine isn\'t in this build.');
    native.owner = e.sender; // events and PCM go to this window
    return nativeRun(String(cmd), args && typeof args === 'object' ? args : {});
  });

  ipcMain.handle('jam-file', (_e, cmd, args) => jamFiles(String(cmd), args && typeof args === 'object' ? args : {}));
  // Install free effects (fx-install.js: its own pinned URLs and hashes, the per-user VST3 folder); progress to the page
  let fxBusy = null;
  ipcMain.handle('fx-install', (e) => {
    if (!NATIVE_EXE) throw new Error('The native guitar engine isn\'t in this build.');
    return fxBusy ??= fxInstall.install({ progress: (text) => e.sender.send('fx-progress', text) }).finally(() => { fxBusy = null; });
  });

  ipcMain.handle('update-state', () => update);
  // Restart now (silent install, then relaunch), or open the new dmg (a mac copy that can't update itself). The URL is
  // ours, never the page's.
  ipcMain.handle('install-update', () => {
    if (update.url) return shell.openExternal(update.url);
    if (update.state !== 'ready') return;
    if (process.platform !== 'darwin') return autoUpdater.quitAndInstall(true, true);
    macRestart = true; // will-quit starts the swap
    app.quit();
  });

  createWindow();
  const check = () => checkForUpdates().catch((e) => console.warn('update check', e.message));
  check();
  setInterval(check, 30 * 60 * 1000); // an app left open finds a release within half an hour (a small file; releases come often)
});

// Updates come from the room server (server/worker.js, /update). Windows and Linux download in the background, check
// the sha512, and install on quit or from the footer's Restart button. macOS (ad-hoc signed: Squirrel.Mac refuses it)
// does the same with mac-update.js; a copy that can't replace itself gets a link to the new dmg instead.
const UPDATES = 'https://ping.shittydev.com/update'; // same as build.publish.url in package.json
const FEED = /^http:\/\/127\.0\.0\.1:\d+\//.test(process.env.PF_UPDATE_FEED ?? '') ? process.env.PF_UPDATE_FEED : UPDATES; // tests only: a local feed
const MAC_APP = path.resolve(process.execPath, '../../..'); // <name>.app/Contents/MacOS/<name>
const macWork = () => path.join(app.getPath('userData'), 'update');
const macFailed = () => path.join(app.getPath('userData'), 'pf-update.failed'); // the version whose swap rolled back
let macBusy = false, macRestart = false;
async function checkForUpdates() {
  if (!app.isPackaged) return;
  if (process.platform !== 'darwin') return autoUpdater.checkForUpdates();
  // net.fetch: the system proxy, like everything else (Node's fetch ignores it); it follows the redirects
  const feed = macUpdate.parseFeed(await (await net.fetch(`${FEED}/latest-mac.yml`)).text(), process.arch);
  if (!feed) return;
  if (!macUpdate.newer(feed.version, app.getVersion())) return void macUpdate.clean(macWork(), MAC_APP).catch(() => {}); // leftovers
  // a failed update stays a Download button until the next launch (no 130 MB retry every 30 min)
  if (macBusy || update.next === feed.version) return;
  const url = `${FEED}/${feed.url}`;
  let failed = '';
  try { failed = fs.readFileSync(macFailed(), 'utf8').trim(); } catch {} // none
  // the swap of this version failed and rolled back: don't download and fail again on every quit
  const reason = failed === feed.version ? 'It didn\'t install in the app last time.' : macUpdate.whyNot(MAC_APP);
  if (reason) return setUpdate({ state: 'available', next: feed.version, url, reason });
  macBusy = true;
  setUpdate({ state: 'downloading', next: feed.version, percent: 0, url: undefined, reason: undefined });
  try {
    await macUpdate.prepare({ fetch: (u, o) => net.fetch(u, o), url, feed, work: macWork(), app: MAC_APP, progress: (percent) => setUpdate({ percent }) });
    setUpdate({ state: 'ready' });
  } catch (e) {
    console.warn('mac update', e.message);
    setUpdate({ state: 'available', url, reason: `It couldn't install in the app: ${e.message}` });
  } finally { macBusy = false; }
}

// What the footer shows: this version, and an update on its way ('downloading', then 'ready'), or on mac 'available'.
// Kept here so a page reload (reconnect) shows it again.
let update = { current: app.getVersion() };
function setUpdate(changes) {
  update = { ...update, ...changes };
  BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('update', update));
}
autoUpdater.on('update-available', (info) => setUpdate({ state: 'downloading', next: info.version, percent: 0 }));
autoUpdater.on('download-progress', (p) => setUpdate({ percent: Math.floor(p.percent) }));
autoUpdater.on('update-downloaded', (info) => setUpdate({ state: 'ready', next: info.version }));
autoUpdater.on('error', () => update.state === 'downloading' && setUpdate({ state: undefined })); // retried at the next check

function stopCapture(key) {
  try { captures.get(key)?.stop(); } catch (e) { console.warn('stop capture', e); }
  captures.delete(key);
}

const appAudioMissing = () => (process.platform === 'win32'
  ? 'App sound isn\'t available in this build (the loopback-capture package is missing).'
  : 'Picking an app\'s sound works on Windows only for now.');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
let apps = []; // last listApps result: mix rebuilds reuse it instead of running PowerShell (~1 s) per app

// Apps with an open window: their sound can be picked in the mixer. name = process name (stable across restarts).
function listApps() {
  if (process.platform !== 'win32' || !LoopbackCapture) return Promise.reject(new Error(appAudioMissing()));
  const ps = 'Get-Process | Where-Object MainWindowTitle | Select-Object Id, ProcessName, Description | ConvertTo-Json -Compress';
  return new Promise((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true }, (err, out) => {
    if (err) return reject(err);
    const seen = new Set();
    apps = [].concat(JSON.parse(out || '[]'))
      .filter((p) => p.Id !== process.pid && !seen.has(p.ProcessName) && seen.add(p.ProcessName))
      .map((p) => ({ pid: p.Id, name: p.ProcessName, label: p.Description || p.ProcessName }))
      .sort((a, b) => a.label.localeCompare(b.label));
    resolve(apps);
  }));
}

const isTailscale = (ip) => { const [a, b] = ip.split('.').map(Number); return a === 100 && b >= 64 && b <= 127; };

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  nativeStop(); // pf-host quits when its stdin closes
  // macOS: the staged update replaces this app once we've exited (relaunched with our arguments after Restart to update)
  if (process.platform === 'darwin' && update.state === 'ready') {
    try {
      macUpdate.install(MAC_APP, macRestart ? process.argv.slice(1).filter((a) => !a.startsWith('-psn_')) : null,
        path.join(app.getPath('userData'), 'pf-update.log'), update.next, macFailed());
    } catch (e) { console.warn('mac update', e.message); }
  }
});

// ---------- native guitar engine (native-monitor/engine: pf-host, Windows and macOS)
// pf-host runs the interface (ASIO on Windows, CoreAudio on macOS) and the strip's rack of VST3 plug-ins in the
// driver's callback: PRE effects, the amp (the TONE3000 plug-in, or none for a hardware amp), POST effects. Commands go
// to its stdin as JSON lines, replies and events come back on stderr, and its stdout is two stereo buses as 16-bit
// 48 kHz PCM (b0L b0R b1L b1R): bus 0 (the guitar and the track) to the page as `native-pcm`, bus 1 (the vocal) as
// `native-pcm-voice`, like Add app's chunks (app-audio.js). Started on demand. Always the console protocol: the strips
// the page attached (`restore`; 'guitar' on bus 0, 'vocal' on bus 1), each with its own rack. shortcut: one Guitar and
// one Vocal strip at most; key the map by input key if more are wanted. A Vocal strip may take its input from an aux
// device (the built-in mic beside the interface), whose channels follow the interface's. After a crash it is restarted
// with the last device, aux device, racks and monitoring (the call goes on: the page's worklet plays silence meanwhile).
// A rack is saved per strip (the page's input.key) in userData/racks/<key>.json and restored when it opens. The page
// never names a file or a device type: effects are picked by the uid of a scanned plug-in (`pf-host --scan`, its own
// process, cached in userData/plugins.json), devices from what `list` offered, and a backing track by main's own dialog.
// A test copy (--mute-audio, which doesn't reach pf-host) or PF_NATIVE_NULL gets only pf-host's null device (no audio
// I/O, test tones) and never a real interface: nothing a test runs can play through speakers.
const NATIVE_TEST = !!process.env.PF_NATIVE_NULL || process.argv.includes('--mute-audio');
// Linux has no native engine (guitar isn't offered there, as on the web). macOS: Contents/Resources/pf-host, signed
// with the app; a child of the app, so macOS asks for the microphone as Ping Floyd (its Info.plist text).
const NATIVE_TYPE = { win32: 'ASIO', darwin: 'CoreAudio' }[process.platform];
// the interface: what `open` accepts (never other speaker APIs); Windows Audio too, so a laptop's built-in mic can carry a Vocal strip
const MAIN_TYPES = NATIVE_TEST ? ['null'] : { win32: ['ASIO', 'Windows Audio'], darwin: ['CoreAudio'] }[process.platform] ?? [];
const AUX_TYPE = NATIVE_TEST ? 'null' : { win32: 'Windows Audio', darwin: 'CoreAudio' }[process.platform];
const NULL_AUX = 'Null aux (test tones)'; // pf-host's aux null device takes any name; list's null entry is the main device's
const NATIVE_BIN = process.platform === 'win32' ? 'pf-host.exe' : 'pf-host';
const NATIVE_EXE = NATIVE_TYPE ? [app.isPackaged && path.join(process.resourcesPath, NATIVE_BIN),
  path.join(__dirname, 'native-monitor/engine/build/out/pf-host_artefacts/Release', NATIVE_BIN)].find((f) => f && fs.existsSync(f)) : null;
const native = { proc: null, ready: null, waiting: new Map(), id: 0, owner: null, open: null, opened: null, loaded: null, wasLoaded: false, crashes: [],
  strips: new Map(), listen: {}, aux: null, auxInputs: [], adding: null, plugins: null, scanning: null, track: null,
  takes: new Map() }; // jam take id -> null while armed, then its take.done (or { crashed }) until uploaded or dropped
// strips: 'guitar' | 'vocal' -> { key, rack, applied }, the strips attached in pf-host (guitar first, bus 0; vocal bus 1).
// listen: strip -> its Listen. rack: { amp: base64 state, ampOn, hear: 'both' | 'track', inputs: [i] | [i, i+1] (aux
// channels after the interface's), outputs: [o, o+1] (the engine's monitor pair), pre/post: [{ uid, state, bypass, slot }] }
// (slot: pf-host's id for a running effect, not saved). plugins: { plugins: [{ name, vendor, category, file, uid, bundle }], bad: [bundle] }
const RACK_KEY = /^[\w-]{1,64}$/;
const STRIPS = ['guitar', 'vocal'];
const SIDES = ['pre', 'post'];
const rackFile = (key) => path.join(app.getPath('userData'), 'racks', `${key}.json`);
const pluginsFile = () => path.join(app.getPath('userData'), 'plugins.json');
function writeJson(f, value) { // never a half-written file
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(value, (k, v) => (k === 'slot' ? undefined : v)));
  fs.renameSync(`${f}.tmp`, f);
}
function rackSave(id) {
  const s = native.strips.get(id);
  if (!s?.key) return;
  try { writeJson(rackFile(s.key), s.rack); } catch (e) { nativeSend({ event: 'error', message: `Your ${id} settings weren't saved: ${e.message}` }); }
}
const effects = (r) => SIDES.flatMap((s) => r[s] ?? []);
// the aux device's choices: the aux type's inputs, minus the interface itself
const auxDevices = () => (NATIVE_TEST ? [NULL_AUX] : native.auxInputs.filter((d) => !(native.open?.type === AUX_TYPE && native.open.device === d)));
function pluginsLoad() {
  try { native.plugins ??= JSON.parse(fs.readFileSync(pluginsFile(), 'utf8')); } catch {} // not scanned yet
  return native.plugins;
}
function pluginsSave(p) {
  native.plugins = p;
  try { writeJson(pluginsFile(), p); } catch (e) { console.warn('plugins', e.message); }
}

// pf-host --scan lists the VST3 effects in the standard folders, a line per file before it reads it. A file it crashes
// or hangs on (30 s) is left out from then on and the scan starts again without it.
function scanOnce(skip) {
  return new Promise((resolve) => {
    const p = spawn(NATIVE_EXE, ['--scan', ...skip.flatMap((f) => ['--skip', f])], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const found = [];
    let current = null, done = false, text = '', timer;
    const hang = () => { clearTimeout(timer); timer = setTimeout(() => p.kill(), 30000); };
    hang();
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      text += d;
      for (let i; (i = text.indexOf('\n')) >= 0; text = text.slice(i + 1)) {
        let m;
        try { m = JSON.parse(text.slice(0, i)); } catch { continue; }
        if (m?.scanning) current = m.scanning;
        if (m?.plugin) found.push({ ...m.plugin, bundle: current });
        if (m?.done) done = true;
      }
      hang();
    });
    p.on('error', () => resolve({ done: false }));
    p.on('exit', () => { clearTimeout(timer); resolve({ done, found, current }); });
  });
}
async function scanPlugins() {
  const bad = [...(pluginsLoad()?.bad ?? [])];
  for (let tries = 0; tries < 20; tries++) {
    const { done, found, current } = await scanOnce(bad);
    if (done) return pluginsSave({ plugins: found.filter((p) => p.name !== 'TONE3000'), bad }); // TONE3000 is the amp slot
    if (!current || bad.includes(current)) break;
    bad.push(current);
  }
  throw new Error('The plug-in scan failed.');
}

// Monitoring (Hear yourself): the guitar and the backing track, or the track only (default with a hardware amp, which
// monitors the guitar itself). Off is silence; Deafen turns it off.
const hearOf = (r) => r.hear ?? (r.ampOn === false ? 'track' : 'both');
// pf-host's master monitor: any strip's Listen (the guitar's in 'track' mode too: its backing track); each strip's own by mix
async function monitorCmd() {
  for (const [id, s] of native.strips) await nativeCmd('mix', { strip: id, monitor: !!native.listen[id] && (id !== 'guitar' || hearOf(s.rack) === 'both') });
  return nativeCmd('monitor', { on: [...native.strips.keys()].some((id) => native.listen[id]) });
}
const TRACK_DIALOG = { title: 'Backing track', properties: ['openFile'], filters: [{ name: 'Audio', extensions: ['wav', 'aiff', 'aif', 'flac', 'ogg', 'mp3'] }] };

// The saved channels if the open device (and aux device) has them, else its first input and outputs 1 + 2
const chans = (a, n, sizes) => Array.isArray(a) && sizes.includes(a.length) && a.every((c, k) => Number.isInteger(c) && c >= 0 && c < n && c === a[0] + k);
const device = () => { const { inputNames = [], outputNames = [], mainInputs = inputNames.length, aux = null, auxRate = null } = native.opened?.reply ?? {}; return { inputNames, outputNames, mainInputs, aux, auxRate }; };
const inOk = (a) => { const { inputNames, mainInputs } = device(); return chans(a, inputNames.length, [1, 2]) && (a[0] < mainInputs) === (a.at(-1) < mainInputs); }; // a pair never spans two devices
const engineRack = () => (native.strips.get('guitar') ?? native.strips.get('vocal'))?.rack ?? {}; // the monitor pair is the engine's
function routeOf(r) {
  const o = engineRack().outputs;
  return { inputs: inOk(r.inputs) ? r.inputs : [0], outputs: chans(o, device().outputNames.length, [2]) ? o : [0, 1] };
}
// pf-host's strip list: the attached ones (pf-host keeps at least one: with none, the last stays until the page closes)
async function sendStrips(ids = [...native.strips.keys()]) {
  ids = STRIPS.filter((id) => ids.includes(id));
  if (!ids.length) return;
  await nativeCmd('strips', { list: ids.map((id) => ({ id, inputs: routeOf(native.strips.get(id)?.rack ?? {}).inputs, bus: id === 'vocal' ? 1 : 0 })) });
  if (!ids.includes('guitar')) Object.assign(native, { loaded: null, wasLoaded: false }); // its amp went with its strip
}
// What the page draws: pf-host's rack (names, latency, bypass) and the channels. Brings our order in line with pf-host's.
async function rackView(id) {
  const s = native.strips.get(id);
  if (!s) throw new Error(`The ${id} strip isn't open.`);
  const r = await nativeCmd('rack', { strip: id });
  const all = effects(s.rack);
  for (const side of SIDES) s.rack[side] = r[side].map((x) => all.find((e) => e.slot === x.slot)).filter(Boolean);
  rackSave(id);
  return { strip: id, pre: r.pre, post: r.post, amp: r.amp, ampOn: r.ampOn, hear: id === 'guitar' ? hearOf(s.rack) : undefined, latencySamples: r.latencySamples,
    ...routeOf(s.rack), ...device(), auxDevices: auxDevices() };
}
async function rackAdd(id, side, index, e) {
  const p = pluginsLoad()?.plugins.find((x) => x.uid === e.uid);
  if (!p) throw new Error('it isn\'t installed (any more?)');
  native.adding = { ...p, strip: id }; // if pf-host dies now, this plug-in did it
  try { e.slot = (await nativeCmd('add', { strip: id, side, index, file: p.file, uid: p.uid })).slot; } finally { native.adding = null; }
}
// A strip's saved rack into pf-host (on restore, after a crash, and when another key's rack was running on it)
async function rackApply(id) {
  const s = native.strips.get(id), r = s.rack, strip = id, guitar = id === 'guitar', warn = (e) => console.warn('rack', e.message);
  const running = await nativeCmd('rack', { strip }).catch(() => ({ pre: [], post: [] }));
  for (const x of [...running.pre, ...running.post]) await nativeCmd('remove', { strip, slot: x.slot }).catch(warn);
  await nativeCmd('route', { strip, ...routeOf(r) }).catch(warn);
  await nativeCmd('amp', { strip, on: guitar && r.ampOn !== false }).catch(warn); // a vocal has no amp
  if (guitar && typeof r.amp === 'string') await nativeCmd('setState', { strip, state: r.amp }).catch(warn);
  for (const side of SIDES) {
    for (const e of r[side]) {
      e.slot = null;
      try {
        await rackAdd(id, side, 6, e);
        if (typeof e.state === 'string') await nativeCmd('setState', { strip, slot: e.slot, state: e.state });
        if (e.bypass) await nativeCmd('bypass', { strip, slot: e.slot, on: true });
      } catch (err) { nativeSend({ event: 'error', message: `An effect in your rack didn't load: ${err.message}` }); }
    }
  }
  s.applied = true;
  await monitorCmd().catch(warn); // this strip's monitor mode
  return rackView(id); // what didn't load is dropped
}
// The aux device in pf-host ({type, device} or {off: true}); its reply's channel names join the interface's
async function auxCmd(a) {
  const r = await nativeCmd('aux', a);
  if (native.opened) for (const k of ['inputNames', 'mainInputs', 'aux', 'auxLatencySamples', 'auxRate']) native.opened.reply[k] = r[k];
  return r;
}
const nativeSend = (ev) => native.owner && !native.owner.isDestroyed() && native.owner.send('native-event', ev);

function nativeStart() {
  if (native.proc) return native.ready;
  const proc = native.proc = spawn(NATIVE_EXE, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  native.ready = new Promise((resolve, reject) => {
    native.onReady = resolve;
    proc.once('error', reject);
    proc.once('exit', () => reject(new Error('The guitar engine didn\'t start.'))); // e.g. a missing DLL: no caller waits forever
  });
  native.ready.catch(() => {});
  let rest = Buffer.alloc(0), text = '';
  proc.stdout.on('data', (d) => {
    const all = rest.length ? Buffer.concat([rest, d]) : d;
    const n = all.length - (all.length % 8); // whole 4-channel frames only
    rest = all.subarray(n);
    if (!n || !native.owner || native.owner.isDestroyed()) return;
    // a frame is two 32-bit words (b0L b0R, b1L b1R): split them into the two stereo buses (copied first: Buffers may be unaligned)
    const src = new Uint32Array(n / 4), b0 = new Uint32Array(n / 8), b1 = new Uint32Array(n / 8);
    new Uint8Array(src.buffer).set(all.subarray(0, n));
    for (let k = 0; k < b0.length; k++) { b0[k] = src[2 * k]; b1[k] = src[2 * k + 1]; }
    native.owner.send('native-pcm', Buffer.from(b0.buffer));
    if (native.strips.has('vocal')) native.owner.send('native-pcm-voice', Buffer.from(b1.buffer)); // else silence: not sent
  });
  proc.stderr.setEncoding('utf8'); // a UTF-8 character split across two chunks stays whole
  proc.stderr.on('data', (d) => {
    text += d;
    for (let i; (i = text.indexOf('\n')) >= 0; text = text.slice(i + 1)) nativeLine(text.slice(0, i));
  });
  proc.stdin.on('error', () => {}); // it died: 'exit' handles that
  proc.on('exit', (code) => nativeExit(proc, code));
  // the plug-ins' states (the tone) change in their own windows: fetch them now and then to save, and to restore after a crash
  native.poll = setInterval(async () => {
    if (native.proc !== proc || native.polling) return;
    native.polling = true;
    for (const [id, s] of native.strips) {
      if (!s.applied) continue;
      const rack = s.rack, get = (slot) => nativeCmd('getState', { strip: id, slot }).then((r) => r.state, () => null);
      let changed = false;
      const amp = id === 'guitar' && await get(0);
      if (amp && amp !== rack.amp) { rack.amp = amp; changed = true; }
      for (const e of effects(rack)) {
        const state = e.slot && await get(e.slot);
        if (state && state !== e.state) { e.state = state; changed = true; }
      }
      if (changed && native.strips.get(id) === s && s.rack === rack && s.applied) rackSave(id); // still this strip's rack
    }
    native.polling = false;
  }, 5000);
  return native.ready;
}

function nativeLine(line) {
  let m;
  try { m = JSON.parse(line); } catch {}
  if (!m || typeof m !== 'object') return console.log('pf-host:', line); // a plug-in's own logging (a bare `null` line threw below)
  if (m.event === 'ready') return native.onReady(m);
  if (m.id) { native.waiting.get(m.id)?.(m); return native.waiting.delete(m.id); }
  if (m.event === 'closed') native.opened = null; // the interface went away
  if (m.event === 'track' && native.track) native.track.seek = m.pos; // where it comes back after a crash
  if (m.event === 'take.done') m = takeDone(m);
  nativeSend(m);
}

function nativeCmd(cmd, args = {}, ms = 20000) {
  if (!native.proc) return Promise.reject(new Error('The guitar engine isn\'t running.'));
  const id = ++native.id;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => native.waiting.get(id)?.({ ok: false, error: `the guitar engine didn't answer (${cmd})` }), ms);
    native.waiting.set(id, (m) => { clearTimeout(timer); native.waiting.delete(id); return m.ok ? resolve(m) : reject(new Error(m.error)); });
    native.proc.stdin.write(`${JSON.stringify({ ...args, id, cmd })}\n`);
  });
}

// The page's commands, checked here (it never picks a plug-in file). Opening the same device again, or loading the
// plug-in again, answers from what is already running: a mix rebuild must not reopen the interface.
async function nativeRun(cmd, args = {}) {
  await nativeStart();
  const slot = Number(args.slot), strip = args.strip ?? 'guitar', s = native.strips.get(strip);
  if (!STRIPS.includes(strip)) throw new Error('No such strip.');
  if (cmd === 'list') {
    const { types } = await nativeCmd('list');
    native.auxInputs = types.find((t) => t.type === AUX_TYPE)?.inputs ?? [];
    return { types: types.filter((t) => MAIN_TYPES.includes(t.type)), auxDevices: auxDevices() };
  }
  if (cmd === 'open') {
    const open = { type: String(args.type), device: String(args.device), buffer: [64, 128, 256].includes(args.buffer) ? args.buffer : 64 };
    if (!MAIN_TYPES.includes(open.type)) throw new Error('No such device.'); // only what list offers: never other speaker APIs
    const key = JSON.stringify(open);
    if (native.opened?.key === key) return native.opened.reply;
    native.open = open;
    native.opened = null;
    const reply = await nativeCmd('open', { ...open, rate: 48000 });
    native.opened = { key, reply };
    await sendStrips(); // another interface may have fewer channels
    for (const [id, x] of native.strips) if (x.applied) await nativeCmd('route', { strip: id, ...routeOf(x.rack) });
    return reply;
  }
  if (cmd === 'close') { // pf-host closes the aux device too
    native.open = native.opened = native.track = native.aux = null; // pf-host keeps the track loaded: unloaded below
    native.listen = {};
    await nativeCmd('track', { unload: true }).catch(() => {});
    nativeSend({ event: 'track', loaded: false });
    return nativeCmd('close');
  }
  if (cmd === 'aux') { // the Vocal's other input device (the built-in mic beside the interface), or {off: true}
    if (!native.opened) throw new Error('Open the interface first.');
    if (args.off) { native.aux = null; await auxCmd({ off: true }); } else {
      const name = String(args.device);
      if (!auxDevices().includes(name)) await nativeRun('list');
      if (!auxDevices().includes(name)) throw new Error('No such input device.');
      if (native.aux?.device !== name) {
        native.aux = null;
        await auxCmd({ type: AUX_TYPE, device: name });
        native.aux = { device: name };
      }
    }
    await sendStrips(); // strips on aux channels: routed again
    return s?.applied ? rackView(strip) : { ...device(), auxLatencySamples: native.opened?.reply.auxLatencySamples, auxDevices: auxDevices() };
  }
  if (cmd === 'load') { // the amp: the guitar's only
    if (!native.strips.has('guitar')) { native.strips.set('guitar', { key: null, rack: {}, applied: false }); await sendStrips(); } // restore follows
    native.loaded ??= nativeCmd('load', { strip: 'guitar' }).then((r) => { native.wasLoaded = true; return r; });
    return native.loaded.catch((e) => {
      native.loaded = null; // tried again next time (installed meanwhile)
      if (/not installed/.test(e.message)) return { missing: true };
      throw e;
    });
  }
  // attaches the strip with its saved rack (input.key), applied once per running engine; channel: its input from before the rack
  if (cmd === 'restore') {
    const key = String(args.key);
    if (!RACK_KEY.test(key)) throw new Error('Bad strip key.');
    if (s?.key === key && s.applied) return { restored: true, rack: await rackView(strip) };
    let rack = null;
    try { rack = JSON.parse(fs.readFileSync(rackFile(key), 'utf8')); } catch {} // none yet
    const r = rack && typeof rack === 'object' ? rack : { inputs: Number.isInteger(args.channel) && args.channel >= 0 ? [args.channel] : [0] };
    for (const side of SIDES) r[side] = (Array.isArray(r[side]) ? r[side] : []).filter((e) => typeof e?.uid === 'string').slice(0, 6);
    native.strips.set(strip, { key, rack: r, applied: false });
    try { await sendStrips(); } catch (e) { if (s) native.strips.set(strip, s); else native.strips.delete(strip); throw e; }
    return { restored: !!rack, rack: await rackApply(strip) };
  }
  if (cmd === 'detach') { // the strip left the mixer (its rack stays saved)
    if (!s) return {};
    await sendStrips([...native.strips.keys()].filter((id) => id !== strip)); // refused while its take is armed
    native.strips.delete(strip);
    delete native.listen[strip];
    await monitorCmd();
    return {};
  }
  if (cmd === 'forget') { // the strip was removed
    if (!RACK_KEY.test(String(args.key))) throw new Error('Bad strip key.');
    for (const x of native.strips.values()) if (x.key === args.key) Object.assign(x, { key: null, rack: {}, applied: false });
    return fs.promises.rm(rackFile(args.key), { force: true });
  }
  if (cmd === 'setState') { // the amp's state saved by an older version (the page's IndexedDB)
    if (strip !== 'guitar' || typeof args.state !== 'string' || !s?.applied) return {};
    s.rack.amp = args.state;
    rackSave(strip);
    return nativeCmd('setState', { strip, state: args.state });
  }
  if (cmd === 'plugins') { // the effects to pick from (never their files)
    if (args.rescan || !pluginsLoad()) await (native.scanning ??= scanPlugins().finally(() => { native.scanning = null; }));
    return native.plugins.plugins.map(({ name, vendor, category, uid }) => ({ name, vendor, category, uid }));
  }
  if (!s?.applied && ['rack', 'add', 'remove', 'move', 'bypass', 'amp', 'hear', 'route', 'getState'].includes(cmd)) throw new Error('The guitar engine isn\'t ready.');
  if (strip !== 'guitar' && ['amp', 'hear'].includes(cmd)) throw new Error('A vocal strip has no amp.');
  if (cmd === 'rack') return rackView(strip);
  if (cmd === 'add') {
    const side = args.side === 'post' ? 'post' : 'pre', e = { uid: String(args.uid), bypass: false };
    await rackAdd(strip, side, Number(args.index) || 0, e);
    s.rack[side].push(e); // rackView puts it in pf-host's order
    return rackView(strip);
  }
  if (cmd === 'remove' || cmd === 'move' || cmd === 'bypass') {
    const e = effects(s.rack).find((x) => x.slot === slot);
    if (!e) throw new Error('No such effect.');
    if (cmd === 'bypass') await nativeCmd('bypass', { strip, slot, on: e.bypass = !!args.on });
    else if (cmd === 'move') await nativeCmd('move', { strip, slot, side: args.side === 'post' ? 'post' : 'pre', index: Number(args.index) || 0 });
    else await nativeCmd('remove', { strip, slot });
    return rackView(strip);
  }
  if (cmd === 'getState') return nativeCmd('getState', { strip, slot: Number.isInteger(slot) ? slot : -1 });
  if (cmd === 'amp') { // TONE3000, or none (a hardware amp)
    s.rack.ampOn = !!args.on;
    await nativeCmd('amp', { strip, on: s.rack.ampOn });
    await monitorCmd(); // the default monitor mode follows the amp
    return rackView(strip);
  }
  if (cmd === 'hear') {
    if (!['both', 'track'].includes(args.mode)) throw new Error('Hear the guitar and track, or the track only.');
    s.rack.hear = args.mode;
    await monitorCmd();
    return rackView(strip);
  }
  if (cmd === 'route') { // the strip's input (one, or a stereo pair; aux channels after the interface's) and the engine's monitor pair
    const outputs = args.outputs ?? routeOf(s.rack).outputs;
    if (!inOk(args.inputs) || !chans(outputs, device().outputNames.length, [2])) throw new Error('No such channel on this interface.');
    s.rack.inputs = args.inputs;
    for (const x of native.strips.values()) x.rack.outputs = outputs;
    await nativeCmd('route', { strip, ...routeOf(s.rack) });
    for (const id of native.strips.keys()) if (id !== strip) rackSave(id);
    return rackView(strip);
  }
  if (cmd === 'monitor') { native.listen[strip] = !!args.on; return monitorCmd(); } // Listen per strip; Deafen sends them all off
  // the backing track: a file picked in main's own dialog (the page never names one), played into the outputs and the call
  if (cmd === 'trackFile') {
    if (!native.opened) throw new Error('Join voice first: the track plays through your interface.');
    const win = native.owner && BrowserWindow.fromWebContents(native.owner);
    const { canceled, filePaths } = NATIVE_TEST && process.env.PF_TEST_TRACK ? { filePaths: [process.env.PF_TEST_TRACK] } // tests can't click a dialog
      : await (win ? dialog.showOpenDialog(win, TRACK_DIALOG) : dialog.showOpenDialog(TRACK_DIALOG));
    if (canceled || !filePaths[0]) return native.track ? nativeCmd('track', {}) : { loaded: false };
    const track = { load: filePaths[0], loop: native.track?.loop ?? false, volume: native.track?.volume ?? 0.8, seek: 0 };
    const info = await nativeCmd('track', track);
    native.track = track;
    return info;
  }
  if (cmd === 'track') {
    if (!native.track || !native.opened) return { loaded: false };
    if (args.unload) { native.track = null; return nativeCmd('track', { unload: true }); }
    const t = {};
    if (typeof args.play === 'boolean') t.play = args.play;
    if (typeof args.loop === 'boolean') native.track.loop = t.loop = args.loop;
    if (Number.isFinite(args.volume)) native.track.volume = t.volume = Math.min(1, Math.max(0, args.volume));
    if (Number.isFinite(args.seek)) native.track.seek = t.seek = Math.max(0, args.seek);
    return nativeCmd('track', t);
  }
  if (cmd === 'editor') return nativeCmd('editor', args.slot === undefined ? { show: !!args.show } : { strip, slot: Number.isInteger(slot) ? slot : -1, show: !!args.show });
  if (cmd === 'stats') return nativeCmd('stats');
  if (cmd.startsWith('jam.')) return jamRun(cmd.slice(4), args);
  throw new Error(`Unknown guitar engine command: ${cmd}`);
}

// ---------- jam room (renderer/jam.js): pf-host plays a song's timeline (on the track bus: your monitor, and the call,
// so the room hears it with you) and records takes. The page names clips by blob id and takes by take id, never a path:
// main keeps the files, downloads and uploaded takes in userData/jam-cache/<blob>.<ext>, takes not uploaded yet in
// userData/takes/<take>.flac. A deleted song's files leave the cache (forget). shortcut: a deleted take's file stays in
// the cache until its song goes; prune by the room's songs if it grows.
const JAM_ID = /^[\w-]{1,100}$/; // the room's blob ids, or Google Drive file ids
const jamPath = (dir, id, ext) => {
  if (!JAM_ID.test(String(id)) || !JAM.EXTS.includes(ext)) throw new Error('No such clip.'); // what pf-host reads (by extension)
  return path.join(app.getPath('userData'), dir, `${id}.${ext}`);
};
const cached = (c) => jamPath('jam-cache', c?.blob, c?.ext);
const takeFile = (take, ext = 'flac') => jamPath('takes', take, ext === 'wav' ? 'wav' : 'flac'); // wav: pf-host's FLAC conversion failed
const trayFile = (take) => { // a take of the page's own tray (done or crashed, not armed)
  const t = native.takes.get(take);
  if (!t) throw new Error('No such take.');
  return takeFile(take, t.ext);
};
const jamInt = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const jamNum = (v, lo, hi, fallback) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback);
const jamBool = (v) => v === true;
// The disk side, with or without pf-host (the desktop app without it still caches downloads)
async function jamFiles(cmd, a) {
  if (cmd === 'has') return (Array.isArray(a.clips) ? a.clips : []).filter((c) => { try { return fs.existsSync(cached(c)); } catch { return false; } }).map((c) => c.blob);
  if (cmd === 'get') return fs.promises.readFile(cached(a));
  if (cmd === 'put') { // a download, or an imported file to upload
    if (!(a.bytes instanceof Uint8Array) || a.bytes.length > JAM.DRIVE_MAX) throw new Error('That file is too big.');
    const f = cached(a);
    await fs.promises.mkdir(path.dirname(f), { recursive: true });
    await fs.promises.writeFile(`${f}.tmp`, a.bytes);
    return fs.promises.rename(`${f}.tmp`, f);
  }
  if (cmd === 'take') return fs.promises.readFile(takeFile(a.take, a.ext)); // its bytes, to upload
  if (cmd === 'keep') { // uploaded: it is that blob now
    const f = cached({ blob: a.blob, ext: a.ext === 'wav' ? 'wav' : 'flac' });
    await fs.promises.mkdir(path.dirname(f), { recursive: true });
    await renameRetry(takeFile(a.take, a.ext), f);
    return void native.takes.delete(a.take);
  }
  if (cmd === 'drop') {
    await Promise.all(['flac', 'wav'].map((ext) => fs.promises.rm(takeFile(a.take, ext), { force: true, maxRetries: 3 })));
    return void native.takes.delete(a.take);
  }
  if (cmd === 'move') return renameRetry(cached(a), cached({ blob: a.to, ext: a.ext })); // an import: its blob id now
  if (cmd === 'forget') { // a deleted song's files
    for (const c of Array.isArray(a.clips) ? a.clips : []) await fs.promises.rm(cached(c), { force: true, maxRetries: 3 }).catch(() => {});
    return;
  }
  if (cmd === 'pending') { // takes not uploaded: done (the upload failed) or cut short (pf-host or the app stopped)
    const names = await fs.promises.readdir(path.join(app.getPath('userData'), 'takes')).catch(() => []);
    for (const n of names) {
      const take = n.split('.')[0];
      if (!JAM_ID.test(take) || native.takes.has(take) || compiling.has(take)) continue; // armed, known, or being compiled
      if (n.endsWith('.part.flac')) fs.promises.rm(path.join(app.getPath('userData'), 'takes', n), { force: true }).catch(() => {}); // a compile or conversion pf-host never finished
      else strand(take);
    }
    return [...native.takes.values()].filter(Boolean);
  }
  if (cmd === 'compile') { // tray passes back to back into a new take (pf-host jam.compile): {parts: [{take, in, length}]} -> its lanes
    const parts = Array.isArray(a.parts) ? a.parts : [];
    if (!parts.length || parts.length > JAM.LANES) throw new Error(`Pick 1 to ${JAM.LANES} passes.`);
    const checked = parts.map((p) => {
      const file = trayFile(p?.take), t = native.takes.get(p.take), spans = t.passes ?? t.lanes;
      const end = Array.isArray(spans) && spans.length ? Math.max(...spans.map((q) => q.in + q.length)) : JAM.RATE * 3600; // crashed: pf-host checks the file
      if (!Number.isInteger(p.in) || !Number.isInteger(p.length) || p.in < 0 || p.length < 1 || p.in + p.length > end) throw new Error('That pass isn\'t in its take.');
      return { file, in: p.in, length: p.length };
    });
    const take = crypto.randomUUID(), out = takeFile(take);
    compiling.add(take); // pending leaves its .part.flac alone meanwhile
    let lanes;
    try {
      await nativeStart();
      ({ lanes } = await nativeCmd('jam.compile', { parts: checked, out }, 300000)); // a worker thread in pf-host: up to 32 long passes
    } finally { compiling.delete(take); }
    const done = { take, ext: 'flac', size: fs.statSync(out).size, lanes };
    native.takes.set(take, done); // pending like any take until keep/drop
    return done;
  }
  if (cmd === 'drive') { // to the room's Google Drive from disk: only a session URL Google's upload API made (the room got it)
    if (!/^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\?/.test(String(a.url))) throw new Error('Not a Google Drive upload.');
    return driveUpload(a.url, a.take !== undefined ? takeFile(a.take, a.ext) : cached(a));
  }
  throw new Error(`Unknown jam file command: ${cmd}`);
}
// A take pf-host finished: the page gets take ids, not files, one per armed strip in `takes` (the first's also at the
// top). Each is <take>.flac, or <take>.flac.wav when pf-host couldn't convert it: renamed <take>.wav so the extension says what it is.
function takeDone(m) {
  const { file, dry, takes, ...rest } = m; // no paths for the page
  const all = (Array.isArray(takes) && takes.length ? takes : [{ file, latencySamples: m.latencySamples, passes: m.passes }]).map((t) => {
    const name = path.basename(String(t?.file)), take = name.split('.')[0], ext = name.endsWith('.flac') ? 'flac' : 'wav';
    if (!native.takes.has(take)) console.warn('jam: a take main.js didn\'t arm', t?.file);
    if (name.endsWith('.flac.wav')) try { fs.renameSync(t.file, takeFile(take, 'wav')); } catch (e) { console.warn('jam: take rename', e.message); }
    let size = 0;
    try { size = fs.statSync(takeFile(take, ext)).size; } catch {}
    const one = { strip: t.strip, take, ext, size, latencySamples: t.latencySamples, passes: t.passes };
    native.takes.set(take, { ...rest, ...one }); // pending until uploaded (keep) or dropped
    return one;
  });
  return { ...rest, take: all[0].take, ext: all[0].ext, size: all[0].size, takes: all };
}
// A take with no take.done (pf-host or the app stopped mid-take): its WAV is all but ~the last second (pf-host rewrites
// the header every second). Pending as { take, ext, crashed: true }; nothing on disk: forgotten.
// Windows: an antivirus or indexer may hold a fresh file for a moment (EBUSY/EPERM); try a few times before failing
async function renameRetry(from, to) {
  for (let k = 0; ; k++) {
    try { return await fs.promises.rename(from, to); } catch (e) {
      if (k >= 3 || !['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      await new Promise((ok) => setTimeout(ok, 100 * (k + 1)));
    }
  }
}
const compiling = new Set(); // take ids pf-host is compiling (jamFile compile)
function strand(take) {
  const flac = takeFile(take), wav = takeFile(take, 'wav');
  try { if (fs.existsSync(`${flac}.wav`)) fs.renameSync(`${flac}.wav`, wav); } catch (e) { console.warn('jam: take rename', e.message); }
  const ext = fs.existsSync(flac) ? 'flac' : fs.existsSync(wav) ? 'wav' : null;
  if (ext) native.takes.set(take, { take, ext, size: fs.statSync(takeFile(take, ext)).size, crashed: true }); else native.takes.delete(take);
}
// The page's jam commands for pf-host, checked (positions: whole 48 kHz samples)
async function jamRun(cmd, a) {
  const HOUR = JAM.RATE * 3600;
  if (['play', 'stop', 'state'].includes(cmd)) return nativeCmd(`jam.${cmd}`);
  if (cmd === 'seek') return nativeCmd('jam.seek', { pos: jamInt(a.pos, 0, HOUR, 0) });
  if (cmd === 'loop') { // {start, end}, or {} for off
    if (a.end === undefined) return nativeCmd('jam.loop', {});
    return nativeCmd('jam.loop', { start: jamInt(a.start, 0, HOUR, 0), end: jamInt(a.end, 0, HOUR, 0) });
  }
  if (cmd === 'record') return nativeCmd('jam.record', { on: jamBool(a.on) });
  if (cmd === 'tempo') { // the metronome: on the monitor only, never in the call or the take
    return nativeCmd('jam.tempo', { bpm: jamNum(a.bpm, 20, 300, 120), beats: jamInt(a.beats, 1, 12, 4), click: jamBool(a.click), level: jamNum(a.level, 0, 1, 0.5), countIn: jamInt(a.countIn, 0, 2, 0) });
  }
  if (cmd === 'mix') {
    const m = { track: jamInt(a.track, 0, 15, -1) };
    if (a.gain !== undefined) m.gain = jamNum(a.gain, 0, 2, 1);
    if (a.pan !== undefined) m.pan = jamNum(a.pan, -1, 1, 0);
    for (const k of ['mute', 'solo', 'stereo']) if (typeof a[k] === 'boolean') m[k] = a[k];
    return nativeCmd('jam.mix', m);
  }
  if (cmd === 'load') { // the song's tracks, each clip a cached blob or a take in the tray ({take, ...})
    const tracks = Array.isArray(a.tracks) ? a.tracks : [];
    if (tracks.length > 16 || tracks.reduce((n, t) => n + (t?.clips?.length ?? 0), 0) > 512) throw new Error('Too many tracks or clips.');
    return nativeCmd('jam.load', { tracks: tracks.map((t) => ({
      gain: jamNum(t.gain, 0, 2, 1), pan: jamNum(t.pan, -1, 1, 0), mute: jamBool(t.mute), solo: jamBool(t.solo), stereo: t.stereo !== false,
      clips: (Array.isArray(t.clips) ? t.clips : []).map((c) => {
        const file = c?.take !== undefined ? trayFile(c.take) : cached(c); // a tray take: auditioning it in place
        if (!fs.existsSync(file)) throw new Error('A clip isn\'t downloaded yet.');
        return { file, start: jamInt(c.start, 0, HOUR, 0), in: jamInt(c.in, 0, HOUR, 0), length: jamInt(c.length, 1, HOUR, 1) };
      }),
    })) });
  }
  if (cmd === 'arm') { // a new take file per strip (FLAC, 24-bit; a fresh name: pf-host refuses one that exists); {off: true} disarms
    if (a.off) { for (const [t, d] of native.takes) if (d === null) native.takes.delete(t); return nativeCmd('jam.arm', { file: null }); } // pf-host deletes the empty files
    const strips = a.strips ?? ['guitar'];
    if (!Array.isArray(strips) || !strips.length || strips.some((id, k) => !native.strips.has(id) || strips.indexOf(id) !== k)) throw new Error('Record needs a Guitar or Vocal strip.');
    const takes = strips.map((strip) => ({ strip, take: crypto.randomUUID() }));
    await fs.promises.mkdir(path.dirname(takeFile(takes[0].take)), { recursive: true });
    // adjust: the "Recording offset" (converter delay the driver doesn't report), in samples
    const reply = await nativeCmd('jam.arm', { takes: takes.map((t) => ({ strip: t.strip, file: takeFile(t.take) })), adjust: jamInt(a.adjust, -48000, 48000, 0) });
    for (const t of takes) native.takes.set(t.take, null); // armed: recording until take.done
    return { ...reply, take: takes[0].take, takes };
  }
  throw new Error(`Unknown jam command: ${cmd}`);
}

function nativeExit(proc, code) {
  if (native.proc !== proc) return;
  clearInterval(native.poll);
  native.proc = null;
  native.polling = false;
  native.waiting.forEach((done) => done({ ok: false, error: 'the guitar engine stopped' }));
  for (const [take, done] of native.takes) if (!done) strand(take); // the take it was recording
  const { open, wasLoaded, adding, aux } = native, applied = [...native.strips].filter(([, s]) => s.applied).map(([id]) => id);
  Object.assign(native, { opened: null, loaded: null, wasLoaded: false, adding: null, aux: null });
  for (const s of native.strips.values()) s.applied = false;
  if (adding) { // that plug-in took the engine down: out of the rack, and left out of the list from now on
    pluginsSave({ plugins: native.plugins.plugins.filter((p) => p.bundle !== adding.bundle), bad: [...native.plugins.bad, adding.bundle] });
    const s = native.strips.get(adding.strip);
    if (s) for (const side of SIDES) s.rack[side] = s.rack[side]?.filter((e) => e.uid !== adding.uid);
    rackSave(adding.strip);
    nativeSend({ event: 'error', message: `${adding.name} stopped the guitar engine, so it was taken out of your rack and the effects list.` });
  }
  if (!open || native.quitting) return;
  native.crashes = native.crashes.filter((t) => Date.now() - t < 60000);
  if (native.crashes.push(Date.now()) > 3) {
    native.open = null;
    return nativeSend({ event: 'error', message: 'The guitar engine keeps stopping. Check your interface\'s driver, or take out the last effect you added.' });
  }
  nativeSend({ event: 'restarting', code });
  setTimeout(async () => {
    if (native.open !== open) return; // the page closed the device (left voice) or opened another meanwhile
    try {
      await nativeRun('open', open); // attaches the strips again
      if (aux) await nativeRun('aux', aux).catch((e) => nativeSend({ event: 'error', message: `${aux.device} didn't reopen: ${e.message}` }));
      if (wasLoaded) await nativeRun('load');
      for (const id of applied) if (native.strips.has(id)) await rackApply(id);
      await monitorCmd(); // as it is now: a Deafen may have come meanwhile
      if (native.track) await nativeCmd('track', native.track).catch(() => { native.track = null; nativeSend({ event: 'track', loaded: false }); }); // paused where it was
      nativeSend({ event: 'restarted' });
    } catch (e) { nativeSend({ event: 'error', message: `The guitar engine stopped and couldn't restart: ${e.message}` }); }
  }, 500);
}

function nativeStop() {
  native.quitting = true;
  native.proc?.stdin.end(); // pf-host closes its device and quits when its stdin closes
}
