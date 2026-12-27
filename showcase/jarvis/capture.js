// Camera photo and short video capture for moments. The overlay webview is the window with the camera and media
// stack, so the shell forwards { kind: 'capture', id, mode: 'photo' | 'video', seconds } here and the answer goes
// back to the sidecar as capture_done (same id) through sidecar_send: { ok: true, mediaType, data } with base64, or
// { ok: false, error } when there is no camera, permission was refused or the recording came back empty. Nothing
// is ever faked: an unavailable camera says so plainly.
(() => {
  const R = window.Jarvis;
  if (!R) return;
  const send = (msg) => window.__TAURI__?.core?.invoke('sidecar_send', { msg }).catch(() => {});
  const stop = (stream) => { try { for (const t of stream?.getTracks?.() ?? []) t.stop(); } catch { /* already gone */ } };
  const toBase64 = (blob) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result ?? '').replace(/^data:[^;]+;base64,/, ''));
    r.onerror = () => reject(new Error('Could not read the capture.'));
    r.readAsDataURL(blob);
  });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  async function photo() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This window has no camera access.');
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    const v = document.createElement('video');
    try {
      v.muted = true; v.playsInline = true; v.srcObject = stream;
      await new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('The camera did not answer.')), 9000);
        v.onloadedmetadata = () => { clearTimeout(timer); res(); };
        v.onerror = () => { clearTimeout(timer); rej(new Error('The camera could not start.')); };
      });
      await v.play().catch(() => {});
      await wait(350); // let the camera expose its first frame
      const w = v.videoWidth || 1280, h = v.videoHeight || 720;
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      if (!ctx) throw new Error('Could not read the camera frame.');
      ctx.drawImage(v, 0, 0, w, h);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
      if (!blob?.size) throw new Error('The camera frame came back empty.');
      return { mediaType: 'image/jpeg', data: await toBase64(blob) };
    } finally {
      v.onloadedmetadata = null; v.onerror = null; v.srcObject = null;
      stop(stream);
    }
  }

  async function video(seconds) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This window has no camera access.');
    if (typeof MediaRecorder === 'undefined') throw new Error('This window cannot record video.');
    const secs = Math.max(1, Math.min(30, Number(seconds) || 5));
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: true })
      .catch(() => navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }));
    try {
      const types = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
      const mimeType = types.find((t) => window.MediaRecorder?.isTypeSupported?.(t)) ?? '';
      const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
      let stopTimer = 0, capTimer = 0;
      try {
        await new Promise((resolve, reject) => {
          rec.onstop = () => resolve();
          rec.onerror = () => reject(new Error('Recording failed.'));
          stopTimer = setTimeout(() => {
            try { if (rec.state !== 'inactive') rec.stop(); } catch { resolve(); }
          }, secs * 1000);
          capTimer = setTimeout(() => {
            try { if (rec.state !== 'inactive') rec.stop(); } catch { /* ignore */ }
            reject(new Error('Recording did not finish in time.'));
          }, (secs + 5) * 1000);
          rec.start(250);
        });
      } finally {
        clearTimeout(stopTimer); clearTimeout(capTimer);
        rec.ondataavailable = null; rec.onstop = null; rec.onerror = null;
        try { if (rec.state !== 'inactive') rec.stop(); } catch { /* already stopped */ }
      }
      const type = rec.mimeType || mimeType || 'video/webm';
      const blob = new Blob(chunks, { type });
      if (!blob.size) throw new Error('The recording came back empty.');
      return { mediaType: type.split(';')[0].trim(), data: await toBase64(blob) };
    } finally { stop(stream); }
  }

  R.capture = async (m) => {
    if (!m) { send({ type: 'capture_done', id: null, ok: false, error: 'Missing capture request.' }); return; }
    try {
      const out = m.mode === 'video' ? await video(m.seconds) : await photo();
      send({ type: 'capture_done', id: m.id ?? null, ok: true, ...out });
    } catch (e) {
      const error = String((e?.message ?? e) || 'Capture failed.').slice(0, 300);
      send({ type: 'capture_done', id: m.id ?? null, ok: false, error });
    }
  };
})();
