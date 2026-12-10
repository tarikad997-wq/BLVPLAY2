// غلاف اختبار فقط: يحاكي واجهة D1 (prepare/bind/first/all/run/batch) فوق node:sqlite (Node 22+).
// ليس بديلاً عن D1 الحقيقية: الاختبارات على Cloudflare نفسها تحتاج wrangler (انظر التقرير).
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const MIGRATION = new URL("../../migrations/0001_init.sql", import.meta.url);

function checkParams(params) {
  for (const p of params) {
    // D1 ترفض undefined وكذلك node:sqlite؛ نفشل مبكراً لنكشف الأخطاء.
    if (p === undefined) throw new TypeError("D1 shim: undefined bind parameter");
    if (typeof p === "boolean") throw new TypeError("D1 shim: boolean bind parameter");
  }
}

class Statement {
  constructor(sqlite, sql, params = []) {
    this.sqlite = sqlite;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    checkParams(params);
    return new Statement(this.sqlite, this.sql, params);
  }
  async first() {
    return this.sqlite.prepare(this.sql).get(...this.params) ?? null;
  }
  async all() {
    return { success: true, results: this.sqlite.prepare(this.sql).all(...this.params), meta: {} };
  }
  async run() {
    const r = this.sqlite.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(r.changes) } };
  }
}

export class D1Shim {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
  }
  exec(sql) {
    this.sqlite.exec(sql);
  }
  prepare(sql) {
    return new Statement(this.sqlite, sql);
  }
  /** مثل D1: تُنفَّذ كلها في معاملة واحدة؛ أي خطأ يُلغي الكل. */
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try {
      const results = [];
      for (const s of statements) results.push(await s.run());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
  // مساعدات للاختبارات فقط.
  rows(sql, ...params) {
    return this.sqlite.prepare(sql).all(...params);
  }
  row(sql, ...params) {
    return this.sqlite.prepare(sql).get(...params) ?? null;
  }
}

export function migratedDb() {
  const db = new D1Shim();
  db.exec(readFileSync(MIGRATION, "utf8"));
  return db;
}

export const migrationSql = () => readFileSync(MIGRATION, "utf8");
