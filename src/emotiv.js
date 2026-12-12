// EEG input — an Emotiv headset, through the Emotiv Launcher's Cortex service.
//
// The fourth kind of signal after the camera, the microphone and the beat
// clock, and the first that is worn. What it publishes is chosen for being
// dependable rather than for being "brain": the head's tilt from the headset's
// motion sensor, and the facial events Cortex detects from muscle and eye
// activity at the electrodes — winks, a jaw clench, brows — which are large,
// deliberate and rare by accident. All of it comes with a free Emotiv account.
//
// Signals are registered up front (src/main.js), like the camera's, so a
// cable wired to `eeg_clench` survives in a saved setup on a machine with no
// headset, and comes alive when one connects.
//
// Values are put on the bus as each sample arrives, stamped with its arrival
// time, so smoothing and velocities measure real intervals; tick() runs once a
// frame only to time the pulses and to fade what has gone quiet.

import { bus } from './bus.js';
import { lsGet, lsSet } from './storage.js';
import { makeCortex } from './cortex.js';
import {
  FAC_UPPER, FAC_LOWER, FAC_PULSES, LOOK_KEY, readFac, facLevels, makePulse,
  readDev, readEq, weakSensors, upVector, tiltBasis, tilt,
} from './emotivmap.js';

// The Cortex app's client ID and secret. Each person makes their own (free) at
// emotiv.com — a static site cannot keep a shared secret. Stored in this
// browser only, and deliberately absent from UI_KEYS in src/preset.js: that
// list is what saved files and share links carry, and credentials must never
// travel in either.
const CRED_KEY = 'motionmuse-emotiv';

const G_FACE = 'eeg face', G_MOTION = 'eeg motion', G_QUALITY = 'eeg quality';

// Long enough for a once-a-frame reader (and the pedal) to see a wink at any
// frame rate, short enough that two deliberate winks stay two.
const PULSE_MS = 220;
// A stream that has said nothing for this long has stopped, whatever the
// connection status claims; its signals fade rather than stick.
const STALE_MS = 1000;
// Below this overall contact, facial detections are guesses from electrodes
// that are not touching; they fade too. Motion does not depend on contact.
const CONTACT_FLOOR = 0.25;

const FACE_KEYS = [...Object.values(FAC_UPPER), ...Object.values(FAC_LOWER), LOOK_KEY];
const PULSE_KEYS = Object.values(FAC_PULSES);
const TILT_KEYS = ['eeg_tilt_a', 'eeg_tilt_b'];
const QUALITY_KEYS = ['eeg_contact', 'eeg_signal'];
export const EEG_KEYS = [...QUALITY_KEYS, ...TILT_KEYS, ...PULSE_KEYS, ...FACE_KEYS];

// What the node says for each connection state. Plain text; the UI adds the
// headset's name where there is one.
export const STATUS_TEXT = {
  idle:                 'Off. Needs the Emotiv Launcher running and signed in on this computer.',
  'needs-credentials':  'Enter your Cortex app’s client ID and secret below, then switch on.',
  connecting:           'Connecting to the Emotiv Launcher…',
  unreachable:          'Can’t reach the Emotiv Launcher on this computer. Check that it is running and signed in. If the browser asked to let this page reach apps on this device, allow it.',
  approve:              'Approve MotionMuse in the Emotiv Launcher (once).',
  credentials:          'The Emotiv Launcher refused the client ID or secret.',
  'no-headset':         'No headset found. Switch it on and pair it in the Emotiv Launcher.',
  'connect-flex':       'Connect the Flex in the Emotiv Launcher with its sensor map. MotionMuse picks it up from there.',
  'connecting-headset': 'Connecting the headset…',
  session:              'Opening a session…',
  streaming:            'Streaming.',
  reconnecting:         'Lost the connection. Reconnecting…',
  error:                'Cortex reported an error. Retrying…',
};

// Which signal group a missing stream takes with it, for the status line.
const STREAM_NAMES = { fac: 'facial expressions', mot: 'motion', dev: 'contact quality', eq: 'signal quality' };

export const emotivSource = (() => {
  let client = null;
  let registered = false;
  let st = { state: 'idle' };
  const listeners = [];
  const quality = { contact: null, signal: null, battery: null, weak: [] };
  const pulses = Object.fromEntries(PULSE_KEYS.map(k => [k, makePulse(PULSE_MS)]));
  let basis = null;
  let lastFac = -Infinity, lastMot = -Infinity;

  const contactOk = () => quality.contact === null || quality.contact >= CONTACT_FLOOR;

  function setStatus(s) {
    st = s;
    listeners.forEach(cb => cb(st));
  }

  function onData(stream, cols, row) {
    const now = performance.now();
    if (stream === 'mot') {
      const up = upVector(cols, row);
      if (!up) return;
      // The first sample after connecting (or after ZERO) is "level".
      if (!basis) basis = tiltBasis(up);
      const [a, b] = tilt(up, basis);
      bus.update('eeg_tilt_a', a, now);
      bus.update('eeg_tilt_b', b, now);
      lastMot = now;
    } else if (stream === 'fac') {
      const fac = readFac(cols, row);
      lastFac = now;
      if (!contactOk()) return;
      const pulse = FAC_PULSES[fac.eye];
      if (pulse) pulses[pulse].fire(now);
      for (const [k, v] of Object.entries(facLevels(fac))) bus.update(k, v, now);
    } else if (stream === 'dev') {
      const d = readDev(cols, row);
      if (!d) return;
      quality.contact = d.contact;
      quality.battery = d.battery;
      quality.weak = weakSensors(d.sensors);
      if (d.contact !== null) bus.update('eeg_contact', d.contact, now);
    } else if (stream === 'eq') {
      const q = readEq(cols, row);
      if (!q) return;
      quality.signal = q.signal;
      if (q.signal !== null) bus.update('eeg_signal', q.signal, now);
    }
  }

  function zeroAll() {
    for (const k of EEG_KEYS) bus.update(k, 0);
    Object.values(pulses).forEach(p => p.reset());
  }

  return {
    get active() { return !!client; },
    get streaming() { return st.state === 'streaming'; },
    get status() { return st; },
    get quality() { return quality; },
    get supported() { return 'WebSocket' in globalThis; },
    statusText(s = st) {
      let text = STATUS_TEXT[s.state] ?? s.state;
      if (s.state === 'streaming') {
        text = `Streaming from ${s.headset ?? 'the headset'}.`;
        const missing = (s.missing ?? []).map(m => STREAM_NAMES[m] ?? m);
        if (missing.length) text += ` Not available from this headset: ${missing.join(', ')}.`;
      } else if (s.state === 'connect-flex' && s.headset) {
        text = `Found ${s.headset}. ${text}`;
      } else if ((s.state === 'credentials' || s.state === 'error') && s.message) {
        text += ` (${s.message})`;
      }
      return text;
    },
    onStatus(cb) { listeners.push(cb); },

    registerSignals() {
      if (registered) return;
      registered = true;
      bus.register('eeg_contact', { label: 'Contact Quality', group: G_QUALITY, min: 0, max: 1, source: 'eeg' });
      bus.register('eeg_signal',  { label: 'Signal Quality',  group: G_QUALITY, min: 0, max: 1, source: 'eeg' });
      // Tilt is a position you hold, so it gets a velocity twin: a sharp nod
      // is a transient the held tilt never reaches. Adaptive, because how far
      // a head tilts comfortably differs from person to person.
      const tiltMeta = { group: G_MOTION, min: -0.6, max: 0.6, source: 'eeg', velocity: true, adapt: true, smooth: true };
      bus.register('eeg_tilt_a', { ...tiltMeta, label: 'Head Tilt A' });
      bus.register('eeg_tilt_b', { ...tiltMeta, label: 'Head Tilt B' });
      bus.register('eeg_wink_l', { label: 'Wink Left',  group: G_FACE, min: 0, max: 1, source: 'eeg' });
      bus.register('eeg_wink_r', { label: 'Wink Right', group: G_FACE, min: 0, max: 1, source: 'eeg' });
      bus.register('eeg_blink',  { label: 'Blink',      group: G_FACE, min: 0, max: 1, source: 'eeg' });
      bus.register(LOOK_KEY,     { label: 'Look L/R',   group: G_FACE, min: -1, max: 1, source: 'eeg', smooth: true });
      const lvl = { group: G_FACE, min: 0, max: 1, source: 'eeg', smooth: true };
      bus.register('eeg_brow_raise',  { ...lvl, label: 'Brow Raise' });
      bus.register('eeg_brow_furrow', { ...lvl, label: 'Brow Furrow' });
      bus.register('eeg_clench',      { ...lvl, label: 'Jaw Clench' });
      bus.register('eeg_smile',       { ...lvl, label: 'Smile' });
      bus.register('eeg_laugh',       { ...lvl, label: 'Laugh' });
      bus.register('eeg_smirk_l',     { ...lvl, label: 'Smirk Left' });
      bus.register('eeg_smirk_r',     { ...lvl, label: 'Smirk Right' });
    },

    credentials() {
      try {
        const c = JSON.parse(lsGet(CRED_KEY) || '{}');
        return { clientId: String(c.clientId ?? ''), clientSecret: String(c.clientSecret ?? '') };
      } catch {
        return { clientId: '', clientSecret: '' };
      }
    },
    setCredentials({ clientId, clientSecret }) {
      lsSet(CRED_KEY, JSON.stringify({ clientId: clientId.trim(), clientSecret: clientSecret.trim() }));
    },

    // Returns whether it started. It does not wait for Cortex: connecting
    // retries on its own, and the status line follows it.
    start() {
      if (client) return true;
      this.registerSignals();
      const { clientId, clientSecret } = this.credentials();
      if (!clientId || !clientSecret) { setStatus({ state: 'needs-credentials' }); return false; }
      basis = null;
      client = makeCortex({ clientId, clientSecret, onStatus: setStatus, onData });
      client.start();
      return true;
    },

    stop() {
      if (!client) return;
      const c = client;
      client = null;
      c.stop();
      // Leave the signals registered and resting at zero: a cable wired to
      // one should still be there when the headset comes back.
      zeroAll();
      Object.assign(quality, { contact: null, signal: null, battery: null, weak: [] });
      setStatus({ state: 'idle' });
    },

    toggle() { return client ? (this.stop(), false) : this.start(); },

    // Make the head's current position "level" for both tilts.
    zeroTilt() { basis = null; },

    // Once a frame from src/main.js. Cheap no-op while off.
    tick(now = performance.now()) {
      if (!client) return;
      for (const k of PULSE_KEYS) bus.update(k, contactOk() ? pulses[k].value(now) : 0, now);
      if (now - lastFac > STALE_MS || !contactOk()) FACE_KEYS.forEach(k => bus.decay(k));
      if (now - lastMot > STALE_MS) TILT_KEYS.forEach(k => bus.decay(k));
    },
  };
})();
