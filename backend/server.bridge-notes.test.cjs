const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(`${__dirname}/server.js`, 'utf8');

function sliceRoute(signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `not found: ${signature}`);
  const end = source.indexOf('\n});\n', start) + 5;
  return source.slice(start, end);
}
const bridgeHelpers = source.slice(source.indexOf('const dooriumFields ='), source.indexOf('// Push saved request fields'));

function extractFunction(name) {
  const start = source.indexOf(`async function ${name}(`);
  assert.ok(start >= 0);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}

// Minimal express-like harness: capture route handler, run it with fake req/res/pool
function loadRoute(signature, ctx) {
  const routes = {};
  const app = {};
  for (const m of ['get', 'post', 'put']) app[m] = (path, ...h) => { routes[m + ' ' + path] = h[h.length - 1]; };
  const context = vm.createContext({ app, auth: null, bridgeAuth: null, console: { log() {}, error() {}, info() {} },
    statusToDoorium: {}, statusFromDoorium: {}, normalizePhone: v => v, JSON, Object, Date,
    withTx: fn => fn(ctx.pool), statusLabels: {}, typeLabels: {}, requestForRole: (_, row) => row,
    requestUpdateEvents: require('./requestEvents').requestUpdateEvents, ...ctx });
  vm.runInContext(bridgeHelpers + sliceRoute(signature), context);
  return Object.values(routes)[0];
}
function fakeRes() {
  const r = { code: 200, body: null };
  r.status = c => { r.code = c; return r; };
  r.json = b => { r.body = b; return r; };
  return r;
}

test('ответ синхронизации содержит notes и календарный день без перевода в UTC', async () => {
  const row = { id: 'a', status: 'new', notes: 'Заметка', amount: 1, agreed_date: new Date(2026, 11, 17), status_comment: null };
  const h = loadRoute("app.get('/api/bridge/status/:externalId'", { pool: { query: async () => ({ rows: [row] }) } });
  const res = fakeRes();
  await h({ params: { externalId: 'a' } }, res);
  assert.equal(res.body.notes, 'Заметка');
  assert.equal(res.body.agreed_date, '2026-12-17');
});

function savedRequest() {
  const row = { id: 'prime', number: 'REQ-1', external_id: 'd', status: 'pending',
    partner_id: 'p', amount: 12, status_comment: 'Причина', notes: 'До изменения', penals: 7 };
  const calls = [], events = [];
  const pool = { query: async (sql, params) => {
    if (sql.includes('bridge_rejected')) return { rows: [] };
    if (sql.startsWith('UPDATE requests')) {
      const fields = Object.fromEntries([...sql.matchAll(/(\w+) = \$(\d+)/g)].map(([, key, idx]) => [key, params[idx-1]]));
      calls.push(fields);
      Object.assign(row, fields);
    }
    return { rows: [{ ...row }] };
  } };
  const context = { pool, push: { dispatch: batch => events.push(...batch) } };
  const handle = async (route, body) => {
    const fn = loadRoute(route, context);
    const res = fakeRes();
    await fn({ params: { id: 'prime' }, body: { source_system: 'doorium', source_id: 'd', ...body } }, res);
    assert.equal(res.code, 200, JSON.stringify(res.body));
  };
  return { handle, row, calls, events, context };
}

const incomingRoutes = ["app.post('/api/bridge/receive'", "app.put('/api/bridge/update/:id'"];
for (const route of incomingRoutes) {
  test(route + ' — пустые и нулевые значения передаются, пропущенные поля не меняются', async () => {
    for (const notes of ['Новая', '', null, undefined]) {
      const { handle, row, events } = savedRequest();
      const body = { amount: 0, penals: 0, portals: 2, baseboard_meters: 3.5, entrance_panels: 0,
        extra_phone: null, extra_name: 'Контакт', installer_id: 'other', partner_id: 'other' };
      if (notes !== undefined) body.notes = notes;
      await handle(route, body);
      assert.equal(row.notes, notes === undefined ? 'До изменения' : notes);
      assert.equal(row.status, 'pending');
      assert.equal(row.status_comment, 'Причина');
      assert.equal(row.amount, 0);
      assert.equal(row.penals, 0);
      assert.equal(row.portals, 2);
      assert.equal(row.baseboard_meters, 3.5);
      assert.equal(row.entrance_panels, 0);
      assert.equal(row.extra_phone, null);
      assert.equal(row.extra_name, 'Контакт');
      assert.equal(row.partner_id, 'p');
      assert.equal(row.installer_id, undefined);
      assert.equal(events.length, 0);
    }
  });

  test(route + ' — партнёр получает один push за фактическую смену статуса', async () => {
    const { handle, row, events } = savedRequest();
    await handle(route, { status: 'closed', status_comment: 'Готово' });
    assert.equal(row.status_comment, 'Готово');
    assert.ok(row.closed_at);
    await handle(route, { status: 'closed', status_comment: '' });
    assert.equal(row.status_comment, '');
    const partners = events.filter(e => e.userId === 'p');
    assert.equal(partners.length, 1);
    assert.equal(partners[0].request_id, 'prime');
    assert.equal(partners[0].event, 'status_changed');
    await handle(route, { status: 'pending', status_comment: null });
    assert.equal(row.closed_at, null);
    assert.equal(row.status_comment, null);
  });
}

test('ошибка запуска push не отменяет подтверждение уже сохранённого статуса', async () => {
  const { handle, row, context } = savedRequest();
  context.push.dispatch = () => { throw new Error('push unavailable'); };
  await handle(incomingRoutes[1], { status: 'closed' });
  assert.equal(row.status, 'closed');
});

test('первый приём сохраняет комментарий и нули, уведомляет сотрудников', async () => {
  let inserted;
  const events = [];
  const pool = { query: async (sql, params) => {
    if (sql.includes('MAX(CAST')) return { rows: [{ count: 2 }] };
    if (sql.startsWith('INSERT INTO requests')) {
      const columns = sql.match(/requests \(([^)]+)\)/)[1].split(',').map(k => k.trim());
      assert.equal(columns.length, params.length);
      inserted = Object.fromEntries(columns.map((key,i) => [key, params[i]]));
      return { rows: [{ ...inserted, id: 'new-id' }] };
    }
    return { rows: [] };
  } };
  const handler = loadRoute("app.post('/api/bridge/receive'", { pool, push: { dispatch: b => events.push(...b) } });
  const res = fakeRes();
  const body = { source_id: 'd', source_system: 'doorium', client_name: 'Тест', client_phone: '+70000000000',
    amount: 0, status_comment: 'Причина', penals: 0, entrance_panels: 2, baseboard_meters: 0, portals: 1,
    interior_doors: 0, entrance_doors: 0, partitions: 0, notes: '' };
  await handler({ body }, res);
  assert.equal(res.code, 200);
  for (const [k,v] of Object.entries(body)) if (!k.startsWith('source_')) assert.equal(inserted[k], v, k);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'request_created');
});

test('ручной обмен переносит детали и очищает комментарий, подтверждение запускает replay', async () => {
  const { context, row, events } = savedRequest();
  let replayed;
  const handler = loadRoute("app.post('/api/bridge/sync/:id'", {
    ...context, DOORIUM_API_URL: 'https://d.invalid', DOORIUM_API_KEY: 'k',
    commentsBridge: { replay: async id => { replayed = id; } },
    fetch: async () => ({ ok: true, json: async () => ({ source_id: 'd', status: 'new', status_comment: '', penals: 0 }) }),
  });
  row.external_system = 'doorium';
  const res = fakeRes();
  await handler({ params: { id: 'prime' }, user: { role: 'manager' } }, res);
  assert.equal(res.code, 200);
  assert.equal(row.status_comment, '');
  assert.equal(row.penals, 0);
  assert.equal(row.notes, 'До изменения');
  assert.equal(replayed, 'prime');
  assert.equal(events.filter(e => e.userId === 'p').length, 1);
});

test('PUT /api/requests/:id: мост с notes запускается до уведомлений', () => {
  const route = sliceRoute("app.put('/api/requests/:id'");
  const bridgeAt = route.indexOf('await bridgeAutoSyncToDoorium(updated)');
  const notifyAt = route.indexOf('push.dispatch(requestUpdateEvents(');
  assert.ok(bridgeAt > 0 && notifyAt > 0 && bridgeAt < notifyAt);
});

async function runSync(fetchImpl) {
  const calls = [], errors = [];
  const context = vm.createContext({
    DOORIUM_API_URL: 'https://d.invalid', DOORIUM_API_KEY: 'k', statusToDoorium: {}, JSON,
    console: { log() {}, error: (...a) => errors.push(a.join(' ')) },
    fetch: async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return fetchImpl(); },
  });
  vm.runInContext(bridgeHelpers + extractFunction('bridgeAutoSyncToDoorium'), context);
  context.u = { id: '1', number: 'REQ-1', external_id: 'ext', external_system: 'doorium', status: 'new', notes: 'Заметка', status_comment: '', penals: 0, portals: 1, entrance_panels: 2, baseboard_meters: 1.5, amount: 0, installer_id: 'local' };
  await vm.runInContext('bridgeAutoSyncToDoorium(u)', context);
  return { calls, errors };
}

test('автоотправка передаёт notes в Doorium', async () => {
  const { calls, errors } = await runSync(async () => ({ ok: true, json: async () => ({ id: 'ext' }) }));
  assert.deepEqual(errors, []);
  assert.equal(calls[0].url, 'https://d.invalid/api/bridge/update/ext');
  const { body } = calls[0];
  assert.equal(body.notes, 'Заметка');
  assert.equal(body.amount, 0);
  assert.equal(body.status_comment, '');
  assert.equal(body.penals, 0);
  assert.equal(body.portals, 1);
  assert.equal(body.entrance_panels, 2);
  assert.equal(body.baseboard_meters, 1.5);
  assert.equal(body.installer_id, undefined);
});

test('ошибка моста не бросается наружу и логируется с префиксом bridge', async () => {
  const { errors } = await runSync(async () => { throw new Error('down'); });
  assert.ok(errors.some(e => e.startsWith('bridge')));
});

test('ошибка уведомлений не мешает отправке в мост (мост вызывается раньше)', () => {
  const route = sliceRoute("app.put('/api/requests/:id'");
  const bridgeAt = route.indexOf('await bridgeAutoSyncToDoorium(updated)');
  const firstNotify = Math.min(...['notifyUserById(', 'sendPushToUser(', 'notifyPartner('].map(s => route.indexOf(s)).filter(i => i > 0));
  assert.ok(bridgeAt < firstNotify);
});
