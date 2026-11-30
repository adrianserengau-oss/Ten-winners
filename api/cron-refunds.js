const { createHash, timingSafeEqual } = require('node:crypto');
const { guard } = require('./_lib/core');
const { refundBatch, refundsEnabled } = require('./_lib/refunds');
const { createProvider } = require('./_lib/refund-provider');

const digest = (value) => createHash('sha256').update(value).digest();

module.exports = guard(async (req, res) => {
  const secret = process.env.PI_SANDBOX_REFUND_CRON_SECRET;
  const authorization = req.headers.authorization;
  if (typeof authorization !== 'string' || !secret || secret.length < 32 ||
      !timingSafeEqual(digest(authorization), digest('Bearer ' + secret))) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  if (!refundsEnabled()) return res.status(403).json({ error: 'Testnet refund processing is disabled.' });
  const { busy, processed, remaining } = await refundBatch({ provider: createProvider() });
  return res.json({ busy, count: processed.length, remaining });
});
