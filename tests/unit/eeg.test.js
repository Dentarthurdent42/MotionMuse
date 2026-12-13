// Decoding Emotiv Cortex stream samples into bus values (src/eeg.js).
// The column lists are the shapes Cortex returns from `subscribe` for an
// EPOC-family headset; the rows are made up.
//
// Run: npm run test:unit

import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const { decodePow, decodeMet, decodeFac, decodeCom, decodeDev, readAcc, tiltAxes, tiltAngles } =
  await import('../../src/eeg.js');

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test('band power becomes each band\'s share, averaged over channels', () => {
  const cols = ['AF3/theta', 'AF3/alpha', 'AF3/betaL', 'AF3/betaH', 'AF3/gamma',
                'O1/theta',  'O1/alpha',  'O1/betaL',  'O1/betaH',  'O1/gamma'];
  // Channel means: theta 2, alpha 4, betaL 1, betaH 2, gamma 1 → total 10.
  const out = decodePow(cols, [1, 2, 1, 2, 1, 3, 6, 1, 2, 1]);
  near(out.eeg_theta, 0.2); near(out.eeg_alpha, 0.4);
  near(out.eeg_beta_lo, 0.1); near(out.eeg_beta_hi, 0.2); near(out.eeg_gamma, 0.1);
  const sum = Object.values(out).reduce((a, v) => a + v, 0);
  near(sum, 1);
});

test('band power leaves out channels without contact', () => {
  const cols = ['AF3/theta', 'AF3/alpha', 'O1/theta', 'O1/alpha'];
  const row = [1, 3, 50, 50];               // O1 is unplaced: loud, flat noise
  near(decodePow(cols, row).eeg_alpha, 53 / 104);
  near(decodePow(cols, row, { AF3: 4, O1: 0 }).eeg_alpha, 0.75);
  assert.deepEqual(decodePow(cols, row, { AF3: 1, O1: 0 }), {});
});

test('band power with no signal sets nothing rather than dividing by zero', () => {
  assert.deepEqual(decodePow(['AF3/theta', 'AF3/alpha'], [0, 0]), {});
  assert.deepEqual(decodePow(['AF3/theta'], [null]), {});
});

test('performance metrics skip inactive ones and accept both focus spellings', () => {
  const v2 = ['eng.isActive', 'eng', 'exc.isActive', 'exc', 'lex', 'str.isActive', 'str',
              'rel.isActive', 'rel', 'int.isActive', 'int', 'foc.isActive', 'foc'];
  const out = decodeMet(v2, [true, 0.6, false, 0.9, 0.5, true, 0.3, true, 0.7, true, 0.4, true, 0.8]);
  assert.deepEqual(out, { eeg_engage: 0.6, eeg_stress: 0.3, eeg_relax: 0.7, eeg_interest: 0.4, eeg_attention: 0.8 });
  const v3 = ['attention.isActive', 'attention'];
  assert.deepEqual(decodeMet(v3, [true, 0.55]), { eeg_attention: 0.55 });
});

test('facial actions: blink pulses, upper and lower face carry their power', () => {
  const cols = ['eyeAct', 'uAct', 'uPow', 'lAct', 'lPow'];
  assert.deepEqual(decodeFac(cols, ['blink', 'surprise', 0.7, 'clench', 0.9]),
    { eeg_blink: 1, eeg_brow: 0.7, eeg_clench: 0.9 });
  assert.deepEqual(decodeFac(cols, ['neutral', 'frown', 0.2, 'laugh', 0.5]),
    { eeg_frown: 0.2, eeg_smile: 0.5 });
  assert.deepEqual(decodeFac(cols, ['neutral', 'neutral', 0, 'neutral', 0]), {});
});

test('mental command: neutral sets no power but still names the action', () => {
  assert.deepEqual(decodeCom(['act', 'pow'], ['push', 0.6]), { action: 'push', values: { eeg_command: 0.6 } });
  assert.deepEqual(decodeCom(['act', 'pow'], ['neutral', 0]), { action: 'neutral', values: {} });
});

test('device stream: contact quality excludes the overall entry', () => {
  const cols = ['battery', 'signal', ['AF3', 'F7', 'OVERALL'], 'batteryPercent'];
  const out = decodeDev(cols, [3, 1, [4, 1, 0], 72]);
  near(out.contact, 5 / 8); assert.equal(out.battery, 72);
  assert.deepEqual(out.quality, { AF3: 4, F7: 1 });
  assert.equal(out.good, 1); assert.equal(out.total, 2);
});

test('battery percent is read whichever way Cortex capitalises it', () => {
  const cols = ['Battery', 'Signal', ['Cz', 'OVERALL'], 'BatteryPercent'];
  const out = decodeDev(cols, [4, 1, [0, 0], 92]);
  assert.equal(out.battery, 92); assert.equal(out.good, 0); assert.equal(out.total, 1);
});

test('head tilt is read from gravity, along axes learned from a right tilt', () => {
  // The Flex's IMU lies on its side: gravity on the sensor's X axis.
  const cols = ['COUNTER_MEMS', 'INTERPOLATED_MEMS', 'Q0', 'Q1', 'Q2', 'Q3', 'ACCX', 'ACCY', 'ACCZ'];
  const up = readAcc(cols, [0, 0, 1, 0, 0, 0, 1, 0, 0]);
  assert.deepEqual(up, [1, 0, 0]);
  assert.equal(readAcc(cols, [0, 0, 1, 0, 0, 0, 0, 0, 0]), null);   // no reading yet
  assert.equal(readAcc(['ACCX'], [1]), null);
  const r = d => d * Math.PI / 180;
  // Calibration: tilting right swings gravity 25° towards sensor −Y.
  const axes = tiltAxes(up, [Math.cos(r(25)), -Math.sin(r(25)), 0]);
  near(axes.angle, 25, 1e-9);
  assert.equal(tiltAxes(up, [1, 0.01, 0]), null);   // too little tilt to learn from
  const at = g => tiltAngles(up, axes, g);
  near(at(up).eeg_head_roll, 0); near(at(up).eeg_head_pitch, 0);
  near(at([Math.cos(r(15)), -Math.sin(r(15)), 0]).eeg_head_roll, 15, 1e-9);   // right
  near(at([Math.cos(r(15)), Math.sin(r(15)), 0]).eeg_head_roll, -15, 1e-9);   // left
  const nod = at([Math.cos(r(10)), 0, Math.sin(r(10))]);
  near(nod.eeg_head_roll, 0, 1e-9); near(Math.abs(nod.eeg_head_pitch), 10, 1e-9);
  // Magnitude does not matter, only direction (an accelerometer is not exactly 1 g).
  near(at([2 * Math.cos(r(15)), -2 * Math.sin(r(15)), 0]).eeg_head_roll, 15, 1e-9);
  // A cap that sits a little differently today still reads its own rest as 0.
  const up2 = [Math.cos(r(5)), 0, Math.sin(r(5))];
  near(tiltAngles(up2, axes, up2).eeg_head_roll, 0, 1e-9);
});
