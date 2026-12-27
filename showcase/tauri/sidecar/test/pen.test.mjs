// The user's pen layer: draw on a frozen screen capture in the overlay, Done sends the marked picture to the
// sidecar (Classic asks about it, Live looks at it), Cancel/Esc closes it, stealth never shows it. The overlay and
// sidecar wiring is checked as source, the sidecar flow is driven for real over its stdin protocol with a fake
// hands helper (macOS and Windows; Linux has no pen layer). Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listenThenAsk } from '../areaask.mjs';
import { describeMarks } from '../marks.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const src = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// ---------- marks in screen points ----------
{ // The overlay's export mapping: image pixels -> global screen points, then marks.mjs reads what was circled.
  const bounds = [100, 50, 800, 600], pixels = [1600, 1200];
  const sx = bounds[2] / pixels[0], sy = bounds[3] / pixels[1];
  const imgRing = Array.from({ length: 40 }, (_, i) => {
    const a = (i / 39) * Math.PI * 2 * 1.05;
    return [800 + 200 * Math.cos(a), 600 + 200 * 0.7 * Math.sin(a)];
  });
  const marks = imgRing.map(([x, y]) => [bounds[0] + x * sx, bounds[1] + y * sy]);
  assert.equal(describeMarks([marks], bounds), "My pen marks are drawn on it in teal: I circled something at the middle. That's what I mean.");
  const corner = [[bounds[0] + 20 * sx, bounds[1] + 20 * sy], [bounds[0] + 60 * sx, bounds[1] + 60 * sy]];
  assert.equal(describeMarks([corner], bounds), "My pen marks are drawn on it in teal: I drew a line from the top left to the top left. That's what I mean.");
}

// ---------- typed follow-up keeps the marks' note ----------
{
  const image = { type: 'image', data: 'x' };
  const note = 'My pen marks are drawn on it in teal: I circled something at the middle. That\'s what I mean.';
  const run = async (snap) => {
    let s = snap;
    const sent = [];
    const done = listenThenAsk({
      pending: () => s, drop: () => { s = null; }, voice: false, ms: 50, step: 5,
      listen: () => {}, ask: async () => 'what is this?', enqueue: (text, o) => sent.push([text, o]),
    });
    assert.equal(await done, 'typed');
    assert.equal(s, null);
    return sent;
  };
  assert.deepEqual(await run({ image, at: Date.now(), note }), [['what is this?', { image, note }]], 'the typed question carries the note');
  assert.deepEqual(await run({ image, at: Date.now() }), [['what is this?', { image }]], 'a plain area snap adds no note');
}

// ---------- source wiring ----------
{
  const side = src('showcase/tauri/sidecar/sidekick.mjs');
  const host = src('showcase/jarvis/host.js');
  const pen = src('showcase/jarvis/screenpen.js');
  const html = src('showcase/desktop.html');
  const engine = src('showcase/tauri/src-tauri/src/voice.rs');
  const main = src('showcase/tauri/src-tauri/src/main.rs');
  const panel = src('showcase/panel/panel.js');

  assert.match(side, /const PEN_OK = SNAP_OK;/, 'the pen needs the screen capture helper');
  assert.match(side, /pen: 'Control\+Shift\+KeyP'/, 'Windows default: Ctrl+Shift+P (Ctrl+Alt is AltGr there)');
  assert.match(side, /pen: 'Control\+Alt\+KeyP'/, 'macOS/Linux default: Control+Alt+P');
  assert.match(side, /for \(const which of \['summon', 'snap', 'pen', 'list', 'stealth'\]\)/, 'applyKeys accepts pen');
  assert.match(side, /\.\.\.\(PEN_OK \? \[\{ id: 'pen', label: 'Draw on the Screen\.', accel: keys\(\)\.pen \}\] : \[\]\)/, 'tray menu row');
  assert.match(side, /else if \(id === 'pen'\) await openPen\(\);/, 'menu / hotkey handler');
  assert.match(side, /if \(\['summon', 'snap', 'pen', 'list', 'stealth'\]\.includes\(which\)\) keysFromPanel/, 'shortcut: recording accepts pen and stealth');
  assert.match(side, /\.\.\.\(PEN_OK \? \['pen'\] : \[\]\)/, 'panel Shortcuts page lists the pen rows');
  assert.match(side, /keysBefore && \['summon', 'snap', 'pen', 'list', 'stealth'\]\.includes\(m\.which\)/, 'a refused pen or stealth shortcut is reverted');

  const openFn = side.slice(side.indexOf('async function openPen()'), side.indexOf('async function onPenDone('));
  assert.match(openFn, /if \(!PEN_OK \|\| config\.stealthMode \|\| penBusy\) return;/, 'never opens in stealth, before helper capture or twice at once');
  assert.match(openFn, /hands\('capture', file, 'screen', '1568'\)/, 'captures the screen under the cursor');
  assert.match(openFn, /penState = \{ bounds: b, pixels: px, at: Date\.now\(\) \};/);
  assert.match(openFn, /ui\(\{ kind: 'pen_open', image: `data:image\/jpeg;base64,\$\{data\}`, bounds: b, pixels: px \}\)/, 'sends the frozen screen + geometry to the overlays');
  assert.match(openFn, /if \(penState\) \{ penState = null; ui\(\{ kind: 'pen_close' \}\); return; \}/, 'pressing the shortcut again closes it');

  const doneFn = side.slice(side.indexOf('async function onPenDone('), side.indexOf('// ---------- getting to know them'));
  assert.match(doneFn, /if \(!open\) return;/, 'a closed or stale pen ignores a late Done');
  assert.match(doneFn, /img\.startsWith\(pre\)/, 'only a JPEG data URL');
  assert.match(doneFn, /mediaType: 'image\/jpeg', data: b64/);
  assert.match(doneFn, /const note = describeMarks\(marks, open\.bounds\);/);
  assert.match(doneFn, /liveCall\.look\(Buffer\.from\(b64, 'base64'\), 'image\/jpeg'\)/, 'Live looks at the marked picture');
  assert.match(doneFn, /snap = \{ image, at: Date\.now\(\), note \};/, 'Classic asks about it like an area snap');
  assert.match(doneFn, /await askAboutSnap\(\);/);
  assert.match(side, /else if \(m\.type === 'pen_done'\) onPenDone\(m\)/, 'overlay Done is handled');
  assert.match(side, /else if \(m\.type === 'pen_cancel'\) \{ penState = null; \}/, 'overlay Cancel is handled');
  assert.match(side, /return \{ image: s\.image, note: s\.note \?\? '' \};/, 'takeSnap keeps the note');
  assert.match(side, /image: s\?\.image \?\? null, note: s\?\.note \?\? ''/, 'onSpoken keeps the note');

  const setBlock = side.slice(side.indexOf('function setStealth(on)'), side.indexOf('const ob = (msg)'));
  assert.match(setBlock, /if \(penState\) \{ penState = null; send\(\{ type: 'ui', msg: \{ kind: 'pen_close' \} \}\); \}/, 'stealth closes the pen layer');
  assert.ok(setBlock.indexOf('pen_close') < setBlock.indexOf("kind: 'stealth_hide'"), 'closed before stealth clears the rest');

  assert.match(src('showcase/tauri/sidecar/areaask.mjs'), /image: s\.image, \.\.\.\(s\.note \? \{ note: s\.note \} : \{\}\)/, 'typed question forwards the note');
  assert.match(side, /snap = \{ image: await imageBlock\(file, 'image\/png'\), at: Date\.now\(\), note: '' \};/, 'area snap starts without a note');

  assert.ok(html.indexOf('jarvis/screenpen.js') > 0 && html.indexOf('jarvis/screenpen.js') < html.indexOf('jarvis/host.js'), 'loaded before host.js');
  assert.match(pen, /R\.screenPen = \{/);
  assert.match(pen, /const TOOLS = \[\['pen', 'Pen'\], \['marker', 'Marker'\], \['arrow', 'Arrow'\], \['box', 'Box'\], \['oval', 'Oval'\]\];/);
  assert.match(pen, /out\.toDataURL\('image\/jpeg', 0\.9\)/, 'composites backdrop + marks into a JPEG');
  assert.match(pen, /R\.screenPen\.send\?\.\(\{ type: 'pen_done', image: url, marks \}\)/, 'Done sends the picture and marks');
  assert.match(pen, /R\.screenPen\.send\?\.\(\{ type: 'pen_cancel' \}\)/, 'Cancel tells the sidecar');
  assert.match(pen, /if \(bx >= innerWidth \|\| by >= innerHeight \|\| bx \+ gw <= 0 \|\| by \+ gh <= 0\) return;/, 'only the overlay showing the capture takes it');

  assert.ok(host.indexOf("if (m.kind === 'pen_open')") > 0 && host.indexOf("if (m.kind === 'pen_open')") < host.indexOf('if (!getAgent()) return;'), 'pen_open arrives even without a sidekick tile');
  assert.match(host, /Jarvis\.screenPen\?\.open\(m\); refreshHot\(\); return;/);
  assert.match(host, /if \(m\.kind === 'pen_close'\) \{ Jarvis\.screenPen\?\.close\(\); refreshHot\(\); return; \}/);
  assert.match(host, /if \(Jarvis\.screenPen\) Jarvis\.screenPen\.send = send;/);
  assert.match(host, /const penOn = \(\) => !!Jarvis\.screenPen\?\.active\(\);/);
  assert.match(host, /if \(penOn\(\)\) \{\s*\/\/ The pen sheet takes every click on its screen\.\s*rects\.push\(0, 0, Math\.round\(innerWidth\), Math\.round\(innerHeight\)\);/);
  assert.match(host, /if \(Jarvis\.screenPen\?\.active\(\)\) \{ Jarvis\.screenPen\.cancel\(\); refreshHot\(\); return; \}/, 'Esc closes the pen first');
  assert.match(host, /Jarvis\.ink\?\.clear\(\{ all: true \}\);\s*Jarvis\.screenPen\?\.close\(\);/, 'stealth_hide closes the pen silently');
  assert.match(host, /Jarvis\.screenPen\?\.active\(\) \|\| hearing \|\| waveTurn/, 'an open pen holds Esc');

  assert.match(engine, /static PEN_ID: AtomicU32 = AtomicU32::new\(0\);/);
  assert.match(engine, /\[Option<global_hotkey::hotkey::HotKey>; 5\]/, 'five shortcut slots');
  assert.match(engine, /let pen = id != 0 && id == PEN_ID\.load\(Ordering::Relaxed\);/);
  assert.match(engine, /else if pen \{\s*to_sidecar\(&app2, &json!\(\{ "type": "menu", "id": "pen" \}\)\);/);
  assert.match(engine, /let id_slots = \[&SUMMON_ID, &SNAP_ID, &LIST_ID, &STEALTH_ID, &PEN_ID\];\s*let id_slot = id_slots\.get\(slot\)/);
  assert.match(main, /\(4, "pen"\)/, 'shell registers the pen shortcut');
  assert.match(main, /Some\("summon" \| "say" \| "ask" \| "pen_open"\) => true/, 'pen_open follows the cursor screen');
  assert.match(panel, /pen: 'Draw on the screen'/);

  // Runtime regression: host.js must execute cleanly with screenPen loaded (no TDZ error referencing refreshHot before init).
  {
    const vm = await import('node:vm');
    const sent = [];
    const el = () => ({ style: {}, setAttribute() {}, addEventListener() {}, remove() {}, focus() {}, blur() {}, getContext: () => ({ setTransform() {}, clearRect() {}, save() {}, restore() {}, beginPath() {}, arc() {}, fill() {}, stroke() {} }) });
    const ctx = {
      window: { __TAURI__: { core: { invoke: (cmd, args) => { sent.push([cmd, args]); return Promise.resolve(); } } } },
      navigator: { platform: 'Win32' },
      performance: { now: () => 0 },
      innerWidth: 1536, innerHeight: 863, devicePixelRatio: 1,
      matchMedia: () => ({ matches: false }),
      document: { createElement: el, addEventListener() {}, body: { appendChild() {} } },
      addEventListener() {}, removeEventListener() {}, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
      setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    };
    ctx.Jarvis = {
      ink: { ptr() {}, clear() {} }, agentHome: {}, notch: { close() {} },
      tiles: [{ creature: { agent: { setAuto() {}, hide() {}, show() {}, pos: { x: 0, y: 0, r: 20 } } } }],
      ptr: () => false, wake() {},
    };
    ctx.window.Jarvis = ctx.Jarvis;
    vm.runInNewContext(pen, ctx, { filename: 'screenpen.js' });
    vm.runInNewContext(host, ctx, { filename: 'host.js' });
    assert.equal(typeof ctx.Jarvis.screenPen.onClose, 'function', 'onClose wired after init');
    assert.equal(typeof ctx.window.__jarvisHost, 'function', '__jarvisHost registered');
    assert.equal(typeof ctx.window.__jarvisPtr, 'function', '__jarvisPtr registered');
    assert.ok(sent.some(([cmd, args]) => cmd === 'sidecar_send' && args?.msg?.type === 'ui_ready'), 'ui_ready sent on load');
    ctx.Jarvis.screenPen.onClose();
    ctx.window.__jarvisPtr(100, 100, 1);
    ctx.window.__jarvisHost({ kind: 'stealth_hide' });
  }
}

// ---------- the real sidecar, driven over stdin, with a fake hands helper ----------
if (process.platform !== 'linux') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-pen-'));
  const fakeHands = path.join(home, 'fake-hands.mjs');
  fs.writeFileSync(fakeHands, [
    "import fs from 'node:fs';",
    'const a = process.argv.slice(2);',
    "if (a[0] === 'capture') {",
    "  fs.writeFileSync(a[1], Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]));",
    "  console.log(JSON.stringify({ ok: true, file: a[1], what: 'screen', bounds: [100, 50, 800, 600], pixels: [1600, 1200] }));",
    "} else console.log(JSON.stringify({ ok: true }));",
  ].join('\n'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: path.join(home, 'data'), JARVIS_HANDS: fakeHands };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_AGENT$|^JARVIS_VOICE$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [fileURLToPath(new URL('../sidekick.mjs', import.meta.url))], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [], waiters = [];
  let buf = '', err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      out.push(m);
      for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
    }
  });
  const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
  const next = (pred, what, from = 0, ms = 20000) => {
    const seen = out.slice(from).find(pred);
    if (seen) return Promise.resolve(seen);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`timed out waiting for ${what}\nstderr:\n${err.slice(-2000)}`)), ms);
      waiters.push({ pred, res: (m) => { clearTimeout(t); res(m); } });
    });
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ui = (kind) => (m) => m.type === 'ui' && m.msg?.kind === kind;
  try {
    const keys = await next((m) => m.type === 'keybinds', 'the keybinds sent at start');
    const expectPen = process.platform === 'win32' ? 'Control+Shift+KeyP' : 'Control+Alt+KeyP';
    assert.equal(keys.pen, expectPen, 'the shell gets the pen shortcut');

    // Open: the frozen screen and its geometry arrive at the overlays.
    let from = out.length;
    send({ type: 'menu', id: 'pen' });
    const opened = await next(ui('pen_open'), 'pen_open');
    assert.match(opened.msg.image, /^data:image\/jpeg;base64,/, 'a JPEG data URL');
    assert.deepEqual(opened.msg.bounds, [100, 50, 800, 600], 'bounds in screen points');
    assert.deepEqual(opened.msg.pixels, [1600, 1200], 'screenshot pixel size');

    // Pressing the shortcut again closes it.
    from = out.length;
    send({ type: 'menu', id: 'pen' });
    await next(ui('pen_close'), 'pen_close on second press', from);

    // Cancel: a late Done is ignored.
    from = out.length;
    send({ type: 'menu', id: 'pen' });
    await next(ui('pen_open'), 'pen_open again', from);
    from = out.length;
    send({ type: 'pen_cancel' });
    send({ type: 'pen_done', image: 'data:image/jpeg;base64,' + Buffer.alloc(200, 7).toString('base64'), marks: [[[500, 350]]] });
    await sleep(500);
    assert.ok(!out.slice(from).some((m) => m.type === 'ui' && m.msg?.kind === 'ask'), 'cancelled pen sends nothing');

    // Done: Classic stores the marked picture and asks what about it.
    from = out.length;
    send({ type: 'menu', id: 'pen' });
    await next(ui('pen_open'), 'pen_open for Done', from);
    from = out.length;
    const jpeg = 'data:image/jpeg;base64,' + Buffer.alloc(400, 9).toString('base64');
    send({ type: 'pen_done', image: jpeg, marks: [[[400, 250], [500, 350], [600, 250], [400, 250]]] });
    const asked = await next((m) => m.type === 'ui' && m.msg?.kind === 'ask', 'the "What about this?" field after Done', from);
    assert.equal(asked.msg.placeholder, 'What about this?');
    send({ type: 'answer', id: asked.msg.id, text: null }); // dismiss it; the pending question ends

    // Stealth closes an open pen and never opens one.
    from = out.length;
    send({ type: 'menu', id: 'pen' });
    await next(ui('pen_open'), 'pen_open before stealth', from);
    from = out.length;
    send({ type: 'menu', id: 'stealthmode' });
    await next(ui('pen_close'), 'stealth closes the pen', from);
    await next(ui('stealth_hide'), 'stealth hides the rest', from);
    from = out.length;
    send({ type: 'menu', id: 'pen' });
    await sleep(600);
    assert.ok(!out.slice(from).some((m) => m.type === 'ui' && m.msg?.kind === 'pen_open'), 'the pen never opens in stealth');
    send({ type: 'menu', id: 'stealthmode' }); // stealth off
    await sleep(400);
  } finally {
    child.stdin.end(); child.kill();
    await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    fs.rmSync(home, { recursive: true, force: true });
  }
}
console.log('user pen layer tests: passed');
