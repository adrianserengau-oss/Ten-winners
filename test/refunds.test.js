'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { refundBatch, listRefunds } = require('../api/_lib/refunds');
const { createSessionToken, dueAt } = require('../api/_lib/core');
const admin = require('../api/admin-refunds');

const round = '2026-11-29';
const key = 'original-pi-payment';
const outgoingId = 'outgoing-pi-refund';
const wallet = 'testnet-app-wallet';
const uid = 'testnet-user';
const originalHash = 'a'.repeat(64);
const outgoingHash = 'b'.repeat(64);
const replacementHash = 'c'.repeat(64);
const complete = {
  developer_approved: true, developer_completed: true, transaction_verified: true, cancelled: false, user_cancelled: false,
};

function fixture(drawId = round, amount = 5) {
  const originalRow = { type: 'refund', status: 'pending', payment: key, amount, round: drawId, uid };
  const rows = new Map([[key, originalRow]]);
  const states = new Map();
  const outgoing = {
    identifier: outgoingId, user_uid: uid, from_address: wallet, direction: 'app_to_user', network: 'Pi Testnet', amount,
    metadata: { refundFor: key, round: drawId },
    status: { ...complete, developer_completed: false, transaction_verified: false }, transaction: null,
  };
  const original = {
    identifier: key, user_uid: uid, to_address: wallet, direction: 'user_to_app', network: 'Pi Testnet', amount,
    metadata: { qty: amount, round: drawId }, status: complete,
    transaction: { txid: originalHash, verified: true },
  };
  const control = {
    now: Date.parse('2026-11-30T00:00:00Z'), lock: null, active: null, marker: 'ok',
    draw: { id: drawId, cancelled: true, tickets: amount + 1, paidTickets: amount, refundTotal: amount,
      drawnAt: new Date(dueAt(drawId) + 1000).toISOString() },
    created: false, tx: null, lost: null, fundsUnavailable: false, expireLock: false,
    confirmOnLostSubmit: true, replacementStatus: 'active', replacementUnavailable: false, built: 0,
  };
  const calls = [];
  const store = {
    async lock(token) {
      if (control.lock) return false;
      control.lock = token;
      return true;
    },
    async owns(token) { return control.lock === token; },
    async active() { return control.active; },
    async row(id) { return structuredClone(rows.get(id)); },
    async state(id) { return structuredClone(states.get(id)); },
    async paid() { return control.marker; },
    async draw(id) { assert.equal(id, drawId); return structuredClone(control.draw); },
    async list() { return [...rows].map(([id, row]) => ({ key: id, row: structuredClone(row) })); },
    async mutate(token, action, id, state) {
      if (control.lock !== token) return false;
      if (action === 'unlock') control.lock = null;
      else if (action === 'acquire') {
        if (control.active && control.active !== id) return false;
        control.active = id;
      } else {
        if (control.active !== id) return false;
        states.set(id, structuredClone(state));
        if (action === 'finish') control.active = null;
      }
      return true;
    },
  };

  function lost(stage) {
    if (control.lost !== stage) return false;
    control.lost = null;
    return true;
  }

  const provider = {
    walletAddress: wallet,
    async verifyFunds(amount, count) {
      calls.push(['funds', amount, count]);
      if (control.fundsUnavailable && calls.filter(([name]) => name === 'funds').length === 2) {
        throw new Error('Testnet funds temporarily unavailable.');
      }
    },
    async getPayment(id) {
      if (id === key) return structuredClone(original);
      assert.equal(id, outgoingId);
      assert.equal(control.created, true);
      return structuredClone(outgoing);
    },
    async listIncomplete() {
      if (control.expireLock) control.lock = 'other-worker';
      return control.created && !outgoing.status.developer_completed ? [structuredClone(outgoing)] : [];
    },
    async createRefund(job) {
      assert.equal((await store.state(key)).stage, 'creating');
      assert.equal(control.created, false);
      calls.push(['create', job.amount]);
      control.created = true;
      if (lost('create')) throw new Error('Lost creation response.');
      return structuredClone(outgoing);
    },
    async buildTransaction() {
      calls.push(['build']);
      const first = control.built++ === 0;
      return { envelope: first ? 'first-envelope' : 'replacement-envelope', hash: first ? outgoingHash : replacementHash };
    },
    async lookupTransaction(hash) { return hash === control.tx ? hash : null; },
    async replacementStatus() {
      if (control.replacementUnavailable) throw new Error('Testnet ledger temporarily unavailable.');
      return control.replacementStatus;
    },
    async submitTransaction(envelope) {
      const state = await store.state(key);
      assert.equal(state.stage, 'signed');
      assert.equal(state.envelope, envelope);
      assert.equal(control.tx, null);
      calls.push(['submit', envelope]);
      const responseLost = lost('submit');
      if (!responseLost || control.confirmOnLostSubmit) control.tx = state.hash;
      if (responseLost) throw new Error('Lost submission response.');
      return state.hash;
    },
    async completePayment(id, hash) {
      const state = await store.state(key);
      assert.equal(state.stage, 'submitted');
      assert.equal(hash, control.tx);
      assert.equal(id, outgoingId);
      calls.push(['complete', hash]);
      outgoing.status = { ...complete };
      outgoing.transaction = { txid: hash, verified: true };
      if (lost('complete')) throw new Error('Lost completion response.');
      return structuredClone(outgoing);
    },
  };

  return { calls, control, original, rows, states, store, run: (options) => refundBatch({
    provider, store, now: () => control.now, ...options,
  }) };
}

test('a cancelled draw refunds the full verified payment including the former organization allocation', async () => {
  const { calls, run, rows, store } = fixture();
  rows.set(round + ':legacy', { type: 'refund', status: 'pending', amount: 1, round, uid });
  const result = await run();
  assert.deepEqual(result.processed, [{ key, status: 'completed', review: false }]);
  assert.deepEqual(calls, [['funds', 5, 1], ['funds', 5, 1], ['create', 5], ['build'],
    ['submit', 'first-envelope'], ['complete', outgoingHash]]);
  const items = await listRefunds(store);
  assert.equal(items[0].status, 'completed');
  assert.equal(items[0].txid, outgoingHash);
  assert.equal(items[1].managed, false);
  assert.equal(items[1].status, 'pending');
  assert.equal(rows.get(key).status, 'pending');
  assert.deepEqual((await run()).processed, []);
  assert.equal(calls.filter(([name]) => name === 'submit').length, 1);
});

test('a cancelled daily round refunds its full Testnet receipt once', async () => {
  const daily = 'daily:2026-11-28';
  const { calls, run, store } = fixture(daily, 5);
  assert.equal((await run()).processed[0].status, 'completed');
  assert.deepEqual((await run()).processed, []);
  assert.deepEqual(calls.filter(([action]) => action === 'create'), [['create', 5]]);
  assert.equal((await listRefunds(store))[0].round, daily);
});

test('an older cancelled draw without a separate paid count uses its original ticket count', async () => {
  const { control, run } = fixture();
  delete control.draw.paidTickets;
  delete control.draw.refundTotal;
  control.draw.tickets = 5;
  assert.deepEqual((await run()).processed, [{ key, status: 'completed', review: false }]);
});

for (const amount of [25, 100]) {
  test('a ' + amount + '-ticket payment marked for a full refund does not require a cancelled draw', async () => {
    const { calls, control, run } = fixture('daily:2026-11-30', amount);
    control.marker = 'refund';
    control.draw = null;
    assert.deepEqual((await run()).processed, [{ key, status: 'completed', review: false }]);
    assert.deepEqual(calls.filter(([action]) => action === 'create'), [['create', amount]]);
  });
}

for (const stage of ['create', 'submit', 'complete']) {
  test('a lost ' + stage + ' response reconciles without duplicate transfers', async () => {
    const { calls, control, run, states } = fixture();
    control.lost = stage;
    assert.deepEqual((await run()).processed, [{ key, status: 'failed', review: false }]);
    assert.equal(control.active, key);
    assert.deepEqual((await run()).processed, []);
    assert.deepEqual((await run({ force: true })).processed, [{ key, status: 'completed', review: false }]);
    assert.equal(control.active, null);
    assert.equal(states.get(key).hash, outgoingHash);
    assert.equal(states.get(key).envelope, null);
    for (const name of ['create', 'submit', 'complete']) assert.equal(calls.filter(([kind]) => kind === name).length, 1);
  });
}

test('a known pre-creation failure clears the active job and retries after the cooldown', async () => {
  const { calls, control, run, states } = fixture();
  control.fundsUnavailable = true;
  assert.equal((await run()).processed[0].status, 'failed');
  assert.equal(control.active, null);
  assert.equal(states.get(key).stage, 'ready');
  assert.ok(!calls.some(([name]) => name === 'create'));
  control.now = states.get(key).nextAttemptAt + 1;
  assert.equal((await run()).processed[0].status, 'completed');
  assert.equal(calls.filter(([name]) => name === 'create').length, 1);
});

test('a proved unused expired envelope can be rebuilt within the same outgoing payment', async () => {
  const { calls, control, run, states } = fixture();
  control.lost = 'submit';
  control.confirmOnLostSubmit = false;
  assert.equal((await run()).processed[0].status, 'failed');
  control.replacementStatus = 'expired_unused';
  assert.equal((await run({ force: true })).processed[0].status, 'completed');
  assert.equal(states.get(key).hash, replacementHash);
  assert.deepEqual(calls.filter(([name]) => ['create', 'submit'].includes(name)), [
    ['create', 5], ['submit', 'first-envelope'], ['submit', 'replacement-envelope'],
  ]);
});

test('an expired transaction with an uncertain outcome is not rebuilt or resubmitted', async () => {
  const { calls, control, run, states } = fixture();
  control.lost = 'submit';
  control.confirmOnLostSubmit = false;
  assert.equal((await run()).processed[0].status, 'failed');
  control.replacementStatus = 'expired_uncertain';
  assert.equal((await run({ force: true })).processed[0].status, 'failed');
  assert.equal(states.get(key).hash, outgoingHash);
  assert.equal(calls.filter(([name]) => name === 'build').length, 1);
  assert.equal(calls.filter(([name]) => name === 'submit').length, 1);
});

test('a transient expiry lookup failure preserves the signed refund for a retry', async () => {
  const { calls, control, run, states } = fixture();
  control.lost = 'submit';
  control.confirmOnLostSubmit = false;
  assert.equal((await run()).processed[0].status, 'failed');
  control.replacementUnavailable = true;
  assert.deepEqual((await run({ force: true })).processed, [{ key, status: 'failed', review: false }]);
  assert.equal(states.get(key).stage, 'signed');
  assert.equal(states.get(key).envelope, 'first-envelope');
  assert.equal(states.get(key).hash, outgoingHash);
  assert.equal(calls.filter(([name]) => name === 'submit').length, 1);

  control.replacementUnavailable = false;
  assert.deepEqual((await run({ force: true })).processed, [{ key, status: 'completed', review: false }]);
  assert.equal(calls.filter(([name]) => name === 'create').length, 1);
  assert.equal(calls.filter(([name]) => name === 'build').length, 1);
  assert.deepEqual(calls.filter(([name]) => name === 'submit'), [['submit', 'first-envelope'], ['submit', 'first-envelope']]);
});

for (const invalid of [
  { network: 'Pi Network' }, { to_address: 'another-wallet' }, { amount: 22.5 }, { user_uid: 'another-user' },
]) {
  test('unverified original payment is held for review ' + JSON.stringify(invalid), async () => {
    const { calls, original, run } = fixture();
    Object.assign(original, invalid);
    assert.deepEqual((await run()).processed, [{ key, status: 'failed', review: true }]);
    assert.ok(!calls.some(([name]) => ['create', 'submit', 'complete'].includes(name)));
  });
}

test('a successful round cannot trigger a refund from a credited payment', async () => {
  const { calls, control, run } = fixture();
  control.draw.cancelled = false;
  assert.deepEqual((await run()).processed, [{ key, status: 'failed', review: true }]);
  assert.ok(!calls.some(([name]) => name === 'create'));
});

for (const invalid of [
  { id: '2026-11-22' }, { drawnAt: '2026-11-29T19:59:59Z' }, { drawnAt: '2026-11-30T00:00:01Z' },
  { tickets: 10, paidTickets: 10, refundTotal: 10 }, { paidTickets: 7, refundTotal: 7 },
  { paidTickets: 4, refundTotal: 4 }, { refundTotal: 4 },
]) {
  test('a credited payment with inconsistent cancellation evidence is held for review ' + JSON.stringify(invalid), async () => {
    const { calls, control, run } = fixture();
    Object.assign(control.draw, invalid);
    assert.deepEqual((await run()).processed, [{ key, status: 'failed', review: true }]);
    assert.ok(!calls.some(([name]) => ['create', 'submit', 'complete'].includes(name)));
  });
}

test('an expired worker lease prevents remote payment creation and preserves the other worker lease', async () => {
  const { calls, control, run } = fixture();
  control.expireLock = true;
  await assert.rejects(run(), /lease expired/);
  assert.equal(control.lock, 'other-worker');
  assert.ok(!calls.some(([name]) => name === 'create'));
  assert.deepEqual(await run(), { busy: true, processed: [] });
});

test('the refund dashboard requires a verified Testnet admin session before accessing Redis', async (t) => {
  const fixtures = {
    PI_SANDBOX: 'true', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview',
    PI_SANDBOX_ADMIN_UID: uid, PI_SANDBOX_REFUNDS: 'false',
    PI_SANDBOX_REDIS_URL: 'https://refund.redis.invalid', PI_SANDBOX_REDIS_TOKEN: 'fixture-redis-token',
    APP_SESSION_SECRET: 'local-test-fixture-not-a-real-secret',
  };
  const old = Object.fromEntries(Object.keys(fixtures).map((name) => [name, process.env[name]]));
  Object.assign(process.env, fixtures);
  t.after(() => {
    for (const [name, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const fetch = t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(url, fixtures.PI_SANDBOX_REDIS_URL);
    assert.deepEqual(JSON.parse(options.body), ['HGETALL', 'payouts']);
    return new Response(JSON.stringify({ result: [] }));
  });
  const credentials = (userUid) => 'Bearer ' + createSessionToken({ uid: userUid, username: 'fixture' }, 300, 'browser');
  const adminToken = credentials(uid);

  async function request(authorization, method = 'GET') {
    const res = {
      code: 200, setHeader() {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; },
    };
    await admin({ method, headers: { authorization, 'content-type': 'application/json' } }, res);
    return res;
  }

  assert.equal((await request()).code, 401);
  assert.equal((await request(credentials('another-user'))).code, 403);
  assert.equal((await request(adminToken, 'POST')).code, 403);
  process.env.VERCEL_ENV = 'production';
  assert.equal((await request(adminToken)).code, 403);
  assert.equal(fetch.mock.callCount(), 0);
  process.env.VERCEL_ENV = 'preview';
  assert.deepEqual((await request(adminToken)).body, { enabled: false, items: [] });
  assert.equal(fetch.mock.callCount(), 1);
});
