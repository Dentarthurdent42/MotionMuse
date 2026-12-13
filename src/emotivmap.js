// Cortex rows → the numbers MotionMuse plays.
//
// Every Cortex data sample is a bare array whose meaning lives in the column
// list the subscribe reply carried. These functions read a row against its
// columns and return plain values; src/emotiv.js puts them on the bus. Pure and
// DOM-free, so each one is pinned by tests/unit/emotivmap.test.js with rows in
// the shapes Cortex actually sends.

// ── Facial expressions (`fac`) ──────────────────────────────────────────────
//
// [eyeAct, uAct, uPow, lAct, lPow]: one eye event, one upper-face action with
// its strength, one lower-face action with its strength. Cortex reports a
// single action per region at a time, so each action becomes its own signal —
// its strength while it is the one reported, 0 otherwise — and a cable wired
// to "clench" means clench whatever else the face is doing.
//
// These are muscle and eye signals that the EEG sensors pick up, which is why
// they are the dependable part of a headset: a clench or a wink is large,
// deliberate, and rare by accident.

export const FAC_UPPER = { surprise: 'eeg_brow_raise', frown: 'eeg_brow_furrow' };
export const FAC_LOWER = {
  clench: 'eeg_clench', smile: 'eeg_smile', laugh: 'eeg_laugh',
  smirkLeft: 'eeg_smirk_l', smirkRight: 'eeg_smirk_r',
};
// Eye events are instants, not levels: a wink is reported for a moment and is
// gone. They become pulses (see makePulse) so a once-a-frame cable sees them.
export const FAC_PULSES = { blink: 'eeg_blink', winkL: 'eeg_wink_l', winkR: 'eeg_wink_r' };
// Looking left or right is held for as long as the eyes stay there.
export const LOOK_KEY = 'eeg_look_x';

const FAC_COLS = ['eyeAct', 'uAct', 'uPow', 'lAct', 'lPow'];

const at = (cols, row, name, fallback) => {
  const i = cols.indexOf(name);
  return row[i >= 0 ? i : fallback];
};
// Number.isFinite never coerces, so a string or null from Cortex reads as 0.
const num = v => (Number.isFinite(v) ? v : 0);
const clamp01 = v => Math.max(0, Math.min(1, v));

export function readFac(cols, row) {
  const c = cols?.length ? cols : FAC_COLS;
  return {
    eye:   String(at(c, row, 'eyeAct', 0) ?? 'neutral'),
    upper: { act: String(at(c, row, 'uAct', 1) ?? 'neutral'), pow: clamp01(num(at(c, row, 'uPow', 2))) },
    lower: { act: String(at(c, row, 'lAct', 3) ?? 'neutral'), pow: clamp01(num(at(c, row, 'lPow', 4))) },
  };
}

// Every held facial signal, keyed by bus key. Pulses are not here: they are
// timed, not read off one row.
export function facLevels(fac) {
  const out = {};
  for (const [act, key] of Object.entries(FAC_UPPER)) out[key] = fac.upper.act === act ? fac.upper.pow : 0;
  for (const [act, key] of Object.entries(FAC_LOWER)) out[key] = fac.lower.act === act ? fac.lower.pow : 0;
  out[LOOK_KEY] = fac.eye === 'lookL' ? -1 : fac.eye === 'lookR' ? 1 : 0;
  return out;
}

// A pulse that holds 1 for `holdMs` after each firing. Firing again while it
// is high extends it, so a wink reported over several samples is one pulse.
export function makePulse(holdMs) {
  let until = -Infinity;
  return {
    fire(now) { until = now + holdMs; },
    value(now) { return now < until ? 1 : 0; },
    reset() { until = -Infinity; },
  };
}

// ── Sensor quality (`dev`, `eq`) ────────────────────────────────────────────
//
// Two streams answer two questions. `dev` is contact: is each electrode
// touching skin well enough to read anything. `eq` is signal: is what arrives
// actually EEG rather than muscle, movement or mains hum. Both grade each
// sensor 0 (nothing) to 4 (good), and both carry an overall figure that is a
// PERCENTAGE, not a grade — sat in the same row as the grades.
//
//   dev cols: ["Battery", "Signal", [<sensor names>…, "OVERALL"], "BatteryPercent"]
//   eq  cols: ["batteryPercent", "overall", "sampleRateQuality", <sensor names>…]

export function readDev(cols, row) {
  const namesAt = (cols ?? []).findIndex(c => Array.isArray(c));
  if (namesAt < 0 || !Array.isArray(row?.[namesAt])) return null;
  const sensors = {};
  let overall = null;
  cols[namesAt].forEach((name, i) => {
    const v = row[namesAt][i];
    if (!Number.isFinite(v)) return;
    if (name === 'OVERALL') overall = clamp01(v / 100);
    else sensors[name] = v;
  });
  const batt = at(cols, row, 'BatteryPercent', -1);
  return { contact: overall, sensors, battery: Number.isFinite(batt) ? batt : null };
}

export function readEq(cols, row) {
  if (!cols?.length || !row?.length) return null;
  const overall = at(cols, row, 'overall', -1);
  const sensors = {};
  cols.forEach((name, i) => {
    if (['batteryPercent', 'overall', 'sampleRateQuality'].includes(name)) return;
    if (Number.isFinite(row[i])) sensors[name] = row[i];
  });
  return { signal: Number.isFinite(overall) ? clamp01(overall / 100) : null, sensors };
}

// The sensors worth looking at, worst first: anything graded under 3 of 4.
// With 32 electrodes, "contact 81%" says less than "O1, T8 are poor".
export function weakSensors(sensors, limit = 4) {
  return Object.entries(sensors ?? {})
    .filter(([, g]) => g < 3)
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([name]) => name);
}

// ── Head motion (`mot`) ─────────────────────────────────────────────────────
//
// Which way is up, in the headset's own frame. Newer headsets report a fused
// orientation quaternion (Q0..Q3); older ones raw accelerometer axes, which
// at rest point along gravity. Either gives a direction that moves as the head
// tilts, and that is all a tilt needs.

const unit = v => {
  const n = Math.hypot(v[0], v[1], v[2]);
  return n > 1e-9 ? [v[0] / n, v[1] / n, v[2] / n] : null;
};
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

export function upVector(cols, row) {
  const get = name => {
    const i = (cols ?? []).indexOf(name);
    return i >= 0 && Number.isFinite(row?.[i]) ? row[i] : null;
  };
  const [w, x, y, z] = ['Q0', 'Q1', 'Q2', 'Q3'].map(get);
  if ([w, x, y, z].every(v => v !== null)) {
    // The unit z axis rotated by the quaternion — the third column of its
    // rotation matrix.
    return unit([2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y)]);
  }
  const acc = ['ACCX', 'ACCY', 'ACCZ'].map(get);
  if (acc.every(v => v !== null)) return unit(acc);
  return null;
}

// Two directions at right angles to the resting "up", fixed when the player
// zeroes. Which of them is a nod and which a sideways tilt depends on how the
// headset sits — a Flex's box rides at the back of the head, an EPOC X's on
// the side — so they are offered as A and B rather than guessed.
export function tiltBasis(rest) {
  const r = unit(rest);
  if (!r) return null;
  // The sensor axis least aligned with rest, made orthogonal to it.
  const k = [0, 1, 2].reduce((m, i) => (Math.abs(r[i]) < Math.abs(r[m]) ? i : m), 0);
  const axis = [0, 0, 0];
  axis[k] = 1;
  const d = dot(axis, r);
  const e1 = unit([axis[0] - d * r[0], axis[1] - d * r[1], axis[2] - d * r[2]]);
  return { e1, e2: cross(r, e1) };
}

// Sines of the tilt from rest along A and B: 0 at rest, ±0.5 at 30°, ±1 at 90°.
export function tilt(up, basis) {
  if (!up || !basis) return [0, 0];
  return [dot(up, basis.e1), dot(up, basis.e2)];
}
