// The text provider's silent-turn marker is internal: it must never appear in a bubble or be read aloud.
export const NO_SPEECH = '<no speech>';

/** Explicit requests to stay quiet are handled locally so the model cannot acknowledge them. */
export function isSilenceDirective(text) {
  const s = String(text ?? '').normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").trim();
  const direct = s.replace(/^(?:hey\s+)?jarvis[\s,:-]*/, '').trim();
  return /^(?:please\s+)?(?:don't|do not|stop)\s+(?:talk|speak|respond|reply|answer|say anything)\b/.test(direct)
    || /^(?:please\s+)?(?:be|stay)\s+(?:quiet|silent)\b/.test(direct)
    || /^shut up\b/.test(direct)
    || /^(?:i want you to|i need you to|can you|could you|would you|please)\s+(?:stop talking|stop speaking|not talk|not speak|stay quiet|be quiet|stay silent|be silent)\b/.test(direct)
    || /^i don't want you to\s+(?:talk|speak|respond|reply|answer)\b/.test(direct);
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
