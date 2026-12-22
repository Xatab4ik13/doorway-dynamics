const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const guard = require('./syncGuard');
const { mergePhotos, createIdempotency, uploadObjectName, readExpectedVersion, isStale, executorProblem } = guard;

// Подставная таблица idempotency_keys
function fakePool() {
  const rows = new Map();
  const id = (p) => `${p[0]}|${p[1]}`;
  return {
    rows,
    query: async (sql, p) => {
      if (/^\s*INSERT INTO idempotency_keys/.test(sql)) {
        if (rows.has(id(p))) return { rows: [] };
        rows.set(id(p), { method: p[2], path: p[3], status_code: null, response: null });
        return { rows: [{ key: p[1] }] };
      }
      if (/^\s*SELECT method/.test(sql)) return { rows: rows.has(id(p)) ? [rows.get(id(p))] : [] };
      if (/SET created_at = NOW\(\)/.test(sql)) return { rows: [] }; // свежий ключ не перехватывается
      if (/SET status_code/.test(sql)) { Object.assign(rows.get(`${p[2]}|${p[3]}`), { status_code: p[0], response: JSON.parse(p[1]) }); return { rows: [] }; }
      if (/^\s*DELETE FROM idempotency_keys WHERE user_id/.test(sql)) { rows.delete(id(p)); return { rows: [] }; }
      throw new Error('unexpected sql: ' + sql);
    },
  };
}
function fakeRes() {
  const r = { statusCode: 200, body: undefined, headers: {} };
  r.done = new Promise((resolve) => { r.finish = resolve; });
  r.status = (c) => { r.statusCode = c; return r; };
  r.set = (k, v) => { r.headers[k] = v; return r; };
  r.json = (b) => { r.body = b; r.finish(); return r; };
  return r;
}
// Запускает обработчик через защиту; возвращает ответ и то, выполнялся ли обработчик
async function run(mw, { key, user = 'u1', method = 'POST', path = '/api/requests' }, handler) {
  const req = { headers: key === undefined ? {} : { 'idempotency-key': key }, user: { id: user }, method, path };
  const res = fakeRes();
  let ran = false;
  await mw(req, res, () => { ran = true; handler(req, res); });
  await res.done;
  return { res, ran };
}
const created = (n) => (req, res) => res.json({ id: n });

test('повтор с тем же ключом возвращает прежний результат и не выполняет операцию второй раз', async () => {
  const mw = createIdempotency({ pool: fakePool() }).middleware;
  const first = await run(mw, { key: 'k1' }, created(1));
  const second = await run(mw, { key: 'k1' }, created(2));
  assert.equal(first.ran, true);
  assert.equal(second.ran, false);
  assert.deepEqual(second.res.body, { id: 1 });
  assert.equal(second.res.headers['Idempotent-Replayed'], 'true');
});

test('тот же ключ у другого пользователя — отдельная операция', async () => {
  const mw = createIdempotency({ pool: fakePool() }).middleware;
  await run(mw, { key: 'k1', user: 'u1' }, created(1));
  const other = await run(mw, { key: 'k1', user: 'u2' }, created(2));
  assert.equal(other.ran, true);
  assert.deepEqual(other.res.body, { id: 2 });
});

test('без заголовка запрос выполняется как раньше, каждый раз', async () => {
  const pool = fakePool();
  const mw = createIdempotency({ pool }).middleware;
  assert.equal((await run(mw, {}, created(1))).ran, true);
  assert.equal((await run(mw, {}, created(2))).ran, true);
  assert.equal(pool.rows.size, 0);
});

test('отказ не запоминается: после 409 тот же ключ выполняется заново', async () => {
  const mw = createIdempotency({ pool: fakePool() }).middleware;
  await run(mw, { key: 'k1' }, (req, res) => res.status(409).json({ code: 'version_conflict' }));
  const retry = await run(mw, { key: 'k1' }, created(1));
  assert.equal(retry.ran, true);
  assert.deepEqual(retry.res.body, { id: 1 });
});

test('пока первый запрос выполняется, второй с тем же ключом получает 409 и не запускается', async () => {
  const mw = createIdempotency({ pool: fakePool() }).middleware;
  let release;
  const slow = run(mw, { key: 'k1' }, (req, res) => { release = () => res.json({ id: 1 }); });
  await new Promise((r) => setImmediate(r));
  const dup = await run(mw, { key: 'k1' }, created(2));
  assert.equal(dup.ran, false);
  assert.equal(dup.res.statusCode, 409);
  assert.equal(dup.res.body.code, 'in_progress');
  release();
  await slow;
});

test('ключ, использованный для другого запроса, отклоняется', async () => {
  const mw = createIdempotency({ pool: fakePool() }).middleware;
  await run(mw, { key: 'k1' }, created(1));
  const other = await run(mw, { key: 'k1', method: 'PUT', path: '/api/requests/5' }, created(2));
  assert.equal(other.ran, false);
  assert.equal(other.res.statusCode, 422);
});

test('повторная загрузка с тем же ключом попадает в тот же файл хранилища', () => {
  assert.equal(uploadObjectName('u1', 'k1'), uploadObjectName('u1', 'k1'));
  assert.notEqual(uploadObjectName('u1', 'k1'), uploadObjectName('u2', 'k1'));
  assert.notEqual(uploadObjectName('u1', 'k1'), uploadObjectName('u1', 'k2'));
  assert.notEqual(uploadObjectName('u1', undefined), uploadObjectName('u1', undefined));
});

test('версия: совпадение с точностью до миллисекунды, без заголовка проверки нет', () => {
  const row = { updated_at: new Date('2026-12-15T10:00:00.123Z') };
  const expect = (v) => readExpectedVersion({ headers: v === undefined ? {} : { 'x-expected-updated-at': v } });
  assert.equal(isStale(expect('2026-12-15T10:00:00.123Z'), row), false);
  assert.equal(isStale(expect('2026-12-15T13:00:00.123+03:00'), row), false);
  assert.equal(isStale(expect('2026-12-15T10:00:00.122Z'), row), true);
  assert.equal(isStale(expect(undefined), row), false);
  assert.equal(expect('вчера'), false);
});

test('исполнитель: снятая с него заявка — 403, отменённая — 409, остальные роли не затронуты', () => {
  const canView = (u, r) => r.installer_id === u.id;
  const mine = { installer_id: 'i1', status: 'date_agreed' };
  const installer = { id: 'i1', role: 'installer' };
  assert.equal(executorProblem(installer, mine, canView), null);
  assert.equal(executorProblem(installer, { ...mine, installer_id: 'i2' }, canView).fail[0], 403);
  const cancelled = executorProblem(installer, { ...mine, status: 'cancelled' }, canView);
  assert.equal(cancelled.fail[0], 409);
  assert.equal(cancelled.fail[1].code, 'request_cancelled');
  assert.equal(executorProblem({ id: 'm', role: 'manager' }, { ...mine, status: 'cancelled' }, canView), null);
});

// === Сохранение заявки: обработчик PUT /api/requests/:id с подставной базой ===
const source = fs.readFileSync(`${__dirname}/server.js`, 'utf8');
function slice(from, endMark) {
  const start = source.indexOf(from);
  assert.ok(start >= 0, from);
  return source.slice(start, source.indexOf(endMark, start) + endMark.length);
}
async function saveRequest({ row, user, body, expected }) {
  const sql = [];
  let params = null;
  const db = { query: async (q, p) => { sql.push(q); if (/^UPDATE requests/.test(q)) params = p; return /^SELECT/.test(q) ? { rows: [row] } : { rows: [{ ...row, ...body, updated_at: new Date('2026-12-16T00:00:00Z') }] }; } };
  let handler;
  const context = vm.createContext({
    app: { put: (_p, ...h) => { handler = h[h.length - 1]; } }, auth: null, idem: null,
    withTx: async (fn) => fn(db),
    ...guard, ...require('./requestAccess'), isAllowedCity: () => true, normalizePhone: (v) => v,
    statusLabels: {}, typeLabels: {}, console: { error() {}, log() {} }, Object, JSON, Date,
    bridgeAutoSyncToDoorium: async () => {}, push: { dispatch() {} }, requestUpdateEvents: () => [],
  });
  vm.runInContext(slice('const sendFail = ', '\n};\n'), context);
  vm.runInContext(slice('const statusFlows = {', '\n}\n\n'), context);
  vm.runInContext(slice('function canViewRequest(', '\n}\n'), context);
  vm.runInContext(slice("app.put('/api/requests/:id'", '\n});\n'), context);
  const res = fakeRes();
  await handler({ params: { id: 'r1' }, body, user, headers: expected ? { 'x-expected-updated-at': expected } : {} }, res);
  return { res, params, saved: sql.some((q) => /^UPDATE requests/.test(q)), locked: /FOR UPDATE/.test(sql[0]) };
}
const base = { id: 'r1', type: 'installation', status: 'date_agreed', installer_id: 'i1', updated_at: new Date('2026-12-15T10:00:00.000Z') };
const installer = { id: 'i1', role: 'installer' };

test('заявка: устаревшая версия — 409 с актуальными данными, без записи', async () => {
  const out = await saveRequest({ row: base, user: installer, body: { status_comment: 'x' }, expected: '2026-12-15T09:00:00.000Z' });
  assert.equal(out.res.statusCode, 409);
  assert.equal(out.res.body.code, 'version_conflict');
  assert.equal(out.res.body.current.id, 'r1');
  assert.equal(out.saved, false);
  assert.equal(out.locked, true);
});

test('заявка: актуальная версия и запрос без заголовка сохраняются', async () => {
  const withHeader = await saveRequest({ row: base, user: installer, body: { status_comment: 'x' }, expected: '2026-12-15T10:00:00.000Z' });
  const legacy = await saveRequest({ row: base, user: installer, body: { status_comment: 'x' } });
  for (const out of [withHeader, legacy]) {
    assert.equal(out.res.statusCode, 200);
    assert.equal(out.saved, true);
    assert.ok(out.res.body.updated_at);
  }
});

test('заявка: переназначенная другому монтажнику — 403, отменённая — 409, без записи', async () => {
  const moved = await saveRequest({ row: { ...base, installer_id: 'i2' }, user: installer, body: { status_comment: 'x' } });
  assert.equal(moved.res.statusCode, 403);
  assert.equal(moved.saved, false);
  const cancelled = await saveRequest({ row: { ...base, status: 'cancelled' }, user: installer, body: { status_comment: 'x' } });
  assert.equal(cancelled.res.statusCode, 409);
  assert.equal(cancelled.res.body.code, 'request_cancelled');
  assert.equal(cancelled.saved, false);
});

test('заявка: статус, недопустимый из текущего, — 409, без записи', async () => {
  const out = await saveRequest({ row: { ...base, status: 'closed' }, user: installer, body: { status: 'installer_assigned' } });
  assert.equal(out.res.statusCode, 409);
  assert.equal(out.res.body.code, 'status_conflict');
  assert.equal(out.saved, false);
});

test('вложения: устаревший список исполнителя не стирает чужие файлы и не дублирует свои', () => {
  const onServer = [{ url: 'a' }, { url: 'partner-file' }];
  assert.deepEqual(mergePhotos(onServer, [{ url: 'a' }, { url: 'mine' }, { url: 'mine' }]).map((p) => p.url), ['a', 'partner-file', 'mine']);
  assert.deepEqual(mergePhotos(null, [{ url: 'mine' }]).map((p) => p.url), ['mine']);
});

test('заявка: замерщик добавляет отчёт — скрытые от него файлы монтажа остаются, дублей нет', async () => {
  const stored = [{ url: 'plan', stage: 'partner' }, { url: 'm1', stage: 'measurement' }, { url: 'i1', stage: 'installation' }];
  const row = { id: 'r1', type: 'measurement', status: 'date_agreed', measurer_id: 'me', partner_id: 'p1', photos: stored, updated_at: new Date('2026-12-15T10:00:00.000Z') };
  // телефон прислал то, что видел (без файла монтажа), плюс новый отчёт
  const out = await saveRequest({ row, user: { id: 'me', role: 'measurer' }, body: { photos: [{ url: 'plan' }, { url: 'm1' }, { url: 'report', stage: 'installation' }, { url: 'report' }] } });
  assert.equal(out.res.statusCode, 200);
  const saved = JSON.parse(out.params[0]);
  assert.deepEqual(saved.map((p) => p.url), ['plan', 'm1', 'i1', 'report']);
  assert.deepEqual(saved[3], { url: 'report', stage: 'measurement', source: 'measurer', uploaded_by: 'me' });
});

test('заявка: монтажник не может изменить стоимость работ', async () => {
  const out = await saveRequest({ row: base, user: installer, body: { amount: 10 } });
  assert.equal(out.res.statusCode, 403);
  assert.equal(out.saved, false);
});

test('заявка: отказ монтажнику не раскрывает партнёра и стоимость в актуальных данных', async () => {
  const out = await saveRequest({ row: { ...base, partner_id: 'p1', partner_name: 'Салон', amount: 12000 }, user: installer, body: { status_comment: 'x' }, expected: '2026-12-15T09:00:00.000Z' });
  assert.equal(out.res.statusCode, 409);
  assert.equal('partner_id' in out.res.body.current, false);
  assert.equal('partner_name' in out.res.body.current, false);
  assert.equal('amount' in out.res.body.current, false);
  assert.equal(out.saved, false);
});

// Настоящий обработчик POST и idem. Подменяем только хранилище и доставку.
function commentEndpoint(dispatchError = false) {
  const pool = fakePool();
  const idem = createIdempotency({ pool }).middleware;
  const calls = [];
  const current = { ...base, partner_id: 'shop', number: 'REQ-8' };
  let handler;
  let commitFails = false;
  const db = {
    async query(sql, params) {
      if (sql.startsWith('SELECT') && sql.endsWith('FOR SHARE')) return { rows: [current] };
      if (sql.startsWith('INSERT INTO request_comments')) {
        calls.push('insert');
        return { rows: [{ id: 'c1', request_id: params[0], author_id: params[1], stage: params[4], text: params[5] }] };
      }
      throw new Error('unexpected sql: ' + sql);
    },
  };
  const context = vm.createContext({
    app: { post(_path, _auth, middleware, fn) { assert.equal(middleware, idem); handler = fn; } },
    auth: null, idem, ...guard, ...require('./requestAccess'), ...require('./requestEvents'),
    async withTx(fn) {
      const result = await fn(db);
      if (commitFails) throw new Error('rollback');
      if (!result.fail) calls.push('commit');
      return result;
    },
    commentsBridge: { kick() { assert.equal(calls.at(-1), 'commit'); } },
    push: {
      dispatch(events) {
        calls.push(events);
        if (dispatchError) throw new Error('dispatch');
      },
    },
    console: { error() {} },
  });
  vm.runInContext(slice('const sendFail = ', '\n};\n'), context);
  vm.runInContext(slice('async function loadRequestForComment(', '\n}\n'), context);
  vm.runInContext(slice('function canViewRequest(', '\n}\n'), context);
  vm.runInContext(slice("app.post('/api/requests/:id/comments'", '\n});\n'), context);
  function post(body, failCommit = false) {
    commitFails = failCommit;
    return run(idem, { key: 'comment1', path: '/api/requests/r1/comments', user: installer.id }, (req, res) => {
      Object.assign(req, { params: { id: 'r1' }, user: installer, body });
      return handler(req, res);
    });
  }
  return { post, calls };
}

test('комментарий: только после COMMIT, повтор с тем же ключом не дублирует комментарий и пуш', async () => {
  const { post, calls } = commentEndpoint();
  const body = { text: ' Сообщение ', stage: 'general', author_id: 'shop' };
  const first = await post(body);
  const replay = await post(body);
  assert.equal(first.res.statusCode, 200);
  assert.equal(first.res.body.text, 'Сообщение');
  assert.equal(replay.res.headers['Idempotent-Replayed'], 'true');
  assert.equal(replay.ran, false);
  assert.deepEqual(calls.slice(0, 2), ['insert', 'commit']);
  assert.equal(calls.length, 3);
  const events = calls[2];
  assert.equal(events[0].event, 'comment_created');
  assert.equal(events[0].userId, 'shop');
  assert.equal(events[0].comment_id, 'c1');
  assert.equal(events[0].comment_stage, 'installation');
  assert.equal(events.some(e => e.userId === installer.id), false);
});

test('комментарий: нет пушей после отказа по правам, пустого текста или отката', async () => {
  const { post, calls } = commentEndpoint();
  assert.equal((await post({ text: '   ' })).res.statusCode, 400);
  assert.equal((await post({ text: 'Сообщение', stage: 'measurement' })).res.statusCode, 403);
  assert.deepEqual(calls, []);
  assert.equal((await post({ text: 'Сообщение' }, true)).res.statusCode, 500);
  assert.deepEqual(calls, ['insert']);
});

test('комментарий: сбой запуска рассылки не ломает ответ и защиту от повторной записи', async () => {
  const { post, calls } = commentEndpoint(true);
  const body = { text: 'Сохранено' };
  assert.equal((await post(body)).res.statusCode, 200);
  const again = await post(body);
  assert.equal(again.ran, false);
  assert.equal(again.res.body.text, 'Сохранено');
  assert.equal(calls.length, 3);
});

// Настоящий POST /api/requests с idem: без сетевых запросов и рабочего сервера.
function installationEndpoint({ actor = 'p1', parentPartner = 'p1', dispatchError = false } = {}) {
  const keys = fakePool();
  const calls = [];
  const newRow = { id: 'new-installation', number: 'REQ-9', type: 'installation', partner_id: actor, photos: [] };
  const pool = { async query(sql, params) {
    if (sql.includes('idempotency_keys')) return keys.query(sql, params);
    if (sql.includes('COALESCE(MAX')) return { rows: [{ count: 8 }] };
    if (sql.startsWith('INSERT INTO requests ')) { calls.push('insert'); return { rows: [{ ...newRow }] }; }
    if (sql.includes('INSERT INTO request_comments')) return { rows: [] };
    if (sql.startsWith('SELECT type, photos, partner_id')) return { rows: [{ type: 'measurement', partner_id: parentPartner, photos: [] }] };
    throw new Error('unexpected sql: ' + sql);
  } };
  const idem = createIdempotency({ pool }).middleware;
  let handler;
  const context = vm.createContext({
    app: { post(path, auth, middleware, fn) { assert.equal(middleware, idem); handler = fn; } },
    auth: null, idem, pool, normalizePhone: v => v, isAllowedCity: () => true,
    ...require('./requestAccess'), ...require('./requestEvents'),
    push: { dispatch(events) { calls.push(events); if (dispatchError) throw new Error('push'); } },
    console: { error() {} },
  });
  vm.runInContext(slice("app.post('/api/requests',", '\n});\n'), context);
  const post = () => run(idem, { key: 'installation-from-measurement', user: actor }, (req, res) => {
    req.user = { id: actor, role: 'partner' };
    req.body = { type: 'installation', parent_request_id: 'original-measurement', photos: [] };
    return handler(req, res);
  });
  return { post, calls };
}

test('монтаж из замера: партнёр-автор получает пуш, повторная синхронизация не создаёт заявку и уведомления', async () => {
  const { post, calls } = installationEndpoint();
  const first = await post();
  const replay = await post();
  assert.equal(first.res.statusCode, 200);
  assert.equal(replay.ran, false);
  assert.equal(replay.res.headers['Idempotent-Replayed'], 'true');
  assert.equal(calls.filter(c => c === 'insert').length, 1);
  const sends = calls.filter(Array.isArray);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].find(e => e.userId === 'p1').event, 'measurement_to_installation');
  assert.equal(sends[0].find(e => e.userId === 'p1').request_id, 'new-installation');
  assert.equal(sends[0].find(e => e.userId === 'p1').request_number, 'REQ-9');
  assert.deepEqual(sends[0].find(e => e.roles).roles, ['admin', 'manager']);
});

test('монтаж: получатель — партнёр исходного замера, а не автор новой заявки', async () => {
  const { post, calls } = installationEndpoint({ actor: 'other' });
  assert.equal((await post()).res.statusCode, 200);
  const events = calls.find(Array.isArray);
  assert.equal(events.find(e => e.userId).userId, 'p1');
  assert.equal(events.some(e => e.userId === 'other'), false);
});

test('монтаж: сбой запуска пуша не ломает сохранение и защиту от повторов', async () => {
  const { post, calls } = installationEndpoint({ dispatchError: true });
  assert.equal((await post()).res.statusCode, 200);
  assert.equal((await post()).ran, false);
  assert.equal(calls.filter(c => c === 'insert').length, 1);
  assert.equal(calls.filter(Array.isArray).length, 1);
});
