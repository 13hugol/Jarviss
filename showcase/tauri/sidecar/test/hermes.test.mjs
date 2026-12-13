// The self-improving harness (hermes.mjs): episodes recorded per turn, a reflection every N turns distils
// lessons into memory facts and skills through the same stores the memory/skill passes use, proposals can be
// gated behind hermes_apply, and the curator archives stale agent-taught skills. The model call and stores
// are fakes here; the cadence, parsing, gating and archiving are the real code. Run: npm test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHermes } from '../hermes.mjs';

const src = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));
const until = async (fn, ms = 3000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };

const setup = (opts = {}) => {
  let mem = {};
  const saved = [], facts = [], archived = [];
  let clock = opts.clock ?? 1_700_000_000_000;
  const hermes = createHermes({
    enabled: () => opts.on !== false,
    approve: () => !!opts.approve,
    everyTurns: () => opts.every ?? 3,
    complete: opts.complete || (async () => JSON.stringify({ facts: ['likes tea'], skills: [{ name: 'Tea Flow', description: 'make tea', steps: '1. boil water\n2. steep' }] })),
    userName: 'Sam',
    now: () => clock,
    loadState: async () => mem,
    saveState: async (s) => { mem = JSON.parse(JSON.stringify(s)); },
    saveSkillImpl: async (sk) => { saved.push(sk); return { slug: 'tea-flow', created: true }; },
    listSkillsImpl: () => opts.skills || [],
    listFactsImpl: () => [],
    addFactImpl: async (f) => { facts.push(f); },
    archiveSkillImpl: async (slug) => { archived.push(slug); },
    log: () => {},
  });
  return { hermes, saved, facts, archived, tools: Object.fromEntries(hermes.tools.map((t) => [t.name, t])), setClock: (t) => { clock = t; }, getClock: () => clock };
};

{ // Cadence: every N turns a reflection runs and lands one fact + one skill.
  const { hermes, saved, facts } = setup();
  hermes.recordTool({ name: 'web_search', ok: true });
  hermes.recordTurn({ mode: 'classic' }); hermes.recordTurn({ mode: 'classic' });
  await tick();
  assert.equal(saved.length, 0, 'nothing before the cadence turn');
  hermes.recordTurn({ mode: 'classic' });
  await until(() => saved.length === 1);
  assert.match(saved[0].name, /Tea Flow/);
  assert.deepEqual(facts, ['likes tea']);
  assert.match(hermes.statusText(), /1 reflections, 1 skills learned/);
}

{ // Approval gate: reflection stages a proposal; hermes_apply lands it.
  const { hermes, saved, tools } = setup({ approve: true });
  const r = await hermes.reflect('manual');
  assert.ok(r.staged, 'staged instead of applied');
  assert.equal(saved.length, 0);
  assert.match(await tools.hermes_status.execute({}), /proposal\(s\) waiting/);
  assert.match(await tools.hermes_apply.execute({ id: r.staged }), /Applied/);
  assert.equal(saved.length, 1);
}

{ // A reply with no usable JSON is a no-op, never a throw; manual reflect while off refuses in tool words.
  const { hermes, saved } = setup({ complete: async () => 'no json here' });
  const r = await hermes.reflect('manual');
  assert.equal(r.noop, true);
  assert.equal(saved.length, 0);
  const off = setup({ on: false });
  await assert.rejects(off.tools.hermes_reflect.execute({}), /harness is off/);
  off.hermes.recordTurn({ mode: 'classic' });
  await tick();
  assert.equal(off.saved.length, 0);
}

{ // Curator: a month-unused own skill is archived (moved), a read-only second-brain skill never is.
  const t0 = 1_700_000_000_000;
  const { hermes, archived, setClock } = setup({
    clock: t0,
    skills: [
      { slug: 'old-skill', readonly: false, updatedAt: t0 },
      { slug: 'brain-skill', readonly: true, updatedAt: t0 },
      { slug: 'fresh-skill', readonly: false, updatedAt: t0 + 31 * 86_400_000 },
    ],
  });
  hermes.recordSkillUse('old-skill');
  await tick();
  setClock(t0 + 31 * 86_400_000);
  const r = await hermes.curate();
  assert.deepEqual(archived, ['old-skill']);
  assert.equal(r.archived, 1);
}

// Wiring: off by default, created in sidekick with the one-shot path, fed from the tool guard and Live end,
// toggle in the panel.
const side = src('../sidekick.mjs'), panel = src('../../../panel/panel.js');
assert.match(side, /hermesHarness: false/, 'off by default');
assert.match(side, /createHermes\(/);
assert.match(side, /hermes\.recordTool\(/, 'episodes come from the tool guard');
assert.match(side, /hermes\.recordTurn\(\{ mode: 'live'/, 'Live calls record a turn at hang-up');
assert.match(side, /id === 'hermesself'/);
assert.match(panel, /Self-improving harness/);
console.log('hermes tests: passed');
