// Cortex rows → MotionMuse numbers, with rows in the shapes Cortex sends.
//
// Run: npm run test:unit

import { test } from 'node:test';
import assert from 'node:assert/strict';

const {
  readFac, facLevels, makePulse, readDev, readEq, weakSensors, upVector, tiltBasis, tilt,
  FAC_UPPER, FAC_LOWER, LOOK_KEY,
} = await import('../../src/emotivmap.js');

const FAC = ['eyeAct', 'uAct', 'uPow', 'lAct', 'lPow'];
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test('a facial row reads by column name, not position', () => {
  const shuffled = ['lPow', 'lAct', 'uPow', 'uAct', 'eyeAct'];
  const f = readFac(shuffled, [0.7, 'clench', 0.2, 'frown', 'winkL']);
  assert.deepEqual(f, { eye: 'winkL', upper: { act: 'frown', pow: 0.2 }, lower: { act: 'clench', pow: 0.7 } });
});

test('with no column list, the documented order is assumed', () => {
  const f = readFac([], ['blink', 'surprise', 0.4, 'smile', 0.9]);
  assert.equal(f.eye, 'blink');
  assert.equal(f.upper.pow, 0.4);
  assert.equal(f.lower.act, 'smile');
});

test('each action is its own signal: its strength while reported, 0 otherwise', () => {
  const lv = facLevels(readFac(FAC, ['neutral', 'surprise', 0.6, 'clench', 0.8]));
  assert.equal(lv.eeg_brow_raise, 0.6);
  assert.equal(lv.eeg_brow_furrow, 0);
  assert.equal(lv.eeg_clench, 0.8);
  for (const k of ['eeg_smile', 'eeg_laugh', 'eeg_smirk_l', 'eeg_smirk_r']) assert.equal(lv[k], 0, k);
  assert.equal(lv[LOOK_KEY], 0);
  // Every mapped action has a level, so a cable never reads a missing key.
  for (const k of [...Object.values(FAC_UPPER), ...Object.values(FAC_LOWER), LOOK_KEY]) assert.ok(k in lv, k);
});

test('looking left and right is a held −1 / +1', () => {
  assert.equal(facLevels(readFac(FAC, ['lookL', 'neutral', 0, 'neutral', 0]))[LOOK_KEY], -1);
  assert.equal(facLevels(readFac(FAC, ['lookR', 'neutral', 0, 'neutral', 0]))[LOOK_KEY], 1);
});

test('strengths are clamped and junk reads as 0', () => {
  const f = readFac(FAC, ['neutral', 'frown', 3, 'smile', 'n/a']);
  assert.equal(f.upper.pow, 1);
  assert.equal(f.lower.pow, 0);
});

test('a wink reported over several samples is one pulse', () => {
  const p = makePulse(220);
  p.fire(0);
  assert.equal(p.value(100), 1);
  p.fire(120);                       // the same wink, reported again
  assert.equal(p.value(300), 1, 'extended, not restarted as a second event');
  assert.equal(p.value(341), 0);
  p.fire(500); p.reset();
  assert.equal(p.value(501), 0);
});

test('contact quality: the overall figure is a percentage among 0–4 grades', () => {
  const cols = ['Battery', 'Signal', ['AF3', 'T7', 'O1', 'OVERALL'], 'BatteryPercent'];
  const d = readDev(cols, [4, 1, [4, 2, 0, 75], 88]);
  assert.equal(d.contact, 0.75);
  assert.deepEqual(d.sensors, { AF3: 4, T7: 2, O1: 0 });
  assert.equal(d.battery, 88);
  assert.equal(readDev(['Battery'], [4]), null, 'no sensor list, no reading');
});

test('signal quality reads every sensor column after the three fixed ones', () => {
  const cols = ['batteryPercent', 'overall', 'sampleRateQuality', 'AF3', 'O2'];
  const q = readEq(cols, [90, 62, 1, 4, 1]);
  assert.equal(q.signal, 0.62);
  assert.deepEqual(q.sensors, { AF3: 4, O2: 1 });
});

test('weak sensors are named worst first', () => {
  assert.deepEqual(weakSensors({ AF3: 4, O1: 1, T8: 0, C3: 2, Pz: 3 }), ['T8', 'O1', 'C3']);
  assert.deepEqual(weakSensors({ A: 0, B: 0, C: 0, D: 0, E: 0 }, 2), ['A', 'B']);
  assert.deepEqual(weakSensors(undefined), []);
});

test('up comes from the quaternion when there is one, else the accelerometer', () => {
  const qcols = ['COUNTER_MEMS', 'Q0', 'Q1', 'Q2', 'Q3'];
  assert.deepEqual(upVector(qcols, [1, 1, 0, 0, 0]), [0, 0, 1], 'identity rotation leaves z up');
  // 90° about x carries z to −y.
  const h = Math.SQRT1_2;
  const up = upVector(qcols, [1, h, h, 0, 0]);
  close(up[0], 0); close(up[1], -1); close(up[2], 0);
  const acc = upVector(['ACCX', 'ACCY', 'ACCZ'], [0, 3, 4]);
  close(acc[1], 0.6); close(acc[2], 0.8);
  assert.equal(upVector(['GYROX'], [1]), null);
});

test('tilt is zero at rest and the sine of the angle away from it, on two independent axes', () => {
  const rest = [0, 0.6, 0.8];
  const b = tiltBasis(rest);
  close(Math.hypot(...b.e1), 1); close(Math.hypot(...b.e2), 1);
  const [a0, b0] = tilt(rest, b);
  close(a0, 0); close(b0, 0);
  // Tip 30° toward e1: A reads sin 30°, B stays 0.
  const t = Math.PI / 6;
  const up = rest.map((r, i) => Math.cos(t) * r + Math.sin(t) * b.e1[i]);
  const [a1, b1] = tilt(up, b);
  close(a1, 0.5); close(b1, 0);
  assert.deepEqual(tilt(null, b), [0, 0]);
});
