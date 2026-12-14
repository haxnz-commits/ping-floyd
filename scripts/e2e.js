// End-to-end check: starts two muted copies of the app with fake mic/camera, drives them over the
// Chrome DevTools protocol, and checks host/join, chat, voice (stereo Opus), latency readout and screen share.
// Usage: npm run e2e        (works on macOS, Windows, Linux; needs screen-capture permission for the share step)
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const electron = require('electron'); // path to the Electron binary

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

function launch(port, extraArgs = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pingfloyd-e2e-'));
  const proc = spawn(electron, [ROOT, `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`,
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--mute-audio',
    '--disable-backgrounding-occluded-windows', ...extraArgs], { stdio: 'ignore' });
  proc.dir = dir;
  return proc;
}

// Quit a launched copy and delete its temporary profile (wait for exit: Windows won't delete files in use).
async function stop(proc) {
  if (proc.exitCode === null) await new Promise((r) => { proc.once('exit', r); proc.kill(); });
  fs.rmSync(proc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

async function page(port, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const [t] = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      if (t?.webSocketDebuggerUrl) {
        // rewrite the host so this also works through a forwarded port (e.g. a Docker container)
        const ws = new WebSocket(t.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, `ws://127.0.0.1:${port}`));
        await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
        let n = 0;
        const pending = new Map();
        ws.on('message', (raw) => { const m = JSON.parse(raw); pending.get(m.id)?.(m); });
        const run = async (expr) => {
          const id = ++n;
          ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true, userGesture: true } }));
          const m = await new Promise((r) => pending.set(id, r));
          if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description);
          return m.result?.result?.value;
        };
        run.shot = async (file) => { // SHOTS=<folder> saves screenshots
          if (!process.env.SHOTS) return;
          const id = ++n;
          ws.send(JSON.stringify({ id, method: 'Page.captureScreenshot', params: { format: 'png' } }));
          const m = await new Promise((r) => pending.set(id, r));
          fs.writeFileSync(path.join(process.env.SHOTS, file), Buffer.from(m.result.data, 'base64'));
        };
        return run;
      }
    } catch {} // not up yet
    await sleep(500);
  }
  throw new Error(`app on port ${port} did not start`);
}

// replaces the (silent) fake mic with a tone so the receiver can measure real audio
const TONE = `const c = new AudioContext(); const o = c.createOscillator(); const d = c.createMediaStreamDestination();
  o.connect(d); o.start(); for (const p of rtc.peers.values()) await p.micSender.replaceTrack(d.stream.getAudioTracks()[0]);`;
const INBOUND = (kind) => `const out = []; for (const p of rtc.peers.values()) (await p.pc.getStats()).forEach((r) => {
  if (r.type === 'inbound-rtp' && r.kind === '${kind}') out.push({ mid: r.mid, bytes: r.bytesReceived, energy: r.totalAudioEnergy, w: r.frameWidth, h: r.frameHeight, fps: r.framesPerSecond });
}); return out;`;
const shot = (run, file) => run.shot(file);
const STATE = `return [...rtc.peers.values()].map((p) => p.pc.connectionState).join()`;
const WAIT = 'const wait = (ms) => new Promise((r) => setTimeout(r, ms));';

// Voice inputs in music mode (X in voice, stereo on, mixer closed). X's interface is a stereo tone on In 1 only,
// silence on In 2: a Voice input picks its interface input, so a vocal mic on In 2 doesn't carry the guitar on In 1.
async function voiceChecks(X) {
  // the sent mix's left and right RMS (dB) as lr
  const LR = `await rtc.rebuilding; await wait(400); const sp = new ChannelSplitterNode(rtc.actx, { numberOfOutputs: 2 }); const ms = rtc.actx.createMediaStreamSource(rtc.mic); ms.connect(sp);
    const an = [0, 1].map((c) => { const a = new AnalyserNode(rtc.actx, { fftSize: 2048 }); sp.connect(a, c); return a; }); await wait(150);
    const lr = an.map((a) => { const b = new Float32Array(2048); a.getFloatTimeDomainData(b); let s = 0; for (const v of b) s += v * v; return +(10 * Math.log10(s / 2048 || 1e-12)).toFixed(1); }); ms.disconnect();`;
  const input1 = (label, value) => `{ const c = $('noise').querySelector('[aria-label="Input 1 ${label}"]'); c.value = ${JSON.stringify(value)}; c.dispatchEvent(new Event('change')); }`;
  const voice = await X(`${WAIT} const realOpen = rtc.openInput; const c = new AudioContext(); const o = new OscillatorNode(c, { frequency: 220 });
    const m = new ChannelMergerNode(c, { numberOfInputs: 2 }); o.connect(m, 0, 0); const d = new MediaStreamAudioDestinationNode(c, { channelCount: 2 });
    m.connect(d); o.start(); rtc.openInput = async () => new MediaStream([d.stream.getAudioTracks()[0].clone()]);
    $('mixer').showModal(); await fillDevices(); await rtc.restartMic(); renderMixer(); const r = { stereo: rtc.stereo, select: !!$('noise').querySelector('[aria-label="Input 1 channel"]') };
    ${input1('channel', '1')} { ${LR} r.in2 = lr; } ${input1('channel', '0')} { ${LR} r.in1 = lr; } ${input1('channel', 'both')} { ${LR} r.both = lr; }
    rtc.openInput = realOpen; await rtc.restartMic(); c.close(); return r`);
  check('music mode: a Voice input picks In 1 (centred) or In 2 (silent here); both stays stereo', voice.stereo && voice.select && voice.in2[0] < -80 && voice.in2[1] < -80
    && Math.abs(voice.in1[0] - voice.in1[1]) < 0.5 && voice.in1[0] > -10 && voice.both[1] < -80 && voice.both[0] > -10, JSON.stringify(voice));
  // an unplugged voice mic falls back to the default and keeps its id; on another port it's found by its saved name
  const missing = await X(`${WAIT} rtc.inputs.push({ id: 'unplugged-mic', gain: 1, muted: false }); await rtc.restartMic(); const v = rtc.inputs[1];
    const r = { voice: [rtc.part(v).stream?.getAudioTracks()[0].readyState, v.id] };
    const dev = (await navigator.mediaDevices.enumerateDevices()).find((d) => d.kind === 'audioinput' && !/^(default|communications)$/.test(d.deviceId));
    Object.assign(v, { id: 'moved-mic', label: dev.label }); await rtc.restartMic(); r.byName = v.id === dev.deviceId;
    rtc.inputs.pop(); await rtc.restartMic(); $('mixer').close(); return r`);
  check('a missing voice mic uses the default and keeps its id; found by its name on a new id', missing.voice.join() === 'live,unplugged-mic' && missing.byName, JSON.stringify(missing));
}

// The native guitar engine (main.js runs pf-host) on X, in voice: test copies (--mute-audio) get only pf-host's null
// device (internal clock, 4 test-tone inputs, 4 outputs, no audio I/O). Guitar is offered only with it; the strip streams
// it into the mix and to Y, picks its channels, its amp (or none) and effects (any installed VST3: skipped without one),
// plays a backing track (PF_TEST_TRACK: main's file dialog can't be clicked), saves its rack (in X's userData, dir),
// survives pf-host being killed, and closes the device when it goes. xPid: X's Electron.
async function nativeChecks(X, Y, xPid, dir) {
  const ok = await X('return rtc.nativeOk');
  if (!ok) return console.log('SKIP  native guitar engine (pf-host not built: npm run native:build)');
  const without = await X(`${WAIT} $('mixer').showModal(); await fillDevices(); rtc.nativeOk = false; renderMixer();
    const r = { tiles: [...$('strips').querySelectorAll('.strip.add')].map((b) => b.textContent).join('|'), type: !!$('noise').querySelector('[aria-label="Input 1 type"]') };
    rtc.nativeOk = true; renderMixer(); r.withTiles = [...$('strips').querySelectorAll('.strip.add')].map((b) => b.textContent).join('|'); return r`);
  check('native only: Add guitar, Add vocal and the Guitar type show only with the native engine (pf-host)', without.tiles === '+Add input|♪Add app' && !without.type && without.withTiles === '+Add input|Add guitar|Add vocal|♪Add app', JSON.stringify(without));
  const METER = `await rtc.rebuilding; await wait(600); const a = rtc.part(rtc.inputs[0])?.meter, b = new Float32Array(512); let s = 0;
    for (let k = 0; k < 4; k++) { await wait(30); a.getFloatTimeDomainData(b); for (const v of b) s += v * v; } const rms = 20 * Math.log10(Math.sqrt(s / 2048) || 1e-9);`;
  // Y's view of X's streams: the guitar (its own track, labelled 'guitar') and the voice, with each one's received audio energy
  const STREAMS = `const all = [...state.media.values()], g = all.filter((m) => m.guitar), x = g[0]?.peerId, v = all.filter((m) => m.peerId === x && !m.guitar && !m.camera && !m.tile);
    const e = {}; for (const p of rtc.peers.values()) (await p.pc.getStats()).forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'audio') e[r.trackIdentifier] = r.totalAudioEnergy; });
    const en = (m) => e[m?.stream.getAudioTracks()[0]?.id] ?? 0;`;
  const on = await X(`${WAIT} const q = (l) => $('mixer').querySelector(\`[aria-label="Input 1 \${l}"]\`);
    rtc.inputs[0].muted = true; q('type').value = 'guitar'; q('type').dispatchEvent(new Event('change')); await rtc.rebuilding;
    const r = { guitarMuted: rtc.inputs[0].muted, engine: !!q('engine'), second: $('strips').querySelector('[aria-label="Add guitar to the mix"]').disabled };
    rtc.setInputMuted(0, true); renderMixer(); r.mutedLine = $('noise').querySelector('.muted-line')?.textContent; rtc.setInputMuted(0, false);
    const f = $('strips').querySelector('[aria-label="Input 1 level"]'); f.value = 18; f.dispatchEvent(new Event('input'));
    ${METER} renderMixer(); const part = rtc.part(rtc.inputs[0]);
    Object.assign(r, { rms, device: q('device')?.value, buffer: q('buffer')?.value, latency: $('noise').querySelector('.guitar-row .late')?.textContent,
      open: !!q('open TONE3000'), get: !!$('noise').querySelector('a[href*="tone3000.com/plugin"]'), error: part?.error, native: part?.native,
      inApp: ['Load amp (.nam)', 'Load cab (.wav)', 'Browse TONE3000', 'amp drive', 'amp level', 'noise gate', 'switch to Native', 'interface'].filter((l) => q(l))
        .concat(['.tone-card', '.meter.in'].filter((c) => $('mixer').querySelector(c)), /≈|Too late/.test($('noise').textContent) ? ['in-app latency'] : []),
      hear: $('strips').querySelector('section[aria-label="Input 1"] .lamp.listen')?.title,
      asio: [asioFor('Analogue 1 + 2 (Focusrite USB Audio)', [{ name: 'ASIO Stadium' }, { name: 'Focusrite USB ASIO' }]), asioFor('Microphone (Logitech BRIO)', [{ name: 'ASIO Stadium' }, { name: 'Focusrite USB ASIO' }], ['Analogue 1 + 2 (Focusrite USB Audio)']),
        asioFor('Microphone (Logitech BRIO)', [{ name: 'ASIO Stadium' }, { name: 'Focusrite USB ASIO' }]),
        ...['Quad Cortex (1+2) (Quad Cortex)', 'Analogue 1 + 2 (Focusrite USB Audio)'].map((l) => asioFor(l, ['ASIO Stadium', 'Focusrite Thunderbolt ASIO', 'Focusrite USB ASIO', 'Voicemeeter Virtual ASIO', 'NeuralDSP Quad Cortex'].map((name) => ({ name }))))].map((d) => d.name).join('|') });
    const devices = nativeState.devices; nativeState.devices = []; renderMixer(); r.noAsio = $('noise').querySelector('.guitar-row').textContent; nativeState.devices = devices; renderMixer();
    return r`);
  check('native guitar: a strip made Guitar runs native at once (no engine choice), unmuted; one guitar at a time; a muted guitar says so',
    on.guitarMuted === false && !on.engine && on.second && /^Muted: friends can't hear your guitar/.test(on.mutedLine), JSON.stringify(on));
  check('native guitar: the null device streams its tone through pf-host into the mix; latency readout; Open TONE3000 or the install link; Listen says where; none of the in-app amp controls',
    on.device === 'Null (test tone)' && on.buffer === '64' && on.rms > -40 && !on.error && /^You hear yourself \d+\.\d ms late: (feels instant|playable|OK|laggy)$/.test(on.latency)
      && (on.open || on.get) && /on your interface's outputs/.test(on.hear) && !on.inApp.length, JSON.stringify(on));
  check('native guitar: no interface listed says what\'s needed (Windows: an ASIO driver)', process.platform === 'win32'
    ? /Guitar needs an audio interface with an ASIO driver\..*driver from its maker/.test(on.noAsio) : /Guitar needs an audio interface\..*Audio MIDI Setup/.test(on.noAsio), on.noAsio);
  check('native guitar: the ASIO driver matching the interface\'s Windows name (most brand words, USB breaks a tie), else one matching another input, else the first',
    on.asio === 'Focusrite USB ASIO|Focusrite USB ASIO|ASIO Stadium|NeuralDSP Quad Cortex|Focusrite USB ASIO', on.asio);
  const sending = await X(`${WAIT} const live = () => [...rtc.peers.values()].map((p) => p.guitarSender?.track?.readyState).join();
    for (let k = 0; k < 50 && !/^live(,live)*$/.test(live()); k++) await wait(100); return { guitar: !!rtc.guitar, live: live() }`);
  check('guitar track: X sends its guitar on its own sender (rtc.guitar), live to every peer', sending.guitar && /^live(,live)*$/.test(sending.live), JSON.stringify(sending));
  const heard = () => Y(`${WAIT} for (let k = 0; k < 50 && ![...state.media.values()].some((m) => m.guitar); k++) await wait(100); ${STREAMS}
    return { guitars: g.length, kind: rtc.remoteKinds.get(g[0]?.stream.id), el: g[0]?.el?.tagName, tile: !!g[0]?.tile || [...document.querySelectorAll('#stage video, #call-grid video')].some((el) => el.srcObject === g[0]?.stream),
      voices: v.length, guitar: en(g[0]), voice: en(v[0]) }`);
  const h0 = await heard(); await sleep(1500); const h1 = await heard();
  const gotG = h1.guitar - h0.guitar, gotV = h1.voice - h0.voice;
  check('guitar track: Y gets one guitar stream from X (labelled guitar, an <audio>, never a tile), X\'s voice a separate stream',
    h1.guitars === 1 && h1.kind === 'guitar' && h1.el === 'AUDIO' && !h1.tile && h1.voices === 1, JSON.stringify(h1));
  check('native guitar: friends receive it on the guitar stream, not in the voice stream', gotG > 0.005 && gotV < 0.005, `guitar +${gotG.toFixed(4)}, voice +${gotV.toFixed(4)}`);
  const mute = await Y(`${STREAMS} const el = g[0].el, vel = v[0].el, vol = vel.volume, b = $('jam-guitars-off'), r = { label: b.getAttribute('aria-label') ?? b.textContent };
    const silent = () => el.muted || el.volume === 0, same = () => !vel.muted && vel.volume === vol;
    b.click(); r.off = [state.guitarsOff, b.getAttribute('aria-pressed'), silent(), same()].join(); r.saved = localStorage.guitarsOff;
    b.click(); r.on = [state.guitarsOff, b.getAttribute('aria-pressed'), !silent(), same()].join();
    openPerson(x); const t = () => $('person-dialog').querySelector('[aria-label="Mute guitar"], [aria-label="Unmute guitar"]'); r.slider = !!$('person-dialog').querySelector('[aria-label="Guitar volume"]');
    t().click(); r.pm = [person(nameOf(x)).guitarMuted, t().getAttribute('aria-label'), silent(), same()].join();
    t().click(); r.pu = [person(nameOf(x)).guitarMuted, !silent(), same()].join(); $('person-dialog').close(); return r`);
  check('guitar track: Y\'s "Mute friends\' guitars" silences X\'s guitar and leaves the voice; off again restores it', mute.off === 'true,true,true,true' && mute.on === 'false,false,true,true', JSON.stringify(mute));
  check('guitar track: the person dialog\'s Guitar volume and Mute guitar silence only their guitar', mute.slider && mute.pm === 'true,Unmute guitar,true,true' && mute.pu === 'false,true,true', JSON.stringify(mute));
  // a Vocal strip beside the guitar: on the guitar's device, its IN offers Other inputs (pf-host's null aux), and Y hears it on X's voice stream
  const UNTILV = `const until = async (f) => { for (let k = 0; k < 100 && !f(); k++) await wait(100); };`;
  const v0 = await heard();
  const vocal = await X(`${WAIT} ${UNTILV} $('strips').querySelector('[aria-label="Add vocal to the mix"]').click(); await until(() => rtc.nativeStrips().join() === 'guitar,vocal' && rtc.part(rtc.inputs[1])?.native);
    const q = (l) => $('mixer').querySelector(\`[aria-label="Input 2 \${l}"]\`), pick = q('input channels'), p = rtc.part(rtc.inputs[1]);
    const r = { type: rtc.inputs[1].type, devices: [rtc.part(rtc.inputs[0]).native.name, p.native.name].join(), groups: [...pick.querySelectorAll('optgroup')].map((g) => g.label).join(),
      aux: [...pick.options].filter((o) => o.value.startsWith('aux:')).map((o) => o.value).join(), amp: !!q('amp') };
    pick.value = 'aux:Null aux (test tones)'; pick.dispatchEvent(new Event('change')); await until(() => p.native.rack.aux && p.native.rack.inputs.join() === String(p.native.rack.mainInputs));
    const f = $('strips').querySelector('[aria-label="Input 2 level"]'); f.value = 18; f.dispatchEvent(new Event('input')); // the aux tones are quiet (−26 dBFS)
    return Object.assign(r, { nativeAux: rtc.nativeAux, strips: rtc.nativeStrips().join(), rack: [p.native.rack.aux, p.native.rack.inputs, p.native.rack.mainInputs].join('/') })`);
  check('vocal strip: Add vocal opens on the guitar\'s device (no AMP); its IN lists Interface and Other inputs; picking the null aux opens it beside the interface',
    vocal.type === 'vocal' && vocal.devices === 'Null (test tone),Null (test tone)' && vocal.groups === 'Interface,Other inputs' && vocal.aux === 'aux:Null aux (test tones)' && !vocal.amp
      && vocal.nativeAux === 'Null aux (test tones)' && vocal.strips === 'guitar,vocal', JSON.stringify(vocal));
  // the null aux counts as a mic (rtc.onMic): Solo never monitors it, Listen asks first, a reconnect's Listen doesn't re-arm it.
  // pf-host's monitor bus peak (levels events) says what plays on the outputs
  const mic = await X(`${WAIT} ${UNTILV} let peak = -100; window.pingFloyd.native.onEvent((ev) => { if (ev.event === 'levels') peak = Math.max(peak, ev.bus.monitor.peak); });
    const mon = async () => { await wait(300); peak = -100; await wait(600); return peak; }, lamp = (k) => $('strips').querySelector(\`section[aria-label="Input 2"] .lamp.\${k}\`), v = rtc.inputs[1];
    const r = { onMic: rtc.onMic(v) };
    lamp('solo').click(); r.solo = [v.solo, await mon()]; lamp('solo').click();
    lamp('listen').click(); await wait(100); r.asked = $('confirm-dialog').open && $('confirm-text').textContent; r.before = v.listen;
    $('confirm-yes').click(); r.listen = [v.listen, await mon()];
    const was = sessionStorage.retry; saveRetry(state.address); r.saved = JSON.parse(sessionStorage.retry).listen.join(); if (was === undefined) delete sessionStorage.retry; else sessionStorage.retry = was;
    rtc.setListen(1, false); renderMixer();
    v.listen = true; rtc.listenFor.delete(v); rtc.applyMonitor(); r.restored = [v.listen, await mon()]; renderMixer(); return r`);
  check('vocal strip on a mic: Solo doesn\'t monitor it; Listen asks first, then monitors; not saved for a reconnect, and a reconnect\'s Listen doesn\'t re-arm it',
    mic.onMic && mic.solo[0] === true && mic.solo[1] < -80 && /^Hear Null aux \(test tones\) on .+\? Use headphones: speakers feed back into the mic\.$/.test(mic.asked) && !mic.before
      && mic.listen[0] === true && mic.listen[1] > -60 && !mic.saved.split(',').includes('1') && mic.restored[0] === false && mic.restored[1] < -80, JSON.stringify(mic));
  await sleep(1500); const v1 = await heard();
  const SENDG = `${WAIT} $('strips').querySelector('[aria-label="Input 1 send to voice"]').click(); await rtc.rebuilding; await wait(300);`;
  await X(SENDG); const v2 = await heard(); await sleep(1500); const v3 = await heard(); await X(SENDG);
  const vg = { voice: v1.voice - v0.voice, offGuitar: v3.guitar - v2.guitar, offVoice: v3.voice - v2.voice, voices: v3.voices, guitars: v3.guitars };
  check('vocal strip: Y hears it on X\'s voice stream; with the guitar\'s Send off the guitar stream goes quiet and the voice still carries the vocal',
    vg.voice > 0.001 && vg.offGuitar < 0.005 && vg.offVoice > 0.001 && vg.voices === 1 && vg.guitars === 1, JSON.stringify(vg));
  const unvocal = await X(`${WAIT} ${UNTILV} $('strips').querySelector('[aria-label="Remove input 2"]').click(); await until(() => rtc.inputs.length === 1 && rtc.nativeStrips().join() === 'guitar'); await rtc.rebuilding; await wait(300);
    const rack = await window.pingFloyd.native.call('rack', { strip: 'guitar' }); // main's view: the page's copy is from the rebuild, maybe before the aux closed
    return { strips: rtc.nativeStrips().join(), aux: rtc.nativeAux, users: rtc.stripUsers.vocal, rack: [rack.aux, rack.inputNames.length].join() }`);
  check('vocal strip: removing it detaches it (strips back to guitar, the aux device closed); the guitar keeps its 4 inputs',
    unvocal.strips === 'guitar' && unvocal.aux === null && unvocal.users === 0 && unvocal.rack === ',4', JSON.stringify(unvocal));
  const LISTEN = `$('strips').querySelector('section[aria-label="Input 1"] .lamp.listen')`;
  const hear = await X(`${WAIT} ${LISTEN}.click(); await wait(200); const r = { listen: rtc.inputs[0].listen, pressed: ${LISTEN}.getAttribute('aria-pressed') };
    ${LISTEN}.click(); return r`);
  check('native guitar: the strip\'s Listen toggles Hear yourself (monitoring on the interface)', hear.listen === true && hear.pressed === 'true', JSON.stringify(hear));
  const UNTIL = `const until = async (f) => { for (let k = 0; k < 100 && !f(); k++) await wait(100); };`;
  const rack = await X(`${WAIT} ${UNTIL} const q = (l) => $('mixer').querySelector(\`[aria-label="\${l}"]\`); const part = rtc.part(rtc.inputs[0]);
    const set = async (l, v, done) => { q(l).value = v; q(l).dispatchEvent(new Event('change')); await until(done); };
    const r = { strip: [...$('strips').querySelectorAll('.inserts .ins-label')].map((b) => b.textContent).join(), empty: $('noise').querySelector('.fx-empty')?.textContent,
      free: [...$('noise').querySelectorAll('.free-fx a')].map((a) => new URL(a.href).host).join(),
      ins: [...q('Input 1 input channels').options].map((o) => o.value).join('|'), outs: [...q('Input 1 monitor outputs').options].map((o) => o.value).join('|') };
    await set('Input 1 input channels', '2,3', () => part.native.rack.inputs.join() === '2,3');
    await set('Input 1 monitor outputs', '2,3', () => part.native.rack.outputs.join() === '2,3');
    r.route = [part.native.rack.inputs, part.native.rack.outputs].join('/');
    await set('Input 1 input channels', '0', () => part.native.rack.inputs.join() === '0');
    await set('Input 1 monitor outputs', '0,1', () => part.native.rack.outputs.join() === '0,1');
    await set('Input 1 amp', 'off', () => part.native.rack.ampOn === false);
    r.none = { on: part.native.rack.ampOn, open: !!q('Input 1 open TONE3000'), install: !!$('noise').querySelector('a[href*="tone3000.com/plugin"]'), powered: !!$('noise').querySelector('.powered') };
    await set('Input 1 amp', 'on', () => part.native.rack.ampOn === true);
    q('Add an effect after the amp').click(); r.dialog = $('fx-dialog').open;
    await until(() => fx.list || $('fx-error').textContent); await until(() => fx.list || $('fx-error').textContent);
    r.groups = [...$('fx-list').querySelectorAll('h3')].map((h) => h.textContent).join(); r.count = fx.list?.length ?? $('fx-error').textContent;
    if (!fx.list?.length) { $('fx-dialog').close(); return r; }
    const name = r.name = fx.list[0].name;
    $('fx-search').value = 'zzz-none'; $('fx-search').dispatchEvent(new Event('input')); r.nothing = $('fx-list').textContent;
    $('fx-search').value = name.toLowerCase(); $('fx-search').dispatchEvent(new Event('input'));
    $('fx-list').querySelector(\`[aria-label="Add \${name}"]\`).click(); r.closed = !$('fx-dialog').open;
    await until(() => part.native.rack.post.length);
    r.post = part.native.rack.post.map((x) => x.name).join(); r.empty2 = !!$('noise').querySelector('.fx-empty');
    r.chip = [...$('strips').querySelectorAll('.slot button')].map((b) => b.getAttribute('aria-label') + (b.disabled ? ' (off)' : '')).join('|');
    q(\`\${name} on\`).click(); await until(() => part.native.rack.post[0]?.bypass);
    r.bypass = [part.native.rack.post[0]?.bypass, !!$('strips').querySelector('.slot.off'), q(\`\${name} on\`).getAttribute('aria-pressed')].join();
    q(\`\${name} options\`).click(); await wait(100); r.menu =[!!document.querySelector('.slot-pop:popover-open'), document.activeElement?.getAttribute('aria-label')].join();
    q(\`Move \${name} up\`).click(); await until(() => part.native.rack.pre.length);
    r.moved = [part.native.rack.pre.length, part.native.rack.post.length].join();
    const dragTo = async (label, done) => { const dt = new DataTransfer(), to = q(label); $('strips').querySelector('.slot').dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true }));
      for (const t of ['dragover', 'drop']) to.dispatchEvent(new DragEvent(t, { dataTransfer: dt, bubbles: true, cancelable: true })); await until(done); };
    await dragTo('Add an effect after the amp', () => part.native.rack.post.length); r.dragged = [part.native.rack.pre.length, part.native.rack.post.length].join();
    await dragTo('Add an effect before the amp', () => part.native.rack.pre.length); r.dragged += '/' + [part.native.rack.pre.length, part.native.rack.post.length].join();
    return r`);
  check('native rack: PRE → AMP → POST, the empty state with the free effects list, input channels (one or a stereo pair) and the monitor pair by the driver\'s names',
    rack.strip === 'PRE,AMP,POST' && /^Add effects: chorus, delay, reverb… \(any VST3 you've installed\) Get free effectsInstall free effects /.test(rack.empty)
      && rack.free === 'github.com,github.com,www.airwindows.com,surge-synth-team.org,tal-software.com,valhalladsp.com,kilohearts.com'
      && rack.ins === '0|1|2|3|0,1|2,3' && rack.outs === '0,1|2,3' && rack.route === '2,3/2,3', JSON.stringify(rack));
  check('native rack: amp None (hardware amp) leaves out TONE3000\'s steps', rack.none.on === false && !rack.none.open && !rack.none.install && !rack.none.powered, JSON.stringify(rack.none));
  check('native rack: + opens the effects list (scanned in its own process), grouped by category', rack.dialog && (rack.count === 0 || (rack.count > 0 && rack.groups.length > 0)), JSON.stringify(rack));
  if (rack.name) {
    check('native rack: search, add after the amp, insert slot by keyboard (its LED, its name opens it, its menu: replace, up, down, to PRE, remove), bypass, move across the amp by menu and by dragging',
      /No effect matches/.test(rack.nothing) && rack.closed && rack.post === rack.name && !rack.empty2
        && rack.chip === `${rack.name} on|Insert 1: ${rack.name}, on|${rack.name} options|Replace ${rack.name}|Move ${rack.name} up|Move ${rack.name} down (off)|Move ${rack.name} to PRE|Remove ${rack.name}`
        && rack.bypass === 'true,true,false' && rack.menu === `true,Replace ${rack.name}` && rack.moved === '1,0' && rack.dragged === '0,1/1,0', JSON.stringify(rack));
  } else console.log('SKIP  native rack effects (no VST3 effect installed)');
  const track = await X(`${WAIT} ${UNTIL} const q = (l) => $('mixer').querySelector(\`[aria-label="\${l}"]\`); const part = rtc.part(rtc.inputs[0]);
    const set = async (l, v, done) => { q(l).value = v; q(l).dispatchEvent(new Event('change')); await until(done); };
    const r = { hear: q('Input 1 hear').value };
    await set('Input 1 amp', 'off', () => part.native.rack.hear === 'track'); r.hearNone = q('Input 1 hear').value;
    await set('Input 1 amp', 'on', () => part.native.rack.hear === 'both');
    r.empty = $('strips').querySelector('.strip-track')?.textContent;
    q('Load a backing track').click(); await until(() => nativeState.track?.loaded && q('Backing track play'));
    r.row = ['Backing track play', 'Backing track position', 'Backing track loop', 'Backing track volume', 'Remove the backing track', 'Change the backing track'].filter((l) => q(l)).length;
    r.name = $('strips').querySelector('.track-name')?.textContent; r.listenHint = /Turn on Listen to hear yourself and the track/.test($('noise').textContent);
    q('Backing track play').focus(); q('Backing track play').click(); await until(() => nativeState.track.playing && nativeState.track.pos > 0.5);
    r.playing = [q('Backing track play').getAttribute('aria-pressed'), document.activeElement?.getAttribute('aria-label')].join();
    r.sync = $('noise').querySelector('.track-sync')?.textContent; r.time = $('strips').querySelector('.track-time')?.textContent;
    q('Backing track loop').click(); await until(() => nativeState.track.loop); r.loop = q('Backing track loop').getAttribute('aria-pressed');
    const seek = q('Backing track position'); seek.value = 3; seek.dispatchEvent(new Event('change')); await until(() => nativeState.track.pos >= 3 || nativeState.track.pos < 1); r.seeked = nativeState.track.pos >= 3 || nativeState.track.pos < 1;
    const vol = q('Backing track volume'); vol.value = 0.5; vol.dispatchEvent(new Event('input')); await until(() => nativeState.track.volume === 0.5); r.volume = nativeState.track.volume;
    q('Backing track play').click(); await until(() => !nativeState.track.playing);
    rtc.inputs.push({ app: 'notepad', gain: 1 }); renderNoise(); r.appHint = $('noise').textContent.includes('Jamming to a track? Load it as a Backing track on your guitar strip; it stays in sync for friends.'); rtc.inputs.pop(); renderNoise();
    return r`);
  check('backing track: monitor mode Guitar + track, Track only by default with a hardware amp; the empty row', track.hear === 'both' && track.hearNone === 'track' && track.empty === '+ Backing track', JSON.stringify(track));
  check('backing track: loaded by main (never a path from the page), play/pause, position, loop, volume, remove; "Track synced (+N ms)"; the Hear yourself hint; the App strip hint',
    track.row === 6 && track.name === path.basename(process.env.PF_TEST_TRACK) && track.listenHint && track.playing === 'true,Backing track play' && /^Track synced \(\+2\.7 ms\)$/.test(track.sync)
      && /^0:0\d \/ 0:06$/.test(track.time) && track.loop === 'true' && track.seeked && track.volume === 0.5 && track.appHint, JSON.stringify(track));
  const key = await X('return rtc.inputs[0].key');
  if (on.open) {
    const file = path.join(dir, 'racks', `${key}.json`);
    for (let k = 0; k < 80 && !fs.existsSync(file); k++) await sleep(100);
    const saved = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'));
    check('native guitar: the plug-in state is saved for the strip (userData/racks)', typeof saved?.amp === 'string' && saved.amp.length > 10, file);
  }
  // pf-host dies: main.js restarts it with the same device, and the mix plays again (the call never dropped)
  if (process.platform === 'win32') require('child_process').execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='pf-host.exe' AND ParentProcessId=${xPid}" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`]);
  else require('child_process').execFileSync('pkill', ['-KILL', '-P', String(xPid), '-x', 'pf-host']);
  const back = await X(`${WAIT} await wait(2500); ${METER} const rack = rtc.part(rtc.inputs[0]).native.rack;
    return { rms, peers: [...rtc.peers.values()].map((p) => p.pc.connectionState).join(), note: $('noise').querySelector('.guitar-row .strip-error')?.textContent ?? '',
      pre: rack.pre.map((x) => \`\${x.name}:\${x.bypass}\`).join(), chip: !!$('strips').querySelector('.slot'), track: [nativeState.track?.loaded, nativeState.track?.loop, nativeState.track?.volume].join() }`);
  check('backing track: back after the restart, paused, with its loop and volume', back.track === 'true,true,0.5', back.track);
  const gone = await X(`${WAIT} $('mixer').querySelector('[aria-label="Remove the backing track"]').click(); for (let k = 0; k < 30 && nativeState.track?.loaded; k++) await wait(100);
    return { loaded: nativeState.track?.loaded, load: !!$('mixer').querySelector('[aria-label="Load a backing track"]') }`);
  check('backing track: Remove', gone.loaded === false && gone.load, JSON.stringify(gone));
  check('native guitar: pf-host killed, restarted with its device, the tone plays again, the call stays up', back.rms > -40 && back.peers === 'connected', JSON.stringify(back));
  if (rack.name) {
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'racks', `${key}.json`), 'utf8'));
    check('native rack: the effect comes back after the restart (bypassed, before the amp) and is saved for the strip',
      back.pre === `${rack.name}:true` && back.chip && saved.pre?.length === 1 && saved.pre[0].bypass === true && typeof saved.pre[0].uid === 'string' && !('slot' in saved.pre[0]), JSON.stringify({ back, saved: saved.pre }));
  }
  const off = await X(`${WAIT} const q = (l) => $('noise').querySelector(\`[aria-label="Input 1 \${l}"]\`);
    const f = $('strips').querySelector('[aria-label="Input 1 level"]'); f.value = 0; f.dispatchEvent(new Event('input'));
    q('type').value = 'voice'; q('type').dispatchEvent(new Event('change')); await rtc.rebuilding; await wait(300);
    const r = { users: rtc.nativeUsers, stats: await window.pingFloyd.native.call('stats') }; $('mixer').close(); return r`);
  check('native guitar: Voice again closes the device', off.users === 0 && off.stats.open === false, JSON.stringify({ users: off.users, open: off.stats.open }));
}

// The jam room: alice (the host, in voice) makes a song and imports a file as a track; bob opens it. alice makes her strip a
// Guitar (pf-host's null device: test tones, no audio I/O) and records a loop over a bar with a count-in; bob sees the lock
// banner and changes what the lock leaves open (not the tempo) while she records, then her take with a lane per pass; he picks another pass. The
// audio sits in the host's jam folder, alice's take in her cache. hostDir: alice's userData.
async function jamChecks(A, B, hostDir) {
  const WAITJ = `${WAIT} const until = async (f, ms = 8000) => { for (let t = 0; t < ms && !f(); t += 100) await wait(100); return f(); };`;
  const made = await A(`${WAITJ} $('add-jam').click(); await until(() => jam.song);
    $('jam-name').value = 'E2E song'; $('jam-name').dispatchEvent(new Event('change')); $('jam-bpm').value = 100; $('jam-bpm').dispatchEvent(new Event('change'));
    const rate = 48000, n = rate * 4, w = new DataView(new ArrayBuffer(44 + n * 2)); // a 4 s 16-bit mono WAV
    [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']].forEach(([o, t]) => [...t].forEach((ch, k) => w.setUint8(o + k, ch.charCodeAt(0))));
    [[4, 36 + n * 2, 4], [16, 16, 4], [20, 1, 2], [22, 1, 2], [24, rate, 4], [28, rate * 2, 4], [32, 2, 2], [34, 16, 2], [40, n * 2, 4]].forEach(([o, v, k]) => (k === 4 ? w.setUint32(o, v, true) : w.setUint16(o, v, true)));
    for (let i = 0; i < n; i++) w.setInt16(44 + i * 2, Math.sin(i / 15) * 9000, true);
    const dt = new DataTransfer(); dt.items.add(new File([w.buffer], 'Backing.wav')); $('jam-import').files = dt.files; $('jam-import').dispatchEvent(new Event('change'));
    await until(() => jam.song.tracks.length && jam.song.bpm === 100 && jam.song.name === 'E2E song');
    const c = jam.song.tracks[0]?.clips[0];
    return { open: $('jam-dialog').open, track: jam.song.tracks[0]?.name, clip: c && [c.ext, c.start, c.in, c.length], cached: !!c && (await window.pingFloyd.jamFile('has', { clips: [c] })).length, rec: $('jam-rec').disabled, how: $('jam-how').textContent }`);
  check('jam: + makes a song and opens it; rename, BPM 100, a WAV imported as a track (and kept in the local cache); Record waits for a Guitar strip',
    made.open && made.track === 'Backing' && made.clip?.join() === `wav,0,0,${48000 * 4}` && made.cached === 1 && made.rec && /Guitar strip/.test(made.how), JSON.stringify(made));
  const seen = await B(`${WAITJ} await until(() => jam.list.some((s) => s.name === 'E2E song' && s.trackCount === 1)); const b = document.querySelector('#jams .jam-song');
    const r = { dot: b.classList.contains('unread') }; b.click(); await until(() => jam.song?.tracks.length && jam.peaks.size);
    r.dotAfter = document.querySelector('#jams .jam-song').classList.contains('unread'); r.rows = document.querySelectorAll('#jam-rows .jam-row').length; return r`);
  check('jam: bob sees the song with a dot (gone once open), its track and waveform', seen.dot && !seen.dotAfter && seen.rows === 1, JSON.stringify(seen));
  // a take that won't download says so on the clip (not just the status line), and Retry loads it
  const failed = await B(`${WAITJ} const c = jam.song.tracks[0].clips[0], key = jam.key;
    await window.pingFloyd.jamFile('forget', { clips: [c] }); jam.downloads.clear(); jam.buffers.clear(); jam.peaks.clear(); jam.key = 'wrong';
    jam.rows.clear(); renderSong(); await until(() => document.querySelector('.jam-clip-err'));
    const r = { text: document.querySelector('.jam-clip-err')?.textContent, label: document.querySelector('.jam-clip').getAttribute('aria-label'), retry: !!document.querySelector('.jam-retry') };
    jam.key = key; document.querySelector('.jam-retry')?.click(); await until(() => jam.peaks.has(c.blob) && !document.querySelector('.jam-clip-err, .jam-retry'));
    r.back = jam.peaks.has(c.blob) && !document.querySelector('.jam-clip-err, .jam-retry'); return r`);
  check('jam: a take that fails to download says "Couldn\'t load: <why>" on the clip (and its label), and Retry loads it',
    /^Couldn't load: Join the room first/.test(failed.text) && /Couldn't load: Join the room first/.test(failed.label) && failed.retry && failed.back, JSON.stringify(failed));
  // Move to Google Drive: only with a linked Drive (the app's own hosting has none: it refuses)
  const move = await A(`${WAITJ} const r = { before: $('jam-move').hidden }; handle({ t: 'drive', linked: true }); // the room's status repaints the button
    r.shown = !$('jam-move').hidden; r.label = $('jam-move-go').textContent; $('jam-move-go').click();
    await until(() => !jam.moving && /Link a Google Drive/.test($('jam-status').textContent)); r.status = $('jam-status').textContent; r.after = $('jam-move-go').textContent;
    handle({ t: 'drive', linked: false }); r.hidden = $('jam-move').hidden; jamStatus(''); return r`);
  check('jam: "Move 1 take to Google Drive" shows only with a linked Drive; the app\'s own hosting (no Drive) refuses the move',
    move.before && move.shown && move.label === 'Move 1 take to Google Drive' && /Link a Google Drive first/.test(move.status) && move.after === 'Move 1 take to Google Drive' && move.hidden, JSON.stringify(move));
  if (!(await A('return rtc.nativeOk'))) return console.log('SKIP  jam recording (pf-host not built: npm run native:build)');

  // alice's strip becomes a Guitar (the null device): the song now plays through pf-host
  const guitar = await A(`${WAITJ} $('mixer').showModal(); const q = $('mixer').querySelector('[aria-label="Input 1 type"]'); q.value = 'guitar'; q.dispatchEvent(new Event('change'));
    await rtc.rebuilding; $('mixer').close(); await until(() => !$('jam-rec').disabled);
    $('jam-play').click(); await until(() => jam.eng?.playing && nowPos() > 48000 * 0.5); const r = { users: rtc.nativeUsers, loaded: jam.eng?.loaded === jam.song.id, pos: Math.round(nowPos()), label: $('jam-play').getAttribute('aria-label') };
    $('jam-play').click(); await until(() => !jam.eng.playing); r.stopped = !jam.eng.playing; r.how = $('jam-how').textContent; return r`);
  check('jam: with a Guitar strip the song plays through pf-host (its track bus: the interface and the call), and Record is on',
    guitar.users > 0 && guitar.loaded && guitar.pos > 24000 && guitar.label === 'Stop' && guitar.stopped && /onto a new track/.test(guitar.how), JSON.stringify(guitar));
  // main's trust boundary: the page names files only by blob or take id and a known extension, uploads only to Google's
  // upload API, and pf-host loads only files that are in the cache
  const trust = await A(`const no = async (f) => { try { await f(); return 'accepted'; } catch (e) { return e.message; } }, up = '..' + String.fromCharCode(92) + '..' + String.fromCharCode(92) + 'x';
    return { up: await no(() => window.pingFloyd.jamFile('get', { blob: up, ext: 'flac' })), ext: await no(() => window.pingFloyd.jamFile('get', { blob: 'a', ext: 'exe' })),
      drive: await no(() => window.pingFloyd.jamFile('drive', { url: 'https://evil/x', blob: 'a', ext: 'flac' })),
      load: await no(() => window.pingFloyd.native.call('jam.load', { tracks: [{ clips: [{ blob: 'nope', ext: 'flac' }] }] })) }`);
  check('jam: main refuses a path out of the cache, an unknown extension, an upload anywhere but Google\'s, and a clip that isn\'t cached',
    /No such clip/.test(trust.up) && /No such clip/.test(trust.ext) && /Not a Google Drive/.test(trust.drive) && /downloaded/.test(trust.load), JSON.stringify(trust));

  // a loop over bar 1 (2.4 s at 100 BPM), a bar of count-in, about two and a half passes
  const started = await A(`${WAITJ} $('jam-countin').value = '1'; $('jam-countin').dispatchEvent(new Event('change'));
    $('jam-loop-from').value = 1; $('jam-loop-to').value = 1; $('jam-loop-to').dispatchEvent(new Event('change')); $('jam-loop').click();
    $('jam-rec').click(); await until(() => jam.rec?.state === 'recording'); await wait(500);
    return { state: jam.rec?.state, mine: myRec(), counting: $('jam-bar').textContent, banner: $('jam-lock').textContent, label: $('jam-rec').textContent }`);
  const recAt = Date.now();
  // alice records onto a new track (nothing armed: lock tracks []), so only the tempo and meter wait: bob mutes and unmutes the
  // backing, adds and deletes a track (alice's pf-host takes that after her take), then locks the backing himself
  const locked = await B(`${WAITJ} await until(() => $('jam-lock').textContent); const m0 = () => document.querySelector('#jam-rows .jam-tog.m');
    const r = { banner: $('jam-lock').textContent, rec: document.querySelector('#jams .jam-rec-dot')?.textContent, tempoRo: $('jam-bpm').readOnly && $('jam-beats').readOnly,
      open: !$('jam-name').readOnly && !$('jam-add-track').disabled && !m0().disabled && !document.querySelector('#jam-rows .jam-vol').disabled };
    send({ t: 'jam', do: 'edit', song: jam.song.id, bpm: 90 }); await until(() => /is recording/.test($('jam-status').textContent), 3000); r.refused = $('jam-status').textContent; jamStatus('');
    m0().click(); r.muted = await until(() => jam.song.tracks[0].mute, 3000); m0().click(); r.unmuted = await until(() => !jam.song.tracks[0].mute, 3000);
    send({ t: 'jam', do: 'addtrack', song: jam.song.id }); r.added = await until(() => jam.song.tracks.length === 2, 3000);
    send({ t: 'jam', do: 'deltrack', song: jam.song.id, track: jam.song.tracks[1]?.id }); r.deleted = await until(() => jam.song.tracks.length === 1, 3000);
    send({ t: 'jam', do: 'lock', song: jam.song.id, tracks: [jam.song.tracks[0].id] }); r.mine = await until(() => state.members.find((m) => m.id === state.me)?.recTracks?.length === 1, 3000);
    return r`);
  // alice (still recording) sees bob's lock on the backing: its R, × and take are locked, a move is refused, its mix isn't
  const held = await A(`${WAITJ} await until(() => /bob is recording on “Backing”/.test($('jam-lock').textContent), 3000); const row = document.querySelector('#jam-rows .jam-row');
    const r = { banner: $('jam-lock').textContent, arm: row.querySelector('.jam-tog.r').disabled, del: row.querySelector('.jam-del')?.disabled, clip: row.querySelector('.jam-clip').getAttribute('aria-readonly'),
      mix: !row.querySelector('.jam-vol').disabled && !row.querySelector('.jam-tog.m').disabled, tempoRo: $('jam-bpm').readOnly, rec: jam.rec?.state };
    const t = jam.song.tracks[0], c = t.clips[0]; send({ t: 'jam', do: 'clip', song: jam.song.id, track: t.id, clip: c.id, start: c.start + 48000 });
    await until(() => /wait for the take/.test($('jam-status').textContent), 3000); r.refused = $('jam-status').textContent; jamStatus(''); return r`);
  await B(`${WAITJ} send({ t: 'jam', do: 'unlock' }); await until(() => !state.members.find((m) => m.id === state.me)?.rec, 3000)`);
  check('jam: alice records onto a new track (the lock is hers, a bar of count-in first); bob sees "alice is recording: the tempo and meter wait" and REC; a BPM edit is refused (the server too); mute, unmute, add and delete a track go through',
    started.state === 'recording' && started.mine && started.counting === 'count-in' && /You are recording/.test(started.banner) && started.label === 'Stop'
      && /^alice is recording: the tempo and meter wait for the take\.$/.test(locked.banner) && locked.rec === 'REC' && locked.tempoRo && locked.open
      && /alice is recording: the tempo and meter wait for the take/.test(locked.refused) && locked.muted && locked.unmuted && locked.added && locked.deleted && locked.mine, JSON.stringify({ started, locked }));
  check('jam: bob locks the backing during alice\'s take; alice sees "bob is recording on “Backing”", its R, × and take locked (a move refused), its mix still open',
    /You are recording/.test(held.banner) && /bob is recording on “Backing”: that track, the tempo and the meter wait for the take\./.test(held.banner) && held.arm && held.del && held.clip === 'true'
      && held.mix && held.tempoRo && held.rec === 'recording' && /bob is recording on “Backing”: wait for the take/.test(held.refused), JSON.stringify(held));
  await sleep(Math.max(0, 2400 + 2400 * 2.5 - 500 - (Date.now() - recAt)));
  const take = await A(`${WAITJ} $('jam-rec').click(); await until(() => !jam.rec && jam.tray.length === 1, 20000); await wait(300); const x = jam.tray[0];
    return { tracks: jam.song.tracks.length, takes: jam.tray.length, passes: x?.passes.length, n: x?.n, rows: [...document.querySelectorAll('#jam-tray .jam-tray-name')].map((e) => e.textContent),
      shown: !$('jam-tray').hidden, status: $('jam-status').textContent, banner: $('jam-lock').textContent, rec: !!jam.rec }`);
  check('jam: Stop ends the take and the lock; the loop take stays in alice\'s tray, a row per pass ("Take 1 · pass 2"), nothing uploaded',
    take.tracks === 1 && take.takes === 1 && take.passes >= 2 && take.n === 1 && take.rows[1] === 'Take 1 · pass 2' && take.rows.length === take.passes
      && take.shown && !take.rec && take.banner === '' && take.status === '', JSON.stringify(take));
  // a second, plain take joins the tray; auditioning a pass plays it with the song in pf-host, stopping loads the song back
  const tray = await A(`${WAITJ} $('jam-loop').click(); $('jam-countin').value = '0'; $('jam-countin').dispatchEvent(new Event('change'));
    $('jam-rec').click(); await until(() => jam.rec?.state === 'recording'); await wait(1500); $('jam-rec').click(); await until(() => !jam.rec && jam.tray.length === 2, 20000);
    const r = { tracks: jam.song.tracks.length, ns: jam.tray.map((x) => x.n).join(), last: [...document.querySelectorAll('#jam-tray .jam-tray-name')].pop()?.textContent,
      used: document.querySelector('#jam-tray input[type=radio]:checked')?.getAttribute('aria-label') };
    $('jam-loop').click(); $('jam-countin').value = '1'; $('jam-countin').dispatchEvent(new Event('change'));
    document.querySelector('#jam-tray [aria-label="Audition take 1 pass 2"]').click(); await until(() => jam.audition && jam.eng?.playing && nowPos() > 4800);
    r.auditioning = !!jam.audition && !!jam.eng?.playing; r.loopOff = jam.eng?.loop === null;
    $('jam-play').click(); await until(() => !jam.audition && !jam.eng?.playing); await jam.queue; r.restored = !!jam.eng?.key && !!jam.eng?.loop; return r`);
  const quiet = await B(`return jam.song.tracks.length`);
  check('jam: a second take (plain) joins the tray as "Take 2" (used by default), the room still has no take; auditioning take 1 pass 2 plays it in pf-host (loop off), stopping loads the song back',
    tray.tracks === 1 && tray.ns === '1,2' && tray.last === 'Take 2' && tray.used === 'Use take 2' && quiet === 1 && tray.auditioning && tray.loopOff && tray.restored, JSON.stringify({ tray, quiet }));
  // Use take 1 pass 2 with take 2 as an alternate, bounced to a new track: one clip, two lanes (pass 2 playing, sample-exact); the other passes are discarded
  const kept = await A(`${WAITJ} const x = jam.tray[0], p = x.passes[1], q = (l) => document.querySelector(\`#jam-tray [aria-label="\${l}"]\`);
    const src = await ctxOf().decodeAudioData((await window.pingFloyd.jamFile('take', { take: x.take, ext: x.ext })).slice().buffer);
    q('Use take 1 pass 2').click(); q('Keep take 2 as alternate').click(); q('Bounce your Guitar take to a new track').click();
    const asked = $('confirm-text').textContent; $('confirm-yes').click();
    await until(() => jam.song.tracks.length === 2 && !jam.keeping && !jam.tray.length, 20000);
    const c = jam.song.tracks[1].clips[0], got = await ctxOf().decodeAudioData((await window.pingFloyd.jamFile('get', { blob: c.blob, ext: c.ext })).slice().buffer);
    let diff = 0; for (let ch = 0; ch < Math.min(src.numberOfChannels, got.numberOfChannels); ch++) { const a = src.getChannelData(ch), b = got.getChannelData(ch); for (let i = 0; i < p.length; i++) diff = Math.max(diff, Math.abs(a[p.in + i] - b[c.in + i])); }
    return { asked, others: x.passes.length - 1, by: c.by, ext: c.ext, lanes: c.lanes?.length, lane: c.lane, start: c.start, length: c.length, plen: p.length, pstart: p.start, diff,
      pending: (await window.pingFloyd.jamFile('pending')).length, hidden: $('jam-tray').hidden, status: $('jam-status').textContent }`);
  check('jam: Use take 1 pass 2 + take 2 as alternate, Bounce: asks "Discard the other N takes?", then one FLAC clip on a new track with 2 lanes, pass 2 playing at its own place with its exact audio; the tray empties',
    kept.asked === `Discard the other ${kept.others} take${kept.others === 1 ? '' : 's'}?` && kept.by === 'alice' && kept.ext === 'flac' && kept.lanes === 2 && kept.lane === 0
      && kept.start === kept.pstart && kept.start < 4800 && kept.length === kept.plen && Math.abs(kept.length - 115200) < 4800 && kept.diff < 1e-6
      && kept.pending === 0 && kept.hidden && kept.status === '', JSON.stringify(kept));
  // Discard all: the tray empties and the take's file goes
  const discard = await A(`${WAITJ} $('jam-loop').click(); $('jam-countin').value = '0'; $('jam-countin').dispatchEvent(new Event('change'));
    $('jam-rec').click(); await until(() => jam.rec?.state === 'recording'); await wait(1000); $('jam-rec').click(); await until(() => !jam.rec && jam.tray.length === 1, 20000);
    const t = jam.tray[0].take; document.querySelector('#jam-tray [aria-label="Discard all your Guitar takes"]').click(); $('confirm-yes').click(); await until(() => !jam.tray.length);
    $('jam-loop').click(); $('jam-countin').value = '1'; $('jam-countin').dispatchEvent(new Event('change'));
    return { left: jam.tray.length, hidden: $('jam-tray').hidden, pending: (await window.pingFloyd.jamFile('pending')).some((p) => p.take === t), meta: localStorage['jamTake:' + t] ?? null, tracks: jam.song.tracks.length }`);
  check('jam: Discard all empties the tray and drops the take\'s file (nothing uploaded)',
    discard.left === 0 && discard.hidden && !discard.pending && discard.meta === null && discard.tracks === 2, JSON.stringify(discard));
  const lanes = await B(`${WAITJ} await until(() => jam.song.tracks[1]?.clips.length && !$('jam-lock').textContent && document.querySelector('#jam-rows .jam-lanes'), 10000);
    const box = document.querySelectorAll('#jam-rows .jam-row')[1], passes = [...box.querySelectorAll('.jam-lanes button')];
    const r = { passes: passes.length, lit: passes.findIndex((b) => b.getAttribute('aria-pressed') === 'true'), banner: $('jam-lock').textContent, status: $('jam-status').textContent, rec: !!document.querySelector('#jams .jam-rec-dot') };
    passes[1].click(); await until(() => jam.song.tracks[1].clips[0].lane === 1); r.picked = jam.song.tracks[1].clips[0].lane; return r`);
  const picked = await A(`${WAITJ} await until(() => jam.song.tracks[1].clips[0].lane === 1); return jam.song.tracks[1].clips[0].lane`);
  check('jam: bob sees the kept take with its 2 passes (the used one lit), the lock gone; he picks the alternate and alice gets it',
    lanes.passes === 2 && lanes.lit === 0 && lanes.banner === '' && lanes.status === '' && !lanes.rec && lanes.picked === 1 && picked === 1, JSON.stringify({ lanes, picked }));
  // a tempo change moves the loop's bars in pf-host (and the click with them)
  const tempo = await A(`${WAITJ} $('jam-bpm').value = 120; $('jam-bpm').dispatchEvent(new Event('change'));
    await until(() => jam.song.bpm === 120 && JSON.stringify(jam.eng?.loop) === JSON.stringify(loopRange()));
    return { bpm: jam.song.bpm, loop: jam.eng?.loop, want: loopRange() }`);
  check('jam: a BPM edit with Loop on moves pf-host\'s loop to the new bar (bar 1 at 120 BPM: 96000 samples)',
    tempo.bpm === 120 && tempo.loop?.start === 0 && tempo.loop?.end === 96000 && JSON.stringify(tempo.loop) === JSON.stringify(tempo.want), JSON.stringify(tempo));
  // with a Vocal strip too, one Record takes both strips from the same sample, each onto a new track named after it (nothing armed);
  // then its tracks are deleted and the vocal removed, so the checks below see the song and mix as before
  const both = await A(`${WAITJ} const mix = async (f) => { $('mixer').showModal(); f(); await rtc.rebuilding; $('mixer').close(); };
    await mix(() => $('strips').querySelector('[aria-label="Add vocal to the mix"]').click()); await until(() => rtc.nativeStrips().join() === 'guitar,vocal' && !$('jam-rec').disabled);
    $('jam-loop').click(); $('jam-countin').value = '0'; $('jam-countin').dispatchEvent(new Event('change'));
    const r = { strips: rtc.nativeStrips().join(), armed: JSON.stringify(jam.armed) };
    $('jam-rec').click(); await until(() => jam.rec?.state === 'recording'); await wait(1500); $('jam-rec').click();
    await until(() => !jam.rec && jam.tray.length === 2, 20000); r.tray = [...document.querySelectorAll('#jam-tray h3')].map((h) => h.textContent).join();
    for (const s of ['Guitar', 'Vocal']) { document.querySelector(\`#jam-tray [aria-label="Bounce your \${s} take to a new track"]\`).click(); await until(() => !jam.keeping && jam.tray.every((x) => x.strip !== s.toLowerCase()), 20000); }
    await until(() => jam.song.tracks.length === 4 && jam.song.tracks.slice(2).every((t) => t.clips.length), 20000);
    const ts = jam.song.tracks.slice(2), cs = ts.map((t) => t.clips[0]);
    Object.assign(r, { names: ts.map((t) => t.name).join(), starts: cs.map((c) => c?.start), lengths: cs.map((c) => c?.length), exts: cs.map((c) => c?.ext).join(), blobs: cs.filter((c) => c?.blob).length,
      cached: (await window.pingFloyd.jamFile('has', { clips: cs.filter(Boolean) })).length, status: $('jam-status').textContent });
    for (const t of ts) send({ t: 'jam', do: 'deltrack', song: jam.song.id, track: t.id }); await until(() => jam.song.tracks.length === 2);
    $('jam-loop').click(); $('jam-countin').value = '1'; $('jam-countin').dispatchEvent(new Event('change'));
    await mix(() => $('strips').querySelector('[aria-label="Remove input 2"]').click()); await until(() => rtc.nativeStrips().join() === 'guitar');
    return Object.assign(r, { tracks: jam.song.tracks.length, after: rtc.nativeStrips().join() })`);
  check('jam with Guitar and Vocal strips: one Record makes a take per strip (the tray groups them by strip); bounced, they land on new tracks "Guitar" and "Vocal", placed within 10 ms of each other',
    both.strips === 'guitar,vocal' && both.tray === 'Guitar,Vocal' && both.armed === '{}' && both.names === 'Guitar,Vocal' && both.exts === 'flac,flac' && both.blobs === 2 && both.cached === 2
      && both.lengths.every((n) => n > 48000) && Math.abs(both.starts[0] - both.starts[1]) <= 480 && both.status === '' && both.tracks === 2 && both.after === 'guitar', JSON.stringify(both));
  // out of voice, an open song holds the mix itself (rtc.hold('jam')): with a Guitar strip it still plays through pf-host
  const alone = await A(`${WAITJ} $('leave-btn').click(); $('jam-close').click(); await until(() => !$('jam-dialog').open && !rtc.nativeUsers);
    const r = { closed: rtc.nativeUsers }; rtc.inputs.push({ id: '', gain: 1, muted: false }); // a voice mic too: the song mustn't open it
    document.querySelector('#jams .jam-song').click(); await until(() => jam.song && rtc.nativeUsers && !$('jam-rec').disabled && rtc.mixParts.length);
    Object.assign(r, { inVoice: state.inVoice, holds: [...rtc.holds].join(), users: rtc.nativeUsers, rec: !$('jam-rec').disabled, parts: rtc.mixParts.map((p) => (p.native ? 'guitar' : 'mic')).join() });
    $('mixer-open').click(); await until(() => rtc.mixParts.length === 2); r.whole = rtc.mixParts.length; $('mixer').close(); await until(() => rtc.mixParts.length === 1); r.back = rtc.mixParts.length;
    $('jam-play').click(); await until(() => jam.eng?.playing); r.playing = !!jam.eng?.playing; $('jam-play').click(); await until(() => !jam.eng.playing);
    $('jam-close').click(); await until(() => !rtc.nativeUsers); r.after = rtc.nativeUsers; rtc.inputs.pop();
    $('voice-channel').click(); await until(() => state.inVoice); document.querySelector('#jams .jam-song').click(); await until(() => jam.song); return r`);
  check('jam out of voice: the open song holds the mix, so the Guitar strip\'s interface opens and the song plays through pf-host; closing the song closes it',
    alone.closed === 0 && !alone.inVoice && alone.holds === 'jam' && alone.users === 1 && alone.rec && alone.playing && alone.after === 0, JSON.stringify(alone));
  check('jam out of voice opens only the guitar (no voice mic: no OS mic light); the mixer makes the mix whole, closing it goes back',
    alone.parts === 'guitar' && alone.whole === 2 && alone.back === 1, JSON.stringify(alone));
  await shot(A, 'e2e-jam-alice.png');
  await shot(B, 'e2e-jam-bob.png');

  const jamDir = path.join(hostDir, 'jam');
  const files = fs.readdirSync(jamDir).length;
  const cached = await B(`${WAITJ} const f = jam.fetches; $('jam-close').click(); jam.buffers.clear(); jam.peaks.clear(); jam.downloads.clear(); document.querySelector('#jams .jam-song').click();
    await until(() => jam.song && jam.peaks.size === 2); return { again: jam.fetches - f }`);
  check('jam: a reopened song comes from the local disk cache (no downloads)', cached.again === 0, JSON.stringify(cached));
  const gone = await A(`${WAITJ} $('jam-delete').click(); $('confirm-yes').click(); await until(() => !$('jam-dialog').open && !jam.list.length);
    const q = () => $('mixer').querySelector('[aria-label="Input 1 type"]'); $('mixer').showModal(); q().value = 'voice'; q().dispatchEvent(new Event('change')); await rtc.rebuilding; $('mixer').close();
    return { open: $('jam-dialog').open, list: jam.list.length, users: rtc.nativeUsers }`);
  await sleep(500);
  gone.chat = await A(`return [...document.querySelectorAll('#messages li')].map((li) => li.textContent).find((t) => /E2E song|take/i.test(t) && !/is recording/.test(t)) ?? null`); // the lock check's refusals (notices) aside
  gone.bob = await B(`return $('jam-dialog').open || jam.list.length`);
  check('jam: alice deletes the song; the host deletes its files; nothing about it went to chat',
    files === 2 && !gone.open && gone.list === 0 && fs.readdirSync(jamDir).length === 0 && gone.users === 0
      && !gone.chat && !gone.bob, JSON.stringify({ files, gone, after: fs.readdirSync(jamDir).length }));
}

// The mixer without voice (desktop): A opens it from the footer while out of voice and its mix runs: Listen is heard, and
// a Guitar strip opens pf-host's null device and hears itself. Joining voice uses that mix (no rebuild, the interface
// stays open); Send off keeps a strip out of what B hears (a lone input leaves the direct path for it) while Listen still
// hears it; leaving voice keeps the mix (and the interface) while the mixer is open; closing the mixer stops it. Starts
// and ends with A in voice and B out.
async function anytimeChecks(A, B) {
  const UNTIL = `${WAIT} const until = async (f, ms = 8000) => { for (let t = 0; t < ms && !f(); t += 100) await wait(100); return f(); };
    const q = (l) => $('mixer').querySelector(\`[aria-label="Input 1 \${l}"]\`);
    const heard = async () => { const a = new AnalyserNode(rtc.actx, { fftSize: 2048 }); rtc.monitor.connect(a); const b = new Float32Array(2048); let peak = 0;
      for (let i = 0; i < 6; i++) { await wait(50); a.getFloatTimeDomainData(b); for (const v of b) peak = Math.max(peak, Math.abs(v)); } rtc.monitor.disconnect(a); return peak; };
    const level = async () => { await wait(600); const a = rtc.part(rtc.inputs[0])?.meter, b = new Float32Array(512); let s = 0;
      for (let k = 0; k < 4; k++) { await wait(30); a.getFloatTimeDomainData(b); for (const v of b) s += v * v; } return 20 * Math.log10(Math.sqrt(s / 2048) || 1e-9); };
    const opened = async () => (await window.pingFloyd.native.call('stats')).open;`;
  // all of A's audio B receives: the guitar has its own track (mid), the voice mic another
  const energy = async () => (await B(INBOUND('audio'))).reduce((s, a) => s + (a.energy ?? 0), 0);
  const gained = async () => { const e0 = await energy(); await sleep(1500); return (await energy()) - e0; };
  const connected = async () => { for (const t = Date.now(); (await A(STATE)) !== 'connected' && Date.now() - t < 15000;) await sleep(100); return A(STATE); };
  const native = await A('return rtc.nativeOk');
  await A(`$('leave-btn').click()`);
  const early = await A(`${UNTIL} const g = rtc.inputs[0]; if (${native}) asGuitar(g);
    const h = rtc.hold; rtc.hold = function (why) { rtc.hold = h; const p = h.call(this, why); $('mixer').close(); return p; }; // closed as its first build starts
    $('mixer-open').click(); await until(() => rtc.hold === h && !rtc.starting); await rtc.rebuilding; await wait(300);
    const r = { mic: !!rtc.mic, parts: rtc.mixParts.length, users: rtc.nativeUsers, device: ${native} ? await opened() : false, holds: [...rtc.holds].join() };
    if (${native}) { delete g.type; g.channel = null; } return r`);
  check('the mixer closed while its first build runs: nothing keeps running (no mix, the interface closed)',
    !early.mic && early.parts === 0 && early.users === 0 && !early.device && early.holds === '', JSON.stringify(early));
  const out = await A(`${UNTIL} const real = window.realGetMic = rtc.getMic; window.builds = 0; rtc.getMic = function () { builds++; return real.call(this); };
    $('mixer-open').click(); await until(() => rtc.mic && rtc.mixParts.length);
    const r = { shown: getComputedStyle($('mixer-open')).display !== 'none', open: $('mixer').open, inVoice: state.inVoice, holds: [...rtc.holds].join(),
      send: q('send to voice')?.getAttribute('aria-pressed') };
    const probe = new OscillatorNode(rtc.actx); probe.connect(rtc.mixParts[0].gain); probe.start();
    rtc.setListen(0, true); r.listen = await heard(); rtc.setListen(0, false); r.quiet = await heard(); probe.stop(); probe.disconnect();
    if (${native}) {
      q('type').value = 'guitar'; q('type').dispatchEvent(new Event('change')); await rtc.rebuilding; await until(() => rtc.part(rtc.inputs[0])?.native);
      rtc.setGain(0, fromDb(18)); // the null device's tone is quiet: as loud as a guitar sits with voices
      r.rms = await level(); r.users = rtc.nativeUsers; r.device = await opened();
      $('strips').querySelector('section[aria-label="Input 1"] .lamp.listen').click(); r.hear = rtc.inputs[0].listen;
    }
    window.mic0 = rtc.mic; window.builds0 = builds; return r`);
  check('mixer outside voice: the footer button opens it, its mix runs (Send on by default) and Listen is heard',
    out.shown && out.open && !out.inVoice && out.holds === 'mixer' && out.send === 'true' && out.listen > 0 && out.quiet === 0, JSON.stringify(out));
  if (native) check('mixer outside voice: a Guitar strip opens the interface (null device), streams into the mix and hears itself', out.users === 1 && out.device && out.rms > -40 && out.hear, JSON.stringify(out));
  A(`$('voice-channel').click()`);
  B(`$('voice-channel').click()`);
  const joined = { state: await connected(), ...(await A(`return { same: rtc.mic === mic0, builds: builds - builds0, users: rtc.nativeUsers, holds: [...rtc.holds].sort().join() }`)) };
  check('joining voice uses the running mix: no rebuild, the interface stays open', joined.state === 'connected' && joined.same && joined.builds === 0
    && joined.users === (native ? 1 : 0) && joined.holds === 'mixer,voice', JSON.stringify(joined));
  const SEND = `$('strips').querySelector('[aria-label="Input 1 send to voice"]').click(); await rtc.rebuilding; await wait(300);`;
  if (native) {
    const on = await gained();
    const hush = await A(`${UNTIL} ${SEND} return { send: rtc.inputs[0].send, pressed: q('send to voice').getAttribute('aria-pressed'), saved: JSON.parse(localStorage.inputs)[0].send, rms: await level(), listen: rtc.inputs[0].listen }`);
    const off = await gained();
    await A(`${UNTIL} ${SEND}`);
    check('guitar Send off: B stops hearing it (its PCM is muted in the voice bus); the strip still plays and hears itself',
      on > 0.005 && off < 0.005 && hush.send === false && hush.pressed === 'false' && hush.saved === false && hush.rms > -40 && hush.listen, JSON.stringify({ on, off, hush }));
    await A(`$('leave-btn').click()`);
    const left = await A(`${UNTIL} return { inVoice: state.inVoice, same: rtc.mic === mic0, users: rtc.nativeUsers, device: await opened(), rms: await level(), listen: rtc.inputs[0].listen }`);
    A(`$('voice-channel').click()`);
    const back = { state: await connected(), ...(await A(`return { same: rtc.mic === mic0, builds: builds - builds0 }`)) };
    check('leaving voice with the mixer open keeps the guitar\'s interface and monitoring; rejoining reuses the mix',
      !left.inVoice && left.same && left.users === 1 && left.device && left.rms > -40 && left.listen && back.state === 'connected' && back.same && back.builds === 0, JSON.stringify({ left, back }));
    await A(`${UNTIL} $('strips').querySelector('section[aria-label="Input 1"] .lamp.listen').click(); rtc.setGain(0, 1); q('type').value = 'voice'; q('type').dispatchEvent(new Event('change')); await rtc.rebuilding;`);
  }
  // a lone voice input with a steady tone: Send on is sent direct; Send off takes it into Web Audio with its send at 0
  const sentIsMic = `[...rtc.peers.values()][0].micSender.track === rtc.mic.getAudioTracks()[0]`;
  const direct = await A(`${UNTIL} window.realOpen = rtc.openInput; const c = window.toneCtx = new AudioContext(); const o = new OscillatorNode(c, { frequency: 330 }); const d = c.createMediaStreamDestination();
    o.connect(d); o.start(); rtc.openInput = async () => new MediaStream([d.stream.getAudioTracks()[0].clone()]); await rtc.restartMic(); await wait(300);
    return { direct: rtc.direct(), sent: ${sentIsMic}, users: rtc.nativeUsers }`);
  const voiceOn = await gained();
  const hushed = await A(`${UNTIL} const t = rtc.mic.getAudioTracks()[0]; $('strips').querySelector('[aria-label="Input 1 send to voice"]').click();
    const now = { enabled: t.enabled, onAir: rtc.mic.getAudioTracks()[0] === t }; await rtc.rebuilding; await wait(300);
    rtc.setListen(0, true); return { now, direct: rtc.direct(), send: rtc.inputs[0].send, listen: await heard() }`);
  const voiceOff = await gained();
  check('Send off: a lone voice input leaves the direct path, B hears nothing of it, Listen still hears it',
    direct.direct && direct.sent && direct.users === 0 && voiceOn > 0.005 && hushed.now.onAir && hushed.now.enabled === false && !hushed.direct && hushed.send === false && hushed.listen > 0 && voiceOff < 0.005,
    JSON.stringify({ direct, voiceOn, hushed, voiceOff }));
  // (b) Send toggled while a mix is being built: the new mix gets it (two strips, the second muted: a Web Audio mix)
  const race = await A(`${UNTIL} ${SEND} rtc.inputs.push({ id: '', gain: 1, muted: true }); await rtc.restartMic();
    const real = rtc.getMic; rtc.getMic = async function () { const r = await real.call(this); rtc.getMic = real; $('strips').querySelector('[aria-label="Input 1 send to voice"]').click(); return r; };
    await rtc.restartMic(); await rtc.rebuilding; await wait(300);
    return { send: rtc.inputs[0].send, gain: rtc.part(rtc.inputs[0])?.send?.gain.value, direct: rtc.direct() }`);
  const raceOff = await gained();
  await A(`${UNTIL} rtc.inputs.pop(); rtc.inputs[0].send = true; await rtc.restartMic(); renderMixer();`);
  check('Send toggled during a rebuild: the new mix has it off and B hears nothing', race.send === false && race.gain === 0 && !race.direct && raceOff < 0.005, JSON.stringify({ race, raceOff }));
  const after = await A(`${UNTIL} const mic = rtc.mic; $('leave-btn').click(); await wait(300);
    const r = { inVoice: state.inVoice, peers: rtc.peers.size, same: rtc.mic === mic, holds: [...rtc.holds].join(), listen: await heard() };
    $('mixer').close(); await wait(200); Object.assign(r, { closed: [rtc.mic, [...rtc.holds].join(), rtc.mixParts.length].join() });
    rtc.setListen(0, false); rtc.inputs[0].send = true; saveInputs(); rtc.openInput = realOpen; toneCtx.close(); rtc.getMic = realGetMic; return r`);
  check('leaving voice with the mixer open: the mix and Listen go on; closing the mixer stops the mix',
    !after.inVoice && after.peers === 0 && after.same && after.holds === 'mixer' && after.listen > 0 && after.closed === ',,0', JSON.stringify(after));
  await B(`$('leave-btn').click()`);
  A(`$('voice-channel').click()`);
  for (const t = Date.now(); !(await A('return state.inVoice')) && Date.now() - t < 5000;) await sleep(100);
}

module.exports = { launch, stop, page, check, sleep, TONE, INBOUND, STATE, failures: () => failed };
if (require.main !== module) return;

(async () => {
  // a 6 s 220 Hz backing track for nativeChecks (main reads PF_TEST_TRACK instead of its file dialog in test copies)
  const wav = path.join(os.tmpdir(), 'pingfloyd-e2e-track.wav'), n = 48000 * 6, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(48000, 24); b.writeUInt32LE(96000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(3000 * Math.sin((2 * Math.PI * 220 * i) / 48000)), 44 + i * 2);
  fs.writeFileSync(wav, b);
  process.env.PF_TEST_TRACK = wav;
  const procs = [launch(9401), launch(9402)];
  try {
    const A = await page(9401);
    let B = await page(9402);
    await sleep(1000);

    await A(`$('name').value = 'alice'; $('password').value = 'pw'; $('host-btn').click();`);
    await sleep(800);
    await B(`$('name').value = 'bob'; $('password').value = 'pw'; $('address').value = '127.0.0.1'; $('connect-form').requestSubmit();`);
    await sleep(800);
    check('join with password', (await B(`return state.members.map((m) => m.name).join()`)) === 'alice,bob', await A(`return $('connect-error').textContent`)); // e.g. port 7777 busy: another copy is hosting

    await A(`$('chat-input').value = 'hi bob'; $('chat-form').requestSubmit();`);
    await sleep(400);
    check('chat delivered', (await B(`return [...document.querySelectorAll('#messages li p')].at(-1)?.textContent`)) === 'hi bob');
    await B(`const li = document.querySelector('#messages li[data-id]:last-of-type'); li.dispatchEvent(new PointerEvent('pointerenter')); li.querySelector('[aria-label="React ❤️"]').click()`);
    await sleep(400);
    const chip = await A(`const c = document.querySelector('#messages li[data-id]:last-of-type .reaction'); return c && [c.textContent, c.title]`);
    check('a reaction through the hosted relay shows for the sender', chip?.[0] === '❤️ 1' && chip[1] === 'bob', JSON.stringify(chip));

    // Room settings: alice hosts, so she's the admin. Add and delete a text channel, make bob admin from the members list.
    const set = await A(`${WAIT} const r = { gear: !$('settings-btn').hidden };
      $('settings-btn').click(); r.open = $('settings-dialog').open;
      $('set-channel-name').value = 'Jam Night'; $('set-channel-form').requestSubmit(); await wait(500);
      r.added = state.channels.includes('jam-night') && !!document.querySelector('[aria-label="Delete #jam-night"]');
      document.querySelector('[aria-label="Delete #jam-night"]').click(); r.asked = $('confirm-dialog').open && /messages/.test($('confirm-text').textContent);
      $('confirm-yes').click();
      for (let i = 0; i < 30 && state.channels.includes('jam-night'); i++) await wait(100);
      r.deleted = !state.channels.includes('jam-night') && !document.querySelector('[aria-label="Delete #jam-night"]'); r.ch = state.channels.join(); r.btn = !!document.querySelector('[aria-label="Delete #jam-night"]'); r.cd = $('confirm-dialog').open; r.st1 = $('settings-status').textContent; r.rv = $('confirm-dialog').returnValue;
      r.self = [...document.querySelectorAll('#set-members button')].filter((b) => /alice/.test(b.getAttribute('aria-label'))).map((b) => b.getAttribute('aria-label')).join();
      document.querySelector('[aria-label="Remove admin from bob"]')?.click(); await wait(500); // both copies connect from this computer, and the host makes local sockets admin
      document.querySelector('[aria-label="Make bob admin"]').click(); await wait(500);
      r.op = state.members.find((m) => m.name === 'bob').admin && !document.querySelector('[aria-label="Kick bob"]');
      r.status = $('settings-status').textContent; return r`);
    check('room settings: add and delete a text channel (asks first), make someone admin, status line',
      set.gear && set.open && set.added && set.asked && set.deleted && set.self === 'Remove admin from alice' && set.op && /bob is now an admin/.test(set.status), JSON.stringify(set));
    const bobSet = await B(`return { gear: !$('settings-btn').hidden, cmds: !$('cmd-btn').hidden }`);
    await A(`${WAIT} document.querySelector('[aria-label="Remove admin from bob"]').click(); await wait(500); $('settings-dialog').close();`);
    const bobAfter = await B(`return { gear: !$('settings-btn').hidden, cmds: !$('cmd-btn').hidden }`);
    check('a new admin gets the gear and the / button; removed, they go', bobSet.gear && bobSet.cmds && !bobAfter.gear && !bobAfter.cmds, JSON.stringify([bobSet, bobAfter]));
    const cmds = await A(`$('cmd-btn').click(); const items = [...$('suggest').children].map((li) => li.textContent);
      $('suggest').children[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); const filled = $('chat-input').value;
      $('chat-input').value = ''; $('suggest').hidden = true; return { items, filled }`);
    check('the / button lists your commands with their help; picking one fills the message box',
      cmds.items.length >= 8 && cmds.items.some((t) => t.startsWith('/newchannel <name>Add a text channel')) && cmds.filled === '/kick ', JSON.stringify(cmds));

    // chat extras through host.js: typing, formatting, an @mention counted unread while bob looks at the call, search
    await A(`$('chat-input').value = 'hey'; $('chat-input').dispatchEvent(new Event('input'));`);
    await sleep(400);
    const typed = await B(`setView('call'); return $('typing').textContent`);
    await A("$('chat-input').value = '**hey** @Bob see https://example.com/x or http://example.org/y. `code`'; $('chat-form').requestSubmit();");
    await sleep(400);
    const fmt = await B(`const li = [...$('messages').children].at(-1); const p = li.querySelector('p');
      return { bold: p.querySelector('b')?.textContent, link: p.querySelector('a')?.target, links: [...p.querySelectorAll('a')].map((a) => a.href).join(), code: p.querySelector('code')?.textContent, chip: p.querySelector('.mention.me')?.textContent,
        mentioned: li.classList.contains('mentioned'), badge: document.querySelector('#channels .unread .badge')?.textContent, title: document.title, typing: $('typing').textContent }`);
    const read = await B(`document.querySelector('#channels .channel').click(); return { title: document.title, unread: !!document.querySelector('#channels .unread'), vis: document.visibilityState }`);
    check('typing shown; bold, link (new window), code, @mention chip; unread badge and title until the channel is opened',
      typed === 'alice is typing…' && fmt.bold === 'hey' && fmt.link === '_blank' && fmt.links === 'https://example.com/x,http://example.org/y' && fmt.code === 'code' && fmt.chip === '@Bob' && fmt.mentioned
        && fmt.badge === '1' && fmt.title === '(1) Your hosted room · Ping Floyd' && !fmt.typing && read.title === 'Your hosted room · Ping Floyd' && !read.unread, JSON.stringify({ typed, fmt, read }));
    await B(`$('search-btn').click(); $('search-input').value = 'HEY'; $('search-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))`);
    await sleep(400);
    const found = await B(`const hits = [...$('search-results').children]; const r = { open: $('search-dialog').open, hits: hits.length, first: hits[0]?.querySelector('p').textContent };
      hits[0]?.querySelector('.search-go').click(); r.closed = !$('search-dialog').open; r.flash = !!$('messages').querySelector('.flash'); return r`);
    check('search finds the message; a result opens it highlighted', found.open && found.hits === 1 && found.first?.startsWith('hey @Bob') && found.closed && found.flash, JSON.stringify(found));

    const dpr = await A(`return devicePixelRatio`);
    await A(`$('zoom').value = '1.25'; $('zoom').dispatchEvent(new Event('change'));`);
    await sleep(300);
    const zoomed = (await A(`return devicePixelRatio`)) / dpr;
    check('zoom scales the UI', Math.abs(zoomed - 1.25) < 0.01, `x${zoomed.toFixed(2)}`);
    // the footer at 150%: the version and Zoom go on a second line, so the name keeps the row's width (it was squeezed to "Mr A…")
    await A(`setZoom(1.5)`);
    await sleep(300);
    const meRow = await A(`const n = $('me-name').getBoundingClientRect(), v = document.querySelector('.me-row .version').getBoundingClientRect(), z = document.querySelector('.me-row .zoom').getBoundingClientRect();
      return { below: v.top >= n.bottom - 1 && z.top >= n.bottom - 4, name: Math.round(n.width), row: Math.round(document.querySelector('.me-row').getBoundingClientRect().width) }`);
    check('the footer at 150%: version and Zoom under your name, which gets the row', meRow.below && meRow.name >= meRow.row - 40, JSON.stringify(meRow));
    await A(`setZoom(1)`);

    // A remote page in the app window would get window.pingFloyd: navigation and popups must be refused (issue #5).
    await A(`setTimeout(() => { location.href = 'https://example.com/'; }, 0); window.open('http://example.com/?popup');`); // (an https popup would open in the browser: that's how chat links open)
    await sleep(1500);
    const where = await A(`return location.protocol`);
    const pages = (await (await fetch('http://127.0.0.1:9401/json')).json()).filter((t) => t.type === 'page').length;
    check('app window can\'t leave the app or open popups', where === 'file:' && pages === 1, `${where} ${pages} page(s)`);

    const { version } = require('../package.json');
    const shown = await A(`return [...document.querySelectorAll('.version')].map((e) => e.textContent)`);
    check('version shown on the connect card and in the footer', shown.length === 2 && shown.every((v) => v === `v${version}`), shown.join());
    const [ready, joined, hidden] = await A(`renderUpdate({ current: '${version}', state: 'ready', next: '9.9.9' });
      const t = [...document.querySelectorAll('.update')].map((e) => e.textContent);
      let submitted = false; $('connect-form').addEventListener('submit', (e) => { submitted = true; e.preventDefault(); e.stopImmediatePropagation(); }, { capture: true, once: true });
      document.querySelector('.card .update button').click(); // the card is a form: the button must not submit it (join)
      renderUpdate({ current: '${version}' }); return [t, !submitted, [...document.querySelectorAll('.update')].every((e) => e.hidden)];`);
    check('a downloaded update shows restart buttons, gone when none', ready.every((t) => t === 'Restart to update to 9.9.9') && joined && hidden, ready.join());

    // Windows lists one mic as default, communications and its own name (same groupId): "Add input" must skip all three
    const picked = await A(`$('mixer').showModal(); await fillDevices();
      state.devices = [['default', 'hw1'], ['communications', 'hw1'], ['mic-a', 'hw1'], ['mic-b', 'hw2']]
        .map(([deviceId, groupId]) => ({ kind: 'audioinput', deviceId, groupId, label: deviceId }));
      renderMixer(); document.querySelector('.strip.add').click();
      const id = rtc.inputs[1]?.id; rtc.inputs.splice(1); saveInputs(); $('mixer').close(); return id;`);
    check('add input skips a mic already in the mix', picked === 'mic-b', picked);
    const lone = await A(`const keep = rtc.inputs; rtc.inputs = [{ id: '', gain: 1, muted: false }, { id: '', app: 'Nope', gain: 0.5, muted: true }];
      changeInputs(() => rtc.inputs.splice(0, 1)); const r = { ...rtc.inputs[0] }; rtc.inputs = keep; saveInputs(); return r`);
    check('a lone app strip keeps its fader and Mute when the other strip goes', lone.app === 'Nope' && lone.muted && lone.gain === 0.5, JSON.stringify(lone));

    A(`$('voice-channel').click()`);
    B(`$('voice-channel').click()`); // both at once: the case that used to hang
    const t0 = Date.now();
    while ((await A(STATE)) !== 'connected' && Date.now() - t0 < 15000) await sleep(100);
    const ms = Date.now() - t0;
    check('voice connects fast', ms < 3000, `${ms} ms`);

    await A(`$('stereo').click();`);
    await sleep(1000);
    await A(TONE);
    await sleep(2500);
    const [audio] = await B(INBOUND('audio'));
    check('voice audio arrives', audio?.energy > 0.5, `energy ${audio?.energy?.toFixed(2)}`);
    // Noise processing on A's mic, through the mixer's controls. A speech-like signal (140 Hz sawtooth, 4 Hz syllables)
    // stands in for the nearly silent fake mic; RNNoise lets it through. Stereo is on here, so Strong is picked explicitly.
    const energy = async () => (await B(INBOUND('audio'))).find((a) => a.mid === '0')?.energy ?? 0;
    const gained = async () => { const e0 = await energy(); await sleep(1500); return (await energy()) - e0; };
    const noisePick = (value) => `const pick = $('noise').querySelector('[aria-label="Input 1 noise suppression"]');
      pick.value = '${value}'; pick.dispatchEvent(new Event('change')); await rtc.rebuilding; await new Promise((r) => setTimeout(r, 100));`;
    const sentIsMic = `[...rtc.peers.values()][0].micSender.track === rtc.mic.getAudioTracks()[0]`;
    const strong = await A(`window.realOpen = rtc.openInput; const c = new AudioContext(); const o = new OscillatorNode(c, { type: 'sawtooth', frequency: 140 });
      const am = new GainNode(c, { gain: 0 }); const lfo = new OscillatorNode(c, { frequency: 4 }); lfo.connect(am.gain); const d = c.createMediaStreamDestination();
      o.connect(am).connect(new GainNode(c, { gain: 0.5 })).connect(d); o.start(); lfo.start(); window.speech = d.stream;
      rtc.openInput = async () => new MediaStream([speech.getAudioTracks()[0].clone()]);
      $('mixer').showModal(); await fillDevices(); ${noisePick('strong')}
      return { error: rtc.noiseError, rnnoise: rtc.mixParts[0]?.rnnoise instanceof AudioWorkletNode, sent: ${sentIsMic} }`);
    const strongEnergy = await gained();
    check('Strong noise suppression: the mic goes through RNNoise and audio still arrives', !strong.error && strong.rnnoise && strong.sent && strongEnergy > 0.005,
      `${JSON.stringify(strong)} energy +${strongEnergy.toFixed(4)}`);
    const gated = await A(`$('noise').querySelector('[aria-label="Input 1 noise gate"]').click(); await rtc.rebuilding; await new Promise((r) => setTimeout(r, 100));
      const slider = $('noise').querySelector('[aria-label="Input 1 gate threshold"]'); slider.value = 0; slider.dispatchEvent(new Event('input'));
      return { gate: rtc.mixParts[0]?.gate?.parameters.get('threshold').value, sent: ${sentIsMic} }`);
    await sleep(500);
    const gatedEnergy = await gained(); // speech is ~0.5; the receiver's packet-loss filler alone reads ~0.001-0.004
    check('noise gate with the threshold at the top: silence arrives', gated.gate === 0 && gated.sent && gatedEnergy < 0.01, `${JSON.stringify(gated)} energy +${gatedEnergy.toFixed(5)}`);
    const direct = await A(`rtc.openInput = realOpen; $('noise').querySelector('[aria-label="Input 1 noise gate"]').click(); await rtc.rebuilding; ${noisePick('off')}
      const t = rtc.mic.getAudioTracks()[0]; $('mixer').close();
      return { sent: ${sentIsMic}, label: t.label, webAudio: !!rtc.mixParts[0].meter, ns: t.getSettings().noiseSuppression, saved: JSON.parse(localStorage.inputs)[0] }`);
    check('both off: the mic track itself is sent (direct, no Web Audio)', direct.sent && direct.label !== 'MediaStreamAudioDestinationNode' && !direct.webAudio && direct.ns === false
      && direct.saved.nsMusic === 'off' && direct.saved.gate === false, JSON.stringify(direct));

    await voiceChecks(A); // ends back on a lone voice input
    await nativeChecks(A, B, procs[0].pid, procs[0].dir); // ends back on a lone voice input
    for (const t2 = Date.now(); (await A(STATE)) !== 'connected' && Date.now() - t2 < 15000;) await sleep(100);

    // your own mix: B turns A down and mutes A, only on B's side; Deafen still wins; saved by name
    const mix = await B(`const row = [...$('voice-members').children].find((li) => li.children[1].textContent === 'alice');
      const own = [...$('voice-members').children].find((li) => li.children[1].textContent === 'bob');
      const el = [...state.media.values()].find((m) => nameOf(m.peerId) === 'alice' && m.el && !m.guitar).el;
      const slider = $('person-volume');
      const r = { ownHidden: !own.classList.contains('tappable'), sliders: $('voice-members').querySelectorAll('input').length };
      row.click(); r.shown = $('person-dialog').open && $('person-name').textContent === 'alice';
      slider.value = 50; slider.dispatchEvent(new Event('input'));
      renderVoice(); r.sameSlider = $('voice-members').contains(row) && $('person-dialog').open;
      r.half = el.volume; r.saved = JSON.parse(localStorage.people).alice;
      $('person-mute').click(); r.muted = el.muted && !row.querySelector('.muted-badge').hidden; $('person-mute').click(); r.unmuted = !el.muted && el.volume === 0.5;
      $('person-dialog').close();
      $('deafen-btn').click(); r.deaf = el.muted; $('deafen-btn').click(); r.back = !el.muted && el.volume === 0.5;
      row.click(); slider.value = 100; slider.dispatchEvent(new Event('input')); r.full = el.volume; $('person-dialog').close(); return r`);
    check('per-person volume and mute, only for you, saved; Deafen still wins',
      mix.shown && mix.ownHidden && !mix.sliders && mix.sameSlider && mix.half === 0.5 && mix.saved?.volume === 0.5 && mix.muted && mix.unmuted && mix.deaf && mix.back && mix.full === 1, JSON.stringify(mix));
    const fmtp = await A(`let f = ''; for (const p of rtc.peers.values()) (await p.pc.getStats()).forEach((r) => { if (r.type === 'codec' && r.sdpFmtpLine?.includes('stereo=1')) f = r.sdpFmtpLine; }); return f;`);
    check('stereo Opus at 510 kbps', /stereo=1/.test(fmtp) && /maxaveragebitrate=510000/.test(fmtp), fmtp);
    await sleep(2500);
    check('latency readout shown', /\d+ ms/.test(await B(`return $('voice-members').textContent`)));
    await sleep(2500);
    const graph = await B(`openPerson([...state.latencyLog.keys()][0]); const svg = $('person-graph').querySelector('svg'), r = svg.getBoundingClientRect();
      const g = { shown: !$('person-graph').hidden, points: $('person-line').getAttribute('points').split(' ').length, summary: $('person-graph-text').textContent };
      svg.dispatchEvent(new PointerEvent('pointermove', { clientX: r.right - 1, clientY: r.top + 10 })); g.hover = $('person-graph-text').textContent;
      svg.dispatchEvent(new PointerEvent('pointerleave')); g.back = $('person-graph-text').textContent === g.summary;
      const real = state.latencyLog.get(personId), fake = (...ms) => { state.latencyLog.set(personId, ms.map((v) => ({ t: Date.now(), ms: v }))); showPerson(); };
      fake(80); g.tip = !$('person-tip').hidden; fake(40, 40, 56); g.noTip = $('person-tip').hidden; state.latencyLog.set(personId, real);
      $('person-dialog').close(); return g`);
    check('latency graph in the person dialog, value under the pointer; the jam tip past 50 ms', graph.shown && graph.points >= 2 && /^Last 2 min: low \d+/.test(graph.summary) && /^\d+ ms, \d+ s ago$/.test(graph.hover) && graph.back && graph.tip && graph.noTip, JSON.stringify(graph));

    // Listen / Solo route the strip to your own output. A tone into the strip, since the fake mic only beeps now and then.
    const heard = `const a = new AnalyserNode(rtc.actx, { fftSize: 2048 }); rtc.monitor.connect(a); const b = new Float32Array(2048); let peak = 0;
      for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 50)); a.getFloatTimeDomainData(b); for (const v of b) peak = Math.max(peak, Math.abs(v)); }
      rtc.monitor.disconnect(a); return peak;`;
    await A(`window.probe = new OscillatorNode(rtc.actx); probe.connect(rtc.mixParts[0].gain); probe.start(); rtc.applyMonitor();`);
    const off = await A(heard);
    await A(`rtc.setListen(0, true)`);
    const on = await A(heard);
    await A(`rtc.setListen(0, false); rtc.setSolo(0, true)`);
    const solo = await A(heard);
    await A(`rtc.setSolo(0, false); probe.stop(); probe.disconnect();`);
    check('listen / solo monitor yourself, silent when off', off === 0 && on > 0 && solo > 0, `off ${off} listen ${on.toFixed(4)} solo ${solo.toFixed(4)}`);

    try {
      const src = await A(`return (await window.pingFloyd.listSources()).find((s) => s.id.startsWith('screen'))`);
      if (!src) throw new Error('no screen sources (screen-capture permission?)');
      await A(`await rtc.startShare(${JSON.stringify({ id: src.id, name: src.name })}, { height: 1080, fps: 30, motion: true });`);
      await sleep(5000);
      const [video] = await B(INBOUND('video'));
      check('screen share arrives', video?.w >= 640 && video?.fps > 5, `${video?.w}x${video?.h} @ ${video?.fps} fps`);
      if (process.platform !== 'linux') { // Linux shares video only
        const shareAudio = (await B(INBOUND('audio'))).filter((a) => a.mid !== '0'); // mid 0 is the mic
        const via = (await A(`return rtc.share.stopSound ? 'all sound except Ping Floyd' : 'browser loopback'`));
        check('share sound is sent', shareAudio.some((a) => a.bytes > 0), via);
      }
      await A(`rtc.stopShare()`);
      await sleep(2500);
      check('share tile removed after stop', (await B(`return document.querySelectorAll('.tile').length`)) === 0);
    } catch (e) {
      check('screen share', false, e.message);
    }

    // camera: the dialog (preview, device list) through main's camera-access, then B sees it labelled as a camera
    if (process.env.CI && process.platform === 'darwin') console.log('SKIP  camera (nobody answers macOS\'s camera prompt on a CI runner)');
    else {
      const cam = await A(`const r = { access: await window.pingFloyd.cameraAccess() }; $('camera-btn').click();
        for (let i = 0; i < 40 && $('camera-start').disabled; i++) await new Promise((res) => setTimeout(res, 100));
        r.devices = $('camera-device').options.length; r.error = $('camera-error').textContent; $('camera-start').click(); r.on = !!rtc.camera; return r`);
      check('camera: allowed, dialog lists devices, goes live', cam.access === true && cam.devices >= 1 && !cam.error && cam.on, JSON.stringify(cam));
      let camTile = null;
      for (let i = 0; i < 20 && !(camTile?.frames > 0); i++) {
        await sleep(500);
        camTile = await B(`const t = voiceTiles.get(state.members.find((x) => x.name === 'alice').id);
          return t?.tile.classList.contains('has-video') && { frames: t.video.getVideoPlaybackQuality().totalVideoFrames, grid: !$('call-grid').hidden }`);
      }
      check("camera arrives in alice's tile; the grid shows above the chat", camTile?.frames > 0 && camTile.grid, JSON.stringify(camTile));
      await A(`$('camera-btn').click()`);
      await sleep(1500);
      check('stop camera: back to her initial; the grid stays while in voice, like Discord', await B(`return !$('call-grid').querySelector('.has-video') && !$('call-grid').hidden && !$('call').hidden`));
    }

    // A dropped connection reloads and rejoins: Mute, Deafen and Listen stay as they were (friends must not suddenly hear
    // you). Deafen silences Listen too.
    const deaf = await B(`$('mute-btn').click(); $('deafen-btn').click(); rtc.setListen(0, true); $('mixer-open').click(); return rtc.monitor.gain.value`);
    await B(`state.ws.close()`);
    await sleep(2000);
    B = await page(9402);
    let back = null;
    for (let i = 0; i < 40 && !back; i++, await sleep(250)) {
      back = await B(`return state.inVoice && rtc.mixParts.length > 0 && rtc.holds.has('mixer') && { mixer: $('mixer').open, audio: rtc.actx.state, muted: state.muted, deafened: state.deafened, sending: rtc.mic.getAudioTracks()[0].enabled,
        listen: !!rtc.inputs[0].listen, monitor: rtc.monitor.gain.value, muteBtn: $('mute-btn').getAttribute('aria-pressed') }`).catch(() => null);
    }
    if (back) back.undeafened = await B(`$('mixer').close(); $('deafen-btn').click(); const m = rtc.monitor.gain.value; $('mute-btn').click(); rtc.setListen(0, false); return [m, rtc.mic.getAudioTracks()[0].enabled]`);
    check('a reconnect keeps Mute, Deafen, Listen and the open mixer (its audio running without a tap); Deafen silences Listen', deaf === 0 && back?.mixer && back.audio === 'running' && back.muted && back.deafened && back.sending === false && back.listen
      && back.monitor === 0 && back.muteBtn === 'true' && back.undeafened.join() === '1,true', JSON.stringify({ deaf, back }));

    await B(`$('leave-btn').click()`);
    await sleep(800);
    check('leave closes the call', (await A(`return rtc.peers.size`)) === 0);

    // voice channels: no call between two channels (nor a forged offer); switching hangs up and calls the new one's people
    const tap = (name) => `[...document.querySelectorAll('.voice-channel')].find((b) => b.textContent === '🔊 ${name}').click()`;
    await A(`admin('newvoice', { name: 'Jam' })`); // alice hosts: she's the admin
    await sleep(500);
    await B(tap('Jam'));
    await sleep(2000);
    const apart = await B(`return { peers: rtc.peers.size, list: $('voice-channels').textContent, title: $('call-title').textContent, mine: $('voice-members').textContent }`);
    apart.alicePeers = await A(`const bob = state.members.find((m) => m.name === 'bob').id;
      handle({ t: 'signal', from: bob, data: { description: { type: 'offer', sdp: 'v=0' } } }); await new Promise((r) => setTimeout(r, 300)); return rtc.peers.size`);
    check('different voice channels: no call, a forged offer is ignored; the sidebar shows who is where', apart.peers === 0 && apart.alicePeers === 0
      && /Lounge.*alice.*Jam.*bob/s.test(apart.list) && apart.title === '🔊 Jam' && /bob/.test(apart.mine) && !/alice/.test(apart.mine), JSON.stringify(apart));
    const t1 = Date.now();
    await A(tap('Jam'));
    while ((await A(STATE)) !== 'connected' && Date.now() - t1 < 15000) await sleep(100);
    check('switching into the same channel connects', (await A(STATE)) === 'connected', `${Date.now() - t1} ms`);
    await A(tap('Lounge'));
    await sleep(1500);
    check('switching away hangs up', (await A(`return rtc.peers.size + ':' + state.voice`)) === '0:lounge' && (await B(`return rtc.peers.size`)) === 0);
    await A(`admin('deletevoice', { name: 'jam' })`);
    await sleep(800);
    check('deleting a voice channel takes its people out of voice', !(await B(`return state.inVoice || !$('voice-bar').hidden`)) && (await A(`return state.inVoice`)));
    await anytimeChecks(A, B);
    await jamChecks(A, B, procs[0].dir);
  } catch (e) {
    check('run', false, e.message);
  } finally {
    await Promise.all(procs.map(stop));
    fs.rmSync(wav, { force: true });
  }
  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})();
