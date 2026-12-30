// The Live brain: Jarvis's own prompt and tools inside a Gemini Live call. A fake Live transport plays Gemini's side;
// the tools are the real ones from tools.mjs, so Allow, allowActions and skipAllow are the real gates. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { createTools } from '../tools.mjs';
import { createLiveBrain, DUPLEX_GUIDANCE, isUnconfirmedClaim, liveDeclarations, schedulingFor, stripClassicVoiceCueGuidance } from '../livebrain.mjs';
import { SLOW_TOOLS } from '../tools.mjs';

const noop = async () => {};
const base = { allowActions: () => true, ui: () => {}, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test' };

// Gemini's side of the socket, in the SDK's shape: connect({model, config, callbacks}) → session.
const fakeTransport = () => {
  const calls = [];
  const connect = async (params) => {
    const sent = [];
    const s = {
      params, sent,
      sendRealtimeInput: (m) => sent.push({ realtime: m }),
      sendClientContent: (m) => sent.push({ content: m }),
      sendToolResponse: (m) => sent.push({ tool: m }),
      close: () => {},
      server: (msg) => params.callbacks.onmessage(msg),
    };
    calls.push(s);
    return s;
  };
  return { connect, calls };
};
const until = async (fn, ms = 2000) => {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); }
};
const responses = (s) => s.sent.filter((m) => m.tool).flatMap((m) => m.tool.functionResponses);
const callTool = (s, id, name, args) => s.server({ toolCall: { functionCalls: [{ id, name, args }] } });
const setup = ({ tools, system = () => 'You are Jarvis.', ...more } = {}) => {
  const t = fakeTransport();
  const out = [];
  const brain = createLiveBrain({ connect: t.connect, emit: (e) => out.push(e), key: 'k', tools, system, ...more });
  return { t, out, brain };
};
const tmp = () => fs.mkdtempSync(path.join(process.env.USERPROFILE || process.env.HOME || os.tmpdir(), 'livebrain-'));

{ // Every tool becomes one Live function declaration (JSON Schema, no zod); OG defaults async, legacy mode marks slow tools.
  const { tools } = createTools({ ...base, ask: async () => null });
  const [{ functionDeclarations: decls }] = liveDeclarations(tools);
  assert.deepEqual(decls.map((d) => d.name), tools.map((t) => t.name));
  const read = decls.find((d) => d.name === 'read_file');
  assert.equal(read.parametersJsonSchema.type, 'object');
  assert.deepEqual(read.parametersJsonSchema.required, ['path']);
  assert.ok(read.description.startsWith('Read a text file.'));
  assert.ok(decls.every((d) => d.behavior === 'NON_BLOCKING'));
  assert.ok(!JSON.stringify(decls).includes('propertyNames'), 'no propertyNames anywhere in Live declarations (Gemini 400s on it)');
  const [{ functionDeclarations: legacy }] = liveDeclarations(tools, { allNonBlocking: false });
  assert.equal(legacy.find((d) => d.name === 'web_search').behavior, 'NON_BLOCKING');
  assert.equal(legacy.find((d) => d.name === 'read_file').behavior, undefined);
  JSON.stringify(decls); // plain data, sendable as is
  assert.ok(SLOW_TOOLS.has('take_screenshot'));
}

{ // The call opens with Jarvis's own context plus the spoken-reply guidance, and with every tool declared.
  const { tools } = createTools({ ...base, ask: async () => null });
  const { t, brain } = setup({ tools, system: () => 'You are Jarvis. Memory: likes tea.' });
  await brain.start();
  const { config } = t.calls[0].params;
  assert.ok(config.systemInstruction.startsWith('You are Jarvis. Memory: likes tea.'));
  assert.ok(config.systemInstruction.includes('You are Jarvis. Memory: likes tea.'));
  assert.match(config.systemInstruction, /Use an available tool whenever it can carry out their request/);
  assert.match(config.systemInstruction, /clearly say "Jarvis" to address you/);
  assert.match(config.systemInstruction, /If they say not to talk, don't speak or confirm/);
  assert.match(config.systemInstruction, /out loud/i);
  assert.equal(config.tools[0].functionDeclarations.length, tools.length);
  brain.stop();
}

{ // OG Extended Thinking keeps non-blocking tools and schedules each tool result.
  const tools = [
    { name: 'lookup', description: 'Look something up.', parameters: z.object({}), execute: async () => 'Found it.' },
    { name: 'draw', description: 'Draw on screen.', parameters: z.object({}), execute: async () => 'Drawn.' },
  ];
  const { t, brain } = setup({ tools, model: 'gemini-3.8-live-extended-thinking' });
  await brain.start();
  const s = t.calls[0];
  const declarations = s.params.config.tools[0].functionDeclarations;
  assert.ok(declarations.every((d) => d.behavior === 'NON_BLOCKING'));
  assert.equal(schedulingFor('lookup'), 'WHEN_IDLE');
  assert.equal(schedulingFor('draw'), 'INTERRUPT');
  callTool(s, 'lookup-1', 'lookup', {});
  await until(() => responses(s).length === 1);
  assert.equal(responses(s)[0].scheduling, 'WHEN_IDLE');
  callTool(s, 'draw-1', 'draw', {});
  await until(() => responses(s).length === 2);
  assert.equal(responses(s)[1].scheduling, 'INTERRUPT');
  brain.stop();
}

{ // Gemini 4 Live thinking levels: the default (MINIMAL) keeps tool scheduling; LOW..HIGH add background
  // reasoning (thought summaries when asked) with NON_BLOCKING tools and no scheduling, as the API requires there.
  const tools = [{ name: 'web_search', description: 'Search the web.', parameters: z.object({ query: z.string() }), execute: async () => 'Found it.' }];
  const hi = setup({ tools, thinking: { level: 'high', summaries: true } });
  await hi.brain.start();
  const hs = hi.t.calls[0];
  assert.deepEqual(hs.params.config.thinkingConfig, { thinkingLevel: 'high', includeThoughts: true });
  assert.ok(hs.params.config.tools[0].functionDeclarations.every((d) => d.behavior === 'NON_BLOCKING'));
  callTool(hs, 'web-search-high', 'web_search', { query: 'Gemini Live docs' });
  await until(() => responses(hs).length === 1);
  assert.equal(responses(hs)[0].scheduling, undefined, 'no function-response scheduling above MINIMAL on Gemini 4 Live');
  hi.brain.stop();

  const lo = setup({ tools });
  await lo.brain.start();
  const ls = lo.t.calls[0];
  assert.equal(ls.params.config.thinkingConfig, undefined, 'the default (MINIMAL) sends no thinkingConfig');
  callTool(ls, 'web-search-minimal', 'web_search', { query: 'Gemini Live docs' });
  await until(() => responses(ls).length === 1);
  assert.equal(responses(ls)[0].scheduling, 'WHEN_IDLE', 'the default/MINIMAL mode supports tool response scheduling');
  lo.brain.stop();
}

{ // Native-audio Live must not inherit Classic TTS's [happy] labels, which Live would speak aloud.
  const classic = 'You talk out loud.\nYour voice carries feeling: start with [happy]. Moods: happy, sad.\nKeep this rule.';
  assert.equal(stripClassicVoiceCueGuidance(classic), 'You talk out loud.\nKeep this rule.');
  const { tools } = createTools({ ...base, ask: async () => null });
  const { t, brain } = setup({ tools, system: () => classic });
  await brain.start();
  const { systemInstruction } = t.calls[0].params.config;
  assert.match(systemInstruction, /You talk out loud/);
  assert.match(systemInstruction, /Keep this rule/);
  assert.doesNotMatch(systemInstruction, /Your voice carries feeling|Moods: happy, sad|start with \[happy\]/);
  assert.match(systemInstruction, /spoken emotion labels such as "happy" and "sad"/);
  brain.stop();
}

{ // Her reply follows the language they speak (English when unsure), so an English call never gets a Spanish or Chinese reply.
  const { tools } = createTools({ ...base, ask: async () => null });
  const { t, brain } = setup({ tools, voice: 'Charon' });
  await brain.start();
  const { config } = t.calls[0].params;
  assert.match(config.systemInstruction, /reply in the language they're speaking/i);
  assert.match(config.systemInstruction, /not sure, use English/i);
  assert.match(config.systemInstruction, /keep that one language for the whole call/i);
  assert.match(config.systemInstruction, /never switch because a bit of audio was unclear/i);
  assert.match(config.systemInstruction, /only when they clearly switch themselves/i);
  assert.doesNotMatch(config.systemInstruction, /set their language/i, "'auto' (the default) pins no language");
  assert.equal(config.speechConfig.languageCode, undefined, "'auto': no language code");
  brain.stop();
}

{ // A chosen speech language (Voice settings) is named in the prompt, read on every connect; the voice is untouched.
  // Native-audio Live models pick their language from the conversation and the system instruction (Live API guide), so
  // no speechConfig.languageCode is sent.
  const { tools } = createTools({ ...base, ask: async () => null });
  let lang = 'ar-SA';
  const { t, brain } = setup({ tools, voice: 'Charon', speechLang: () => lang });
  await brain.start();
  let { config } = t.calls[0].params;
  assert.match(config.systemInstruction, /set their language to Arabic \(Saudi Arabia\)/);
  assert.equal(config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Charon');
  assert.equal(config.speechConfig.languageCode, undefined);
  brain.stop();
  lang = 'auto';
  await brain.start();
  ({ config } = t.calls[1].params);
  assert.doesNotMatch(config.systemInstruction, /set their language/i, 'back to auto: read again on the next connect');
  brain.stop();
}

{ // A tool call runs the real tool and the answer goes back under the same call id.
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'note.txt'), 'buy milk');
  const { tools } = createTools({ ...base, ask: async () => null, workdir: dir });
  const { t, out, brain } = setup({ tools });
  await brain.start();
  const s = t.calls[0];
  callTool(s, 'c1', 'read_file', { path: path.join(dir, 'note.txt') });
  await until(() => responses(s).length);
  assert.deepEqual(responses(s), [{ id: 'c1', name: 'read_file', response: { output: 'buy milk' } }]);
  callTool(s, 'c2', 'nope', {});
  await until(() => responses(s).length === 2);
  assert.equal(responses(s)[1].id, 'c2');
  assert.match(responses(s)[1].response.error, /nope/);
  assert.ok(out.some((e) => e.type === 'tool' && e.name === 'read_file'), 'the caller hears which tool ran');
  brain.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}

// A risky tool (run_command with rm, an ASK step) raises the same Allow prompt as in Classic: Allow runs it, a no
// refuses it and tells Gemini so; with skipAllow on, it runs without asking.
for (const { skipAllow, answer, runs, asks } of [
  { skipAllow: false, answer: 'Allow', runs: true, asks: 1 },
  { skipAllow: false, answer: null, runs: false, asks: 1 },
  { skipAllow: true, answer: null, runs: true, asks: 0 },
]) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'x.txt'), 'hi');
  const asked = [];
  const { tools } = createTools({ ...base, workdir: dir, skipAllow: () => skipAllow, ask: async (o) => { asked.push(o.placeholder); return answer; } });
  const { t, brain } = setup({ tools });
  await brain.start();
  const s = t.calls[0];
  callTool(s, 'rm1', 'run_command', { command: process.platform === 'win32' ? 'del /q x.txt' : 'rm -f x.txt' });
  await until(() => responses(s).length);
  const [r] = responses(s);
  assert.equal(r.id, 'rm1');
  assert.equal(asked.length, asks, `skipAllow ${skipAllow}: Allow asked ${asks}×`);
  assert.equal(!fs.existsSync(path.join(dir, 'x.txt')), runs, `answer ${answer}: ran ${runs}`);
  if (!runs) assert.match(r.response.error, /said no/);
  brain.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}

{ // A call Gemini cancels (they cut in) is aborted, and no answer is sent for it.
  let seen = null;
  const slowTool = { name: 'web_fetch', description: 'Fetch a page.', parameters: z.object({ url: z.string() }),
    execute: (args, { signal }) => new Promise((_, rej) => { seen = signal; signal.addEventListener('abort', () => rej(new Error('aborted'))); }) };
  const { t, out, brain } = setup({ tools: [slowTool] });
  await brain.start();
  const s = t.calls[0];
  callTool(s, 'w1', 'web_fetch', { url: 'https://example.com' });
  await until(() => seen);
  s.server({ toolCallCancellation: { ids: ['w1'] } });
  await until(() => out.some((e) => e.type === 'toolEnd'));
  assert.equal(seen.aborted, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(responses(s), [], 'nothing answered for a cancelled call');
  brain.stop();
}

{ // A screenshot comes back to Gemini as a picture in the call, with its text as the tool's answer.
  const shot = { name: 'take_screenshot', description: 'Look at the screen.', parameters: z.object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'Screenshot of the main display.' }, { type: 'image', mediaType: 'image/jpeg', data: 'SlBH' }] }) };
  const { t, brain } = setup({ tools: [shot] });
  await brain.start();
  const s = t.calls[0];
  callTool(s, 's1', 'take_screenshot', {});
  await until(() => responses(s).length);
  assert.deepEqual(s.sent.filter((m) => m.realtime?.video), [{ realtime: { video: { data: 'SlBH', mimeType: 'image/jpeg' } } }]);
  assert.deepEqual(responses(s), [{ id: 's1', name: 'take_screenshot', response: { output: 'Screenshot of the main display.' }, scheduling: 'INTERRUPT' }]);
  brain.stop();
}

{ // Agent news waits for a quiet moment: while she talks or a tool runs it's held, then it goes into the call as text.
  let finish;
  const wait = { name: 'list_windows', description: 'List windows.', parameters: z.object({}), execute: () => new Promise((r) => { finish = r; }) };
  const { t, brain } = setup({ tools: [wait] });
  await brain.start();
  const s = t.calls[0];
  const notes = () => s.sent.filter((m) => m.realtime?.text).map((m) => m.realtime.text);
  assert.equal(brain.quiet(), true);
  s.server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQID' } }] } } });
  assert.equal(brain.quiet(), false, 'speaking is not quiet');
  assert.equal(brain.news('Agent "docs" finished.'), true, 'the unified model takes text turns');
  assert.deepEqual(notes(), []);
  s.server({ serverContent: { turnComplete: true } });
  assert.deepEqual(notes(), ['Agent "docs" finished.'], 'sent once she stops talking');
  callTool(s, 'l1', 'list_windows', {});
  await until(() => finish);
  assert.equal(brain.quiet(), false, 'a running tool is not quiet');
  brain.news('Agent "mail" failed.');
  assert.equal(notes().length, 1);
  finish('Finder');
  await until(() => responses(s).length);
  assert.equal(notes().length, 1, 'still held while she answers the tool result');
  s.server({ serverContent: { turnComplete: true } });
  assert.equal(notes().length, 2);
  assert.equal(notes()[1], 'Agent "mail" failed.');
  brain.stop();
}

{ // Parallel calls in one turn get ONE toolResponse holding every answer, sent once the last is done: one per result
  // made her answer once per result (she said the same thing twice). A cancelled one is left out of the batch.
  const gates = {};
  const mk = (name) => ({ name, description: name, parameters: z.object({}), execute: (args, { signal, toolCallId }) => new Promise((res, rej) => { gates[toolCallId] = res; signal.addEventListener('abort', () => rej(new Error('aborted'))); }) });
  const { t, brain } = setup({ tools: [mk('read_window'), mk('list_windows'), mk('web_fetch')] });
  await brain.start();
  const s = t.calls[0];
  s.server({ toolCall: { functionCalls: [{ id: 'p1', name: 'read_window', args: {} }, { id: 'p2', name: 'list_windows', args: {} }, { id: 'p3', name: 'web_fetch', args: {} }] } });
  await until(() => gates.p1 && gates.p2 && gates.p3);
  gates.p1('window one');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.sent.filter((m) => m.tool).length, 0, 'nothing sent while one of the batch still runs');
  s.server({ toolCallCancellation: { ids: ['p3'] } });
  gates.p2('two windows');
  await until(() => s.sent.some((m) => m.tool));
  await new Promise((r) => setTimeout(r, 20));
  const sent = s.sent.filter((m) => m.tool);
  assert.equal(sent.length, 1, 'one toolResponse');
  assert.deepEqual(sent[0].tool.functionResponses.map((r) => [r.id, r.response.output]), [['p1', 'window one'], ['p2', 'two windows']]);
  brain.stop();
}

{ // A slow call (NON_BLOCKING) never holds back a quick one's answer: Gemini waits on the quick one, so she'd go silent
  // for as long as act_in_app sits on an Allow prompt. And a call they cut off, whose tool ignores the abort, holds
  // nothing back either. toolEnd fires as its answer goes out, so a held drawing starts its wait from the answer.
  const gates = {};
  const mk = (name, { ignoresAbort = false } = {}) => ({ name, description: name, parameters: z.object({}), execute: (args, { signal, toolCallId }) => new Promise((res, rej) => { gates[toolCallId] = res; if (!ignoresAbort) signal.addEventListener('abort', () => rej(new Error('aborted'))); }) });
  const slow = new Set(['act_in_app', 'read_window', 'list_windows']);
  const { t, out, brain } = setup({ slow, tools: [mk('remember_commitment'), mk('draw'), mk('act_in_app'), mk('read_window'), mk('list_windows', { ignoresAbort: true })] });
  await brain.start();
  const s = t.calls[0];
  const answered = () => responses(s).map((r) => r.id);
  const ended = () => out.filter((e) => e.type === 'toolEnd').map((e) => e.id);
  s.server({ toolCall: { functionCalls: [{ id: 'q1', name: 'remember_commitment', args: {} }, { id: 'q2', name: 'draw', args: {} }, { id: 's1', name: 'act_in_app', args: {} }] } });
  await until(() => gates.q1 && gates.q2 && gates.s1);
  gates.q1('saved');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(ended(), [], 'no toolEnd before its answer goes out');
  gates.q2('drawn');
  await until(() => answered().length === 2);
  assert.deepEqual(answered(), ['q1', 'q2'], 'the quick ones are answered while act_in_app still runs');
  assert.deepEqual(ended(), ['q1', 'q2']);
  gates.s1('done');
  await until(() => answered().length === 3);
  s.server({ toolCall: { functionCalls: [{ id: 'r1', name: 'read_window', args: {} }, { id: 'r2', name: 'list_windows', args: {} }] } });
  await until(() => gates.r1 && gates.r2);
  s.server({ toolCallCancellation: { ids: ['r2'] } });
  gates.r1('the window');
  await until(() => answered().includes('r1'));
  assert.ok(!answered().includes('r2'), 'the cancelled call gets no answer');
  assert.equal(out.find((e) => e.type === 'toolEnd' && e.id === 'r2')?.ok, false);
  brain.stop();
}

{ // Promise guard: a turn that says "I'll do it" but calls no tool is nudged once, quietly, to actually call
  // one (or say it can't); a turn that does call a tool is left alone.
  const { tools } = createTools({ ...base, ask: async () => null });
  const { t, brain } = setup({ tools });
  await brain.start();
  const s = t.calls[0];
  const notes = () => s.sent.filter((m) => m.content || m.realtime).map((m) => JSON.stringify(m.content ?? m.realtime)).join('\n');
  s.server({ serverContent: { inputTranscription: { text: 'open notepad for me' } } });
  s.server({ serverContent: { outputTranscription: { text: "I'll open Notepad for you now." }, turnComplete: true } });
  await until(() => notes().includes('called no tool'));
  const nudges = () => (notes().match(/called no tool/g) ?? []).length;
  assert.equal(nudges(), 1, 'the promise with no tool was nudged once');
  s.server({ serverContent: { inputTranscription: { text: 'and take a screenshot' } } });
  callTool(s, 'guard-1', 'take_screenshot', {});
  await until(() => responses(s).length > 0);
  s.server({ serverContent: { outputTranscription: { text: "I'll take that screenshot now." }, turnComplete: true } });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(nudges(), 1, 'a turn that calls a tool is not nudged');
  brain.stop();
}
{ // Gemini Live 1 runs on the Live Interactions API: native function tools, Minimal reasoning by default, full
  // prompt/guidance, no result scheduling and no mid-session text turns.
  const fakeApi = () => {
    const created = [], conns = [];
    return {
      created, conns,
      create: async (params) => { created.push(params); return { id: 'int-' + created.length, status: 'idle' }; },
      connect: async (id) => {
        const c = { id, sent: [], queue: [], waiter: null, _end: false };
        c.send = async (ev) => { c.sent.push(ev); };
        c.receive = async function* () { for (;;) { if (c.queue.length) { yield c.queue.shift(); continue; } if (c._end) return; await new Promise((r) => { c.waiter = r; }); } };
        c.push = (ev) => { c.queue.push(ev); c.waiter?.(); c.waiter = null; };
        c.complete = async () => {}; c.cancel = async () => {}; c.detach = () => { c._end = true; c.waiter?.(); c.waiter = null; };
        conns.push(c); return c;
      },
    };
  };
  const longDescription = 'Search the web thoroughly. ' + 'Keep every detail. '.repeat(30);
  const tools = [{ name: 'web_search', description: longDescription, parameters: z.object({ query: z.string() }), execute: async ({ query }) => `Results for ${query}` }];
  const fake = fakeApi();
  const { out, brain } = setup({ tools, model: 'gemini-live-1', api: async () => fake, system: () => 'You are Jarvis. Memory: likes tea.' });
  await brain.start();
  assert.equal(fake.created.length, 1);
  const params = fake.created[0];
  assert.equal(params.model, 'gemini-live-1');
  assert.equal(params.store, false);
  assert.equal(params.generation_config.thinking_level, 'minimal', 'unset/Minimal runs at Minimal on the Interactions API');
  assert.deepEqual(params.generation_config.audio_config, { input_stream: 'audio/pcm;rate=16000' });
  assert.equal(params.tools.length, 1);
  assert.equal(params.tools[0].type, 'function');
  assert.equal(params.tools[0].name, 'web_search');
  assert.equal(params.tools[0].behavior, undefined, 'Interactions rejects the Bidi behavior field');
  assert.equal(params.tools[0].description, longDescription.trim(), 'full tool descriptions (no Duplex trim)');
  assert.equal(params.tools[0].parameters.properties.query.type, 'string');
  assert.deepEqual(params.tools[0].parameters.required, ['query']);
  assert.ok(!JSON.stringify(params.tools).includes('propertyNames'));
  assert.ok(params.system_instruction.startsWith('You are Jarvis. Memory: likes tea.'), 'Gemini Live 1 keeps the full Classic prompt');
  assert.match(params.system_instruction, /Use an available tool whenever it can carry out their request/, 'and the full live guidance');
  assert.doesNotMatch(params.system_instruction, /you have no hands/, 'not the Duplex Audio Talker prompt');
  const c = fake.conns[0];
  c.push({ event_type: 'function_call', call_id: 'l1-1', name: 'web_search', arguments: { query: 'gemini' } });
  await until(() => c.sent.some((e) => e.event_type === 'function_result'));
  const fr = c.sent.find((e) => e.event_type === 'function_result');
  assert.deepEqual({ call_id: fr.call_id, name: fr.name, result: fr.result, is_error: fr.is_error }, { call_id: 'l1-1', name: 'web_search', result: 'Results for gemini', is_error: false });
  assert.equal(fr.scheduling, undefined);
  assert.ok(out.some((e) => e.type === 'tool' && e.name === 'web_search'));
  assert.ok(out.some((e) => e.type === 'toolEnd' && e.name === 'web_search' && e.ok));
  assert.equal(brain.news('background news'), true, 'Gemini Live 1 accepts mid-session text input');
  c.push({ event_type: 'interaction.status_update', status: 'idle' });
  await until(() => c.sent.some((e) => e.event_type === 'input'));
  assert.deepEqual(c.sent.find((e) => e.event_type === 'input'), {
    event_type: 'input',
    content: [{ type: 'text', text: 'background news' }],
    mode: 'immediate',
  }, 'Gemini Live 1 sends mid-session text input with mode immediate');
  brain.stop();
  const hiFake = fakeApi();
  const hi = setup({ tools, model: 'gemini-live-1', thinking: { level: 'medium', summaries: true }, voice: 'Alnilam', api: async () => hiFake });
  await hi.brain.start();
  assert.equal(hiFake.created[0].generation_config.thinking_level, 'medium', 'an explicit level is preserved');
  assert.deepEqual(hiFake.created[0].generation_config.speech_config, [{ voice: 'Alnilam', language: 'en-US' }]);
  hi.brain.stop();
}

{ // Gemini Live Duplex 1 runs on the Live Interactions API: function tools in the Interactions shape, its own thinking
  // levels (Minimal becomes Low for fastest tool/search turnaround), silence while tools run, and function_result replies.
  const fakeApi = () => {
    const created = [], conns = [];
    return {
      created, conns,
      create: async (params) => { created.push(params); return { id: 'int-' + created.length, status: 'idle' }; },
      connect: async (id) => {
        const c = { id, sent: [], queue: [], waiter: null, _end: false };
        c.send = async (ev) => { c.sent.push(ev); };
        c.receive = async function* () { for (;;) { if (c.queue.length) { yield c.queue.shift(); continue; } if (c._end) return; await new Promise((r) => { c.waiter = r; }); } };
        c.push = (ev) => { c.queue.push(ev); c.waiter?.(); c.waiter = null; };
        c.complete = async () => {}; c.cancel = async () => {}; c.detach = () => { c._end = true; c.waiter?.(); c.waiter = null; };
        conns.push(c); return c;
      },
    };
  };
  let finishSearch;
  const tools = [{ name: 'web_search', description: 'Search the web.', parameters: z.object({ query: z.string() }), execute: ({ query }) => new Promise((resolve) => { finishSearch = () => resolve(`Results for ${query}`); }) }];
  const fake = fakeApi();
  const { out, brain } = setup({ tools, model: 'gemini-live-duplex-1', thinking: { level: 'minimal', summaries: true }, duplexSystem: () => 'You are Jarvis in Duplex. Live state here.', api: async () => fake });
  await brain.start();
  assert.equal(fake.created.length, 1);
  const params = fake.created[0];
  assert.equal(params.model, 'gemini-live-duplex-1');
  assert.equal(params.store, false);
  assert.equal(params.generation_config.thinking_level, 'medium', 'Minimal/default maps to Medium, Google\'s documented Duplex default for reliable tool calling');
  assert.deepEqual(params.generation_config.audio_config, { input_stream: 'audio/pcm;rate=16000' });
  assert.equal(params.generation_config.speech_config, undefined, 'no voice picked: the Duplex default (Fola)');
  assert.equal(params.tools.length, 1, 'Duplex declares the real tools directly (native asymmetric function calling)');
  assert.equal(params.tools[0].type, 'function');
  assert.equal(params.tools[0].name, 'web_search');
  assert.equal(params.tools[0].behavior, undefined);
  assert.equal(params.tools[0].description, 'Search the web.');
  assert.equal(params.tools[0].parameters.type, 'object');
  assert.deepEqual(params.tools[0].parameters.required, ['query']);
  assert.equal(params.tools[0].parameters.properties.query.type, 'string');
  assert.ok(!JSON.stringify(params.tools).includes('propertyNames'));
  // Duplex's Audio Talker gets the short Duplex prompt + its own guidance (voice-only action rule), not the long Classic prompt.
  assert.ok(params.system_instruction.startsWith('You are Jarvis in Duplex. Live state here.'));
  assert.match(params.system_instruction, /You are the voice only: you have no hands/);
  assert.match(params.system_instruction, /MUST silently call the matching declared tool by its exact name/);
  assert.match(params.system_instruction, /While the tool is running, stay silent: no filler, progress claims or guesses/);
  assert.match(params.system_instruction, /never say something is open, typed, clicked, saved, found, changed or done unless a function result confirms it/);
  assert.match(params.system_instruction, /clearly say "Jarvis" to address you/);
  assert.match(params.system_instruction, /If they say not to talk, don't speak or confirm/);
  assert.match(params.system_instruction, /out loud/i);
  assert.doesNotMatch(params.system_instruction, /Use an available tool whenever it can carry out their request/);
  assert.doesNotMatch(params.system_instruction, /run_jarvis_tool/, 'no dispatcher wrapper: the model calls tools directly');
  assert.ok(DUPLEX_GUIDANCE.includes('you have no hands'));
  assert.ok(DUPLEX_GUIDANCE.length < 2400, 'Duplex guidance stays concise');
  assert.ok(params.system_instruction.length < 3600, 'Duplex system prompt stays concise instead of the 25k Classic prompt');
  const c = fake.conns[0];
  c.push({ event_type: 'function_call', call_id: 'fc-1', name: 'web_search', arguments: { query: 'gemini live 1' } });
  await until(() => !!finishSearch);
  c.push({ event_type: 'output.transcript.start', source: 'model', transcript_id: 'early' });
  c.push({ event_type: 'output.transcript.delta', transcript_id: 'early', transcription_type: 'final', text: 'Still waiting on that search.' });
  c.push({ event_type: 'output.audio.append', data: Buffer.from([0, 16]).toString('base64') });
  c.push({ event_type: 'output.transcript.stop', transcript_id: 'early' });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(out.some((e) => e.type === 'caption' && e.who === 'jarvis' && e.text?.includes('Still waiting')),
    'Duplex audio transcripts remain visible while the background tool is pending');
  assert.ok(out.some((e) => e.type === 'audio'), 'Duplex audio remains audible while the background tool is pending');
  finishSearch();
  await until(() => c.sent.some((e) => e.event_type === 'function_result'));
  const fr = c.sent.find((e) => e.event_type === 'function_result');
  assert.equal(fr.call_id, 'fc-1');
  assert.equal(fr.name, 'web_search', 'function_result must match the function the model called');
  assert.equal(fr.is_error, false);
  assert.equal(fr.result, 'Results for gemini live 1');
  assert.equal(fr.scheduling, undefined);
  assert.ok(out.some((e) => e.type === 'tool' && e.name === 'web_search'));
  assert.ok(out.some((e) => e.type === 'toolEnd' && e.name === 'web_search' && e.ok));
  c.push({ event_type: 'output.transcript.start', source: 'model', transcript_id: 'answer' });
  c.push({ event_type: 'output.transcript.delta', transcript_id: 'answer', transcription_type: 'final', text: 'The search result is here.' });
  c.push({ event_type: 'output.transcript.stop', transcript_id: 'answer' });
  await until(() => out.some((e) => e.type === 'caption' && e.text?.includes('The search result')));
  brain.news('background news');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!c.sent.some((e) => e.event_type === 'input'), 'no mid-session text input on Duplex');
  brain.stop();
  const hiFake = fakeApi();
  const hi = setup({ tools, model: 'gemini-live-duplex-1', thinking: { level: 'high', summaries: true }, voice: 'Achernar', api: async () => hiFake });
  await hi.brain.start();
  assert.equal(hiFake.created[0].generation_config.thinking_level, 'high');
  assert.deepEqual(hiFake.created[0].generation_config.speech_config, [{ voice: 'Achernar', language: 'en-US' }]);
  hi.brain.stop();
}

{ // Duplex native direct function calling: real tool declarations with trimmed descriptions, string arguments,
  // streamed step.start/arguments_delta/step.stop, requires_action buffering released without going quiet, and
  // duplicate call ids ignored. Each result carries the real tool's name and its own call id.
  const fakeApi = () => {
    const created = [], conns = [];
    return {
      created, conns,
      create: async (params) => { created.push(params); return { id: 'int-' + created.length, status: 'idle' }; },
      connect: async (id) => {
        const c = { id, sent: [], queue: [], waiter: null, _end: false };
        c.send = async (ev) => { c.sent.push(ev); };
        c.receive = async function* () { for (;;) { if (c.queue.length) { yield c.queue.shift(); continue; } if (c._end) return; await new Promise((r) => { c.waiter = r; }); } };
        c.push = (ev) => { c.queue.push(ev); c.waiter?.(); c.waiter = null; };
        c.complete = async () => {}; c.cancel = async () => {}; c.detach = () => { c._end = true; c.waiter?.(); c.waiter = null; };
        conns.push(c); return c;
      },
    };
  };
  const seen = [];
  const longDescription = 'Open a website, file, folder or app. ' + 'Follow these rules exactly. '.repeat(20);
  const tools = [
    { name: 'web_search', description: 'Search.', parameters: z.object({ query: z.string() }), execute: async ({ query }) => { seen.push(['web_search', query]); return `Results for ${query}`; } },
    { name: 'open', description: longDescription, parameters: z.object({ target: z.string(), app: z.string().optional() }), execute: async ({ target, app }) => { seen.push(['open', target, app]); return `Opened ${target}${app ? ' in ' + app : ''}`; } },
  ];
  const fake = fakeApi();
  const { brain } = setup({ tools, model: 'gemini-live-duplex-1', api: async () => fake, shouldSilence: () => false });
  await brain.start();
  const c = fake.conns[0];
  const decls = fake.created[0].tools;
  assert.deepEqual(decls.map((d) => [d.type, d.name]), [['function', 'web_search'], ['function', 'open']]);
  assert.ok(decls[1].description.length <= 240 && decls[1].description.endsWith('…'), 'long tool descriptions are trimmed, keeping parameters intact');
  assert.deepEqual(decls[1].parameters.required, ['target']);
  assert.equal(fake.created[0].system_instruction.includes('run_jarvis_tool'), false);
  assert.equal(fake.created[0].system_instruction.includes('Open a website'), false, 'no tool directory duplicated in the prompt');
  const results = () => c.sent.filter((e) => e.event_type === 'function_result');
  // 1. arguments as a JSON string on the top-level function_call.
  c.push({ event_type: 'function_call', call_id: 'r1', name: 'open', arguments: '{"target":"Notepad"}' });
  await until(() => results().length === 1);
  assert.deepEqual(seen[0], ['open', 'Notepad', undefined]);
  assert.equal(results()[0].call_id, 'r1');
  assert.equal(results()[0].name, 'open', 'result carries the real tool name');
  assert.equal(results()[0].result, 'Opened Notepad');
  // 2. two calls in one batch get their own call ids and names.
  c.push({ event_type: 'function_call', call_id: 'r2', name: 'web_search', arguments: { query: 'gemini' } });
  c.push({ event_type: 'function_call', call_id: 'r2b', name: 'open', arguments: { target: 'Docs', app: 'Safari' } });
  await until(() => results().length === 3);
  assert.deepEqual(seen[1], ['web_search', 'gemini']);
  assert.deepEqual(seen[2], ['open', 'Docs', 'Safari']);
  assert.deepEqual(results().slice(1).map((r) => [r.call_id, r.name]), [['r2', 'web_search'], ['r2b', 'open']]);
  // 3. streamed step.start/arguments_delta/step.stop.
  c.push({ event_type: 'step.start', index: 4, step: { type: 'function_call', id: 'r3', name: 'open', arguments: {} } });
  c.push({ event_type: 'step.delta', index: 4, delta: { type: 'arguments_delta', arguments: '{"target":"Safari"' } });
  c.push({ event_type: 'step.delta', index: 4, delta: { type: 'arguments_delta', arguments: ',"app":"Safari"}' } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(results().length, 3, 'no result before step.stop');
  c.push({ event_type: 'step.stop', index: 4 });
  await until(() => results().length === 4);
  assert.deepEqual(seen[3], ['open', 'Safari', 'Safari']);
  assert.equal(results()[3].call_id, 'r3');
  assert.equal(results()[3].name, 'open');
  assert.equal(results()[3].result, 'Opened Safari in Safari');
  // 4. requires_action releases a call that never got step.stop and keeps the interaction active (not quiet).
  c.push({ event_type: 'interaction.status_update', status: 'in_progress' });
  c.push({ event_type: 'step.start', index: 5, step: { type: 'function_call', id: 'r4', name: 'web_search', arguments: { query: 'late' } } });
  c.push({ event_type: 'interaction.status_update', status: 'requires_action' });
  await until(() => results().length === 5);
  assert.equal(results()[4].call_id, 'r4');
  assert.equal(results()[4].name, 'web_search');
  assert.equal(brain.inProgress, true, 'requires_action keeps the interaction active');
  // 5. a duplicate function_call for a call already handled is ignored.
  c.push({ event_type: 'function_call', call_id: 'r1', name: 'open', arguments: { target: 'Dup' } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen.filter(([, target]) => target === 'Dup').length, 0);
  brain.stop();
}

{ // Duplex unconfirmed-claim guard: detects narrated actions with zero tool calls and forces out-of-band fallback.
  assert.equal(isUnconfirmedClaim("I'm opening TL Draw right now.", 'open up tldraw', { turnTools: 0 }), true);
  assert.equal(isUnconfirmedClaim('Tracking down TextEdit for you.', 'double-click banana in TextEdit', { turnTools: 0 }), true);
  assert.equal(isUnconfirmedClaim("I'm working on it.", 'set an alarm for 7am', { turnTools: 0 }), true);
  assert.equal(isUnconfirmedClaim("I'm opening TL Draw right now.", 'open up tldraw', { turnTools: 1 }), false, 'tool already called');
  assert.equal(isUnconfirmedClaim("I'm opening TL Draw right now.", 'open up tldraw', { runningCount: 1 }), false, 'tool still running');
  assert.equal(isUnconfirmedClaim("I can't open that right now.", 'open up tldraw', { turnTools: 0 }), false, 'refusal must not force fallback');
  assert.equal(isUnconfirmedClaim('Would you like me to open TL Draw?', 'tell me about tldraw', { turnTools: 0 }), false, 'offer question must not force fallback');
  assert.equal(isUnconfirmedClaim("I'm working on it.", 'Hey Jarvis', { turnTools: 0 }), false, 'wake-word-only utterance ignored');

  const fakeApi = () => {
    const created = [], conns = [];
    return {
      created, conns,
      create: async (params) => { created.push(params); return { id: 'ix-claim-' + created.length, status: 'idle' }; },
      connect: async (id) => {
        const c = { id, sent: [], queue: [], waiter: null, _end: false };
        c.send = async (ev) => { c.sent.push(ev); };
        c.receive = async function* () { for (;;) { if (c.queue.length) { yield c.queue.shift(); continue; } if (c._end) return; await new Promise((r) => { c.waiter = r; }); } };
        c.push = (ev) => { c.queue.push(ev); c.waiter?.(); c.waiter = null; };
        c.complete = async () => {}; c.cancel = async () => {}; c.detach = () => { c._end = true; c.waiter?.(); c.waiter = null; };
        conns.push(c); return c;
      },
    };
  };
  const tools = [{ name: 'open', description: 'Open.', parameters: z.object({ target: z.string() }), execute: async () => 'Opened.' }];
  const fake = fakeApi();
  const forced = [];
  const events = [];
  const t = fakeTransport();
  const brain = createLiveBrain({
    connect: t.connect,
    emit: (e) => events.push(e),
    key: 'k',
    tools,
    model: 'gemini-live-duplex-1',
    api: async () => fake,
    shouldSilence: () => false,
    onUnconfirmedClaim: (payload) => forced.push(payload),
  });
  await brain.start();
  const c = fake.conns[0];
  // User speaks (output.transcript.start emits 'turn' BEFORE text arrives — lastUserText must survive!).
  c.push({ event_type: 'output.transcript.start', transcript_id: 'u1', source: 'user' });
  c.push({ event_type: 'output.transcript.delta', transcript_id: 'u1', text: 'open up tldraw' });
  c.push({ event_type: 'output.transcript.stop', transcript_id: 'u1' });
  // Duplex claims action without calling any tool.
  c.push({ event_type: 'output.transcript.start', transcript_id: 'm1', source: 'model' });
  c.push({ event_type: 'output.transcript.delta', transcript_id: 'm1', text: "I'm opening TL Draw right now." });
  c.push({ event_type: 'output.transcript.stop', transcript_id: 'm1' });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(forced, [{ userText: 'open up tldraw', said: "I'm opening TL Draw right now." }]);
  assert.equal(events.filter((e) => e.type === 'unconfirmedClaim').length, 1);
  // A second claim without a new user line must not re-fire.
  c.push({ event_type: 'output.transcript.start', transcript_id: 'm2', source: 'model' });
  c.push({ event_type: 'output.transcript.delta', transcript_id: 'm2', text: 'Almost there.' });
  c.push({ event_type: 'output.transcript.stop', transcript_id: 'm2' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(forced.length, 1, 'must not double-fire on same user request');
  // When Duplex actually calls a tool, guard stays quiet.
  c.push({ event_type: 'output.transcript.start', transcript_id: 'u2', source: 'user' });
  c.push({ event_type: 'output.transcript.delta', transcript_id: 'u2', text: 'open Notepad' });
  c.push({ event_type: 'output.transcript.stop', transcript_id: 'u2' });
  c.push({ event_type: 'function_call', call_id: 'ok1', name: 'open', arguments: { target: 'Notepad' } });
  c.push({ event_type: 'output.transcript.start', transcript_id: 'm3', source: 'model' });
  c.push({ event_type: 'output.transcript.delta', transcript_id: 'm3', text: "I'm opening Notepad right now." });
  c.push({ event_type: 'output.transcript.stop', transcript_id: 'm3' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(forced.length, 1, 'tool call suppresses claim guard');
  brain.stop();
}

console.log('livebrain: ok');
