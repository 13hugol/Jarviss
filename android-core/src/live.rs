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
use tokio_tungstenite::{connect_async, tungstenite::Message};

pub const IN_RATE: u32 = 16_000;
pub const OUT_RATE: u32 = 24_000;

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
    Interrupted,
    TurnDone { busy: bool },
    ToolCall { id: String, name: String, args: Value },
    Error { reason: String, message: String, retry_ms: i64 },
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
    if low.contains("api_key") || low.contains("api key") || low.contains("401") || low.contains("403") || low.contains("permission_denied") {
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
        "api_version": "v1beta",
    })
}

pub async fn run_live_session(
    api_key: String,
    cfg: Config,
    system_prompt: String,
    mut cmd_rx: mpsc::UnboundedReceiver<LiveCmd>,
    emit: Arc<dyn Fn(LiveEvent) + Send + Sync>,
) {
    let model = cfg.live_model.clone();
    emit(LiveEvent::Status { state: "thinking", text: "Connecting…".into() });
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
    let (ws, _) = match connect_async(&url).await {
        Ok(ok) => ok,
        Err(e) => {
            let msg = e.to_string();
            emit(LiveEvent::Error { reason: classify_error(&msg).into(), message: msg.clone(), retry_ms: parse_retry_after_ms(&msg) });
            return;
        }
    };
    let (mut sink, mut stream) = ws.split();
    let setup = build_bidi_setup(&cfg, &system_prompt);
    if let Err(e) = sink.send(Message::Text(setup.to_string().into())).await {
        emit(LiveEvent::Error { reason: "network".into(), message: e.to_string(), retry_ms: 0 });
        return;
    }
    emit(LiveEvent::Connected { model: model.clone() });
    let sched_ok = supports_proactive_video(&model) && cfg.live_thinking == "minimal";

    loop {
        tokio::select! {
            maybe_cmd = cmd_rx.recv() => {
                match maybe_cmd {
                    None | Some(LiveCmd::HangUp) => {
                        let _ = sink.close().await;
                        emit(LiveEvent::Closed);
                        return;
                    }
                    Some(LiveCmd::Audio(pcm)) => {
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
                        let msg = json!({
                            "realtimeInput": { "video": { "data": B64.encode(&jpg), "mimeType": "image/jpeg" } }
                        });
                        let _ = sink.send(Message::Text(msg.to_string().into())).await;
                    }
                    Some(LiveCmd::Text(text)) => {
                        let msg = json!({
                            "clientContent": {
                                "turns": [{ "role": "user", "parts": [{ "text": text }] }],
                                "turnComplete": true
                            }
                        });
                        let _ = sink.send(Message::Text(msg.to_string().into())).await;
                    }
                    Some(LiveCmd::ToolResult { id, name, is_error: _, output }) => {
                        let mut fr = json!({ "id": id, "name": name, "response": { "output": output } });
                        if sched_ok {
                            fr["scheduling"] = json!(if crate::tools::is_urgent_tool(&name) { "INTERRUPT" } else { "WHEN_IDLE" });
                        }
                        let msg = json!({ "toolResponse": { "functionResponses": [fr] } });
                        let _ = sink.send(Message::Text(msg.to_string().into())).await;
                    }
                }
            }
            maybe_msg = stream.next() => {
                match maybe_msg {
                    Some(Ok(Message::Text(txt))) => {
                        if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                            handle_bidi_json(&v, &emit);
                        }
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if let Ok(v) = serde_json::from_slice::<Value>(&bin) {
                            handle_bidi_json(&v, &emit);
                        }
                    }
                    Some(Ok(Message::Close(frame))) => {
                        let msg = frame.map(|f| f.reason.to_string()).unwrap_or_else(|| "Call ended.".into());
                        let reason = classify_error(&msg);
                        emit(LiveEvent::Error { reason: reason.into(), message: msg.clone(), retry_ms: parse_retry_after_ms(&msg) });
                        return;
                    }
                    Some(Err(e)) => {
                        let msg = e.to_string();
                        emit(LiveEvent::Error { reason: classify_error(&msg).into(), message: msg.clone(), retry_ms: parse_retry_after_ms(&msg) });
                        return;
                    }
                    None => { emit(LiveEvent::Closed); return; }
                    _ => {}
                }
            }
        }
    }
}

fn handle_bidi_json(v: &Value, emit: &Arc<dyn Fn(LiveEvent) + Send + Sync>) {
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
        if let Some(t) = c.pointer("/inputTranscription/text").and_then(Value::as_str) {
            emit(LiveEvent::Caption { who: "me".into(), text: t.to_string(), seg_id: None, done: false });
        }
        if let Some(t) = c.pointer("/outputTranscription/text").and_then(Value::as_str) {
            emit(LiveEvent::Caption { who: "jarvis".into(), text: t.to_string(), seg_id: None, done: false });
        }
        if let Some(parts) = c.pointer("/modelTurn/parts").and_then(Value::as_array) {
            for p in parts {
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
    let mut resp = http.post(create_url).header("x-goog-api-key", api_key.trim()).json(&create_body).send().await;
    if let Ok(r) = &resp {
        if !r.status().is_success() && create_body.pointer("/generation_config/speech_config").is_some() {
            if let Some(gc) = create_body.get_mut("generation_config").and_then(Value::as_object_mut) {
                gc.remove("speech_config");
            }
            resp = http.post(create_url).header("x-goog-api-key", api_key.trim()).json(&create_body).send().await;
        }
    }
    let created: Value = match resp {
        Ok(r) if r.status().is_success() => r.json().await.unwrap_or_else(|_| json!({})),
        Ok(r) => {
            let msg = r.text().await.unwrap_or_else(|_| "Interactions create failed".into());
            emit(LiveEvent::Error { reason: classify_error(&msg).into(), message: msg.clone(), retry_ms: parse_retry_after_ms(&msg) });
            return;
        }
        Err(e) => {
            let msg = e.to_string();
            emit(LiveEvent::Error { reason: "network".into(), message: msg, retry_ms: 0 });
            return;
        }
    };
    let Some(interaction_id) = created.get("id").and_then(Value::as_str).map(String::from) else {
        emit(LiveEvent::Error { reason: "network".into(), message: "No interaction id returned.".into(), retry_ms: 0 });
        return;
    };
    let tok_url = format!("https://generativelanguage.googleapis.com/v1beta/interactions/{interaction_id}:authToken");
    let tok_res = http.post(&tok_url).header("x-goog-api-key", api_key.trim()).json(&json!({})).send().await;
    let auth_token = match tok_res {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.ok().and_then(|v| v.get("auth_token").and_then(Value::as_str).map(String::from)),
        _ => None,
    }.unwrap_or_else(|| api_key.trim().to_string());

    let ws_url = format!(
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.InteractionsService.Connect?interaction_id={interaction_id}&key={auth_token}"
    );
    let (ws, _) = match connect_async(&ws_url).await {
        Ok(ok) => ok,
        Err(e) => {
            let msg = e.to_string();
            emit(LiveEvent::Error { reason: classify_error(&msg).into(), message: msg.clone(), retry_ms: parse_retry_after_ms(&msg) });
            return;
        }
    };
    let (mut sink, mut stream) = ws.split();
    emit(LiveEvent::Connected { model: model.clone() });

    let silence_b64 = B64.encode(vec![0u8; (IN_RATE as usize * 2 * 200) / 1000]);
    let mut keepalive = tokio::time::interval(Duration::from_millis(200));
    let mut last_audio_at = Instant::now();
    let mut transcripts: HashMap<String, (String, String)> = HashMap::new();
    let mut emitted_calls: HashSet<String> = HashSet::new();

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
                        if !duplex {
                            let ev = json!({ "event_type": "input", "content": [{ "type": "text", "text": text }], "mode": "immediate" });
                            let _ = sink.send(Message::Text(ev.to_string().into())).await;
                        }
                    }
                    Some(LiveCmd::ToolResult { id, name, is_error, output }) => {
                        let ev = json!({ "event_type": "function_result", "call_id": id, "name": name, "is_error": is_error, "result": output });
                        let _ = sink.send(Message::Text(ev.to_string().into())).await;
                    }
                }
            }
            maybe_msg = stream.next() => {
                match maybe_msg {
                    Some(Ok(Message::Text(txt))) => {
                        if let Ok(ev) = serde_json::from_str::<Value>(&txt) {
                            handle_interaction_event(&ev, &mut transcripts, &mut emitted_calls, &emit);
                        }
                    }
                    Some(Ok(Message::Close(f))) => {
                        let msg = f.map(|x| x.reason.to_string()).unwrap_or_else(|| "Call ended.".into());
                        emit(LiveEvent::Error { reason: classify_error(&msg).into(), message: msg.clone(), retry_ms: parse_retry_after_ms(&msg) });
                        return;
                    }
                    Some(Err(e)) => {
                        let msg = e.to_string();
                        emit(LiveEvent::Error { reason: classify_error(&msg).into(), message: msg.clone(), retry_ms: parse_retry_after_ms(&msg) });
                        return;
                    }
                    None => { emit(LiveEvent::Closed); return; }
                    _ => {}
                }
            }
        }
    }
}

fn handle_interaction_event(
    ev: &Value,
    transcripts: &mut HashMap<String, (String, String)>,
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
            if !name.is_empty() && emitted.insert(id.clone()) {
                let raw = ev.get("arguments").or_else(|| ev.get("args"));
                let args = match raw {
                    Some(Value::String(s)) => serde_json::from_str(s).unwrap_or_else(|_| json!({})),
                    Some(v) => v.clone(),
                    None => json!({}),
                };
                emit(LiveEvent::ToolCall { id, name, args });
            }
        }
        "output.interrupted" => emit(LiveEvent::Interrupted),
        "interaction.status_update" => {
            match ev.get("status").and_then(Value::as_str).unwrap_or("").to_lowercase().as_str() {
                "idle" | "completed" => emit(LiveEvent::TurnDone { busy: false }),
                "in_progress" => emit(LiveEvent::Status { state: "thinking", text: "Thinking…".into() }),
                _ => {}
            }
        }
        "error" => {
            let msg = ev.pointer("/error/message").or_else(|| ev.get("message")).and_then(Value::as_str).unwrap_or("Live error").to_string();
            emit(LiveEvent::Error { reason: classify_error(&msg).into(), message: msg.clone(), retry_ms: parse_retry_after_ms(&msg) });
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
        assert_eq!(ix.pointer("/generation_config/thinking_level").and_then(Value::as_str), Some("medium"));
        assert_eq!(parse_retry_after_ms("{\"retryDelay\":\"42s\"}"), 42_000);
        assert_eq!(parse_retry_after_ms("daily limit exceeded"), 3_600_000);
    }
}
