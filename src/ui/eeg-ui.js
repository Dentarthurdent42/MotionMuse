// The EEG Input node: its switch, the Cortex credentials, the connection
// status and the headset's contact quality.
//
// The status line is the main thing here. Connecting to an Emotiv headset
// passes through several hands — the Launcher, its one-time approval, the
// headset's own pairing — and each can be the one that is stuck, so the node
// says which, in words, rather than a spinner.

import { emotivSource } from '../emotiv.js';
import { syncControls, onControlChange } from '../controls.js';
import { syncSigGroups } from './signals.js';
import { toast } from './status.js';

// Contact and signal are refreshed this often while on: the quality line is
// for fitting the headset, not for playing, and twice a second reads as live.
const QUALITY_MS = 500;

const pct = v => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`);

export function qualityText(q) {
  const parts = [`contact ${pct(q.contact)}`, `signal ${pct(q.signal)}`];
  if (q.battery !== null && q.battery !== undefined) parts.push(`battery ${Math.round(q.battery)}%`);
  let text = parts.join(' · ');
  if (q.weak?.length) {
    const shown = q.weak.slice(0, 6).join(' ');
    text += ` — weak: ${shown}${q.weak.length > 6 ? ` +${q.weak.length - 6}` : ''}`;
  }
  return text;
}

export function initEegUI() {
  const btn = document.getElementById('eeg-btn');
  if (!btn) return;
  const statusEl = document.getElementById('eeg-status');
  const qualityEl = document.getElementById('eeg-quality');
  const zeroBtn = document.getElementById('eeg-zero');
  const idIn = document.getElementById('eeg-client-id');
  const secretIn = document.getElementById('eeg-client-secret');
  const creds = document.getElementById('eeg-creds');

  const saved = emotivSource.credentials();
  if (idIn) idIn.value = saved.clientId;
  if (secretIn) secretIn.value = saved.clientSecret;
  // Open the credentials on a first visit, when they are the next step.
  if (creds && !(saved.clientId && saved.clientSecret)) creds.open = true;

  const saveCreds = () => {
    emotivSource.setCredentials({ clientId: idIn?.value ?? '', clientSecret: secretIn?.value ?? '' });
  };
  idIn?.addEventListener('change', saveCreds);
  secretIn?.addEventListener('change', saveCreds);

  const paintButton = () => {
    const on = emotivSource.active;
    btn.textContent = on ? 'ON' : 'OFF';
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    if (zeroBtn) zeroBtn.disabled = !emotivSource.streaming;
  };

  let qualityTimer = null;
  const paintQuality = () => {
    if (qualityEl) qualityEl.textContent = emotivSource.streaming ? qualityText(emotivSource.quality) : '';
  };

  let lastState = emotivSource.status.state;
  emotivSource.onStatus(s => {
    if (statusEl) statusEl.textContent = emotivSource.statusText(s);
    paintButton();
    paintQuality();
    if (s.state === 'streaming' && !qualityTimer) qualityTimer = setInterval(paintQuality, QUALITY_MS);
    if (s.state !== 'streaming' && qualityTimer) { clearInterval(qualityTimer); qualityTimer = null; }
    // The signal groups open while there is something to show, and fold
    // away when the stream stops.
    if ((s.state === 'streaming') !== (lastState === 'streaming')) {
      syncSigGroups();
      if (s.state === 'streaming') toast('EEG streaming — eeg_wink_l, eeg_clench, eeg_tilt_a, …');
    }
    lastState = s.state;
  });

  // A cable into the node's switch (src/controls.js) reports here.
  onControlChange(key => { if (key === 'eeg_on') paintButton(); });

  if (!emotivSource.supported) {
    btn.disabled = true;
    btn.title = 'No WebSocket in this browser';
  }
  btn.addEventListener('click', () => {
    // Whatever is typed counts, even before the field has lost focus.
    if (idIn || secretIn) saveCreds();
    const on = emotivSource.toggle();
    if (!on && emotivSource.status.state === 'needs-credentials' && creds) creds.open = true;
    syncControls();
    paintButton();
  });
  zeroBtn?.addEventListener('click', () => {
    emotivSource.zeroTilt();
    toast('Head tilt zeroed — this position is level');
  });

  if (statusEl) statusEl.textContent = emotivSource.statusText();
  paintButton();
}
