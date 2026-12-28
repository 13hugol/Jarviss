// Unified tool declarations and executor for Android + shared PC backend + deep device/ADB-level controls.
// Works identically across Gemini 4 Live (BidiGenerateContent), Gemini Live 1 / Duplex 1 (Live Interactions),
// and Classic Gemini generateContent chat.
import { formatRemaining, looksSecret } from './features.js';

const str = { type: 'string' };
const num = { type: 'number' };
const bool = { type: 'boolean' };

const def = (name, description, properties = {}, required = [], { duplex = true } = {}) => ({
  name,
  description,
  parameters: { type: 'object', properties, required },
  duplex,
});

export const TOOL_DEFS = [
  // ---- Core phone hands (direct high-frequency tools + unified phone_act & atomic workflow) ----
  def('phone_open_app', 'Open an app by name or package.', { name: str, package: str }),
  def('phone_read_screen', 'Read indexed interactive controls with [x,y] coords and visible text.', { structured: bool }),
  def('phone_tap_text', 'Smart-tap a control by fuzzy text/hint/viewId (supports scrollToFind, role, occurrence).', { text: str, role: str, occurrence: num, scrollToFind: bool }, ['text']),
  def('phone_type', 'Type into target field (label/hint/index) or focused field; optional clear & enter.', { text: str, target: str, index: num, clear: bool, enter: bool }),
  def('phone_act', 'Other UI actions: tap_index{index}, tap_pos{x,y}, long_press{text,x,y}, scroll{direction}, swipe{x1,y1,x2,y2}, key{key}, wait_for{text,gone,timeoutMs}, list_apps, current_app.', {
    action: { type: 'string', enum: ['tap_index', 'tap_pos', 'long_press', 'scroll', 'swipe', 'key', 'wait_for', 'list_apps', 'current_app'] },
    index: num, text: str, x: num, y: num, x1: num, y1: num, x2: num, y2: num, durationMs: num,
    direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, key: str, gone: bool, timeoutMs: num,
  }, ['action']),
  def('phone_workflow', 'Run up to 25 steps atomically in ONE call (or replay/save via saved/saveAs). Actions: open_app, tap, long_press, type, scroll, swipe, key, wait, wait_for, assert_text, open_url, open_settings, read.', {
    steps: { type: 'array', items: { type: 'object' } }, saved: str, saveAs: str, stopOnError: bool, readAfter: bool,
  }),
  def('phone_screenshot', 'Capture current screen image to inspect visually.', {}),
  def('phone_alarm', 'Set an Android Clock alarm or timer (skipUi defaults true).', { type: { type: 'string', enum: ['alarm', 'timer'] }, hour: num, minute: num, minutes: num, seconds: num, label: str, skipUi: bool }, ['type']),
  def('phone_system', 'Hardware & telemetry: battery, volume, brightness, torch, network, overlay, clipboard, notifications, device_info, usage_stats, sensors, dumpsys, routine.', {
    action: { type: 'string', enum: ['battery', 'volume', 'brightness', 'torch', 'network', 'overlay', 'clipboard_get', 'clipboard_set', 'notifications', 'device_info', 'usage_stats', 'sensors', 'dumpsys', 'routine'] },
    mode: str, stream: str, value: num, command: str, on: bool, text: str, name: str, service: str, hours: num, subAction: str,
  }, ['action']),
  def('phone_intent', 'Intents: open_url{url}, open_settings{panel}, sms_draft{to,body}, dial{number}, calendar_add{title,description,location}, share{text}, web_search{query}.', {
    action: { type: 'string', enum: ['open_url', 'open_settings', 'sms_draft', 'dial', 'calendar_add', 'share', 'web_search'] },
    url: str, panel: str, to: str, body: str, number: str, title: str, description: str, location: str, text: str, query: str,
  }, ['action']),
  def('phone_setting', 'Read or update an allowlisted Android system/secure/global setting.', {
    action: { type: 'string', enum: ['get', 'set'] }, namespace: { type: 'string', enum: ['system', 'secure', 'global'] }, key: str, value: str,
  }, ['action', 'namespace', 'key'], { duplex: false }),
  def('pc_bridge', 'Control connected PC Jarvis: status, ask{text,interrupt}, messages{since}, stop, sync_flows.', {
    action: { type: 'string', enum: ['status', 'ask', 'messages', 'stop', 'sync_flows'] }, text: str, interrupt: bool, since: num,
  }, ['action']),

  // ---- Shared PC app-level features (consolidated for lean token budget) ----
  def('timer', 'Countdown timers: set, list, pause, resume, extend, cancel.', {
    action: { type: 'string', enum: ['set', 'list', 'pause', 'resume', 'extend', 'cancel'] }, id: str, duration: str, label: str,
  }, ['action']),
  def('snippet', 'Snippets vault: save, list, search, get, copy, delete.', {
    action: { type: 'string', enum: ['save', 'list', 'search', 'get', 'copy', 'delete'] }, id: str, title: str, text: str, query: str, tags: str,
  }, ['action']),
  def('undo', 'Undo the last saved note, snippet, flow deletion, or clipboard change.', {}),
  def('privacy_guard', 'Privacy Guard: status, enable, disable, add, remove.', {
    action: { type: 'string', enum: ['status', 'enable', 'disable', 'add', 'remove'] }, entry: str,
  }, ['action']),
  def('flows', 'Flows memory: add, search, list, update.', {
    action: { type: 'string', enum: ['add', 'search', 'list', 'update'] }, id: str, title: str, text: str, query: str, status: str, steps: str, note: str, addStep: str,
  }, ['action']),
  def('memory', 'Facts & reminders: remember_fact, forget_fact, add_reminder, list_reminders, update_reminder, snooze.', {
    action: { type: 'string', enum: ['remember_fact', 'forget_fact', 'add_reminder', 'list_reminders', 'update_reminder', 'snooze'] },
    id: str, text: str, query: str, due: str, repeat: str, status: str, minutes: num,
  }, ['action']),
  def('moments', 'Saved moments: save, search, list, forget.', {
    action: { type: 'string', enum: ['save', 'search', 'list', 'forget'] }, id: str, title: str, note: str, tags: str, query: str, capture: bool,
  }, ['action']),
  def('notes', 'Second brain notes: read, write, search, list.', {
    action: { type: 'string', enum: ['read', 'write', 'search', 'list'] }, query: str, title: str, body: str, tags: str,
  }, ['action']),
  def('self', 'Jarvis info & settings: status, configure{setting,value}, about.', {
    action: { type: 'string', enum: ['status', 'configure', 'about'] }, setting: str, value: str,
  }, ['action']),
];

export function liveDeclarations({ nonBlocking = true } = {}) {
  return [{
    functionDeclarations: TOOL_DEFS.map((t) => ({
      name: t.name,
      description: t.description.length > 160 ? t.description.slice(0, 159).trimEnd() + '…' : t.description,
      parametersJsonSchema: t.parameters,
      ...(nonBlocking ? { behavior: 'NON_BLOCKING' } : {}),
    })),
  }];
}

export function interactionsDeclarations({ lean = false, descLimit = 140 } = {}) {
  const list = lean ? TOOL_DEFS.filter((t) => t.duplex) : TOOL_DEFS;
  return list.map((t) => {
    const desc = t.description.length > descLimit ? t.description.slice(0, descLimit - 1).trimEnd() + '…' : t.description;
    return {
      type: 'function',
      name: t.name,
      description: desc,
      parameters: t.parameters,
    };
  });
}

const clip = (s, n = 6000) => { const x = String(s ?? ''); return x.length > n ? x.slice(0, n) + '…' : x; };

export function createToolExecutor({ Device, native, backend, pushFrame, getVersion, onSettingChange, getPcBridgeToken = () => '' }) {
  const callPcBridge = async (pathname, { method = 'GET', body = null } = {}) => {
    const base = String(backend.data().config.pcBridgeUrl || '').trim().replace(/\/+$/, '');
    const token = String(getPcBridgeToken() || '').trim();
    if (!base) throw new Error('Set your PC Bridge URL in Abilities → PC Remote Bridge first.');
    if (!token) throw new Error('Set your PC Bridge Bearer token in Abilities → PC Remote Bridge first.');
    if (!/^https?:\/\//i.test(base)) throw new Error('PC Bridge URL must start with http:// or https://');
    const res = await fetch(`${base}${pathname}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json?.error || `PC Bridge HTTP ${res.status}`);
    return json;
  };
  const copyClipboard = async (text) => {
    const clean = String(text ?? '');
    if (native) { await Device.clipboardSet({ text: clean }); return true; }
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(clean); return true; }
    return false;
  };

  const readClipboard = async () => {
    if (native) return (await Device.clipboardGet()).text || '';
    if (navigator.clipboard?.readText) return await navigator.clipboard.readText();
    return '';
  };

  const checkScreenPrivacy = async ({ light = false } = {}) => {
    if (!native || !backend.privacy.isEnabled()) return { blocked: false };
    try {
      const cur = await Device.currentApp();
      if (cur?.packageName || cur?.appLabel) {
        const hit = backend.privacy.isSensitive({ app: cur.appLabel || cur.packageName, title: `${cur.packageName} ${cur.className || ''}` });
        if (hit.blocked) return hit;
        if (light) return { blocked: false };
      }
      if (light) return { blocked: false };
      const st = await Device.accessibilityStatus();
      if (!st?.enabled) return { blocked: false };
      const r = await Device.readScreen();
      const firstLine = String(r?.text ?? '').split('\n')[0] || '';
      return backend.privacy.isSensitive({ app: firstLine, title: String(r?.text ?? '').slice(0, 240) });
    } catch { return { blocked: false }; }
  };

  const needNative = (what) => { if (!native) throw new Error(`${what} needs the Jarvis Android app.`); };

  async function execute(name, args = {}) {
    switch (name) {
      case 'phone_list_apps': {
        needNative('App list');
        const r = await Device.listApps();
        return (r.apps || []).map((a) => `${a.name} (${a.package})`).join('\n').slice(0, 6000) || 'No launchable apps found.';
      }
      case 'phone_open_app': {
        needNative('Opening apps');
        let pkg = typeof args.package === 'string' ? args.package.trim() : '';
        if (!pkg && args.name) {
          const q = String(args.name).trim().toLowerCase();
          const apps = (await Device.listApps()).apps || [];
          const hit = apps.find((a) => a.name.toLowerCase() === q) || apps.find((a) => a.name.toLowerCase().includes(q));
          pkg = hit?.package || '';
          if (!pkg) throw new Error(`No app matching ${args.name}.`);
        }
        if (!pkg) throw new Error('Provide package or name.');
        await Device.openApp({ packageName: pkg });
        backend.logActivity('did', `Opened ${pkg}`);
        return `Opened ${pkg}.`;
      }
      case 'phone_current_app': {
        needNative('Foreground app check');
        const r = await Device.currentApp();
        return r.appLabel || r.packageName ? `${r.appLabel} (${r.packageName})` : 'Enable Accessibility to detect foreground app.';
      }
      case 'phone_read_screen': {
        needNative('Reading screen');
        const guard = await checkScreenPrivacy();
        if (guard.blocked) return guard.reason;
        const r = args.structured === false ? await Device.readScreen() : await Device.readScreenStructured();
        return clip(r.text || '(no readable text on this screen)');
      }
      case 'phone_tap_index': {
        needNative('Tap by index');
        const r = await Device.tapIndex({ index: Math.round(Number(args.index)) });
        return r.detail || `Tapped #${args.index}.`;
      }
      case 'phone_tap_text': {
        needNative('Screen control');
        const r = await Device.tapText({
          text: args.text,
          ...(args.role ? { role: String(args.role) } : {}),
          ...(args.occurrence ? { occurrence: Math.round(Number(args.occurrence)) } : {}),
          scrollToFind: !!args.scrollToFind,
          ...(args.maxScrolls ? { maxScrolls: Math.round(Number(args.maxScrolls)) } : {}),
        });
        backend.logActivity('did', r.detail || `Tapped "${args.text}"`);
        return `${r.detail || `Tapped "${args.text}"`}${r.changed ? ' (screen changed)' : ''}`;
      }
      case 'phone_long_press': {
        needNative('Long press');
        const dur = args.durationMs ? { durationMs: Math.round(Number(args.durationMs)) } : {};
        if (args.text) { await Device.longPressText({ text: args.text, ...dur }); return `Long-pressed "${args.text}".`; }
        await Device.longPressPosition({ x: Number(args.x), y: Number(args.y), ...dur });
        return `Long-pressed at ${args.x},${args.y}.`;
      }
      case 'phone_type': {
        needNative('Typing into apps');
        if (args.clear && args.text == null) {
          await Device.clearText({ ...(args.target ? { target: String(args.target) } : {}), ...(args.index ? { index: Math.round(Number(args.index)) } : {}) });
          return 'Cleared field.';
        }
        const r = await Device.typeText({
          text: String(args.text ?? ''),
          ...(args.target ? { target: String(args.target) } : {}),
          ...(args.index ? { index: Math.round(Number(args.index)) } : {}),
          clear: !!args.clear,
          enter: !!args.enter,
        });
        backend.logActivity('did', 'Typed text in app');
        return r.detail || (args.enter ? 'Typed and pressed enter.' : 'Typed.');
      }
      case 'phone_wait_for': {
        needNative('Waiting for screen text');
        const r = await Device.waitForText({
          text: String(args.text || ''),
          gone: !!args.gone,
          timeoutMs: Number(args.timeoutMs) || 6000,
        });
        return r.detail || `Verified "${args.text}".`;
      }
      case 'phone_workflow': {
        needNative('Multi-step workflow');
        const guard = await checkScreenPrivacy();
        if (guard.blocked) return guard.reason;
        let steps = Array.isArray(args.steps) ? args.steps : null;
        if (!steps?.length && args.saved) {
          const q = String(args.saved).trim().toLowerCase();
          const saved = backend.data().flows.find((f) => Array.isArray(f.workflowSteps) && (f.id === args.saved || String(f.title || '').toLowerCase() === q || String(f.title || '').toLowerCase().includes(q)));
          if (!saved) throw new Error(`No saved workflow matching "${args.saved}".`);
          steps = saved.workflowSteps;
        }
        if (!steps?.length) throw new Error('phone_workflow needs steps (or saved workflow name).');
        const saveAs = typeof args.saveAs === 'string' ? args.saveAs.trim() : '';
        if (saveAs && looksSecret(JSON.stringify(steps))) throw new Error('Refused to save a workflow containing a secret.');
        const res = await Device.runWorkflow({
          steps,
          stopOnError: args.stopOnError !== false,
          readAfter: args.readAfter !== false,
        });
        if (saveAs && res.ok) {
          const labelList = steps.map((s) => `${s.action}${s.name || s.text || s.target || s.panel ? `(${s.name || s.text || s.target || s.panel})` : ''}`).join(' | ');
          const existing = backend.data().flows.find((f) => String(f.title || '').toLowerCase() === saveAs.toLowerCase());
          if (existing) {
            existing.workflowSteps = steps;
            existing.text = `Saved phone workflow: ${saveAs}`;
            existing.steps = steps.map((s) => `${s.action}${s.text || s.name || s.target ? ` ${s.text || s.name || s.target}` : ''}`);
            existing.updatedAt = Date.now();
            backend.commit();
          } else {
            const added = backend.flows.add({ title: saveAs, text: `Saved phone workflow: ${saveAs}`, status: 'done', steps: labelList, mode: 'workflow' });
            added.workflowSteps = steps;
            backend.commit();
          }
        }
        backend.logActivity('did', `Workflow ${res.completed}/${res.total} (${res.elapsedMs}ms)`);
        const lines = (res.results || []).map((r) => `${r.step}. ${r.action}: ${r.skipped ? 'skipped' : r.ok ? 'ok' : 'FAIL'} - ${r.detail} (${r.ms}ms)`);
        const head = res.ok
          ? `Workflow done (${res.completed}/${res.total} in ${res.elapsedMs}ms)${saveAs ? `, saved as "${saveAs}"` : ''}.`
          : `Workflow stopped at step ${res.failedStep}/${res.total} (${res.completed} ok, ${res.elapsedMs}ms).`;
        return clip(`${head}\n${lines.join('\n')}${res.screen ? `\n\nScreen now:\n${res.screen}` : ''}`, 6000);
      }
      case 'phone_tap_position': {
        needNative('Screen control');
        await Device.tapPosition({ x: Number(args.x), y: Number(args.y) });
        return `Tapped at ${args.x},${args.y}.`;
      }
      case 'phone_scroll': {
        needNative('Scrolling');
        await Device.scroll({ direction: args.direction });
        return `Scrolled ${args.direction}.`;
      }
      case 'phone_swipe': {
        needNative('Swipe');
        await Device.swipe({ x1: args.x1, y1: args.y1, x2: args.x2, y2: args.y2, durationMs: args.durationMs });
        return 'Swiped.';
      }
      case 'phone_key': {
        needNative('System keys');
        await Device.key({ key: args.key });
        return `Executed ${args.key}.`;
      }
      case 'phone_screenshot': {
        needNative('Phone screenshots');
        const guard = await checkScreenPrivacy();
        if (guard.blocked) return guard.reason;
        const f = await Device.grabFrame();
        pushFrame?.(f.data, f.mimeType);
        return `Screen image sent (${f.width}x${f.height}); inspect it now.`;
      }
      case 'phone_overlay': {
        needNative('Floating overlay');
        if (args.action === 'show') { await Device.startOverlay(); return 'Floating Jarvis overlay shown on screen.'; }
        if (args.action === 'hide') { await Device.stopOverlay(); return 'Floating Jarvis overlay hidden.'; }
        const st = await Device.overlayStatus();
        return `Overlay permitted: ${st.permitted}, active: ${st.active}.`;
      }
      case 'phone_clipboard': {
        if (args.action === 'set') {
          const prev = await readClipboard().catch(() => '');
          if (looksSecret(args.text)) throw new Error('Refused to place a secret or API key on the clipboard.');
          backend.pushUndo('clipboard', 'clipboard change', prev);
          await copyClipboard(args.text ?? '');
          return 'Copied to clipboard.';
        }
        return `Clipboard: ${clip((await readClipboard()) || '(empty)', 2000)}`;
      }
      case 'phone_battery': {
        needNative('Battery info');
        const r = await Device.battery();
        return r.percent >= 0 ? `Battery ${r.percent}%${r.charging ? ', charging' : ''}${r.tempC ? `, ${r.tempC}°C` : ''}.` : 'Battery level unavailable.';
      }
      case 'phone_notifications': {
        needNative('Notifications');
        const r = await Device.notifications();
        if (!r.enabled) return 'Notification access is off. Enable it under Abilities.';
        return (r.items || []).length ? r.items.map((n) => `[${n.app}] ${n.title}: ${n.text}`).join('\n').slice(0, 4000) : 'No current notifications.';
      }
      case 'phone_device_info': {
        needNative('Device telemetry');
        return JSON.stringify(await Device.deviceInfo(), null, 1);
      }
      case 'phone_volume': {
        needNative('Volume control');
        return JSON.stringify(await Device.deviceVolume(args));
      }
      case 'phone_brightness': {
        needNative('Brightness control');
        return JSON.stringify(await Device.deviceBrightness(args));
      }
      case 'phone_torch': {
        needNative('Flashlight');
        const r = await Device.deviceTorch(args.on === undefined ? {} : { on: !!args.on });
        return `Flashlight ${r.on ? 'ON' : 'OFF'}.`;
      }
      case 'phone_network': {
        needNative('Network info');
        return JSON.stringify(await Device.deviceNetwork());
      }
      case 'phone_open_url': {
        needNative('Open URL');
        await Device.openUrl({ url: args.url });
        return `Opened ${args.url}.`;
      }
      case 'phone_open_settings': {
        needNative('Settings panels');
        await Device.openSettingsPanel({ panel: args.panel });
        return `Opened ${args.panel} settings.`;
      }
      case 'phone_alarm': {
        needNative('AlarmClock');
        const payload = {
          ...args,
          type: args.type === 'timer' ? 'timer' : 'alarm',
          minute: args.minute ?? args.minutes ?? 0,
          skipUi: args.skipUi !== false,
        };
        const r = await Device.setSystemAlarm(payload);
        return r?.message || `Set Android Clock ${payload.type} "${args.label || 'Jarvis'}".`;
      }
      case 'phone_sms_draft': {
        needNative('SMS draft');
        await Device.draftSms({ to: args.to || '', body: args.body || '' });
        return 'Opened SMS draft (ready for you to confirm and send).';
      }
      case 'phone_dial': {
        needNative('Dialer');
        await Device.openDialer({ number: args.number || '' });
        return `Opened dialer with ${args.number}.`;
      }
      case 'phone_calendar_add': {
        needNative('Calendar');
        await Device.addCalendarEvent({ title: args.title, description: args.description || '', location: args.location || '' });
        return `Opened Calendar event "${args.title}".`;
      }
      case 'phone_share': {
        needNative('Share sheet');
        await Device.shareText({ text: args.text || '' });
        return 'Opened Share sheet.';
      }
      case 'phone_web_search': {
        needNative('Web search');
        await Device.searchWeb({ query: args.query });
        return `Searched web for "${args.query}".`;
      }
      case 'phone_routine': {
        const name = String(args.name || '').toLowerCase();
        const done = [];
        if (name === 'focus') {
          backend.privacy.toggle(true); done.push('Privacy Guard ON');
          backend.timers.set({ duration: '25m', label: 'Focus' }); done.push('25m timer started');
          if (native) {
            await Device.deviceVolume({ action: 'ringer', mode: 'vibrate' }).then(() => done.push('Vibrate')).catch(() => {});
            await Device.deviceBrightness({ action: 'set', value: 35 }).then(() => done.push('Brightness 35%')).catch(() => {});
          }
        } else if (name === 'night') {
          if (native) {
            await Device.deviceVolume({ action: 'ringer', mode: 'silent' }).then(() => done.push('Silent')).catch(() => {});
            await Device.deviceBrightness({ action: 'set', value: 12 }).then(() => done.push('Brightness 12%')).catch(() => {});
            await Device.deviceTorch({ on: false }).then(() => done.push('Torch OFF')).catch(() => {});
          }
        } else if (name === 'ready') {
          if (native) {
            await Device.deviceVolume({ action: 'ringer', mode: 'normal' }).then(() => done.push('Normal ringer')).catch(() => {});
            await Device.deviceBrightness({ action: 'set', value: 80 }).then(() => done.push('Brightness 80%')).catch(() => {});
            await Device.startOverlay().then(() => done.push('Floating orb ON')).catch(() => {});
          }
        } else if (name === 'drive') {
          if (native) {
            await Device.deviceVolume({ action: 'set', stream: 'music', value: 75 }).then(() => done.push('Media 75%')).catch(() => {});
            const net = await Device.deviceNetwork().catch(() => null);
            if (net) done.push(`Net: ${net.transport}, BT: ${net.bluetoothEnabled ? 'ON' : 'OFF'}`);
          }
        } else throw new Error(`Unknown routine "${name}" (use focus, night, ready, drive).`);
        backend.logActivity('did', `Routine "${name}": ${done.join(', ')}`);
        return `Routine ${name} complete: ${done.join(', ') || 'applied'}.`;
      }
      case 'phone_usage_stats': {
        needNative('Usage stats');
        return JSON.stringify(await Device.usageStats({ hours: args.hours || 24 }));
      }
      case 'phone_sensors': {
        needNative('Sensors');
        return JSON.stringify(await Device.sensorsSnapshot());
      }
      case 'phone_setting_get': {
        needNative('Settings read');
        return JSON.stringify(await Device.settingGet({ namespace: args.namespace, key: args.key }));
      }
      case 'phone_setting_set': {
        needNative('Settings write');
        return JSON.stringify(await Device.settingSet({ namespace: args.namespace, key: args.key, value: args.value }));
      }
      case 'phone_dumpsys': {
        needNative('Dumpsys');
        return (await Device.dumpsys({ service: args.service })).output || '(empty)';
      }
      case 'phone_shell': {
        needNative('Background shell');
        const r = await Device.runShell({ command: String(args.command || '') });
        const out = [r.stdout, r.stderr ? `[stderr]\n${r.stderr}` : ''].filter(Boolean).join('\n').trim();
        return `exit ${r.exitCode}${r.timedOut ? ' (timed out)' : ''}\n${clip(out || '(no output)', 6000)}`;
      }
      case 'pc_status': {
        const res = await callPcBridge('/status');
        return JSON.stringify(res, null, 1);
      }
      case 'pc_ask': {
        const res = await callPcBridge('/ask', { method: 'POST', body: { text: String(args.text || ''), interrupt: !!args.interrupt, waitMs: 20_000 } });
        backend.logActivity('did', `Sent to PC: ${String(args.text || '').slice(0, 60)}`);
        if (res.reply) return res.reply;
        if (res.pending) {
          // Poll briefly for longer PC tasks so voice/chat returns PC's real answer.
          const startSeq = Math.max(0, (res.seq || 0) - 10);
          for (let i = 0; i < 6; i++) {
            await new Promise((r) => setTimeout(r, 2500));
            const poll = await callPcBridge(`/messages?since=${startSeq}`);
            const rep = [...(poll.messages || [])].reverse().find((m) => m.role === 'jarvis')?.text;
            if (rep) return rep;
            if (!poll.busy) break;
          }
        }
        return 'Task queued on your PC Jarvis — check pc_messages in a moment for the reply.';
      }
      case 'pc_messages': {
        const res = await callPcBridge(`/messages?since=${Math.max(0, Number(args.since || 0) || 0)}`);
        const lines = (res.messages || []).map((m) => `[${m.role}] ${m.text}`).join('\n');
        return lines || (res.busy ? 'PC Jarvis is still working…' : 'No new PC messages.');
      }
      case 'pc_stop': {
        await callPcBridge('/stop', { method: 'POST', body: {} });
        return 'Stopped current task on your PC Jarvis.';
      }
      case 'pc_sync_flows': {
        const res = await callPcBridge('/sync');
        const flows = Array.isArray(res.flows) ? res.flows : [];
        let added = 0;
        for (const f of flows.slice(0, 30)) {
          if (!backend.data().flows.some((x) => x.text === f.text)) {
            try { backend.flows.add({ title: f.title, text: f.text, status: f.status || 'open', mode: 'pc-sync' }); added++; } catch {}
          }
        }
        return `Synced with PC: ${flows.length} PC flows (${added} new), ${(res.timers || []).length} PC timers, ${(res.commitments || []).length} PC reminders.`;
      }

      // ---- Shared PC app-level features ----
      case 'timer': {
        const a = args.action;
        if (a === 'set') { const t = backend.timers.set({ duration: args.duration, label: args.label }); return `Timer set (${t.id}): ${t.label} for ${formatRemaining(t.durationMs)}.`; }
        if (a === 'pause') return `Paused ${backend.timers.pause(args.id).label}.`;
        if (a === 'resume') return `Resumed ${backend.timers.resume(args.id).label}.`;
        if (a === 'extend') return `Extended ${backend.timers.extend(args.id, args.duration).label}.`;
        if (a === 'cancel') return backend.timers.cancel(args.id) ? 'Timer cancelled.' : 'Timer not found.';
        const list = backend.timers.list();
        return list.length ? list.map((t) => `[${t.id}] ${t.label}: ${formatRemaining(t.remainingMs)} (${t.status})`).join('\n') : 'No timers.';
      }
      case 'snippet': {
        const a = args.action;
        if (a === 'save') { const s = backend.snippets.save({ title: args.title, text: args.text, tags: args.tags }); backend.logActivity('did', `Saved snippet "${s.title}"`); return `Saved snippet "${s.title}" (${s.id}).`; }
        if (a === 'copy') {
          const s = backend.snippets.get(args.id || args.title || args.query);
          if (!s) throw new Error('Snippet not found.');
          const prev = await readClipboard().catch(() => '');
          backend.pushUndo('clipboard', `copied snippet "${s.title}"`, prev);
          await copyClipboard(s.text);
          return `Copied snippet "${s.title}".`;
        }
        if (a === 'delete') return backend.snippets.remove(args.id) ? 'Snippet deleted.' : 'Snippet not found.';
        if (a === 'get') { const s = backend.snippets.get(args.id || args.title || args.query); return s ? `${s.title}: ${s.text}` : 'Snippet not found.'; }
        const list = a === 'search' ? backend.snippets.search(args.query || args.title) : backend.snippets.list();
        return list.length ? list.map((s) => `[${s.id}] ${s.title}: ${s.text.slice(0, 80)}`).join('\n') : 'No snippets found.';
      }
      case 'undo': return await backend.undoLast(copyClipboard);
      case 'privacy_guard': {
        const a = args.action;
        if (a === 'enable') { backend.privacy.toggle(true); return 'Privacy Guard enabled.'; }
        if (a === 'disable') { backend.privacy.toggle(false); return 'Privacy Guard disabled.'; }
        if (a === 'add') return `Added "${backend.privacy.add(args.entry).added}" to Privacy Guard.`;
        if (a === 'remove') return backend.privacy.remove(args.entry).removed ? 'Removed rule.' : 'Rule not found.';
        const st = backend.privacy.status();
        return `Privacy Guard ${st.enabled ? 'ON' : 'OFF'} (${st.defaults} built-in, custom: ${st.custom.join(', ') || 'none'}).`;
      }
      case 'remember_flow': { const f = backend.flows.add({ title: args.title, text: args.text, status: args.status, steps: args.steps, mode: 'tool' }); backend.logActivity('did', `Saved flow "${f.title}"`); return `Saved flow [${f.id}] "${f.title}".`; }
      case 'search_flows': { const h = backend.flows.search(args.query, 10); return h.length ? h.map((f) => `[${f.id}] (${f.status}) ${f.title}: ${f.text.slice(0, 140)}`).join('\n') : 'No matching flows.'; }
      case 'list_flows': { const l = backend.flows.list(args.status || '').slice(0, 20); return l.length ? l.map((f) => `[${f.id}] (${f.status}) ${f.title}: ${f.text.slice(0, 100)}`).join('\n') : 'No flows saved.'; }
      case 'update_flow': { const f = backend.flows.update(args.id, { status: args.status, note: args.note, addStep: args.addStep }); return `Updated flow [${f.id}] (${f.status}).`; }
      case 'remember_fact': { const f = backend.memory.addFact(args.text); backend.logActivity('did', `Remembered: ${f.text.slice(0, 60)}`); return `Remembered [${f.id}].`; }
      case 'forget_fact': { const rm = backend.memory.forgetFact(args.query); return rm ? `Forgot "${rm.text}".` : 'No matching fact found.'; }
      case 'remember_commitment': { const c = backend.memory.addCommitment({ text: args.text, due: args.due, repeat: args.repeat }); backend.logActivity('did', `Reminder: ${c.text}`); return `Added reminder [${c.id}]: ${c.text}${c.due ? ` (due ${c.due})` : ''}.`; }
      case 'list_commitments': { const l = backend.memory.listCommitments(args.status || 'open'); return l.length ? l.map((c) => `[${c.id}] (${c.status}) ${c.text}${c.due ? ` · due ${c.due}` : ''}`).join('\n') : 'No reminders.'; }
      case 'update_commitment': { const c = backend.memory.updateCommitment(args.id, { status: args.status, due: args.due, text: args.text }); return `Updated reminder [${c.id}] (${c.status}).`; }
      case 'snooze_reminder': { const c = backend.memory.snoozeCommitment(args.id, args.minutes); return `Snoozed "${c.text}" until ${c.due}.`; }
      case 'save_moment': {
        let image = '';
        if (args.capture && native) {
          const guard = await checkScreenPrivacy();
          if (!guard.blocked) { try { image = (await Device.grabFrame()).data || ''; } catch {} }
        }
        const m = backend.moments.save({ title: args.title, note: args.note, tags: args.tags, image });
        backend.logActivity('did', `Saved moment "${m.title}"`);
        return `Saved moment [${m.id}] "${m.title}".`;
      }
      case 'search_moments': { const l = backend.moments.search(args.query); return l.length ? l.map((m) => `[${m.id}] ${m.title}: ${m.note.slice(0, 100)}`).join('\n') : 'No matching moments.'; }
      case 'list_moments': { const l = backend.moments.list().slice(0, 20); return l.length ? l.map((m) => `[${m.id}] ${m.title}: ${m.note.slice(0, 80)}`).join('\n') : 'No moments saved.'; }
      case 'forget_moment': return backend.moments.remove(args.id) ? 'Moment deleted.' : 'Moment not found.';
      case 'read_note': { const n = backend.notes.read(args.query); return n ? `# ${n.title}\n${n.body}` : 'Note not found.'; }
      case 'write_note': { const n = backend.notes.write({ title: args.title, body: args.body, tags: args.tags }); backend.logActivity('did', `Saved note "${n.title}"`); return `Saved note "${n.title}" [${n.id}].`; }
      case 'search_notes': { const l = backend.notes.search(args.query); return l.length ? l.map((n) => `[${n.id}] ${n.title}: ${n.body.slice(0, 100)}`).join('\n') : 'No matching notes.'; }
      case 'list_notes': { const l = backend.notes.list(); return l.length ? l.map((n) => `[${n.id}] ${n.title}`).join('\n') : 'No notes yet.'; }
      case 'phone_act': {
        const a = args.action;
        if (a === 'tap_pos') return await execute('phone_tap_position', args);
        if (a === 'list_apps' || a === 'current_app') return await execute(`phone_${a}`, args);
        return await execute(`phone_${a}`, args);
      }
      case 'phone_system': {
        const a = args.action;
        if (a === 'clipboard_get') return await execute('phone_clipboard', { action: 'get' });
        if (a === 'clipboard_set') return await execute('phone_clipboard', { action: 'set', text: args.text });
        if (a === 'volume' || a === 'brightness' || a === 'overlay') {
          return await execute(`phone_${a}`, { ...args, action: args.subAction || (a === 'overlay' ? 'status' : args.value != null ? 'set' : args.mode ? 'ringer' : args.command ? 'media' : 'get') });
        }
        return await execute(`phone_${a}`, args);
      }
      case 'phone_intent': return await execute(`phone_${args.action}`, args);
      case 'phone_setting': return await execute(args.action === 'set' ? 'phone_setting_set' : 'phone_setting_get', args);
      case 'pc_bridge': return await execute(`pc_${args.action}`, args);
      case 'flows': {
        const map = { add: 'remember_flow', search: 'search_flows', list: 'list_flows', update: 'update_flow' };
        return await execute(map[args.action] || 'list_flows', args);
      }
      case 'memory': {
        const map = { remember_fact: 'remember_fact', forget_fact: 'forget_fact', add_reminder: 'remember_commitment', list_reminders: 'list_commitments', update_reminder: 'update_commitment', snooze: 'snooze_reminder' };
        return await execute(map[args.action] || 'list_commitments', args);
      }
      case 'moments': {
        const map = { save: 'save_moment', search: 'search_moments', list: 'list_moments', forget: 'forget_moment' };
        return await execute(map[args.action] || 'list_moments', args);
      }
      case 'notes': {
        const map = { read: 'read_note', write: 'write_note', search: 'search_notes', list: 'list_notes' };
        return await execute(map[args.action] || 'list_notes', args);
      }
      case 'self': {
        const map = { status: 'self_status', configure: 'self_configure', about: 'about_jarvis' };
        return await execute(map[args.action] || 'self_status', args);
      }
      case 'self_status': {
        const d = backend.data();
        const c = d.config;
        const access = native ? await Device.systemAccessStatus().catch(() => ({})) : {};
        return JSON.stringify({
          version: getVersion(), platform: native ? 'android' : 'web',
          voiceMode: c.voiceMode, liveModel: c.liveModel, audioMode: c.audioMode,
          liveThinking: c.liveThinking, look: c.look, voice: c.liveVoice,
          access,
          counts: { flows: d.flows.length, facts: d.facts.length, reminders: d.commitments.length, snippets: d.snippets.length, timers: d.timers.length, moments: d.moments.length, notes: d.notes.length },
        });
      }
      case 'self_configure': {
        const k = String(args.setting || '').trim();
        const vRaw = args.value;
        const c = backend.data().config;
        const boolVal = (x) => String(x).toLowerCase() === 'true' || x === true;
        switch (k) {
          case 'voiceMode': c.voiceMode = 'live'; break; // Live-only
          case 'audioMode': c.audioMode = String(vRaw) === 'assistant' ? 'assistant' : 'comm'; break;
          case 'liveModel': {
            const allowed = ['gemini-4-live', 'gemini-live-1', 'gemini-live-duplex-1', 'gemini-4-live-translate'];
            if (!allowed.includes(String(vRaw))) throw new Error(`Unknown live model; choose one of ${allowed.join(', ')}`);
            c.liveModel = String(vRaw);
            break;
          }
          case 'autoSwitchModel': c.autoSwitchModel = boolVal(vRaw); break;
          case 'batterySaver': c.batterySaver = boolVal(vRaw); break;
          case 'liveVoice': c.liveVoice = String(vRaw); break;
          case 'liveThinking': if (!['minimal', 'low', 'medium', 'high'].includes(vRaw)) throw new Error('Invalid thinking level'); c.liveThinking = vRaw; break;
          case 'look': if (!['jarvis', 'glayos', 'ultren', 'sarah', 'adrian', 'rita'].includes(vRaw)) throw new Error('Unknown look'); c.look = vRaw; break;
          case 'proactiveVideo': c.proactiveVideo = boolVal(vRaw); break;
          case 'wakeWord': c.wakeWord = boolVal(vRaw); break;
          case 'wakeName': c.wakeName = String(vRaw).slice(0, 24) || 'Jarvis'; break;
          case 'noiseGate': c.noiseGate = Math.max(0, Math.min(100, Math.round(Number(vRaw) || 0))); break;
          case 'privacyEnabled': c.privacyEnabled = boolVal(vRaw); break;
          default: throw new Error(`Unknown setting "${k}".`);
        }
        backend.commit();
        onSettingChange?.(k, c[k]);
        return `Set ${k} to ${c[k]}.`;
      }
      case 'about_jarvis':
        return `Jarvis ${getVersion()} for Android, made by Bhugol Gautam (based on Roamies by Ken Kai). Includes the floating on-screen Jarvis orb overlay, exact PC LED-panel design & looks, shared PC backend, and deep official Android + ADB-grantable device controls.`;
      default:
        throw new Error(`Unknown tool "${name}".`);
    }
  }

  return { execute, copyClipboard, readClipboard, checkScreenPrivacy };
}
