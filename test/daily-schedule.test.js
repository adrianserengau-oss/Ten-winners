const assert = require('node:assert/strict');
const { test } = require('node:test');
const cron = require('../api/cron-draw');
const pay = require('../api/pay');
const { createSessionToken, drawCadence, drawInterval, dueAt, isDrawRound, nextDraw, roundId } = require('../api/_lib/core');
const { FINALIZE, ISSUE } = require('../api/_lib/ledger');

const DAY = 24 * 60 * 60 * 1000;
const SANDBOX_REDIS = 'https://daily-test.upstash.io';

function sandbox(t, time = '2026-11-30T19:00:00Z') {
  const env = process.env;
  process.env = {
    NODE_ENV: 'development', PI_SANDBOX: 'true', PI_SANDBOX_PURCHASES: 'true', PI_SANDBOX_API_KEY: 'testnet-key',
    PI_SANDBOX_REDIS_URL: SANDBOX_REDIS, PI_SANDBOX_REDIS_TOKEN: 'testnet-redis-token',
    APP_SESSION_SECRET: 'unit-test-session-secret-at-least-32', CRON_SECRET: 'testnet-scheduler-secret',
  };
  t.after(() => { process.env = env; });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time) });
}

async function request(handler, { method = 'GET', headers = {}, body } = {}) {
  const res = {
    code: 200, value: null,
    setHeader() {}, status(code) { this.code = code; return this; }, json(value) { this.value = value; return this; },
  };
  await handler({ method, headers, body }, res);
  return res;
}

test('Testnet draws close daily at 20:00 UTC while production remains weekly', (t) => {
  sandbox(t);
  assert.equal(drawCadence(), 'daily');
  assert.equal(drawInterval(), DAY);
  for (const [at, expected] of [
    ['2026-11-30T00:00:00.000Z', '2026-11-30'],
    ['2026-11-30T19:59:59.999Z', '2026-11-30'],
    ['2026-11-30T20:00:00.000Z', '2026-12-01'],
    ['2026-12-31T20:00:00.000Z', '2027-01-01'],
    ['2028-02-28T20:00:00.000Z', '2028-02-29'],
  ]) {
    const cutoff = nextDraw(new Date(at));
    assert.equal(cutoff.toISOString(), expected + 'T20:00:00.000Z');
    assert.equal(roundId(cutoff), 'daily:' + expected);
  }
  assert.equal(dueAt('2026-12-06'), Date.parse('2026-12-06T20:00:00Z'));
  assert.equal(dueAt('daily:2026-12-06'), dueAt('2026-12-06'));
  assert.equal(isDrawRound('2026-12-06'), true);
  assert.equal(isDrawRound('daily:2026-12-06'), true);
  assert.equal(isDrawRound('2026-11-30'), false);
  assert.equal(isDrawRound('daily:2026-02-30'), false);

  process.env.VERCEL_ENV = 'production';
  assert.equal(drawCadence(), 'weekly');
  assert.equal(drawInterval(), 7 * DAY);
  assert.equal(nextDraw().toISOString(), '2026-12-06T20:00:00.000Z');
  assert.equal(roundId(nextDraw()), '2026-12-06');
  assert.equal(isDrawRound('daily:2026-12-06'), false);
  assert.equal(isDrawRound('2026-12-06'), true);
});

test('the Testnet scheduler settles due rounds once and retries a failed round independently', async (t) => {
  sandbox(t, '2026-12-07T19:00:00Z');
  const due = ['daily:2026-12-06', '2026-12-06', 'daily:2026-12-05', '2026-11-29'];
  const future = ['daily:2026-12-07', '2026-12-13'];
  const finalized = new Map();
  const started = [];
  let failedRound = 'daily:2026-12-05';
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, SANDBOX_REDIS);
    const [command, key, ...args] = JSON.parse(options.body);
    let result;
    if (command === 'SMEMBERS') {
      assert.equal(key, 'rounds:open');
      result = [...future, ...due];
    } else if (command === 'EXISTS') {
      result = Number(key.startsWith('result:') && finalized.has(key.slice('result:'.length)));
    } else if (command === 'SETNX') {
      if (key.startsWith('closing:')) started.push(key.slice('closing:'.length));
      result = 1;
    } else if (command === 'LRANGE') {
      if (failedRound && key === 'tickets:' + failedRound) return Response.json({}, { status: 503 });
      result = [];
    } else if (command === 'GET') {
      assert.match(key, /^seed:/);
      result = 'f'.repeat(64);
    } else if (command === 'EVAL') {
      assert.equal(key, FINALIZE);
      const [, round, draw, payouts] = args;
      assert.deepEqual(JSON.parse(payouts), []);
      const record = JSON.parse(draw);
      assert.equal(record.id, round);
      assert.equal(record.cancelled, true);
      finalized.set(round, record);
      result = 'ok';
    } else throw new Error('Unexpected Redis test command ' + command);
    return Response.json({ result });
  });
  assert.equal((await request(cron)).code, 401);
  assert.equal(fetch.mock.callCount(), 0);
  const headers = { authorization: 'Bearer testnet-scheduler-secret' };
  const partial = await request(cron, { headers });
  assert.equal(partial.code, 500);
  assert.deepEqual(partial.value.failed, [failedRound]);
  assert.deepEqual(partial.value.drawn.sort(), due.filter((id) => id !== failedRound).sort());
  const retried = failedRound;
  failedRound = null;
  assert.deepEqual((await request(cron, { headers })).value.drawn, [retried]);
  assert.deepEqual((await request(cron, { headers })).value.drawn, []);
  assert.deepEqual(started.sort(), [...due, retried].sort());
  assert.deepEqual([...finalized.keys()].sort(), due.sort());
});

test('new approvals target the daily round while an approved legacy Sunday payment keeps its original cutoff', async (t) => {
  sandbox(t);
  const uid = 'verified-user';
  const legacyRound = '2026-12-06';
  const identifier = 'legacy-pay-id';
  const txid = 'a'.repeat(64);
  let completed = false;
  const signed = createSessionToken({ uid, username: 'Pioneer' }, 3600, 'browser');
  const headers = { authorization: 'Bearer ' + signed };
  let credits = 0;
  const apiCalls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === SANDBOX_REDIS) {
      const [command, ...args] = JSON.parse(options.body);
      if (command === 'EVAL' && args[0] === ISSUE) {
        credits++;
        const [script, keys, id, round, user, qty, cutoff] = args;
        assert.deepEqual([script, keys, id, round, user, qty, cutoff],
          [ISSUE, 0, identifier, legacyRound, uid, 5, Date.parse('2026-12-06T20:00:00Z')]);
        return Response.json({ result: 'ok' });
      }
      return Response.json({ result: 1 });
    }
    apiCalls.push(url + ' ' + options.method);
    assert.equal(url, 'https://api.minepi.com/v2/payments/' + identifier);
    assert.equal(options.method, 'GET');
    return Response.json({ identifier, user_uid: uid, network: 'Pi Testnet', direction: 'user_to_app', amount: 5,
      metadata: { round: legacyRound, qty: 5 }, transaction: completed ? { txid, verified: true } : null,
      status: { developer_approved: completed, developer_completed: completed, transaction_verified: completed,
        cancelled: false, user_cancelled: false } });
  });
  const base = { method: 'POST', headers };
  assert.equal((await request(pay, { ...base, body: { action: 'approve', paymentId: identifier } })).code, 400);
  assert.equal(credits, 0);
  completed = true;
  assert.deepEqual((await request(pay, { ...base, body: { action: 'complete', paymentId: identifier, txid } })).value,
    { result: 'ok' });
  assert.equal(credits, 1);
  assert.equal(apiCalls.length, 2);
});
