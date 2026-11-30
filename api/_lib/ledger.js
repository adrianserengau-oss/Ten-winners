'use strict';

// Redis EVAL executes each transaction atomically. All monetary settlement remains
// pending and never triggers a blockchain transfer from these scripts.
const EXPECT_TYPE = `
local function expectType(key, expected)
  local actual = redis.call('TYPE', key).ok
  if actual ~= 'none' and actual ~= expected then error('Invalid ledger key type') end
end
`;

const COUNTER = `
local function counter(raw)
  local n = tonumber(raw or '0')
  if not n or n < 0 or n > 9007199254740000 or tostring(raw or '0'):match('^%d+$') == nil then
    error('Invalid ledger counter')
  end
  if raw and raw ~= '0' and raw:sub(1, 1) == '0' then error('Invalid ledger counter') end
  return n
end
`;

const NOW = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
`;

const EXISTING_PAYOUT = `
local function existingPayout(key, record)
  local raw = redis.call('HGET', 'payouts', key)
  if not raw then return false end
  local prior = cjson.decode(raw)
  if prior.type ~= record.type or prior.round ~= record.round or prior.uid ~= record.uid
    or prior.amount ~= record.amount or prior.payment ~= record.payment then
    error('Existing payout has different payment details')
  end
  return true
end
`;

const ISSUE = `
${EXPECT_TYPE}
${COUNTER}
${EXISTING_PAYOUT}
local pay, tx = 'paid:' .. ARGV[1], 'paid:tx:' .. ARGV[9]
local paymentTx = 'paid:payment-tx:' .. ARGV[1]
local pending = ARGV[10]
local linked = redis.call('GET', tx)
local existingTx = redis.call('GET', paymentTx)
if (linked and linked ~= ARGV[1]) or (existingTx and existingTx ~= ARGV[9]) then return 'duplicate_tx' end
expectType(pending, 'set')
local function finish()
  redis.call('MSET', tx, ARGV[1], paymentTx, ARGV[9])
  redis.call('SREM', pending, ARGV[1])
end
local prior = redis.call('GET', pay)
if prior then
  if prior == 'ok' or prior == 'refund' then finish() end
  return prior
end
local id, uid, qty = ARGV[2], ARGV[3], tonumber(ARGV[4])
local cutoff, maxTickets = tonumber(ARGV[5]), tonumber(ARGV[6])
${NOW}
local history, counts, sequence, tickets = 'transactions:' .. uid, 'cnt:' .. id, 'seq:' .. id, 'tickets:' .. id
expectType(history, 'list')
local function record(status)
  redis.call('LPUSH', history, cjson.encode({
    id=ARGV[1], round=id, quantity=qty, amount=qty * tonumber(ARGV[8]), at=ARGV[7], status=status, txid=ARGV[9]
  }))
end
if now >= cutoff or redis.call('EXISTS', 'drawn:' .. id, 'closing:' .. id, 'result:' .. id) > 0
   or counter(redis.call('HGET', counts, uid)) + qty > maxTickets then
  local refund = {
    type='refund', round=id, uid=uid, amount=qty * tonumber(ARGV[8]), status='pending', createdAt=ARGV[7], payment=ARGV[1]
  }
  if not existingPayout(ARGV[1], refund) then
    redis.call('HSET', 'payouts', ARGV[1], cjson.encode(refund))
  end
  record('refund_pending')
  redis.call('SET', pay, 'refund')
  finish()
  return 'refund'
end
counter(redis.call('GET', sequence))
expectType(tickets, 'list')
expectType('rounds:open', 'set')
for i=1,qty do
  local n = redis.call('INCR', sequence)
  redis.call('RPUSH', tickets, cjson.encode({n=n, uid=uid, payment=ARGV[1]}))
end
redis.call('HINCRBY', counts, uid, qty)
redis.call('SADD', 'rounds:open', id)
record('credited')
redis.call('SET', pay, 'ok')
finish()
return 'ok'
`;

const CLAIM_FREE = `
${EXPECT_TYPE}
${COUNTER}
local id, uid, username = ARGV[1], ARGV[2], ARGV[3]
local opens, cutoff, maxTickets = tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6])
local claims, names = 'free:' .. id, 'free-usernames:' .. id
if redis.call('HEXISTS', claims, uid) == 1 or redis.call('HEXISTS', names, username) == 1 then
  return 'already_claimed'
end
${NOW}
if now < opens or now >= cutoff or redis.call('EXISTS', 'drawn:' .. id, 'closing:' .. id, 'result:' .. id) > 0 then
  return 'stale_round'
end
local counts, sequence, tickets = 'cnt:' .. id, 'seq:' .. id, 'tickets:' .. id
if counter(redis.call('HGET', counts, uid)) >= maxTickets then return 'full' end
counter(redis.call('GET', sequence))
local history = 'transactions:' .. uid
expectType(tickets, 'list')
expectType(history, 'list')
expectType('rounds:open', 'set')
local n = redis.call('INCR', sequence)
redis.call('RPUSH', tickets, cjson.encode({n=n, uid=uid, free=true}))
redis.call('HINCRBY', counts, uid, 1)
redis.call('HSET', claims, uid, n)
redis.call('HSET', names, username, n)
redis.call('LPUSH', history, cjson.encode({
  id='free:' .. id, type='free_ticket', round=id, quantity=1, amount=0, at=ARGV[7], status='credited'
}))
redis.call('SADD', 'rounds:open', id)
return 'claimed'
`;

const TICKET_STATE = `
${COUNTER}
local id, uid, username = ARGV[1], ARGV[2], ARGV[3]
local tickets = redis.call('LLEN', 'tickets:' .. id)
local free = redis.call('HLEN', 'free:' .. id)
if free > tickets then error('Invalid free ticket total') end
local mine, claimed = 0, 0
if uid ~= '' then
  mine = counter(redis.call('HGET', 'cnt:' .. id, uid))
  if redis.call('HEXISTS', 'free:' .. id, uid) == 1 or redis.call('HEXISTS', 'free-usernames:' .. id, username) == 1 then
    claimed = 1
  end
end
return {tickets, tickets - free, mine, claimed}
`;

const FINALIZE = `
${EXPECT_TYPE}
${EXISTING_PAYOUT}
local id = ARGV[1]
if redis.call('EXISTS', 'result:' .. id) == 1 then return 'duplicate' end
expectType('payouts', 'hash')
expectType('history', 'list')
expectType('rounds:open', 'set')
local payouts = cjson.decode(ARGV[3])
local newPayouts = {}
for i=1,#payouts do
  if not existingPayout(payouts[i].id, payouts[i].record) then
    newPayouts[#newPayouts+1] = {payouts[i].id, cjson.encode(payouts[i].record)}
  end
end
for i=1,#newPayouts do
  redis.call('HSET', 'payouts', newPayouts[i][1], newPayouts[i][2])
end
redis.call('SET', 'drawn:' .. id, '1')
redis.call('LPUSH', 'history', id)
redis.call('SREM', 'rounds:open', id)
redis.call('SET', 'result:' .. id, ARGV[2])
return 'ok'
`;

module.exports = { ISSUE, CLAIM_FREE, TICKET_STATE, FINALIZE };
