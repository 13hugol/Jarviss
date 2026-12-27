// Jarvis's own pointer on the desktop: where it is looking or acting in another app, so you can follow its
// attention. Shown while it works in an app (the sidecar's "hands" messages: on/step/borrow/off) and when it reads
// a window or takes a screenshot ("aipointer" focus). It glides to each target, ripples where it clicks, parks
// beside the field while typing so it never covers what is being typed, and breathes gently when idle. Only the
// overlay showing the target's screen draws it. Stealth never sees it (ui() drops the messages, and stealth_hide
// closes it). Presentation only: it takes no clicks (pointer-events: none) and never touches the real cursor.
(() => {
  const R = window.Jarvis;
  if (!R || typeof document === 'undefined') return;
  const ACCENT = '#78ffe2';
  const EDGE = 'rgba(3,39,34,0.9)';
  const Z = '2147483050';
  const reduceMQ = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  // Action words only (never typed text or labels): what the little chip says under the pointer.
  const ACTIONS = {
    click: 'click', click_at: 'click', click_text: 'click', press: 'click', tap: 'click',
    type: 'typing', fill: 'typing', set: 'typing',
    choose: 'select', focus: 'select',
    scroll: 'scroll', key: 'key', wait: 'waiting',
    read: 'reading', look: 'looking',
  };
  const TYPING = new Set(['type', 'fill', 'set']);
  const CLICKS = new Set(['click', 'click_at', 'click_text', 'press', 'tap']);
  const RIPPLE = 460; // ms
  const LINGER = 1800; // after acting stops, stay where it was for a moment
  const FOCUS_HOLD = 5000; // a read's pointer waits this long unless the turn ends first
  const FADE_AT_END = 450; // after the reply finishes
  const FADE_MS = 260;
  let cv = null, ctx = null, raf = 0, st = null, acting = false;
  const onResize = () => {
    if (!cv || !ctx) return;
    const d = devicePixelRatio || 1;
    cv.width = Math.max(1, Math.round(innerWidth * d));
    cv.height = Math.max(1, Math.round(innerHeight * d));
    schedule();
  };

  const now = () => performance.now();
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const okBounds = (b) => Array.isArray(b) && b.length === 4 && b.every((v) => typeof v === 'number' && Number.isFinite(v));
  const localOrigin = () => R.origin ?? { x: 0, y: 0 };

  function ensure() {
    if (cv) return;
    cv = document.createElement('canvas');
    cv.setAttribute('aria-label', 'Jarvis pointer');
    Object.assign(cv.style, {
      position: 'fixed', left: '0', top: '0', width: '100vw', height: '100vh', pointerEvents: 'none', zIndex: Z,
    });
    document.body.appendChild(cv);
    ctx = cv.getContext('2d');
    if (!ctx) { cv.remove(); cv = null; return; }
    if (typeof addEventListener === 'function') addEventListener('resize', onResize);
    onResize();
  }
  function remove() {
    acting = false;
    if (typeof removeEventListener === 'function') removeEventListener('resize', onResize);
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (cv) { cv.remove(); cv = null; }
    ctx = null; st = null;
  }
  function schedule() { if (!raf && ctx) raf = requestAnimationFrame(frame); }
  function frame() {
    raf = 0;
    if (!st || !ctx) return;
    if (paint(now())) schedule();
  }
  function newState(x, y, t) {
    return { x, y, tx: x, ty: y, vx: 0, vy: 0, alpha: 0, last: t, label: '', until: Infinity, ripples: [] };
  }

  function focusTarget(bounds, doName) {
    const b = bounds.map(Number);
    const o = localOrigin();
    const x = b[0] + b[2] / 2 - o.x, y = b[1] + b[3] / 2 - o.y;
    const t = now();
    // Another display's overlay ignores this; a previous target that moved off this screen fades.
    if (!(x >= 0 && x <= innerWidth && y >= 0 && y <= innerHeight)) {
      if (st) { st.until = Math.min(st.until, t); schedule(); }
      return;
    }
    ensure();
    if (!st) st = newState(x, y, t);
    st.tx = x; st.ty = y; st.label = ACTIONS[doName] ?? ''; st.until = t + FOCUS_HOLD;
    schedule();
  }

  function stepTarget(bounds, doName) {
    const b = bounds.map(Number);
    const o = localOrigin();
    const bx = b[0] - o.x, by = b[1] - o.y;
    const cx = bx + b[2] / 2, cy = by + b[3] / 2;
    const t = now();
    if (!(cx >= 0 && cx <= innerWidth && cy >= 0 && cy <= innerHeight)) {
      // On another display: only this overlay's old pointer goes.
      if (st) { st.until = Math.min(st.until, t); schedule(); }
      return;
    }
    ensure();
    if (!st) st = newState(cx, cy, t);
    const typing = TYPING.has(doName);
    if (typing) {
      // Park just outside the field's bottom-right corner, so the pointer and chip never cover the text.
      st.tx = clamp(bx + b[2] + 2, 4, innerWidth - 8);
      st.ty = clamp(by + b[3] + 2, 4, innerHeight - 8);
    } else {
      st.tx = cx; st.ty = cy;
    }
    st.label = ACTIONS[doName] ?? '';
    if (CLICKS.has(doName)) {
      st.ripples.push({ x: cx, y: cy, t });
      if (st.ripples.length > 8) st.ripples.shift();
    }
    if (acting) st.until = Infinity; else st.until = t + LINGER;
    schedule();
  }

  function handle(m) {
    if (!m || typeof m !== 'object') return;
    if (m.kind === 'aipointer') {
      if (m.close) { remove(); return; }
      if (m.focus && okBounds(m.focus.bounds)) focusTarget(m.focus.bounds, typeof m.focus.do === 'string' ? m.focus.do : '');
      return;
    }
    if (m.kind !== 'hands') return;
    const t = now();
    if (m.on === true) { acting = true; if (st) { st.until = Infinity; schedule(); } return; }
    if (m.on === false) {
      acting = false;
      if (st) { st.until = Math.min(st.until, t + LINGER); schedule(); }
      return;
    }
    if (m.borrow) { if (st) { st.until = acting ? Infinity : t + LINGER; schedule(); } return; }
    if (m.step && okBounds(m.step.bounds)) {
      const doName = typeof m.step.do === 'string' ? m.step.do : '';
      stepTarget(m.step.bounds, doName);
    }
  }

  // Chip text, with dots that animate while typing (static under reduced motion).
  function chipText(label, t) {
    if (label !== 'typing' || reduceMQ.matches) return label;
    return label + '.'.repeat(1 + (Math.floor(Math.max(0, t) / 380) % 3));
  }
  function roundRect(c, x, y, w, h, r) {
    if (typeof c.roundRect === 'function') { c.beginPath(); c.roundRect(x, y, w, h, r); return; }
    c.beginPath();
    c.moveTo(x + r, y); c.lineTo(x + w - r, y); c.quadraticCurveTo(x + w, y, x + w, y + r);
    c.lineTo(x + w, y + h - r); c.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    c.lineTo(x + r, y + h); c.quadraticCurveTo(x, y + h, x, y + h - r);
    c.lineTo(x, y + r); c.quadraticCurveTo(x, y, x + r, y); c.closePath();
  }

  // Draws one frame; returns true while it should keep animating.
  function paint(t) {
    if (!ctx || !st) return false;
    const dpr = devicePixelRatio || 1;
    const w = Math.max(1, Math.round(innerWidth * dpr)), h = Math.max(1, Math.round(innerHeight * dpr));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    const reduce = !!reduceMQ.matches;
    let dt = (t - st.last) / 1000;
    if (!(dt > 0) || dt > 0.1) dt = 1 / 60;
    st.last = t;
    // Glide: a stiff, critically damped spring toward the target (snap with reduced motion).
    if (reduce) { st.x = st.tx; st.y = st.ty; st.vx = st.vy = 0; }
    else {
      const k = 170, c = 26, steps = 3, hs = dt / steps;
      for (let i = 0; i < steps; i++) {
        st.vx += ((st.tx - st.x) * k - st.vx * c) * hs;
        st.vy += ((st.ty - st.y) * k - st.vy * c) * hs;
        st.x += st.vx * hs; st.y += st.vy * hs;
      }
    }
    // Fade in quickly, fade out once the hold has passed.
    const want = t < st.until ? 1 : 0;
    const speed = want ? 1 / 0.14 : 1 / (FADE_MS / 1000);
    const diff = want - st.alpha;
    st.alpha += Math.sign(diff) * Math.min(Math.abs(diff), speed * dt);
    st.alpha = clamp(st.alpha, 0, 1);
    const gone = want === 0 && st.alpha <= 0.001;
    if (gone) { remove(); return false; }

    const a = st.alpha;
    ctx.save();
    // A soft breathing halo at the pointer tip.
    const breath = reduce ? 1 : 0.88 + 0.12 * Math.sin(t / 520);
    const halo = typeof ctx.createRadialGradient === 'function' ? ctx.createRadialGradient(st.x, st.y, 0, st.x, st.y, 26) : null;
    if (halo) {
      halo.addColorStop(0, `rgba(120,255,226,${(0.34 * a).toFixed(3)})`);
      halo.addColorStop(1, 'rgba(120,255,226,0)');
      ctx.fillStyle = halo;
      ctx.beginPath(); ctx.arc(st.x, st.y, 26 * breath, 0, Math.PI * 2); ctx.fill();
    }
    // Click ripples.
    if (st.ripples.length) {
      for (const r of st.ripples) {
        const elapsed = t - r.t;
        if (elapsed >= RIPPLE) continue;
        const k = reduce ? 1 : clamp(elapsed / RIPPLE, 0, 1);
        ctx.globalAlpha = a * (1 - k) * 0.9;
        ctx.strokeStyle = ACCENT;
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(r.x, r.y, 6 + 26 * k, 0, Math.PI * 2); ctx.stroke();
      }
      st.ripples = st.ripples.filter((r) => (t - r.t) < RIPPLE);
    }
    // The pointer arrow, tip at (st.x, st.y).
    ctx.globalAlpha = a;
    ctx.save();
    ctx.translate(st.x, st.y);
    ctx.scale(1.2, 1.2);
    ctx.shadowColor = 'rgba(0,0,0,0.4)';
    ctx.shadowBlur = 5;
    ctx.shadowOffsetY = 2;
    ctx.beginPath();
    ctx.moveTo(0, 0); ctx.lineTo(0, 16.5); ctx.lineTo(4.5, 12.6); ctx.lineTo(7.4, 19.6);
    ctx.lineTo(10.1, 18.5); ctx.lineTo(7.2, 11.6); ctx.lineTo(12.6, 11.6); ctx.closePath();
    ctx.fillStyle = ACCENT;
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.strokeStyle = EDGE;
    ctx.lineWidth = 1.5;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
    // The action chip, just below-right of the pointer.
    if (st.label) {
      const text = chipText(st.label, t);
      ctx.font = '600 11px system-ui, -apple-system, "Segoe UI", sans-serif';
      const tw = ctx.measureText(text).width;
      const cw = tw + 22, ch = 22;
      const x = clamp(st.x + 17, 4, Math.max(4, innerWidth - cw - 4));
      const y = clamp(st.y + 17, 4, Math.max(4, innerHeight - ch - 4));
      ctx.globalAlpha = a;
      roundRect(ctx, x, y, cw, ch, 11);
      ctx.fillStyle = 'rgba(12,16,20,0.88)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(120,255,226,0.5)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x + 10, y + ch / 2, 2.8, 0, Math.PI * 2);
      ctx.fillStyle = ACCENT;
      ctx.fill();
      ctx.fillStyle = '#f4fffc';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, x + 16, y + ch / 2 + 0.5);
    }
    ctx.restore();
    return true;
  }

  // The reply is over (or stopped): let the pointer fade out with it, unless something starts again first.
  function finish() {
    acting = false;
    if (!st) return;
    st.until = Math.min(st.until, now() + FADE_AT_END);
    schedule();
  }

  R.aiPointer = {
    handle, close: remove, finish,
    active: () => !!st && st.alpha > 0.01,
  };
})();
