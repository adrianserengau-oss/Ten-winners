const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { purchaseBlocker, purchasesEnabled } = require('../api/_lib/sandbox');
const { C, authUser, createSessionToken, nextDraw, r, roundId } = require('../api/_lib/core');
const pay = require('../api/pay');
const state = require('../api/state');
const { TICKET_STATE } = require('../api/_lib/ledger');

const config = {
  NODE_ENV: 'development',
  PI_SANDBOX: 'true',
  PI_SANDBOX_PURCHASES: 'true',
  PI_SANDBOX_API_KEY: 'test-key',
  PI_SANDBOX_REDIS_URL: 'https://test.redis.invalid',
  PI_SANDBOX_REDIS_TOKEN: 'test-token',
  APP_SESSION_SECRET: 'test-session-secret-only-for-fixtures',
};
const paymentId = 'sandbox-payment-1';
const txid = 'a'.repeat(64);
const uid = 'test-user';

function setEnv(t, overrides = {}) {
  const values = { ...config, VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview', ...overrides };
  const keys = [...new Set([...Object.keys(values), 'VERCEL', 'VERCEL_URL', 'PI_API_KEY', 'PI_SANDBOX_WALLET_ADDRESS',
    'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'])];
  const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const apply = (env) => {
    for (const key of keys) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  };
  apply(values);
  t.after(() => apply(old));
}

function response() {
  return { code: 200, status(code) { this.code = code; return this; }, json(data) { this.data = data; } };
}

function fixture(t, overrides = {}) {
  setEnv(t);
  const p = {
    identifier: paymentId, user_uid: uid, direction: 'user_to_app', network: 'Pi Testnet',
    amount: 5, metadata: { round: roundId(nextDraw()), qty: 5 },
    status: {
      cancelled: false, user_cancelled: false, developer_approved: true,
      developer_completed: false, transaction_verified: false,
    },
    transaction: { txid, verified: false },
    ...overrides,
  };
  const calls = [];
  const pending = new Set();
  const control = { have: 0, failLedger: false, verify: true, lostCompletionResponse: false };
  const respond = (body, status = 200) => new Response(JSON.stringify(body), { status });
  t.mock.method(global, 'fetch', async (url, options) => {
    if (url === config.PI_SANDBOX_REDIS_URL) {
      const [cmd, ...args] = JSON.parse(options.body);
      calls.push(cmd);
      if (cmd === 'SADD') pending.add(args[1]);
      if (cmd === 'SREM') pending.delete(args[1]);
      if (cmd === 'EVAL' && args[0] === TICKET_STATE) return respond({ result: [3, 2, 1, 1] });
      if (cmd === 'EVAL' && args[1] === 0) {
        assert.equal(args[7], 100);
        if (control.failLedger) return respond({ error: 'outage' }, 503);
        pending.delete(args[2]);
      }
      return respond({ result: { GET: 'seed', HGET: control.have, LRANGE: [], SMEMBERS: [...pending], EVAL: 'ok' }[cmd] ?? 1 });
    }
    assert.equal(options.headers.Authorization, 'Key test-key');
    assert.match(url, /^https:\/\/api\.minepi\.com\/v2\/payments\//);
    const path = new URL(url).pathname.split('/').slice(3).join('/');
    calls.push(path);
    if (path.endsWith('/approve')) {
      if (control.approvalResponse) return respond(control.approvalResponse(p));
      p.status.developer_approved = true;
      if (control.lostApprovalResponse) return respond({}, 503);
    }
    if (path.endsWith('/complete')) {
      assert.deepEqual(JSON.parse(options.body), { txid });
      p.status.developer_completed = true;
      p.status.transaction_verified = control.verify;
      p.transaction.verified = control.verify;
      if (control.afterCompletion) control.afterCompletion(p);
      if (control.lostCompletionResponse) return respond({}, 503);
    }
    return respond(p);
  });
  const session = createSessionToken({ uid, username: 'fixture' }, 600, 'browser');
  async function request(action, body = {}, headers = { authorization: 'Bearer ' + session }) {
    const res = response();
    await pay({ method: 'POST', headers, body: { action, paymentId, txid, ...body } }, res);
    return { status: res.code, body: res.data };
  }
  return { calls, control, request, payment: p };
}

test('Sandbox configuration requires opt-in, isolated Redis and a known nonproduction runtime', () => {
  assert.equal(purchasesEnabled(config), true);
  assert.equal(purchasesEnabled({ ...config, PI_SANDBOX: ' True ', PI_SANDBOX_PURCHASES: '  TRUE\r\n' }), true);
  for (const overrides of [
    { NODE_ENV: 'production' }, { NODE_ENV: '' }, { PI_SANDBOX: '' },
    { PI_SANDBOX_PURCHASES: 'false' }, { PI_SANDBOX_PURCHASES: '1' }, { PI_SANDBOX_PURCHASES: '"true"' },
    { PI_SANDBOX_API_KEY: '' }, { PI_SANDBOX_REDIS_TOKEN: '' }, { PI_API_KEY: 'test-key' },
    { VERCEL: '1' }, { VERCEL_URL: 'example.vercel.app' }, { VERCEL_ENV: 'production' },
    { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'production' },
    { UPSTASH_REDIS_REST_URL: 'https://TEST.redis.invalid.:443/' },
    { KV_REST_API_TOKEN: ' test-token ' }, { PI_SANDBOX_REDIS_URL: 'http://test.redis.invalid' },
  ]) assert.equal(purchasesEnabled({ ...config, ...overrides }), false, JSON.stringify(overrides));
  assert.equal(purchasesEnabled({ ...config, NODE_ENV: 'production', VERCEL_ENV: 'preview' }), true);
  assert.equal(purchaseBlocker({ ...config, PI_API_KEY: ' test-key ' }), 'shared_pi_key');
  assert.equal(purchaseBlocker({ ...config, PI_SANDBOX_REDIS_URL: 'https://test.redis.invalid/path' }), 'invalid_redis');
});

test('a Sandbox storage blocker is visible without talking to either database', async (t) => {
  setEnv(t, { UPSTASH_REDIS_REST_URL: 'https://TEST.redis.invalid.:443/', UPSTASH_REDIS_REST_TOKEN: 'main-token' });
  const fetchMock = t.mock.method(global, 'fetch', () => assert.fail('no Redis request expected'));
  const res = response();
  await state({ headers: {} }, res);
  assert.equal(res.code, 503);
  assert.equal(res.data.purchaseBlocker, 'shared_redis');
  assert.equal(res.data.purchasesEnabled, false);
  await assert.rejects(r('SET', 'test', 'value'), /Redis is not configured/);
  process.env.VERCEL_TARGET_ENV = 'production';
  await state({ headers: {} }, res);
  assert.equal(res.data.purchaseBlocker, 'outside_sandbox');
  await assert.rejects(r('SET', 'test', 'value'), /Sandbox deployment/);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('missing and unavailable Sandbox storage return actionable state', async (t) => {
  setEnv(t, { PI_SANDBOX_REDIS_TOKEN: '' });
  const fetchMock = t.mock.method(global, 'fetch', () => new Response('', { status: 503 }));
  const res = response();
  await state({ headers: {} }, res);
  assert.equal(res.code, 503);
  assert.equal(res.data.purchaseBlocker, 'missing_redis');
  assert.equal(fetchMock.mock.callCount(), 0);
  process.env.PI_SANDBOX_REDIS_TOKEN = 'test-token';
  await state({ headers: {} }, res);
  assert.equal(res.code, 503);
  assert.equal(res.data.purchaseBlocker, 'redis_unavailable');
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('state offers all bundles in Sandbox and the 10-ticket cap outside it', async (t) => {
  fixture(t);
  const req = { headers: {} }, res = response();
  await state(req, res);
  assert.equal(res.data.max, 100);
  assert.equal(res.data.cadence, 'daily');
  assert.match(res.data.round, /^daily:/);
  assert.deepEqual(res.data.bundles, [1, 5, 10, 50, 100]);
  assert.equal(res.data.paidTickets, 2);
  assert.equal(typeof res.data.serverNow, 'number');
  process.env.PI_SANDBOX = 'false';
  process.env.PI_SANDBOX_PURCHASES = 'false';
  process.env.KV_REST_API_URL = config.PI_SANDBOX_REDIS_URL;
  process.env.KV_REST_API_TOKEN = config.PI_SANDBOX_REDIS_TOKEN;
  await state(req, res);
  assert.equal(res.data.purchasesEnabled, false);
  assert.equal(res.data.cadence, 'weekly');
  assert.equal(res.data.drawDayUtc, 0);
  assert.equal(res.data.max, 10);
  assert.deepEqual(res.data.bundles, [1, 5, 10]);
});

test('Sandbox sessions and Mainnet sessions cannot be used across environments', async (t) => {
  setEnv(t, { PI_SANDBOX: 'false', PI_SANDBOX_PURCHASES: 'false' });
  const user = { uid, username: 'fixture' };
  const request = (token) => ({ headers: { authorization: 'Bearer ' + token } });
  const mainnet = request(createSessionToken(user, 600, 'browser'));
  process.env.PI_SANDBOX = 'true';
  const sandbox = request(createSessionToken(user, 600, 'browser'));
  assert.deepEqual(await authUser(sandbox), user);
  assert.equal(await authUser(mainnet), null);
  process.env.PI_SANDBOX = 'false';
  assert.equal(await authUser(sandbox), null);
  assert.deepEqual(await authUser(mainnet), user);
});

test('the page offers the same bundles as the API and respects the existing cap', () => {
  const html = readFileSync(require.resolve('../public/index.html'), 'utf8');
  const buttons = [...html.matchAll(/data-buy="(\d+)"/g)].map((match) => Number(match[1]));
  assert.deepEqual(buttons, C.OFFERED_BUNDLES);
  assert.deepEqual(buttons, [1, 5, 10, 50, 100]);
  assert.equal(C.MAX, 10);
  assert.equal(C.SANDBOX_MAX, 100);
  assert.equal(C.PRICE, 1);
});

test('all payment actions in production fail before Pi or Redis calls', async (t) => {
  const { calls, request } = fixture(t);
  process.env.VERCEL_ENV = 'production';
  for (const action of ['approve', 'complete', 'incomplete', 'recover']) {
    assert.equal((await request(action)).status, 403);
  }
  assert.deepEqual(calls, []);
});

test('a known Mainnet credential blocks checkout before Pi or Redis calls', async (t) => {
  const { calls, request } = fixture(t);
  process.env.PI_API_KEY = config.PI_SANDBOX_API_KEY;
  assert.equal((await request('approve')).status, 403);
  assert.deepEqual(calls, []);
});

test('payment approval requires a verified session, an eligible order, and room under the cap', async (t) => {
  const { calls, control, request } = fixture(t, {
    transaction: null,
    status: { cancelled: false, user_cancelled: false, developer_approved: false, developer_completed: false,
      transaction_verified: false },
  });
  assert.equal((await request('approve', {}, {})).status, 401);
  assert.deepEqual(calls, []);
  control.have = 96;
  assert.equal((await request('approve')).status, 400);
  assert.ok(!calls.includes(paymentId + '/approve'));
  control.have = 95;
  assert.deepEqual(await request('approve'), { status: 200, body: { result: 'approved' } });
  assert.equal(calls.filter((call) => call.endsWith('/approve')).length, 1);
  assert.equal((await request('approve')).status, 200);
  assert.equal(calls.filter((call) => call.endsWith('/approve')).length, 1);
});

test('approval confirms provider state and recovers from a lost response', async (t) => {
  const { calls, control, payment, request } = fixture(t, { transaction: null });
  payment.status.developer_approved = false;
  control.approvalResponse = (p) => p;
  assert.equal((await request('approve')).status, 400);
  control.approvalResponse = (p) => ({ ...p, network: 'Pi Network', status: { ...p.status, developer_approved: true } });
  assert.equal((await request('approve')).status, 400);
  control.approvalResponse = null;
  control.lostApprovalResponse = true;
  assert.deepEqual((await request('approve')).body, { result: 'approved' });
  assert.equal(calls.at(-1), paymentId);
  assert.deepEqual((await request('approve')).body, { result: 'approved' });
  assert.equal(calls.filter((call) => call.endsWith('/approve')).length, 3);
});

test('a new approval requires the configured Testnet receiving address', async (t) => {
  const { calls, payment, request } = fixture(t, { transaction: null, to_address: 'old-app-wallet' });
  process.env.PI_SANDBOX_WALLET_ADDRESS = 'active-app-wallet';
  payment.status.developer_approved = false;
  assert.match((await request('approve')).body.error, /different receiving wallet/);
  assert.ok(!calls.includes(paymentId + '/approve'));
  payment.to_address = 'active-app-wallet';
  assert.deepEqual((await request('approve')).body, { result: 'approved' });
});

const metadata = { qty: 5, round: roundId(nextDraw(new Date(), 'daily'), 'daily') };
test('new 25-ticket approvals are blocked, and already-approved 25-ticket payments settle', async (t) => {
  const { request, payment, calls } = fixture(t, { amount: 25, metadata: { ...metadata, qty: 25 }, transaction: null });
  payment.status.developer_approved = false;
  assert.equal((await request('approve')).status, 400);
  assert.ok(!calls.includes(paymentId + '/approve'));
  payment.status.developer_approved = true;
  payment.transaction = { txid, verified: false };
  assert.deepEqual((await request('complete')).body, { result: 'ok' });
});

for (const qty of [50, 100]) {
  test('Sandbox approves and credits the ' + qty + '-ticket bundle', async (t) => {
    const order = { amount: qty, metadata: { ...metadata, qty }, transaction: null };
    const { request, payment } = fixture(t, order);
    assert.deepEqual((await request('approve')).body, { result: 'approved' });
    payment.transaction = { txid, verified: false };
    assert.deepEqual((await request('complete')).body, { result: 'ok' });
  });
}
for (const [reason, overrides] of Object.entries({
  Mainnet: { network: 'Pi Network' },
  'missing network': { network: undefined },
  'different account': { user_uid: 'another-user' },
  'different payment ID': { identifier: 'other-payment' },
  'wrong direction': { direction: 'app_to_user' },
  'cancelled': { status: { cancelled: false, user_cancelled: true } },
  'incorrect amount': { amount: 6 },
  'unsupported quantity': { metadata: { ...metadata, qty: 2 }, amount: 2 },
  'invalid round': { metadata: { ...metadata, round: 'not-a-date' } },
  'missing transaction': { transaction: null },
  'different transaction': { transaction: { txid: 'b'.repeat(64), verified: true } },
})) {
  test('completion rejects ' + reason, async (t) => {
    const { calls, request } = fixture(t, overrides);
    assert.equal((await request('complete')).status, 400);
    assert.ok(!calls.includes('SADD') && !calls.includes(paymentId + '/complete'));
  });
}

test('even a developer-completed payment cannot credit without both verification flags', async (t) => {
  const { calls, control, request } = fixture(t);
  control.verify = false;
  assert.equal((await request('complete')).status, 400);
  assert.deepEqual(calls.slice(0, 4), [paymentId, 'SADD', paymentId + '/complete', paymentId]);
  assert.ok(!calls.includes('SREM'));
  assert.deepEqual((await request('recover')).body, { results: [], retryPending: true });
});

test('completion rejects a changed order on the authoritative Pi read', async (t) => {
  const { calls, control, request } = fixture(t);
  control.afterCompletion = (p) => { p.amount = p.metadata.qty = 25; };
  assert.equal((await request('complete')).status, 400);
  assert.deepEqual(calls.slice(0, 4), [paymentId, 'SADD', paymentId + '/complete', paymentId]);
  assert.ok(!calls.includes('SREM'));
});

test('a lost Pi completion response can be reconciled through an independent read', async (t) => {
  const { control, request } = fixture(t);
  control.lostCompletionResponse = true;
  assert.deepEqual(await request('complete'), { status: 200, body: { result: 'ok' } });
});

test('a failed ledger write after Pi completion is recoverable from the durable queue', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { calls, control, request } = fixture(t);
  control.failLedger = true;
  assert.equal((await request('complete')).status, 500);
  assert.ok(!calls.includes('SREM'));
  control.failLedger = false;
  assert.deepEqual(await request('recover'), { status: 200, body: { results: ['ok'], retryPending: false } });
  assert.equal(calls.filter((call) => call === paymentId + '/complete').length, 1);
  assert.deepEqual((await request('recover')).body.results, []);
});
