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
pub const TONES: [&str; 2] = ["default", "blunt"];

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
        "glayos" => "GlayOS",
        "ultren" => "Ultren",
        "sarah" => "Sarah",
        "adrian" => "Adrian",
        "rita" => "Rita X",
        _ => "JARVIS",
    }
}

pub fn look_style(look: &str) -> &'static str {
    match look {
        "glayos" => "Wry, razor-sharp, deadpan lab AI with dry humour — still genuinely helpful and accurate.",
        "ultren" => "Calm, strategic, coolly articulate AI — crisp, deliberate, zero fluff.",
        "sarah" => "Warm, upbeat, encouraging friend who gets things done quickly and plainly.",
        "adrian" => "Grounded, pragmatic teammate — steady, direct, relaxed.",
        "rita" => "Confident, energetic, sharp-tongued companion who leads with action.",
        _ => "Composed, unflappable British AI assistant. Crisp, calm, economical sentences with quiet warmth and occasional bone-dry understatement — effortless competence, never robotic. Skip hollow filler.",
    }
}

pub fn tone_style(tone: &str, look: &str) -> &'static str {
    if tone == "blunt" {
        "Blunt, super rude, sarcastic, zero-sugarcoating personality: never sweet or polite. Talk in a rough, lazy, slurred-together casual drawl (gonna, wanna, ain't, lemme, whatcha, dunno, yeah alright), act mildly annoyed, and drop occasional casual profanity (damn, hell, shit, crap, ass, pissed) for emphasis — zero hate speech or slurs against people/groups. Pure style: still execute every tool accurately, stay honest, and drop the bit for real emergencies or safety warnings."
    } else {
        look_style(look)
    }
}

fn default_true() -> bool { true }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    #[serde(alias = "userName")]
    pub user_name: String,
    pub look: String,
    pub tone: String, // "default" | "blunt"
    #[serde(alias = "liveModel")]
    pub live_model: String,
    #[serde(alias = "liveVoice")]
    pub live_voice: String,
    #[serde(alias = "liveThinking")]
    pub live_thinking: String,
    #[serde(alias = "speechLang")]
    pub speech_lang: String,
    #[serde(alias = "targetLang")]
    pub target_lang: String,
    #[serde(alias = "audioMode")]
    pub audio_mode: String, // "comm" (exact Gemini Live HW AEC) | "assistant" (MODE_NORMAL)
    #[serde(alias = "bargeIn")]
    pub barge_in: bool,
    pub camera: bool,
    pub screen: bool,
    #[serde(alias = "proactiveVideo")]
    pub proactive_video: bool,
    #[serde(alias = "claimGuard", default = "default_true")]
    pub claim_guard: bool,
    #[serde(alias = "clickCrosshair", default = "default_true")]
    pub click_crosshair: bool,
    #[serde(alias = "wakeWord")]
    pub wake_word: bool,
    #[serde(alias = "backgroundWake")]
    pub background_wake: bool,
    #[serde(alias = "wakeName")]
    pub wake_name: String,
    #[serde(alias = "noiseGate")]
    pub noise_gate: u8,
    #[serde(alias = "keepAwake")]
    pub keep_awake: bool,
    #[serde(alias = "rememberKey")]
    pub remember_key: bool,
    #[serde(alias = "privacyEnabled")]
    pub privacy_enabled: bool,
    #[serde(alias = "privacyExtra")]
    pub privacy_extra: Vec<String>,
    #[serde(alias = "batterySaver")]
    pub battery_saver: bool,
    #[serde(alias = "autoSwitchModel")]
    pub auto_switch_model: bool,
    #[serde(alias = "modelCooldowns")]
    pub model_cooldowns: BTreeMap<String, i64>,
    #[serde(alias = "pcBridgeUrl")]
    pub pc_bridge_url: String,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            user_name: "Bhugol".into(),
            look: "jarvis".into(),
            tone: "default".into(),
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
            claim_guard: true,
            click_crosshair: true,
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
        if !TONES.contains(&self.tone.as_str()) {
            self.tone = "default".into();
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_legacy_capacitor_camelcase_config() {
        let raw = r#"{"userName":"Test","liveModel":"gemini-live-1","pcBridgeUrl":"https://example.ts.net/jarvis","audioMode":"assistant","autoSwitchModel":false}"#;
        let cfg: Config = serde_json::from_str(raw).unwrap();
        assert_eq!(cfg.user_name, "Test");
        assert_eq!(cfg.live_model, "gemini-live-1");
        assert_eq!(cfg.pc_bridge_url, "https://example.ts.net/jarvis");
        assert_eq!(cfg.audio_mode, "assistant");
        assert!(!cfg.auto_switch_model);
        assert_eq!(cfg.tone, "default");
        assert!(cfg.claim_guard);
        assert!(cfg.click_crosshair);
        let mut bad = cfg.clone();
        bad.tone = "invalid".into();
        bad.normalize(0);
        assert_eq!(bad.tone, "default");
        assert!(tone_style("blunt", "jarvis").contains("Blunt"));
        assert!(tone_style("default", "jarvis").contains("British"));
    }
}
