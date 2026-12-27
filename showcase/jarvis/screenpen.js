// The user's pen layer: a sheet over a frozen screenshot of the screen under the cursor where you draw on what you
// see (pen, marker, arrow, box, oval) and Done sends the marked picture to the sidecar. Opened by the pen shortcut
// or the tray menu: the sidecar captures the screen and sends pen_open with the image (a data URL), its bounds and
// pixel size in global screen points. Only the overlay whose screen shows that capture takes it. Done composites
// the backdrop and the marks into one JPEG and sends them with the marks in screen points, so the model sees the
// marked picture and hears what was circled or pointed at (marks.mjs). Cancel, Esc or stealth closes it.
(() => {
  const R = window.Jarvis;
  if (!R || typeof document === 'undefined') return;
  const ACCENT = '#78ffe2';
  const COLORS = [['#ff4d4f', 'Red'], ['#ffd43b', 'Yellow'], ['#4dabf7', 'Blue'], ['#ffffff', 'White'], [ACCENT, 'Teal']];
  const TOOLS = [['pen', 'Pen'], ['marker', 'Marker'], ['arrow', 'Arrow'], ['box', 'Box'], ['oval', 'Oval']];
  const Z = 2147483500;
  let cv = null, ctx = null, bar = null, st = null, raf = 0;
  const toolBtns = [], swatchBtns = [];
  const active = () => !!st;
  const local = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const toImg = (p) => [(p[0] - st.box.x) / st.sx, (p[1] - st.box.y) / st.sy];
  const inBox = (p) => p[0] >= st.box.x && p[1] >= st.box.y && p[0] <= st.box.x + st.box.w && p[1] <= st.box.y + st.box.h;

  function lineWidth(s, k) { return (s.tool === 'marker' ? s.w * 6 : s.w) * k; }
  function arrow(c, a, b, k) {
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]), head = 14 * k;
    c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke();
    c.beginPath();
    c.moveTo(b[0] - head * Math.cos(ang - 0.45), b[1] - head * Math.sin(ang - 0.45));
    c.lineTo(b[0], b[1]);
    c.lineTo(b[0] - head * Math.cos(ang + 0.45), b[1] - head * Math.sin(ang + 0.45));
    c.stroke();
  }
  // One stroke, in image pixels. k converts the stroke's CSS line width into image pixels (image px per CSS px).
  function drawStroke(c, s, k) {
    const pts = s.pts;
    if (!pts?.length) return;
    c.save();
    c.lineCap = 'round'; c.lineJoin = 'round';
    c.strokeStyle = s.color; c.fillStyle = s.color;
    c.globalAlpha = s.tool === 'marker' ? 0.35 : 1;
    c.lineWidth = lineWidth(s, k);
    if (s.tool === 'pen' || s.tool === 'marker') {
      if (pts.length === 1) { c.beginPath(); c.arc(pts[0][0], pts[0][1], c.lineWidth / 2, 0, Math.PI * 2); c.fill(); }
      else { c.beginPath(); c.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) c.lineTo(pts[i][0], pts[i][1]); c.stroke(); }
    } else {
      const a = pts[0], b = pts[pts.length - 1];
      if (s.tool === 'arrow') arrow(c, a, b, k);
      else if (s.tool === 'box') c.strokeRect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]));
      else { c.beginPath(); c.ellipse((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, Math.abs(b[0] - a[0]) / 2, Math.abs(b[1] - a[1]) / 2, 0, 0, Math.PI * 2); c.stroke(); }
    }
    c.restore();
  }

  function requestPaint() { if (!raf) raf = requestAnimationFrame(paint); }
  function paint() {
    raf = 0;
    if (!st || !ctx) return;
    const dpr = devicePixelRatio || 1;
    const w = Math.max(1, Math.round(innerWidth * dpr)), h = Math.max(1, Math.round(innerHeight * dpr));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (st.img.complete && st.img.naturalWidth) {
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(st.img, st.box.x * dpr, st.box.y * dpr, st.box.w * dpr, st.box.h * dpr);
    }
    if (st.strokes.length) {
      ctx.setTransform(dpr * st.sx, 0, 0, dpr * st.sy, dpr * st.box.x, dpr * st.box.y);
      for (const s of st.strokes) drawStroke(ctx, s, 1 / st.sx);
    }
  }

  function btn(label, title, fn, tone) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label; b.title = title;
    b.setAttribute('aria-label', title);
    Object.assign(b.style, {
      font: '600 12px/1 system-ui, sans-serif', color: tone === 'accent' ? '#052b25' : '#fff',
      background: tone === 'accent' ? ACCENT : tone === 'danger' ? 'rgba(255,77,79,0.22)' : 'rgba(255,255,255,0.10)',
      border: '1px solid ' + (tone === 'accent' ? ACCENT : 'rgba(255,255,255,0.18)'), borderRadius: '9px',
      padding: '8px 10px', cursor: 'pointer', whiteSpace: 'nowrap',
    });
    b.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); });
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); fn(); });
    return b;
  }
  function sep() {
    const s = document.createElement('span');
    s.style.cssText = 'width:1px;height:20px;background:rgba(255,255,255,0.18);margin:0 2px';
    return s;
  }
  function syncBar() {
    if (!st) return;
    for (const [id, b] of toolBtns) {
      const on = st.tool === id;
      b.setAttribute('aria-pressed', String(on));
      b.style.background = on ? 'rgba(120,255,226,0.24)' : 'rgba(255,255,255,0.10)';
      b.style.borderColor = on ? ACCENT : 'rgba(255,255,255,0.18)';
    }
    for (const [color, b] of swatchBtns) {
      const on = st.color === color;
      b.setAttribute('aria-pressed', String(on));
      b.style.outline = on ? '2px solid #fff' : 'none';
      b.style.outlineOffset = '2px';
      b.style.transform = on ? 'scale(1.18)' : 'scale(1)';
    }
  }

  function positionBar() {
    if (!bar || !st) return;
    // Near the top of the captured screen, kept inside this overlay.
    const bw = bar.offsetWidth || 520, bh = bar.offsetHeight || 48;
    const midX = st.box.x + Math.min(Math.max(st.box.w / 2, 0), innerWidth);
    let left, xf;
    if (bw > innerWidth - 16) { left = 8; xf = 'none'; }
    else { left = Math.min(Math.max(midX, bw / 2 + 8), innerWidth - bw / 2 - 8); xf = 'translateX(-50%)'; }
    const top = Math.min(Math.max(st.box.y + 16, 8), Math.max(8, innerHeight - bh - 8));
    bar.style.left = Math.round(left) + 'px'; bar.style.top = Math.round(top) + 'px'; bar.style.transform = xf;
  }
  const onResize = () => { positionBar(); requestPaint(); };

  function build() {
    cv = document.createElement('canvas');
    cv.setAttribute('aria-label', 'Draw on the screen');
    Object.assign(cv.style, {
      position: 'fixed', left: '0', top: '0', width: '100vw', height: '100vh', zIndex: String(Z),
      cursor: 'crosshair', touchAction: 'none', background: 'transparent',
    });
    document.body.appendChild(cv);
    ctx = cv.getContext('2d');
    if (!ctx) { cv.remove(); cv = null; return false; }

    bar = document.createElement('div');
    bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', 'Pen tools');
    Object.assign(bar.style, {
      position: 'fixed', zIndex: String(Z + 1), display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center',
      padding: '8px 10px', borderRadius: '14px', background: 'rgba(12,16,20,0.86)', color: '#fff',
      border: '1px solid rgba(255,255,255,0.16)', boxShadow: '0 8px 28px rgba(0,0,0,0.35)',
      userSelect: 'none', maxWidth: 'calc(100vw - 16px)', boxSizing: 'border-box',
    });
    toolBtns.length = 0; swatchBtns.length = 0;
    for (const [id, label] of TOOLS) {
      const b = btn(label, `Draw with the ${label.toLowerCase()}`, () => { if (st) { st.tool = id; syncBar(); } });
      toolBtns.push([id, b]); bar.append(b);
    }
    bar.append(sep());
    for (const [color, cname] of COLORS) {
      const b = document.createElement('button');
      b.type = 'button'; b.title = `Use ${cname}`; b.setAttribute('aria-label', `Use the ${cname.toLowerCase()} colour`);
      Object.assign(b.style, { width: '18px', height: '18px', padding: '0', borderRadius: '50%', background: color, border: '1px solid rgba(0,0,0,0.35)', cursor: 'pointer', transition: 'transform 80ms' });
      b.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); });
      b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (st) { st.color = color; syncBar(); } });
      swatchBtns.push([color, b]); bar.append(b);
    }
    bar.append(sep(),
      btn('Undo', 'Undo the last mark', undo),
      btn('Clear', 'Clear all marks', clearMarks),
      sep(),
      btn('Cancel', 'Close the pen without sending (Esc)', cancel, 'danger'),
      btn('Done', 'Send the marked picture', done, 'accent'));
    document.body.appendChild(bar);
    syncBar();
    positionBar();
    addEventListener('resize', onResize);

    cv.addEventListener('pointerdown', (e) => {
      if (!st || e.button !== 0 || e.target !== cv) return;
      const l = local(e);
      if (!inBox(l)) return;
      e.preventDefault();
      try { cv.setPointerCapture(e.pointerId); } catch {}
      st.pointer = e.pointerId;
      const s = { tool: st.tool, color: st.color, w: st.w, pts: [toImg(l)] };
      if (s.tool === 'arrow' || s.tool === 'box' || s.tool === 'oval') s.pts.push(s.pts[0]);
      st.strokes.push(s); st.drawing = s;
      requestPaint();
    });
    cv.addEventListener('pointermove', (e) => {
      if (!st || !st.drawing || e.pointerId !== st.pointer) return;
      const p = toImg(local(e)), s = st.drawing, last = s.pts[s.pts.length - 1];
      if (s.tool === 'pen' || s.tool === 'marker') {
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) * st.sx < 1.2) return;
        s.pts.push(p);
      } else s.pts[s.pts.length - 1] = p;
      requestPaint();
    });
    const end = (e) => {
      if (!st || !st.drawing) return;
      if (e && e.pointerId !== undefined && st.pointer !== null && e.pointerId !== st.pointer) return;
      const s = st.drawing; st.drawing = null; st.pointer = null;
      if (s.tool !== 'pen' && s.tool !== 'marker') {
        const a = s.pts[0], b = s.pts[s.pts.length - 1];
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) * st.sx < 3) st.strokes.pop(); // just a click: no shape
      }
      requestPaint();
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
    cv.addEventListener('contextmenu', (e) => e.preventDefault());
    return true;
  }

  function closeLocal(notify = true) {
    const wasOpen = !!st || !!cv || !!bar;
    removeEventListener('resize', onResize);
    if (raf) cancelAnimationFrame(raf), raf = 0;
    if (st?.img) { st.img.onload = null; st.img.onerror = null; }
    if (cv) { cv.remove(); cv = null; }
    if (bar) { bar.remove(); bar = null; }
    ctx = null; st = null;
    if (notify && wasOpen) R.screenPen.onClose?.();
  }

  function open(m) {
    if (!m || typeof m.image !== 'string' || !m.image.startsWith('data:image/') || !Array.isArray(m.bounds) || m.bounds.length !== 4 || !Array.isArray(m.pixels) || m.pixels.length !== 2) return;
    const o = R.origin ?? { x: 0, y: 0 };
    const [gx, gy, gw, gh] = m.bounds.map(Number), [pw, ph] = m.pixels.map(Number);
    if (!Number.isFinite(gx) || !Number.isFinite(gy) || !(gw > 0 && gh > 0 && pw > 0 && ph > 0)) return;
    const bx = gx - o.x, by = gy - o.y;
    // Only the overlay that shows part of this capture takes it.
    if (bx >= innerWidth || by >= innerHeight || bx + gw <= 0 || by + gh <= 0) return;
    closeLocal(false);
    const img = new Image();
    img.onload = () => { if (st?.img === img) requestPaint(); };
    img.onerror = () => { if (st?.img === img) requestPaint(); };
    img.src = m.image;
    st = {
      img, bounds: [gx, gy, gw, gh], pixels: [pw, ph],
      box: { x: bx, y: by, w: gw, h: gh }, sx: gw / pw, sy: gh / ph,
      strokes: [], tool: 'pen', color: COLORS[0][0], w: 3, drawing: null, pointer: null,
    };
    if (!build()) { st = null; R.screenPen.send?.({ type: 'pen_cancel' }); return; }
    requestPaint();
  }

  function undo() { if (!st) return; if (st.drawing) endDrawing(); st.strokes.pop(); requestPaint(); }
  function clearMarks() { if (!st) return; if (st.drawing) endDrawing(); st.strokes.length = 0; requestPaint(); }
  function endDrawing() { if (st) { st.drawing = null; st.pointer = null; } }

  function done() {
    if (!st) return;
    const cur = st;
    const [pw, ph] = cur.pixels, sx = cur.sx, sy = cur.sy, bounds = cur.bounds;
    const out = document.createElement('canvas');
    out.width = pw; out.height = ph;
    const c = out.getContext('2d');
    let url = '';
    if (c) {
      c.fillStyle = '#000'; c.fillRect(0, 0, pw, ph);
      try { c.imageSmoothingEnabled = true; c.imageSmoothingQuality = 'high'; if (cur.img.complete && cur.img.naturalWidth) c.drawImage(cur.img, 0, 0, pw, ph); } catch {}
      for (const s of cur.strokes) drawStroke(c, s, 1 / sx);
      try { url = out.toDataURL('image/jpeg', 0.9); } catch {}
    }
    // Marks in global screen points (the units marks.mjs reads), in drawing order.
    const marks = cur.strokes.map((s) => s.pts.map((p) => [Math.round((bounds[0] + p[0] * sx) * 10) / 10, Math.round((bounds[1] + p[1] * sy) * 10) / 10]));
    closeLocal();
    if (!url) { R.screenPen.send?.({ type: 'pen_cancel' }); return; }
    R.screenPen.send?.({ type: 'pen_done', image: url, marks });
  }

  function cancel() {
    if (!st) return;
    closeLocal();
    R.screenPen.send?.({ type: 'pen_cancel' });
  }

  R.screenPen = {
    open, close: () => closeLocal(), cancel, done, active,
    send: null, onClose: null,
    // The whole overlay takes clicks while the pen is open (used on Linux's hit rects).
    full: () => active(),
  };
})();
