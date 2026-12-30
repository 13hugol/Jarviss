pub mod bridge;
pub mod config;
pub mod live;
pub mod matching;
pub mod prompt;
pub mod store;
pub mod tools;
pub mod wake;
pub mod web;

use bridge::BridgeClient;
use jni::objects::{GlobalRef, JByteBuffer, JClass, JString, JValue};
use jni::sys::{jboolean, jint, jstring};
use jni::{JNIEnv, JavaVM};
use live::{run_live_session, LiveCmd, LiveEvent, LiveMeter};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, OnceLock};
use tokio::runtime::Runtime;
use tokio::sync::mpsc;

pub const VERSION: &str = "0.3.0";

struct CoreState {
    rt: Runtime,
    store: Arc<Mutex<store::Store>>,
    meter: Arc<Mutex<LiveMeter>>,
    live_tx: Arc<Mutex<Option<mpsc::UnboundedSender<LiveCmd>>>>,
    bridge: BridgeClient,
    callback: Arc<Mutex<Option<(JavaVM, GlobalRef)>>>,
}

static CORE: OnceLock<CoreState> = OnceLock::new();

fn emit_to_kotlin(state: &CoreState, kind: &str, payload: &Value) {
    let guard = state.callback.lock().unwrap();
    let Some((vm, cb)) = guard.as_ref() else { return };
    if let Ok(mut env) = vm.attach_current_thread() {
        if let (Ok(jkind), Ok(jjson)) = (env.new_string(kind), env.new_string(payload.to_string())) {
            let _ = env.call_method(
                cb.as_obj(),
                "onCoreEvent",
                "(Ljava/lang/String;Ljava/lang/String;)V",
                &[JValue::Object(&jkind), JValue::Object(&jjson)],
            );
        }
    };
}

fn emit_pcm_to_kotlin(state: &CoreState, pcm: &[u8], rate: u32) {
    let guard = state.callback.lock().unwrap();
    let Some((vm, cb)) = guard.as_ref() else { return };
    if let Ok(mut env) = vm.attach_current_thread() {
        if let Ok(arr) = env.byte_array_from_slice(pcm) {
            let _ = env.call_method(
                cb.as_obj(),
                "onCoreAudio",
                "([BI)V",
                &[JValue::Object(&arr), JValue::Int(rate as jint)],
            );
        }
    };
}

fn jstr(env: &mut JNIEnv, s: &JString) -> String {
    env.get_string(s).map(|x| x.into()).unwrap_or_default()
}

fn ret_str(env: &mut JNIEnv, s: &str) -> jstring {
    env.new_string(s).map(|x| x.into_raw()).unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeInit(
    mut env: JNIEnv,
    _cls: JClass,
    data_dir: JString,
    callback_obj: jni::objects::JObject,
) -> jboolean {
    // CRITICAL: rustls 0.23 requires an explicit process-level CryptoProvider on Android.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let dir = jstr(&mut env, &data_dir);
    let vm = match env.get_java_vm() {
        Ok(v) => v,
        Err(_) => return 0,
    };
    let global = match env.new_global_ref(callback_obj) {
        Ok(g) => g,
        Err(_) => return 0,
    };
    let state = CORE.get_or_init(|| {
        let rt = Runtime::new().expect("tokio runtime");
        let st = store::Store::open(&dir);
        // Forward any unexpected Rust panic straight to Kotlin instead of hanging on "Connecting…".
        std::panic::set_hook(Box::new(|info| {
            if let Some(c) = CORE.get() {
                emit_to_kotlin(c, "error", &json!({"reason":"panic","message":format!("Rust panic: {info}")}));
            }
        }));
        CoreState {
            rt,
            store: Arc::new(Mutex::new(st)),
            meter: Arc::new(Mutex::new(LiveMeter::default())),
            live_tx: Arc::new(Mutex::new(None)),
            bridge: BridgeClient::new(),
            callback: Arc::new(Mutex::new(None)),
        }
    });
    *state.callback.lock().unwrap() = Some((vm, global));
    1
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeVersion(mut env: JNIEnv, _cls: JClass) -> jstring {
    ret_str(&mut env, VERSION)
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeGetSnapshot(mut env: JNIEnv, _cls: JClass) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "{}") };
    let json = serde_json::to_string(&state.store.lock().unwrap().data).unwrap_or_else(|_| "{}".into());
    ret_str(&mut env, &json)
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeSetConfigJson(
    mut env: JNIEnv,
    _cls: JClass,
    patch_json: JString,
) -> jboolean {
    let Some(state) = CORE.get() else { return 0 };
    let patch_str = jstr(&mut env, &patch_json);
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&patch_str) else { return 0 };
    let mut st = state.store.lock().unwrap();
    if let Ok(mut cur) = serde_json::to_value(&st.data.config) {
        if let Some(cur_obj) = cur.as_object_mut() {
            for (k, v) in map {
                cur_obj.insert(k, v);
            }
            if let Ok(mut next) = serde_json::from_value::<config::Config>(cur) {
                next.normalize(store::now_ms());
                st.data.config = next;
                let _ = st.save();
                return 1;
            }
        }
    }
    0
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeRunLocalTool(
    mut env: JNIEnv,
    _cls: JClass,
    name: JString,
    args_json: JString,
) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "{\"ok\":false,\"output\":\"Core not ready\"}") };
    let tool = jstr(&mut env, &name);
    let raw_args = jstr(&mut env, &args_json);
    let args: Value = serde_json::from_str(&raw_args).unwrap_or_else(|_| json!({}));
    let mut st = state.store.lock().unwrap();
    let out = match tools::execute_local(&mut st, &tool, &args, VERSION) {
        Some(Ok(msg)) => json!({"ok":true,"output":msg}),
        Some(Err(e)) => json!({"ok":false,"output":e}),
        None => json!({"ok":false,"output":"Not a local store tool"}),
    };
    ret_str(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeSaveWorkflow(
    mut env: JNIEnv,
    _cls: JClass,
    title: JString,
    steps_json: JString,
) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "") };
    let t = jstr(&mut env, &title);
    let raw = jstr(&mut env, &steps_json);
    let steps_val: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!([]));
    if store::looks_secret(&raw) {
        return ret_str(&mut env, "ERR:Refused to save secret");
    }
    let labels: Vec<String> = steps_val.as_array().map(|arr| {
        arr.iter().map(|s| {
            let a = s.get("action").and_then(Value::as_str).unwrap_or("step");
            let d = s.get("text").or_else(|| s.get("name")).or_else(|| s.get("target")).and_then(Value::as_str).unwrap_or("");
            if d.is_empty() { a.to_string() } else { format!("{a}({d})") }
        }).collect()
    }).unwrap_or_default();
    let mut st = state.store.lock().unwrap();
    let id = store::uid("wf");
    st.data.flows.insert(0, store::FlowItem {
        id: id.clone(),
        title: if t.trim().is_empty() { "Recorded workflow".into() } else { t.trim().to_string() },
        text: format!("Recorded {} step(s)", labels.len()),
        status: "done".into(),
        steps: labels,
        workflow_steps: Some(steps_val),
        mode: "recorded".into(),
        created_at: store::now_ms(),
        updated_at: store::now_ms(),
    });
    let _ = st.save();
    ret_str(&mut env, &id)
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeClearTimeline(_env: JNIEnv, _cls: JClass) {
    if let Some(state) = CORE.get() {
        let mut st = state.store.lock().unwrap();
        st.data.timeline.clear();
        let _ = st.save();
    }
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeClearHistory(_env: JNIEnv, _cls: JClass) {
    if let Some(state) = CORE.get() {
        let mut st = state.store.lock().unwrap();
        st.data.conversations.clear();
        st.data.timeline.clear();
        let _ = st.save();
    }
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeRecordStatement(
    mut env: JNIEnv,
    _cls: JClass,
    text: JString,
    mode: JString,
) {
    let Some(state) = CORE.get() else { return };
    let t = jstr(&mut env, &text);
    let m = jstr(&mut env, &mode);
    let clean = t.trim();
    if clean.len() < 4 || store::looks_secret(clean) {
        return;
    }
    let mut st = state.store.lock().unwrap();
    if st.data.flows.iter().take(5).any(|f| f.text.eq_ignore_ascii_case(clean)) {
        return;
    }
    st.data.flows.insert(0, store::FlowItem {
        id: store::uid("fl"),
        title: clean.chars().take(48).collect(),
        text: clean.to_string(),
        status: "open".into(),
        steps: Vec::new(),
        workflow_steps: None,
        mode: if m.is_empty() { "live".into() } else { m },
        created_at: store::now_ms(),
        updated_at: store::now_ms(),
    });
    let _ = st.save();
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeTickTimers(mut env: JNIEnv, _cls: JClass) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "[]") };
    let now = store::now_ms();
    let mut done_labels = Vec::new();
    let mut st = state.store.lock().unwrap();
    for t in st.data.timers.iter_mut() {
        if t.status == "running" {
            let rem = t.ends_at - now;
            if rem <= 0 {
                t.remaining_ms = 0;
                t.status = "done".into();
                done_labels.push(t.label.clone());
            } else {
                t.remaining_ms = rem;
            }
        }
    }
    if !done_labels.is_empty() {
        let _ = st.save();
    }
    ret_str(&mut env, &serde_json::to_string(&done_labels).unwrap_or_else(|_| "[]".into()))
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeExportJson(mut env: JNIEnv, _cls: JClass) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "{}") };
    let json = serde_json::to_string_pretty(&state.store.lock().unwrap().data).unwrap_or_else(|_| "{}".into());
    ret_str(&mut env, &json)
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeImportJson(mut env: JNIEnv, _cls: JClass, raw: JString) -> jboolean {
    let Some(state) = CORE.get() else { return 0 };
    let s = jstr(&mut env, &raw);
    let Ok(mut parsed) = serde_json::from_str::<store::AppData>(&s) else { return 0 };
    parsed.config.normalize(store::now_ms());
    let mut st = state.store.lock().unwrap();
    st.data = parsed;
    if st.save().is_ok() { 1 } else { 0 }
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeClearCooldowns(_env: JNIEnv, _cls: JClass) {
    if let Some(state) = CORE.get() {
        let mut st = state.store.lock().unwrap();
        st.data.config.model_cooldowns.clear();
        let _ = st.save();
    }
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeMatchWake(
    mut env: JNIEnv,
    _cls: JClass,
    text: JString,
    target_name: JString,
) -> jstring {
    let t = jstr(&mut env, &text);
    let name = jstr(&mut env, &target_name);
    let mut ww = wake::WakeWord::default();
    if !name.trim().is_empty() {
        let _ = ww.set_name(Some(name.trim()));
    }
    let out = match ww.match_rest(&t) {
        Some(rest) => rest,
        None => "\x00NO_MATCH".into(),
    };
    ret_str(&mut env, &out)
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeMatchScore(
    mut env: JNIEnv,
    _cls: JClass,
    query: JString,
    label: JString,
    hint: JString,
    view_id: JString,
    role: JString,
    wanted_role: JString,
) -> jint {
    let q = jstr(&mut env, &query);
    let l = jstr(&mut env, &label);
    let h = jstr(&mut env, &hint);
    let id = jstr(&mut env, &view_id);
    let r = jstr(&mut env, &role);
    let wr = jstr(&mut env, &wanted_role);
    matching::match_score(&q, &l, &h, &id, &r, &wr) as jint
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeStartLive(
    mut env: JNIEnv,
    _cls: JClass,
    api_key: JString,
) -> jboolean {
    let Some(state) = CORE.get() else { return 0 };
    let key = jstr(&mut env, &api_key);
    if key.trim().is_empty() {
        emit_to_kotlin(state, "error", &json!({"reason":"key","message":"Add your Gemini API key in SET first."}));
        return 0;
    }
    let (cfg, sys_prompt) = {
        let st = state.store.lock().unwrap();
        (st.data.config.clone(), prompt::build_system_prompt(&st.data, VERSION))
    };
    if let Some(prev) = state.live_tx.lock().unwrap().take() {
        let _ = prev.send(LiveCmd::HangUp);
    }
    let (tx, rx) = mpsc::unbounded_channel();
    *state.live_tx.lock().unwrap() = Some(tx);
    state.meter.lock().unwrap().reset(&cfg.live_model);

    let core_ref = CORE.get().unwrap();
    let fallback_key = key.clone();
    let emit_fn: Arc<dyn Fn(LiveEvent) + Send + Sync> = Arc::new(move |ev| match ev {
        LiveEvent::Status { state: s, text } => emit_to_kotlin(core_ref, "status", &json!({"state":s,"text":text})),
        LiveEvent::Connected { model } => emit_to_kotlin(core_ref, "connected", &json!({"model":model})),
        LiveEvent::Audio { pcm, rate } => {
            core_ref.meter.lock().unwrap().audio_out_bytes += pcm.len() as u64;
            emit_pcm_to_kotlin(core_ref, &pcm, rate);
        }
        LiveEvent::Caption { who, text, seg_id, done } => {
            if done {
                let mut st = core_ref.store.lock().unwrap();
                st.add_convo("live", &who, &text);
                let _ = st.save();
            }
            emit_to_kotlin(core_ref, "caption", &json!({"who":who,"text":text,"segId":seg_id,"done":done}));
        }
        LiveEvent::Thought { text } => emit_to_kotlin(core_ref, "thought", &json!({"text":text})),
        LiveEvent::Interrupted => emit_to_kotlin(core_ref, "interrupted", &json!({})),
        LiveEvent::TurnDone { busy } => {
            let snap = {
                let mut m = core_ref.meter.lock().unwrap();
                m.turns += 1;
                m.to_json()
            };
            emit_to_kotlin(core_ref, "turnDone", &json!({"busy":busy,"meter":snap}));
        }
        LiveEvent::ToolCall { id, name, args } => {
            if name == "web_search" {
                let q = args.get("query").and_then(Value::as_str).unwrap_or("").to_string();
                let u = args.get("url").and_then(Value::as_str).unwrap_or("").to_string();
                let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(5) as usize;
                let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
                let max_chars = args.get("maxChars").and_then(Value::as_u64).unwrap_or(8000) as usize;
                let include_links = args.get("includeLinks").and_then(Value::as_bool).unwrap_or(true);
                core_ref.rt.spawn(async move {
                    let t0 = std::time::Instant::now();
                    let res = if !u.trim().is_empty() {
                        web::web_fetch_paged(&u, offset, max_chars, include_links).await
                    } else {
                        web::web_search(&q, limit).await
                    };
                    let ms = t0.elapsed().as_millis() as i64;
                    let (ok, output) = match res {
                        Ok(o) => { core_ref.meter.lock().unwrap().tools_ok += 1; (true, o) }
                        Err(e) => { core_ref.meter.lock().unwrap().tools_err += 1; (false, format!("Error: {e}")) }
                    };
                    {
                        let mut st = core_ref.store.lock().unwrap();
                        st.log_timeline("phone", "web_search", &output, ok, ms);
                        let _ = st.save();
                    }
                    emit_to_kotlin(core_ref, "tool", &json!({"id":id,"name":"web_search","ok":ok,"output":output.chars().take(180).collect::<String>()}));
                    if let Some(tx) = core_ref.live_tx.lock().unwrap().as_ref() {
                        let _ = tx.send(LiveCmd::ToolResult { id, name: "web_search".into(), is_error: !ok, output });
                    }
                });
                return;
            }
            let local = {
                let mut st = core_ref.store.lock().unwrap();
                tools::execute_local(&mut st, &name, &args, VERSION)
            };
            if let Some(res) = local {
                let (ok, output) = match res {
                    Ok(o) => { core_ref.meter.lock().unwrap().tools_ok += 1; (true, o) }
                    Err(e) => { core_ref.meter.lock().unwrap().tools_err += 1; (false, format!("Error: {e}")) }
                };
                {
                    let mut st = core_ref.store.lock().unwrap();
                    st.log_timeline("phone", &name, &output, ok, 0);
                    let _ = st.save();
                }
                emit_to_kotlin(core_ref, "tool", &json!({"id":id,"name":name,"ok":ok,"output":output.chars().take(180).collect::<String>()}));
                if let Some(tx) = core_ref.live_tx.lock().unwrap().as_ref() {
                    let _ = tx.send(LiveCmd::ToolResult { id, name, is_error: !ok, output });
                }
            } else {
                emit_to_kotlin(core_ref, "deviceTool", &json!({"id":id,"name":name,"args":args}));
            }
        }
        LiveEvent::Error { reason, message, model, retry_ms } => {
            *core_ref.live_tx.lock().unwrap() = None;
            let mut next_model = Value::Null;
            if reason == "quota" {
                let mut st = core_ref.store.lock().unwrap();
                let until = store::now_ms() + retry_ms.max(10_000);
                st.data.config.model_cooldowns.insert(model.clone(), until);
                if st.data.config.auto_switch_model {
                    if let Some(m) = st.data.config.pick_healthy_model(&[model.clone()], store::now_ms()) {
                        st.data.config.live_model = m.clone();
                        next_model = json!(m);
                    }
                }
                let _ = st.save();
            }
            emit_to_kotlin(core_ref, "error", &json!({"reason":reason,"message":message,"model":model,"retryMs":retry_ms,"nextModel":next_model}));
        }
        LiveEvent::UnconfirmedClaim { user_text, said } => {
            let now = store::now_ms();
            static LAST_CLAIM_MS: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
            let prev = LAST_CLAIM_MS.load(std::sync::atomic::Ordering::Relaxed);
            let run_fallback = now - prev >= 6_000
                && LAST_CLAIM_MS.compare_exchange(prev, now, std::sync::atomic::Ordering::SeqCst, std::sync::atomic::Ordering::Relaxed).is_ok();
            {
                let mut st = core_ref.store.lock().unwrap();
                st.log_timeline("phone", "unconfirmed_claim", &format!("Guard caught claim without tool call (fallback={run_fallback}): {said}"), false, 0);
                let _ = st.save();
            }
            emit_to_kotlin(core_ref, "unconfirmedClaim", &json!({"userText":user_text,"said":said,"fallback":run_fallback}));
            if run_fallback && !fallback_key.trim().is_empty() {
                let key_copy = fallback_key.clone();
                let user_copy = user_text.clone();
                let said_copy = said.clone();
                core_ref.rt.spawn(async move {
                    run_claim_fallback(core_ref, key_copy, user_copy, said_copy).await;
                });
            }
        }
        LiveEvent::Closed => {
            *core_ref.live_tx.lock().unwrap() = None;
            let snap = core_ref.meter.lock().unwrap().to_json();
            emit_to_kotlin(core_ref, "closed", &json!({"meter":snap}));
        }
    });

    state.rt.spawn(async move {
        run_live_session(key, cfg, sys_prompt, rx, emit_fn).await;
    });
    1
}

async fn run_claim_fallback(core_ref: &'static CoreState, api_key: String, user_text: String, said: String) {
    let url = format!("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key={api_key}");
    let body = json!({
        "systemInstruction": {
            "parts": [{ "text": "The voice model claimed to perform an action without calling any tool. Call the exact tool(s) needed to fulfill the user's request right now, or call no tool if no action is actually needed or allowed." }]
        },
        "contents": [{
            "role": "user",
            "parts": [{ "text": format!("User request: {user_text}\nVoice claimed: {said}") }]
        }],
        "tools": tools::bidi_declarations(false),
    });
    let Ok(client) = reqwest::Client::builder().timeout(std::time::Duration::from_secs(15)).build() else { return };
    let Ok(resp) = client.post(&url).json(&body).send().await else { return };
    if !resp.status().is_success() {
        return;
    }
    let Ok(v) = resp.json::<Value>().await else { return };
    let Some(parts) = v.pointer("/candidates/0/content/parts").and_then(Value::as_array) else { return };
    for p in parts.iter().take(3) {
        let Some(fc) = p.get("functionCall") else { continue };
        let name = fc.get("name").and_then(Value::as_str).unwrap_or("").to_string();
        if name.is_empty() {
            continue;
        }
        let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
        let id = format!("claim-fallback-{}", store::now_ms());
        if name == "web_search" {
            let q = args.get("query").and_then(Value::as_str).unwrap_or("").to_string();
            let u = args.get("url").and_then(Value::as_str).unwrap_or("").to_string();
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(5) as usize;
            let res = if !u.trim().is_empty() { web::web_fetch_paged(&u, 0, 8000, true).await } else { web::web_search(&q, limit).await };
            let (ok, output) = match res { Ok(o) => (true, o), Err(e) => (false, format!("Error: {e}")) };
            let mut st = core_ref.store.lock().unwrap();
            st.log_timeline("phone", "web_search", &format!("[claim-fallback] {output}"), ok, 0);
            let _ = st.save();
            emit_to_kotlin(core_ref, "tool", &json!({"id":id,"name":name,"ok":ok,"output":output.chars().take(180).collect::<String>()}));
        } else {
            let local = {
                let mut st = core_ref.store.lock().unwrap();
                tools::execute_local(&mut st, &name, &args, VERSION)
            };
            if let Some(res) = local {
                let (ok, output) = match res { Ok(o) => (true, o), Err(e) => (false, format!("Error: {e}")) };
                let mut st = core_ref.store.lock().unwrap();
                st.log_timeline("phone", &name, &format!("[claim-fallback] {output}"), ok, 0);
                let _ = st.save();
                emit_to_kotlin(core_ref, "tool", &json!({"id":id,"name":name,"ok":ok,"output":output.chars().take(180).collect::<String>()}));
            } else {
                emit_to_kotlin(core_ref, "deviceTool", &json!({"id":id,"name":name,"args":args}));
            }
        }
    }
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativePushMicPcm(
    env: JNIEnv,
    _cls: JClass,
    direct_buf: JByteBuffer,
    byte_len: jint,
) {
    let Some(state) = CORE.get() else { return };
    if byte_len <= 0 {
        return;
    }
    let Ok(ptr) = env.get_direct_buffer_address(&direct_buf) else { return };
    let slice = unsafe { std::slice::from_raw_parts(ptr, byte_len as usize) };
    state.meter.lock().unwrap().audio_in_bytes += slice.len() as u64;
    if let Some(tx) = state.live_tx.lock().unwrap().as_ref() {
        let _ = tx.send(LiveCmd::Audio(slice.to_vec()));
    }
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativePushFrameJpeg(
    env: JNIEnv,
    _cls: JClass,
    jpg_bytes: jni::objects::JByteArray,
) {
    let Some(state) = CORE.get() else { return };
    if let Ok(bytes) = env.convert_byte_array(jpg_bytes) {
        state.meter.lock().unwrap().frames_sent += 1;
        if let Some(tx) = state.live_tx.lock().unwrap().as_ref() {
            let _ = tx.send(LiveCmd::VideoJpeg(bytes));
        }
    }
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeSendLiveText(mut env: JNIEnv, _cls: JClass, text: JString) {
    let Some(state) = CORE.get() else { return };
    let t = jstr(&mut env, &text);
    if t.trim().is_empty() {
        return;
    }
    {
        let mut st = state.store.lock().unwrap();
        st.add_convo("live", "me", &t);
        let _ = st.save();
    }
    if let Some(tx) = state.live_tx.lock().unwrap().as_ref() {
        let _ = tx.send(LiveCmd::Text(t));
    }
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeSubmitToolResult(
    mut env: JNIEnv,
    _cls: JClass,
    id: JString,
    name: JString,
    ok: jboolean,
    output: JString,
    elapsed_ms: jint,
) {
    let Some(state) = CORE.get() else { return };
    let call_id = jstr(&mut env, &id);
    let tool_name = jstr(&mut env, &name);
    let out = jstr(&mut env, &output);
    let is_ok = ok != 0;
    {
        let mut m = state.meter.lock().unwrap();
        if is_ok { m.tools_ok += 1; } else { m.tools_err += 1; }
    }
    {
        let mut st = state.store.lock().unwrap();
        st.log_timeline("phone", &tool_name, &out, is_ok, elapsed_ms as i64);
        let _ = st.save();
    }
    if let Some(tx) = state.live_tx.lock().unwrap().as_ref() {
        let _ = tx.send(LiveCmd::ToolResult { id: call_id, name: tool_name, is_error: !is_ok, output: out });
    }
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeHangUp(_env: JNIEnv, _cls: JClass) {
    let Some(state) = CORE.get() else { return };
    if let Some(tx) = state.live_tx.lock().unwrap().take() {
        let _ = tx.send(LiveCmd::HangUp);
    }
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeBridgePoll(
    mut env: JNIEnv,
    _cls: JClass,
    base_url: JString,
    token: JString,
    wait_ms: jint,
    battery: jint,
) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "[]") };
    let base = jstr(&mut env, &base_url);
    let tok = jstr(&mut env, &token);
    let bat = if battery >= 0 { Some(battery as i32) } else { None };
    let client = state.bridge.clone();
    let res = state.rt.block_on(client.poll_commands(&base, &tok, wait_ms.max(0) as u64, bat));
    match res {
        Ok(cmds) => ret_str(&mut env, &serde_json::to_string(&cmds).unwrap_or_else(|_| "[]".into())),
        Err(_) => ret_str(&mut env, "[]"),
    }
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeBridgeResult(
    mut env: JNIEnv,
    _cls: JClass,
    base_url: JString,
    token: JString,
    id: JString,
    ok: jboolean,
    output: JString,
) {
    let Some(state) = CORE.get() else { return };
    let base = jstr(&mut env, &base_url);
    let tok = jstr(&mut env, &token);
    let cid = jstr(&mut env, &id);
    let out = jstr(&mut env, &output);
    let client = state.bridge.clone();
    state.rt.spawn(async move {
        let _ = client.post_result(&base, &tok, &cid, ok != 0, &out).await;
    });
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeBridgeStatus(
    mut env: JNIEnv,
    _cls: JClass,
    base_url: JString,
    token: JString,
) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "{\"ok\":false,\"output\":\"Core not ready\"}") };
    let base = jstr(&mut env, &base_url);
    let tok = jstr(&mut env, &token);
    let client = state.bridge.clone();
    let out = match state.rt.block_on(client.get_json(&base, &tok, "/status")) {
        Ok(v) => json!({"ok":true,"output":v.to_string()}),
        Err(e) => json!({"ok":false,"output":e}),
    };
    ret_str(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeBridgeAsk(
    mut env: JNIEnv,
    _cls: JClass,
    base_url: JString,
    token: JString,
    text: JString,
    interrupt: jboolean,
) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "{\"ok\":false,\"output\":\"Core not ready\"}") };
    let base = jstr(&mut env, &base_url);
    let tok = jstr(&mut env, &token);
    let q = jstr(&mut env, &text);
    let client = state.bridge.clone();
    let out = match state.rt.block_on(client.ask(&base, &tok, &q, interrupt != 0)) {
        Ok(rep) => {
            let mut st = state.store.lock().unwrap();
            st.log_timeline("pc", "pc_ask", &rep, true, 0);
            let _ = st.save();
            json!({"ok":true,"output":rep})
        }
        Err(e) => json!({"ok":false,"output":e}),
    };
    ret_str(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeBridgeMessages(
    mut env: JNIEnv,
    _cls: JClass,
    base_url: JString,
    token: JString,
    since: jint,
) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "{\"ok\":false,\"output\":\"Core not ready\"}") };
    let base = jstr(&mut env, &base_url);
    let tok = jstr(&mut env, &token);
    let client = state.bridge.clone();
    let path = format!("/messages?since={}", since.max(0));
    let out = match state.rt.block_on(client.get_json(&base, &tok, &path)) {
        Ok(v) => json!({"ok":true,"output":v.to_string()}),
        Err(e) => json!({"ok":false,"output":e}),
    };
    ret_str(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeBridgeStop(
    mut env: JNIEnv,
    _cls: JClass,
    base_url: JString,
    token: JString,
) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "{\"ok\":false,\"output\":\"Core not ready\"}") };
    let base = jstr(&mut env, &base_url);
    let tok = jstr(&mut env, &token);
    let client = state.bridge.clone();
    let out = match state.rt.block_on(client.post_json(&base, &tok, "/stop", &json!({}))) {
        Ok(_) => json!({"ok":true,"output":"Stopped PC Jarvis task."}),
        Err(e) => json!({"ok":false,"output":e}),
    };
    ret_str(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeBridgeSync(
    mut env: JNIEnv,
    _cls: JClass,
    base_url: JString,
    token: JString,
) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "{\"ok\":false,\"output\":\"Core not ready\"}") };
    let base = jstr(&mut env, &base_url);
    let tok = jstr(&mut env, &token);
    let client = state.bridge.clone();

    // 1. Push Phone memory -> PC (non-secret entries, bounded to stay well under 64 KB body limit)
    let push_payload = {
        let st = state.store.lock().unwrap();
        let flows: Vec<Value> = st.data.flows.iter()
            .filter(|f| f.mode != "pc-sync" && !store::looks_secret(&f.text))
            .take(25)
            .map(|f| json!({
                "title": f.title, "text": f.text.chars().take(400).collect::<String>(),
                "status": f.status, "mode": f.mode, "kind": if f.mode == "plan" { "plan" } else { "flow" },
                "steps": f.steps, "updatedAt": f.updated_at,
                "workflowSteps": f.workflow_steps,
            }))
            .collect();
        let facts: Vec<Value> = st.data.facts.iter()
            .filter(|f| !store::looks_secret(&f.text))
            .take(30)
            .map(|f| json!({ "text": f.text }))
            .collect();
        let commitments: Vec<Value> = st.data.commitments.iter()
            .filter(|c| c.status == "open" && !store::looks_secret(&c.text))
            .take(20)
            .map(|c| json!({ "text": c.text, "due": c.due, "repeat": c.repeat }))
            .collect();
        let snippets: Vec<Value> = st.data.snippets.iter()
            .filter(|s| !store::looks_secret(&s.title) && !store::looks_secret(&s.text))
            .take(20)
            .map(|s| json!({ "title": s.title, "text": s.text.chars().take(800).collect::<String>(), "tags": s.tags }))
            .collect();
        let moments: Vec<Value> = st.data.moments.iter()
            .filter(|m| !store::looks_secret(&m.title) && !store::looks_secret(&m.note))
            .take(15)
            .map(|m| json!({ "title": m.title, "note": m.note.chars().take(300).collect::<String>(), "tags": m.tags }))
            .collect();
        json!({ "flows": flows, "facts": facts, "commitments": commitments, "snippets": snippets, "moments": moments })
    };
    let pushed = state.rt.block_on(client.post_json(&base, &tok, "/sync/push", &push_payload))
        .ok().and_then(|v| v.get("merged").and_then(Value::as_u64)).unwrap_or(0);

    // 2. Pull PC memory, shared routines & agents -> Phone
    let out = match state.rt.block_on(client.get_json(&base, &tok, "/sync")) {
        Ok(res) => {
            let mut added_flows = 0usize;
            let mut added_facts = 0usize;
            let mut added_rems = 0usize;
            let mut added_snips = 0usize;
            let mut added_moms = 0usize;
            let mut added_timers = 0usize;
            let mut routines_cnt = 0usize;
            {
                let mut st = state.store.lock().unwrap();
                if let Some(flows) = res.get("flows").and_then(Value::as_array) {
                    for f in flows.iter().take(60) {
                        let text = f.get("text").and_then(Value::as_str).unwrap_or("").trim();
                        if text.is_empty() || store::looks_secret(text) {
                            continue;
                        }
                        let title = f.get("title").and_then(Value::as_str).unwrap_or("").trim();
                        let is_plan = f.get("kind").and_then(Value::as_str) == Some("plan")
                            || f.get("mode").and_then(Value::as_str) == Some("plan");
                        let raw_status = f.get("status").and_then(Value::as_str).unwrap_or("open");
                        let mapped_status = if raw_status == "dropped" { "cancelled" } else { raw_status };
                        let steps: Vec<String> = f.get("steps").and_then(Value::as_array)
                            .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
                            .unwrap_or_default();
                        let pc_updated = f.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
                        if is_plan && !title.is_empty() {
                            if let Some(existing) = st.data.flows.iter_mut().find(|x| x.mode == "plan" && x.title.eq_ignore_ascii_case(title)) {
                                if pc_updated > existing.updated_at {
                                    existing.status = mapped_status.to_string();
                                    if !steps.is_empty() { existing.steps = steps; }
                                    existing.updated_at = pc_updated;
                                }
                                continue;
                            }
                        } else if st.data.flows.iter().any(|x| x.text == text) {
                            continue;
                        }
                        let wf = f.get("workflowSteps").cloned().filter(|v| v.is_array());
                        st.data.flows.insert(0, store::FlowItem {
                            id: store::uid(if is_plan { "pl" } else { "fl" }),
                            title: if title.is_empty() { text.chars().take(48).collect() } else { title.to_string() },
                            text: text.to_string(),
                            status: mapped_status.to_string(),
                            steps,
                            workflow_steps: wf,
                            mode: if is_plan { "plan".into() } else { "pc-sync".into() },
                            created_at: store::now_ms(),
                            updated_at: if pc_updated > 0 { pc_updated } else { store::now_ms() },
                        });
                        added_flows += 1;
                    }
                }
                if let Some(facts) = res.get("facts").and_then(Value::as_array) {
                    for f in facts.iter().take(60) {
                        let text = f.get("text").and_then(Value::as_str).unwrap_or("").trim();
                        if text.is_empty() || store::looks_secret(text) || st.data.facts.iter().any(|x| x.text.eq_ignore_ascii_case(text)) {
                            continue;
                        }
                        st.data.facts.insert(0, store::FactItem { id: store::uid("fc"), text: text.to_string(), created_at: store::now_ms() });
                        added_facts += 1;
                    }
                }
                if let Some(rems) = res.get("commitments").and_then(Value::as_array) {
                    for r in rems.iter().take(40) {
                        let text = r.get("text").and_then(Value::as_str).unwrap_or("").trim();
                        if text.is_empty() || store::looks_secret(text) || st.data.commitments.iter().any(|x| x.text.eq_ignore_ascii_case(text)) {
                            continue;
                        }
                        st.data.commitments.insert(0, store::CommitmentItem {
                            id: store::uid("rm"), text: text.to_string(),
                            due: r.get("due").and_then(Value::as_str).unwrap_or("").to_string(),
                            status: r.get("status").and_then(Value::as_str).unwrap_or("open").to_string(),
                            repeat: r.get("repeat").and_then(Value::as_str).unwrap_or("").to_string(),
                            created_at: store::now_ms(), updated_at: store::now_ms(),
                        });
                        added_rems += 1;
                    }
                }
                if let Some(snips) = res.get("snippets").and_then(Value::as_array) {
                    for s in snips.iter().take(40) {
                        let title = s.get("title").and_then(Value::as_str).unwrap_or("").trim();
                        let text = s.get("text").and_then(Value::as_str).unwrap_or("").trim();
                        if title.is_empty() || text.is_empty() || store::looks_secret(title) || store::looks_secret(text) || st.data.snippets.iter().any(|x| x.title.eq_ignore_ascii_case(title)) {
                            continue;
                        }
                        st.data.snippets.insert(0, store::SnippetItem { id: store::uid("sn"), title: title.to_string(), text: text.to_string(), tags: Vec::new(), updated_at: store::now_ms() });
                        added_snips += 1;
                    }
                }
                if let Some(moms) = res.get("moments").and_then(Value::as_array) {
                    for m in moms.iter().take(40) {
                        let title = m.get("title").and_then(Value::as_str).unwrap_or("").trim();
                        if title.is_empty() || st.data.moments.iter().any(|x| x.title.eq_ignore_ascii_case(title)) {
                            continue;
                        }
                        st.data.moments.insert(0, store::MomentItem {
                            id: store::uid("mm"), title: title.to_string(),
                            note: m.get("note").and_then(Value::as_str).unwrap_or("").to_string(),
                            tags: Vec::new(), created_at: store::now_ms(),
                        });
                        added_moms += 1;
                    }
                }
                if let Some(timers) = res.get("timers").and_then(Value::as_array) {
                    let now = store::now_ms();
                    for t in timers.iter().take(20) {
                        let id = t.get("id").and_then(Value::as_str).unwrap_or("").trim();
                        let label = t.get("label").and_then(Value::as_str).unwrap_or("Timer").trim();
                        let status = t.get("status").and_then(Value::as_str).unwrap_or("running");
                        if id.is_empty() || (status != "running" && status != "paused") {
                            continue;
                        }
                        let rem = t.get("remainingMs").and_then(Value::as_i64).unwrap_or(0).max(0);
                        let ends_at = t.get("endsAt").and_then(Value::as_i64).unwrap_or(now + rem);
                        if status == "running" && ends_at <= now {
                            continue;
                        }
                        let dur = t.get("totalMs").and_then(Value::as_i64).unwrap_or(rem).max(rem);
                        if let Some(existing) = st.data.timers.iter_mut().find(|x| x.id == id) {
                            existing.label = label.to_string();
                            existing.remaining_ms = rem;
                            existing.ends_at = ends_at;
                            existing.status = status.to_string();
                        } else if !st.data.timers.iter().any(|x| x.status != "done" && x.label.eq_ignore_ascii_case(label)) {
                            st.data.timers.push(store::TimerItem {
                                id: id.to_string(),
                                label: label.to_string(),
                                duration_ms: dur,
                                remaining_ms: rem,
                                ends_at,
                                status: status.to_string(),
                                created_at: now,
                            });
                            added_timers += 1;
                        }
                    }
                }
                if let Some(routines) = res.get("routines").and_then(Value::as_array) {
                    st.data.routines = routines.iter().take(30).map(|r| store::RoutineItem {
                        id: r.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                        title: r.get("title").and_then(Value::as_str).unwrap_or("").to_string(),
                        brief: r.get("brief").and_then(Value::as_str).unwrap_or("").to_string(),
                        agent_type: r.get("type").and_then(Value::as_str).unwrap_or("researcher").to_string(),
                        repeat: r.get("repeat").and_then(Value::as_str).unwrap_or("").to_string(),
                        next: r.get("next").and_then(Value::as_str).unwrap_or("").to_string(),
                        last: r.get("last").and_then(Value::as_str).unwrap_or("").to_string(),
                        paused: r.get("paused").and_then(Value::as_bool).unwrap_or(false),
                    }).collect();
                    routines_cnt = st.data.routines.len();
                }
                if let Some(agents) = res.get("agents").and_then(Value::as_array) {
                    st.data.pc_agents = agents.iter().take(12).cloned().collect();
                }
                let _ = st.save();
            }
            json!({"ok":true,"output":format!("Synced two-way: pushed {pushed} -> PC; added {added_flows} flows, {added_facts} facts, {added_rems} reminders, {added_snips} snippets, {added_moms} moments, {added_timers} timers; {routines_cnt} shared routines.")})
        }
        Err(e) => json!({"ok":false,"output":e}),
    };
    ret_str(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeBridgeListTools(
    mut env: JNIEnv,
    _cls: JClass,
    base_url: JString,
    token: JString,
) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "{\"ok\":false,\"output\":\"Core not ready\"}") };
    let base = jstr(&mut env, &base_url);
    let tok = jstr(&mut env, &token);
    let client = state.bridge.clone();
    let out = match state.rt.block_on(client.get_json(&base, &tok, "/tools")) {
        Ok(v) => {
            let list = v.get("tools").and_then(Value::as_array).map(|arr| {
                arr.iter().map(|t| format!("{}: {}", t.get("name").and_then(Value::as_str).unwrap_or(""), t.get("description").and_then(Value::as_str).unwrap_or("").chars().take(90).collect::<String>())).collect::<Vec<_>>().join("\n")
            }).unwrap_or_default();
            json!({"ok":true,"output":if list.is_empty() { "No PC tools listed.".into() } else { list }})
        }
        Err(e) => json!({"ok":false,"output":e}),
    };
    ret_str(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeBridgeCallTool(
    mut env: JNIEnv,
    _cls: JClass,
    base_url: JString,
    token: JString,
    name: JString,
    args_json: JString,
) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "{\"ok\":false,\"output\":\"Core not ready\"}") };
    let base = jstr(&mut env, &base_url);
    let tok = jstr(&mut env, &token);
    let tname = jstr(&mut env, &name);
    let raw_args = jstr(&mut env, &args_json);
    let targs: Value = serde_json::from_str(&raw_args).unwrap_or_else(|_| json!({}));
    let client = state.bridge.clone();
    let out = match state.rt.block_on(client.post_json(&base, &tok, "/tool", &json!({ "name": tname, "args": targs }))) {
        Ok(v) => {
            let txt = v.get("output").and_then(Value::as_str).unwrap_or("Done").to_string();
            let mut st = state.store.lock().unwrap();
            st.log_timeline("pc", &tname, &txt, true, 0);
            let _ = st.save();
            json!({"ok":true,"output":txt})
        }
        Err(e) => json!({"ok":false,"output":e}),
    };
    ret_str(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeBridgeAgent(
    mut env: JNIEnv,
    _cls: JClass,
    base_url: JString,
    token: JString,
    body_json: JString,
) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "{\"ok\":false,\"output\":\"Core not ready\"}") };
    let base = jstr(&mut env, &base_url);
    let tok = jstr(&mut env, &token);
    let body: Value = serde_json::from_str(&jstr(&mut env, &body_json)).unwrap_or_else(|_| json!({}));
    let client = state.bridge.clone();
    let out = match state.rt.block_on(client.post_json(&base, &tok, "/agent", &body)) {
        Ok(v) => {
            let txt = v.get("output").and_then(Value::as_str).unwrap_or("OK").to_string();
            let mut st = state.store.lock().unwrap();
            st.log_timeline("pc", "pc_agent", &txt, true, 0);
            let _ = st.save();
            json!({"ok":true,"output":txt})
        }
        Err(e) => json!({"ok":false,"output":e}),
    };
    ret_str(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeWebSearch(
    mut env: JNIEnv,
    _cls: JClass,
    query: JString,
    url: JString,
    limit: jint,
) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "{\"ok\":false,\"output\":\"Core not ready\"}") };
    let q = jstr(&mut env, &query);
    let u = jstr(&mut env, &url);
    let cap = limit.clamp(1, 8) as usize;
    let res = state.rt.block_on(async move {
        if !u.trim().is_empty() { web::web_fetch(&u).await } else { web::web_search(&q, cap).await }
    });
    let out = match res {
        Ok(o) => json!({"ok":true,"output":o}),
        Err(e) => json!({"ok":false,"output":e}),
    };
    ret_str(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeBridgeRoutine(
    mut env: JNIEnv,
    _cls: JClass,
    base_url: JString,
    token: JString,
    body_json: JString,
) -> jstring {
    let Some(state) = CORE.get() else { return ret_str(&mut env, "{\"ok\":false,\"output\":\"Core not ready\"}") };
    let base = jstr(&mut env, &base_url);
    let tok = jstr(&mut env, &token);
    let body: Value = serde_json::from_str(&jstr(&mut env, &body_json)).unwrap_or_else(|_| json!({}));
    let client = state.bridge.clone();
    let out = match state.rt.block_on(client.post_json(&base, &tok, "/routine", &body)) {
        Ok(v) => {
            let txt = v.get("output").and_then(Value::as_str).unwrap_or("OK").to_string();
            let mut st = state.store.lock().unwrap();
            st.log_timeline("pc", "pc_routine", &txt, true, 0);
            let _ = st.save();
            json!({"ok":true,"output":txt})
        }
        Err(e) => json!({"ok":false,"output":e}),
    };
    ret_str(&mut env, &out.to_string())
}
