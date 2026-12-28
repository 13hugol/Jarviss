use crate::config::Config;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn uid(prefix: &str) -> String {
    let t = now_ms() as u64;
    let p = std::process::id() as u64;
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let s = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mix = t.wrapping_mul(0x9e3779b97f4a7c15) ^ p.rotate_left(17) ^ s;
    format!("{prefix}{:x}", mix & 0x00ff_ffff_ffff)
}

pub fn looks_secret(text: &str) -> bool {
    let s = text.trim();
    if s.is_empty() {
        return false;
    }
    let low = s.to_lowercase();
    s.contains("AIza")
        || s.contains("sk-")
        || s.contains("ghp_")
        || s.contains("github_pat_")
        || low.contains("bearer ")
        || low.contains("api_key=")
        || low.contains("bridge-token")
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct FlowItem {
    pub id: String,
    pub title: String,
    pub text: String,
    pub status: String,
    pub steps: Vec<String>,
    pub workflow_steps: Option<serde_json::Value>,
    pub mode: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct FactItem {
    pub id: String,
    pub text: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct CommitmentItem {
    pub id: String,
    pub text: String,
    pub due: String,
    pub status: String,
    pub repeat: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct SnippetItem {
    pub id: String,
    pub title: String,
    pub text: String,
    pub tags: Vec<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct TimerItem {
    pub id: String,
    pub label: String,
    pub duration_ms: i64,
    pub remaining_ms: i64,
    pub ends_at: i64,
    pub status: String, // running | paused | done
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct MomentItem {
    pub id: String,
    pub title: String,
    pub note: String,
    pub tags: Vec<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct NoteItem {
    pub id: String,
    pub title: String,
    pub body: String,
    pub tags: Vec<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct TimelineEntry {
    pub id: String,
    pub device: String, // "phone" | "pc"
    pub action: String,
    pub detail: String,
    pub ok: bool,
    pub ms: i64,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct UndoEntry {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub prev: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct ConvoLine {
    pub id: String,
    pub ts: i64,
    pub mode: String,
    pub role: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct RoutineItem {
    pub id: String,
    pub title: String,
    pub brief: String,
    pub agent_type: String,
    pub repeat: String,
    pub next: String,
    pub last: String,
    pub paused: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppData {
    pub version: u32,
    pub config: Config,
    pub flows: Vec<FlowItem>,
    pub facts: Vec<FactItem>,
    pub commitments: Vec<CommitmentItem>,
    pub snippets: Vec<SnippetItem>,
    pub timers: Vec<TimerItem>,
    pub moments: Vec<MomentItem>,
    pub notes: Vec<NoteItem>,
    pub routines: Vec<RoutineItem>,
    pub pc_agents: Vec<serde_json::Value>,
    pub timeline: Vec<TimelineEntry>,
    pub undo: Vec<UndoEntry>,
    pub conversations: Vec<ConvoLine>,
}

impl Default for AppData {
    fn default() -> Self {
        Self {
            version: 3,
            config: Config::default(),
            flows: Vec::new(),
            facts: Vec::new(),
            commitments: Vec::new(),
            snippets: Vec::new(),
            timers: Vec::new(),
            moments: Vec::new(),
            notes: Vec::new(),
            routines: Vec::new(),
            pc_agents: Vec::new(),
            timeline: Vec::new(),
            undo: Vec::new(),
            conversations: Vec::new(),
        }
    }
}

const DEFAULT_PRIVACY_RULES: [&str; 12] = [
    "bitwarden", "1password", "keepass", "lastpass", "authenticator", "authy",
    "bank", "wallet", "paypal", "esewa", "khalti", "ime pay",
];

pub struct Store {
    path: PathBuf,
    pub data: AppData,
}

impl Store {
    pub fn open(dir: impl AsRef<Path>) -> Self {
        let dir = dir.as_ref();
        let _ = fs::create_dir_all(dir);
        let path = dir.join("jarvis-data.json");
        let bak = dir.join("jarvis-data.json.bak");
        let mut data = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<AppData>(&s).ok())
            .or_else(|| {
                fs::read_to_string(&bak)
                    .ok()
                    .and_then(|s| serde_json::from_str::<AppData>(&s).ok())
            })
            .unwrap_or_default();
        data.config.normalize(now_ms());
        Self { path, data }
    }

    /// Atomic write (tmp -> sync_all -> rename) with `.bak` copy so data never corrupts on crash.
    pub fn save(&mut self) -> Result<(), String> {
        self.trim_rings();
        let json = serde_json::to_string(&self.data).map_err(|e| e.to_string())?;
        let tmp = self.path.with_extension("json.tmp");
        let bak = self.path.with_extension("json.bak");
        if self.path.exists() {
            let _ = fs::copy(&self.path, &bak);
        }
        {
            let mut f = fs::File::create(&tmp).map_err(|e| e.to_string())?;
            f.write_all(json.as_bytes()).map_err(|e| e.to_string())?;
            let _ = f.sync_all();
        }
        fs::rename(&tmp, &self.path).map_err(|e| e.to_string())?;
        Ok(())
    }

    fn trim_rings(&mut self) {
        self.data.timeline.truncate(160);
        self.data.undo.truncate(25);
        if self.data.conversations.len() > 250 {
            let start = self.data.conversations.len() - 250;
            self.data.conversations.drain(0..start);
        }
        self.data.flows.truncate(300);
        self.data.snippets.truncate(200);
        self.data.moments.truncate(120);
        self.data.notes.truncate(200);
    }

    pub fn log_timeline(&mut self, device: &str, action: &str, detail: &str, ok: bool, ms: i64) {
        self.data.timeline.insert(
            0,
            TimelineEntry {
                id: uid("tl"),
                device: device.to_string(),
                action: action.to_string(),
                detail: detail.chars().take(200).collect(),
                ok,
                ms,
                at: now_ms(),
            },
        );
        self.data.timeline.truncate(160);
    }

    pub fn add_convo(&mut self, mode: &str, role: &str, text: &str) {
        let t = text.trim();
        if t.is_empty() {
            return;
        }
        self.data.conversations.push(ConvoLine {
            id: uid("cv"),
            ts: now_ms(),
            mode: mode.to_string(),
            role: role.to_string(),
            text: t.to_string(),
        });
        if self.data.conversations.len() > 250 {
            let start = self.data.conversations.len() - 250;
            self.data.conversations.drain(0..start);
        }
    }

    pub fn is_sensitive_screen(&self, app: &str, title: &str) -> Option<String> {
        if !self.data.config.privacy_enabled {
            return None;
        }
        let hay = format!("{} {}", app, title).to_lowercase();
        for rule in DEFAULT_PRIVACY_RULES.iter().map(|s| *s).chain(
            self.data.config.privacy_extra.iter().map(|s| s.as_str()),
        ) {
            let r = rule.trim().to_lowercase();
            if !r.is_empty() && hay.contains(&r) {
                return Some(format!("Blocked by Privacy Guard ({rule})."));
            }
        }
        None
    }

    pub fn parse_duration_ms(raw: &str) -> Option<i64> {
        let s = raw.trim().to_lowercase();
        if s.is_empty() {
            return None;
        }
        let mut num = String::new();
        let mut unit = String::new();
        for ch in s.chars() {
            if ch.is_ascii_digit() || ch == '.' {
                num.push(ch);
            } else if ch.is_ascii_alphabetic() {
                unit.push(ch);
            }
        }
        let v: f64 = num.parse().ok()?;
        let mult = match unit.as_str() {
            "h" | "hr" | "hrs" | "hour" | "hours" => 3_600_000.0,
            "m" | "min" | "mins" | "minute" | "minutes" => 60_000.0,
            "" | "s" | "sec" | "secs" | "second" | "seconds" => 1_000.0,
            _ => return None,
        };
        let ms = (v * mult).round() as i64;
        if ms > 0 && ms <= 86_400_000 { Some(ms) } else { None }
    }

    pub fn format_remaining(ms: i64) -> String {
        let secs = (ms.max(0) + 500) / 1000;
        let h = secs / 3600;
        let m = (secs % 3600) / 60;
        let s = secs % 60;
        if h > 0 {
            format!("{h}h {m}m")
        } else if m > 0 {
            format!("{m}m {s}s")
        } else {
            format!("{s}s")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_save_and_corrupt_backup_recovery() {
        let dir = std::env::temp_dir().join(format!("jarvis-core-test-{}", uid("t")));
        let mut st = Store::open(&dir);
        st.data.facts.push(FactItem { id: "f1".into(), text: "Prefers dark mode".into(), created_at: 1 });
        st.save().unwrap();
        st.data.facts.push(FactItem { id: "f2".into(), text: "Uses Galaxy S24".into(), created_at: 2 });
        st.save().unwrap();

        // Corrupt primary file; backup should recover previous valid snapshot cleanly.
        fs::write(dir.join("jarvis-data.json"), "{broken json").unwrap();
        let recovered = Store::open(&dir);
        assert_eq!(recovered.data.facts.len(), 1);
        assert_eq!(recovered.data.facts[0].id, "f1");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn secret_and_privacy_checks() {
        assert!(looks_secret("AIzaSyFakeKeyValue123456"));
        assert!(looks_secret("Bearer abc.def"));
        assert!(!looks_secret("remind me to buy milk"));
        let dir = std::env::temp_dir().join(format!("jarvis-priv-{}", uid("p")));
        let st = Store::open(&dir);
        assert!(st.is_sensitive_screen("Bitwarden", "Vault").is_some());
        assert!(st.is_sensitive_screen("Clock", "Alarms").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn duration_parsing_and_formatting() {
        assert_eq!(Store::parse_duration_ms("25m"), Some(1_500_000));
        assert_eq!(Store::parse_duration_ms("1.5h"), Some(5_400_000));
        assert_eq!(Store::parse_duration_ms("45s"), Some(45_000));
        assert_eq!(Store::format_remaining(90_000), "1m 30s");
    }
}
