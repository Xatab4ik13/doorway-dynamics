const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = 'test-secret';
const { isValidPassword, generatePassword, samePassword, passwordStamp } = require('./passwords');

test('пароль — ровно 8 цифр', () => {
  assert.equal(isValidPassword('48205917'), true);
  assert.equal(isValidPassword('1234'), false);
  assert.equal(isValidPassword('4820591'), false);
  assert.equal(isValidPassword('482059170'), false);
  assert.equal(isValidPassword('4820591a'), false);
  assert.equal(isValidPassword(48205917), false);
});

test('простые пароли не принимаются', () => {
  for (const p of ['00000000', '11111111', '12345678', '87654321', '01234567', '12341234']) {
    assert.equal(isValidPassword(p), false, p);
  }
});

test('выданный пароль всегда проходит проверку', () => {
  for (let i = 0; i < 2000; i++) assert.equal(isValidPassword(generatePassword()), true);
});

test('пустой или отсутствующий пароль не подходит ни к чему', () => {
  assert.equal(samePassword('48205917', '48205917'), true);
  assert.equal(samePassword('48205917', '48205918'), false);
  assert.equal(samePassword(null, ''), false);
  assert.equal(samePassword('', ''), false);
  assert.equal(samePassword(null, null), false);
});

test('после смены пароля отпечаток входа другой', () => {
  assert.equal(passwordStamp('48205917'), passwordStamp('48205917'));
  assert.notEqual(passwordStamp('48205917'), passwordStamp('48205918'));
  assert.notEqual(passwordStamp('1234'), passwordStamp(null));
});
