// Защита офлайн-синхронизации: повтор запроса по Idempotency-Key, версия записи
// по X-Expected-Updated-At и проверка, что исполнитель всё ещё вправе менять заявку.
const crypto = require('crypto');
const { requestForRole } = require('./requestAccess');

const KEY_MAX = 200;
const TAKEOVER_MINUTES = 5; // незавершённый ключ старше этого считается брошенным (сервер упал посреди запроса)
const KEEP_DAYS = 30;

function createIdempotency({ pool, log = console }) {
  async function ensureTable() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS idempotency_keys (
        user_id TEXT NOT NULL,
        key TEXT NOT NULL,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        status_code INTEGER,
        response JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, key)
      )
    `);
  }

  async function cleanup() {
    await pool.query(`DELETE FROM idempotency_keys WHERE created_at < NOW() - INTERVAL '${KEEP_DAYS} days'`);
  }

  // Ставится после auth. Запрос без заголовка проходит как раньше.
  async function middleware(req, res, next) {
    const raw = req.headers['idempotency-key'];
    if (raw == null || raw === '') return next();
    const key = String(raw).trim();
    if (!key || key.length > KEY_MAX) {
      return res.status(400).json({ error: 'Некорректный Idempotency-Key', code: 'bad_idempotency_key' });
    }
    const userId = String(req.user.id);
    const method = req.method;
    const path = req.path;
    try {
      const claim = await pool.query(
        `INSERT INTO idempotency_keys (user_id, key, method, path) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, key) DO NOTHING RETURNING key`,
        [userId, key, method, path]
      );
      if (!claim.rows.length) {
        const { rows } = await pool.query(
          'SELECT method, path, status_code, response FROM idempotency_keys WHERE user_id = $1 AND key = $2',
          [userId, key]
        );
        const prev = rows[0];
        if (prev && (prev.method !== method || prev.path !== path)) {
          return res.status(422).json({ error: 'Этот Idempotency-Key уже использован для другого запроса', code: 'idempotency_key_reused' });
        }
        if (prev && prev.status_code != null) {
          // Ответ мог быть сохранён до изменения прав. Повтор не проходит через обработчик заявки.
          const isRequest = (method === 'POST' && /^\/api\/requests\/?$/i.test(path)) ||
            (method === 'PUT' && /^\/api\/requests\/[^/]+\/?$/i.test(path));
          const body = prev.response;
          const result = isRequest && body && typeof body === 'object' && !Array.isArray(body)
            ? requestForRole(req.user, body)
            : body;
          res.set('Idempotent-Replayed', 'true');
          return res.status(prev.status_code).json(result);
        }
        const takeover = prev ? await pool.query(
          `UPDATE idempotency_keys SET created_at = NOW()
           WHERE user_id = $1 AND key = $2 AND status_code IS NULL
             AND created_at < NOW() - INTERVAL '${TAKEOVER_MINUTES} minutes' RETURNING key`,
          [userId, key]
        ) : { rows: [] };
        if (!takeover.rows.length) {
          res.set('Retry-After', '5');
          return res.status(409).json({ error: 'Запрос с этим ключом ещё выполняется, повторите позже', code: 'in_progress' });
        }
      }
    } catch (err) {
      log.error('Idempotency error:', err.message);
      return res.status(500).json({ error: 'Ошибка проверки повторного запроса' });
    }

    req.idempotencyKey = key;
    // Успешный ответ запоминаем до отправки; отказ или ошибка освобождают ключ — их можно повторить
    const send = res.json.bind(res);
    res.json = (body) => {
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      const done = ok
        ? pool.query(
            'UPDATE idempotency_keys SET status_code = $1, response = $2::jsonb WHERE user_id = $3 AND key = $4',
            [res.statusCode, JSON.stringify(body === undefined ? null : body), userId, key]
          )
        : pool.query('DELETE FROM idempotency_keys WHERE user_id = $1 AND key = $2', [userId, key]);
      done.catch((err) => log.error('Idempotency save error:', err.message)).then(() => send(body));
      return res;
    };
    next();
  }

  return { ensureTable, cleanup, middleware };
}

// Имя файла в хранилище: с ключом повторная загрузка попадает в тот же объект, а не создаёт второй
function uploadObjectName(userId, idempotencyKey) {
  if (!idempotencyKey) return crypto.randomUUID();
  return crypto.createHash('sha256').update(`${userId}:${idempotencyKey}`).digest('hex').slice(0, 32);
}

// X-Expected-Updated-At: null — заголовка нет, false — мусор, Date — ожидаемая версия
function readExpectedVersion(req) {
  const raw = req.headers['x-expected-updated-at'];
  if (raw == null || raw === '') return null;
  const d = new Date(String(raw));
  return Number.isNaN(d.getTime()) ? false : d;
}

function isStale(expected, row) {
  if (!expected) return false;
  const current = row && row.updated_at ? new Date(row.updated_at).getTime() : null;
  return current !== expected.getTime();
}

const fail = (status, body) => ({ fail: [status, body] });
const BAD_VERSION = fail(400, { error: 'Некорректный X-Expected-Updated-At', code: 'bad_expected_version' });
const versionConflict = (current) => fail(409, { error: 'Данные изменились на сервере. Обновите и повторите', code: 'version_conflict', current });

// Замерщик и монтажник меняют только заявку, которая сейчас назначена им и не отменена.
// Остальные роли проверяются своими правилами в обработчиках.
function executorProblem(user, request, canView) {
  if (!['measurer', 'installer'].includes(user.role)) return null;
  if (!request || !canView(user, request)) {
    return fail(403, { error: 'Заявка больше не назначена вам', code: 'not_assigned' });
  }
  if (request.status === 'cancelled') {
    return fail(409, { error: 'Заявка отменена', code: 'request_cancelled', current: request });
  }
  return null;
}

// Вложения других участников сохраняются: всё, что уже есть в заявке, остаётся,
// из присланного списка добавляются только новые файлы (по url), без повторов.
function mergePhotos(existing, incoming) {
  const kept = Array.isArray(existing) ? existing : [];
  const seen = new Set(kept.map((p) => p && p.url));
  const added = [];
  for (const p of Array.isArray(incoming) ? incoming : []) {
    if (!p || !p.url || seen.has(p.url)) continue;
    seen.add(p.url);
    added.push(p);
  }
  return [...kept, ...added];
}

module.exports = { mergePhotos, createIdempotency, uploadObjectName, readExpectedVersion, isStale, fail, BAD_VERSION, versionConflict, executorProblem, KEY_MAX };
