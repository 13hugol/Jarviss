// Voice mode: how Jarvis talks. 'classic' is on-device speech-to-text, the text brain, then text-to-speech; 'live' is a
// Gemini Live call (speech to speech). Stored in config as voiceMode; read at startup, flipped from Settings.
export const VOICE_MODES = ['classic', 'live'];
export const DEFAULT_VOICE_MODE = 'classic';
export const DEFAULT_LIVE_MODEL = 'gemini-4-live';
export const DUPLEX_LIVE_MODEL = 'gemini-live-duplex-1';

// The Live models offered in Settings (Speaking page), with what each one is for. Gemini 4 Live runs on
// BidiGenerateContent (live.mjs); Gemini Live 1 and Gemini Live Duplex 1 run on the Live Interactions API
// (duplex.mjs) as a continuous full-duplex stream.
export const LIVE_MODEL_CHOICES = [
  { id: DEFAULT_LIVE_MODEL, name: 'Gemini 4 Live', why: 'Free-tier option. For tool calls on a free API key, use Minimal reasoning and say your wake word first. Turn-based; supports tools, screen sharing and proactive video.' },
  { id: 'gemini-live-1', name: 'Gemini Live 1', why: 'Google\'s newest Live model, on the Live Interactions API with Minimal reasoning for fast tool calls: multi-step tool calls, 70+ languages and 2,000+ voices. Requires a paid-tier Gemini API key.' },
  { id: DUPLEX_LIVE_MODEL, name: 'Gemini Live Duplex 1', why: 'Full-duplex on the Live Interactions API, optimized for English. Available on Free and Paid tiers; Free has 5 calls per day and 1 concurrent session. Minimal maps to Medium (Google\'s default for reliable tool calling); Low is faster but can skip tools, High reasons more deeply. Stealth typing switches to Gemini 4 Live.' },
];

// Gemini Live Duplex 1 uses the Live Interactions API instead of BidiGenerateContent.
export const isDuplexModel = (model) => /^gemini-live-duplex/i.test(String(model ?? ''));
// Every model that runs on the Live Interactions API (duplex.mjs): Duplex and Gemini Live 1 (minimal reasoning).
export const isInteractionsModel = (model) => isDuplexModel(model) || model === 'gemini-live-1';

// The Live model a Settings menu action picks ('livemodel:<id>'), or null for anything else.
export function liveModelFromAction(id) {
  const prefix = 'livemodel:';
  if (typeof id !== 'string' || !id.startsWith(prefix)) return null;
  const model = id.slice(prefix.length);
  return LIVE_MODEL_CHOICES.some((c) => c.id === model) ? model : null;
}

// The BidiGenerateContent Live models that take the unified feature set: turn coverage and proactive video/proactivity.
export const supportsProactiveVideo = (model) => model === DEFAULT_LIVE_MODEL || model === 'gemini-live-1';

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
  if (!voices.some((v) => v.id === voice) && !/^voice(?:key)?_[a-z0-9_-]{6,128}$/i.test(String(voice ?? ''))) return false;
  config.liveVoice = voice;
  return true;
}
