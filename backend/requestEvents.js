// Кому и какое PUSH-уведомление отправить после сохранения заявки.
// Чистая функция: сравнивает заявку до и после сохранения, ничего не отправляет.

const INSTALLER_SLOTS = ['installer_id', 'installer_2_id', 'installer_3_id', 'installer_4_id'];

const EVENTS = [
  'measurement_assigned', 'installation_assigned', 'reclamation_assigned', 'executor_removed',
  'date_assigned', 'date_changed', 'request_cancelled',
  // события для менеджеров, администраторов и партнёров
  'request_created', 'work_done', 'status_changed', 'user_registered', 'partner_form', 'test',
];

const id = (v) => (v === null || v === undefined || v === '' ? null : String(v));
const installersOf = (r) => INSTALLER_SLOTS.map((k) => id(r[k])).filter(Boolean);
const executorsOf = (r) => [...new Set([id(r.measurer_id), ...installersOf(r)].filter(Boolean))];
const time = (v) => { if (!v) return null; const t = new Date(v).getTime(); return Number.isNaN(t) ? null : t; };

function formatDate(v) {
  const t = time(v);
  if (t === null) return 'не назначена';
  return new Date(t).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' });
}

// before/after — строки заявки до и после сохранения, actorRole — роль того, кто сохранил
function requestUpdateEvents(before, after, actorRole, labels = {}) {
  const statusLabels = labels.status || {};
  const typeLabels = labels.type || {};
  const out = [];
  const seen = new Set(); // один сотрудник получает одно уведомление за сохранение
  const base = { request_id: String(after.id), request_number: after.number };
  const place = `${after.client_name} — ${after.client_address}`;

  const toUser = (userId, event, title, body, url) => {
    if (!userId || seen.has(userId)) return;
    seen.add(userId);
    out.push({ userId, event, title, body, url, ...base });
  };
  const toRoles = (roles, event, title, body) => {
    out.push({ roles, event, title, body, url: `/admin/requests?search=${encodeURIComponent(after.number)}`, ...base });
  };

  const installersAfter = installersOf(after);
  const installersBefore = installersOf(before);
  const executorsAfter = executorsOf(after);
  const cabinet = (userId) => (installersAfter.includes(userId) ? 'installer' : 'measurer');
  const link = (userId) => `/${cabinet(userId)}?highlight=${after.id}`;
  const dateStr = formatDate(after.agreed_date);

  // Отмена заявки → все назначенные исполнители (замерщик и все четыре монтажника)
  if (after.status === 'cancelled' && before.status !== 'cancelled') {
    for (const uid of executorsAfter) {
      toUser(uid, 'request_cancelled', 'Заявка отменена', `Заявка ${after.number} была отменена.`, `/${cabinet(uid)}`);
    }
  }

  // Новый замерщик
  const measurerAfter = id(after.measurer_id);
  if (measurerAfter && measurerAfter !== id(before.measurer_id)) {
    toUser(measurerAfter, 'measurement_assigned', 'Новая заявка на замер', place, `/measurer?highlight=${after.id}`);
  }

  // Новые монтажники: только те, кого не было ни в одном из четырёх мест бригады
  const isReclamation = after.type === 'reclamation';
  for (const uid of installersAfter) {
    if (installersBefore.includes(uid)) continue;
    toUser(uid, isReclamation ? 'reclamation_assigned' : 'installation_assigned',
      isReclamation ? 'Новая рекламация' : 'Новый монтаж', `${place}, дата: ${dateStr}`, `/installer?highlight=${after.id}`);
  }

  // Снятие: был на заявке и больше не числится ни в одной роли. Перестановка внутри бригады снятием не считается
  for (const uid of executorsOf(before)) {
    if (executorsAfter.includes(uid)) continue;
    const wasInstaller = installersBefore.includes(uid);
    toUser(uid, 'executor_removed', 'Вы сняты с заявки', `Заявка ${after.number} передана другому исполнителю.`, wasInstaller ? '/installer' : '/measurer');
  }

  const dateChanged = time(after.agreed_date) !== null && time(after.agreed_date) !== time(before.agreed_date);
  const hadDate = time(before.agreed_date) !== null;

  // Дата назначена или перенесена менеджером → все назначенные исполнители
  if (dateChanged && ['admin', 'manager'].includes(actorRole)) {
    for (const uid of executorsAfter) {
      toUser(uid, hadDate ? 'date_changed' : 'date_assigned', `Дата по заявке ${after.number}`, `${dateStr} — ${place}`, link(uid));
    }
  }

  // Дата согласована или перенесена → менеджерам и администраторам
  if (dateChanged) {
    const action = hadDate ? 'перенесена' : 'согласована';
    toRoles(['admin', 'manager'], hadDate ? 'date_changed' : 'date_assigned', `Дата ${action}`, `Заявка ${after.number} — ${dateStr}`);
  }

  // Работа завершена → менеджерам и администраторам
  if (['measurement_done', 'closed'].includes(after.status) && before.status !== after.status) {
    toRoles(['admin', 'manager'], 'work_done', 'Работа завершена',
      `Заявка ${after.number} — ${typeLabels[after.type] || after.type}, ${statusLabels[after.status] || after.status}`);
  }

  // Смена статуса → партнёру
  if (after.status !== before.status && after.partner_id) {
    toUser(id(after.partner_id), 'status_changed', `Статус заявки ${after.number}`,
      `Новый статус: ${statusLabels[after.status] || after.status}`, `/partner?search=${encodeURIComponent(after.number)}`);
  }

  return out;
}

module.exports = { requestUpdateEvents, formatDate, INSTALLER_SLOTS, EVENTS };
