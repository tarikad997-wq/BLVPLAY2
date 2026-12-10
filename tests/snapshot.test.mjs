// اختبارات B2: لقطة المحتوى وقت البناء (التحقق، hash، tombstones، الدمج، fallback، strict، توافق SEO).
// بيانات تجريبية فقط؛ لا D1 حقيقية ولا Cloudflare ولا شبكة. الصفوف تأتي من معالج B1 فوق محاكي D1.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  MAX_LEGACY_REMOVAL_RATIO,
  OFFICIAL_CATEGORIES,
  REDIRECT_STATUSES,
  SNAPSHOT_SCHEMA_VERSION,
  TOMBSTONE_STATUSES,
  buildRedirectLines,
  mergeContent,
  resolveRedirects,
  resolveContent,
  validateSnapshotContent,
} from "../scripts/lib/content-core.mjs";
import { EXPORT_QUERIES, buildSnapshot, canonicalJson, computeHash, loadSnapshot, readTsSlugs, toGeneratedFile, writeRedirectsFile } from "../scripts/lib/content-snapshot.mjs";
import { migrationSql } from "./helpers/d1-shim.mjs";
import { articleFields, item, makeEnv, sync } from "./helpers/signing.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const TS_SLUGS = readTsSlugs(ROOT);
const TS_ITEMS = TS_SLUGS.map((slug) => ({ slug, title: `ts:${slug}`, date: "2026-01-01" }));
const tmp = () => mkdtempSync(join(tmpdir(), "blv-snap-"));

function art(over = {}) {
  return {
    slug: "new-sport-article-one",
    title: "عنوان مقال جديد من اللقطة",
    excerpt: "ملخص مقال جديد طويل بما يكفي لاجتياز الحد الأدنى لطول الملخص.",
    date: "2026-12-05",
    category: "الأندية المغربية",
    status: "published",
    sections: [{ heading: "المقدمة", paragraphs: ["فقرة أولى للمقال التجريبي."] }],
    related: [],
    ...over,
  };
}

function snap({ articles = [], tombstones = [], redirects = [] } = {}) {
  const s = {
    schema_version: 2,
    generated_at: "2026-12-08T10:00:00.000Z",
    source: "d1-export",
    articles,
    tombstones,
    redirects,
    stats: { published: articles.length, tombstones: tombstones.length, redirects: redirects.length },
  };
  s.sha256 = computeHash(s);
  return s;
}

const ok = (s, opts = { tsSlugs: TS_SLUGS }) => validateSnapshotContent(s, opts);
const gen = (s) => ({ status: "ok", ...s });

// ---------- 1. سلامة البنية ----------
test("لقطة سليمة تجتاز التحقق، والفارغة سليمة أيضاً", () => {
  assert.equal(ok(snap({ articles: [art()] })).ok, true);
  assert.equal(ok(snap()).ok, true);
});

test("رفض: حقول ناقصة وأنواع خاطئة وحقول مجهولة", () => {
  const bad = [
    art({ title: undefined }),
    art({ title: "ab" }),
    art({ excerpt: "قصير" }),
    art({ sections: [] }),
    art({ sections: [{ heading: "عنوان", paragraphs: [] }] }),
    art({ related: "x" }),
    art({ unknown_field: 1 }),
    art({ slug: "Bad_Slug" }),
    art({ date: "2026-13-40" }),
    art({ category: "تصنيف قديم" }),
    art({ category: "دليل الاستخدام" }),
    art({ title: "عنوان <script>alert(1)</script> خطير" }),
    art({ image: { src: "javascript:alert(1)", alt: "وصف صالح للصورة" } }),
    art({ image: { src: "/articles/x/cover.webp", alt: "x" } }),
  ];
  for (const a of bad) assert.equal(ok(snap({ articles: [a] })).ok, false, JSON.stringify(a).slice(0, 80));
});

test("author: يطابق AUTHOR_RE في validate.js تماماً (blv-play وblv_editor مقبولان)", () => {
  const validate = (author) => ok(snap({ articles: [art({ author })] })).ok;
  // القاعدة الأصلية من functions/_lib/validate.js، مقروءة من الملف نفسه لمنع الانحراف.
  const src = readFileSync(join(ROOT, "functions/_lib/validate.js"), "utf8");
  assert.equal(src.match(/const AUTHOR_RE = (\/.*\/);/)[1], "/^[a-z0-9][a-z0-9_-]{1,63}$/");
  const core = readFileSync(join(ROOT, "scripts/lib/content-core.mjs"), "utf8");
  assert.ok(core.includes("const AUTHOR_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;"));

  assert.equal(validate("blv-play"), true);
  assert.equal(validate("blv_editor"), true);
  assert.equal(validate("a1"), true, "حرفان: الحد الأدنى");
  assert.equal(validate("a".repeat(64)), true, "64 حرفاً: الحد الأقصى");
  assert.equal(validate(undefined), true, "author اختياري عند غيابه");

  assert.equal(validate("BLV-Play"), false, "أحرف كبيرة");
  assert.equal(validate("blv Play"), false, "مسافة");
  assert.equal(validate(" blv-play"), false, "مسافة في البداية");
  assert.equal(validate(""), false, "فارغ");
  assert.equal(validate("a"), false, "أقصر من حرفين");
  assert.equal(validate("a".repeat(65)), false, "أطول من 64 حرفاً");
  assert.equal(validate("-blv"), false, "يبدأ بشرطة");
  assert.equal(validate("_blv"), false, "يبدأ بشرطة سفلية");
  assert.equal(validate("blv.play"), false, "نقطة");
  assert.equal(validate(5), false, "ليس نصاً");
  // لم يتغير تحقق slug المقالات: الشرطة السفلية غير مقبولة فيه
  assert.equal(ok(snap({ articles: [art({ slug: "new_sport_article" })] })).ok, false);
});

test("robots.txt يحتفظ بـ Disallow: /admin مع بقية القواعد", () => {
  const out = mkdtempSync(join(tmpdir(), "blv-robots-"));
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/seo.mjs")], {
    env: { ...process.env, SEO_OUT_DIR: out, CONTENT_SNAPSHOT_PATH: join(out, "none.json"), CONTENT_SNAPSHOT_STRICT: "" },
    encoding: "utf8",
  });
  assert.equal(r.status, 0);
  const lines = readFileSync(join(out, "robots.txt"), "utf8").split("\n");
  for (const rule of ["User-agent: *", "Allow: /", "Disallow: /results", "Disallow: /legend/", "Disallow: /admin"]) assert.ok(lines.includes(rule), rule);
  assert.ok(lines.some((l) => l.startsWith("Sitemap: ")));
});

test("رفض: إصدار مخطط غير مدعوم أو شكل غير كائن", () => {
  assert.equal(SNAPSHOT_SCHEMA_VERSION, 2);
  assert.equal(ok({ ...snap(), schema_version: 3 }).ok, false);
  assert.equal(ok({ ...snap(), schema_version: 1 }).ok, false, "لقطات v1 قديمة تُرفض");
  assert.equal(ok(null).ok, false);
  assert.equal(ok({ schema_version: 2, articles: {}, tombstones: [], redirects: [] }).ok, false);
  const noRedirects = snap();
  delete noRedirects.redirects;
  assert.equal(ok(noRedirects).ok, false, "redirects ناقصة");
});

test("related: ذاتي أو مفقود أو يشير إلى مقال محذوف يُرفض؛ والمشير إلى مقال TypeScript سليم يُقبل", () => {
  assert.equal(ok(snap({ articles: [art({ related: ["new-sport-article-one"] })] })).ok, false);
  assert.equal(ok(snap({ articles: [art({ related: ["does-not-exist"] })] })).ok, false);
  assert.equal(ok(snap({ articles: [art({ related: [TS_SLUGS[0]] })] })).ok, true);
  const withTomb = snap({ articles: [art({ related: [TS_SLUGS[0]] })], tombstones: [{ slug: TS_SLUGS[0], status: "deleted" }] });
  assert.equal(ok(withTomb).ok, false);
});

test("إزالة جماعية لمقالات TypeScript تُرفض (حماية من لقطة خاطئة)", () => {
  const n = Math.floor(TS_SLUGS.length * MAX_LEGACY_REMOVAL_RATIO) + 1;
  const tombstones = TS_SLUGS.slice(0, n).map((slug) => ({ slug, status: "deleted" }));
  assert.equal(ok(snap({ tombstones })).ok, false);
  assert.equal(ok(snap({ tombstones: tombstones.slice(0, 2) })).ok, true);
});

// ---------- 2. hash ----------
test("hash: ثابت مهما كان ترتيب المفاتيح، ولا يتأثر بـ generated_at، ويتغير بأي تعديل", () => {
  const a = snap({ articles: [art()] });
  const reordered = JSON.parse(JSON.stringify(a));
  reordered.articles[0] = Object.fromEntries(Object.entries(reordered.articles[0]).reverse());
  assert.equal(computeHash(reordered), a.sha256);
  assert.equal(computeHash({ ...a, generated_at: "2030-01-01T00:00:00Z" }), a.sha256);
  const t = JSON.parse(JSON.stringify(a));
  t.articles[0].title = "عنوان مُعدَّل بعد التصدير";
  assert.notEqual(computeHash(t), a.sha256);
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
});

function writeSnap(dir, content, name = "snapshot.json") {
  const p = join(dir, name);
  writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content), "utf8");
  return p;
}

test("loadSnapshot: ok، وhash مخالف أو ناقص أو تلاعب بـ tombstones يُرفض", () => {
  const dir = tmp();
  const good = snap({ articles: [art()], tombstones: [{ slug: "old-removed-one", status: "draft" }] });
  assert.equal(loadSnapshot({ root: ROOT, snapshotPath: writeSnap(dir, good), tsSlugs: TS_SLUGS }).status, "ok");

  const tamper = JSON.parse(JSON.stringify(good));
  tamper.articles[0].title = "عنوان تم العبث به يدوياً";
  const r1 = loadSnapshot({ root: ROOT, snapshotPath: writeSnap(dir, tamper, "t1.json"), tsSlugs: TS_SLUGS });
  assert.equal(r1.status, "invalid");
  assert.match(r1.reason, /sha256 mismatch/);

  const tamper2 = JSON.parse(JSON.stringify(good));
  tamper2.tombstones.push({ slug: TS_SLUGS[0], status: "deleted" });
  assert.equal(loadSnapshot({ root: ROOT, snapshotPath: writeSnap(dir, tamper2, "t2.json"), tsSlugs: TS_SLUGS }).status, "invalid");

  const noHash = { ...good };
  delete noHash.sha256;
  assert.match(loadSnapshot({ root: ROOT, snapshotPath: writeSnap(dir, noHash, "t3.json"), tsSlugs: TS_SLUGS }).reason, /sha256/);
});

test("حدّ الـhash: من يعدّل الملف ويعيد حساب الـhash تمر اللقطة (الـhash للكشف عن التلف لا للأصالة)", () => {
  const forged = snap({ articles: [art({ title: "عنوان مزوّر لكنه سليم الشكل" })] });
  const r = loadSnapshot({ root: ROOT, snapshotPath: writeSnap(tmp(), forged), tsSlugs: TS_SLUGS });
  assert.equal(r.status, "ok");
});

// ---------- 3. التكرار ----------
test("slug مكرر في المقالات أو tombstones أو بينهما يُرفض", () => {
  assert.equal(ok(snap({ articles: [art(), art({ title: "عنوان آخر لنفس الـslug" })] })).ok, false);
  assert.equal(ok(snap({ tombstones: [{ slug: "gone-one", status: "draft" }, { slug: "gone-one", status: "deleted" }] })).ok, false);
  assert.equal(ok(snap({ articles: [art()], tombstones: [{ slug: "new-sport-article-one", status: "deleted" }] })).ok, false);
});

// ---------- 4. tombstones لكل الحالات ----------
test("حالات tombstone تطابق CHECK في المخطط: كل غير published + redirected، ولا archived", () => {
  const m = migrationSql().match(/status\s+TEXT NOT NULL CHECK \(status IN \(([^)]*)\)\)/);
  const dbStatuses = m[1].split(",").map((s) => s.trim().replace(/'/g, ""));
  assert.deepEqual(dbStatuses.sort(), ["deleted", "draft", "published", "unpublished"]);
  const expected = dbStatuses.filter((s) => s !== "published").concat("redirected").sort();
  assert.deepEqual([...TOMBSTONE_STATUSES].sort(), expected);
  assert.ok(!TOMBSTONE_STATUSES.includes("archived"));
});

for (const status of ["draft", "unpublished", "deleted", "redirected"]) {
  test(`tombstone (${status}) يمنع عودة مقال TypeScript القديم`, () => {
    const target = TS_SLUGS[3];
    const s =
      status === "redirected"
        ? snap({
            articles: [art({ slug: "redirect-target-article" })],
            tombstones: [{ slug: target, status }],
            redirects: [{ from_slug: target, to_slug: "redirect-target-article", status: 301 }],
          })
        : snap({ tombstones: [{ slug: target, status }] });
    const r = resolveContent(TS_ITEMS, gen(s));
    assert.equal(r.source, "snapshot");
    assert.ok(!r.articles.some((a) => a.slug === target));
    assert.equal(r.articles.length, TS_ITEMS.length - 1 + (status === "redirected" ? 1 : 0));
    assert.deepEqual(r.removed, [target]);
  });
}

test("حالة غير معروفة (archived) في tombstones تُرفض", () => {
  assert.equal(ok(snap({ tombstones: [{ slug: "some-old-slug", status: "archived" }] })).ok, false);
});

// ---------- 5. حماية slugs القديمة ----------
test("كل slugs TypeScript الحالية محفوظة: لقطة فارغة أو بمقال جديد فقط لا تُسقط أي slug", () => {
  assert.ok(TS_SLUGS.length >= 22, `وجدنا ${TS_SLUGS.length} slug`);
  for (const s of [snap(), snap({ articles: [art()] })]) {
    const r = resolveContent(TS_ITEMS, gen(s));
    for (const slug of TS_SLUGS) assert.ok(r.articles.some((a) => a.slug === slug), `اختفى ${slug}`);
  }
});

test("slug TypeScript لا يختفي إلا بـ tombstone صريح له", () => {
  const gone = TS_SLUGS[5];
  const r = resolveContent(TS_ITEMS, gen(snap({ articles: [art()], tombstones: [{ slug: gone, status: "unpublished" }] })));
  const missing = TS_SLUGS.filter((s) => !r.articles.some((a) => a.slug === s));
  assert.deepEqual(missing, [gone]);
});

// ---------- 6. منع غير المنشور ----------
test("مقال بحالة غير published داخل articles يُرفض اللقطة كلها", () => {
  for (const status of ["draft", "unpublished", "deleted", "archived", undefined]) {
    assert.equal(ok(snap({ articles: [art({ status })] })).ok, false, String(status));
  }
});

// ---------- 7. الدمج والأولوية والترتيب ----------
test("الدمج: اللقطة تغلب في الموضع نفسه، الجديد في المقدمة بترتيب ثابت، وناتج كل مقال بحقول الموقع فقط", () => {
  const target = TS_SLUGS[2];
  const replacement = art({ slug: target, title: "نسخة اللقطة من المقال القديم", date: "2026-11-30", image: { src: "/articles/x/cover.webp", alt: "وصف صالح للغلاف" }, author: "blv-play", rev: 3, seo_title: "عنوان سيو" });
  const n1 = art({ slug: "aaa-new-one", date: "2026-12-05" });
  const n2 = art({ slug: "bbb-new-two", date: "2026-12-05" });
  const n3 = art({ slug: "ccc-new-three", date: "2026-12-07" });
  const s = snap({ articles: [n1, replacement, n3, n2] });
  const r = resolveContent(TS_ITEMS, gen(s));
  assert.equal(r.source, "snapshot");
  assert.deepEqual(r.articles.slice(0, 3).map((a) => a.slug), ["ccc-new-three", "aaa-new-one", "bbb-new-two"]);
  assert.equal(r.articles.length, TS_ITEMS.length + 3);
  const idx = r.articles.findIndex((a) => a.slug === target);
  assert.equal(idx, 3 + 2, "تبقى النسخة المستبدَلة في موضع المقال القديم");
  assert.equal(r.articles[idx].title, "نسخة اللقطة من المقال القديم");
  assert.deepEqual(Object.keys(r.articles[idx]).sort(), ["category", "date", "excerpt", "image", "related", "sections", "slug", "title"]);
  const others = r.articles.slice(3).filter((a) => a.slug !== target);
  assert.deepEqual(others.map((a) => a.slug), TS_SLUGS.filter((x) => x !== target));
  assert.equal(others[0], TS_ITEMS.find((t) => t.slug === others[0].slug), "مقالات TypeScript غير المتأثرة تبقى كما هي (نفس الكائن)");
  // ثبات: نفس المدخلات → نفس الناتج
  assert.deepEqual(resolveContent(TS_ITEMS, gen(s)).articles.map((a) => a.slug), r.articles.map((a) => a.slug));
  assert.deepEqual(mergeContent(TS_ITEMS, s).added, ["ccc-new-three", "aaa-new-one", "bbb-new-two"]);
});

// ---------- 8. fallback ----------
test("resolveContent يعود إلى TypeScript عند غياب الملف المولَّد أو حالة fallback أو محتوى تالف", () => {
  const same = (r) => r.source === "ts" && r.articles.length === TS_ITEMS.length && r.articles.every((a, i) => a === TS_ITEMS[i]);
  assert.ok(same(resolveContent(TS_ITEMS, null)));
  assert.ok(same(resolveContent(TS_ITEMS, undefined)));
  assert.ok(same(resolveContent(TS_ITEMS, { status: "fallback", reason: "x" })));
  assert.ok(same(resolveContent(TS_ITEMS, gen({ schema_version: 1, articles: [art({ status: "draft" })], tombstones: [] }))));
  assert.ok(same(resolveContent(TS_ITEMS, gen({ schema_version: 1, articles: "x", tombstones: [] }))));
  assert.ok(same(resolveContent(TS_ITEMS, 42)));
});

const PREPARE = join(ROOT, "scripts/content-prepare.mjs");
function prepare(snapshotPath, extraEnv = {}, args = []) {
  const dir = tmp();
  const generated = join(dir, "gen", "articles.snapshot.json");
  const r = spawnSync(process.execPath, [PREPARE, ...args], {
    env: { ...process.env, CONTENT_SNAPSHOT_PATH: snapshotPath, CONTENT_GENERATED_PATH: generated, CONTENT_SNAPSHOT_STRICT: "", ...extraEnv },
    encoding: "utf8",
  });
  return { ...r, generated, file: existsSync(generated) ? JSON.parse(readFileSync(generated, "utf8")) : null };
}

test("content-prepare: لا ملف → fallback وخروج 0، ويُكتب ملف مولَّد بحالة fallback", () => {
  const r = prepare(join(tmp(), "nope.json"));
  assert.equal(r.status, 0);
  assert.equal(r.file.status, "fallback");
  assert.match(r.stderr, /ts-fallback/);
});

test("content-prepare: ملف تالف/مبتور/hash خاطئ/إصدار خاطئ → fallback وخروج 0", () => {
  const dir = tmp();
  const good = snap({ articles: [art()] });
  const cases = {
    garbage: "not json {{{",
    truncated: JSON.stringify(good).slice(0, 40),
    wrongHash: { ...good, sha256: "0".repeat(64) },
    wrongVersion: { ...good, schema_version: 9 },
    empty: "",
  };
  for (const [name, content] of Object.entries(cases)) {
    const r = prepare(writeSnap(dir, content, `${name}.json`));
    assert.equal(r.status, 0, name);
    assert.equal(r.file.status, "fallback", name);
    assert.deepEqual(Object.keys(r.file).sort(), ["reason", "status"], `${name}: لا محتوى تالف في الملف المولَّد`);
  }
});

test("content-prepare: لقطة سليمة → ok ويحتوي الملف المولَّد على المحتوى المتحقق منه فقط", () => {
  const r = prepare(writeSnap(tmp(), snap({ articles: [art()], tombstones: [{ slug: "old-gone-one", status: "deleted" }] })));
  assert.equal(r.status, 0);
  assert.equal(r.file.status, "ok");
  assert.equal(r.file.articles.length, 1);
  assert.match(r.stdout, /CONTENT SOURCE: snapshot/);
  assert.equal(resolveContent(TS_ITEMS, r.file).source, "snapshot");
});

test("content-prepare --check لا يكتب الملف المولَّد", () => {
  const r = prepare(writeSnap(tmp(), snap({ articles: [art()] })), {}, ["--check"]);
  assert.equal(r.status, 0);
  assert.equal(r.file, null);
});

// ---------- 9. strict ----------
test("CONTENT_SNAPSHOT_STRICT: يوقف البناء (خروج 1) عند الغياب أو الفساد، وينجح مع لقطة سليمة", () => {
  const dir = tmp();
  const env = { CONTENT_SNAPSHOT_STRICT: "1" };
  const missing = prepare(join(dir, "none.json"), env);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /STRICT/);
  assert.equal(missing.file.status, "fallback", "لا يبقى ملف ok قديم بعد الفشل");
  const corrupt = prepare(writeSnap(dir, { ...snap({ articles: [art()] }), sha256: "f".repeat(64) }, "c.json"), env);
  assert.equal(corrupt.status, 1);
  const invalid = prepare(writeSnap(dir, snap({ articles: [art({ category: "قديم" })] }), "i.json"), env);
  assert.equal(invalid.status, 1);
  const good = prepare(writeSnap(dir, snap({ articles: [art()] }), "g.json"), env);
  assert.equal(good.status, 0);
  assert.equal(good.file.status, "ok");
});

// ---------- 10. توافق SEO وprerender مع القائمة نفسها ----------
function runSeo(snapshotPath, extraEnv = {}) {
  const out = tmp();
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/seo.mjs")], {
    env: { ...process.env, CONTENT_SNAPSHOT_PATH: snapshotPath, SEO_OUT_DIR: out, CONTENT_SNAPSHOT_STRICT: "", ...extraEnv },
    encoding: "utf8",
  });
  const xml = existsSync(join(out, "sitemap.xml")) ? readFileSync(join(out, "sitemap.xml"), "utf8") : "";
  const articleUrls = [...xml.matchAll(/<loc>[^<]*\/football\/([^/<]+)\/<\/loc>/g)].map((m) => m[1]);
  return { ...r, xml, articleUrls };
}

test("SEO بلا لقطة: نفس روابط TypeScript الحالية (34 رابطاً) وتطابق sitemap الحالي", () => {
  const r = runSeo(join(tmp(), "none.json"));
  assert.equal(r.status, 0);
  assert.equal(r.articleUrls.length, TS_SLUGS.length);
  assert.equal((r.xml.match(/<loc>/g) ?? []).length, 12 + TS_SLUGS.length);
  assert.deepEqual([...r.articleUrls].sort(), [...TS_SLUGS].sort());
});

test("SEO مع لقطة: قائمة sitemap = قائمة prepare/الواجهة نفسها (الموجود + الجديد − tombstones)", () => {
  const gone = TS_SLUGS[4];
  const s = snap({ articles: [art(), art({ slug: "second-new-article", date: "2026-12-06" })], tombstones: [{ slug: gone, status: "deleted" }] });
  const path = writeSnap(tmp(), s);
  const seo = runSeo(path);
  assert.equal(seo.status, 0);
  assert.match(seo.stdout, /Article source: snapshot \(\+2 new, 0 replaced, 1 removed\)/);
  const prep = prepare(path);
  const ui = resolveContent(TS_ITEMS, prep.file).articles.map((a) => a.slug);
  assert.deepEqual([...seo.articleUrls].sort(), [...ui].sort(), "sitemap والواجهة/prerender (عبر articles.ts) نفس القائمة");
  assert.ok(!seo.articleUrls.includes(gone));
  assert.ok(seo.articleUrls.includes("second-new-article"));
  assert.equal(new Set(seo.articleUrls).size, seo.articleUrls.length);
});

test("SEO مع لقطة تالفة: يرجع إلى TypeScript، وفي strict يفشل", () => {
  const bad = writeSnap(tmp(), { ...snap({ articles: [art()] }), sha256: "1".repeat(64) });
  const soft = runSeo(bad);
  assert.equal(soft.status, 0);
  assert.equal(soft.articleUrls.length, TS_SLUGS.length);
  assert.equal(runSeo(bad, { CONTENT_SNAPSHOT_STRICT: "1" }).status, 1);
});

test("الغراء في articles.ts: يستورد resolveContent ويقرأ الملف المولَّد نفسه الذي يكتبه content-prepare، مع احتياط TS", () => {
  const src = readFileSync(join(ROOT, "src/data/articles.ts"), "utf8");
  assert.match(src, /from "\.\.\/\.\.\/scripts\/lib\/content-core\.mjs"/);
  assert.match(src, /import\.meta\.glob\("\.\/generated\/articles\.snapshot\.json"/);
  assert.match(src, /resolveContent\(TS_ARTICLES, generated\)/);
  assert.match(src, /catch \{[^}]*return \{ articles: TS_ARTICLES, redirects: \[\] \};/);
  assert.match(src, /export const ARTICLE_REDIRECTS: readonly ArticleRedirect\[\] = CONTENT\.redirects;/);
  assert.match(src, /const TS_ARTICLES: readonly Article\[\] = \[\.\.\.MOROCCO_ARTICLES, \.\.\.GUIDE_ARTICLES\]/);
  const lib = readFileSync(join(ROOT, "scripts/lib/content-snapshot.mjs"), "utf8");
  assert.match(lib, /DEFAULT_GENERATED_PATH = "src\/data\/generated\/articles\.snapshot\.json"/);
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.ok(pkg.scripts.build.startsWith("node scripts/content-prepare.mjs && node scripts/seo.mjs && tsc -b"), "content-prepare قبل seo وقبل tsc");
  const gi = readFileSync(join(ROOT, ".gitignore"), "utf8");
  assert.match(gi, /^src\/data\/generated\/\r?$/m);
  const prerender = readFileSync(join(ROOT, "scripts/prerender.mjs"), "utf8");
  assert.match(prerender, /ssrLoadModule\("\/src\/data\/articles\.ts"\)/, "prerender يقرأ ARTICLES من articles.ts نفسه");
});

test("قوائم التصنيفات متطابقة بين النواة وarticles.ts", () => {
  const src = readFileSync(join(ROOT, "src/data/articles.ts"), "utf8");
  const block = src.match(/ARTICLE_CATEGORIES = \[([\s\S]*?)\] as const/)[1];
  const ts = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ts, OFFICIAL_CATEGORIES);
});

// ---------- 11. التصدير: من معالج B1 الحقيقي إلى لقطة ----------
const plain = (rows) => rows.map((r) => ({ ...r }));
async function seedEnv() {
  const env = makeEnv();
  const pub = item({ action: "publish", article: articleFields({ slug: "club-news-one", category: "الأندية المغربية", date: "2026-12-03" }) });
  const pub2 = item({ action: "publish", article: articleFields({ slug: "national-team-two", category: "المنتخب المغربي", date: "2026-12-04", cover_image: "", image_alt: "" }) });
  const draft = item({ action: "update", article: articleFields({ slug: "draft-only-one", category: "تاريخ وتحليلات" }) });
  const unpub = item({ action: "publish", article: articleFields({ slug: "was-published-one", category: "المحترفون المغاربة" }) });
  const del = item({ action: "publish", article: articleFields({ slug: "to-be-deleted-one", category: "المسابقات الإفريقية" }) });
  const ren = item({ action: "publish", article: articleFields({ slug: "old-name-slug", category: "الأندية المغربية" }) });
  const res = (await sync(env, [pub, pub2, draft, unpub, del, ren])).json.results;
  assert.ok(res.every((r) => r.result === "ok"), JSON.stringify(res));
  assert.equal((await sync(env, [{ id: unpub.id, action: "unpublish", base_rev: 1 }])).json.results[0].result, "ok");
  assert.equal((await sync(env, [{ id: del.id, action: "delete", base_rev: 1, confirm_slug: "to-be-deleted-one" }])).json.results[0].result, "ok");
  const renamed = await sync(env, [{ ...ren, action: "update", base_rev: 1, allow_slug_change: true, article: articleFields({ slug: "new-name-slug", category: "الأندية المغربية" }) }]);
  assert.equal(renamed.json.results[0].result, "ok", JSON.stringify(renamed.json));
  return env;
}
const rowsOf = (env) => ({ articles: plain(env.DB.rows(EXPORT_QUERIES.articles)), redirects: plain(env.DB.rows(EXPORT_QUERIES.redirects)) });

test("تصدير من بيانات B1 الحقيقية: المنشور فقط في articles، وغيره tombstones بلا محتوى، والتحويل المعاد تسميته tombstone", async () => {
  const env = await seedEnv();
  const s = buildSnapshot(rowsOf(env), { generatedAt: "2026-12-08T10:00:00.000Z", tsSlugs: TS_SLUGS });
  assert.deepEqual(s.articles.map((a) => a.slug), ["national-team-two", "club-news-one", "new-name-slug"]);
  assert.ok(s.articles.every((a) => a.status === "published"));
  const tomb = Object.fromEntries(s.tombstones.map((t) => [t.slug, t.status]));
  assert.deepEqual(tomb, { "draft-only-one": "draft", "old-name-slug": "redirected", "to-be-deleted-one": "deleted", "was-published-one": "unpublished" });
  assert.ok(s.tombstones.every((t) => Object.keys(t).length === 2), "لا محتوى مسودات في tombstones");
  const draftLeak = s.tombstones.find((t) => t.slug === "draft-only-one");
  assert.deepEqual(draftLeak, { slug: "draft-only-one", status: "draft" });
  assert.ok(!JSON.stringify(s.articles).includes("draft-only-one"));
  assert.equal(s.sha256, computeHash(s));
  assert.equal(validateSnapshotContent(s, { tsSlugs: TS_SLUGS }).ok, true);
  // مقال بلا غلاف لا يحمل image؛ ومقال بغلاف يحمله
  assert.equal(s.articles.find((a) => a.slug === "national-team-two").image, undefined);
  assert.equal(s.articles.find((a) => a.slug === "club-news-one").image.alt, "وصف صورة الغلاف التجريبية");
  // ثبات التصدير
  assert.deepEqual(buildSnapshot(rowsOf(env), { generatedAt: "2026-12-08T10:00:00.000Z", tsSlugs: TS_SLUGS }), s);
});

test("نتيجة التصدير الحقيقية تُدمج: لا يظهر مسودة/ملغى/محذوف/اسم قديم، وتبقى كل slugs القديمة", async () => {
  const env = await seedEnv();
  const s = buildSnapshot(rowsOf(env), { tsSlugs: TS_SLUGS });
  const dir = tmp();
  const prep = prepare(writeSnap(dir, s));
  assert.equal(prep.file.status, "ok");
  const r = resolveContent(TS_ITEMS, prep.file);
  const slugs = r.articles.map((a) => a.slug);
  for (const hidden of ["draft-only-one", "was-published-one", "to-be-deleted-one", "old-name-slug"]) assert.ok(!slugs.includes(hidden), hidden);
  for (const shown of ["club-news-one", "national-team-two", "new-name-slug"]) assert.ok(slugs.includes(shown), shown);
  for (const legacy of TS_SLUGS) assert.ok(slugs.includes(legacy), legacy);
  assert.equal(slugs.length, TS_SLUGS.length + 3);
  const seo = runSeo(writeSnap(tmp(), s));
  assert.deepEqual([...seo.articleUrls].sort(), [...slugs].sort());
});

test("التصدير يفشل بوضوح عند قاعدة غير متسقة أو حالة مجهولة بدل التخمين", async () => {
  const env = await seedEnv();
  const rows = rowsOf(env);
  const broken = structuredClone(rows);
  broken.articles.find((a) => a.slug === "club-news-one").body = "## عنوان مختلف\n\nنص مختلف تماماً عن الأقسام المخزّنة في القاعدة بما يكفي من الطول.";
  assert.throws(() => buildSnapshot(broken, { tsSlugs: TS_SLUGS }), /لا يطابق body/);
  const weird = structuredClone(rows);
  weird.articles[0].status = "archived";
  assert.throws(() => buildSnapshot(weird, { tsSlugs: TS_SLUGS }), /حالة غير معروفة/);
  const badRelated = structuredClone(rows);
  badRelated.articles.find((a) => a.slug === "club-news-one").related_json = '["ghost-article-slug"]';
  assert.throws(() => buildSnapshot(badRelated, { tsSlugs: TS_SLUGS }), /related/);
});

test("استعلامات التصدير SELECT فقط، وسكربت التصدير لا يملك وضعاً افتراضياً ولا يستعمل remote تلقائياً", () => {
  for (const sql of Object.values(EXPORT_QUERIES)) {
    assert.match(sql, /^SELECT\s/);
    assert.doesNotMatch(sql, /;|\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA|ATTACH)\b/i);
  }
  const exporter = join(ROOT, "scripts/snapshot-export.mjs");
  const noArgs = spawnSync(process.execPath, [exporter], { encoding: "utf8" });
  assert.equal(noArgs.status, 2);
  assert.equal(spawnSync(process.execPath, [exporter, "--local", "--remote"], { encoding: "utf8" }).status, 2);
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.scripts["snapshot:export"], "node scripts/snapshot-export.mjs");
  assert.ok(!pkg.scripts.build.includes("snapshot-export") && !/--remote/.test(JSON.stringify(pkg.scripts)), "لا remote ولا تصدير داخل البناء");
  const prepareSrc = readFileSync(join(ROOT, "scripts/content-prepare.mjs"), "utf8");
  assert.doesNotMatch(prepareSrc, /wrangler|child_process|fetch\(/, "التحضير بلا شبكة ولا D1");
});

test("snapshot-export --from-json: يكتب ملفاً صالحاً، ولا يكتب فوق ملف موجود دون --force", async () => {
  const env = await seedEnv();
  const dir = tmp();
  const rowsFile = join(dir, "rows.json");
  writeFileSync(rowsFile, JSON.stringify(rowsOf(env)));
  const out = join(dir, "out", "snapshot.json");
  const exporter = join(ROOT, "scripts/snapshot-export.mjs");
  const run = (...a) => spawnSync(process.execPath, [exporter, "--from-json", rowsFile, "--out", out, ...a], { encoding: "utf8" });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(loadSnapshot({ root: ROOT, snapshotPath: out, tsSlugs: TS_SLUGS }).status, "ok");
  const second = run();
  assert.equal(second.status, 1);
  assert.match(second.stderr, /--force/);
  assert.equal(run("--force").status, 0);
  assert.ok(toGeneratedFile({ status: "missing", reason: "x" }).status === "fallback");
});

// ======================= تحويلات 301 (مخطط v2) =======================
const redir = (from_slug, to_slug, status = 301) => ({ from_slug, to_slug, status });
const tombR = (slug) => ({ slug, status: "redirected" });
const CUR = art({ slug: "current-article-c" });

test("تحويل slug قديم إلى مقال منشور جديد: يمر ويُسوَّى ويظهر في resolveContent", () => {
  const s = snap({ articles: [CUR], tombstones: [tombR("old-article-a")], redirects: [redir("old-article-a", "current-article-c")] });
  assert.equal(ok(s).ok, true, ok(s).errors.join("|"));
  const r = resolveContent(TS_ITEMS, gen(s));
  assert.equal(r.source, "snapshot");
  assert.deepEqual(r.redirects, [redir("old-article-a", "current-article-c")]);
  assert.ok(!r.articles.some((a) => a.slug === "old-article-a"), "الاسم القديم لا يُولَّد كمقال");
});

test("الاحتفاظ بـ tombstone للمصدر القديم إلزامي، وtombstone redirected بلا تحويل مرفوض", () => {
  const noTomb = snap({ articles: [CUR], redirects: [redir("old-article-a", "current-article-c")] });
  assert.equal(ok(noTomb).ok, false);
  assert.match(ok(noTomb).errors.join("|"), /بلا tombstone/);
  const orphanTomb = snap({ articles: [CUR], tombstones: [tombR("old-article-a")] });
  assert.equal(ok(orphanTomb).ok, false);
  assert.match(ok(orphanTomb).errors.join("|"), /بلا تحويل/);
  // مصدر مقال TypeScript قديم: tombstone يمنع رجوعه ويبقى التحويل
  const legacy = TS_SLUGS[7];
  const s = snap({ articles: [CUR], tombstones: [tombR(legacy)], redirects: [redir(legacy, "current-article-c")] });
  const r = resolveContent(TS_ITEMS, gen(s));
  assert.ok(!r.articles.some((a) => a.slug === legacy));
  assert.deepEqual(r.redirects, [redir(legacy, "current-article-c")]);
});

test("redirects داخل الـhash: يتغير الـhash بتغيير الوجهة أو الحالة أو إضافة تحويل، ويُرفض ملف عُدّل بلا إعادة حساب", () => {
  const base = snap({ articles: [CUR, art({ slug: "other-current-d" })], tombstones: [tombR("old-article-a")], redirects: [redir("old-article-a", "current-article-c")] });
  const changed = JSON.parse(JSON.stringify(base));
  changed.redirects[0].to_slug = "other-current-d";
  assert.notEqual(computeHash(changed), base.sha256);
  const status = JSON.parse(JSON.stringify(base));
  status.redirects[0].status = 302;
  assert.notEqual(computeHash(status), base.sha256);
  assert.notEqual(computeHash({ ...base, redirects: [] }), base.sha256);
  const loaded = loadSnapshot({ root: ROOT, snapshotPath: writeSnap(tmp(), changed), tsSlugs: TS_SLUGS });
  assert.equal(loaded.status, "invalid");
  assert.match(loaded.reason, /sha256 mismatch/);
  assert.equal(loadSnapshot({ root: ROOT, snapshotPath: writeSnap(tmp(), base, "ok.json"), tsSlugs: TS_SLUGS }).status, "ok");
});

test("loadSnapshot يرفض لقطة v1 أو لقطة بلا redirects حتى لو كان الـhash صحيحاً لمحتواها", () => {
  const v1 = { ...snap({ articles: [CUR] }), schema_version: 1 };
  delete v1.redirects;
  assert.equal(loadSnapshot({ root: ROOT, snapshotPath: writeSnap(tmp(), v1), tsSlugs: TS_SLUGS }).status, "invalid");
  const noRedirects = snap({ articles: [CUR] });
  delete noRedirects.redirects;
  const r = loadSnapshot({ root: ROOT, snapshotPath: writeSnap(tmp(), noRedirects, "n.json"), tsSlugs: TS_SLUGS });
  assert.equal(r.status, "invalid");
  assert.match(r.reason, /redirects/);
});

test("رفض تحويل مكرر أو متعارض أو ذاتي أو slug/حالة غير صالحة", () => {
  const mk = (redirects, tombstones) => snap({ articles: [CUR, art({ slug: "other-current-d" })], tombstones: tombstones ?? [...new Set(redirects.map((e) => e.from_slug))].map(tombR), redirects });
  const bad = {
    duplicate: mk([redir("old-article-a", "current-article-c"), redir("old-article-a", "current-article-c")], [tombR("old-article-a")]),
    conflict: mk([redir("old-article-a", "current-article-c"), redir("old-article-a", "other-current-d")], [tombR("old-article-a")]),
    self: mk([redir("old-article-a", "old-article-a")]),
    badFrom: mk([redir("Bad_Slug", "current-article-c")], [tombR("old-article-a")]),
    badTo: mk([redir("old-article-a", "bad/slug")]),
    status200: mk([redir("old-article-a", "current-article-c", 200)]),
    status404: mk([redir("old-article-a", "current-article-c", 404)]),
    statusString: mk([redir("old-article-a", "current-article-c", "301")]),
    statusMissing: mk([{ from_slug: "old-article-a", to_slug: "current-article-c" }]),
    extraField: mk([{ ...redir("old-article-a", "current-article-c"), created_at: "x" }]),
    notArray: { ...snap({ articles: [CUR] }), redirects: {} },
  };
  for (const [name, s] of Object.entries(bad)) assert.equal(ok(s).ok, false, name);
  assert.deepEqual([...REDIRECT_STATUSES], [301, 302, 303, 307, 308]);
  for (const st of REDIRECT_STATUSES) assert.equal(ok(mk([redir("old-article-a", "current-article-c", st)])).ok, true, String(st));
});

test("رفض وجهة غير موجودة أو غير منشورة (مسودة/ملغى/محذوف) أو tombstone", () => {
  const unknown = snap({ articles: [CUR], tombstones: [tombR("old-article-a")], redirects: [redir("old-article-a", "ghost-destination-x")] });
  assert.match(ok(unknown).errors.join("|"), /غير موجودة/);
  for (const status of ["draft", "unpublished", "deleted"]) {
    const s = snap({ articles: [CUR], tombstones: [tombR("old-article-a"), { slug: "dead-article-z", status }], redirects: [redir("old-article-a", "dead-article-z")] });
    assert.equal(ok(s).ok, false, status);
    assert.match(ok(s).errors.join("|"), /غير منشورة/, status);
  }
  // وجهة مقال TypeScript حُذف بـtombstone
  const tsGone = snap({ articles: [CUR], tombstones: [tombR("old-article-a"), { slug: TS_SLUGS[1], status: "deleted" }], redirects: [redir("old-article-a", TS_SLUGS[1])] });
  assert.equal(ok(tsGone).ok, false);
});

test("تحويل قديم إلى مقال موجود في TypeScript وليس في اللقطة يُقبل", () => {
  const dest = TS_SLUGS[2];
  const s = snap({ tombstones: [tombR("old-name-of-ts")], redirects: [redir("old-name-of-ts", dest)] });
  assert.equal(ok(s).ok, true, ok(s).errors.join("|"));
  const r = resolveContent(TS_ITEMS, gen(s));
  assert.deepEqual(r.redirects, [redir("old-name-of-ts", dest)]);
  assert.ok(r.articles.some((a) => a.slug === dest));
  assert.deepEqual(buildRedirectLines(r.redirects, r.articles.map((a) => a.slug)), [`/football/old-name-of-ts/ /football/${dest}/ 301`]);
});

test("تسوية سلسلة old-a → old-b → current-c إلى old-a → current-c وold-b → current-c، مع حفظ حالة كل مصدر", () => {
  const s = snap({
    articles: [CUR],
    tombstones: [tombR("old-article-a"), tombR("old-article-b")],
    redirects: [redir("old-article-a", "old-article-b", 302), redir("old-article-b", "current-article-c", 301)],
  });
  assert.equal(ok(s).ok, true, ok(s).errors.join("|"));
  assert.deepEqual(ok(s).redirects, [redir("old-article-a", "current-article-c", 302), redir("old-article-b", "current-article-c", 301)]);
  // ثلاث قفزات
  const long = snap({
    articles: [CUR],
    tombstones: ["old-a-one", "old-b-two", "old-c-three"].map(tombR),
    redirects: [redir("old-a-one", "old-b-two"), redir("old-b-two", "old-c-three"), redir("old-c-three", "current-article-c")],
  });
  assert.deepEqual(ok(long).redirects.map((e) => e.to_slug), ["current-article-c", "current-article-c", "current-article-c"]);
  // الترتيب لا يهم
  const shuffled = { ...long, redirects: [...long.redirects].reverse() };
  assert.deepEqual(ok(shuffled).redirects, ok(long).redirects);
});

test("رفض الحلقات الدائرية برسالة واضحة، ورفض السلاسل الأطول من الحد", () => {
  const two = snap({ articles: [CUR], tombstones: [tombR("loop-a-one"), tombR("loop-b-two")], redirects: [redir("loop-a-one", "loop-b-two"), redir("loop-b-two", "loop-a-one")] });
  const res = ok(two);
  assert.equal(res.ok, false);
  assert.match(res.errors.join("|"), /حلقة تحويل: loop-a-one → loop-b-two → loop-a-one/);
  const three = snap({ articles: [CUR], tombstones: ["l-a-1", "l-b-2", "l-c-3"].map(tombR), redirects: [redir("l-a-1", "l-b-2"), redir("l-b-2", "l-c-3"), redir("l-c-3", "l-a-1")] });
  assert.match(ok(three).errors.join("|"), /حلقة تحويل/);
  const names = Array.from({ length: 13 }, (_, i) => `chain-n-${i}`);
  const links = names.map((n, i) => redir(n, i === names.length - 1 ? "current-article-c" : names[i + 1]));
  const tooLong = snap({ articles: [CUR], tombstones: names.map(tombR), redirects: links });
  assert.match(ok(tooLong).errors.join("|"), /أطول من/);
});

test("مصدر منشور لا يكون redirect: مقال اللقطة أو مقال TypeScript الباقي", () => {
  const pub = snap({ articles: [CUR, art({ slug: "second-current-e" })], redirects: [redir("second-current-e", "current-article-c")] });
  assert.equal(ok(pub).ok, false);
  assert.match(ok(pub).errors.join("|"), /ما زال مقالاً منشوراً/);
  const pubAndTomb = snap({ articles: [CUR, art({ slug: "second-current-e" })], tombstones: [tombR("second-current-e")], redirects: [redir("second-current-e", "current-article-c")] });
  assert.equal(ok(pubAndTomb).ok, false, "منشور وtombstone معاً");
  const tsSource = snap({ articles: [CUR], tombstones: [], redirects: [redir(TS_SLUGS[0], "current-article-c")] });
  assert.equal(ok(tsSource).ok, false, "مصدر TypeScript لم يُحذف بـtombstone");
  assert.match(ok(tsSource).errors.join("|"), /ما زال مقالاً منشوراً|بلا tombstone/);
  // resolveRedirects مباشرة
  const direct = resolveRedirects([redir("a-one-x", "b-two-y")], { published: new Set(["a-one-x", "b-two-y"]), tombstones: new Map() });
  assert.equal(direct.errors[0].code, "published_source");
});

test("نقل redirects إلى الملف المولَّد بعد التحقق، وعدم نقلها عند الفشل", () => {
  const s = snap({ articles: [CUR], tombstones: [tombR("old-article-a")], redirects: [redir("old-article-a", "current-article-c")] });
  const loaded = loadSnapshot({ root: ROOT, snapshotPath: writeSnap(tmp(), s), tsSlugs: TS_SLUGS });
  assert.deepEqual(toGeneratedFile(loaded).redirects, s.redirects);
  const prep = prepare(writeSnap(tmp(), s, "p.json"));
  assert.equal(prep.file.status, "ok");
  assert.deepEqual(prep.file.redirects, s.redirects);
  const badSnap = snap({ articles: [CUR], tombstones: [tombR("old-article-a")], redirects: [redir("old-article-a", "ghost-destination-x")] });
  const badPrep = prepare(writeSnap(tmp(), badSnap, "bad.json"));
  assert.equal(badPrep.status, 0);
  assert.equal(badPrep.file.status, "fallback");
  assert.equal(badPrep.file.redirects, undefined, "لا تحويلات غير موثوقة في الملف المولَّد");
  assert.equal(prepare(writeSnap(tmp(), badSnap, "bad2.json"), { CONTENT_SNAPSHOT_STRICT: "1" }).status, 1);
});

test("fallback الآمن: بلا لقطة أو بلقطة تالفة/ذات تحويلات غير سليمة → TypeScript فقط وبلا تحويلات", () => {
  for (const generated of [null, undefined, { status: "fallback", reason: "x" }, gen(snap({ articles: [CUR], redirects: [redir("old-article-a", "current-article-c")] })), gen(snap({ articles: [CUR], tombstones: [tombR("l-a-1"), tombR("l-b-2")], redirects: [redir("l-a-1", "l-b-2"), redir("l-b-2", "l-a-1")] }))]) {
    const r = resolveContent(TS_ITEMS, generated);
    assert.equal(r.source, "ts");
    assert.deepEqual(r.redirects, []);
    assert.equal(r.articles.length, TS_ITEMS.length);
  }
  const dir = tmp();
  const missing = prepare(join(dir, "none.json"));
  assert.equal(missing.file.status, "fallback");
  assert.deepEqual(resolveContent(TS_ITEMS, missing.file).redirects, []);
  const corrupt = prepare(writeSnap(dir, "{ not json", "c.json"));
  assert.deepEqual(resolveContent(TS_ITEMS, corrupt.file).redirects, []);
});

test("dist/_redirects: الصيغة الصحيحة، بلا تكرار، ويحتفظ بالأسطر الموجودة، وفارغ صالح عند غياب التحويلات", () => {
  const dist = tmp();
  const dest = TS_SLUGS[2];
  const lines = buildRedirectLines([redir("old-name-of-ts", dest), redir("another-old-one", dest, 308), redir("old-name-of-ts", dest)], [...TS_SLUGS]);
  assert.deepEqual(lines, [`/football/another-old-one/ /football/${dest}/ 308`, `/football/old-name-of-ts/ /football/${dest}/ 301`]);
  assert.deepEqual(writeRedirectsFile(dist, lines), { added: 2, kept: 0 });
  const text = readFileSync(join(dist, "_redirects"), "utf8");
  assert.equal(text, `/football/another-old-one/ /football/${dest}/ 308\n/football/old-name-of-ts/ /football/${dest}/ 301\n`);
  for (const line of text.trim().split("\n")) assert.match(line, /^\/football\/[a-z0-9-]+\/ \/football\/[a-z0-9-]+\/ (301|302|303|307|308)$/);
  // إعادة الكتابة لا تكرر، والأسطر الموجودة تبقى
  writeFileSync(join(dist, "_redirects"), "# قواعد يدوية\n/old-page /new-page 301\n", "utf8");
  const warns = [];
  assert.deepEqual(writeRedirectsFile(dist, lines, { onWarn: (m) => warns.push(m) }), { added: 2, kept: 2 });
  assert.deepEqual(writeRedirectsFile(dist, lines, { onWarn: (m) => warns.push(m) }), { added: 0, kept: 4 });
  assert.equal(warns.length, 2);
  const again = readFileSync(join(dist, "_redirects"), "utf8").trim().split("\n");
  assert.equal(new Set(again).size, again.length);
  assert.equal(again[0], "# قواعد يدوية");
  // لا تحويلات: ملف فارغ (يُنشأ إن غاب، ويبقى المحتوى الموجود كما هو)
  const empty = tmp();
  assert.deepEqual(writeRedirectsFile(empty, []), { added: 0, kept: 0 });
  assert.equal(readFileSync(join(empty, "_redirects"), "utf8"), "");
  // ملف المصدر public/_redirects لا يُمَس
  assert.ok(!readFileSync(join(ROOT, "scripts/lib/content-snapshot.mjs"), "utf8").includes('"public", "_redirects"'));
});

test("buildRedirectLines يرمي عند أي تحويل غير سليم (يوقف البناء ولا يكتب تحويلاً خاطئاً)", () => {
  const slugs = [...TS_SLUGS];
  const dest = TS_SLUGS[0];
  assert.throws(() => buildRedirectLines([redir("Bad_Slug", dest)], slugs), /غير صالح/);
  assert.throws(() => buildRedirectLines([redir("old-x-one", dest, 200)], slugs), /غير مدعومة/);
  assert.throws(() => buildRedirectLines([redir("old-x-one", "old-x-one")], slugs), /ذاتي/);
  assert.throws(() => buildRedirectLines([redir(TS_SLUGS[1], dest)], slugs), /ما زال مقالاً/);
  assert.throws(() => buildRedirectLines([redir("old-x-one", "not-generated-page")], slugs), /ليست صفحة مولَّدة/);
  assert.throws(() => buildRedirectLines([redir("old-x-one", dest), redir("old-x-one", TS_SLUGS[1])], slugs), /متعارضان/);
  assert.throws(() => buildRedirectLines("x", slugs), /ليست مصفوفة/);
  assert.deepEqual(buildRedirectLines([], slugs), []);
  const many = Array.from({ length: 2001 }, (_, i) => `/football/o${i}/ /football/${dest}/ 301`);
  assert.throws(() => writeRedirectsFile(tmp(), many), /يتجاوز حد/);
});

test("prerender يستهلك ARTICLE_REDIRECTS ويكتب dist/_redirects فقط، دون إضافة المصادر القديمة إلى sitemap", () => {
  const pre = readFileSync(join(ROOT, "scripts/prerender.mjs"), "utf8");
  assert.match(pre, /module\.ARTICLE_REDIRECTS/);
  assert.match(pre, /buildRedirectLines\(/);
  assert.match(pre, /writeRedirectsFile\(dist, redirectLines\)/);
  assert.ok(!/public.{0,20}_redirects/.test(pre), "لا كتابة إلى public/_redirects");
  const gone = "old-name-of-ts";
  const dest = TS_SLUGS[2];
  const s = snap({ articles: [CUR], tombstones: [tombR(gone)], redirects: [redir(gone, "current-article-c")] });
  const seo = runSeo(writeSnap(tmp(), s));
  assert.equal(seo.status, 0);
  assert.ok(!seo.articleUrls.includes(gone), "المصدر القديم ليس في sitemap");
  assert.ok(seo.articleUrls.includes("current-article-c"));
  assert.ok(!seo.xml.includes(`/football/${gone}/`));
  assert.ok(dest);
});

// ---- التصدير من بيانات B1 الحقيقية ----
test("تصدير: إعادة تسمية مرتين (a → b → c) تعطي old-a → c وold-b → c وtombstones redirected للاثنين", async () => {
  const env = makeEnv();
  const first = item({ action: "publish", article: articleFields({ slug: "rename-start-a", category: "الأندية المغربية" }) });
  assert.equal((await sync(env, [first])).json.results[0].result, "ok");
  const r1 = await sync(env, [{ ...first, action: "update", base_rev: 1, allow_slug_change: true, article: articleFields({ slug: "rename-middle-b", category: "الأندية المغربية" }) }]);
  assert.equal(r1.json.results[0].result, "ok", JSON.stringify(r1.json));
  const r2 = await sync(env, [{ ...first, action: "update", base_rev: 2, allow_slug_change: true, article: articleFields({ slug: "rename-final-c", category: "الأندية المغربية" }) }]);
  assert.equal(r2.json.results[0].result, "ok", JSON.stringify(r2.json));
  const rows = rowsOf(env);
  assert.ok(rows.redirects.every((e) => e.status === 301), "عمود status يُقرأ من D1");
  const s = buildSnapshot(rows, { tsSlugs: TS_SLUGS, onWarn: () => {} });
  assert.deepEqual(s.redirects, [redir("rename-middle-b", "rename-final-c"), redir("rename-start-a", "rename-final-c")]);
  assert.deepEqual(s.tombstones, [tombR("rename-middle-b"), tombR("rename-start-a")]);
  assert.equal(s.stats.redirects, 2);
  const r = resolveContent(TS_ITEMS, gen(s));
  assert.equal(r.source, "snapshot");
  assert.deepEqual(r.redirects, s.redirects);
  assert.ok(r.articles.some((a) => a.slug === "rename-final-c"));
  assert.ok(!r.articles.some((a) => a.slug.startsWith("rename-start") || a.slug === "rename-middle-b"));
  assert.equal(s.sha256, computeHash(s));
});

test("تصدير: لا يتجاهل to_slug، ويحفظ status، ويسقط تحويلاً وجهته لم تعد منشورة بدل رفض اللقطة كلها", async () => {
  const env = makeEnv();
  const a = item({ action: "publish", article: articleFields({ slug: "live-article-one", category: "الأندية المغربية" }) });
  const b = item({ action: "publish", article: articleFields({ slug: "doomed-article-a", category: "الأندية المغربية" }) });
  assert.ok((await sync(env, [a, b])).json.results.every((x) => x.result === "ok"));
  assert.equal((await sync(env, [{ ...b, action: "update", base_rev: 1, allow_slug_change: true, article: articleFields({ slug: "doomed-article-b", category: "الأندية المغربية" }) }])).json.results[0].result, "ok");
  assert.equal((await sync(env, [{ id: b.id, action: "delete", base_rev: 2, confirm_slug: "doomed-article-b" }])).json.results[0].result, "ok");
  const warns = [];
  const s = buildSnapshot(rowsOf(env), { tsSlugs: TS_SLUGS, onWarn: (m) => warns.push(m) });
  assert.deepEqual(s.redirects, [], "وجهة محذوفة: لا تحويل");
  assert.equal(warns.length, 1);
  const tomb = Object.fromEntries(s.tombstones.map((t) => [t.slug, t.status]));
  assert.deepEqual(tomb, { "doomed-article-a": "deleted", "doomed-article-b": "deleted" });
  assert.equal(validateSnapshotContent(s, { tsSlugs: TS_SLUGS }).ok, true);
  // لا نخمّن الحالة: status غير مدعوم من D1 يُرفض بدل تحويله إلى 301
  const rows = rowsOf(env);
  const live = { articles: rows.articles, redirects: [{ from_slug: "legacy-old-name", to_slug: "live-article-one", status: 200 }] };
  assert.throws(() => buildSnapshot(live, { tsSlugs: TS_SLUGS, onWarn: () => {} }), /حالة تحويل غير مدعومة/);
  const keep = buildSnapshot({ articles: rows.articles, redirects: [{ from_slug: "legacy-old-name", to_slug: "live-article-one", status: 308 }] }, { tsSlugs: TS_SLUGS, onWarn: () => {} });
  assert.deepEqual(keep.redirects, [redir("legacy-old-name", "live-article-one", 308)]);
});

test("تصدير: مصدر ما زال منشوراً يُتجاهل مع تنبيه، وتحويل ذاتي أو مكرر أو بـslug غير صالح يُرفض", async () => {
  const env = makeEnv();
  const a = item({ action: "publish", article: articleFields({ slug: "still-published-a", category: "الأندية المغربية" }) });
  const b = item({ action: "publish", article: articleFields({ slug: "target-article-b", category: "الأندية المغربية" }) });
  assert.ok((await sync(env, [a, b])).json.results.every((x) => x.result === "ok"));
  const rows = rowsOf(env);
  const warns = [];
  const s = buildSnapshot({ articles: rows.articles, redirects: [{ from_slug: "still-published-a", to_slug: "target-article-b", status: 301 }] }, { tsSlugs: TS_SLUGS, onWarn: (m) => warns.push(m) });
  assert.deepEqual(s.redirects, []);
  assert.ok(!s.tombstones.some((t) => t.slug === "still-published-a"));
  assert.equal(warns.length, 1);
  const withEdges = (redirects) => () => buildSnapshot({ articles: rows.articles, redirects }, { tsSlugs: TS_SLUGS, onWarn: () => {} });
  assert.throws(withEdges([{ from_slug: "old-x-one", to_slug: "old-x-one", status: 301 }]), /ذاتي/);
  assert.throws(withEdges([{ from_slug: "old-x-one", to_slug: "target-article-b", status: 301 }, { from_slug: "old-x-one", to_slug: "target-article-b", status: 301 }]), /مكرر/);
  assert.throws(withEdges([{ from_slug: "old-x-one", to_slug: "target-article-b", status: 301 }, { from_slug: "old-x-one", to_slug: "still-published-a", status: 301 }]), /متعارضان/);
  assert.throws(withEdges([{ from_slug: "Bad Slug", to_slug: "target-article-b", status: 301 }]), /غير صالح/);
  assert.throws(withEdges([{ from_slug: "old-x-one", to_slug: "ghost-gone-zzz", status: 301 }]), /غير موجودة/);
  assert.throws(withEdges([{ from_slug: "loop-a-one", to_slug: "loop-b-two", status: 301 }, { from_slug: "loop-b-two", to_slug: "loop-a-one", status: 301 }]), /حلقة/);
  // تحويل ناتج مكتوب في ملف ثم مُحمَّل ثم مولَّد إلى سطر _redirects
  const good = buildSnapshot({ articles: rows.articles, redirects: [{ from_slug: "legacy-old-name", to_slug: "target-article-b", status: 301 }] }, { tsSlugs: TS_SLUGS, onWarn: () => {} });
  const prep = prepare(writeSnap(tmp(), good));
  const resolved = resolveContent(TS_ITEMS, prep.file);
  assert.deepEqual(buildRedirectLines(resolved.redirects, resolved.articles.map((x) => x.slug)), ["/football/legacy-old-name/ /football/target-article-b/ 301"]);
});
