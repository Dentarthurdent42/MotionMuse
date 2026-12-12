// The Emotiv Cortex handshake, against a fake Cortex.
//
// Nothing here can be checked by hand without a headset, a Launcher and an
// Emotiv account, so the order of the handshake, what each refusal turns into
// on the node's status line, and what heals by itself are pinned here instead.
//
// Run: npm run test:unit

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const { makeCortex, STREAMS } = await import('../../src/cortex.js');

const tick = () => new Promise(r => setImmediate(r));
async function until(pred, what) {
  for (let i = 0; i < 500; i++) { if (pred()) return; await tick(); }
  assert.fail(`timed out waiting for ${what}`);
}

// A Cortex that answers each method from `handlers` (a value, or a function of
// the params and the call count), one tick later, like a real socket.
function fakeCortex(handlers) {
  const sockets = [];
  const calls = [];
  const open = () => {
    const s = {
      sent: [],
      closed: false,
      send(text) {
        const { id, method, params } = JSON.parse(text);
        calls.push({ method, params });
        const n = calls.filter(c => c.method === method).length;
        const h = handlers[method];
        if (h === undefined) return;                 // never answers
        const out = h instanceof Function ? h(params, n) : { result: h };
        if (out === undefined) return;
        setImmediate(() => s.onmessage?.({ data: JSON.stringify({ id, ...out }) }));
      },
      close() { this.closed = true; },
      push(msg) { s.onmessage?.({ data: JSON.stringify(msg) }); },
      drop() { s.onclose?.(); },
    };
    sockets.push(s);
    setImmediate(() => s.onopen?.());
    return s;
  };
  return { open, sockets, calls, methods: () => calls.map(c => c.method) };
}

const HAPPY = {
  requestAccess: { accessGranted: true },
  authorize: { cortexToken: 'tok' },
  queryHeadsets: [{ id: 'EPOCX-1234', status: 'connected' }],
  querySessions: [],
  createSession: { id: 'sess-1' },
  subscribe: {
    success: [
      { streamName: 'fac', cols: ['eyeAct', 'uAct', 'uPow', 'lAct', 'lPow'] },
      { streamName: 'mot', cols: ['COUNTER_MEMS', 'INTERPOLATED_MEMS', 'Q0', 'Q1', 'Q2', 'Q3'] },
      { streamName: 'dev', cols: ['Battery', 'Signal', ['AF3', 'OVERALL'], 'BatteryPercent'] },
    ],
    failure: [{ streamName: 'eq', code: -32016, message: 'not available' }],
  },
};

// Every client a test makes is stopped after it, pass or fail: a client left
// running retries forever and the run never ends.
const live = [];
afterEach(() => { live.splice(0).forEach(c => c.stop()); });

function client(fake, extra = {}) {
  const states = [];
  const data = [];
  const sleeps = [];
  const c = makeCortex({
    clientId: 'id', clientSecret: 'secret',
    open: fake.open,
    sleep: ms => { sleeps.push(ms); return tick(); },
    onStatus: s => states.push(s),
    onData: (stream, cols, row) => data.push({ stream, cols, row }),
    ...extra,
  });
  live.push(c);
  return { c, states, data, sleeps, last: () => states.at(-1) };
}

test('the handshake runs in the order Cortex insists on, and data arrives with its columns', async () => {
  const fake = fakeCortex(HAPPY);
  const { c, data, last } = client(fake);
  c.start();
  await until(() => last()?.state === 'streaming', 'streaming');
  assert.deepEqual(fake.methods(),
    ['requestAccess', 'authorize', 'queryHeadsets', 'querySessions', 'createSession', 'subscribe']);
  const sub = fake.calls.find(x => x.method === 'subscribe').params;
  assert.deepEqual(sub, { cortexToken: 'tok', session: 'sess-1', streams: STREAMS });
  assert.equal(fake.calls.find(x => x.method === 'createSession').params.headset, 'EPOCX-1234');
  assert.deepEqual(last().missing, ['eq'], 'a stream the headset lacks is reported, not fatal');
  assert.equal(last().headset, 'EPOCX-1234');

  fake.sockets[0].push({ sid: 'sess-1', time: 1, fac: ['winkR', 'neutral', 0, 'clench', 0.8] });
  assert.equal(data.length, 1);
  assert.equal(data[0].stream, 'fac');
  assert.deepEqual(data[0].cols, HAPPY.subscribe.success[0].cols);
  assert.deepEqual(data[0].row, ['winkR', 'neutral', 0, 'clench', 0.8]);
  c.stop();
  assert.equal(last().state, 'idle');
  assert.ok(fake.sockets[0].closed);
});

test('an existing session for the headset is reused, not fought', async () => {
  const fake = fakeCortex({ ...HAPPY, querySessions: [{ id: 'old', headset: { id: 'EPOCX-1234' }, status: 'activated' },
                                                       { id: 'live', headsetId: 'EPOCX-1234', status: 'opened' }] });
  const { c, last } = client(fake);
  c.start();
  await until(() => last()?.state === 'streaming', 'streaming');
  assert.ok(!fake.methods().includes('createSession'));
  assert.equal(fake.calls.find(x => x.method === 'subscribe').params.session, 'live');
  c.stop();
});

test('until the Launcher approves MotionMuse, the node says so and keeps asking', async () => {
  const fake = fakeCortex({ ...HAPPY, requestAccess: (p, n) => ({ result: { accessGranted: n >= 3 } }) });
  const { c, states, last } = client(fake);
  c.start();
  await until(() => last()?.state === 'streaming', 'streaming');
  assert.equal(states.filter(s => s.state === 'approve').length, 2);
  c.stop();
});

test('refused credentials stop the loop: retrying cannot fix a wrong secret', async () => {
  const fake = fakeCortex({ ...HAPPY, requestAccess: () => ({ error: { code: -32021, message: 'Invalid client credentials' } }) });
  const { c, last, sleeps } = client(fake);
  c.start();
  await until(() => last()?.state === 'credentials', 'credentials');
  assert.equal(c.running, false);
  assert.match(last().message, /Invalid client credentials/);
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(fake.sockets.length, 1, 'no second attempt');
  assert.deepEqual(sleeps, []);
});

test('a Flex is left for the Launcher to connect with its sensor map', async () => {
  let connected = false;
  const fake = fakeCortex({
    ...HAPPY,
    queryHeadsets: () => ({ result: [{ id: 'EPOCFLEX-AB12', status: connected ? 'connected' : 'discovered' }] }),
  });
  const { c, last } = client(fake);
  c.start();
  await until(() => last()?.state === 'connect-flex', 'connect-flex');
  assert.equal(last().headset, 'EPOCFLEX-AB12');
  assert.ok(!fake.methods().includes('controlDevice'), 'no connect without the person’s sensor map');
  connected = true;
  await until(() => last()?.state === 'streaming', 'streaming once the Launcher connects it');
  c.stop();
});

test('any other headset that is only discovered is asked to connect', async () => {
  let connected = false;
  const fake = fakeCortex({
    ...HAPPY,
    queryHeadsets: () => ({ result: [{ id: 'INSIGHT-5', status: connected ? 'connected' : 'discovered' }] }),
    controlDevice: p => { if (p.command === 'connect') connected = true; return { result: {} }; },
  });
  const { c, states, last } = client(fake);
  c.start();
  await until(() => last()?.state === 'streaming', 'streaming');
  assert.ok(states.some(s => s.state === 'connecting-headset'));
  assert.deepEqual(fake.calls.find(x => x.method === 'controlDevice').params, { command: 'connect', headset: 'INSIGHT-5' });
  c.stop();
});

test('no headset at all: says so, scans, and picks one up when it appears', async () => {
  let list = [];
  const fake = fakeCortex({ ...HAPPY, queryHeadsets: () => ({ result: list }), controlDevice: { } });
  const { c, last } = client(fake);
  c.start();
  await until(() => last()?.state === 'no-headset', 'no-headset');
  assert.deepEqual(fake.calls.find(x => x.method === 'controlDevice').params, { command: 'refresh' });
  list = [{ id: 'EPOCX-9', status: 'connected' }];
  await until(() => last()?.state === 'streaming', 'streaming');
  c.stop();
});

test('a closed session or a dropped socket reconnects from the top', async () => {
  const fake = fakeCortex(HAPPY);
  const { c, states, last } = client(fake);
  c.start();
  await until(() => last()?.state === 'streaming', 'streaming');
  fake.sockets[0].push({ warning: { code: 1, message: 'session closed' } });
  await until(() => fake.sockets.length === 2 && last()?.state === 'streaming', 'second stream');
  assert.ok(states.some(s => s.state === 'reconnecting'));
  assert.ok(fake.sockets[0].closed);

  fake.sockets[1].drop();
  await until(() => fake.sockets.length === 3 && last()?.state === 'streaming', 'third stream');
  c.stop();
});

test('an informational warning is not a reason to reconnect', async () => {
  const fake = fakeCortex(HAPPY);
  const { c, last } = client(fake);
  c.start();
  await until(() => last()?.state === 'streaming', 'streaming');
  fake.sockets[0].push({ warning: { code: 142, message: 'headset scanning finished' } });
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(fake.sockets.length, 1);
  assert.equal(last().state, 'streaming');
  c.stop();
});

test('no Launcher listening: reported as unreachable and retried', async () => {
  let up = false;
  const fake = fakeCortex(HAPPY);
  const open = url => {
    if (up) return fake.open(url);
    const s = {};
    setImmediate(() => s.onerror?.());
    return s;
  };
  const { c, last } = client(fake, { open });
  c.start();
  await until(() => last()?.state === 'unreachable', 'unreachable');
  up = true;
  await until(() => last()?.state === 'streaming', 'streaming once the Launcher is up');
  c.stop();
});

test('nothing subscribed at all is an error with Cortex’s own reason', async () => {
  const fake = fakeCortex({ ...HAPPY, subscribe: { success: [], failure: [{ streamName: 'fac', message: 'no license' }] } });
  const { c, states } = client(fake);
  c.start();
  await until(() => states.some(s => s.state === 'error'), 'error');
  assert.equal(states.find(s => s.state === 'error').message, 'no license');
  c.stop();
});

test('stop() mid-handshake ends it quietly', async () => {
  const fake = fakeCortex({ ...HAPPY, authorize: undefined });   // authorize never answers
  const { c, last } = client(fake);
  c.start();
  await until(() => fake.methods().includes('authorize'), 'authorize sent');
  c.stop();
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(last().state, 'idle');
  assert.equal(fake.sockets.length, 1);
});
