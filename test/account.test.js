const assert = require('node:assert/strict');
const { test } = require('node:test');
const account = require('../api/account');
const { createSessionToken, nextDraw, roundId } = require('../api/_lib/core');
const { STATES } = require('../api/_lib/refunds');

test('account shows free entries, normalized refunds, and verified payment notifications', async (t) => {
  const originalEnv = process.env;
  process.env = {
    NODE_ENV: 'development', PI_SANDBOX: 'true', PI_SANDBOX_REDIS_URL: 'https://sandbox-redis.example',
    PI_SANDBOX_REDIS_TOKEN: 'sandbox-test-token', APP_SESSION_SECRET: 'test-secret-for-account-only-012345',
  };
  t.after(() => { process.env = originalEnv; });
  const current = roundId(nextDraw());
  const cancelled = '2024-01-07', successful = '2024-01-14', unrecorded = '2024-01-21';
  const cancelledAt = cancelled + 'T20:00:01Z', successfulAt = successful + 'T20:00:01Z';
  const paidAt = '2024-01-15T08:30:00Z', txid = 'a'.repeat(64);
  const records = {
    'refund-done': { type: 'refund', round: cancelled, payment: 'refund-done', amount: 5, status: 'pending', createdAt: cancelledAt },
    'refund-waiting': { type: 'refund', round: cancelled, payment: 'refund-waiting', amount: 1, status: 'pending', createdAt: cancelledAt },
    'refund-failed': { type: 'refund', round: cancelled, payment: 'refund-failed', amount: 1, status: 'pending', createdAt: cancelledAt },
    '2024-01-07:3': { type: 'refund', round: cancelled, amount: 1, status: 'paid', createdAt: cancelledAt, paidAt },
    '2024-01-14:1': { type: 'prize', round: successful, amount: 0.9, status: 'pending', createdAt: successfulAt },
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://sandbox-redis.example');
    const [cmd, key, ...args] = JSON.parse(options.body);
    let result;
    if (cmd === 'EVAL' && key.includes('HGETALL')) {
      assert.equal(args[1], 'verified-uid');
      result = Object.entries(records).flatMap(([id, row]) => [id, JSON.stringify(row)]);
    } else if (cmd === 'EVAL') {
      assert.deepEqual(args, [0, 'verified-uid', current, unrecorded, successful, cancelled]);
      result = [[1, 1], [36, 0], [3, 1], [5, 0]];
    } else if (cmd === 'LRANGE' && key === 'history') {
      result = [successful, cancelled];
    } else if (cmd === 'LRANGE' && key === 'transactions:verified-uid') {
      result = [
        { id: 'free-current', type: 'free_ticket', round: current, amount: 0, status: 'credited', at: successfulAt },
        { id: 'buy-valid', round: successful, amount: 2, status: 'credited', at: successfulAt },
        { id: 'late-payment', round: cancelled, amount: 5, status: 'refund_pending', at: cancelledAt },
        { id: 'buy-unrecorded', round: unrecorded, amount: 10, status: 'credited', at: unrecorded + 'T01:05:00Z' },
      ].map(JSON.stringify);
    } else if (cmd === 'LRANGE') {
      result = [];
    } else if (cmd === 'SMEMBERS') {
      result = ['purchase:buy-valid'];
    } else if (cmd === 'HGET') {
      result = null;
    } else if (cmd === 'MGET') {
      assert.deepEqual([key, ...args], [unrecorded, successful, cancelled].map((id) => 'result:' + id));
      result = [null, JSON.stringify({ id: successful, drawnAt: successfulAt }),
        JSON.stringify({ id: cancelled, drawnAt: cancelledAt, cancelled: true })];
    } else if (cmd === 'HMGET') {
      assert.equal(key, STATES);
      assert.deepEqual(args, ['refund-done', 'refund-waiting', 'refund-failed']);
      result = [
        { status: 'completed', stage: 'completed', hash: txid, completedAt: paidAt },
        { status: 'processing', stage: 'signed', hash: 'b'.repeat(64) },
        { status: 'failed', stage: 'ready', reason: 'Private diagnostic', review: true },
      ].map(JSON.stringify);
    } else {
      throw new Error('Unexpected Redis command ' + cmd);
    }
    return Response.json({ result });
  });

  const token = createSessionToken({ uid: 'verified-uid', username: 'Pioneer' }, 3600, 'browser');
  const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(value) { this.value = value; } };
  await account({ method: 'GET', headers: { authorization: 'Bearer ' + token } }, res);
  const data = res.value;
  assert.deepEqual(data.tickets[0], { round: current, count: 1, free: 1, status: 'open' });
  assert.deepEqual(data.tickets[1], { round: unrecorded, count: 36, free: 0, status: 'awaiting_result' });
  assert.deepEqual(data.tickets.slice(2).map(({ status }) => status), ['completed', 'cancelled']);
  assert.equal(data.transactions[0].type, 'free_ticket');
  assert.deepEqual(data.refunds[0], { round: cancelled, amount: 5, at: cancelledAt, paidAt, txid, status: 'completed', verified: true });
  assert.equal(data.refunds[1].status, 'processing');
  assert.equal(data.refunds[1].txid, null);
  assert.equal(data.refunds[2].status, 'failed');
  assert.equal(Object.hasOwn(data.refunds[2], 'reason'), false);
  assert.equal(data.refunds[3].txid, null);
  assert.equal(data.refunds[3].verified, false);
  assert.equal(data.payouts.find(({ type }) => type === 'prize').amount, 0.9);
  assert.deepEqual(data.notifications.map(({ type }) => type).sort(),
    ['draw_announced', 'draw_cancelled', 'purchase_confirmed', 'purchase_confirmed', 'refund_completed', 'winning']);
  assert.equal(data.notifications.find(({ id }) => id === 'purchase:buy-valid').read, true);
  assert.deepEqual(data.notifications.filter(({ round }) => round === unrecorded).map(({ type }) => type), ['purchase_confirmed']);
});
