const assert = require('node:assert/strict');
const { test } = require('node:test');
const claim = require('../api/free-ticket');
const { C, createSessionToken, draw, nextDraw, roundId } = require('../api/_lib/core');
const { CLAIM_FREE, FINALIZE } = require('../api/_lib/ledger');

function sandbox(t) {
  const initial = process.env;
  process.env = {
    NODE_ENV: 'development', PI_SANDBOX: 'true', PI_SANDBOX_REDIS_URL: 'https://sandbox-redis.example',
    PI_SANDBOX_REDIS_TOKEN: 'sandbox-test-token', APP_SESSION_SECRET: 'test-secret-for-free-ticket-only-12345',
  };
  t.after(() => { process.env = initial; });
}

async function request({ method = 'POST', headers = {}, body = {} } = {}) {
  const res = {
    code: 200, value: null, headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.code = code; return this; },
    json(value) { this.value = value; return this; },
  };
  await claim({ method, headers, body }, res);
  return res;
}

test('free ticket requires an isolated Sandbox and a verified app session', async (t) => {
  sandbox(t);
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected outbound fetch'); });
  const round = roundId(nextDraw());
  const headers = { 'content-type': 'application/json' };
  process.env.NODE_ENV = 'production';
  const productionToken = createSessionToken({ uid: 'production-uid', username: 'Pioneer' }, 3600, 'browser');
  assert.equal((await request({ headers, body: { round } })).code, 403);
  process.env.NODE_ENV = 'development';
  assert.equal((await request({ method: 'GET', headers })).code, 405);
  assert.equal((await request({ headers, body: { round, uid: 'fake', username: 'Pioneer' } })).code, 401);
  assert.equal((await request({ headers: { ...headers, authorization: 'Bearer ' + productionToken }, body: { round } })).code, 401);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('free ticket uses server identity, a daily window, and the common cap', async (t) => {
  sandbox(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-30T19:00:00Z') });
  const round = roundId(nextDraw());
  assert.equal(round, 'daily:2026-11-30');
  const token = createSessionToken({ uid: 'verified-uid', username: 'Pioneer' }, 3600, 'browser');
  const authorization = 'Bearer ' + token;
  const headers = { 'content-type': 'application/json', authorization };
  let result = 'claimed';
  const outbound = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://sandbox-redis.example');
    const [cmd, script, keys, id, uid, username, opens, cutoff, cap, claimedAt] = JSON.parse(options.body);
    assert.deepEqual([cmd, script, keys, id, uid, username, cap], ['EVAL', CLAIM_FREE, 0, round, 'verified-uid', 'pioneer', C.SANDBOX_MAX]);
    assert.equal(new Date(cutoff).toISOString(), '2026-11-30T20:00:00.000Z');
    assert.equal(cutoff - opens, 24 * 60 * 60 * 1000);
    assert.ok(Number.isFinite(Date.parse(claimedAt)));
    return Response.json({ result });
  });
  assert.equal((await request({ headers: { authorization }, body: { round } })).code, 415);
  assert.equal((await request({ headers, body: { round: 'daily:2026-02-30' } })).code, 400);
  assert.equal((await request({ headers, body: { round: '2026-12-06' } })).code, 400);
  process.env.KV_REST_API_URL = process.env.PI_SANDBOX_REDIS_URL;
  assert.equal((await request({ headers, body: { round } })).code, 503);
  assert.equal(outbound.mock.callCount(), 0);
  delete process.env.KV_REST_API_URL;
  const body = { round, uid: 'fake', username: 'fake', quantity: 100 };
  assert.deepEqual((await request({ headers, body })).value, { result: 'claimed' });
  result = 'already_claimed';
  assert.deepEqual((await request({ headers, body })).value, { result });
  for (result of ['stale_round', 'full']) {
    const reply = await request({ headers, body });
    assert.equal(reply.code, 409);
    assert.equal(reply.value.result, result);
  }
});

function drawFixture(t, tickets) {
  sandbox(t);
  const recorded = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const [cmd, key, ...args] = JSON.parse(options.body);
    let result;
    switch (cmd) {
      case 'EXISTS': result = 0; break;
      case 'SETNX': result = 1; break;
      case 'LRANGE': result = tickets.map((ticket) => JSON.stringify(ticket)); break;
      case 'GET': result = 'verified-seed'; break;
      case 'HGET': result = args[0]; break;
      case 'EVAL':
        assert.equal(key, FINALIZE);
        recorded.push(...JSON.parse(args[3]));
        result = 'ok';
        break;
      default: throw new Error('Unexpected Redis command ' + cmd);
    }
    return Response.json({ result });
  });
  return recorded;
}

test('cancelled draw queues each entire provenanced payment, preserves legacy rows and skips free refunds', async (t) => {
  const round = '2024-01-07';
  const recorded = drawFixture(t, [
    { n: 1, uid: 'a', payment: 'payment-a' }, { n: 2, uid: 'a', payment: 'payment-a' },
    { n: 3, uid: 'b' }, ...Array.from({ length: 7 }, (_, i) => ({ n: 4 + i, uid: 'free-' + i, free: true })),
  ]);
  const result = await draw(round);
  assert.equal(result.cancelled, true);
  assert.equal(result.tickets, 10);
  assert.equal(result.paidTickets, 3);
  assert.equal(result.refundTotal, 3);
  assert.deepEqual(recorded, [
    { id: 'payment-a', record: { type: 'refund', payment: 'payment-a', round, uid: 'a', amount: 2, status: 'pending', createdAt: result.drawnAt } },
    { id: round + ':3', record: { type: 'refund', round, uid: 'b', amount: 1, status: 'pending', createdAt: result.drawnAt } },
  ]);
});

test('free entries can win and only paid tickets fund the pool', async (t) => {
  const recorded = drawFixture(t, [
    ...Array.from({ length: 10 }, (_, i) => ({ n: i + 1, uid: 'paid-' + i })),
    { n: 11, uid: 'free-pioneer', free: true },
  ]);
  const result = await draw('2024-01-07');
  assert.equal(result.tickets, 11);
  assert.equal(result.paidTickets, 10);
  assert.equal(result.pool, 10);
  assert.equal(result.share, 0.9);
  assert.equal(result.winners.length, 10);
  assert.ok(result.winners.some((winner) => winner.nick === 'free-pioneer'));
  assert.equal(recorded.reduce((sum, payout) => sum + Math.round(payout.record.amount * 10), 0), 90);
});
