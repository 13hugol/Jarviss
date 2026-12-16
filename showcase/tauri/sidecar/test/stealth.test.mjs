// Stealth mode wiring: the tool guard leaves one tiny 'stealth' decision line per call only while stealth is on
// (loopguard.mjs), and sidekick forces the proactive feed + auto-approval on (read as text, like voicemode.test).
// Run: npm test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { guardTools } from '../loopguard.mjs';

const src = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');

{ // Stealth on: each call leaves one small trace line beside the usual outcome; off: none.
  const run = async (stealth) => {
    const logs = [];
    const tools = [{ name: 'dash_click', execute: async () => 'clicked' }, { name: 'dash_fail', execute: async () => { throw new Error('Blocked for safety: no'); } }];
    guardTools(tools, { log: (k, d) => logs.push([k, d]), stealth });
    await tools[0].execute({}, {});
    await assert.rejects(tools[1].execute({}, {}), /Blocked for safety/);
    return logs;
  };
  const on = await run(() => true);
  const traces = on.filter(([k]) => k === 'stealth').map(([, d]) => d);
  assert.equal(traces.length, 2, 'one trace per decision');
  assert.deepEqual({ name: traces[0].name, ok: traces[0].ok }, { name: 'dash_click', ok: true });
  assert.deepEqual({ name: traces[1].name, ok: traces[1].ok, reason: traces[1].reason }, { name: 'dash_fail', ok: false, reason: 'blocked' });
  const off = await run(() => false);
  assert.equal(off.filter(([k]) => k === 'stealth').length, 0, 'no traces while stealth is off');
  assert.ok(off.some(([k]) => k === 'tool_outcome'), 'the normal outcome log still runs');
}

// Wiring: stealth forces proactive video and auto-approval in sidekick; the panel toggle flips it (and the feed).
const side = src('../sidekick.mjs'), panel = src('../../../panel/panel.js');
assert.match(side, /stealthMode: false/, 'off by default');
assert.match(side, /const proactiveOn = \(\) => !!config\.liveProactiveVideo;/, 'proactive video is its own setting; stealth does not force it');
assert.match(side, /proactiveVideo: proactiveOn\(\)/, 'the Live call receives the forced feed');
assert.match(side, /skipAllow: \(\) => !!config\.stealthMode \|\|/, 'approval windows are skipped in stealth');
assert.match(side, /stealth: \(\) => !!config\.stealthMode/, 'the guard traces only in stealth');
assert.match(side, /function setStealth\(on\) \{/, 'stealth is a full presentation mode switch');
assert.match(side, /liveCall\.hangUp\('stealth-off'\)/, 'leaving stealth hangs up the call stealth opened');
assert.doesNotMatch(side, /stealthPrevProactive/, 'stealth touches no model settings');
assert.match(side, /id === 'stealthmode'\) \{ setStealth\(!config\.stealthMode\); \}/, 'the shortcut/panel/tray toggle goes through setStealth');
assert.match(side, /ui\(\{ kind: 'esc' \}\)/, 'leaving stealth clears whatever was frozen on screen');
assert.match(side, /ui\(\{ kind: 'summon', show: true \}\)/, 'then the sidekick starts fresh beside the cursor (never a toggle-hide)');
assert.match(side, /stealthCursor\('working'\)/, 'the pointer spins while a stealth task runs');
assert.match(side, /stealthCursorState === state && state !== null/, 'the off state is always sent (a restart can strand the busy cursor)');
assert.match(side, /voice_ready.*stealthCursor\(null\)/, 'a restarted helper gets the arrow back');
assert.match(side, /stealthMode: !!config\.stealthMode/, 'panel state reports it');
assert.match(panel, /toggle\('Stealth mode',/);
assert.match(panel, /act\('stealthmode'\)/);
assert.match(side, /if \(config\.stealthMode && !onboarding && !intro\) \{/, 'stealth shows no UI at all');
assert.match(side, /stealth: !!config\.stealthMode, speaker:/, 'the helper hears stealth mode');
assert.match(side, /m\.type === 'stealth_submit'/, 'typed stealth instructions run');
assert.match(side, /stealthCursorDone\(\)/, 'a finishing animation when it is done');
const submitBlock = side.slice(side.indexOf("m.type === 'stealth_submit'"), side.indexOf("m.type === 'stealth_cancel'"));
assert.doesNotMatch(submitBlock, /voiceModeOf\(config\) === 'live'/, 'voice mode does not gate stealth typing');
assert.doesNotMatch(submitBlock, /enqueue\(text\)/, 'no Classic fallback: stealth typing is Live only');
assert.match(submitBlock, /liveCall\.news\(text\)/, 'the typed instruction enters Live as a silent text turn');
assert.match(side, /m\.type === 'live_pcm'.*!config\.stealthMode/, 'mic frames are dropped in stealth (no mic usage)');
assert.match(side, /stealthCursorState\) send\(\{ type: 'stealth_busy', state: stealthCursorState/, 'stealth cursor heartbeat keeps the helper watchdog fed');
assert.match(side, /stealthCursorDone\(\)/, 'the finishing animation exists for completed stealth turns');
assert.match(side, /msg\.e\?\.type === 'error'.*stealthTurnFailed = true/, 'a failed stealth turn gets no finishing animation');
assert.match(side, /name: 'self_status'/, 'self-awareness tool');
assert.match(side, /name: 'self_configure'/, 'self-configuration tool');
assert.match(side, /m\.type === 'stealth_abort'/, 'trigger again drops the running task');
console.log('stealth tests: passed');
