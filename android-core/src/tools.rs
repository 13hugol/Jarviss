use crate::config::{LIVE_MODELS, LOOKS, TONES};
use crate::store::{
    looks_secret, now_ms, uid, CommitmentItem, FactItem, FlowItem, MomentItem, NoteItem,
    SnippetItem, Store, TimerItem, UndoEntry,
};
use serde_json::{json, Value};

pub fn tool_specs() -> Vec<(&'static str, &'static str, Value, bool)> {
    let s = || json!({"type": "string"});
    let n = || json!({"type": "number"});
    let b = || json!({"type": "boolean"});
    vec![
        ("phone_open_app", "Open an app by name or package.", json!({"type":"object","properties":{"name":s(),"package":s()}}), true),
        ("phone_read_screen", "Read indexed controls [x,y] and visible text.", json!({"type":"object","properties":{"structured":b()}}), true),
        ("phone_tap_text", "Smart-tap control by fuzzy text/hint/viewId.", json!({"type":"object","properties":{"text":s(),"role":s(),"occurrence":n(),"scrollToFind":b()},"required":["text"]}), true),
        ("phone_type", "Type into target or focused field; optional clear & enter.", json!({"type":"object","properties":{"text":s(),"target":s(),"index":n(),"clear":b(),"enter":b()}}), true),
        ("phone_act", "UI actions (0..1000 coords): tap_index, tap_pos, double_tap, long_press, scroll, swipe, drag, key, wait_for, list_apps, current_app.", json!({"type":"object","properties":{"action":{"type":"string","enum":["tap_index","tap_pos","double_tap","long_press","scroll","swipe","drag","key","wait_for","list_apps","current_app"]},"index":n(),"text":s(),"x":n(),"y":n(),"x1":n(),"y1":n(),"x2":n(),"y2":n(),"durationMs":n(),"direction":{"type":"string","enum":["up","down","left","right"]},"key":s(),"gone":b(),"timeoutMs":n()},"required":["action"]}), true),
        ("phone_workflow", "Run up to 25 steps atomically in ONE call (or replay/save via saved/saveAs).", json!({"type":"object","properties":{"steps":{"type":"array","items":{"type":"object"}},"saved":s(),"saveAs":s(),"stopOnError":b(),"readAfter":b()}}), true),
        ("phone_screenshot", "Capture current screen image to inspect visually (shows a red crosshair at your last tap if recent, so you can verify or adjust).", json!({"type":"object","properties":{}}), true),
        ("phone_draw", "Draw interactive overlays on screen over any app (0..1000 coords): action=annotate (shapes array: rect/circle/spotlight/arrow/label with x,y,w,h,x2,y2,r,label,color), pen (open user freehand annotation pen), or clear. Great for pointing at buttons, highlighting text, or explaining UI.", json!({"type":"object","properties":{"action":{"type":"string","enum":["annotate","pen","clear"]},"shapes":{"type":"array","items":{"type":"object"}},"clearFirst":b(),"durationSec":n(),"color":s()},"required":["action"]}), true),
        ("phone_show_card", "Show PC-style interactive LED visual cards floating over any app: kind=answer|note|code|table|bars|flow|checklist|quiz|timeline|sources|clear. Pass title + text/headers+rows/items/steps/question+options+answerIndex+explanation.", json!({"type":"object","properties":{"kind":{"type":"string","enum":["answer","note","code","table","bars","chart","flow","checklist","list","quiz","timeline","sources","clear"]},"title":s(),"text":s(),"color":s(),"headers":{"type":"array","items":s()},"rows":{"type":"array","items":{"type":"array","items":s()}},"items":{"type":"array","items":{"type":"object"}},"steps":{"type":"array","items":s()},"question":s(),"options":{"type":"array","items":s()},"answerIndex":n(),"explanation":s()},"required":["kind"]}), true),
        ("phone_alarm", "Android Clock alarms/timers: set (with optional repeat days mon..sun & vibrate), show_alarms, show_timers, dismiss, snooze.", json!({"type":"object","properties":{"action":{"type":"string","enum":["set","show_alarms","show_timers","dismiss","snooze"]},"type":{"type":"string","enum":["alarm","timer"]},"hour":n(),"minute":n(),"minutes":n(),"seconds":n(),"label":s(),"days":s(),"vibrate":b(),"skipUi":b()}}), true),
        ("phone_system", "Hardware/telemetry/comms/gallery: battery, volume (set/ringer/dnd/media), brightness, torch, network, overlay, clipboard_get, clipboard_set, notifications, reply_notification (target/app/text via RemoteInput), auto_reply (subAction=add|list|remove|clear|pause|resume, target, app, text, maxReplies), read_otp (last 10m OTP — never save), media (subAction=recent|search|folders|share|open, kind=image|video|all, query, limit, uri), device_info, usage_stats, sensors, dumpsys, routine.", json!({"type":"object","properties":{"action":{"type":"string","enum":["battery","volume","brightness","torch","network","overlay","clipboard_get","clipboard_set","notifications","reply_notification","auto_reply","read_otp","media","device_info","usage_stats","sensors","dumpsys","routine"]},"subAction":s(),"mode":s(),"stream":s(),"value":n(),"command":s(),"on":b(),"text":s(),"target":s(),"app":s(),"query":s(),"kind":s(),"uri":s(),"limit":n(),"maxReplies":n(),"name":s(),"service":s(),"hours":n()},"required":["action"]}), true),
        ("phone_intent", "Assistant intents: open_url, open_settings (wifi/bt/dnd/alarms/location/nfc/airplane/apps/data/date_time/...), sms_draft, email_draft, dial, calendar_add (supports startMs/endMs/allDay), play_media, navigate (driving/walking/biking), take_photo (photo/video), share, web_search.", json!({"type":"object","properties":{"action":{"type":"string","enum":["open_url","open_settings","sms_draft","email_draft","dial","calendar_add","play_media","navigate","take_photo","share","web_search"]},"url":s(),"panel":s(),"to":s(),"cc":s(),"subject":s(),"body":s(),"number":s(),"title":s(),"description":s(),"location":s(),"destination":s(),"mode":s(),"package":s(),"startMs":n(),"endMs":n(),"allDay":b(),"text":s(),"query":s()},"required":["action"]}), true),
        ("phone_setting", "Read or update allowlisted system/secure/global setting.", json!({"type":"object","properties":{"action":{"type":"string","enum":["get","set"]},"namespace":{"type":"string","enum":["system","secure","global"]},"key":s(),"value":s()},"required":["action","namespace","key"]}), false),
        ("pc_bridge", "Full paired PC Jarvis access: status, ask, messages, stop, sync_all (two-way memory & routines), list_tools, call_tool (run ANY PC tool), agent (start/tell/answer/list/report/stop background PC agent), routine (list/add/run/pause/resume/remove shared routine).", json!({"type":"object","properties":{"action":{"type":"string","enum":["status","ask","messages","stop","sync_flows","sync_all","list_tools","call_tool","agent","routine"]},"subAction":s(),"toolName":s(),"toolArgs":{"type":"object"},"text":s(),"brief":s(),"title":s(),"id":s(),"type":s(),"returns":s(),"due":s(),"repeat":s(),"interrupt":b(),"since":n()},"required":["action"]}), true),
        ("web_search", "Native keyless web search (DuckDuckGo + Wikipedia fallback), OR pass url to read a FULL webpage as Markdown with headings, [text](url) links, a Links list, and offset/maxChars pagination to read long pages completely.", json!({"type":"object","properties":{"query":s(),"url":s(),"limit":n(),"offset":n(),"maxChars":n(),"includeLinks":b()}}), true),
        ("timer", "Countdown timers: set, list, pause, resume, extend, cancel.", json!({"type":"object","properties":{"action":{"type":"string","enum":["set","list","pause","resume","extend","cancel"]},"id":s(),"duration":s(),"label":s()},"required":["action"]}), true),
        ("snippet", "Snippets vault: save, list, search, get, copy, delete.", json!({"type":"object","properties":{"action":{"type":"string","enum":["save","list","search","get","copy","delete"]},"id":s(),"title":s(),"text":s(),"query":s(),"tags":s()},"required":["action"]}), true),
        ("undo", "Undo last saved note, snippet, flow deletion, or clipboard change.", json!({"type":"object","properties":{}}), true),
        ("privacy_guard", "Privacy Guard: status, enable, disable, add, remove.", json!({"type":"object","properties":{"action":{"type":"string","enum":["status","enable","disable","add","remove"]},"entry":s()},"required":["action"]}), true),
        ("flows", "Flows memory & long-duration multi-turn plans: add, search, list, update, remove, plan (create numbered plan), plan_next (mark current step done & continue), plan_skip (skip step & continue), plan_pause, plan_resume (continue where stopped), plan_cancel, plan_status.", json!({"type":"object","properties":{"action":{"type":"string","enum":["add","search","list","update","remove","plan","plan_next","plan_skip","plan_pause","plan_resume","plan_cancel","plan_status"]},"id":s(),"title":s(),"text":s(),"query":s(),"status":s(),"steps":s(),"note":s(),"addStep":s()},"required":["action"]}), true),
        ("memory", "Facts & reminders: remember_fact, forget_fact, add_reminder, list_reminders, update_reminder, snooze.", json!({"type":"object","properties":{"action":{"type":"string","enum":["remember_fact","forget_fact","add_reminder","list_reminders","update_reminder","snooze"]},"id":s(),"text":s(),"query":s(),"due":s(),"repeat":s(),"status":s(),"minutes":n()},"required":["action"]}), true),
        ("moments", "Saved moments: save, search, list, forget.", json!({"type":"object","properties":{"action":{"type":"string","enum":["save","search","list","forget"]},"id":s(),"title":s(),"note":s(),"tags":s(),"query":s()},"required":["action"]}), true),
        ("notes", "Second brain notes: read, write, search, list.", json!({"type":"object","properties":{"action":{"type":"string","enum":["read","write","search","list"]},"query":s(),"title":s(),"body":s(),"tags":s()},"required":["action"]}), true),
        ("self", "Jarvis status, settings, and authorship.", json!({"type":"object","properties":{"action":{"type":"string","enum":["status","configure","about"]},"setting":s(),"value":s()},"required":["action"]}), true),
    ]
}

pub fn bidi_declarations(non_blocking: bool) -> Value {
    let decls: Vec<Value> = tool_specs()
        .into_iter()
        .map(|(name, desc, params, _)| {
            let mut obj = json!({
                "name": name,
                "description": desc,
                "parametersJsonSchema": params,
            });
            if non_blocking {
                obj["behavior"] = json!("NON_BLOCKING");
            }
            obj
        })
        .collect();
    json!([{ "functionDeclarations": decls }])
}

pub fn interactions_declarations(lean: bool) -> Vec<Value> {
    tool_specs()
        .into_iter()
        .filter(|(_, _, _, duplex)| !lean || *duplex)
        .map(|(name, desc, params, _)| {
            json!({
                "type": "function",
                "name": name,
                "description": desc,
                "parameters": params,
            })
        })
        .collect()
}

pub fn is_parallel_read(name: &str, args: &Value) -> bool {
    match name {
        "phone_read_screen" => true,
        "phone_act" => matches!(args.get("action").and_then(Value::as_str), Some("list_apps" | "current_app")),
        "phone_system" => matches!(args.get("action").and_then(Value::as_str), Some("battery" | "network" | "device_info" | "notifications" | "read_otp" | "usage_stats" | "sensors" | "dumpsys"))
            || (args.get("action").and_then(Value::as_str) == Some("media") && matches!(args.get("subAction").and_then(Value::as_str), None | Some("recent" | "search" | "folders"))),
        "flows" | "moments" | "notes" => matches!(args.get("action").and_then(Value::as_str), Some("search" | "list" | "read")),
        "memory" => args.get("action").and_then(Value::as_str) == Some("list_reminders"),
        "timer" => args.get("action").and_then(Value::as_str) == Some("list"),
        "self" => matches!(args.get("action").and_then(Value::as_str), Some("status" | "about")),
        "pc_bridge" => matches!(args.get("action").and_then(Value::as_str), Some("status" | "messages" | "list_tools")),
        "web_search" => true,
        _ => false,
    }
}

pub fn is_urgent_tool(name: &str) -> bool {
    matches!(name, "phone_screenshot" | "phone_read_screen" | "phone_workflow" | "pc_bridge")
}

pub const PROACTIVE_CONFIRM_FRAMES: usize = 2;

/// Phone UI/device actions whose spoken confirmation waits for 2 post-action proactive video frames when proactive video is ON.
pub fn is_visual_confirm_tool(name: &str) -> bool {
    matches!(
        name,
        "phone_open_app"
            | "phone_tap_text"
            | "phone_type"
            | "phone_act"
            | "phone_workflow"
            | "phone_alarm"
            | "phone_intent"
            | "phone_setting"
            | "phone_system"
    )
}

pub const MAX_GOAL_STRATEGIES: u32 = 12;

/// True when an investigation/action tool succeeded without throwing but returned an empty / not-found miss.
pub fn is_soft_miss(name: &str, output: &str) -> bool {
    if !matches!(
        name,
        "phone_open_app" | "phone_tap_text" | "phone_type" | "phone_read_screen" | "phone_act" | "phone_workflow" | "pc_bridge"
    ) {
        return false;
    }
    let t = output.trim();
    if t.is_empty() || t.len() > 600 {
        return false;
    }
    let low = t.to_lowercase();
    [
        "no devices", "not found", "no matching", "0 results", "no matches",
        "unable to connect", "cannot connect", "failed to connect", "connection refused",
        "offline", "unreachable", "timed out", "no control matching", "no editable field",
    ]
    .iter()
    .any(|k| low.contains(k))
        || (low.contains("list of devices attached") && low.lines().count() <= 1)
}

/// Autonomous 12-strategy Live goal-loop directive appended to failed or soft-miss tool outputs.
/// Skips safety/permission/user-cancel errors so policy boundaries are never retried.
pub fn analyze_tool_failure(trace: &[String], name: &str, is_error: bool, output: &str, attempt: u32) -> Option<String> {
    let looks_err = is_error || output.starts_with("Error:") || is_soft_miss(name, output);
    if !looks_err {
        return None;
    }
    let low = output.to_lowercase();
    if low.contains("blocked by privacy guard")
        || low.contains("refused")
        || low.contains("cancelled")
        || low.contains("accessibility is off")
        || low.contains("not allowlisted")
        || low.contains("permission")
    {
        return None;
    }
    let seq = if trace.is_empty() { String::new() } else { format!(" · trace={}", trace.iter().rev().take(5).rev().cloned().collect::<Vec<_>>().join(" -> ")) };
    if attempt > MAX_GOAL_STRATEGIES {
        return Some(format!(
            "\n[GOAL_STOP {MAX_GOAL_STRATEGIES}/{MAX_GOAL_STRATEGIES}{seq}] {name} hit the strategy budget — stop retrying and honestly summarize every distinct angle checked and what blocked it."
        ));
    }
    let web_hint = if attempt >= 2 {
        " After 2+ failed strategies, call web_search once (or switch tool class) to discover alternate ways before trying the next angle."
    } else {
        ""
    };
    Some(format!(
        "\n[GOAL_LOOP {attempt}/{MAX_GOAL_STRATEGIES}{seq}] Keep working silently on this goal — do NOT explain failure yet: (1) verify current state; (2) check how prior steps affected the target; (3) try a genuinely different strategy (different tool, query, command, path, or UI step — never repeat the same call).{web_hint}"
    ))
}

/// Runs pure Rust store tools locally; returns None when the tool must be dispatched to Android OS / PC bridge.
pub fn execute_local(store: &mut Store, name: &str, args: &Value, version: &str) -> Option<Result<String, String>> {
    let str_arg = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
    let res = match name {
        "timer" => {
            let act = str_arg("action");
            match act.as_str() {
                "set" => {
                    let dur_str = str_arg("duration");
                    let Some(ms) = Store::parse_duration_ms(&dur_str) else {
                        return Some(Err(format!("Invalid duration \"{dur_str}\".")));
                    };
                    let label = { let l = str_arg("label"); if l.is_empty() { "Timer".into() } else { l } };
                    let t = TimerItem {
                        id: uid("tm"),
                        label: label.clone(),
                        duration_ms: ms,
                        remaining_ms: ms,
                        ends_at: now_ms() + ms,
                        status: "running".into(),
                        created_at: now_ms(),
                    };
                    let id = t.id.clone();
                    store.data.timers.push(t);
                    let _ = store.save();
                    Ok(format!("Timer set ({id}): {label} for {}.", Store::format_remaining(ms)))
                }
                "pause" | "resume" | "cancel" | "extend" => {
                    let id = str_arg("id");
                    if let Some(pos) = store.data.timers.iter().position(|t| t.id == id || t.label.eq_ignore_ascii_case(&id)) {
                        if act == "cancel" {
                            store.data.timers.remove(pos);
                            let _ = store.save();
                            Ok("Timer cancelled.".into())
                        } else if act == "extend" {
                            let add = Store::parse_duration_ms(&str_arg("duration")).unwrap_or(60_000);
                            let t = &mut store.data.timers[pos];
                            if t.status == "running" {
                                t.ends_at += add;
                                t.remaining_ms = (t.ends_at - now_ms()).max(0);
                            } else {
                                t.remaining_ms += add;
                                t.ends_at = now_ms() + t.remaining_ms;
                            }
                            t.duration_ms += add;
                            let label = t.label.clone();
                            let rem = Store::format_remaining(t.remaining_ms);
                            let _ = store.save();
                            Ok(format!("Extended {label} ({rem})."))
                        } else {
                            let t = &mut store.data.timers[pos];
                            if act == "pause" {
                                t.remaining_ms = (t.ends_at - now_ms()).max(0);
                                t.status = "paused".into();
                            } else {
                                t.ends_at = now_ms() + t.remaining_ms;
                                t.status = "running".into();
                            }
                            let label = t.label.clone();
                            let _ = store.save();
                            Ok(format!("{act}: {label}."))
                        }
                    } else {
                        Err("Timer not found.".into())
                    }
                }
                _ => {
                    let lines: Vec<String> = store.data.timers.iter().map(|t| {
                        let rem = if t.status == "running" { (t.ends_at - now_ms()).max(0) } else { t.remaining_ms };
                        format!("[{}] {}: {} ({})", t.id, t.label, Store::format_remaining(rem), t.status)
                    }).collect();
                    Ok(if lines.is_empty() { "No timers.".into() } else { lines.join("\n") })
                }
            }
        }
        "privacy_guard" => {
            match str_arg("action").as_str() {
                "enable" => { store.data.config.privacy_enabled = true; let _ = store.save(); Ok("Privacy Guard enabled.".into()) }
                "disable" => { store.data.config.privacy_enabled = false; let _ = store.save(); Ok("Privacy Guard disabled.".into()) }
                "add" => {
                    let entry = str_arg("entry");
                    if entry.is_empty() { Err("Missing entry.".into()) } else {
                        store.data.config.privacy_extra.push(entry.clone());
                        let _ = store.save();
                        Ok(format!("Added \"{entry}\" to Privacy Guard."))
                    }
                }
                "remove" => {
                    let entry = str_arg("entry").to_lowercase();
                    let before = store.data.config.privacy_extra.len();
                    store.data.config.privacy_extra.retain(|e| e.to_lowercase() != entry);
                    let _ = store.save();
                    Ok(if store.data.config.privacy_extra.len() < before { "Removed rule." } else { "Rule not found." }.into())
                }
                _ => Ok(format!("Privacy Guard {} (custom: {}).", if store.data.config.privacy_enabled { "ON" } else { "OFF" }, store.data.config.privacy_extra.join(", "))),
            }
        }
        "flows" => {
            match str_arg("action").as_str() {
                "add" => {
                    let text = str_arg("text");
                    if looks_secret(&text) { return Some(Err("Refused to save a secret in Flows.".into())); }
                    let title = { let t = str_arg("title"); if t.is_empty() { text.chars().take(48).collect() } else { t } };
                    let steps = str_arg("steps").split('|').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect();
                    let f = FlowItem {
                        id: uid("fl"), title: title.clone(), text, status: { let s = str_arg("status"); if s.is_empty() { "open".into() } else { s } },
                        steps, workflow_steps: None, mode: "tool".into(), created_at: now_ms(), updated_at: now_ms(),
                    };
                    let id = f.id.clone();
                    store.data.flows.insert(0, f);
                    let _ = store.save();
                    Ok(format!("Saved flow [{id}] \"{title}\"."))
                }
                "search" => {
                    let q = str_arg("query").to_lowercase();
                    let hits: Vec<String> = store.data.flows.iter()
                        .filter(|f| f.title.to_lowercase().contains(&q) || f.text.to_lowercase().contains(&q))
                        .take(10)
                        .map(|f| format!("[{}] ({}) {}: {}", f.id, f.status, f.title, f.text.chars().take(120).collect::<String>()))
                        .collect();
                    Ok(if hits.is_empty() { "No matching flows.".into() } else { hits.join("\n") })
                }
                "update" => {
                    let id = str_arg("id");
                    if let Some(f) = store.data.flows.iter_mut().find(|f| f.id == id) {
                        let st = str_arg("status");
                        if !st.is_empty() { f.status = st; }
                        let add = str_arg("addStep");
                        if !add.is_empty() { f.steps.push(add); }
                        f.updated_at = now_ms();
                        let s_out = f.status.clone();
                        let _ = store.save();
                        Ok(format!("Updated flow [{id}] ({s_out})."))
                    } else {
                        Err("Flow not found.".into())
                    }
                }
                "plan" => {
                    let title = { let t = str_arg("title"); if t.is_empty() { "Execution plan".into() } else { t } };
                    let steps: Vec<String> = str_arg("steps").split('|').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect();
                    if steps.is_empty() { return Some(Err("plan needs pipe-separated steps.".into())); }
                    let first = steps[0].clone();
                    let f = FlowItem {
                        id: uid("pl"), title: title.clone(), text: format!("Multi-turn plan ({} steps)", steps.len()),
                        status: "active".into(), steps, workflow_steps: None, mode: "plan".into(), created_at: now_ms(), updated_at: now_ms(),
                    };
                    let id = f.id.clone();
                    store.data.flows.insert(0, f);
                    let _ = store.save();
                    Ok(format!("[PLAN_CONTINUE] Created plan [{id}] \"{title}\". Execute step 1 now: {first}"))
                }
                "plan_next" | "plan_skip" => {
                    let skip = str_arg("action") == "plan_skip";
                    let id = str_arg("id");
                    let note = str_arg("note");
                    let is_done = |s: &str| s.starts_with("✓ ") || s.starts_with("⊘ ");
                    let pos = store.data.flows.iter().position(|f| if id.is_empty() { f.mode == "plan" && f.status == "active" } else { f.id == id });
                    let Some(idx) = pos else { return Some(Err("No active plan found.".into())); };
                    let f = &mut store.data.flows[idx];
                    let mark = if skip { "⊘" } else { "✓" };
                    let done_step = f.steps.iter_mut().find(|s| !is_done(s));
                    let finished = if let Some(s) = done_step {
                        *s = format!("{mark} {s}{}", if note.is_empty() { String::new() } else { format!(" ({note})") });
                        f.steps.iter().find(|x| !is_done(x)).cloned()
                    } else { None };
                    f.updated_at = now_ms();
                    let pid = f.id.clone();
                    let ptitle = f.title.clone();
                    if let Some(next_step) = finished {
                        let done_cnt = f.steps.iter().filter(|x| is_done(x)).count();
                        let total = f.steps.len();
                        f.status = "active".into();
                        let _ = store.save();
                        Ok(format!("[PLAN_CONTINUE] Plan [{pid}] \"{ptitle}\" ({done_cnt}/{total}). Next step: {next_step}"))
                    } else {
                        f.status = "done".into();
                        let _ = store.save();
                        Ok(format!("Plan [{pid}] \"{ptitle}\" completed — all steps done."))
                    }
                }
                "plan_pause" => {
                    let id = str_arg("id");
                    let pos = store.data.flows.iter().position(|f| if id.is_empty() { f.mode == "plan" && f.status == "active" } else { f.id == id });
                    let Some(idx) = pos else { return Some(Err("No active plan to pause.".into())); };
                    let f = &mut store.data.flows[idx];
                    f.status = "paused".into();
                    f.updated_at = now_ms();
                    let pid = f.id.clone();
                    let ptitle = f.title.clone();
                    let _ = store.save();
                    Ok(format!("Paused plan [{pid}] \"{ptitle}\"."))
                }
                "plan_resume" => {
                    let id = str_arg("id");
                    let pos = store.data.flows.iter().position(|f| if id.is_empty() { f.mode == "plan" && (f.status == "paused" || f.status == "active") } else { f.id == id });
                    let Some(idx) = pos else { return Some(Err("No paused or active plan to resume.".into())); };
                    let is_done = |s: &str| s.starts_with("✓ ") || s.starts_with("⊘ ");
                    let f = &mut store.data.flows[idx];
                    let Some(next_step) = f.steps.iter().find(|x| !is_done(x)).cloned() else {
                        f.status = "done".into();
                        let pid = f.id.clone();
                        let _ = store.save();
                        return Some(Ok(format!("Plan [{pid}] already has all steps complete.")));
                    };
                    f.status = "active".into();
                    f.updated_at = now_ms();
                    let done_cnt = f.steps.iter().filter(|x| is_done(x)).count();
                    let total = f.steps.len();
                    let pid = f.id.clone();
                    let ptitle = f.title.clone();
                    let _ = store.save();
                    Ok(format!("[PLAN_CONTINUE] Resumed plan [{pid}] \"{ptitle}\" ({done_cnt}/{total}). Execute next step now: {next_step}"))
                }
                "plan_cancel" => {
                    let id = str_arg("id");
                    let pos = store.data.flows.iter().position(|f| if id.is_empty() { f.mode == "plan" && (f.status == "active" || f.status == "paused") } else { f.id == id });
                    let Some(idx) = pos else { return Some(Err("No plan found to cancel.".into())); };
                    let f = &mut store.data.flows[idx];
                    f.status = "cancelled".into();
                    f.updated_at = now_ms();
                    let pid = f.id.clone();
                    let ptitle = f.title.clone();
                    let _ = store.save();
                    Ok(format!("Cancelled plan [{pid}] \"{ptitle}\"."))
                }
                "plan_status" => {
                    let is_done = |s: &str| s.starts_with("✓ ") || s.starts_with("⊘ ");
                    let plans: Vec<String> = store.data.flows.iter()
                        .filter(|f| f.mode == "plan" && matches!(f.status.as_str(), "active" | "paused"))
                        .take(5)
                        .map(|f| {
                            let done_cnt = f.steps.iter().filter(|x| is_done(x)).count();
                            let next = f.steps.iter().find(|x| !is_done(x)).map(String::as_str).unwrap_or("none");
                            format!("[{}] ({} {}/{}) {} — next: {}", f.id, f.status, done_cnt, f.steps.len(), f.title, next)
                        })
                        .collect();
                    Ok(if plans.is_empty() { "No active or paused plans.".into() } else { plans.join("\n") })
                }
                "remove" => {
                    let id = str_arg("id");
                    if let Some(pos) = store.data.flows.iter().position(|f| f.id == id) {
                        let removed = store.data.flows.remove(pos);
                        if let Ok(prev) = serde_json::to_string(&removed) {
                            store.data.undo.insert(0, UndoEntry {
                                id: uid("un"), kind: "flow_delete".into(), label: format!("Delete flow \"{}\"", removed.title), prev, at: now_ms(),
                            });
                            store.data.undo.truncate(25);
                        }
                        let _ = store.save();
                        Ok(format!("Deleted flow \"{}\".", removed.title))
                    } else {
                        Err("Flow not found.".into())
                    }
                }
                _ => {
                    let list: Vec<String> = store.data.flows.iter().take(20)
                        .map(|f| format!("[{}] ({}) {}", f.id, f.status, f.title))
                        .collect();
                    Ok(if list.is_empty() { "No flows saved.".into() } else { list.join("\n") })
                }
            }
        }
        "memory" => {
            match str_arg("action").as_str() {
                "remember_fact" => {
                    let text = str_arg("text");
                    if looks_secret(&text) { return Some(Err("Refused to remember a secret.".into())); }
                    let f = FactItem { id: uid("fc"), text, created_at: now_ms() };
                    let id = f.id.clone();
                    store.data.facts.insert(0, f);
                    let _ = store.save();
                    Ok(format!("Remembered [{id}]."))
                }
                "forget_fact" => {
                    let q = str_arg("query").to_lowercase();
                    let before = store.data.facts.len();
                    store.data.facts.retain(|f| f.id.to_lowercase() != q && !f.text.to_lowercase().contains(&q));
                    let _ = store.save();
                    Ok(if store.data.facts.len() < before { "Fact forgotten." } else { "No matching fact." }.into())
                }
                "add_reminder" => {
                    let text = str_arg("text");
                    let due = str_arg("due");
                    let c = CommitmentItem {
                        id: uid("rm"), text: text.clone(), due: due.clone(),
                        status: "open".into(), repeat: str_arg("repeat"), created_at: now_ms(), updated_at: now_ms(),
                    };
                    let id = c.id.clone();
                    store.data.commitments.insert(0, c);
                    let _ = store.save();
                    Ok(format!("Added reminder [{id}]: {text}{}", if due.is_empty() { String::new() } else { format!(" (due {due})") }))
                }
                "update_reminder" => {
                    let id = str_arg("id");
                    if let Some(c) = store.data.commitments.iter_mut().find(|x| x.id == id) {
                        let st = str_arg("status");
                        if !st.is_empty() { c.status = st; }
                        let due = str_arg("due");
                        if !due.is_empty() { c.due = due; }
                        c.updated_at = now_ms();
                        let s_out = c.status.clone();
                        let _ = store.save();
                        Ok(format!("Updated reminder [{id}] ({s_out})."))
                    } else { Err("Reminder not found.".into()) }
                }
                "remove_reminder" => {
                    let id = str_arg("id");
                    let before = store.data.commitments.len();
                    store.data.commitments.retain(|c| c.id != id);
                    let _ = store.save();
                    Ok(if store.data.commitments.len() < before { "Deleted reminder." } else { "Reminder not found." }.into())
                }
                "snooze" => {
                    let id = str_arg("id");
                    let mins = args.get("minutes").and_then(Value::as_i64).unwrap_or(15).clamp(1, 1440);
                    if let Some(c) = store.data.commitments.iter_mut().find(|x| x.id == id) {
                        c.due = format!("in {mins}m");
                        c.updated_at = now_ms();
                        let t = c.text.clone();
                        let _ = store.save();
                        Ok(format!("Snoozed \"{t}\" for {mins}m."))
                    } else { Err("Reminder not found.".into()) }
                }
                _ => {
                    let list: Vec<String> = store.data.commitments.iter()
                        .filter(|c| c.status == "open")
                        .take(20)
                        .map(|c| format!("[{}] {}{}", c.id, c.text, if c.due.is_empty() { String::new() } else { format!(" · {}", c.due) }))
                        .collect();
                    Ok(if list.is_empty() { "No open reminders.".into() } else { list.join("\n") })
                }
            }
        }
        "snippet" => {
            match str_arg("action").as_str() {
                "save" => {
                    let text = str_arg("text");
                    if looks_secret(&text) { return Some(Err("Refused to save a secret snippet.".into())); }
                    let title = str_arg("title");
                    let sn = SnippetItem { id: uid("sn"), title: title.clone(), text, tags: Vec::new(), updated_at: now_ms() };
                    let id = sn.id.clone();
                    store.data.snippets.insert(0, sn);
                    let _ = store.save();
                    Ok(format!("Saved snippet \"{title}\" ({id})."))
                }
                "delete" => {
                    let id = str_arg("id");
                    if let Some(pos) = store.data.snippets.iter().position(|s| s.id == id) {
                        let removed = store.data.snippets.remove(pos);
                        if let Ok(prev) = serde_json::to_string(&removed) {
                            store.data.undo.insert(0, UndoEntry {
                                id: uid("un"), kind: "snippet_delete".into(), label: format!("Delete snippet \"{}\"", removed.title), prev, at: now_ms(),
                            });
                            store.data.undo.truncate(25);
                        }
                        let _ = store.save();
                        Ok("Deleted snippet.".into())
                    } else {
                        Err("Snippet not found.".into())
                    }
                }
                "get" => {
                    let q = str_arg("id").to_lowercase();
                    let q = if q.is_empty() { str_arg("query").to_lowercase() } else { q };
                    store.data.snippets.iter()
                        .find(|s| s.id.to_lowercase() == q || s.title.to_lowercase().contains(&q))
                        .map(|s| format!("{}: {}", s.title, s.text))
                        .ok_or_else(|| "Snippet not found.".into())
                }
                "search" => {
                    let q = str_arg("query").to_lowercase();
                    let list: Vec<String> = store.data.snippets.iter()
                        .filter(|s| s.title.to_lowercase().contains(&q) || s.text.to_lowercase().contains(&q))
                        .take(12).map(|s| format!("[{}] {}", s.id, s.title)).collect();
                    Ok(if list.is_empty() { "No snippets found.".into() } else { list.join("\n") })
                }
                "copy" => return None, // Needs Android clipboard
                _ => {
                    let list: Vec<String> = store.data.snippets.iter().take(20).map(|s| format!("[{}] {}", s.id, s.title)).collect();
                    Ok(if list.is_empty() { "No snippets saved.".into() } else { list.join("\n") })
                }
            }
        }
        "moments" => {
            match str_arg("action").as_str() {
                "save" => {
                    let title = str_arg("title");
                    let m = MomentItem { id: uid("mm"), title: title.clone(), note: str_arg("note"), tags: Vec::new(), created_at: now_ms() };
                    let id = m.id.clone();
                    store.data.moments.insert(0, m);
                    let _ = store.save();
                    Ok(format!("Saved moment [{id}] \"{title}\"."))
                }
                "forget" => {
                    let id = str_arg("id");
                    let before = store.data.moments.len();
                    store.data.moments.retain(|m| m.id != id);
                    let _ = store.save();
                    Ok(if store.data.moments.len() < before { "Deleted moment." } else { "Moment not found." }.into())
                }
                "search" => {
                    let q = str_arg("query").to_lowercase();
                    let list: Vec<String> = store.data.moments.iter()
                        .filter(|m| m.title.to_lowercase().contains(&q) || m.note.to_lowercase().contains(&q))
                        .take(12).map(|m| format!("[{}] {}: {}", m.id, m.title, m.note)).collect();
                    Ok(if list.is_empty() { "No matching moments.".into() } else { list.join("\n") })
                }
                _ => {
                    let list: Vec<String> = store.data.moments.iter().take(20).map(|m| format!("[{}] {}", m.id, m.title)).collect();
                    Ok(if list.is_empty() { "No moments saved.".into() } else { list.join("\n") })
                }
            }
        }
        "notes" => {
            match str_arg("action").as_str() {
                "write" => {
                    let title = str_arg("title");
                    let body = str_arg("body");
                    if looks_secret(&body) { return Some(Err("Refused to store secrets in notes.".into())); }
                    let id_arg = str_arg("id");
                    let tags: Vec<String> = str_arg("tags").split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect();
                    let found_pos = if !id_arg.is_empty() {
                        store.data.notes.iter().position(|n| n.id == id_arg)
                    } else {
                        store.data.notes.iter().position(|n| n.title.eq_ignore_ascii_case(&title))
                    };
                    if let Some(pos) = found_pos {
                        if let Ok(prev) = serde_json::to_string(&store.data.notes[pos]) {
                            let lbl = format!("Edit note \"{}\"", store.data.notes[pos].title);
                            store.data.undo.insert(0, UndoEntry { id: uid("un"), kind: "note_save".into(), label: lbl, prev, at: now_ms() });
                            store.data.undo.truncate(25);
                        }
                        let n = &mut store.data.notes[pos];
                        if !title.is_empty() { n.title = title.clone(); }
                        n.body = body;
                        if !tags.is_empty() { n.tags = tags; }
                        n.updated_at = now_ms();
                        let id = n.id.clone();
                        let out_t = n.title.clone();
                        let _ = store.save();
                        Ok(format!("Updated note \"{out_t}\" [{id}]."))
                    } else {
                        let n = NoteItem { id: uid("nt"), title: title.clone(), body, tags, updated_at: now_ms() };
                        let id = n.id.clone();
                        store.data.notes.insert(0, n);
                        let _ = store.save();
                        Ok(format!("Saved note \"{title}\" [{id}]."))
                    }
                }
                "delete" => {
                    let id = str_arg("id");
                    if let Some(pos) = store.data.notes.iter().position(|n| n.id == id) {
                        let removed = store.data.notes.remove(pos);
                        if let Ok(prev) = serde_json::to_string(&removed) {
                            store.data.undo.insert(0, UndoEntry {
                                id: uid("un"), kind: "note_delete".into(), label: format!("Delete note \"{}\"", removed.title), prev, at: now_ms(),
                            });
                            store.data.undo.truncate(25);
                        }
                        let _ = store.save();
                        Ok(format!("Deleted note \"{}\".", removed.title))
                    } else {
                        Err("Note not found.".into())
                    }
                }
                "read" => {
                    let q = str_arg("query").to_lowercase();
                    store.data.notes.iter()
                        .find(|n| n.id.to_lowercase() == q || n.title.to_lowercase().contains(&q))
                        .map(|n| format!("# {}\n{}", n.title, n.body))
                        .ok_or_else(|| "Note not found.".into())
                }
                "search" => {
                    let q = str_arg("query").to_lowercase();
                    let list: Vec<String> = store.data.notes.iter()
                        .filter(|n| n.title.to_lowercase().contains(&q) || n.body.to_lowercase().contains(&q))
                        .take(12).map(|n| format!("[{}] {}", n.id, n.title)).collect();
                    Ok(if list.is_empty() { "No matching notes.".into() } else { list.join("\n") })
                }
                _ => {
                    let list: Vec<String> = store.data.notes.iter().map(|n| format!("[{}] {}", n.id, n.title)).collect();
                    Ok(if list.is_empty() { "No notes yet.".into() } else { list.join("\n") })
                }
            }
        }
        "undo" => {
            if store.data.undo.is_empty() {
                Ok("Nothing to undo yet.".into())
            } else {
                let entry = store.data.undo.remove(0);
                match entry.kind.as_str() {
                    "flow_delete" => {
                        if let Ok(item) = serde_json::from_str::<FlowItem>(&entry.prev) {
                            store.data.flows.insert(0, item);
                        }
                    }
                    "snippet_delete" => {
                        if let Ok(item) = serde_json::from_str::<SnippetItem>(&entry.prev) {
                            store.data.snippets.insert(0, item);
                        }
                    }
                    "note_delete" => {
                        if let Ok(item) = serde_json::from_str::<NoteItem>(&entry.prev) {
                            store.data.notes.insert(0, item);
                        }
                    }
                    "note_save" => {
                        if let Ok(item) = serde_json::from_str::<NoteItem>(&entry.prev) {
                            if let Some(pos) = store.data.notes.iter().position(|n| n.id == item.id) {
                                store.data.notes[pos] = item;
                            } else {
                                store.data.notes.insert(0, item);
                            }
                        }
                    }
                    _ => {}
                }
                let _ = store.save();
                Ok(format!("Undid: {}.", entry.label))
            }
        }
        "self" => {
            match str_arg("action").as_str() {
                "about" => Ok(format!("Jarvis {version} (Native Rust + Kotlin, zero WebView) made by Bhugol Gautam, based on Roamies.")),
                "configure" => {
                    let k = str_arg("setting");
                    let v = str_arg("value");
                    let c = &mut store.data.config;
                    match k.as_str() {
                        "liveModel" if LIVE_MODELS.contains(&v.as_str()) => c.live_model = v.clone(),
                        "look" if LOOKS.contains(&v.as_str()) => c.look = v.clone(),
                        "tone" if TONES.contains(&v.as_str()) => c.tone = v.clone(),
                        "audioMode" => c.audio_mode = if v == "assistant" { "assistant".into() } else { "comm".into() },
                        "bargeIn" => c.barge_in = v.eq_ignore_ascii_case("true"),
                        "proactiveVideo" => c.proactive_video = v.eq_ignore_ascii_case("true"),
                        "wakeWord" => c.wake_word = v.eq_ignore_ascii_case("true"),
                        "wakeName" => c.wake_name = v.chars().take(24).collect(),
                        "autoSwitchModel" => c.auto_switch_model = v.eq_ignore_ascii_case("true"),
                        "batterySaver" => c.battery_saver = v.eq_ignore_ascii_case("true"),
                        "privacyEnabled" => c.privacy_enabled = v.eq_ignore_ascii_case("true"),
                        _ => return Some(Err(format!("Unsupported setting \"{k}\"."))),
                    }
                    let _ = store.save();
                    Ok(format!("Set {k} to {v}."))
                }
                _ => Ok(json!({
                    "version": version,
                    "engine": "rust-core-native",
                    "liveModel": store.data.config.live_model,
                    "audioMode": store.data.config.audio_mode,
                    "look": store.data.config.look,
                    "counts": {
                        "flows": store.data.flows.len(),
                        "facts": store.data.facts.len(),
                        "reminders": store.data.commitments.len(),
                        "snippets": store.data.snippets.len(),
                        "timers": store.data.timers.len(),
                        "moments": store.data.moments.len(),
                        "notes": store.data.notes.len(),
                        "timeline": store.data.timeline.len(),
                    }
                }).to_string()),
            }
        }
        _ => return None,
    };
    Some(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lean_tool_count_and_local_execution() {
        assert_eq!(tool_specs().len(), 24);
        let dir = std::env::temp_dir().join(format!("jarvis-tools-{}", uid("tl")));
        let mut st = Store::open(&dir);
        let out = execute_local(&mut st, "timer", &json!({"action":"set","duration":"5m","label":"Tea"}), "0.3.0").unwrap().unwrap();
        assert!(out.contains("Tea"));
        let p1 = execute_local(&mut st, "flows", &json!({"action":"plan","title":"Setup","steps":"Check battery | Sync PC | Verify"}), "0.3.0").unwrap().unwrap();
        assert!(p1.starts_with("[PLAN_CONTINUE]"));
        let ps = execute_local(&mut st, "flows", &json!({"action":"plan_status"}), "0.3.0").unwrap().unwrap();
        assert!(ps.contains("0/3") && ps.contains("Check battery"));
        let pp = execute_local(&mut st, "flows", &json!({"action":"plan_pause"}), "0.3.0").unwrap().unwrap();
        assert!(pp.contains("Paused"));
        let pr = execute_local(&mut st, "flows", &json!({"action":"plan_resume"}), "0.3.0").unwrap().unwrap();
        assert!(pr.starts_with("[PLAN_CONTINUE]") && pr.contains("Check battery"));
        let p2 = execute_local(&mut st, "flows", &json!({"action":"plan_next","note":"ok"}), "0.3.0").unwrap().unwrap();
        assert!(p2.starts_with("[PLAN_CONTINUE]") && p2.contains("Sync PC"));
        let p3 = execute_local(&mut st, "flows", &json!({"action":"plan_skip","note":"offline"}), "0.3.0").unwrap().unwrap();
        assert!(p3.starts_with("[PLAN_CONTINUE]") && p3.contains("Verify"));
        let p4 = execute_local(&mut st, "flows", &json!({"action":"plan_next"}), "0.3.0").unwrap().unwrap();
        assert!(p4.contains("completed"));
        let pc = execute_local(&mut st, "flows", &json!({"action":"plan","title":"AbortMe","steps":"A | B"}), "0.3.0").unwrap().unwrap();
        assert!(pc.starts_with("[PLAN_CONTINUE]"));
        let pcan = execute_local(&mut st, "flows", &json!({"action":"plan_cancel"}), "0.3.0").unwrap().unwrap();
        assert!(pcan.contains("Cancelled"));
        assert!(execute_local(&mut st, "phone_open_app", &json!({"name":"Settings"}), "0.3.0").is_none());
        let trace = vec!["phone_open_app(ok)".to_string(), "phone_act(ok)".to_string(), "phone_tap_text(FAIL)".to_string()];
        let r1 = analyze_tool_failure(&trace, "phone_tap_text", true, "No control matching \"X\"", 1).unwrap();
        assert!(r1.contains("[GOAL_LOOP 1/12") && r1.contains("phone_open_app(ok)"));
        let r2 = analyze_tool_failure(&trace, "pc_bridge", false, "List of devices attached\n", 2).unwrap();
        assert!(r2.contains("[GOAL_LOOP 2/12") && r2.contains("web_search"));
        assert!(analyze_tool_failure(&trace, "phone_tap_text", true, "Blocked by Privacy Guard (bank).", 1).is_none());
        assert!(analyze_tool_failure(&trace, "phone_tap_text", true, "No control matching \"X\"", 13).unwrap().contains("[GOAL_STOP 12/12"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
