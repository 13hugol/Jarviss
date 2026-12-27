// Cards beside the Sidekick while it works, in the card look (glass.js) with the reminders card's header and marks:
//  - trail: the parts of a "do this, then that" request, ticking off as each finishes; a skipped part says why.
// API on agent.cards: trail(e)
(() => {
  const R = window.Jarvis;
  const { clamp } = R;
  const G = R.glass;
  const BODY = `400 13px ${G.MONO}`, NOW = `500 13px ${G.MONO}`, SMALL = `400 11px ${G.MONO}`, HEAD = `500 10px ${G.MONO}`;
  const reduceMQ = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const now = () => performance.now() / 1000;
  const overlaps = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];

  // ---------- a card: placed once on calm space, then fixed to the screen (never chasing the cursor) ----------
  class Card {
    constructor() { this.open = false; this.age = 0; this.closing = 0; this.until = Infinity; this.x = { x: 0, v: 0 }; this.y = { x: 0, v: 0 }; this.placed = false; this.anchor = null; this.geo = null; }
    show(k) { if (!this.open || this.closing) { this.open = true; this.closing = 0; this.age = 0; this.placed = false; this.anchor = null; k.S('page'); } this.until = Infinity; }
    close(k, after = 0) { this.until = Math.min(this.until, now() + after); }
    fade() { return this.closing ? clamp(1 - this.closing / 0.3, 0, 1) : clamp(this.age / 0.22, 0, 1); }
    // Where the card lands: the ink layer's calm free spot when there is one, else beside the body at that moment.
    place(k, side, slot, other) {
      const { w, h } = this.size(k), S = R.safe ?? { left: 0, top: 0, right: 0, bottom: 0 }, m = k.m;
      const l = S.left, t = S.top, r = innerWidth - S.right, b = innerHeight - S.bottom, gap = k.R * 1.35 + k.P * 3;
      let tx, ty;
      const spot = R.ink?.spot?.(w, h); // [x, y, w, h] in this overlay's points
      if (spot) { tx = spot[0]; ty = spot[1]; }
      else {
        tx = side === 'right' ? m.x + gap : m.x - gap - w;
        ty = Math.min(m.y - h / 2 + slot, m.y + k.R * 1.2 - h);
        if (tx < l + 8 || tx + w > r - 8) { tx = m.x - w / 2; ty = m.y - k.R * 1.4 - h - k.P * 4 - Math.abs(slot); if (ty < t + 8) ty = m.y + k.R * 1.4 + k.P * 4 + Math.abs(slot); }
      }
      tx = clamp(tx, l + 8, Math.max(l + 8, r - w - 8)); ty = clamp(ty, t + 8, Math.max(t + 8, b - h - 8));
      // Keep clear of the other agent card when both are up: step below, else above, else to the right or left.
      if (other && overlaps([tx, ty, w, h], [other.x, other.y, other.w, other.h])) {
        const below = other.y + other.h + 12, above = other.y - h - 12;
        const right = other.x + other.w + 12, left = other.x - w - 12;
        if (below + h <= b - 8) ty = below;
        else if (above >= t + 8) ty = above;
        else if (right + w <= r - 8) tx = right;
        else if (left >= l + 8) tx = left;
      }
      return { x: tx, y: ty };
    }
    update(dt, k, side, slot, other) {
      if (!this.open) return;
      if (this.closing) { this.closing += dt; if (this.closing > 0.35) { this.open = false; this.closing = 0; } }
      else { this.age += dt; if (now() > this.until) { this.closing = 0.0001; k.S('poof'); } }
      const { w, h } = this.size(k), S = R.safe ?? { left: 0, top: 0, right: 0, bottom: 0 };
      const l = S.left, t = S.top, r = innerWidth - S.right, b = innerHeight - S.bottom;
      if (!this.placed) { this.anchor = this.place(k, side, slot, other); this.x.x = this.anchor.x; this.y.x = this.anchor.y; this.placed = true; }
      // The anchor stays where it was put; only clamped so a resized screen keeps the card in view.
      const ax = clamp(this.anchor.x, l + 8, Math.max(l + 8, r - w - 8)), ay = clamp(this.anchor.y, t + 8, Math.max(t + 8, b - h - 8));
      const spring = (s, target) => { s.v += ((target - s.x) * 70 - s.v * 11) * dt; s.x += s.v * dt; };
      spring(this.x, ax); spring(this.y, ay);
      this.geo = { x: Math.round(this.x.x), y: Math.round(this.y.x), w, h };
    }
  }

  // ---------- trail: the parts of the request ----------
  class Trail extends Card {
    set(e, k) {
      const fresh = !this.open || this.closing;
      this.show(k);
      const before = this.steps ?? [];
      this.steps = (e.steps ?? []).map((s, i) => ({ ...s, at: before[i]?.state === s.state ? before[i].at : now() }));
      for (const [i, s] of this.steps.entries()) if (!fresh && before[i] && before[i].state !== s.state && (s.state === 'ok' || s.state === 'bad')) k.S(s.state === 'ok' ? 'tick' : 'error');
      this.head = String(e.head ?? 'your request').toLowerCase();
      this.lay = null;
      if (e.final) this.close(k, 4.5);
    }
    width() { return Math.round(clamp(innerWidth * 0.22, 260, 320)); }
    // Rows from the card's top-left: each step wraps to two lines; a skipped one says why underneath.
    layout() {
      const w = this.width();
      if (this.lay?.w === w) return this.lay;
      const tw = w - 40 - 16, rows = [];
      let y = 34;
      for (const [i, s] of (this.steps ?? []).entries()) {
        const lines = G.wrapRows(s.text, tw, s.state === 'now' ? NOW : BODY, 2), h = lines.length * 19 + 10;
        rows.push({ i, lines, y, h }); y += h;
        if (s.state === 'bad' && s.why) { const why = G.wrapRows(s.why, tw, SMALL, 3); rows.push({ i, why, y: y - 4, h: why.length * 16 + 4 }); y += why.length * 16 + 4; }
      }
      return (this.lay = { w, h: y + 10, rows });
    }
    size() { const L = this.layout(); return { w: L.w, h: L.h }; }
    box() { return this.open && this.geo ? [this.geo.x, this.geo.y, this.geo.x + this.geo.w, this.geo.y + this.geo.h] : null; }
    draw(ctx) {
      if (!this.open || !this.geo) return;
      const { x, y } = this.geo, L = this.layout(), w = L.w, t = now(), fade = this.fade();
      // Opens from its corner, like the reminders card.
      const e = 1 - (1 - clamp(this.age / 0.3, 0, 1)) ** 3, a = this.age - 0.3;
      ctx.save();
      ctx.globalAlpha *= fade;
      G.chrome(ctx, x, y, Math.max(16, w * e), Math.max(16, L.h * e));
      if (a > 0) {
        ctx.fillStyle = 'rgba(120,255,226,0.06)'; ctx.fillRect(x + 2, y + 2, w - 4, 24);
        ctx.fillStyle = G.DEEP; ctx.fillRect(x + 2, y + 26, w - 4, 1);
        [0, 1].forEach((k) => { ctx.fillStyle = k ? G.DEEP : G.ACC; ctx.fillRect(x + 12 + k * 12, y + 11, 5, 5); });
        G.typed(ctx, this.head, x + w / 2, y + 14, HEAD, G.DIM, a / 0.4, { anchor: 'middle' });
        const steps = this.steps ?? [], done = steps.filter((s) => s.state === 'ok' || s.state === 'bad').length;
        G.typed(ctx, `${done} of ${steps.length}`, x + w - 14, y + 14, HEAD, G.DIM, 1, { anchor: 'end' });
        ctx.save(); ctx.beginPath(); ctx.rect(x + 2, y + 27, w - 4, L.h - 29); ctx.clip();
        L.rows.forEach((r, n) => {
          const s = steps[r.i], ra = a - 0.12 - n * 0.06;
          if (!s || ra <= 0) return;
          const ry = y + r.y;
          if (r.why) { r.why.forEach((ln, j) => G.typed(ctx, ln, x + 40, ry + 8 + j * 16, SMALL, G.NOTE, (ra - 0.1) / 0.4)); return; }
          const since = t - s.at, ink = s.state === 'ok' ? G.MID : s.state === 'bad' ? G.CORAL : s.state === 'now' ? G.ACC : '#3f8f88';
          if (s.state === 'now') { ctx.fillStyle = 'rgba(120,255,226,0.07)'; ctx.fillRect(x + 4, ry, w - 8, r.h); }
          G.pen(ctx, G.ringPts(x + 24, ry + 12, 7, r.i * 2.3), ink, 2.2, ra / 0.3);
          const font = s.state === 'now' ? NOW : BODY;
          r.lines.forEach((ln, j) => G.typed(ctx, ln, x + 40, ry + 13 + j * 19, font, s.state === 'ok' || !s.state ? G.DIM : G.TEXT, (ra - 0.1) / 0.4));
          // Done: a tick in the ring, then the words struck through.
          if (s.state === 'ok') {
            const u = Math.min(ra, since);
            G.pen(ctx, [[x + 19.5, ry + 12], [x + 22.5, ry + 15.5], [x + 28.5, ry + 8]], G.HOT, 2.2, u / 0.2);
            r.lines.forEach((ln, j) => G.pen(ctx, [[x + 38, ry + 13 + j * 19], [x + 42 + G.textW(ln, font), ry + 12.5 + j * 19]], G.MID, 1.6, (u - 0.15 - j * 0.2) / 0.3));
          }
          if (s.state === 'bad') {
            const u = Math.min(ra, since);
            G.pen(ctx, [[x + 20.5, ry + 8], [x + 27.5, ry + 16]], G.CORAL, 2, u / 0.15);
            G.pen(ctx, [[x + 27.5, ry + 8], [x + 20.5, ry + 16]], G.CORAL, 2, (u - 0.1) / 0.15);
          }
          // The step being done: its ring pulses outward.
          if (s.state === 'now' && !reduceMQ.matches) {
            const p = (t % 1.4) / 1.4;
            ctx.save(); ctx.globalAlpha *= 1 - p; ctx.strokeStyle = G.ACC; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(x + 24, ry + 12, 8 + p * 9, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
          }
        });
        ctx.restore();
      }
      ctx.restore();
    }
  }

  // A generic notice: anything Jarvis wants to show on screen (parent job progress, a plan, a result, a
  // reminder). Same springs and open-from-the-corner animation as the trail card, flexible content.
  class Notice extends Card {
    set(e, k) {
      const fresh = !this.open || this.closing;
      this.show(k);
      this.title = String(e.title ?? 'Jarvis').slice(0, 60);
      this.status = String(e.status ?? '').slice(0, 30);
      this.tone = e.tone ?? (e.status === 'failed' || e.status === 'error' ? 'bad' : e.status === 'done' ? 'ok' : 'now');
      this.progress = typeof e.progress === 'number' ? clamp(e.progress, 0, 1) : null;
      this.text = String(e.text ?? '').slice(0, 500);
      this.lines = (Array.isArray(e.lines) ? e.lines : []).slice(-8).map((s) => String(s).slice(0, 160));
      this.result = String(e.result ?? '').slice(0, 600);
      this.lay = null;
      if (e.seconds) this.close(k, Math.max(1, Math.min(3600, Number(e.seconds) || 8)));
      else if (e.done) this.close(k, 10);
      k.S(fresh ? 'page' : 'tick');
    }
    width() { return Math.round(clamp(innerWidth * 0.26, 290, 390)); }
    layout() {
      const w = this.width(), tw = w - 36, rows = [];
      let y = 34;
      const put = (text, font, color, max) => {
        for (const ln of G.wrapRows(String(text), tw, font, max)) { rows.push({ text: ln, font, color, y }); y += 19; }
      };
      if (this.status) put(this.status.toUpperCase(), HEAD, G.ACC, 1);
      if (this.text) put(this.text, NOW, G.TEXT, 4);
      for (const l of this.lines) put(l, SMALL, G.DIM, 2);
      if (this.result) { y += 4; put(this.result, BODY, this.tone === 'bad' ? G.CORAL : G.MID, 5); }
      return (this.lay = { w, h: y + 14 + (this.progress == null ? 0 : 10), rows });
    }
    size() { const L = this.layout(); return { w: L.w, h: L.h }; }
    box() { return this.open && this.geo ? [this.geo.x, this.geo.y, this.geo.x + this.geo.w, this.geo.y + this.geo.h] : null; }
    draw(ctx) {
      if (!this.open || !this.geo) return;
      const { x, y } = this.geo, L = this.layout(), w = L.w, t = now(), fade = this.fade();
      const e = 1 - (1 - clamp(this.age / 0.3, 0, 1)) ** 3, a = this.age - 0.3;
      ctx.save(); ctx.globalAlpha *= fade;
      G.chrome(ctx, x, y, Math.max(16, w * e), Math.max(16, L.h * e));
      if (a > 0) {
        const warm = this.tone === 'bad' ? 'rgba(255,120,120,0.08)' : this.tone === 'ok' ? 'rgba(120,255,190,0.07)' : 'rgba(120,255,226,0.06)';
        ctx.fillStyle = warm; ctx.fillRect(x + 2, y + 2, w - 4, 24);
        ctx.fillStyle = G.DEEP; ctx.fillRect(x + 2, y + 26, w - 4, 1);
        const c = this.tone === 'bad' ? G.CORAL : this.tone === 'ok' ? G.HOT : G.ACC;
        G.pen(ctx, G.ringPts(x + 15, y + 14, 5, t * 2), c, 2.2, clamp(a / 0.3, 0, 1));
        G.typed(ctx, this.title, x + w / 2, y + 15, HEAD, G.DIM, clamp(a / 0.4, 0, 1), { anchor: 'middle' });
        ctx.save(); ctx.beginPath(); ctx.rect(x + 2, y + 27, w - 4, L.h - 29); ctx.clip();
        L.rows.forEach((r, n) => {
          const ra = a - 0.12 - n * 0.05;
          if (ra > 0) G.typed(ctx, r.text, x + 16, y + r.y + 14, r.font, r.color, clamp(ra / 0.4, 0, 1));
        });
        if (this.progress != null) {
          const py = y + L.h - 18, pw = w - 32;
          ctx.fillStyle = 'rgba(120,255,226,0.12)'; ctx.fillRect(x + 16, py, pw, 4);
          ctx.fillStyle = this.tone === 'bad' ? G.CORAL : G.ACC;
          ctx.fillRect(x + 16, py, pw * this.progress, 4);
        }
        ctx.restore();
      }
      ctx.restore();
    }
  }

  const orig = R.agentPlugin;
  R.agentPlugin = (k) => {
    const p = orig(k);
    if (!p) return p;
    const trail = new Trail(), notice = new Notice();
    const shown = () => k.presence === 'shown' || (k.presence === 'in' && k.presU > 0.72);
    const { over, update, quiet, extent } = p;
    p.quiet = () => !!quiet?.() && !trail.open && !notice.open;
    const boxes = () => [shown() ? trail.box() : null, shown() ? notice.box() : null].filter(Boolean);
    p.extent = () => {
      const e = extent?.(), bs = boxes();
      if (!bs.length) return e ?? null;
      const t = [Math.min(...bs.map((b) => b[0])), Math.min(...bs.map((b) => b[1])), Math.max(...bs.map((b) => b[2])), Math.max(...bs.map((b) => b[3]))];
      return e ? [Math.min(e[0], t[0]), Math.min(e[1], t[1]), Math.max(e[2], t[2]), Math.max(e[3], t[3])] : t;
    };
    p.over = (ctx, env) => { over(ctx, env); if (shown()) { trail.draw(ctx); notice.draw(ctx); } };
    p.update = (dt, env) => {
      update(dt, env);
      // The trail on the roomier side, away from a speech bubble beside it.
      const S = R.safe ?? { left: 0, right: 0 }, mid = (S.left + innerWidth - S.right) / 2;
      let side = k.m.x < mid ? 'right' : 'left';
      const bs = p.api?.bubble && !p.api.bubble.closing ? p.api.bubble.side : null;
      if (bs === side) side = side === 'right' ? 'left' : 'right';
      // Each card lands once on calm space and stays fixed to the screen; the second keeps clear of the first.
      trail.update(dt, k, side, 0, notice.open && notice.geo ? notice.geo : null);
      notice.update(dt, k, trail.open ? (side === 'right' ? 'left' : 'right') : side, trail.open ? 110 : 0, trail.open && trail.geo ? trail.geo : null);
    };
    if (p.api) {
      const keep = () => p.api.show?.({ summoned: true });
      p.api.cards = {
        trail: (e) => { keep(); trail.set(e, k); },
        // Anything Jarvis wants on screen: {title, status, text, lines, progress, result, tone, seconds, done}.
        notice: (e) => { keep(); notice.set(e || {}, k); },
        get open() { return trail.open || notice.open; },
      };
    }
    return p;
  };
})();
