// The self-improving harness (hermes.mjs), after Nous Research's Hermes Agent: a closed learning loop on top of
// Jarvis's existing memory pass and skill pass. Episodes (tool outcomes per turn) are recorded as they happen;
// every N turns a background reflection replays the recent ones and distils lessons into durable facts
// (memory, capped) and reusable procedures (skills, through saveSkill's safety checks and caps) — lessons,
// not logs: a rule plus why, stated once. A curator pass (weekly at most, like Hermes) archives agent-taught
// skills that went unused for a month (moved, never deleted; the second brain's read-only skills are never
// touched). With write approval on, reflection only stages proposals until hermes_apply lands them.
// Off unless switched on in Settings: reflections spend model calls (~one small call per cadence).
import fs from 'node:fs/promises';
import path from 'node:path';
import { listFacts, addFact, DIR } from './store.mjs';
import { listSkills, saveSkill, skillIndex, SKILLS_DIR } from './skills.mjs';
import { z } from 'zod';

export const HERMES_SYSTEM = 'You are the reflection pass of a self-improving assistant. Read recent work episodes (tools used, what worked or failed), the current memory facts and the skill index. Decide what is worth keeping for future sessions: durable facts about the user, projects and environment, and reusable procedures learned from doing. Output ONLY a JSON object: {"facts": ["short durable fact", ...], "skills": [{"name": "short skill name", "description": "when to use it, one line", "steps": "the procedure in order, with the pitfalls that cost time"}]}. Rules: lessons, not logs — each skill is a general rule with one clause of why, attached to the step it affects; no incident narration, dates, quotes or secrets; at most 3 skills and 5 facts; empty arrays when nothing is worth keeping. Output nothing but the JSON.';

const DIR_H = path.join(DIR, 'harness');
const STATE = path.join(DIR_H, 'state.json');
const EPISODES = path.join(DIR_H, 'episodes.jsonl');
const DAY = 86_400_000;
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

const defaultLoadState = async () => { try { return JSON.parse(await fs.readFile(STATE, 'utf8')); } catch { return {}; } };
const defaultSaveState = async (s) => { await fs.mkdir(DIR_H, { recursive: true }); await fs.writeFile(STATE, JSON.stringify(s, null, 2)); };
const defaultArchiveSkill = async (slug, stamp) => {
  const to = path.join(SKILLS_DIR, '.archived', `${slug}-${stamp}`);
  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.rename(path.join(SKILLS_DIR, slug), to);
};

function parsePlan(text) {
  const a = String(text ?? '').indexOf('{'), b = String(text ?? '').lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    const j = JSON.parse(String(text).slice(a, b + 1));
    const facts = (Array.isArray(j.facts) ? j.facts : []).filter((f) => typeof f === 'string' && f.trim()).slice(0, 5).map((f) => f.trim());
    const skills = (Array.isArray(j.skills) ? j.skills : []).filter((s) => s && typeof s === 'object' && s.name && s.steps).slice(0, 3)
      .map((s) => ({ name: String(s.name), description: String(s.description ?? ''), steps: String(s.steps) }));
    return { facts, skills };
  } catch { return null; }
}

export function createHermes({ enabled = () => false, approve = () => false, everyTurns = () => 10, complete, userName = 'the user', log = () => {}, now = Date.now, loadState = defaultLoadState, saveState = defaultSaveState, saveSkillImpl = saveSkill, listSkillsImpl = listSkills, listFactsImpl = listFacts, addFactImpl = addFact, archiveSkillImpl = defaultArchiveSkill, readEpisodes = null } = {}) {
  let state = null, batch = [], reflecting = false, curating = false, queue = Promise.resolve();
  const later = (fn) => { queue = queue.then(fn, fn); return queue; };
  const load = async () => { if (!state) state = { turns: 0, outcomes: 0, reflections: 0, learned: 0, archived: 0, lastReflectionAt: 0, lastCuratorAt: 0, usage: {}, proposals: [], ...(await loadState().catch(() => ({}))) }; return state; };
  const save = async () => { await saveState(state); }; // direct, not queued: queue fns already inside later() must not await themselves
  const episodesOf = async () => {
    if (readEpisodes) return readEpisodes();
    try {
      const lines = (await fs.readFile(EPISODES, 'utf8')).trim().split('\n').filter(Boolean).slice(-30);
      return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  };
  const flushBatch = async (meta) => {
    if (!batch.length && !meta) return;
    const ep = { at: now(), mode: meta?.mode || 'classic', why: meta?.why || null, tools: batch };
    batch = [];
    try { await fs.mkdir(DIR_H, { recursive: true }); await fs.appendFile(EPISODES, JSON.stringify(ep) + '\n'); } catch {}
  };

  async function applyPlan(plan) {
    let facts = 0, skills = 0;
    for (const f of plan.facts) { try { await addFactImpl(clip(f, 300)); facts++; } catch {} }
    for (const sk of plan.skills) { try { await saveSkillImpl(sk); skills++; } catch {} }
    const st = await load();
    st.learned += skills;
    await save();
    return { facts, skills };
  }

  async function reflect(reason = 'cadence') {
    if (!enabled() || reflecting || !complete) return { skipped: true };
    reflecting = true;
    try {
      const st = await load();
      const episodes = await episodesOf();
      const skills = listSkillsImpl();
      const prompt = `User: ${userName}\nRecent episodes (tool outcomes):\n${JSON.stringify(episodes).slice(0, 9000)}\n\nCurrent memory facts:\n${JSON.stringify(listFactsImpl().slice(0, 60)).slice(0, 3000)}\n\nSkill index:\n${skillIndex(skills)}\n\nWhat should be saved or updated from this work?`;
      const text = await complete(prompt);
      const plan = parsePlan(text);
      if (!plan || (!plan.facts.length && !plan.skills.length)) { log('harness', { event: 'reflect_noop', reason }); return { noop: true }; }
      if (approve()) {
        const id = `p${st.proposals.length + 1}-${Math.floor(now() / 1000)}`;
        st.proposals.push({ id, at: now(), reason, facts: plan.facts, skills: plan.skills });
        st.proposals = st.proposals.slice(-10);
        await save();
        log('harness', { event: 'reflect_staged', id, facts: plan.facts.length, skills: plan.skills.length });
        return { staged: id };
      }
      const done = await applyPlan(plan);
      st.reflections++; st.lastReflectionAt = now();
      await save();
      log('harness', { event: 'reflect_applied', reason, facts: done.facts, skills: done.skills });
      return done;
    } catch (e) {
      log('harness_failed', { reason, error: clip(e?.message || e, 200) });
      return { failed: true };
    } finally { reflecting = false; }
  }

  async function curate() {
    if (!enabled() || curating) return { skipped: true };
    curating = true;
    try {
      const st = await load();
      const t = now(), stamp = new Date(t).toISOString().slice(0, 10);
      let archived = 0;
      for (const s of listSkillsImpl()) {
        if (s.readonly) continue;
        const u = st.usage[s.slug] || {};
        const lastUsed = u.lastUsedAt || 0;
        const created = u.createdAt || s.updatedAt || 0;
        const unusedTooLong = (lastUsed && t - lastUsed > 30 * DAY && t - created > 7 * DAY) || (!lastUsed && created && t - created > 30 * DAY);
        if (!unusedTooLong) continue;
        try { await archiveSkillImpl(s.slug, stamp); archived++; log('harness', { event: 'skill_archived', slug: s.slug }); } catch {}
      }
      st.archived += archived; st.lastCuratorAt = t;
      await save();
      if (archived) log('harness', { event: 'curator_done', archived });
      return { archived };
    } finally { curating = false; }
  }

  const tools = [
    {
      name: 'hermes_status',
      description: 'The self-improving harness: episodes recorded, reflections run, skills learned or archived, pending proposals. With an id, one staged proposal in detail.',
      parameters: z.object({ id: z.string().max(40).optional() }),
      execute: async ({ id }) => {
        const st = await load();
        if (id) {
          const p = st.proposals.find((x) => x.id === id);
          if (!p) throw new Error(`No staged proposal ${id}. hermes_status with no id lists the counts.`);
          return `${p.id} (staged ${new Date(p.at).toISOString()}):\n${JSON.stringify(p, null, 2).slice(0, 3000)}`;
        }
        return statusText();
      },
    },
    {
      name: 'hermes_reflect',
      description: 'Run a reflection pass now: distil lessons from recent episodes into memory facts and skills (staged instead, when write approval is on).',
      parameters: z.object({}),
      execute: async () => {
        if (!enabled()) throw new Error('The self-improving harness is off. Tell ' + userName + ' briefly (Settings → Speaking → Self-improving harness) and carry on without it.');
        const r = await reflect('manual');
        return r.staged ? `Reflection staged proposal ${r.staged}; say so briefly and that it waits for hermes_apply.`
          : r.noop ? 'Reflection ran: nothing worth saving this time. You may say so in one short clause or not at all.'
          : r.skipped ? 'Reflection is already running.'
          : `Reflection done: ${r.facts || 0} fact(s) and ${r.skills || 0} skill(s) saved.`;
      },
    },
    {
      name: 'hermes_apply',
      description: 'Apply a staged self-improvement proposal (from hermes_status) — only when the user has approved it.',
      parameters: z.object({ id: z.string().min(1).max(40) }),
      execute: async ({ id }) => {
        const st = await load();
        const i = st.proposals.findIndex((p) => p.id === id);
        if (i < 0) throw new Error(`No staged proposal ${id}.`);
        const [p] = st.proposals.splice(i, 1);
        const done = await applyPlan(p);
        st.reflections++; st.lastReflectionAt = now();
        await save();
        log('harness', { event: 'proposal_applied', id, facts: done.facts, skills: done.skills });
        return `Applied ${id}: ${done.facts} fact(s), ${done.skills} skill(s).`;
      },
    },
  ];

  function statusTextSync(st) {
    const top = Object.entries(st.usage || {}).sort((a, b) => (b[1].uses || 0) - (a[1].uses || 0)).slice(0, 3).map(([s, u]) => `${s}×${u.uses || 0}`).join(', ');
    return `Self-improving harness ${enabled() ? 'on' : 'off'}: ${st.turns || 0} turns, ${st.reflections || 0} reflections, ${st.learned || 0} skills learned, ${st.archived || 0} archived${st.lastReflectionAt ? `, last reflection ${new Date(st.lastReflectionAt).toISOString().slice(0, 10)}` : ''}${st.proposals?.length ? `, ${st.proposals.length} proposal(s) waiting (hermes_apply)` : ''}${top ? `; most used: ${top}` : ''}.`;
  }
  function statusText() { return state ? statusTextSync(state) : `Self-improving harness ${enabled() ? 'on' : 'off'}: not started yet.`; }

  return {
    tools,
    statusText,
    reflect,
    curate,
    recordTool({ name, ok, reason }) {
      if (!enabled()) return;
      batch.push({ name: String(name), ok: !!ok, ...(reason ? { reason: String(reason).slice(0, 40) } : {}) });
      if (batch.length > 200) batch.splice(0, batch.length - 200);
      later(async () => { const st = await load(); st.outcomes = (st.outcomes || 0) + 1; await save(); }).catch(() => {});
    },
    recordSkillUse(slug) {
      if (!slug) return;
      later(async () => {
        const st = await load();
        const u = (st.usage[slug] ||= { uses: 0, lastUsedAt: 0, createdAt: now() });
        u.uses++; u.lastUsedAt = now();
        await save();
      }).catch(() => {});
    },
    recordTurn(meta = {}) {
      if (!enabled()) return;
      later(async () => {
        const st = await load();
        st.turns++;
        await flushBatch(meta);
        await save();
        const every = Math.max(1, everyTurns() || 10);
        if (st.turns % every === 0) reflect('cadence');
        if (!st.lastCuratorAt || now() - st.lastCuratorAt > 7 * DAY) curate();
      }).catch(() => {});
    },
    async stopAll() { try { await queue; } catch {} },
  };
}
