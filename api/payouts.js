const { r, guard, bad } = require('./_lib/core');

const MARK_PAID = `
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if not raw then return 0 end
local payout = cjson.decode(raw)
if payout.type == 'refund' and payout.payment == ARGV[1] then return -1 end
if payout.status ~= 'paid' then
  payout.status = 'paid'
  payout.paidAt = ARGV[2]
  redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(payout))
end
return 1
`;

// Admin only. GET lists payouts (prizes and refunds). POST {key} marks one as paid.
// Winners are paid from the app wallet; automate this with a Pi backend SDK (A2U) once approved.
module.exports = guard(async (req, res) => {
  const s = process.env.ADMIN_SECRET;
  if (!s || req.headers.authorization !== 'Bearer ' + s) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method === 'POST') {
    const key = (req.body || {}).key;
    if (typeof key !== 'string' || !key) throw bad('Unknown payout.');
    const result = await r('EVAL', MARK_PAID, 1, 'payouts', key, new Date().toISOString());
    if (!result) throw bad('Unknown payout.');
    if (result === -1) throw bad('Use the Testnet refund dashboard to reconcile this payment.');
    return res.json({ ok: true });
  }
  const a = await r('HGETALL', 'payouts'), out = [];
  for (let i = 0; i < a.length; i += 2) out.push({ key: a[i], ...JSON.parse(a[i + 1]) });
  const managed = (item) => item.type === 'refund' && item.payment === item.key;
  res.json({ pending: out.filter((item) => item.status === 'pending' && !managed(item)),
    managedRefunds: out.filter(managed).length, paid: out.filter((item) => item.status === 'paid').length });
});
