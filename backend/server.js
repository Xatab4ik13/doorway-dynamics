// Deploy test v3
require('./loadEnv');
// const nodemailer = require('nodemailer'); // TODO: enable when SMTP ports are unblocked
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const webpush = require('web-push');
const multer = require('multer');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { rejectSpam, isAllowedCity } = require('./spamGuard');
const { createPinGuard } = require('./loginGuard');
const { PASSWORD_RULE, isValidPassword, generatePassword, samePassword, passwordStamp } = require('./passwords');
const pinGuard = createPinGuard();
// Вход привязан к текущему паролю: после смены пароля старые входы и «запомненные устройства» перестают работать
const signSession = (user) => jwt.sign({ id: user.id, role: user.role, name: user.name, pv: passwordStamp(user.pin) }, process.env.JWT_SECRET, { expiresIn: '30d' });
const signDevice = (user) => jwt.sign({ phone: user.phone, type: 'device', pv: passwordStamp(user.pin) }, process.env.JWT_SECRET, { expiresIn: '365d' });
// Журнал входов: кто, под кем и с какого адреса (без ПИН-кодов)
const clientIp = (req) => String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
const logLogin = (req, how, user) => console.log(`LOGIN ${how} ${new Date().toISOString()} ip=${clientIp(req)} role=${user.role} phone=${user.phone || '-'} name=${user.name}`);

// === Нормализация телефона ===
function normalizePhone(phone) {
  if (!phone) return phone;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 10) return phone;
  const d = digits.startsWith('7') ? digits : digits.startsWith('8') ? '7' + digits.slice(1) : '7' + digits;
  return '+7' + d.slice(1, 11);
}

// === Уведомления: только PUSH (Web Push, APNs, FCM). SMS и Telegram не используются ===
const { createPush, validateDevice } = require('./push');
const { requestUpdateEvents, requestCreatedEvents, commentCreatedEvents } = require('./requestEvents');
// Офлайн-синхронизация: повтор по Idempotency-Key, версия по X-Expected-Updated-At
const { requestForRole, stampPhotos, commentVisible, commentForRole, commentStage } = require('./requestAccess');
// Отказ: если в теле есть актуальная заявка, отдаём её в виде, разрешённом роли
const sendFail = (req, res, f) => {
  const body = f[1] && f[1].current && ('measurer_id' in f[1].current || 'installer_id' in f[1].current) ? { ...f[1], current: requestForRole(req.user, f[1].current) } : f[1];
  return res.status(f[0]).json(body);
};
const { createIdempotency, uploadObjectName, readExpectedVersion, isStale, fail, BAD_VERSION, versionConflict, executorProblem, mergePhotos } = require('./syncGuard');

const statusLabels = {
  new: 'Новая',
  pending: 'В ожидании',
  measurer_assigned: 'Замерщик назначен',
  installer_assigned: 'Монтажник назначен',
  date_agreed: 'Дата согласована',
  installation_rescheduled: 'Монтаж перенесён',
  measurement_done: 'Замер выполнен',
  closed: 'Закрыта',
  cancelled: 'Отменена',
  client_refused: 'Отказ клиента',
};

const roleLabels = {
  admin: 'Администратор',
  manager: 'Менеджер',
  measurer: 'Замерщик',
  installer: 'Монтажник',
  partner: 'Партнёр',
};

const typeLabels = {
  measurement: 'Замер',
  installation: 'Монтаж',
  reclamation: 'Рекламация',
};

// === Status flow validation ===
const statusFlows = {
  measurement: ['new', 'pending', 'measurer_assigned', 'date_agreed', 'measurement_done', 'closed', 'cancelled'],
  installation: ['new', 'pending', 'installer_assigned', 'date_agreed', 'installation_rescheduled', 'closed', 'cancelled'],
  reclamation: ['new', 'pending', 'date_agreed', 'closed', 'cancelled'],
};

function isValidTransition(type, fromStatus, toStatus, role) {
  if (['admin', 'manager'].includes(role)) {
    return true;
  }

  if (role === 'measurer' && type === 'measurement' && ['pending', 'client_refused'].includes(toStatus) && !['closed', 'cancelled'].includes(fromStatus)) {
    return true;
  }

  // Admin/manager can set pending from any non-closed status
  if (['admin', 'manager'].includes(role) && toStatus === 'pending' && fromStatus !== 'closed') {
    return true;
  }
  // Admin/manager/measurer can set client_refused from any status
  if (['admin', 'manager', 'measurer'].includes(role) && toStatus === 'client_refused') {
    return true;
  }
  const flow = statusFlows[type] || statusFlows.measurement;
  if (toStatus === 'cancelled') return true;
  const fromIdx = flow.indexOf(fromStatus);
  const toIdx = flow.indexOf(toStatus);
  if (fromIdx === -1 || toIdx === -1) return false;
  if (fromStatus === 'installation_rescheduled' && toStatus === 'date_agreed') return true;
  return toIdx >= fromIdx;
}


const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors({
  origin: ['https://primedoor.ru', 'https://www.primedoor.ru', 'https://crm.primedoor.ru', 'https://id-preview--f5673e60-b138-4f14-a569-af8be198fbe7.lovable.app'],
  credentials: true,
}));
app.use(express.json());

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let hasClosedAtColumn = false;

const idempotency = createIdempotency({ pool });
const idem = idempotency.middleware;
(async () => {
  try {
    await idempotency.ensureTable();
    await idempotency.cleanup();
    setInterval(() => idempotency.cleanup().catch(() => {}), 24 * 60 * 60 * 1000).unref();
  } catch (err) {
    console.error('Idempotency table error:', err.message);
  }
})();

// Проверка версии и сохранение идут в одной транзакции со строкой под блокировкой.
// fn возвращает fail(status, body) для отказа — тогда ничего не сохраняется.
async function withTx(fn) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const out = await fn(db);
    await db.query(out && out.fail ? 'ROLLBACK' : 'COMMIT');
    return out;
  } catch (err) {
    try { await db.query('ROLLBACK'); } catch {}
    throw err;
  } finally {
    db.release();
  }
}
const REPORT_TIMEZONE = 'Europe/Moscow';

function dateFilterExpr(column) {
  return `timezone('${REPORT_TIMEZONE}', ${column})::date`;
}

const https = require('https');
const { NodeHttpHandler } = require('@smithy/node-http-handler');

const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: process.env.S3_REGION || 'ru-1',
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY,
    secretAccessKey: process.env.S3_SECRET_KEY,
  },
  forcePathStyle: true,
  requestHandler: new NodeHttpHandler({
    httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 500 }),
    connectionTimeout: 5000,
    socketTimeout: 60000,
  }),
});

const MAX_UPLOAD_SIZE = 80 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_SIZE },
});

// Отключённый или удалённый аккаунт теряет доступ сразу, а не через 30 дней действия входа
const activeCache = new Map(); // id -> { active, pv, at }
const ACTIVE_CACHE_MS = 30 * 1000;
async function isUserActive(id) {
  id = String(id);
  const hit = activeCache.get(id);
  if (hit && Date.now() - hit.at < ACTIVE_CACHE_MS) return hit;
  const { rows } = await pool.query('SELECT active, pin FROM users WHERE id = $1', [id]);
  const entry = { active: rows.length > 0 && rows[0].active === true, pv: passwordStamp(rows[0] && rows[0].pin), at: Date.now() };
  activeCache.set(id, entry);
  return entry;
}

const auth = async (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Нет токена' });
  let user;
  try {
    user = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ error: 'Невалидный токен' });
  }
  try {
    const state = user.id ? await isUserActive(user.id) : null;
    if (!state || !state.active) return res.status(401).json({ error: 'Аккаунт отключён' });
    if (user.pv !== state.pv) return res.status(401).json({ error: 'Пароль изменён, войдите заново' });
  } catch (err) {
    console.error('Auth active check error:', err.message);
    return res.status(500).json({ error: 'Ошибка проверки доступа' });
  }
  req.user = user;
  next();
};

// Поиск адресов доступен только действующей сессии. Подсказки не меняют заявки.
const { createAddressSuggestions } = require('./addressSuggestions');
app.post('/api/addresses/suggest', auth, createAddressSuggestions());

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', db: 'connected', s3: process.env.S3_ENDPOINT });
  } catch (err) {
    res.status(500).json({ status: 'error', db: err.message });
  }
});

// === Upload / Delete files ===

// Build proxy URL for a given S3 key (served by this backend, no S3 hostname leaks to clients)
function buildFileUrl(req, key) {
  const base = process.env.PUBLIC_API_URL || (req.protocol + '://' + req.get('host'));
  return base.replace(/\/$/, '') + '/api/files/' + key.split('/').map(encodeURIComponent).join('/');
}

app.post('/api/upload', auth, upload.single('file'), idem, async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Файл не передан' });
    const ext = req.file.originalname.split('.').pop();
    const folder = req.body.folder || 'uploads';
    const key = folder + '/' + uploadObjectName(req.user.id, req.idempotencyKey) + '.' + ext;
    await s3.send(new PutObjectCommand({
      Bucket: process.env.S3_BUCKET,
      Key: key,
      Body: req.file.buffer,
      ContentType: req.file.mimetype,
    }));
    res.json({ url: buildFileUrl(req, key), key });
  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ error: 'Ошибка загрузки' });
  }
});

app.delete('/api/files', auth, async (req, res) => {
  try {
    const key = req.query.key;
    if (!key) return res.status(400).json({ error: 'Key не указан' });
    await s3.send(new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }));
    res.json({ success: true });
  } catch (err) {
    console.error('Delete error:', err);
    res.status(500).json({ error: 'Ошибка удаления' });
  }
});

// === File proxy ===
// Streams files from S3 through our own domain so browsers (especially Safari/iOS)
// never see the s3.twcstorage.ru hostname which triggers false "malware site" warnings.
app.get('/api/files/*splat', async (req, res) => {
  try {
    const key = decodeURIComponent((req.params.splat || []).join('/'));
    if (!key || key.includes('..')) return res.status(400).end();

    const range = req.headers.range;
    // Timeweb S3 периодически отдаёт HTML-страницу 502 вместо XML — ретраим сами
    let obj, lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        obj = await s3.send(new GetObjectCommand({
          Bucket: process.env.S3_BUCKET,
          Key: key,
          Range: range,
        }));
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        const code = e.$metadata?.httpStatusCode;
        const transient = code === 502 || code === 503 || code === 504 || /XML parse error/i.test(e.message || '');
        if (!transient) break;
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
    if (lastErr) throw lastErr;


    if (obj.ContentType) res.setHeader('Content-Type', obj.ContentType);
    if (obj.ContentLength != null) res.setHeader('Content-Length', obj.ContentLength);
    if (obj.ETag) res.setHeader('ETag', obj.ETag);
    if (obj.LastModified) res.setHeader('Last-Modified', obj.LastModified.toUTCString());
    if (obj.ContentRange) res.setHeader('Content-Range', obj.ContentRange);
    if (obj.AcceptRanges) res.setHeader('Accept-Ranges', obj.AcceptRanges);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(range && obj.ContentRange ? 206 : 200);

    if (obj.Body && typeof obj.Body.pipe === 'function') {
      const stream = obj.Body;
      const cleanup = () => { try { stream.destroy(); } catch {} };
      res.on('close', cleanup);
      res.on('error', cleanup);
      stream.on('error', (e) => { console.error('File stream error:', e.message); cleanup(); res.destroy(); });
      stream.pipe(res);
    } else if (obj.Body) {
      const buf = Buffer.from(await obj.Body.transformToByteArray());
      res.end(buf);
    } else {
      res.end();
    }
  } catch (err) {
    if (err.$metadata?.httpStatusCode === 404 || err.Code === 'NoSuchKey') {
      return res.status(404).json({ error: 'Файл не найден' });
    }
    console.error('File proxy error:', err.name, err.message, err.$metadata?.httpStatusCode);
    res.status(502).json({ error: 'Хранилище временно недоступно, попробуйте ещё раз' });
  }

});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: `Файл слишком большой. Максимум ${Math.round(MAX_UPLOAD_SIZE / (1024 * 1024))} МБ` });
    }
    return res.status(400).json({ error: 'Ошибка загрузки файла' });
  }

  return next(err);
});

// === Auth ===

// Admin login (email + password)
app.post('/api/auth/admin', async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    return res.status(400).json({ error: 'Введите почту и пароль' });
  }
  // Блокировка считается отдельно для каждого адреса: чужие неверные попытки не закрывают вход самому администратору
  const adminKey = 'admin:' + email.trim().toLowerCase() + '|' + clientIp(req);
  if (pinGuard.isLocked(adminKey)) return res.status(429).json({ error: 'Слишком много неверных попыток. Попробуйте через 15 минут.' });
  try {
    const { rows } = await pool.query(
      "SELECT * FROM users WHERE LOWER(email) = LOWER($1) AND role = 'admin' AND active = true",
      [email]
    );
    if (rows.length === 0) { pinGuard.fail(adminKey); return res.status(403).json({ error: 'Неверные данные' }); }
    const user = rows[0];
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      pinGuard.fail(adminKey);
      console.warn(`LOGIN wrong-admin-password ${new Date().toISOString()} ip=${clientIp(req)}`);
      return res.status(403).json({ error: 'Неверный пароль' });
    }
    pinGuard.success(adminKey);
    logLogin(req, 'admin', user);
    const token = signSession(user);
    res.json({ token, user: { id: user.id, name: user.name, role: user.role } });
  } catch (err) {
    console.error('Admin auth error:', err);
    res.status(500).json({ error: 'Ошибка авторизации' });
  }
});

// === Rate limiting for registration ===
const registerAttempts = new Map();
setInterval(() => registerAttempts.clear(), 15 * 60 * 1000);

// Registration (public) — phone + PIN + name + role
app.post('/api/auth/register', async (req, res) => {
  if (rejectSpam(req, res, { success: true, message: 'Регистрация отправлена на одобрение администратору' })) return;
  const ip = req.ip || req.connection.remoteAddress;
  const attempts = registerAttempts.get(ip) || 0;
  if (attempts >= 5) {
    return res.status(429).json({ error: 'Слишком много попыток. Попробуйте через 15 минут.' });
  }
  registerAttempts.set(ip, attempts + 1);

  const { name, phone: rawPhone, pin, role } = req.body;
  const phone = normalizePhone(rawPhone);
  if (!name || !phone || !pin || !role) {
    return res.status(400).json({ error: 'Заполните все обязательные поля' });
  }
  if (!isValidPassword(pin)) {
    return res.status(400).json({ error: PASSWORD_RULE });
  }
  if (!['manager', 'measurer', 'installer', 'partner'].includes(role)) {
    return res.status(400).json({ error: 'Недопустимая роль' });
  }
  try {
    const existing = await pool.query('SELECT id FROM users WHERE phone = $1', [phone]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'Аккаунт с таким номером уже существует' });
    }
    const { rows } = await pool.query(
      'INSERT INTO users (name, phone, pin, role, active) VALUES ($1, $2, $3, $4, false) RETURNING id, name, role, active',
      [name, phone, pin, role]
    );
    // Уведомление администраторам и менеджерам о новой регистрации
    push.dispatch([{ roles: ['admin', 'manager'], event: 'user_registered', title: 'Новая регистрация', body: `${name}, ${roleLabels[role] || role} — ожидает активации`, url: '/admin/accounts' }]);
    res.json({ success: true, message: 'Регистрация отправлена на одобрение администратору', user: rows[0] });
  } catch (err) {
    console.error('Register error:', err);
    res.status(500).json({ error: 'Ошибка регистрации' });
  }
});

// Login by phone + PIN (with device token support)
app.post('/api/auth/pin', async (req, res) => {
  const { phone: rawPhone, pin, device_token } = req.body;
  const phone = normalizePhone(rawPhone);
  if (!phone) return res.status(400).json({ error: 'Введите телефон' });
  try {
    const { rows } = await pool.query('SELECT * FROM users WHERE phone = $1', [phone]);
    if (rows.length === 0) return res.status(403).json({ error: 'Аккаунт не найден' });
    const user = rows[0];
    if (!user.active) return res.status(403).json({ error: 'Аккаунт ожидает активации администратором' });

    // Check device token (skip PIN if trusted device)
    if (device_token) {
      try {
        const decoded = jwt.verify(device_token, process.env.JWT_SECRET);
        if (decoded.phone === phone && decoded.type === 'device' && decoded.pv === passwordStamp(user.pin)) {
          const token = signSession(user);
          const newDeviceToken = signDevice(user);
          logLogin(req, 'device', user);
          return res.json({ token, user: { id: user.id, name: user.name, role: user.role }, device_token: newDeviceToken });
        }
      } catch {
        // Invalid device token, fall through to PIN
      }
    }

    if (typeof pin !== 'string' || !pin) return res.status(400).json({ error: 'Введите пароль' });
    if (pinGuard.isLocked(phone)) return res.status(429).json({ error: 'Слишком много неверных попыток. Попробуйте через 15 минут.' });
    if (!samePassword(user.pin, pin)) {
      pinGuard.fail(phone);
      console.warn(`LOGIN wrong-pin ${new Date().toISOString()} ip=${clientIp(req)} phone=${phone}`);
      return res.status(403).json({ error: 'Неверный пароль' });
    }
    pinGuard.success(phone);
    logLogin(req, 'pin', user);

    const token = signSession(user);
    const newDeviceToken = signDevice(user);
    res.json({ token, user: { id: user.id, name: user.name, role: user.role }, device_token: newDeviceToken });
  } catch (err) {
    console.error('PIN auth error:', err);
    res.status(500).json({ error: 'Ошибка авторизации' });
  }
});

// === Users ===

app.get('/api/users', auth, async (req, res) => {
  if (!['admin', 'manager'].includes(req.user.role)) return res.status(403).json({ error: 'Доступ запрещён' });
  try {
    const { rows } = await pool.query(
      'SELECT id, name, role, phone, email, notes, pin, active, created_at FROM users ORDER BY created_at DESC'
    );
    // Пароли сотрудников видит только администратор
    res.json(req.user.role === 'admin' ? rows : rows.map(({ pin, ...u }) => u));
  } catch (err) {
    console.error('Get users error:', err);
    res.status(500).json({ error: 'Ошибка загрузки' });
  }
});

app.post('/api/users', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
  const { name, role, phone, email, notes, pin } = req.body;
  if (pin && !isValidPassword(pin)) return res.status(400).json({ error: PASSWORD_RULE });
  try {
    const { rows } = await pool.query(
      'INSERT INTO users (name, role, phone, email, notes, pin, active) VALUES ($1, $2, $3, $4, $5, $6, true) RETURNING *',
      [name, role, normalizePhone(phone) || null, email || null, notes || null, pin || null]
    );
    res.json(rows[0]);
  } catch (err) {
    console.error('Create user error:', err);
    res.status(500).json({ error: 'Ошибка создания' });
  }
});

// Выдать новые пароли всем, кто входит по телефону. Старые ПИН-коды и входы перестают работать сразу.
app.post('/api/users/reset-passwords', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      "SELECT id, name, role, phone, active FROM users WHERE phone IS NOT NULL AND phone <> '' AND (role <> 'admin' OR pin IS NOT NULL) ORDER BY role, name FOR UPDATE"
    );
    const issued = [];
    for (const u of rows) {
      const password = generatePassword();
      await client.query('UPDATE users SET pin = $1 WHERE id = $2', [password, u.id]);
      issued.push({ id: u.id, name: u.name, role: u.role, phone: u.phone, active: u.active, password });
    }
    await client.query('COMMIT');
    activeCache.clear();
    console.log(`PASSWORDS reset-all ${new Date().toISOString()} by=${req.user.name} count=${issued.length}`);
    // Тому, кто нажал кнопку, выдаём новый вход, чтобы его не выкинуло из CRM
    const me = issued.find((u) => String(u.id) === String(req.user.id));
    const token = me ? signSession({ id: req.user.id, role: req.user.role, name: req.user.name, pin: me.password }) : undefined;
    res.json({ users: issued.map(({ id, ...u }) => u), token });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Reset passwords error:', err.message);
    res.status(500).json({ error: 'Не удалось выдать пароли, старые остались без изменений' });
  } finally {
    client.release();
  }
});

app.put('/api/users/:id', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
  try {
    const { id } = req.params;
    const { name, phone, email, notes, pin, active, role } = req.body;
    const fields = [];
    const values = [];
    let idx = 1;
    if (name !== undefined) { fields.push(`name = $${idx++}`); values.push(name); }
    if (phone !== undefined) { fields.push(`phone = $${idx++}`); values.push(normalizePhone(phone) || null); }
    if (email !== undefined) { fields.push(`email = $${idx++}`); values.push(email || null); }
    if (notes !== undefined) { fields.push(`notes = $${idx++}`); values.push(notes || null); }
    if (pin !== undefined) {
      // Старый ПИН-код можно оставить как есть, новый пароль обязан быть из 8 цифр
      const current = await pool.query('SELECT pin FROM users WHERE id = $1', [id]);
      const unchanged = current.rows.length > 0 && (current.rows[0].pin || null) === (pin || null);
      if (!unchanged && pin && !isValidPassword(pin)) return res.status(400).json({ error: PASSWORD_RULE });
      fields.push(`pin = $${idx++}`); values.push(pin || null);
    }
    if (active !== undefined) { fields.push(`active = $${idx++}`); values.push(active); }
    if (role !== undefined) { fields.push(`role = $${idx++}`); values.push(role); }
    if (fields.length === 0) return res.status(400).json({ error: 'Нет данных' });
    values.push(id);
    const { rows } = await pool.query(
      `UPDATE users SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *`,
      values
    );
    if (!rows.length) return res.status(404).json({ error: 'Не найден' });
    activeCache.delete(id);
    res.json(rows[0]);
  } catch (err) {
    console.error('Update user error:', err);
    res.status(500).json({ error: 'Ошибка обновления' });
  }
});

app.delete('/api/users/:id', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
  try {
    const check = await pool.query('SELECT role FROM users WHERE id = $1', [req.params.id]);
    if (check.rows[0]?.role === 'admin') {
      return res.status(403).json({ error: 'Нельзя удалить администратора' });
    }
    await pool.query('DELETE FROM users WHERE id = $1', [req.params.id]);
    activeCache.delete(req.params.id);
    res.json({ success: true });
  } catch (err) {
    console.error('Delete user error:', err);
    res.status(500).json({ error: 'Ошибка удаления' });
  }
});

// Тестовое PUSH-уведомление конкретному сотруднику (только админ)
app.post('/api/admin/push-test', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
  const { user_id, title, body } = req.body || {};
  if (!user_id) return res.status(400).json({ error: 'Укажите user_id' });
  try {
    const results = await push.sendToUsers([user_id], {
      event: 'test',
      title: typeof title === 'string' && title ? title.slice(0, 100) : 'Проверка уведомлений',
      body: typeof body === 'string' && body ? body.slice(0, 300) : 'Тестовое уведомление PrimeDoor CRM',
      url: '/',
    }, { attempts: 1 }); // без повторов: администратор ждёт ответ на экране
    res.json({ sent: results.filter((r) => r.status === 'sent').length, results: results.map(({ user_id: _u, ...r }) => r), channels: push.channels() });
  } catch (err) {
    console.error('Push test error:', err.message);
    res.status(500).json({ error: 'Ошибка отправки уведомления' });
  }
});

// Журнал отправленных уведомлений и ошибок (только админ)
app.get('/api/admin/push-log', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    const params = [limit];
    let where = '';
    if (req.query.user_id) { params.push(String(req.query.user_id)); where = 'WHERE l.user_id::text = $2'; }
    const { rows } = await pool.query(
      `SELECT l.id, l.created_at, l.user_id, u.name AS user_name, l.channel, l.event, l.request_id, l.title, l.status, l.attempts, l.error
       FROM push_log l LEFT JOIN users u ON u.id = l.user_id ${where} ORDER BY l.created_at DESC LIMIT $1`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error('Push log read error:', err.message);
    res.status(500).json({ error: 'Ошибка загрузки журнала' });
  }
});


app.post('/api/upload/reclamation', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Файл не передан' });
    if (req.file.size > 10 * 1024 * 1024) return res.status(400).json({ error: 'Максимум 10 МБ' });
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    if (!allowed.includes(req.file.mimetype)) return res.status(400).json({ error: 'Допустимы: JPG, PNG, WEBP, PDF' });
    const ext = req.file.originalname.split('.').pop();
    const key = 'reclamations/' + crypto.randomUUID() + '.' + ext;
    await s3.send(new PutObjectCommand({
      Bucket: process.env.S3_BUCKET,
      Key: key,
      Body: req.file.buffer,
      ContentType: req.file.mimetype,
    }));
    const url = buildFileUrl(req, key);
    res.json({ url, key });
  } catch (err) {
    console.error('Public reclamation upload error:', err);
    res.status(500).json({ error: 'Ошибка загрузки' });
  }
});


// === Requests ===

app.get('/api/requests', auth, async (req, res) => {
  try {
    const {
      page = 1, limit = 30,
      search, status, type, city,
      measurer_id, installer_id, partner_id,
      date_from, date_to, quick, source_filter
    } = req.query;

    const offset = (parseInt(page) - 1) * parseInt(limit);
    const conds = [];
    const params = [];
    let idx = 1;

    if (req.user.role === 'partner') {
      conds.push(`partner_id = $${idx++}`); params.push(req.user.id);
    } else if (req.user.role === 'measurer') {
      conds.push(`measurer_id = $${idx++}`); params.push(req.user.id);
    } else if (req.user.role === 'installer') {
      conds.push(`(installer_id = $${idx} OR installer_2_id = $${idx} OR installer_3_id = $${idx} OR installer_4_id = $${idx})`); params.push(req.user.id); idx++;
    }

    const baseConds = [...conds];
    const baseParams = [...params];

    if (search) {
      // Smart phone search: normalize 8xxx to +7xxx for phone matching
      const searchNorm = search.replace(/\s/g, '');
      const phoneVariants = [];
      if (/^8\d{10}$/.test(searchNorm)) {
        phoneVariants.push('+7' + searchNorm.slice(1));
        phoneVariants.push(searchNorm);
      } else if (/^\+?7\d{10}$/.test(searchNorm)) {
        phoneVariants.push(searchNorm.startsWith('+') ? searchNorm : '+' + searchNorm);
        phoneVariants.push('8' + searchNorm.replace(/^\+?7/, ''));
      }
      
      if (phoneVariants.length > 0) {
        conds.push(`(client_name ILIKE $${idx} OR number ILIKE $${idx} OR client_address ILIKE $${idx} OR city ILIKE $${idx} OR client_phone ILIKE $${idx} OR client_phone ILIKE $${idx+1})`);
        params.push(`%${search}%`); idx++;
        params.push(`%${phoneVariants[0]}%`); idx++;
      } else {
        conds.push(`(client_name ILIKE $${idx} OR number ILIKE $${idx} OR client_address ILIKE $${idx} OR client_phone ILIKE $${idx} OR city ILIKE $${idx})`);
        params.push(`%${search}%`); idx++;
      }
    }
    if (status && status !== 'all') { conds.push(`status = $${idx++}`); params.push(status); }
    if (type && type !== 'all') { conds.push(`type = $${idx++}`); params.push(type); }
    if (measurer_id && measurer_id !== 'all') { conds.push(`measurer_id = $${idx++}`); params.push(measurer_id); }
    if (installer_id && installer_id !== 'all') { conds.push(`installer_id = $${idx++}`); params.push(installer_id); }
    if (city && city !== 'all') { conds.push(`city = $${idx++}`); params.push(city); }
    if (partner_id && partner_id !== 'all') { conds.push(`partner_id = $${idx++}`); params.push(partner_id); }
    if (source_filter && source_filter !== 'all') {
      if (source_filter === 'doorium') { conds.push(`external_system = 'doorium'`); }
      else if (source_filter === 'partner') { conds.push(`partner_id IS NOT NULL AND (external_system IS NULL OR external_system != 'doorium')`); }
      else if (source_filter === 'site') { conds.push(`partner_id IS NULL AND (external_system IS NULL OR external_system != 'doorium')`); }
    }
    const requestedDateField = req.query.date_field === 'closed_at' ? 'closed_at' : 'created_at';
    if (requestedDateField === 'closed_at') {
      conds.push(`status = 'closed'`);
    }
    const dateColExpr = requestedDateField === 'closed_at'
      ? dateFilterExpr('closed_at')
      : dateFilterExpr('created_at');
    if (date_from) { conds.push(`${dateColExpr} >= $${idx++}::date`); params.push(date_from); }
    if (date_to) { conds.push(`${dateColExpr} <= $${idx++}::date`); params.push(date_to); }

    // Календарь: только заявки с назначенной датой (иначе старые заявки не влезают в лимит)
    if (req.query.scheduled === '1') conds.push(`agreed_date IS NOT NULL`);
    // Календарь грузит только видимый период, а не всю историю
    const isoDay = /^\d{4}-\d{2}-\d{2}$/;
    if (isoDay.test(req.query.scheduled_from || '')) { conds.push(`agreed_date::date >= $${idx++}::date`); params.push(req.query.scheduled_from); }
    if (isoDay.test(req.query.scheduled_to || '')) { conds.push(`agreed_date::date <= $${idx++}::date`); params.push(req.query.scheduled_to); }

    if (quick === 'new') conds.push(`status = 'new'`);
    else if (quick === 'in_progress') conds.push(`status NOT IN ('new','closed','cancelled')`);
    else if (quick === 'pending') conds.push(`status = 'pending'`);
    else if (quick === 'reclamation') conds.push(`type = 'reclamation'`);
    else if (quick === 'work') conds.push(`status IN ('measurer_assigned','installer_assigned','date_agreed','installation_rescheduled')`);
    else if (quick === 'done') conds.push(`status IN ('closed','measurement_done')`);
    else if (quick === 'reclamation_open') conds.push(`type = 'reclamation' AND status NOT IN ('closed','cancelled','client_refused')`);
    // Кандидаты в «Незакрытые заказы»: с запасом в сутки, точное правило «более 5 дней» считает клиент
    else if (quick === 'overdue') conds.push(`type IN ('installation','reclamation') AND status NOT IN ('closed','cancelled','pending','client_refused') AND COALESCE(agreed_date::timestamptz, created_at) < now() - interval '4 days'`);

    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const baseWhere = baseConds.length ? 'WHERE ' + baseConds.join(' AND ') : '';

    const scheduledQuery = req.query.scheduled === '1';
    const dataQuery = scheduledQuery
      ? `SELECT * FROM requests ${where} ORDER BY agreed_date ASC`
      : `SELECT * FROM requests ${where} ORDER BY created_at DESC LIMIT $${idx} OFFSET $${idx+1}`;
    const dataParams = scheduledQuery ? params : [...params, parseInt(limit), offset];

    const [dataRes, countRes, countsRes] = await Promise.all([
      pool.query(dataQuery, dataParams),
      pool.query(`SELECT COUNT(*)::int as total FROM requests ${where}`, params),
      pool.query(`SELECT COUNT(*)::int as "all", COUNT(*) FILTER (WHERE status='new')::int as "new", COUNT(*) FILTER (WHERE status='pending')::int as "pending", COUNT(*) FILTER (WHERE status NOT IN ('new','closed','cancelled'))::int as "in_progress", COUNT(*) FILTER (WHERE type='reclamation')::int as "reclamation" FROM requests ${baseWhere}`, baseParams)
    ]);

    let requestsData = dataRes.rows;
    const partnerIds = req.user.role === 'installer' ? [] : [...new Set(requestsData.map((row) => row.partner_id).filter(Boolean))];
    if (partnerIds.length > 0) {
      const partnerRes = await pool.query(
        'SELECT id, name, phone FROM users WHERE id = ANY($1::uuid[])',
        [partnerIds]
      );
      const partnersById = new Map(partnerRes.rows.map((partner) => [partner.id, partner]));
      requestsData = requestsData.map((row) => {
        if (!row.partner_id) return row;
        const partner = partnersById.get(row.partner_id);
        return partner
          ? { ...row, partner_name: partner.name, partner_phone: partner.phone || null }
          : row;
      });
    }

    res.json({
      data: requestsData.map((row) => requestForRole(req.user, row)),
      total: countRes.rows[0].total,
      page: parseInt(page),
      limit: parseInt(limit),
      counts: countsRes.rows[0]
    });
  } catch (err) {
    console.error('Get requests error:', err);
    res.status(500).json({ error: 'Ошибка загрузки заявок' });
  }
});
// Публичная заявка с сайта
app.post('/api/requests/public', async (req, res) => {
  if (rejectSpam(req, res, { success: true })) return;
  try {
    const { client_name, client_phone: rawPhone, client_address, city, type, work_description, extra_name, extra_phone: rawExtraPhone, source, photos } = req.body;
    const client_phone = normalizePhone(rawPhone) || rawPhone;
    const extra_phone = rawExtraPhone ? (normalizePhone(rawExtraPhone) || rawExtraPhone) : undefined;
    if (!client_name || !client_phone || !client_address) {
      return res.status(400).json({ error: 'Заполните обязательные поля' });
    }
    if (!isAllowedCity(city)) {
      return res.status(400).json({ error: 'Выберите город: Москва или Санкт-Петербург' });
    }
    const countResult = await pool.query("SELECT COALESCE(MAX(CAST(SUBSTRING(number FROM 5) AS INTEGER)), 0) AS count FROM requests");
    const number = 'REQ-' + String(parseInt(countResult.rows[0].count) + 1).padStart(3, '0');

    const { rows } = await pool.query(
      `INSERT INTO requests (number, client_name, client_phone, client_address, city, type, work_description, extra_name, extra_phone, source, photos, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, 'new') RETURNING *`,
      [number, client_name, client_phone, client_address, city || null, type || 'measurement', work_description || null, extra_name || null, extra_phone || null, source || 'site', photos ? JSON.stringify(photos) : '[]']
    );

    const req_data = rows[0];
    // Уведомление менеджерам и админам о новой заявке
    push.dispatch([{ roles: ['admin', 'manager'], event: 'request_created', title: `Новая заявка ${req_data.number}`, body: `${req_data.client_name} — ${req_data.client_address}`, url: `/admin/requests?search=${encodeURIComponent(req_data.number)}`, request_id: req_data.id, request_number: req_data.number }]);

    res.json(req_data);
  } catch (err) {
    console.error('Public request error:', err);
    res.status(500).json({ error: 'Ошибка создания заявки' });
  }
});

// Создать заявку (из кабинета)
app.post('/api/requests', auth, idem, async (req, res) => {
  try {
    const { client_name, client_phone: rawPhone, client_address, city, type, work_description, source, comment, extra_name, extra_phone: rawExtraPhone, photos, interior_doors, entrance_doors, partitions, entrance_panels, baseboard_meters, portals, penals, parent_request_id } = req.body;
    const client_phone = normalizePhone(rawPhone) || rawPhone;
    const extra_phone = rawExtraPhone ? (normalizePhone(rawExtraPhone) || rawExtraPhone) : null;
    if (city && !isAllowedCity(city)) {
      return res.status(400).json({ error: 'Выберите город: Москва или Санкт-Петербург' });
    }
    const countResult = await pool.query("SELECT COALESCE(MAX(CAST(SUBSTRING(number FROM 5) AS INTEGER)), 0) AS count FROM requests");
    const number = 'REQ-' + String(parseInt(countResult.rows[0].count) + 1).padStart(3, '0');

    // Determine partner_id: for partners, use their own id; for admin/manager creating on behalf, use provided partner_id
    const partnerId = req.user.role === 'partner' ? req.user.id : (req.body.partner_id || null);

    const { rows } = await pool.query(
      `INSERT INTO requests (number, partner_id, client_name, client_phone, client_address, city, type, work_description, source, notes, extra_name, extra_phone, photos, interior_doors, entrance_doors, partitions, entrance_panels, baseboard_meters, portals, penals, parent_request_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16, $17, $18, $19, $20, $21, 'new') RETURNING *`,
      [number, partnerId, client_name, client_phone, client_address, city || null, type || 'measurement', work_description || null, source || 'site', comment || null, extra_name || null, extra_phone || null, JSON.stringify(stampPhotos(req.user, [], photos)), interior_doors || null, entrance_doors || null, partitions || null, entrance_panels || null, baseboard_meters || null, portals || null, penals || null, parent_request_id || null]
    );

    const req_data = rows[0];

    // Перенос комментариев из родительской заявки (замер -> монтаж, повтор, рекламация)
    if (parent_request_id) {
      try {
        await pool.query(
          `INSERT INTO request_comments (request_id, author_id, author_name, author_role, stage, text, created_at, updated_at)
           SELECT $1, author_id, author_name, author_role, stage, text, created_at, COALESCE(updated_at, created_at)
           FROM request_comments WHERE request_id = $2 ORDER BY created_at ASC`,
          [req_data.id, parent_request_id]
        );
      } catch (e) {
        console.error('Copy comments error:', e.message);
      }
    }

    let parentRow;
    // Перенос файлов из родительской заявки с сохранением этапа (замер / монтаж)
    if (parent_request_id) {
      try {
        const parent = await pool.query('SELECT type, photos, partner_id FROM requests WHERE id = $1', [parent_request_id]);
        parentRow = parent.rows[0];
        if (parentRow && Array.isArray(parentRow.photos) && parentRow.photos.length) {
          const parentStage = parentRow.type === 'measurement' ? 'measurement' : 'installation';
          const inherited = parentRow.photos.map((p) => ({ ...p, stage: p.stage || parentStage }));
          const own = Array.isArray(req_data.photos) ? req_data.photos : [];
          const ownUrls = new Set(own.map((p) => p && p.url));
          const merged = [...inherited.filter((p) => !ownUrls.has(p.url)), ...own];
          const upd = await pool.query('UPDATE requests SET photos = $1::jsonb WHERE id = $2 RETURNING photos, updated_at', [JSON.stringify(merged), req_data.id]);
          req_data.photos = upd.rows[0].photos;
          req_data.updated_at = upd.rows[0].updated_at;
        }
      } catch (e) {
        console.error('Copy photos error:', e.message);
      }
    }

    // Повтор по Idempotency-Key не входит в обработчик и не запускает рассылку.
    // Сбой запуска PUSH не должен превратить сохранённую заявку в ошибку.
    try {
      push.dispatch(requestCreatedEvents(req_data, parentRow));
    } catch (e) {
      console.error('Create request push error:', e.message);
    }

    res.json(requestForRole(req.user, req_data));
  } catch (err) {
    console.error('Create request error:', err);
    res.status(500).json({ error: 'Ошибка создания заявки' });
  }
});

// Получить одну заявку по id (для случаев, когда её нет в текущей выборке списка)
app.get('/api/requests/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `SELECT r.*, u.name AS partner_name, u.phone AS partner_phone
       FROM requests r
       LEFT JOIN users u ON u.id = r.partner_id
       WHERE r.id = $1`,
      [id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Заявка не найдена' });
    const row = result.rows[0];
    // Заявку открывает только тот, у кого есть на неё права сейчас (в том числе по ссылке из уведомления)
    if (!canViewRequest(req.user, row)) {
      return res.status(403).json({ error: 'Нет доступа' });
    }
    res.json(requestForRole(req.user, row));
  } catch (err) {
    console.error('Get request by id error:', err);
    res.status(500).json({ error: 'Ошибка загрузки заявки' });
  }
});

// Обновить заявку (с валидацией и уведомлениями)
// Push saved request fields (including notes) to Doorium. Never throws.
async function bridgeAutoSyncToDoorium(updated) {
    if (!(updated && updated.external_id && updated.external_system === 'doorium' && DOORIUM_API_URL && DOORIUM_API_KEY)) return;
    {
      try {
        const syncPayload = {
          source_id: updated.id,
          source_number: updated.number,
          status: statusToDoorium[updated.status] || updated.status,
          agreed_date: updated.agreed_date || null,
          amount: updated.amount || null,
          status_comment: updated.status_comment || null,
          notes: updated.notes || null,
          work_description: updated.work_description || null,
          client_name: updated.client_name || null,
          client_phone: updated.client_phone || null,
          client_address: updated.client_address || null,
          city: updated.city || null,
          extra_name: updated.extra_name || null,
          extra_phone: updated.extra_phone || null,
          interior_doors: updated.interior_doors ?? null,
          entrance_doors: updated.entrance_doors ?? null,
          partitions: updated.partitions ?? null,
          photos: updated.photos || null,
        };
        const syncRes = await fetch(`${DOORIUM_API_URL}/api/bridge/update/${updated.external_id}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'X-Bridge-Key': DOORIUM_API_KEY,
          },
          body: JSON.stringify(syncPayload),
        });
        if (!syncRes.ok) {
          const errBody = await syncRes.text();
          console.error(`bridge auto-sync failed [${syncRes.status}]:`, errBody);
        } else {
          console.log(`bridge auto-sync OK for request ${updated.number} → Doorium ${updated.external_id}`);
        }
      } catch (syncErr) {
        console.error('bridge auto-sync error:', syncErr.message);
      }
    }

}

app.put('/api/requests/:id', auth, idem, async (req, res) => {
  try {
    const { id } = req.params;
    const updates = { ...req.body };
    delete updates.updated_at; // версию ведёт сервер
    const role = req.user.role;
    const expected = readExpectedVersion(req);
    if (expected === false) return res.status(400).json(BAD_VERSION.fail[1]);

    const out = await withTx(async (db) => {
    // Загружаем текущую заявку под блокировкой: проверки ниже и сохранение видят одно состояние
    const current = await db.query('SELECT * FROM requests WHERE id = $1 FOR UPDATE', [id]);
    if (current.rows.length === 0) return fail(404, { error: 'Заявка не найдена' });
    const request = current.rows[0];

    if (updates.city && updates.city !== request.city && !isAllowedCity(updates.city)) {
      return fail(400, { error: 'Выберите город: Москва или Санкт-Петербург' });
    }

    // Partners can edit their own requests (client info fields only)
    if (role === 'partner') {
      if (request.partner_id !== req.user.id) {
        return fail(403, { error: 'Нет доступа к этой заявке' });
      }
      const partnerAllowed = ['client_name', 'client_phone', 'client_address', 'city', 'extra_name', 'extra_phone', 'work_description', 'interior_doors', 'entrance_doors', 'partitions', 'entrance_panels', 'baseboard_meters', 'portals', 'penals', 'photos'];
      const forbidden = Object.keys(updates).filter(k => !partnerAllowed.includes(k));
      if (forbidden.length > 0) {
        return fail(403, { error: `Партнёрам недоступно изменение: ${forbidden.join(', ')}` });
      }
    }

    // Ограничение: исполнители могут менять только agreed_date, status_comment, photos
    const executorAllowed = ['agreed_date', 'status_comment', 'photos', 'status', 'notes', 'amount', 'accepted_at'];
    if (['measurer', 'installer'].includes(role)) {
      // Заявку могли переназначить, пока исполнитель был без связи
      if (!canViewRequest(req.user, request)) return executorProblem(req.user, request, canViewRequest);
      const forbidden = Object.keys(updates).filter(k => !executorAllowed.includes(k) || (role === 'installer' && k === 'amount'));
      if (forbidden.length > 0) {
        return fail(403, { error: `Вам недоступно изменение: ${forbidden.join(', ')}` });
      }
    }

    // Версия устарела — отдаём актуальную заявку и ничего не перезаписываем
    if (isStale(expected, request)) return versionConflict(request);
    const cancelledForExecutor = executorProblem(req.user, request, canViewRequest);
    if (cancelledForExecutor) return cancelledForExecutor;

    // Исполнитель и партнёр файлы только добавляют (удаляет администратор): вложения,
    // которых нет в присланном списке, остаются — список с телефона мог устареть
    // Скрытые от роли файлы (например, файлы монтажа для замерщика) тоже остаются на месте.
    if (Array.isArray(updates.photos)) {
      const stamped = stampPhotos(req.user, request.photos, updates.photos);
      updates.photos = ['admin', 'manager'].includes(role) ? stamped : mergePhotos(request.photos, stamped);
    }

    // Admin and manager can edit ALL fields without restriction

    // Статусы, из которых заявка НЕ оживляется автоматически (только вручную)
    const TERMINAL_STATUSES = ['closed', 'cancelled'];
    // Если пользователь явно выбрал другой статус — никакая автоматика его не перебивает
    const userExplicitlyChangedStatus = !!updates.status && updates.status !== request.status;
    const canAutoAdvance = !userExplicitlyChangedStatus
      && !TERMINAL_STATUSES.includes(request.status)
      && !(updates.status && TERMINAL_STATUSES.includes(updates.status));

    // Автоматизация: назначение исполнителя → смена статуса
    // (работает из любого нетерминального статуса, включая "зависшие" заявки)
    if (canAutoAdvance && updates.measurer_id && !request.measurer_id && !['date_agreed', 'measurement_done'].includes(request.status)) {
      updates.status = 'measurer_assigned';
    }
    if (canAutoAdvance && updates.installer_id && !request.installer_id && !['date_agreed', 'installation_rescheduled'].includes(request.status)) {
      updates.status = 'installer_assigned';
    }

    // Автоматизация: установка даты → date_agreed (из любого нетерминального статуса)
    if (canAutoAdvance && updates.agreed_date && !['date_agreed', 'installation_rescheduled'].includes(request.status)) {
      updates.status = 'date_agreed';
    }

    // Автоматизация: перенос даты монтажа → installation_rescheduled
    // Только если пользователь НЕ менял статус вручную (т.е. статус в payload совпадает с текущим)
    if (updates.agreed_date && !userExplicitlyChangedStatus && ["date_agreed", "installation_rescheduled"].includes(request.status) && request.type === "installation" && ["installer", "admin", "manager"].includes(role)) {
      updates.status = "installation_rescheduled";
    }

    // Замерщик может переносить дату замера
    if (updates.agreed_date && !userExplicitlyChangedStatus && role === 'measurer' && request.agreed_date && request.type === 'measurement' && request.status === 'date_agreed') {
      // Allow measurer to reschedule measurement date - keep status as date_agreed
      updates.status = 'date_agreed';
    }

    if (role === 'measurer' && request.type === 'measurement' && updates.status && ['pending', 'client_refused'].includes(updates.status)) {
      const trimmedComment = typeof updates.status_comment === 'string' ? updates.status_comment.trim() : '';
      if (!trimmedComment) {
        return fail(400, { error: 'Для этого статуса нужен комментарий' });
      }
      updates.status_comment = trimmedComment;
    }

    // Валидация перехода статуса
    if (updates.status && updates.status !== request.status) {
      if (['admin', 'manager'].includes(role) || ['measurer', 'installer'].includes(role)) {
        if (!isValidTransition(request.type, request.status, updates.status, role)) {
          return fail(409, {
            error: `Невозможен переход из "${statusLabels[request.status]}" в "${statusLabels[updates.status]}" для типа "${typeLabels[request.type]}"`,
            code: 'status_conflict',
            current: request,
          });
        }
      }
    }

    // Normalize phone if being updated
    if (updates.client_phone) {
      updates.client_phone = normalizePhone(updates.client_phone) || updates.client_phone;
    }
    if (updates.extra_phone) {
      updates.extra_phone = normalizePhone(updates.extra_phone) || updates.extra_phone;
    }

    // Автоматизация: закрытие → проставляем closed_at
    const hasExplicitClosedAt = Object.prototype.hasOwnProperty.call(req.body, 'closed_at');
    if (updates.status === 'closed' && request.status !== 'closed' && !hasExplicitClosedAt) {
      updates.closed_at = new Date().toISOString();
    }
    // Если заявку переоткрывают — сбрасываем closed_at
    if (updates.status && updates.status !== 'closed' && request.status === 'closed' && !hasExplicitClosedAt) {
      updates.closed_at = null;
    }

    // Собираем UPDATE запрос
    const fields = [];
    const values = [];
    let idx = 1;
    for (const [key, value] of Object.entries(updates)) {
      if (key === 'photos') {
        fields.push(`${key} = $${idx}::jsonb`);
        values.push(JSON.stringify(value));
      } else {
        fields.push(`${key} = $${idx}`);
        values.push(value);
      }
      idx++;
    }
    if (fields.length === 0) return fail(400, { error: 'Нет данных для обновления' });

    values.push(id);
    const result = await db.query(
      `UPDATE requests SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *`,
      values
    );
    return { request, updated: result.rows[0] };
    });
    if (out.fail) return sendFail(req, res, out.fail);
    const { request, updated } = out;

    // Мост в Doorium — сразу после сохранения, до уведомлений
    await bridgeAutoSyncToDoorium(updated);

    // === УВЕДОМЛЕНИЯ (PUSH) — не задерживают и не срывают сохранение ===
    push.dispatch(requestUpdateEvents(request, updated, role, { status: statusLabels, type: typeLabels }));

    res.json(requestForRole(req.user, updated));
  } catch (err) {
    console.error('Update request error:', err);
    res.status(500).json({ error: 'Ошибка обновления заявки' });
  }
});

// === Комментарии к заявкам ===

// db + share: читаем внутри транзакции и держим заявку от переназначения до конца сохранения
async function loadRequestForComment(id, db = pool, share = false) {
  const { rows } = await db.query(`SELECT id, type, status, partner_id, measurer_id, installer_id, installer_2_id, installer_3_id, installer_4_id, number FROM requests WHERE id = $1${share ? ' FOR SHARE' : ''}`, [id]);
  return rows[0] || null;
}

function canViewRequest(user, request) {
  if (['admin', 'manager'].includes(user.role)) return true;
  if (user.role === 'partner') return request.partner_id === user.id;
  if (user.role === 'measurer') return request.measurer_id === user.id;
  if (user.role === 'installer') {
    return [request.installer_id, request.installer_2_id, request.installer_3_id, request.installer_4_id].includes(user.id);
  }
  return false;
}

// Список комментариев заявки
app.get('/api/requests/:id/comments', auth, async (req, res) => {
  try {
    const request = await loadRequestForComment(req.params.id);
    if (!request) return res.status(404).json({ error: 'Заявка не найдена' });
    if (!canViewRequest(req.user, request)) return res.status(403).json({ error: 'Нет доступа' });
    const { rows } = await pool.query(
      `SELECT c.*, u.name AS user_name, u.role AS user_role
       FROM request_comments c
       LEFT JOIN users u ON u.id = c.author_id
       WHERE c.request_id = $1
       ORDER BY c.created_at ASC`,
      [req.params.id]
    );
    res.json(rows.filter((r) => commentVisible(req.user.role, r, request.type)).map(r => commentForRole(req.user.role, {
      id: r.id,
      request_id: r.request_id,
      author_id: r.author_id,
      author_name: r.user_name || r.author_name || 'Без имени',
      author_role: r.user_role || r.author_role || null,
      stage: r.stage,
      text: r.text,
      created_at: r.created_at,
      updated_at: r.updated_at,
    })));
  } catch (err) {
    console.error('Get comments error:', err);
    res.status(500).json({ error: 'Ошибка загрузки комментариев: ' + err.message });
  }
});

// Добавить комментарий
app.post('/api/requests/:id/comments', auth, idem, async (req, res) => {
  try {
    const out = await withTx(async (db) => {
      // Назначения не могут измениться между проверкой прав и записью комментария.
      const request = await loadRequestForComment(req.params.id, db, true);
      if (!request) return fail(404, { error: 'Заявка не найдена' });
      if (!canViewRequest(req.user, request)) return fail(403, { error: 'Нет доступа' });
      const problem = executorProblem(req.user, request, canViewRequest);
      if (problem) return problem;

      const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
      if (!text) return fail(400, { error: 'Комментарий пустой' });
      if (text.length > 5000) return fail(400, { error: 'Комментарий слишком длинный' });
      const stage = commentStage(req.user.role, req.body.stage);
      if (!stage) return fail(403, { error: 'Комментарий к этому этапу вам недоступен', code: 'stage_forbidden' });

      const { rows } = await db.query(
        `INSERT INTO request_comments (request_id, author_id, author_name, author_role, stage, text)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [req.params.id, req.user.id, req.user.name || null, req.user.role, stage, text]
      );
      return { request, comment: rows[0] };
    });
    if (out.fail) return sendFail(req, res, out.fail);
    // Только после COMMIT. Повтор с тем же ключом возвращает ответ в idem, не заходя сюда.
    try {
      push.dispatch(commentCreatedEvents(out.request, out.comment));
    } catch (err) {
      // Сбой подготовки рассылки не превращает уже сохранённый комментарий в ошибку.
      console.error('Comment push error:', err.message);
    }
    res.json({ ...out.comment, author_name: req.user.name, author_role: req.user.role });
  } catch (err) {
    console.error('Create comment error:', err);
    res.status(500).json({ error: 'Ошибка добавления комментария: ' + err.message });
  }
});

// Права на изменение/удаление комментария: свой — автор, чужой — админ/менеджер;
// исполнитель — только пока заявка назначена ему и не отменена.
async function lockCommentForWrite(db, req, deniedText) {
  const { rows: found } = await db.query('SELECT * FROM request_comments WHERE id = $1 FOR UPDATE', [req.params.commentId]);
  if (!found.length) return fail(404, { error: 'Комментарий не найден' });
  const comment = found[0];
  const isOwner = comment.author_id && comment.author_id === req.user.id;
  if (!isOwner && !['admin', 'manager'].includes(req.user.role)) return fail(403, { error: deniedText });
  if (['measurer', 'installer'].includes(req.user.role)) {
    const problem = executorProblem(req.user, await loadRequestForComment(comment.request_id, db, true), canViewRequest);
    if (problem) return problem;
  }
  const expected = readExpectedVersion(req);
  if (expected === false) return BAD_VERSION;
  if (isStale(expected, comment)) return versionConflict(comment);
  return { comment };
}

// Редактировать комментарий
app.put('/api/comments/:commentId', auth, idem, async (req, res) => {
  try {
    const out = await withTx(async (db) => {
      const locked = await lockCommentForWrite(db, req, 'Можно редактировать только свои комментарии');
      if (locked.fail) return locked;
      const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
      if (!text) return fail(400, { error: 'Комментарий пустой' });
      const stage = commentStage(req.user.role, req.body.stage, locked.comment.stage);
      if (!stage) return fail(403, { error: 'Комментарий к этому этапу вам недоступен', code: 'stage_forbidden' });
      const { rows } = await db.query(
        'UPDATE request_comments SET text = $1, stage = $2, updated_at = NOW() WHERE id = $3 RETURNING *',
        [text, stage, req.params.commentId]
      );
      return { row: rows[0] };
    });
    if (out.fail) return sendFail(req, res, out.fail);
    res.json(out.row);
  } catch (err) {
    console.error('Update comment error:', err);
    res.status(500).json({ error: 'Ошибка обновления комментария: ' + err.message });
  }
});

// Удалить комментарий
app.delete('/api/comments/:commentId', auth, idem, async (req, res) => {
  try {
    const out = await withTx(async (db) => {
      const locked = await lockCommentForWrite(db, req, 'Можно удалять только свои комментарии');
      if (locked.fail) return locked;
      await db.query('DELETE FROM request_comments WHERE id = $1', [req.params.commentId]);
      return {};
    });
    if (out.fail) return sendFail(req, res, out.fail);
    res.json({ success: true });
  } catch (err) {
    console.error('Delete comment error:', err);
    res.status(500).json({ error: 'Ошибка удаления комментария: ' + err.message });
  }
});

// === Articles ===

app.get('/api/articles', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM articles ORDER BY created_at DESC');
    res.json(rows);
  } catch (err) {
    console.error('Get articles error:', err);
    res.status(500).json({ error: 'Ошибка загрузки статей' });
  }
});

app.post('/api/articles', auth, async (req, res) => {
  try {
    const { title, slug, excerpt, image, content, read_time } = req.body;
    const { rows } = await pool.query(
      `INSERT INTO articles (title, slug, excerpt, image, content, read_time)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [title, slug, excerpt || '', image || '', content || '', read_time || '5 мин']
    );
    res.json(rows[0]);
  } catch (err) {
    console.error('Create article error:', err);
    res.status(500).json({ error: 'Ошибка создания статьи' });
  }
});

app.put('/api/articles/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;
    const updates = req.body;
    const fields = [];
    const values = [];
    let idx = 1;
    for (const [key, value] of Object.entries(updates)) {
      fields.push(`${key} = $${idx}`);
      values.push(value);
      idx++;
    }
    fields.push(`updated_at = NOW()`);
    values.push(id);
    const { rows } = await pool.query(
      `UPDATE articles SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *`,
      values
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Статья не найдена' });
    res.json(rows[0]);
  } catch (err) {
    console.error('Update article error:', err);
    res.status(500).json({ error: 'Ошибка обновления' });
  }
});

app.delete('/api/articles/:id', auth, async (req, res) => {
  try {
    await pool.query('DELETE FROM articles WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Delete article error:', err);
    res.status(500).json({ error: 'Ошибка удаления' });
  }
});

// === Estimates ===
app.get('/api/estimates', auth, async (req, res) => {
  try {
    let query = 'SELECT * FROM estimates';
    const params = [];
    if (req.user.role === 'measurer' || req.user.role === 'installer') {
      query += ' WHERE created_by = $1';
      params.push(req.user.id);
    }
    query += ' ORDER BY created_at DESC';
    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch (err) {
    console.error('Get estimates error:', err);
    res.status(500).json({ error: 'Ошибка загрузки смет' });
  }
});

app.get('/api/estimates/:id', auth, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM estimates WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Смета не найдена' });
    const est = rows[0];
    if ((req.user.role === 'measurer' || req.user.role === 'installer') && est.created_by !== req.user.id) {
      return res.status(403).json({ error: 'Нет доступа' });
    }
    res.json(est);
  } catch (err) {
    console.error('Get estimate error:', err);
    res.status(500).json({ error: 'Ошибка загрузки сметы' });
  }
});

app.post('/api/estimates', auth, idem, async (req, res) => {
  try {
    const { client_name, client_phone, client_address, city, items, discount, total, request_id } = req.body;
    // Исполнитель привязывает смету только к заявке, которая сейчас назначена ему и не отменена
    if (request_id && ['measurer', 'installer'].includes(req.user.role)) {
      const problem = executorProblem(req.user, await loadRequestForComment(request_id), canViewRequest);
      if (problem) return sendFail(req, res, problem.fail);
    }
    // Номер — следующий после наибольшего: после удаления сметы счёт по количеству выдавал уже занятый номер
    const countResult = await pool.query("SELECT COALESCE(MAX(CAST(SUBSTRING(number FROM 5) AS INTEGER)), 0) AS count FROM estimates WHERE number ~ '^EST-[0-9]+$'");
    const number = 'EST-' + String(parseInt(countResult.rows[0].count) + 1).padStart(3, '0');
    const { rows } = await pool.query(
      `INSERT INTO estimates (number, client_name, client_phone, client_address, city, items, discount, total, created_by, request_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [number, client_name, client_phone || null, client_address || null, city || null, JSON.stringify(items || []), discount || 0, total || 0, req.user.id, request_id || null]
    );
    res.json(rows[0]);
  } catch (err) {
    console.error('Create estimate error:', err);
    res.status(500).json({ error: 'Ошибка сохранения сметы' });
  }
});

// Смету исполнитель меняет и удаляет только свою; версия проверяется под блокировкой строки
async function lockEstimateForWrite(db, req) {
  const { rows } = await db.query('SELECT * FROM estimates WHERE id = $1 FOR UPDATE', [req.params.id]);
  if (!rows[0]) return { estimate: null };
  if ((req.user.role === 'measurer' || req.user.role === 'installer') && rows[0].created_by !== req.user.id) {
    return fail(403, { error: 'Нет доступа' });
  }
  const expected = readExpectedVersion(req);
  if (expected === false) return BAD_VERSION;
  if (isStale(expected, rows[0])) return versionConflict(rows[0]);
  return { estimate: rows[0] };
}

app.put('/api/estimates/:id', auth, idem, async (req, res) => {
  try {
    const out = await withTx(async (db) => {
      const locked = await lockEstimateForWrite(db, req);
      if (locked.fail) return locked;
      if (!locked.estimate) return fail(404, { error: 'Смета не найдена' });
      const { client_name, client_phone, client_address, city, items, discount, total } = req.body;
      const { rows } = await db.query(
        `UPDATE estimates SET client_name = $1, client_phone = $2, client_address = $3, city = $4,
         items = $5, discount = $6, total = $7, updated_at = NOW() WHERE id = $8 RETURNING *`,
        [client_name, client_phone || null, client_address || null, city || null, JSON.stringify(items || []), discount || 0, total || 0, req.params.id]
      );
      return { row: rows[0] };
    });
    if (out.fail) return sendFail(req, res, out.fail);
    res.json(out.row);
  } catch (err) {
    console.error('Update estimate error:', err);
    res.status(500).json({ error: 'Ошибка обновления сметы' });
  }
});

app.delete('/api/estimates/:id', auth, idem, async (req, res) => {
  try {
    const out = await withTx(async (db) => {
      const locked = await lockEstimateForWrite(db, req);
      if (locked.fail) return locked;
      // Уже удалённая смета — не ошибка: повторное удаление отвечает так же
      if (locked.estimate) await db.query('DELETE FROM estimates WHERE id = $1', [req.params.id]);
      return {};
    });
    if (out.fail) return sendFail(req, res, out.fail);
    res.json({ success: true });
  } catch (err) {
    console.error('Delete estimate error:', err);
    res.status(500).json({ error: 'Ошибка удаления' });
  }
});


// DELETE request (admin only)
app.delete("/api/requests/:id", auth, idem, async (req, res) => {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({ error: "Только администратор может удалять заявки" });
    }
    const { id } = req.params;
    const expected = readExpectedVersion(req);
    if (expected === false) return res.status(400).json(BAD_VERSION.fail[1]);
    const out = await withTx(async (db) => {
      // Fetch request before deleting to check for external_id (bridge blacklist)
      const existing = await db.query("SELECT * FROM requests WHERE id = $1 FOR UPDATE", [id]);
      if (existing.rows.length === 0) return fail(404, { error: "Заявка не найдена" });
      const req_data = existing.rows[0];
      if (isStale(expected, req_data)) return versionConflict(req_data);
      // If this is a Doorium-linked request, add to bridge_rejected blacklist
      if (req_data.external_id && req_data.external_system) {
        await db.query(
          `INSERT INTO bridge_rejected (external_id, external_system) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [req_data.external_id, req_data.external_system]
        );
        console.log(`Bridge blacklist: added ${req_data.external_system}/${req_data.external_id}`);
      }
      await db.query("DELETE FROM requests WHERE id = $1", [id]);
      return {};
    });
    if (out.fail) return sendFail(req, res, out.fail);
    res.json({ success: true });
  } catch (err) {
    console.error("Delete request error:", err);
    res.status(500).json({ error: "Ошибка удаления заявки" });
  }
});

// === Startup check: ensure closed_at column exists ===
(async () => {
  try {
    await pool.query(`ALTER TABLE requests ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE requests ADD COLUMN IF NOT EXISTS penals INTEGER`);

    // Если колонка исторически создана как TIMESTAMP (без TZ) — конвертируем,
    // иначе отчёты по МСК сдвигают закрытия на границе суток на предыдущий день.
    const colType = await pool.query(`
      SELECT data_type FROM information_schema.columns
      WHERE table_name = 'requests' AND column_name = 'closed_at'
    `);
    if (colType.rows[0]?.data_type === 'timestamp without time zone') {
      await pool.query(`ALTER TABLE requests ALTER COLUMN closed_at TYPE TIMESTAMPTZ USING closed_at AT TIME ZONE 'UTC'`);
      console.log('Migrated closed_at: timestamp -> timestamptz');
    }

    // Те же соображения для created_at / updated_at — отчёты фильтруют по МСК
    for (const col of ['created_at', 'updated_at']) {
      const t = await pool.query(`
        SELECT data_type FROM information_schema.columns
        WHERE table_name = 'requests' AND column_name = $1
      `, [col]);
      if (t.rows[0]?.data_type === 'timestamp without time zone') {
        await pool.query(`ALTER TABLE requests ALTER COLUMN ${col} TYPE TIMESTAMPTZ USING ${col} AT TIME ZONE 'UTC'`);
        console.log(`Migrated ${col}: timestamp -> timestamptz`);
      }
    }

    hasClosedAtColumn = true;
    console.log('Startup check: closed_at column ready');



    // One-time backfill: set closed_at = agreed_date for closed requests that have no closed_at
    const backfill = await pool.query(`
      UPDATE requests
      SET closed_at = agreed_date::timestamptz
      WHERE status = 'closed'
        AND closed_at IS NULL
        AND agreed_date IS NOT NULL
    `);
    if (backfill.rowCount > 0) {
      console.log('Backfill closed_at from agreed_date:', backfill.rowCount, 'rows updated');
    }

    // For closed requests without agreed_date either — use updated_at as last resort
    const backfill2 = await pool.query(`
      UPDATE requests
      SET closed_at = COALESCE(updated_at, created_at)
      WHERE status = 'closed'
        AND closed_at IS NULL
    `);
    if (backfill2.rowCount > 0) {
      console.log('Backfill closed_at from updated_at (fallback):', backfill2.rowCount, 'rows updated');
    }
  } catch (err) {
    hasClosedAtColumn = false;
    console.error('Startup check closed_at error:', err.message);
  }
})();

// === Partner form ===
// Auto-create partner_forms table
(async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS partner_forms (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        store_name TEXT NOT NULL,
        store_address TEXT NOT NULL,
        phone TEXT NOT NULL,
        email TEXT NOT NULL,
        status TEXT DEFAULT 'new',
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
  } catch (err) {
    console.error('partner_forms table creation error:', err.message);
  }
})();

const partnerFormAttempts = new Map();
setInterval(() => partnerFormAttempts.clear(), 15 * 60 * 1000);

app.post('/api/partner-form', async (req, res) => {
  if (rejectSpam(req, res, { success: true })) return;
  const ip = req.ip || req.connection.remoteAddress;
  const attempts = partnerFormAttempts.get(ip) || 0;
  if (attempts >= 5) {
    return res.status(429).json({ error: 'Слишком много попыток. Попробуйте через 15 минут.' });
  }
  partnerFormAttempts.set(ip, attempts + 1);

  const { name, store_name, store_address, phone, email } = req.body;
  if (!name || !store_name || !store_address || !phone || !email) {
    return res.status(400).json({ error: 'Заполните все поля' });
  }

  try {
    await pool.query(
      'INSERT INTO partner_forms (name, store_name, store_address, phone, email) VALUES ($1, $2, $3, $4, $5)',
      [name, store_name, store_address, phone, email]
    );

    push.dispatch([{ roles: ['admin', 'manager'], event: 'partner_form', title: 'Заявка на партнёрство', body: `${name}, ${store_name} — ${phone}`, url: '/admin/partners' }]);

    res.json({ success: true });
  } catch (err) {
    console.error('Partner form error:', err);
    res.status(500).json({ error: 'Ошибка отправки. Попробуйте позже.' });
  }
});

// GET partner forms (admin only)
app.get('/api/partner-forms', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
  try {
    const { rows } = await pool.query('SELECT * FROM partner_forms ORDER BY created_at DESC');
    res.json(rows);
  } catch (err) {
    console.error('Get partner forms error:', err);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

// UPDATE partner form status/notes (admin only)
app.patch('/api/partner-forms/:id', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
  const { status, notes } = req.body;
  try {
    const { rows } = await pool.query(
      'UPDATE partner_forms SET status = COALESCE($1, status), notes = COALESCE($2, notes) WHERE id = $3 RETURNING *',
      [status, notes, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Не найдено' });
    res.json(rows[0]);
  } catch (err) {
    console.error('Update partner form error:', err);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

// Approve partner form and create account
app.post('/api/partner-forms/:id/approve', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
  try {
    // Get the partner form
    const formResult = await pool.query('SELECT * FROM partner_forms WHERE id = $1', [req.params.id]);
    if (!formResult.rows.length) return res.status(404).json({ error: 'Заявка не найдена' });
    const form = formResult.rows[0];

    // Check if phone already exists
    const normalizedPhone = normalizePhone(form.phone);
    const existing = await pool.query('SELECT id FROM users WHERE phone = $1', [normalizedPhone]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'Аккаунт с таким номером уже существует' });
    }

    // Generate PIN
    const pin = generatePassword();

    // Create user account
    const { rows } = await pool.query(
      'INSERT INTO users (name, phone, email, role, pin, active, notes) VALUES ($1, $2, $3, $4, $5, true, $6) RETURNING *',
      [form.name, normalizedPhone, form.email || null, 'partner', pin, `Магазин: ${form.store_name}, Адрес: ${form.store_address}`]
    );

    // Update partner form status
    await pool.query(
      'UPDATE partner_forms SET status = $1, notes = COALESCE(notes, \'\') || $2 WHERE id = $3',
      ['done', `\nАккаунт создан.`, req.params.id]
    );

    // Пароль возвращается администратору, чтобы он передал его партнёру лично
    res.json({ 
      success: true, 
      user: rows[0], 
      pin,
      message: `Аккаунт партнёра создан. Пароль: ${pin}` 
    });
  } catch (err) {
    console.error('Approve partner error:', err);
    res.status(500).json({ error: 'Ошибка создания аккаунта' });
  }
});

// DELETE partner form (admin only)
app.delete('/api/partner-forms/:id', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
  try {
    await pool.query('DELETE FROM partner_forms WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Delete partner form error:', err);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

// === Web Push Notifications ===

// Configure VAPID
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    'mailto:info@primedoor.ru',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

const push = createPush({ pool, webpush });

// Auto-create push tables
(async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID REFERENCES users(id) ON DELETE CASCADE NOT NULL,
        endpoint TEXT UNIQUE NOT NULL,
        keys_p256dh TEXT NOT NULL,
        keys_auth TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await push.ensureTables();
    console.log('push tables ready, channels:', JSON.stringify(push.channels()));
  } catch (err) {
    console.error('Failed to create push tables:', err.message);
  }
})();

// Мобильное приложение: регистрация и обновление устройства
app.post('/api/push/register', auth, async (req, res) => {
  const { device, error } = validateDevice(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const id = await push.registerDevice(req.user.id, device);
    res.json({ success: true, id });
  } catch (err) {
    console.error('Push register error:', err.message);
    res.status(500).json({ error: 'Ошибка регистрации устройства' });
  }
});

// Мобильное приложение: отвязка устройства при выходе из аккаунта
app.post('/api/push/unregister', auth, async (req, res) => {
  const deviceId = req.body && req.body.device_id;
  if (typeof deviceId !== 'string' || !deviceId.trim()) return res.status(400).json({ error: 'Не передан device_id' });
  try {
    const found = await push.unregisterDevice(req.user.id, deviceId.trim());
    if (!found) return res.status(404).json({ error: 'Устройство не найдено' });
    res.json({ success: true });
  } catch (err) {
    console.error('Push unregister error:', err.message);
    res.status(500).json({ error: 'Ошибка отвязки устройства' });
  }
});

// Subscribe to push
app.post('/api/push/subscribe', auth, async (req, res) => {
  try {
    const { subscription } = req.body;
    if (!subscription?.endpoint || !subscription?.keys) {
      return res.status(400).json({ error: 'Invalid subscription' });
    }
    await pool.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, keys_p256dh, keys_auth)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = $1, keys_p256dh = $3, keys_auth = $4`,
      [req.user.id, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Push subscribe error:', err);
    res.status(500).json({ error: 'Ошибка сохранения подписки' });
  }
});

// Unsubscribe from push
app.post('/api/push/unsubscribe', auth, async (req, res) => {
  try {
    const { endpoint } = req.body;
    await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    res.json({ success: true });
  } catch (err) {
    console.error('Push unsubscribe error:', err);
    res.status(500).json({ error: 'Ошибка удаления подписки' });
  }
});

// === Bridge (Doorium integration) ===

const DOORIUM_API_URL = process.env.DOORIUM_API_URL;
const DOORIUM_API_KEY = process.env.DOORIUM_API_KEY;
const BRIDGE_API_KEY = process.env.BRIDGE_API_KEY;

// Auto-create external_id / external_system columns + bridge_rejected table
(async () => {
  try {
    await pool.query(`
      ALTER TABLE requests ADD COLUMN IF NOT EXISTS external_id TEXT;
      ALTER TABLE requests ADD COLUMN IF NOT EXISTS external_system TEXT;
      CREATE TABLE IF NOT EXISTS bridge_rejected (
        external_id TEXT NOT NULL,
        external_system TEXT NOT NULL DEFAULT 'doorium',
        rejected_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (external_id, external_system)
      );
    `);
    console.log('Bridge: columns + bridge_rejected table ready');
  } catch (err) {
    console.error('Bridge columns error:', err.message);
  }
})();

// Auto-create client_phone column for estimates
(async () => {
  try {
    await pool.query(`ALTER TABLE estimates ADD COLUMN IF NOT EXISTS client_phone TEXT`);
  } catch (err) {
    console.error('Estimates client_phone column error:', err.message);
  }
})();

// Status mapping: PrimeDoor → Doorium
const statusToDoorium = {
  new: 'new',
  pending: 'pending',
  measurer_assigned: 'measurer_assigned',
  installer_assigned: 'installer_assigned',
  date_agreed: 'date_agreed',
  installation_rescheduled: 'installation_rescheduled',
  measurement_done: 'measurement_done',
  closed: 'closed',
  cancelled: 'cancelled',
  client_refused: 'client_refused',
};

// Status mapping: Doorium → PrimeDoor
const statusFromDoorium = {};
Object.entries(statusToDoorium).forEach(([k, v]) => { statusFromDoorium[v] = k; });

// Bridge auth middleware (for incoming requests from Doorium)
const bridgeAuth = (req, res, next) => {
  const key = req.headers['x-bridge-key'] || req.headers['x-api-key'];
  if (!BRIDGE_API_KEY || key !== BRIDGE_API_KEY) {
    return res.status(401).json({ error: 'Invalid bridge key' });
  }
  next();
};

// Send request to Doorium (admin clicks "В Doorium")
app.post('/api/bridge/send/:id', auth, async (req, res) => {
  if (!['admin', 'manager'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Нет доступа' });
  }
  if (!DOORIUM_API_URL || !DOORIUM_API_KEY) {
    return res.status(500).json({ error: 'Doorium не настроен (DOORIUM_API_URL / DOORIUM_API_KEY)' });
  }
  try {
    const { rows } = await pool.query('SELECT * FROM requests WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Заявка не найдена' });
    const r = rows[0];
    if (r.external_id) return res.status(400).json({ error: 'Заявка уже передана в Doorium' });

    const payload = {
      source_system: 'primedoor',
      source_id: r.id,
      source_number: r.number,
      type: r.type,
      status: statusToDoorium[r.status] || r.status,
      client_name: r.client_name,
      client_phone: r.client_phone,
      client_address: r.client_address,
      city: r.city,
      extra_name: r.extra_name,
      extra_phone: r.extra_phone,
      work_description: r.work_description,
      notes: r.notes,
      agreed_date: r.agreed_date,
      interior_doors: r.interior_doors,
      entrance_doors: r.entrance_doors,
      partitions: r.partitions,
      amount: r.amount,
      photos: r.photos,
    };

    const response = await fetch(`${DOORIUM_API_URL}/api/bridge/receive`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Key': DOORIUM_API_KEY,
      },
      body: JSON.stringify(payload),
    });

    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `Doorium returned ${response.status}`);

    // Save external_id
    await pool.query(
      'UPDATE requests SET external_id = $1, external_system = $2, updated_at = NOW() WHERE id = $3',
      [result.id || result.external_id, 'doorium', r.id]
    );

    const updated = await pool.query('SELECT * FROM requests WHERE id = $1', [r.id]);
    res.json(updated.rows[0]);
  } catch (err) {
    console.error('Bridge send error:', err);
    res.status(500).json({ error: err.message || 'Ошибка отправки в Doorium' });
  }
});

// Sync status from Doorium (admin clicks "Синхр.")
app.post('/api/bridge/sync/:id', auth, async (req, res) => {
  if (!['admin', 'manager'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Нет доступа' });
  }
  if (!DOORIUM_API_URL || !DOORIUM_API_KEY) {
    return res.status(500).json({ error: 'Doorium не настроен' });
  }
  try {
    const { rows } = await pool.query('SELECT * FROM requests WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Заявка не найдена' });
    const r = rows[0];
    if (!r.external_id || r.external_system !== 'doorium') {
      return res.status(400).json({ error: 'Заявка не связана с Doorium' });
    }

    // Fetch status from Doorium
    const response = await fetch(`${DOORIUM_API_URL}/api/bridge/status/${r.external_id}`, {
      headers: { 'X-Bridge-Key': DOORIUM_API_KEY },
    });

    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `Doorium returned ${response.status}`);

    const updates = [];
    const params = [];
    let idx = 1;

    // Map status
    if (result.status) {
      const mapped = statusFromDoorium[result.status] || result.status;
      updates.push(`status = $${idx++}`);
      params.push(mapped);
    }
    // Map agreed_date
    if (result.agreed_date !== undefined) {
      updates.push(`agreed_date = $${idx++}`);
      params.push(result.agreed_date);
    }
    // Map amount
    if (result.amount !== undefined) {
      updates.push(`amount = $${idx++}`);
      params.push(result.amount);
    }
    // Map status_comment
    if (result.status_comment) {
      updates.push(`status_comment = $${idx++}`);
      params.push(result.status_comment);
    }
    // Map notes (absent = keep current; '' or null = save as is)
    if (result.notes !== undefined) {
      updates.push(`notes = $${idx++}`);
      params.push(result.notes);
    }

    if (updates.length > 0) {
      updates.push(`updated_at = NOW()`);
      params.push(r.id);
      await pool.query(`UPDATE requests SET ${updates.join(', ')} WHERE id = $${idx}`, params);
    }

    const updated = await pool.query('SELECT * FROM requests WHERE id = $1', [r.id]);
    res.json(updated.rows[0]);
  } catch (err) {
    console.error('Bridge sync error:', err);
    res.status(500).json({ error: err.message || 'Ошибка синхронизации' });
  }
});

// Receive request from Doorium (Doorium pushes to us)
app.post('/api/bridge/receive', bridgeAuth, async (req, res) => {
  try {
    const {
      source_system, source_id, source_number,
      type, status, client_name, client_phone: rawPhone,
      client_address, city, extra_name, extra_phone: rawExtraPhone,
      work_description, notes, agreed_date,
      interior_doors, entrance_doors, partitions, amount, photos,
    } = req.body;

    if (!client_name || !rawPhone) {
      return res.status(400).json({ error: 'client_name and client_phone required' });
    }

    // Check bridge_rejected blacklist
    if (source_id && source_system) {
      const rejected = await pool.query(
        'SELECT 1 FROM bridge_rejected WHERE external_id = $1 AND external_system = $2',
        [source_id, source_system]
      );
      if (rejected.rows.length > 0) {
        console.log(`Bridge receive BLOCKED (blacklisted): ${source_system}/${source_id}`);
        return res.json({ blocked: true, reason: 'rejected', source_id });
      }
    }

    const client_phone = normalizePhone(rawPhone) || rawPhone;
    const extra_phone = rawExtraPhone ? (normalizePhone(rawExtraPhone) || rawExtraPhone) : null;

    // Check if already received (by source_id + source_system)
    if (source_id && source_system) {
      const existing = await pool.query(
        'SELECT id FROM requests WHERE external_id = $1 AND external_system = $2',
        [source_id, source_system]
      );
      if (existing.rows.length > 0) {
        // Update existing request instead of creating duplicate
        const existingId = existing.rows[0].id;
        const mappedStatus = statusFromDoorium[status] || status || 'new';
        await pool.query(
          `UPDATE requests SET status = $1, agreed_date = $2, amount = $3, 
           status_comment = $4, notes = CASE WHEN $7::boolean THEN $5 ELSE notes END, updated_at = NOW() WHERE id = $6`,
          [mappedStatus, agreed_date || null, amount || null, null, notes === undefined ? null : notes, existingId, notes !== undefined]
        );
        const updated = await pool.query('SELECT * FROM requests WHERE id = $1', [existingId]);
        return res.json({ id: existingId, number: updated.rows[0].number, updated: true });
      }
    }

    // Generate new request number
    const countResult = await pool.query(
      "SELECT COALESCE(MAX(CAST(SUBSTRING(number FROM 5) AS INTEGER)), 0) AS count FROM requests"
    );
    const number = 'REQ-' + String(parseInt(countResult.rows[0].count) + 1).padStart(3, '0');
    const mappedStatus = statusFromDoorium[status] || status || 'new';

    // Auto-assign partner: look for Doorium's default partner by phone
    let autoPartnerId = null;
    const DOORIUM_PARTNER_PHONE = '+79168191996';
    try {
      const partnerRes = await pool.query(
        "SELECT id FROM users WHERE phone = $1 AND role = 'partner' AND active = true LIMIT 1",
        [DOORIUM_PARTNER_PHONE]
      );
      if (partnerRes.rows.length > 0) {
        autoPartnerId = partnerRes.rows[0].id;
      }
    } catch (err) {
      console.error('Auto-assign partner lookup error:', err.message);
    }

    const { rows } = await pool.query(
      `INSERT INTO requests (number, client_name, client_phone, client_address, city, type, 
       work_description, extra_name, extra_phone, source, photos, status, notes,
       agreed_date, interior_doors, entrance_doors, partitions, amount,
       external_id, external_system, partner_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21) RETURNING *`,
      [
        number, client_name, client_phone, client_address || null, city || null,
        type || 'installation', work_description || null, extra_name || null, extra_phone,
        autoPartnerId ? 'partner' : 'site', photos ? JSON.stringify(photos) : '[]', mappedStatus, notes ?? null,
        agreed_date || null, interior_doors || null, entrance_doors || null, partitions || null,
        amount || null, source_id || null, source_system || null, autoPartnerId,
      ]
    );

    // Notify managers about incoming bridge request
    const sysLabel = source_system ? ` из ${source_system.charAt(0).toUpperCase() + source_system.slice(1)}` : '';
    push.dispatch([{ roles: ['admin', 'manager'], event: 'request_created', title: `Входящая заявка${sysLabel}`, body: `${number} — ${client_name}, ${client_address || '—'}`, url: `/admin/requests?search=${encodeURIComponent(number)}`, request_id: rows[0].id, request_number: number }]);

    res.json({ id: rows[0].id, number: rows[0].number, created: true });
  } catch (err) {
    console.error('Bridge receive error:', err);
    res.status(500).json({ error: err.message || 'Ошибка приёма заявки' });
  }
});

// Return status of a request to external system (Doorium calls this to sync)
app.get('/api/bridge/status/:externalId', bridgeAuth, async (req, res) => {
  try {
    // externalId here is OUR request id (we are the source)
    const { rows } = await pool.query('SELECT * FROM requests WHERE id = $1', [req.params.externalId]);
    if (!rows.length) {
      // Try by external_id
      const alt = await pool.query('SELECT * FROM requests WHERE external_id = $1', [req.params.externalId]);
      if (!alt.rows.length) return res.status(404).json({ error: 'Request not found' });
      const r = alt.rows[0];
      return res.json({
        status: statusToDoorium[r.status] || r.status,
        agreed_date: r.agreed_date,
        amount: r.amount,
        status_comment: r.status_comment,
        notes: r.notes,
      });
    }
    const r = rows[0];
    res.json({
      status: statusToDoorium[r.status] || r.status,
      agreed_date: r.agreed_date,
      amount: r.amount,
      status_comment: r.status_comment,
      notes: r.notes,
    });
  } catch (err) {
    console.error('Bridge status error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Receive updates from Doorium for a linked request (auto-sync from their side)
app.put('/api/bridge/update/:id', bridgeAuth, async (req, res) => {
  try {
    const externalId = req.params.id;
    const { status, agreed_date, amount, status_comment, notes, work_description, source_id, source_number,
            client_name, client_phone, client_address, city, extra_name, extra_phone,
            interior_doors, entrance_doors, partitions, photos } = req.body;

    // Check bridge_rejected blacklist first
    const rejected = await pool.query(
      'SELECT 1 FROM bridge_rejected WHERE external_id = $1',
      [externalId]
    );
    if (rejected.rows.length > 0) {
      console.log(`Bridge update BLOCKED (blacklisted): ${externalId}`);
      return res.json({ blocked: true, reason: 'rejected', external_id: externalId });
    }

    // Find our request by external_id (their id) or by our id (if they sent source_id)
    let row;
    const byExt = await pool.query('SELECT * FROM requests WHERE external_id = $1', [externalId]);
    if (byExt.rows.length) {
      row = byExt.rows[0];
    } else {
      // Maybe externalId is our own id (we are the source)
      const byId = await pool.query('SELECT * FROM requests WHERE id = $1 AND external_system IS NOT NULL', [externalId]);
      if (byId.rows.length) row = byId.rows[0];
    }

    if (!row) return res.status(404).json({ error: 'Request not found' });

    const updates = {};
    if (status) {
      const mapped = statusFromDoorium[status] || status;
      if (mapped !== row.status) updates.status = mapped;
    }
    if (agreed_date !== undefined && agreed_date !== row.agreed_date) updates.agreed_date = agreed_date;
    if (amount !== undefined && amount !== row.amount) updates.amount = amount;
    if (status_comment !== undefined) updates.status_comment = status_comment;
    if (notes !== undefined) updates.notes = notes;
    if (work_description !== undefined) updates.work_description = work_description;
    if (client_name !== undefined && client_name !== row.client_name) updates.client_name = client_name;
    if (client_phone !== undefined && client_phone !== row.client_phone) updates.client_phone = client_phone;
    if (client_address !== undefined && client_address !== row.client_address) updates.client_address = client_address;
    if (city !== undefined && city !== row.city) updates.city = city;
    if (extra_name !== undefined) updates.extra_name = extra_name;
    if (extra_phone !== undefined) updates.extra_phone = extra_phone;
    if (interior_doors !== undefined) updates.interior_doors = interior_doors;
    if (entrance_doors !== undefined) updates.entrance_doors = entrance_doors;
    if (partitions !== undefined) updates.partitions = partitions;
    if (photos !== undefined) updates.photos = photos;

    // Auto-set closed_at
    if (updates.status === 'closed' && row.status !== 'closed') {
      updates.closed_at = new Date().toISOString();
    }
    if (updates.status && updates.status !== 'closed' && row.status === 'closed') {
      updates.closed_at = null;
    }

    if (Object.keys(updates).length === 0) {
      return res.json({ message: 'No changes', id: row.id });
    }

    const fields = [];
    const values = [];
    let idx = 1;
    for (const [key, value] of Object.entries(updates)) {
      if (key === 'photos') {
        fields.push(`${key} = $${idx}::jsonb`);
        values.push(JSON.stringify(value));
      } else {
        fields.push(`${key} = $${idx}`);
        values.push(value);
      }
      idx++;
    }
    fields.push(`updated_at = NOW()`);
    values.push(row.id);

    const result = await pool.query(
      `UPDATE requests SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *`,
      values
    );

    console.log(`Bridge update received for ${row.number}: ${JSON.stringify(updates)}`);
    res.json({ id: result.rows[0].id, number: result.rows[0].number, updated: true });
  } catch (err) {
    console.error('Bridge update error:', err);
    res.status(500).json({ error: err.message });
  }
});

// === Карточки сотрудников (монтажников и замерщиков) ===
// Доступно только админу
app.get('/api/employee-profiles', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
  try {
    const { rows } = await pool.query(
      `SELECT u.id AS user_id, u.name, u.role, u.phone AS user_phone, u.active,
              ep.id, ep.full_name, ep.phone, ep.birth_date, ep.city, ep.car_plate,
              ep.passport_files, ep.license_files, ep.comment, ep.updated_at
         FROM users u
         LEFT JOIN employee_profiles ep ON ep.user_id = u.id
        WHERE u.role IN ('measurer', 'installer')
        ORDER BY u.name ASC`
    );
    res.json(rows);
  } catch (err) {
    console.error('Get employee profiles error:', err);
    res.status(500).json({ error: 'Ошибка загрузки' });
  }
});

app.get('/api/employee-profiles/:userId', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
  try {
    const { userId } = req.params;
    const { rows } = await pool.query(
      `SELECT u.id AS user_id, u.name, u.role, u.phone AS user_phone,
              ep.id, ep.full_name, ep.phone, ep.birth_date, ep.city, ep.car_plate,
              ep.passport_files, ep.license_files, ep.comment, ep.updated_at
         FROM users u
         LEFT JOIN employee_profiles ep ON ep.user_id = u.id
        WHERE u.id = $1 AND u.role IN ('measurer', 'installer')`,
      [userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Не найден' });
    res.json(rows[0]);
  } catch (err) {
    console.error('Get employee profile error:', err);
    res.status(500).json({ error: 'Ошибка загрузки' });
  }
});

app.put('/api/employee-profiles/:userId', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ запрещён' });
  try {
    const { userId } = req.params;
    const {
      full_name, phone, birth_date, city, car_plate,
      passport_files, license_files, comment,
    } = req.body;

    const userCheck = await pool.query(
      `SELECT id FROM users WHERE id = $1 AND role IN ('measurer', 'installer')`,
      [userId]
    );
    if (!userCheck.rows.length) return res.status(404).json({ error: 'Сотрудник не найден' });

    const { rows } = await pool.query(
      `INSERT INTO employee_profiles
         (user_id, full_name, phone, birth_date, city, car_plate, passport_files, license_files, comment, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         full_name = EXCLUDED.full_name,
         phone = EXCLUDED.phone,
         birth_date = EXCLUDED.birth_date,
         city = EXCLUDED.city,
         car_plate = EXCLUDED.car_plate,
         passport_files = EXCLUDED.passport_files,
         license_files = EXCLUDED.license_files,
         comment = EXCLUDED.comment,
         updated_at = NOW()
       RETURNING *`,
      [
        userId,
        full_name || null,
        normalizePhone(phone) || null,
        birth_date || null,
        city || null,
        car_plate || null,
        JSON.stringify(passport_files || []),
        JSON.stringify(license_files || []),
        comment || null,
      ]
    );
    res.json(rows[0]);
  } catch (err) {
    console.error('Save employee profile error:', err);
    res.status(500).json({ error: 'Ошибка сохранения' });
  }
});

// ============= AVAILABILITY (журнал занятости) =============

// GET /api/availability?month=YYYY-MM&city=Москва|Санкт-Петербург
app.get('/api/availability', auth, async (req, res) => {
  if (!['admin', 'manager'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  try {
    const { month, city } = req.query;
    if (!month || !/^\d{4}-\d{2}$/.test(month)) {
      return res.status(400).json({ error: 'Неверный month (ожидается YYYY-MM)' });
    }
    const start = `${month}-01`;
    // Конец месяца — первое число следующего
    const [y, m] = month.split('-').map(Number);
    const nextY = m === 12 ? y + 1 : y;
    const nextM = m === 12 ? 1 : m + 1;
    const end = `${nextY}-${String(nextM).padStart(2, '0')}-01`;

    // Сотрудники: монтажники + замерщики, активные. Город хранится в employee_profiles.
    const userParams = [];
    let cityCond = '';
    if (city && city !== 'all') {
      userParams.push(city);
      cityCond = ` AND (ep.city = $${userParams.length} OR ep.city IS NULL)`;
    }
    const usersRes = await pool.query(
      `SELECT u.id, u.name, u.role, ep.city
         FROM users u
         LEFT JOIN employee_profiles ep ON ep.user_id = u.id
        WHERE u.role IN ('installer', 'measurer')
          AND COALESCE(u.active, true) = true
          ${cityCond}
        ORDER BY u.role DESC, u.name ASC`,
      userParams
    );
    const users = usersRes.rows;
    const userIds = users.map(u => u.id);


    // Заявки: считаем по agreed_date в диапазоне месяца
    let requestsByUserDay = {};
    if (userIds.length) {
      const reqRes = await pool.query(
        `SELECT id, number, type, status, agreed_date, client_name, client_address, city,
                measurer_id, installer_id, installer_2_id, installer_3_id, installer_4_id
         FROM requests
         WHERE agreed_date IS NOT NULL
           AND agreed_date >= $1::date
           AND agreed_date < $2::date
           AND (
             measurer_id = ANY($3::uuid[]) OR
             installer_id = ANY($3::uuid[]) OR
             installer_2_id = ANY($3::uuid[]) OR
             installer_3_id = ANY($3::uuid[]) OR
             installer_4_id = ANY($3::uuid[])
           )`,
        [start, end, userIds]
      );

      // Группируем: { userId: { 'YYYY-MM-DD': [{ id, number, type, status, client_name, ... }] } }
      for (const r of reqRes.rows) {
        const dateKey = r.agreed_date.toISOString().slice(0, 10);
        const involved = [r.measurer_id, r.installer_id, r.installer_2_id, r.installer_3_id, r.installer_4_id]
          .filter(Boolean);
        for (const uid of involved) {
          if (!userIds.includes(uid)) continue;
          if (!requestsByUserDay[uid]) requestsByUserDay[uid] = {};
          if (!requestsByUserDay[uid][dateKey]) requestsByUserDay[uid][dateKey] = [];
          requestsByUserDay[uid][dateKey].push({
            id: r.id,
            number: r.number,
            type: r.type,
            status: r.status,
            client_name: r.client_name,
            client_address: r.client_address,
            city: r.city,
          });
        }
      }
    }

    // Отсутствия
    let absences = {};
    if (userIds.length) {
      const absRes = await pool.query(
        `SELECT user_id, date, kind FROM employee_absences
         WHERE user_id = ANY($1::uuid[]) AND date >= $2::date AND date < $3::date`,
        [userIds, start, end]
      );
      for (const a of absRes.rows) {
        const dateKey = a.date.toISOString().slice(0, 10);
        if (!absences[a.user_id]) absences[a.user_id] = {};
        absences[a.user_id][dateKey] = a.kind;
      }
    }

    res.json({ users, requestsByUserDay, absences });
  } catch (err) {
    console.error('Availability error:', err);
    res.status(500).json({ error: 'Ошибка загрузки' });
  }
});

// POST /api/availability/absence — { user_id, date, kind | null } (null = удалить)
app.post('/api/availability/absence', auth, async (req, res) => {
  if (!['admin', 'manager'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  try {
    const { user_id, date, kind } = req.body;
    if (!user_id || !date) return res.status(400).json({ error: 'user_id и date обязательны' });

    if (kind === null || kind === undefined || kind === '') {
      await pool.query(`DELETE FROM employee_absences WHERE user_id = $1 AND date = $2`, [user_id, date]);
      return res.json({ ok: true, deleted: true });
    }
    if (!['dayoff', 'vacation', 'sick'].includes(kind)) {
      return res.status(400).json({ error: 'kind должен быть dayoff|vacation|sick' });
    }
    const { rows } = await pool.query(
      `INSERT INTO employee_absences (user_id, date, kind, created_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, date) DO UPDATE SET kind = EXCLUDED.kind, created_by = EXCLUDED.created_by, created_at = NOW()
       RETURNING *`,
      [user_id, date, kind, req.user.id]
    );
    res.json(rows[0]);
  } catch (err) {
    console.error('Save absence error:', err);
    res.status(500).json({ error: 'Ошибка сохранения' });
  }
});

// ============= DASHBOARD (агрегации напрямую в БД, без лимита 1000) =============

// GET /api/dashboard/stats — статусы, типы, недельная динамика, воронка
app.get('/api/dashboard/stats', auth, async (req, res) => {
  if (!['admin', 'manager'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  try {
    const IN_PROGRESS = ['measurer_assigned', 'installer_assigned', 'date_agreed', 'installation_rescheduled'];
    const FUNNEL_ORDER = ['new', 'pending', 'measurer_assigned', 'date_agreed', 'measurement_done', 'closed'];

    const [totalsRes, weeklyRes, funnelRes] = await Promise.all([
      pool.query(
        `SELECT
           COUNT(*)::bigint AS total,
           COUNT(*) FILTER (WHERE status = 'new')::bigint AS new_count,
           COUNT(*) FILTER (WHERE status = 'pending')::bigint AS pending_count,
           COUNT(*) FILTER (WHERE status = ANY($1::text[]))::bigint AS in_progress,
           COUNT(*) FILTER (WHERE status IN ('closed', 'measurement_done'))::bigint AS completed,
           COUNT(*) FILTER (WHERE type = 'reclamation' AND status NOT IN ('closed', 'cancelled', 'client_refused'))::bigint AS reclamations
         FROM requests`,
        [IN_PROGRESS]
      ),
      pool.query(
        `WITH days AS (
           SELECT generate_series(
             ((now() AT TIME ZONE '${REPORT_TIMEZONE}')::date - INTERVAL '6 days')::date,
             (now() AT TIME ZONE '${REPORT_TIMEZONE}')::date,
             INTERVAL '1 day'
           )::date AS day
         ),
         created AS (
           SELECT (created_at AT TIME ZONE '${REPORT_TIMEZONE}')::date AS day, COUNT(*)::bigint AS cnt
           FROM requests
           GROUP BY 1
         ),
         done AS (
           SELECT (COALESCE(closed_at, updated_at) AT TIME ZONE '${REPORT_TIMEZONE}')::date AS day, COUNT(*)::bigint AS cnt
           FROM requests
           WHERE status = 'closed'
           GROUP BY 1
         )
         SELECT
           d.day,
           COALESCE(c.cnt, 0)::bigint AS created,
           COALESCE(dn.cnt, 0)::bigint AS done
         FROM days d
         LEFT JOIN created c ON c.day = d.day
         LEFT JOIN done dn ON dn.day = d.day
         ORDER BY d.day ASC`
      ),
      pool.query(
        `SELECT status, COUNT(*)::bigint AS cnt
         FROM requests
         WHERE status NOT IN ('cancelled', 'client_refused')
         GROUP BY status`
      ),
    ]);

    // Воронка: каждая заявка учитывается на своём этапе и на всех предыдущих
    const STAGE_OF = {
      new: 0,
      pending: 1,
      measurer_assigned: 2,
      date_agreed: 3,
      installation_rescheduled: 3,
      measurement_done: 4,
      closed: 5,
    };
    const stageCounts = [0, 0, 0, 0, 0, 0];
    for (const r of funnelRes.rows) {
      const idx = STAGE_OF[r.status];
      if (idx === undefined) continue;
      stageCounts[idx] += Number(r.cnt);
    }
    const funnel = FUNNEL_ORDER.map((status, idx) => {
      let v = 0;
      for (let i = idx; i < stageCounts.length; i++) v += stageCounts[i];
      return { status, value: v };
    });


    res.json({
      totals: {
        total: Number(totalsRes.rows[0].total),
        new_count: Number(totalsRes.rows[0].new_count),
        pending_count: Number(totalsRes.rows[0].pending_count),
        in_progress: Number(totalsRes.rows[0].in_progress),
        completed: Number(totalsRes.rows[0].completed),
        reclamations: Number(totalsRes.rows[0].reclamations),
      },
      weekly: weeklyRes.rows.map(r => ({
        day: r.day.toISOString().slice(0, 10),
        created: Number(r.created),
        done: Number(r.done),
      })),
      funnel,
    });
  } catch (err) {
    console.error('Dashboard stats error:', err);
    res.status(500).json({ error: 'Ошибка загрузки статистики' });
  }
});

// GET /api/dashboard/top-employees — полный список с количеством закрытых заявок
app.get('/api/dashboard/top-employees', auth, async (req, res) => {
  if (!['admin', 'manager'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  try {
    // Считаем по measurer_id и installer_id (1..4) — сколько закрытых заявок
    const { rows } = await pool.query(
      `WITH involved AS (
         SELECT measurer_id AS user_id FROM requests WHERE status IN ('closed', 'measurement_done') AND measurer_id IS NOT NULL
         UNION ALL
         SELECT installer_id   FROM requests WHERE status = 'closed' AND installer_id   IS NOT NULL
         UNION ALL
         SELECT installer_2_id FROM requests WHERE status = 'closed' AND installer_2_id IS NOT NULL
         UNION ALL
         SELECT installer_3_id FROM requests WHERE status = 'closed' AND installer_3_id IS NOT NULL
         UNION ALL
         SELECT installer_4_id FROM requests WHERE status = 'closed' AND installer_4_id IS NOT NULL
       )
       SELECT u.id, u.name, u.role, COUNT(i.user_id)::bigint AS completed
       FROM users u
       JOIN involved i ON i.user_id = u.id
       WHERE u.role IN ('measurer', 'installer')
       GROUP BY u.id, u.name, u.role
       ORDER BY completed DESC, u.name ASC`
    );
    res.json(rows.map(r => ({
      id: r.id,
      name: r.name,
      role: r.role === 'measurer' ? 'Замерщик' : 'Монтажник',
      completed: Number(r.completed),
    })));
  } catch (err) {
    console.error('Top employees error:', err);
    res.status(500).json({ error: 'Ошибка загрузки' });
  }
});

// GET /api/dashboard/top-partners — партнёры по количеству заявок (всего / закрыто)
app.get('/api/dashboard/top-partners', auth, async (req, res) => {
  if (!['admin', 'manager'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT u.id, u.name, COUNT(r.id)::bigint AS total,
              COUNT(r.id) FILTER (WHERE r.status = 'closed')::bigint AS completed
       FROM users u
       JOIN requests r ON r.partner_id = u.id
       WHERE u.role = 'partner' AND r.status <> 'cancelled'
       GROUP BY u.id, u.name
       ORDER BY total DESC, u.name ASC`
    );
    res.json(rows.map(r => ({ id: r.id, name: r.name, role: 'Партнёр', total: Number(r.total), completed: Number(r.completed) })));
  } catch (err) {
    console.error('Top partners error:', err);
    res.status(500).json({ error: 'Ошибка загрузки' });
  }
});

app.listen(PORT, () => {
  console.log('PrimeDoor API running on port ' + PORT);
});
