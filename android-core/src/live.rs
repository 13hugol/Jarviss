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
const MAX_PLAN_TURNS: u32 = 10;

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
    Closed,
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
    setup["sessionResumption"] = json!({});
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
    let setup = build_bidi_setup(&cfg, &system_prompt);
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

    loop {
        tokio::select! {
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
                            emit(LiveEvent::Closed);
                            return;
                        }
                    }
                    Some(LiveCmd::VideoJpeg(jpg)) => {
                        if !setup_ready { continue; }
                        let msg = json!({
                            "realtimeInput": { "video": { "data": B64.encode(&jpg), "mimeType": "image/jpeg" } }
                        });
                        let _ = sink.send(Message::Text(msg.to_string().into())).await;
                    }
                    Some(LiveCmd::Text(text)) => {
                        plan_turns = 0;
                        if !setup_ready { pending_texts.push(text); continue; }
                        let msg = json!({
                            "clientContent": {
                                "turns": [{ "role": "user", "parts": [{ "text": text }] }],
                                "turnComplete": true
                            }
                        });
                        let _ = sink.send(Message::Text(msg.to_string().into())).await;
                    }
                    Some(LiveCmd::ToolResult { id, name, is_error: _, output }) => {
                        if cancelled_ids.remove(&id) { continue; }
                        let want_continue = output.starts_with("[PLAN_CONTINUE]");
                        let mut fr = json!({ "id": id, "name": name, "response": { "output": output } });
                        if sched_ok {
                            fr["scheduling"] = json!(if crate::tools::is_urgent_tool(&name) { "INTERRUPT" } else { "WHEN_IDLE" });
                        }
                        let msg = json!({ "toolResponse": { "functionResponses": [fr] } });
                        let _ = sink.send(Message::Text(msg.to_string().into())).await;
                        if want_continue && plan_turns < MAX_PLAN_TURNS {
                            plan_turns += 1;
                            let nudge = json!({
                                "clientContent": {
                                    "turns": [{ "role": "user", "parts": [{ "text": format!("Continue executing the active plan step (turn {plan_turns}/{MAX_PLAN_TURNS}). Call the needed tool now; call flows(action=plan_next) when this step finishes.") }] }],
                                    "turnComplete": true
                                }
                            });
                            let _ = sink.send(Message::Text(nudge.to_string().into())).await;
                        }
                    }
                }
            }
            maybe_msg = stream.next() => {
                match maybe_msg {
                    Some(Ok(Message::Text(txt))) => {
                        if let Ok(v) = serde_json::from_str::<Value>(&txt) {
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
                            handle_bidi_json(&v, &mut cancelled_ids, &emit);
                        }
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if let Ok(v) = serde_json::from_slice::<Value>(&bin) {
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
                            handle_bidi_json(&v, &mut cancelled_ids, &emit);
                        }
                    }
                    Some(Ok(Message::Close(frame))) => {
                        let msg = frame.map(|f| format!("{} ({})", f.reason, f.code)).unwrap_or_else(|| "Call ended.".into());
                        let reason = classify_error(&msg);
                        emit(LiveEvent::Error { reason: reason.into(), message: msg.clone(), model, retry_ms: parse_retry_after_ms(&msg) });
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
    let mut saw_audio = false;

    loop {
        tokio::select! {
            _ = keepalive.tick(), if duplex => {
                if last_audio_at.elapsed() >= Duration::from_millis(200) {
                    let ev = json!({ "event_type": "input.audio.append", "data": silence_b64 });
                    let _ = sink.send(Message::Text(ev.to_string().into())).await;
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
                        let ev = json!({ "event_type": "input.video.append", "mime_type": "image/jpeg", "data": B64.encode(&jpg) });
                        let _ = sink.send(Message::Text(ev.to_string().into())).await;
                    }
                    Some(LiveCmd::Text(text)) => {
                        plan_turns = 0;
                        if !duplex {
                            let ev = json!({ "event_type": "input", "content": [{ "type": "text", "text": text }], "mode": "immediate" });
                            let _ = sink.send(Message::Text(ev.to_string().into())).await;
                        }
                    }
                    Some(LiveCmd::ToolResult { id, name, is_error, output }) => {
                        let want_continue = output.starts_with("[PLAN_CONTINUE]");
                        let ev = json!({ "event_type": "function_result", "call_id": id, "name": name, "is_error": is_error, "result": output });
                        let _ = sink.send(Message::Text(ev.to_string().into())).await;
                        if want_continue && !duplex && plan_turns < MAX_PLAN_TURNS {
                            plan_turns += 1;
                            let nudge = json!({ "event_type": "input", "content": [{ "type": "text", "text": format!("Continue the active plan step (turn {plan_turns}/{MAX_PLAN_TURNS}). Call the needed tool now, then flows(action=plan_next).") }], "mode": "immediate" });
                            let _ = sink.send(Message::Text(nudge.to_string().into())).await;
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
                            if matches!(et, "interaction.completed" | "interaction.cancelled") {
                                emit(LiveEvent::Closed);
                                return;
                            }
                            handle_interaction_event(&ev, &model, &mut transcripts, &mut pending_steps, &mut emitted_calls, &emit);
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
                            if matches!(et, "interaction.completed" | "interaction.cancelled") {
                                emit(LiveEvent::Closed);
                                return;
                            }
                            handle_interaction_event(&ev, &model, &mut transcripts, &mut pending_steps, &mut emitted_calls, &emit);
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
        let bidi = build_bidi_setup(&cfg, "sys");
        assert_eq!(bidi.pointer("/setup/generationConfig/mediaResolution").and_then(Value::as_str), Some("MEDIA_RESOLUTION_HIGH"));
        assert_eq!(bidi.pointer("/setup/proactivity/proactiveVideo").and_then(Value::as_bool), Some(true));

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
}
