const { test } = require('node:test');
const assert = require('node:assert/strict');
const { requestForRole, stampPhotos, commentVisible, commentForRole, commentStage } = require('./requestAccess');
const { requestUpdateEvents } = require('./requestEvents');
const { createIdempotency } = require('./syncGuard');

const row = {
  id: 'r1', number: 'REQ-1', type: 'installation', client_name: 'Иван', client_address: 'Москва',
  partner_id: 'p1', partner_name: 'Салон дверей', partner_phone: '+79990000000', measurer_id: 'me', installer_id: 'in',
  photos: [
    { url: 'plan', stage: 'partner', source: 'partner', uploaded_by: 'p1' },
    { url: 'm1', stage: 'measurement' },
    { url: 'i1', stage: 'installation' },
    { url: 'old' }, // без этапа: в заявке на монтаж считается файлом монтажа
  ],
};

test('монтажник не получает имя, телефон и идентификатор партнёра', () => {
  const out = requestForRole({ id: 'in', role: 'installer' }, row);
  for (const k of ['partner_id', 'partner_name', 'partner_phone']) assert.equal(k in out, false);
  assert.equal(JSON.stringify(out).includes('p1'), false);
  assert.equal(JSON.stringify(out).includes('Салон'), false);
  assert.equal(out.photos.length, 4);
});

test('стоимость работ из CRM закрыта только для монтажников', () => {
  for (const amount of [0, '34450.75', 9670, null]) {
    for (const type of ['installation', 'reclamation']) {
      const request = { ...row, amount, type, status: 'closed' };
      const result = requestForRole({ id: 'in', role: 'installer' }, request);
      assert.equal('amount' in result, false);
      assert.equal(request.amount, amount);
      for (const role of ['partner', 'manager', 'admin', 'measurer']) {
        assert.equal(requestForRole({ role }, request).amount, amount);
      }
    }
  }
});

async function replay(method, path, response, role = 'installer') {
  const pool = {
    async query(sql) {
      if (sql.startsWith('INSERT')) return { rows: [] };
      assert.match(sql, /^SELECT method/);
      return { rows: [{ method, path, status_code: 200, response }] };
    },
  };
  const req = { user: { id: 'in', role }, method, path, headers: { 'idempotency-key': 'old-key' } };
  const res = {
    set(k, v) { this[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; },
  };
  await createIdempotency({ pool }).middleware(req, res, () => assert.fail('повторная запись'));
  assert.equal(res['Idempotent-Replayed'], 'true');
  assert.equal(res.statusCode, 200);
  return res.body;
}

test('старый ответ создания или обновления заявки учитывает текущие права при повторе', async () => {
  const saved = { ...row, amount: '44155.00' };
  for (const [method, path] of [['POST', '/api/requests'], ['PUT', '/api/requests/r1'], ['PUT', '/API/requests/r1/']]) {
    const response = await replay(method, path, saved);
    assert.equal('amount' in response, false);
    assert.equal('partner_id' in response, false);
    assert.equal(response.id, row.id);
    assert.equal((await replay(method, path, saved, 'partner')).amount, saved.amount);
  }
  assert.equal(saved.amount, '44155.00');
  assert.equal(saved.partner_id, row.partner_id);
});

test('при повторе ответ сметы, комментария, загрузки или удаления сохраняется без изменений', async () => {
  const saved = { id: 'r1', amount: 8400, photos: row.photos };
  for (const [method, path] of [
    ['POST', '/api/estimates'], ['PUT', '/api/estimates/e1'], ['POST', '/api/requests/r1/comments'],
    ['PUT', '/api/comments/c1'], ['POST', '/api/upload'], ['DELETE', '/api/requests/r1'],
  ]) {
    assert.equal(await replay(method, path, saved), saved);
  }
});

test('замерщик видит название партнёра без телефона, файлы партнёра и замера, но не монтажа', () => {
  const out = requestForRole({ id: 'me', role: 'measurer' }, row);
  assert.equal(out.partner_name, 'Салон дверей');
  assert.equal('partner_phone' in out, false);
  assert.deepEqual(out.photos.map((p) => p.url), ['plan', 'm1']);
  assert.equal('uploaded_by' in out.photos[0], false);
});

test('администратор, менеджер и партнёр получают заявку целиком', () => {
  assert.equal(requestForRole({ id: 'a', role: 'admin' }, row), row);
  assert.equal(requestForRole({ id: 'p1', role: 'partner' }, row).photos.length, 4);
});

test('файлы партнёра сохраняются с этапом partner при любом типе заявки, источник берётся из роли', () => {
  const partner = { id: 'p1', role: 'partner' };
  for (const stage of ['measurement', 'installation', undefined]) {
    assert.deepEqual(stampPhotos(partner, [], [{ url: 'a', stage, source: 'admin', uploaded_by: 'x' }]),
      [{ url: 'a', stage: 'partner', source: 'partner', uploaded_by: 'p1' }]);
  }
  assert.equal(stampPhotos({ id: 'in', role: 'installer' }, [], [{ url: 'a', stage: 'partner' }])[0].stage, 'installation');
  // администратор сам выбирает этап, источник — administrator
  assert.deepEqual(stampPhotos({ id: 'a', role: 'admin' }, [], [{ url: 'a', stage: 'measurement' }])[0], { url: 'a', stage: 'measurement', source: 'admin', uploaded_by: 'a' });
});

test('у уже сохранённого файла источник не подменяется', () => {
  const stored = [{ url: 'a', stage: 'partner', source: 'partner', uploaded_by: 'p1' }];
  const out = stampPhotos({ id: 'a', role: 'admin' }, stored, [{ url: 'a', stage: 'partner', source: 'admin' }, { url: 'a' }]);
  assert.deepEqual(out, [{ url: 'a', stage: 'partner', source: 'partner', uploaded_by: 'p1' }]);
});

test('замерщик читает комментарии этапа замера, монтажник — все, но без имени партнёра', () => {
  const c = (stage) => ({ stage });
  assert.equal(commentVisible('measurer', c('measurement'), 'installation'), true);
  assert.equal(commentVisible('measurer', c('installation'), 'installation'), false);
  assert.equal(commentVisible('measurer', c('general'), 'installation'), false);
  assert.equal(commentVisible('measurer', c('general'), 'measurement'), true);
  assert.equal(commentVisible('installer', c('measurement'), 'installation'), true);
  const fromPartner = { author_id: 'p1', author_name: 'Салон дверей', author_role: 'partner', text: 't' };
  assert.deepEqual(commentForRole('installer', fromPartner), { author_id: null, author_name: 'Партнёр', author_role: 'partner', text: 't' });
  assert.equal(commentForRole('measurer', fromPartner), fromPartner);
});

test('запись комментария: замерщик — только в замер, монтажник — только в монтаж', () => {
  assert.equal(commentStage('measurer', 'measurement'), 'measurement');
  assert.equal(commentStage('measurer', undefined), 'measurement');
  assert.equal(commentStage('measurer', 'installation'), null);
  assert.equal(commentStage('installer', 'general'), 'installation');
  assert.equal(commentStage('installer', 'measurement'), null);
  assert.equal(commentStage('manager', 'measurement'), 'measurement');
  assert.equal(commentStage('partner', 'bogus'), 'general');
  assert.equal(commentStage('installer', undefined, 'measurement'), null); // правка чужого этапа
});

test('в уведомлениях монтажнику нет данных партнёра', () => {
  const before = { ...row, installer_id: null, agreed_date: null, status: 'new' };
  const after = { ...row, agreed_date: '2026-12-20T09:00:00Z', status: 'installer_assigned' };
  const mine = requestUpdateEvents(before, after, 'manager').filter((e) => e.userId === 'in');
  assert.equal(mine.length, 1);
  const text = JSON.stringify(mine);
  assert.equal(text.includes('Салон'), false);
  assert.equal(text.includes('p1'), false);
  assert.equal(text.includes('+7999'), false);
});

test('server.js запускается: в файле нет синтаксических ошибок', () => {
  const { execFileSync } = require('node:child_process');
  execFileSync(process.execPath, ['--check', `${__dirname}/server.js`]);
});
