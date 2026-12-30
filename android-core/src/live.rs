use crate::config::{is_duplex_model, is_interactions_model, supports_proactive_video, Config};
use crate::tools::{bidi_declarations, interactions_declarations};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use futures_util::{SinkExt, StreamExt};
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::{connect_async, tungstenite::Message};

pub const IN_RATE: u32 = 16_000;
pub const OUT_RATE: u32 = 24_000;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_PLAN_TURNS: u32 = 25;
const MAX_RESUME_ATTEMPTS: u32 = 3;
const MAX_PLAN_STALLS: u32 = 3;
const MIN_PROACTIVE_FRAME_GAP: Duration = Duration::from_millis(450);
const MIN_VERIFY_FRAME_GAP: Duration = Duration::from_millis(400);
const VERIFY_TIMEOUT: Duration = Duration::from_secs(5);

/// Fast deterministic sampled FNV-1a fingerprint of a JPEG frame (zero allocation).
fn frame_sig(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325 ^ (bytes.len() as u64);
    let len = bytes.len();
    if len == 0 {
        return h;
    }
    let step = (len / 32).max(1);
    let mut i = 0;
    let mut taken = 0;
    while i < len && taken < 32 {
        for b in bytes[i..bytes.len().min(i + 4)].iter() {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        i += step;
        taken += 1;
    }
    for b in bytes[len.saturating_sub(4)..].iter() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

#[derive(Debug)]
enum FrameGateDecision {
    Skip,
    Hold,
    Emit(Vec<Vec<u8>>),
}

/// Stateful 2-frame gate for proactive video: holds frame 1 until a second frame >= 450 ms later
/// confirms the screen stayed off the last confirmed baseline (drops single-frame flickers).
struct ProactiveFrameGate {
    required: usize,
    min_gap: Duration,
    confirmed_sig: Option<u64>,
    pending: Vec<(u64, Vec<u8>, Instant)>,
}

impl ProactiveFrameGate {
    fn new(required: usize, min_gap: Duration) -> Self {
        Self { required: required.max(2), min_gap, confirmed_sig: None, pending: Vec::new() }
    }

    fn reset_pending(&mut self) {
        self.pending.clear();
    }

    fn mark_confirmed(&mut self, sig: u64) {
        self.confirmed_sig = Some(sig);
        self.pending.clear();
    }

    fn ingest(&mut self, jpg: Vec<u8>, now: Instant) -> FrameGateDecision {
        if jpg.is_empty() {
            return FrameGateDecision::Skip;
        }
        let sig = frame_sig(&jpg);
        if self.confirmed_sig == Some(sig) {
            self.pending.clear();
            return FrameGateDecision::Skip;
        }
        if let Some((_, _, last_at)) = self.pending.last() {
            if now.saturating_duration_since(*last_at) < self.min_gap {
                return FrameGateDecision::Skip;
            }
        }
        self.pending.push((sig, jpg, now));
        if self.pending.len() < self.required {
            return FrameGateDecision::Hold;
        }
        let mut emit = Vec::with_capacity(self.required);
        let mut last_sig = sig;
        let drained: Vec<_> = self.pending.drain(..).collect();
        let skip = drained.len().saturating_sub(self.required);
        for (s, data, _) in drained.into_iter().skip(skip) {
            last_sig = s;
            emit.push(data);
        }
        self.confirmed_sig = Some(last_sig);
        FrameGateDecision::Emit(emit)
    }
}

struct PendingVerify {
    id: String,
    name: String,
    is_error: bool,
    output: String,
    frames: Vec<Vec<u8>>,
    last_frame_at: Option<Instant>,
    deadline: Instant,
}

fn format_visual_confirm_note(name: &str, frames: usize) -> String {
    let req = crate::tools::PROACTIVE_CONFIRM_FRAMES;
    if frames >= req {
        format!("\n[VISUAL_CONFIRM_GATE {frames}/{req}]: Proactive video captured {frames} post-action frames after \"{name}\" and sent them now. Inspect BOTH frames before confirming. Speak confirmation ONLY if BOTH frames visibly show the expected result; if either frame looks unchanged, loading, wrong, or failed, do NOT say done — report what you see or retry with a different strategy.")
    } else {
        format!("\n[VISUAL_CONFIRM_GATE {frames}/{req}]: Only {frames}/{req} proactive video frames arrived after \"{name}\" (enable Screen share or Camera for 2-frame approval). Do NOT claim visual approval yet — say you couldn't visually confirm it yet.")
    }
}

fn next_verify_deadline(pending: &[PendingVerify]) -> Option<Instant> {
    pending.iter().map(|p| p.deadline).min()
}

async fn wait_verify_deadline(deadline: Option<Instant>) {
    match deadline {
        Some(t) => tokio::time::sleep_until(t.into()).await,
        None => std::future::pending::<()>().await,
    }
}

pub enum LiveCmd {
    Audio(Vec<u8>),
    VideoJpeg(Vec<u8>),
    Text(String),
    ToolResult { id: String, name: String, is_error: bool, output: String },
    HangUp,
}

#[derive(Debug, Clone)]
pub enum LiveEvent {
    Status { state: &'static str, text: String },
    Connected { model: String },
    Audio { pcm: Vec<u8>, rate: u32 },
    Caption { who: String, text: String, seg_id: Option<String>, done: bool },
    Thought { text: String },
    Interrupted,
    TurnDone { busy: bool },
    ToolCall { id: String, name: String, args: Value },
    Error { reason: String, message: String, model: String, retry_ms: i64 },
    UnconfirmedClaim { user_text: String, said: String },
    Closed,
}

/// Detects Duplex 1 narrating an action without actually invoking any tool (agentx #3449/#3530 pattern).
pub fn is_unconfirmed_claim(said: &str, user_text: &str, turn_tools: u32, running_tools: usize, wake_name: &str) -> bool {
    if turn_tools > 0 || running_tools > 0 {
        return false;
    }
    let s = said.trim();
    let u = user_text.trim();
    if s.is_empty() || u.chars().count() < 4 {
        return false;
    }
    let u_bare = u.trim_end_matches(|c: char| matches!(c, '.' | ',' | '!' | '?')).trim().to_lowercase();
    let wk = wake_name.trim().to_lowercase();
    let wk = if wk.is_empty() { "jarvis".to_string() } else { wk };
    if u_bare == wk || u_bare == format!("hey {wk}") {
        return false;
    }
    let low = s.to_lowercase();
    const REFUSALS: &[&str] = &[
        "can't", "cannot", "couldn't", "unable", "don't have", "do not have",
        "not allowed", "blocked", "no permission", "not able", "won't be able",
        "cannot access", "don't know how",
    ];
    if REFUSALS.iter().any(|r| low.contains(r)) {
        return false;
    }
    if s.ends_with('?') && ["would you like", "shall i", "should i", "do you want", "want me to"].iter().any(|q| low.contains(q)) {
        return false;
    }
    const CLAIMS: &[&str] = &[
        "i'll", "i will", "let me", "gonna", "going to", "on it",
        "i'm opening", "opening it", "opening up", "opening the",
        "i'm checking", "checking it", "checking your", "checking now",
        "i'm setting", "setting it", "setting an", "setting a ", "setting the",
        "i'm searching", "searching for", "searching the",
        "tracking down", "almost there", "working on it",
        "i opened", "i clicked", "i typed", "i sent", "i saved", "i checked", "i set ", "i've done", "all done",
    ];
    CLAIMS.iter().any(|c| {
        if let Some(pos) = low.find(c) {
            let before_ok = pos == 0 || !low.as_bytes()[pos - 1].is_ascii_alphanumeric();
            let end = pos + c.len();
            let after_ok = c.ends_with(' ') || end >= low.len() || !low.as_bytes()[end].is_ascii_alphanumeric();
            before_ok && after_ok
        } else {
            false
        }
    })
}

#[derive(Default)]
pub struct LiveMeter {
    started: Option<Instant>,
    pub model: String,
    pub audio_in_bytes: u64,
    pub audio_out_bytes: u64,
    pub frames_sent: u32,
    pub tools_ok: u32,
    pub tools_err: u32,
    pub turns: u32,
}

impl LiveMeter {
    pub fn reset(&mut self, model: &str) {
        *self = Self { started: Some(Instant::now()), model: model.to_string(), ..Default::default() };
    }
    pub fn elapsed_sec(&self) -> u32 {
        self.started.map(|s| s.elapsed().as_secs() as u32).unwrap_or(0)
    }
    pub fn to_json(&self) -> Value {
        json!({
            "model": self.model,
            "elapsedSec": self.elapsed_sec(),
            "audioInSec": ((self.audio_in_bytes as f64) / (IN_RATE as f64 * 2.0) * 10.0).round() / 10.0,
            "audioOutSec": ((self.audio_out_bytes as f64) / (OUT_RATE as f64 * 2.0) * 10.0).round() / 10.0,
            "framesSent": self.frames_sent,
            "toolsOk": self.tools_ok,
            "toolsErr": self.tools_err,
            "turns": self.turns,
        })
    }
}

pub fn parse_retry_after_ms(text: &str) -> i64 {
    let low = text.to_lowercase();
    if low.contains("per day") || low.contains("daily") || low.contains("rpd") {
        return 3_600_000;
    }
    if let Some(pos) = low.find("\"retrydelay\"") {
        let tail = &low[pos..];
        let digits: String = tail.chars().skip_while(|c| !c.is_ascii_digit()).take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(s) = digits.parse::<i64>() {
            if s > 0 {
                return s * 1000;
            }
        }
    }
    65_000
}

fn classify_error(msg: &str) -> &'static str {
    let low = msg.to_lowercase();
    if low.contains("api_key") || low.contains("api key") || low.contains("401") || low.contains("403") || low.contains("permission_denied") || low.contains("unauthenticated") {
        "key"
    } else if low.contains("quota") || low.contains("resource_exhausted") || low.contains("rate limit") || low.contains("429") {
        "quota"
    } else {
        "network"
    }
}

fn is_silent_pcm(bytes: &[u8]) -> bool {
    for chunk in bytes.chunks_exact(2) {
        let v = i16::from_le_bytes([chunk[0], chunk[1]]);
        if v > 48 || v < -48 {
            return false;
        }
    }
    true
}

pub fn build_bidi_setup(cfg: &Config, system_prompt: &str) -> Value {
    build_bidi_setup_with_handle(cfg, system_prompt, None)
}

pub fn build_bidi_setup_with_handle(cfg: &Config, system_prompt: &str, resume_handle: Option<&str>) -> Value {
    let model = cfg.live_model.as_str();
    let translate = model == "gemini-4-live-translate";
    let voice = if cfg.live_voice.trim().is_empty() { "Kore" } else { cfg.live_voice.trim() };
    let mut setup = json!({
        "model": format!("models/{model}"),
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": {
                "voiceConfig": { "prebuiltVoiceConfig": { "voiceName": voice } }
            }
        },
        "inputAudioTranscription": {},
        "outputAudioTranscription": {},
    });
    if translate {
        setup["translationConfig"] = json!({
            "targetLanguageCode": if cfg.target_lang.trim().is_empty() { "es" } else { cfg.target_lang.trim() },
            "echoTargetLanguage": false
        });
        return json!({ "setup": setup });
    }
    setup["systemInstruction"] = json!({ "parts": [{ "text": system_prompt }] });
    setup["tools"] = bidi_declarations(true);
    setup["contextWindowCompression"] = json!({ "slidingWindow": {} });
    setup["sessionResumption"] = match resume_handle.filter(|h| !h.is_empty()) {
        Some(h) => json!({ "handle": h }),
        None => json!({}),
    };
    let mut rt = json!({ "automaticActivityDetection": { "disabled": false } });
    if supports_proactive_video(model) {
        rt["turnCoverage"] = json!("TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO");
    }
    setup["realtimeInputConfig"] = rt;
    if cfg.live_thinking != "minimal" {
        setup["generationConfig"]["thinkingConfig"] = json!({ "thinkingLevel": cfg.live_thinking, "includeThoughts": true });
    }
    if cfg.proactive_video && supports_proactive_video(model) {
        setup["generationConfig"]["mediaResolution"] = json!("MEDIA_RESOLUTION_HIGH");
        setup["proactivity"] = json!({ "proactiveAudio": true, "proactiveVideo": true });
    }
    json!({ "setup": setup })
}

pub fn build_interactions_create(cfg: &Config, system_prompt: &str) -> Value {
    let duplex = is_duplex_model(&cfg.live_model);
    let level = if duplex {
        match cfg.live_thinking.as_str() { "low" | "medium" | "high" => cfg.live_thinking.as_str(), _ => "medium" }
    } else {
        match cfg.live_thinking.as_str() { "minimal" | "low" | "medium" | "high" => cfg.live_thinking.as_str(), _ => "minimal" }
    };
    let locale = if cfg.speech_lang.is_empty() || cfg.speech_lang == "auto" { "en-US" } else { cfg.speech_lang.as_str() };
    let mut gen_cfg = json!({
        "thinking_level": level,
        "audio_config": { "input_stream": format!("audio/pcm;rate={IN_RATE}") },
    });
    if !cfg.live_voice.trim().is_empty() {
        gen_cfg["speech_config"] = json!([{ "voice": cfg.live_voice.trim(), "language": locale }]);
    }
    json!({
        "model": cfg.live_model,
        "store": false,
        "system_instruction": system_prompt,
        "tools": interactions_declarations(duplex),
        "generation_config": gen_cfg,
    })
}

pub fn interactions_ws_url(auth_token: Option<&str>) -> String {
    match auth_token {
        Some(t) if t.starts_with("auth_tokens/") => {
            format!("wss://generativelanguage.googleapis.com/v1beta/interactions/live?auth_token={t}")
        }
        _ => "wss://generativelanguage.googleapis.com/v1beta/interactions/live".to_string(),
    }
}

pub async fn run_live_session(
    api_key: String,
    cfg: Config,
    system_prompt: String,
    mut cmd_rx: mpsc::UnboundedReceiver<LiveCmd>,
    emit: Arc<dyn Fn(LiveEvent) + Send + Sync>,
) {
    let model = cfg.live_model.clone();
    emit(LiveEvent::Status { state: "thinking", text: format!("Connecting ({model})…") });
    if is_interactions_model(&model) {
        run_interactions(api_key, cfg, system_prompt, &mut cmd_rx, emit).await;
    } else {
        run_bidi(api_key, cfg, system_prompt, &mut cmd_rx, emit).await;
    }
}

async fn run_bidi(
    api_key: String,
    cfg: Config,
    system_prompt: String,
    cmd_rx: &mut mpsc::UnboundedReceiver<LiveCmd>,
    emit: Arc<dyn Fn(LiveEvent) + Send + Sync>,
) {
    let model = cfg.live_model.clone();
    let url = format!(
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={}",
        api_key.trim()
    );
    let mut resume_handle: Option<String> = None;
    let mut resume_attempts: u32 = 0;

    'session: loop {
        let conn = tokio::time::timeout(CONNECT_TIMEOUT, connect_async(&url)).await;
        let (ws, _) = match conn {
            Ok(Ok(ok)) => ok,
            Ok(Err(e)) => {
                let msg = format!("WebSocket connect failed: {e}");
                emit(LiveEvent::Error { reason: classify_error(&msg).into(), message: msg.clone(), model, retry_ms: parse_retry_after_ms(&msg) });
                return;
            }
            Err(_) => {
                emit(LiveEvent::Error { reason: "network".into(), message: "Timed out connecting to Gemini Live (15s).".into(), model, retry_ms: 0 });
                return;
            }
        };
        let (mut sink, mut stream) = ws.split();
        let setup = build_bidi_setup_with_handle(&cfg, &system_prompt, resume_handle.as_deref());
        if let Err(e) = sink.send(Message::Text(setup.to_string().into())).await {
            emit(LiveEvent::Error { reason: "network".into(), message: format!("Setup send failed: {e}"), model, retry_ms: 0 });
            return;
        }

        // Per @google/genai docs, wait for `setupComplete` BEFORE streaming realtimeInput PCM.
        let mut setup_ready = false;
        let setup_deadline = tokio::time::sleep(CONNECT_TIMEOUT);
        tokio::pin!(setup_deadline);
        let mut pending_texts: Vec<String> = Vec::new();
        let mut cancelled_ids: HashSet<String> = HashSet::new();
        let sched_ok = supports_proactive_video(&model) && cfg.live_thinking == "minimal";
        let mut plan_turns: u32 = 0;
        let mut last_plan_sig = String::new();
        let mut plan_stalls: u32 = 0;
        let mut tool_trace: Vec<String> = Vec::new();
        let mut goal_strategies: u32 = 0;
        let mut goal_last_sig = String::new();
        let mut goal_stalls: u32 = 0;
        let mut frame_gate = ProactiveFrameGate::new(crate::tools::PROACTIVE_CONFIRM_FRAMES, MIN_PROACTIVE_FRAME_GAP);
        let mut pending_verify: Vec<PendingVerify> = Vec::new();

        loop {
            let verify_deadline = next_verify_deadline(&pending_verify);
            tokio::select! {
                _ = wait_verify_deadline(verify_deadline) => {
                    let now = Instant::now();
                    let mut expired = Vec::new();
                    let mut keep = Vec::new();
                    for p in pending_verify.drain(..) {
                        if p.deadline <= now { expired.push(p); } else { keep.push(p); }
                    }
                    pending_verify = keep;
                    for p in expired {
                        let out = format!("{}{}", p.output, format_visual_confirm_note(&p.name, p.frames.len()));
                        let mut fr = json!({ "id": p.id, "name": p.name, "response": { "output": out } });
                        if sched_ok {
                            fr["scheduling"] = json!(if crate::tools::is_urgent_tool(&p.name) { "INTERRUPT" } else { "WHEN_IDLE" });
                        }
                        let msg = json!({ "toolResponse": { "functionResponses": [fr] } });
                        let _ = sink.send(Message::Text(msg.to_string().into())).await;
                    }
                }
                _ = &mut setup_deadline, if !setup_ready => {
                    let _ = sink.close().await;
                    emit(LiveEvent::Error { reason: "network".into(), message: "Gemini Live setup timed out (no setupComplete).".into(), model, retry_ms: 0 });
                    return;
                }
                maybe_cmd = cmd_rx.recv() => {
                    match maybe_cmd {
                        None | Some(LiveCmd::HangUp) => {
                            let _ = sink.close().await;
                            emit(LiveEvent::Closed);
                            return;
                        }
                        Some(LiveCmd::Audio(pcm)) => {
                            if !setup_ready { continue; }
                            let msg = json!({
                                "realtimeInput": {
                                    "audio": { "data": B64.encode(&pcm), "mimeType": format!("audio/pcm;rate={IN_RATE}") }
                                }
                            });
                            if sink.send(Message::Text(msg.to_string().into())).await.is_err() {
                                if resume_handle.is_some() && resume_attempts < MAX_RESUME_ATTEMPTS {
                                    resume_attempts += 1;
                                    emit(LiveEvent::Status { state: "thinking", text: format!("Resuming live session ({resume_attempts}/{MAX_RESUME_ATTEMPTS})…") });
                                    continue 'session;
                                }
                                emit(LiveEvent::Closed);
                                return;
                            }
                        }
                        Some(LiveCmd::VideoJpeg(jpg)) => {
                            if !setup_ready { continue; }
                            if !cfg.proactive_video {
                                let msg = json!({
                                    "realtimeInput": { "video": { "data": B64.encode(&jpg), "mimeType": "image/jpeg" } }
                                });
                                let _ = sink.send(Message::Text(msg.to_string().into())).await;
                            } else if !pending_verify.is_empty() {
                                let now = Instant::now();
                                let mut ready = Vec::new();
                                let mut keep = Vec::new();
                                for mut p in pending_verify.drain(..) {
                                    let accept = p.last_frame_at.map_or(true, |t| now.saturating_duration_since(t) >= MIN_VERIFY_FRAME_GAP);
                                    if accept {
                                        p.frames.push(jpg.clone());
                                        p.last_frame_at = Some(now);
                                    }
                                    if p.frames.len() >= crate::tools::PROACTIVE_CONFIRM_FRAMES {
                                        ready.push(p);
                                    } else {
                                        keep.push(p);
                                    }
                                }
                                pending_verify = keep;
                                for p in ready {
                                    let last_sig = p.frames.last().map(|b| frame_sig(b));
                                    for f in &p.frames {
                                        let vm = json!({
                                            "realtimeInput": { "video": { "data": B64.encode(f), "mimeType": "image/jpeg" } }
                                        });
                                        let _ = sink.send(Message::Text(vm.to_string().into())).await;
                                    }
                                    if let Some(s) = last_sig { frame_gate.mark_confirmed(s); }
                                    let out = format!("{}{}", p.output, format_visual_confirm_note(&p.name, p.frames.len()));
                                    let mut fr = json!({ "id": p.id, "name": p.name, "response": { "output": out } });
                                    if sched_ok {
                                        fr["scheduling"] = json!(if crate::tools::is_urgent_tool(&p.name) { "INTERRUPT" } else { "WHEN_IDLE" });
                                    }
                                    let msg = json!({ "toolResponse": { "functionResponses": [fr] } });
                                    let _ = sink.send(Message::Text(msg.to_string().into())).await;
                                }
                            } else if let FrameGateDecision::Emit(frames) = frame_gate.ingest(jpg, Instant::now()) {
                                for f in frames {
                                    let msg = json!({
                                        "realtimeInput": { "video": { "data": B64.encode(&f), "mimeType": "image/jpeg" } }
                                    });
                                    let _ = sink.send(Message::Text(msg.to_string().into())).await;
                                }
                            }
                        }
                        Some(LiveCmd::Text(text)) => {
                            plan_turns = 0;
                            plan_stalls = 0;
                            last_plan_sig.clear();
                            tool_trace.clear();
                            goal_strategies = 0;
                            goal_last_sig.clear();
                            goal_stalls = 0;
                            pending_verify.clear();
                            frame_gate.reset_pending();
                            if !setup_ready { pending_texts.push(text); continue; }
                            let msg = json!({
                                "clientContent": {
                                    "turns": [{ "role": "user", "parts": [{ "text": text }] }],
                                    "turnComplete": true
                                }
                            });
                            let _ = sink.send(Message::Text(msg.to_string().into())).await;
                        }
                        Some(LiveCmd::ToolResult { id, name, is_error, output }) => {
                            if cancelled_ids.remove(&id) { continue; }
                            let want_continue = output.starts_with("[PLAN_CONTINUE]");
                            let failed = is_error || output.starts_with("Error:") || crate::tools::is_soft_miss(&name, &output);
                            if cfg.proactive_video && !failed && !want_continue && crate::tools::is_visual_confirm_tool(&name) {
                                frame_gate.reset_pending();
                                pending_verify.push(PendingVerify {
                                    id,
                                    name,
                                    is_error,
                                    output,
                                    frames: Vec::new(),
                                    last_frame_at: None,
                                    deadline: Instant::now() + VERIFY_TIMEOUT,
                                });
                                continue;
                            }
                            tool_trace.push(format!("{name}({})", if failed { "FAIL" } else { "ok" }));
                            if tool_trace.len() > 8 { tool_trace.remove(0); }
                            let mut goal_note: Option<String> = None;
                            if failed {
                                goal_strategies += 1;
                                goal_note = crate::tools::analyze_tool_failure(&tool_trace, &name, is_error, &output, goal_strategies);
                                if output == goal_last_sig { goal_stalls += 1; } else { goal_last_sig = output.clone(); goal_stalls = 0; }
                            }
                            let enriched = match &goal_note {
                                Some(note) => format!("{output}{note}"),
                                None => output.clone(),
                            };
                            let mut fr = json!({ "id": id, "name": name, "response": { "output": enriched } });
                            if sched_ok {
                                fr["scheduling"] = json!(if crate::tools::is_urgent_tool(&name) { "INTERRUPT" } else { "WHEN_IDLE" });
                            }
                            let msg = json!({ "toolResponse": { "functionResponses": [fr] } });
                            let _ = sink.send(Message::Text(msg.to_string().into())).await;
                            let should_goal_nudge = goal_note.as_deref().is_some_and(|n| n.contains("[GOAL_LOOP")) && goal_stalls < MAX_PLAN_STALLS;
                            if want_continue || should_goal_nudge {
                                if want_continue {
                                    if output == last_plan_sig { plan_stalls += 1; } else { last_plan_sig = output.clone(); plan_stalls = 0; }
                                }
                                if plan_stalls >= MAX_PLAN_STALLS {
                                    emit(LiveEvent::Status { state: "idle", text: "Plan paused — step repeated without progress".into() });
                                } else if plan_turns < MAX_PLAN_TURNS {
                                    plan_turns += 1;
                                    let text_nudge = if want_continue {
                                        format!("Continue executing the active plan step (turn {plan_turns}/{MAX_PLAN_TURNS}). Call the needed tool now; call flows(action=plan_next) when done, or flows(action=plan_pause) if blocked.")
                                    } else {
                                        let web = if goal_strategies >= 2 { " Call web_search once (or switch tool class) to discover another approach." } else { "" };
                                        format!("Goal loop ({goal_strategies}/{}): {name} didn't finish the job yet. Do NOT explain failure yet — silently try a genuinely different strategy now.{web}", crate::tools::MAX_GOAL_STRATEGIES)
                                    };
                                    let nudge = json!({
                                        "clientContent": {
                                            "turns": [{ "role": "user", "parts": [{ "text": text_nudge }] }],
                                            "turnComplete": true
                                        }
                                    });
                                    let _ = sink.send(Message::Text(nudge.to_string().into())).await;
                                } else {
                                    emit(LiveEvent::Status { state: "idle", text: format!("Paused at turn limit ({MAX_PLAN_TURNS})") });
                                }
                            }
                        }
                    }
                }
                maybe_msg = stream.next() => {
                    let parsed = match maybe_msg {
                        Some(Ok(Message::Text(txt))) => serde_json::from_str::<Value>(&txt).ok(),
                        Some(Ok(Message::Binary(bin))) => serde_json::from_slice::<Value>(&bin).ok(),
                        Some(Ok(Message::Close(frame))) => {
                            let msg = frame.map(|f| format!("{} ({})", f.reason, f.code)).unwrap_or_else(|| "Call ended.".into());
                            let reason = classify_error(&msg);
                            if reason == "network" && resume_handle.is_some() && resume_attempts < MAX_RESUME_ATTEMPTS {
                                resume_attempts += 1;
                                emit(LiveEvent::Status { state: "thinking", text: format!("Reconnecting live session ({resume_attempts}/{MAX_RESUME_ATTEMPTS})…") });
                                tokio::time::sleep(Duration::from_millis(400)).await;
                                continue 'session;
                            }
                            emit(LiveEvent::Error { reason: reason.into(), message: msg.clone(), model, retry_ms: parse_retry_after_ms(&msg) });
                            return;
                        }
                        Some(Err(e)) => {
                            let msg = e.to_string();
                            let reason = classify_error(&msg);
                            if reason == "network" && resume_handle.is_some() && resume_attempts < MAX_RESUME_ATTEMPTS {
                                resume_attempts += 1;
                                emit(LiveEvent::Status { state: "thinking", text: format!("Reconnecting live session ({resume_attempts}/{MAX_RESUME_ATTEMPTS})…") });
                                tokio::time::sleep(Duration::from_millis(400)).await;
                                continue 'session;
                            }
                            emit(LiveEvent::Error { reason: reason.into(), message: msg.clone(), model, retry_ms: parse_retry_after_ms(&msg) });
                            return;
                        }
                        None => { emit(LiveEvent::Closed); return; }
                        _ => None,
                    };
                    let Some(v) = parsed else { continue };
                    if let Some(h) = v.pointer("/sessionResumptionUpdate/newHandle").and_then(Value::as_str) {
                        if !h.is_empty() && v.pointer("/sessionResumptionUpdate/resumable").and_then(Value::as_bool) != Some(false) {
                            resume_handle = Some(h.to_string());
                        }
                    }
                    if v.get("goAway").is_some() && resume_handle.is_some() && resume_attempts < MAX_RESUME_ATTEMPTS {
                        resume_attempts += 1;
                        let _ = sink.close().await;
                        emit(LiveEvent::Status { state: "thinking", text: format!("Extending live session ({resume_attempts}/{MAX_RESUME_ATTEMPTS})…") });
                        continue 'session;
                    }
                    if !setup_ready && v.get("setupComplete").is_some() {
                        setup_ready = true;
                        emit(LiveEvent::Connected { model: model.clone() });
                        for t in pending_texts.drain(..) {
                            let msg = json!({
                                "clientContent": { "turns": [{ "role": "user", "parts": [{ "text": t }] }], "turnComplete": true }
                            });
                            let _ = sink.send(Message::Text(msg.to_string().into())).await;
                        }
                        continue;
                    }
                    if v.pointer("/serverContent/interrupted").and_then(Value::as_bool) == Some(true) {
                        goal_strategies = crate::tools::MAX_GOAL_STRATEGIES + 1;
                        pending_verify.clear();
                        frame_gate.reset_pending();
                    }
                    handle_bidi_json(&v, &mut cancelled_ids, &emit);
                }
            }
        }
    }
}

fn handle_bidi_json(v: &Value, cancelled: &mut HashSet<String>, emit: &Arc<dyn Fn(LiveEvent) + Send + Sync>) {
    if let Some(ids) = v.pointer("/toolCallCancellation/ids").and_then(Value::as_array) {
        for id in ids {
            if let Some(s) = id.as_str() {
                cancelled.insert(s.to_string());
            }
        }
    }
    if let Some(calls) = v.pointer("/toolCall/functionCalls").and_then(Value::as_array) {
        for fc in calls {
            let id = fc.get("id").and_then(Value::as_str).unwrap_or("call").to_string();
            let name = fc.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
            if !name.is_empty() {
                emit(LiveEvent::ToolCall { id, name, args });
            }
        }
    }
    if let Some(c) = v.get("serverContent") {
        if c.get("interrupted").and_then(Value::as_bool) == Some(true) {
            emit(LiveEvent::Interrupted);
        }
        if let Some(t) = c.pointer("/interimInputTranscription/text").and_then(Value::as_str) {
            emit(LiveEvent::Caption { who: "me".into(), text: t.to_string(), seg_id: None, done: false });
        }
        if let Some(t) = c.pointer("/inputTranscription/text").and_then(Value::as_str) {
            emit(LiveEvent::Caption { who: "me".into(), text: t.to_string(), seg_id: None, done: false });
        }
        if let Some(t) = c.pointer("/outputTranscription/text").and_then(Value::as_str) {
            emit(LiveEvent::Caption { who: "jarvis".into(), text: t.to_string(), seg_id: None, done: false });
        }
        if let Some(parts) = c.pointer("/modelTurn/parts").and_then(Value::as_array) {
            for p in parts {
                if p.get("thought").and_then(Value::as_bool) == Some(true) {
                    if let Some(th) = p.get("text").and_then(Value::as_str) {
                        emit(LiveEvent::Thought { text: th.to_string() });
                    }
                    continue;
                }
                if let Some(data) = p.pointer("/inlineData/data").and_then(Value::as_str) {
                    if let Ok(pcm) = B64.decode(data) {
                        let mime = p.pointer("/inlineData/mimeType").and_then(Value::as_str).unwrap_or("");
                        let rate = mime.split("rate=").nth(1).and_then(|s| s.parse::<u32>().ok()).unwrap_or(OUT_RATE);
                        emit(LiveEvent::Audio { pcm, rate });
                    }
                }
            }
        }
        if c.get("turnComplete").and_then(Value::as_bool) == Some(true) {
            emit(LiveEvent::TurnDone { busy: false });
        }
    }
}

#[derive(Default)]
struct PendingStep {
    id: String,
    name: String,
    raw: Option<Value>,
    text: String,
    from_delta: bool,
}

async fn run_interactions(
    api_key: String,
    cfg: Config,
    system_prompt: String,
    cmd_rx: &mut mpsc::UnboundedReceiver<LiveCmd>,
    emit: Arc<dyn Fn(LiveEvent) + Send + Sync>,
) {
    let model = cfg.live_model.clone();
    let duplex = is_duplex_model(&model);
    let http = Client::builder().timeout(Duration::from_secs(20)).build().unwrap_or_default();
    let mut create_body = build_interactions_create(&cfg, &system_prompt);
    let create_url = "https://generativelanguage.googleapis.com/v1beta/interactions";
    let mut resp = http
        .post(create_url)
        .header("x-goog-api-key", api_key.trim())
        .header("api-revision", "2026-05-20")
        .json(&create_body)
        .send()
        .await;
    if let Ok(r) = &resp {
        if !r.status().is_success() && create_body.pointer("/generation_config/speech_config").is_some() {
            if let Some(gc) = create_body.get_mut("generation_config").and_then(Value::as_object_mut) {
                gc.remove("speech_config");
            }
            resp = http
                .post(create_url)
                .header("x-goog-api-key", api_key.trim())
                .header("api-revision", "2026-05-20")
                .json(&create_body)
                .send()
                .await;
        }
    }
    let created: Value = match resp {
        Ok(r) if r.status().is_success() => r.json().await.unwrap_or_else(|_| json!({})),
        Ok(r) => {
            let status = r.status();
            let msg = format!("HTTP {status}: {}", r.text().await.unwrap_or_else(|_| "Interactions create failed".into()));
            emit(LiveEvent::Error { reason: classify_error(&msg).into(), message: msg.clone(), model, retry_ms: parse_retry_after_ms(&msg) });
            return;
        }
        Err(e) => {
            let msg = format!("Interactions create failed: {e}");
            emit(LiveEvent::Error { reason: "network".into(), message: msg, model, retry_ms: 0 });
            return;
        }
    };
    let Some(interaction_id) = created.get("id").and_then(Value::as_str).map(String::from) else {
        emit(LiveEvent::Error { reason: "network".into(), message: "No interaction id returned.".into(), model, retry_ms: 0 });
        return;
    };

    // Match PC @google/genai server WS auth (x-goog-api-key + api-revision header, skipping extra browser auth_token round-trip).
    let ws_url = interactions_ws_url(None);
    let mut req = match ws_url.into_client_request() {
        Ok(r) => r,
        Err(e) => {
            emit(LiveEvent::Error { reason: "network".into(), message: format!("Bad WS URL: {e}"), model, retry_ms: 0 });
            return;
        }
    };
    if let Ok(hv) = HeaderValue::from_str(api_key.trim()) {
        req.headers_mut().insert("x-goog-api-key", hv);
    }
    req.headers_mut().insert("api-revision", HeaderValue::from_static("2026-05-20"));
    let conn = tokio::time::timeout(CONNECT_TIMEOUT, connect_async(req)).await;
    let (ws, _) = match conn {
        Ok(Ok(ok)) => ok,
        Ok(Err(e)) => {
            let msg = format!("Interactions WS upgrade failed: {e}");
            emit(LiveEvent::Error { reason: classify_error(&msg).into(), message: msg.clone(), model, retry_ms: parse_retry_after_ms(&msg) });
            return;
        }
        Err(_) => {
            emit(LiveEvent::Error { reason: "network".into(), message: "Timed out upgrading Live Interactions WS (15s).".into(), model, retry_ms: 0 });
            return;
        }
    };
    let (mut sink, mut stream) = ws.split();

    // Per @google/genai@3.11.1/dist/web/index.mjs:877: attach immediately with interaction.connect.
    let attach = json!({ "event_type": "interaction.connect", "id": interaction_id });
    if let Err(e) = sink.send(Message::Text(attach.to_string().into())).await {
        emit(LiveEvent::Error { reason: "network".into(), message: format!("Attach failed: {e}"), model, retry_ms: 0 });
        return;
    }
    emit(LiveEvent::Connected { model: model.clone() });

    let silence_b64 = B64.encode(vec![0u8; (IN_RATE as usize * 2 * 200) / 1000]);
    let mut keepalive = tokio::time::interval(Duration::from_millis(200));
    let mut last_audio_at = Instant::now();
    let mut transcripts: HashMap<String, (String, String)> = HashMap::new();
    let mut pending_steps: HashMap<i64, PendingStep> = HashMap::new();
    let mut emitted_calls: HashSet<String> = HashSet::new();
    let mut plan_turns: u32 = 0;
    let mut last_plan_sig = String::new();
    let mut plan_stalls: u32 = 0;
    let mut tool_trace: Vec<String> = Vec::new();
    let mut goal_strategies: u32 = 0;
    let mut goal_last_sig = String::new();
    let mut goal_stalls: u32 = 0;
    let mut saw_audio = false;
    let mut task_version: u64 = 0;
    let mut call_versions: HashMap<String, u64> = HashMap::new();
    let mut last_user_text = String::new();
    let mut turn_tools: u32 = 0;
    let mut running_tools: usize = 0;
    let mut claim_fired = false;
    let mut frame_gate = ProactiveFrameGate::new(crate::tools::PROACTIVE_CONFIRM_FRAMES, MIN_PROACTIVE_FRAME_GAP);
    let mut pending_verify: Vec<PendingVerify> = Vec::new();

    loop {
        let verify_deadline = next_verify_deadline(&pending_verify);
        tokio::select! {
            _ = wait_verify_deadline(verify_deadline) => {
                let now = Instant::now();
                let mut expired = Vec::new();
                let mut keep = Vec::new();
                for p in pending_verify.drain(..) {
                    if p.deadline <= now { expired.push(p); } else { keep.push(p); }
                }
                pending_verify = keep;
                for p in expired {
                    let out = format!("{}{}", p.output, format_visual_confirm_note(&p.name, p.frames.len()));
                    let ev = json!({ "event_type": "function_result", "call_id": p.id, "name": p.name, "is_error": p.is_error, "result": out });
                    let _ = sink.send(Message::Text(ev.to_string().into())).await;
                }
            }
            _ = keepalive.tick(), if duplex => {
                if last_audio_at.elapsed() >= Duration::from_millis(200) {
                    let ev = json!({ "event_type": "input.audio.append", "data": silence_b64 });
                    if sink.send(Message::Text(ev.to_string().into())).await.is_err() {
                        emit(LiveEvent::Closed);
                        return;
                    }
                }
            }
            maybe_cmd = cmd_rx.recv() => {
                match maybe_cmd {
                    None | Some(LiveCmd::HangUp) => {
                        let _ = sink.send(Message::Text(json!({ "event_type": "interaction.disconnect" }).to_string().into())).await;
                        let _ = sink.close().await;
                        emit(LiveEvent::Closed);
                        return;
                    }
                    Some(LiveCmd::Audio(pcm)) => {
                        last_audio_at = Instant::now();
                        let ev = json!({ "event_type": "input.audio.append", "data": B64.encode(&pcm) });
                        if sink.send(Message::Text(ev.to_string().into())).await.is_err() {
                            emit(LiveEvent::Closed);
                            return;
                        }
                    }
                    Some(LiveCmd::VideoJpeg(jpg)) => {
                        if !cfg.proactive_video {
                            let ev = json!({ "event_type": "input.video.append", "mime_type": "image/jpeg", "data": B64.encode(&jpg) });
                            let _ = sink.send(Message::Text(ev.to_string().into())).await;
                        } else if !pending_verify.is_empty() {
                            let now = Instant::now();
                            let mut ready = Vec::new();
                            let mut keep = Vec::new();
                            for mut p in pending_verify.drain(..) {
                                let accept = p.last_frame_at.map_or(true, |t| now.saturating_duration_since(t) >= MIN_VERIFY_FRAME_GAP);
                                if accept {
                                    p.frames.push(jpg.clone());
                                    p.last_frame_at = Some(now);
                                }
                                if p.frames.len() >= crate::tools::PROACTIVE_CONFIRM_FRAMES {
                                    ready.push(p);
                                } else {
                                    keep.push(p);
                                }
                            }
                            pending_verify = keep;
                            for p in ready {
                                let last_sig = p.frames.last().map(|b| frame_sig(b));
                                for f in &p.frames {
                                    let vm = json!({ "event_type": "input.video.append", "mime_type": "image/jpeg", "data": B64.encode(f) });
                                    let _ = sink.send(Message::Text(vm.to_string().into())).await;
                                }
                                if let Some(s) = last_sig { frame_gate.mark_confirmed(s); }
                                let out = format!("{}{}", p.output, format_visual_confirm_note(&p.name, p.frames.len()));
                                let ev = json!({ "event_type": "function_result", "call_id": p.id, "name": p.name, "is_error": p.is_error, "result": out });
                                let _ = sink.send(Message::Text(ev.to_string().into())).await;
                            }
                        } else if let FrameGateDecision::Emit(frames) = frame_gate.ingest(jpg, Instant::now()) {
                            for f in frames {
                                let ev = json!({ "event_type": "input.video.append", "mime_type": "image/jpeg", "data": B64.encode(&f) });
                                let _ = sink.send(Message::Text(ev.to_string().into())).await;
                            }
                        }
                    }
                    Some(LiveCmd::Text(text)) => {
                        task_version = task_version.wrapping_add(1);
                        plan_turns = 0;
                        plan_stalls = 0;
                        last_plan_sig.clear();
                        tool_trace.clear();
                        goal_strategies = 0;
                        goal_last_sig.clear();
                        goal_stalls = 0;
                        pending_verify.clear();
                        frame_gate.reset_pending();
                        if !duplex {
                            let ev = json!({ "event_type": "input", "content": [{ "type": "text", "text": text }], "mode": "immediate" });
                            let _ = sink.send(Message::Text(ev.to_string().into())).await;
                        }
                    }
                    Some(LiveCmd::ToolResult { id, name, is_error, output }) => {
                        running_tools = running_tools.saturating_sub(1);
                        let stale = duplex && call_versions.remove(&id).is_some_and(|v| v != task_version);
                        if stale {
                            let ev = json!({ "event_type": "function_result", "call_id": id, "name": name, "is_error": false, "result": "Cancelled (superseded by interruption). Ignore this result." });
                            let _ = sink.send(Message::Text(ev.to_string().into())).await;
                            continue;
                        }
                        let want_continue = output.starts_with("[PLAN_CONTINUE]");
                        let failed = is_error || output.starts_with("Error:") || crate::tools::is_soft_miss(&name, &output);
                        if cfg.proactive_video && !failed && !want_continue && crate::tools::is_visual_confirm_tool(&name) {
                            frame_gate.reset_pending();
                            pending_verify.push(PendingVerify {
                                id,
                                name,
                                is_error,
                                output,
                                frames: Vec::new(),
                                last_frame_at: None,
                                deadline: Instant::now() + VERIFY_TIMEOUT,
                            });
                            continue;
                        }
                        tool_trace.push(format!("{name}({})", if failed { "FAIL" } else { "ok" }));
                        if tool_trace.len() > 8 { tool_trace.remove(0); }
                        let mut goal_note: Option<String> = None;
                        if failed {
                            goal_strategies += 1;
                            goal_note = crate::tools::analyze_tool_failure(&tool_trace, &name, is_error, &output, goal_strategies);
                            if output == goal_last_sig { goal_stalls += 1; } else { goal_last_sig = output.clone(); goal_stalls = 0; }
                        }
                        let enriched = match &goal_note {
                            Some(note) => format!("{output}{note}"),
                            None => output.clone(),
                        };
                        let ev = json!({ "event_type": "function_result", "call_id": id, "name": name, "is_error": is_error, "result": enriched });
                        let _ = sink.send(Message::Text(ev.to_string().into())).await;
                        let should_goal_nudge = goal_note.as_deref().is_some_and(|n| n.contains("[GOAL_LOOP")) && goal_stalls < MAX_PLAN_STALLS;
                        if (want_continue || should_goal_nudge) && !duplex {
                            if want_continue {
                                if output == last_plan_sig { plan_stalls += 1; } else { last_plan_sig = output.clone(); plan_stalls = 0; }
                            }
                            if plan_stalls >= MAX_PLAN_STALLS {
                                emit(LiveEvent::Status { state: "idle", text: "Plan paused — step repeated without progress".into() });
                            } else if plan_turns < MAX_PLAN_TURNS {
                                plan_turns += 1;
                                let text_nudge = if want_continue {
                                    format!("Continue the active plan step (turn {plan_turns}/{MAX_PLAN_TURNS}). Call the needed tool now, then flows(action=plan_next) or flows(action=plan_pause) if blocked.")
                                } else {
                                    let web = if goal_strategies >= 2 { " Call web_search once (or switch tool class) to discover another approach." } else { "" };
                                    format!("Goal loop ({goal_strategies}/{}): {name} didn't finish the job yet. Do NOT explain failure yet — silently try a genuinely different strategy now.{web}", crate::tools::MAX_GOAL_STRATEGIES)
                                };
                                let nudge = json!({ "event_type": "input", "content": [{ "type": "text", "text": text_nudge }], "mode": "immediate" });
                                let _ = sink.send(Message::Text(nudge.to_string().into())).await;
                            } else {
                                emit(LiveEvent::Status { state: "idle", text: format!("Paused at turn limit ({MAX_PLAN_TURNS})") });
                            }
                        }
                    }
                }
            }
            maybe_msg = stream.next() => {
                match maybe_msg {
                    Some(Ok(Message::Text(txt))) => {
                        if let Ok(ev) = serde_json::from_str::<Value>(&txt) {
                            let et = ev.get("event_type").and_then(Value::as_str).unwrap_or("");
                            if et == "output.audio.append" && !saw_audio {
                                saw_audio = true;
                                emit(LiveEvent::Status { state: "speaking", text: format!("Speaking · {model}") });
                            } else if et == "output.audio.stop" {
                                saw_audio = false;
                            }
                            if et == "output.interrupted" {
                                task_version = task_version.wrapping_add(1);
                                running_tools = 0;
                                goal_strategies = crate::tools::MAX_GOAL_STRATEGIES + 1;
                                pending_verify.clear();
                                frame_gate.reset_pending();
                            }
                            if matches!(et, "interaction.completed" | "interaction.cancelled") {
                                emit(LiveEvent::Closed);
                                return;
                            }
                            if duplex && et == "output.transcript.start" && ev.get("source").and_then(Value::as_str) == Some("user") {
                                turn_tools = 0;
                                claim_fired = false;
                            }
                            let done_tr = if duplex && et == "output.transcript.stop" {
                                ev.get("transcript_id").and_then(Value::as_str).and_then(|id| transcripts.get(id).cloned())
                            } else {
                                None
                            };
                            let before_calls = emitted_calls.len();
                            handle_interaction_event_with_ver(&ev, &model, task_version, &mut call_versions, &mut transcripts, &mut pending_steps, &mut emitted_calls, &emit);
                            if emitted_calls.len() > before_calls {
                                let delta = emitted_calls.len() - before_calls;
                                turn_tools = turn_tools.saturating_add(delta as u32);
                                running_tools = running_tools.saturating_add(delta);
                            }
                            if let Some((who, text)) = done_tr {
                                if who == "me" && !text.trim().is_empty() {
                                    last_user_text = text.trim().to_string();
                                } else if who == "jarvis" && cfg.claim_guard && !claim_fired && is_unconfirmed_claim(&text, &last_user_text, turn_tools, running_tools, &cfg.wake_name) {
                                    claim_fired = true;
                                    let user_text = std::mem::take(&mut last_user_text);
                                    emit(LiveEvent::UnconfirmedClaim { user_text, said: text });
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if let Ok(ev) = serde_json::from_slice::<Value>(&bin) {
                            let et = ev.get("event_type").and_then(Value::as_str).unwrap_or("");
                            if et == "output.audio.append" && !saw_audio {
                                saw_audio = true;
                                emit(LiveEvent::Status { state: "speaking", text: format!("Speaking · {model}") });
                            } else if et == "output.audio.stop" {
                                saw_audio = false;
                            }
                            if et == "output.interrupted" {
                                task_version = task_version.wrapping_add(1);
                                running_tools = 0;
                                goal_strategies = crate::tools::MAX_GOAL_STRATEGIES + 1;
                                pending_verify.clear();
                                frame_gate.reset_pending();
                            }
                            if matches!(et, "interaction.completed" | "interaction.cancelled") {
                                emit(LiveEvent::Closed);
                                return;
                            }
                            if duplex && et == "output.transcript.start" && ev.get("source").and_then(Value::as_str) == Some("user") {
                                turn_tools = 0;
                                claim_fired = false;
                            }
                            let done_tr = if duplex && et == "output.transcript.stop" {
                                ev.get("transcript_id").and_then(Value::as_str).and_then(|id| transcripts.get(id).cloned())
                            } else {
                                None
                            };
                            let before_calls = emitted_calls.len();
                            handle_interaction_event_with_ver(&ev, &model, task_version, &mut call_versions, &mut transcripts, &mut pending_steps, &mut emitted_calls, &emit);
                            if emitted_calls.len() > before_calls {
                                let delta = emitted_calls.len() - before_calls;
                                turn_tools = turn_tools.saturating_add(delta as u32);
                                running_tools = running_tools.saturating_add(delta);
                            }
                            if let Some((who, text)) = done_tr {
                                if who == "me" && !text.trim().is_empty() {
                                    last_user_text = text.trim().to_string();
                                } else if who == "jarvis" && cfg.claim_guard && !claim_fired && is_unconfirmed_claim(&text, &last_user_text, turn_tools, running_tools, &cfg.wake_name) {
                                    claim_fired = true;
                                    let user_text = std::mem::take(&mut last_user_text);
                                    emit(LiveEvent::UnconfirmedClaim { user_text, said: text });
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Close(f))) => {
                        let msg = f.map(|x| format!("{} ({})", x.reason, x.code)).unwrap_or_else(|| "Call ended.".into());
                        emit(LiveEvent::Error { reason: classify_error(&msg).into(), message: msg.clone(), model, retry_ms: parse_retry_after_ms(&msg) });
                        return;
                    }
                    Some(Err(e)) => {
                        let msg = e.to_string();
                        emit(LiveEvent::Error { reason: classify_error(&msg).into(), message: msg.clone(), model, retry_ms: parse_retry_after_ms(&msg) });
                        return;
                    }
                    None => { emit(LiveEvent::Closed); return; }
                    _ => {}
                }
            }
        }
    }
}

fn emit_ix_call(id: String, name: String, raw_args: Option<Value>, text_args: &str, emitted: &mut HashSet<String>, emit: &Arc<dyn Fn(LiveEvent) + Send + Sync>) {
    if name.is_empty() {
        return;
    }
    let cid = if id.is_empty() { format!("ix-{}", crate::store::now_ms()) } else { id };
    if !emitted.insert(cid.clone()) {
        return;
    }
    let args = if !text_args.trim().is_empty() {
        serde_json::from_str::<Value>(text_args).unwrap_or_else(|_| json!({}))
    } else {
        match raw_args {
            Some(Value::String(s)) => serde_json::from_str(&s).unwrap_or_else(|_| json!({})),
            Some(v) => v,
            None => json!({}),
        }
    };
    emit(LiveEvent::ToolCall { id: cid, name, args });
}

fn handle_interaction_event_with_ver(
    ev: &Value,
    model: &str,
    task_version: u64,
    call_versions: &mut HashMap<String, u64>,
    transcripts: &mut HashMap<String, (String, String)>,
    pending_steps: &mut HashMap<i64, PendingStep>,
    emitted: &mut HashSet<String>,
    emit: &Arc<dyn Fn(LiveEvent) + Send + Sync>,
) {
    let before = emitted.len();
    handle_interaction_event(ev, model, transcripts, pending_steps, emitted, emit);
    if emitted.len() > before {
        for id in emitted.iter() {
            call_versions.entry(id.clone()).or_insert(task_version);
        }
    }
}

fn handle_interaction_event(
    ev: &Value,
    model: &str,
    transcripts: &mut HashMap<String, (String, String)>,
    pending_steps: &mut HashMap<i64, PendingStep>,
    emitted: &mut HashSet<String>,
    emit: &Arc<dyn Fn(LiveEvent) + Send + Sync>,
) {
    match ev.get("event_type").and_then(Value::as_str).unwrap_or("") {
        "output.audio.append" => {
            if let Some(d) = ev.get("data").and_then(Value::as_str) {
                if let Ok(pcm) = B64.decode(d) {
                    if !is_silent_pcm(&pcm) {
                        emit(LiveEvent::Audio { pcm, rate: OUT_RATE });
                    }
                }
            }
        }
        "output.transcript.start" => {
            let tid = ev.get("transcript_id").and_then(Value::as_str).unwrap_or("").to_string();
            let who = if ev.get("source").and_then(Value::as_str) == Some("user") { "me" } else { "jarvis" }.to_string();
            transcripts.insert(tid, (who, String::new()));
        }
        "output.transcript.delta" => {
            let tid = ev.get("transcript_id").and_then(Value::as_str).unwrap_or("");
            let txt = ev.get("text").and_then(Value::as_str).unwrap_or("");
            if let Some((who, buf)) = transcripts.get_mut(tid) {
                if ev.get("transcription_type").and_then(Value::as_str) == Some("interim") {
                    if who == "me" {
                        emit(LiveEvent::Caption { who: who.clone(), text: format!("{buf}{txt}"), seg_id: Some(tid.into()), done: false });
                    }
                } else {
                    buf.push_str(txt);
                    emit(LiveEvent::Caption { who: who.clone(), text: buf.clone(), seg_id: Some(tid.into()), done: false });
                }
            }
        }
        "output.transcript.stop" => {
            let tid = ev.get("transcript_id").and_then(Value::as_str).unwrap_or("");
            if let Some((who, text)) = transcripts.remove(tid) {
                if !text.is_empty() {
                    emit(LiveEvent::Caption { who, text, seg_id: Some(tid.into()), done: true });
                }
            }
        }
        "function_call" => {
            let id = ev.get("call_id").or_else(|| ev.get("id")).and_then(Value::as_str).unwrap_or("").to_string();
            let name = ev.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            let raw = ev.get("arguments").or_else(|| ev.get("args")).cloned();
            emit_ix_call(id, name, raw, "", emitted, emit);
        }
        "step.start" => {
            if let Some(st) = ev.get("step") {
                if st.get("type").and_then(Value::as_str) == Some("function_call") {
                    let idx = ev.get("index").and_then(Value::as_i64).unwrap_or(0);
                    let init_arg = st.get("arguments").or_else(|| st.get("args"));
                    let (raw, text) = match init_arg {
                        Some(Value::String(s)) => (None, s.clone()),
                        Some(v) => (Some(v.clone()), String::new()),
                        None => (None, String::new()),
                    };
                    pending_steps.insert(idx, PendingStep {
                        id: st.get("id").or_else(|| st.get("call_id")).and_then(Value::as_str).unwrap_or("").to_string(),
                        name: st.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                        raw,
                        text,
                        from_delta: false,
                    });
                }
            }
        }
        "step.delta" => {
            if ev.pointer("/delta/type").and_then(Value::as_str) == Some("arguments_delta") {
                let idx = ev.get("index").and_then(Value::as_i64).unwrap_or(0);
                if let Some(p) = pending_steps.get_mut(&idx) {
                    if let Some(chunk) = ev.pointer("/delta/arguments").and_then(Value::as_str) {
                        p.from_delta = true;
                        p.text.push_str(chunk);
                    }
                }
            }
        }
        "step.stop" => {
            let idx = ev.get("index").and_then(Value::as_i64).unwrap_or(0);
            if let Some(p) = pending_steps.remove(&idx) {
                emit_ix_call(p.id, p.name, if p.from_delta { None } else { p.raw }, if p.from_delta { &p.text } else { "" }, emitted, emit);
            }
        }
        "output.interrupted" => emit(LiveEvent::Interrupted),
        "interaction.status_update" => {
            match ev.get("status").and_then(Value::as_str).unwrap_or("").to_lowercase().as_str() {
                "requires_action" => {
                    let keys: Vec<i64> = pending_steps.keys().copied().collect();
                    for k in keys {
                        if let Some(p) = pending_steps.remove(&k) {
                            emit_ix_call(p.id, p.name, if p.from_delta { None } else { p.raw }, if p.from_delta { &p.text } else { "" }, emitted, emit);
                        }
                    }
                    emit(LiveEvent::Status { state: "thinking", text: "Working…".into() });
                }
                "idle" | "completed" => emit(LiveEvent::TurnDone { busy: false }),
                "in_progress" => emit(LiveEvent::Status { state: "thinking", text: "Thinking…".into() }),
                "failed" | "cancelled" => emit(LiveEvent::Error { reason: "network".into(), message: format!("Interaction {model} {ev}"), model: model.to_string(), retry_ms: 0 }),
                _ => {}
            }
        }
        "error" => {
            let msg = ev.pointer("/error/message").or_else(|| ev.get("message")).and_then(Value::as_str).unwrap_or("Live error").to_string();
            emit(LiveEvent::Error { reason: classify_error(&msg).into(), message: msg.clone(), model: model.to_string(), retry_ms: parse_retry_after_ms(&msg) });
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_bidi_and_interactions_payloads_properly() {
        let mut cfg = Config::default();
        cfg.live_model = "gemini-4-live".into();
        cfg.proactive_video = true;
        let bidi = build_bidi_setup_with_handle(&cfg, "sys", Some("res-handle-123"));
        assert_eq!(bidi.pointer("/setup/generationConfig/mediaResolution").and_then(Value::as_str), Some("MEDIA_RESOLUTION_HIGH"));
        assert_eq!(bidi.pointer("/setup/proactivity/proactiveVideo").and_then(Value::as_bool), Some(true));
        assert_eq!(bidi.pointer("/setup/sessionResumption/handle").and_then(Value::as_str), Some("res-handle-123"));

        cfg.live_model = "gemini-live-duplex-1".into();
        let ix = build_interactions_create(&cfg, "sys");
        assert!(ix.get("api_version").is_none());
        assert_eq!(ix.pointer("/generation_config/thinking_level").and_then(Value::as_str), Some("medium"));
        assert_eq!(interactions_ws_url(None), "wss://generativelanguage.googleapis.com/v1beta/interactions/live");
        assert_eq!(interactions_ws_url(Some("auth_tokens/abc")), "wss://generativelanguage.googleapis.com/v1beta/interactions/live?auth_token=auth_tokens/abc");
        assert_eq!(parse_retry_after_ms("{\"retryDelay\":\"42s\"}"), 42_000);
        assert_eq!(parse_retry_after_ms("daily limit exceeded"), 3_600_000);
    }

    #[test]
    fn assembles_streamed_step_tool_calls() {
        let mut tr = HashMap::new();
        let mut pending = HashMap::new();
        let mut emitted = HashSet::new();
        let events = Arc::new(std::sync::Mutex::new(Vec::<LiveEvent>::new()));
        let ev_clone = events.clone();
        let emit: Arc<dyn Fn(LiveEvent) + Send + Sync> = Arc::new(move |e| ev_clone.lock().unwrap().push(e));
        handle_interaction_event(&json!({"event_type":"step.start","index":1,"step":{"type":"function_call","id":"c1","name":"phone_alarm"}}), "gemini-live-1", &mut tr, &mut pending, &mut emitted, &emit);
        handle_interaction_event(&json!({"event_type":"step.delta","index":1,"delta":{"type":"arguments_delta","arguments":"{\"type\":\"alarm\",\"hour\":6}"}}), "gemini-live-1", &mut tr, &mut pending, &mut emitted, &emit);
        handle_interaction_event(&json!({"event_type":"step.stop","index":1}), "gemini-live-1", &mut tr, &mut pending, &mut emitted, &emit);
        let got = events.lock().unwrap();
        assert_eq!(got.len(), 1);
        match &got[0] {
            LiveEvent::ToolCall { id, name, args } => {
                assert_eq!(id, "c1");
                assert_eq!(name, "phone_alarm");
                assert_eq!(args.get("hour").and_then(Value::as_i64), Some(6));
            }
            _ => panic!("expected ToolCall"),
        }
    }

    #[test]
    fn proactive_frame_gate_requires_two_frames_and_drops_flickers() {
        let mut gate = ProactiveFrameGate::new(2, Duration::from_millis(450));
        let t0 = Instant::now();
        assert!(matches!(gate.ingest(vec![1, 2, 3, 4], t0), FrameGateDecision::Hold));
        assert!(matches!(gate.ingest(vec![5, 6, 7, 8], t0 + Duration::from_millis(150)), FrameGateDecision::Skip));
        match gate.ingest(vec![5, 6, 7, 8], t0 + Duration::from_millis(500)) {
            FrameGateDecision::Emit(frames) => {
                assert_eq!(frames.len(), 2);
                assert_eq!(frames[0], vec![1, 2, 3, 4]);
                assert_eq!(frames[1], vec![5, 6, 7, 8]);
            }
            other => panic!("expected Emit(2), got {other:?}"),
        }
        assert!(matches!(gate.ingest(vec![5, 6, 7, 8], t0 + Duration::from_millis(1500)), FrameGateDecision::Skip));
        assert!(matches!(gate.ingest(vec![9, 9, 9, 9], t0 + Duration::from_millis(2500)), FrameGateDecision::Hold));
        // Revert to baseline => flicker dropped.
        assert!(matches!(gate.ingest(vec![5, 6, 7, 8], t0 + Duration::from_millis(3200)), FrameGateDecision::Skip));
        assert!(format_visual_confirm_note("phone_open_app", 2).contains("[VISUAL_CONFIRM_GATE 2/2]"));
        assert!(format_visual_confirm_note("phone_open_app", 1).contains("Do NOT claim visual approval"));
        assert!(crate::tools::is_visual_confirm_tool("phone_open_app"));
        assert!(!crate::tools::is_visual_confirm_tool("phone_screenshot"));
    }

    #[test]
    fn unconfirmed_claim_guard_catches_silent_skips_and_ignores_refusals() {
        assert!(is_unconfirmed_claim("I'm opening TL Draw right now.", "open up tldraw", 0, 0, "Jarvis"));
        assert!(is_unconfirmed_claim("Tracking down TextEdit.", "double-click banana in TextEdit", 0, 0, "Jarvis"));
        assert!(is_unconfirmed_claim("I'm working on it.", "set an alarm for 7am", 0, 0, "Jarvis"));
        assert!(!is_unconfirmed_claim("I'm opening TL Draw right now.", "open up tldraw", 1, 0, "Jarvis"));
        assert!(!is_unconfirmed_claim("I'm opening TL Draw right now.", "open up tldraw", 0, 1, "Jarvis"));
        assert!(!is_unconfirmed_claim("I can't open that right now.", "open up tldraw", 0, 0, "Jarvis"));
        assert!(!is_unconfirmed_claim("Would you like me to open TL Draw?", "tell me about tldraw", 0, 0, "Jarvis"));
        assert!(!is_unconfirmed_claim("I'm working on it.", "Hey Jarvis", 0, 0, "Jarvis"));
    }
}
