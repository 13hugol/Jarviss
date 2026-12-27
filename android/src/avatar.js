// Reuses the PC app's exact window.Jarvis LED dot-matrix renderer (core.js + jarvis.js + people.js + 10-dither.js)
// for both the header avatar and the live animated Look tiles on the Appearance page.
const LED = [[4, 16, 18], [14, 92, 96], [40, 196, 184], [120, 255, 226], [230, 255, 250]];
const ACT_SECS = { hype: 2.8, upset: 3.4, wave: 3.1, remind: 3.1, motivate: 3.1 };
const POSES = {
  think: (t) => ({ arms: 1, tl: [-0.08, 0.5 + Math.sin(t * 2) * 0.03], tr: [0.98, 0.34], mouth: Math.sin(t * 0.9) > 0.6 ? 'o' : 'flat', brow: 'raised' }),
  concerned: () => ({ arms: 0.7, tl: [-0.45, 0.95], tr: [0.45, 0.95], mouth: 'frown', brow: 'raised' }),
  talk: (t) => ({ mode: 'talk', voice: 0.55 + 0.35 * Math.abs(Math.sin(t * 10)), arms: 0.4, tl: [-0.2, 0.8], tr: [0.2, 0.8] }),
  listen: (t) => ({ mode: 'listen', heard: 0.35 + 0.3 * Math.abs(Math.sin(t * 4)) }),
};

export function createAvatarHost({ isReduced = () => false, isEco = () => true, isActive = () => false } = {}) {
  const live = new Set();
  let pointer = null;
  let lastFrame = 0;
  let rafId = 0;
  let running = false;

  const schedule = () => {
    if (!running || rafId || document.hidden) return;
    rafId = requestAnimationFrame(loop);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      lastFrame = 0;
    } else if (running && live.size) {
      schedule();
    }
  });

  window.addEventListener('pointermove', (e) => { pointer = [e.clientX, e.clientY]; }, { passive: true });
  document.addEventListener('mouseleave', () => { pointer = null; });

  function mount(canvas, w, h, { look = 'jarvis', y = 0.55, form = 'default' } = {}) {
    if (!window.Jarvis?.ditherKit || !canvas) return null;
    // Cap DPR to 1.5 (cuts OLED pixel fill rate ~44% vs 2x / ~75% vs 3x while staying crisp dot-matrix).
    const dpr = Math.min(isEco() ? 1.5 : 2, window.devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    const z = 0.5, unit = 340;
    const lw = w / z, lh = h / z;
    const env = {
      w: lw, h: lh, dpr, t: 0, unit, transparent: true,
      spawn: { x: lw / 2, y: lh * y },
      safe: { left: 0, right: 0, top: 0, bottom: 0 },
      mouse: { x: lw / 2, y: lh * y, inside: false, active: false },
      sleepy: 0, reduced: isReduced(),
    };
    let K = null, clock = 0, actUntil = 0;
    const me = {
      pose: null, look, form,
      kit: window.Jarvis.ditherKit({
        id: 'panel', label: 'Panel', matrix: true, pixel: 1.3, glow: 0.55, speed: 80, pal: LED,
        plugin: (kit) => { K = kit; return { busy: () => true, pose: () => (clock < actUntil ? null : POSES[me.pose]?.(clock) ?? null) }; },
      }).create(env),
      act(name) { if (!K || isReduced()) return; K.startAct(name); actUntil = clock + (ACT_SECS[name] ?? 3); },
      setLook(l) { if (l === me.look) return; me.look = l; me.kit.setLook(l); },
      setForm(f) { if (f === me.form) return; me.form = f; me.kit.setForm(f); },
      appear(v = 'materialize') { me.kit.appear(isReduced() ? 'crt' : v, lw / 2, lh * y); },
      step(dt) {
        clock += dt; env.t += dt; env.reduced = isReduced();
        const r = canvas.getBoundingClientRect();
        if (pointer) Object.assign(env.mouse, { x: (pointer[0] - r.left) / z, y: (pointer[1] - r.top) / z, inside: true, active: true });
        else Object.assign(env.mouse, { x: lw * 1.4, y: lh * y, inside: true, active: true });
        me.kit.update(dt, env);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.setTransform(dpr * z, 0, 0, dpr * z, 0, 0);
        ctx.save(); me.kit.draw(ctx, env); ctx.restore();
      },
    };
    me.kit.setLook(look);
    me.kit.setForm(form);
    me.kit.resize(env);
    me.kit.mover.anchor = { x: lw / 2, y: lh * y, r: 1.5 };
    me.kit.appear(isReduced() ? 'crt' : 'materialize', lw / 2, lh * y);
    live.add({ me, canvas });
    if (!running) { running = true; schedule(); }
    return me;
  }

  function loop(now) {
    rafId = 0;
    if (document.hidden) { lastFrame = 0; return; }
    // Adaptive FPS: 12 FPS idle / 24 FPS active in eco mode; 24 FPS idle / 30 FPS active otherwise.
    // Eliminates 60-120 Hz redraws on OLED phones.
    const eco = isEco();
    const minInterval = isActive() ? (eco ? 42 : 33) : (eco ? 84 : 42);
    if (lastFrame && now - lastFrame < minInterval) {
      schedule();
      return;
    }
    const dt = Math.min(0.1, (now - (lastFrame || now)) / 1000);
    lastFrame = now;
    for (const { me, canvas } of live) {
      if (canvas.isConnected && canvas.offsetParent !== null) me.step(dt);
    }
    schedule();
  }

  return { mount, wake: schedule };
}
