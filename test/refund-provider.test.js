'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Keypair, TransactionBuilder } = require('@stellar/stellar-sdk');
const { createProvider } = require('../api/_lib/refund-provider');

const horizon = 'https://api.testnet.minepi.com';
const platform = 'https://api.minepi.com/v2';
const sender = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const recipient = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2));
const environment = {
  PI_SANDBOX: 'true', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview',
  PI_SANDBOX_API_KEY: 'test-platform-key',
  PI_SANDBOX_WALLET_ADDRESS: sender.publicKey(),
  PI_SANDBOX_WALLET_SEED: sender.secret(),
};
const outgoing = {
  identifier: 'fixture-pi-outbound', network: 'Pi Testnet', direction: 'app_to_user',
  user_uid: 'fixture-user', from_address: sender.publicKey(), to_address: recipient.publicKey(), amount: 1,
  status: { developer_approved: true, developer_completed: false, cancelled: false, user_cancelled: false },
  transaction: null,
};

function fixture(t) {
  const calls = [];
  const state = {
    network: 'Pi Testnet', balance: '2.2600000', submitted: null, submitStatus: 200,
    sequence: '12345', latestLedger: '501', ledgerSequence: 500, ledgerTime: Date.now(), signerWeight: 1, fee: '100001',
    lookupSuccessful: true,
  };
  const respond = (data, status = 200, headers) => new Response(JSON.stringify(data), { status, headers });
  t.mock.method(global, 'fetch', async (url, options) => {
    calls.push({ url, options });
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    if (url.startsWith(horizon)) {
      assert.equal(options.headers?.Authorization, undefined);
      const path = url.slice(horizon.length);
      if (path === '/') return respond({ network_passphrase: state.network });
      if (path === '/accounts/' + sender.publicKey()) return respond({
        account_id: sender.publicKey(), sequence: state.sequence, subentry_count: 1, num_sponsoring: 1, num_sponsored: 1,
        thresholds: { low_threshold: 1, med_threshold: 1 },
        signers: [{ key: sender.publicKey(), weight: state.signerWeight, type: 'ed25519_public_key' }],
        balances: [{ asset_type: 'native', balance: state.balance, selling_liabilities: '0.2700000' }],
      }, 200, { 'latest-ledger': state.latestLedger });
      if (path === '/accounts/' + recipient.publicKey()) return respond({
        account_id: recipient.publicKey(), balances: [{ asset_type: 'native', balance: '1.2000000' }],
      });
      if (path === '/ledgers?order=desc&limit=1') return respond({ _embedded: { records: [{
        base_fee_in_stroops: 100000, base_reserve_in_stroops: 3266666,
        sequence: state.ledgerSequence, closed_at: new Date(state.ledgerTime).toISOString(),
      }] } });
      if (path === '/fee_stats') return respond({ fee_charged: { p95: state.fee } });
      if (path === '/transactions') {
        assert.equal(options.method, 'POST');
        assert.equal(options.headers['Content-Type'], 'application/x-www-form-urlencoded');
        const tx = TransactionBuilder.fromXDR(options.body.get('tx'), 'Pi Testnet');
        const hash = Buffer.from(tx.hash()).toString('hex');
        state.submitted = hash;
        return state.submitStatus === 200
          ? respond({ hash, successful: true })
          : respond({ error: 'temporary' }, state.submitStatus);
      }
      if (path === '/transactions/' + state.submitted) {
        return respond({ hash: state.submitted, source_account: sender.publicKey(), successful: state.lookupSuccessful });
      }
      if (path.startsWith('/transactions/')) return respond({}, 404);
    }
    assert.ok(url.startsWith(platform));
    assert.equal(options.headers.Authorization, 'Key ' + environment.PI_SANDBOX_API_KEY);
    if (url.endsWith('/payments/incomplete_server_payments')) return respond({ incomplete_server_payments: [outgoing] });
    return respond(outgoing);
  });
  return { calls, state, provider: createProvider(environment) };
}

test('the adapter requires Sandbox and a matching Testnet wallet and seed', () => {
  assert.throws(() => createProvider({ ...environment, VERCEL_ENV: 'production' }), /Sandbox/);
  assert.throws(() => createProvider({ ...environment, PI_SANDBOX_WALLET_SEED: '' }), /configured/);
  assert.throws(() => createProvider({ ...environment, PI_SANDBOX_WALLET_SEED: recipient.secret() }), /does not match/);
});

test('Platform requests carry only the Testnet server key and use stable refund metadata', async (t) => {
  const { calls, provider } = fixture(t);
  const job = { payment: 'fixture-pi-inbound', uid: outgoing.user_uid, round: '2026-11-29', amount: 1 };
  assert.deepEqual(await provider.createRefund(job), outgoing);
  assert.deepEqual(await provider.listIncomplete(), [outgoing]);
  assert.deepEqual(await provider.getPayment(outgoing.identifier), outgoing);
  const hash = 'a'.repeat(64);
  await provider.completePayment(outgoing.identifier, hash);
  assert.deepEqual(JSON.parse(calls[0].options.body), { payment: {
    uid: job.uid, amount: 1, memo: 'Ten Winners Testnet refund', metadata: { refundFor: job.payment, round: job.round },
  } });
  assert.deepEqual(JSON.parse(calls[3].options.body), { txid: hash });
  assert.throws(() => provider.getPayment(undefined), /Invalid Pi payment ID/);
});

test('the refund adapter preserves the daily round namespace in Pi metadata', async (t) => {
  const { calls, provider } = fixture(t);
  const daily = 'daily:2026-11-30';
  const job = { payment: 'fixture-pi-inbound', uid: outgoing.user_uid, round: daily, amount: 1 };
  await provider.createRefund(job);
  assert.equal(JSON.parse(calls[0].options.body).payment.metadata.round, daily);
  assert.throws(() => provider.createRefund({ ...job, round: '2026-11-30' }), /invalid/);
});

test('funds preflight deducts reserve, selling liabilities and estimated fees', async (t) => {
  const { provider, state } = fixture(t);
  await provider.verifyFunds(1, 1);
  await assert.rejects(provider.verifyFunds(1, 2), /spendable/);
  state.signerWeight = 0;
  await assert.rejects(provider.verifyFunds(1, 1), /lacks authority/);
  state.signerWeight = 1;
  state.network = 'Pi Network';
  await assert.rejects(provider.verifyFunds(1, 1), /verify the Pi Testnet ledger/);
});

test('refunds honor the default and operator-configured per-transaction fee cap', async (t) => {
  const { calls, provider, state } = fixture(t);
  state.fee = '1000001';
  await assert.rejects(provider.verifyFunds(1, 1), /fee exceeds/);
  await assert.rejects(provider.buildTransaction(outgoing), /fee exceeds/);
  state.fee = '100001';
  const stricter = createProvider({ ...environment, PI_SANDBOX_MAX_REFUND_FEE_STROOPS: '100000' });
  await assert.rejects(stricter.verifyFunds(1, 1), /fee exceeds/);
  const { envelope } = await provider.buildTransaction(outgoing);
  await assert.rejects(stricter.submitTransaction(envelope), /fee exceeds/);
  assert.ok(calls.every(({ options }) => options.method !== 'POST'));
});

test('build signs a native refund for the pinned network and does not submit it', async (t) => {
  const { provider, calls } = fixture(t);
  await assert.rejects(provider.buildTransaction({ ...outgoing, network: 'Pi Network' }), /could not be verified/);
  await assert.rejects(provider.buildTransaction({ ...outgoing, from_address: recipient.publicKey() }), /could not be verified/);
  assert.equal(calls.length, 0);
  const { envelope, hash } = await provider.buildTransaction(outgoing);
  const tx = TransactionBuilder.fromXDR(envelope, 'Pi Testnet');
  assert.equal(Buffer.from(tx.hash()).toString('hex'), hash);
  assert.equal(tx.source, sender.publicKey());
  assert.equal(tx.sequence, '12346');
  assert.equal(Buffer.from(tx.memo.value).toString('utf8'), outgoing.identifier);
  assert.equal(tx.operations.length, 1);
  assert.equal(tx.operations[0].amount, '1.0000000');
  assert.equal(tx.operations[0].destination, recipient.publicKey());
  assert.equal(tx.operations[0].asset.isNative(), true);
  assert.equal(sender.verify(tx.hash(), tx.signatures[0].signature), true);
  const mainnetView = TransactionBuilder.fromXDR(envelope, 'Pi Network');
  assert.equal(sender.verify(mainnetView.hash(), mainnetView.signatures[0].signature), false);
  assert.ok(calls.every(({ options }) => options.method !== 'POST'));
});

test('a lost submission response is reconciled by exact hash while its envelope is kept intact', async (t) => {
  const { calls, provider, state } = fixture(t);
  const { envelope, hash } = await provider.buildTransaction(outgoing);
  assert.equal(await provider.lookupTransaction(hash), null);
  state.submitStatus = 504;
  await assert.rejects(provider.submitTransaction(envelope), /504/);
  assert.equal(await provider.lookupTransaction(hash), hash);
  const broadcasts = calls.filter(({ options }) => options.method === 'POST');
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].options.body.get('tx'), envelope);
});

test('a successful submission waits for independent ledger confirmation of the sender', async (t) => {
  const { calls, provider } = fixture(t);
  const { envelope, hash } = await provider.buildTransaction(outgoing);
  assert.equal(await provider.submitTransaction(envelope), hash);
  assert.equal(calls.at(-2).url, horizon + '/transactions');
  assert.equal(calls.at(-1).url, horizon + '/transactions/' + hash);
});

test('an unsuccessful ledger record is never treated as an absent or paid transaction', async (t) => {
  const { provider, state } = fixture(t);
  const { hash } = await provider.buildTransaction(outgoing);
  state.submitted = hash;
  state.lookupSuccessful = false;
  await assert.rejects(provider.lookupTransaction(hash), /not confirmed a matching successful/);
});

test('an expired transaction can be replaced only with a fresh ledger and an unused source sequence', async (t) => {
  const { calls, provider, state } = fixture(t);
  const { envelope, hash } = await provider.buildTransaction(outgoing);
  await assert.rejects(provider.replacementStatus(envelope, 'b'.repeat(64)), /Invalid saved/);
  assert.equal(await provider.replacementStatus(envelope, hash), 'active');
  state.ledgerTime += 181_000;
  const now = state.ledgerTime;
  t.mock.method(Date, 'now', () => now);
  assert.equal(await provider.replacementStatus(envelope, hash), 'expired_unused');
  state.sequence = '12346';
  assert.equal(await provider.replacementStatus(envelope, hash), 'expired_uncertain');
  state.sequence = '12345';
  state.latestLedger = '499';
  await assert.rejects(provider.replacementStatus(envelope, hash), /wallet snapshot is not current/);
  state.latestLedger = '';
  await assert.rejects(provider.replacementStatus(envelope, hash), /wallet snapshot is not current/);
  state.latestLedger = '501';
  state.ledgerTime -= 61_000;
  await assert.rejects(provider.replacementStatus(envelope, hash), /ledger is not current/);
  state.ledgerTime = now;
  assert.equal(await provider.replacementStatus(envelope, hash), 'expired_unused');
  assert.ok(calls.every(({ options }) => options.method !== 'POST'));
});
