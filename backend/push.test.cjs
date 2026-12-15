const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPush, classify, validateDevice, buildWebPayload, buildApnsPayload, buildFcmMessage } = require('./push');

const msg = { event: 'installation_assigned', title: 'Новый монтаж', body: 'Ходынский б-р, 4 · 17 декабря', url: '/installer?highlight=r1', request_id: 'r1', request_number: 'REQ-1842' };
const data = { event: 'installation_assigned', role: 'installer', request_id: 'r1', request_number: 'REQ-1842' };

test('одно сообщение адаптируется под Web Push, APNs и FCM', () => {
  assert.deepEqual(buildWebPayload(msg, 'installer'), { title: msg.title, body: msg.body, url: msg.url, data });
  assert.deepEqual(buildApnsPayload(msg, 'installer'), { aps: { alert: { title: msg.title, body: msg.body }, sound: 'default' }, ...data });
  assert.deepEqual(buildFcmMessage(msg, 'installer', 'tok').message, { token: 'tok', notification: { title: msg.title, body: msg.body }, data, android: { priority: 'HIGH' } });
});

test('ответы служб доставки: недействительный токен, временная ошибка, отказ', () => {
  assert.equal(classify('web', 201), 'ok');
  assert.equal(classify('web', 410), 'invalid');
  assert.equal(classify('ios', 400, 'BadDeviceToken'), 'invalid');
  assert.equal(classify('ios', 410, 'Unregistered'), 'invalid');
  assert.equal(classify('android', 404, 'UNREGISTERED'), 'invalid');
  assert.equal(classify('android', 503), 'retry');
  assert.equal(classify('ios', 0, 'timeout'), 'retry');
  assert.equal(classify('ios', 429), 'retry');
  assert.equal(classify('ios', 400, 'BadTopic'), 'failed');
  assert.equal(classify('android', 400, 'INVALID_ARGUMENT'), 'failed');
});

test('данные устройства проверяются', () => {
  const ok = { platform: 'ios', push_token: 'T', device_id: 'D' };
  assert.deepEqual(validateDevice(ok).device, { platform: 'ios', push_token: 'T', device_id: 'D', environment: 'production', app_id: 'ru.primedoor.field' });
  assert.ok(validateDevice({ ...ok, platform: 'windows' }).error);
  assert.ok(validateDevice({ ...ok, push_token: '' }).error);
  assert.ok(validateDevice({ ...ok, device_id: undefined }).error);
  assert.ok(validateDevice({ ...ok, environment: 'test' }).error);
});

// Поддельная база: пользователи, веб-подписки, устройства и журнал
function fakeDb({ users, subs = [], devices = [] }) {
  const db = { users, subs, devices, log: [] };
  db.pool = {
    async query(sql, params) {
      if (sql.includes('FROM users WHERE id::text')) return { rows: db.users.filter((u) => params[0].includes(u.id) && u.active).map(({ id, role }) => ({ id, role })) };
      if (sql.includes('FROM users WHERE role')) return { rows: db.users.filter((u) => params[0].includes(u.role) && u.active).map(({ id, role }) => ({ id, role })) };
      if (sql.includes('FROM push_subscriptions WHERE user_id')) return { rows: db.subs.filter((s) => s.user_id === params[0]) };
      if (sql.includes('FROM push_devices WHERE user_id')) return { rows: db.devices.filter((d) => d.user_id === params[0] && d.active) };
      if (sql.startsWith('INSERT INTO push_log')) { db.log.push({ user_id: params[0], channel: params[1], status: params[5], attempts: params[6] }); return { rows: [] }; }
      if (sql.startsWith('DELETE FROM push_subscriptions')) { db.subs = db.subs.filter((s) => s.endpoint !== params[0]); return { rows: [] }; }
      if (sql.startsWith('UPDATE push_devices SET active = false')) { db.devices.forEach((d) => { if (d.id === params[0]) d.active = false; }); return { rows: [] }; }
      throw new Error('unexpected sql: ' + sql);
    },
  };
  return db;
}
const env = { VAPID_PUBLIC_KEY: 'p', VAPID_PRIVATE_KEY: 'k', APNS_KEY_FILE: '/k.p8', APNS_KEY_ID: 'KID', APNS_TEAM_ID: 'TEAM' };
const TEST_EC_KEY = require('node:crypto').generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const make = (db, { web = async () => {}, apns = async () => ({ status: 200 }) } = {}) =>
  createPush({ pool: db.pool, webpush: { sendNotification: web }, env, apns, wait: async () => {}, readFile: () => TEST_EC_KEY });

test('заблокированному сотруднику уведомление не отправляется', async () => {
  const db = fakeDb({ users: [{ id: 'u1', role: 'installer', active: false }], subs: [{ user_id: 'u1', endpoint: 'e1' }] });
  let sent = 0;
  const results = await make(db, { web: async () => { sent += 1; } }).sendToUsers(['u1'], msg);
  assert.equal(sent, 0);
  assert.deepEqual(results, []);
});

test('уведомление уходит на все устройства сотрудника и попадает в журнал', async () => {
  const db = fakeDb({
    users: [{ id: 'u1', role: 'installer', active: true }],
    subs: [{ user_id: 'u1', endpoint: 'e1' }],
    devices: [{ id: 'd1', user_id: 'u1', platform: 'ios', push_token: 'aa', environment: 'sandbox', app_id: 'ru.primedoor.field', active: true }],
  });
  const calls = [];
  const results = await make(db, { apns: async (r) => { calls.push(r); return { status: 200 }; } }).sendToUsers(['u1'], msg);
  assert.deepEqual(results.map((r) => `${r.channel}:${r.status}`), ['web:sent', 'ios:sent']);
  assert.equal(calls[0].host, 'api.sandbox.push.apple.com');
  assert.equal(calls[0].topic, 'ru.primedoor.field');
  assert.deepEqual(db.log.map((l) => `${l.channel}:${l.status}`), ['web:sent', 'ios:sent']);
});

test('временная ошибка повторяется, затем доставка проходит', async () => {
  const db = fakeDb({ users: [{ id: 'u1', role: 'installer', active: true }], devices: [{ id: 'd1', user_id: 'u1', platform: 'ios', push_token: 'aa', environment: 'production', app_id: 'x', active: true }] });
  let n = 0;
  const results = await make(db, { apns: async () => (++n < 3 ? { status: 503 } : { status: 200 }) }).sendToUsers(['u1'], msg);
  assert.equal(results[0].status, 'sent');
  assert.equal(results[0].attempts, 3);
});

test('недействительный токен отключается и больше не используется', async () => {
  const db = fakeDb({
    users: [{ id: 'u1', role: 'installer', active: true }],
    subs: [{ user_id: 'u1', endpoint: 'e1' }],
    devices: [{ id: 'd1', user_id: 'u1', platform: 'ios', push_token: 'aa', environment: 'production', app_id: 'x', active: true }],
  });
  const push = make(db, {
    web: async () => { const e = new Error('gone'); e.statusCode = 410; throw e; },
    apns: async () => ({ status: 400, reason: 'BadDeviceToken' }),
  });
  const results = await push.sendToUsers(['u1'], msg);
  assert.deepEqual(results.map((r) => r.status), ['invalid', 'invalid']);
  assert.equal(db.subs.length, 0);
  assert.equal(db.devices[0].active, false);
  assert.deepEqual((await push.sendToUsers(['u1'], msg)).map((r) => r.status), ['no_devices']);
});

test('сбой доставки не выбрасывает ошибку наружу', async () => {
  const db = fakeDb({ users: [{ id: 'u1', role: 'installer', active: true }], subs: [{ user_id: 'u1', endpoint: 'e1' }] });
  const results = await make(db, { web: async () => { throw new Error('network down'); } }).sendToUsers(['u1'], msg);
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].attempts, 3);
});
