// Jarvis on the phone: a standalone Gemini Live voice client (no PC needed) that can also see and control
// the phone itself. Mic audio goes in as 16 kHz PCM, Jarvis's voice comes back as 24 kHz PCM, and the server's
// own voice activity decides turns and cut-ins. Optional camera/screen frames go in as realtime video (~1 fps);
// with proactive video on, Gemini 4 Live may speak up on what it sees. Phone tools (open apps, read the screen,
// tap, type, swipe, clipboard, battery, notifications) run through the native JarvisDevice plugin
// (accessibility service + MediaProjection) when the user has switched control on. Sessions resume through
// resumption handles like the desktop app, and a goAway or drop reconnects on the last good handle.
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { GoogleGenAI, Modality } from '@google/genai';

const Device = registerPlugin('JarvisDevice');
const native = Capacitor.isNativePlatform();
const $ = (id) => document.getElementById(id);
const els = { key: $('key'), remember: $('remember'), model: $('model'), voice: $('voice'), voiceid: $('voiceid'), thinking: $('thinking'), lang: $('lang'), camera: $('camera'), screen: $('screen'), proactive: $('proactive'), connect: $('connect'), hangup: $('hangup'), status: $('status'), orb: $('orb'), log: $('log'), text: $('text'), textform: $('textform'), cam: $('cam'), notes: $('notes'), notessave: $('notessave'), notesstate: $('notesstate'), accbtn: $('accbtn'), notifbtn: $('notifbtn'), accstate: $('accstate'), nativebtns: $('nativebtns'), screenrow: $('screenrow') };

const IN_RATE = 16000, OUT_RATE = 24000, RETRIES = 3;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const pcm16 = (floats) => { const b = new Uint8Array(floats.length * 2), v = new DataView(b.buffer); floats.forEach((x, i) => v.setInt16(i * 2, Math.max(-1, Math.min(1, x)) * 0x7fff, true)); return b; };
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };
const reasonFor = (text) => {
  const s = String(text ?? '');
  if (/api[ _-]?key|permission[ _-]?denied|unauthori[sz]ed|response: 40[13]\b/i.test(s)) return 'key';
  if (/quota|resource[ _-]?exhausted|rate[ -]?limit/i.test(s)) return 'quota';
  return null;
};

// ---- phone tools (declared to Gemini Live; executed here through the native plugin) ----
const str = { type: 'string' }, num = { type: 'number' };
const fn = (name, description, properties, required = []) => ({ name, description, parametersJsonSchema: { type: 'object', properties, required } });
const PHONE_TOOLS = [
  fn('phone_list_apps', 'List the apps installed on this phone (name and package). Use it to find a package before opening an app.', {}),
  fn('phone_open_app', 'Open an app on this phone by package name (from phone_list_apps), or by its app name.', { package: str, name: str }),
  fn('phone_read_screen', 'Read the text and labels visible on the current phone screen (accessibility tree). Use it to see exactly what is on screen, e.g. a question or a form.', {}),
  fn('phone_tap_text', 'Tap the on-screen control whose visible label contains the given text. Preferred way to tap buttons, options and links.', { text: str }, ['text']),
  fn('phone_type', 'Type text into the focused or first text field on screen (replaces its contents). Read the screen first if unsure a field is focused.', { text: str }, ['text']),
  fn('phone_tap_position', 'Tap at a position on the screen, coordinates 0-1000 across (x) and down (y). Last resort when no label matches.', { x: num, y: num }, ['x', 'y']),
  fn('phone_swipe', 'Swipe from (x1,y1) to (x2,y2), coordinates 0-1000. For scrolling a list or page.', { x1: num, y1: num, x2: num, y2: num, durationMs: num }),
  fn('phone_key', 'Press a system key: back, home, or recents.', { key: { type: 'string', enum: ['back', 'home', 'recents'] } }, ['key']),
  fn('phone_screenshot', 'Take a picture of the phone screen and look at it yourself (it is sent into this call as an image).', {}),
  fn('phone_clipboard', 'Read the clipboard (action get) or replace it (action set with text).', { action: { type: 'string', enum: ['get', 'set'] }, text: str }, ['action']),
  fn('phone_battery', 'Battery percentage and whether it is charging.', {}),
  fn('phone_notifications', 'Current notifications on the phone (app, title, text). Needs notification access granted by the user.', {}),
];

async function execPhoneTool(name, args) {
  switch (name) {
    case 'phone_list_apps': { const r = await Device.listApps(); return (r.apps || []).map((a) => `${a.name} (${a.package})`).join('\n').slice(0, 6000) || 'No launchable apps found.'; }
    case 'phone_open_app': {
      let pkg = args.package;
      if (!pkg && args.name) { const r = await Device.listApps(); const hit = (r.apps || []).find((a) => a.name.toLowerCase() === String(args.name).toLowerCase()) || (r.apps || []).find((a) => a.name.toLowerCase().includes(String(args.name).toLowerCase())); pkg = hit?.package; if (!pkg) throw new Error(`No app matching ${args.name}`); }
      if (!pkg) throw new Error('phone_open_app needs package or name');
      await Device.openApp({ packageName: pkg }); return `Opened ${pkg}`;
    }
    case 'phone_read_screen': { const r = await Device.readScreen(); return clip(r.text || '(no readable text on this screen)', 6000); }
    case 'phone_tap_text': await Device.tapText({ text: args.text }); return `Tapped “${args.text}”.`;
    case 'phone_type': await Device.typeText({ text: args.text ?? '' }); return 'Typed.';
    case 'phone_tap_position': await Device.tapPosition({ x: args.x, y: args.y }); return `Tapped at ${args.x},${args.y}.`;
    case 'phone_swipe': await Device.swipe({ x1: args.x1, y1: args.y1, x2: args.x2, y2: args.y2, durationMs: args.durationMs }); return 'Swiped.';
    case 'phone_key': await Device.key({ key: args.key }); return `Pressed ${args.key}.`;
    case 'phone_screenshot': { const f = await Device.grabFrame(); pushFrame(f.data, f.mimeType); return `Screen image sent to you (${f.width}x${f.height}); look at it now.`; }
    case 'phone_clipboard': {
      if (args.action === 'set') { await Device.clipboardSet({ text: args.text ?? '' }); return 'Copied to the clipboard.'; }
      const r = await Device.clipboardGet(); return `Clipboard: ${clip(r.text || '(empty)', 2000)}`;
    }
    case 'phone_battery': { const r = await Device.battery(); return `Battery ${r.percent}%${r.charging ? ', charging' : ''}.`; }
    case 'phone_notifications': {
      const r = await Device.notifications();
      if (!r.enabled) return 'Notification access is off. The user can turn it on with the Notification access button / Android Settings.';
      return (r.items || []).length ? r.items.map((n) => `[${n.app}] ${n.title}: ${n.text}`).join('\n').slice(0, 4000) : 'No current notifications.';
    }
    default: throw new Error(`Unknown tool ${name}`);
  }
}

let ai = null, session = null, gen = 0, handle = null, tries = 0, stopped = true;
let inCtx = null, outCtx = null, micStream = null, micNode = null, camStream = null, frameTimer = null;
let screenTimer = null, heardEl = null, saidEl = null, notesText = '';
let sources = new Set(), nextPlayAt = 0;

const setStatus = (t, mode = '') => { els.status.textContent = t; els.orb.className = mode; };
const addLine = (who, text) => {
  const p = document.createElement('p'); p.className = who;
  p.innerHTML = `<b>${who === 'me' ? 'You' : who === 'jarvis' ? 'Jarvis' : 'Thinking'}</b>`;
  p.append(document.createTextNode(text));
  els.log.append(p); els.log.scrollTop = els.log.scrollHeight;
  return p;
};
const setLine = (el, who, text) => { if (!el) return addLine(who, text); el.lastChild.textContent = text; els.log.scrollTop = els.log.scrollHeight; return el; };
const visionOn = () => els.camera.checked || els.screen.checked;
const pushFrame = (data, mimeType) => { try { session?.sendRealtimeInput({ video: { data, mimeType } }); } catch {} };

function stopPlayback() { for (const s of sources) { try { s.stop(); } catch {} } sources.clear(); nextPlayAt = 0; }
function play(pcmB64) {
  const bytes = unb64(pcmB64), n = bytes.length / 2, buf = outCtx.createBuffer(1, n, OUT_RATE), ch = buf.getChannelData(0), v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < n; i++) ch[i] = v.getInt16(i * 2, true) / 0x7fff;
  const src = outCtx.createBufferSource(); src.buffer = buf; src.connect(outCtx.destination);
  const at = Math.max(outCtx.currentTime, nextPlayAt);
  src.start(at); nextPlayAt = at + buf.duration;
  sources.add(src);
  src.onended = () => sources.delete(src);
}

function config() {
  const model = els.model.value, translate = model === 'gemini-4-live-translate';
  const voice = els.voiceid.value.trim() || els.voice.value;
  const base = {
    responseModalities: [Modality.AUDIO],
    speechConfig: { voiceConfig: /^voice(?:key)?_/i.test(voice) ? { voice } : { prebuiltVoiceConfig: { voiceName: voice } } },
    inputAudioTranscription: {}, outputAudioTranscription: {},
  };
  if (translate) return { ...base, translationConfig: { targetLanguageCode: (els.lang.value.trim() || 'es'), echoTargetLanguage: false } };
  const level = els.thinking.value;
  const phoneGuide = ' You can control this phone with tools: open apps, read the screen text, tap controls by their label, type into fields, swipe, press back/home, use the clipboard, check battery and notifications, and take a screenshot to see the screen yourself. Read the screen before tapping or typing when unsure. If a tool says accessibility is off, briefly tell the user to enable Jarvis control in Android Settings → Accessibility.';
  return {
    ...base,
    tools: [{ functionDeclarations: PHONE_TOOLS }],
    systemInstruction: 'You are Jarvis, a helpful voice assistant running on the user phone. Talk naturally in short spoken sentences, in the language they speak. You can see the camera/screen when frames are sent.' + phoneGuide +
      (els.proactive.checked && visionOn()
        ? ' Proactive video is on: you may briefly mention something useful you notice changing on camera/screen without being asked, but stay quiet for minor or unchanged scenes.'
        : ' Answer what they ask; do not speak unless they address you or ask a question.') +
      (notesText ? '\nNotes the user wrote for you on this phone (their second brain):\n' + notesText.slice(0, 4000) : ''),
    contextWindowCompression: { slidingWindow: {} },
    sessionResumption: handle ? { handle } : {},
    realtimeInputConfig: {
      automaticActivityDetection: { disabled: false },
      ...(model === 'gemini-4-live' ? { turnCoverage: 'TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO' } : {}),
    },
    ...(level && level !== 'minimal' ? { thinkingConfig: { thinkingLevel: level, includeThoughts: true } } : {}),
    ...(els.proactive.checked && visionOn() && model === 'gemini-4-live'
      ? { mediaResolution: 'MEDIA_RESOLUTION_HIGH', proactivity: { proactiveAudio: true, proactiveVideo: true } } : {}),
  };
}

async function runTools(calls) {
  setStatus('Working…', 'thinking');
  const responses = [];
  for (const fc of calls) {
    let output;
    try { output = await execPhoneTool(fc.name, fc.args || {}); }
    catch (e) { output = `Error: ${e?.message || e}`; }
    responses.push({ id: fc.id, name: fc.name, response: { output: String(output).slice(0, 6000) } });
  }
  try { session?.sendToolResponse({ functionResponses: responses }); } catch {}
}

function onMessage(m) {
  tries = 0;
  if (m.toolCall?.functionCalls?.length) { runTools(m.toolCall.functionCalls); }
  const c = m.serverContent;
  if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) handle = m.sessionResumptionUpdate.newHandle;
  if (m.goAway) { open(true); return; }
  if (c?.interrupted) { stopPlayback(); saidEl = null; setStatus('Listening…', 'listening'); }
  if (c?.interimInputTranscription?.text) heardEl = setLine(heardEl, 'me', (heardEl?.dataset?.done || '') + c.interimInputTranscription.text);
  if (c?.inputTranscription?.text) { const el = heardEl || addLine('me', ''); el.dataset.done = (el.dataset.done || '') + c.inputTranscription.text; setLine(el, 'me', el.dataset.done); heardEl = el; }
  for (const p of c?.modelTurn?.parts ?? []) {
    if (p.thought && p.text) { addLine('thought', p.text); continue; }
    const d = p.inlineData;
    if (d?.data && /^audio\//.test(d.mimeType ?? '')) { play(d.data); setStatus('Jarvis is speaking…', 'speaking'); }
  }
  if (c?.outputTranscription?.text) { const el = saidEl || addLine('jarvis', ''); el.dataset.done = (el.dataset.done || '') + c.outputTranscription.text; setLine(el, 'jarvis', el.dataset.done); saidEl = el; }
  if (c?.turnComplete || m.interactionStatus === 'IDLE' || c?.interactionStatus === 'IDLE') {
    heardEl = saidEl = null;
    if (m.interactionStatus === 'IN_PROGRESS' || c?.interactionStatus === 'IN_PROGRESS') setStatus('Thinking…', 'thinking');
    else setStatus('Listening…', 'listening');
  } else if (m.interactionStatus === 'IN_PROGRESS' || c?.interactionStatus === 'IN_PROGRESS') setStatus('Thinking…', 'thinking');
  else if (c?.modelTurn?.parts?.length || c?.outputTranscription?.text) setStatus('Thinking…', 'thinking');
}

async function startMic() {
  micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  inCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: IN_RATE });
  await inCtx.resume();
  const src = inCtx.createMediaStreamSource(micStream);
  micNode = inCtx.createScriptProcessor(4096, 1, 1);
  src.connect(micNode); micNode.connect(inCtx.destination);
  micNode.onaudioprocess = (e) => { if (!stopped && session) session.sendRealtimeInput({ audio: { data: b64(pcm16(e.inputBuffer.getChannelData(0))), mimeType: `audio/pcm;rate=${IN_RATE}` } }); };
}

async function startCamera() {
  camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 640 } }, audio: false });
  els.cam.srcObject = camStream; els.cam.hidden = false;
  await els.cam.play().catch(() => {});
  const cv = document.createElement('canvas');
  frameTimer = setInterval(async () => {
    if (stopped || !session || els.cam.readyState < 2) return;
    cv.width = els.cam.videoWidth || 640; cv.height = els.cam.videoHeight || 480;
    cv.getContext('2d').drawImage(els.cam, 0, 0, cv.width, cv.height);
    const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.7));
    if (blob && session) pushFrame(b64(new Uint8Array(await blob.arrayBuffer())), 'image/jpeg');
  }, 1000);
}

function stopScreen() {
  clearInterval(screenTimer); screenTimer = null;
  if (native) Device.stopScreenCapture().catch(() => {});
}

async function startScreen() {
  await Device.requestScreenCapture();
  screenTimer = setInterval(async () => {
    if (!session) return;
    try { const f = await Device.grabFrame(); pushFrame(f.data, f.mimeType); } catch {}
  }, 1000);
}

function teardownMedia() {
  micStream?.getTracks().forEach((t) => t.stop()); micStream = null;
  try { micNode?.disconnect(); } catch {}
  camStream?.getTracks().forEach((t) => t.stop()); camStream = null;
  clearInterval(frameTimer); frameTimer = null;
  stopScreen();
  stopPlayback();
}

function fail(reason, message) {
  hangUp();
  setStatus(reason === 'key' ? 'That key was refused — check the Gemini API key and try again.'
    : reason === 'quota' ? 'Gemini quota used up for now. Wait a bit, then reconnect.'
    : `Call ended: ${message || reason}`);
}

async function open(resuming) {
  if (resuming && ++tries > RETRIES) return fail('dropped', 'The call kept dropping');
  const g = ++gen, old = session;
  session = null;
  try { old?.close(); } catch {}
  if (resuming) { await delay(250 * tries); if (g !== gen || stopped) return; }
  if (!resuming) setStatus('Connecting…');
  const key = els.key.value.trim();
  if (!key) return fail('key', 'No Gemini key');
  ai ||= new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1beta' } });
  try {
    let ready = false;
    const s = await ai.live.connect({
      model: els.model.value, config: config(),
      callbacks: {
        onopen: () => {},
        onmessage: (m) => { if (g === gen && !stopped) onMessage(m); },
        onerror: () => {},
        onclose: (e) => {
          if (!ready || g !== gen || stopped) return;
          const why = reasonFor(e?.reason);
          if (why) return fail(why, e.reason);
          if (!handle) return fail('dropped', e?.reason || 'The call closed');
          open(true);
        },
      },
    });
    if (g !== gen || stopped) { try { s.close(); } catch {} return; }
    session = s; ready = true;
    setStatus('Listening…', 'listening');
  } catch (err) {
    if (g !== gen || stopped) return;
    const message = err?.message ?? String(err);
    if (resuming && handle && /session (?:was )?(?:not found|expired)|sessionresumption.*(?:invalid|expired)/i.test(message)) { handle = null; tries = 0; return open(false); }
    fail(reasonFor(message) ?? 'network', message);
  }
}

function hangUp() {
  stopped = true; gen++; handle = null; tries = 0;
  try { session?.close(); } catch {}
  session = null;
  teardownMedia();
  els.screen.checked = false;
  els.connect.disabled = false; els.hangup.disabled = true;
  setStatus('Not connected.');
}

els.connect.onclick = async () => {
  const key = els.key.value.trim();
  if (!key) { setStatus('Add your Gemini API key first.'); els.key.focus(); return; }
  if (els.remember.checked) localStorage.setItem('jarvis-phone-key', key); else localStorage.removeItem('jarvis-phone-key');
  if (native) {
    try {
      const st = await Device.ensureMediaPermissions({ camera: els.camera.checked });
      if (!st.microphone) { setStatus('Microphone permission was denied. Allow it in Android Settings → Apps → Jarvis → Permissions.'); return; }
    } catch (e) { setStatus(`Permission error: ${e?.message || e}`); return; }
  }
  ai = null; handle = null; tries = 0; stopped = false;
  els.connect.disabled = true; els.hangup.disabled = false;
  outCtx ||= new (window.AudioContext || window.webkitAudioContext)({ sampleRate: OUT_RATE });
  await outCtx.resume().catch(() => {});
  try { await startMic(); } catch { fail('dropped', 'Microphone permission is needed. Allow it, then reconnect.'); return; }
  if (els.camera.checked) { try { await startCamera(); } catch { setStatus('Camera unavailable; voice still works. Listening…', 'listening'); } }
  await open(false);
};
els.hangup.onclick = hangUp;
els.textform.onsubmit = (e) => {
  e.preventDefault();
  const text = els.text.value.trim(); if (!text || !session) return;
  addLine('me', text); els.text.value = '';
  session.sendClientContent({ turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true });
};
els.screen.onchange = async (e) => {
  if (!e.target.checked) { stopScreen(); return; }
  try { await startScreen(); }
  catch (err) { e.target.checked = false; setStatus(`Screen sharing not started: ${err?.message || err}`); }
};
els.accbtn.onclick = () => { Device.openAccessibilitySettings().catch(() => {}); };
els.notifbtn.onclick = () => { Device.openNotificationSettings().catch(() => {}); };
els.notessave.onclick = async () => {
  notesText = els.notes.value;
  try { await Filesystem.writeFile({ path: 'jarvis-notes.txt', data: notesText, directory: Directory.Data, encoding: Encoding.UTF8 }); els.notesstate.textContent = 'Saved — Jarvis reads these on the next connect.'; }
  catch (e) { els.notesstate.textContent = `Could not save: ${e?.message || e}`; }
};

async function refreshAccState() {
  if (!native) return;
  try { const st = await Device.accessibilityStatus(); els.accstate.textContent = st.enabled ? 'Control is ON: Jarvis can tap, type and read the screen when you ask it to.' : 'Control (accessibility) is OFF. Tap Enable control, then Android Settings → Accessibility → Jarvis control → on.'; } catch {}
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshAccState(); });

if (!native) { els.nativebtns.style.display = 'none'; els.screen.disabled = true; els.screenrow.title = 'Phone screen sharing needs the Jarvis Android app (not the browser)'; els.accstate.textContent = 'You are in the browser edition: voice and camera work here; phone control and screen sharing need the Android app.'; }
else refreshAccState();

try { const r = await Filesystem.readFile({ path: 'jarvis-notes.txt', directory: Directory.Data, encoding: Encoding.UTF8 }); notesText = typeof r.data === 'string' ? r.data : ''; els.notes.value = notesText; if (notesText) els.notesstate.textContent = 'Notes loaded.'; } catch {}
const saved = localStorage.getItem('jarvis-phone-key');
if (saved) { els.key.value = saved; els.remember.checked = true; }
