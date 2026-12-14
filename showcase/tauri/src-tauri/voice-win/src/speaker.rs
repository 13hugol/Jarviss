// Speaker verification for the wake phrase: is this the owner's voice saying "Hey Jarvis"?
// A WeSpeaker ResNet34 embedding model (onnx-community/wespeaker-voxceleb-resnet34-LM) over the exact
// frontend it was exported with (WeSpeakerFeatureExtractor: x32768, DC removal, pre-emphasis 0.97, Hamming
// 400/160, FFT 512 power spectrum, Kaldi mel 80 bins triangularised in mel space, log with the float32-eps
// floor, per-mel mean norm). Enrollment collects embeddings from successful wakes; the gate compares a new
// wake's embedding (cosine) with the centroid. Everything fails open: no model, no enrollment, any error —
// the wake proceeds exactly as before, so this can only ever refuse when it is sure.

pub const MEL_BINS: usize = 80;
pub const EMBED_DIMS: usize = 256; // last_hidden_state of the ResNet34-LM export
const MEL_FLOOR: f64 = 1.192092955078125e-07;

fn hertz_to_mel(f: f64) -> f64 { 1127.0 * (1.0 + f / 700.0).ln() }

/// The 80 Kaldi triangular filters over the 257 one-sided FFT bins (8000 Hz Nyquist at 16 kHz).
fn mel_filters() -> Vec<[f32; 257]> {
    let (minf, maxf) = (20.0f64, 8000.0f64);
    let (lo, hi) = (hertz_to_mel(minf), hertz_to_mel(maxf));
    let pts: Vec<f64> = (0..=MEL_BINS + 1).map(|i| lo + (hi - lo) * i as f64 / (MEL_BINS + 1) as f64).collect();
    let fft_mel: Vec<f64> = (0..257).map(|k| hertz_to_mel(k as f64 * 8000.0 / 256.0)).collect();
    let mut out = vec![[0f32; 257]; MEL_BINS];
    for m in 0..MEL_BINS {
        let (left, center, right) = (pts[m], pts[m + 1], pts[m + 2]);
        for (k, fx) in fft_mel.iter().enumerate() {
            let w = if *fx >= left && *fx <= center {
                (fx - left) / (center - left)
            } else if *fx > center && *fx <= right {
                (right - fx) / (right - center)
            } else { 0.0 };
            out[m][k] = w as f32;
        }
    }
    out
}

/// Log-mel frames [T][80] after per-mel mean norm, the model's input features.
pub fn fbank(samples: &[f32]) -> Vec<f32> {
    let wave: Vec<f64> = samples.iter().map(|x| *x as f64 * 32768.0).collect();
    let filters = mel_filters();
    let mut frames: Vec<[f32; MEL_BINS]> = Vec::new();
    let num_frames = if wave.len() < 400 { 9 } else { (1 + (wave.len() - 400) / 160).max(9) };
    // Trig tables for the 512-point DFT.
    let mut cos_t = [0f64; 512];
    let mut sin_t = [0f64; 512];
    for m in 0..512 { let a = 2.0 * std::f64::consts::PI * m as f64 / 512.0; cos_t[m] = a.cos(); sin_t[m] = a.sin(); }
    let window: Vec<f64> = (0..400).map(|n| 0.54 - 0.46 * (2.0 * std::f64::consts::PI * n as f64 / 399.0).cos()).collect();
    for fi in 0..num_frames {
        let offset = fi * 160;
        let copy = if offset >= wave.len() { 0 } else { (wave.len() - offset).min(400) };
        let mut buf = [0f64; 512];
        buf[..copy].copy_from_slice(&wave[offset..offset + copy]);
        if copy > 0 {
            let mean = buf[..copy].iter().sum::<f64>() / copy as f64;
            for x in &mut buf[..copy] { *x -= mean; }
            for j in (1..copy).rev() { let prev = buf[j - 1]; buf[j] -= 0.97 * prev; }
            buf[0] *= 1.0 - 0.97;
        }
        for j in 0..400 { buf[j] *= window[j]; }
        let mut power = [0f64; 257];
        for k in 0..257 {
            let (mut re, mut im) = (0f64, 0f64);
            for n in 0..400 {
                let m = (k * n) % 512;
                re += buf[n] * cos_t[m];
                im -= buf[n] * sin_t[m];
            }
            power[k] = re * re + im * im;
        }
        let mut feat = [0f32; MEL_BINS];
        for (m, f) in filters.iter().enumerate() {
            let e: f64 = f.iter().zip(power.iter()).map(|(w, p)| *w as f64 * *p).sum();
            feat[m] = e.max(MEL_FLOOR).ln() as f32;
        }
        frames.push(feat);
    }
    // Per-mel mean norm (the extractor's global centering when fbank_centering_span is null).
    let t = frames.len().max(1) as f32;
    let mut mean = [0f32; MEL_BINS];
    for f in &frames { for m in 0..MEL_BINS { mean[m] += f[m] / t; } }
    let mut out = Vec::with_capacity(frames.len() * MEL_BINS);
    for f in &frames { for m in 0..MEL_BINS { out.push(f[m] - mean[m]); } }
    out
}

pub fn cosine(a: &[f32], b: &[f32]) -> f32 {
    let n = a.len().min(b.len());
    if n == 0 { return 0.0; }
    let (mut dot, mut na, mut nb) = (0f32, 0f32, 0f32);
    for i in 0..n { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    if na <= 0.0 || nb <= 0.0 { return 0.0; }
    dot / (na.sqrt() * nb.sqrt())
}

pub fn load_session(path: &str) -> Option<ort::session::Session> {
    let env = ort::environment::init().with_name("jarvis-speaker").build().ok()?;
    ort::session::Session::builder(&env).ok()?.commit_from_file(path).ok()
}

/// One embedding for a 16 kHz mono segment; None on any model/runtime problem (callers fail open).
pub fn embed(session: &mut ort::session::Session, samples: &[f32]) -> Option<Vec<f32>> {
    let feats = fbank(samples);
    let frames = feats.len() / MEL_BINS;
    if frames == 0 { return None; }
    let tensor = ort::value::Tensor::<f32>::from_array((ort::value::Shape::new([1i64, frames as i64, MEL_BINS as i64]), feats)).ok()?;
    let out_name = session.outputs().first()?.name().to_string();
    let outputs = session.run(ort::inputs![tensor]).ok()?;
    let v = outputs.get(out_name.as_str())?;
    let data: Vec<f32> = v.try_extract_array::<f32>().ok()?.iter().copied().collect();
    if data.is_empty() || data.iter().any(|x| !x.is_finite()) { return None; }
    Some(data.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn silence_is_zero_after_centering() {
        let out = fbank(&[0.0; 16_000]);
        assert_eq!(out.len(), 9 * 0 + ((1 + (16_000 - 400) / 160)) * MEL_BINS);
        assert!(out.iter().all(|x| x.abs() < 1e-3), "constant log-floor features center to ~0");
    }

    #[test]
    fn tone_has_finite_varying_features() {
        let samples: Vec<f32> = (0..16_000).map(|i| ((i as f32 / 16.0).sin()) * 0.3).collect();
        let out = fbank(&samples);
        assert!(out.iter().all(|x| x.is_finite()));
        assert!(out.iter().any(|x| x.abs() > 0.5));
    }

    #[test]
    fn cosine_basics() {
        assert!((cosine(&[1.0, 0.0], &[1.0, 0.0]) - 1.0).abs() < 1e-6);
        assert!(cosine(&[1.0, 0.0], &[0.0, 1.0]).abs() < 1e-6);
        assert_eq!(cosine(&[], &[1.0]), 0.0);
    }

    #[test]
    fn probe_model_shapes() {
        let Ok(path) = std::env::var("SPEAKER_MODEL_PATH") else { return };
        let mut session = load_session(&path).expect("load model");
        for i in session.inputs() { eprintln!("INPUT {:?}", i); }
        for o in session.outputs() { eprintln!("OUTPUT {:?}", o); }
        let samples: Vec<f32> = (0..48_000).map(|i| ((i as f32 / 16.0).sin()) * 0.3 + ((i as f32 / 7.0).sin()) * 0.05).collect();
        let e = embed(&mut session, &samples).expect("embed");
        eprintln!("embedding len={} first={:?}", e.len(), &e[..4.min(e.len())]);
        assert_eq!(e.len(), EMBED_DIMS);
        assert!(e.iter().all(|x| x.is_finite()));
    }
}
