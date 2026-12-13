// The Emotiv source (src/eeg.js) against a fake Cortex: the handshake, the
// fallback from raw EEG to band power when there is no license, quality
// gating, and what happens when the signal drops.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEegSource, makeCortexClient, bandKey } from '../../src/eeg.js';
import { bus } from '../../src/bus.js';

const SENSORS = ['AF3', 'T7', 'Pz', 'T8', 'AF4'];
const POW_COLS = SENSORS.flatMap(s => ['theta', 'alpha', 'betaL', 'betaH', 'gamma'].map(b => `${s}/${b}`));
const EQ_COLS = ['batteryPercent', 'overall', 'sampleRateQuality', ...SENSORS];

// A Cortex that grants everything except, optionally, the raw `eeg` stream.
function fakeCortex({ rawLicensed = false, headsetStatus = 'connected', headsetId = 'INSIGHT-TEST' } = {}) {
  const calls = [];
  let sock = null;
  class WS {
    constructor() { this.readyState = 0; sock = this; setTimeout(() => { this.readyState = 1; this.onopen?.(); }); }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      calls.push({ method, params });
      const ok = result => setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id, jsonrpc: '2.0', result }) }));
      switch (method) {
        case 'requestAccess': return ok({ accessGranted: true });
        case 'authorize': return ok({ cortexToken: 'tok' });
        case 'queryHeadsets': return ok([{ id: headsetId, status: headsetStatus, settings: { eegRate: 128 } }]);
        case 'controlDevice': headsetStatus = 'connected'; return ok({});
        case 'createSession': return ok({ id: 'sess' });
        case 'subscribe': {
          const success = [], failure = [];
          for (const s of params.streams) {
            if (s === 'eeg' && !rawLicensed) failure.push({ code: -32016, message: 'unavailable', streamName: 'eeg' });
            else success.push({ streamName: s, sid: 'sess', cols: s === 'pow' ? POW_COLS : s === 'eq' ? EQ_COLS
              : s === 'met' ? ['eng', 'isActive', 'rel'] : s === 'fac' ? ['eyeAct', 'uAct', 'uPow', 'lAct', 'lPow']
              : s === 'eeg' ? ['COUNTER', 'INTERPOLATED', ...SENSORS, 'RAW_CQ', 'MARKER_HARDWARE', 'MARKERS']
              : s === 'mot' ? ['COUNTER_MEMS', 'INTERPOLATED_MEMS', 'Q0', 'Q1', 'Q2', 'Q3', 'ACCX', 'ACCY', 'ACCZ'] : [] });
          }
          return ok({ success, failure });
        }
        default: return ok({});
      }
    }
    close() { this.readyState = 3; }
  }
  return {
    calls,
    push: msg => sock.onmessage({ data: JSON.stringify({ sid: 'sess', time: 0, ...msg }) }),
    factory: opts => makeCortexClient({ ...opts, WS }),
  };
}

const flush = () => new Promise(r => setTimeout(r, 5));

async function started(opts = {}, cfg = {}) {
  const cx = fakeCortex(opts);
  let t = 0;
  const src = makeEegSource({ clientFactory: cx.factory, now: () => t });
  src.configure({ clientId: 'id', clientSecret: 'secret', mode: 'pow', ...cfg });
  await src.start();
  return { cx, src, clock: { set: v => { t = v; } } };
}

const alphaRow = () => SENSORS.flatMap(() => [1, 8, 1, 1, 1]);

test('handshake runs in Cortex order and goes live on band power', async () => {
  const { cx, src } = await started();
  assert.deepEqual(cx.calls.map(c => c.method),
    ['requestAccess', 'authorize', 'queryHeadsets', 'createSession', 'subscribe']);
  assert.equal(src.status, 'live');
  assert.equal(src.mode, 'pow');
  assert.ok(cx.calls.at(-1).params.streams.includes('pow'));
  src.stop();
});

test('an EPOC Flex cap is left to the Launcher, with a clear instruction', async () => {
  const { cx, src } = await started({ headsetStatus: 'discovered', headsetId: 'EPOCFLEX-TEST' });
  assert.ok(!cx.calls.some(c => c.method === 'controlDevice' && c.params.command === 'connect'));
  assert.notEqual(src.status, 'live');
  assert.match(src.detail, /EPOC Flex.*Launcher/);
  src.stop();
});

test('a discovered headset is connected first', async () => {
  const { cx, src } = await started({ headsetStatus: 'discovered' });
  assert.ok(cx.calls.some(c => c.method === 'controlDevice' && c.params.command === 'connect'));
  assert.equal(src.status, 'live');
  src.stop();
});

test('raw EEG without a license falls back to band power and says so', async () => {
  const { src } = await started({ rawLicensed: false }, { mode: 'raw' });
  assert.equal(src.mode, 'pow');
  assert.match(src.detail, /license/i);
  src.stop();
});

test('good contact passes band power through; poor contact is gated out', async () => {
  const { cx, src, clock } = await started();
  // Contact poor: nothing should reach the bands.
  clock.set(100);
  cx.push({ eq: [90, 20, 1, 1, 1, 1, 1, 1] });
  cx.push({ pow: alphaRow() });
  assert.equal(src.stats.accepted, 0);
  // Contact good: alpha dominates.
  clock.set(200);
  cx.push({ eq: [90, 95, 1, 4, 4, 4, 4, 4] });
  cx.push({ pow: alphaRow() });
  assert.equal(src.stats.accepted, 1);
  assert.ok(bus.signals.get(bandKey('alpha')).value > 0.5);
  src.tick();
  assert.equal(bus.signals.get('eeg_ok').value, 1);
  src.stop();
});

test('when the signal drops, eeg_ok falls and the bands decay instead of sticking', async () => {
  const { cx, src, clock } = await started();
  clock.set(100);
  cx.push({ eq: [90, 95, 1, 4, 4, 4, 4, 4] });
  for (let i = 0; i < 20; i++) { clock.set(100 + i * 125); cx.push({ pow: alphaRow() }); }
  const before = bus.signals.get(bandKey('alpha')).value;
  clock.set(100 + 20 * 125 + 2000);           // two silent seconds
  for (let i = 0; i < 30; i++) src.tick();
  assert.equal(bus.signals.get('eeg_ok').value, 0);
  assert.ok(bus.signals.get(bandKey('alpha')).value < before * 0.2, 'alpha should have decayed');
  src.stop();
});

test('head motion vetoes band updates', async () => {
  const { cx, src, clock } = await started();
  clock.set(100);
  cx.push({ eq: [90, 95, 1, 4, 4, 4, 4, 4] });
  cx.push({ mot: [0, 0, 1, 0, 0, 0, 0, 0, 0] });
  clock.set(130);
  // ~90° in 30 ms: a sharp head turn.
  cx.push({ mot: [1, 0, Math.SQRT1_2, Math.SQRT1_2, 0, 0, 0, 0, 0] });
  cx.push({ pow: alphaRow() });
  assert.equal(src.stats.accepted, 0);
  src.stop();
});

test('a blink from the facial-expression stream pulses eeg_blink, then it ends', async () => {
  const { cx, src, clock } = await started();
  clock.set(100);
  cx.push({ fac: ['blink', 'neutral', 0, 'neutral', 0] });
  src.tick();
  assert.equal(bus.signals.get('eeg_blink').value, 1);
  clock.set(400);
  src.tick();
  assert.equal(bus.signals.get('eeg_blink').value, 0);
  src.stop();
});

test('missing credentials fail fast with a clear message', async () => {
  const src = makeEegSource({ clientFactory: fakeCortex().factory, now: () => 0 });
  src.configure({ clientId: '', clientSecret: '' });
  await assert.rejects(src.start(), /client id/i);
  await flush();
});

test('raw EEG with a license: filtered here, alpha found, a blink window rejected', async () => {
  const { cx, src, clock } = await started({ rawLicensed: true }, { mode: 'raw' });
  assert.equal(src.mode, 'raw');
  cx.push({ eq: [90, 95, 1, 4, 4, 4, 4, 4] });
  const row = (i, extra = 0) => [i % 128, 0, ...SENSORS.map(() => 4200 + 15 * Math.sin(2 * Math.PI * 10 * i / 128) + extra), 0, 0, []];
  for (let i = 0; i < 128 * 4; i++) { clock.set(i * 1000 / 128); cx.push({ eeg: row(i) }); }
  assert.ok(src.stats.accepted > 0, 'clean windows should pass');
  assert.ok(bus.signals.get(bandKey('alpha')).value > 0.5);
  const acceptedBefore = src.stats.accepted;
  // A 300 µV jump on every channel (a blink, a bumped sensor): the windows containing it are thrown out.
  for (let i = 128 * 4; i < 128 * 5; i++) {
    clock.set(i * 1000 / 128);
    const k = i - 128 * 4;
    cx.push({ eeg: row(i, k < 25 ? 300 : 0) });
  }
  assert.equal(src.stats.accepted, acceptedBefore, 'no window with the blink in it should be accepted');
  src.stop();
});

test('face: a right wink is a timed pulse and a clench a level, both gated by contact', async () => {
  const { cx, src, clock } = await started();
  clock.set(100);
  cx.push({ eq: [90, 95, 1, 4, 4, 4, 4, 4] });
  cx.push({ fac: ['winkR', 'neutral', 0, 'clench', 0.8] });
  src.tick();
  assert.equal(bus.signals.get('eeg_wink_r').value, 1);
  assert.equal(bus.signals.get('eeg_wink_l').value, 0);
  assert.ok(bus.signals.get('eeg_clench').value > 0);
  clock.set(100 + 300);                        // past the 220 ms pulse
  src.tick();
  assert.equal(bus.signals.get('eeg_wink_r').value, 0);
  // Electrodes off the skin: a reported wink is a guess and is dropped.
  clock.set(1000);
  cx.push({ eq: [90, 10, 1, 0, 0, 0, 0, 0] });
  cx.push({ fac: ['winkL', 'neutral', 0, 'neutral', 0] });
  src.tick();
  assert.equal(bus.signals.get('eeg_wink_l').value, 0);
  src.stop();
});

test('tilt: the first orientation is level, a turn away from it reads as tilt, ZERO resets', async () => {
  const { cx, src, clock } = await started();
  clock.set(100);
  cx.push({ mot: [0, 0, 1, 0, 0, 0, 0, 0, 0] });
  assert.ok(Math.abs(bus.signals.get('eeg_tilt_a').raw ?? bus.signals.get('eeg_tilt_a').value) < 1e-6);
  clock.set(1100);
  // 30° about x.
  const h = Math.PI / 12;
  cx.push({ mot: [0, 0, Math.cos(h), Math.sin(h), 0, 0, 0, 0, 0] });
  const a = bus.signals.get('eeg_tilt_a'), b = bus.signals.get('eeg_tilt_b');
  const mag = Math.hypot(a.raw ?? a.value, b.raw ?? b.value);
  assert.ok(mag > 0.1, `expected a tilt, got ${mag}`);
  src.zeroTilt();
  clock.set(2100);
  cx.push({ mot: [0, 0, Math.cos(h), Math.sin(h), 0, 0, 0, 0, 0] });
  const a2 = bus.signals.get('eeg_tilt_a');
  assert.ok(Math.abs(a2.raw ?? a2.value) < 0.05);
  src.stop();
});
