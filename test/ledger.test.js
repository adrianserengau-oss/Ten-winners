const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { createServer } = require('node:net');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { ISSUE, CLAIM_FREE, TICKET_STATE, FINALIZE } = require('../api/_lib/ledger');

const exec = promisify(execFile);
const server = process.env.TEST_REDIS_SERVER;
const cli = process.env.TEST_REDIS_CLI;

async function freePort() {
  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return String(port);
}

test('Redis ledger settles purchases once and finalizes closed rounds atomically', {
  skip: !(server && cli) && 'Set TEST_REDIS_SERVER and TEST_REDIS_CLI to local Redis executables.',
  timeout: 25000,
}, async (t) => {
  const port = await freePort();
  const redis = spawn(server, ['--bind', '127.0.0.1', '--port', port, '--save', '', '--appendonly', 'no'], {
    stdio: 'ignore', windowsHide: true,
  });
  t.after(() => redis.kill());
  let startupError;
  redis.once('error', (error) => { startupError = error; });
  async function run(...args) {
    const { stdout } = await exec(cli, ['-h', '127.0.0.1', '-p', port, '--json', ...args.map(String)], {
      windowsHide: true, timeout: 3000,
    });
    return JSON.parse(stdout);
  }
  for (let attempt = 0; ; attempt++) {
    if (startupError) throw startupError;
    try {
      assert.equal(await run('PING'), 'PONG');
      break;
    } catch (error) {
      if (attempt === 24 || redis.exitCode !== null) throw error;
      await delay(100);
    }
  }

  const round = 'test-round';
  const future = Date.now() + 60000;
  const pending = (uid) => 'sandbox:payments:pending:' + uid;
  const issue = (id, tx, uid = 'pioneer', cutoff = future) =>
    run('EVAL', ISSUE, 0, id, round, uid, 50, cutoff, 100, new Date().toISOString(), 1, tx, pending(uid));

  await run('SADD', pending('pioneer'), 'pay-1');
  assert.deepEqual(await Promise.all([issue('pay-1', 'tx-1'), issue('pay-1', 'tx-1')]), ['ok', 'ok']);
  assert.equal(await run('LLEN', 'tickets:' + round), 50);
  assert.deepEqual(JSON.parse(await run('LINDEX', 'tickets:' + round, 0)), { n: 1, uid: 'pioneer', payment: 'pay-1' });
  assert.equal(await run('LLEN', 'transactions:pioneer'), 1);
  assert.equal(await run('SISMEMBER', pending('pioneer'), 'pay-1'), 0);
  assert.equal(await issue('pay-other', 'tx-1'), 'duplicate_tx');
  assert.equal(await issue('pay-1', 'tx-other'), 'duplicate_tx');
  await run('SADD', pending('pioneer'), 'pay-2', 'pay-3');
  const race = await Promise.all([issue('pay-2', 'tx-2'), issue('pay-3', 'tx-3')]);
  assert.deepEqual(race.sort(), ['ok', 'refund']);
  assert.equal(await run('HGET', 'cnt:' + round, 'pioneer'), '100');
  assert.equal(await run('LLEN', 'tickets:' + round), 100);
  assert.equal(await run('HLEN', 'payouts'), 1);
  assert.equal(await run('SCARD', pending('pioneer')), 0);
  assert.equal(await issue('pay-expired', 'tx-expired', 'late', Date.now() - 1), 'refund');

  await run('SET', 'transactions:wrong-type', 'invalid-ledger-data');
  await assert.rejects(issue('pay-broken', 'tx-broken', 'wrong-type'));
  assert.equal(await run('GET', 'paid:pay-broken'), null);
  await run('SET', pending('invalid-pending'), 'invalid-recovery-data');
  await assert.rejects(issue('pay-invalid', 'tx-invalid', 'invalid-pending'));
  assert.equal(await run('GET', 'paid:pay-invalid'), null);
  assert.equal(await run('LLEN', 'tickets:' + round), 100);

  await run('SET', 'closing:' + round, 1);
  assert.equal(await issue('pay-closed', 'tx-closed', 'new-user'), 'refund');
  assert.equal(await issue('pay-closed', 'tx-closed', 'new-user'), 'refund');
  assert.equal(await run('LLEN', 'transactions:new-user'), 1);
  assert.equal(await run('HLEN', 'payouts'), 3);

  const archivedRefund = { type: 'refund', round, uid: 'other-user', amount: 50, payment: 'archived-pay', status: 'paid' };
  await run('HSET', 'payouts', 'archived-pay', JSON.stringify(archivedRefund));
  await assert.rejects(issue('archived-pay', 'archived-tx', 'wrong-owner'));
  assert.equal(await run('GET', 'paid:archived-pay'), null);
  assert.equal(await issue('archived-pay', 'archived-tx', 'other-user'), 'refund');
  assert.deepEqual(JSON.parse(await run('HGET', 'payouts', 'archived-pay')), archivedRefund);

  await run('SET', 'paid:legacy', 'ok');
  await run('SADD', pending('pioneer'), 'legacy');
  assert.equal(await issue('legacy', 'tx-legacy'), 'ok');
  assert.equal(await run('SISMEMBER', pending('pioneer'), 'legacy'), 0);
  assert.equal(await run('LLEN', 'tickets:' + round), 100);

  const result = JSON.stringify({ id: round, tickets: 100 });
  const payoutId = round + ':1';
  const priorPayoutId = round + ':2';
  const priorPayout = { type: 'prize', round, uid: 'pioneer', amount: 1, status: 'paid' };
  const payouts = JSON.stringify([
    { id: payoutId, record: { type: 'prize', round, uid: 'pioneer', amount: 1, status: 'pending' } },
    { id: priorPayoutId, record: { ...priorPayout, status: 'pending' } },
  ]);
  const finalize = () => run('EVAL', FINALIZE, 0, round, result, payouts);
  await run('SET', 'history', 'invalid-history');
  await assert.rejects(finalize());
  assert.equal(await run('GET', 'result:' + round), null);
  assert.equal(await run('GET', 'drawn:' + round), null);
  assert.equal(await run('HGET', 'payouts', payoutId), null);
  assert.equal(await run('SISMEMBER', 'rounds:open', round), 1);

  await run('DEL', 'history');
  await run('HSET', 'payouts', priorPayoutId, JSON.stringify({ ...priorPayout, amount: 2 }));
  await assert.rejects(finalize());
  assert.equal(await run('GET', 'result:' + round), null);
  assert.equal(await run('HGET', 'payouts', payoutId), null);
  await run('HSET', 'payouts', priorPayoutId, JSON.stringify(priorPayout));
  assert.deepEqual((await Promise.all([finalize(), finalize()])).sort(), ['duplicate', 'ok']);
  assert.equal(await run('GET', 'result:' + round), result);
  assert.deepEqual(JSON.parse(await run('HGET', 'payouts', priorPayoutId)), priorPayout);
  assert.deepEqual(await run('LRANGE', 'history', 0, -1), [round]);
  assert.equal(await run('SISMEMBER', 'rounds:open', round), 0);

  const freeRound = 'free-round';
  const claimedAt = new Date().toISOString();
  const claim = (uid, name, currentRound = freeRound, cutoff = future, opens = future - 120000) =>
    run('EVAL', CLAIM_FREE, 0, currentRound, uid, name, opens, cutoff, 100, claimedAt);
  assert.deepEqual((await Promise.all([claim('free-user', 'pioneer'), claim('free-user', 'pioneer')])).sort(),
    ['already_claimed', 'claimed']);
  assert.equal(await claim('changed-uid', 'pioneer'), 'already_claimed');
  assert.equal(await claim('free-user', 'changed-name'), 'already_claimed');
  assert.equal(await claim('another-user', 'another'), 'claimed');
  assert.equal(await claim('old-user', 'old', freeRound, Date.now() - 1), 'stale_round');
  assert.equal(await claim('early-user', 'early', freeRound, future + 10000, future), 'stale_round');
  assert.equal(await claim('free-user', 'pioneer', freeRound, Date.now() - 1), 'already_claimed');
  assert.deepEqual(await run('EVAL', TICKET_STATE, 0, freeRound, 'free-user', 'pioneer'), [2, 0, 1, 1]);
  assert.deepEqual(await run('EVAL', TICKET_STATE, 0, freeRound, 'changed-uid', 'pioneer'), [2, 0, 0, 1]);
  assert.deepEqual(JSON.parse(await run('LINDEX', 'tickets:' + freeRound, 0)), { n: 1, uid: 'free-user', free: true });
  assert.equal(await run('LLEN', 'transactions:free-user'), 1);
  assert.deepEqual(JSON.parse(await run('LINDEX', 'transactions:free-user', 0)), {
    id: 'free:' + freeRound, type: 'free_ticket', round: freeRound, quantity: 1, amount: 0, at: claimedAt, status: 'credited',
  });
  assert.equal(await run('SISMEMBER', 'rounds:open', freeRound), 1);
  await run('HSET', 'cnt:' + freeRound, 'full-user', 100);
  assert.equal(await claim('full-user', 'full'), 'full');
  await run('SET', 'closing:' + freeRound, 1);
  assert.equal(await claim('closed-user', 'closed'), 'stale_round');
  assert.equal(await run('HLEN', 'free:' + freeRound), 2);

  const mixed = 'mixed-round';
  const mixedIssue = () => run('EVAL', ISSUE, 0, 'pay-mixed', mixed, 'mixed-user', 100, future, 100,
    new Date().toISOString(), 1, 'tx-mixed', pending('mixed-user'));
  const [freeResult, paidResult] = await Promise.all([claim('mixed-user', 'mixed', mixed), mixedIssue()]);
  assert.ok((freeResult === 'claimed' && paidResult === 'refund') || (freeResult === 'full' && paidResult === 'ok'));
  assert.equal(await run('HGET', 'cnt:' + mixed, 'mixed-user'), freeResult === 'claimed' ? '1' : '100');
  assert.equal(await run('LLEN', 'tickets:' + mixed), freeResult === 'claimed' ? 1 : 100);
});
