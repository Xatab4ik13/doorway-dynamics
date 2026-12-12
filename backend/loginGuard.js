// Защита входа: блокировка подбора ПИН-кода и внутренний ключ для служебных вызовов бота.
const crypto = require('crypto');

const MAX_WRONG_PINS = 5;
const LOCK_MS = 15 * 60 * 1000;

function createPinGuard(now = () => Date.now()) {
  const wrong = new Map(); // phone -> { count, until }
  return {
    // true — вход по ПИН-коду для этого телефона временно закрыт
    isLocked(phone) {
      const e = wrong.get(phone);
      if (!e) return false;
      if (e.until <= now()) { wrong.delete(phone); return false; }
      return e.count >= MAX_WRONG_PINS;
    },
    fail(phone) {
      const e = wrong.get(phone);
      const count = e && e.until > now() ? e.count + 1 : 1;
      wrong.set(phone, { count, until: now() + LOCK_MS });
    },
    success(phone) { wrong.delete(phone); },
  };
}

// Ключ, который знают только процессы с тем же .env (сервер и бот)
function internalKey() {
  return crypto.createHmac('sha256', String(process.env.JWT_SECRET || '')).update('primedoor-internal').digest('hex');
}

function isInternalCall(req) {
  const got = String((req.headers && req.headers['x-internal-key']) || '');
  const want = internalKey();
  if (!process.env.JWT_SECRET || got.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

module.exports = { createPinGuard, internalKey, isInternalCall, MAX_WRONG_PINS, LOCK_MS };
