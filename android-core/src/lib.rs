pub mod bridge;
pub mod config;
pub mod live;
pub mod matching;
pub mod prompt;
pub mod store;
pub mod tools;
pub mod wake;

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
    wake: Arc<Mutex<wake::WakeWord>>,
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
        CoreState {
            rt,
            store: Arc::new(Mutex::new(st)),
            meter: Arc::new(Mutex::new(LiveMeter::default())),
            live_tx: Arc::new(Mutex::new(None)),
            bridge: BridgeClient::new(),
            callback: Arc::new(Mutex::new(None)),
            wake: Arc::new(Mutex::new(wake::WakeWord::default())),
        }
    });
    *state.callback.lock().unwrap() = Some((vm, global));
    1
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeVersion(
    mut env: JNIEnv,
    _cls: JClass,
) -> jstring {
    ret_str(&mut env, VERSION)
}

#[no_mangle]
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeGetSnapshot(
    mut env: JNIEnv,
    _cls: JClass,
) -> jstring {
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
        emit_to_kotlin(state, "error", &json!({"reason":"key","message":"Add your Gemini API key on Model first."}));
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
            // Try pure Rust local tool first; otherwise dispatch straight to Kotlin OS layer.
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
        LiveEvent::Error { reason, message, retry_ms } => {
            *core_ref.live_tx.lock().unwrap() = None;
            emit_to_kotlin(core_ref, "error", &json!({"reason":reason,"message":message,"retryMs":retry_ms}));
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

/// Zero-copy direct ByteBuffer mic PCM entrypoint (no Base64 JSON across JNI!).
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
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeSendLiveText(
    mut env: JNIEnv,
    _cls: JClass,
    text: JString,
) {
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
pub extern "system" fn Java_com_hugol_jarvisphone_JarvisCoreBridge_nativeHangUp(
    _env: JNIEnv,
    _cls: JClass,
) {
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
