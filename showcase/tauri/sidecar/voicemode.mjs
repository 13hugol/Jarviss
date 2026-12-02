// Voice mode: how Jarvis talks. 'classic' is on-device speech-to-text, the text brain, then text-to-speech; 'live' is a
// Gemini Live call (speech to speech). Stored in config as voiceMode; read at startup, flipped from Settings.
export const VOICE_MODES = ['classic', 'live'];
export const DEFAULT_VOICE_MODE = 'classic';
export const DEFAULT_LIVE_MODEL = 'gemini-3.8-live-extended-thinking';
// gemini-3.8-live-extended-thinking supports LOW, MEDIUM, and HIGH (MINIMAL is not supported).
export const LIVE_THINKING_LEVELS = ['LOW', 'MEDIUM', 'HIGH'];
export const DEFAULT_LIVE_THINKING_LEVEL = 'HIGH';

// True when a Live model supports Extended Thinking (thinkingConfig, mandatory NON_BLOCKING tools, interactionStatus).
export const isExtendedThinkingLiveModel = (model) => typeof model === 'string' && /extended-thinking/i.test(model);

// Normalizes a thinking level to LOW | MEDIUM | HIGH; anything invalid (including MINIMAL) falls back to fallback.
export function normalizeLiveThinking(level, fallback = DEFAULT_LIVE_THINKING_LEVEL) {
  const up = typeof level === 'string' ? level.trim().toUpperCase() : '';
  return LIVE_THINKING_LEVELS.includes(up) ? up : fallback;
}

// The active mode: anything but 'live' (a missing field, a hand-edit gone wrong) is Classic.
export const voiceModeOf = (config) => (config?.voiceMode === 'live' ? 'live' : DEFAULT_VOICE_MODE);

// Sets the mode; false (nothing changed) for a value that is not a mode.
export function setVoiceMode(config, mode) {
  if (!VOICE_MODES.includes(mode)) return false;
  config.voiceMode = mode;
  return true;
}

// The Gemini Live voice: the one in config, else the Gemini voice the current look speaks in (closest to Jarvis today).
export const liveVoiceOf = (config, lookVoice) => config?.liveVoice || lookVoice;

// Picks the Live voice (setup's reply step in Live); false (nothing changed) for a name not in the prebuilt list.
export function setLiveVoice(config, voice, voices) {
  if (!voices.some((v) => v.id === voice)) return false;
  config.liveVoice = voice;
  return true;
}

// Extended thinking depth for Live calls (LOW | MEDIUM | HIGH).
export const liveThinkingOf = (config) => normalizeLiveThinking(config?.liveThinking, DEFAULT_LIVE_THINKING_LEVEL);

// Sets the Live thinking level; false (nothing changed) for unsupported values such as MINIMAL.
export function setLiveThinking(config, level) {
  const up = typeof level === 'string' ? level.trim().toUpperCase() : '';
  if (!LIVE_THINKING_LEVELS.includes(up)) return false;
  config.liveThinking = up;
  return true;
}

// Affective dialog (emotion-aware tone adaptation) and proactive audio (staying quiet on background chatter) default on.
export const liveAffectiveOf = (config) => config?.liveAffective !== false;
export const liveProactiveOf = (config) => config?.liveProactive !== false;
