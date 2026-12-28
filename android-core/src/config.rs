use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const DEFAULT_LIVE_MODEL: &str = "gemini-4-live";
pub const LIVE_MODELS: [&str; 4] = [
    "gemini-4-live",
    "gemini-live-1",
    "gemini-live-duplex-1",
    "gemini-4-live-translate",
];
pub const LOOKS: [&str; 6] = ["jarvis", "glayos", "ultren", "sarah", "adrian", "rita"];

pub fn is_duplex_model(model: &str) -> bool {
    model == "gemini-live-duplex-1"
}

pub fn is_interactions_model(model: &str) -> bool {
    model == "gemini-live-1" || model == "gemini-live-duplex-1"
}

pub fn supports_proactive_video(model: &str) -> bool {
    model == "gemini-4-live"
}

pub fn look_label(look: &str) -> &'static str {
    match look {
        "glayos" => "GLAYOS",
        "ultren" => "ULTREN",
        "sarah" => "SARAH",
        "adrian" => "ADRIAN",
        "rita" => "RITA",
        _ => "JARVIS",
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    pub user_name: String,
    pub look: String,
    pub live_model: String,
    pub live_voice: String,
    pub live_thinking: String,
    pub speech_lang: String,
    pub target_lang: String,
    pub audio_mode: String, // "comm" (exact Gemini Live HW AEC) | "assistant" (MODE_NORMAL)
    pub barge_in: bool,
    pub camera: bool,
    pub screen: bool,
    pub proactive_video: bool,
    pub wake_word: bool,
    pub background_wake: bool,
    pub wake_name: String,
    pub noise_gate: u8,
    pub keep_awake: bool,
    pub remember_key: bool,
    pub privacy_enabled: bool,
    pub privacy_extra: Vec<String>,
    pub battery_saver: bool,
    pub auto_switch_model: bool,
    pub model_cooldowns: BTreeMap<String, i64>,
    pub pc_bridge_url: String,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            user_name: "Bhugol".into(),
            look: "jarvis".into(),
            live_model: DEFAULT_LIVE_MODEL.into(),
            live_voice: "Kore".into(),
            live_thinking: "minimal".into(),
            speech_lang: "auto".into(),
            target_lang: "es".into(),
            audio_mode: "comm".into(),
            barge_in: true,
            camera: false,
            screen: false,
            proactive_video: false,
            wake_word: false,
            background_wake: false,
            wake_name: "Jarvis".into(),
            noise_gate: 0,
            keep_awake: true,
            remember_key: true,
            privacy_enabled: true,
            privacy_extra: Vec::new(),
            battery_saver: true,
            auto_switch_model: true,
            model_cooldowns: BTreeMap::new(),
            pc_bridge_url: String::new(),
        }
    }
}

impl Config {
    pub fn normalize(&mut self, now_ms: i64) {
        if !LIVE_MODELS.contains(&self.live_model.as_str()) {
            self.live_model = DEFAULT_LIVE_MODEL.into();
        }
        if !LOOKS.contains(&self.look.as_str()) {
            self.look = "jarvis".into();
        }
        if self.audio_mode != "assistant" {
            self.audio_mode = "comm".into();
        }
        if !matches!(self.live_thinking.as_str(), "minimal" | "low" | "medium" | "high") {
            self.live_thinking = "minimal".into();
        }
        self.noise_gate = self.noise_gate.min(100);
        self.model_cooldowns.retain(|_, ts| *ts > now_ms);
    }

    pub fn pick_healthy_model(&self, tried: &[String], now_ms: i64) -> Option<String> {
        let order = ["gemini-4-live", "gemini-live-1", "gemini-live-duplex-1"];
        for id in order {
            if tried.iter().any(|t| t == id) {
                continue;
            }
            let cd = self.model_cooldowns.get(id).copied().unwrap_or(0);
            if cd <= now_ms {
                return Some(id.to_string());
            }
        }
        None
    }
}
