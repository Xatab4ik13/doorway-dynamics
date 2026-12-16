-- Исправление меток старых вложений: исходные файлы партнёра получают stage = 'partner', source = 'partner'.
-- Запускать под postgres: sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d primedoor_db -f photo_sources.sql
-- Повторный запуск безопасен. Прежние значения сохраняются в requests_photos_backup_1712.
BEGIN;

CREATE TABLE IF NOT EXISTS requests_photos_backup_1712 AS
  SELECT id, photos, updated_at FROM requests WHERE photos IS NOT NULL;

-- 1. По журналу загрузок (ключи повторных запросов приложения): кто загрузил файл
WITH log AS (
  SELECT k.response->>'url' AS url, u.id::text AS user_id, u.role
  FROM idempotency_keys k JOIN users u ON u.id::text = k.user_id
  WHERE k.path = '/api/upload' AND k.response->>'url' IS NOT NULL
), fixed AS (
  SELECT r.id, jsonb_agg(
    CASE WHEN l.url IS NULL THEN t.p
         ELSE t.p || jsonb_build_object('source', l.role, 'uploaded_by', l.user_id)
              || CASE WHEN l.role = 'partner' THEN '{"stage":"partner"}'::jsonb ELSE '{}'::jsonb END
    END ORDER BY t.ord) AS photos
  FROM requests r
  CROSS JOIN LATERAL jsonb_array_elements(r.photos::jsonb) WITH ORDINALITY AS t(p, ord)
  LEFT JOIN log l ON l.url = t.p->>'url'
  WHERE jsonb_typeof(r.photos::jsonb) = 'array'
  GROUP BY r.id
)
UPDATE requests r SET photos = f.photos FROM fixed f
WHERE r.id = f.id AND r.photos::jsonb IS DISTINCT FROM f.photos;

-- 2. Файлы, приложенные при создании заявки партнёра: папка requests/, время загрузки рядом
--    с временем создания заявки (автор у старых файлов не записан). Заявки Doorium не трогаем.
WITH fixed AS (
  SELECT r.id, jsonb_agg(
    CASE WHEN t.p->>'stage' IS DISTINCT FROM 'partner'
          AND t.p->>'source' IS NULL
          AND t.p->>'url' LIKE '%/requests/%'
          AND t.p->>'uploaded_at' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}'
          AND (t.p->>'uploaded_at')::timestamptz BETWEEN r.created_at - interval '30 minutes' AND r.created_at + interval '5 minutes'
         THEN t.p || '{"stage":"partner","source":"partner"}'::jsonb
         ELSE t.p END ORDER BY t.ord) AS photos
  FROM requests r
  CROSS JOIN LATERAL jsonb_array_elements(r.photos::jsonb) WITH ORDINALITY AS t(p, ord)
  WHERE r.partner_id IS NOT NULL AND r.external_system IS DISTINCT FROM 'doorium'
    AND jsonb_typeof(r.photos::jsonb) = 'array'
  GROUP BY r.id
)
UPDATE requests r SET photos = f.photos FROM fixed f
WHERE r.id = f.id AND r.photos::jsonb IS DISTINCT FROM f.photos;

-- 3. Те же файлы, перенесённые в повторные заявки и рекламации, получают ту же метку
WITH partner_urls AS (
  SELECT DISTINCT t.p->>'url' AS url
  FROM requests r CROSS JOIN LATERAL jsonb_array_elements(r.photos::jsonb) AS t(p)
  WHERE jsonb_typeof(r.photos::jsonb) = 'array' AND t.p->>'stage' = 'partner' AND t.p->>'source' = 'partner'
), fixed AS (
  SELECT r.id, jsonb_agg(
    CASE WHEN u.url IS NOT NULL THEN t.p || '{"stage":"partner","source":"partner"}'::jsonb ELSE t.p END ORDER BY t.ord) AS photos
  FROM requests r
  CROSS JOIN LATERAL jsonb_array_elements(r.photos::jsonb) WITH ORDINALITY AS t(p, ord)
  LEFT JOIN partner_urls u ON u.url = t.p->>'url'
  WHERE jsonb_typeof(r.photos::jsonb) = 'array'
  GROUP BY r.id
)
UPDATE requests r SET photos = f.photos FROM fixed f
WHERE r.id = f.id AND r.photos::jsonb IS DISTINCT FROM f.photos;

SELECT count(*) AS requests_changed
FROM requests r JOIN requests_photos_backup_1712 b ON b.id = r.id
WHERE r.photos::jsonb IS DISTINCT FROM b.photos::jsonb;

COMMIT;
