import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CONFIRM_FRAMES,
  createProactiveFrameGate,
  formatVisualConfirmNote,
  isVisualConfirmTool,
  verifyTwoFrames,
} from '../proactivegate.mjs';

test('proactive frame gate holds frame 1 and emits both frames on frame 2', () => {
  let t = 1000;
  const gate = createProactiveFrameGate({ minGapMs: 450, now: () => t });

  const r1 = gate.ingest({ sig: 'A', data: 'a', mimeType: 'image/jpeg' });
  assert.equal(r1.action, 'hold');
  assert.equal(r1.count, 1);
  assert.equal(gate.pendingCount, 1);

  t = 1200; // too soon (< 450 ms)
  const tooSoon = gate.ingest({ sig: 'B', data: 'b', mimeType: 'image/jpeg' });
  assert.equal(tooSoon.action, 'skip');
  assert.equal(tooSoon.reason, 'too_soon');

  t = 1600; // second frame arrives
  const r2 = gate.ingest({ sig: 'B', data: 'b', mimeType: 'image/jpeg' });
  assert.equal(r2.action, 'emit');
  assert.equal(r2.frames.length, CONFIRM_FRAMES);
  assert.equal(r2.frames[0].data, 'a');
  assert.equal(r2.frames[1].data, 'b');
  assert.equal(gate.confirmedSig, 'B');
  assert.equal(gate.pendingCount, 0);

  t = 2600; // unchanged screen is skipped
  const same = gate.ingest({ sig: 'B', data: 'b', mimeType: 'image/jpeg' });
  assert.equal(same.action, 'skip');
  assert.equal(same.reason, 'unchanged');
});

test('proactive frame gate suppresses single-frame flicker back to baseline', () => {
  let t = 1000;
  const gate = createProactiveFrameGate({ minGapMs: 450, now: () => t });
  gate.markConfirmed('A');

  const f1 = gate.ingest({ sig: 'B', data: 'flash', mimeType: 'image/jpeg' });
  assert.equal(f1.action, 'hold');

  t = 2000; // reverts to baseline A
  const f2 = gate.ingest({ sig: 'A', data: 'a', mimeType: 'image/jpeg' });
  assert.equal(f2.action, 'skip');
  assert.equal(f2.reason, 'flicker_reset');
  assert.equal(gate.pendingCount, 0);
});

test('resetPending clears held frame on privacy skip without losing baseline', () => {
  const gate = createProactiveFrameGate({ minGapMs: 100 });
  gate.markConfirmed('A');
  assert.equal(gate.ingest({ sig: 'B', data: 'b', at: 100 }).action, 'hold');
  gate.resetPending();
  assert.equal(gate.pendingCount, 0);
  assert.equal(gate.confirmedSig, 'A');
});

test('verifyTwoFrames pushes 2 frames before ready, handles privacy block and abort', async () => {
  const pushed = [];
  let seq = 0;
  const ok = await verifyTwoFrames({
    capture: async () => ({ sig: `s${++seq}`, data: `d${seq}`, mimeType: 'image/jpeg' }),
    push: (f) => pushed.push(f.data),
    sleep: async () => true,
  });
  assert.equal(ok.status, 'ready');
  assert.equal(ok.frames, 2);
  assert.equal(ok.lastSig, 's2');
  assert.deepEqual(pushed, ['d1', 'd2']);
  assert.match(formatVisualConfirmNote('open', ok), /\[VISUAL_CONFIRM_GATE 2\/2\]/);

  const blockedPushed = [];
  let n = 0;
  const blocked = await verifyTwoFrames({
    capture: async () => (++n === 1 ? { sig: 'x', data: 'x', mimeType: 'image/jpeg' } : { skippedPrivacy: true }),
    push: (f) => blockedPushed.push(f.data),
    sleep: async () => true,
  });
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(blockedPushed, []);
  assert.match(formatVisualConfirmNote('act_in_app', blocked), /Privacy Guard blocked/);

  const ac = new AbortController();
  const aborted = await verifyTwoFrames({
    capture: async () => ({ sig: 'a', data: 'a', mimeType: 'image/jpeg' }),
    push: () => assert.fail('must not push after abort'),
    signal: ac.signal,
    sleep: async () => { ac.abort(); return false; },
  });
  assert.equal(aborted.status, 'aborted');
  assert.equal(isVisualConfirmTool('open'), true);
  assert.equal(isVisualConfirmTool('act_in_app'), true);
  assert.equal(isVisualConfirmTool('take_screenshot'), false);
});
