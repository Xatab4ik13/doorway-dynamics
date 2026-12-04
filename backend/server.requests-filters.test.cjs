const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(`${__dirname}/server.js`, 'utf8');

// Запускаем обработчик GET /api/requests с подставной базой и смотрим, какой SQL он строит
async function runList(query, role = 'admin') {
  const start = source.indexOf("app.get('/api/requests', auth,");
  assert.ok(start >= 0);
  const code = source.slice(start, source.indexOf('\n});\n', start) + 5);
  let handler;
  const calls = [];
  const pool = { query: async (sql, params) => { calls.push({ sql, params }); return { rows: [{ total: 0 }] }; } };
  const context = vm.createContext({
    app: { get: (_p, ...h) => { handler = h[h.length - 1]; } },
    auth: null, pool, console: { error() {} },
    dateFilterExpr: (c) => `${c}::date`,
  });
  vm.runInContext(code, context);
  const res = { json() {}, status() { return this; } };
  await handler({ query, user: { id: 'u1', role } }, res);
  return calls[0];
}

test('календарь: загружается только запрошенный период дат', async () => {
  const { sql, params } = await runList({ scheduled: '1', scheduled_from: '2026-11-01', scheduled_to: '2027-01-31' });
  assert.match(sql, /agreed_date IS NOT NULL/);
  assert.match(sql, /agreed_date::date >= \$1::date/);
  assert.match(sql, /agreed_date::date <= \$2::date/);
  assert.deepEqual(Array.from(params), ['2026-11-01', '2027-01-31']);
});

test('календарь: мусор вместо даты в период не попадает', async () => {
  const { sql, params } = await runList({ scheduled: '1', scheduled_from: "1'; DROP TABLE requests;--" });
  assert.doesNotMatch(sql, /agreed_date::date >=/);
  assert.equal(params.length, 0);
});

test('незакрытые заказы: только монтаж и рекламации, без ожидания, отказа, отмены и закрытых', async () => {
  const { sql } = await runList({ quick: 'overdue', limit: '1000' });
  assert.match(sql, /type IN \('installation','reclamation'\)/);
  assert.match(sql, /status NOT IN \('closed','cancelled','pending','client_refused'\)/);
  assert.match(sql, /COALESCE\(agreed_date::timestamptz, created_at\) < now\(\) - interval '4 days'/);
});

test('монтажник и при фильтре периода видит только свои заявки', async () => {
  const { sql, params } = await runList({ scheduled: '1', scheduled_from: '2026-12-01' }, 'installer');
  assert.match(sql, /installer_id = \$1 OR installer_2_id = \$1/);
  assert.deepEqual(Array.from(params), ['u1', '2026-12-01']);
});
