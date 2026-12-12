// Emotiv Cortex — the local service the Emotiv Launcher runs.
//
// MotionMuse never talks to an Emotiv headset directly. The headset pairs with
// the Launcher, and the Launcher runs Cortex: a JSON-RPC server on
// wss://localhost:6868 that hands the headset's streams to any app the user
// has approved. That is less a detour than a head start: Cortex already grades
// every sensor's contact, and already turns winks, jaw clenches and brow
// movements into labelled events, so what this file does is the handshake and
// keeping it alive.
//
// The handshake, in the order Cortex insists on:
//
//   requestAccess  the user approves MotionMuse once, inside the Launcher
//   authorize      a token for everything after
//   queryHeadsets  pick the connected headset (or ask Cortex to connect one)
//   createSession  one per headset; an existing one is reused, not fought
//   subscribe      each stream's column order comes back with the reply
//
// Every failure that can heal does heal: the loop retries from the top, so
// starting the Launcher after MotionMuse, or switching the headset off and on,
// needs no click. The two that cannot heal by waiting — the Launcher refusing
// the client ID/secret, and stop() — end the loop.
//
// DOM-free and timer-injectable: the socket factory and the sleep are
// parameters, so the whole cycle runs under node --test against a fake Cortex
// (tests/unit/cortex.test.js).

export const CORTEX_URL = 'wss://localhost:6868';

// What MotionMuse asks for. All four come with a free Emotiv account on every
// headset; only raw EEG and fast performance metrics need a paid license, and
// nothing here uses them. A stream the headset cannot give (facial
// expressions on an EPOC Flex whose sensor map Emotiv's detections do not
// support, say) is reported as missing rather than taking the rest down.
export const STREAMS = ['mot', 'fac', 'dev', 'eq'];

const RETRY_MS = 3000;
const REQUEST_TIMEOUT_MS = 15000;

// Cortex warnings this client acts on. The numbers are Cortex's own (see
// Emotiv's cortex-example); anything else is informational.
const W_STREAMS_STOPPED = 0;
const W_SESSION_CLOSED = 1;
// "The APIs cannot be registered. Please re-open the connection." The socket
// still accepts bytes but nothing answers — only reopening helps.
const W_STALE_CONNECTION = 11;
const W_HEADSET_TIMEOUT = 102;
const W_HEADSET_DISCONNECTED = 103;
const RESTART_WARNINGS = new Set([
  W_STREAMS_STOPPED, W_SESSION_CLOSED, W_STALE_CONNECTION, W_HEADSET_TIMEOUT, W_HEADSET_DISCONNECTED,
]);

const ERR_SESSION_EXISTS = -32005;

// An EPOC Flex needs its sensor map sent with `controlDevice connect`. That
// map is the person's — which electrode went where on the cap — and the
// Launcher already has a screen for it. So a Flex is connected there, and
// this client waits for it to show up connected rather than guessing a map.
const isFlex = id => /flex/i.test(String(id ?? ''));

export class CortexError extends Error {
  // `state` is the status the UI shows for it; `fatal` ends the retry loop.
  constructor(state, message = '', { code, fatal = false } = {}) {
    super(message || state);
    this.state = state;
    this.code = code;
    this.fatal = fatal;
  }
}

export function makeCortex({
  clientId, clientSecret,
  url = CORTEX_URL,
  open = u => new WebSocket(u),
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  onStatus = () => {},
  onData = () => {},
} = {}) {
  let running = false;
  let ws = null;
  let nextId = 1;
  const pending = new Map();   // request id → { resolve, reject, timer }
  let token = null;
  let sessionId = null;
  let headsetId = null;
  let cols = {};
  let endCycle = null;          // resolves the streaming wait

  const status = (state, extra = {}) => onStatus({ state, headset: headsetId, ...extra });

  function connectSocket() {
    return new Promise((resolve, reject) => {
      let s;
      try { s = open(url); } catch (e) {
        reject(new CortexError('unreachable', e?.message)); return;
      }
      s.onopen = () => resolve(s);
      // A refused connection fires error then close; either one, before
      // open, means there is nothing listening that will talk to us. The
      // browser does not say whether that is a stopped Launcher, an
      // untrusted certificate or a denied local-network prompt.
      s.onerror = () => reject(new CortexError('unreachable'));
      s.onclose = () => reject(new CortexError('unreachable'));
    });
  }

  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!ws) { reject(new CortexError('reconnecting')); return; }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new CortexError('reconnecting', `${method} timed out`));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new CortexError('reconnecting', e?.message));
      }
    });
  }

  function handle(text) {
    let m;
    try { m = JSON.parse(text); } catch { return; }
    if (m && m.id !== undefined && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new CortexError('error', m.error.message, { code: m.error.code }));
      else p.resolve(m.result);
      return;
    }
    if (m?.warning) {
      if (RESTART_WARNINGS.has(m.warning.code)) endCycle?.('reconnecting');
      return;
    }
    // A data sample: { sid, time, <stream>: [values in `cols` order] }.
    if (m?.sid !== undefined) {
      for (const stream of STREAMS) {
        if (m[stream]) onData(stream, cols[stream] ?? [], m[stream], m.time);
      }
    }
  }

  // Wait between retries, and give up the cycle if it was torn down meanwhile.
  async function wait(ms) {
    const sock = ws;
    await sleep(ms);
    if (!running || ws !== sock || !ws) throw new CortexError('reconnecting');
  }

  async function authorize() {
    try {
      for (;;) {
        const res = await call('requestAccess', { clientId, clientSecret });
        if (res?.accessGranted) break;
        status('approve');
        await wait(RETRY_MS);
      }
      const res = await call('authorize', { clientId, clientSecret, debit: 1 });
      token = res?.cortexToken;
    } catch (e) {
      // An error *answer* here is Cortex refusing the credentials; anything
      // else (a timeout, a dropped socket) heals by retrying.
      if (e.state === 'error') throw new CortexError('credentials', e.message, { code: e.code, fatal: true });
      throw e;
    }
    if (!token) throw new CortexError('credentials', 'no token in the reply', { fatal: true });
  }

  async function findHeadset() {
    for (;;) {
      const list = await call('queryHeadsets', {});
      const headsets = Array.isArray(list) ? list : [];
      const ready = headsets.find(h => h.status === 'connected');
      if (ready) { headsetId = ready.id; return; }
      const found = headsets[0];
      if (!found) {
        headsetId = null;
        status('no-headset');
        // Kick a Bluetooth scan; the next query sees what it found.
        call('controlDevice', { command: 'refresh' }).catch(() => {});
      } else if (isFlex(found.id)) {
        headsetId = found.id;
        status('connect-flex');
      } else {
        headsetId = found.id;
        status('connecting-headset');
        if (found.status !== 'connecting') {
          await call('controlDevice', { command: 'connect', headset: found.id }).catch(() => {});
        }
      }
      await wait(RETRY_MS);
    }
  }

  async function openSession() {
    status('session');
    const existing = async () => {
      const list = await call('querySessions', { cortexToken: token }).catch(() => []);
      return (Array.isArray(list) ? list : []).find(s =>
        (s.headsetId ?? s.headset?.id) === headsetId && ['active', 'opened'].includes(s.status));
    };
    const mine = await existing();
    if (mine) { sessionId = mine.id; return; }
    const create = () => call('createSession', { cortexToken: token, headset: headsetId, status: 'active' });
    try {
      sessionId = (await create())?.id;
    } catch (e) {
      if (e.code !== ERR_SESSION_EXISTS) throw e;
      // Cortex takes a moment to retire a session it has just closed; one
      // look again usually finds the live one.
      await wait(1000);
      sessionId = (await existing())?.id ?? (await create())?.id;
    }
    if (!sessionId) throw new CortexError('error', 'Cortex did not open a session');
  }

  async function subscribe() {
    const res = await call('subscribe', { cortexToken: token, session: sessionId, streams: STREAMS });
    cols = {};
    for (const ok of res?.success ?? []) cols[ok.streamName] = ok.cols ?? [];
    const missing = (res?.failure ?? []).map(f => f.streamName);
    if (!Object.keys(cols).length) {
      const why = (res?.failure ?? []).map(f => f.message).filter(Boolean).join('; ');
      throw new CortexError('error', why || 'no stream could be subscribed');
    }
    return missing;
  }

  async function cycle() {
    status('connecting');
    ws = await connectSocket();
    const ended = new Promise(r => { endCycle = r; });
    ws.onmessage = e => handle(e.data);
    ws.onerror = () => {};
    ws.onclose = () => endCycle?.('reconnecting');
    // The steps race the socket: a close part-way through must not leave a
    // step waiting on an answer that will never come.
    const steps = (async () => {
      await authorize();
      await findHeadset();
      await openSession();
      const missing = await subscribe();
      status('streaming', { missing });
    })();
    // A step's own failure (refused credentials, say) rejects the race and
    // propagates as itself. If the socket goes first, whatever the steps do
    // next is a consequence of that, so their rejection is swallowed.
    steps.catch(() => {});
    const outcome = await Promise.race([steps.then(() => ended), ended]);
    throw new CortexError(outcome ?? 'reconnecting');
  }

  function teardown() {
    endCycle = null;
    const s = ws;
    ws = null;
    if (s) {
      s.onopen = s.onmessage = s.onerror = s.onclose = null;
      try { s.close(); } catch { /* already closed */ }
    }
    pending.forEach(p => { clearTimeout(p.timer); p.reject(new CortexError('reconnecting')); });
    pending.clear();
    token = sessionId = null;
    cols = {};
  }

  async function run() {
    while (running) {
      try {
        await cycle();
      } catch (e) {
        if (!running) break;
        if (e.fatal) {
          running = false;
          teardown();
          status(e.state, { message: e.message });
          break;
        }
        status(e.state ?? 'reconnecting', { message: e.message });
      }
      teardown();
      if (!running) break;
      await sleep(RETRY_MS);
    }
  }

  return {
    get running() { return running; },
    get headset() { return headsetId; },
    start() {
      if (running) return;
      running = true;
      run();
    },
    stop() {
      if (!running && !ws) return;
      running = false;
      endCycle?.('stopped');
      teardown();
      headsetId = null;
      status('idle');
    },
  };
}
