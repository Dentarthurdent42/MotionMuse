// EEG input — an Emotiv headset (EPOC X / EPOC Flex / Insight / MN8) through
// Emotiv's Cortex service.
//
// Emotiv headsets do not speak to a browser directly: the receiver's data is
// encrypted, and the only supported way in is Cortex, the local service that
// Emotiv Launcher runs at wss://localhost:6868. That is good news for a static
// web app — Cortex is a plain JSON-RPC WebSocket, so this file needs no
// bridge, no native helper and no library. It costs two things the user has
// to bring: Emotiv Launcher running and signed in, and a Cortex app's
// Client ID / Client Secret (made once at emotiv.com → My Account → Cortex
// Apps). Those two strings stay in this browser's localStorage and are only
// ever sent to localhost.
//
// What is subscribed, and why each is worth a cable:
//
//   pow  band power per channel (~8 Hz). Averaged over the cap and turned into
//        RELATIVE power — each band's share of the total. Absolute power swings
//        by orders of magnitude with electrode contact and gel; the share is
//        what moves when you close your eyes (alpha up) or concentrate (beta).
//   met  Emotiv's performance metrics: attention, engagement, excitement,
//        stress, relaxation, interest. Already 0..1. Slow (0.1 Hz without a
//        license, 2 Hz with one), so they are moods, not gestures.
//   fac  facial expressions detected from the EEG/EMG: blink, brow raise,
//        frown, smile, clench. The fastest, most playable thing a cap gives —
//        a clench is a trigger you can fire without moving your hands.
//   com  mental commands, once a profile has been trained in EmotivBCI.
//   mot  the headset's IMU: head pitch and roll, relative to the pose the
//        headset was in when the stream started.
//   dev  contact quality and battery — status only, not signals.
//
// Raw EEG ('eeg') needs a paid Emotiv license and is not subscribed; none of
// the above does.

import { bus } from './bus.js';
import { lsGet, lsSet } from './storage.js';

export const CORTEX_URL = 'wss://localhost:6868';
const CRED_KEY = 'motionmuse-eeg-cortex';
const STREAMS = ['pow', 'met', 'fac', 'com', 'mot', 'dev'];

const G = 'EEG';
const BANDS = ['theta', 'alpha', 'betaL', 'betaH', 'gamma'];
const BAND_KEY = { theta: 'eeg_theta', alpha: 'eeg_alpha', betaL: 'eeg_beta_lo', betaH: 'eeg_beta_hi', gamma: 'eeg_gamma' };
// Performance-metric column prefixes → signal. Cortex renamed `foc` (focus)
// to `attention` in v3; both are accepted so either service version works.
const MET_KEY = {
  attention: 'eeg_attention', foc: 'eeg_attention',
  eng: 'eeg_engage', exc: 'eeg_excite', str: 'eeg_stress', rel: 'eeg_relax', int: 'eeg_interest',
};
// Facial actions are events with a power; these hold the last power and decay,
// so a blink is a pulse rather than one sample nobody's mapper ever sees.
const FAC_UPPER = { surprise: 'eeg_brow', frown: 'eeg_frown' };
const FAC_LOWER = { smile: 'eeg_smile', laugh: 'eeg_smile', clench: 'eeg_clench' };
const PULSE_KEYS = ['eeg_blink', 'eeg_brow', 'eeg_frown', 'eeg_smile', 'eeg_clench', 'eeg_command'];
const PULSE_DECAY = 4;   // per second: a full-strength event is gone in ~¼ s

export const EEG_SIGNALS = [
  ['eeg_theta',     'Theta',      { stream: 'pow', smooth: true, adapt: true }],
  ['eeg_alpha',     'Alpha',      { stream: 'pow', smooth: true, adapt: true }],
  ['eeg_beta_lo',   'Beta Low',   { stream: 'pow', smooth: true, adapt: true }],
  ['eeg_beta_hi',   'Beta High',  { stream: 'pow', smooth: true, adapt: true }],
  ['eeg_gamma',     'Gamma',      { stream: 'pow', smooth: true, adapt: true }],
  ['eeg_attention', 'Attention',  { stream: 'met', smooth: { minCutoff: 0.3, beta: 0.05 } }],
  ['eeg_engage',    'Engagement', { stream: 'met', smooth: { minCutoff: 0.3, beta: 0.05 } }],
  ['eeg_excite',    'Excitement', { stream: 'met', smooth: { minCutoff: 0.3, beta: 0.05 } }],
  ['eeg_stress',    'Stress',     { stream: 'met', smooth: { minCutoff: 0.3, beta: 0.05 } }],
  ['eeg_relax',     'Relaxation', { stream: 'met', smooth: { minCutoff: 0.3, beta: 0.05 } }],
  ['eeg_interest',  'Interest',   { stream: 'met', smooth: { minCutoff: 0.3, beta: 0.05 } }],
  ['eeg_blink',     'Blink',      { stream: 'fac' }],
  ['eeg_brow',      'Brow Raise', { stream: 'fac' }],
  ['eeg_frown',     'Frown',      { stream: 'fac' }],
  ['eeg_smile',     'Smile',      { stream: 'fac' }],
  ['eeg_clench',    'Clench',     { stream: 'fac' }],
  ['eeg_command',   'Mental Cmd', { stream: 'com' }],
  ['eeg_head_pitch', 'Head Pitch', { stream: 'mot', min: -40, max: 40, smooth: true, velocity: true }],
  ['eeg_head_roll',  'Head Roll',  { stream: 'mot', min: -40, max: 40, smooth: true, velocity: true }],
];

// ── Pure stream decoding (tested in tests/unit/eeg.test.js) ───────────────
// Each returns { key: value } for the signals one sample sets. `cols` is the
// column list Cortex returned when the stream was subscribed.

// Contact quality per channel runs 0 (none) .. 4 (good). At 2 the signal is
// usable; below it a channel is mostly the room's mains hum.
export const MIN_CONTACT = 2;

// Band power → each band's share of the total, averaged over channels first.
// `quality` (channel → 0..4, from the dev stream) drops channels without
// contact. That matters most on an EPOC Flex, where the cap's layout can name
// more positions than there are sensors placed: an unplaced electrode reports
// band power too, and it is noise. Before any quality has arrived, every
// channel counts; once it has, a sample with no good channel sets nothing.
export function decodePow(cols, row, quality = null) {
  const sum = Object.fromEntries(BANDS.map(b => [b, 0]));
  const n = Object.fromEntries(BANDS.map(b => [b, 0]));
  cols.forEach((c, i) => {
    const [chan, band] = String(c).split('/');
    const v = row[i];
    if (!(band in sum) || !Number.isFinite(v) || v < 0) return;
    if (quality && !((quality[chan] ?? 0) >= MIN_CONTACT)) return;
    sum[band] += v; n[band]++;
  });
  const mean = BANDS.map(b => (n[b] ? sum[b] / n[b] : 0));
  const total = mean.reduce((a, v) => a + v, 0);
  if (!(total > 0)) return {};
  return Object.fromEntries(BANDS.map((b, i) => [BAND_KEY[b], mean[i] / total]));
}

// Performance metrics. A metric whose `<x>.isActive` is false is skipped —
// Cortex reports a stale number for it, and holding the last real value is
// more honest than replaying that.
export function decodeMet(cols, row) {
  const out = {};
  cols.forEach((c, i) => {
    const key = MET_KEY[c];
    if (!key) return;
    const active = cols.indexOf(`${c}.isActive`);
    if (active >= 0 && row[active] === false) return;
    if (Number.isFinite(row[i])) out[key] = Math.max(0, Math.min(1, row[i]));
  });
  return out;
}

// Facial expressions: eye action (blink/wink), upper face (surprise/frown)
// with its power, lower face (smile/clench/…) with its power.
export function decodeFac(cols, row) {
  const at = name => row[cols.indexOf(name)];
  const out = {};
  const eye = at('eyeAct');
  if (eye === 'blink' || eye === 'winkL' || eye === 'winkR') out.eeg_blink = 1;
  const uKey = FAC_UPPER[at('uAct')], uPow = at('uPow');
  if (uKey && Number.isFinite(uPow)) out[uKey] = uPow;
  const lKey = FAC_LOWER[at('lAct')], lPow = at('lPow');
  if (lKey && Number.isFinite(lPow)) out[lKey] = lPow;
  return out;
}

// Mental command: the power of whatever trained action is active, and its name.
export function decodeCom(cols, row) {
  const act = row[cols.indexOf('act')], pow = row[cols.indexOf('pow')];
  if (!act || act === 'neutral' || !Number.isFinite(pow)) return { action: act || null, values: {} };
  return { action: act, values: { eeg_command: pow } };
}

// Quaternion helpers for the IMU. Cortex columns are Q0..Q3 = w, x, y, z.
const qmul = (a, b) => [
  a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
  a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
  a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
  a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
];
const qconj = q => [q[0], -q[1], -q[2], -q[3]];
export function readQuat(cols, row) {
  const idx = ['Q0', 'Q1', 'Q2', 'Q3'].map(c => cols.indexOf(c));
  if (idx.some(i => i < 0)) return null;
  const q = idx.map(i => row[i]);
  if (!q.every(Number.isFinite)) return null;
  const len = Math.hypot(...q);
  return len > 0 ? q.map(v => v / len) : null;
}
// Pitch and roll in degrees of `q` relative to the reference pose `ref`.
export function headAngles(ref, q) {
  const [w, x, y, z] = qmul(qconj(ref), q);
  const deg = 180 / Math.PI;
  const roll = Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y)) * deg;
  const pitch = Math.asin(Math.max(-1, Math.min(1, 2 * (w * y - z * x)))) * deg;
  return { eeg_head_pitch: pitch, eeg_head_roll: roll };
}

// Device: contact quality per channel, how many channels have usable contact,
// their mean (0..4 → 0..1), and battery percent.
export function decodeDev(cols, row) {
  const out = {};
  const cqAt = cols.findIndex(c => Array.isArray(c));
  if (cqAt >= 0 && Array.isArray(row[cqAt])) {
    const names = cols[cqAt];
    out.quality = {};
    row[cqAt].forEach((v, i) => {
      const name = names[i] ?? '';
      if (Number.isFinite(v) && !/overall/i.test(name)) out.quality[name] = v;
    });
    const vals = Object.values(out.quality);
    if (vals.length) {
      out.contact = vals.reduce((a, v) => a + v, 0) / vals.length / 4;
      out.good = vals.filter(v => v >= MIN_CONTACT).length;
      out.total = vals.length;
    }
  }
  // Cortex has spelled this `batteryPercent` and `BatteryPercent`.
  const pct = row[cols.findIndex(c => typeof c === 'string' && c.toLowerCase() === 'batterypercent')];
  if (Number.isFinite(pct)) out.battery = pct;
  return out;
}

// ── The Cortex client ─────────────────────────────────────────────────────

export const eegSource = (() => {
  let ws = null, nextId = 1, pending = new Map();
  let token = null, session = null, headset = null;
  let cols = {};
  let active = false, connecting = false;
  const registered = new Set();   // signal keys on the bus
  let quatRef = null;
  let status = 'off', detail = '';
  let contact = null, battery = null, command = null, quality = null, good = null, total = null;
  const pulse = Object.fromEntries(PULSE_KEYS.map(k => [k, 0]));
  let lastTick = 0;
  const listeners = new Set();

  const setStatus = (s, d = '') => { status = s; detail = d; listeners.forEach(f => f()); };

  // Only the signals of streams this headset actually delivers go on the bus:
  // an EPOC Flex without an EPOC-X layout gets no metrics, facial actions or
  // mental commands, and a column of outputs that never move is a trap.
  // Once registered a signal stays, so a cable wired to it survives a
  // reconnect with a different headset.
  function registerSignals(streams) {
    for (const [key, label, { stream, ...opts }] of EEG_SIGNALS) {
      if (!streams.includes(stream) || registered.has(key)) continue;
      registered.add(key);
      bus.register(key, { label, group: G, min: 0, max: 1, source: 'eeg', ...opts });
    }
  }

  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) { reject(new Error('Cortex is not connected')); return; }
      const id = nextId++;
      pending.set(id, { resolve, reject, method });
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  function onMessage(ev) {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id != null && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || `${p.method} failed`);
        err.code = msg.error.code;
        p.reject(err);
      } else p.resolve(msg.result);
      return;
    }
    if (msg.warning) { onWarning(msg.warning); return; }
    if (active) onData(msg);
  }

  // Cortex warnings that mean the data has stopped for good.
  // 0 streams stopped · 1 session closed · 6 headset disconnected/lost ·
  // 102/103 headset disconnected · 113 access right revoked.
  // `message` is a string on some warnings and an object on others
  // ({ behavior, headsetId, … }).
  function onWarning({ code, message }) {
    const fatal = [0, 1, 6, 102, 103, 113].includes(code);
    if (!fatal || !active) return;
    const text = typeof message === 'string' ? message
      : message?.behavior ?? message?.message ?? `Cortex warning ${code}`;
    stop();
    setStatus('error', `${text} — press OFF to reconnect`);
  }

  function onData(msg) {
    const t = performance.now();
    const put = obj => { for (const [k, v] of Object.entries(obj)) bus.update(k, v, t); };
    // Band power waits for the first contact report (an unplaced sensor's
    // power is noise, and only the dev stream says which those are), and
    // rests at zero while no sensor is touching.
    if (msg.pow && cols.pow && (quality || !cols.dev)) {
      const bands = decodePow(cols.pow, msg.pow, quality);
      put(Object.keys(bands).length ? bands : Object.fromEntries(Object.values(BAND_KEY).map(k => [k, 0])));
    }
    if (msg.met && cols.met) put(decodeMet(cols.met, msg.met));
    if (msg.fac && cols.fac) {
      for (const [k, v] of Object.entries(decodeFac(cols.fac, msg.fac))) pulse[k] = Math.max(pulse[k], v);
    }
    if (msg.com && cols.com) {
      const { action, values } = decodeCom(cols.com, msg.com);
      command = action;
      if (values.eeg_command != null) pulse.eeg_command = Math.max(pulse.eeg_command, values.eeg_command);
    }
    if (msg.mot && cols.mot) {
      const q = readQuat(cols.mot, msg.mot);
      if (q) {
        if (!quatRef) quatRef = q;
        put(headAngles(quatRef, q));
      }
    }
    if (msg.dev && cols.dev) {
      const d = decodeDev(cols.dev, msg.dev);
      if (d.contact != null) contact = d.contact;
      if (d.quality) ({ quality, good, total } = d);
      if (d.battery != null) battery = d.battery;
    }
  }

  function openSocket() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const sock = new WebSocket(CORTEX_URL);
      const timer = setTimeout(() => { if (!settled) { settled = true; sock.close(); reject(unreachable()); } }, 5000);
      sock.onopen = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(sock); };
      sock.onerror = () => { if (settled) return; settled = true; clearTimeout(timer); reject(unreachable()); };
    });
  }
  const unreachable = () => new Error(
    'Cannot reach Emotiv Cortex at localhost:6868 — open Emotiv Launcher and sign in, then try again');

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // Ask Launcher to let this app in. The first time, Launcher shows an
  // approval prompt; poll for up to three minutes while the user finds it.
  async function ensureAccess(clientId, clientSecret) {
    const r = await call('requestAccess', { clientId, clientSecret });
    if (r?.accessGranted) return;
    setStatus('connecting', 'Waiting for you to approve this app in Emotiv Launcher…');
    for (let i = 0; i < 90; i++) {
      await sleep(2000);
      if (!connecting) throw new Error('Cancelled');
      const h = await call('hasAccessRight', { clientId, clientSecret });
      if (h?.accessGranted) return;
    }
    throw new Error('Not approved in Emotiv Launcher — approve the request there and connect again');
  }

  async function findHeadset() {
    for (let i = 0; i < 20; i++) {
      const list = await call('queryHeadsets', {});
      const hs = (list || []).find(h => h.status === 'connected')
              ?? (list || []).find(h => h.status === 'connecting')
              ?? (list || [])[0];
      if (!hs) {
        if (i === 0) await call('controlDevice', { command: 'refresh' }).catch(() => {});
        setStatus('connecting', 'Looking for the headset…');
      } else if (hs.status === 'connected') {
        return hs;
      } else {
        if (hs.status === 'discovered') await call('controlDevice', { command: 'connect', headset: hs.id }).catch(() => {});
        setStatus('connecting', `Connecting to ${hs.id}…`);
      }
      await sleep(1000);
      if (!connecting) throw new Error('Cancelled');
    }
    throw new Error('No headset found — switch it on, plug in its USB receiver, and check it shows in Emotiv Launcher');
  }

  // A headset takes one session at a time. If the last one is ours — a page
  // that was reloaded or closed mid-session leaves it open in Cortex — close
  // it and go again; if it is another app's, say which apps to look in.
  async function openSession(headsetId) {
    const open = () => call('createSession', { cortexToken: token, headset: headsetId, status: 'open' });
    try { return await open(); } catch (err) {
      if (err.code !== -32152) throw err;
      const mine = (await call('querySessions', { cortexToken: token }).catch(() => []) ?? [])
        .filter(x => x.headset?.id === headsetId && x.status !== 'closed');
      if (!mine.length) {
        throw new Error('The headset is in use by another app — close its session in EmotivPRO or EmotivBCI and try again');
      }
      setStatus('connecting', 'Closing a session left open by an earlier visit…');
      for (const x of mine) await call('updateSession', { cortexToken: token, session: x.id, status: 'close' }).catch(() => {});
      return open();
    }
  }

  async function start() {
    if (active || connecting) return active;
    const { clientId, clientSecret } = credentials();
    if (!clientId || !clientSecret) {
      setStatus('error', 'Enter your Cortex Client ID and Client Secret first');
      throw new Error('Enter your Cortex Client ID and Client Secret first');
    }
    connecting = true;
    try {
      setStatus('connecting', 'Reaching Emotiv Cortex…');
      ws = await openSocket();
      ws.onmessage = onMessage;
      ws.onclose = () => {
        for (const p of pending.values()) p.reject(new Error('Cortex connection closed'));
        pending.clear();
        ws = null;
        if (active) { stop(); setStatus('error', 'Cortex connection closed'); }
      };
      await ensureAccess(clientId, clientSecret);
      setStatus('connecting', 'Authorizing…');
      ({ cortexToken: token } = await call('authorize', { clientId, clientSecret }));
      headset = await findHeadset();
      setStatus('connecting', `Opening a session on ${headset.id}…`);
      ({ id: session } = await openSession(headset.id));
      const sub = await call('subscribe', { cortexToken: token, session, streams: STREAMS });
      cols = {};
      for (const s of sub?.success ?? []) cols[s.streamName] = s.cols;
      registerSignals(Object.keys(cols));
      quatRef = null;
      active = true;
      connecting = false;
      // -32016 on a Flex: Emotiv's detections (metrics, facial, commands) only
      // run when the cap is laid out like an EPOC X. Say that, not a code.
      const failed = sub?.failure ?? [];
      const needsLayout = failed.some(f => f.code === -32016);
      const missing = failed.map(f => f.streamName);
      setStatus('on', !missing.length ? headset.id
        : needsLayout ? `${headset.id} · band power and head tilt (metrics, facial and commands need an EPOC X layout)`
        : `${headset.id} · not available: ${missing.join(', ')}`);
      return true;
    } catch (err) {
      connecting = false;
      teardown();
      if (err.message !== 'Cancelled') setStatus('error', err.message);
      throw err;
    }
  }

  function teardown() {
    if (ws) {
      if (token && session) {
        call('updateSession', { cortexToken: token, session, status: 'close' }).catch(() => {});
      }
      const sock = ws;
      setTimeout(() => { try { sock.close(); } catch { /* gone */ } }, 200);
    }
    token = session = headset = null;
    cols = {};
  }

  function stop() {
    connecting = false;
    const was = active;
    active = false;
    teardown();
    // Leave the signals registered and resting: a cable wired to eeg_alpha
    // should still be there when the headset comes back.
    for (const k of PULSE_KEYS) pulse[k] = 0;
    for (const key of registered) bus.update(key, 0);
    contact = battery = command = quality = good = total = null;
    if (was || status !== 'error') setStatus('off');
  }

  function credentials() {
    try { return JSON.parse(lsGet(CRED_KEY) || '{}'); } catch { return {}; }
  }

  // Close the session with the page, so a reload does not find the headset
  // still held by the page it replaced.
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => { if (active || connecting) stop(); });
  }

  return {
    get active() { return active; },
    get connecting() { return connecting; },
    get supported() { return typeof WebSocket !== 'undefined'; },
    get status() { return status; },
    get detail() { return detail; },
    get contact() { return contact; },
    // Channels with usable contact, of those the headset reports.
    get goodChannels() { return good; },
    get totalChannels() { return total; },
    get battery() { return battery; },
    get command() { return command; },
    credentials,
    setCredentials(clientId, clientSecret) {
      lsSet(CRED_KEY, JSON.stringify({ clientId: clientId.trim(), clientSecret: clientSecret.trim() }));
    },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    start,
    stop,
    async toggle() { if (active || connecting) { stop(); return false; } return start(); },
    // Re-zero head pitch and roll on the current pose.
    recenter() { quatRef = null; },

    // Called every frame from main.js: decays the facial/command pulses so an
    // event reads as a short envelope. Cheap no-op while disconnected.
    tick(tMs = performance.now()) {
      if (!active) { lastTick = tMs; return; }
      const dt = Math.min(0.1, Math.max(0, (tMs - lastTick) / 1000));
      lastTick = tMs;
      for (const k of PULSE_KEYS) {
        if (!registered.has(k)) continue;
        bus.update(k, pulse[k], tMs);
        pulse[k] = Math.max(0, pulse[k] - PULSE_DECAY * dt);
      }
    },
  };
})();
