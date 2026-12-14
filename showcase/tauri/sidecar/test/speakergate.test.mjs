// Speaker-gate wiring: off by default, the gate state always reaches the voice helper (so turning it off in
// the panel really turns it off without a restart), and the model provisioning is hash-pinned. The gate
// itself (embeddings, enrollment, cosine) is covered by the Rust tests in voice-win/src/speaker.rs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const side = src('../sidekick.mjs'), panel = src('../../../panel/panel.js');
assert.match(side, /speakerGate: false/, 'off by default');
assert.match(side, /speaker: \{ on: !!config\.speakerGate,/, 'the helper always hears the gate state, on or off');
assert.match(side, /wespeaker-resnet34-lm\.onnx/);
assert.match(side, /3955447b0499dc9e0a4541a895df08b03c69098eba4e56c02b5603e9f7f4fcbb/, 'model download is hash-pinned');
assert.match(side, /ensureSpeakerModel/);
assert.match(side, /id === 'speakergate'/);
assert.match(panel, /Voice match only/);
assert.match(panel, /act\('speakergate'\)/);
assert.match(side, /parentJobs: parent\.jobsPanel\(\)/, 'panel state carries parent jobs');
assert.match(side, /parentcancel:/);
assert.match(side, /parentnew:/);
assert.match(panel, /Parent jobs/);
assert.match(panel, /New parent job/);
assert.match(panel, /parentfollow:/);
assert.ok(!/list: 'pj-/.test(panel), 'no read-only list prop through el() (it throws in strict mode and blanks the page)');
assert.match(panel, /setAttribute\('list', 'pj-models'\)/);
console.log('speaker gate wiring tests: passed');
