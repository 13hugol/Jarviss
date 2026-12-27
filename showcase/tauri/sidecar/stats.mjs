// Anonymous usage stats: which features get used, on a random install id. Never files, words or keys.
// The full contract is docs/stats.md. What leaves the machine: a random per-install UUID v4, the app version,
// the platform, an event name from a closed list, and a flat props object under allowed keys (which feature,
// which provider, minutes, OS version, locale). Nothing else.
//
// The id lives in <dataDir>/install_id.txt; deleting it, or turning stats off in Settings, ends the link.
// Every send is fire-and-forget: a 4 s timeout, at most one retry, and every failure is swallowed. Nothing
// here ever blocks the UI or shows the user an error.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const INSTALL_ID_FILE = 'install_id.txt';
export const PRODUCT = 'jarvis';
const SEND_TIMEOUT_MS = 4000;
export const DAY_CHECK_MS = 15 * 60 * 1000;

// Preference keys (kept in settings.json through the injected store). `statsEnabled` is the switch; the rest
// are once-only bookkeeping.
export const KEY_ENABLED = 'statsEnabled';
export const KEY_INSTALL_SENT = 'statsInstallSent';
export const KEY_FIRST_ASK_SENT = 'statsFirstAskSent';
export const KEY_SOURCE_ASKED = 'statsSourceAsked';

export const EVENT_NAMES = new Set([
  'install', 'app_open', 'source_answer', 'first_ask', 'ask', 'key_connected', 'live_session', 'stats_off',
]);
export const PROP_KEYS = new Set([
  'acq_action_id', 'utm_source', 'utm_medium', 'utm_campaign', 'source', 'mode',
  'provider', 'minutes', 'method', 'unit', 'reason', 'os_version', 'locale',
]);
// The one-click "Where did you hear about Jarvis?" choices. Skip is an answer too.
export const SOURCE_CHOICES = [
  ['instagram', 'Instagram'], ['friend', 'A friend'], ['reddit', 'Reddit'], ['x', 'X'], ['youtube', 'YouTube'],
  ['search', 'Search'], ['github', 'GitHub'], ['other', 'Other'], ['skipped', 'Skip'],
];
export const SOURCES = new Set(SOURCE_CHOICES.map(([id]) => id));
export const ASK_MODES = new Set(['voice', 'text', 'live']);
const MAX_PROP_STRING = 80;
const MAX_PROPS_BYTES = 1024;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function localDay(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// Allowed keys only, scalar values only, short strings, 1 KB total. Anything else is dropped here so the
// server never sees a 400 for a client slip, and no content can ever slip into an event.
export function sanitizeProps(props) {
  const out = {};
  if (!props || typeof props !== 'object') return out;
  for (const [key, value] of Object.entries(props)) {
    if (!PROP_KEYS.has(key)) continue;
    if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'string' && value) out[key] = value.slice(0, MAX_PROP_STRING);
  }
  while (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_PROPS_BYTES) {
    const keys = Object.keys(out);
    if (!keys.length) break;
    delete out[keys[keys.length - 1]];
  }
  return out;
}

// Reads <dataDir>/install_id.txt, or makes a fresh UUID v4 and writes it. Returns { id, created }.
// A missing or damaged file means a new id, and the caller treats that as a fresh install.
export function readOrCreateInstallId(dataDir) {
  const file = path.join(dataDir, INSTALL_ID_FILE);
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (UUID_RE.test(existing)) return { id: existing.toLowerCase(), created: false };
  } catch {}
  const id = randomUUID();
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, id + '\n', { mode: 0o600 });
  } catch {
    // Unwritable data folder: still return an id for this process so the app works; it will simply look
    // like a new install next time.
  }
  return { id, created: true };
}

// The endpoint is JARVIS_STATS_URL, or statsUrl in settings.json. No endpoint means nothing is ever sent.
function endpointOf(env, config) {
  const raw = (env && typeof env.JARVIS_STATS_URL === 'string' && env.JARVIS_STATS_URL.trim()) || (config && typeof config.statsUrl === 'string' && config.statsUrl.trim()) || '';
  return /^https?:\/\/\S+$/i.test(raw) ? raw : null;
}

/**
 * @param {object} options
 * @param {string} options.userData           Jarvis's data folder (install_id.txt lives here)
 * @param {object} [options.config]           settings.json contents (statsUrl)
 * @param {string} options.appVersion
 * @param {{get:(key:string)=>any, set:(key:string,value:any)=>void}} options.store  preferences (settings.json)
 * @param {boolean} [options.packaged]        true for the installed app; dev runs send nothing unless JARVIS_STATS=1
 * @param {object} [options.env]              process.env
 * @param {string} [options.platform]
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.now]            () => Date
 * @param {Function} [options.setTimer]       setInterval replacement for tests
 * @param {Function} [options.clearTimer]
 */
export function createStats({
  userData,
  config,
  appVersion = null,
  store,
  packaged = false,
  env = process.env,
  platform = process.platform,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  setTimer = setInterval,
  clearTimer = clearInterval,
} = {}) {
  const envObj = env || {};
  const endpoint = endpointOf(envObj, config);
  const prefs = store || { get: () => undefined, set: () => {} };

  // JARVIS_STATS=0 always wins (tests, smoke runs, CI). Unpackaged dev runs send nothing unless JARVIS_STATS=1,
  // so hacking on the app never pollutes the data.
  const envValue = typeof envObj.JARVIS_STATS === 'string' ? envObj.JARVIS_STATS.trim() : '';
  const envDisabled = envValue === '0' || (!packaged && envValue !== '1');

  let installId = null;
  let lastOpenDay = null;
  let dayTimer = null;
  let turningOff = null;
  const pending = new Set();

  function getInstallId() {
    if (installId) return installId;
    const result = readOrCreateInstallId(userData);
    installId = result.id;
    // A new id is a new install as far as the server is concerned, even if an older settings file says
    // `install` already went out.
    if (result.created && prefs.get(KEY_INSTALL_SENT) === true) {
      try { prefs.set(KEY_INSTALL_SENT, false); } catch {}
    }
    return installId;
  }

  function isEnabled() {
    let value;
    try { value = prefs.get(KEY_ENABLED); } catch { value = undefined; }
    return value !== false;
  }

  function isActive() {
    return Boolean(endpoint) && !envDisabled && isEnabled() && typeof fetchImpl === 'function';
  }

  async function post(body) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => { if (controller) controller.abort(); }, SEND_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller ? controller.signal : undefined,
      });
      const status = Number(response && response.status) || 0;
      if (response && response.body && typeof response.body.cancel === 'function') {
        response.body.cancel().catch(() => {});
      }
      return { status };
    } catch {
      return { status: null };
    } finally {
      clearTimeout(timer);
    }
  }

  // Resolves to { sent, ok, status }. `sent` means the server answered definitively (204, 400, 429 all count:
  // the event will not be retried); `ok` means it was accepted. A network failure or 5xx answer retries once,
  // then gives up with sent false so once-only flags stay unset and the event can go out next run.
  async function track(name, props) {
    const skipped = { sent: false, ok: false, status: null };
    if (!EVENT_NAMES.has(name)) return skipped;
    if (!isActive()) return skipped;
    const body = {
      install_id: getInstallId(),
      product: PRODUCT,
      name,
      app_version: appVersion,
      platform,
      props: sanitizeProps(props),
    };
    let result = await post(body);
    if (result.status === null || result.status === 0 || result.status >= 500) result = await post(body);
    if (result.status === null || result.status === 0 || result.status >= 500) return { sent: false, ok: false, status: result.status };
    return { sent: true, ok: result.status === 204, status: result.status };
  }

  // Once-only events keyed on a preference flag, written only after the server answered, so an offline first
  // run tries again next time (the first-import fix from Nus v0.2.7, applied to every once-only event).
  async function trackOnce(name, flagKey, props) {
    const skipped = { sent: false, ok: false, status: null };
    let already;
    try { already = prefs.get(flagKey) === true; } catch { already = false; }
    if (already || pending.has(flagKey)) return skipped;
    pending.add(flagKey);
    try {
      const result = await track(name, props);
      if (result.sent) { try { prefs.set(flagKey, true); } catch {} }
      return result;
    } finally {
      pending.delete(flagKey);
    }
  }

  // app_open: once per process start, then once per local calendar day while the app stays alive in the tray.
  function openIfNewDay(props) {
    const today = localDay(now());
    if (lastOpenDay === today) return Promise.resolve({ sent: false, ok: false, status: null });
    lastOpenDay = today;
    return track('app_open', props);
  }

  // Boot: make sure the id exists, send `install` on the first run ever, `app_open` for this process, and
  // start the daily check.
  function start(openProps) {
    getInstallId();
    trackOnce('install', KEY_INSTALL_SENT, {}).catch(() => {});
    openIfNewDay(openProps).catch(() => {});
    if (!dayTimer) {
      dayTimer = setTimer(() => { openIfNewDay(openProps).catch(() => {}); }, DAY_CHECK_MS);
      if (dayTimer && dayTimer.unref) dayTimer.unref();
    }
  }

  function stop() {
    if (dayTimer) { clearTimer(dayTimer); dayTimer = null; }
  }

  // The first answered question is `first_ask`; every later one is `ask` with its mode (voice, text or live).
  function ask(mode) {
    const props = ASK_MODES.has(mode) ? { mode } : {};
    let first;
    try { first = prefs.get(KEY_FIRST_ASK_SENT) !== true && !pending.has(KEY_FIRST_ASK_SENT); } catch { first = false; }
    if (first) return trackOnce('first_ask', KEY_FIRST_ASK_SENT, props);
    return track('ask', props);
  }

  // Turning stats off sends `stats_off` once, then nothing, ever, until the switch comes back on. Turning on
  // sends nothing by itself; the next boot or day tick sends app_open as usual.
  async function setEnabled(enabled) {
    const next = Boolean(enabled);
    if (!next) {
      if (turningOff) { await turningOff; return status(); }
      if (isEnabled()) {
        turningOff = track('stats_off', {}).catch(() => {}).finally(() => {
          try { prefs.set(KEY_ENABLED, false); } catch {}
          turningOff = null;
        });
        await turningOff;
      }
    } else {
      if (turningOff) await turningOff;
      if (!isEnabled()) {
        try { prefs.set(KEY_ENABLED, true); } catch {}
      }
    }
    return status();
  }

  // The one-click "Where did you hear about Jarvis?" row. Asked once per install; Skip is an answer too.
  function sourceAsked() {
    try { return prefs.get(KEY_SOURCE_ASKED) === true; } catch { return false; }
  }

  async function answerSource(source) {
    const value = SOURCES.has(source) ? source : 'skipped';
    try { prefs.set(KEY_SOURCE_ASKED, true); } catch {}
    const result = await track('source_answer', { source: value });
    return { ok: true, sent: result.sent };
  }

  function status() {
    return {
      enabled: isEnabled(),
      active: isActive(),
      envDisabled,
      endpoint: Boolean(endpoint),
      installId: getInstallId(),
      // Only ask the question when an answer could actually be sent.
      askSource: isActive() && !sourceAsked(),
    };
  }

  return { track, trackOnce, start, stop, ask, setEnabled, answerSource, status, getInstallId, isEnabled, isActive };
}
