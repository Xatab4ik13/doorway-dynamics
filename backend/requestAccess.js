// Что из заявки, её файлов и комментариев видит и может записать каждая роль.
// Чистые функции: сервер применяет их ко всем ответам и сохранениям заявок.

const STAFF = ['admin', 'manager'];
const isStaff = (role) => STAFF.includes(role);
// Этап, в который пишет исполнитель (и файлы, и комментарии)
const OWN_STAGE = { measurer: 'measurement', installer: 'installation', partner: 'partner' };

// Этап файла; у старых файлов без этапа он определяется типом заявки
function photoStage(photo, requestType) {
  const s = photo && photo.stage;
  if (['measurement', 'installation', 'partner'].includes(s)) return s;
  return requestType === 'measurement' ? 'measurement' : 'installation';
}

// Замерщик видит исходные файлы партнёра и файлы замера, файлы монтажа — нет
function photoVisible(role, photo, requestType) {
  if (role !== 'measurer') return true;
  return photoStage(photo, requestType) !== 'installation';
}

function photosForRole(role, photos, requestType) {
  if (!Array.isArray(photos)) return photos;
  if (isStaff(role)) return photos;
  return photos
    .filter((p) => photoVisible(role, p, requestType))
    .map((p) => { if (!p || typeof p !== 'object') return p; const { uploaded_by, ...rest } = p; return rest; });
}

// Заявка в том виде, в каком её получает пользователь
function requestForRole(user, row) {
  if (!row || !user || isStaff(user.role)) return row;
  const out = { ...row };
  if ('photos' in out) out.photos = photosForRole(user.role, out.photos, out.type);
  if (user.role === 'installer') {
    // монтажнику не отдаём ни имя, ни контакты, ни идентификатор партнёра
    delete out.partner_id; delete out.partner_name; delete out.partner_phone;
    delete out.amount; // стоимость из CRM не относится к собственной смете монтажника
  } else if (user.role === 'measurer') {
    delete out.partner_phone; // замерщик видит только название партнёра
  }
  return out;
}

// Отметка источника у новых файлов: кто загрузил (роль) хранится отдельно от этапа работ.
// Роль берётся из сессии, присланным source/uploaded_by не доверяем.
function stampPhotos(user, existing, incoming) {
  const stored = new Map((Array.isArray(existing) ? existing : []).filter((p) => p && p.url).map((p) => [p.url, p]));
  const seen = new Set();
  const out = [];
  for (const p of Array.isArray(incoming) ? incoming : []) {
    if (!p || !p.url || seen.has(p.url)) continue;
    seen.add(p.url);
    const { source, uploaded_by, ...rest } = p;
    const old = stored.get(p.url);
    if (old) {
      // уже сохранённый файл: источник и автор остаются прежними
      const item = { ...rest };
      if (old.source !== undefined) item.source = old.source;
      if (old.uploaded_by !== undefined) item.uploaded_by = old.uploaded_by;
      out.push(item);
    } else {
      out.push({ ...rest, stage: OWN_STAGE[user.role] || rest.stage, source: user.role, uploaded_by: user.id });
    }
  }
  return out;
}

// Замерщик читает комментарии этапа замера (и общие — в заявке на замер)
function commentVisible(role, comment, requestType) {
  if (role !== 'measurer') return true;
  return comment.stage === 'measurement' || (comment.stage === 'general' && requestType === 'measurement');
}

// Монтажнику не показываем, кто именно из партнёров написал комментарий
function commentForRole(role, comment) {
  if (role === 'installer' && comment.author_role === 'partner') {
    return { ...comment, author_id: null, author_name: 'Партнёр' };
  }
  return comment;
}

// Этап, в который роль пишет комментарий; null — писать в этот этап нельзя
function commentStage(role, requested, fallback = 'general') {
  const own = { measurer: 'measurement', installer: 'installation' }[role];
  const stage = ['measurement', 'installation', 'general'].includes(requested) ? requested : fallback;
  if (!own) return stage;
  if (stage === 'general' || stage === own) return own;
  return null;
}

module.exports = { requestForRole, photosForRole, photoVisible, photoStage, stampPhotos, commentVisible, commentForRole, commentStage };
