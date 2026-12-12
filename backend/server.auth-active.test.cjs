const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(`${__dirname}/server.js`, 'utf8');
const start = source.indexOf('const activeCache = new Map()');
const code = source.slice(start, source.indexOf('\n};\n', source.indexOf('const auth = async', start)) + 4) + '\nresult.auth = auth;';

async function call(rows) {
  const result = {};
  const context = vm.createContext({
    result, Map, Date, console: { error() {} },
    process: { env: { JWT_SECRET: 's' } },
    jwt: { verify: (t) => { if (t !== 'good') throw new Error('bad'); return { id: 'u1', role: 'partner' }; } },
    pool: { query: async () => ({ rows }) },
  });
  vm.runInContext(code, context);
  let status = 200, passed = false;
  const res = { status(c) { status = c; return this; }, json() {} };
  await result.auth({ headers: { authorization: 'Bearer good' } }, res, () => { passed = true; });
  return { status, passed };
}

test('активный сотрудник проходит', async () => {
  assert.deepEqual(await call([{ active: true }]), { status: 200, passed: true });
});
test('отключённый аккаунт теряет доступ с действующим входом', async () => {
  assert.deepEqual(await call([{ active: false }]), { status: 401, passed: false });
});
test('удалённый аккаунт теряет доступ', async () => {
  assert.deepEqual(await call([]), { status: 401, passed: false });
});
