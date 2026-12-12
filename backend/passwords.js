// Пароли сотрудников для входа по телефону: 8 цифр вместо ПИН-кода из 4.
const crypto = require('crypto');

const PASSWORD_LENGTH = 8;
const DIGITS = '0123456789012345678';

// Простые пароли, которые пробуют первыми: одна цифра, подряд идущие, повтор половины
function isWeakPassword(p) {
  if (/^(\d)\1+$/.test(p)) return true;
  if (DIGITS.includes(p) || DIGITS.includes(p.split('').reverse().join(''))) return true;
  return p.slice(0, 4) === p.slice(4);
}

function isValidPassword(p) {
  return typeof p === 'string' && new RegExp(`^\\d{${PASSWORD_LENGTH}}$`).test(p) && !isWeakPassword(p);
}

const PASSWORD_RULE = `Пароль — ${PASSWORD_LENGTH} цифр, не подряд и не одинаковые`;

function generatePassword() {
  for (;;) {
    const p = String(crypto.randomInt(0, 10 ** PASSWORD_LENGTH)).padStart(PASSWORD_LENGTH, '0');
    if (!isWeakPassword(p)) return p;
  }
}

// Сравнение без утечки по времени; пустой сохранённый пароль не подходит никогда
function samePassword(stored, given) {
  if (typeof stored !== 'string' || typeof given !== 'string' || !stored || !given) return false;
  const a = crypto.createHash('sha256').update(stored).digest();
  const b = crypto.createHash('sha256').update(given).digest();
  return crypto.timingSafeEqual(a, b);
}

// Отпечаток пароля внутри выданного входа: сменили пароль — старые входы и «запомненные устройства» перестают работать
function passwordStamp(stored) {
  return crypto.createHmac('sha256', String(process.env.JWT_SECRET || '')).update('pw:' + (stored || '')).digest('hex').slice(0, 16);
}

module.exports = { PASSWORD_LENGTH, PASSWORD_RULE, isWeakPassword, isValidPassword, generatePassword, samePassword, passwordStamp };
