const { addWinnerAvatars } = require('./_lib/avatars');
const { C, r, RedisError, drawCadence, nextDraw, roundId, dueAt, isDrawRound, sha, seedFor, prizeAllocation, authUser, guard } = require('./_lib/core');
const { sandboxRequested, sandboxDeployment, sandboxStorage, purchaseBlocker } = require('./_lib/sandbox');
const { TICKET_STATE } = require('./_lib/ledger');

function verifiedDraw(draw, id) {
  if (draw?.id !== id || !isDrawRound(id) || typeof draw.seed !== 'string' || sha(draw.seed) !== draw.commit ||
      !(Date.parse(draw.drawnAt) >= dueAt(id)) || !Number.isSafeInteger(draw.tickets) || draw.tickets < 0) return false;
  const paid = draw.paidTickets ?? draw.tickets;
  if (!Number.isSafeInteger(paid) || paid < 0 || paid > draw.tickets) return false;
  if (draw.cancelled === true) return paid < C.WINNERS;
  if (draw.accountingVersion === 2) {
    const { share, fee } = prizeAllocation(paid);
    if (draw.share !== share || draw.fee !== fee) return false;
  }
  return paid >= C.WINNERS && draw.pool === paid * C.PRICE && Array.isArray(draw.winners) &&
    draw.winners.length === C.WINNERS && new Set(draw.winners.map((winner) => winner?.n)).size === C.WINNERS &&
    draw.winners.every((winner) => Number.isSafeInteger(winner?.n) && winner.n >= 1 && winner.n <= draw.tickets);
}

async function drawState(req, sandbox) {
  const cadence = drawCadence();
  const nd = nextDraw(new Date(), cadence), id = roundId(nd, cadence);
  const commit = sha(await seedFor(id));
  const u = await authUser(req);
  const [info, ids] = await Promise.all([
    r('EVAL', TICKET_STATE, 0, id, u?.uid || '', u?.username.toLowerCase() || ''),
    r('LRANGE', 'history', 0, 11),
  ]);
  const [tickets, paidTickets, mine, freeClaimed] = info.map(Number);
  const freeTicket = sandbox && u
    ? (freeClaimed ? 'claimed' : mine < C.SANDBOX_MAX ? 'available' : 'ineligible') : 'ineligible';
  const rows = ids.length ? await r('MGET', ...ids.map((i) => 'result:' + i)) : [];
  const history = rows.flatMap((raw, index) => {
    if (!raw) return [];
    const draw = JSON.parse(raw);
    return [{ ...draw, verified: verifiedDraw(draw, ids[index]) }];
  });
  await addWinnerAvatars(history[0]);
  return { round: id, nextDraw: nd.toISOString(), serverNow: Date.now(), drawHourUtc: C.DRAW_HOUR_UTC, tickets, paidTickets,
    mine, freeTicket, commit,
    price: C.PRICE, winners: C.WINNERS, payout: C.PAYOUT, cadence, ...(cadence === 'weekly' ? { drawDayUtc: 0 } : {}), history };
}

module.exports = guard(async (req, res) => {
  const sandbox = sandboxDeployment();
  const unavailable = (blocker) => res.status(503).json({ sandbox, purchasesEnabled: false,
    purchaseBlocker: blocker, error: 'Sandbox draw data is unavailable.' });
  if (sandboxRequested()) {
    if (!sandbox) return unavailable('outside_sandbox');
    const { blocker } = sandboxStorage();
    if (blocker) return unavailable(blocker);
  }
  let state;
  try {
    state = await drawState(req, sandbox);
  } catch (error) {
    if (sandbox && error instanceof RedisError) return unavailable('redis_unavailable');
    throw error;
  }
  const blocker = purchaseBlocker();
  const max = sandbox ? C.SANDBOX_MAX : C.MAX;
  res.json({ ...state, max, bundles: C.OFFERED_BUNDLES.filter((qty) => qty <= max), sandbox,
    purchasesEnabled: blocker === null, purchaseBlocker: sandbox ? blocker : undefined });
});
