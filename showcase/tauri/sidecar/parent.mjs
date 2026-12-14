// The parent agent (OpenCode, parent.mjs): a big job handed to a full agent harness running headless elsewhere
// on this machine (`opencode run`), managed the way Antigravity manages its agents: dispatch it, it runs in the
// background with its own session, and its result comes back as news when it finishes. Jarvis only ever calls it
// when the job is clearly large (the delegate tool says so, and the parent is off unless the user switches it on
// in Settings); quick work stays with Jarvis's own tools. Jobs are tracked here (status, activity tail, session
// id for follow-ups), can be checked with parent_status and stopped with parent_cancel, and time out on their own.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

export const PARENT_TIMEOUT_MS = 15 * 60_000;
const TAIL_MAX = 60;
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

/** Where the OpenCode CLI is: $OPENCODE_BIN, the installed app's binary, then `opencode` on the PATH. */
export function resolveOpencodeBin({ env = process.env, exists = fs.existsSync, home = os.homedir() } = {}) {
  const candidates = [
    env.OPENCODE_BIN,
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'OpenCode Rune', 'opencode-cli.exe') : null,
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'OpenCode', 'opencode.exe') : null,
    path.join(home, 'AppData', 'Local', 'Programs', 'OpenCode Rune', 'opencode-cli.exe'),
    path.join(home, 'AppData', 'Local', 'Programs', 'OpenCode', 'opencode.exe'),
    path.join(home, '.opencode', 'bin', 'opencode.exe'),
  ].filter(Boolean);
  return candidates.find((c) => exists(c)) || 'opencode';
}

const killTreeDefault = (child) => {
  if (!child?.pid) { try { child?.kill('SIGKILL'); } catch {} return; }
  if (process.platform === 'win32') execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)], () => {});
  try { child.kill('SIGKILL'); } catch {}
};

const expandDir = (dir, home) => path.resolve(dir.startsWith('~') ? path.join(home, dir.slice(1)) : dir);

/**
 * parentOn/allowActions: gates read live. notify(text): a finished job's news (framed by the caller).
 * defaultDir: where a job runs when no directory is given. spawnImpl/killTree/resolveBin are seam for tests.
 */
export function createParent({ parentOn = () => false, allowActions = () => false, notify = () => {}, log = () => {}, onProgress = () => {}, onCard = () => {}, userName = 'the user', defaultDir = () => os.homedir(), modelDefault = () => '', agentDefault = () => '', spawnImpl = spawn, killTree = killTreeDefault, resolveBin = resolveOpencodeBin, timeoutMs = PARENT_TIMEOUT_MS, now = Date.now, home = os.homedir() } = {}) {
  const jobs = new Map();
  let seq = 0, modelsCache = null, modelsAt = 0, lastProgress = 0;

  const view = (j) => ({
    id: j.id, status: j.status, task: clip(j.task, 120), dir: j.dir, session: j.session || null,
    ...(j.model ? { model: j.model } : {}), ...(j.agent ? { agent: j.agent } : {}),
    ageMin: Math.round(((j.endedAt || now()) - j.startedAt) / 60000), ageSec: Math.round(((j.endedAt || now()) - j.startedAt) / 1000), steps: j.steps,
    ...(j.status === 'done' && j.result ? { result: j.result, resultShort: clip(j.result, 800) } : {}),
    ...(j.error ? { error: j.error } : {}),
  });
  const tailLine = (j, s) => { j.tail.push(clip(s, 200)); if (j.tail.length > TAIL_MAX) j.tail.splice(0, j.tail.length - TAIL_MAX); };

  function finish(j, code) {
    if (j.status !== 'running') return;
    clearTimeout(j.timer);
    j.endedAt = now(); j.child = null;
    j.status = j.cancelled ? 'stopped' : j.timedOut ? 'timeout' : code === 0 ? 'done' : 'failed';
    j.result = clip((j.resultText || j.textAll || '').trim(), 4000) || null;
    if (j.status === 'failed' && !j.error) j.error = `OpenCode exited with code ${code ?? '?'}.`;
    if (j.status === 'timeout') j.error = `Still running after ${Math.round((j.timeoutMs || timeoutMs) / 60000)} minutes; I stopped it.`;
    log('parent_end', { id: j.id, status: j.status, ms: j.endedAt - j.startedAt, session: j.session || null });
    const what = j.status === 'done' ? (j.result || 'finished with no text reply')
      : j.status === 'stopped' ? 'was stopped before it finished'
      : j.status === 'timeout' ? j.error
      : `${j.error || 'failed'}${j.result ? `\nLast thing it said: ${j.result}` : ''}`;
    try { onCard({ title: `Parent ${j.id}`, status: j.status, text: clip(j.task, 140), lines: j.tail.slice(-3), result: j.result || j.error || what, tone: j.status === 'done' ? 'ok' : j.status === 'stopped' ? 'now' : 'bad', done: true }); } catch {}
    notify(`Parent agent ${j.id} (${j.status}) in ${j.dir}${j.session ? `, session ${j.session}` : ''}: ${what}`);
  }

  function onLine(j, line) {
    line = line.trim();
    if (!line) return;
    let ev;
    try { ev = JSON.parse(line); } catch { tailLine(j, line); return; }
    if (ev.sessionID) j.session = ev.sessionID;
    const part = ev.part || {};
    if (ev.type === 'step_start') { j.steps++; j.resultText = ''; }
    else if (ev.type === 'text' && part.text) { j.resultText += part.text; j.textAll += part.text; }
    else if (ev.type === 'tool_use') tailLine(j, `tool: ${part.tool || 'tool'}`);
    else if (ev.type === 'error') j.error = clip(part.message || ev.error?.data?.message || ev.error?.message || 'the parent agent reported an error', 300);
    else if (ev.type === 'step_finish' && part.reason === 'error') j.error = j.error || 'the parent agent stopped with an error';
    const t = now();
    if (t - lastProgress > 2000) {
      lastProgress = t;
      try { onProgress(j.id); } catch {}
      try { onCard({ title: `Parent ${j.id}`, status: 'working', text: clip(j.task, 140), lines: j.tail.slice(-4), tone: 'now' }); } catch {}
    }
  }

  async function start({ task, directory, session, model, variant, agent, files, fork, worktree, continueLast, thinking, archived, title, timeoutMin }) {
    if (!parentOn()) throw new Error(`The parent agent (OpenCode) is off: briefly tell ${userName} it is off (Settings → Speaking → Parent agent) and what you will do in that case, then do the task yourself with your own tools if you can.`);
    if (!allowActions()) throw new Error(`Parent agent work needs "Allow File Edits & Commands", which is off: tell ${userName} it won't run until they turn it on, and do what you can yourself.`);
    task = String(task ?? '').trim();
    if (!task) throw new Error('A parent job needs the task: everything it needs, complete and specific; it sees none of this conversation.');
    if (session && continueLast) throw new Error('Give either session (continue that parent session) or continueLast (the last OpenCode session), not both.');
    if (fork && !session && !continueLast) throw new Error('fork needs a session to fork from: pass session (from parent_status or parent_sessions) or continueLast.');
    const dir = directory ? expandDir(String(directory), home) : defaultDir();
    const st = await fs.promises.stat(dir).catch(() => null);
    if (!st?.isDirectory()) throw new Error(`There's no folder at ${dir}, so the parent has nowhere to work. Give a folder that exists.`);
    if ((files?.length ?? 0) > 10) throw new Error('At most 10 files can be attached to a parent job.');
    const fileList = [];
    for (const f of files ?? []) {
      const fp = String(f).startsWith('~') || path.isAbsolute(String(f)) ? expandDir(String(f), home) : path.resolve(dir, String(f));
      const fst = await fs.promises.stat(fp).catch(() => null);
      if (!fst?.isFile()) throw new Error(`There's no file at ${fp} to attach for the parent.`);
      fileList.push(fp);
    }
    let modelEff = (model ? String(model) : modelDefault()) || '';
    if (variant) {
      if (!/^[a-z0-9_-]+$/i.test(String(variant))) throw new Error(`"${variant}" isn't a variant name (letters, digits, -, _).`);
      if (!modelEff) throw new Error('variant needs a model: pass model, or set a default parent model in Settings.');
      if (!modelEff.includes('#')) modelEff = `${modelEff}#${variant}`;
    }
    const agentEff = (agent ? String(agent) : agentDefault()) || '';
    let jobTimeoutMs = timeoutMs;
    if (timeoutMin != null) {
      const mins = Number(timeoutMin);
      if (!Number.isFinite(mins) || mins < 1 || mins > 120) throw new Error('timeoutMin must be between 1 and 120 (minutes).');
      jobTimeoutMs = mins * 60000;
    }
    const id = `oc${++seq}`;
    const j = { id, task, dir, session: session ? String(session).slice(0, 100) : null, model: modelEff || null, agent: agentEff || null, files: fileList.length, timeoutMs: jobTimeoutMs, status: 'running', startedAt: now(), endedAt: null, steps: 0, tail: [], textAll: '', resultText: '', result: null, error: null, child: null, timer: null, cancelled: false, timedOut: false };
    jobs.set(id, j);
    const args = [
      'run', '--format', 'json', '--auto',
      ...(thinking ? ['--thinking'] : []),
      ...(archived ? ['--archived'] : []),
      '--title', title ? String(title).slice(0, 120) : `Jarvis parent ${id}`,
      ...(j.session ? ['--session', j.session] : []),
      ...(continueLast ? ['--continue'] : []),
      ...(fork ? ['--fork'] : []),
      ...(worktree ? [`--worktree=${worktree === true ? `jarvis-${id}` : String(worktree).slice(0, 80)}`] : []),
      ...(modelEff ? ['--model', modelEff] : []),
      ...(agentEff ? ['--agent', agentEff] : []),
      ...fileList.flatMap((f) => ['--file', f]),
      task,
    ];
    let child;
    try { child = spawnImpl(resolveBin(), args, { cwd: dir, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: process.env }); }
    catch (e) { j.error = `Couldn't start OpenCode (${e.message}).`; finish(j, 1); throw new Error(`The handoff didn't start: ${j.error} Say so plainly, in one short sentence, and what you will do instead; never say it's on its way.`); }
    j.child = child;
    let buf = '';
    child.stdout?.on('data', (d) => { buf += d; const lines = buf.split('\n'); buf = lines.pop() || ''; for (const l of lines) onLine(j, l); });
    child.stderr?.on('data', (d) => tailLine(j, String(d).trim().split('\n').pop() || ''));
    child.on('error', (e) => { j.error = clip(`Couldn't start OpenCode (${e.message}). Is it installed?`, 300); finish(j, 1); });
    child.on('close', (code) => { if (buf.trim()) onLine(j, buf); finish(j, code); });
    j.timer = setTimeout(() => { j.timedOut = true; killTree(j.child); }, jobTimeoutMs);
    j.timer.unref?.();
    log('parent_start', { id, dir, session: j.session || null, model: modelEff || null, agent: agentEff || null });
    try { onCard({ title: `Parent ${id}`, status: 'working', text: clip(task, 160), lines: [`in ${dir}`], tone: 'now' }); } catch {}
    return j;
  }

  function get(id) { return jobs.get(String(id)); }
  function stop(id) {
    const j = get(id);
    if (!j || j.status !== 'running') return false;
    j.cancelled = true;
    killTree(j.child);
    finish(j, null); // "stopped" settles now; the close handler's finish() is a no-op after this
    return true;
  }

  const age = (j) => { const m = Math.round(((j.endedAt || now()) - j.startedAt) / 60000); return m < 1 ? 'under a minute' : `${m} min`; };
  const agentNamesSync = (baseDir) => {
    const names = new Set(['build', 'plan', 'general', 'explore']);
    for (const d of [path.join(home, '.config', 'opencode', 'agent'), path.join(home, '.config', 'opencode', 'agents'), path.join(baseDir, '.opencode', 'agent'), path.join(baseDir, '.opencode', 'agents')]) {
      try { for (const f of fs.readdirSync(d)) if (f.endsWith('.md')) names.add(f.slice(0, -3)); } catch {}
    }
    for (const cfg of [path.join(home, '.config', 'opencode', 'opencode.json'), path.join(home, '.config', 'opencode', 'opencode.jsonc')]) {
      try { const j = JSON.parse(fs.readFileSync(cfg, 'utf8')); for (const n of Object.keys(j.agent ?? {})) names.add(n); } catch {}
    }
    return [...names];
  };
  const refreshModels = async () => {
    if (modelsCache && now() - modelsAt < 5 * 60_000) return modelsCache;
    const out = await listCli(['models'], defaultDir());
    modelsCache = out.split('\n').map((l) => l.trim()).filter(Boolean);
    modelsAt = now();
    return modelsCache;
  };
  const clearJob = (id) => { const j = jobs.get(String(id)); if (!j || j.status === 'running') return false; jobs.delete(String(id)); return true; };
  const clearFinished = () => { let n = 0; for (const [id, j] of jobs) if (j.status !== 'running') { jobs.delete(id); n++; } return n; };
  const followUp = async (id, task) => { const j = jobs.get(String(id)); if (!j) throw new Error(`No parent job ${id}.`); return start({ task, directory: j.dir, session: j.session || undefined, model: j.model || undefined, agent: j.agent || undefined }); };
  // A short read-only CLI listing (models, sessions), collected to text; stderr rides along only on failure.
  const listCli = (args, cwd, ms = 30_000) => new Promise((resolve, reject) => {
    let child;
    try { child = spawnImpl(resolveBin(), args, { cwd, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: process.env }); }
    catch (e) { reject(new Error(`Couldn't start OpenCode (${e.message}).`)); return; }
    let out = '', err = '';
    const timer = setTimeout(() => { killTree(child); reject(new Error('OpenCode took too long to list that; I stopped it.')); }, ms);
    timer.unref?.();
    child.stdout?.on('data', (d) => { if (out.length < 200_000) out += d; });
    child.stderr?.on('data', (d) => { if (err.length < 20_000) err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`Couldn't start OpenCode (${e.message}). Is it installed?`)); });
    child.on('close', (code) => { clearTimeout(timer); if (code === 0) resolve(out); else reject(new Error(`OpenCode list failed (exit ${code ?? '?'}): ${clip(err.trim().split('\n').pop(), 300) || 'no output'}`)); });
  });

  const tools = [
    {
      name: 'delegate_opencode',
      description: `Hand a BIG, long-running job to the parent agent (OpenCode, a full coding agent running separately on this machine): a multi-file feature, a refactor across a project, a build, deep debugging — work likely to take minutes and many steps. Use it ONLY when the job is clearly that large and ${userName} wants it done hands-off. Never for a quick answer, a lookup, a single edit, a question about the screen, or anything your own tools can finish promptly; when in doubt, do it yourself. It starts in the background and returns at once with its job id: tell ${userName} briefly that it's handed off, then keep talking; the result arrives later as news. task: everything it needs, complete and specific, because the parent sees none of this conversation: what to do, where, every name and requirement ${userName} gave (quote their own words where they matter), and what done looks like. directory: the project folder to work in (default: their working folder). model/agent: the OpenCode model (provider/model, optionally with #variant) and agent to run as — use parent_models/parent_agents to see the choices when they ask for a different one; left out, the Settings defaults apply. variant: a model variant to append with # (needs a model). session: continue an earlier parent job's session (ids in parent_status/parent_sessions); continueLast: continue the last OpenCode session instead. fork: branch that session into a new one. worktree: run in a fresh git worktree (true, or give it a name) so the job can't touch their checkout. files: existing files to attach for the parent to read. thinking: show its thinking blocks. timeoutMin: stop it after that many minutes (1-120, default 15). The parent runs with full OpenCode permissions (--auto) under Jarvis's Allow gate: it can read, edit and run anything in its directory.`,
      parameters: z.object({
        task: z.string().min(1).max(8000), directory: z.string().max(500).optional(), session: z.string().max(100).optional(), model: z.string().max(120).optional(), variant: z.string().max(40).optional(), agent: z.string().max(80).optional(), files: z.array(z.string().max(500)).max(10).optional(), fork: z.boolean().optional(), worktree: z.union([z.boolean(), z.string().max(80)]).optional(), continueLast: z.boolean().optional(), thinking: z.boolean().optional(), archived: z.boolean().optional(), title: z.string().max(120).optional(), timeoutMin: z.number().min(1).max(120).optional(),
      }),
      execute: async (args) => {
        const j = await start(args);
        return `Started parent job ${j.id} in ${j.dir}${j.session ? `, continuing session ${j.session}` : ''}${j.model ? ` on ${j.model}` : ''}${j.agent ? ` as ${j.agent}` : ''}. It runs in the background in OpenCode with full permissions. Say briefly that it's handed off and keep talking; its result will arrive as news. Use parent_status if ${userName} asks how it's going.`;
      },
    },
    {
      name: 'show_ui',
      description: 'Show anything on the user screen in an animated overlay card beside Jarvis: a plan, a progress note, a result, a list. Give title, optional status, text, lines, progress (0-1), tone (now/ok/bad), and seconds to stay (or done to fade after a moment). Use when a live visual is better than only speaking.',
      parameters: z.object({
        title: z.string().min(1).max(60), status: z.string().max(30).optional(), text: z.string().max(500).optional(), lines: z.array(z.string().max(160)).max(8).optional(),
        progress: z.number().min(0).max(1).optional(), tone: z.enum(['now', 'ok', 'bad']).optional(), seconds: z.number().min(1).max(3600).optional(), done: z.boolean().optional(),
      }),
      execute: async (args) => { onCard(args); return `Shown: ${args.title}.`; },
    },
    {
      name: 'parent_status',
      description: 'Parent agent jobs (delegate_opencode): with no id, every job and where it got to; with an id, its latest activity and, when finished, what it reported.',
      parameters: z.object({ id: z.string().max(20).optional() }),
      execute: async ({ id }) => {
        if (!id) {
          if (!jobs.size) return 'No parent jobs yet.';
          return [...jobs.values()].map((j) => `- ${j.id}: ${j.status} after ${age(j)} — "${clip(j.task, 90)}" in ${j.dir}${j.session ? ` (session ${j.session})` : ''}${j.status === 'running' && j.tail.length ? `; latest: ${j.tail.at(-1)}` : ''}${j.error ? `; ${j.error}` : ''}`).join('\n') + `\nDefaults: model ${modelDefault() || '(OpenCode default)'}${agentDefault() ? `, agent ${agentDefault()}` : ''}; binary ${resolveBin()}.`;
        }
        const j = get(id);
        if (!j) throw new Error(`No parent job ${id}. parent_status with no id lists them.`);
        return `${j.id} (${j.status}, ${age(j)}): "${clip(j.task, 200)}"\nin ${j.dir}${j.session ? `\nsession: ${j.session}` : ''}${j.error ? `\nerror: ${j.error}` : ''}${j.result ? `\nresult: ${j.result}` : ''}\nlatest activity:\n${j.tail.slice(-10).join('\n') || '(nothing yet)'}`;
      },
    },
    {
      name: 'parent_cancel',
      description: 'Stop a running parent agent job (delegate_opencode). What it changed so far stays changed.',
      parameters: z.object({ id: z.string().min(1).max(20) }),
      execute: async ({ id }) => { if (!stop(id)) throw new Error(`${id} isn't running.`); return `Stopping ${id}.`; },
    },
    {
      name: 'parent_models',
      description: 'Models the parent agent (OpenCode) can run on, one "provider/model" per line, optionally filtered to one provider. Use it when they ask to change the parent model, then pass the chosen one (with variant for a #variant) to delegate_opencode.',
      parameters: z.object({ provider: z.string().max(80).optional() }),
      execute: async ({ provider }) => {
        const out = await listCli(['models', ...(provider ? [String(provider)] : [])], defaultDir());
        const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
        if (!lines.length) return 'OpenCode listed no models. It may need a provider signed in (opencode auth) — tell them briefly.';
        return `${lines.length} model(s)${provider ? ` for ${provider}` : ''}:\n${lines.slice(0, 150).join('\n')}${lines.length > 150 ? `\n… and ${lines.length - 150} more (name a provider to narrow it).` : ''}`;
      },
    },
    {
      name: 'parent_agents',
      description: 'Agents the parent agent (OpenCode) can run as: the built-ins plus any defined in OpenCode config or a project .opencode/agent folder. Pass one to delegate_opencode as agent.',
      parameters: z.object({ directory: z.string().max(500).optional() }),
      execute: async ({ directory }) => {
        const base = directory ? expandDir(String(directory), home) : defaultDir();
        return `Parent agents: ${agentNamesSync(base).join(', ')}. Built-ins: build, plan (primary), general, explore (subagents); the rest come from OpenCode config or project .opencode/agent files.`;
      },
    },
    {
      name: 'parent_sessions',
      description: 'Recent OpenCode sessions in a project folder (session list), newest first, with their ids — pass an id to delegate_opencode session to continue one. directory: the project folder (default: their working folder).',
      parameters: z.object({ directory: z.string().max(500).optional() }),
      execute: async ({ directory }) => {
        const dir = directory ? expandDir(String(directory), home) : defaultDir();
        const st = await fs.promises.stat(dir).catch(() => null);
        if (!st?.isDirectory()) throw new Error(`There's no folder at ${dir}.`);
        const out = await listCli(['session', 'list'], dir);
        const lines = out.split('\n').filter((l) => l.trim());
        return lines.length ? clip(lines.slice(0, 40).join('\n'), 6000) : 'No sessions listed for that folder.';
      },
    },
  ];

  return {
    tools,
    get: (id) => (get(id) ? view(get(id)) : null),
    list: () => [...jobs.values()].map(view),
    jobsPanel: () => [...jobs.values()].map((j) => ({ ...view(j), tail: j.tail.slice(-6) })),
    agentNames: () => agentNamesSync(defaultDir()),
    refreshModels,
    modelsCache: () => modelsCache || [],
    cancelJob: stop,
    clearJob,
    clearFinished,
    followUp,
    startJob: start,
    stopAll: () => { for (const j of jobs.values()) if (j.status === 'running') { j.cancelled = true; killTree(j.child); finish(j, null); } },
  };
}
