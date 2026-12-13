# EEG input (Emotiv)

MotionMuse reads an Emotiv headset through the **Cortex API** that the EMOTIV
Launcher runs on your computer (`wss://localhost:6868`). The browser talks to
it directly; nothing leaves the machine.

## What works without a paid license

| Stream | What MotionMuse uses it for | License |
| --- | --- | --- |
| `pow` band power, 8 Hz | `eeg_theta` … `eeg_gamma`, `eeg_engagement`, `eeg_relaxation` | none |
| `eq` / `dev` contact quality, 2 Hz | `eeg_quality`, sensor gating, `eeg_ok` | none |
| `mot` motion | `eeg_motion` (vetoes band updates while you move), `eeg_tilt_a`, `eeg_tilt_b` | none |
| `fac` facial expressions | `eeg_blink`, `eeg_wink_l`, `eeg_wink_r` pulses; `eeg_clench`, `eeg_smile`, `eeg_laugh`, `eeg_brow_raise`, `eeg_brow_furrow`, `eeg_smirk_l`, `eeg_smirk_r`, `eeg_look_x` | none |
| `met` performance metrics | `eeg_met_*` | 0.1 Hz without the `pm` scope, 2 Hz with it |
| `eeg` raw µV | filtered here (1–45 Hz, 60 Hz notch), own band power | needs a license with the `eeg` scope |

**Band power** mode is the default and needs only the Launcher and a Cortex
app id. **Raw EEG** mode falls back to band power automatically if Cortex
refuses the raw stream, and says so in the node.

## Set up (once)

1. Install and open the **EMOTIV Launcher**, sign in with the Emotiv ID that
   holds the lab's license (if raw EEG is needed).
2. At emotiv.com → *My Account* → *Cortex Apps*, register an app. Copy its
   **client id** and **client secret**.
3. In MotionMuse open *Settings* → **DEV MODE** on. The **EEG Input** node
   appears in the INPUTS group.
4. Open the node's **SETUP** fold, paste the id and secret, pick the signal
   mode and mains frequency (60 Hz in North America).

## Each session

1. Serve MotionMuse locally (`python3 -m http.server 8080`) and open
   <http://localhost:8080>. A page served from localhost can always reach the
   Launcher; a public HTTPS page may make Chrome ask for local-network access.
2. Wet the saline sensors (or seat the semi-dry ones), put the headset on and
   pair it in the Launcher.
   An **EPOC Flex** cap must be connected in the Launcher itself, with its
   sensor map; the node waits for that and then picks it up.
3. Press **OFF** on the EEG node. The first time, the Launcher shows an access
   request for your app: approve it. The node retries on its own until you do.
4. Watch the quality bar. In the Launcher, get every sensor green and the
   overall contact quality high before trusting the bands. `eeg_ok` turns on
   once quality passes 60% and turns off under 45%.
5. Sanity check: close your eyes for ten seconds. `eeg_alpha` and
   `eeg_relaxation` should climb, then fall when you open them.
6. Wire `eeg_ok` into a volume or mute so the instrument goes quiet when the
   signal is not trustworthy.
7. Face and tilt: wink, clench and raise your brows and watch those bars.
   Sit level and press **ZERO TILT**, then nod and tilt. Which of Tilt A and B
   is the nod depends on how the headset sits. Face signals fade while contact
   is under 25%.

## How the signal is kept clean

- Sensors under the **MIN CONTACT** setting (default 3 of 4) are left out of
  the average.
- Relative band power (each band's share of the total), not absolute µV²/Hz, so
  re-seating the headset does not rescale everything.
- Raw mode: 1 Hz high-pass, 45 Hz low-pass, mains notch; any 2 s window with a
  peak-to-peak over 150 µV (blink, jaw clench, bump) or more than 20%
  interpolated samples is rejected.
- Head motion over a threshold vetoes updates.
- A gap under 0.6 s holds the last values; a longer one decays every EEG signal
  to rest and drops `eeg_ok`. A lost connection retries with backoff.

## Troubleshooting

- **"Could not reach Cortex"**: the Launcher is not running, or its certificate
  is not trusted. Open `https://localhost:6868` once in the same browser.
- **Invalid client credentials**: re-copy the id and secret.
- **Raw EEG needs a license**: the Emotiv ID signed in to the Launcher has no
  license with the `eeg` scope this month. Band power still works.
