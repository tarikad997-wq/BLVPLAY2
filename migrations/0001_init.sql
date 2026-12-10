-- BLV Play — Phase B1: مخطط D1 الأولي.
-- لا يستورد أي محتوى. الصف الوحيد المُدرج هو المؤلف الافتراضي «BLV Play».
-- متوافق مع D1 (SQLite): لا BEGIN/COMMIT ولا PRAGMA؛ wrangler يدير المعاملات.

CREATE TABLE IF NOT EXISTS authors (
  author_id   TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  bio         TEXT,
  avatar_url  TEXT,
  social_url  TEXT,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

INSERT OR IGNORE INTO authors (author_id, name, bio, avatar_url, social_url, status, created_at, updated_at)
VALUES ('blv-play', 'BLV Play', NULL, NULL, NULL, 'active', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z');

CREATE TABLE IF NOT EXISTS categories (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS articles (
  id                 TEXT PRIMARY KEY,
  slug               TEXT NOT NULL UNIQUE,
  title              TEXT NOT NULL,
  excerpt            TEXT NOT NULL,
  category_id        INTEGER NOT NULL REFERENCES categories(id),
  author_id          TEXT NOT NULL REFERENCES authors(author_id),
  published_date     TEXT NOT NULL,            -- YYYY-MM-DD (تاريخ النشر المعروض)
  cover_image        TEXT,
  image_alt          TEXT,
  body               TEXT NOT NULL,            -- النص المصدر (## عنوان / فقرات / ![alt](url))
  sections_json      TEXT NOT NULL,            -- [{heading, paragraphs[], image?}]
  related_json       TEXT NOT NULL DEFAULT '[]',
  seo_title          TEXT,
  seo_description    TEXT,
  status             TEXT NOT NULL CHECK (status IN ('draft', 'published', 'unpublished', 'deleted')),
  rev                INTEGER NOT NULL DEFAULT 1 CHECK (rev >= 1),
  source             TEXT NOT NULL DEFAULT 'sheet' CHECK (source IN ('sheet', 'legacy')),
  first_published_at TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  deleted_at         TEXT
);

CREATE INDEX IF NOT EXISTS idx_articles_status_date ON articles (status, published_date);
CREATE INDEX IF NOT EXISTS idx_articles_category ON articles (category_id);
CREATE INDEX IF NOT EXISTS idx_articles_author ON articles (author_id);

-- سجل كامل لكل حالة للمقال (يُكتب عند كل تغيير). الاسترجاع يكتب حالة جديدة ولا يمسح التاريخ.
CREATE TABLE IF NOT EXISTS article_revisions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  article_id  TEXT NOT NULL REFERENCES articles(id),
  rev         INTEGER NOT NULL,
  snapshot    TEXT NOT NULL,
  action      TEXT NOT NULL,
  editor      TEXT,
  request_id  TEXT,
  created_at  TEXT NOT NULL,
  UNIQUE (article_id, rev)
);

-- أعمدة sync_id/date/article_id/action/result/message تطابق تبويب Sync Log في الجدول.
CREATE TABLE IF NOT EXISTS sync_log (
  sync_id     TEXT PRIMARY KEY,
  created_at  TEXT NOT NULL,
  request_id  TEXT,
  editor      TEXT,
  article_id  TEXT,
  slug        TEXT,
  action      TEXT NOT NULL,
  result      TEXT NOT NULL CHECK (result IN ('ok', 'unchanged', 'conflict', 'rejected', 'error')),
  message     TEXT,
  rev_before  INTEGER,
  rev_after   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sync_log_created ON sync_log (created_at);
CREATE INDEX IF NOT EXISTS idx_sync_log_article ON sync_log (article_id);

-- حماية من إعادة تشغيل الطلبات (nonce يُستهلك مرة واحدة خلال نافذة الصلاحية).
CREATE TABLE IF NOT EXISTS sync_nonces (
  nonce       TEXT PRIMARY KEY,
  created_at  INTEGER NOT NULL                 -- ثوانٍ يونكس
);

CREATE INDEX IF NOT EXISTS idx_sync_nonces_created ON sync_nonces (created_at);

-- إعادة الإرسال الآمنة: نفس request_id يعيد النتيجة المخزّنة دون إعادة التنفيذ.
CREATE TABLE IF NOT EXISTS sync_requests (
  request_id     TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,
  body_hash      TEXT NOT NULL,
  response_json  TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

-- تحويلات 301 عند تغيير slug مقال سبق نشره (يستهلكها البناء لاحقاً).
CREATE TABLE IF NOT EXISTS redirects (
  from_slug   TEXT PRIMARY KEY,
  to_slug     TEXT NOT NULL,
  status      INTEGER NOT NULL DEFAULT 301,
  created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_redirects_to ON redirects (to_slug);

CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
