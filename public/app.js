(() => {
  const $ = (id) => document.getElementById(id);
  const fmt = (n) => (+n).toFixed(4).replace(/\.?0+$/, '');
  const count = (n, unit) => n + ' ' + unit + (n === 1 ? '' : 's');
  const dateFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const isDailyRound = (value) => /^daily:\d{4}-\d{2}-\d{2}$/.test(value);
  const drawDate = (value) => {
    const date = isDailyRound(value) ? value.slice('daily:'.length) : value;
    const timestamp = Date.parse(date);
    return Number.isFinite(timestamp) ? dateFormat.format(timestamp) : (date || '—');
  };
  const roundDate = (id) => drawDate(id) + (isDailyRound(id) ? ' (daily)' : '');
  const DAY = 24 * 60 * 60 * 1000;
  const ANNOUNCEMENT_DURATION = 60000;
  let S, signedIn = false, nick = '', piReady = null;
  let sdkSandbox = false, connecting = false, paymentAuthorization = null, checkout = null;
  let claimingFreeTicket = false, cutoffRefresh, announcement, lastAnnouncement;

  // Some Pi Browser sessions do not return the session cookie. Keep the fallback in memory.
  let sessionToken = '';
  let sessionVersion = 0;
  let sessionChecked = false;
  let loadSequence = 0, appliedLoad = 0;

  async function api(path, body, useFallback = true) {
    const headers = { 'Content-Type': 'application/json' };
    if (useFallback && sessionToken && !(path === 'signin' && body)) headers.Authorization = 'Bearer ' + sessionToken;
    const x = await fetch('/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await x.json().catch(() => ({}));
    if (!x.ok) throw Object.assign(new Error(j.error || 'Request failed.'), {
      status: x.status,
      purchaseBlocker: path === 'state' ? j.purchaseBlocker : undefined,
      sandbox: j.sandbox === true,
    });
    return path === 'state' ? { ...j, receivedAt: performance.now() } : j;
  }
  const say = (t, c) => { const m = $('msg'); m.textContent = t; m.className = c || ''; };
  const inPi = () => typeof window.Pi !== 'undefined';
  const purchasesAvailable = () => S?.sandbox === true && S.purchasesEnabled === true;
  const dailyDraw = () => S?.sandbox === true && S.cadence === 'daily';
  const cutoffTime = () => {
    const hour = Number.isInteger(S.drawHourUtc) && S.drawHourUtc >= 0 && S.drawHourUtc <= 23 ? S.drawHourUtc : 20;
    return String(hour).padStart(2, '0') + ':00 UTC';
  };
  const serverTime = () => Number.isFinite(S?.serverNow) ? S.serverNow + performance.now() - S.receivedAt : NaN;
  const drawSalesClosed = () => serverTime() >= Date.parse(S?.nextDraw);
  const paymentSession = (authorization) => authorization && authorization === paymentAuthorization &&
    authorization.version === sessionVersion && signedIn && sdkSandbox && purchasesAvailable();
  const paymentAuthorized = () => paymentSession(paymentAuthorization) && paymentAuthorization.ready && !paymentAuthorization.recovery;

  let accountData;
  let accountError = false;

  function activityLabel(entry) {
    const amount = Number.isFinite(entry.amount) ? fmt(entry.amount) + ' π' : '';
    const title = {
      winning: 'You won ' + amount,
      purchase_confirmed: 'Ticket purchase confirmed' + (amount ? ' · ' + amount : ''),
      draw_cancelled: 'Draw cancelled · 100% refund for eligible ticket payments',
      refund_queued: 'Refund pending' + (amount ? ' · ' + amount : ''),
      refund_completed: 'Refund completed' + (amount ? ' · ' + amount : ''),
    }[entry.type] || 'Draw held';
    return title + (entry.round ? ' · ' + roundDate(entry.round) : '');
  }

  const historyLists = ['accountActivity', 'accountTickets', 'accountTransactions', 'accountRefunds', 'accountWinnings'];
  const historyPreviewSize = 3;

  function showHistory(id, expanded) {
    const button = $(id + 'Toggle');
    const more = $(id + 'Expanded');
    const hasMore = $(id + 'Older').children.length > 0;
    const open = hasMore && expanded;
    const card = button.closest('[data-history]');
    card.classList.toggle('has-older-history', hasMore);
    card.classList.toggle('history-open', open);
    button.hidden = !hasMore;
    button.setAttribute('aria-expanded', String(open));
    more.setAttribute('aria-hidden', String(!open));
  }

  function splitHistory(id) {
    const button = $(id + 'Toggle');
    $(id + 'Older').replaceChildren(...Array.from($(id).children).slice(historyPreviewSize));
    showHistory(id, button.getAttribute('aria-expanded') === 'true');
  }

  for (const id of [...historyLists, 'hist']) {
    const button = $(id + 'Toggle');
    const card = button.closest('[data-history]');
    const toggle = () => showHistory(id, button.getAttribute('aria-expanded') !== 'true');
    button.onclick = toggle;
    card.addEventListener('click', (event) => {
      if (button.hidden || event.target.closest('[data-history]') !== card ||
          event.target.closest('button, a, summary') ||
          (id !== 'accountTransactions' && event.target.closest('details'))) return;
      toggle();
    });
  }

  function list(id, rows, empty) {
    $(id).replaceChildren(...(rows.length ? rows : [{ title: empty }]).map((row) => {
      const item = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = row.title;
      item.append(title);
      if (row.unread) {
        const badge = document.createElement('span');
        badge.className = 'unread-label';
        badge.textContent = 'Unread';
        item.append(badge);
      }
      if (row.at) {
        const time = document.createElement('time');
        time.dateTime = row.at;
        time.textContent = new Date(row.at).toLocaleString();
        item.append(time);
      }
      if (row.txid) {
        const ref = document.createElement('span');
        ref.className = 'activity-reference';
        ref.textContent = 'Transaction ID ';
        const code = document.createElement('code');
        code.textContent = row.txid;
        ref.append(code);
        item.append(ref);
      }
      return item;
    }));
    if (historyLists.includes(id)) splitHistory(id);
  }

  function renderAccount() {
    const data = signedIn && accountData?.username === nick ? accountData : null;
    const notifications = data?.notifications || [];
    const unread = notifications.filter((item) => !item.read).length;
    $('notificationDot').hidden = unread === 0;
    $('notifications').querySelector('summary').setAttribute('aria-label', unread ? 'Notifications, ' + unread + ' unread' : 'Notifications');
    $('markRead').hidden = unread === 0;
    $('accountSignedOut').hidden = !sessionChecked || signedIn;
    $('accountSections').hidden = !data;
    $('accountUsername').hidden = !signedIn;
    $('accountUsername').textContent = signedIn ? '@' + nick : '';
    const avatar = profileImage(data?.avatar);
    if (avatar) $('accountAvatar').replaceChildren(avatar);
    else $('accountAvatar').textContent = signedIn ? Array.from(nick).slice(0, 2).join('').toUpperCase() : 'π';
    $('avatarControls').hidden = !signedIn;
    $('removeAvatar').hidden = !avatar;
    $('accountStatus').textContent = !sessionChecked ? 'Checking your Pi session…'
      : !signedIn ? 'Connect with Pi to see your account.'
      : 'Verified Pi account' + (accountError ? ' · Could not refresh history' : data ? '' : ' · Loading history…');
    $('activityStatus').textContent = !signedIn ? 'Connect with Pi to see your notifications.'
      : accountError ? 'Could not refresh account activity. Try reopening this menu.'
      : !data ? 'Loading your notifications…' : notifications.length ? unread + ' unread' : 'Purchases, draw results, wins and refunds will appear here.';
    if (!data) {
      $('activityList').replaceChildren();
      for (const id of historyLists) {
        $(id).replaceChildren();
        $(id + 'Older').replaceChildren();
        showHistory(id, false);
      }
      return;
    }
    list('activityList', notifications.map((item) => ({ title: activityLabel(item), at: item.at, unread: !item.read })), 'No notifications yet.');
    const tickets = data.tickets.filter((item) => item.count > 0 || item.status === 'awaiting_result');
    const signIns = data.signIns || [];
    $('signInSummary').textContent = count(signIns.length, 'recorded sign-in');
    $('ticketSummary').textContent = count(tickets.reduce((sum, item) => sum + item.count, 0), 'ticket') + ' across ' + count(tickets.length, 'recent draw');
    list('accountActivity', signIns.map((entry) => ({ title: 'Signed in with Pi', at: entry.at })), 'No sign-ins recorded.');
    list('accountTickets', tickets.map((item) => ({
      title: 'Draw ' + roundDate(item.round) + ' · ' + (!item.count ? 'Ticket count unavailable' : item.free
        ? count(item.count - item.free, 'paid ticket') + ' · ' + count(item.free, 'free ticket')
        : count(item.count, 'paid ticket')) + ({
          awaiting_result: ' · Closed, awaiting a recorded result', cancelled: ' · Cancelled', completed: ' · Complete',
        }[item.status] || ''),
    })), 'No tickets in recent draws.');
    list('accountTransactions', data.transactions.map((item) => ({
      title: roundDate(item.round) + ' · ' + (item.type === 'free_ticket'
        ? 'Free ticket claimed'
        : count(item.quantity, 'paid ticket') + ' · ' + fmt(item.amount) + ' π · ' +
          (item.status === 'credited' ? 'Credited' : 'Refund eligible')),
      at: item.at,
      txid: item.txid,
    })), 'No ticket transactions recorded.');
    for (const [id, summary, type, unit] of [
      ['accountWinnings', 'winningsSummary', 'prize', 'prize'],
      ['accountRefunds', 'refundSummary', 'refund', 'refund'],
    ]) {
      const records = type === 'refund' && data.refunds ? data.refunds : data.payouts.filter((item) => item.type === type);
      const awaiting = records.filter((item) => !['paid', 'completed'].includes(item.status)).length;
      const total = records.reduce((amount, item) => amount + item.amount, 0);
      $(summary).textContent = count(records.length, unit) + ' · ' + fmt(total) + ' π total · ' + awaiting + ' outstanding';
      list(id, records.map((item) => ({
        title: 'Draw ' + roundDate(item.round) + ' · ' + fmt(item.amount) + ' π · ' + ({
          paid: item.verified === true ? 'Verified payment' : 'Recorded as paid',
          completed: item.verified === false ? 'Recorded as paid' : 'Completed',
          processing: 'Processing', failed: 'Failed', pending: 'Pending',
        }[item.status] || 'Pending'),
        at: item.paidAt || item.at,
        txid: item.txid,
      })), type === 'prize' ? 'No winnings recorded.' : 'No refunds recorded.');
    }
  }

  async function refreshAccount() {
    const username = nick;
    if (!signedIn) { accountData = null; renderAccount(); return; }
    try {
      const data = await api('account');
      if (username !== nick || !signedIn) return;
      if (data.username !== username) throw new Error('Account history does not match the current session.');
      accountData = data;
      accountError = false;
    } catch {
      if (username !== nick || !signedIn) return;
      accountError = true;
    }
    renderAccount();
  }

  function odds() {
    const N = S.tickets, k = S.mine;
    if (!k) return '0%';
    if (N < S.winners) return '—';
    let p = 1;
    for (let i = 0; i < S.winners; i++) p *= Math.max(N - k - i, 0) / (N - i);
    return new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 4 }).format(1 - p);
  }

  function renderDrawHistory() {
    const rows = S.history.filter(Boolean).map((draw) => {
      const item = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = roundDate(draw.id) + ' · ' + (draw.cancelled ? 'Cancelled' : 'Draw Complete');
      item.append(title);
      const details = document.createElement('p');
      details.textContent = count(draw.tickets, 'eligible ticket') + ' · ' + (draw.cancelled
        ? '100% refund for eligible ticket payments'
        : fmt(draw.pool - draw.fee) + ' π eligible pool · ' + fmt(draw.share) + ' π per winner · ' + fmt(draw.fee) + ' π organization allocation');
      item.append(details);
      if (draw.seed) {
        const proof = document.createElement('p');
        proof.className = 'muted';
        proof.textContent = 'Seed ';
        const code = document.createElement('code');
        code.textContent = draw.seed;
        proof.append(code);
        item.append(proof);
      }
      return item;
    });
    if (!rows.length) {
      const empty = document.createElement('li');
      empty.className = 'muted';
      empty.textContent = 'No draws yet.';
      rows.push(empty);
    }
    $('hist').replaceChildren(...rows);
    splitHistory('hist');
  }

  function finishAnnouncement(focusTarget) {
    if (!announcement) return;
    clearTimeout(announcement.timeout);
    announcement = null;
    const active = document.activeElement;
    const restoreFocus = active === $('viewDrawResults') || active === $('dismissDrawAnnouncement');
    $('drawAnnouncement').hidden = true;
    const hero = $('prizeHero');
    hero.classList.toggle('is-announcing', false);
    hero.classList.toggle('is-cancelled', false);
    $('drawOutcomeStatus').textContent = '';
    (focusTarget || (restoreFocus ? $('drawTime') : null))?.focus({ preventScroll: true });
  }

  function updateAnnouncement() {
    if (!announcement) return;
    const elapsed = performance.now() - announcement.startedAt;
    if (elapsed >= ANNOUNCEMENT_DURATION) return finishAnnouncement();
    if (announcement.cancelled) return;
    const stage = announcement.reducedMotion || elapsed >= 45000 ? 'results'
      : elapsed >= 25000 ? 'winners' : elapsed >= 15000 ? 'stars' : elapsed >= 5000 ? 'fireworks' : 'burst';
    const panel = $('drawAnnouncement');
    if (panel.dataset.stage === stage) return;
    panel.dataset.stage = stage;
    $('celebrationWinners').hidden = stage !== 'winners';
    $('celebrationResults').hidden = stage !== 'results';
  }

  function showLatestOutcome() {
    const result = S.history[0];
    if (result?.verified !== true || lastAnnouncement === result.id) return;
    const age = serverTime() - Date.parse(result.drawnAt);
    if (!(age >= 0 && age < ANNOUNCEMENT_DURATION * 2)) return;
    finishAnnouncement();
    lastAnnouncement = result.id;
    announcement = {
      cancelled: result.cancelled === true,
      reducedMotion: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
      startedAt: performance.now(),
      timeout: setTimeout(finishAnnouncement, ANNOUNCEMENT_DURATION),
    };
    const panel = $('drawAnnouncement');
    panel.dataset.stage = announcement.cancelled ? 'cancelled' : '';
    $('dismissDrawAnnouncement').setAttribute('aria-label', announcement.cancelled ? 'Close cancellation announcement' : 'Skip draw celebration');
    $('drawCancellation').hidden = !announcement.cancelled;
    $('drawCelebration').hidden = announcement.cancelled;
    $('cancellationDate').textContent = drawDate(result.id);
    $('drawOutcomeStatus').textContent = announcement.cancelled
      ? 'Draw cancelled. Eligible ticket payments qualify for a 100% refund.'
      : 'Draw complete. Results for the ten winners are available below.';
    updateAnnouncement();
    const hero = $('prizeHero');
    hero.classList.toggle('is-announcing', true);
    hero.classList.toggle('is-cancelled', announcement.cancelled);
    panel.hidden = false;
  }

  function updateDrawTime() {
    if (!S) return;
    const remaining = Date.parse(S.nextDraw) - serverTime();
    const countdown = $('drawTime');
    const withinDay = Number.isFinite(remaining) && remaining <= DAY;
    let text = (dailyDraw() ? 'Daily ' : 'Sunday ') + cutoffTime();
    if (withinDay) {
      const seconds = Math.max(0, Math.ceil(remaining / 1000));
      text = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map((value) => String(value).padStart(2, '0')).join(':');
      countdown.setAttribute('data-countdown', '');
      countdown.setAttribute('role', 'timer');
    } else {
      countdown.removeAttribute('data-countdown');
      countdown.removeAttribute('role');
    }
    if (countdown.textContent !== text) countdown.textContent = text;
    if (remaining <= 0 && cutoffRefresh !== S.round) {
      cutoffRefresh = S.round;
      renderTicketButtons();
      void load().catch(() => {});
    }
    updateAnnouncement();
  }

  const canClaimFreeTicket = () => S?.sandbox === true && signedIn && !claimingFreeTicket &&
    checkout === null && S.freeTicket === 'available' && !drawSalesClosed() && S.mine < S.max;

  function renderTicketButtons() {
    const free = $('freeTicket');
    free.hidden = S.sandbox !== true;
    free.disabled = !canClaimFreeTicket();
    $('freeTicketDetail').textContent = S.freeTicket === 'claimed' ? 'Already claimed' : '1 ticket per draw';
    const closed = drawSalesClosed();
    document.querySelectorAll('[data-buy]').forEach((button) => {
      const quantity = Number(button.dataset.buy);
      const offered = S.bundles?.includes(quantity);
      button.hidden = !offered;
      button.querySelector('.ticket-price').textContent = fmt(quantity * S.price) + ' π';
      button.disabled = !paymentAuthorized() || checkout !== null || claimingFreeTicket || closed || !offered || S.mine + quantity > S.max;
    });
  }

  function render() {
    const paid = S.paidTickets ?? S.tickets;
    const free = S.tickets - paid;
    const gross = paid * S.price;
    const pool = gross * S.payout;
    $('pool').textContent = fmt(pool) + ' π';
    $('poolDetails').textContent = count(paid, 'paid ticket') + (free ? ' · ' + count(free, 'free ticket') : '') +
      ' · ' + fmt(pool / S.winners) + ' π per winning ticket';
    const cadence = dailyDraw() ? 'Daily' : 'Weekly';
    $('drawCadence').textContent = 'Next ' + cadence + ' Draw';
    $('lotteryCadence').textContent = cadence + ' Pi Lottery';
    $('prizeHero').setAttribute('aria-label', cadence + ' draw');
    document.title = 'Ten Winners – ' + cadence.toLowerCase() + ' Pi lottery';
    $('nd').textContent = drawDate(S.nextDraw) + (dailyDraw() ? ' · ' + cutoffTime() : '');
    $('commit').textContent = S.commit;
    $('mine').textContent = S.mine + ' / ' + S.max;
    $('odds').textContent = odds();
    const bn = $('bn');
    bn.hidden = !S.sandbox;
    bn.textContent = 'Test mode: payments use the Pi test environment and have no real value.';
    const last = S.history[0];
    const w = last && !last.cancelled ? last.winners || [] : [];
    $('lastinfo').textContent = last ? 'Draw of ' + roundDate(last.id) + ' · ' + (last.cancelled
      ? 'Cancelled. Eligible ticket payments qualify for a full refund.'
      : 'Each winner receives ' + fmt(last.share) + ' π.') : 'Winners are shown by their verified Pi usernames.';
    renderSlots(w, S.winners);
    renderDrawHistory();
    showLatestOutcome();
    updateDrawTime();
    $('connectBox').hidden = signedIn && (!purchasesAvailable() || paymentAuthorized());
    $('connect').textContent = signedIn && purchasesAvailable() ? 'Reconnect for Sandbox purchases' : 'Connect with Pi';
    $('connect').disabled = connecting || Boolean(paymentAuthorization?.recovery || checkout?.completing);
    $('buyBox').hidden = !signedIn;
    $('connected').hidden = !signedIn;
    $('piUsername').textContent = signedIn ? '@' + nick : '';
    renderAccount();
    $('ticketLimit').textContent = 'Current limit: ' + S.max + ' tickets per account per draw.';
    showPurchaseNotice(S);
    renderTicketButtons();
  }

  function showPurchaseNotice(state) {
    const purchaseNotice = $('paymentNotice');
    purchaseNotice.hidden = state.sandbox && state.purchasesEnabled === true;
    purchaseNotice.textContent = ({
      disabled: 'Sandbox purchases are off. Set PI_SANDBOX_PURCHASES to true in Preview.',
      missing_pi_key: 'Sandbox purchases are off. Add the Testnet app’s server key in Preview.',
      shared_pi_key: 'Sandbox purchases are off. Use the server key for a separate Pi Testnet app.',
      missing_redis: 'Sandbox purchases are off. Set the Sandbox Redis URL and token in Preview.',
      invalid_redis: 'Sandbox purchases are off. Check the Sandbox Redis URL in Preview.',
      shared_redis: 'Sandbox purchases are off. Use a separate Redis database for Sandbox.',
      redis_unavailable: 'Sandbox data is unavailable. Check the Sandbox Redis URL and token in Preview.',
      outside_sandbox: 'Sandbox purchases are off. Check that the app is running in a Preview or local development environment.',
    })[state.purchaseBlocker] || 'Ticket purchases are available only in the Pi Sandbox.';
  }

  function profileImage(uri) {
    if (typeof uri !== 'string' || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(uri)) return null;
    const image = document.createElement('img');
    image.src = uri;
    image.alt = '';
    image.className = 'profile-image';
    return image;
  }

  function renderSlots(winners, count) {
    $('slots').replaceChildren(...Array.from({ length: count }, (_, index) => {
      const winner = winners[index];
      const slot = document.createElement('li');
      const number = document.createElement('b');
      const name = document.createElement('span');
      const image = profileImage(winner?.avatar) || document.createElement('i');
      if (image.tagName === 'I') {
        image.className = 'person-icon';
        image.setAttribute('aria-hidden', 'true');
      }
      slot.className = 'slot';
      number.textContent = index + 1;
      name.textContent = winner?.nick || '—';
      slot.append(number, image, name);
      return slot;
    }));
  }

  async function prepareAvatar(file) {
    if (file.size > 12 * 1024 * 1024) throw new Error('Choose a picture under 12 MB.');
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = () => reject(new Error('This picture could not be opened.'));
        image.src = url;
      });
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 96;
      const ctx = canvas.getContext('2d');
      const edge = Math.min(image.naturalWidth, image.naturalHeight);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, 96, 96);
      ctx.drawImage(image, (image.naturalWidth - edge) / 2, (image.naturalHeight - edge) / 2, edge, edge, 0, 0, 96, 96);
      return canvas.toDataURL('image/jpeg', 0.8);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function changeAvatar(file) {
    const version = sessionVersion;
    const status = $('avatarStatus');
    const choose = $('chooseAvatar');
    const remove = $('removeAvatar');
    choose.disabled = remove.disabled = true;
    status.textContent = file ? 'Saving picture…' : 'Removing picture…';
    try {
      const avatar = file ? await prepareAvatar(file) : null;
      if (!signedIn || version !== sessionVersion) throw new Error('Your session changed. Please try again.');
      await api('account', { action: 'set_avatar', avatar });
      status.textContent = file ? 'Profile picture saved.' : 'Profile picture removed.';
      await Promise.allSettled([refreshAccount(), load()]);
    } catch (error) {
      status.textContent = error.message || 'Could not update the profile picture.';
    } finally {
      choose.disabled = remove.disabled = false;
    }
  }

  async function load(stateRequest = api('state')) {
    const version = sessionVersion;
    const sequence = ++loadSequence;
    const [stateResult, sessionResult] = await Promise.allSettled([
      stateRequest,
      api('signin').catch((error) => {
        if (error.status === 401) return null;
        throw error;
      }),
    ]);
    if (version !== sessionVersion || sequence < appliedLoad) return;
    if (stateResult.status === 'rejected') {
      const error = stateResult.reason;
      if (error.purchaseBlocker) {
        appliedLoad = sequence;
        paymentAuthorization = checkout = null;
        if (S) {
          S = { ...S, sandbox: error.sandbox, purchasesEnabled: false, purchaseBlocker: error.purchaseBlocker };
          render();
        } else {
          $('connectBox').hidden = true;
          showPurchaseNotice(error);
        }
      }
      throw error;
    }
    if (sessionResult.status === 'rejected') throw sessionResult.reason;
    appliedLoad = sequence;
    S = stateResult.value;
    const username = sessionResult.value?.username || '';
    if (paymentAuthorization?.version === version && (nick !== username || !purchasesAvailable())) {
      paymentAuthorization = checkout = null;
      sessionVersion++;
    }
    nick = username;
    signedIn = Boolean(nick);
    sessionChecked = true;
    if (!signedIn && $('msg').className === 'ok') say('Your Pi session ended. Please reconnect.');
    render();
    void refreshAccount();
  }

  async function connect() {
    if (!inPi()) return say('Open this app in the Pi Browser to connect and buy tickets.', 'err');
    if (connecting || paymentAuthorization?.recovery || checkout?.completing) return;
    connecting = true;
    $('connect').disabled = true;
    const authorization = { pending: new Set(), ready: false };
    paymentAuthorization = checkout = null;
    try {
      if (!piReady) throw new Error('Pi SDK is unavailable. Please refresh in Pi Browser.');
      const initial = await piReady;
      const wantsPayments = sdkSandbox && (S || initial).purchasesEnabled === true;
      if (wantsPayments) paymentAuthorization = authorization;
      const a = await window.Pi.authenticate(wantsPayments ? ['username', 'payments'] : ['username'], (payment) => {
        if (paymentAuthorization !== authorization || typeof payment?.identifier !== 'string') return;
        authorization.pending.add(payment.identifier);
        if (paymentSession(authorization)) void recoverPayments(authorization);
      });
      if (!a || typeof a.accessToken !== 'string' || !a.accessToken) throw new Error('Pi did not return an access token. Please try signing in again.');
      // The server verifies the token directly with Pi Platform /v2/me.
      const session = await api('signin', { accessToken: a.accessToken });
      if (!session.username) throw new Error('The Pi account username could not be verified.');
      const cookieSession = await api('signin', undefined, false).catch(() => null);
      sessionToken = cookieSession?.username !== session.username && typeof session.sessionToken === 'string' ? session.sessionToken : '';
      sessionVersion++;
      await load();
      if (!signedIn || nick !== session.username) throw new Error('Pi verified your username, but the app session did not start. Please reconnect.');
      authorization.version = sessionVersion;
      if (paymentSession(authorization)) await recoverPayments(authorization);
      else say('Connected to Pi as @' + nick + '.', 'ok');
    } catch (e) {
      if (paymentAuthorization === authorization) paymentAuthorization = null;
      say(e.message || 'Could not connect.', 'err');
    } finally {
      connecting = false;
      if (S) render();
      else $('connect').disabled = false;
    }
  }

  const reportPayment = (result) => result === 'refund'
    ? say('Sandbox payment verified. A test refund is pending.', 'err')
    : say('Sandbox tickets credited.', 'ok');

  function recoverPayments(authorization) {
    if (authorization.recovery) return authorization.recovery;
    authorization.ready = false;
    checkout = null;
    authorization.recovery = (async () => {
      try {
        let recovered = await api('pay', { action: 'recover' });
        const results = new Set(recovered.results);
        do {
          let resolved = false;
          while (paymentSession(authorization) && authorization.pending.size) {
            const paymentId = authorization.pending.values().next().value;
            const { result } = await api('pay', { action: 'incomplete', paymentId });
            authorization.pending.delete(paymentId);
            results.add(result);
            resolved ||= result !== 'pending';
          }
          if (!paymentSession(authorization)) return;
          if (resolved && recovered.retryPending) {
            recovered = await api('pay', { action: 'recover' });
            for (const result of recovered.results) results.add(result);
          }
          if (results.has('ok') || results.has('refund')) await load();
        } while (paymentSession(authorization) && authorization.pending.size);
        if (!paymentSession(authorization)) return;
        if (recovered.retryPending || results.has('pending')) {
          say('A Sandbox payment is still pending. Reconnect to check its status.', 'err');
          return;
        }
        authorization.ready = true;
        if (results.has('ok') || results.has('refund')) reportPayment(results.has('refund') ? 'refund' : 'ok');
        else say('Connected to Pi as @' + nick + '.', 'ok');
      } catch (error) {
        if (paymentSession(authorization)) say(error.message + ' Reconnect to check the payment.', 'err');
      }
    })().finally(() => {
      authorization.recovery = null;
      if (paymentSession(authorization) && authorization.ready && authorization.pending.size) {
        return recoverPayments(authorization);
      }
      if (paymentAuthorization === authorization) render();
    });
    render();
    return authorization.recovery;
  }

  async function completeCheckout(attempt, paymentId, txid) {
    if (checkout !== attempt || !paymentSession(attempt.authorization) || attempt.completing) return;
    attempt.completing = true;
    render();
    try {
      const { result } = await api('pay', { action: 'complete', paymentId, txid });
      if (result !== 'ok' && result !== 'refund') throw new Error('Sandbox payment is pending.');
      await load();
      if (checkout !== attempt) return;
      checkout = null;
      attempt.authorization.ready = true;
      reportPayment(result);
    } catch (error) {
      if (checkout !== attempt) return;
      attempt.authorization.ready = false;
      say(error.message + ' Reconnect to check the payment.', 'err');
    } finally {
      attempt.completing = false;
      if (paymentAuthorization === attempt.authorization) render();
    }
  }

  async function claimFreeTicket() {
    if (!canClaimFreeTicket()) return;
    const { round } = S;
    const version = sessionVersion;
    claimingFreeTicket = true;
    renderTicketButtons();
    try {
      const { result } = await api('free-ticket', { round });
      if (result !== 'claimed' && result !== 'already_claimed') throw new Error('Could not confirm the free ticket.');
      if (version !== sessionVersion || S.round !== round) return;
      S.freeTicket = 'claimed';
      say(result === 'claimed' ? 'Free ticket added to this draw.' : 'You already claimed this draw’s free ticket.', 'ok');
      await load().catch(() => {});
    } catch (error) {
      if (version === sessionVersion) {
        say(error.message || 'Could not claim a free ticket. Try again.', 'err');
        await load().catch(() => {});
      }
    } finally {
      claimingFreeTicket = false;
      if (S) renderTicketButtons();
    }
  }

  function buy(q) {
    if (!signedIn || !nick) return say('Connect your verified Pi account first.', 'err');
    if (!sdkSandbox || !purchasesAvailable()) return say('Ticket purchases are available only in the Pi Sandbox.', 'err');
    if (drawSalesClosed()) return say('Ticket sales are closed for this draw.', 'err');
    if (checkout || claimingFreeTicket || !paymentAuthorized()) return;
    if (!S.bundles?.includes(q) || S.mine + q > S.max) return say('That option exceeds your remaining tickets for this draw.', 'err');
    const attempt = { authorization: paymentAuthorization };
    const onError = (error) => {
      if (checkout !== attempt || attempt.completing) return;
      attempt.authorization.ready = false;
      checkout = null;
      render();
      say(error?.message || 'Pi Wallet could not open.', 'err');
    };
    checkout = attempt;
    render();
    say('Opening Pi Wallet…');
    try {
      Promise.resolve(window.Pi.createPayment(
      { amount: q * S.price,
        memo: 'Ten Winners: ' + count(q, 'ticket') + ' for the ' + (isDailyRound(S.round) ? 'daily' : 'weekly') + ' draw on ' + drawDate(S.round),
        metadata: { qty: q, round: S.round } },
      {
        onReadyForServerApproval: async (id) => {
          if (checkout !== attempt || !paymentSession(attempt.authorization) || attempt.approving) return;
          attempt.approving = true;
          try {
            await api('pay', { action: 'approve', paymentId: id });
          } catch (error) {
            if (checkout === attempt && !attempt.completing) say(error.message, 'err');
          } finally {
            attempt.approving = false;
          }
        },
        onReadyForServerCompletion: (id, txid) => completeCheckout(attempt, id, txid),
        onCancel: () => {
          if (checkout !== attempt || attempt.completing) return;
          checkout = null;
          render();
          say('Payment cancelled.');
        },
        onError,
      }
      )).catch(onError);
    } catch (e) { onError(e); }
  }

  const notificationsMenu = $('notifications');
  const accountDrawer = $('accountMenu');
  notificationsMenu.addEventListener('toggle', () => { if (notificationsMenu.open) void refreshAccount(); });
  document.addEventListener('click', (event) => {
    if (!notificationsMenu.contains(event.target)) notificationsMenu.open = false;
  });
  notificationsMenu.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    notificationsMenu.open = false;
    notificationsMenu.querySelector('summary').focus();
  });
  $('openAccount').onclick = () => {
    notificationsMenu.open = false;
    for (const id of historyLists) showHistory(id, false);
    accountDrawer.showModal();
    void refreshAccount();
  };
  $('chooseAvatar').onclick = () => $('avatarFile').click();
  $('avatarFile').onchange = () => {
    const picker = $('avatarFile');
    const file = picker.files[0];
    picker.value = '';
    if (file) void changeAvatar(file);
  };
  $('removeAvatar').onclick = () => { void changeAvatar(null); };
  $('closeAccount').onclick = () => accountDrawer.close();
  $('accountConnect').onclick = () => accountDrawer.close();
  accountDrawer.addEventListener('click', (event) => {
    if (event.target !== accountDrawer) return;
    const bounds = accountDrawer.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right ||
        event.clientY < bounds.top || event.clientY > bounds.bottom) accountDrawer.close();
  });

  $('markRead').onclick = async () => {
    const ids = accountData?.notifications.filter((item) => !item.read).map((item) => item.id);
    if (!ids?.length) return;
    const button = $('markRead');
    button.disabled = true;
    try {
      const username = nick;
      await api('account', { ids });
      if (username !== nick || !signedIn || accountData?.username !== username) return;
      accountData = { ...accountData, notifications: accountData.notifications.map((item) => ids.includes(item.id) ? { ...item, read: true } : item) };
      renderAccount();
      await refreshAccount();
    } catch {
      $('activityStatus').textContent = 'Could not mark notifications as read. Please try again.';
    } finally {
      button.disabled = false;
    }
  };

  $('connect').onclick = connect;
  $('freeTicket').onclick = claimFreeTicket;
  $('dismissDrawAnnouncement').onclick = () => finishAnnouncement($('drawTime'));
  $('drawAnnouncement').addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    finishAnnouncement($('drawTime'));
  });
  $('viewDrawResults').onclick = (event) => {
    event.preventDefault();
    finishAnnouncement($('previousDrawHeading'));
    $('previousDraw').scrollIntoView();
  };
  document.querySelectorAll('[data-buy]').forEach((b) => (b.onclick = () => buy(+b.dataset.buy)));

  const initialState = api('state');
  // Use the server's environment for SDK initialization.
  if (inPi()) {
    piReady = (async () => {
      const state = await initialState;
      await window.Pi.init({ version: '2.0', sandbox: state.sandbox === true });
      sdkSandbox = state.sandbox === true;
      if (S) render();
      return state;
    })();
    piReady.catch((e) => {
      if (e.purchaseBlocker) return;
      console.error('Pi SDK initialization failed:', e);
      say('Pi SDK could not initialize. Please refresh this app in Pi Browser.', 'err');
    });
  }

  (async () => {
    renderSlots([], 10);
    try { await load(initialState); } catch (e) {
      $('accountStatus').textContent = 'Could not check your Pi session. Please refresh.';
      say(e.purchaseBlocker ? 'Sandbox draw data is unavailable.' : 'Could not load the game. Please refresh.', 'err');
      return;
    }
    if (!inPi() && !signedIn) say('Open this app in Pi Browser to connect your account.');
    setInterval(updateDrawTime, 1000);
    setInterval(() => load().catch(() => {}), 60000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        updateDrawTime();
        void load().catch(() => {});
      }
    });
  })();
})();
