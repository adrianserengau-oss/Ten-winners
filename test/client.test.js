const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const app = readFileSync(join(__dirname, '../public/app.js'), 'utf8');
const page = readFileSync(join(__dirname, '../public/index.html'), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));

class Element {
  constructor() {
    this.children = [];
    this.dataset = {};
    this.classList = { toggle() {} };
    this.attributes = new Map();
    this.listeners = new Map();
    this.selectors = new Map();
  }

  addEventListener(event, listener) { this.listeners.set(event, listener); }
  closest() { return this; }
  focus() { this.focused = true; }
  scrollIntoView() { this.scrolled = true; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name); }
  removeAttribute(name) { this.attributes.delete(name); }

  querySelector(selector) {
    if (!this.selectors.has(selector)) this.selectors.set(selector, new Element());
    return this.selectors.get(selector);
  }
}

function setup({ state: overrides = {}, stateError, initialPayments = [], incomplete = () => 'ok', account, reducedMotion = false } = {}) {
  const state = {
    round: '2026-11-29', nextDraw: '2026-11-29T20:00:00Z', tickets: 0, mine: 0,
    paidTickets: 0, freeTicket: 'available', serverNow: Date.parse('2026-11-27T20:00:00Z'),
    cadence: 'weekly', drawHourUtc: 20,
    price: 1, max: 100, bundles: [1, 5, 10, 50, 100], winners: 10, payout: 0.9,
    sandbox: true, purchasesEnabled: true, history: [], ...overrides,
  };
  const nodes = new Map();
  const buttons = new Map([1, 5, 10, 50, 100].map((qty) => {
    const button = new Element();
    button.dataset = { buy: String(qty) };
    button.disabled = true;
    return [qty, button];
  }));
  const get = (id) => {
    if (!nodes.has(id)) {
      const element = new Element();
      element.hidden = id === 'drawAnnouncement';
      nodes.set(id, element);
    }
    return nodes.get(id);
  };
  const events = [];
  const wallet = {};
  const intervals = new Map();
  let now = 0;
  let signedIn = false;
  const response = (status, data) => ({ status, ok: status < 400, json: async () => data });

  runInNewContext(app, {
    document: {
      getElementById: get,
      createElement: () => new Element(),
      querySelectorAll: () => [...buttons.values()],
      addEventListener() {},
    },
    window: { matchMedia: () => ({ matches: reducedMotion }), Pi: {
      init({ sandbox }) { events.push(['init', sandbox]); },
      authenticate(scopes, onIncomplete) {
        events.push(['authenticate', Array.from(scopes)]);
        wallet.onIncomplete = onIncomplete;
        for (const identifier of initialPayments) onIncomplete({ identifier });
        return { accessToken: 'mock-access-token' };
      },
      createPayment(data, callbacks) {
        events.push(['createPayment', JSON.parse(JSON.stringify(data))]);
        wallet.callbacks = callbacks;
      },
    } },
    performance: { now: () => now },
    setInterval(fn, delay) { intervals.set(delay, fn); },
    setTimeout() {},
    clearTimeout() {},
    fetch: async (path, options) => {
      const body = options.body && JSON.parse(options.body);
      if (path === '/api/state') return stateError ? response(503, stateError) : response(200, { ...state, serverNow: state.serverNow + now });
      if (path === '/api/account') return account ? response(200, account) : response(500, {});
      if (path === '/api/signin') {
        if (stateError) return response(503, {});
        if (body?.accessToken) { signedIn = true; events.push(['server sign-in']); }
        return signedIn ? response(200, { username: 'tester' }) : response(401, {});
      }
      if (path === '/api/free-ticket') {
        assert.equal(signedIn, true);
        events.push(['free-ticket', body.round]);
        state.mine += 1;
        state.tickets += 1;
        state.freeTicket = 'claimed';
        return response(200, { result: 'claimed' });
      }
      assert.equal(path, '/api/pay');
      assert.equal(signedIn, true, 'wallet callbacks use the verified server session');
      events.push(['pay', body.action, body.paymentId]);
      if (body.action === 'recover') return response(200, { results: [], retryPending: false });
      if (body.action === 'incomplete') return response(200, { result: incomplete(body.paymentId) });
      if (body.action === 'approve') return response(200, { result: 'approved' });
      if (body.action === 'complete') {
        state.mine += 1;
        return response(200, { result: 'ok' });
      }
      return response(400, {});
    },
  });
  function advance(ms) {
    now += ms;
    intervals.get(1000)?.();
  }
  function refresh(newState) {
    Object.assign(state, newState);
    return intervals.get(60000)?.();
  }
  return { get, buttons, events, wallet, advance, refresh };
}

test('recovers every pre-auth callback only after the server verifies the Pi session', async () => {
  const { get, buttons, events } = setup({ initialPayments: ['pending-one', 'pending-two'] });
  await flush();
  assert.equal(buttons.get(1).disabled, true);
  await get('connect').onclick();
  assert.deepEqual(events, [
    ['init', true], ['authenticate', ['username', 'payments']], ['server sign-in'],
    ['pay', 'recover', undefined], ['pay', 'incomplete', 'pending-one'], ['pay', 'incomplete', 'pending-two'],
  ]);
  assert.equal(buttons.get(100).disabled, false);
  assert.match(get('ticketLimit').textContent, /100 tickets/);
});

test('recovers a previous payment even if the SDK first rejects the new checkout', async () => {
  const { get, buttons, events, wallet } = setup();
  await flush();
  await get('connect').onclick();
  buttons.get(1).onclick();
  const oldCallbacks = wallet.callbacks;
  oldCallbacks.onError(new Error('One payment already pending.'));
  wallet.onIncomplete({ identifier: 'previous-payment' });
  assert.equal(buttons.get(1).disabled, true);
  await flush();
  assert.equal(buttons.get(1).disabled, false);
  assert.deepEqual(events.at(-1), ['pay', 'incomplete', 'previous-payment']);

  buttons.get(1).onclick();
  oldCallbacks.onCancel();
  assert.equal(buttons.get(1).disabled, true, 'the old checkout cannot clear the new checkout');
  const callbacks = wallet.callbacks;
  await callbacks.onReadyForServerApproval('current-payment');
  await Promise.all([
    callbacks.onReadyForServerCompletion('current-payment', 'a'.repeat(64)),
    callbacks.onReadyForServerCompletion('current-payment', 'a'.repeat(64)),
  ]);
  assert.deepEqual(events.filter((entry) => entry[1] === 'complete'), [['pay', 'complete', 'current-payment']]);
  assert.equal(buttons.get(1).disabled, false);
  assert.equal(buttons.get(100).disabled, true, 'the credited ticket counts toward the 100-ticket cap');
  assert.equal(get('mine').textContent, '1 / 100');
});

test('Mainnet sign-in requests no payments scope and uses the offered ticket options', async () => {
  const { get, events, buttons } = setup({ state: {
    sandbox: false, purchasesEnabled: false, max: 10, bundles: [1, 5, 10], cadence: 'daily',
  } });
  await flush();
  await get('connect').onclick();
  buttons.get(1).onclick();
  assert.deepEqual(events, [['init', false], ['authenticate', ['username']], ['server sign-in']]);
  assert.equal(buttons.get(10).disabled, true);
  assert.equal(buttons.get(50).hidden, true);
  assert.equal(get('freeTicket').hidden, true);
  assert.equal(get('drawCadence').textContent, 'Next Weekly Draw');
  assert.equal(get('drawTime').textContent, 'Sunday 20:00 UTC');
});

test('claims one free ticket for the current round without invoking the wallet or changing the pool', async () => {
  const ticketButtons = page.match(/<div class="btns">([\s\S]*?)<\/div>/)[1];
  assert.deepEqual([...ticketButtons.matchAll(/<button[^>]*(?:id="(freeTicket)"|data-buy="(\d+)")[^>]*>/g)]
    .map(([, free, paid]) => free || paid), ['freeTicket', '1', '5', '10', '50', '100']);
  const { get, buttons, events } = setup();
  await flush();
  assert.equal(get('freeTicket').disabled, true);
  await get('connect').onclick();
  assert.equal(get('freeTicket').disabled, false);
  await Promise.all([get('freeTicket').onclick(), get('freeTicket').onclick()]);
  assert.deepEqual(events.filter(([name]) => name === 'free-ticket'), [['free-ticket', '2026-11-29']]);
  assert.equal(events.some(([name]) => name === 'createPayment'), false);
  assert.equal(get('freeTicket').disabled, true);
  assert.equal(get('pool').textContent, '0 π');
  assert.equal(get('mine').textContent, '1 / 100');
  assert.equal(buttons.get(100).disabled, true);
});

test('shows the original schedule until the final 24 hours and closes all ticket buttons at server cutoff', async () => {
  const cutoff = Date.parse('2026-11-29T20:00:00Z');
  const { get, buttons, advance } = setup({ state: { serverNow: cutoff - 86401000 } });
  await flush();
  await get('connect').onclick();
  assert.equal(get('drawTime').textContent, 'Sunday 20:00 UTC');
  advance(1000);
  assert.equal(get('drawTime').textContent, '24:00:00');
  advance(86399000);
  assert.equal(get('drawTime').textContent, '00:00:01');
  assert.equal(buttons.get(1).disabled, false);
  assert.equal(get('freeTicket').disabled, false);
  advance(1000);
  assert.equal(get('drawTime').textContent, '00:00:00');
  assert.equal(buttons.get(1).disabled, true);
  assert.equal(get('freeTicket').disabled, true);
});

test('shows the Testnet daily cutoff and preserves the distinct round ID when entering', async () => {
  const { get, advance, refresh, events, buttons } = setup();
  await flush();
  assert.equal(get('lotteryCadence').textContent, 'Weekly Pi Lottery');
  assert.equal(get('drawCadence').textContent, 'Next Weekly Draw');
  assert.equal(get('drawTime').textContent, 'Sunday 20:00 UTC');

  const daily = 'daily:2026-11-30';
  await refresh({
    cadence: 'daily', round: daily, nextDraw: '2026-11-30T20:00:00Z',
    serverNow: Date.parse('2026-11-30T19:59:03Z'),
    history: [{ ...result, id: 'daily:2026-11-29' }, result],
  });
  assert.equal(get('lotteryCadence').textContent, 'Daily Pi Lottery');
  assert.equal(get('drawCadence').textContent, 'Next Daily Draw');
  assert.equal(get('prizeHero').getAttribute('aria-label'), 'Daily draw');
  assert.match(get('nd').textContent, / · 20:00 UTC$/);
  assert.equal(get('drawTime').textContent, '00:00:57');
  advance(1000);
  assert.equal(get('drawTime').textContent, '00:00:56');
  const history = get('hist').children.map((item) => item.children[0].textContent);
  const date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(Date.parse('2026-11-29'));
  assert.deepEqual(history, [date + ' (daily) · Draw Complete', date + ' · Draw Complete']);

  await get('connect').onclick();
  await get('freeTicket').onclick();
  assert.deepEqual(events.find(([action]) => action === 'free-ticket'), ['free-ticket', daily]);
  buttons.get(1).onclick();
  const [, payment] = events.find(([action]) => action === 'createPayment');
  assert.equal(payment.metadata.round, daily);
  assert.match(payment.memo, /daily draw on/);
  assert.doesNotMatch(payment.memo, /daily:/);
});

const result = {
  verified: true, id: '2026-11-29', drawnAt: '2026-11-29T20:00:00Z', tickets: 10,
  pool: 10, fee: 1, share: 0.9, seed: 'saved-draw-seed', winners: [],
};
const resultState = (history) => ({
  serverNow: Date.parse('2026-11-29T20:00:02Z'), round: '2026-12-06', nextDraw: '2026-12-06T20:00:00Z', history,
});

test('plays the successful draw timeline only for a recently verified outcome', async () => {
  const { get, advance } = setup({ state: resultState([result]) });
  await flush();
  const panel = get('drawAnnouncement');
  assert.equal(panel.hidden, false);
  assert.equal(panel.dataset.stage, 'burst');
  for (const [elapsed, stage] of [[5000, 'fireworks'], [10000, 'stars'], [10000, 'winners'], [20000, 'results']]) {
    advance(elapsed);
    assert.equal(panel.dataset.stage, stage);
  }
  assert.equal(get('celebrationResults').hidden, false);
  advance(15000);
  assert.equal(panel.hidden, true);

  const unverified = setup({ state: resultState([{ ...result, verified: false }]) });
  await flush();
  assert.equal(unverified.get('drawAnnouncement').hidden, true);
});

test('replaces the prize panel with the full refund announcement for 60 seconds and retains history', async () => {
  const { get, advance } = setup({ state: resultState([{ ...result, cancelled: true, tickets: 2 }]) });
  await flush();
  assert.equal(get('drawAnnouncement').dataset.stage, 'cancelled');
  assert.equal(get('drawCancellation').hidden, false);
  assert.equal(get('drawCelebration').hidden, true);
  assert.match(get('drawOutcomeStatus').textContent, /100% refund/);
  advance(59999);
  assert.equal(get('drawAnnouncement').hidden, false);
  advance(1);
  assert.equal(get('drawAnnouncement').hidden, true);
  assert.match(get('hist').children[0].children[1].textContent, /100% refund/);
});

test('lets keyboard and pointer users dismiss either announcement early and restores draw focus', async () => {
  const success = setup({ state: resultState([result]) });
  const cancellation = setup({ state: resultState([{ ...result, cancelled: true, tickets: 2 }]) });
  await flush();
  assert.equal(success.get('drawAnnouncement').dataset.stage, 'burst');
  const skip = success.get('dismissDrawAnnouncement');
  assert.equal(skip.getAttribute('aria-label'), 'Skip draw celebration');
  skip.onclick();
  assert.equal(success.get('drawAnnouncement').hidden, true);
  assert.equal(success.get('drawTime').focused, true);

  const panel = cancellation.get('drawAnnouncement');
  assert.equal(cancellation.get('dismissDrawAnnouncement').getAttribute('aria-label'), 'Close cancellation announcement');
  const onKeydown = panel.listeners.get('keydown');
  onKeydown({ key: 'Tab', preventDefault: () => assert.fail('Tab must remain available') });
  assert.equal(panel.hidden, false);
  let escapeHandled = false;
  onKeydown({ key: 'Escape', preventDefault: () => { escapeHandled = true; } });
  assert.equal(escapeHandled, true);
  assert.equal(panel.hidden, true);
  assert.equal(cancellation.get('drawTime').focused, true);
});

test('shows successful results immediately with reduced motion and renders private refund references', async () => {
  const at = '2026-11-29T20:00:00Z';
  const txid = 'a'.repeat(64);
  const { get } = setup({ reducedMotion: true, state: resultState([result]), account: {
    username: 'tester', tickets: [{ round: result.id, count: 3, free: 1, status: 'completed' },
      { round: '2026-11-22', count: 36, free: 0, status: 'awaiting_result' }], transactions: [], payouts: [],
    notifications: [{ id: 'refund-notification', type: 'refund_completed', at, round: result.id, amount: 2, read: false }],
    refunds: [
      { round: result.id, amount: 2, status: 'completed', at, paidAt: at, txid, verified: true },
      { round: result.id, amount: 1, status: 'completed', at, paidAt: at, verified: false },
    ],
  } });
  await flush();
  assert.equal(get('drawAnnouncement').dataset.stage, 'results');
  get('viewDrawResults').onclick({ preventDefault() {} });
  assert.equal(get('drawAnnouncement').hidden, true);
  assert.equal(get('previousDraw').scrolled, true);
  assert.equal(get('previousDrawHeading').focused, true);
  await get('connect').onclick();
  await flush();
  assert.match(get('accountTickets').children[0].children[0].textContent, /2 paid tickets.*1 free ticket/);
  assert.match(get('accountTickets').children[1].children[0].textContent, /36 paid tickets.*awaiting a recorded result/);
  assert.match(get('activityList').children[0].children[0].textContent, /Refund completed/);
  assert.match(get('accountRefunds').children[0].children[0].textContent, /2 π.*Completed/);
  assert.equal(get('accountRefunds').children[0].children[2].children[0].textContent, txid);
  assert.match(get('accountRefunds').children[1].children[0].textContent, /1 π.*Recorded as paid/);
});

test('a state error explains blocked Sandbox configuration even when sign-in is unavailable', async () => {
  const { get, buttons, events } = setup({ stateError: {
    sandbox: true, purchasesEnabled: false, purchaseBlocker: 'shared_redis',
  } });
  await flush();
  assert.equal(get('paymentNotice').hidden, false);
  assert.match(get('paymentNotice').textContent, /separate Redis database/);
  assert.equal(get('connectBox').hidden, true);
  assert.equal(buttons.get(1).disabled, true);
  assert.deepEqual(events, []);
});
