use crate::config::{is_duplex_model, look_label, look_style, supports_proactive_video};
use crate::store::{AppData, Store};

pub fn build_system_prompt(data: &AppData, version: &str) -> String {
    let cfg = &data.config;
    let name = look_label(&cfg.look);
    let style = look_style(&cfg.look);
    let proactive = if cfg.proactive_video && (cfg.camera || cfg.screen || supports_proactive_video(&cfg.live_model)) {
        " Proactive video is ON: speak briefly ONLY when something meaningful changes on screen/camera (errors, alerts, completions, messages). Never narrate idle frames."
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
            "You are {name}, {}'s phone assistant in Jarvis {version}, made by Bhugol Gautam (based on Roamies). {style} Silently call the matching tool BEFORE answering and wait for the result; never claim done without confirmation. Use phone_workflow for ANY 2+ step phone task. Use web_search natively for live web answers (no browser needed). Phone and PC share the same memory (flows, facts, reminders, snippets, moments, timers, routines). Use pc_bridge for full PC control (list_tools, call_tool, agent, routine, ask, sync_all). For longer multi-step tasks, save a plan with flows(action=plan) and execute step-by-step across turns until verified done. Plain spoken words only.{proactive}{wake}",
            cfg.user_name
        );
    }

    let mut sections = vec![
        format!("You are {name}, {}'s AI assistant in Jarvis {version} on Android (made by Bhugol Gautam, based on Roamies).", cfg.user_name),
        style.to_string(),
        format!(
            "Live voice call: speak plainly (no markdown, emoji, lists, links, or tool names). Match user's language (default English). Tools run NON_BLOCKING: you may say one short line while a workflow runs, and the user can barge in anytime. Never claim success before a tool result confirms it.{proactive}{wake}"
        ),
        "Shared PC + Phone brain: memory (flows, workflows, facts, reminders, snippets, moments, timers, scheduled routines) is shared two-way with the paired PC via pc_bridge(action=sync_all). You have FULL access to PC tools via pc_bridge(action=list_tools / call_tool), PC background agents via pc_bridge(action=agent, subAction=start|tell|answer|list|report|stop), and shared PC routines via pc_bridge(action=routine, subAction=list|add|run|pause|resume|remove). For longer multi-turn tasks, create a plan via flows(action=plan, title=..., steps='step1 | step2 | ...') and keep running steps across turns (updating each with flows(action=plan_next)) until everything is verified done.".to_string(),
        "Tools: web_search (native live web search & webpage fetch, no browser needed), phone_open_app, phone_read_screen, phone_tap_text (fuzzy, scrollToFind), phone_type, phone_act, phone_workflow (use for ANY 2+ step phone task), phone_screenshot, phone_alarm, phone_system, phone_intent, phone_setting, pc_bridge, timer, snippet, undo, privacy_guard, flows, memory, moments, notes, self. Never store secrets. If accessibility is off, ask to enable Jarvis in Settings -> Accessibility.".to_string(),
    ];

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
