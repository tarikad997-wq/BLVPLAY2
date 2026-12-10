// أدوات Node للقطة المحتوى: القراءة والتحقق (hash) وبناء اللقطة من صفوف D1 والمسارات.
// تحذير: SHA-256 هنا يكشف التلف وعدم التطابق فقط. ليس توقيعاً: من يعدّل الملف يستطيع إعادة حساب
// الـhash. أصالة اللقطة تُضمن بمراجعتها في Git قبل النشر، لا بهذا الحقل.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseBody } from "../../functions/_lib/validate.js";
import { SNAPSHOT_SCHEMA_VERSION, isValidSlug, resolveRedirects, validateSnapshotContent } from "./content-core.mjs";

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const DEFAULT_SNAPSHOT_PATH = "content/snapshot.json";
export const DEFAULT_GENERATED_PATH = "src/data/generated/articles.snapshot.json";
export const MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;

/** استعلامات التصدير: SELECT فقط، ثابتة، بلا أي إدخال خارجي. */
export const EXPORT_QUERIES = {
  articles:
    "SELECT a.id, a.slug, a.title, a.excerpt, c.name AS category, a.author_id, a.published_date, a.cover_image, a.image_alt, a.body, a.sections_json, a.related_json, a.seo_title, a.seo_description, a.status, a.rev FROM articles a JOIN categories c ON c.id = a.category_id ORDER BY a.slug",
  redirects: "SELECT from_slug, to_slug, status FROM redirects ORDER BY from_slug",
};

export const isStrictMode = (env = process.env) => ["1", "true", "yes"].includes(String(env.CONTENT_SNAPSHOT_STRICT ?? "").toLowerCase());

/** JSON قانوني: مفاتيح مرتبة، لتكون النتيجة ثابتة مهما كان ترتيب الكتابة. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** الـhash يغطي المحتوى فقط (المقالات وtombstones والتحويلات؛ لا generated_at ولا stats) فلا يتغير بإعادة تصدير متطابقة. */
export function computeHash(snapshot) {
  const payload = { schema_version: snapshot.schema_version, articles: snapshot.articles, tombstones: snapshot.tombstones, redirects: snapshot.redirects };
  return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}

/** slugs مقالات TypeScript بالتعبير النمطي نفسه الذي استعمله seo.mjs دائماً (قبل أي بناء). */
export function readTsSlugs(root = ROOT) {
  const files = ["src/data/articles.ts", "src/data/moroccoArticles.ts"];
  const slugs = [];
  for (const f of files) {
    const text = readFileSync(resolve(root, f), "utf8");
    for (const m of text.matchAll(/slug:\s*["']([^"']+)["']/g)) {
      const s = m[1].trim();
      if (s && !slugs.includes(s)) slugs.push(s);
    }
  }
  return slugs;
}

export const resolvePath = (root, p) => (isAbsolute(p) ? p : resolve(root, p));

/**
 * يقرأ اللقطة ويتحقق منها.
 * @returns {{status: "ok"|"missing"|"invalid", reason?: string, errors?: string[], snapshot?: object}}
 */
export function loadSnapshot({ root = ROOT, snapshotPath = process.env.CONTENT_SNAPSHOT_PATH || DEFAULT_SNAPSHOT_PATH, tsSlugs = readTsSlugs(root) } = {}) {
  const url = resolvePath(root, snapshotPath);
  if (!existsSync(url)) return { status: "missing", reason: "snapshot file not found" };
  let text;
  try {
    if (statSync(url).size > MAX_SNAPSHOT_BYTES) return { status: "invalid", reason: "snapshot too large" };
    text = readFileSync(url, "utf8");
  } catch (error) {
    return { status: "invalid", reason: `unreadable: ${error.message}` };
  }
  let snapshot;
  try {
    snapshot = JSON.parse(text);
  } catch (error) {
    return { status: "invalid", reason: `invalid JSON: ${error.message}` };
  }
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) return { status: "invalid", reason: "not an object" };
  if (snapshot.schema_version !== SNAPSHOT_SCHEMA_VERSION) return { status: "invalid", reason: `unsupported schema_version: ${String(snapshot.schema_version)}` };
  if (typeof snapshot.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(snapshot.sha256)) return { status: "invalid", reason: "missing or malformed sha256" };
  if (!Array.isArray(snapshot.articles) || !Array.isArray(snapshot.tombstones)) return { status: "invalid", reason: "articles/tombstones missing" };
  if (!Array.isArray(snapshot.redirects)) return { status: "invalid", reason: "redirects missing (old snapshot? re-export)" };
  if (computeHash(snapshot) !== snapshot.sha256) return { status: "invalid", reason: "sha256 mismatch (file changed or corrupted)" };
  const check = validateSnapshotContent(snapshot, { tsSlugs });
  if (!check.ok) return { status: "invalid", reason: `validation failed: ${check.errors[0]}`, errors: check.errors };
  return { status: "ok", snapshot };
}

/** يبني الملف المولَّد الذي تقرؤه الواجهة: لا يحتوي إلا على ما اجتاز التحقق. */
export function toGeneratedFile(result) {
  if (result.status !== "ok") return { status: "fallback", reason: `${result.status}: ${result.reason}` };
  const s = result.snapshot;
  return {
    status: "ok",
    schema_version: s.schema_version,
    sha256: s.sha256,
    generated_at: s.generated_at ?? null,
    articles: s.articles,
    tombstones: s.tombstones,
    redirects: s.redirects,
  };
}

function parseJsonField(value, field, slug) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`حقل ${field} ليس JSON صالحاً في ${slug}`);
  }
}

const sameJson = (a, b) => canonicalJson(a) === canonicalJson(b);

/**
 * يبني اللقطة من صفوف D1 (نتائج EXPORT_QUERIES). يفشل بخطأ واضح عند أي صف غير متسق بدل التخمين.
 * المقالات المنشورة فقط تدخل articles؛ غيرها يدخل tombstones بالـslug والحالة دون أي محتوى.
 */
export function buildSnapshot({ articles: rows, redirects: redirectRows = [] }, { generatedAt = new Date().toISOString(), tsSlugs = [], onWarn = (m) => console.warn(`تنبيه: ${m}`) } = {}) {
  const published = [];
  const tombstones = new Map();
  for (const row of rows) {
    if (!isValidSlug(row.slug)) throw new Error(`slug غير صالح في D1: ${String(row.slug)}`);
    if (row.status === "published") {
      const sections = parseJsonField(row.sections_json, "sections_json", row.slug);
      const related = parseJsonField(row.related_json, "related_json", row.slug);
      const hosts = new Set();
      for (const s of sections) if (s?.image?.src?.startsWith("https://")) hosts.add(new URL(s.image.src).hostname);
      if (row.cover_image?.startsWith("https://")) hosts.add(new URL(row.cover_image).hostname);
      const parsed = parseBody(String(row.body), hosts);
      if (!parsed.ok || !sameJson(parsed.sections, sections)) {
        throw new Error(`sections_json لا يطابق body في ${row.slug}: القاعدة غير متسقة`);
      }
      const article = {
        slug: row.slug,
        title: row.title,
        excerpt: row.excerpt,
        date: row.published_date,
        category: row.category,
        status: "published",
        sections,
        related,
        author: row.author_id,
        rev: Number(row.rev),
      };
      if (row.cover_image) article.image = { src: row.cover_image, alt: row.image_alt ?? "" };
      if (row.seo_title) article.seo_title = row.seo_title;
      if (row.seo_description) article.seo_description = row.seo_description;
      published.push(article);
    } else if (["draft", "unpublished", "deleted"].includes(row.status)) {
      tombstones.set(row.slug, { slug: row.slug, status: row.status });
    } else {
      throw new Error(`حالة غير معروفة في D1 للمقال ${row.slug}: ${String(row.status)}`);
    }
  }
  const publishedSlugs = new Set(published.map((a) => a.slug));

  // التحويلات: نقرأ from_slug وto_slug وstatus كما هي، ولا نتجاهل الوجهة ولا نحوّل حالة مجهولة إلى 301.
  let edges = [];
  for (const r of redirectRows) {
    if (!isValidSlug(r.from_slug) || !isValidSlug(r.to_slug)) {
      throw new Error(`تحويل بـslug غير صالح في D1: ${String(r.from_slug)} → ${String(r.to_slug)}`);
    }
    if (publishedSlugs.has(r.from_slug)) {
      onWarn(`تحويل متجاهَل: المصدر ${r.from_slug} ما زال مقالاً منشوراً مستقلاً`);
      continue;
    }
    edges.push({ from_slug: r.from_slug, to_slug: r.to_slug, status: Number(r.status) });
  }
  // تحويل وجهته النهائية مقال لم يعد منشوراً (مثلاً أُعيدت تسميته ثم أُلغي نشره) يُسقَط، ويصبح مصدره
  // tombstone بحالة الوجهة؛ كي لا تُرفض اللقطة كلها بسبب مقال واحد. بقية الأخطاء (حلقات، تكرار...) تُرفض.
  const finalSlugs = new Set([...tsSlugs].filter((x) => !tombstones.has(x)).concat([...publishedSlugs]));
  const pre = resolveRedirects(edges, { published: publishedSlugs, tombstones, finalSlugs });
  const dead = new Map(pre.errors.filter((e) => e.code === "dead_destination").map((e) => [e.from, e.dest]));
  if (dead.size) {
    edges = edges.filter((e) => !dead.has(e.from_slug));
    for (const [from, dest] of dead) {
      onWarn(`تحويل أُسقط: ${from} وجهته النهائية ${dest} غير منشورة`);
      if (!tombstones.has(from)) tombstones.set(from, { slug: from, status: tombstones.get(dest).status });
    }
  }
  for (const e of edges) tombstones.set(e.from_slug, { slug: e.from_slug, status: "redirected" });
  edges.sort((a, b) => (a.from_slug < b.from_slug ? -1 : 1));
  published.sort((a, b) => (a.date === b.date ? (a.slug < b.slug ? -1 : 1) : a.date < b.date ? 1 : -1));
  const snapshot = {
    schema_version: SNAPSHOT_SCHEMA_VERSION,
    generated_at: generatedAt,
    source: "d1-export",
    articles: published,
    tombstones: [...tombstones.values()].sort((a, b) => (a.slug < b.slug ? -1 : 1)),
    redirects: edges,
  };
  snapshot.stats = { published: snapshot.articles.length, tombstones: snapshot.tombstones.length, redirects: snapshot.redirects.length };
  snapshot.sha256 = computeHash(snapshot);
  const check = validateSnapshotContent(snapshot, { tsSlugs });
  if (!check.ok) throw new Error(`اللقطة الناتجة لا تجتاز التحقق:\n- ${check.errors.join("\n- ")}`);
  return snapshot;
}

/** حد Cloudflare Pages للتحويلات الثابتة في _redirects. */
export const MAX_STATIC_REDIRECTS = 2000;

/**
 * يكتب <distDir>/_redirects (وليس public/_redirects). يحتفظ بأي أسطر موجودة (نسخة Vite من public)
 * ويضيف أسطر المقالات دون تكرار المصدر. بلا تحويلات: ملف فارغ صالح، فيبقى وجود الملف متسقاً دائماً.
 * @returns {{added: number, kept: number}}
 */
export function writeRedirectsFile(distDir, lines, { onWarn = (m) => console.warn(m) } = {}) {
  const file = resolve(distDir, "_redirects");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const kept = existing.split(/\r?\n/).filter((l) => l.trim() !== "");
  const taken = new Set(kept.filter((l) => !l.trim().startsWith("#")).map((l) => l.trim().split(/\s+/)[0]));
  const added = lines.filter((l) => {
    const source = l.split(" ")[0];
    if (taken.has(source)) {
      onWarn(`تحويل موجود مسبقاً في _redirects، تم تجاوزه: ${source}`);
      return false;
    }
    taken.add(source);
    return true;
  });
  const all = [...kept, ...added];
  if (all.length > MAX_STATIC_REDIRECTS) throw new Error(`عدد التحويلات (${all.length}) يتجاوز حد Cloudflare (${MAX_STATIC_REDIRECTS})`);
  writeFileSync(file, all.length ? `${all.join("\n")}\n` : "", "utf8");
  return { added: added.length, kept: kept.length };
}
