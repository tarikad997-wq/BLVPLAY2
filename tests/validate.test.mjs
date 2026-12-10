import assert from "node:assert/strict";
import test from "node:test";
import {
  ARTICLE_FIELDS,
  LIMITS,
  checkRequestSize,
  isValidDate,
  isValidSlug,
  parseAllowedHosts,
  parseBody,
  utf8Length,
  validateArticle,
  validateImageUrl,
  validateItem,
  validateRollbackPayload,
  validateSyncPayload,
} from "../functions/_lib/validate.js";
import { BODY, articleFields } from "./helpers/signing.mjs";

const hosts = new Set(["images.example.com"]);
const codes = (r) => r.errors.map((e) => `${e.field}:${e.code}`);

test("slug وتاريخ", () => {
  assert.ok(isValidSlug("a-b-1"));
  for (const bad of ["", "A-b", "a_b", "-a", "a-", "a--b", "أحمد", "a b", "a".repeat(101)]) assert.equal(isValidSlug(bad), false, bad);
  assert.ok(isValidDate("2026-02-28"));
  for (const bad of ["2026-02-30", "2026-13-01", "2026-1-1", "2026-12-01T00:00:00Z", "", null]) assert.equal(isValidDate(bad), false, String(bad));
});

test("روابط الصور: محلية أو https من نطاق مسموح فقط", () => {
  assert.equal(validateImageUrl("/articles/x/cover.webp", hosts), "/articles/x/cover.webp");
  assert.equal(validateImageUrl("https://images.example.com/a.jpg", hosts), "https://images.example.com/a.jpg");
  for (const bad of [
    "https://evil.example.org/a.jpg",
    "http://images.example.com/a.jpg",
    "//images.example.com/a.jpg",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "/articles/../secret.webp",
    "/articles//x.webp",
    "/articles/x.php",
    "https://user:pw@images.example.com/a.jpg",
    "https://images.example.com:8443/a.jpg",
    "relative/a.jpg",
    "",
  ]) {
    assert.equal(validateImageUrl(bad, hosts), null, bad);
  }
  assert.equal(validateImageUrl("https://images.example.com/a.jpg", new Set()), null, "بلا نطاقات مسموحة لا يُقبل أي رابط خارجي");
});

test("parseBody: أقسام وفقرات وصورة قسم", () => {
  const ok = parseBody("## أ ب\n\nسطر أول\nسطر ثان\n\nفقرة ثانية\n\n![وصف الصورة هنا](/articles/x/1.webp)\n\n## ج د\n\nنص", hosts);
  assert.ok(ok.ok, JSON.stringify(ok.errors));
  assert.equal(ok.sections.length, 2);
  assert.deepEqual(ok.sections[0].paragraphs, ["سطر أول سطر ثان", "فقرة ثانية"]);
  assert.deepEqual(ok.sections[0].image, { src: "/articles/x/1.webp", alt: "وصف الصورة هنا" });
});

test("parseBody: يرفض نصاً قبل العنوان وHTML وعناوين غير مدعومة وأقساماً فارغة", () => {
  assert.ok(codes({ errors: parseBody("نص بلا عنوان", hosts).errors }).includes("body:text_before_heading"));
  assert.ok(parseBody("## عنوان\n\nنص <script>alert(1)</script>", hosts).ok, "HTML داخل الفقرة يُفحص في validateArticle لا هنا");
  assert.ok(parseBody("# عنوان\n\nنص", hosts).errors.some((e) => e.code === "unsupported_heading"));
  assert.ok(parseBody("## عنوان فقط", hosts).errors.some((e) => e.code === "empty_section"));
  assert.ok(parseBody("## عنوان\n\n![قصير](/a/b.webp)", hosts).errors.length > 0);
});

test("validateArticle: مقال صحيح يُقبل ويُطبَّع", () => {
  const r = validateArticle(articleFields({ related: "a-one, b-two,a-one" }), { allowedHosts: hosts });
  assert.ok(r.ok, JSON.stringify(r.errors));
  assert.equal(r.value.author_id, "blv-play", "المؤلف الافتراضي");
  assert.deepEqual(r.value.related, ["a-one", "b-two"]);
  assert.equal(r.value.seo_title, null);
  assert.equal(r.value.sections.length, 2);
});

test("validateArticle: حمولات غير صالحة", () => {
  const bad = (over) => validateArticle(articleFields(over), { allowedHosts: hosts });
  assert.ok(codes(bad({ slug: "Bad Slug" })).includes("slug:invalid_slug"));
  assert.ok(codes(bad({ title: "x" })).includes("title:length"));
  assert.ok(codes(bad({ title: "عنوان <b>غامق</b> طويل" })).includes("title:html_not_allowed"));
  assert.ok(codes(bad({ title: "عنوان\nبسطرين طويل" })).includes("title:invalid_characters"));
  assert.ok(codes(bad({ excerpt: "قصير" })).includes("excerpt:length"));
  assert.ok(codes(bad({ date: "2026-02-30" })).includes("date:invalid_date"));
  assert.ok(codes(bad({ category: "" })).includes("category:required"));
  assert.ok(codes(bad({ cover_image: "https://evil.example.org/a.jpg" })).includes("cover_image:invalid_image_url"));
  assert.ok(codes(bad({ image_alt: "" })).includes("image_alt:required"));
  assert.ok(codes(bad({ related: "test-article-one" })).includes("related:self_reference"));
  assert.ok(codes(bad({ related: "Bad_Slug" })).includes("related:invalid_slug"));
  assert.ok(codes(bad({ related: "a,b,c,d,e,f,g" })).includes("related:too_many"));
  assert.ok(codes(bad({ author: "bad author!" })).includes("author:invalid_author"));
  assert.ok(codes(bad({ seo_title: "x".repeat(71) })).includes("seo_title:length"));
  assert.ok(codes(bad({ seo_description: "x".repeat(181) })).includes("seo_description:length"));
  assert.ok(codes(bad({ body: "قصير" })).includes("body:length"));
  assert.ok(codes(bad({ body: BODY + "\n\n<img src=x onerror=alert(1)>" })).includes("body:html_not_allowed"));
  assert.ok(codes(bad({ title: { a: 1 } })).includes("title:invalid_type"));
  assert.equal(validateArticle(null).ok, false);
  assert.equal(validateArticle([]).ok, false);
});

test("validateItem: الإجراءات وbase_rev وتأكيد الحذف", () => {
  const base = { id: "art-12345678", base_rev: 1 };
  assert.ok(validateItem({ ...base, action: "unpublish" }).ok);
  assert.ok(validateItem({ ...base, action: "delete", confirm_slug: "some-slug" }).ok);
  assert.ok(codes(validateItem({ ...base, action: "delete" })).includes("confirm_slug:required"));
  assert.ok(codes(validateItem({ ...base, action: "explode" })).includes("action:invalid_action"));
  assert.ok(codes(validateItem({ id: "x", action: "unpublish", base_rev: 1 })).includes("id:invalid_id"));
  for (const rev of [-1, 1.5, "abc", "1e3", "-2", 2_000_000_000, {}, [], true]) assert.ok(codes(validateItem({ id: "art-12345678", action: "unpublish", base_rev: rev })).includes("base_rev:invalid_rev"), String(rev));
  assert.ok(validateItem({ id: "art-12345678", action: "unpublish", base_rev: "3" }).ok, "رقم نصي من Sheets مقبول");
  assert.ok(codes(validateItem({ ...base, action: "publish" })).includes("article:invalid_type"));
  assert.equal(validateItem("x").ok, false);
});

test("validateSyncPayload: الحدود والتكرار", () => {
  const items = (k) => Array.from({ length: k }, (_, i) => ({ id: `art-${String(i).padStart(8, "0")}` }));
  assert.ok(validateSyncPayload({ request_id: "req-12345678", items: items(1) }).ok);
  assert.ok(validateSyncPayload({ request_id: "req-12345678", items: items(20) }).ok);
  assert.ok(codes(validateSyncPayload({ request_id: "req-12345678", items: items(21) })).includes("items:too_many"));
  assert.ok(codes(validateSyncPayload({ request_id: "req-12345678", items: [] })).includes("items:required"));
  assert.ok(codes(validateSyncPayload({ request_id: "x", items: items(1) })).includes("request_id:invalid_request_id"));
  assert.ok(codes(validateSyncPayload({ request_id: "req-12345678", items: [{ id: "art-00000001" }, { id: "art-00000001" }] })).includes("items:duplicate_id"));
  assert.equal(validateSyncPayload(null).ok, false);
  assert.equal(validateSyncPayload([]).ok, false);
});

// ------------------------------------------------------------------ تدقيق مقابل أعمدة تبويب Articles

const SHEET_COLUMNS = ["id", "title", "slug", "category", "excerpt", "author", "date", "cover_image", "image_alt", "body", "related", "seo_title", "seo_description", "status", "action", "rev", "last_sync", "result"];

test("أعمدة الشيت: كل عمود محتوى مدعوم، وأعمدة التحكم/الحالة تُرفض داخل article", () => {
  const content = SHEET_COLUMNS.filter((c) => !["id", "status", "action", "rev", "last_sync", "result"].includes(c));
  assert.deepEqual([...content].sort(), [...ARTICLE_FIELDS].sort(), "حقول المحتوى = أعمدة الشيت ناقص أعمدة التحكم");
  for (const col of ["status", "rev", "last_sync", "result", "id", "action"]) {
    const r = validateArticle({ ...articleFields(), [col]: "x" }, { allowedHosts: hosts });
    assert.ok(codes(r).includes(`${col}:unexpected_field`), col);
  }
});

test("حقول غير متوقعة تُرفض بأمان في كل المستويات (بما فيها __proto__)", () => {
  assert.ok(codes(validateArticle({ ...articleFields(), evil: 1 })).includes("evil:unexpected_field"));
  const proto = JSON.parse(`{"__proto__":{"polluted":true},${JSON.stringify(articleFields()).slice(1)}`);
  assert.ok(codes(validateArticle(proto)).includes("__proto__:unexpected_field"));
  assert.equal({}.polluted, undefined, "لا تلوّث للنموذج الأولي");
  assert.ok(codes(validateItem({ id: "art-12345678", action: "unpublish", base_rev: 1, sql: "DROP TABLE" })).includes("sql:unexpected_field"));
  assert.ok(codes(validateSyncPayload({ request_id: "req-12345678", items: [{ id: "art-00000001" }], admin: true })).includes("admin:unexpected_field"));
  assert.ok(codes(validateRollbackPayload({ request_id: "req-12345678", article_id: "art-00000001", target_rev: 1, base_rev: 2, x: 1 })).includes("x:unexpected_field"));
  assert.ok(validateRollbackPayload({ request_id: "req-12345678", article_id: "art-00000001", target_rev: 1, base_rev: 2 }).ok);
  const longKey = validateArticle({ ...articleFields(), ["k".repeat(500)]: 1 });
  assert.ok(longKey.errors.every((e) => e.field.length <= 40 && e.message.length < 200), "اسم الحقل المعروض مقصوص");
});

test("المؤلف: author_id بأحرف صغيرة؛ الفارغ = blv-play؛ الاسم المعروض يُرفض برسالة واضحة", () => {
  assert.equal(validateArticle(articleFields({ author: "" })).value.author_id, "blv-play");
  assert.equal(validateArticle(articleFields({ author: "  " })).value.author_id, "blv-play");
  assert.equal(validateArticle(articleFields({ author: "ahmed_01" })).value.author_id, "ahmed_01");
  for (const bad of ["BLV Play", "BLV-Play", "a", "-ab", "_ab", "x".repeat(65), "أحمد"]) {
    const r = validateArticle(articleFields({ author: bad }));
    assert.ok(codes(r).includes("author:invalid_author") || codes(r).includes("author:length"), bad);
  }
  assert.match(validateArticle(articleFields({ author: "BLV Play" })).errors.find((e) => e.field === "author").message, /Authors/);
});

test("التصنيف: يُطبَّع (مسافات متعددة → واحدة) ويحدّد طوله ويرفض HTML", () => {
  assert.equal(validateArticle(articleFields({ category: "  الكرة   المغربية " })).value.category, "الكرة المغربية");
  assert.ok(codes(validateArticle(articleFields({ category: "ك" }))).includes("category:length"));
  assert.ok(codes(validateArticle(articleFields({ category: "x".repeat(61) }))).includes("category:length"));
  assert.ok(codes(validateArticle(articleFields({ category: "<b>x</b>" }))).includes("category:html_not_allowed"));
});

test("التاريخ: مدى معقول (≥2000 وحتى سنة قادمة) مع now قابل للحقن", () => {
  const now = new Date("2026-12-08T10:00:00Z");
  const ok = (date) => validateArticle(articleFields({ date }), { now }).ok;
  assert.ok(ok("2026-12-08"));
  assert.ok(ok("2027-06-01"), "نشر مجدول قريب");
  assert.ok(ok("2027-12-08"), "حد السنة");
  assert.equal(ok("2027-12-09"), false);
  assert.equal(ok("3026-01-01"), false);
  assert.equal(ok("1999-12-31"), false);
  assert.ok(codes(validateArticle(articleFields({ date: "3026-01-01" }), { now })).includes("date:date_out_of_range"));
  assert.ok(codes(validateArticle(articleFields({ date: "2026-11-03T00:00:00.000Z" }), { now })).some((c) => c.startsWith("date:")), "تنسيق Date الخام من Sheets يُرفض (يجب أن ينسّقه Apps Script)");
});

test("related: عناصر غير نصية، مصفوفة ضخمة، فواصل أسطر، تكرار، ومرجع ذاتي", () => {
  assert.ok(codes(validateArticle(articleFields({ related: [123, "a-b"] }))).includes("related:invalid_type"));
  assert.ok(codes(validateArticle(articleFields({ related: [{}] }))).includes("related:invalid_type"));
  assert.ok(codes(validateArticle(articleFields({ related: Array(100000).fill("a-b") }))).includes("related:too_many"));
  assert.deepEqual(validateArticle(articleFields({ related: "a-one\nb-two,\n a-one ,,c-three" })).value.related, ["a-one", "b-two", "c-three"]);
  assert.deepEqual(validateArticle(articleFields({ related: [null, "", "a-one"] })).value.related, ["a-one"]);
  assert.deepEqual(validateArticle(articleFields({ related: undefined })).value.related, []);
  assert.ok(codes(validateArticle(articleFields({ related: ["test-article-one"] }))).includes("related:self_reference"));
  assert.ok(codes(validateArticle(articleFields({ related: 5 }))).includes("related:invalid_type"));
  assert.equal(validateArticle(articleFields({ related: "a,b,c,d,e,f" })).ok, true, "6 مسموحة");
});

test("النص (body): صور مضمّنة، عدد الأقسام، محارف تحكم اتجاهي، وأطوال", () => {
  assert.ok(codes(validateArticle(articleFields({ body: BODY + "\n\nنص ![صورة طويلة](https://images.example.com/x.png) نص" }), { allowedHosts: hosts })).includes("body:inline_image"));
  const manySections = Array.from({ length: LIMITS.maxSections + 1 }, (_, i) => `## قسم ${i + 10}\n\nفقرة نصية للقسم رقم ${i}.`).join("\n\n");
  assert.ok(parseBody(manySections).errors.some((e) => e.code === "too_many_sections"));
  assert.ok(parseBody(manySections.split("\n\n").slice(0, LIMITS.maxSections * 2).join("\n\n")).ok, "60 قسماً مسموحة");
  assert.ok(parseBody("## عنوان ![x](/a.webp)\n\nنص").errors.some((e) => e.code === "invalid_heading"));
  assert.ok(codes(validateArticle(articleFields({ title: "عنوان \u202Egnirts طويل للاختبار" }))).includes("title:invalid_characters"));
  assert.ok(codes(validateArticle(articleFields({ body: BODY + "\n\nنص \u2066مخفي\u2069 هنا" }))).includes("body:invalid_characters"));
  assert.ok(codes(validateArticle(articleFields({ body: BODY + "\n\nنص\u0000خفي" }))).includes("body:invalid_characters"));
  assert.ok(validateArticle(articleFields({ title: "كلمة\u200Cمركبة للاختبار هنا" })).ok, "ZWNJ مسموح في العربية");
  assert.ok(codes(validateArticle(articleFields({ body: "x".repeat(LIMITS.body[1] + 1) }))).includes("body:length"));
  assert.ok(codes(validateArticle(articleFields({ body: "## عنوان\n\n" + "ا".repeat(LIMITS.paragraph[1] + 1) }))).includes("body:paragraph_too_long"));
});

test("أداء: مدخلات خبيثة لا تسبب بطئاً (لا ReDoS)", () => {
  const started = performance.now();
  validateArticle(articleFields({ body: "## عنوان\n\n" + "<a".repeat(24000) }));
  validateArticle(articleFields({ title: "<".repeat(400000) }));
  validateArticle(articleFields({ body: "## ع\n\n" + "![".repeat(20000) }));
  validateArticle(articleFields({ related: "a,".repeat(200000) }));
  assert.ok(performance.now() - started < 300, `استغرق ${Math.round(performance.now() - started)}ms`);
});

test("Unicode: NFC للنصوص، والطول يُحسب بعد التطبيع", () => {
  const composed = "caf\u00e9 عنوان تجريبي";
  const decomposed = "cafe\u0301 عنوان تجريبي";
  assert.equal(validateArticle(articleFields({ title: decomposed })).value.title, composed);
});

test("سلوك base_rev: الفارغ = 0 (صف جديد في Sheets)، لكن قيماً شاذة تُرفض", () => {
  for (const empty of [undefined, null, ""]) {
    const r = validateItem({ id: "art-12345678", action: "update", base_rev: empty, article: articleFields() }, { allowedHosts: hosts });
    assert.ok(r.ok, String(empty));
    assert.equal(r.value.base_rev, 0);
  }
  assert.equal(validateRollbackPayload({ request_id: "req-12345678", article_id: "art-00000001", target_rev: 1 }).ok, false, "الاسترجاع يتطلب base_rev صريحاً");
  assert.equal(validateRollbackPayload({ request_id: "req-12345678", article_id: "art-00000001", target_rev: 1, base_rev: 0 }).ok, false);
  assert.equal(validateRollbackPayload({ request_id: "req-12345678", article_id: "art-00000001", target_rev: 0, base_rev: 2 }).ok, false);
});

test("allow_slug_change وconfirm_slug: أنواع صارمة", () => {
  const base = { id: "art-12345678", action: "update", base_rev: 1, article: articleFields() };
  assert.ok(validateItem({ ...base, allow_slug_change: true }, { allowedHosts: hosts }).value.allow_slug_change);
  assert.equal(validateItem({ ...base, allow_slug_change: false }, { allowedHosts: hosts }).value.allow_slug_change, false);
  for (const bad of ["TRUE", "true", 1, "yes", null]) assert.ok(codes(validateItem({ ...base, allow_slug_change: bad }, { allowedHosts: hosts })).includes("allow_slug_change:invalid_type"), String(bad));
  assert.ok(codes(validateItem({ id: "art-12345678", action: "delete", base_rev: 1, confirm_slug: "Bad Slug" })).includes("confirm_slug:required"));
  assert.ok(codes(validateItem({ id: "art-12345678", action: "delete", base_rev: 1, confirm_slug: 5 })).includes("confirm_slug:required"));
});

test("slug مكرر داخل نفس الطلب يُرفض على مستوى الحمولة", () => {
  const mk = (id, slug) => ({ id, article: { slug } });
  const res = validateSyncPayload({ request_id: "req-12345678", items: [mk("art-00000001", "same-slug"), mk("art-00000002", "same-slug")] });
  assert.ok(codes(res).includes("items:duplicate_slug"));
  assert.ok(validateSyncPayload({ request_id: "req-12345678", items: [mk("art-00000001", "one"), mk("art-00000002", "two")] }).ok);
});

test("حدّ الطلب 512 كيلوبايت وحساب UTF-8 (العربية 2 بايت للحرف)", () => {
  assert.equal(LIMITS.maxBodyBytes, 512 * 1024);
  assert.deepEqual(checkRequestSize(512 * 1024), { ok: true });
  assert.deepEqual(checkRequestSize(512 * 1024 + 1), { ok: false, code: "payload_too_large" });
  assert.equal(checkRequestSize(-1).ok, false);
  assert.equal(checkRequestSize(1.5).ok, false);
  assert.equal(checkRequestSize("10").ok, false);
  assert.equal(utf8Length("abc"), 3);
  assert.equal(utf8Length("مرحبا"), 10);
  // مقال بأقصى طول نص بالعربية ≈ 100 كيلوبايت: خمسة منها تكفي لتجاوز حدّ الطلب.
  assert.ok(utf8Length("ا".repeat(LIMITS.body[1])) * 6 > LIMITS.maxBodyBytes);
});

test("روابط الصور الخارجية: parseAllowedHosts يطبّع ويتجاهل القيم الشاذة", () => {
  const set = parseAllowedHosts(" Images.Example.com ,cdn.test, bad host, evil.com/path ,, https://x.com");
  assert.deepEqual([...set].sort(), ["cdn.test", "images.example.com"]);
  assert.equal(validateImageUrl("https://IMAGES.example.com/a.jpg", set), "https://images.example.com/a.jpg");
  assert.equal(validateImageUrl("https://images.example.com.evil.com/a.jpg", set), null, "نطاق مشابه مرفوض");
  assert.equal(validateImageUrl("https://sub.images.example.com/a.jpg", set), null, "النطاقات الفرعية غير مسموحة تلقائياً");
});

test("كل أخطاء التحقق بنية موحّدة {field, code, message} بنصوص قصيرة", () => {
  const r = validateArticle({ slug: "Bad", title: "x", excerpt: "x", category: "", date: "bad", body: "x", related: [1], evil: 1 });
  assert.equal(r.ok, false);
  assert.ok(r.errors.length >= 7);
  for (const e of r.errors) {
    assert.equal(typeof e.field, "string");
    assert.equal(typeof e.code, "string");
    assert.equal(typeof e.message, "string");
    assert.ok(e.message.length < 200);
  }
});
