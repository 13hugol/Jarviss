// Every tool call's outcome, and a stop for loops: Classic, Live and the operator agent run the same tools, so their
// execute is wrapped here once. Each call logs a 'tool_outcome' line (ok or not, whether its result differs from that
// tool's last one, how many identical calls in a row saw nothing change, a short reason): counts only, never what the
// screen showed or what was typed. A screen tool's failure also logs its own words (errorText), with everything quoted
// in them (screen text, what was typed), web addresses, emails and paths taken out. The change signal is the tool's own result (act_in_app's text ends with the window's
// title and controls as they are after the steps; a screenshot's picture), so nothing extra is captured for it.
import { createHash } from 'node:crypto';

// ponytail: identical calls that saw nothing change before the next one is refused. 3 because Eric's Live call
// scrolled a page behind a modal 17 times; a real retry rarely needs more than two. Raise it if real retries get cut off.
export const LOOP_LIMIT = 3;
export const LOOP_MESSAGE = `nothing changed after ${LOOP_LIMIT} tries: stop, take_screenshot, look at what's actually on screen and try a different step (e.g. open the control first), or ask the user.`;

// ponytail: with goals on, the same goal failing twice, or 3 failed act_in_app calls, ends act_in_app for the request.
// Eric's Live call tried one goal (tick Public, then Save) 12 ways in one turn; raise these if real work gets cut off.
export const GOAL_LIMIT = 2;
export const FAIL_LIMIT = 3;
export const STRATEGY_LIMIT = 12;
// ponytail: checks that ran nothing (a stale screenshot) that are free per request before they count as failures, so
// take_screenshot then a stale click_at can't alternate forever. Eric's v0.2.9 Live call needed 2 in one turn.
export const RAN_NOTHING_FREE = 3;
export const STUCK_MESSAGE = "these app steps keep failing: stop, take_screenshot once to see what's actually on screen, then either hand it to the operator (send_agent with type operator and a complete brief) or tell the user what's blocking it. No more act_in_app this request.";
// A goal: act_in_app's first click, by its text or id, so rewordings of one attempt count as one. Clicks by screenshot
// pixels (click_at) are one goal, AT, wherever they land.
const AT = 'act_in_app|@pixels';
const goalOf = (name, args) => {
  const s = name === 'act_in_app' && Array.isArray(args?.steps) ? args.steps.find((x) => x?.do === 'click' || x?.do === 'click_text' || x?.do === 'click_at') : null;
  return !s ? null : s.do === 'click_at' ? AT : `${name}|${String(s.text ?? s.id ?? '').trim().toLowerCase()}`;
};

// Select all, or a delete key: a plan that clears what's there.
const wipes = (args) => (Array.isArray(args?.steps) ? args.steps : []).some((x) => x?.do === 'key'
  && /^((cmd|command|meta)\+a|delete|backspace|forward_?delete)$/i.test(String(x.key ?? '').replace(/\s/g, '')));
const sorted = (v) => (Array.isArray(v) ? v.map(sorted)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
/** What makes two calls "the same action": the tool and its arguments, except that scrolls are the same scroll on the
 *  same target whatever the amount. */
export function actionKey(name, args = {}) {
  const steps = args?.steps;
  if (name === 'act_in_app' && Array.isArray(steps) && steps.length && steps.every((s) => s?.do === 'scroll')) {
    return `act_in_app|scroll|${String(args.target ?? 'front').toLowerCase()}|${steps.map((s) => [s.direction ?? 'down', s.text ?? '', s.id ?? '', s.to_end ? 'end' : ''].join(':')).join(',')}`;
  }
  return `${name}|${JSON.stringify(sorted(args ?? {}))}`;
}
// A result's change signal: its text, plus each picture's bytes (a screenshot's text is a fixed caption, so the
// picture is what shows the screen moved).
const signalOf = (raw) => {
  const c = typeof raw === 'string' ? raw : raw?.content ?? '';
  return typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b?.type === 'text' ? b.text : b?.type === 'image' ? `image:${b.data ?? ''}` : '')).join('\n') : '';
};
// Looking is never refused: it is the step the guard itself asks for, and it changes nothing.
const LOOKS = new Set(['take_screenshot']);
// act_in_app without "Now showing:" (the helper sent no controls) says nothing about the screen, so it can't show a loop.
const saysNothing = (name, raw) => name === 'act_in_app' && typeof raw === 'string' && !/\nNow showing: /.test(raw);
const digest = (s) => createHash('sha1').update(String(s)).digest('hex').slice(0, 12);
// Why a call failed, as a short code from the helper's and the tools' error wording: never the message itself, which
// holds screen text and what was asked for. First match wins.
const REASONS = [
  [/^Blocked for safety/, 'blocked'], [/switched off/, 'actions_off'], [/said no/, 'declined'],
  [/^Stopped before (clicking|choosing)/, 'needs_yes'],
  [/Accessibility|Screen Recording permission/, 'permission'],
  [/timed out/i, 'timeout'],
  [/No matching window/i, 'no_window'],
  [/no visible text|no text "/, 'no_visible_text'],
  [/no control with id|id is out of date|No control \d+/, 'stale_id'],
  [/appears \d+ times on screen/, 'ambiguous'],
  [/typed, but the text field still shows|cursor isn't in a text field/, 'not_typed'],
  [/Take a (new )?screenshot( first)?[.,]|Look again first|Call read_window on this window first/, 'needs_look'],
  [/is in front instead of|came to the front|Couldn't bring/, 'wrong_app'],
  [/no text field called|no dropdown called/, 'no_field'],
];
const reasonOf = (msg) => REASONS.find(([re]) => re.test(msg))?.[1] ?? 'error';
// The tools whose error wording is Jarvis's own, with what came off the screen or from the model always in quotes.
// Not run_command or the web tools: their errors carry command output and page text.
const SCREEN_TOOLS = new Set(['act_in_app', 'read_window', 'take_screenshot', 'list_windows', 'draw', 'open']);
/** A failure's words, safe for the log, at most 200 characters. Out: everything from a message's first quote to its
 *  last (quoted text can hold quotes of its own, 5' 11" tall), and all after a quote left open; the user's name before
 *  "said no"; a window target, password lengths and key names; web addresses, domains, emails and paths. */
export const errorText = (msg) => String(msg)
  .replace(/[“”]/g, '"')
  .replace(/"[\s\S]*"|"[^"]*$/, '"…"')
  .replace(/'[^'\s][^']*?'(?=[\s.,:;)]|$)/g, "'…'")
  .replace(/^[^,.:"]*? said no\b/, '… said no')
  .replace(/(No matching window is open for )[^.]+\./, '$1….')
  .replace(/(the password field shows )[^.]*\./, '$1…')
  .replace(/(unknown (?:key|action) ).*$/, '$1…')
  .replace(/\b[a-z][\w+.-]*:\/\/\S+/gi, '[url]')
  .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
  .replace(/\b[A-Za-z]:\\\S+/g, '[path]')
  .replace(/(^|[\s(])~?\/[^\s,;)]+/g, '$1[path]')
  .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, '[domain]')
  .replace(/\s+/g, ' ').trim().slice(0, 200);
// Escape (closing a menu or popup that came up) is never what got stuck: a plan of just that, and waits, always runs.
const harmless = (args) => Array.isArray(args?.steps) && args.steps.length > 0 && args.steps.some((x) => x?.do === 'key')
  && args.steps.every((x) => x?.do === 'wait' || (x?.do === 'key' && /^(escape|esc)$/i.test(String(x.key ?? '').trim())));

/** Wraps each tool's execute in place (tools added later aren't wrapped) and returns the same array. request: the
 *  current request's number (a Classic message or a Live turn); the repeat count starts over with each new one.
 *  goals: also stop failing act_in_app by goal and count (GOAL_LIMIT, FAIL_LIMIT); off for the operator agent, whose
 *  whole job is one request. */
const NON_RECOVERABLE = new Set(['blocked', 'needs_yes', 'actions_off', 'declined', 'aborted', 'loop_guard', 'permission', 'needs_look']);
const SOFT_MISS_TOOLS = new Set(['run_command', 'search_files', 'list_files', 'list_windows', 'read_window', 'act_in_app', 'open', 'phone_action', 'phone_status']);
const SOFT_MISS_RE = /\b(no devices|list of devices attached\s*$|not found|no matching|0 results|no matches|unable to connect|cannot connect|failed to connect|connection refused|offline|unreachable)\b/i;

/** True when an investigation/action tool succeeded at exit-code level but returned an empty / not-found miss. */
export function isSoftMiss(name, raw) {
  if (!SOFT_MISS_TOOLS.has(name) || typeof raw !== 'string') return false;
  const t = raw.trim();
  if (!t || t.length > 600) return false;
  return SOFT_MISS_RE.test(t);
}

/** General analyze-and-recover / agentic goal-loop guidance attached to failed or soft-miss tool results. */
export function recoveryNote(reason, attempt, trace = [], maxStrategies = 2) {
  if (NON_RECOVERABLE.has(reason)) return '';
  const path = trace.length ? ` · trace=${trace.slice(-5).join(' -> ')}` : '';
  if (attempt > maxStrategies) {
    return `\n[GOAL_STOP ${maxStrategies}/${maxStrategies} · reason=${reason}${path}] Strategy budget reached — stop retrying and honestly summarize every distinct angle checked and what blocked it.`;
  }
  const webHint = attempt >= 2
    ? ' After 2+ failed strategies, call web_search once (or switch tool class) to discover alternate ways before trying the next angle.'
    : '';
  if (maxStrategies <= 2) {
    return `\n[RECOVERY ${attempt}/${maxStrategies} · reason=${reason}${path}] Analyze before retrying: (1) verify current state (it may have succeeded after a delay, opened a dialog, or changed view); (2) check how the prior step affected the target (scrolled it away, hid it, changed tabs, or covered it); (3) if unsure how this app, website, or command actually works, run one quick web_search to learn its mechanism (shortcuts, hidden UI, direct URL, or CLI flags); (4) retry with a genuinely different approach — never repeat the identical failing call.`;
  }
  return `\n[GOAL_LOOP ${attempt}/${maxStrategies} · reason=${reason}${path}] Keep working silently on this goal — do NOT explain failure yet: (1) verify current state; (2) check how prior steps affected the target; (3) try a genuinely different strategy (different command, flag, tool, path, UI action, or check — never repeat the same call).${webHint}`;
}

export function guardTools(tools, { log = () => {}, request = () => 0, goals = false, failLimit = FAIL_LIMIT, strategyLimit = 2, onGoalLoop = null, stealth = () => false } = {}) {
  let last = null; // the latest call that ran in this request: { key, sig, same, req }
  let fails = { req: null, n: 0, by: new Map(), pixels: 0, free: 0, trace: [], strategies: 0 }; // failed act_in_app + agentic goal-loop trace
  const lastSig = new Map(); // tool name → its latest result's digest
  for (const t of tools) {
    const run = t.execute;
    if (typeof run !== 'function' || run.guarded) continue;
    t.execute = async function execute(args, ctx) {
      const key = actionKey(t.name, args), id = ctx?.toolCallId, t0 = Date.now(), req = request();
      const trace = (data) => { if (stealth()) log('stealth', data); }; // stealth mode: one tiny decision line per tool call
      if (last && last.req !== req) last = null;
      if (last?.key === key && last.same >= LOOP_LIMIT && !LOOKS.has(t.name)) {
        log('tool_outcome', { id, name: t.name, ok: false, reason: 'loop_guard', same: last.same });
        trace({ name: t.name, ok: false, reason: 'loop' });
        throw new Error(LOOP_MESSAGE);
      }
      const goal = goals ? goalOf(t.name, args) : null;
      if (fails.req !== req) fails = { req, n: 0, by: new Map(), pixels: 0, free: 0, trace: [], strategies: 0 };
      const mine = fails; // counted into the request this call started in, even if it ends in a later one
      // failLimit spent on words or ids still leaves clicking by pixels GOAL_LIMIT tries in all (worked or not: a
      // click_at rarely fails): a canvas page (Google Docs) has no words for click_text to find, and a click_at from a
      // fresh screenshot is a different way in. Never one that selects all or deletes: stuck is no time to wipe a page.
      const stuck = fails.n >= failLimit;
      if (goals && t.name === 'act_in_app' && !harmless(args) && ((stuck && (goal !== AT || fails.pixels >= GOAL_LIMIT || wipes(args))) || (goal && (fails.by.get(goal) ?? 0) >= GOAL_LIMIT))) {
        log('tool_outcome', { id, name: t.name, ok: false, reason: 'loop_guard', fails: fails.n });
        trace({ name: t.name, ok: false, reason: 'stuck' });
        throw new Error(STUCK_MESSAGE);
      }
      if (goals && stuck && goal === AT) fails.pixels++;
      let raw, err = null;
      try { raw = await run.call(this, args, ctx); } catch (e) { err = e; }
      if (ctx?.signal?.aborted) { log('tool_outcome', { id, name: t.name, ok: false, reason: 'aborted', ms: Date.now() - t0 }); trace({ name: t.name, ok: false, reason: 'aborted' }); }
      else {
        const blind = !err && saysNothing(t.name, raw);
        const sig = err ? `error:${digest(err?.message ?? err)}` : digest(signalOf(raw));
        const prev = blind ? null : lastSig.get(t.name);
        const same = !blind && last?.key === key && last.sig === sig ? last.same + 1 : 1;
        last = { key, sig, same, req };
        if (!err && !blind) lastSig.set(t.name, sig);
        const msg = String(err?.message ?? err);
        log('tool_outcome', { id, name: t.name, ok: !err, changed: err || prev == null ? null : sig !== prev, same, ms: Date.now() - t0, ...(err ? { reason: reasonOf(msg), ...(SCREEN_TOOLS.has(t.name) ? { error: errorText(msg) } : {}) } : {}) });
        trace({ name: t.name, ok: !err, ms: Date.now() - t0, ...(err ? { reason: reasonOf(msg) } : {}) });
      }
      // A goal that worked starts over (every page of a wizard ends in "Next": one goal, many pages). A check that
      // stopped the call before anything ran (ranNothing: the screenshot was out of date) isn't a try at it, for the first RAN_NOTHING_FREE in a request.
      if (!ctx?.signal?.aborted) {
        const rawMsg = err ? String(err?.message ?? err) : '';
        const soft = !err && strategyLimit > 2 && isSoftMiss(t.name, raw);
        const code = err ? reasonOf(rawMsg) : soft ? 'not_found' : 'ok';
        mine.trace.push(`${t.name}(${err || soft ? `FAIL:${code}` : 'ok'})`);
        if (mine.trace.length > 8) mine.trace.shift();
        if ((err && !err?.ranNothing && !NON_RECOVERABLE.has(code)) || soft) {
          mine.strategies++;
          const note = recoveryNote(code, mine.strategies, mine.trace, strategyLimit);
          if (note) {
            if (err && !rawMsg.includes('[RECOVERY ') && !rawMsg.includes('[GOAL_')) {
              err = Object.assign(new Error(`${rawMsg}${note}`), err);
            } else if (soft) {
              raw = `${raw}${note}`;
            }
          }
          if (onGoalLoop && mine.strategies <= strategyLimit) {
            try { onGoalLoop({ name: t.name, code, strategy: mine.strategies, maxStrategies: strategyLimit, req }); } catch {}
          }
        }
      }
      if (goals && t.name === 'act_in_app' && !ctx?.signal?.aborted && !(err?.ranNothing && mine.free++ < RAN_NOTHING_FREE)) { if (err) { mine.n++; if (goal) mine.by.set(goal, (mine.by.get(goal) ?? 0) + 1); } else if (goal) mine.by.delete(goal); }
      if (err) throw err;
      return raw;
    };
    t.execute.guarded = true;
  }
  return tools;
}
