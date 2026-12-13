// The EEG conditioning chain (src/eegdsp.js): filters, band power, artifact
// rejection, quality parsing and the quality gate — all without a headset.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  makeChannelFilter, bandPowers, relativeBands, indices, classifyWindow,
  parseQuality, goodSensors, aggregatePow, makeGate, eegChannelIndex,
} from '../../src/eegdsp.js';

const FS = 128;
const sine = (hz, n, amp = 10, fs = FS) => Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / fs));
const rms = a => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);

test('filter: removes a 4000 µV DC offset and 60 Hz hum, keeps 10 Hz', () => {
  const f = makeChannelFilter(FS, { mains: 60 });
  const x = sine(10, FS * 6, 20).map((v, i) => v + 4000 + 30 * Math.sin(2 * Math.PI * 60 * i / FS));
  const y = x.map(v => f.process(v)).slice(FS * 3);   // after settling
  const mean = y.reduce((s, v) => s + v, 0) / y.length;
  assert.ok(Math.abs(mean) < 1, `DC left: ${mean}`);
  const r = rms(y);
  // 10 Hz at 20 µV peak is ~14 µV rms; 60 Hz hum must not add to it.
  assert.ok(r > 11 && r < 16, `rms ${r}`);
});

test('filter: does not ring as a huge artifact on the first samples', () => {
  const f = makeChannelFilter(FS);
  const y = Array.from({ length: FS }, () => f.process(4200));
  assert.ok(Math.max(...y.map(Math.abs)) < 1, 'primed filter should start at rest');
});

test('band power: a 10 Hz rhythm is alpha, a 20 Hz one is high beta', () => {
  const a = relativeBands(bandPowers(sine(10, 256), FS));
  assert.ok(a.alpha > 0.8, JSON.stringify(a));
  const b = relativeBands(bandPowers(sine(20, 256), FS));
  assert.ok(b.betaH > 0.8, JSON.stringify(b));
});

test('band power: relative bands sum to 1, silence is null', () => {
  const r = relativeBands(bandPowers(sine(6, 256).map((v, i) => v + sine(30, 256)[i]), FS));
  const sum = Object.values(r).reduce((s, v) => s + v, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.equal(relativeBands(bandPowers(Array.from({ length: 256 }, () => 0), FS)), null);
});

test('indices: alpha-heavy reads relaxed, beta-heavy reads engaged', () => {
  const calm = indices({ theta: 0.1, alpha: 0.6, betaL: 0.1, betaH: 0.1, gamma: 0.1 });
  const busy = indices({ theta: 0.1, alpha: 0.1, betaL: 0.3, betaH: 0.4, gamma: 0.1 });
  assert.ok(calm.relaxation > busy.relaxation);
  assert.ok(busy.engagement > calm.engagement);
  for (const v of [...Object.values(calm), ...Object.values(busy)]) assert.ok(v >= 0 && v <= 1);
});

test('artifacts: a blink-sized spike is rejected, resting EEG passes, a dead sensor is flat', () => {
  const rest = sine(10, 256, 20);
  assert.equal(classifyWindow(rest), 'ok');
  const blink = rest.slice(); for (let i = 100; i < 120; i++) blink[i] += 200 * Math.sin(Math.PI * (i - 100) / 20);
  assert.equal(classifyWindow(blink), 'artifact');
  assert.equal(classifyWindow(Array.from({ length: 256 }, () => 0.1)), 'flat');
});

test('quality: reads the nested dev layout and the flat eq layout', () => {
  const dev = parseQuality(['Battery', 'Signal', ['AF3', 'T7', 'Pz', 'T8', 'AF4', 'OVERALL'], 'BatteryPercent'],
                           [4, 1, [4, 4, 1, 3, 4, 80], 92]);
  assert.equal(dev.overall, 0.8);
  assert.equal(dev.battery, 0.92);
  assert.deepEqual(dev.sensors, { AF3: 4, T7: 4, Pz: 1, T8: 3, AF4: 4 });
  const eq = parseQuality(['batteryPercent', 'overall', 'sampleRateQuality', 'AF3', 'AF4'], [50, 100, 1, 4, 2]);
  assert.equal(eq.overall, 1);
  assert.equal(eq.rateOk, true);
  assert.deepEqual([...goodSensors(eq.sensors)], ['AF3']);
  assert.equal(parseQuality(['sampleRateQuality'], [-1]).rateOk, false);
});

test('pow: a poorly seated sensor is left out of the average', () => {
  const cols = ['AF3/theta', 'AF3/alpha', 'AF3/betaL', 'AF3/betaH', 'AF3/gamma',
                'Pz/theta', 'Pz/alpha', 'Pz/betaL', 'Pz/betaH', 'Pz/gamma'];
  const row = [1, 8, 1, 1, 1,    100, 1, 1, 1, 400];   // Pz: garbage
  const all = aggregatePow(cols, row);
  const good = aggregatePow(cols, row, new Set(['AF3']));
  assert.equal(all.used, 2);
  assert.equal(good.used, 1);
  assert.ok(good.bands.alpha > 0.6 && all.bands.alpha < 0.4);
});

test('raw cols: sensors found by name, bookkeeping skipped', () => {
  const { channels, interpolated } = eegChannelIndex(['COUNTER', 'INTERPOLATED', 'AF3', 'T7', 'Pz', 'T8', 'AF4', 'RAW_CQ', 'MARKER_HARDWARE', 'MARKERS']);
  assert.deepEqual(channels.map(c => c[0]), ['AF3', 'T7', 'Pz', 'T8', 'AF4']);
  assert.equal(interpolated, 1);
});

test('gate: hysteresis keeps a borderline score from flickering', () => {
  const g = makeGate({ on: 0.6, off: 0.45 });
  assert.equal(g.update(0.55), false);
  assert.equal(g.update(0.65), true);
  assert.equal(g.update(0.5), true);    // dipped, still above off
  assert.equal(g.update(0.4), false);
  assert.equal(g.update(null), false);  // no reading changes nothing
});
