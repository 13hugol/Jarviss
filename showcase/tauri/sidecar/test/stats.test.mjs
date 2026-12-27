// Anonymous usage stats (stats.mjs, docs/stats.md): which features get used, on a random install id, never files
// or words. Unit checks on the module, source wiring checks across sidecar/panel/guide/shell, and a real sidecar
// run against a local HTTP collector. Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ASK_MODES, DAY_CHECK_MS, EVENT_NAMES, INSTALL_ID_FILE, KEY_ENABLED, KEY_FIRST_ASK_SENT, KEY_INSTALL_SENT,
  KEY_SOURCE_ASKED, PRODUCT, PROP_KEYS, SOURCE_CHOICES, SOURCES, createStats, localDay, readOrCreateInstallId, sanitizeProps,
} from '../stats.mjs';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), `jarvis-${prefix}-`));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// A fetcher that records every POST and answers with whatever the handler decides.
function fetcher(respond = () => ({ status: 204 })) {
  const calls = [];
  const f = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    const r = respond(body, calls.length);
    if (r instanceof Error) throw r;
    return r;
  };
  f.calls = calls;
  f.names = () => calls.map((c) => c.body.name);
  return f;
}
const makeStore = (initial = {}) => {
  const data = { ...initial };
  return { data, get: (k) => data[k], set: (k, v) => { data[k] = v; } };
};

try {
  // ---------- sanitizeProps: allowed keys, scalar values, short strings, 1 KB cap ----------
  assert.deepEqual(sanitizeProps(null), {});
  assert.deepEqual(sanitizeProps('words'), {});
  const cleaned = sanitizeProps({
    source: 'github', mode: 'voice', minutes: 2.5, unit: true, provider: 'gemini', method: 'key',
    text: 'my secret words', prompt: 'what I typed', key: 'sk-123', api_key: 'x', email: 'a@b.c', filename: '/etc/passwd',
    nested: { a: 1 }, list: ['a'], nil: null, nan: Number.NaN, infinity: Infinity, empty: '',
  });
  assert.deepEqual(cleaned, { source: 'github', mode: 'voice', minutes: 2.5, unit: true, provider: 'gemini', method: 'key' });
  for (const bad of ['text', 'prompt', 'key', 'api_key', 'email', 'filename', 'message', 'conversation', 'token']) {
    assert.ok(!PROP_KEYS.has(bad), `props never carry ${bad}`);
  }
  const long = sanitizeProps({ os_version: 'x'.repeat(500), locale: 'en-GB' });
  assert.equal(long.os_version.length, 80, 'strings are cut at 80 chars');
  const big = sanitizeProps(Object.fromEntries([...PROP_KEYS].map((k, i) => [k, `${i}`.padEnd(80, 'z')])));
  assert.ok(Buffer.byteLength(JSON.stringify(big), 'utf8') <= 1024, 'props stay under 1 KB');
  assert.ok(Object.keys(big).length < PROP_KEYS.size, 'keys are dropped to fit the cap');

  // ---------- localDay: local calendar date, zero padded ----------
  assert.equal(localDay(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
  assert.equal(localDay(new Date(2026, 11, 31, 0, 1)), '2026-12-31');

  // ---------- the install id: random UUID v4 in install_id.txt, reused, replaced when damaged ----------
  {
    const dir = tmp('stats-id');
    try {
      const first = readOrCreateInstallId(dir);
      assert.equal(first.created, true);
      assert.match(first.id, UUID_RE, 'a random UUID v4');
      assert.equal(fs.readFileSync(path.join(dir, INSTALL_ID_FILE), 'utf8').trim(), first.id);
      const again = readOrCreateInstallId(dir);
      assert.deepEqual(again, { id: first.id, created: false }, 'the same id on the next launch');
      fs.writeFileSync(path.join(dir, INSTALL_ID_FILE), 'not-a-uuid');
      const fixed = readOrCreateInstallId(dir);
      assert.equal(fixed.created, true, 'a damaged id is replaced');
      assert.match(fixed.id, UUID_RE);
      assert.notEqual(fixed.id, first.id, 'and never reused');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---------- gating: no endpoint, env off, dev runs, packaged runs ----------
  {
    const dir = tmp('stats-gate');
    try {
      const base = { userData: dir, appVersion: '0.2.14', platform: 'win32', env: {} };
      // No endpoint at all: inactive, nothing ever sent, even with everything else on.
      let f = fetcher();
      let s = createStats({ ...base, packaged: true, fetchImpl: f, store: makeStore() });
      assert.equal(s.status().active, false);
      assert.equal(s.status().endpoint, false);
      assert.equal(s.status().envDisabled, false);
      assert.equal((await s.track('app_open', {})).sent, false);
      assert.equal(f.calls.length, 0, 'no endpoint means no request');
      assert.equal((await s.setEnabled(false)).enabled, false);
      assert.equal(f.calls.length, 0, 'turning off without an endpoint sends nothing');
      // A non-http(s) endpoint is ignored too.
      s = createStats({ ...base, packaged: true, config: { statsUrl: 'file:///tmp/x' }, fetchImpl: f, store: makeStore() });
      assert.equal(s.status().active, false);
      // Endpoint from settings.json works as well as the environment variable.
      const url = 'https://stats.example/track';
      f = fetcher();
      s = createStats({ ...base, packaged: true, config: { statsUrl: url }, fetchImpl: f, store: makeStore() });
      assert.equal(s.status().active, true);
      assert.equal(s.status().endpoint, true);
      await s.track('app_open', {});
      assert.equal(f.calls[0].url, url, 'statsUrl is the endpoint');
      // JARVIS_STATS=0 wins over everything, in packaged builds too.
      for (const env of [{ JARVIS_STATS: '0' }, { JARVIS_STATS: '0', JARVIS_STATS_URL: url }]) {
        f = fetcher();
        s = createStats({ ...base, packaged: true, config: { statsUrl: url }, env, fetchImpl: f, store: makeStore() });
        assert.equal(s.status().active, false);
        assert.equal(s.status().envDisabled, true);
        await s.track('app_open', {});
        await s.setEnabled(false);
        assert.equal(f.calls.length, 0, 'JARVIS_STATS=0 sends nothing, stats_off included');
      }
      // Dev (unpackaged) runs send nothing unless JARVIS_STATS=1.
      f = fetcher();
      s = createStats({ ...base, packaged: false, env: { JARVIS_STATS_URL: url }, fetchImpl: f, store: makeStore() });
      assert.equal(s.status().envDisabled, true);
      assert.equal(s.status().active, false);
      s = createStats({ ...base, packaged: false, env: { JARVIS_STATS_URL: url, JARVIS_STATS: '1' }, fetchImpl: f, store: makeStore() });
      assert.equal(s.status().envDisabled, false);
      assert.equal(s.status().active, true);
      // JARVIS_STATS_URL is the endpoint in packaged builds.
      f = fetcher();
      s = createStats({ ...base, packaged: true, env: { JARVIS_STATS_URL: url }, fetchImpl: f, store: makeStore() });
      await s.track('app_open', {});
      assert.equal(f.calls[0].url, url);
      // The switch in settings turns it inactive.
      f = fetcher();
      s = createStats({ ...base, packaged: true, config: { statsUrl: url }, fetchImpl: f, store: makeStore({ [KEY_ENABLED]: false }) });
      assert.equal(s.status().enabled, false);
      assert.equal(s.status().active, false);
      assert.equal(s.status().askSource, false);
      await s.track('ask', { mode: 'text' });
      assert.equal(f.calls.length, 0, 'an off switch sends nothing');
      // No fetch at all: inactive, never throws.
      s = createStats({ ...base, packaged: true, config: { statsUrl: url }, fetchImpl: null, store: makeStore() });
      assert.equal((await s.track('app_open', {})).sent, false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---------- event allowlist and the POST body ----------
  {
    const dir = tmp('stats-body');
    try {
      const f = fetcher();
      const store = makeStore();
      const s = createStats({
        userData: dir, config: { statsUrl: 'https://stats.example/track' }, appVersion: '0.2.14',
        platform: 'darwin', packaged: true, env: {}, store, fetchImpl: f,
      });
      assert.equal((await s.track('not_an_event', {})).sent, false, 'unknown events never leave');
      assert.equal((await s.track('first_import', {})).sent, false, 'Nus-only events do not exist in Jarvis');
      assert.equal(f.calls.length, 0);

      const r = await s.track('key_connected', { provider: 'gemini', method: 'key', text: 'sk-secret' });
      assert.deepEqual(r, { sent: true, ok: true, status: 204 });
      const c = f.calls[0];
      assert.equal(c.init.method, 'POST');
      assert.equal(c.init.headers['Content-Type'], 'application/json');
      assert.deepEqual(Object.keys(c.body).sort(), ['app_version', 'install_id', 'name', 'platform', 'product', 'props']);
      assert.equal(c.body.product, PRODUCT);
      assert.equal(c.body.product, 'jarvis');
      assert.equal(c.body.name, 'key_connected');
      assert.equal(c.body.app_version, '0.2.14');
      assert.equal(c.body.platform, 'darwin');
      assert.match(c.body.install_id, UUID_RE);
      assert.deepEqual(c.body.props, { provider: 'gemini', method: 'key' }, 'only allowed props, never the key');
      assert.ok(!JSON.stringify(c.body).includes('sk-secret'), 'no secret in the payload');

      // 204 is the accepted answer; 400 and 429 still mean the server answered (no retry, not ok).
      for (const status of [400, 429]) {
        const f2 = fetcher(() => ({ status }));
        const s2 = createStats({
          userData: dir, config: { statsUrl: 'https://stats.example/track' }, appVersion: '1', store: makeStore(),
          packaged: true, env: {}, platform: 'win32', fetchImpl: f2,
        });
        const res = await s2.track('app_open', {});
        assert.deepEqual(res, { sent: true, ok: false, status });
        assert.equal(f2.calls.length, 1, `${status} is not retried`);
      }
      // Network failure or 5xx: one retry, then give up.
      let flaky = fetcher((body, n) => (n === 1 ? new Error('offline') : { status: 204 }));
      let sf = createStats({
        userData: dir, config: { statsUrl: 'https://stats.example/track' }, appVersion: '1', store: makeStore(),
        packaged: true, env: {}, platform: 'win32', fetchImpl: flaky,
      });
      assert.deepEqual(await sf.track('app_open', {}), { sent: true, ok: true, status: 204 });
      assert.equal(flaky.calls.length, 2, 'a network failure retries once');
      assert.deepEqual(flaky.calls[0].body, flaky.calls[1].body, 'the retry sends the same body');
      flaky = fetcher(() => ({ status: 503 }));
      sf = createStats({
        userData: dir, config: { statsUrl: 'https://stats.example/track' }, appVersion: '1', store: makeStore(),
        packaged: true, env: {}, platform: 'win32', fetchImpl: flaky,
      });
      assert.deepEqual(await sf.track('app_open', {}), { sent: false, ok: false, status: 503 });
      assert.equal(flaky.calls.length, 2, 'a 5xx retries once');
      flaky = fetcher(() => ({ status: 0 }));
      sf = createStats({
        userData: dir, config: { statsUrl: 'https://stats.example/track' }, appVersion: '1', store: makeStore(),
        packaged: true, env: {}, platform: 'win32', fetchImpl: flaky,
      });
      assert.deepEqual(await sf.track('app_open', {}), { sent: false, ok: false, status: 0 });
      assert.equal(flaky.calls.length, 2, 'status 0 retries once and is not marked sent');
      flaky = fetcher(() => new Error('offline'));
      sf = createStats({
        userData: dir, config: { statsUrl: 'https://stats.example/track' }, appVersion: '1', store: makeStore(),
        packaged: true, env: {}, platform: 'win32', fetchImpl: flaky,
      });
      assert.deepEqual(await sf.track('ask', { mode: 'voice' }), { sent: false, ok: false, status: null });
      assert.equal(flaky.calls.length, 2, 'two network failures and it gives up');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---------- once-only flags are written only after the server answers ----------
  {
    const dir = tmp('stats-once');
    const cfg = { statsUrl: 'https://stats.example/track' };
    try {
      const store = makeStore();
      let f = fetcher(() => new Error('offline'));
      let s = createStats({ userData: dir, config: cfg, appVersion: '1', store, packaged: true, env: {}, platform: 'win32', fetchImpl: f });
      assert.equal((await s.trackOnce('install', KEY_INSTALL_SENT, {})).sent, false);
      assert.notEqual(store.data[KEY_INSTALL_SENT], true, 'a failed install leaves the flag unset for next time');

      f = fetcher();
      s = createStats({ userData: dir, config: cfg, appVersion: '1', store, packaged: true, env: {}, platform: 'win32', fetchImpl: f });
      assert.equal((await s.trackOnce('install', KEY_INSTALL_SENT, {})).sent, true);
      assert.equal(store.data[KEY_INSTALL_SENT], true, 'answered 204 sets the flag');
      const again = await s.trackOnce('install', KEY_INSTALL_SENT, {});
      assert.equal(again.sent, false, 'never sent twice');
      assert.equal((await s.trackOnce('install', KEY_INSTALL_SENT, {})).sent, false);
      assert.equal(f.calls.length, 1);

      // A server that answers 400 still counts as answered (the event is not retried forever).
      const store2 = makeStore();
      const f2 = fetcher(() => ({ status: 400 }));
      const s2 = createStats({ userData: dir, config: cfg, appVersion: '1', store: store2, packaged: true, env: {}, platform: 'win32', fetchImpl: f2 });
      assert.equal((await s2.trackOnce('install', KEY_INSTALL_SENT, {})).sent, true);
      assert.equal(store2.data[KEY_INSTALL_SENT], true);
      // While one send is in flight, a second call does not double-send the once-only event.
      const store3 = makeStore();
      let release;
      const slow = fetcher(() => new Promise((r) => { release = () => r({ status: 204 }); }));
      const s3 = createStats({ userData: dir, config: cfg, appVersion: '1', store: store3, packaged: true, env: {}, platform: 'win32', fetchImpl: slow });
      const p1 = s3.trackOnce('install', KEY_INSTALL_SENT, {});
      const p2 = s3.trackOnce('install', KEY_INSTALL_SENT, {});
      assert.equal((await p2).sent, false, 'in-flight duplicate is skipped');
      await tick(5); release();
      assert.equal((await p1).sent, true);
      assert.equal(slow.calls.length, 1);
      // A fresh install id resets the install flag: the new id is a new install.
      fs.rmSync(path.join(dir, INSTALL_ID_FILE), { force: true });
      const store4 = makeStore({ [KEY_INSTALL_SENT]: true });
      const f4 = fetcher();
      const s4 = createStats({ userData: dir, config: cfg, appVersion: '1', store: store4, packaged: true, env: {}, platform: 'win32', fetchImpl: f4 });
      s4.status();
      assert.equal(store4.data[KEY_INSTALL_SENT], false, 'a new id counts as a new install');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---------- first_ask then ask: mode only, never the words ----------
  {
    const dir = tmp('stats-ask');
    try {
      const store = makeStore();
      const f = fetcher();
      const s = createStats({ userData: dir, config: { statsUrl: 'https://stats.example/track' }, appVersion: '1', store, packaged: true, env: {}, platform: 'win32', fetchImpl: f });
      await s.ask('text');
      await s.ask('voice');
      await s.ask('live');
      await s.ask('bogus');
      assert.deepEqual(f.names(), ['first_ask', 'ask', 'ask', 'ask']);
      assert.deepEqual(f.calls[0].body.props, { mode: 'text' });
      assert.deepEqual(f.calls[1].body.props, { mode: 'voice' });
      assert.deepEqual(f.calls[2].body.props, { mode: 'live' });
      assert.deepEqual(f.calls[3].body.props, {}, 'a bad mode is dropped');
      assert.equal(store.data[KEY_FIRST_ASK_SENT], true);
      assert.deepEqual([...ASK_MODES].sort(), ['live', 'text', 'voice']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---------- start(): install once, app_open once per process and per local day ----------
  {
    const dir = tmp('stats-open');
    try {
      const store = makeStore();
      const f = fetcher();
      let day = new Date(2026, 5, 10, 9, 0);
      let timerCb = null, interval = null, cleared = false;
      const opts = {
        userData: dir, config: { statsUrl: 'https://stats.example/track' }, appVersion: '0.2.14', store,
        packaged: true, env: {}, platform: 'win32', fetchImpl: f, now: () => day,
        setTimer: (cb, ms) => { timerCb = cb; interval = ms; return { unref() {} }; }, clearTimer: () => { cleared = true; },
      };
      const s = createStats(opts);
      s.start({ os_version: '10.0.22631', locale: 'en-GB' });
      await tick();
      assert.deepEqual([...f.names()].sort(), ['app_open', 'install']);
      assert.equal(interval, DAY_CHECK_MS, 'checks for a new day every 15 minutes');
      const open = f.calls.find((c) => c.body.name === 'app_open');
      assert.deepEqual(open.body.props, { os_version: '10.0.22631', locale: 'en-GB' });
      const install = f.calls.find((c) => c.body.name === 'install');
      assert.equal(install.body.install_id, open.body.install_id, 'same install id on every event');
      assert.equal(store.data[KEY_INSTALL_SENT], true);

      // Same day: the timer tick sends nothing.
      s.start({ os_version: '10.0.22631', locale: 'en-GB' });
      await tick();
      timerCb();
      await tick();
      assert.equal(f.calls.length, 2, 'second start and same-day tick send nothing');

      // Next local day while still in the tray: app_open again.
      day = new Date(2026, 5, 11, 0, 5);
      timerCb();
      await tick();
      assert.deepEqual(f.names().slice(2), ['app_open']);
      s.stop();
      assert.equal(cleared, true, 'stop clears the day timer');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---------- the switch: off sends stats_off once, then silence; on sends nothing by itself ----------
  {
    const dir = tmp('stats-switch');
    try {
      const store = makeStore();
      const f = fetcher();
      const s = createStats({ userData: dir, config: { statsUrl: 'https://stats.example/track' }, appVersion: '1', store, packaged: true, env: {}, platform: 'win32', fetchImpl: f });
      assert.equal(s.isEnabled(), true, 'on by default');
      const off = await s.setEnabled(false);
      assert.deepEqual([...f.names()], ['stats_off'], 'one final stats_off');
      assert.equal(store.data[KEY_ENABLED], false);
      assert.equal(off.enabled, false);
      await s.setEnabled(false);
      await s.track('app_open', {});
      await s.ask('text');
      assert.equal(f.calls.length, 1, 'nothing after stats_off');
      const on = await s.setEnabled(true);
      assert.equal(on.enabled, true);
      assert.equal(store.data[KEY_ENABLED], true);
      assert.equal(f.calls.length, 1, 'switching back on sends nothing by itself');
      await s.track('app_open', {});
      assert.equal(f.calls.length, 2, 'the next event goes out again');
      // Concurrent off calls send stats_off only once.
      let releaseOff;
      const slowOff = fetcher(() => new Promise((r) => { releaseOff = () => r({ status: 204 }); }));
      const sc = createStats({ userData: dir, config: { statsUrl: 'https://stats.example/track' }, appVersion: '1', store: makeStore(), packaged: true, env: {}, platform: 'win32', fetchImpl: slowOff });
      const off1 = sc.setEnabled(false);
      const off2 = sc.setEnabled(false);
      await tick(5); releaseOff();
      await Promise.all([off1, off2]);
      assert.deepEqual(slowOff.names(), ['stats_off'], 'concurrent off toggles send stats_off only once');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---------- the one-click source question ----------
  {
    const dir = tmp('stats-source');
    try {
      const store = makeStore();
      const f = fetcher();
      const s = createStats({ userData: dir, config: { statsUrl: 'https://stats.example/track' }, appVersion: '1', store, packaged: true, env: {}, platform: 'win32', fetchImpl: f });
      assert.equal(s.status().askSource, true, 'asked once when stats can be sent');
      assert.equal(await SOURCES.size, SOURCE_CHOICES.length);
      assert.ok(SOURCE_CHOICES.find(([id, label]) => id === 'friend' && label === 'A friend'), 'the friend choice label');
      assert.ok(SOURCE_CHOICES.find(([id]) => id === 'skipped'), 'Skip is an answer too');
      const r = await s.answerSource('github');
      assert.deepEqual(r, { ok: true, sent: true });
      assert.deepEqual(f.names(), ['source_answer']);
      assert.deepEqual(f.calls[0].body.props, { source: 'github' });
      assert.equal(store.data[KEY_SOURCE_ASKED], true);
      assert.equal(s.status().askSource, false, 'asked once per install');
      // An unknown source is recorded as skipped, never as the raw string.
      const f2 = fetcher();
      const store2 = makeStore();
      const s2 = createStats({ userData: dir, config: { statsUrl: 'https://stats.example/track' }, appVersion: '1', store: store2, packaged: true, env: {}, platform: 'win32', fetchImpl: f2 });
      await s2.answerSource('Some private text');
      assert.deepEqual(f2.calls[0].body.props, { source: 'skipped' });
      // No endpoint: never asked, and answering sends nothing.
      const f3 = fetcher();
      const s3 = createStats({ userData: dir, config: {}, appVersion: '1', store: makeStore(), packaged: true, env: {}, platform: 'win32', fetchImpl: f3 });
      assert.equal(s3.status().askSource, false, 'not asked when nothing could be sent');
      assert.equal((await s3.answerSource('friend')).sent, false);
      assert.equal(f3.calls.length, 0);
      // Status includes the id (the snapshot in sidekick/panel/guide does not).
      assert.match(s.status().installId, UUID_RE);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---------- wiring: sidecar, panel, setup guide, shell, docs ----------
  {
    const sidekick = src('showcase/tauri/sidecar/sidekick.mjs');
    assert.match(sidekick, /import \{ createStats, SOURCE_CHOICES \} from '\.\/stats\.mjs'/, 'sidekick imports the stats module');
    assert.match(sidekick, /statsEnabled: true, statsInstallSent: false, statsFirstAskSent: false, statsSourceAsked: false/, 'settings defaults');
    assert.match(sidekick, /packaged: process\.env\.JARVIS_PACKAGED === '1'/, 'packaged flag comes from the shell');
    assert.match(sidekick, /stats\.start\(\{ os_version: os\.release\(\)/, 'start sends OS version and locale only');
    assert.match(sidekick, /process\.on\('exit', \(\) => stats\.stop\(\)\)/, 'timer cleaned up on exit');
    assert.match(sidekick, /stats\.ask\(byVoice \? 'voice' : 'text'\)/, 'a classic prompt sends first_ask/ask with its mode');
    assert.match(sidekick, /stats\.ask\('live'\)/, 'a Live user turn sends ask/live');
    assert.match(sidekick, /stats\.track\('live_session', \{ minutes, method:/, 'a Live call end sends live_session');
    assert.match(sidekick, /stats\.track\('key_connected', \{ provider, method: 'key' \}\)/, 'an API key sends key_connected (never the key)');
    assert.match(sidekick, /stats\.track\('key_connected', \{ provider, method: 'signin' \}\)/, 'sign-in sends key_connected');
    assert.match(sidekick, /stats\.track\('key_connected', \{ provider: t\.id, method: 'voice' \}\)/, 'a voice key sends key_connected');
    assert.match(sidekick, /id === 'statsmode'\) \{ await stats\.setEnabled\(config\.statsEnabled === false\);/, 'the Settings switch flips stats');
    assert.match(sidekick, /id\.startsWith\('stats_source:'\)\) \{ await stats\.answerSource\(id\.slice\(13\)\)/, 'source answer menu');
    assert.match(sidekick, /else if \(id === 'quit'\) \{ stats\.stop\(\)/, 'quit stops the timer');
    assert.match(sidekick, /const statsSnapshot = \(\) => \{[^\n]*\};/);
    const snapshotLine = sidekick.split('\n').find((l) => l.includes('const statsSnapshot = () =>')) ?? '';
    assert.ok(!snapshotLine.includes('installId'), 'the snapshot sent to the panel and guide never includes the install id');
    assert.equal((sidekick.match(/stats: statsSnapshot\(\)/g) ?? []).length, 2, 'panelState and obState both carry the stats snapshot');
    assert.ok(!/stats\.track\('[^']*'[^)]*text/.test(sidekick), 'no stats event passes message text');

    const panel = src('showcase/panel/panel.js');
    assert.match(panel, /'Send anonymous usage stats'/, 'Settings has the switch');
    assert.match(panel, /'statsmode'/, 'Settings switch sends statsmode');
    assert.match(panel, /stats_source:\$\{id\}/, 'Settings source row sends stats_source:<id>');
    assert.match(panel, /'Off\. Nothing is sent\.'/, 'the hint says when nothing is sent');
    assert.match(panel, /'On, but nothing is sent from this build\.'/, 'the hint says when this build has no endpoint');

    const obHtml = src('showcase/onboarding/index.html');
    for (const id of ['ob-stats-row', 'ob-stats-toggle', 'ob-stats-copy', 'ob-source-ask', 'ob-source-chords']) {
      assert.ok(obHtml.includes(`id="${id}"`), `setup guide has #${id}`);
    }
    assert.match(obHtml, /Step-welcome|id="step-welcome"/);
    const welcome = obHtml.slice(obHtml.indexOf('id="step-welcome"'), obHtml.indexOf('id="step-perms"'));
    assert.ok(welcome.includes('ob-stats-toggle') && welcome.includes('ob-source-ask'), 'the notice, switch and source row are on the welcome screen');
    const obJs = src('showcase/onboarding/onboarding.js');
    assert.match(obJs, /statsUi/);
    assert.match(obJs, /send\(\{ type: 'menu', id: 'statsmode' \}\)/, 'the guide switch sends statsmode');
    assert.match(obJs, /send\(\{ type: 'menu', id: `stats_source:\$\{id\}` \}\)/, 'the guide source buttons send the answer');
    assert.match(obJs, /Which features get used, never your files or what you type\. Turn off in Settings\./, 'first-run notice copy');

    const rs = src('showcase/tauri/src-tauri/src/sidecar.rs');
    assert.match(rs, /\.env\("JARVIS_PACKAGED", if cfg!\(debug_assertions\) \{ "0" \} else \{ "1" \}\)/, 'the shell tells the sidecar whether it is packaged');

    const doc = src('docs/stats.md');
    for (const name of EVENT_NAMES) assert.ok(doc.includes(`\`${name}\``), `docs/stats.md lists ${name}`);
    for (const key of PROP_KEYS) assert.ok(doc.includes(`\`${key}\``), `docs/stats.md lists prop ${key}`);
    assert.match(doc, /JARVIS_STATS_URL/, 'docs say how to configure an endpoint');
    assert.match(doc, /JARVIS_STATS=0/, 'docs mention the env kill switch');
    const readme = src('README.md');
    assert.match(readme, /Open Anyway/, 'README has the unsigned-Mac Open Anyway steps');
    assert.match(readme, /docs\/stats\.md/, 'README points to docs/stats.md');
  }

  // ---------- the real sidecar against a local collector ----------
  if (process.platform !== 'linux') {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        try { requests.push({ url: req.url, body: JSON.parse(body) }); } catch { requests.push({ url: req.url, body: null }); }
        res.writeHead(204).end();
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const home = tmp('stats-real');
    // JARVIS_DATA_DIR stands in for the home folder, so the data folder is <it>/Jarvis/Data.
    const dataDir = path.join(home, 'data', 'Jarvis', 'Data');
    const env = {
      ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: path.join(home, 'data'),
      JARVIS_STATS: '1', JARVIS_PACKAGED: '1', JARVIS_STATS_URL: `http://127.0.0.1:${port}/track`,
    };
    for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_AGENT$|^JARVIS_VOICE$|^JARVIS_HANDS$/.test(k)) delete env[k];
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
        const t = setTimeout(() => rej(new Error(`timed out waiting for ${what}\nrequests: ${JSON.stringify(requests.map((r) => r.body?.name))}\nstderr:\n${err.slice(-1500)}`)), ms);
        waiters.push({ pred, res: (m) => { clearTimeout(t); res(m); } });
      });
    };
    const waitReq = async (name, what, ms = 8000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const hit = requests.find((r) => r.body?.name === name);
        if (hit) return hit.body;
        await tick(30);
      }
      throw new Error(`no ${what} request\nrequests: ${JSON.stringify(requests.map((r) => r.body?.name))}\nstderr:\n${err.slice(-1500)}`);
    };
    const stateMsg = (m) => m.type === 'onboard' && m.msg?.kind === 'state';
    try {
      // Boot: install once and app_open, both carrying product jarvis and the same install id.
      const install = await waitReq('install', 'install');
      const open = await waitReq('app_open', 'app_open');
      assert.equal(install.product, 'jarvis');
      assert.equal(open.product, 'jarvis');
      assert.match(install.install_id, UUID_RE);
      assert.equal(install.install_id, open.install_id, 'same id on every event');
      assert.equal(install.platform, process.platform);
      assert.equal(typeof install.app_version, 'string');
      assert.ok(install.app_version.length > 0);
      assert.ok(!JSON.stringify(install).includes('"text"') && !JSON.stringify(open).includes('"text"'), 'no content keys');
      assert.equal(requests[0].url, '/track');

      // The guide's state carries the snapshot, never the install id, and asks the source question.
      let from = out.length;
      send({ type: 'ob_hello' });
      const st = (await next(stateMsg, 'onboard state', from, 15000)).msg;
      assert.equal(typeof st.stats, 'object');
      assert.equal(st.stats.enabled, true);
      assert.equal(st.stats.active, true);
      assert.equal(st.stats.envDisabled, false);
      assert.equal(st.stats.endpoint, true);
      assert.equal(st.stats.askSource, true);
      assert.equal(st.stats.sources.length, SOURCE_CHOICES.length);
      assert.ok(!('installId' in st.stats), 'the guide never sees the install id');

      // One-click source answer: sent once, then the question disappears.
      from = out.length;
      send({ type: 'menu', id: 'stats_source:friend' });
      const ans = await waitReq('source_answer', 'source_answer');
      assert.deepEqual(ans.props, { source: 'friend' });
      const st2 = (await next((m) => stateMsg(m) && m.msg.stats?.askSource === false, 'state with askSource false', from)).msg;
      assert.equal(st2.stats.askSource, false);

      // Switching stats off sends stats_off, saves the switch, and stops everything after.
      from = out.length;
      send({ type: 'menu', id: 'statsmode' });
      await waitReq('stats_off', 'stats_off');
      const st3 = (await next((m) => stateMsg(m) && m.msg.stats?.enabled === false, 'state with stats off', from)).msg;
      assert.equal(st3.stats.enabled, false);
      assert.equal(st3.stats.askSource, false);
      const count = requests.length;
      await tick(500);
      assert.equal(requests.length, count, 'silence after stats_off');
      const settings = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
      assert.equal(settings.statsEnabled, false, 'the switch is saved in settings.json');
      assert.equal(settings.statsInstallSent, true, 'the install flag is saved after the server answered');
      assert.equal(settings.statsSourceAsked, true, 'the source question is remembered');
      assert.equal(fs.readFileSync(path.join(dataDir, INSTALL_ID_FILE), 'utf8').trim(), install.install_id, 'the install id is in install_id.txt');
    } finally {
      child.stdin.end(); child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
      await new Promise((r) => server.close(r));
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
} finally {}
console.log('anonymous usage stats tests: passed');
