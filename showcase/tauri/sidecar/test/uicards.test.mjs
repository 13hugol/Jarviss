// Animated overlay cards: the generic notice card is a UI-side canvas card (agent-cards.js + host.js), and the
// sidecar's show_ui tool plus parent-job lifecycle feed it. Wiring is read as text, like other UI tests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const cards = read('../../../jarvis/agent-cards.js'), host = read('../../../jarvis/host.js');
const parent = read('../parent.mjs'), side = read('../sidekick.mjs');
assert.match(cards, /class Notice extends Card/, 'generic animated card reuses the Card spring/open/poof system');
assert.match(cards, /notice: \(e\) => \{ keep\(\); notice\.set\(e \|\| \{\}, k\); \}/, 'exposed on the agent cards API');
assert.match(cards, /title.*status.*text.*lines.*progress.*result/, 'flexible content: show anything');
assert.match(host, /case 'notice': a\.cards\?\.notice\(e\); break;/, 'overlay dispatch');
assert.match(parent, /name: 'show_ui'/, 'model can show arbitrary UI');
assert.match(parent, /onCard\(\{ title: `Parent \$\{id\}`/, 'job start shows a card');
assert.match(parent, /done: true/, 'job finish closes the card');
assert.match(side, /onCard: \(e\) => ui\(\{ kind: 'agent', e: \{ type: 'notice', \.\.\.e \} \}\)/, 'sidecar emits notice events');
console.log('ui cards wiring tests: passed');
