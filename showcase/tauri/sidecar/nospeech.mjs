// The text provider's silent-turn marker is internal: it must never appear in a bubble or be read aloud.
export const NO_SPEECH = '<no speech>';

/** Explicit requests to stay quiet are handled locally so the model cannot acknowledge them. */
export function isSilenceDirective(text) {
  const s = String(text ?? '').normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").trim();
  const direct = s.replace(/^(?:hey\s+)?jarvis[\s,:-]*/, '').trim();
  return /^(?:please\s+)?(?:don't|do not|stop)\s+(?:talk(?:ing)?|speak(?:ing)?|respond(?:ing)?|reply(?:ing)?|answer(?:ing)?|say anything)\b/.test(direct)
    || /^(?:please\s+)?(?:be|stay)\s+(?:quiet|silent)\b/.test(direct)
    || /^shut up\b/.test(direct)
    || /^(?:i want you to|i need you to|can you|could you|would you|please)\s+(?:stop talking|stop speaking|not talk|not speak|stay quiet|be quiet|stay silent|be silent)\b/.test(direct)
    || /^i don't want you to\s+(?:talk|speak|respond|reply|answer)\b/.test(direct);
}

/** "mute" / "hold": put Jarvis on hold until addressed by name again (see isUnholdDirective). */
export function isMuteDirective(text) {
  const s = String(text ?? '').normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").trim();
  const direct = s.replace(/^(?:hey\s+)?jarvis[\s,:-]*/, '').trim();
  return /^(?:please\s+)?mute\b/.test(direct)
    || /^(?:please\s+)?(?:go\s+)?on\s+hold\b/.test(direct)
    || /^(?:please\s+)?hold(?:\s+on)?(?:\s*[,\.!?]|$)/.test(direct)
    || /^put\s+yourself\s+on\s+hold\b/.test(direct);
}

/** Release from hold: addressed by name again (Jarvis), or an explicit unmute/unhold. */
export function isUnholdDirective(text, wakeName = 'jarvis') {
  const s = String(text ?? '').normalize('NFKC').toLowerCase();
  const name = String(wakeName || 'jarvis').toLowerCase().replace(/[^a-z]/g, '');
  return (name && new RegExp(`\\b(?:hey\\s+)?${name}\\b`).test(s)) || /\bun(?:mute|hold)\b/.test(s);
}

/** Buffers only a possible leading marker; normal replies stream immediately after a mismatch. */
export class NoSpeechFilter {
  #state = 'pending';
  #pending = '';

  get silent() { return this.#state === 'silent'; }

  push(text) {
    if (!text || this.#state === 'silent') return '';
    if (this.#state === 'pass') return text;
    this.#pending += String(text);
    const candidate = this.#pending.trimStart().toLowerCase();
    if (!candidate) return '';
    if (candidate.startsWith(NO_SPEECH)) {
      this.#state = 'silent';
      this.#pending = '';
      return '';
    }
    if (candidate.length <= NO_SPEECH.length && NO_SPEECH.startsWith(candidate)) return '';
    this.#state = 'pass';
    const out = this.#pending;
    this.#pending = '';
    return out;
  }

  finish() {
    if (this.#state !== 'pending') return '';
    this.#state = 'pass';
    const out = this.#pending;
    this.#pending = '';
    return out;
  }
}
