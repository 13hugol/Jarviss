// Subagent tool completeness: background agents (agentrun.mjs) get the same added tool families as the main
// brain — the OpenCode parent delegate (gated by the same toggle, results back as news), read-only Hermes
// status (reflection itself stays in the main process, as in Hermes), and stealth auto-approval — with the
// gate states snapshotted at dispatch. Read as text, like stealth.test.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const run = src('../agentrun.mjs'), agents = src('../agents.mjs'), side = src('../sidekick.mjs');
assert.match(run, /createParent\(/, 'subagents can delegate to the OpenCode parent');
assert.match(run, /parent_news/, 'parent results come back as news');
assert.match(run, /subParent\.tools/, 'parent tools join the subagent toolset (guarded like the rest)');
assert.match(run, /createHermes\(\{\s*enabled: \(\) => false/, 'Hermes reflection stays main-process; status is read-only here');
assert.match(run, /subParent\?\.stopAll\(\)/, 'parent jobs stop when the agent ends');
assert.match(run, /a\.stealthMode \? Promise\.resolve\('yes'\)/, 'stealth subagents skip approval windows');
assert.match(agents, /parentOn: !!config\.parentOn\?\.\(\)/, 'gate states snapshot at dispatch');
assert.match(agents, /m\.t === 'parent_news'/);
assert.match(side, /parentNews: \(text\) =>/);
assert.match(side, /parentOn: \(\) => !!config\.opencodeParent/);
console.log('subagent tools wiring tests: passed');
