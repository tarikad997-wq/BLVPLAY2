// التحقق من الحمولة في الخادم (لا نثق بما يرسله Apps Script). وحدات صرفة بلا اعتماد على Cloudflare.

export const LIMITS = {
  maxItems: 20,
  maxBodyBytes: 512 * 1024,
  title: [5, 160],
  excerpt: [30, 300],
  category: [2, 60],
  body: [100, 50000],
  heading: [2, 160],
  paragraph: [1, 8000],
  alt: [5, 200],
  seoTitle: 70,
  seoDescription: 180,
  imageUrl: 500,
  related: 6,
  maxSections: 60,
  maxDateYearsAhead: 1, // يمنع أخطاء مثل 3026؛ التاريخ المستقبلي القريب مسموح (نشر مجدول)
  minYear: 2000,
};

// الحقول المسموحة فقط (أعمدة Sheets التي تُرسَل). أي حقل آخر يُرفض بدل أن يُتجاهل بصمت.
export const ARTICLE_FIELDS = ["slug", "title", "category", "excerpt", "author", "date", "cover_image", "image_alt", "body", "related", "seo_title", "seo_description"];
export const ITEM_FIELDS = ["id", "action", "base_rev", "article", "confirm_slug", "allow_slug_change"];
export const SYNC_PAYLOAD_FIELDS = ["request_id", "items"];
export const ROLLBACK_PAYLOAD_FIELDS = ["request_id", "article_id", "target_rev", "base_rev"];
// أعمدة تستخدمها الشيت لكنها يجب ألا تُرسَل داخل article (تُحدَّد من action أو الخادم).
const SERVER_CONTROLLED = { id: "داخل item", status: "يُحدَّد عبر action", rev: "استخدم base_rev", last_sync: "للقراءة فقط", result: "للقراءة فقط", action: "داخل item" };

export const ACTIONS = ["publish", "update", "unpublish", "delete"];
export const DEFAULT_AUTHOR = "blv-play";

export const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const AUTHOR_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/; // معرّف المؤلف (author_id) بأحرف صغيرة
const LOCAL_IMAGE_RE = /^\/[A-Za-z0-9][A-Za-z0-9._\-/]*\.(?:webp|png|jpe?g|avif|gif|svg)$/i;
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
// خطي الزمن (بلا مسح حتى «>»): أي «<» يتبعه حرف لاتيني أو ! أو ? يُعدّ وسماً.
const HTML_RE = /<\s*\/?\s*[a-zA-Z!?]/;
// محارف تحكم اتجاهي قد تُستخدم للتمويه (Trojan Source) + BOM. ZWNJ/ZWJ/LRM/RLM مسموحة لأنها تُستخدم في العربية.
const BIDI_RE = /[\u202A-\u202E\u2066-\u2069\uFEFF]/;
const BASE_REV_MAX = 1_000_000_000;

const utf8 = new TextEncoder();
export const utf8Length = (text) => utf8.encode(text).byteLength;

/** حدّ الطلب 512 كيلوبايت (يُطبَّق في sync.js على الجسم الخام؛ هذه الدالة للاختبار وإعادة الاستخدام). */
export function checkRequestSize(byteLength) {
  if (!Number.isInteger(byteLength) || byteLength < 0) return { ok: false, code: "invalid_length" };
  return byteLength > LIMITS.maxBodyBytes ? { ok: false, code: "payload_too_large" } : { ok: true };
}
const IMAGE_LINE_RE = /^!\[([^\]]*)\]\(([^)\s]+)\)$/;

export const isValidSlug = (s) => typeof s === "string" && s.length <= 100 && SLUG_RE.test(s);

export function isValidDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** يعيد الرابط المقبول أو null. محلي (/articles/x.webp) أو https من نطاق مسموح. */
export function validateImageUrl(value, allowedHosts = new Set()) {
  if (typeof value !== "string" || value.length === 0 || value.length > LIMITS.imageUrl) return null;
  if (value.startsWith("/")) {
    if (value.startsWith("//") || value.includes("..") || value.includes("//")) return null;
    return LOCAL_IMAGE_RE.test(value) ? value : null;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (!allowedHosts.has(url.hostname.toLowerCase())) return null;
  return url.href;
}

export function parseAllowedHosts(value) {
  return new Set(
    String(value ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter((h) => /^[a-z0-9.-]+$/.test(h)),
  );
}

const push = (errors, field, code, message) => errors.push({ field, code, message });

/** يرفض أي مفتاح خارج القائمة المسموحة (يشمل __proto__ لأن JSON.parse ينشئه كمفتاح عادي). */
function rejectUnknown(obj, allowed, errors, hints = {}) {
  for (const key of Object.keys(obj)) {
    if (allowed.includes(key)) continue;
    const shown = key.slice(0, 40);
    const hint = Object.hasOwn(hints, key) ? ` (${hints[key]})` : "";
    push(errors, shown, "unexpected_field", `حقل غير مسموح: ${shown}${hint}`);
  }
}

/** يقرأ نصاً من الحقل. يعيد النص (مقصوصاً) أو null مع تسجيل الخطأ. */
function readText(raw, field, errors, { required = false, min = 0, max = Infinity, multiline = false } = {}) {
  if (raw === undefined || raw === null || raw === "") {
    if (required) push(errors, field, "required", `الحقل ${field} مطلوب`);
    return null;
  }
  if (typeof raw !== "string" && typeof raw !== "number") {
    push(errors, field, "invalid_type", `نوع الحقل ${field} غير صالح`);
    return null;
  }
  const value = String(raw).trim().normalize("NFC");
  if (value === "") {
    if (required) push(errors, field, "required", `الحقل ${field} مطلوب`);
    return null;
  }
  // الطول أولاً: لا نفحص أنماطاً على نص ضخم.
  if (value.length < min || value.length > max) {
    push(errors, field, "length", `طول الحقل ${field} يجب أن يكون بين ${min} و${max}`);
    return null;
  }
  if (CONTROL_RE.test(value) || BIDI_RE.test(value) || (!multiline && /[\r\n]/.test(value))) {
    push(errors, field, "invalid_characters", `الحقل ${field} يحتوي أحرفاً غير مسموحة`);
    return null;
  }
  if (HTML_RE.test(value)) {
    push(errors, field, "html_not_allowed", `الحقل ${field} لا يقبل وسوم HTML`);
    return null;
  }
  return value;
}

/** يحوّل نص body إلى sections: «## عنوان» يبدأ قسماً، سطر فارغ يفصل الفقرات، ![وصف](رابط) صورة القسم. */
export function parseBody(body, allowedHosts = new Set()) {
  const errors = [];
  const sections = [];
  let current = null;
  let lines = [];

  const flushParagraph = () => {
    if (lines.length && current) current.paragraphs.push(lines.join(" ").replace(/\s+/g, " ").trim());
    lines = [];
  };

  for (const rawLine of body.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (line === "") {
      flushParagraph();
    } else if (line.startsWith("## ")) {
      flushParagraph();
      current = { heading: line.slice(3).trim(), paragraphs: [] };
      sections.push(current);
    } else if (/^#{1,6}\s/.test(line)) {
      push(errors, "body", "unsupported_heading", "يُسمح بالعناوين من نوع «## » فقط");
    } else if (IMAGE_LINE_RE.test(line)) {
      flushParagraph();
      const [, alt, url] = line.match(IMAGE_LINE_RE);
      const src = validateImageUrl(url, allowedHosts);
      if (!current) push(errors, "body", "text_before_heading", "الصورة قبل أول عنوان");
      else if (current.image) push(errors, "body", "multiple_section_images", `أكثر من صورة في القسم «${current.heading}»`);
      else if (!src) push(errors, "body", "invalid_image_url", "رابط صورة داخل النص غير مسموح");
      else if (alt.trim().length < LIMITS.alt[0] || alt.trim().length > LIMITS.alt[1]) push(errors, "body", "invalid_image_alt", "وصف الصورة داخل النص غير صالح");
      else current.image = { src, alt: alt.trim() };
    } else {
      if (!current) push(errors, "body", "text_before_heading", "يجب أن يبدأ النص بعنوان «## »");
      if (line.includes("![")) push(errors, "body", "inline_image", "الصورة يجب أن تكون في سطر مستقل: ![وصف](رابط)");
      lines.push(line);
    }
  }
  flushParagraph();

  if (sections.length > LIMITS.maxSections) push(errors, "body", "too_many_sections", `الحد الأقصى ${LIMITS.maxSections} قسماً`);
  if (sections.length === 0) push(errors, "body", "no_sections", "لا توجد أقسام في النص");
  for (const s of sections) {
    if (s.heading.length < LIMITS.heading[0] || s.heading.length > LIMITS.heading[1] || s.heading.includes("![")) push(errors, "body", "invalid_heading", "عنوان قسم غير صالح");
    if (s.paragraphs.length === 0) push(errors, "body", "empty_section", `القسم «${s.heading}» بلا فقرات`);
    for (const p of s.paragraphs) if (p.length > LIMITS.paragraph[1]) push(errors, "body", "paragraph_too_long", "فقرة أطول من الحد");
  }
  return { ok: errors.length === 0, sections, errors };
}

function readRelated(raw, errors) {
  if (raw === undefined || raw === null || raw === "") return [];
  let list;
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === "string") list = raw.split(/[,\n]/);
  else {
    push(errors, "related", "invalid_type", "نوع related غير صالح");
    return [];
  }
  if (list.length > 50) {
    push(errors, "related", "too_many", `الحد الأقصى ${LIMITS.related} مقالات مرتبطة`);
    return [];
  }
  const out = [];
  for (const item of list) {
    if (item === null || item === undefined || item === "") continue;
    if (typeof item !== "string") {
      push(errors, "related", "invalid_type", "عناصر related يجب أن تكون نصوصاً (slug)");
      continue;
    }
    const slug = item.trim();
    if (slug === "") continue;
    if (!isValidSlug(slug)) {
      push(errors, "related", "invalid_slug", `رابط مرتبط غير صالح: ${slug.slice(0, 40)}`);
      continue;
    }
    if (!out.includes(slug)) out.push(slug);
  }
  if (out.length > LIMITS.related) push(errors, "related", "too_many", `الحد الأقصى ${LIMITS.related} مقالات مرتبطة`);
  return out;
}

/** تحقق كامل من حقول المقال (publish/update). */
export function validateArticle(raw, { allowedHosts = new Set(), now = new Date() } = {}) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: [{ field: "article", code: "invalid_type", message: "بيانات المقال غير صالحة" }] };
  }
  rejectUnknown(raw, ARTICLE_FIELDS, errors, SERVER_CONTROLLED);

  const slug = readText(raw.slug, "slug", errors, { required: true, max: 100 });
  if (slug && !isValidSlug(slug)) push(errors, "slug", "invalid_slug", "slug يجب أن يكون أحرفاً لاتينية صغيرة وأرقاماً وشرطات");
  const title = readText(raw.title, "title", errors, { required: true, min: LIMITS.title[0], max: LIMITS.title[1] });
  const excerpt = readText(raw.excerpt, "excerpt", errors, { required: true, min: LIMITS.excerpt[0], max: LIMITS.excerpt[1] });
  let category = readText(raw.category, "category", errors, { required: true, min: LIMITS.category[0], max: LIMITS.category[1] });
  if (category) category = category.replace(/\s+/g, " "); // لا تصنيفات مكررة بسبب مسافات زائدة

  let author = readText(raw.author, "author", errors, { max: 64 }) || DEFAULT_AUTHOR;
  if (!AUTHOR_RE.test(author)) {
    push(errors, "author", "invalid_author", "استخدم author_id من تبويب Authors (أحرف لاتينية صغيرة وأرقام و- و_)");
    author = DEFAULT_AUTHOR;
  }

  const date = readText(raw.date, "date", errors, { required: true, max: 10 });
  if (date && !isValidDate(date)) push(errors, "date", "invalid_date", "التاريخ يجب أن يكون YYYY-MM-DD صحيحاً");
  else if (date) {
    const year = Number(date.slice(0, 4));
    const limit = new Date(now.getTime());
    limit.setUTCFullYear(limit.getUTCFullYear() + LIMITS.maxDateYearsAhead);
    if (year < LIMITS.minYear || date > limit.toISOString().slice(0, 10)) push(errors, "date", "date_out_of_range", "التاريخ خارج المدى المعقول");
  }

  let coverImage = null;
  const coverRaw = readText(raw.cover_image, "cover_image", errors, { max: LIMITS.imageUrl });
  if (coverRaw) {
    coverImage = validateImageUrl(coverRaw, allowedHosts);
    if (!coverImage) push(errors, "cover_image", "invalid_image_url", "رابط الصورة غير مسموح (مسار محلي أو https من نطاق معتمد)");
  }
  const imageAlt = readText(raw.image_alt, "image_alt", errors, { min: LIMITS.alt[0], max: LIMITS.alt[1] });
  if (coverImage && !imageAlt) push(errors, "image_alt", "required", "وصف الصورة مطلوب عند وجود صورة غلاف");

  const bodyText = readText(raw.body, "body", errors, { required: true, min: LIMITS.body[0], max: LIMITS.body[1], multiline: true });
  let body = null;
  let sections = [];
  if (bodyText) {
    body = bodyText.replace(/\r\n?/g, "\n");
    const parsed = parseBody(body, allowedHosts);
    sections = parsed.sections;
    errors.push(...parsed.errors);
  }

  const related = readRelated(raw.related, errors);
  if (slug && related.includes(slug)) push(errors, "related", "self_reference", "لا يمكن ربط المقال بنفسه");

  const seoTitle = readText(raw.seo_title, "seo_title", errors, { max: LIMITS.seoTitle });
  const seoDescription = readText(raw.seo_description, "seo_description", errors, { max: LIMITS.seoDescription });

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    value: {
      slug,
      title,
      excerpt,
      category,
      author_id: author,
      date,
      cover_image: coverImage,
      image_alt: coverImage ? imageAlt : null,
      body,
      sections,
      related,
      seo_title: seoTitle,
      seo_description: seoDescription,
    },
  };
}

/** base_rev: عدد صحيح ≥ 0. إن سمح allowEmpty فالفارغ (صف جديد في Sheets) = 0؛ الخادم يرفضه كتعارض إن كان المقال موجوداً. */
function readBaseRev(raw, errors, { allowEmpty = false } = {}) {
  if (allowEmpty && (raw === undefined || raw === null || raw === "")) return 0;
  const n = typeof raw === "string" && /^\d{1,9}$/.test(raw) ? Number(raw) : raw;
  if (!Number.isInteger(n) || n < 0 || n > BASE_REV_MAX) {
    push(errors, "base_rev", "invalid_rev", "base_rev يجب أن يكون عدداً صحيحاً ≥ 0");
    return null;
  }
  return n;
}

/** تحقق من عنصر واحد داخل items. */
export function validateItem(item, { allowedHosts = new Set(), now = new Date() } = {}) {
  const errors = [];
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { ok: false, errors: [{ field: "item", code: "invalid_type", message: "عنصر غير صالح" }] };
  }
  rejectUnknown(item, ITEM_FIELDS, errors);
  const action = item.action;
  if (!ACTIONS.includes(action)) push(errors, "action", "invalid_action", `action يجب أن يكون واحداً من: ${ACTIONS.join(", ")}`);
  if (typeof item.id !== "string" || !ID_RE.test(item.id)) push(errors, "id", "invalid_id", "معرّف المقال غير صالح (8–64 حرفاً: حروف وأرقام و_ و-)");
  const baseRev = readBaseRev(item.base_rev, errors, { allowEmpty: true });

  let article = null;
  let confirmSlug = null;
  if (action === "publish" || action === "update") {
    const result = validateArticle(item.article, { allowedHosts, now });
    if (result.ok) article = result.value;
    else errors.push(...result.errors);
  }
  if (action === "delete") {
    confirmSlug = typeof item.confirm_slug === "string" ? item.confirm_slug.trim() : "";
    if (!isValidSlug(confirmSlug)) push(errors, "confirm_slug", "required", "الحذف يتطلب confirm_slug مطابقاً للـ slug");
  }
  if (item.allow_slug_change !== undefined && typeof item.allow_slug_change !== "boolean") {
    push(errors, "allow_slug_change", "invalid_type", "allow_slug_change يجب أن يكون true أو false");
  }
  const allowSlugChange = item.allow_slug_change === true;

  if (errors.length) return { ok: false, errors };
  return { ok: true, errors: [], value: { id: item.id, action, base_rev: baseRev, article, confirm_slug: confirmSlug, allow_slug_change: allowSlugChange } };
}

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function validateSyncPayload(payload) {
  const errors = [];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, errors: [{ field: "payload", code: "invalid_type", message: "الحمولة يجب أن تكون كائناً" }] };
  }
  rejectUnknown(payload, SYNC_PAYLOAD_FIELDS, errors);
  if (typeof payload.request_id !== "string" || !REQUEST_ID_RE.test(payload.request_id)) push(errors, "request_id", "invalid_request_id", "request_id غير صالح");
  if (!Array.isArray(payload.items) || payload.items.length === 0) push(errors, "items", "required", "items مطلوبة");
  else if (payload.items.length > LIMITS.maxItems) push(errors, "items", "too_many", `الحد الأقصى ${LIMITS.maxItems} عنصراً في الطلب`);
  else {
    const seen = new Set();
    const slugs = new Set();
    for (const it of payload.items) {
      const id = it && typeof it.id === "string" ? it.id : null;
      if (id && seen.has(id)) push(errors, "items", "duplicate_id", `معرّف مكرر داخل الطلب: ${id.slice(0, 20)}`);
      if (id) seen.add(id);
      const slug = it && it.article && typeof it.article === "object" && typeof it.article.slug === "string" ? it.article.slug.trim() : null;
      if (slug && slugs.has(slug)) push(errors, "items", "duplicate_slug", `slug مكرر داخل الطلب: ${slug.slice(0, 40)}`);
      if (slug) slugs.add(slug);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, errors: [] };
}

export function validateRollbackPayload(payload) {
  const errors = [];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, errors: [{ field: "payload", code: "invalid_type", message: "الحمولة يجب أن تكون كائناً" }] };
  }
  rejectUnknown(payload, ROLLBACK_PAYLOAD_FIELDS, errors);
  if (typeof payload.request_id !== "string" || !REQUEST_ID_RE.test(payload.request_id)) push(errors, "request_id", "invalid_request_id", "request_id غير صالح");
  if (typeof payload.article_id !== "string" || !ID_RE.test(payload.article_id)) push(errors, "article_id", "invalid_id", "article_id غير صالح");
  const targetRev = payload.target_rev;
  if (!Number.isInteger(targetRev) || targetRev < 1 || targetRev > BASE_REV_MAX) push(errors, "target_rev", "invalid_rev", "target_rev يجب أن يكون عدداً صحيحاً ≥ 1");
  const baseRev = readBaseRev(payload.base_rev, errors);
  if (baseRev !== null && baseRev < 1) push(errors, "base_rev", "invalid_rev", "base_rev يجب أن يكون ≥ 1");
  return errors.length ? { ok: false, errors } : { ok: true, errors: [], value: { request_id: payload.request_id, article_id: payload.article_id, target_rev: targetRev, base_rev: baseRev } };
}
