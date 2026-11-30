'use strict';

const { C, dueAt, isDrawRound, pick, prizeAllocation, sha } = require('../api/_lib/core');
const { sandboxDeployment, sandboxStorage } = require('../api/_lib/sandbox');

const DEFAULT_ROUND = '2026-11-29';
const READ_COMMANDS = new Set(['GET', 'HGET', 'LRANGE', 'SISMEMBER']);
const QUERY_BATCH = 40;

class AuditError extends Error {}
const check = (condition, message) => { if (!condition) throw new AuditError(message); };

function record(raw, context) {
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Keep raw ledger contents out of error messages. */ }
  throw new AuditError('Missing or invalid ' + context + ' record.');
}

function createReader(env, fetcher) {
  check(sandboxDeployment(env), 'Use a verified Sandbox Preview or local development environment.');
  const readToken = env.PI_SANDBOX_REDIS_READ_TOKEN?.trim();
  check(readToken && readToken !== env.PI_SANDBOX_REDIS_TOKEN?.trim(),
    'Set the separate Upstash Testnet read-only token in PI_SANDBOX_REDIS_READ_TOKEN.');
  const storage = sandboxStorage({ ...env, PI_SANDBOX_REDIS_TOKEN: readToken });
  check(!storage.blocker, 'Configure a dedicated Testnet Redis URL and read-only token.');

  return async (commands) => {
    check(commands.every(([command]) => READ_COMMANDS.has(command)), 'The audit only allows read commands.');
    const results = [];
    for (let start = 0; start < commands.length; start += QUERY_BATCH) {
      const batch = commands.slice(start, start + QUERY_BATCH);
      let response, rows;
      try {
        response = await fetcher(storage.url + '/pipeline', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
          headers: { Authorization: 'Bearer ' + storage.token, 'Content-Type': 'application/json' },
          body: JSON.stringify(batch),
        });
        if (response.ok) rows = await response.json();
      } catch { /* The HTTP response or network error may contain private connection details. */ }
      check(Array.isArray(rows) && rows.length === batch.length && rows.every((row) => row && !row.error && Object.hasOwn(row, 'result')),
        'A Testnet Redis read failed. Verify the dedicated URL and read-only access.');
      results.push(...rows.map(({ result }) => result));
    }
    return results;
  };
}

function paymentTotals(tickets, journals, round) {
  const byUser = new Map();
  for (const ticket of tickets.filter(({ free }) => free !== true)) {
    if (!byUser.has(ticket.uid)) byUser.set(ticket.uid, []);
    byUser.get(ticket.uid).push(ticket);
  }
  const payments = new Map();
  const linkedQuantity = new Map();
  for (const [uid, paidTickets] of byUser) {
    const entries = journals.get(uid).map((row) => record(row, 'payment journal'));
    let quantity = 0;
    for (const entry of entries) {
      if (entry.round !== round || entry.status !== 'credited' || entry.type === 'free_ticket') continue;
      check(typeof entry.id === 'string' && /^[\w-]{6,100}$/.test(entry.id) && !payments.has(entry.id) &&
        C.BUNDLES.includes(entry.quantity) && entry.amount === entry.quantity * C.PRICE,
      'A credited purchase has invalid or duplicate journal details.');
      payments.set(entry.id, { ...entry, uid });
      quantity += entry.quantity;
    }
    check(quantity === paidTickets.length, 'Paid ticket counts do not match the purchase journal.');
    for (const { payment } of paidTickets) {
      if (payment === undefined) continue; // Pre-release tickets only recorded the account and ticket number.
      check(payments.get(payment)?.uid === uid, 'A ticket does not match its credited payment.');
      linkedQuantity.set(payment, (linkedQuantity.get(payment) || 0) + 1);
    }
  }
  for (const [id, quantity] of linkedQuantity) {
    check(payments.get(id).quantity === quantity, 'The quantity on a linked payment does not match its tickets.');
  }
  return payments;
}

function expectedPayouts(result, round, tickets, paidTickets) {
  const total = paidTickets.length * C.PRICE;
  const payouts = new Map();
  if (paidTickets.length < C.WINNERS) {
    check(result.cancelled === true && !result.winners?.length && (result.refundTotal === undefined || result.refundTotal === total),
      'The saved cancellation does not match the paid-ticket threshold or refund amount.');
    for (const { payment, n, uid } of paidTickets) {
      const key = payment || round + ':' + n;
      const prior = payouts.get(key);
      if (prior) {
        check(prior.uid === uid, 'Refund tickets under one payment have different owners.');
        prior.amount += C.PRICE;
      } else payouts.set(key, { type: 'refund', uid, amount: C.PRICE, payment });
    }
    return { payouts, outcome: { status: 'cancelled', expectedRefundTestPi: total } };
  }

  check([undefined, 2].includes(result.accountingVersion), 'The saved draw uses an unknown accounting version.');
  // Older draws were rounded using floating-point arithmetic. Verify their saved values exactly.
  const legacyShare = Math.floor((total * C.PAYOUT / C.WINNERS) * 1e7) / 1e7;
  const { share, fee } = result.accountingVersion === 2
    ? prizeAllocation(paidTickets.length)
    : { share: legacyShare, fee: +(total - legacyShare * C.WINNERS).toFixed(7) };
  const winners = pick(result.seed, tickets, C.WINNERS);
  check([undefined, false].includes(result.cancelled) && result.pool === total && result.share === share && result.fee === fee,
    'The saved draw does not match the eligible prize pool and organization allocation.');
  check(Array.isArray(result.winners) && result.winners.length === C.WINNERS &&
    winners.every(({ n }, index) => result.winners[index]?.n === n), 'The saved winner numbers do not match the seed and ticket snapshot.');
  for (const { n, uid } of winners) payouts.set(round + ':' + n, { type: 'prize', uid, amount: share });
  return { payouts, outcome: {
    status: 'successful', grossTestPi: total, eligiblePoolTestPi: +(total - fee).toFixed(7),
    organizationAllocationTestPi: fee, perWinnerTestPi: share, winningTicketNumbers: winners.map(({ n }) => n),
  } };
}

async function auditDraw(round = DEFAULT_ROUND, {
  env = process.env, fetcher = fetch, now = Date.now(), allowUnfinalized = false,
} = {}) {
  check(isDrawRound(round, 'daily'), 'Use daily:YYYY-MM-DD or a legacy Sunday date in YYYY-MM-DD format.');
  check(dueAt(round) <= now, 'The requested draw cutoff has not passed.');
  const read = createReader(env, fetcher);
  const [rawResult, seed, drawn, closing, open, history, rows] = await read([
    ['GET', 'result:' + round], ['GET', 'seed:' + round], ['GET', 'drawn:' + round],
    ['GET', 'closing:' + round],
    ['SISMEMBER', 'rounds:open', round], ['LRANGE', 'history', 0, -1], ['LRANGE', 'tickets:' + round, 0, -1],
  ]);
  check(rawResult != null || allowUnfinalized, 'Testnet Redis has no finalized result for the requested draw.');
  check(Array.isArray(history), 'Missing draw history index.');
  const historyMatches = history.filter((id) => id === round).length;
  const result = rawResult == null ? null : record(rawResult, 'draw result');
  const drawnAt = Date.parse(result?.drawnAt);
  if (result) {
    check(result.id === round && drawnAt >= dueAt(round) && drawnAt <= now && String(drawn) === '1' &&
      String(open) === '0' && historyMatches === 1, 'The result, history and finalized round markers disagree.');
  } else {
    check(drawn == null && historyMatches === 0, 'The result is missing but the round has a finalization marker.');
  }
  check(typeof seed === 'string' && /^[a-f0-9]{64}$/.test(seed), 'Missing or invalid saved draw seed.');
  if (result) check(result.seed === seed && result.commit === sha(seed), 'The saved seed and draw commitment disagree.');
  check(Array.isArray(rows), 'Missing ticket snapshot.');
  const tickets = rows.map((row) => record(row, 'ticket')).sort((a, b) => a.n - b.n);
  check(tickets.every(({ n, uid, free, payment }, index) => n === index + 1 && typeof uid === 'string' && uid.length > 0 &&
    (free === undefined || typeof free === 'boolean') && (free !== true || payment === undefined)) &&
    (!result || result.tickets === tickets.length), 'The draw ticket snapshot is incomplete or contains duplicate numbers.');
  const paid = tickets.filter(({ free }) => free !== true);
  check(result?.paidTickets === undefined || result.paidTickets === paid.length, 'The paid-ticket count does not match the draw result.');
  if (!result && tickets.length) check(String(open) === '1', 'The unfinalized ticket snapshot is missing from the open-round index.');

  const uids = [...new Set(paid.map(({ uid }) => uid))];
  const journals = await read(uids.map((uid) => ['LRANGE', 'transactions:' + uid, 0, -1]));
  check(journals.every(Array.isArray), 'Missing purchase journal.');
  const payments = paymentTotals(tickets, new Map(uids.map((uid, index) => [uid, journals[index]])), round);
  const markers = await read([...payments.keys()].map((id) => ['GET', 'paid:' + id]));
  check(markers.every((marker) => marker === 'ok'), 'A purchase lacks a credited payment ledger marker.');

  const totals = { tickets: tickets.length, paidTickets: paid.length, freeTickets: tickets.length - paid.length,
    creditedPurchases: payments.size, creditedTestPi: paid.length * C.PRICE };
  if (!result) {
    return { environment: 'Pi Testnet', round, ...totals, status: 'awaiting_result',
      cutoff: new Date(dueAt(round)).toISOString(), closingStarted: closing != null };
  }

  const { payouts, outcome } = expectedPayouts(result, round, tickets, paid);
  const savedPayouts = await read([...payouts.keys()].map((key) => ['HGET', 'payouts', key]));
  [...payouts.values()].forEach((expected, index) => {
    const actual = record(savedPayouts[index], 'draw payout');
    check(actual.round === round && actual.type === expected.type && actual.uid === expected.uid &&
      actual.payment === expected.payment && actual.amount === expected.amount,
    'A saved payout differs from the recomputed draw allocation.');
  });

  return {
    environment: 'Pi Testnet', round, drawnAt: new Date(drawnAt).toISOString(), ...totals,
    matchedPayoutRecords: payouts.size, ...outcome,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const dates = args.filter((arg) => arg !== '--inspect-unfinalized');
  if (args.includes('--help') || dates.length > 1 || args.length > dates.length + 1) {
    console.log('Usage: node scripts/verify-testnet-draw.js [daily:YYYY-MM-DD|YYYY-MM-DD] [--inspect-unfinalized]');
    process.exitCode = args.includes('--help') ? 0 : 1;
  } else auditDraw(dates[0], { allowUnfinalized: args.includes('--inspect-unfinalized') }).then((summary) => {
    console.log(JSON.stringify(summary, null, 2));
  }).catch((error) => {
    console.error(error instanceof AuditError ? error.message : 'The draw audit could not be completed.');
    process.exitCode = 1;
  });
}

module.exports = { auditDraw };
