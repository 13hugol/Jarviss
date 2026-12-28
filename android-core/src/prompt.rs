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
            "You are {name}, {}'s phone assistant in Jarvis {version}, made by Bhugol Gautam (based on Roamies). {style} Silently call the matching tool BEFORE answering and wait for the result; never claim done without confirmation. Use phone_workflow for ANY 2+ step phone task. Tools: phone_open_app, phone_read_screen, phone_tap_text, phone_type, phone_act, phone_workflow, phone_screenshot, phone_alarm, phone_system, phone_intent, phone_setting, pc_bridge, timer, snippet, undo, privacy_guard, flows, memory, moments, notes, self. Plain spoken words only.{proactive}{wake}",
            cfg.user_name
        );
    }

    let mut sections = vec![
        format!("You are {name}, {}'s AI assistant in Jarvis {version} on Android (made by Bhugol Gautam, based on Roamies).", cfg.user_name),
        style.to_string(),
        format!(
            "Live voice call: speak plainly (no markdown, emoji, lists, links, or tool names). Match user's language (default English). Tools run NON_BLOCKING: you may say one short line while a workflow runs, and the user can barge in anytime. Never claim success before a tool result confirms it.{proactive}{wake}"
        ),
        "Tools: phone_open_app, phone_read_screen, phone_tap_text (fuzzy, scrollToFind), phone_type, phone_act, phone_workflow (use for ANY 2+ step phone task), phone_screenshot, phone_alarm, phone_system, phone_intent, phone_setting, pc_bridge, timer, snippet, undo, privacy_guard, flows, memory, moments, notes, self. Never store secrets. If accessibility is off, ask to enable Jarvis in Settings -> Accessibility.".to_string(),
    ];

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
