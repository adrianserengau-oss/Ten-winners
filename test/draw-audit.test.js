const assert = require('node:assert/strict');
const { test } = require('node:test');
const { auditDraw } = require('../scripts/verify-testnet-draw');
const { pick, sha } = require('../api/_lib/core');

const round = '2026-11-29';
const drawnAt = round + 'T20:00:01.000Z';
const now = Date.parse(drawnAt) + 1000;
const env = {
  NODE_ENV: 'development', PI_SANDBOX: 'true', PI_SANDBOX_REDIS_URL: 'https://fixture.upstash.io',
  PI_SANDBOX_REDIS_READ_TOKEN: 'fixture-read', PI_SANDBOX_REDIS_TOKEN: 'fixture-write',
};

function fixture({ cancelled = false, legacy = false, accountingVersion, unfinalized = false, drawRound = round } = {}) {
  const seed = '4'.repeat(64);
  const drawnAt = drawRound.replace(/^daily:/, '') + 'T20:00:01.000Z';
  const now = Date.parse(drawnAt) + 1000;
  const quantities = cancelled ? [5, 1, 1, 1, 1] : [25, 10, 1];
  const uid = 'private-fixture-user';
  const purchases = quantities.map((quantity, i) => ({
    id: 'mock-purchase-' + i, round: drawRound, quantity, amount: quantity, status: 'credited',
  }));
  const paid = purchases.flatMap(({ id, quantity }) => Array.from({ length: quantity }, () => ({
    uid, ...(legacy ? {} : { payment: id }),
  })));
  const free = legacy ? [] : [
    { uid, free: true }, { uid: 'fixture-free-only', free: true },
  ];
  const tickets = [...paid, ...free].map((ticket, i) => ({ ...ticket, n: i + 1 }));
  const result = { id: drawRound, drawnAt, seed, commit: sha(seed), tickets: tickets.length,
    ...(legacy ? {} : { paidTickets: paid.length }) };
  const payouts = new Map();
  if (cancelled) {
    result.cancelled = true;
    if (!legacy) result.refundTotal = paid.length;
    if (legacy) {
      tickets.forEach(({ n }) => payouts.set(drawRound + ':' + n, { type: 'refund', round: drawRound, uid, amount: 1 }));
    } else {
      purchases.forEach(({ id, amount }) => payouts.set(id, { type: 'refund', round: drawRound, uid, amount, payment: id }));
    }
  } else {
    const amounts = accountingVersion === 2 ? { accountingVersion, share: 3.24, fee: 3.6 } : { share: 3.2399999, fee: 3.600001 };
    Object.assign(result, { ...amounts, pool: 36, winners: pick(seed, tickets, 10) });
    result.winners.forEach(({ n, uid }) => payouts.set(drawRound + ':' + n, { type: 'prize', round: drawRound, uid, amount: result.share }));
  }
  const strings = new Map([['seed:' + drawRound, seed], ['drawn:' + drawRound, '1'], ...purchases.map(({ id }) => ['paid:' + id, 'ok'])]);
  const lists = new Map([
    ['history', unfinalized ? [] : [drawRound]], ['tickets:' + drawRound, tickets.map((item) => JSON.stringify(item))],
    ['transactions:' + uid, purchases.map((item) => JSON.stringify(item))],
  ]);
  const commands = [];
  const fetcher = async (url, options) => {
    assert.equal(url, 'https://fixture.upstash.io/pipeline');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer fixture-read');
    const batch = JSON.parse(options.body);
    commands.push(...batch.map(([command]) => command));
    return { ok: true, json: async () => batch.map(([command, key, member]) => {
      if (command === 'GET') {
        if (key === 'result:' + drawRound) return { result: unfinalized ? null : JSON.stringify(result) };
        if (key === 'drawn:' + drawRound && unfinalized) return { result: null };
        return { result: strings.get(key) ?? null };
      }
      if (command === 'SISMEMBER') return { result: Number(unfinalized) };
      if (command === 'LRANGE') return { result: lists.get(key) || [] };
      if (command === 'HGET' && key === 'payouts') return { result: JSON.stringify(payouts.get(member) || null) };
      assert.fail('Unexpected audit command');
    }) };
  };
  return { result, payouts, commands, options: { env, fetcher, now } };
}

test('reconciles credits for a closed unfinalized round without publishing a result', async () => {
  const { options, commands } = fixture({ legacy: true, unfinalized: true });
  await assert.rejects(auditDraw(round, options), /no finalized result/);
  const summary = await auditDraw(round, { ...options, allowUnfinalized: true });
  assert.equal(summary.status, 'awaiting_result');
  assert.equal(summary.creditedTestPi, 36);
  assert.equal(summary.paidTickets, 36);
  assert.doesNotMatch(JSON.stringify(summary), /winningTicketNumbers|seed|expectedRefund/);
  assert.deepEqual(new Set(commands), new Set(['GET', 'SISMEMBER', 'LRANGE']));
});

test('audits a saved 36-Test-Pi draw and matches legacy paid tickets to their journal', async () => {
  const { result, commands, options } = fixture({ legacy: true });
  const summary = await auditDraw(undefined, options);
  assert.deepEqual(summary, {
    environment: 'Pi Testnet', round, drawnAt, tickets: 36, paidTickets: 36, freeTickets: 0,
    creditedPurchases: 3, creditedTestPi: 36, matchedPayoutRecords: 10, status: 'successful',
    grossTestPi: 36, eligiblePoolTestPi: 32.399999, organizationAllocationTestPi: 3.600001, perWinnerTestPi: 3.2399999,
    winningTicketNumbers: result.winners.map(({ n }) => n),
  });
  assert.deepEqual(new Set(commands), new Set(['GET', 'SISMEMBER', 'LRANGE', 'HGET']));
  assert.doesNotMatch(JSON.stringify(summary), /fixture|mock-purchase|private|seed/);

  result.winners[0] = { n: 99 };
  await assert.rejects(auditDraw(round, options), /winner numbers do not match/);
});

test('checks full cancellation refunds by payment and excludes free tickets', async () => {
  const { payouts, options } = fixture({ cancelled: true });
  const summary = await auditDraw(round, options);
  assert.equal(summary.status, 'cancelled');
  assert.equal(summary.freeTickets, 2);
  assert.equal(summary.expectedRefundTestPi, 9);
  assert.equal(summary.matchedPayoutRecords, 5);

  payouts.get('mock-purchase-0').amount = 4.5;
  await assert.rejects(auditDraw(round, options), /saved payout differs/);
});

test('verifies the exact 90/10 allocation on new 36-paid-ticket rounds', async () => {
  const drawRound = 'daily:2026-11-30';
  const { options, commands } = fixture({ accountingVersion: 2, drawRound });
  const summary = await auditDraw(drawRound, options);
  assert.equal(summary.round, drawRound);
  assert.equal(summary.grossTestPi, 36);
  assert.equal(summary.eligiblePoolTestPi, 32.4);
  assert.equal(summary.organizationAllocationTestPi, 3.6);
  assert.equal(summary.perWinnerTestPi, 3.24);
  assert.equal(summary.freeTickets, 2);
  assert.deepEqual(new Set(commands), new Set(['GET', 'SISMEMBER', 'LRANGE', 'HGET']));
});

test('rejects production, shared infrastructure and a writable token before contacting Redis', async () => {
  for (const envPatch of [
    { VERCEL_ENV: 'production' }, { KV_REST_API_URL: env.PI_SANDBOX_REDIS_URL },
    { PI_SANDBOX_REDIS_READ_TOKEN: env.PI_SANDBOX_REDIS_TOKEN },
  ]) {
    let reads = 0;
    await assert.rejects(auditDraw(round, { now, env: { ...env, ...envPatch }, fetcher: () => { reads++; } }),
      /Sandbox Preview|dedicated Testnet|read-only token/);
    assert.equal(reads, 0);
  }
  await assert.rejects(auditDraw('daily:2026-02-30', { now, env }), /daily:YYYY-MM-DD/);
  await assert.rejects(auditDraw('2026-11-30', { now, env }), /legacy Sunday/);
  await assert.rejects(auditDraw('daily:2026-11-30', { now, env }), /cutoff has not passed/);
});
