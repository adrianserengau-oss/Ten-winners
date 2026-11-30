const { randomBytes } = require('node:crypto');
const { authUser, bad, guard, r } = require('./_lib/core');
const { sandboxDeployment, sandboxStorage } = require('./_lib/sandbox');
const { refundsEnabled, listRefunds, refundBatch } = require('./_lib/refunds');
const { createProvider } = require('./_lib/refund-provider');

const CONSUME = `
local result = redis.call('GET', KEYS[1])
if result then redis.call('DEL', KEYS[1]) end
return result
`;
const confirmationKey = (uid, token) => 'sandbox:refund-confirm:' + uid + ':' + token;
const runKey = (uid, token) => 'sandbox:refund-run:' + uid + ':' + token;

module.exports = guard(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!sandboxDeployment() || sandboxStorage().blocker) return res.status(403).json({ error: 'Testnet administration is unavailable.' });
  const user = await authUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in to Pi Testnet first.' });
  const admin = process.env.PI_SANDBOX_ADMIN_UID?.trim();
  if (!admin || user.uid !== admin) return res.status(403).json({ error: 'Administrator access is required.' });

  if (req.method === 'GET') {
    const items = await listRefunds();
    return res.json({ enabled: refundsEnabled(), items });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw bad('Expected JSON.');
  if (!refundsEnabled()) return res.status(403).json({ error: 'Testnet refund processing is disabled.' });

  const { action, mode, token } = req.body || {};
  if (action === 'preview' && ['outstanding', 'failed'].includes(mode)) {
    const refunds = (await listRefunds()).filter((item) => item.managed && !item.review &&
      (mode === 'failed' ? item.status === 'failed' : item.status !== 'completed'));
    if (!refunds.length) return res.json({ count: 0, amount: 0 });
    const amount = refunds.reduce((sum, item) => sum + item.amount, 0);
    const unfunded = refunds.filter((item) => item.needsFunding);
    try {
      if (unfunded.length) await createProvider().verifyFunds(unfunded.reduce((sum, item) => sum + item.amount, 0), unfunded.length);
    } catch {
      return res.status(409).json({ error: 'The Testnet wallet balance, reserves or fees could not be verified.' });
    }
    const code = randomBytes(24).toString('base64url');
    await r('SET', confirmationKey(user.uid, code), JSON.stringify(refunds.map((item) => item.key)), 'EX', 300);
    return res.json({ token: code, count: refunds.length, amount });
  }

  if (!['confirm', 'continue'].includes(action) || typeof token !== 'string' || !/^[\w-]{32}$/.test(token)) throw bad('Invalid refund confirmation.');
  const confirming = action === 'confirm';
  const keys = confirming ? await r('EVAL', CONSUME, 1, confirmationKey(user.uid, token)) :
    await r('GET', runKey(user.uid, token));
  if (!keys) return res.status(409).json({ error: 'Confirmation expired. Review the outstanding refunds again.' });
  const code = confirming ? randomBytes(24).toString('base64url') : token;
  if (confirming) await r('SET', runKey(user.uid, code), keys, 'EX', 900);
  const result = await refundBatch({ provider: createProvider(), selection: JSON.parse(keys), force: confirming });
  if (result.busy) return res.status(409).json({ error: 'A refund worker is already running.' });
  const continueRun = result.remaining > 0 && result.processed.length > 0 &&
    result.processed.every((item) => item.status === 'completed');
  if (!continueRun) await r('DEL', runKey(user.uid, code));
  return res.json({ ...result, runToken: continueRun ? code : undefined });
});
