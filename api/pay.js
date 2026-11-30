const { recordActivity } = require('./_lib/activity');
const { C, r, pi, nextDraw, roundId, dueAt, isDrawRound, isWeeklyRound, issue, authUser, guard, bad } = require('./_lib/core');
const { purchasesEnabled } = require('./_lib/sandbox');

const validId = (value) => typeof value === 'string' && /^[\w-]{6,100}$/.test(value);
const validTx = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const pendingKey = (uid) => 'sandbox:payments:pending:' + uid;

async function payment(path, body) {
  return pi('/payments/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    key: process.env.PI_SANDBOX_API_KEY?.trim(),
    body,
  });
}

function verifyPurchase(p, id, uid) {
  const round = p?.metadata?.round;
  const now = new Date();
  // A weekly payment already approved before cutover retains the originally promised cutoff.
  const lastAllowedCutoff = isWeeklyRound(round) && p.status?.developer_approved === true
    ? nextDraw(now, 'weekly') : nextDraw(now);
  if (p?.identifier !== id || p.user_uid !== uid || p.network !== 'Pi Testnet' ||
      p.direction !== 'user_to_app' || !C.BUNDLES.includes(p.metadata?.qty) ||
      !isDrawRound(round) || dueAt(round) > lastAllowedCutoff.getTime() ||
      p.amount !== p.metadata.qty * C.PRICE ||
      p.status?.cancelled !== false || p.status.user_cancelled !== false) {
    throw bad('Pi did not return a valid Sandbox ticket purchase for this account.');
  }
}

function verifySamePurchase(current, previous, id, uid) {
  verifyPurchase(current, id, uid);
  if (current.metadata.round !== previous.metadata.round || current.metadata.qty !== previous.metadata.qty ||
      current.to_address !== previous.to_address) {
    throw bad('Pi returned different ticket details for this payment.');
  }
}

async function approve(id, uid, p) {
  if (p.status.developer_approved === true) return 'approved';
  const { round, qty } = p.metadata;
  if (!C.OFFERED_BUNDLES.includes(qty) || round !== roundId(nextDraw()) || p.transaction !== null || p.status.developer_completed !== false ||
      p.status.developer_approved !== false || p.status.transaction_verified !== false) {
    throw bad('This payment cannot be approved for the current draw.');
  }
  const wallet = process.env.PI_SANDBOX_WALLET_ADDRESS?.trim();
  if (wallet && p.to_address !== wallet) throw bad('Pi returned a different receiving wallet for this Testnet app.');
  const have = Number(await r('HGET', 'cnt:' + round, uid) || 0);
  if (!Number.isSafeInteger(have) || have < 0 || have + qty > C.SANDBOX_MAX) {
    throw bad('This purchase exceeds the ticket limit for the draw.');
  }
  let approved;
  try {
    approved = await payment(id + '/approve', {});
  } catch (error) {
    // The mutation can succeed even if its response is lost or a concurrent retry wins.
    approved = await payment(id);
    if (approved?.status?.developer_approved !== true) throw error;
  }
  verifySamePurchase(approved, p, id, uid);
  if (approved.status.developer_approved !== true) throw bad('Pi has not confirmed payment approval.');
  return 'approved';
}

async function complete(id, uid, p, txid) {
  if (!validTx(txid) || p.transaction?.txid !== txid || p.status.developer_approved !== true ||
      typeof p.status.developer_completed !== 'boolean') {
    throw bad('The submitted transaction does not match the Pi payment.');
  }
  // Keep a durable recovery entry before Pi can mark the payment complete.
  await r('SADD', pendingKey(uid), id);
  let verified = p;
  if (!p.status.developer_completed) {
    let completionError;
    try {
      await payment(id + '/complete', { txid });
    } catch (error) {
      completionError = error;
    }
    verified = await payment(id);
    if (completionError && verified?.status?.developer_completed !== true) throw completionError;
  }
  verifySamePurchase(verified, p, id, uid);
  if (verified.status.developer_approved !== true || verified.status.developer_completed !== true ||
      verified.status.transaction_verified !== true || verified.transaction?.verified !== true ||
      verified.transaction.txid !== txid) {
    throw bad('Pi has not verified payment completion. Reconnect to retry ticket crediting.');
  }
  return issue(verified, pendingKey(uid));
}

async function resolve(id, uid, action, txid) {
  const p = await payment(id);
  if (action === 'incomplete' && p?.identifier === id && p.user_uid === uid &&
      p.network === 'Pi Testnet' && p.direction === 'user_to_app' &&
      (p.status?.cancelled === true || p.status?.user_cancelled === true)) {
    await r('SREM', pendingKey(uid), id);
    return 'cancelled';
  }
  verifyPurchase(p, id, uid);
  if (action === 'approve') return approve(id, uid, p);
  if (action === 'incomplete' && p.transaction === null) return 'pending';
  return complete(id, uid, p, action === 'incomplete' ? p.transaction?.txid : txid);
}

module.exports = guard(async (req, res) => {
  if (!purchasesEnabled()) return res.status(403).json({ error: 'Ticket purchases are available only in the Pi Sandbox.' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  const user = await authUser(req);
  if (!user) return res.status(401).json({ error: 'Pi sign-in is required.' });
  const { action, paymentId, txid } = req.body || {};
  if (action === 'recover') {
    const ids = await r('SMEMBERS', pendingKey(user.uid));
    const recovered = await Promise.allSettled(ids.map(async (id) => {
      if (!validId(id)) throw bad('Invalid pending payment.');
      return resolve(id, user.uid, 'incomplete');
    }));
    return res.json({
      results: recovered.filter((entry) => entry.status === 'fulfilled').map((entry) => entry.value),
      retryPending: recovered.some((entry) => entry.status === 'rejected' || entry.value === 'pending'),
    });
  }

  if (!['approve', 'complete', 'incomplete'].includes(action) || !validId(paymentId) ||
      (action === 'complete' && !validTx(txid))) throw bad('Bad payment request.');
  try {
    return res.json({ result: await resolve(paymentId, user.uid, action, txid) });
  } catch (error) {
    await recordActivity(user.uid, 'payment_failure', true).catch(() => {});
    throw error;
  }
});
