// Jarvis's own pointer (showcase/jarvis/aipointer.js): it follows where Jarvis works in another app, says what it is
// doing with an action word only (never typed text), ripples on clicks, parks beside the field while typing, snaps
// under reduced motion, fades when work ends and is gone at once in stealth. The overlay is driven for real in a
// small fake DOM/canvas; the sidecar wiring (action words in step messages, focus on reads and screenshots, never
// proactive ones) is checked as source and with a fake hands helper. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const src = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const pointerSrc = src('showcase/jarvis/aipointer.js');

// ---------- the overlay in a fake DOM / canvas ----------
function boot({ reduce = false, width = 1280, height = 720 } = {}) {
  let clock = 0, rafId = 0;
  let queue = new Map();
  const media = { matches: reduce };
  const appended = [];
  const ctx = {
    texts: [], arcs: [], fills: [], strokes: 0,
    setTransform() {}, clearRect() {}, save() {}, restore() {}, translate() {}, scale() {}, beginPath() {}, closePath() {},
    moveTo() {}, lineTo() {}, quadraticCurveTo() {},
    fill() { this.fills.push(this.fillStyle); if (this._last && this.fillStyle && typeof this.fillStyle === 'object') this._last.halo = true; },
    stroke() { this.strokes++; if (this._last) this._last.stroke = true; },
    arc(x, y, r) { this._last = { x, y, r, halo: false, stroke: false }; this.arcs.push(this._last); },
    fillText(t, x, y) { this.texts.push({ t, x, y }); },
    measureText(t) { return { width: String(t).length * 7 }; },
    createRadialGradient() { return { addColorStop() {} }; },
  };
  let cv = null;
  const makeCanvas = () => {
    const c = {
      width: 0, height: 0, style: {}, attrs: {}, removed: false,
      setAttribute(k, v) { this.attrs[k] = v; },
      remove() { this.removed = true; },
      getContext() { return ctx; },
    };
    return c;
  };
  const Jarvis = { origin: { x: 0, y: 0 } };
  const sandbox = {
    window: { Jarvis }, Math, Set, Number, String, Array, Object, Promise, JSON, console,
    innerWidth: width, innerHeight: height, devicePixelRatio: 1,
    performance: { now: () => clock },
    matchMedia: () => media,
    requestAnimationFrame: (fn) => { const id = ++rafId; queue.set(id, fn); return id; },
    cancelAnimationFrame: (id) => { queue.delete(id); },
    addEventListener() {},
    document: {
      createElement: (tag) => { assert.equal(tag, 'canvas'); cv = makeCanvas(); return cv; },
      body: { appendChild: (c) => appended.push(c) },
    },
  };
  sandbox.window.window = sandbox.window;
  vm.createContext(sandbox);
  vm.runInNewContext(pointerSrc, sandbox);
  const P = Jarvis.aiPointer;
  // Runs one animation frame at (clock + ms), delivering the pending requestAnimationFrame callback(s).
  const frame = (ms = 16) => {
    clock += ms;
    ctx.arcs = []; ctx.texts = []; // only what the newest frame draws
    const due = [...queue.values()]; queue = new Map();
    for (const fn of due) fn(clock);
  };
  const run = (ms, step = 16) => { for (let t = 0; t < ms; t += step) frame(step); };
  // The halo arc is drawn at the pointer tip; ripples and the chip dot are plain accents.
  const halo = () => ctx.arcs.filter((a) => a.halo).at(-1);
  const ripples = () => ctx.arcs.filter((a) => !a.halo && a.stroke && a.r > 5);
  return { P, ctx, media, frame, run, appended, halo, ripples, get canvas() { return cv; }, now: () => clock, pending: () => queue.size };
}

// ---------- clicks: glide, ripple, label, canvas properties ----------
{
  const t = boot();
  assert.equal(t.P.active(), false, 'nothing shown before any message');
  t.P.handle({ kind: 'hands', on: true });
  assert.equal(t.appended.length, 0, 'acting alone draws nothing until a step lands');
  t.P.handle({ kind: 'hands', step: { bounds: [100, 200, 80, 24], do: 'click' } });
  assert.equal(t.appended.length, 1, 'a step on this screen draws the pointer');
  const cv = t.canvas;
  assert.equal(cv.attrs['aria-label'], 'Jarvis pointer');
  assert.equal(cv.style.pointerEvents, 'none', 'presentation only: never takes clicks');
  assert.equal(cv.style.zIndex, '2147483050', 'above the pen trail, below the user pen layer');
  assert.equal(cv.style.position, 'fixed');
  assert.equal(t.P.active(), false, 'fades in rather than popping');
  // First frame: pointer starts at the target, ripple starts small, chip says "click".
  t.frame(16);
  assert.equal(cv.removed, false);
  assert.ok(t.ripples().some((a) => a.r > 5 && a.r < 20), 'click ripple drawn');
  assert.ok(t.ctx.texts.some((x) => x.t === 'click'), 'chip names the action');
  assert.ok(t.P.active(), 'visible once faded in');
  t.run(500);
  // Glide: the pointer settles on the step's center (100+40, 200+12).
  const last = t.halo();
  assert.ok(Math.abs(last.x - 140) < 1.5 && Math.abs(last.y - 212) < 1.5, `settled at the target center (${last.x}, ${last.y})`);
  assert.equal(t.ripples().length, 0, 'the click ripple has faded by now');
  assert.ok(!t.ctx.texts.some((x) => /secret|label/i.test(x.t)), 'only action words are written');
  // Typing then clicking again keeps the pointer alive while acting.
  t.run(4000);
  assert.equal(cv.removed, false, 'stays on screen while acting');
  t.P.handle({ kind: 'hands', on: false });
  t.P.handle({ kind: 'aipointer', close: true });
  assert.equal(cv.removed, true, 'close removes it at once');
  assert.equal(t.P.active(), false);
}

// ---------- glide is gradual, not a teleport ----------
{
  const t = boot();
  t.P.handle({ kind: 'hands', on: true });
  t.P.handle({ kind: 'hands', step: { bounds: [100, 100, 40, 20], do: 'click' } }); // center (120, 110)
  t.run(700);
  const before = t.halo();
  assert.ok(Math.abs(before.x - 120) < 1.5 && Math.abs(before.y - 110) < 1.5);
  t.P.handle({ kind: 'hands', step: { bounds: [900, 500, 40, 20], do: 'click' } }); // center (920, 510)
  t.frame(16);
  const mid = t.halo();
  assert.ok(mid.x > 120 && mid.x < 920, `moves partway in one frame (${mid.x})`);
  t.run(700);
  const after = t.halo();
  assert.ok(Math.abs(after.x - 920) < 1.5 && Math.abs(after.y - 510) < 1.5, 'arrives at the new target');
}

// ---------- typing parks beside the field; reduced motion snaps ----------
{
  const t = boot({ reduce: true });
  t.P.handle({ kind: 'hands', on: true });
  t.P.handle({ kind: 'hands', step: { bounds: [300, 400, 200, 30], do: 'type' } });
  t.frame(16);
  const p = t.halo();
  assert.equal(t.ripples().length, 0, 'typing has no click ripple');
  assert.equal(t.ctx.arcs.filter((a) => a.halo).length, 1);
  assert.equal(p.x, 502, 'parked just right of the field');
  assert.equal(p.y, 432, 'parked just below the field');
  assert.ok(t.ctx.texts.at(-1).t.startsWith('typing'), 'chip says typing');
  // Dots animate unless reduced motion holds them steady.
  const a = t.ctx.texts.at(-1).t;
  t.run(1200);
  assert.equal(t.ctx.texts.at(-1).t, a, 'no dot animation under reduced motion');
  // Clamped near the screen edge so the pointer and chip stay on screen.
  t.P.handle({ kind: 'hands', step: { bounds: [1000, 650, 280, 70], do: 'fill' } });
  t.frame(16);
  const edge = t.halo();
  assert.deepEqual([edge.x, edge.y], [1272, 712], 'clamped inside the screen');
  t.P.close();
}
{
  const t = boot();
  t.P.handle({ kind: 'hands', on: true });
  t.P.handle({ kind: 'hands', step: { bounds: [300, 400, 200, 30], do: 'type' } });
  t.run(700);
  const p = t.halo();
  assert.ok(Math.abs(p.x - 502) < 1.5 && Math.abs(p.y - 432) < 1.5, 'parks beside the field');
  t.P.close();
}

// ---------- every action maps to a plain action word ----------
{
  const expected = {
    click: 'click', click_at: 'click', click_text: 'click', press: 'click', tap: 'click',
    type: 'typing', fill: 'typing', set: 'typing', choose: 'select', focus: 'select',
    scroll: 'scroll', key: 'key', wait: 'waiting', read: 'reading', look: 'looking',
  };
  for (const [doName, label] of Object.entries(expected)) {
    const t = boot({ reduce: true });
    t.P.handle({ kind: 'hands', step: { bounds: [100, 100, 40, 20], do: doName } });
    t.frame(16);
    assert.ok(t.ctx.texts.at(-1)?.t.startsWith(label), `${doName} says ${label}`);
    t.P.close();
  }
  const t = boot({ reduce: true });
  t.P.handle({ kind: 'hands', step: { bounds: [100, 100, 40, 20], do: 'something-else' } });
  t.frame(16);
  assert.equal(t.ctx.texts.length, 0, 'an unknown action shows no chip at all (reading is not a fallback)');
  assert.ok(t.canvas, 'still visible');
  t.P.close();
}

// ---------- reads and looks: focus message ----------
{
  const t = boot({ reduce: true });
  t.P.handle({ kind: 'aipointer', focus: { bounds: [100, 80, 400, 300], do: 'read' } });
  t.frame(16);
  const p = t.halo();
  assert.deepEqual([p.x, p.y], [300, 230], 'points at the middle of the window');
  assert.equal(t.ctx.texts.at(-1).t, 'reading');
  t.run(4500);
  assert.equal(t.canvas.removed, false, 'a read holds for a while');
  t.run(1500);
  assert.equal(t.canvas.removed, true, 'then fades on its own');
  assert.equal(t.P.active(), false);
}
{
  // Finishing a turn fades it quickly; a second look while faded brings it back.
  const t = boot({ reduce: true });
  t.P.handle({ kind: 'aipointer', focus: { bounds: [200, 200, 100, 100], do: 'look' } });
  t.frame(16);
  assert.equal(t.ctx.texts.at(-1).t, 'looking');
  t.run(1000);
  t.P.finish();
  t.run(400);
  assert.equal(t.canvas.removed, false, 'fading out, not cut');
  t.run(400);
  assert.equal(t.canvas.removed, true, 'gone after the reply ends');
}

// ---------- hover on another display is ignored here ----------
{
  const t = boot();
  t.P.handle({ kind: 'hands', on: true });
  t.P.handle({ kind: 'hands', step: { bounds: [5000, 200, 80, 24], do: 'click' } });
  assert.equal(t.appended.length, 0, 'another display draws nothing on this overlay');
  t.P.handle({ kind: 'aipointer', focus: { bounds: [5000, 5000, 200, 200], do: 'read' } });
  assert.equal(t.appended.length, 0, 'a read elsewhere draws nothing here');
}
{
  // A pointer already showing fades when the next target is on another display.
  const t = boot({ reduce: true });
  t.P.handle({ kind: 'hands', on: true });
  t.P.handle({ kind: 'hands', step: { bounds: [200, 100, 40, 20], do: 'click' } });
  t.frame(16);
  t.P.handle({ kind: 'hands', step: { bounds: [5000, 100, 40, 20], do: 'click' } });
  t.run(600);
  assert.equal(t.canvas.removed, true, 'the old pointer goes when the work moves to another screen');
}

// ---------- lingering after acting stops; finishes with the turn ----------
{
  const t = boot({ reduce: true });
  t.P.handle({ kind: 'hands', on: true });
  t.P.handle({ kind: 'hands', step: { bounds: [500, 300, 40, 20], do: 'click' } });
  t.frame(16);
  t.P.handle({ kind: 'hands', on: false });
  t.run(1200);
  assert.equal(t.canvas.removed, false, 'lingers a moment after acting ends');
  t.run(1500);
  assert.equal(t.canvas.removed, true, 'then fades away');
}
{
  // borrow (taking the real cursor) keeps a showing pointer alive; finish() from done/error fades it.
  const t = boot({ reduce: true });
  t.P.handle({ kind: 'hands', on: true });
  t.P.handle({ kind: 'hands', step: { bounds: [500, 300, 40, 20], do: 'click' } });
  t.frame(16);
  t.P.handle({ kind: 'hands', borrow: true });
  t.run(3000);
  assert.equal(t.canvas.removed, false);
  t.P.finish();
  t.run(900);
  assert.equal(t.canvas.removed, true);
  t.P.finish();
  t.P.close();
  assert.equal(t.P.active(), false, 'finish/close are safe with nothing showing');
}
{
  // Bad bounds are ignored.
  const t = boot();
  t.P.handle({ kind: 'hands', step: { bounds: [1, 2], do: 'click' } });
  t.P.handle({ kind: 'hands', step: { bounds: [1, 2, NaN, 4], do: 'click' } });
  t.P.handle({ kind: 'aipointer', focus: null });
  t.P.handle(null);
  t.P.handle({ kind: 'hands', on: true });
  t.P.handle({ kind: 'hands', on: false });
  assert.equal(t.appended.length, 0);
}

// ---------- source wiring ----------
{
  const host = src('showcase/jarvis/host.js');
  const html = src('showcase/desktop.html');
  const side = src('showcase/tauri/sidecar/sidekick.mjs');
  const tools = src('showcase/tauri/sidecar/tools.mjs');

  // Script order: after the pen layer, before the host bridge.
  assert.ok(html.indexOf('jarvis/aipointer.js') > html.indexOf('jarvis/screenpen.js'), 'loaded after screenpen.js');
  assert.ok(html.indexOf('jarvis/aipointer.js') < html.indexOf('jarvis/host.js'), 'loaded before host.js');

  // Presentation only: takes no input and never touches a real cursor (no invoke / rAF-free direct cursor calls).
  assert.match(pointerSrc, /R\.aiPointer = \{/);
  assert.match(pointerSrc, /pointerEvents: 'none'/);
  assert.match(pointerSrc, /zIndex: Z/);
  assert.ok(!/invoke\(|__jarvisPtr|Jarvis\.ink/.test(pointerSrc), 'never moves the real cursor or touches the pen');

  // Host: pointer messages work without a sidekick tile; hands feed it; stealth hides it; done/error fade it.
  const guardAt = host.indexOf('if (!getAgent()) return;');
  assert.ok(host.indexOf("if (m.kind === 'aipointer')") > 0 && host.indexOf("if (m.kind === 'aipointer')") < guardAt, 'aipointer arrives even without a sidekick tile');
  assert.match(host, /Jarvis\.aiPointer\?\.handle\(m\); return;/);
  assert.ok(host.indexOf("if (m.kind === 'hands')") > 0 && host.indexOf("if (m.kind === 'hands')") < guardAt, 'hands reach the pointer without a sidekick tile');
  const handsBlock = host.slice(host.indexOf("if (m.kind === 'hands')"), guardAt);
  assert.match(handsBlock, /Jarvis\.aiPointer\?\.handle\(m\);/, 'hands messages drive the pointer');
  assert.match(handsBlock, /const hand = getAgent\(\)\?\.hand;/, 'the sidekick hand is optional');
  const hideBlock = host.slice(host.indexOf("m.kind === 'stealth_hide'"), host.indexOf("if (m.kind === 'speech')"));
  assert.ok(hideBlock.includes('Jarvis.aiPointer?.close();'), 'stealth_hide closes the pointer at once');
  assert.ok(hideBlock.indexOf('Jarvis.screenPen?.close();') < hideBlock.indexOf('Jarvis.aiPointer?.close();'), 'closes with the rest of the screen');
  const doneCase = host.slice(host.indexOf("case 'done':"), host.indexOf("case 'error':"));
  const errCase = host.slice(host.indexOf("case 'error':"), host.indexOf("// ---------- voice"));
  assert.match(doneCase, /Jarvis\.aiPointer\?\.finish\(\);/, 'done fades the pointer');
  assert.match(errCase, /Jarvis\.aiPointer\?\.finish\(\);/, 'a failed turn fades the pointer too');

  // Stealth: the sidecar UI gate still drops every pointer message, and no raw send bypasses it.
  assert.match(side, /if \(config\.stealthMode && !onboarding && !intro\) \{/, 'stealth UI gate');
  assert.ok(!/send\(\{ type: 'ui', msg: \{ kind: 'aipointer'/.test(side), 'pointer messages never bypass the stealth gate');

  // Sidecar: steps carry only the action word; reads and screenshots focus the pointer; proactive glances do not.
  assert.match(tools, /if \(typeof ev\.do === 'string' && ev\.do\) step\.do = ev\.do\.slice\(0, 24\);/, 'action word only');
  assert.ok(!/step\.(label|text)\b/.test(tools), 'step labels and typed text are never forwarded');
  assert.match(tools, /if \(Array\.isArray\(wb\) && wb\.length === 4 && wb\.every\(Number\.isFinite\)\) ui\(\{ kind: 'aipointer', focus: \{ bounds: wb, do: 'read' \} \}\);/, 'read_window points at the window');
  assert.match(tools, /if \(track && Array\.isArray\(bounds\) && bounds\.length === 4 && bounds\.every\(Number\.isFinite\)\) ui\(\{ kind: 'aipointer', focus: \{ bounds, do: 'look' \} \}\);/, 'screenshots point at what they capture, except proactive ones');
  // Only tools.mjs emits aipointer, and only through ui().
  const emitters = ['showcase/tauri/sidecar/sidekick.mjs', 'showcase/jarvis/host.js'].filter((f) => /kind: 'aipointer'/.test(src(f)));
  assert.deepEqual(emitters, [], 'only the tools emit pointer focus messages');
}

// ---------- the sidecar tools with a fake hands helper ----------
if (['darwin', 'win32'].includes(process.platform) || process.env.JARVIS_HANDS) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-aipointer-test-'));
  const log = path.join(dir, 'calls.jsonl'), fake = path.join(dir, 'hands.mjs');
  fs.writeFileSync(fake, `import fs from 'node:fs'; const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n');
const win = { id: 7, app: 'TextEdit', title: 'notes.txt', bounds: [10, 20, 800, 600] };
let o = { ok: true, window: win };
if (a[0] === 'act') {
  const p = JSON.parse(a[1]);
  o = { ok: true, done: p.steps.map((s) => s.do), window: win };
  for (const d of [
    { ev: 'start', window: win, steps: 4 },
    { ev: 'step', i: 0, do: 'click', label: 'Save As Secret Label', bounds: [100, 200, 80, 24] },
    { ev: 'borrow' },
    { ev: 'step', i: 1, do: 'type', label: 'Secret Label', text: 'my secret words', bounds: [300, 400, 200, 30] },
    { ev: 'step', i: 2, do: 'click_at', bounds: [500, 300, 12, 12], x: 506, y: 306 },
    { ev: 'return' },
  ]) console.error('@' + JSON.stringify(d));
}
if (a[0] === 'ui') o = { ok: true, window: win, controls: [], texts: [], note: 'Nothing to list.' };
if (a[0] === 'capture') {
  fs.writeFileSync(a[1], 'x');
  const screen = a[2] === 'screen';
  o = { ok: true, file: a[1], pixels: [800, 600], ...(screen ? { what: 'screen', bounds: [0, 0, 1280, 720] } : { window: win }) };
}
console.log(JSON.stringify(o));
`);
  process.env.JARVIS_HANDS = fake;
  const { createTools } = await import('../tools.mjs');
  const noop = async () => {};
  const seen = [];
  const made = createTools({ allowActions: () => true, ui: (m) => { if (m.kind === 'hands' || m.kind === 'aipointer') seen.push(m); }, ask: async () => false, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test' });
  const tool = (n) => made.tools.find((t) => t.name === n);
  try {
    await made.hands('act', JSON.stringify({ app: 'TextEdit', steps: [{ do: 'click', id: 1 }, { do: 'type', text: 'my secret words' }, { do: 'click_at', x: 506, y: 306 }] }));
    assert.deepEqual(seen, [
      { kind: 'hands', on: true },
      { kind: 'hands', step: { bounds: [100, 200, 80, 24], do: 'click' } },
      { kind: 'hands', borrow: true },
      { kind: 'hands', step: { bounds: [300, 400, 200, 30], do: 'type' } },
      { kind: 'hands', step: { bounds: [500, 300, 12, 12], do: 'click_at' } },
      { kind: 'hands', on: false },
    ], 'steps carry their action word, in order, between on and off');
    const dump = JSON.stringify(seen);
    assert.ok(!/secret|label|my secret words/i.test(dump), 'typed text and labels never reach the overlay');

    // read_window: the pointer focuses the window that was read.
    seen.length = 0;
    assert.match(await tool('read_window').execute({ target: 'front' }, { toolCallId: 't1' }), /^TextEdit . notes\.txt/);
    assert.deepEqual(seen.filter((m) => m.kind === 'aipointer'), [{ kind: 'aipointer', focus: { bounds: [10, 20, 800, 600], do: 'read' } }], 'a read points at the window');

    // take_screenshot of the screen: the pointer looks at it.
    seen.length = 0;
    await tool('take_screenshot').execute({ target: 'screen' }, { toolCallId: 't2' });
    assert.deepEqual(seen.filter((m) => m.kind === 'aipointer'), [{ kind: 'aipointer', focus: { bounds: [0, 0, 1280, 720], do: 'look' } }], 'a screenshot points at the screen it shows');

    // A proactive glance plays nothing on screen.
    seen.length = 0;
    await tool('take_screenshot').execute({ target: 'screen' }, { toolCallId: 't3', proactive: true });
    assert.deepEqual(seen.filter((m) => m.kind === 'aipointer'), [], 'proactive screen glances show no pointer');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log('ai pointer tests: passed');
