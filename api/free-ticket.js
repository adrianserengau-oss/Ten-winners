const { C, r, authUser, drawInterval, dueAt, isDrawRound, isWeeklyRound, guard } = require('./_lib/core');
const { CLAIM_FREE } = require('./_lib/ledger');
const { sandboxDeployment, sandboxStorage } = require('./_lib/sandbox');

const conflicts = {
  stale_round: 'Free tickets are only available for the open draw.',
  full: 'You have reached the ticket limit for this draw.',
};

module.exports = guard(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!sandboxDeployment()) return res.status(403).json({ error: 'Free tickets are available only in the Pi Sandbox.' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  const user = await authUser(req);
  if (!user) return res.status(401).json({ error: 'Pi sign-in is required.' });
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    return res.status(415).json({ error: 'Expected JSON.' });
  }
  const { round } = req.body || {};
  if (!isDrawRound(round) || isWeeklyRound(round)) {
    return res.status(400).json({ error: 'Invalid draw round.' });
  }
  if (sandboxStorage().blocker) return res.status(503).json({ error: 'Sandbox draw data is unavailable.' });
  const cutoff = dueAt(round);
  const result = await r('EVAL', CLAIM_FREE, 0, round, user.uid, user.username.toLowerCase(),
    cutoff - drawInterval(), cutoff, C.SANDBOX_MAX, new Date().toISOString());
  if (Object.hasOwn(conflicts, result)) return res.status(409).json({ result, error: conflicts[result] });
  if (result !== 'claimed' && result !== 'already_claimed') throw new Error('Unexpected free ticket result.');
  res.json({ result });
});
