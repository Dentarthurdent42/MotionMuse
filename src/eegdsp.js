// EEG signal conditioning — the pure, DOM-free half of the Emotiv input.
//
// Everything here is a function of numbers in and numbers out, so it is
// unit-testable without a headset (tests/unit/eegdsp.test.js). src/eeg.js owns
// the socket, the bus and the clock; this file owns what "a reliable signal"
// means.
//
// The order of defence, cheapest first:
//
//   1. Contact quality. A sensor the headset itself reports as poorly seated is
//      measuring the room, not the scalp. It is dropped before any maths runs.
//   2. Filtering (raw mode only). Emotiv's raw channels sit on a DC offset of
//      a few thousand µV, mains hum is 60 Hz in North America, and EEG worth
//      playing lives in 1–45 Hz: high-pass, low-pass, notch.
//   3. Artifact rejection. A blink or a jaw clench is ten to a hundred times
//      larger than cortical activity; one in a window swamps every band. A
//      window whose peak-to-peak passes a threshold is thrown away, not
//      averaged in.
//   4. Relative band power. Absolute µV²/Hz changes with every re-seat of the
//      headset and differs by an order of magnitude between people; a band's
//      SHARE of the total does not, which is what makes it usable as a control.
//
// Smoothing is deliberately NOT here: the bus already runs a One-Euro filter on
// every signal registered with `smooth`, the same one the camera uses.

// The five bands Cortex reports in its `pow` stream, with its own edges, so raw
// mode and band-power mode produce numbers on the same footing.
export const BANDS = [
  { id: 'theta', lo: 4,  hi: 8 },
  { id: 'alpha', lo: 8,  hi: 12 },
  { id: 'betaL', lo: 12, hi: 16 },
  { id: 'betaH', lo: 16, hi: 25 },
  { id: 'gamma', lo: 25, hi: 45 },
];
export const BAND_IDS = BANDS.map(b => b.id);

// ── Biquads (RBJ Audio EQ Cookbook) ───────────────────────────────────────
// Direct form I, state per instance. One per channel per stage.
export function makeBiquad(type, f0, fs, Q = Math.SQRT1_2) {
  const w = 2 * Math.PI * f0 / fs;
  const cw = Math.cos(w), sw = Math.sin(w);
  const a = sw / (2 * Q);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'highpass') {
    b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2;
  } else if (type === 'lowpass') {
    b0 = (1 - cw) / 2; b1 = 1 - cw;    b2 = (1 - cw) / 2;
  } else if (type === 'notch') {
    b0 = 1;            b1 = -2 * cw;   b2 = 1;
  } else throw new Error(`unknown biquad type: ${type}`);
  a0 = 1 + a; a1 = -2 * cw; a2 = 1 - a;
  const B0 = b0 / a0, B1 = b1 / a0, B2 = b2 / a0, A1 = a1 / a0, A2 = a2 / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  return {
    process(x) {
      const y = B0 * x + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      return y;
    },
    // Start from a steady input rather than from zero, so the first second of
    // a 4000 µV DC offset does not ring through the high-pass as a huge
    // "artifact" that rejects every window until it settles.
    prime(x) {
      // Steady-state output of this filter for a constant input x is
      // x * (B0 + B1 + B2) / (1 + A1 + A2): zero for a high-pass or notch at
      // DC, x for a low-pass.
      const g = (B0 + B1 + B2) / (1 + A1 + A2);
      x1 = x2 = x; y1 = y2 = x * g;
      return x * g;   // what the next stage in a chain will see
    },
    reset() { x1 = x2 = y1 = y2 = 0; },
  };
}

// The per-channel chain: 1 Hz high-pass (DC and sweat drift), 45 Hz low-pass
// (EMG and the top of the gamma band Cortex also stops at), and a notch on the
// mains frequency — 60 Hz here in Maine, 50 Hz in most of the world. The notch
// is skipped when mains sits above Nyquist (it cannot alias in, the low-pass
// already has it).
export function makeChannelFilter(fs, { mains = 60, hp = 1, lp = 45 } = {}) {
  const stages = [makeBiquad('highpass', hp, fs), makeBiquad('lowpass', Math.min(lp, fs * 0.45), fs)];
  if (mains && mains < fs / 2) stages.push(makeBiquad('notch', mains, fs, 30));
  let primed = false;
  return {
    process(x) {
      if (!primed) { stages.reduce((v, s) => s.prime(v), x); primed = true; }
      let y = x;
      for (const s of stages) y = s.process(y);
      return y;
    },
    reset() { stages.forEach(s => s.reset()); primed = false; },
  };
}

// ── Spectrum ──────────────────────────────────────────────────────────────
// In-place radix-2 FFT. n must be a power of two; at 128 Hz a 2 s window is
// 256 points, which is what Cortex uses for its own band power.
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k], ai = im[i + k];
        const br = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const bi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ar + br; im[i + k] = ai + bi;
        re[i + k + len / 2] = ar - br; im[i + k + len / 2] = ai - bi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

export const nextPow2 = n => 2 ** Math.ceil(Math.log2(Math.max(2, n)));

// Absolute power per band (arbitrary but consistent units) of one window of
// filtered samples. Hann-windowed so a band edge does not leak into its
// neighbours.
export function bandPowers(samples, fs) {
  const n = nextPow2(samples.length);
  const re = new Float64Array(n), im = new Float64Array(n);
  const m = samples.length;
  let mean = 0;
  for (let i = 0; i < m; i++) mean += samples[i];
  mean /= m || 1;
  for (let i = 0; i < m; i++) {
    const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / Math.max(1, m - 1));
    re[i] = (samples[i] - mean) * w;
  }
  fft(re, im);
  const df = fs / n;
  const out = {};
  for (const b of BANDS) {
    let p = 0;
    for (let k = Math.ceil(b.lo / df); k * df < b.hi && k <= n / 2; k++) p += re[k] * re[k] + im[k] * im[k];
    out[b.id] = p / (n * n);
  }
  return out;
}

// Each band's share of the summed power: 0–1, sums to 1. Null when there is no
// power at all (a flat or absent channel), so a caller cannot mistake silence
// for "all bands equal".
export function relativeBands(p) {
  if (!p) return null;
  let total = 0;
  for (const id of BAND_IDS) total += Math.max(0, p[id] ?? 0);
  if (!(total > 0)) return null;
  const out = {};
  for (const id of BAND_IDS) out[id] = Math.max(0, p[id] ?? 0) / total;
  return out;
}

// Mean of several per-channel band-power objects. Averaging relative powers
// (rather than absolute) stops one noisy channel with ten times the energy
// dominating the result.
export function meanBands(list) {
  const good = list.filter(Boolean);
  if (!good.length) return null;
  const out = {};
  for (const id of BAND_IDS) out[id] = good.reduce((s, b) => s + (b[id] ?? 0), 0) / good.length;
  return out;
}

// Two indices that hold up across people better than any single band:
//   engagement — β / (α + θ), Pope et al. 1995, the classic task-engagement
//                index. Rises when you concentrate.
//   relaxation — α / (α + β), rises with eyes closed or a calm, idle mind.
// Both are squashed into 0–1 (x / (1 + x) for engagement, which is unbounded).
export function indices(rel) {
  if (!rel) return null;
  const beta = rel.betaL + rel.betaH;
  const eng = beta / Math.max(1e-9, rel.alpha + rel.theta);
  return {
    engagement: eng / (1 + eng),
    relaxation: rel.alpha / Math.max(1e-9, rel.alpha + beta),
  };
}

// ── Artifacts ─────────────────────────────────────────────────────────────
// Peak-to-peak of a filtered window, in µV. Resting EEG on the scalp is tens of
// µV; a blink on a frontal sensor is 100–300; a jaw clench or a bumped sensor
// is more. 100 µV is the usual rejection line in offline EEG work; this
// defaults a little higher because consumer saline sensors are noisier.
export const DEFAULT_REJECT_UV = 150;
// Below this the "signal" is a sensor that is not touching anything.
export const FLAT_UV = 0.5;

export function peakToPeak(samples) {
  let lo = Infinity, hi = -Infinity;
  for (const v of samples) { if (v < lo) lo = v; if (v > hi) hi = v; }
  return hi - lo;
}

// Classify one channel's window: 'ok', 'artifact' (too big) or 'flat'.
export function classifyWindow(samples, { rejectUv = DEFAULT_REJECT_UV } = {}) {
  const pp = peakToPeak(samples);
  if (!Number.isFinite(pp) || pp < FLAT_UV) return 'flat';
  if (pp > rejectUv) return 'artifact';
  return 'ok';
}

// ── Cortex stream parsing ─────────────────────────────────────────────────
// The headset reports every sensor's contact quality 0–4 (4 best) in both the
// `dev` and `eq` streams. A sensor scoring below this is excluded.
export const DEFAULT_MIN_CQ = 3;

// Sensor names are whatever the headset has (5 on an Insight, 14 on an EPOC X,
// 32 on a Flex), so they are read off the `cols` Cortex returns, never assumed.
// Anything in `cols` that is not a sensor is listed here.
const NON_SENSOR = new Set([
  'COUNTER', 'INTERPOLATED', 'RAW_CQ', 'MARKER_HARDWARE', 'MARKERS', 'TIMESTAMP',
  'Battery', 'Signal', 'OVERALL', 'BatteryPercent',
  'batteryPercent', 'overall', 'sampleRateQuality',
]);

// `dev` arrives as [battery, signal, [cq per sensor…], overall, batteryPercent]
// with cols ["Battery","Signal",["AF3",…],"OVERALL","BatteryPercent"] — the
// per-sensor block is a NESTED array in both. `eq` is flat:
// ["batteryPercent","overall","sampleRateQuality","AF3",…]. This reads either.
// Returns { overall: 0–1 | null, sensors: {name: 0–4}, battery, rateOk }.
export function parseQuality(cols, row) {
  const out = { overall: null, sensors: {}, battery: null, rateOk: true };
  if (!Array.isArray(cols) || !Array.isArray(row)) return out;
  const take = (c, v) => {
    if (c === 'OVERALL' || c === 'overall') { if (Number.isFinite(v)) out.overall = v / 100; return; }
    if (c === 'BatteryPercent' || c === 'batteryPercent') { if (Number.isFinite(v)) out.battery = v / 100; return; }
    if (c === 'Battery') { if (out.battery === null && Number.isFinite(v)) out.battery = v / 4; return; }
    // -1 means more than 300 ms of data was lost in the last 2 s.
    if (c === 'sampleRateQuality') { out.rateOk = Number.isFinite(v) && v >= 0.8; return; }
    if (!NON_SENSOR.has(c) && Number.isFinite(v)) out.sensors[c] = v;
  };
  cols.forEach((c, i) => {
    // Some Cortex versions nest the per-sensor block (and OVERALL with it).
    if (Array.isArray(c)) c.forEach((name, j) => take(name, row[i]?.[j]));
    else take(c, row[i]);
  });
  // Older Cortex has no OVERALL: derive it from the sensors.
  if (out.overall === null) {
    const vals = Object.values(out.sensors);
    if (vals.length) out.overall = vals.reduce((s, v) => s + v, 0) / (4 * vals.length);
  }
  return out;
}

export const goodSensors = (sensors, minCq = DEFAULT_MIN_CQ) =>
  new Set(Object.entries(sensors).filter(([, q]) => q >= minCq).map(([n]) => n));

// `pow` cols are "AF3/theta", "AF3/alpha", … Average the RELATIVE band powers
// of the sensors in `allowed` (all sensors when allowed is null).
export function aggregatePow(cols, row, allowed = null) {
  const per = new Map();   // sensor → {band: abs}
  cols.forEach((c, i) => {
    const [sensor, band] = String(c).split('/');
    if (!band || !BAND_IDS.includes(band)) return;
    if (allowed && !allowed.has(sensor)) return;
    const v = row[i];
    if (!Number.isFinite(v)) return;
    if (!per.has(sensor)) per.set(sensor, {});
    per.get(sensor)[band] = v;
  });
  const rels = [...per.values()].map(relativeBands).filter(Boolean);
  return { bands: meanBands(rels), used: rels.length };
}

// Raw `eeg` cols → which indices are sensors. Everything that is not a known
// bookkeeping column and holds a number is a channel.
export function eegChannelIndex(cols) {
  const idx = [];
  cols.forEach((c, i) => { if (!Array.isArray(c) && !NON_SENSOR.has(c)) idx.push([c, i]); });
  return {
    channels: idx,
    interpolated: cols.indexOf('INTERPOLATED'),
  };
}

// ── Quality gate ──────────────────────────────────────────────────────────
// Hysteresis on the 0–1 overall quality: it has to climb past `on` to open and
// fall under `off` to close, so a score hovering at the line does not flicker
// the instrument in and out of silence twice a second.
export function makeGate({ on = 0.6, off = 0.45 } = {}) {
  let open = false;
  return {
    update(q) {
      if (q === null || q === undefined || Number.isNaN(q)) return open;
      if (!open && q >= on) open = true;
      else if (open && q < off) open = false;
      return open;
    },
    get open() { return open; },
    reset() { open = false; },
  };
}
