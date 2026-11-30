'use strict';

const {
  Account, Asset, Keypair, Memo, Operation, StrKey, Transaction, TransactionBuilder,
} = require('@stellar/stellar-sdk');
const { sandboxDeployment } = require('./sandbox');
const { isDrawRound } = require('./core');

const PLATFORM = 'https://api.minepi.com/v2';
const HORIZON = 'https://api.testnet.minepi.com';
const NETWORK = 'Pi Testnet';
const TIMEOUT_MS = 8000;
const TRANSACTION_LIFETIME_SECONDS = 180;
const MAX_LEDGER_AGE_SECONDS = 60;
const STROOPS_PER_PI = 10_000_000n;
const DEFAULT_MAX_REFUND_FEE_STROOPS = 1_000_000n;
const MAX_TRANSACTION_FEE_STROOPS = 4_294_967_295n;
const HASH = /^[a-f\d]{64}$/;
const PAYMENT_ID = /^[\w-]{6,100}$/;
const MEMO_PAYMENT_ID = /^[\w-]{6,28}$/;

function piAmount(value) {
  const text = String(value);
  if (!/^\d+(?:\.\d{1,7})?$/.test(text) || text.length > 20) {
    throw new Error('Invalid Pi amount.');
  }
  const [units, fraction = ''] = text.split('.');
  return BigInt(units) * STROOPS_PER_PI + BigInt(fraction.padEnd(7, '0'));
}

function integer(value) {
  if (!/^\d+$/.test(String(value)) || String(value).length > 20) {
    throw new Error('Invalid Testnet ledger value.');
  }
  return BigInt(value);
}

function paymentPath(id) {
  if (typeof id !== 'string' || !PAYMENT_ID.test(id)) throw new Error('Invalid Pi payment ID.');
  return '/payments/' + id;
}

async function request(url, options = {}, includeHeaders = false) {
  const response = await fetch(url, {
    ...options, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error('The Pi service returned HTTP ' + response.status + '.');
    error.status = response.status;
    if (typeof data?.error === 'string') error.code = data.error;
    throw error;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('The Pi service returned an invalid response.');
  }
  return includeHeaders ? { data, headers: response.headers } : data;
}

const ledgerClose = (ledger) => Math.floor(Date.parse(ledger?.closed_at) / 1000);
const freshClose = (closedAt) => Number.isFinite(closedAt) && Math.abs(Date.now() / 1000 - closedAt) <= MAX_LEDGER_AGE_SECONDS;

function createProvider(env = process.env) {
  if (!sandboxDeployment(env)) throw new Error('Outgoing payments require an isolated Pi Sandbox deployment.');
  const apiKey = env.PI_SANDBOX_API_KEY?.trim();
  const walletAddress = env.PI_SANDBOX_WALLET_ADDRESS?.trim();
  const seed = env.PI_SANDBOX_WALLET_SEED?.trim();
  if (!apiKey || !walletAddress || !seed || !StrKey.isValidEd25519PublicKey(walletAddress) ||
      !StrKey.isValidEd25519SecretSeed(seed)) {
    throw new Error('The authorized Testnet wallet and API key must be configured.');
  }
  const keypair = Keypair.fromSecret(seed);
  if (keypair.publicKey() !== walletAddress) throw new Error('The configured Testnet wallet seed does not match its address.');
  const feeLimit = env.PI_SANDBOX_MAX_REFUND_FEE_STROOPS?.trim();
  const maxFee = feeLimit === undefined ? DEFAULT_MAX_REFUND_FEE_STROOPS : integer(feeLimit);
  if (maxFee <= 0n || maxFee > MAX_TRANSACTION_FEE_STROOPS) throw new Error('Invalid Testnet refund fee limit.');

  const platform = (path, body) => request(PLATFORM + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Key ' + apiKey, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const horizon = (path, options, includeHeaders) => request(HORIZON + path, options, includeHeaders);

  async function getAccount(address) {
    const { data: account, headers } = await horizon('/accounts/' + address, {}, true);
    if (account.account_id !== address || !Array.isArray(account.balances)) {
      throw new Error('The Testnet wallet account could not be verified.');
    }
    const balance = account.balances.find((entry) => entry.asset_type === 'native');
    if (!balance) throw new Error('The Testnet wallet lacks a native balance.');
    return { account, balance, latestLedger: headers.get('latest-ledger') };
  }

  async function verifyNetwork() {
    const network = await horizon('/');
    if (network.network_passphrase !== NETWORK) throw new Error('Could not verify the Pi Testnet ledger.');
  }

  async function walletStatus() {
    await verifyNetwork();
    const [{ account, balance }, ledgers, fees] = await Promise.all([
      getAccount(walletAddress), horizon('/ledgers?order=desc&limit=1'), horizon('/fee_stats'),
    ]);
    const signer = account.signers?.find(({ key, type }) => key === walletAddress && type === 'ed25519_public_key');
    const weight = integer(signer?.weight ?? 0);
    if (weight === 0n || weight < integer(account.thresholds?.low_threshold) ||
        weight < integer(account.thresholds?.med_threshold)) {
      throw new Error('The configured Testnet wallet seed lacks authority to send a payment.');
    }
    const ledger = ledgers._embedded?.records?.[0];
    const baseReserve = integer(ledger?.base_reserve_in_stroops);
    const baseFee = integer(ledger?.base_fee_in_stroops);
    const acceptedFee = integer(fees.fee_charged?.p95);
    const fee = acceptedFee > baseFee ? acceptedFee : baseFee;
    const reserveUnits = 2n + integer(account.subentry_count) + integer(account.num_sponsoring ?? 0) -
      integer(account.num_sponsored ?? 0);
    const closedAt = ledgerClose(ledger);
    if (baseReserve <= 0n || baseFee <= 0n || fee > MAX_TRANSACTION_FEE_STROOPS || reserveUnits < 0n || !freshClose(closedAt)) {
      throw new Error('The Testnet ledger or fee data is unavailable.');
    }
    if (fee > maxFee) throw new Error('The network fee exceeds the configured Testnet refund fee limit.');
    const available = piAmount(balance.balance) - piAmount(balance.selling_liabilities ?? 0) - baseReserve * reserveUnits;
    return { account, closedAt, available, fee };
  }

  async function verifyFunds(amount, count) {
    const required = piAmount(amount);
    if (required <= 0n || !Number.isSafeInteger(count) || count <= 0) throw new Error('Invalid refund total.');
    const { available, fee } = await walletStatus();
    if (available < required + fee * BigInt(count)) {
      throw new Error('The Testnet wallet does not have enough spendable funds for the refunds and network fees.');
    }
  }

  async function buildTransaction(payment) {
    const { identifier, network, direction, from_address: from, to_address: to, status, amount } = payment;
    if (typeof identifier !== 'string' || !MEMO_PAYMENT_ID.test(identifier) || network !== NETWORK ||
        direction !== 'app_to_user' || from !== walletAddress ||
        from === to || typeof to !== 'string' || !StrKey.isValidEd25519PublicKey(to) ||
        status?.developer_approved !== true || status.developer_completed !== false || status.cancelled !== false ||
        status.user_cancelled !== false || payment.transaction !== null || typeof amount !== 'number' || piAmount(amount) <= 0n) {
      throw new Error('The outgoing Pi Testnet payment could not be verified.');
    }
    const [{ account, closedAt, available, fee }] = await Promise.all([walletStatus(), getAccount(to)]);
    if (available < piAmount(amount) + fee) throw new Error('The Testnet wallet has insufficient spendable funds.');
    const transaction = new TransactionBuilder(new Account(walletAddress, integer(account.sequence).toString()), {
      fee: fee.toString(), networkPassphrase: NETWORK,
      timebounds: { minTime: '0', maxTime: String(closedAt + TRANSACTION_LIFETIME_SECONDS) },
    })
      .addOperation(Operation.payment({ destination: to, asset: Asset.native(), amount: String(amount) }))
      .addMemo(Memo.text(identifier))
      .build();
    transaction.sign(keypair);
    return { envelope: transaction.toXDR(), hash: Buffer.from(transaction.hash()).toString('hex') };
  }

  function confirmedHash(transaction, expectedHash) {
    if (transaction.hash !== expectedHash || transaction.source_account !== walletAddress || transaction.successful !== true) {
      throw new Error('The ledger has not confirmed a matching successful Testnet refund.');
    }
    return expectedHash;
  }

  async function lookupTransaction(hash) {
    if (!HASH.test(hash)) throw new Error('Invalid Testnet transaction hash.');
    try {
      return confirmedHash(await horizon('/transactions/' + hash), hash);
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  function signedEnvelope(envelope) {
    if (typeof envelope !== 'string' || envelope.length > 2048) throw new Error('Invalid signed Testnet envelope.');
    const transaction = TransactionBuilder.fromXDR(envelope, NETWORK);
    const [operation] = transaction.operations;
    const hash = transaction.hash();
    if (!(transaction instanceof Transaction) || transaction.source !== walletAddress || transaction.signatures.length !== 1 ||
        !keypair.verify(hash, transaction.signatures[0].signature) || transaction.operations.length !== 1 ||
        operation?.type !== 'payment' || operation.source || !operation.asset.isNative() ||
        transaction.memo.type !== 'text' || !MEMO_PAYMENT_ID.test(Buffer.from(transaction.memo.value).toString('utf8'))) {
      throw new Error('The signed Testnet envelope could not be verified.');
    }
    return { transaction, hash: Buffer.from(hash).toString('hex') };
  }

  async function replacementStatus(envelope, expectedHash) {
    const { transaction, hash } = signedEnvelope(envelope);
    const maxTime = integer(transaction.timeBounds?.maxTime);
    if (hash !== expectedHash || maxTime === 0n) throw new Error('Invalid saved Testnet refund transaction.');
    await verifyNetwork();
    const { _embedded } = await horizon('/ledgers?order=desc&limit=1');
    const ledger = _embedded?.records?.[0];
    const closedAt = ledgerClose(ledger);
    if (!freshClose(closedAt)) throw new Error('The Pi Testnet ledger is not current enough to check refund expiry.');
    if (BigInt(closedAt) <= maxTime) return 'active';

    // The sequence is proof only when the account snapshot includes the ledger
    // which closed after the old envelope expired.
    const { account, latestLedger } = await getAccount(walletAddress);
    if (!Number.isSafeInteger(ledger.sequence) || ledger.sequence < 1 || !latestLedger ||
        integer(latestLedger) < BigInt(ledger.sequence)) {
      throw new Error('The Pi Testnet wallet snapshot is not current enough to check refund expiry.');
    }
    return integer(account.sequence) < integer(transaction.sequence) ? 'expired_unused' : 'expired_uncertain';
  }

  async function submitTransaction(envelope) {
    const { transaction, hash: expectedHash } = signedEnvelope(envelope);
    if (integer(transaction.fee) > maxFee) throw new Error('The signed fee exceeds the configured Testnet refund fee limit.');
    await verifyNetwork();
    const result = await horizon('/transactions', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ tx: envelope }),
    });
    if (result.hash !== expectedHash || result.successful !== true) {
      throw new Error('The Pi Testnet submission could not be confirmed.');
    }
    // The submission response does not always include source_account.
    const confirmed = await lookupTransaction(expectedHash);
    if (!confirmed) throw new Error('The Pi Testnet submission is awaiting ledger confirmation.');
    return confirmed;
  }

  return {
    walletAddress,
    getPayment: (id) => platform(paymentPath(id)),
    async listIncomplete() {
      const result = await platform('/payments/incomplete_server_payments');
      if (!Array.isArray(result.incomplete_server_payments) || result.incomplete_server_payments.length > 1) {
        throw new Error('Pi could not verify the outstanding outgoing payment.');
      }
      return result.incomplete_server_payments;
    },
    createRefund(job) {
      paymentPath(job.payment);
      if (typeof job.uid !== 'string' || !job.uid || !isDrawRound(job.round, 'daily') ||
          typeof job.amount !== 'number' || piAmount(job.amount) <= 0n) {
        throw new Error('The verified refund amount, account or draw is invalid.');
      }
      return platform('/payments', { payment: {
        uid: job.uid,
        amount: job.amount,
        memo: 'Ten Winners Testnet refund',
        metadata: { refundFor: job.payment, round: job.round },
      } });
    },
    buildTransaction,
    lookupTransaction,
    replacementStatus,
    submitTransaction,
    completePayment(id, hash) {
      if (!HASH.test(hash)) throw new Error('Invalid Testnet transaction hash.');
      return platform(paymentPath(id) + '/complete', { txid: hash });
    },
    verifyFunds,
  };
}

module.exports = { createProvider };
