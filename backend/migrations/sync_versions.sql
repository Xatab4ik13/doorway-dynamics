-- Версии записей для офлайн-синхронизации: updated_at у заявок, комментариев и смет
-- меняется при каждом изменении строки, каким бы путём оно ни пришло (CRM, мост, приложение).
-- Выполнять один раз: sudo -u postgres psql -v ON_ERROR_STOP=1 -d primedoor_db -f sync_versions.sql
BEGIN;

ALTER TABLE requests ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE request_comments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE estimates ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

ALTER TABLE requests ALTER COLUMN updated_at SET DEFAULT NOW();
ALTER TABLE request_comments ALTER COLUMN updated_at SET DEFAULT NOW();
ALTER TABLE estimates ALTER COLUMN updated_at SET DEFAULT NOW();

UPDATE requests SET updated_at = COALESCE(created_at, NOW()) WHERE updated_at IS NULL;
UPDATE request_comments SET updated_at = COALESCE(created_at, NOW()) WHERE updated_at IS NULL;
UPDATE estimates SET updated_at = COALESCE(created_at, NOW()) WHERE updated_at IS NULL;

CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS requests_touch_updated_at ON requests;
CREATE TRIGGER requests_touch_updated_at BEFORE UPDATE ON requests
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

DROP TRIGGER IF EXISTS request_comments_touch_updated_at ON request_comments;
CREATE TRIGGER request_comments_touch_updated_at BEFORE UPDATE ON request_comments
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

DROP TRIGGER IF EXISTS estimates_touch_updated_at ON estimates;
CREATE TRIGGER estimates_touch_updated_at BEFORE UPDATE ON estimates
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Запросы, уже выполненные по Idempotency-Key (сервер создаёт таблицу и сам; здесь — на случай нехватки прав)
CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status_code INTEGER,
  response JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, key)
);

DO $$
DECLARE app_user TEXT;
BEGIN
  FOR app_user IN SELECT rolname FROM pg_roles WHERE rolcanlogin AND rolname NOT IN ('postgres') LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.idempotency_keys TO %I', app_user);
  END LOOP;
END $$;

COMMIT;
