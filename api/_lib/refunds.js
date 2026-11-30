const { randomUUID } = require('node:crypto');
const { C, r, dueAt, isDrawRound } = require('./core');
const { sandboxDeployment, sandboxStorage } = require('./sandbox');

const PAYOUTS = 'payouts';
const STATES = 'sandbox:refunds:v1';
const ACTIVE = 'sandbox:refunds:active';
const LOCK = 'sandbox:refunds:lock';
const BATCH_SIZE = 4;
const LEASE_MS = 180_000;
const idPattern = /^[A-Za-z0-9_-]{6,100}$/;
const txPattern = /^[a-f0-9]{64}$/;

function refundsEnabled(env = process.env) {
  const key = env.PI_SANDBOX_API_KEY?.trim();
  return sandboxDeployment(env) && !sandboxStorage(env).blocker &&
    env.PI_SANDBOX_REFUNDS?.trim().toLowerCase() === 'true' && Boolean(key) &&
    key !== env.PI_API_KEY?.trim() && Boolean(env.PI_SANDBOX_WALLET_ADDRESS && env.PI_SANDBOX_WALLET_SEED);
}

const json = (value) => value ? JSON.parse(value) : null;
const managed = (key, row) => row?.type === 'refund' && row.payment === key && idPattern.test(key) &&
  typeof row.uid === 'string' && row.uid.length > 0 && isDrawRound(row.round, 'daily') &&
  C.BUNDLES.some((qty) => row.amount === qty * C.PRICE);
const verified = (payment) => payment?.status?.developer_completed === true &&
  payment.status.transaction_verified === true && payment.transaction?.verified === true &&
  txPattern.test(payment.transaction.txid);

function validOriginal(payment, job, wallet) {
  return payment?.identifier === job.payment && payment.user_uid === job.uid &&
    payment.direction === 'user_to_app' && payment.network === 'Pi Testnet' && payment.to_address === wallet &&
    payment.amount === job.amount && payment.metadata?.round === job.round &&
    C.BUNDLES.includes(payment.metadata.qty) && payment.metadata.qty * C.PRICE === job.amount &&
    payment.status?.developer_approved === true && payment.status.cancelled === false &&
    payment.status.user_cancelled === false && verified(payment);
}

function validCancellation(draw, job, now) {
  if (draw?.id !== job.round || draw.cancelled !== true || !Number.isSafeInteger(draw.tickets)) return false;
  const drawnAt = Date.parse(draw.drawnAt);
  const paid = draw.paidTickets ?? draw.tickets;
  if (!(drawnAt >= dueAt(job.round) && drawnAt <= now) || !Number.isSafeInteger(paid) ||
      paid < 0 || paid > draw.tickets || paid >= C.WINNERS) return false;
  const total = paid * C.PRICE;
  return job.amount <= total && (draw.refundTotal === undefined || draw.refundTotal === total);
}

function validOutgoing(payment, job, wallet, id = payment?.identifier) {
  return idPattern.test(id || '') && payment?.identifier === id && payment.user_uid === job.uid &&
    payment.direction === 'app_to_user' && payment.network === 'Pi Testnet' && payment.from_address === wallet &&
    payment.amount === job.amount && payment.metadata?.refundFor === job.payment && payment.metadata.round === job.round &&
    payment.status?.developer_approved === true && payment.status.cancelled === false && payment.status.user_cancelled === false;
}

const MUTATE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == 'acquire' then
  local active = redis.call('GET', KEYS[2])
  if active and active ~= ARGV[3] then return 0 end
  redis.call('SET', KEYS[2], ARGV[3])
  return 1
end
if ARGV[2] == 'unlock' then return redis.call('DEL', KEYS[1]) end
if redis.call('GET', KEYS[2]) ~= ARGV[3] then return 0 end
redis.call('HSET', KEYS[3], ARGV[3], ARGV[4])
if ARGV[2] == 'finish' then redis.call('DEL', KEYS[2]) end
redis.call('PEXPIRE', KEYS[1], ARGV[5])
return 1
`;

function redisStore(command = r) {
  return {
    async lock(token) { return Boolean(await command('SET', LOCK, token, 'NX', 'PX', LEASE_MS)); },
    async owns(token) { return (await command('GET', LOCK)) === token; },
    async active() { return command('GET', ACTIVE); },
    async row(key) { return json(await command('HGET', PAYOUTS, key)); },
    async state(key) { return json(await command('HGET', STATES, key)); },
    async paid(key) { return command('GET', 'paid:' + key); },
    async draw(round) { return json(await command('GET', 'result:' + round)); },
    async mutate(token, action, id = '', state = null) {
      return Boolean(await command('EVAL', MUTATE, 3, LOCK, ACTIVE, STATES, token, action, id,
        JSON.stringify(state), LEASE_MS));
    },
    async list() {
      const values = await command('HGETALL', PAYOUTS);
      const items = [];
      for (let i = 0; i < values.length; i += 2) {
        const row = json(values[i + 1]);
        if (row?.type === 'refund') items.push({ key: values[i], row });
      }
      return items;
    },
  };
}

function refundView(key, row, state) {
  const verified = state?.stage === 'completed' && txPattern.test(state.hash);
  return { key, round: row.round, amount: row.amount, at: row.createdAt || null,
    paidAt: state?.completedAt || row.paidAt || null, txid: verified ? state.hash : row.txid || null,
    status: row.status === 'paid' ? 'completed' : state?.status || 'pending',
    verified, needsFunding: !state || state.stage === 'ready',
    managed: managed(key, row), review: state?.review === true, reason: state?.reason || null };
}

async function listRefunds(store = redisStore()) {
  const rows = await store.list();
  const states = await Promise.all(rows.map(({ key, row }) => managed(key, row) ? store.state(key) : null));
  return rows.map(({ key, row }, index) => refundView(key, row, states[index]));
}

async function refundBatch({ provider, selection, force = false, store = redisStore(), now = Date.now } = {}) {
  const token = randomUUID();
  if (!await store.lock(token)) return { busy: true, processed: [] };
  const processed = [];
  try {
    const active = await store.active();
    const rows = await listRefunds(store);
    const requested = selection && new Set(selection);
    const eligible = rows.filter((row) => row.managed && row.status !== 'completed' && !row.review &&
      (!requested || requested.has(row.key)));
    if (active && requested && !requested.has(active)) return { busy: true, processed };
    const candidates = [...new Set([active, ...eligible.map(({ key }) => key)].filter(Boolean))];
    const unfunded = eligible.filter((row) => row.needsFunding);
    if (!active && unfunded.length) {
      await provider.verifyFunds(unfunded.reduce((sum, row) => sum + row.amount, 0), unfunded.length);
    }
    for (const key of candidates) {
      if (processed.length >= BATCH_SIZE) break;
      const row = await store.row(key);
      let state = await store.state(key) || { stage: 'ready', status: 'pending', attempts: 0 };
      if (!managed(key, row) || row.status === 'paid' || state.stage === 'completed' || state.review ||
          (!force && state.nextAttemptAt > now())) {
        if (key === active) break;
        continue;
      }
      if (!await store.mutate(token, 'acquire', key)) break;

      async function save(values, done = false) {
        const next = { ...state, ...values };
        if (!await store.mutate(token, done ? 'finish' : 'save', key, next)) throw new Error('Refund worker lease expired.');
        state = next;
      }

      async function assertLease() {
        if (!await store.owns(token)) throw new Error('Refund worker lease expired.');
      }

      const review = (message) => Object.assign(new Error(message), { review: true });
      const wait = (message) => Object.assign(new Error(message), { retry: true });
      const result = () => processed.push({ key, status: state.status, review: state.review === true });

      async function signOutgoing(payment) {
        const { envelope, hash } = await provider.buildTransaction(payment);
        if (typeof envelope !== 'string' || !envelope || !txPattern.test(hash)) throw review('The transaction could not be signed safely.');
        await save({ stage: 'signed', envelope, hash });
      }

      try {
        const original = await provider.getPayment(key);
        const marker = await store.paid(key);
        const sourceEligible = marker === 'refund' || (marker === 'ok' && validCancellation(await store.draw(row.round), row, now()));
        if (!sourceEligible || !validOriginal(original, row, provider.walletAddress)) {
          throw review('The original Testnet payment or cancelled draw could not be verified.');
        }
        await save({ status: 'processing', reason: null, nextAttemptAt: null, attempts: state.attempts + 1 });

        if (state.stage === 'ready') {
          await provider.verifyFunds(row.amount, 1);
          if ((await provider.listIncomplete()).length) throw wait('An earlier Pi payment must be reconciled first.');
          await save({ stage: 'creating' });
          await assertLease();
          const created = await provider.createRefund(row);
          if (!validOutgoing(created, row, provider.walletAddress)) throw review('Pi returned a different outgoing payment.');
          await save({ stage: 'created', outgoingId: created.identifier });
        } else if (state.stage === 'creating') {
          const outstanding = await provider.listIncomplete();
          const match = outstanding.find((payment) => validOutgoing(payment, row, provider.walletAddress));
          if (!match) throw wait('Pi has not exposed the interrupted creation. A replacement will not be created.');
          await save({ stage: 'created', outgoingId: match.identifier });
        }

        let outgoing = await provider.getPayment(state.outgoingId);
        if (!validOutgoing(outgoing, row, provider.walletAddress, state.outgoingId)) {
          throw review('The saved outgoing payment did not match this Testnet refund.');
        }
        if (outgoing.transaction) {
          const { txid } = outgoing.transaction;
          if (!txPattern.test(txid) || (state.hash && state.hash !== txid) ||
              (!state.hash && outgoing.transaction.verified !== true) ||
              await provider.lookupTransaction(txid) !== txid) {
            throw wait('The existing outgoing transaction requires reconciliation.');
          }
          await save({ stage: 'submitted', hash: txid });
        }
        if (state.stage === 'created') await signOutgoing(outgoing);
        if (state.stage === 'signed') {
          let confirmed = await provider.lookupTransaction(state.hash);
          if (!confirmed) {
            const validity = await provider.replacementStatus(state.envelope, state.hash);
            if (validity === 'expired_uncertain') throw review('The signed payment expired and its wallet sequence was used. Reconcile the saved transaction before any retry.');
            if (validity === 'expired_unused') {
              const current = await provider.getPayment(state.outgoingId);
              if (!validOutgoing(current, row, provider.walletAddress, state.outgoingId) || current.transaction !== null) {
                throw wait('Pi did not confirm that its payment can be retried.');
              }
              await save({ stage: 'created', envelope: null, hash: null });
              await signOutgoing(current);
            } else if (validity !== 'active') {
              throw wait('The saved transaction could not be checked for expiration.');
            }
            await assertLease();
            confirmed = await provider.submitTransaction(state.envelope);
          }
          if (confirmed !== state.hash) throw wait('Testnet did not confirm the saved transaction hash.');
          await save({ stage: 'submitted' });
        }
        if (!verified(outgoing)) {
          await assertLease();
          await provider.completePayment(state.outgoingId, state.hash);
          outgoing = await provider.getPayment(state.outgoingId);
        }
        if (!validOutgoing(outgoing, row, provider.walletAddress, state.outgoingId) || !verified(outgoing) ||
            outgoing.transaction.txid !== state.hash) throw wait('Pi has not verified completion for this refund.');
        await save({ stage: 'completed', status: 'completed', envelope: null, completedAt: new Date(now()).toISOString() }, true);
        result();
      } catch (error) {
        const reason = error.review || error.retry ? error.message : 'A Testnet service did not confirm the refund. Retry reconciliation.';
        const ttl = Math.min(3_600_000, 30_000 * (2 ** Math.min(state.attempts, 7)));
        await save({ status: 'failed', reason, review: error.review === true, nextAttemptAt: now() + ttl }, state.stage === 'ready');
        result();
        if (state.stage !== 'ready') break;
      }
    }
    return { busy: false, processed, remaining: eligible.filter((row) => !processed.some((item) =>
      item.key === row.key && item.status === 'completed')).length };
  } finally {
    await store.mutate(token, 'unlock').catch(() => {});
  }
}

module.exports = { STATES, refundsEnabled, redisStore, refundView, listRefunds, refundBatch };
