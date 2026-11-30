const { validateAvatar } = require('./_lib/avatars');
const { recordActivity } = require('./_lib/activity');
const { authUser, guard, bad, r, nextDraw, roundId, dueAt, isDrawRound } = require('./_lib/core');
const { refundView, STATES } = require('./_lib/refunds');

const PAGE = 100;
const USER_PAYOUTS = `
local values = redis.call('HGETALL', 'payouts')
local own = {}
for i = 1, #values, 2 do
  local item = cjson.decode(values[i + 1])
  if item.uid == ARGV[1] then
    own[#own + 1] = values[i]
    own[#own + 1] = values[i + 1]
  end
end
return own
`;

const TICKET_HISTORY = `
local result = {}
for i=2,#ARGV do
  local count = tonumber(redis.call('HGET', 'cnt:' .. ARGV[i], ARGV[1]) or '0')
  local free = redis.call('HEXISTS', 'free:' .. ARGV[i], ARGV[1])
  result[#result+1] = {count, free}
end
return result
`;

const event = (id, type, at, fields = {}) => ({ id, type, at, ...fields });

async function account(user) {
  const now = new Date();
  const round = roundId(nextDraw(now));
  const [rounds, records, transactions, entries, read, avatar] = await Promise.all([
    r('LRANGE', 'history', 0, PAGE - 1),
    r('EVAL', USER_PAYOUTS, 0, user.uid),
    r('LRANGE', 'transactions:' + user.uid, 0, PAGE - 1),
    r('LRANGE', 'activity:' + user.uid, 0, PAGE - 1),
    r('SMEMBERS', 'activity:read:' + user.uid),
    r('HGET', 'avatars', user.uid),
  ]);
  const payments = transactions.map((raw) => JSON.parse(raw));
  const creditedRounds = new Set(payments.filter((item) => item.status === 'credited' &&
    isDrawRound(item.round)).map((item) => item.round));
  const pastRounds = [...new Set([...rounds, ...creditedRounds])].filter((id) => id !== round)
    .sort((a, b) => dueAt(b) - dueAt(a));
  const ids = [round, ...pastRounds];
  const [counts, rawDraws] = await Promise.all([
    r('EVAL', TICKET_HISTORY, 0, user.uid, ...ids),
    pastRounds.length ? r('MGET', ...pastRounds.map((id) => 'result:' + id)) : [],
  ]);
  const outcomes = new Map();
  rawDraws.forEach((raw, index) => {
    if (!raw) return;
    const draw = JSON.parse(raw);
    if (draw?.id === pastRounds[index]) outcomes.set(draw.id, draw);
  });
  const tickets = ids.map((id, i) => {
    const [count, free] = counts[i];
    const outcome = outcomes.get(id);
    const status = outcome ? (outcome.cancelled === true ? 'cancelled' : 'completed') :
      dueAt(id) <= now.getTime() ? 'awaiting_result' : 'open';
    return { round: id, count, free, status };
  }).filter((item) => item.count || item.round === round || creditedRounds.has(item.round));
  const signIns = entries.map((raw) => JSON.parse(raw))
    .filter((item) => item.type === 'sign_in').map((item) => ({ at: item.at }));
  const notifications = payments.filter((item) => item.type !== 'free_ticket' && item.status === 'credited')
    .map((item) => event('purchase:' + item.id, 'purchase_confirmed', item.at, { round: item.round, amount: item.amount }));
  for (const draw of outcomes.values()) {
    const cutoff = dueAt(draw.id);
    notifications.push(event('draw:' + draw.id, draw.cancelled ? 'draw_cancelled' : 'draw_announced',
      draw.drawnAt || (Number.isFinite(cutoff) ? new Date(cutoff).toISOString() : null), { round: draw.id }));
  }
  const payouts = [], refundRows = [];
  for (let i = 0; i < records.length; i += 2) {
    const key = records[i];
    const item = JSON.parse(records[i + 1]);
    const at = item.createdAt || null;
    payouts.push({ round: item.round, type: item.type, amount: item.amount, status: item.status, at, paidAt: item.paidAt,
      ...(item.txid ? { txid: item.txid } : {}) });
    if (item.type === 'refund') refundRows.push({ key, item });
    if (item.type === 'prize') {
      const cutoff = dueAt(item.round);
      const winDate = at || (Number.isFinite(cutoff) ? new Date(cutoff).toISOString() : null);
      notifications.push(event('queued:' + key, 'winning', winDate, { round: item.round, amount: item.amount }));
    }
  }
  const managedKeys = refundRows.filter(({ key, item }) => item.payment === key).map(({ key }) => key);
  const states = managedKeys.length ? await r('HMGET', STATES, ...managedKeys) : [];
  const refundStates = new Map(managedKeys.map((key, i) => [key, states[i] ? JSON.parse(states[i]) : null]));
  const refunds = refundRows.map(({ key, item }) => {
    const state = refundStates.get(key);
    const { round, amount, at, paidAt, txid, status } = refundView(key, item, state);
    const verified = state?.stage === 'completed' && /^[a-f0-9]{64}$/.test(txid || '');
    if (verified) {
      notifications.push(event('refund:' + key, 'refund_completed', paidAt, { round, amount }));
    }
    return { round, amount, at, paidAt, txid, status, verified };
  });
  const marked = new Set(read);
  notifications.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  payouts.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  refunds.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  return { username: user.username, avatar, signIns, tickets, transactions: payments, payouts, refunds,
    notifications: notifications.slice(0, PAGE).map((item) => ({ ...item, read: marked.has(item.id) })) };
}

module.exports = guard(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const user = await authUser(req);
  if (!user) return res.status(401).json({ error: 'Pi sign-in is required.' });
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  if (req.method === 'GET') return res.json(await account(user));
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw bad('Expected JSON.');
  const { action, ids, avatar } = req.body || {};
  if (action === 'set_avatar') {
    if (avatar === null) await r('HDEL', 'avatars', user.uid);
    else await r('HSET', 'avatars', user.uid, validateAvatar(avatar));
    return res.json({ ok: true });
  }
  if (action === 'report_wallet_error') {
    await recordActivity(user.uid, 'wallet_error_reported', true);
    return res.json({ ok: true });
  }
  if (!Array.isArray(ids) || ids.length > PAGE || ids.some((id) => typeof id !== 'string' || id.length > 128)) throw bad('Invalid notification selection.');
  const data = await account(user);
  const selected = new Set(ids);
  const eligible = data.notifications.filter((item) => selected.has(item.id) && !item.read);
  if (eligible.length) await r('SADD', 'activity:read:' + user.uid, ...eligible.map((item) => item.id));
  res.json({ ok: true });
});
