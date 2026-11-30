const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Keypair } = require('@stellar/stellar-sdk');
const { createSessionToken } = require('../api/_lib/core');
const admin = require('../api/admin-refunds');
const cron = require('../api/cron-refunds');

function fixture(t) {
  const wallet = Keypair.random();
  const env = {
    VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview', PI_SANDBOX: 'true',
    PI_SANDBOX_API_KEY: 'test-key', PI_SANDBOX_REDIS_URL: 'https://redis.test.invalid',
    PI_SANDBOX_REDIS_TOKEN: 'test-token', APP_SESSION_SECRET: 'fixture-only-session'.repeat(2),
    PI_SANDBOX_ADMIN_UID: 'operator', PI_SANDBOX_REFUNDS: 'true', PI_API_KEY: '',
    PI_SANDBOX_WALLET_ADDRESS: wallet.publicKey(), PI_SANDBOX_WALLET_SEED: wallet.secret(),
    PI_SANDBOX_REFUND_CRON_SECRET: 'test-cron-secret'.repeat(3),
  };
  const old = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  async function request(route, method, { uid, body, authorization } = {}) {
    const login = uid ? createSessionToken({ uid, username: uid }, 600, 'browser') : undefined;
    const headers = { authorization: authorization || (login && 'Bearer ' + login), 'content-type': 'application/json' };
    const res = { code: 200, setHeader() {}, status(code) { this.code = code; return this; }, json(value) { this.value = value; } };
    await route({ method, body, headers }, res);
    return res;
  }
  return { request, env };
}

test('only a verified Testnet administrator can read the refund ledger', async (t) => {
  const { request } = fixture(t);
  const fetchMock = t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(url, 'https://redis.test.invalid');
    assert.deepEqual(JSON.parse(options.body), ['HGETALL', 'payouts']);
    return Response.json({ result: [] });
  });
  assert.equal((await request(admin, 'GET')).code, 401);
  assert.equal((await request(admin, 'GET', { uid: 'pioneer' })).code, 403);
  assert.equal((await request(admin, 'GET', { uid: 'operator' })).code, 200);
  process.env.VERCEL_ENV = 'production';
  assert.equal((await request(admin, 'GET', { uid: 'operator' })).code, 403);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('an administrator confirmation is single-use, even when a worker is already running', async (t) => {
  const { request } = fixture(t);
  let read = false;
  const commands = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(url, 'https://redis.test.invalid');
    const command = JSON.parse(options.body);
    commands.push(command[0]);
    if (command[0] === 'EVAL') {
      assert.match(command[3], /^sandbox:refund-confirm:operator:/);
      const value = read ? null : JSON.stringify(['payment-id']);
      read = true;
      return Response.json({ result: value });
    }
    if (command[0] === 'SET' && command[1].startsWith('sandbox:refund-run:')) return Response.json({ result: 'OK' });
    assert.deepEqual(command.slice(0, 2), ['SET', 'sandbox:refunds:lock']);
    return Response.json({ result: null });
  });
  const body = { action: 'confirm', token: 'a'.repeat(32) };
  assert.match((await request(admin, 'POST', { uid: 'operator', body })).value.error, /already running/);
  assert.match((await request(admin, 'POST', { uid: 'operator', body })).value.error, /expired/);
  assert.deepEqual(commands, ['EVAL', 'SET', 'SET', 'EVAL']);
});

test('refund scheduler requires its own secret, POST, and Testnet opt-in', async (t) => {
  const { request, env } = fixture(t);
  const fetchMock = t.mock.method(global, 'fetch', () => assert.fail('no network request expected'));
  assert.equal((await request(cron, 'POST', { uid: 'operator' })).code, 401);
  const headers = { authorization: 'Bearer ' + env.PI_SANDBOX_REFUND_CRON_SECRET };
  assert.equal((await request(cron, 'GET', headers)).code, 405);
  process.env.PI_SANDBOX_REFUNDS = 'false';
  assert.equal((await request(cron, 'POST', headers)).code, 403);
  process.env.PI_SANDBOX_REFUNDS = 'true';
  process.env.VERCEL_ENV = 'production';
  assert.equal((await request(cron, 'POST', headers)).code, 403);
  assert.equal(fetchMock.mock.callCount(), 0);
});
