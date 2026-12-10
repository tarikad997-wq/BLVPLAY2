import assert from "node:assert/strict";
import test from "node:test";
import { sha256Hex } from "../functions/_lib/auth.js";
import { classifyConstraintError } from "../functions/_lib/sync.js";
import { articleFields, call, item, makeEnv, requestId, rollback, sync } from "./helpers/signing.mjs";

const one = async (env, it) => (await sync(env, [it])).json.results[0];
const art = (env, id) => env.DB.row("SELECT a.*, c.name AS category FROM articles a JOIN categories c ON c.id = a.category_id WHERE a.id = ?", id);
const revs = (env, id) => env.DB.rows("SELECT rev, action, editor FROM article_revisions WHERE article_id = ? ORDER BY rev", id).map((r) => ({ ...r }));
const logs = (env) => env.DB.rows("SELECT * FROM sync_log ORDER BY created_at, rowid");

test("إنشاء مسودة جديدة: rev=1، نسخة، سجل، تصنيف، وبقية الجداول سليمة", async () => {
  const env = makeEnv();
  const it = item({ action: "update" });
  const r = await one(env, it);
  assert.equal(r.result, "ok");
  assert.equal(r.rev, 1);
  const row = art(env, it.id);
  assert.equal(row.status, "draft");
  assert.equal(row.author_id, "blv-play");
  assert.equal(row.category, "الكرة المغربية");
  assert.equal(row.source, "sheet");
  assert.equal(row.first_published_at, null);
  assert.equal(JSON.parse(row.sections_json).length, 2);
  assert.deepEqual(revs(env, it.id), [{ rev: 1, action: "update", editor: "editor@example.com" }]);
  const log = logs(env);
  assert.equal(log.length, 1);
  assert.equal(log[0].result, "ok");
  assert.equal(log[0].article_id, it.id);
  assert.equal(log[0].rev_after, 1);
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM categories").c, 1);
});

test("النشر يضبط الحالة وتاريخ أول نشر؛ والتحديث يحافظ على الحالة", async () => {
  const env = makeEnv();
  const it = item({ action: "publish" });
  assert.equal((await one(env, it)).rev, 1);
  const first = art(env, it.id);
  assert.equal(first.status, "published");
  assert.ok(first.first_published_at);
  const upd = await one(env, { ...it, action: "update", base_rev: 1, article: articleFields({ title: "عنوان معدّل للمقال التجريبي" }) });
  assert.equal(upd.result, "ok");
  assert.equal(art(env, it.id).status, "published", "update لا يغيّر الحالة");
  assert.equal(art(env, it.id).first_published_at, first.first_published_at);
});

test("تعارض rev: base_rev قديم يُرفض بلا استبدال", async () => {
  const env = makeEnv();
  const it = item({ action: "publish" });
  await one(env, it);
  await one(env, { ...it, base_rev: 1, article: articleFields({ title: "تعديل أول للمقال التجريبي" }) });
  const stale = await one(env, { ...it, base_rev: 1, article: articleFields({ title: "تعديل متأخر من نسخة قديمة" }) });
  assert.equal(stale.result, "conflict");
  assert.equal(stale.current_rev, 2);
  assert.equal(art(env, it.id).title, "تعديل أول للمقال التجريبي");
  assert.equal(revs(env, it.id).length, 2);
  assert.equal(logs(env).filter((l) => l.result === "conflict").length, 1);
});

test("صف جديد بـ base_rev ≠ 0 أو بمعرّف جديد لمقال موجود لا يكرّر ولا يستبدل", async () => {
  const env = makeEnv();
  const a = item({ action: "publish" });
  await one(env, a);
  const wrongRev = await one(env, item({ base_rev: 3, article: articleFields({ slug: "another-slug" }) }));
  assert.equal(wrongRev.result, "rejected");
  assert.equal(wrongRev.message, "unknown_article");
  const dup = await one(env, item({ article: articleFields() })); // معرّف جديد وslug مستخدم
  assert.equal(dup.result, "rejected");
  assert.equal(dup.message, "slug_taken");
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM articles").c, 1);
  assert.equal(art(env, a.id).title, "عنوان مقال تجريبي للاختبار");
});

test("إعادة إرسال نفس المحتوى: unchanged بلا نسخة جديدة ولا رفع rev", async () => {
  const env = makeEnv();
  const it = item({ action: "publish" });
  await one(env, it);
  const again = await one(env, { ...it, base_rev: 1 });
  assert.equal(again.result, "unchanged");
  assert.equal(again.rev, 1);
  assert.equal(revs(env, it.id).length, 1);
});

test("حماية الـ slug: تغيير slug منشور يتطلب علامة صريحة وينشئ تحويل 301", async () => {
  const env = makeEnv();
  const it = item({ action: "publish" });
  await one(env, it);
  const blocked = await one(env, { ...it, base_rev: 1, article: articleFields({ slug: "new-slug" }) });
  assert.equal(blocked.message, "slug_change_not_allowed");
  assert.equal(art(env, it.id).slug, "test-article-one");

  const ok = await one(env, { ...it, base_rev: 1, allow_slug_change: true, article: articleFields({ slug: "new-slug" }) });
  assert.equal(ok.result, "ok");
  assert.equal(art(env, it.id).slug, "new-slug");
  assert.deepEqual(env.DB.rows("SELECT from_slug, to_slug, status FROM redirects").map((r) => ({ ...r })), [{ from_slug: "test-article-one", to_slug: "new-slug", status: 301 }]);

  // الـ slug القديم محجوز: لا يستطيع مقال آخر أخذه.
  const taken = await one(env, item({ article: articleFields({ slug: "test-article-one" }) }));
  assert.equal(taken.message, "slug_reserved");
});

test("مسودة لم تُنشر يمكن تغيير slug لها بحرية بلا تحويل", async () => {
  const env = makeEnv();
  const it = item({ action: "update" });
  await one(env, it);
  const r = await one(env, { ...it, base_rev: 1, article: articleFields({ slug: "draft-renamed" }) });
  assert.equal(r.result, "ok");
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM redirects").c, 0);
});

test("إلغاء النشر: يتطلب مقالاً منشوراً، يحفظ المحتوى ويسجّل نسخة", async () => {
  const env = makeEnv();
  const draft = item({ action: "update" });
  await one(env, draft);
  assert.equal((await one(env, { id: draft.id, action: "unpublish", base_rev: 1 })).message, "not_published");

  const pub = item({ action: "publish", article: articleFields({ slug: "second-one" }) });
  await one(env, pub);
  const r = await one(env, { id: pub.id, action: "unpublish", base_rev: 1 });
  assert.equal(r.result, "ok");
  assert.equal(art(env, pub.id).status, "unpublished");
  assert.equal(art(env, pub.id).title, "عنوان مقال تجريبي للاختبار");
  assert.equal(revs(env, pub.id).length, 2);
  assert.equal((await one(env, { id: pub.id, action: "unpublish", base_rev: 2 })).message, "not_published");
});

test("الحذف ناعم فقط ويتطلب تأكيد الـ slug؛ المحذوف لا يُحدَّث ولا يُحذف ثانية", async () => {
  const env = makeEnv();
  const it = item({ action: "publish" });
  await one(env, it);
  assert.equal((await one(env, { id: it.id, action: "delete", base_rev: 1, confirm_slug: "wrong-slug" })).message, "confirm_slug_mismatch");
  assert.equal((await one(env, { id: it.id, action: "delete", base_rev: 1 })).result, "rejected");
  assert.equal(art(env, it.id).status, "published");

  const r = await one(env, { id: it.id, action: "delete", base_rev: 1, confirm_slug: "test-article-one" });
  assert.equal(r.result, "ok");
  const row = art(env, it.id);
  assert.equal(row.status, "deleted");
  assert.ok(row.deleted_at);
  assert.equal(row.title, "عنوان مقال تجريبي للاختبار", "الصف والمحتوى باقيان");
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM articles").c, 1);

  assert.equal((await one(env, { id: it.id, action: "delete", base_rev: 2, confirm_slug: "test-article-one" })).message, "already_deleted");
  assert.equal((await one(env, { ...it, base_rev: 2 })).message, "article_deleted");
  assert.equal((await one(env, { id: "art-99999999", action: "delete", base_rev: 1, confirm_slug: "x-y" })).message, "not_found");
});

test("مؤلف غير موجود/غير نشط، ومقال مرتبط غير موجود، يُرفضان؛ والموجود يُقبل", async () => {
  const env = makeEnv();
  assert.equal((await one(env, item({ article: articleFields({ author: "ghost-author" }) }))).message, "unknown_author");
  env.DB.exec("INSERT INTO authors (author_id, name, status, created_at, updated_at) VALUES ('off-author', 'Off', 'inactive', 't', 't')");
  env.DB.exec("INSERT INTO authors (author_id, name, status, created_at, updated_at) VALUES ('real-author', 'Real', 'active', 't', 't')");
  assert.equal((await one(env, item({ article: articleFields({ author: "off-author" }) }))).message, "unknown_author");
  const okAuthor = item({ article: articleFields({ author: "real-author" }) });
  assert.equal((await one(env, okAuthor)).result, "ok");
  assert.equal(art(env, okAuthor.id).author_id, "real-author");

  const missingRelated = await one(env, item({ article: articleFields({ slug: "rel-one", related: "does-not-exist" }) }));
  assert.equal(missingRelated.message, "related_not_found");
  const okRelated = await one(env, item({ article: articleFields({ slug: "rel-two", related: "test-article-one" }) }));
  assert.equal(okRelated.result, "ok");
});

test("حمولة غير صالحة داخل عنصر: رُفضت مع أخطاء الحقول، وبقية العناصر تُنفَّذ (نجاح جزئي)", async () => {
  const env = makeEnv();
  const good = item({ article: articleFields({ slug: "good-one" }) });
  const bad = item({ article: articleFields({ slug: "bad-one", title: "عنوان <script>alert(1)</script> طويل" }) });
  const res = await sync(env, [bad, good]);
  assert.equal(res.status, 200);
  assert.equal(res.json.results[0].result, "rejected");
  assert.ok(res.json.results[0].errors.some((e) => e.field === "title" && e.code === "html_not_allowed"));
  assert.equal(res.json.results[1].result, "ok");
  assert.equal(art(env, bad.id), null);
  assert.ok(art(env, good.id));
  const rejectedLog = logs(env).find((l) => l.result === "rejected");
  assert.ok(rejectedLog && rejectedLog.article_id === bad.id);
});

test("طلب بحمولة بنيوية خاطئة: 400 ولا يُكتب شيء", async () => {
  const env = makeEnv();
  const tooMany = Array.from({ length: 21 }, () => item());
  assert.equal((await sync(env, tooMany)).status, 400);
  const dupId = item();
  assert.equal((await sync(env, [dupId, dupId])).json.errors[0].code, "duplicate_id");
  assert.equal((await call(env, "sync", { body: { request_id: "bad", items: [item()] } })).status, 400);
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM articles").c, 0);
  assert.equal(logs(env).length, 0);
});

test("idempotency: نفس request_id ونفس الجسم يعيد النتيجة المخزّنة دون تنفيذ؛ جسم مختلف 409", async () => {
  const env = makeEnv();
  const body = { request_id: "req-idem-0001-abcdef", items: [item({ action: "publish" })] };
  const first = await call(env, "sync", { body });
  assert.equal(first.status, 200);
  const retry = await call(env, "sync", { body }); // nonce جديد، نفس request_id
  assert.equal(retry.status, 200);
  assert.equal(retry.json.replayed, true);
  assert.deepEqual(retry.json.results, first.json.results);
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM article_revisions").c, 1);

  const different = await call(env, "sync", { body: { ...body, items: [item({ action: "publish", article: articleFields({ slug: "other-slug" }) })] } });
  assert.equal(different.status, 409);
  assert.equal(different.json.error, "request_id_reused");
});

test("استرجاع نسخة سابقة: يكتب نسخة جديدة ويحفظ كل التاريخ", async () => {
  const env = makeEnv();
  const it = item({ action: "publish" });
  await one(env, it); // rev 1: العنوان الأصلي
  await one(env, { ...it, base_rev: 1, article: articleFields({ title: "العنوان الثاني للمقال التجريبي" }) }); // rev 2
  await one(env, { ...it, base_rev: 2, article: articleFields({ title: "العنوان الثالث للمقال التجريبي" }) }); // rev 3

  const res = await rollback(env, { article_id: it.id, target_rev: 1, base_rev: 3 });
  assert.equal(res.json.result.result, "ok");
  assert.equal(res.json.result.rev, 4);
  const row = art(env, it.id);
  assert.equal(row.title, "عنوان مقال تجريبي للاختبار");
  assert.equal(row.rev, 4);
  assert.equal(row.status, "published");
  assert.deepEqual(revs(env, it.id).map((r) => r.rev), [1, 2, 3, 4]);
  assert.equal(revs(env, it.id)[3].action, "rollback:to-1");
  // ويمكن «التراجع عن التراجع» إلى النسخة 3
  const back = await rollback(env, { article_id: it.id, target_rev: 3, base_rev: 4 });
  assert.equal(back.json.result.result, "ok");
  assert.equal(art(env, it.id).title, "العنوان الثالث للمقال التجريبي");
});

test("الاسترجاع: base_rev قديم، نسخة غير موجودة، النسخة الحالية، ومقال مجهول", async () => {
  const env = makeEnv();
  const it = item({ action: "publish" });
  await one(env, it);
  await one(env, { ...it, base_rev: 1, article: articleFields({ title: "العنوان الثاني للمقال التجريبي" }) });
  assert.equal((await rollback(env, { article_id: it.id, target_rev: 1, base_rev: 1 })).json.result.result, "conflict");
  assert.equal((await rollback(env, { article_id: it.id, target_rev: 99, base_rev: 2 })).json.result.message, "revision_not_found");
  assert.equal((await rollback(env, { article_id: it.id, target_rev: 2, base_rev: 2 })).json.result.message, "already_at_revision");
  assert.equal((await rollback(env, { article_id: "art-99999999", target_rev: 1, base_rev: 1 })).json.result.message, "not_found");
  assert.equal(art(env, it.id).rev, 2, "لا تغيير بعد كل المحاولات المرفوضة");
});

test("استرجاع مقال محذوف ناعماً إلى حالته المنشورة", async () => {
  const env = makeEnv();
  const it = item({ action: "publish" });
  await one(env, it);
  await one(env, { id: it.id, action: "delete", base_rev: 1, confirm_slug: "test-article-one" });
  assert.equal(art(env, it.id).status, "deleted");
  const res = await rollback(env, { article_id: it.id, target_rev: 1, base_rev: 2 });
  assert.equal(res.json.result.result, "ok");
  const row = art(env, it.id);
  assert.equal(row.status, "published");
  assert.equal(row.deleted_at, null);
  assert.equal(row.rev, 3);
});

test("استرجاع slug قديم بعد إعادة التسمية يعيد الوضع ويعدّل التحويلات", async () => {
  const env = makeEnv();
  const it = item({ action: "publish" });
  await one(env, it);
  await one(env, { ...it, base_rev: 1, allow_slug_change: true, article: articleFields({ slug: "renamed-slug" }) });
  const res = await rollback(env, { article_id: it.id, target_rev: 1, base_rev: 2 });
  assert.equal(res.json.result.result, "ok");
  assert.equal(art(env, it.id).slug, "test-article-one");
  assert.deepEqual(env.DB.rows("SELECT from_slug, to_slug FROM redirects").map((r) => ({ ...r })), [{ from_slug: "renamed-slug", to_slug: "test-article-one" }]);
});

test("استرجاع إلى slug صار مستخدماً لمقال آخر يُرفض", async () => {
  const env = makeEnv();
  const a = item({ action: "update" }); // مسودة: لا تحويل عند تغيير slug
  await one(env, a);
  await one(env, { ...a, base_rev: 1, article: articleFields({ slug: "a-renamed" }) });
  const other = await one(env, item({ action: "publish", article: articleFields({ slug: "test-article-one" }) }));
  assert.equal(other.result, "ok");
  const res = await rollback(env, { article_id: a.id, target_rev: 1, base_rev: 2 });
  assert.equal(res.json.result.result, "rejected");
  assert.equal(res.json.result.message, "slug_taken");
  assert.equal(art(env, a.id).slug, "a-renamed");
});

test("ذرّية الكتابة: فشل إدراج النسخة يلغي تحديث المقال بالكامل", async () => {
  const env = makeEnv();
  const it = item({ action: "publish" });
  await one(env, it);
  // نسخة «شاذة» محجوزة مسبقاً تجعل إدراج النسخة 2 يخالف قيد الفرادة داخل الدفعة.
  env.DB.exec(`INSERT INTO article_revisions (article_id, rev, snapshot, action, created_at) VALUES ('${it.id}', 2, '{}', 'junk', 't')`);
  const r = await one(env, { ...it, base_rev: 1, article: articleFields({ title: "تعديل لن يُحفظ للمقال التجريبي" }) });
  assert.equal(r.result, "conflict");
  assert.equal(art(env, it.id).title, "عنوان مقال تجريبي للاختبار");
  assert.equal(art(env, it.id).rev, 1);
});

test("نتائج الاستجابة لا تسرّب حقولاً داخلية، والسجل يطابق أعمدة تبويب Sync Log", async () => {
  const env = makeEnv();
  const res = await sync(env, [item({ action: "publish" })]);
  const entry = res.json.results[0];
  assert.deepEqual(Object.keys(entry).sort(), ["action", "id", "message", "result", "rev", "slug"]);
  const cols = Object.keys(logs(env)[0]);
  for (const c of ["sync_id", "created_at", "article_id", "action", "result", "message"]) assert.ok(cols.includes(c), c);
  assert.ok(requestId().startsWith("req-"));
});

// ============================================================ مراجعة B1: المشكلات الخمس

const LEAK = /constraint|UNIQUE|FOREIGN|SQLITE|CHECK|NOT NULL|article_revisions|articles\.|sync_requests/i;
const noLeak = (res) => assert.doesNotMatch(res.text, LEAK, "تفاصيل قاعدة البيانات ظهرت للمستخدم");
const allRevisions = (env) => env.DB.rows("SELECT article_id, rev, snapshot, action, editor, created_at FROM article_revisions ORDER BY article_id, rev").map((r) => ({ ...r }));
const tamper = (env, id, rev, mutate) => {
  const row = env.DB.row("SELECT snapshot FROM article_revisions WHERE article_id = ? AND rev = ?", id, rev);
  const snap = JSON.parse(row.snapshot);
  mutate(snap);
  env.DB.sqlite.prepare("UPDATE article_revisions SET snapshot = ? WHERE article_id = ? AND rev = ?").run(JSON.stringify(snap), id, rev);
};
/** ينفّذ hook مرة واحدة قبل أول db.batch (لمحاكاة سباق بين الفحص والكتابة). */
const beforeBatch = (env, hook) => {
  const real = env.DB.batch.bind(env.DB);
  let done = false;
  env.DB.batch = async (statements) => {
    if (!done) {
      done = true;
      await hook();
    }
    return real(statements);
  };
};
/** مقال منشور ثم تعديل (rev 1 و2) ليكون لدينا نسخة قديمة قابلة للاسترجاع. */
async function twoRevisions(env, over = {}) {
  const it = item({ action: "publish", ...over });
  await one(env, it);
  await one(env, { ...it, base_rev: 1, article: articleFields({ ...(over.article || {}), title: "العنوان الثاني للمقال التجريبي" }) });
  return it;
}

// ---------------------------------------------------------------- 1) related

test("related: المرجع الذاتي بالـ slug نفسه يُرفض ولا يُكتب شيء", async () => {
  const env = makeEnv();
  const r = await one(env, item({ action: "publish", article: articleFields({ related: "test-article-one" }) }));
  assert.equal(r.result, "rejected");
  assert.ok(r.errors.some((e) => e.field === "related" && e.code === "self_reference"));
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM articles").c, 0);
});

test("related: المرجع الذاتي بالـ slug القديم أثناء إعادة التسمية يُرفض", async () => {
  const env = makeEnv();
  const it = item({ action: "publish" });
  await one(env, it);
  const r = await one(env, { ...it, base_rev: 1, allow_slug_change: true, article: articleFields({ slug: "renamed-one", related: "test-article-one" }) });
  assert.equal(r.result, "rejected");
  assert.equal(r.message, "related_self_reference");
  assert.equal(art(env, it.id).slug, "test-article-one");
  assert.equal(art(env, it.id).rev, 1);
});

test("related: مقال محذوف يُرفض، والمسودة وغير المنشور مقبولان، والمقال الآخر الموجود مقبول", async () => {
  const env = makeEnv();
  const target = item({ action: "publish", article: articleFields({ slug: "target-one" }) });
  const draft = item({ action: "update", article: articleFields({ slug: "draft-one" }) });
  const unpub = item({ action: "publish", article: articleFields({ slug: "unpub-one" }) });
  await sync(env, [target, draft, unpub]);
  await one(env, { id: unpub.id, action: "unpublish", base_rev: 1 });
  await one(env, { id: target.id, action: "delete", base_rev: 1, confirm_slug: "target-one" });

  const deleted = await one(env, item({ article: articleFields({ slug: "rel-a", related: "target-one" }) }));
  assert.equal(deleted.message, "related_not_found", "الهدف محذوف");
  assert.equal((await one(env, item({ article: articleFields({ slug: "rel-b", related: "draft-one,unpub-one" }) }))).result, "ok");
  assert.equal((await one(env, item({ article: articleFields({ slug: "rel-c", related: "missing-one" }) }))).message, "related_not_found");
});

// ---------------------------------------------------------------- 2) الاسترجاع

test("rollback: نسخة بمحتوى غير صالح (HTML) تُرفض، ولا تتغير أي نسخة محفوظة", async () => {
  const env = makeEnv();
  const it = await twoRevisions(env);
  tamper(env, it.id, 1, (s) => { s.title = "<script>alert(1)</script> عنوان"; });
  const before = allRevisions(env);
  const res = await rollback(env, { article_id: it.id, target_rev: 1, base_rev: 2 });
  assert.equal(res.json.result.result, "rejected");
  assert.match(res.json.result.message, /^revision_invalid/);
  assert.ok(res.json.result.errors.some((e) => e.field === "title" && e.code === "html_not_allowed"));
  assert.equal(art(env, it.id).title, "العنوان الثاني للمقال التجريبي");
  assert.equal(art(env, it.id).rev, 2);
  assert.deepEqual(allRevisions(env), before, "سجلات revisions لم تُعدَّل");
});

test("rollback: كل أنواع البيانات غير الصالحة في النسخة تُرفض", async () => {
  const cases = [
    ["date", (s) => { s.date = "3026-01-01"; }, "date"],
    ["body", (s) => { s.body = "نص بلا عنوان قسم يكفي طوله للحد الأدنى للنص هنا في الاختبار الحالي تماماً."; }, "body"],
    ["image", (s) => { s.cover_image = "https://evil.example.org/a.jpg"; }, "cover_image"],
    ["related-self", (s) => { s.related = [s.slug]; }, "related"],
    ["author-format", (s) => { s.author_id = "BAD AUTHOR"; }, "author"],
  ];
  for (const [name, mutate, field] of cases) {
    const env = makeEnv();
    const it = await twoRevisions(env);
    tamper(env, it.id, 1, mutate);
    const before = allRevisions(env);
    const res = await rollback(env, { article_id: it.id, target_rev: 1, base_rev: 2 });
    assert.equal(res.json.result.result, "rejected", name);
    assert.ok(res.json.result.errors.some((e) => e.field === field), `${name}: ${JSON.stringify(res.json.result.errors)}`);
    assert.equal(art(env, it.id).rev, 2, name);
    assert.deepEqual(allRevisions(env), before, name);
  }
});

test("rollback: شكل النسخة التالف ما زال يُرفض (revision_corrupt)", async () => {
  const env = makeEnv();
  const it = await twoRevisions(env);
  tamper(env, it.id, 1, (s) => { delete s.title; });
  assert.equal((await rollback(env, { article_id: it.id, target_rev: 1, base_rev: 2 })).json.result.message, "revision_corrupt");
  env.DB.sqlite.prepare("UPDATE article_revisions SET snapshot = 'not json' WHERE article_id = ? AND rev = 1").run(it.id);
  assert.equal((await rollback(env, { article_id: it.id, target_rev: 1, base_rev: 2 })).json.result.message, "revision_corrupt");
  const env2 = makeEnv();
  const it2 = await twoRevisions(env2);
  tamper(env2, it2.id, 1, (snap) => { snap.slug = "Bad Slug"; });
  assert.equal((await rollback(env2, { article_id: it2.id, target_rev: 1, base_rev: 2 })).json.result.message, "revision_corrupt", "slug غير صالح يُلتقط بفحص الشكل");
});

test("rollback: مؤلف النسخة غير نشط أو غير موجود يُرفض", async () => {
  const env = makeEnv();
  env.DB.exec("INSERT INTO authors (author_id, name, status, created_at, updated_at) VALUES ('temp-author', 'Temp', 'active', 't', 't')");
  const it = await twoRevisions(env, { article: articleFields({ author: "temp-author" }) });
  env.DB.exec("UPDATE authors SET status = 'inactive' WHERE author_id = 'temp-author'");
  const before = allRevisions(env);
  const res = await rollback(env, { article_id: it.id, target_rev: 1, base_rev: 2 });
  assert.equal(res.json.result.message, "unknown_author");
  assert.deepEqual(allRevisions(env), before);
});

test("rollback: مقال مرتبط صار محذوفاً أو مفقوداً، أو يشير إلى المقال نفسه باسمه الحالي، يُرفض", async () => {
  // (أ) المرتبط محذوف بعد أخذ النسخة
  let env = makeEnv();
  const rel = item({ action: "publish", article: articleFields({ slug: "related-target" }) });
  await one(env, rel);
  const a = await twoRevisions(env, { article: articleFields({ slug: "main-article", related: "related-target" }) });
  await one(env, { id: rel.id, action: "delete", base_rev: 1, confirm_slug: "related-target" });
  let res = await rollback(env, { article_id: a.id, target_rev: 1, base_rev: 2 });
  assert.equal(res.json.result.message, "related_not_found");

  // (ب) المرتبط في النسخة يشير إلى slug المقال الحالي بعد إعادة التسمية (مرجع ذاتي بالمعرّف)
  env = makeEnv();
  const it = item({ action: "publish" });
  await one(env, it);
  await one(env, { ...it, base_rev: 1, allow_slug_change: true, article: articleFields({ slug: "renamed-slug" }) });
  tamper(env, it.id, 1, (s) => { s.related = ["renamed-slug"]; });
  res = await rollback(env, { article_id: it.id, target_rev: 1, base_rev: 2 });
  assert.equal(res.json.result.message, "related_self_reference");
  assert.equal(art(env, it.id).slug, "renamed-slug");
});

test("rollback: النسخة السليمة القديمة ما زالت تُسترجع، وsections تُشتق من body لا من JSON المخزّن، والتاريخ كله محفوظ", async () => {
  const env = makeEnv();
  const it = await twoRevisions(env);
  tamper(env, it.id, 1, (s) => { s.sections = [{ heading: "مُزوَّر", paragraphs: ["لا يجب أن يصل لقاعدة البيانات"] }]; });
  const before = allRevisions(env);
  const res = await rollback(env, { article_id: it.id, target_rev: 1, base_rev: 2 });
  assert.equal(res.json.result.result, "ok");
  const row = art(env, it.id);
  assert.equal(row.rev, 3);
  assert.equal(row.title, "عنوان مقال تجريبي للاختبار");
  const sections = JSON.parse(row.sections_json);
  assert.deepEqual(sections.map((s) => s.heading), ["المقدمة", "الخاتمة"], "الأقسام من body المتحقَّق منه");
  const after = allRevisions(env);
  assert.deepEqual(after.slice(0, before.length), before, "النسخ السابقة لم تتغير");
  assert.equal(after.length, before.length + 1);
});

// ---------------------------------------------------------------- 3) request_id المتزامن

test("request_id: طلبان متطابقان متزامنان لا يُنفَّذان مرتين؛ الثاني 409 request_in_progress ثم إعادة النتيجة المخزّنة", async () => {
  const env = makeEnv();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let signalStarted;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const real = env.DB.batch.bind(env.DB);
  let first = true;
  env.DB.batch = async (statements) => {
    if (first) {
      first = false;
      signalStarted();
      await gate; // الطلب الأول معلّق في منتصف التنفيذ
    }
    return real(statements);
  };
  const body = { request_id: "req-race-0001-abcdef", items: [item({ action: "publish" })] };
  const p1 = call(env, "sync", { body });
  await started;
  const r2 = await call(env, "sync", { body }); // نفس request_id ونفس الجسم، nonce جديد
  assert.equal(r2.status, 409);
  assert.equal(r2.json.error, "request_in_progress");
  release();
  const r1 = await p1;
  assert.equal(r1.status, 200);
  assert.equal(r1.json.results[0].result, "ok", "الطلب الأول لا يفشل بسبب منافسه");
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM articles").c, 1);
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM article_revisions").c, 1);
  assert.deepEqual(env.DB.rows("SELECT result FROM sync_log").map((r) => r.result), ["ok"]);

  const r3 = await call(env, "sync", { body });
  assert.equal(r3.status, 200);
  assert.equal(r3.json.replayed, true);
  assert.deepEqual(r3.json.results, r1.json.results);
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM article_revisions").c, 1);
});

test("request_id: نفس المعرّف مع جسم مختلف أو kind مختلف يُرفض (أثناء التنفيذ أو بعده)", async () => {
  const env = makeEnv();
  const id = "req-reuse-0001-abcdef";
  const a = { request_id: id, items: [item({ action: "publish" })] };
  const raw = JSON.stringify(a);
  // حجز «قيد التنفيذ» لطلب آخر بجسم مختلف
  env.DB.exec(`INSERT INTO sync_requests (request_id, kind, body_hash, response_json, created_at) VALUES ('${id}', 'sync', 'different-hash', '', '2026-12-08T10:00:00.000Z')`);
  assert.equal((await call(env, "sync", { rawBody: raw })).json.error, "request_id_reused");
  // kind مختلف مع نفس المعرّف والجسم
  const hash = await sha256Hex(raw);
  env.DB.exec(`UPDATE sync_requests SET body_hash = '${hash}', kind = 'rollback' WHERE request_id = '${id}'`);
  assert.equal((await call(env, "sync", { rawBody: raw })).json.error, "request_id_reused");
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM articles").c, 0);
  // وبعد اكتمال طلب حقيقي: جسم مختلف 409، وkind مختلف (rollback بنفس المعرّف) 409
  const env2 = makeEnv();
  assert.equal((await call(env2, "sync", { rawBody: raw })).status, 200);
  assert.equal((await call(env2, "sync", { body: { ...a, items: [item({ action: "publish", article: articleFields({ slug: "other-one" }) })] } })).json.error, "request_id_reused");
  assert.equal((await call(env2, "rollback", { body: { request_id: id, article_id: "art-00000099", target_rev: 1, base_rev: 1 } })).json.error, "request_id_reused");
});

test("request_id: حجز قيد التنفيذ حديث لا يُنفَّذ، والحجز المتروك القديم يُستعاد وينفَّذ مرة واحدة", async () => {
  const env = makeEnv();
  const id = "req-stale-0001-abcdef";
  const raw = JSON.stringify({ request_id: id, items: [item({ action: "publish" })] });
  const hash = await sha256Hex(raw);
  env.DB.exec(`INSERT INTO sync_requests (request_id, kind, body_hash, response_json, created_at) VALUES ('${id}', 'sync', '${hash}', '', '2026-12-08T09:59:30.000Z')`);
  const fresh = await call(env, "sync", { rawBody: raw });
  assert.equal(fresh.status, 409);
  assert.equal(fresh.json.error, "request_in_progress");
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM articles").c, 0);

  env.DB.exec(`UPDATE sync_requests SET created_at = '2026-12-08T09:50:00.000Z' WHERE request_id = '${id}'`); // أقدم من 120 ثانية
  const taken = await call(env, "sync", { rawBody: raw });
  assert.equal(taken.status, 200);
  assert.equal(taken.json.results[0].result, "ok");
  assert.notEqual(env.DB.row("SELECT response_json FROM sync_requests WHERE request_id = ?", id).response_json, "", "النتيجة خُزّنت");
  const again = await call(env, "sync", { rawBody: raw });
  assert.equal(again.json.replayed, true);
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM article_revisions").c, 1);
});

test("request_id: فشل غير متوقع أثناء التنفيذ يحرّر الحجز فيمكن إعادة المحاولة بنفس المعرّف", async () => {
  const env = makeEnv();
  const real = env.DB;
  let failing = true;
  env.DB = {
    prepare(sql) {
      if (failing && sql.includes("INSERT INTO sync_log (sync_id")) return { bind: () => ({ run: async () => { throw new Error("log write failed"); } }) };
      return real.prepare(sql);
    },
    batch: async (statements) => {
      if (failing) throw new Error("boom: network");
      return real.batch(statements);
    },
  };
  const body = { request_id: "req-fail-0001-abcdef", items: [item({ action: "publish" })] };
  const failed = await call(env, "sync", { body });
  assert.equal(failed.status, 500);
  assert.equal(failed.json.error, "internal_error");
  assert.equal(real.row("SELECT COUNT(*) AS c FROM articles").c, 0);

  failing = false;
  const retry = await call(env, "sync", { body });
  assert.equal(retry.status, 200);
  assert.equal(retry.json.replayed, undefined, "نُفِّذ فعلاً ولم يُعاد من الحجز المعطوب");
  assert.equal(retry.json.results[0].result, "ok");
  assert.equal(real.row("SELECT COUNT(*) AS c FROM articles").c, 1);
});

// ---------------------------------------------------------------- 4) أخطاء القيود

test("classifyConstraintError: يميّز تعارض النسخ عن بقية القيود (بصيغ SQLite وD1)", () => {
  const err = (message, cause) => Object.assign(new Error(message), cause ? { cause: new Error(cause) } : {});
  assert.equal(classifyConstraintError(err("UNIQUE constraint failed: article_revisions.article_id, article_revisions.rev")), "revision_conflict");
  assert.equal(classifyConstraintError(err("D1_ERROR: UNIQUE constraint failed: article_revisions.article_id, article_revisions.rev: SQLITE_CONSTRAINT")), "revision_conflict");
  assert.equal(classifyConstraintError(err("D1_ERROR: Failed query", "UNIQUE constraint failed: article_revisions.rev")), "revision_conflict", "الرسالة داخل cause");
  assert.equal(classifyConstraintError(err("UNIQUE constraint failed: articles.id")), "revision_conflict");
  assert.equal(classifyConstraintError(err("D1_ERROR: UNIQUE constraint failed: articles.slug: SQLITE_CONSTRAINT")), "slug_taken");
  for (const other of [
    "FOREIGN KEY constraint failed",
    "CHECK constraint failed: articles",
    "NOT NULL constraint failed: articles.category_id",
    "UNIQUE constraint failed: sync_log.sync_id",
    "UNIQUE constraint failed: redirects.from_slug",
  ]) {
    assert.equal(classifyConstraintError(err(other)), "other_constraint", other);
  }
  for (const not of [err("network error"), err("D1_ERROR: timeout"), null, undefined, {}, "string"]) {
    assert.equal(classifyConstraintError(not), "not_constraint", String(not));
  }
});

test("قيد: تعارض نسخ متزامن → conflict بلا تسريب تفاصيل DB", async () => {
  const env = makeEnv();
  const it = item({ action: "publish" });
  await one(env, it);
  env.DB.exec(`INSERT INTO article_revisions (article_id, rev, snapshot, action, created_at) VALUES ('${it.id}', 2, '{}', 'junk', 't')`);
  const res = await sync(env, [{ ...it, base_rev: 1, article: articleFields({ title: "تعديل لن يُحفظ للمقال التجريبي" }) }]);
  assert.equal(res.json.results[0].result, "conflict");
  assert.equal(res.json.results[0].message, "concurrent_modification");
  noLeak(res);
  assert.equal(art(env, it.id).rev, 1);
});

test("قيد: سباق على slug (يُدرج مقال آخر بعد الفحص) → rejected slug_taken وليس concurrent_modification", async () => {
  const env = makeEnv();
  beforeBatch(env, () => {
    env.DB.exec("INSERT INTO categories (name, created_at) VALUES ('x', 't')");
    env.DB.exec("INSERT INTO articles (id, slug, title, excerpt, category_id, author_id, published_date, body, sections_json, status, created_at, updated_at) VALUES ('other-id-0001', 'test-article-one', 't', 'e', 1, 'blv-play', '2026-01-01', 'b', '[]', 'draft', 't', 't')");
  });
  const res = await sync(env, [item({ action: "publish" })]);
  const r = res.json.results[0];
  assert.equal(r.result, "rejected");
  assert.equal(r.message, "slug_taken");
  assert.notEqual(r.message, "concurrent_modification");
  noLeak(res);
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM articles").c, 1, "المقال الدخيل فقط");
});

test("قيد: سباق على معرّف المقال عند الإنشاء → conflict (تعارض متزامن)", async () => {
  const env = makeEnv();
  const it = item({ action: "publish" });
  beforeBatch(env, () => {
    env.DB.exec("INSERT INTO categories (name, created_at) VALUES ('x', 't')");
    env.DB.exec(`INSERT INTO articles (id, slug, title, excerpt, category_id, author_id, published_date, body, sections_json, status, created_at, updated_at) VALUES ('${it.id}', 'someone-else', 't', 'e', 1, 'blv-play', '2026-01-01', 'b', '[]', 'draft', 't', 't')`);
  });
  const res = await sync(env, [it]);
  assert.equal(res.json.results[0].result, "conflict");
  assert.equal(res.json.results[0].message, "concurrent_modification");
  noLeak(res);
});

test("قيد: مفتاح أجنبي (مؤلف حُذف بعد الفحص) → error داخلي، لا conflict، ولا تسريب", async () => {
  const env = makeEnv();
  env.DB.exec("INSERT INTO authors (author_id, name, status, created_at, updated_at) VALUES ('gone-author', 'Gone', 'active', 't', 't')");
  beforeBatch(env, () => env.DB.exec("DELETE FROM authors WHERE author_id = 'gone-author'")); // تلاعب اختباري فقط
  const res = await sync(env, [item({ action: "publish", article: articleFields({ author: "gone-author" }) })]);
  const r = res.json.results[0];
  assert.equal(res.status, 200);
  assert.equal(r.result, "error");
  assert.equal(r.message, "internal_error");
  noLeak(res);
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM articles").c, 0, "الدفعة أُلغيت بالكامل");
  assert.equal(env.DB.row("SELECT result FROM sync_log ORDER BY rowid DESC LIMIT 1").result, "error");
});

test("قيد: CHECK/NOT NULL وأخطاء غير القيود تُعامَل كأخطاء داخلية بلا تفاصيل", async () => {
  for (const message of ["CHECK constraint failed: articles", "NOT NULL constraint failed: articles.category_id", "D1_ERROR: UNIQUE constraint failed: sync_log.sync_id: SQLITE_CONSTRAINT", "D1_ERROR: network connection lost"]) {
    const env = makeEnv();
    const real = env.DB.batch.bind(env.DB);
    env.DB.batch = async () => { throw new Error(message); };
    void real;
    const res = await sync(env, [item({ action: "publish" })]);
    assert.equal(res.json.results[0].result, "error", message);
    assert.equal(res.json.results[0].message, "internal_error", message);
    noLeak(res);
  }
});
