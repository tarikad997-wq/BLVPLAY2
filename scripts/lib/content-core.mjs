// نواة المحتوى: دوال نقية بلا أي استيراد من Node، لتعمل في Node (seo/prepare/tests) وفي حزمة Vite
// (src/data/articles.ts) بمنطق واحد. لا قراءة ملفات ولا SHA-256 هنا (انظر content-snapshot.mjs).

// v2: أُضيف redirects (من D1) وأصبح الـhash يشملها. اللقطات v1 تُرفض ويُعاد تصديرها.
export const SNAPSHOT_SCHEMA_VERSION = 2;

/** التصنيفات الرياضية الرسمية. أدلة الاستخدام تبقى في TypeScript ولا تأتي من اللقطة. */
export const OFFICIAL_CATEGORIES = [
  "المنتخب المغربي",
  "الأندية المغربية",
  "المحترفون المغاربة",
  "المسابقات الإفريقية",
  "تاريخ وتحليلات",
];

/**
 * حالات D1 الفعلية (CHECK في 0001_init.sql): draft, published, unpublished, deleted.
 * كل حالة غير published تُعتبر "شاهد إزالة" (tombstone) يمنع عودة المقال القديم من TypeScript.
 * "redirected" ليست حالة في جدول المقالات: تأتي من جدول redirects (slug قديم أُعيدت تسميته).
 * لا توجد حالة archived في المخطط.
 */
export const TOMBSTONE_STATUSES = ["draft", "unpublished", "deleted", "redirected"];

/** أقصى نسبة من slugs TypeScript يجوز لقطة واحدة إزالتها؛ فوقها تُرفض اللقطة (حماية من تصدير خاطئ). */
export const MAX_LEGACY_REMOVAL_RATIO = 0.5;

/**
 * حالات التحويل المدعومة في ملف _redirects على Cloudflare Pages (تحويلات HTTP فقط).
 * أي حالة أخرى تُرفض ولا تُحوَّل بصمت إلى 301.
 */
export const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

/** أقصى عدد قفزات عند تسوية سلسلة تحويلات (حماية من بيانات شاذة). */
export const MAX_REDIRECT_CHAIN = 10;

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// مطابق لـ AUTHOR_RE في functions/_lib/validate.js (معرّف المؤلف author_id).
const AUTHOR_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const ARTICLE_KEYS = ["slug", "title", "excerpt", "date", "category", "status", "image", "sections", "related", "author", "seo_title", "seo_description", "rev"];
const REQUIRED_KEYS = ["slug", "title", "excerpt", "date", "category", "status", "sections", "related"];
const HTML_RE = /<\/?[a-zA-Z!]/;
const MAX_SECTIONS = 60;
const MAX_RELATED = 6;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string";
const inRange = (s, min, max) => isStr(s) && s.trim().length >= min && s.length <= max;

export function isValidSlug(s) {
  return isStr(s) && s.length <= 100 && SLUG_RE.test(s);
}

export function isValidDate(s) {
  if (!isStr(s) || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function validImageSrc(src) {
  if (!isStr(src) || src.length > 500) return false;
  if (src.startsWith("/")) return !src.startsWith("//") && !src.includes("..") && !/[\s"'<>\\]/.test(src);
  try {
    const u = new URL(src);
    return u.protocol === "https:" && !u.username && !u.password;
  } catch {
    return false;
  }
}

function checkImage(image, where, errors) {
  if (!isObj(image)) return void errors.push(`${where}: image يجب أن يكون كائناً`);
  const extra = Object.keys(image).filter((k) => !["src", "alt", "caption", "width", "height"].includes(k));
  if (extra.length) errors.push(`${where}: حقول صورة غير مسموحة: ${extra.join(", ")}`);
  if (!validImageSrc(image.src)) errors.push(`${where}: رابط صورة غير صالح`);
  if (!inRange(image.alt, 5, 200) || HTML_RE.test(image.alt)) errors.push(`${where}: وصف الصورة غير صالح`);
}

function checkArticle(a, where, errors) {
  if (!isObj(a)) return void errors.push(`${where}: المقال ليس كائناً`);
  const unknown = Object.keys(a).filter((k) => !ARTICLE_KEYS.includes(k));
  if (unknown.length) errors.push(`${where}: حقول غير مسموحة: ${unknown.join(", ")}`);
  for (const k of REQUIRED_KEYS) if (!(k in a)) errors.push(`${where}: الحقل ${k} مفقود`);
  if ("slug" in a && !isValidSlug(a.slug)) errors.push(`${where}: slug غير صالح`);
  if ("title" in a && (!inRange(a.title, 5, 160) || HTML_RE.test(a.title))) errors.push(`${where}: عنوان غير صالح`);
  if ("excerpt" in a && (!inRange(a.excerpt, 30, 300) || HTML_RE.test(a.excerpt))) errors.push(`${where}: مقتطف غير صالح`);
  if ("date" in a && !isValidDate(a.date)) errors.push(`${where}: تاريخ غير صالح`);
  if ("category" in a && !OFFICIAL_CATEGORIES.includes(a.category)) errors.push(`${where}: تصنيف غير معتمد`);
  if ("status" in a && a.status !== "published") errors.push(`${where}: الحالة يجب أن تكون published (وجدنا ${String(a.status)})`);
  if (a.image !== undefined) checkImage(a.image, `${where}.image`, errors);
  if ("sections" in a) {
    if (!Array.isArray(a.sections) || a.sections.length < 1 || a.sections.length > MAX_SECTIONS) {
      errors.push(`${where}: أقسام غير صالحة`);
    } else {
      a.sections.forEach((s, i) => {
        const w = `${where}.sections[${i}]`;
        if (!isObj(s)) return void errors.push(`${w}: ليس كائناً`);
        const ex = Object.keys(s).filter((k) => !["heading", "paragraphs", "image"].includes(k));
        if (ex.length) errors.push(`${w}: حقول غير مسموحة: ${ex.join(", ")}`);
        if (!inRange(s.heading, 2, 160) || HTML_RE.test(s.heading)) errors.push(`${w}: عنوان قسم غير صالح`);
        if (!Array.isArray(s.paragraphs) || s.paragraphs.length < 1) errors.push(`${w}: بلا فقرات`);
        else if (s.paragraphs.some((p) => !isStr(p) || p.trim() === "" || p.length > 8000 || HTML_RE.test(p))) errors.push(`${w}: فقرة غير صالحة`);
        if (s.image !== undefined) checkImage(s.image, `${w}.image`, errors);
      });
    }
  }
  if ("related" in a) {
    if (!Array.isArray(a.related) || a.related.length > MAX_RELATED || a.related.some((r) => !isValidSlug(r))) errors.push(`${where}: related غير صالح`);
  }
  if (a.seo_title !== undefined && (!isStr(a.seo_title) || a.seo_title.length > 70)) errors.push(`${where}: seo_title غير صالح`);
  if (a.seo_description !== undefined && (!isStr(a.seo_description) || a.seo_description.length > 180)) errors.push(`${where}: seo_description غير صالح`);
  if (a.author !== undefined && !(isStr(a.author) && AUTHOR_RE.test(a.author))) errors.push(`${where}: author غير صالح`);
  if (a.rev !== undefined && !(Number.isInteger(a.rev) && a.rev >= 1)) errors.push(`${where}: rev غير صالح`);
}

/**
 * فحص بنية اللقطة (بلا hash). tsSlugs اختياري: عند تمريره تُفحص روابط related وحماية الإزالة الجماعية.
 * @returns {{ok: boolean, errors: string[], redirects: {from_slug,to_slug,status}[]}} redirects = التحويلات بعد تسوية السلاسل (فارغة عند الفشل)
 */
export function validateSnapshotContent(snapshot, { tsSlugs } = {}) {
  const errors = [];
  if (!isObj(snapshot)) return { ok: false, errors: ["اللقطة ليست كائناً"] };
  if (snapshot.schema_version !== SNAPSHOT_SCHEMA_VERSION) {
    return { ok: false, errors: [`إصدار مخطط غير مدعوم: ${String(snapshot.schema_version)}`] };
  }
  if (!Array.isArray(snapshot.articles)) errors.push("articles ليست مصفوفة");
  if (!Array.isArray(snapshot.tombstones)) errors.push("tombstones ليست مصفوفة");
  if (!Array.isArray(snapshot.redirects)) errors.push("redirects ليست مصفوفة (لقطة قديمة؟ أعد التصدير)");
  if (errors.length) return { ok: false, errors };

  const published = new Map();
  snapshot.articles.forEach((a, i) => {
    checkArticle(a, `articles[${i}]`, errors);
    if (isObj(a) && isStr(a.slug)) {
      if (published.has(a.slug)) errors.push(`slug مكرر في المقالات: ${a.slug}`);
      published.set(a.slug, a);
    }
  });

  const tomb = new Map();
  snapshot.tombstones.forEach((t, i) => {
    const where = `tombstones[${i}]`;
    if (!isObj(t) || Object.keys(t).some((k) => !["slug", "status"].includes(k))) return void errors.push(`${where}: شكل غير صالح`);
    if (!isValidSlug(t.slug)) errors.push(`${where}: slug غير صالح`);
    if (!TOMBSTONE_STATUSES.includes(t.status)) errors.push(`${where}: حالة غير معروفة: ${String(t.status)}`);
    if (tomb.has(t.slug)) errors.push(`slug مكرر في tombstones: ${t.slug}`);
    if (published.has(t.slug)) errors.push(`slug منشور وفي tombstones معاً: ${t.slug}`);
    tomb.set(t.slug, t.status);
  });

  if (errors.length === 0 && tsSlugs) {
    const ts = new Set(tsSlugs);
    const finalSlugs = new Set([...ts].filter((s) => !tomb.has(s)));
    for (const s of published.keys()) finalSlugs.add(s);
    for (const a of published.values()) {
      for (const r of a.related) {
        if (r === a.slug) errors.push(`related ذاتي في ${a.slug}`);
        else if (!finalSlugs.has(r)) errors.push(`related مفقود أو محذوف في ${a.slug}: ${r}`);
      }
    }
    const removed = [...tomb.keys()].filter((s) => ts.has(s));
    if (ts.size > 0 && removed.length / ts.size > MAX_LEGACY_REMOVAL_RATIO) {
      errors.push(`إزالة جماعية مشبوهة: ${removed.length} من ${ts.size} مقالاً قديماً`);
    }
  }
  let redirects = [];
  if (errors.length === 0) {
    const finalSlugs = tsSlugs ? new Set([...tsSlugs].filter((x) => !tomb.has(x)).concat([...published.keys()])) : null;
    const res = resolveRedirects(snapshot.redirects, { published: new Set(published.keys()), tombstones: tomb, finalSlugs });
    for (const e of res.errors) errors.push(e.message);
    redirects = res.resolved;
    // tombstone بحالة redirected ⇔ وجود تحويل لهذا المصدر: لا يُفقد to_slug ولا يبقى تحويل بلا شاهد إزالة.
    const sources = new Set(snapshot.redirects.map((e) => e.from_slug));
    for (const [slug, status] of tomb) if (status === "redirected" && !sources.has(slug)) errors.push(`tombstone redirected بلا تحويل: ${slug}`);
    for (const slug of sources) if (tomb.get(slug) !== "redirected") errors.push(`مصدر تحويل بلا tombstone بحالة redirected: ${slug}`);
  }
  return { ok: errors.length === 0, errors, redirects: errors.length === 0 ? redirects : [] };
}


const REDIRECT_KEYS = ["from_slug", "to_slug", "status"];

/**
 * فحص بنية التحويلات وتسويتها إلى الوجهة النهائية.
 * @param redirects  [{from_slug, to_slug, status}] كما في جدول redirects
 * @param ctx.published  مجموعة slugs المقالات المنشورة في اللقطة
 * @param ctx.tombstones خريطة slug → status لشواهد الإزالة
 * @param ctx.finalSlugs مجموعة slugs المحتوى النهائي (اللقطة + مقالات TypeScript الباقية)، أو null لتخطي فحص الوجود
 * @returns {{resolved: {from_slug,to_slug,status}[], errors: {code,from,message}[]}}
 */
export function resolveRedirects(redirects, { published, tombstones, finalSlugs = null }) {
  const errors = [];
  const err = (code, from, message, extra = {}) => errors.push({ code, from, message, ...extra });
  if (!Array.isArray(redirects)) return { resolved: [], errors: [{ code: "shape", from: null, message: "redirects ليست مصفوفة" }] };

  const edges = new Map();
  for (const [i, e] of redirects.entries()) {
    const where = `redirects[${i}]`;
    if (!isObj(e) || Object.keys(e).some((k) => !REDIRECT_KEYS.includes(k)) || REDIRECT_KEYS.some((k) => !(k in e))) {
      err("shape", null, `${where}: شكل غير صالح`);
      continue;
    }
    if (!isValidSlug(e.from_slug)) err("bad_slug", String(e.from_slug), `${where}: slug المصدر غير صالح`);
    if (!isValidSlug(e.to_slug)) err("bad_slug", String(e.from_slug), `${where}: slug الوجهة غير صالح`);
    if (!REDIRECT_STATUSES.includes(e.status)) err("bad_status", String(e.from_slug), `${where}: حالة تحويل غير مدعومة: ${String(e.status)}`);
    if (e.from_slug === e.to_slug) err("self", e.from_slug, `${where}: تحويل ذاتي: ${e.from_slug}`);
    if (edges.has(e.from_slug)) {
      const same = edges.get(e.from_slug).to_slug === e.to_slug;
      err(same ? "duplicate" : "conflict", e.from_slug, `${where}: ${same ? "تحويل مكرر" : "تحويلان متعارضان"} للمصدر ${e.from_slug}`);
    } else edges.set(e.from_slug, e);
  }
  if (errors.length) return { resolved: [], errors };

  const resolved = [];
  for (const from of [...edges.keys()].sort()) {
    const edge = edges.get(from);
    if (published.has(from) || (finalSlugs && finalSlugs.has(from))) {
      err("published_source", from, `المصدر ${from} ما زال مقالاً منشوراً`);
      continue;
    }
    const path = [from];
    let cur = edge.to_slug;
    let broken = false;
    while (edges.has(cur)) {
      if (path.includes(cur)) {
        err("cycle", from, `حلقة تحويل: ${[...path, cur].join(" → ")}`);
        broken = true;
        break;
      }
      path.push(cur);
      if (path.length > MAX_REDIRECT_CHAIN) {
        err("chain_too_long", from, `سلسلة تحويل أطول من ${MAX_REDIRECT_CHAIN}: ${path.join(" → ")}`);
        broken = true;
        break;
      }
      cur = edges.get(cur).to_slug;
    }
    if (broken) continue;
    if (tombstones.has(cur)) {
      err("dead_destination", from, `الوجهة النهائية ${cur} غير منشورة (${tombstones.get(cur)}): ${from} → ${cur}`, { dest: cur });
      continue;
    }
    if (!published.has(cur) && finalSlugs && !finalSlugs.has(cur)) {
      err("missing_destination", from, `الوجهة ${cur} غير موجودة في المحتوى النهائي: ${from}`);
      continue;
    }
    resolved.push({ from_slug: from, to_slug: cur, status: edge.status });
  }
  return { resolved, errors };
}

const byDateDescThenSlug = (a, b) => (a.date === b.date ? (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0) : a.date < b.date ? 1 : -1);

function toSiteArticle(a) {
  const out = { slug: a.slug, title: a.title, excerpt: a.excerpt, date: a.date, category: a.category };
  if (a.image) out.image = a.image;
  out.sections = a.sections;
  out.related = a.related;
  return out;
}

/**
 * قاعدة الدمج (اللقطة تغلب لكل slug):
 *  - slug ضمن tombstones: يُحذف من TypeScript ولا يعود.
 *  - slug منشور في اللقطة وموجود في TypeScript: تحلّ نسخة اللقطة محله في الموضع نفسه.
 *  - slug غير مذكور في اللقطة: يبقى مقال TypeScript كما هو (لا يختفي slug بسبب لقطة ناقصة).
 *  - مقالات اللقطة الجديدة: تُوضع في المقدمة مرتبة (التاريخ تنازلياً ثم slug تصاعدياً).
 * الإدخال يُفترض أنه اجتاز validateSnapshotContent.
 */
export function mergeContent(tsItems, snapshot) {
  const published = new Map(snapshot.articles.map((a) => [a.slug, a]));
  const tomb = new Set(snapshot.tombstones.map((t) => t.slug));
  const tsSlugs = new Set(tsItems.map((t) => t.slug));
  const kept = [];
  const replaced = [];
  const removed = [];
  for (const item of tsItems) {
    if (tomb.has(item.slug)) removed.push(item.slug);
    else if (published.has(item.slug)) {
      replaced.push(item.slug);
      kept.push(toSiteArticle(published.get(item.slug)));
    } else kept.push(item);
  }
  const added = snapshot.articles.filter((a) => !tsSlugs.has(a.slug)).sort(byDateDescThenSlug).map(toSiteArticle);
  return { articles: [...added, ...kept], added: added.map((a) => a.slug), replaced, removed };
}

/**
 * نقطة الدخول الموحدة. generated = محتوى الملف المولَّد بواسطة content-prepare (أو null/undefined).
 * أي نقص أو خلل يُرجع TypeScript كما هو.
 */
export function resolveContent(tsItems, generated) {
  const fallback = (reason) => ({ articles: [...tsItems], source: "ts", reason, redirects: [] });
  try {
    if (!generated) return fallback("no-generated-file");
    if (generated.status !== "ok") return fallback(`generated-status:${String(generated.status)}`);
    const check = validateSnapshotContent(generated, { tsSlugs: tsItems.map((t) => t.slug) });
    if (!check.ok) return fallback(`invalid:${check.errors[0]}`);
    const merged = mergeContent(tsItems, generated);
    return { articles: merged.articles, source: "snapshot", added: merged.added, replaced: merged.replaced, removed: merged.removed, redirects: check.redirects };
  } catch (error) {
    return fallback(`error:${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * أسطر _redirects للتحويلات المتحقق منها: "/football/<من>/ /football/<إلى>/ <حالة>".
 * أي خلل يعني خللاً في المصدر فيُرمى خطأ (يوقف البناء) بدل كتابة تحويل خاطئ.
 * @param redirects   التحويلات بعد التسوية (resolveContent().redirects)
 * @param articleSlugs slugs الصفحات التي ستُولَّد فعلاً
 */
export function buildRedirectLines(redirects, articleSlugs) {
  if (!Array.isArray(redirects)) throw new Error("التحويلات ليست مصفوفة");
  const slugs = new Set(articleSlugs);
  const bySource = new Map();
  for (const r of redirects) {
    const label = `${String(r?.from_slug)} → ${String(r?.to_slug)}`;
    if (!isValidSlug(r?.from_slug) || !isValidSlug(r?.to_slug)) throw new Error(`تحويل بـslug غير صالح: ${label}`);
    if (!REDIRECT_STATUSES.includes(r.status)) throw new Error(`حالة تحويل غير مدعومة (${String(r.status)}): ${label}`);
    if (r.from_slug === r.to_slug) throw new Error(`تحويل ذاتي: ${label}`);
    if (slugs.has(r.from_slug)) throw new Error(`مصدر التحويل ما زال مقالاً مولَّداً: ${label}`);
    if (!slugs.has(r.to_slug)) throw new Error(`وجهة التحويل ليست صفحة مولَّدة: ${label}`);
    const line = `/football/${r.from_slug}/ /football/${r.to_slug}/ ${r.status}`;
    if (bySource.has(r.from_slug) && bySource.get(r.from_slug) !== line) throw new Error(`تحويلان متعارضان للمصدر ${r.from_slug}`);
    bySource.set(r.from_slug, line);
  }
  return [...bySource.values()].sort();
}
