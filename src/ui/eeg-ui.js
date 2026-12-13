// The EEG node's controls: connect button, setup form, quality bar, status.
// The source itself (src/eeg.js) knows nothing about the DOM.

import { eegSource } from '../eeg.js';
import { buildSigPanel } from './signals.js';
import { toast } from './status.js';

const $ = id => document.getElementById(id);

const LABEL = { off: 'OFF', connecting: '…', retrying: '…', live: 'ON', error: 'OFF' };

export function initEegUI() {
  const btn = $('eeg-btn');
  if (!btn) return;
  const statusEl = $('eeg-status');
  const id = $('eeg-client-id'), secret = $('eeg-client-secret');
  const modeSel = $('eeg-mode'), mainsSel = $('eeg-mains'), cqSel = $('eeg-min-cq');
  const c = eegSource.cfg;
  id.value = c.clientId; secret.value = c.clientSecret;
  modeSel.value = c.mode; mainsSel.value = String(c.mains); cqSel.value = String(c.minCq);
  // No id yet: open the form, since that is the next thing to do.
  if (!c.clientId) $('eeg-setup').open = true;

  const save = () => eegSource.configure({
    clientId: id.value.trim(), clientSecret: secret.value.trim(),
    mode: modeSel.value, mains: Number(mainsSel.value), minCq: Number(cqSel.value),
  });
  [id, secret, modeSel, mainsSel, cqSel].forEach(el => el.addEventListener('change', save));

  $('eeg-zero-tilt')?.addEventListener('click', () => { eegSource.zeroTilt(); toast('Head tilt zeroed'); });

  eegSource.onStatus((s, d) => {
    btn.textContent = LABEL[s] ?? 'OFF';
    btn.classList.toggle('on', s === 'live');
    btn.setAttribute('aria-pressed', String(eegSource.wanted));
    statusEl.textContent = d || (s === 'off' ? 'Disconnected.' : s);
    if (s === 'live') buildSigPanel();   // the met signals exist only once subscribed
  });

  btn.addEventListener('click', async () => {
    save();
    btn.disabled = true;
    try {
      const on = await eegSource.toggle();
      buildSigPanel();
      if (on && eegSource.status === 'live') toast('EEG on — eeg_alpha, eeg_theta, eeg_engagement… are this node\'s outputs');
    } catch (err) {
      toast(`EEG: ${err?.message ?? err}`, 3000);
    } finally {
      btn.disabled = false;
    }
  });
}

// Every frame: the quality bar, which is the one thing to watch while seating
// the headset.
export function updateEegUI() {
  if (!eegSource.wanted) return;
  const f = $('eeg-quality-fill');
  const q = eegSource.quality.overall;
  if (f) f.style.width = `${((q ?? 0) * 100).toFixed(1)}%`;
}
