// Проверка публичных форм на роботов. Формы сайта шлют скрытое поле fax пустым;
// роботы, заполняющие все поля, выдают себя. Текст с командными вставками отклоняется.
const HONEYPOT_FIELD = 'fax';
const MAX_FIELD_LENGTH = 5000;
const INJECTION_RE = /\$\(|\$\{|`|<\s*script|\b(curl|wget|nslookup|ping)\s+\S|\|\s*(sh|bash)\b/i;

// Возвращает null, если всё в порядке, 'bot' — заполнена ловушка, 'text' — недопустимый текст
function checkPublicForm(body) {
  if (!body || typeof body !== 'object') return null;
  const trap = body[HONEYPOT_FIELD];
  if (typeof trap === 'string' ? trap.trim() !== '' : trap != null) return 'bot';
  for (const [key, value] of Object.entries(body)) {
    if (key === HONEYPOT_FIELD || typeof value !== 'string') continue;
    if (value.length > MAX_FIELD_LENGTH || INJECTION_RE.test(value)) return 'text';
  }
  return null;
}

// Отвечает сам и возвращает true, если запрос нужно прекратить
function rejectSpam(req, res, fakeSuccess) {
  const verdict = checkPublicForm(req.body);
  if (!verdict) return false;
  console.warn(`Spam blocked (${verdict}): ${req.method} ${req.path}`);
  if (verdict === 'bot') res.json(fakeSuccess);
  else res.status(400).json({ error: 'Текст содержит недопустимые символы' });
  return true;
}

// Города, в которых работает компания. Заявка с любым другим городом не видна
// ни в одном списке CRM, но попадает в счётчики дашборда.
const ALLOWED_CITIES = ['Москва', 'Санкт-Петербург'];
function isAllowedCity(city) {
  return ALLOWED_CITIES.includes(city);
}

module.exports = { checkPublicForm, rejectSpam, isAllowedCity, HONEYPOT_FIELD };
