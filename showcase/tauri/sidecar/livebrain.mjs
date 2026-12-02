// Jarvis's own brain inside a Gemini Live call (live.mjs): the same prompt Classic builds, plus a few lines for talking
// out loud, and the same tools. The tools are declared to Gemini here, in one place, and every call Gemini makes runs
// through that tool's own execute, so Allow prompts, allowActions, skipAllow and read-only folders work as in Classic.
// On gemini-3.8-live-extended-thinking every declared tool is NON_BLOCKING (required by the API) and each tool answer
// carries a FunctionResponseScheduling policy (INTERRUPT for immediate visual/draw feedback, SILENT for background
// bookkeeping, WHEN_IDLE for conversational results so spoken fillers finish cleanly).
// Everything else (the hotkey, playback, captions, the panel) stays with the caller, which hears it through emit():
// every live.mjs event except toolCall/toolCancel (handled here), plus
//   {type:'tool', id, name, args}           a tool started (args as Gemini sent them)
//   {type:'toolEnd', id, name, ok, output}  it finished (ok false: it failed, was refused or was cancelled); output: its
//                                           answer's text or error (none when cancelled)
// A cancelled call (they cut in) is aborted and gets no answer. A picture in a tool's result (a screenshot) goes into
// the call as an image, its text as the answer. news() holds a background agent's report until the call is quiet.
import { resolveToolSchema } from '@kenkaiiii/gg-ai';
import { unknownToolMessage } from '@kenkaiiii/gg-agent';
import { createLive, val } from './live.mjs';
import { SLOW_TOOLS } from './tools.mjs';
import { DEFAULT_LIVE_MODEL, isExtendedThinkingLiveModel } from './voicemode.mjs';

export const LIVE_GUIDANCE = `You're in a live voice call: everything you say is heard out loud, the moment you say it, and they can cut in any time. Talk like on the phone: one to three short sentences, plain words, contractions. No markdown, lists, emoji, links, code, file paths, bracketed cues or tags like [happy]: they'd be read aloud. Name the site, file or app instead. Before anything slow (the web, a page, the screen, an app, a command) or while reasoning deeply through a multi-step question, say a short beat like "On it, one sec." and keep talking with them while your tools run asynchronously. When a result comes back, tell them briefly. Never say you don't know something about them before looking it up with your tools (their second brain, if they have one). Reply in the language they're speaking and keep that one language for the whole call: never switch because a bit of audio was unclear or sounded foreign, only when they clearly switch themselves. If you're not sure, use English.`;

/** Non-blocking tools whose answers should cut in right away (visual/overlay sync, e.g. draw waits on her voice). */
export const URGENT_TOOLS = new Set(['draw', 'take_screenshot', 'read_window', 'see_photo']);
/** Non-blocking tools that only update context silently without triggering an immediate spoken turn. */
export const SILENT_TOOLS = new Set();

/** Picks FunctionResponseScheduling for a NON_BLOCKING tool result: SILENT | INTERRUPT | WHEN_IDLE. */
export function schedulingFor(name, { urgent = URGENT_TOOLS, silent = SILENT_TOOLS } = {}) {
  if (silent.has(name)) return 'SILENT';
  if (urgent.has(name)) return 'INTERRUPT';
  return 'WHEN_IDLE';
}

/**
 * The tools as Live function declarations: [{functionDeclarations}] for the session's config.tools.
 * gemini-3.8-live-extended-thinking requires every tool to set behavior: 'NON_BLOCKING' (allNonBlocking defaults true);
 * pass { allNonBlocking: false, slow } only when targeting legacy gemini-3.8-live.
 */
export function liveDeclarations(tools, opts = {}) {
  const slow = opts instanceof Set ? opts : (opts.slow ?? SLOW_TOOLS);
  const allNonBlocking = opts instanceof Set ? true : (opts.allNonBlocking ?? true);
  const functionDeclarations = [];
  for (const t of tools) {
    let schema;
    try { schema = resolveToolSchema(t); } catch { continue; } // unconvertible schema: left out
    functionDeclarations.push({
      name: t.name,
      description: t.description,
      parametersJsonSchema: schema,
      ...(allNonBlocking || slow.has(t.name) ? { behavior: 'NON_BLOCKING' } : {}),
    });
  }
  return [{ functionDeclarations }];
}

const stripNulls = (v) => (Array.isArray(v) ? v.map(stripNulls)
  : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, stripNulls(x)])) : v);
const parse = (tool, args) => {
  try { return tool.parameters.parse(args); } catch (first) {
    try { return tool.parameters.parse(stripNulls(args)); } catch { throw first; }
  }
};

// A chosen speech language (a locale like 'ar-SA'), as a prompt line; '' for 'auto'.
export const langLine = (code) => {
  if (!code || code === 'auto') return '';
  let name = code;
  try { name = new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code; } catch {}
  return `\nThey've set their language to ${name}: reply in it unless they speak another.`;
};

/**
 * tools: the tool array (or a function returning it, read on every connect and call). system: a function returning the
 * prompt Classic would send (personality, memory, second brain, focus, crew). The rest goes to createLive (key, model,
 * voice, thinkingLevel, includeThoughts, affectiveDialog, proactiveAudio, connect). speechLang: 'auto' or a locale
 * like 'ar-SA' (a value or a function, read on every connect); a locale is named in the prompt. Native-audio Live
 * models take their language from the conversation and the system instruction (the Live API guide), so it isn't sent
 * as speechConfig.languageCode.
 */
export function createLiveBrain({
  emit, tools, system, slow = SLOW_TOOLS, urgent = URGENT_TOOLS, silent = SILENT_TOOLS,
  speechLang = 'auto', model = DEFAULT_LIVE_MODEL, ...liveOpts
}) {
  const extended = isExtendedThinkingLiveModel(model);
  const running = new Map(); // call id → AbortController
  const held = []; // agent news waiting for a quiet moment
  const quiet = () => live.state === 'listening' && !live.inProgress && !running.size;
  const flush = () => { while (held.length && quiet()) live.pushNote(held.shift()); };
  const live = createLive({
    ...liveOpts,
    model,
    systemInstruction: () => `${val(system) ?? ''}\n\n${LIVE_GUIDANCE}${langLine(val(speechLang))}`,
    tools: () => liveDeclarations(val(tools), { slow, allNonBlocking: extended }),
    emit: (e) => {
      if (e.type === 'toolCall') return batch(e.calls);
      if (e.type === 'toolCancel') return e.ids.forEach((id) => running.get(id)?.abort());
      emit(e);
      if (e.type === 'state' || e.type === 'interactionStatus') flush();
    },
  });

  // Parallel calls in one turn are answered together, one toolResponse per kind once the last of that kind is done:
  // one per result made her answer once per result. Quick and slow tools still go in separate batches so a slow one
  // (e.g. act_in_app sitting on an Allow prompt) never holds back a quick answer. toolEnd fires as the answer goes out.
  // A cancelled call is dropped at once (its tool may ignore the abort) and gets no answer.
  function batch(calls) {
    for (const group of [calls.filter((c) => !slow.has(c.name)), calls.filter((c) => slow.has(c.name))]) if (group.length) answer(group);
  }
  async function answer(group) {
    const done = (await Promise.all(group.map(run))).filter(Boolean);
    for (const { id, name, ok, response } of done) emit({ type: 'toolEnd', id, name, ok, output: response.output ?? response.error });
    if (done.length) {
      live.respond(done.map(({ id, name, response }) => ({
        id, name, response,
        ...(extended || slow.has(name) ? { scheduling: schedulingFor(name, { urgent, silent }) } : {}),
      })));
    }
    flush();
  }

  async function run({ id, name, args }) {
    const ac = new AbortController();
    running.set(id, ac);
    emit({ type: 'tool', id, name, args });
    const cancelled = new Promise((res) => ac.signal.addEventListener('abort', () => res(null), { once: true }));
    const work = (async () => {
      let response, ok = false;
      try {
        const tool = val(tools).find((t) => t.name === name);
        if (!tool) throw new Error(unknownToolMessage(name, val(tools).map((t) => t.name)));
        const raw = await tool.execute(parse(tool, args), { signal: ac.signal, toolCallId: id });
        const content = typeof raw === 'string' ? raw : raw?.content ?? '';
        const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
        for (const b of parts) if (b.type === 'image' && !ac.signal.aborted) live.pushImage(b.data, b.mediaType);
        const text = parts.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        response = { output: text };
        ok = true;
      } catch (err) {
        response = { error: err?.message || String(err) };
      }
      running.delete(id);
      if (ac.signal.aborted) flush();
      return ac.signal.aborted ? null : { id, name, ok, response };
    })();
    const r = await Promise.race([work, cancelled]);
    if (!r) emit({ type: 'toolEnd', id, name, ok: false });
    return r;
  }

  return {
    get state() { return live.state; },
    get inProgress() { return live.inProgress; },
    start: () => live.start(),
    stop() {
      live.stop();
      held.length = 0;
      for (const ac of running.values()) ac.abort();
    },
    /** True when nothing is going on in the call: she isn't talking or thinking and no tool is running. */
    quiet,
    /** A background agent's news (newsDesk's enqueue text): into the call now if quiet, else at the next quiet moment. */
    news(text) { held.push(String(text)); flush(); },
    pushAudio: (pcm) => live.pushAudio(pcm),
    pushImage: (data, mimeType) => live.pushImage(data, mimeType),
  };
}
