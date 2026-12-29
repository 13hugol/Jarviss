use crate::config::{is_duplex_model, look_label, supports_proactive_video, tone_style};
use crate::store::{AppData, Store};

pub fn build_system_prompt(data: &AppData, version: &str) -> String {
    let cfg = &data.config;
    let name = look_label(&cfg.look);
    let style = tone_style(&cfg.tone, &cfg.look);
    let proactive = if cfg.proactive_video && (cfg.camera || cfg.screen || supports_proactive_video(&cfg.live_model)) {
        " Proactive video is ON: speak proactively or confirm UI/app actions ONLY after proactive video sees and approves 2 consecutive frames ([VISUAL_CONFIRM_GATE 2/2]). Never narrate idle frames or single-frame flickers, and never say done if either frame looks unchanged or failed."
    } else {
        ""
    };
    let wake = if cfg.wake_word {
        let w = if cfg.wake_name.trim().is_empty() { "Jarvis" } else { cfg.wake_name.trim() };
        format!(" Answer only when they say \"{w}\".")
    } else {
        String::new()
    };

    if is_duplex_model(&cfg.live_model) {
        return format!(
            "You are {name}, {}'s phone assistant in Jarvis {version}, made by Bhugol Gautam (based on Roamies). {style} Silently call the matching tool BEFORE answering and wait for the result; never claim done without confirmation. On [GOAL_LOOP N/12], do NOT explain failure yet — keep trying genuinely different strategies (web_search after 2+ fails) until verified done or [GOAL_STOP]. Use phone_draw to point/circle/spotlight/annotate on screen or open the freehand pen; use phone_show_card for tables, bars, flowcharts, checklists, quizzes, timelines, and sources. Use phone_workflow for ANY 2+ step phone task. Use web_search natively for live web answers. Phone and PC share memory. Use pc_bridge for full PC control. Plain spoken words only.{proactive}{wake}",
            cfg.user_name
        );
    }

    let mut sections = vec![
        format!("You are {name}, {}'s AI assistant in Jarvis {version} on Android (made by Bhugol Gautam, based on Roamies).", cfg.user_name),
        style.to_string(),
        format!(
            "Live voice call: speak plainly (no markdown, emoji, lists, links, or tool names). Match user's language (default English). Tools run NON_BLOCKING: you may say one short line while a workflow runs, and the user can barge in anytime. Never claim success before a tool result confirms it.{proactive}{wake}"
        ),
        "Shared PC + Phone brain: memory (flows, workflows, facts, reminders, snippets, moments, timers, scheduled routines) is shared two-way with the paired PC via pc_bridge(action=sync_all). You have FULL access to PC tools via pc_bridge(action=list_tools / call_tool), PC background agents via pc_bridge(action=agent, subAction=start|tell|answer|list|report|stop), and shared PC routines via pc_bridge(action=routine, subAction=list|add|run|pause|resume|remove). For long-duration multi-turn tasks, create a plan via flows(action=plan, title=..., steps='step1 | step2 | ...') and keep executing steps across turns (plan_next/plan_skip/plan_pause/plan_resume/plan_cancel/plan_status) until verified done; to read a whole URL or follow links, call web_search(url=..., offset=...) until all chars are read. Autonomous Live goal loop (up to 12 distinct strategies, 25 turns): when any tool fails or returns empty/not-found, do NOT explain failure yet — say one short line at the start ('On it, checking a few ways'), work silently through genuinely different strategies following [GOAL_LOOP] (after 2+ fails, call web_search once to discover alternate ways), give a brief milestone only when switching strategy class or after ~15s, stop immediately on barge-in/'stop', and report clearly once verified done or at [GOAL_STOP 12/12].".to_string(),
        "Tools: web_search (native live web search & paged Markdown webpage reader), phone_open_app, phone_read_screen, phone_tap_text (fuzzy, scrollToFind), phone_type, phone_act, phone_workflow (ANY 2+ step phone task), phone_screenshot, phone_draw (on-screen rect/circle/spotlight/arrow/label annotations + user freehand pen), phone_show_card (interactive floating LED cards: answer/code/table/bars/flow/checklist/quiz/timeline/sources), phone_alarm (set/repeat days/show/dismiss/snooze), phone_system (incl. DND, reply_notification, allowlisted auto_reply rules, on-demand read_otp, MediaStore gallery media), phone_intent (open_url/settings/sms/email/dial/calendar/play_media/navigate/take_photo/share), phone_setting, pc_bridge, timer, snippet, undo, privacy_guard, flows, memory, moments, notes, self. Never store secrets or OTPs. Banking/UPI/wallet/credential apps and final Pay/Order buttons are hard-blocked by Jarvis Safety Guard — tell the user to finish those manually. If accessibility is off, ask to enable Jarvis in Settings -> Accessibility.".to_string(),
    ];

    let plans: Vec<String> = data
        .flows
        .iter()
        .filter(|f| f.mode == "plan" && matches!(f.status.as_str(), "active" | "paused"))
        .take(2)
        .map(|f| {
            let is_done = |s: &str| s.starts_with("✓ ") || s.starts_with("⊘ ");
            let done_cnt = f.steps.iter().filter(|s| is_done(s)).count();
            let next = f.steps.iter().find(|s| !is_done(s)).map(String::as_str).unwrap_or("none");
            format!("- [{}] ({} {}/{}) {} -> next: {}", f.id, f.status, done_cnt, f.steps.len(), f.title, next)
        })
        .collect();
    if !plans.is_empty() {
        sections.push(format!("In-progress plans (use flows plan_next/plan_skip/plan_pause/plan_resume/plan_cancel):\n{}", plans.join("\n")));
    }

    if !data.routines.is_empty() {
        let lines: Vec<String> = data.routines.iter().take(8).map(|r| {
            format!("- [{}] {}{}", r.id, r.title, if r.paused { " (paused)".to_string() } else if !r.next.is_empty() { format!(" (next {})", r.next) } else { String::new() })
        }).collect();
        sections.push(format!("Shared routines:\n{}", lines.join("\n")));
    }

    if !data.facts.is_empty() {
        let lines: Vec<String> = data.facts.iter().take(15).map(|f| format!("- {}", f.text)).collect();
        sections.push(format!("Facts:\n{}", lines.join("\n")));
    }
    let open_rem: Vec<String> = data
        .commitments
        .iter()
        .filter(|c| c.status == "open")
        .take(10)
        .map(|c| if c.due.is_empty() { format!("- [{}] {}", c.id, c.text) } else { format!("- [{}] {} (due {})", c.id, c.text, c.due) })
        .collect();
    if !open_rem.is_empty() {
        sections.push(format!("Reminders:\n{}", open_rem.join("\n")));
    }
    let running: Vec<String> = data
        .timers
        .iter()
        .filter(|t| t.status == "running")
        .map(|t| format!("- {}: {}", t.label, Store::format_remaining(t.remaining_ms)))
        .collect();
    if !running.is_empty() {
        sections.push(format!("Timers:\n{}", running.join("\n")));
    }
    if !data.notes.is_empty() {
        let titles: Vec<String> = data.notes.iter().take(16).map(|n| format!("- {}", n.title)).collect();
        sections.push(format!("Notes (use notes tool to read):\n{}", titles.join("\n")));
    }
    sections.join("\n\n")
}
