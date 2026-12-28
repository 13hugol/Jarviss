// Tests for the authenticated PC remote bridge (bridge.mjs). Run: node --test test/bridge.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { createBridge, generateBridgeToken } from '../bridge.mjs';

test('bridge enforces auth, validates payload, and handles /status, /sync, /ask', async () => {
  const token = generateBridgeToken();
  assert.equal(token.length, 64);
  const asked = [];
  const bridge = createBridge({
    host: '127.0.0.1',
    port: 0,
    getToken: () => token,
    getStatus: () => ({ version: '0.2.14', busy: false }),
    getSyncData: () => ({ flows: [{ id: 'fl1', title: 'Test' }] }),
    getMessages: (since) => ({ seq: 2, busy: false, messages: [{ seq: 2, role: 'jarvis', text: 'Done!' }].filter((m) => m.seq > since) }),
    onAsk: async (text) => { asked.push(text); return { queued: true, reply: 'Done!', seq: 2 }; },
    onPhonePoll: async () => ({ commands: [{ id: 'pc1', action: 'vibrate', args: { ms: 200 } }] }),
    onPhoneResult: async ({ id, ok, output }) => ({ id, ok, output }),
    getTools: () => [{ name: 'open', description: 'Open an app or URL' }],
    onSyncPush: async (payload) => ({ merged: (payload.flows?.length || 0) + (payload.facts?.length || 0) }),
    onCallTool: async (name, args) => (name === 'phone_action' ? { ok: false, error: 'loop blocked' } : { ok: true, name, output: `ran:${args.target}` }),
    onAgent: async (b) => ({ ok: true, output: `agent:${b.action}:${b.type || ''}` }),
    onRoutine: async (b) => ({ ok: true, output: `routine:${b.action}:${b.id || ''}` }),
  });
  const addr = await bridge.start();
  const base = `http://${addr}`;
  try {
    // Missing token -> 401
    let r = await fetch(`${base}/status`);
    assert.equal(r.status, 401);
    // Wrong token -> 401
    r = await fetch(`${base}/status`, { headers: { Authorization: 'Bearer wrong' } });
    assert.equal(r.status, 401);
    // Valid token -> 200 /status (and /jarvis/status prefix compatibility)
    r = await fetch(`${base}/status`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).version, '0.2.14');
    r = await fetch(`${base}/jarvis/status`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    // Valid token -> 200 /sync
    r = await fetch(`${base}/sync`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).flows[0].id, 'fl1');
    // Valid token -> 200 /ask returns PC reply
    r = await fetch(`${base}/ask`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check my downloads folder' }),
    });
    assert.equal(r.status, 200);
    const askJson = await r.json();
    assert.equal(askJson.reply, 'Done!');
    assert.deepEqual(asked, ['Check my downloads folder']);
    // Valid token -> 200 /messages
    r = await fetch(`${base}/messages?since=1`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).messages[0].text, 'Done!');
    // Oversized body -> 413
    r = await fetch(`${base}/ask`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(70_000) }),
    });
    assert.equal(r.status, 413);
    // Unknown route -> 404
    r = await fetch(`${base}/shell`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 404);
    // CORS preflight allowed only for Capacitor/localhost origins (no auth header on OPTIONS)
    r = await fetch(`${base}/jarvis/status`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://localhost', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' },
    });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-origin'), 'https://localhost');
    assert.match(r.headers.get('access-control-allow-headers') || '', /Authorization/i);
    assert.equal(r.headers.get('vary'), 'Origin');
    r = await fetch(`${base}/status`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' },
    });
    assert.equal(r.status, 403);
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    // Actual response echoes ACAO only for allowlisted origin
    r = await fetch(`${base}/status`, { headers: { Origin: 'https://localhost', Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), 'https://localhost');
    r = await fetch(`${base}/status`, { headers: { Origin: 'https://evil.example', Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    // Reverse PC -> Phone poll & result endpoints enforce auth
    r = await fetch(`${base}/phone/poll`);
    assert.equal(r.status, 401);
    r = await fetch(`${base}/phone/poll?waitMs=0&phone=SM_S921E`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).commands[0].action, 'vibrate');
    r = await fetch(`${base}/phone/result`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'pc1', ok: true, output: 'Vibrated' }),
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).output, 'Vibrated');
    // Shared memory push, PC tool list/call (loop blocked), agent & routine endpoints
    r = await fetch(`${base}/sync/push`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ flows: [{ text: 'from phone' }], facts: [{ text: 'prefers dark mode' }] }),
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).merged, 2);
    r = await fetch(`${base}/tools`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).tools[0].name, 'open');
    r = await fetch(`${base}/tool`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'open', args: { target: 'notepad' } }),
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).output, 'ran:notepad');
    r = await fetch(`${base}/tool`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'phone_action', args: {} }),
    });
    assert.equal(r.status, 400);
    r = await fetch(`${base}/agent`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'start', type: 'researcher', brief: 'check news' }),
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).output, 'agent:start:researcher');
    r = await fetch(`${base}/routine`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'run', id: 'j1' }),
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).output, 'routine:run:j1');
  } finally {
    await bridge.stop();
  }
});
