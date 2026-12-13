// Decoding Emotiv Cortex stream samples into bus values (src/eeg.js).
// The column lists are the shapes Cortex returns from `subscribe` for an
// EPOC-family headset; the rows are made up.
//
// Run: npm run test:unit

import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const { decodePow, decodeMet, decodeFac, decodeCom, decodeDev, readQuat, headAngles } =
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

test('head angles are measured from the reference pose', () => {
  const cols = ['COUNTER_MEMS', 'INTERPOLATED_MEMS', 'Q0', 'Q1', 'Q2', 'Q3'];
  const ref = readQuat(cols, [0, 0, 1, 0, 0, 0]);
  assert.deepEqual(ref, [1, 0, 0, 0]);
  const zero = headAngles(ref, ref);
  near(zero.eeg_head_pitch, 0); near(zero.eeg_head_roll, 0);
  // 20° about x (roll) and, separately, 20° about y (pitch).
  const h = 20 * Math.PI / 360;
  const rx = headAngles(ref, [Math.cos(h), Math.sin(h), 0, 0]);
  near(rx.eeg_head_roll, 20, 1e-6); near(rx.eeg_head_pitch, 0, 1e-6);
  const ry = headAngles(ref, [Math.cos(h), 0, Math.sin(h), 0]);
  near(ry.eeg_head_pitch, 20, 1e-6); near(ry.eeg_head_roll, 0, 1e-6);
  // Relative: the same rotation from a turned starting pose still reads 20°.
  const start = [Math.cos(0.3), 0, 0, Math.sin(0.3)];
  const qm = (a, b) => [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
  near(headAngles(start, qm(start, [Math.cos(h), Math.sin(h), 0, 0])).eeg_head_roll, 20, 1e-6);
  assert.equal(readQuat(['Q0'], [1]), null);
});
