// Authenticated local/LAN/Tailscale HTTP bridge for Jarvis phone <-> PC sync and remote task dispatch.
// Disabled unless explicitly enabled; every endpoint requires a constant-time Bearer token check,
// enforces a 64 KB body limit and per-minute rate limit, and routes /ask through Jarvis's normal
// enqueue() path (so safety.mjs, Allow rules, and tool guards apply unchanged). Never exposes raw shell.
import crypto from 'node:crypto';
import http from 'node:http';

const MAX_BODY_BYTES = 64 * 1024;
const RATE_LIMIT_PER_MIN = 120;
// Only allow Capacitor/local app origins (Android WebView runs on https://localhost).
const ALLOWED_ORIGINS = new Set(['https://localhost', 'http://localhost', 'capacitor://localhost']);

function corsHeaders(req) {
  const origin = String(req.headers.origin || '').trim();
  if (!ALLOWED_ORIGINS.has(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin',
  };
}

export function generateBridgeToken() {
  return crypto.randomBytes(32).toString('hex');
}

function tokenMatches(header, expected) {
  if (!expected || typeof header !== 'string') return false;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!m) return false;
  const a = Buffer.from(m[1], 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0, failed = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        failed = true;
        chunks.length = 0;
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', (err) => { if (!failed) reject(err); });
  });
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

export function createBridge({
  host = '127.0.0.1',
  port = 4747,
  getToken = () => '',
  getStatus = () => ({}),
  getSyncData = () => ({}),
  getTools = () => [],
  onSyncPush = async () => ({ merged: 0 }),
  onCallTool = async () => ({ ok: false, error: 'Not configured' }),
  onAgent = async () => ({ ok: false, error: 'Not configured' }),
  onRoutine = async () => ({ ok: false, error: 'Not configured' }),
  getMessages = () => ({ seq: 0, messages: [] }),
  onAsk = async () => ({ queued: true }),
  onStop = async () => ({ ok: true }),
  onAddFlow = async () => ({}),
  onAddTimer = async () => ({}),
  onPhonePoll = async () => ({ commands: [] }),
  onPhoneResult = async () => ({ ok: true }),
  log = () => {},
} = {}) {
  let server = null;
  let boundAddress = null;
  const hits = [];

  const allowRate = () => {
    const now = Date.now();
    while (hits.length && now - hits[0] > 60_000) hits.shift();
    if (hits.length >= RATE_LIMIT_PER_MIN) return false;
    hits.push(now);
    return true;
  };

  async function handle(req, res) {
    const cors = corsHeaders(req);
    if (!allowRate()) return sendJson(res, 429, { ok: false, error: 'Rate limit exceeded' }, cors);
    if (req.method === 'OPTIONS') {
      if (!cors['Access-Control-Allow-Origin']) {
        return sendJson(res, 403, { ok: false, error: 'Origin not allowed' });
      }
      res.writeHead(204, {
        ...cors,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '600',
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
    const expected = String(getToken() || '');
    if (!expected || !tokenMatches(req.headers.authorization, expected)) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized' }, cors);
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.pathname.replace(/^\/jarvis(?=\/|$)/, '') || '/';
    try {
      if (req.method === 'GET' && route === '/status') {
        return sendJson(res, 200, { ok: true, ...getStatus() }, cors);
      }
      if (req.method === 'GET' && route === '/sync') {
        return sendJson(res, 200, { ok: true, ...getSyncData() }, cors);
      }
      if (req.method === 'POST' && route === '/sync/push') {
        const body = await readJsonBody(req);
        const result = await onSyncPush(body && typeof body === 'object' ? body : {});
        log('bridge_sync_push', { merged: result?.merged ?? 0 });
        return sendJson(res, 200, { ok: true, ...result }, cors);
      }
      if (req.method === 'GET' && route === '/tools') {
        return sendJson(res, 200, { ok: true, tools: getTools() }, cors);
      }
      if (req.method === 'POST' && route === '/tool') {
        const body = await readJsonBody(req);
        const name = String(body?.name ?? '').trim();
        if (!name || name.length > 80) return sendJson(res, 400, { ok: false, error: 'Provide tool name' }, cors);
        const args = body?.args && typeof body.args === 'object' ? body.args : {};
        const result = await onCallTool(name, args);
        log('bridge_tool', { name, ok: result?.ok !== false });
        return sendJson(res, result?.ok === false ? 400 : 200, { ok: result?.ok !== false, ...result }, cors);
      }
      if (req.method === 'POST' && route === '/agent') {
        const body = await readJsonBody(req);
        const result = await onAgent(body && typeof body === 'object' ? body : {});
        log('bridge_agent', { action: String(body?.action || 'list'), ok: result?.ok !== false });
        return sendJson(res, result?.ok === false ? 400 : 200, { ok: result?.ok !== false, ...result }, cors);
      }
      if (req.method === 'POST' && route === '/routine') {
        const body = await readJsonBody(req);
        const result = await onRoutine(body && typeof body === 'object' ? body : {});
        log('bridge_routine', { action: String(body?.action || 'list'), ok: result?.ok !== false });
        return sendJson(res, result?.ok === false ? 400 : 200, { ok: result?.ok !== false, ...result }, cors);
      }
      if (req.method === 'GET' && route === '/messages') {
        const since = Math.max(0, Number(url.searchParams.get('since') || 0) || 0);
        return sendJson(res, 200, { ok: true, ...getMessages(since) }, cors);
      }
      if (req.method === 'POST' && route === '/ask') {
        const body = await readJsonBody(req);
        const text = String(body?.text ?? '').trim();
        if (!text || text.length > 4000) return sendJson(res, 400, { ok: false, error: 'Provide text (1..4000 chars)' }, cors);
        const result = await onAsk(text, { interrupt: !!body?.interrupt, waitMs: Math.min(30_000, Math.max(0, Number(body?.waitMs ?? 20_000) || 0)) });
        log('bridge_ask', { chars: text.length, pending: !!result?.pending });
        return sendJson(res, 200, { ok: true, ...result }, cors);
      }
      if (req.method === 'POST' && route === '/stop') {
        const result = await onStop();
        log('bridge_stop', {});
        return sendJson(res, 200, { ok: true, ...result }, cors);
      }
      if (req.method === 'POST' && route === '/flow') {
        const body = await readJsonBody(req);
        const text = String(body?.text ?? '').trim();
        if (!text) return sendJson(res, 400, { ok: false, error: 'Flow text required' }, cors);
        const flow = await onAddFlow({ title: body?.title, text, status: body?.status });
        log('bridge_flow', { id: flow?.id });
        return sendJson(res, 200, { ok: true, flow }, cors);
      }
      if (req.method === 'POST' && route === '/timer') {
        const body = await readJsonBody(req);
        const timer = await onAddTimer({ duration: body?.duration, label: body?.label });
        log('bridge_timer', { id: timer?.id });
        return sendJson(res, 200, { ok: true, timer }, cors);
      }
      if (req.method === 'GET' && route === '/phone/poll') {
        const waitMs = Math.min(20_000, Math.max(0, Number(url.searchParams.get('waitMs') || 0) || 0));
        const phone = String(url.searchParams.get('phone') || '').slice(0, 64);
        const battery = url.searchParams.has('battery') ? Number(url.searchParams.get('battery')) : null;
        const result = await onPhonePoll({ waitMs, phone, battery: Number.isFinite(battery) ? battery : null });
        return sendJson(res, 200, { ok: true, ...result }, cors);
      }
      if (req.method === 'POST' && route === '/phone/result') {
        const body = await readJsonBody(req);
        const result = await onPhoneResult({ id: String(body?.id || ''), ok: body?.ok !== false, output: String(body?.output ?? '').slice(0, 8000) });
        log('bridge_phone_result', { id: String(body?.id || ''), ok: body?.ok !== false });
        return sendJson(res, 200, { ok: true, ...result }, cors);
      }
      return sendJson(res, 404, { ok: false, error: 'Not found' }, cors);
    } catch (err) {
      const code = Number(err?.status) || 500;
      return sendJson(res, code, { ok: false, error: err?.message || 'Bridge error' }, cors);
    }
  }

  return {
    get address() { return boundAddress; },
    get running() { return !!server; },
    start({ bindHost = host, bindPort = port } = {}) {
      if (server) return Promise.resolve(boundAddress);
      return new Promise((resolve, reject) => {
        const srv = http.createServer((req, res) => { handle(req, res).catch(() => sendJson(res, 500, { ok: false, error: 'Internal error' })); });
        srv.on('error', reject);
        srv.listen(bindPort, bindHost, () => {
          server = srv;
          const a = srv.address();
          boundAddress = typeof a === 'object' && a ? `${a.address}:${a.port}` : String(a);
          log('bridge_start', { address: boundAddress });
          resolve(boundAddress);
        });
      });
    },
    stop() {
      if (!server) return Promise.resolve();
      const s = server;
      server = null;
      boundAddress = null;
      return new Promise((resolve) => s.close(() => resolve()));
    },
  };
}
