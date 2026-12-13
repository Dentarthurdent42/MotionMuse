// EEG input — an Emotiv headset, through the Emotiv Cortex API.
//
// Cortex is a JSON-RPC service the EMOTIV Launcher runs on this computer at
// wss://localhost:6868. A browser page can talk to it directly: the Launcher's
// installer adds Emotiv's root CA to the system trust store, so the socket's
// certificate is trusted like any other. Nothing here leaves the machine.
//
// The handshake, in Cortex's own order:
//   requestAccess  — the Launcher asks the user to approve this app (once)
//   authorize      — client id + secret (from emotiv.com → My Account → Cortex
//                    Apps) → a cortexToken
//   queryHeadsets  → controlDevice "connect" if the headset is only discovered
//   createSession  — "active" when the license allows it, else "open"
//   subscribe      — the streams below
//
// What works without a paid license matters, because the lab's license may not
// be active this month. Per Emotiv's data-subscription docs:
//   pow  band power per sensor, 8 Hz        — every headset, no license
//   dev  battery, signal, contact quality   — every headset, no license
//   eq   EEG quality per sensor (Cortex 2.7+)— every headset, no license
//   met  performance metrics                — 0.1 Hz without the "pm" scope,
//                                             2 Hz with it
//   fac  facial expressions (blinks)        — every headset but the MN8
//   mot  motion (gyro / quaternion)         — every headset
//   eeg  raw µV per sensor                  — needs a license with "eeg"
//                                             scope AND an active session
// So 'pow' mode is the default and needs nothing but the Launcher and an app
// id. 'raw' mode subscribes to `eeg` and runs the filtering in eegdsp.js
// itself; if Cortex refuses the stream, it falls back to 'pow' and says why.
//
// Reliability, end to end:
//   • sensors under the contact-quality floor are dropped from the average
//   • a hysteresis gate on overall quality decides whether the node is live
//   • raw windows with a blink / clench / bump in them are rejected
//   • head motion from `mot` vetoes band-power updates while you are moving
//   • a short dropout HOLDS the last good values; a longer one decays every
//     signal to rest and drops `eeg_ok` to 0, so nothing is left wedged on
//   • a closed socket reconnects with backoff until you press stop

import { bus } from './bus.js';
import {
  FAC_UPPER, FAC_LOWER, FAC_PULSES, LOOK_KEY, readFac, facLevels, makePulse,
  upVector, tiltBasis, tilt,
} from './emotivmap.js';
import {
  BAND_IDS, aggregatePow, relativeBands, meanBands, bandPowers, indices,
  classifyWindow, makeChannelFilter, parseQuality, goodSensors, eegChannelIndex,
  makeGate, DEFAULT_MIN_CQ, DEFAULT_REJECT_UV,
} from './eegdsp.js';

export const CORTEX_URL = 'wss://localhost:6868';

// ── JSON-RPC client ───────────────────────────────────────────────────────
// Promise per request id; data samples (which carry no id) and warnings go to
// the callbacks. `WS` is injectable so the tests can run it against a fake.
export function makeCortexClient({ url = CORTEX_URL, WS = globalThis.WebSocket, onData, onWarning, onClose } = {}) {
  let ws = null, nextId = 1;
  const pending = new Map();
  const failAll = err => { pending.forEach(p => p.reject(err)); pending.clear(); };

  return {
    open() {
      return new Promise((resolve, reject) => {
        try { ws = new WS(url); } catch (err) { reject(err); return; }
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error(`Could not reach Cortex at ${url} — is the EMOTIV Launcher running?`));
        ws.onclose = () => { failAll(new Error('Cortex connection closed')); onClose?.(); };
        ws.onmessage = ev => {
          let msg;
          try { msg = JSON.parse(ev.data); } catch { return; }
          if (msg.id !== undefined && pending.has(msg.id)) {
            const p = pending.get(msg.id); pending.delete(msg.id);
            if (msg.error) {
              const e = new Error(msg.error.message || 'Cortex error');
              e.code = msg.error.code;
              p.reject(e);
            } else p.resolve(msg.result);
          } else if (msg.warning) onWarning?.(msg.warning);
          else if (msg.sid) onData?.(msg);
        };
      });
    },
    call(method, params = {}) {
      return new Promise((resolve, reject) => {
        if (!ws || ws.readyState !== 1) { reject(new Error('Cortex is not connected')); return; }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, jsonrpc: '2.0', method, params }));
      });
    },
    close() {
      if (!ws) return;
      ws.onclose = null;
      try { ws.close(); } catch { /* already closed */ }
      ws = null;
      failAll(new Error('Cortex connection closed'));
    },
    get connected() { return !!ws && ws.readyState === 1; },
  };
}

// ── The source ────────────────────────────────────────────────────────────
const G_BANDS = 'eeg bands', G_STATE = 'eeg state', G_MET = 'eeg metrics';

const BAND_LABEL = { theta: 'Theta 4–8', alpha: 'Alpha 8–12', betaL: 'Beta lo 12–16', betaH: 'Beta hi 16–25', gamma: 'Gamma 25–45' };
export const bandKey = id => `eeg_${id.toLowerCase()}`;

// Performance metrics, by the cols Cortex names them. Only the ones the
// headset actually reports get registered.
const MET_LABEL = {
  eng: 'Engagement', exc: 'Excitement', lex: 'Long-term excitement', str: 'Stress',
  rel: 'Relaxation', int: 'Interest', foc: 'Focus', attention: 'Attention', cognitiveStress: 'Cognitive stress',
};

const HOLD_MS = 600;     // a gap shorter than this keeps the last good values
const STALE_MS = 1500;   // longer than this and the input is considered down
const RAW_HOP_MS = 125;  // raw mode recomputes band power at 8 Hz, like `pow`
const MOTION_LIMIT = 0.35;   // eeg_motion above this vetoes band updates

// Face and head tilt (from PR 67). Winks, a clench, brows: muscle and eye
// events Cortex detects at the electrodes, large and rare by accident.
const G_FACE = 'eeg face', G_TILT = 'eeg tilt';
const PULSE_MS = 220;        // a wink stays 1 this long, so every frame sees it
const FACE_STALE_MS = 1000;  // face or tilt quiet this long fades
const CONTACT_FLOOR = 0.25;  // below this contact, face detections are guesses
const FACE_KEYS = [...Object.values(FAC_UPPER), ...Object.values(FAC_LOWER), LOOK_KEY];
const PULSE_KEYS = Object.values(FAC_PULSES);
const TILT_KEYS = ['eeg_tilt_a', 'eeg_tilt_b'];

const LS = 'motionmuse-eeg';
const loadCfg = () => { try { return JSON.parse(localStorage.getItem(LS)) ?? {}; } catch { return {}; } };
const saveCfg = c => { try { localStorage.setItem(LS, JSON.stringify(c)); } catch { /* private mode */ } };

export function makeEegSource({ clientFactory = makeCortexClient, now = () => performance.now() } = {}) {
  let client = null, token = null, session = null, headsetId = null;
  let active = false, wantOn = false, registered = false;
  let mode = 'pow', status = 'off', detail = '';
  let reconnectTimer = null, backoff = 1000;
  const listeners = [];

  // Configuration a player tunes; persisted, secret included, on THIS device
  // only. Emotiv's app secret is a credential for one developer's app id, not
  // the user's Emotiv password.
  const cfg = { clientId: '', clientSecret: '', mode: 'pow', mains: 60,
                minCq: DEFAULT_MIN_CQ, rejectUv: DEFAULT_REJECT_UV, url: CORTEX_URL, ...loadCfg() };

  // Live state.
  let cols = {};                 // stream → cols from subscribe
  let quality = { overall: null, sensors: {}, battery: null, rateOk: true };
  const gate = makeGate();
  let lastGood = -Infinity;      // last time a band update passed every check
  let lastSample = -Infinity;    // last time any stream delivered anything
  let motion = 0, lastQuat = null, lastMotT = null;
  let rejected = 0, accepted = 0;
  const pulses = Object.fromEntries(PULSE_KEYS.map(k => [k, makePulse(PULSE_MS)]));
  let tiltRest = null, lastFac = -Infinity, lastTilt = -Infinity;
  const contactOk = () => quality.overall === null || quality.overall >= CONTACT_FLOOR;
  let raw = null;                // raw-mode buffers, built on first `eeg` sample
  const metKeys = new Set();

  const say = (s, d = '') => { status = s; detail = d; listeners.forEach(cb => cb(s, d)); };

  function registerSignals() {
    if (registered) return;
    registered = true;
    for (const id of BAND_IDS) {
      // Relative power: a share of the total, 0–1. `adapt` because one
      // person's alpha share of 0.3 is another's 0.5.
      bus.register(bandKey(id), { label: BAND_LABEL[id], group: G_BANDS, min: 0, max: 1,
        source: 'eeg', smooth: { minCutoff: 0.6, beta: 0.02 }, adapt: true, velocity: true });
    }
    bus.register('eeg_engagement', { label: 'Engagement β/(α+θ)', group: G_BANDS, min: 0, max: 1,
      source: 'eeg', smooth: { minCutoff: 0.5, beta: 0.02 }, adapt: true, velocity: true });
    bus.register('eeg_relaxation', { label: 'Relaxation α/(α+β)', group: G_BANDS, min: 0, max: 1,
      source: 'eeg', smooth: { minCutoff: 0.5, beta: 0.02 }, adapt: true, velocity: true });
    bus.register('eeg_quality', { label: 'Contact quality', group: G_STATE, min: 0, max: 1, source: 'eeg' });
    // 1 while the signal can be trusted, 0 otherwise — wire it into a gain or
    // a mute and the instrument goes quiet instead of playing noise.
    bus.register('eeg_ok', { label: 'Signal OK', group: G_STATE, min: 0, max: 1, source: 'eeg' });
    bus.register('eeg_motion', { label: 'Head motion', group: G_STATE, min: 0, max: 1, source: 'eeg', smooth: true });
    bus.register('eeg_blink', { label: 'Blink', group: G_FACE, min: 0, max: 1, source: 'eeg' });
    bus.register('eeg_wink_l', { label: 'Wink Left', group: G_FACE, min: 0, max: 1, source: 'eeg' });
    bus.register('eeg_wink_r', { label: 'Wink Right', group: G_FACE, min: 0, max: 1, source: 'eeg' });
    bus.register(LOOK_KEY, { label: 'Look L/R', group: G_FACE, min: -1, max: 1, source: 'eeg', smooth: true });
    const lvl = { group: G_FACE, min: 0, max: 1, source: 'eeg', smooth: true };
    bus.register('eeg_brow_raise', { ...lvl, label: 'Brow Raise' });
    bus.register('eeg_brow_furrow', { ...lvl, label: 'Brow Furrow' });
    bus.register('eeg_clench', { ...lvl, label: 'Jaw Clench' });
    bus.register('eeg_smile', { ...lvl, label: 'Smile' });
    bus.register('eeg_laugh', { ...lvl, label: 'Laugh' });
    bus.register('eeg_smirk_l', { ...lvl, label: 'Smirk Left' });
    bus.register('eeg_smirk_r', { ...lvl, label: 'Smirk Right' });
    // Tilt is a position you hold; adaptive because comfortable range differs.
    const tiltMeta = { group: G_TILT, min: -0.6, max: 0.6, source: 'eeg', velocity: true, adapt: true, smooth: true };
    bus.register('eeg_tilt_a', { ...tiltMeta, label: 'Head Tilt A' });
    bus.register('eeg_tilt_b', { ...tiltMeta, label: 'Head Tilt B' });
  }

  function registerMet(names) {
    for (const n of names) {
      if (!MET_LABEL[n] || metKeys.has(n)) continue;
      metKeys.add(n);
      bus.register(`eeg_met_${n}`, { label: MET_LABEL[n], group: G_MET, min: 0, max: 1,
        source: 'eeg', smooth: { minCutoff: 0.4, beta: 0.01 } });
    }
  }

  // ── Stream handlers ─────────────────────────────────────────────────────
  function onQuality(stream, row) {
    const q = parseQuality(cols[stream], row);
    // eq is the better quality measure where it exists; dev only fills in.
    if (stream === 'dev' && cols.eq) { quality.battery = q.battery ?? quality.battery; return; }
    quality = q;
    gate.update(q.rateOk ? q.overall : 0);
    bus.update('eeg_quality', q.overall ?? 0);
  }

  function publishBands(rel, t) {
    if (!rel) return false;
    if (!gate.open || motion > MOTION_LIMIT) { rejected++; return false; }
    for (const id of BAND_IDS) bus.update(bandKey(id), rel[id], t);
    const ix = indices(rel);
    bus.update('eeg_engagement', ix.engagement, t);
    bus.update('eeg_relaxation', ix.relaxation, t);
    lastGood = t; accepted++;
    return true;
  }

  function onPow(row, t) {
    const allowed = Object.keys(quality.sensors).length ? goodSensors(quality.sensors, cfg.minCq) : null;
    const { bands } = aggregatePow(cols.pow, row, allowed);
    publishBands(bands, t);
  }

  function onRaw(row, t) {
    if (!raw) {
      const { channels, interpolated } = eegChannelIndex(cols.eeg);
      const fs = cfg.eegRate || 128;
      const win = fs * 2;
      raw = {
        fs, win, interpolated, lastHop: t,
        ch: channels.map(([name, i]) => ({ name, i, f: makeChannelFilter(fs, { mains: cfg.mains }),
                                           buf: new Float32Array(win), n: 0, interp: new Uint8Array(win) })),
      };
    }
    const interp = raw.interpolated >= 0 && row[raw.interpolated] ? 1 : 0;
    for (const c of raw.ch) {
      const y = c.f.process(Number(row[c.i]) || 0);
      c.buf.copyWithin(0, 1); c.buf[raw.win - 1] = y;
      c.interp.copyWithin(0, 1); c.interp[raw.win - 1] = interp;
      c.n = Math.min(raw.win, c.n + 1);
    }
    if (t - raw.lastHop < RAW_HOP_MS) return;
    raw.lastHop = t;
    const allowed = Object.keys(quality.sensors).length ? goodSensors(quality.sensors, cfg.minCq) : null;
    const rels = [];
    for (const c of raw.ch) {
      if (c.n < raw.win) continue;                        // filter still settling
      if (allowed && !allowed.has(c.name)) continue;      // poor contact
      let lost = 0; for (const v of c.interp) lost += v;
      if (lost > raw.win * 0.2) continue;                 // mostly made-up samples
      if (classifyWindow(c.buf, { rejectUv: cfg.rejectUv }) !== 'ok') continue;   // blink, clench, flat
      rels.push(relativeBands(bandPowers(c.buf, raw.fs)));
    }
    const m = meanBands(rels);
    if (!m) { rejected++; return; }
    publishBands(m, t);
  }

  function onMot(row, t) {
    const c = cols.mot;
    const q = ['Q0', 'Q1', 'Q2', 'Q3'].map(n => c.indexOf(n));
    let m = 0;
    if (q.every(i => i >= 0)) {
      // Angle between successive orientations, per second.
      const cur = q.map(i => Number(row[i]) || 0);
      if (lastQuat && lastMotT !== null) {
        const dot = Math.abs(cur.reduce((s, v, i) => s + v * lastQuat[i], 0));
        const ang = 2 * Math.acos(Math.min(1, dot));
        const dt = Math.max(1e-3, (t - lastMotT) / 1000);
        m = ang / dt / Math.PI;          // half a turn per second = full scale
      }
      lastQuat = cur;
    } else {
      const g = ['GYROX', 'GYROY', 'GYROZ'].map(n => c.indexOf(n)).filter(i => i >= 0);
      // Older headsets: raw gyro counts around a ~8000 midpoint. Deviation
      // magnitude, scaled so ordinary head turns reach ~1.
      if (g.length) m = Math.hypot(...g.map(i => (Number(row[i]) || 0) - 8192)) / 400;
    }
    lastMotT = t;
    motion = Math.max(0, Math.min(1, m));
    bus.update('eeg_motion', motion, t);
    // Tilt from rest; the first sample after connecting (or ZERO) is level.
    const up = upVector(c, row);
    if (up) {
      if (!tiltRest) tiltRest = tiltBasis(up);
      const [a, b] = tilt(up, tiltRest);
      bus.update('eeg_tilt_a', a, t);
      bus.update('eeg_tilt_b', b, t);
      lastTilt = t;
    }
  }

  function onMet(row, t) {
    cols.met.forEach((name, i) => {
      if (!metKeys.has(name)) return;
      const v = row[i];
      if (Number.isFinite(v) && gate.open) bus.update(`eeg_met_${name}`, v, t);
    });
  }

  function onFac(row, t) {
    const fac = readFac(cols.fac, row);
    lastFac = t;
    if (!contactOk()) return;
    const p = FAC_PULSES[fac.eye];
    if (p) pulses[p].fire(t);
    for (const [k, v] of Object.entries(facLevels(fac))) bus.update(k, v, t);
  }

  function onData(msg) {
    const t = now();
    lastSample = t;
    if (msg.dev && cols.dev) onQuality('dev', msg.dev);
    if (msg.eq && cols.eq) onQuality('eq', msg.eq);
    if (msg.mot && cols.mot) onMot(msg.mot, t);
    if (msg.pow && cols.pow && mode === 'pow') onPow(msg.pow, t);
    if (msg.eeg && cols.eeg && mode === 'raw') onRaw(msg.eeg, t);
    if (msg.met && cols.met) onMet(msg.met, t);
    if (msg.fac && cols.fac) onFac(msg.fac, t);
  }

  // ── Connection ──────────────────────────────────────────────────────────
  async function connect() {
    say('connecting', 'Reaching the EMOTIV Launcher…');
    client = clientFactory({
      url: cfg.url, onData,
      onWarning: w => {
        // Code 30 is "headset disconnected"-type news; anything else is shown.
        if (w?.message) detail = w.message instanceof Object ? JSON.stringify(w.message) : String(w.message);
        listeners.forEach(cb => cb(status, detail));
      },
      onClose: () => { if (wantOn) scheduleReconnect('Lost the Launcher'); },
    });
    await client.open();

    say('connecting', 'Asking the Launcher for access…');
    const acc = await client.call('requestAccess', { clientId: cfg.clientId, clientSecret: cfg.clientSecret });
    if (acc && acc.accessGranted === false) {
      throw new Error('Approve MotionMuse in the EMOTIV Launcher (it shows a request), then press CONNECT again');
    }
    const auth = await client.call('authorize', { clientId: cfg.clientId, clientSecret: cfg.clientSecret, debit: 1 })
      .catch(() => client.call('authorize', { clientId: cfg.clientId, clientSecret: cfg.clientSecret }));
    token = auth.cortexToken;
    if (auth.warning?.message) detail = String(auth.warning.message);

    say('connecting', 'Looking for the headset…');
    let hs = await client.call('queryHeadsets', {});
    let h = (hs || []).find(x => x.status === 'connected') || (hs || [])[0];
    if (!h) {
      await client.call('controlDevice', { command: 'refresh' }).catch(() => {});
      throw new Error('No headset found — turn it on and pair it in the EMOTIV Launcher');
    }
    if (h.status !== 'connected' && /^EPOCFLEX/i.test(h.id)) {
      // Cortex needs the cap's sensor map to connect a Flex; the Launcher has it.
      throw new Error('Connect the EPOC Flex cap in the EMOTIV Launcher first (with its sensor map), then press CONNECT again');
    }
    if (h.status !== 'connected') {
      await client.call('controlDevice', { command: 'connect', headset: h.id });
      for (let i = 0; i < 20 && h.status !== 'connected'; i++) {
        await new Promise(r => setTimeout(r, 500));
        hs = await client.call('queryHeadsets', { id: h.id });
        h = hs?.[0] ?? h;
      }
      if (h.status !== 'connected') throw new Error(`Headset ${h.id} did not connect`);
    }
    headsetId = h.id;
    cfg.eegRate = h.settings?.eegRate || 128;

    // An active session needs a license; an open one does not, and still
    // streams everything but raw eeg (and full-rate met).
    let s;
    try { s = await client.call('createSession', { cortexToken: token, headset: headsetId, status: 'active' }); }
    catch { s = await client.call('createSession', { cortexToken: token, headset: headsetId, status: 'open' }); }
    session = s.id;

    mode = cfg.mode === 'raw' ? 'raw' : 'pow';
    const want = ['dev', 'eq', 'mot', 'met', 'fac', mode === 'raw' ? 'eeg' : 'pow'];
    let res = await client.call('subscribe', { cortexToken: token, session, streams: want });
    let notes = [];
    if (mode === 'raw' && (res.failure || []).some(f => f.streamName === 'eeg')) {
      // No raw license this month: band power still works.
      notes.push('Raw EEG needs a license with the "eeg" scope — using band power instead');
      mode = 'pow';
      const r2 = await client.call('subscribe', { cortexToken: token, session, streams: ['pow'] });
      res = { success: [...(res.success || []), ...(r2.success || [])], failure: [...(res.failure || []).filter(f => f.streamName !== 'eeg'), ...(r2.failure || [])] };
    }
    cols = {};
    for (const s2 of res.success || []) cols[s2.streamName] = s2.cols;
    if (!cols.pow && !cols.eeg) throw new Error('Cortex would not stream band power or raw EEG for this headset');
    if (cols.met) registerMet(cols.met);
    raw = null; gate.reset(); lastGood = -Infinity; lastSample = now();
    // No quality stream at all: nothing to gate on, so do not gate.
    if (!cols.dev && !cols.eq) gate.update(1);
    backoff = 1000;
    active = true;
    say('live', [`${headsetId} · ${mode === 'raw' ? 'raw EEG, filtered here' : 'band power'}`, ...notes, detail].filter(Boolean).join(' — '));
  }

  function teardown() {
    active = false;
    try { if (client && session && token) client.call('updateSession', { cortexToken: token, session, status: 'close' }).catch(() => {}); } catch { /* closing anyway */ }
    client?.close();
    client = null; session = null; token = null;
  }

  function scheduleReconnect(why) {
    teardown();
    if (!wantOn) return;
    say('retrying', `${why} — retrying in ${Math.round(backoff / 1000)} s`);
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      connect().catch(err => { backoff = Math.min(10000, backoff * 2); scheduleReconnect(err.message); });
    }, backoff);
  }

  function rest() {
    // Decay toward zero rather than snapping: a sound wired to alpha fades out.
    for (const id of BAND_IDS) bus.decay(bandKey(id), 0.9);
    bus.decay('eeg_engagement', 0.9); bus.decay('eeg_relaxation', 0.9);
    for (const n of metKeys) bus.decay(`eeg_met_${n}`, 0.9);
  }

  return {
    cfg,
    get active() { return active; },
    get wanted() { return wantOn; },
    get status() { return status; },
    get detail() { return detail; },
    get mode() { return mode; },
    get quality() { return quality; },
    get stats() { return { accepted, rejected }; },
    get ok() { return active && gate.open && now() - lastGood < STALE_MS; },
    onStatus(cb) { listeners.push(cb); },

    configure(patch) { Object.assign(cfg, patch); saveCfg(cfg); },

    async start() {
      if (wantOn) return true;
      registerSignals();
      if (!cfg.clientId || !cfg.clientSecret) {
        say('error', 'Enter your Cortex app client id and secret first');
        throw new Error('Missing Cortex client id / secret');
      }
      wantOn = true;
      tiltRest = null;
      try { await connect(); }
      catch (err) {
        // A refused approval or a missing headset is worth retrying; a bad
        // secret is not.
        if (/client|secret|invalid/i.test(err.message) && err.code !== undefined) {
          wantOn = false; teardown(); say('error', err.message); throw err;
        }
        scheduleReconnect(err.message);
      }
      return true;
    },

    stop() {
      wantOn = false;
      clearTimeout(reconnectTimer);
      teardown();
      say('off');
      // Signals stay registered (a cable wired to eeg_alpha must survive a
      // stop), resting at zero.
      if (registered) {
        for (const id of BAND_IDS) bus.update(bandKey(id), 0);
        ['eeg_engagement', 'eeg_relaxation', 'eeg_ok', 'eeg_motion', 'eeg_quality',
          ...PULSE_KEYS, ...FACE_KEYS, ...TILT_KEYS].forEach(k => bus.update(k, 0));
        Object.values(pulses).forEach(p => p.reset());
      }
    },

    // Make the head's current position level for both tilts.
    zeroTilt() { tiltRest = null; },

    async toggle() { return wantOn ? (this.stop(), false) : this.start(); },

    // Every frame from main.js. Holds, then decays, when the input goes quiet.
    tick() {
      if (!registered) return;
      if (!wantOn) return;
      const t = now();
      // Blink and winks are timed pulses; face and tilt fade when they go quiet.
      for (const k of PULSE_KEYS) bus.update(k, contactOk() ? pulses[k].value(t) : 0, t);
      if (t - lastFac > FACE_STALE_MS || !contactOk()) FACE_KEYS.forEach(k => bus.decay(k));
      if (t - lastTilt > FACE_STALE_MS) TILT_KEYS.forEach(k => bus.decay(k));
      const sinceGood = t - lastGood;
      const ok = active && gate.open && sinceGood < STALE_MS;
      bus.update('eeg_ok', ok ? 1 : 0);
      if (sinceGood > HOLD_MS) rest();
      if (active && t - lastSample > 5000) scheduleReconnect('No data from the headset for 5 s');
    },
  };
}

export const eegSource = makeEegSource();
