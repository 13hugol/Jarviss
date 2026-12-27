// Animated overlay cards: the generic notice card is a UI-side canvas card (agent-cards.js + host.js), and the
// sidecar's show_ui tool plus parent-job lifecycle feed it. Wiring is read as text, like other UI tests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const cards = read('../../../jarvis/agent-cards.js'), host = read('../../../jarvis/host.js');
const parent = read('../parent.mjs'), side = read('../sidekick.mjs');
assert.match(cards, /class Notice extends Card/, 'generic animated card reuses the Card spring/open/poof system');
assert.match(cards, /notice: \(e\) => \{ keep\(\); notice\.set\(e \|\| \{\}, k\); \}/, 'exposed on the agent cards API');
assert.match(cards, /title.*status.*text.*lines.*progress.*result/, 'flexible content: show anything');
assert.match(host, /case 'notice': a\.cards\?\.notice\(e\); break;/, 'overlay dispatch');
assert.match(cards, /L\.rows\.forEach\(\(r, n\) => \{[\s\S]*?G\.typed\(ctx, r\.text, x \+ 16, y \+ r\.y \+ 14,/, 'notice rows are drawn inside the card (card y + row y), not at the top of the screen');
assert.doesNotMatch(cards, /G\.typed\(ctx, r\.text, x \+ 16, r\.y \+ 14,/, 'no card-relative row draw left for the notice card');
assert.match(parent, /name: 'show_ui'/, 'model can show arbitrary UI');
assert.match(parent, /onCard\(\{ title: `Parent \$\{id\}`/, 'job start shows a card');
assert.match(parent, /done: true/, 'job finish closes the card');
assert.match(side, /onCard: \(e\) => ui\(\{ kind: 'agent', e: \{ type: 'notice', \.\.\.e \} \}\)/, 'sidecar emits notice events');

// ---- regression: agent cards (parent job, notice, trail) land once on calm space and stay put on screen. They
// used to re-target the sidekick body every frame, which followed the cursor in the "cursor" size mode.
assert.match(cards, /place\(k, side, slot, other\)/, 'cards choose a spot once');
assert.match(cards, /const spot = R\.ink\?\.spot\?\.\(w, h\)/, 'they prefer the ink layer\'s calm free spot');
assert.match(cards, /if \(!this\.placed\) \{ this\.anchor = this\.place\(k, side, slot, other\); this\.x\.x = this\.anchor\.x; this\.y\.x = this\.anchor\.y; this\.placed = true; \}/, 'the chosen spot is stored as the anchor');
assert.match(cards, /const ax = clamp\(this\.anchor\.x/, 'the card springs to its anchor, not to the body');
assert.match(cards, /spring\(this\.x, ax\); spring\(this\.y, ay\);/, 'update never re-targets the body');
assert.doesNotMatch(cards, /spring\(this\.x, tx\)/, 'no per-frame re-target left');
assert.match(cards, /if \(other && overlaps\(\[tx, ty, w, h\], \[other\.x, other\.y, other\.w, other\.h\]\)\)/, 'two agent cards do not overlap');
assert.match(cards, /trail\.update\(dt, k, side, 0, notice\.open && notice\.geo \? notice\.geo : null\);/, 'each card gets the other card\'s geometry');
assert.match(cards, /notice\.update\(dt, k, trail\.open \? \(side === 'right' \? 'left' : 'right'\) : side, trail\.open \? 110 : 0, trail\.open && trail\.geo \? trail\.geo : null\);/);

// ---- the shell: the reminders list card stays on its overlay (it no longer counts as an interaction), and camera
// photos/videos for moments are forwarded to the overlay webview's capture.js.
const main = read('../../src-tauri/src/main.rs');
const starts = /fn starts_interaction\(msg: &Value\) -> bool \{[\s\S]*?\n\}/.exec(main)?.[0] ?? '';
assert.ok(starts, 'starts_interaction is there');
assert.match(starts, /Some\("summon" \| "say" \| "ask" \| "pen_open"\) => true/, 'only summon, say, ask and the user pen layer count as interactions');
assert.doesNotMatch(starts.replace(/\/\/[^\r\n]*/g, ''), /"list"/, 'the reminders list stays on its overlay instead of following the cursor');
assert.match(main, /Some\("capture"\) => \{[\s\S]*?send_to_overlays\(app, &json!\(\{[\s\S]*?"kind": "capture"[\s\S]*?"mode": msg\.get\("mode"\)[\s\S]*?"seconds": seconds/, 'capture requests are forwarded to a single overlay webview');
assert.match(main, /let single_only = matches!\(msg\.get\("kind"\)\.and_then\(Value::as_str\), Some\("speech" \| "capture"\)\);/, 'capture runs on one overlay only, never duplicated across monitors');
assert.match(host, /if \(m\.kind === 'capture'\) \{ Jarvis\.capture\?\.\(m\); return; \}/, 'the overlay hands capture requests to capture.js');
const capture = read('../../../jarvis/capture.js');
assert.match(capture, /navigator\.mediaDevices\.getUserMedia/, 'camera capture uses the real camera (never faked)');
assert.match(capture, /MediaRecorder/, 'video capture records with MediaRecorder');
assert.match(capture, /type: 'capture_done', id: m\.id \?\? null, ok: true, \.\.\.out/, 'the capture answer goes back to the sidecar');
assert.match(capture, /type: 'capture_done', id: m\.id \?\? null, ok: false, error/, 'a missing or refused camera is reported as an error');
assert.match(read('../../../desktop.html'), /<script src="jarvis\/capture\.js"><\/script>[\s\S]*?<script src="jarvis\/host\.js"><\/script>/, 'capture.js loads before host.js');
assert.match(side, /function shellAnswer|shellAnswer\(m\)/, 'the sidecar waits for capture_done like other shell answers');
console.log('ui cards wiring tests: passed');
