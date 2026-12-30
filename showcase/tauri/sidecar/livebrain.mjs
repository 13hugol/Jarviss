// Jarvis's own brain inside a Gemini Live call (live.mjs): the same prompt Classic builds, plus a few lines for talking
// out loud, and the same tools. The tools are declared to Gemini here, in one place, and every call Gemini makes runs
// through that tool's own execute, so Allow prompts, allowActions, skipAllow and read-only folders work as in Classic.
// Everything else (the hotkey, playback, captions, the panel) stays with the caller, which hears it through emit():
// every live.mjs event except toolCall/toolCancel (handled here), plus
//   {type:'tool', id, name, args}      a tool started (args as Gemini sent them)
//   {type:'toolEnd', id, name, ok, output}  it finished (ok false: it failed, was refused or was cancelled); output: its
//                                      answer's text or error (none when cancelled)
// A cancelled call (they cut in) is aborted and gets no answer. A picture in a tool's result (a screenshot) goes into
// the call as an image, its text as the answer. news() holds a background agent's report until the call is quiet.
import { resolveToolSchema } from '@kenkaiiii/gg-ai';
import { unknownToolMessage } from '@kenkaiiii/gg-agent';
import { createLive, val } from './live.mjs';
import { createDuplexLive } from './duplex.mjs';
import { SLOW_TOOLS } from './tools.mjs';
import { DEFAULT_LIVE_MODEL, isDuplexModel, isInteractionsModel } from './voicemode.mjs';
import { formatVisualConfirmNote, isVisualConfirmTool } from './proactivegate.mjs';

const wakeGuidance = (name) => `In voice mode, answer only when they clearly say "${name}" to address you in the current turn. If they do not say "${name}", or they're talking to somebody else, to a TV or phone, or just thinking aloud, stay completely silent: no audio, captions, tools or actions. The fact that a voice call is open is not permission to answer. If they say "mute" or "hold", go completely silent and stay silent (no audio, no acknowledgement) until they say "${name}" again to bring you back.`;
const proactiveGuidance = (name) => `In voice mode, answer spoken requests only when they clearly say "${name}" to address you in the current turn. If they do not say "${name}", or they're talking to somebody else, to a TV or phone, or just thinking aloud, stay completely silent: no audio, captions, tools or actions. The user has explicitly enabled proactive screen sharing for this call, so you may make a brief, useful visual observation without the wake word only after proactive video sees and approves a meaningful screen change across 2 consecutive frames. After UI/app actions, confirm completion only after seeing [VISUAL_CONFIRM_GATE 2/2] and visually approving BOTH post-action frames. Do not narrate an unchanged screen or interrupt for single-frame flickers or minor details. This visual exception does not authorize replies to background speech, and a direct request to stay quiet always wins.`;
// Duplex's Audio Talker is kept on the same lean prompt as DUPLEX_GUIDANCE: the full wake/proactive paragraphs are
// longer than the rest of its instructions and add nothing the short versions below leave out.
const duplexWakeGuidance = (name) => `In voice mode, answer only when they clearly say "${name}" to address you; otherwise stay completely silent: no audio, captions, tools or actions. If they say "mute" or "hold", stay completely silent until they say "${name}" again.`;
const duplexProactiveGuidance = (name) => `In voice mode, answer spoken requests only when they clearly say "${name}" to address you; otherwise stay completely silent (no audio, captions, tools or actions). With proactive screen sharing on, speak proactively or confirm UI actions only after proactive video sees and approves 2 consecutive frames ([VISUAL_CONFIRM_GATE 2/2]); never for single-frame flickers, background speech, or an unchanged screen.`;
export const LIVE_GUIDANCE = `You're in a live voice call: everything you say is heard out loud, the moment you say it, and they can cut in any time. Give complete, detailed answers out loud: lead with the answer, then explain it fully in plain words with contractions (several sentences is fine when the answer needs them; stay short only for a quick fact). Follow instructions fully and promptly, exactly as asked: do the task rather than debating or hedging, take the most literal reasonable reading when something is ambiguous, and ask only when acting blindly would risk real harm. If a safety rule is the only thing stopping a step, say so in one plain line and do the closest allowed thing instead. No markdown, lists, emoji, links, code, file paths, bracketed cues or tags like [happy], or spoken emotion labels such as "happy" and "sad": express feeling through your voice alone. Name the site, file or app instead. Use an available tool whenever it can carry out their request, and never claim an action is done unless the tool returns success. When an action is needed, call the tool silently: never speak a function name or its arguments aloud, and never narrate a call instead of making it. For a quiz, test or form, race through the whole thing: read every visible question first, answer them all in one batch of actions, keep going to the last question without checking in, one short "On it" at the start, silence while you work, then one line when it's finished. Before any click, read the window's controls and click by name or id, not by guessed coordinates. Before anything slow (the web, a page, the screen, an app, a command), say a short beat like "On it, one sec." and keep talking with them while it runs asynchronously. When a result comes back, tell them briefly. Never say you don't know something about them before looking it up with your tools (their second brain, if they have one). ${wakeGuidance('Jarvis')} If they say not to talk, don't speak or confirm that you understood; just stay silent for that turn. Never say "understood", "okay", "done" or similar merely to acknowledge an instruction to be quiet. Reply in the language they're speaking and keep that one language for the whole call: never switch because a bit of audio was unclear or sounded foreign, only when they clearly switch themselves. If you're not sure, use English.`;

// Gemini Live Duplex 1 (full-duplex) runs a separate Audio Talker in front of a background reasoning worker that
// actually calls functions. Google's Duplex guide warns that an overloaded system instruction suppresses that worker
// (direct action commands like "open Notepad" are then answered by the voice itself and the function is skipped), so
// Duplex gets a short prompt with the action rule first and only the essential call rules. Tests check this stays
// concise: it can grow by a line, not back into the long Classic prompt.
export const DUPLEX_GUIDANCE = `For ANY request needing an action, lookup, screen, files, web, memory or setting — including short commands like "open Notepad", "type this", "scroll down", "open my memory", "set a timer", "search for X" or "what's on my screen" — you MUST silently call the matching declared tool by its exact name (e.g. open, read_window, act_in_app, take_screenshot, web_search, list_flows, list_moments, timer, snippet, undo) with schema arguments through your background reasoning worker BEFORE answering, then wait for the function result. Never invent a tool name or wrap a call in another tool. While the tool is running, stay silent: no filler, progress claims or guesses. Do not announce that you are checking, pulling something up, working on it or waiting; once the function result arrives, answer immediately from it (if incomplete, say so or call again). You are the voice only: you have no hands and cannot open apps, see or touch the screen, click, type, read or write files, run commands, search, remember, schedule or change anything yourself — only your background reasoning worker can, via declared tools. Never answer an action request yourself, never say "working on it" without calling a tool, and never say something is open, typed, clicked, saved, found, changed or done unless a function result confirms it. If none returns, say plainly you could not do it. Never speak tool names or arguments aloud.
You're in a live full-duplex voice call: everything you say is heard out loud at once. Speak plainly with no markdown, lists, emoji, links or code. For a quiz, test or form, read every visible question first, batch all actions and finish without pausing between questions. Before any click, read the window's controls and click by name or id. ${duplexWakeGuidance('Jarvis')} If they say not to talk, don't speak or confirm that you understood; just stay silent for that turn. Reply in the language they're speaking and keep that one language for the whole call; if you're not sure, use English.`;

/** Non-blocking visual tools whose results should interrupt with an immediate response. */
export const URGENT_TOOLS = new Set(['draw', 'take_screenshot', 'read_window', 'see_photo']);
/** Non-blocking tools that update context without prompting an immediate response. */
export const SILENT_TOOLS = new Set();

/** Gemini scheduling for a NON_BLOCKING function result. */
export function schedulingFor(name, { urgent = URGENT_TOOLS, silent = SILENT_TOOLS } = {}) {
  if (silent.has(name)) return 'SILENT';
  if (urgent.has(name)) return 'INTERRUPT';
  return 'WHEN_IDLE';
}

/** The tools as Live function declarations: [{functionDeclarations}] for the session's config.tools. */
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
      parametersJsonSchema: stripPropNames(schema),
      ...(allNonBlocking || slow.has(t.name) ? { behavior: 'NON_BLOCKING' } : {}),
    });
  }
  return [{ functionDeclarations }];
}

// Duplex runs a native Live Interactions function-calling loop: the background reasoning model calls the real tools
// it was given declarations for, while the voice model keeps talking. Matching that design means declaring each tool
// directly (type: 'function', name, description, parameters) so calls come back with the real tool's name, its own
// arguments and a matching call_id. Descriptions are trimmed (the docs ask for concise schemas; the full Classic
// descriptions run to ~14k chars) and parameters keep their exact JSON Schema. Duplex has no behavior/scheduling fields.
const DUPLEX_DESCRIPTION_LIMIT = 140;
// Classic-only, rare, or oversized schemas dropped from Duplex's live toolset (draw alone is ~10.8 KB): sending all
// 71 tools (~43.8 KB) forced Duplex's reasoning worker through ~11k schema tokens on every turn. Gemini 4 Live,
// Gemini Live 1 and Classic still receive every tool; Duplex keeps desktop, screen, web, file, command, reminder,
// flow, moment, timer, snippet, undo, privacy and self-config tools.
export const DUPLEX_SKIP_TOOLS = new Set([
  'draw', 'show_custom_ui',
  'create_extension', 'list_extensions', 'forget_extension',
  'install_skill', 'save_skill', 'forget_skill', 'use_skill',
  'schedule_job', 'update_job', 'list_jobs',
  'plan_steps', 'agent_report', 'start_focus', 'stop_focus',
  'send_agent', 'tell_agent', 'stop_agent', 'answer_agent',
  'delegate_opencode', 'show_ui', 'parent_status', 'parent_cancel', 'parent_models', 'parent_agents', 'parent_sessions',
  'hermes_status', 'hermes_reflect', 'hermes_apply',
  'add_connection', 'remove_connection', 'connection_tools', 'use_connection',
]);
export const duplexToolList = (tools) => (tools ?? []).filter((t) => !DUPLEX_SKIP_TOOLS.has(t.name));
export function duplexDeclarations(tools, resolve = resolveToolSchema, { limit = DUPLEX_DESCRIPTION_LIMIT } = {}) {
  const declarations = [];
  for (const tool of tools ?? []) {
    let schema;
    try { schema = stripPropNames(resolve(tool)); } catch { continue; } // unconvertible schema: left out
    const description = String(tool.description ?? '').replace(/\s+/g, ' ').trim();
    declarations.push({
      type: 'function',
      name: tool.name,
      ...(description ? { description: limit > 0 && description.length > limit ? description.slice(0, limit - 1).trimEnd() + '…' : description } : {}),
      parameters: schema,
    });
  }
  return declarations;
}

// Gemini rejects the JSON-schema propertyNames keyword (some zod record schemas emit it): strip it everywhere.
export const stripPropNames = (v) => (Array.isArray(v) ? v.map(stripPropNames)
  : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'propertyNames' && k !== '$schema').map(([k, x]) => [k, stripPropNames(x)])) : v);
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

// Classic TTS is told to prepend [happy]-style cues. Gemini Live speaks those literally, so strip that instruction
// from the shared system prompt before opening a native-audio call.
export function stripClassicVoiceCueGuidance(systemPrompt) {
  return String(systemPrompt ?? '').replace(/^Your voice carries feeling:[^\r\n]*(?:\r?\n|$)/gm, '');
}

/**
 * tools: the tool array (or a function returning it, read on every connect and call). system: a function returning the
 * prompt Classic would send (personality, memory, second brain, focus, crew). The rest goes to createLive (key, model,
 * voice, connect). speechLang: 'auto' or a locale like 'ar-SA' (a value or a function, read on every connect); a locale
 * is named in the prompt. Native-audio Live models take their language from the conversation and the system
 * instruction (the Live API guide), so it isn't sent as speechConfig.languageCode.
 */
const DUPLEX_CLAIM = /\b(i'll|i will|let me|gonna|going to|on it|i'm opening|opening (?:it|that|up|the)|i'm checking|checking (?:it|that|now|your)|i'm setting|setting (?:it|that|an?|the)|i'm searching|searching (?:for|the|now)|tracking down|almost there|i opened|i clicked|i typed|i sent|i saved|i checked|i set|i've done|all done|working on it)\b/i;
const CLAIM_REFUSAL = /\b(can't|cannot|couldn't|unable|don't have|do not have|not allowed|blocked|no permission|not able|won't be able|cannot access|don't know how)\b/i;
const CLAIM_OFFER_Q = /\b(would you like|shall i|should i|do you want|want me to)\b/i;

/** Detects Duplex 1 narrating an action without actually invoking any tool (agentx #3449/#3530 pattern). */
export function isUnconfirmedClaim(said, userText, { turnTools = 0, runningCount = 0, wakeName = 'Jarvis' } = {}) {
  if (turnTools > 0 || runningCount > 0) return false;
  const s = String(said ?? '').trim();
  const u = String(userText ?? '').trim();
  if (!s || u.length < 4) return false;
  const bare = u.replace(/[.,!?]+$/g, '').trim().toLowerCase();
  if (bare === String(wakeName || 'jarvis').trim().toLowerCase() || bare === `hey ${String(wakeName || 'jarvis').trim().toLowerCase()}`) return false;
  if (CLAIM_REFUSAL.test(s)) return false;
  if (s.endsWith('?') && CLAIM_OFFER_Q.test(s)) return false;
  return DUPLEX_CLAIM.test(s);
}

export function createLiveBrain({ emit, tools, system, duplexSystem, duplexLean = false, slow = SLOW_TOOLS, urgent = URGENT_TOOLS, silent = SILENT_TOOLS, speechLang = 'auto', shouldSilence = () => false, verifyAction = null, onUnconfirmedClaim = null, claimGuard = () => true, log = () => {}, ...liveOpts }) {
  const model = liveOpts.model ?? DEFAULT_LIVE_MODEL;
  const duplex = isDuplexModel(model);
  const interactions = isInteractionsModel(model);
  const requestedThinking = liveOpts.thinking ?? null;
  const extended = /extended-thinking/i.test(model);
  const unified = model === DEFAULT_LIVE_MODEL || model === 'gemini-live-1';
  // Gemini 4 Live (BidiGenerateContent) is one endpoint for every depth: omit/MINIMAL is the fast default (what
  // sidekick passes unless the user picks otherwise), and LOW/MEDIUM/HIGH switch on background reasoning.
  // Declarations stay NON_BLOCKING at every level (required above MINIMAL); result scheduling is dropped there
  // because neither model supports it outside the default/MINIMAL mode. Gemini Live Duplex 1 and Gemini Live 1 run
  // on the Live Interactions API (duplex.mjs), which has native function tools and no result scheduling or mid-session
  // text turns (notes). Duplex accepts LOW/MEDIUM/HIGH only: map the app's unset/MINIMAL choice to MEDIUM (Google's
  // documented Duplex default for reliable tool calling; LOW can skip calling tools or stall in filler). Gemini Live 1
  // accepts MINIMAL too, so unset/MINIMAL goes through as MINIMAL (the fast default) and LOW/MEDIUM/HIGH are preserved.
  const requestedLevel = String(requestedThinking?.level ?? '').toLowerCase();
  const thinking = duplex
    ? { level: ['low', 'medium', 'high'].includes(requestedLevel) ? requestedLevel : 'medium' }
    : interactions
      ? { level: ['minimal', 'low', 'medium', 'high'].includes(requestedLevel) ? requestedLevel : 'minimal' }
      : requestedThinking;
  const thinkingLevel = String(thinking?.level ?? 'minimal').toLowerCase();
  const allNonBlocking = unified || extended || !!requestedThinking;
  const schedulingSupported = !interactions && (!unified || thinkingLevel === 'minimal');
  const canNote = !duplex;
  const translation = liveOpts.translation ?? null;
  const wakeName = val(liveOpts.wakeName) || 'Jarvis';
  // Duplex gets its own short guidance and a short prompt (duplexSystem from sidekick): the full Classic prompt plus
  // 50+ tools overwhelmed the Audio Talker and it answered action commands itself without waking the tool runner.
  const wakeText = duplex
    ? (liveOpts.proactiveVideo && !translation ? duplexProactiveGuidance(wakeName) : duplexWakeGuidance(wakeName))
    : (liveOpts.proactiveVideo && !translation ? proactiveGuidance(wakeName) : wakeGuidance(wakeName));
  const guidance = duplex
    ? DUPLEX_GUIDANCE.replace(duplexWakeGuidance('Jarvis'), wakeText)
    : LIVE_GUIDANCE.replace(wakeGuidance('Jarvis'), wakeText);
  const running = new Map(); // call id → AbortController
  const held = []; // agent news waiting for a quiet moment
  // Promise / unconfirmed-claim guard: catches turns that narrate taking an action without calling a tool.
  // Bidi models get a quiet text nudge; Duplex 1 (no mid-session text turns) logs, emits `unconfirmedClaim`,
  // and triggers `onUnconfirmedClaim` for forced out-of-band execution (agentx #3530 pattern).
  let turnTools = 0, turnSaid = '', lastUserText = '', promised = false;
  let taskVersion = 0; // stale-result gate (KhalidAbdelaty pattern): Duplex 1 has no server-side tool cancellation
  const PROMISE = /\b(i'll|i will|let me|gonna|going to|on it)\b/i;
  const quiet = () => live.state === 'listening' && !live.inProgress && !running.size;
  const flush = () => { while (canNote && held.length && quiet()) live.pushNote(held.shift()); };
  const transport = interactions ? createDuplexLive : createLive;
  const live = transport({
    ...liveOpts,
    model,
    thinking,
    log,
    speechLang: () => val(speechLang),
    systemInstruction: () => translation
      ? `Translate incoming speech into ${translation.languageName}. Preserve the speaker's meaning and tone. Output only the translation; do not answer, explain, or add commentary.`
      : `${stripClassicVoiceCueGuidance(duplex && duplexSystem != null ? val(duplexSystem) : val(system))}\n\n${guidance}${langLine(val(speechLang))}`,
    tools: () => translation ? undefined : (interactions
      ? duplexDeclarations(duplex && duplexLean ? duplexToolList(val(tools)) : val(tools), resolveToolSchema, { limit: duplex ? DUPLEX_DESCRIPTION_LIMIT : 0 })
      : liveDeclarations(val(tools), { slow, allNonBlocking })),
    emit: (e) => {
      if (e.type === 'toolCall') {
        turnTools += e.calls.length;
        if (!shouldSilence()) return batch(e.calls);
        return live.respond(e.calls.map(({ id, name }) => ({ id, name, response: { output: 'No action taken.' } })));
      }
      if (e.type === 'toolCancel') return e.ids.forEach((id) => running.get(id)?.abort());
      if (e.type === 'interrupted' && duplex) { taskVersion++; log('duplex_task_version', { taskVersion, reason: 'interrupted' }); }
      if (e.type === 'turn' && !translation) { live.refreshContext(); turnTools = 0; turnSaid = ''; promised = false; }
      if (e.type === 'caption' && e.who === 'user' && e.text && e.text.trim()) lastUserText = e.text.trim();
      if (e.type === 'caption' && e.who === 'jarvis') {
        turnSaid = e.text ?? turnSaid;
        if (canNote && e.done && !translation && !promised && !turnTools && PROMISE.test(turnSaid)) {
          promised = true;
          held.push('(Quiet note: you just told the user you would do something, but you called no tool. If a tool can do it, call it now without announcing it. If no tool can, say briefly and plainly that you cannot do that part. Do not mention this note.)');
          flush();
        } else if (duplex && val(claimGuard) !== false && e.done && !translation && !promised && isUnconfirmedClaim(turnSaid, lastUserText, { turnTools, runningCount: running.size, wakeName: val(liveOpts.wakeName) || 'Jarvis' })) {
          promised = true;
          const claimedUser = lastUserText;
          lastUserText = '';
          log('duplex_unconfirmed_claim', { userChars: claimedUser.length, saidChars: turnSaid.length, forced: !!onUnconfirmedClaim });
          emit({ type: 'unconfirmedClaim', userText: claimedUser, said: turnSaid });
          if (onUnconfirmedClaim) {
            Promise.resolve(onUnconfirmedClaim({ userText: claimedUser, said: turnSaid }))
              .catch((err) => log('duplex_claim_fallback_err', { error: err?.message || String(err) }));
          }
        }
      }
      emit(e);
      if (e.type === 'state' || e.type === 'interactionStatus') flush();
    },
  });

  // Parallel calls in one turn are answered together, one toolResponse per kind once the last of that kind is done:
  // one per result made her answer once per result. The quick (blocking) ones and the slow (NON_BLOCKING) ones go
  // separately, so a slow one never holds back what Gemini is waiting on. toolEnd fires as the answer goes out. A
  // cancelled call is dropped at once (its tool may ignore the abort) and gets no answer.
  function batch(calls) {
    for (const group of [calls.filter((c) => !slow.has(c.name)), calls.filter((c) => slow.has(c.name))]) if (group.length) answer(group);
  }
  async function answer(group) {
    const done = (await Promise.all(group.map(run))).filter(Boolean);
    try {
      for (const { id, name, ok, response } of done) emit({ type: 'toolEnd', id, name, ok, output: response.output ?? response.error });
      if (done.length) live.respond(done.map(({ id, name, response }) => ({
        id, name, response, ...(schedulingSupported && (extended || slow.has(name)) ? { scheduling: schedulingFor(name, { urgent, silent }) } : {}),
      })));
    } finally {
      // Keep the tool marked running through function_result handoff so quiet/cancellation accounting covers the
      // complete round trip.
      for (const { id } of done) running.delete(id);
    }
    flush();
  }

  async function run({ id, name, args }) {
    const ac = new AbortController();
    const myVersion = taskVersion;
    running.set(id, ac);
    const toolArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    emit({ type: 'tool', id, name, args: toolArgs });
    const cancelled = new Promise((res) => ac.signal.addEventListener('abort', () => res(null), { once: true }));
    const work = (async () => {
      let response, ok = false;
      try {
        const available = val(tools);
        const tool = available.find((t) => t.name === name);
        if (!tool) throw new Error(unknownToolMessage(name || '(none)', available.map((t) => t.name)));
        const raw = await tool.execute(parse(tool, toolArgs), { signal: ac.signal, toolCallId: id });
        const content = typeof raw === 'string' ? raw : raw?.content ?? '';
        const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
        for (const b of parts) if (b.type === 'image' && !ac.signal.aborted) live.pushImage(b.data, b.mediaType);
        let text = parts.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        if (verifyAction && isVisualConfirmTool(name) && !ac.signal.aborted) {
          const check = await verifyAction({ name, signal: ac.signal, push: (f) => { if (!ac.signal.aborted) live.pushImage(f.data, f.mimeType); } });
          if (check && check.status !== 'aborted') text += formatVisualConfirmNote(name, check);
        }
        if (duplex && myVersion !== taskVersion) {
          log('duplex_stale_result', { id, name, myVersion, taskVersion });
          response = { output: 'Cancelled (superseded by a newer interruption). Ignore this result.' };
          ok = false;
        } else {
          response = { output: text };
          ok = true;
        }
      } catch (err) {
        response = { error: err?.message || String(err) };
      }
      if (ac.signal.aborted) { running.delete(id); flush(); }
      return ac.signal.aborted ? null : { id, name, ok, response };
    })();
    const r = await Promise.race([work, cancelled]);
    if (!r) emit({ type: 'toolEnd', id, name, ok: false });
    return r;
  }

  return {
    get model() { return model; },
    get state() { return live.state; },
    get inProgress() { return live.inProgress; },
    start: () => live.start(),
    stop() {
      live.stop();
      held.length = 0;
      for (const ac of running.values()) ac.abort();
    },
    silence() { held.length = 0; for (const ac of running.values()) ac.abort(); },
    /** True when nothing is going on in the call: she isn't talking or thinking and no tool is running. */
    quiet,
    /** A background agent's news (newsDesk's enqueue text): into the call now if quiet, else at the next quiet moment.
     *  False when this model has no mid-session text turns (Duplex 1). */
    news(text) { if (!canNote) return false; held.push(String(text)); flush(); return true; },
    pushAudio: (pcm) => live.pushAudio(pcm),
    endAudioStream: () => live.endAudioStream(),
    pushImage: (data, mimeType) => live.pushImage(data, mimeType),
  };
}
