import assert from "node:assert/strict";
import test from "node:test";
import { D1Shim, migratedDb, migrationSql } from "./helpers/d1-shim.mjs";

const TABLES = ["authors", "categories", "articles", "article_revisions", "sync_log", "sync_nonces", "sync_requests", "redirects", "settings"];

test("الترحيل ينشئ كل الجداول", () => {
  const db = migratedDb();
  const names = db.rows("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name);
  for (const t of TABLES) assert.ok(names.includes(t), `الجدول ${t} مفقود`);
});

test("الترحيل لا يستورد محتوى: لا مقالات ولا تصنيفات، والمؤلف الافتراضي فقط", () => {
  const db = migratedDb();
  assert.equal(db.row("SELECT COUNT(*) AS c FROM articles").c, 0);
  assert.equal(db.row("SELECT COUNT(*) AS c FROM categories").c, 0);
  assert.equal(db.row("SELECT COUNT(*) AS c FROM redirects").c, 0);
  const authors = db.rows("SELECT author_id, name, status FROM authors");
  assert.deepEqual(authors.map((a) => ({ ...a })), [{ author_id: "blv-play", name: "BLV Play", status: "active" }]);
});

test("الترحيل قابل للتكرار بأمان (IF NOT EXISTS / INSERT OR IGNORE)", () => {
  const db = migratedDb();
  db.exec(migrationSql());
  assert.equal(db.row("SELECT COUNT(*) AS c FROM authors").c, 1);
});

test("المفاتيح الأجنبية وقيود CHECK مفعّلة", () => {
  const db = migratedDb();
  db.exec("INSERT INTO categories (name, created_at) VALUES ('c', 't')");
  const insert = (author, status) =>
    db.exec(
      `INSERT INTO articles (id, slug, title, excerpt, category_id, author_id, published_date, body, sections_json, status, created_at, updated_at)
       VALUES ('id-${author}-${status}', 's-${author}-${status}', 't', 'e', 1, '${author}', '2026-01-01', 'b', '[]', '${status}', 't', 't')`,
    );
  assert.throws(() => insert("nobody", "draft"), /FOREIGN KEY/i);
  assert.throws(() => insert("blv-play", "weird"), /CHECK/i);
  insert("blv-play", "draft");
  assert.equal(db.row("SELECT COUNT(*) AS c FROM articles").c, 1);
});

test("قيود الفرادة: slug وnonce وrequest_id وrev لكل مقال", () => {
  const db = migratedDb();
  db.exec("INSERT INTO sync_nonces (nonce, created_at) VALUES ('n1', 1)");
  assert.throws(() => db.exec("INSERT INTO sync_nonces (nonce, created_at) VALUES ('n1', 2)"), /UNIQUE/i);
  db.exec("INSERT INTO categories (name, created_at) VALUES ('c', 't')");
  const art = (id, slug) =>
    db.exec(
      `INSERT INTO articles (id, slug, title, excerpt, category_id, author_id, published_date, body, sections_json, status, created_at, updated_at)
       VALUES ('${id}', '${slug}', 't', 'e', 1, 'blv-play', '2026-01-01', 'b', '[]', 'draft', 't', 't')`,
    );
  art("a1", "same");
  assert.throws(() => art("a2", "same"), /UNIQUE/i);
  db.exec("INSERT INTO article_revisions (article_id, rev, snapshot, action, created_at) VALUES ('a1', 1, '{}', 'x', 't')");
  assert.throws(() => db.exec("INSERT INTO article_revisions (article_id, rev, snapshot, action, created_at) VALUES ('a1', 1, '{}', 'x', 't')"), /UNIQUE/i);
});

test("ملف الترحيل متوافق مع D1: لا BEGIN/COMMIT/PRAGMA/ATTACH ولا أي إدراج محتوى", () => {
  const sql = migrationSql().replace(/--.*$/gm, ""); // نتجاهل التعليقات
  for (const bad of [/\bBEGIN\b/i, /\bCOMMIT\b/i, /\bROLLBACK\b/i, /\bPRAGMA\b/i, /\bATTACH\b/i, /\bDROP\b/i, /\bDELETE\b/i]) {
    assert.doesNotMatch(sql, bad, `ممنوع في الترحيل: ${bad}`);
  }
  const inserts = sql.match(/INSERT[^;]*;/gi) || [];
  assert.equal(inserts.length, 1, "الإدراج الوحيد المسموح: المؤلف الافتراضي");
  assert.match(inserts[0], /authors/);
});

test("قاعدة بلا ترحيل لا تحتوي الجداول (تحقق من الغلاف نفسه)", () => {
  const db = new D1Shim();
  assert.equal(db.rows("SELECT name FROM sqlite_master WHERE type = 'table'").length, 0);
});
