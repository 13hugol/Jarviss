// Conversation logs: every conversation in full (user words, Jarvis replies, tool calls and outcomes,
// timestamped) in daily .jsonl + readable .md files beside the activity log, on by default, panel-toggleable.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
const panel = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');
assert.match(side, /function recordConversation\(entry, md\) \{/, 'conversation recorder exists');
assert.match(side, /conversations-\$\{day\}\.jsonl/, 'daily jsonl conversation log');
assert.match(side, /conversations-\$\{day\}\.md/, 'daily readable md transcript');
assert.match(side, /conversationLog: true,/, 'on by default');
assert.match(side, /if \(config\.conversationLog === false\) return;/, 'the panel toggle turns it off');
assert.match(side, /recordConversation\(\{ kind: 'turn', mode: 'classic', role: 'user', text: turnWords \}/, 'classic user turns recorded word for word');
assert.match(side, /recordConversation\(\{ kind: 'turn', mode: 'classic', role: 'jarvis', text: seg \}/, 'classic replies recorded per segment');
assert.match(side, /recordConversation\(\{ kind: 'tool', mode: 'classic'/, 'tool calls recorded with args');
assert.match(side, /recordConversation\(\{ kind: 'tool_result', mode: 'classic'/, 'tool outcomes recorded');
assert.match(side, /recordLiveConversation\(messages, why\)/, 'live calls recorded from their transcript');
assert.match(side, /mode: 'live', role: 'user'/, 'live user words recorded');
assert.match(panel, /Save conversation logs/, 'panel toggle present');
assert.match(panel, /act\('convlog'\)/, 'panel toggle wired to convlog');
assert.match(side, /id === 'convlog'\)/, 'convlog menu action handled');
console.log('convlog tests: passed');
