(() => {
  const byId = (id) => document.getElementById(id);
  const notice = (msg) => { byId('admin-status').textContent = msg; };
  const money = (amount) => new Intl.NumberFormat('en', { maximumFractionDigits: 7 }).format(amount) + ' Test-Pi';
  const dashboard = byId('refund-dashboard');
  const auth = byId('admin-signin');
  const confirm = byId('refund-confirmation');
  let session = '', items = [], enabled = false, busy = false, initialized = false;

  async function request(path, body) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (session) headers.Authorization = 'Bearer ' + session;
    const response = await fetch('/api/' + path, { method: body ? 'POST' : 'GET', headers,
      body: body && JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || 'Request failed.'), { status: response.status });
    return data;
  }

  function controls() {
    const eligible = (item) => item.managed && !item.review && item.status !== 'completed';
    byId('refund-all').disabled = busy || !enabled || !items.some(eligible);
    byId('refund-retry').disabled = busy || !enabled || !items.some((item) => eligible(item) && item.status === 'failed');
    byId('refund-export').disabled = busy || !items.length;
  }

  async function load() {
    const data = await request('admin-refunds');
    dashboard.hidden = false;
    auth.hidden = true;
    enabled = data.enabled;
    items = data.items.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
    const total = (rows) => rows.reduce((sum, row) => sum + row.amount, 0);
    byId('refundable').textContent = money(total(items));
    byId('refunded').textContent = money(total(items.filter((item) => item.status === 'completed')));
    byId('outstanding').textContent = money(total(items.filter((item) => item.status !== 'completed')));
    byId('manual-note').hidden = !items.some((item) => (!item.managed || item.review) && item.status !== 'completed');
    byId('refund-rows').replaceChildren(...items.map((item) => {
      const row = document.createElement('tr');
      const status = item.review ? item.status + ' · review required' :
        item.status === 'completed' && !item.verified ? 'Recorded as paid' : item.status;
      for (const content of [item.round, item.amount, status, item.txid || '—']) {
        const cell = document.createElement('td');
        cell.textContent = content;
        row.append(cell);
      }
      return row;
    }));
    controls();
    if (!enabled) notice('Refund processing is disabled for this Preview.');
    else notice(items.length ? 'Refund ledger loaded.' : 'No refunds are recorded.');
  }

  async function start(mode) {
    if (busy || !enabled) return;
    busy = true;
    controls();
    try {
      const plan = await request('admin-refunds', { action: 'preview', mode });
      if (!plan.token) return notice('No eligible refunds are available for this action.');
      byId('confirm-summary').textContent = 'Refund ' + money(plan.amount) + ' across ' + plan.count +
        (plan.count === 1 ? ' payment' : ' payments') + ' from the Testnet app wallet?';
      confirm.returnValue = 'cancel';
      const choice = new Promise((resolve) => confirm.addEventListener('close', () => resolve(confirm.returnValue), { once: true }));
      confirm.showModal();
      if (await choice !== 'confirm') return;
      notice('Processing Testnet refunds…');
      let result = await request('admin-refunds', { action: 'confirm', token: plan.token });
      let completed = result.processed.filter((item) => item.status === 'completed').length;
      while (result.runToken) {
        result = await request('admin-refunds', { action: 'continue', token: result.runToken });
        completed += result.processed.filter((item) => item.status === 'completed').length;
      }
      await load();
      notice(completed + ' refunds verified. ' + (result.remaining ? result.remaining + ' require a retry or reconciliation.' : ''));
    } catch (error) {
      notice(error.message);
    } finally {
      busy = false;
      controls();
    }
  }

  auth.onclick = async () => {
    auth.disabled = true;
    try {
      if (!window.Pi) throw new Error('Open this page in Pi Sandbox.');
      if (!initialized) await window.Pi.init({ version: '2.0', sandbox: true });
      initialized = true;
      const result = await window.Pi.authenticate(['username'], () => {});
      const login = await request('signin', { accessToken: result.accessToken });
      session = login.sessionToken || '';
      await load();
    } catch (error) {
      notice(error.message);
    } finally {
      auth.disabled = false;
    }
  };
  byId('refund-all').onclick = () => start('outstanding');
  byId('refund-retry').onclick = () => start('failed');
  byId('refund-export').onclick = () => {
    const itemsForExport = items.map(({ round, amount, status, at, paidAt, txid, verified }) =>
      ({ round, amount, status, at, paidAt, txid, verified }));
    const url = URL.createObjectURL(new Blob([JSON.stringify(itemsForExport, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'ten-winners-testnet-refunds.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };
  void load().catch((error) => {
    notice(error.message);
    auth.hidden = error.status !== 401;
  });
})();
