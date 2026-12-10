// منطق المزامنة والاسترجاع فوق Cloudflare D1.
// يستخدم فقط واجهة D1: prepare().bind().first()/run() وdb.batch(). لا RETURNING ولا معاملات يدوية.

import {
  MAX_SKEW_SECONDS,
  NONCE_RETENTION_SECONDS,
  MIN_SECRET_LENGTH,
  buildCanonical,
  checkTimestamp,
  isEditorAllowed,
  parseAllowedEditors,
  parseAuthHeaders,
  sha256Hex,
  verifySignature,
} from "./auth.js";
import {
  LIMITS,
  isValidSlug,
  parseAllowedHosts,
  validateArticle,
  validateItem,
  validateRollbackPayload,
  validateSyncPayload,
} from "./validate.js";

const REQUEST_RETENTION_DAYS = 30;
const PENDING_TAKEOVER_SECONDS = 120; // طلب «قيد التنفيذ» أقدم من هذا يُعدّ متروكاً ويمكن إعادة حجزه
const EPOCH_ISO = "1970-01-01T00:00:00.000Z";
const STATUSES = ["draft", "published", "unpublished", "deleted"];

export function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

const first = (db, sql, ...params) => db.prepare(sql).bind(...params).first();
const n = (v) => (v === undefined ? null : v);

// ---------------------------------------------------------------- نقطة الدخول

/** يعالج طلباً موقَّعاً. kind = "sync" | "rollback". */
export async function handleApiRequest(request, env, kind, now = new Date()) {
  try {
    return await handle(request, env, kind, now);
  } catch (error) {
    console.error("api_error", kind, error && error.message ? String(error.message).slice(0, 200) : "unknown");
    return jsonResponse(500, { error: "internal_error" });
  }
}

async function handle(request, env, kind, now) {
  if (request.method !== "POST") return jsonResponse(405, { error: "method_not_allowed" }, { allow: "POST" });

  const secret = env && env.SYNC_SECRET;
  const db = env && env.DB;
  if (!db || typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
    return jsonResponse(500, { error: "server_not_configured" });
  }

  const headers = parseAuthHeaders(request.headers);
  if (!headers.ok) return jsonResponse(401, { error: headers.error });

  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (!checkTimestamp(headers.timestamp, nowSeconds)) {
    return jsonResponse(401, { error: "timestamp_out_of_range", max_skew_seconds: MAX_SKEW_SECONDS });
  }

  if (!/^application\/json\b/i.test(request.headers.get("content-type") || "")) {
    return jsonResponse(415, { error: "unsupported_media_type" });
  }
  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader === null || !/^\d{1,10}$/.test(lengthHeader)) return jsonResponse(411, { error: "length_required" });
  const declared = Number(lengthHeader);
  if (declared > LIMITS.maxBodyBytes) return jsonResponse(413, { error: "payload_too_large" });

  // لا ثقة كاملة في Content-Length: نقرأ الجسم على دفعات ونتوقف عند تجاوز الحد دون تخزينه كله.
  const read = await readLimited(request, LIMITS.maxBodyBytes);
  if (read.tooLarge) return jsonResponse(413, { error: "payload_too_large" });
  const raw = read.bytes;
  if (raw.byteLength !== declared) return jsonResponse(400, { error: "length_mismatch" });
  const bodyHash = await sha256Hex(raw);

  const canonical = buildCanonical({
    method: request.method,
    path: new URL(request.url).pathname,
    timestamp: headers.timestamp,
    nonce: headers.nonce,
    editor: headers.editorRaw,
    bodyHash,
  });
  if (!(await verifySignature(secret, canonical, headers.signature))) {
    return jsonResponse(401, { error: "invalid_signature" });
  }

  const allowed = parseAllowedEditors(env.ALLOWED_EDITORS);
  if (allowed.size === 0) return jsonResponse(403, { error: "editors_not_configured" });
  if (!isEditorAllowed(allowed, headers.editor)) return jsonResponse(403, { error: "editor_not_allowed" });

  // استهلاك nonce (بعد التحقق من التوقيع حتى لا يملأ المجهولون الجدول).
  await db.prepare("DELETE FROM sync_nonces WHERE created_at < ?").bind(nowSeconds - NONCE_RETENTION_SECONDS).run();
  const nonceInsert = await db
    .prepare("INSERT OR IGNORE INTO sync_nonces (nonce, created_at) VALUES (?, ?)")
    .bind(headers.nonce, nowSeconds)
    .run();
  if (nonceInsert.meta.changes !== 1) return jsonResponse(409, { error: "replay_detected" });

  let payload;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return jsonResponse(400, { error: "invalid_json" });
  }

  const allowedHosts = parseAllowedHosts(env.ALLOWED_IMAGE_HOSTS);
  const ctx = { editor: headers.editor, now, nowIso: now.toISOString(), requestId: null, allowedHosts };
  let response;
  let requestId;

  if (kind === "sync") {
    const check = validateSyncPayload(payload);
    if (!check.ok) return jsonResponse(400, { error: "invalid_payload", errors: check.errors });
    requestId = payload.request_id;
  } else {
    const check = validateRollbackPayload(payload);
    if (!check.ok) return jsonResponse(400, { error: "invalid_payload", errors: check.errors });
    requestId = check.value.request_id;
  }
  ctx.requestId = requestId;

  // إعادة الإرسال الآمنة (idempotency) بحجز ذرّي لـ request_id قبل التنفيذ:
  // INSERT OR IGNORE يضمن أن طلباً واحداً فقط «يملك» التنفيذ. response_json فارغ = قيد التنفيذ.
  const cutoff = new Date(now.getTime() - REQUEST_RETENTION_DAYS * 86400000).toISOString();
  await db.prepare("DELETE FROM sync_requests WHERE created_at < ?").bind(cutoff).run();
  const claim = await db
    .prepare("INSERT OR IGNORE INTO sync_requests (request_id, kind, body_hash, response_json, created_at) VALUES (?, ?, ?, '', ?)")
    .bind(requestId, kind, bodyHash, ctx.nowIso)
    .run();
  if (claim.meta.changes !== 1) {
    const previous = await first(db, "SELECT kind, body_hash, response_json FROM sync_requests WHERE request_id = ?", requestId);
    if (!previous) return jsonResponse(409, { error: "request_in_progress" }, { "retry-after": "1" });
    if (previous.body_hash !== bodyHash || previous.kind !== kind) return jsonResponse(409, { error: "request_id_reused" });
    if (previous.response_json !== "") return jsonResponse(200, { ...JSON.parse(previous.response_json), replayed: true });
    // طلب مطابق ما زال قيد التنفيذ: لا ننفّذه ثانية. نعيد الحجز فقط إن بدا الحاجز متروكاً (انهيار سابق).
    const staleBefore = new Date(now.getTime() - PENDING_TAKEOVER_SECONDS * 1000).toISOString();
    const takeover = await db
      .prepare("UPDATE sync_requests SET created_at = ? WHERE request_id = ? AND kind = ? AND body_hash = ? AND response_json = '' AND created_at < ?")
      .bind(ctx.nowIso, requestId, kind, bodyHash, staleBefore)
      .run();
    if (takeover.meta.changes !== 1) return jsonResponse(409, { error: "request_in_progress" }, { "retry-after": "1" });
  }

  try {
    if (kind === "sync") {
      const results = [];
      for (const item of payload.items) results.push(await safeProcess(() => processItem(db, ctx, item, allowedHosts), db, ctx, item));
      response = { ok: true, kind, request_id: requestId, results };
    } else {
      const v = validateRollbackPayload(payload).value;
      const result = await safeProcess(() => processRollback(db, ctx, v), db, ctx, { id: v.article_id, action: "rollback" });
      response = { ok: true, kind, request_id: requestId, result };
    }
  } catch (error) {
    // خطأ غير متوقع: نحرّر الحجز (تأريخه للأقدم) ليتمكن العميل من إعادة المحاولة فوراً.
    await db
      .prepare("UPDATE sync_requests SET created_at = ? WHERE request_id = ? AND response_json = ''")
      .bind(EPOCH_ISO, requestId)
      .run()
      .catch(() => {});
    throw error;
  }

  await db
    .prepare("UPDATE sync_requests SET response_json = ? WHERE request_id = ? AND body_hash = ? AND response_json = ''")
    .bind(JSON.stringify(response), requestId, bodyHash)
    .run();
  return jsonResponse(200, response);
}

/** يقرأ جسم الطلب بحدّ أقصى للحجم؛ عند التجاوز يلغي القراءة ولا يخزّن الباقي. */
export async function readLimited(request, maxBytes) {
  if (!request.body) return { bytes: new Uint8Array(0) };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return { tooLarge: true };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes };
}

async function safeProcess(fn, db, ctx, item) {
  try {
    return await fn();
  } catch (error) {
    console.error("item_error", error && error.message ? String(error.message).slice(0, 200) : "unknown");
    const id = item && typeof item.id === "string" ? item.id.slice(0, 64) : null;
    const base = { id, slug: null, action: String((item && item.action) || "unknown").slice(0, 30) };
    return outcome(db, ctx, base, "error", "internal_error");
  }
}

// ---------------------------------------------------------------- مساعدات DB

const SELECT_ARTICLE = "SELECT a.*, c.name AS category FROM articles a JOIN categories c ON c.id = a.category_id";

const loadById = (db, id) => first(db, `${SELECT_ARTICLE} WHERE a.id = ?`, id);

function rowToSnapshot(row) {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    excerpt: row.excerpt,
    category: row.category,
    author_id: row.author_id,
    date: row.published_date,
    cover_image: row.cover_image,
    image_alt: row.image_alt,
    body: row.body,
    sections: JSON.parse(row.sections_json),
    related: JSON.parse(row.related_json),
    seo_title: row.seo_title,
    seo_description: row.seo_description,
    status: row.status,
    first_published_at: row.first_published_at,
  };
}

const contentKey = (s) =>
  JSON.stringify([s.slug, s.title, s.excerpt, s.category, s.author_id, s.date, s.cover_image ?? null, s.image_alt ?? null, s.body, s.related, s.seo_title ?? null, s.seo_description ?? null, s.status]);

const everPublished = (row) => Boolean(row.first_published_at) || row.status === "published";

/** يسجّل نتيجة غير ناجحة (أو بلا تغيير) ويعيد كائن النتيجة. */
async function outcome(db, ctx, base, result, message, extra = {}) {
  const entry = { id: base.id ?? null, slug: base.slug ?? null, action: base.action, result, message, ...extra };
  await db
    .prepare(
      "INSERT INTO sync_log (sync_id, created_at, request_id, editor, article_id, slug, action, result, message, rev_before, rev_after) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      crypto.randomUUID(),
      ctx.nowIso,
      n(ctx.requestId),
      n(ctx.editor),
      n(entry.id),
      n(entry.slug),
      base.action,
      result,
      String(message).slice(0, 300),
      n(extra.rev_before),
      n(extra.rev_after),
    )
    .run();
  const { rev_before, rev_after, ...publicExtra } = extra;
  return { ...entry, ...publicExtra, rev: rev_after ?? rev_before ?? null };
}

async function slugProblem(db, slug, existing) {
  const other = await first(db, "SELECT id FROM articles WHERE slug = ?", slug);
  if (other && (!existing || other.id !== existing.id)) return "slug_taken";
  const redirect = await first(db, "SELECT to_slug FROM redirects WHERE from_slug = ?", slug);
  if (redirect && (!existing || redirect.to_slug !== existing.slug)) return "slug_reserved";
  return null;
}

/** المقالات المرتبطة: موجودة وغير محذوفة، وليست المقال نفسه (حتى لو كُتب slugه القديم أثناء إعادة التسمية). */
async function relatedProblem(db, slugs, selfId) {
  for (const slug of slugs) {
    const row = await first(db, "SELECT id FROM articles WHERE slug = ? AND status != 'deleted'", slug);
    if (!row) return { code: "related_not_found", message: `مقال مرتبط غير موجود: ${slug}` };
    if (row.id === selfId) return { code: "related_self_reference", message: "لا يمكن ربط المقال بنفسه" };
  }
  return null;
}

async function authorProblem(db, authorId) {
  const author = await first(db, "SELECT status FROM authors WHERE author_id = ?", authorId);
  return author && author.status === "active" ? null : "unknown_author";
}

/**
 * يصنّف خطأ قيد قاعدة البيانات دون كشف تفاصيله للمستخدم.
 * يعيد: "revision_conflict" | "slug_taken" | "other_constraint" | "not_constraint".
 * (رسائل D1 تحتوي نص SQLite مثل «UNIQUE constraint failed: articles.slug».)
 */
export function classifyConstraintError(error) {
  const text = `${error && error.message ? error.message : ""} ${error && error.cause && error.cause.message ? error.cause.message : ""}`;
  if (!/constraint/i.test(text)) return "not_constraint";
  if (/UNIQUE constraint failed:\s*article_revisions\./i.test(text)) return "revision_conflict";
  if (/UNIQUE constraint failed:\s*articles\.id\b/i.test(text)) return "revision_conflict";
  if (/UNIQUE constraint failed:\s*articles\.slug\b/i.test(text)) return "slug_taken";
  return "other_constraint";
}

/** يبني دفعة الكتابة ويُنفّذها ذرّياً. يعيد نتيجة ok أو conflict. */
async function commit(db, ctx, { existing, snap, action, base }) {
  const newRev = existing ? existing.rev + 1 : 1;
  const t = ctx.nowIso;
  const deletedAt = snap.status === "deleted" ? t : null;
  const guard = "EXISTS (SELECT 1 FROM articles WHERE id = ? AND rev = ?)";
  const sections = JSON.stringify(snap.sections);
  const related = JSON.stringify(snap.related);
  const stmts = [db.prepare("INSERT OR IGNORE INTO categories (name, created_at) VALUES (?, ?)").bind(snap.category, t)];

  if (!existing) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO articles (id, slug, title, excerpt, category_id, author_id, published_date, cover_image, image_alt, body, sections_json, related_json, seo_title, seo_description, status, rev, source, first_published_at, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, (SELECT id FROM categories WHERE name = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'sheet', ?, ?, ?, ?)`,
        )
        .bind(snap.id, snap.slug, snap.title, snap.excerpt, snap.category, snap.author_id, snap.date, n(snap.cover_image), n(snap.image_alt), snap.body, sections, related, n(snap.seo_title), n(snap.seo_description), snap.status, n(snap.first_published_at), t, t, deletedAt),
    );
  } else {
    stmts.push(
      db
        .prepare(
          `UPDATE articles SET slug = ?, title = ?, excerpt = ?, category_id = (SELECT id FROM categories WHERE name = ?), author_id = ?, published_date = ?, cover_image = ?, image_alt = ?, body = ?, sections_json = ?, related_json = ?, seo_title = ?, seo_description = ?, status = ?, rev = ?, first_published_at = ?, updated_at = ?, deleted_at = ?
           WHERE id = ? AND rev = ?`,
        )
        .bind(snap.slug, snap.title, snap.excerpt, snap.category, snap.author_id, snap.date, n(snap.cover_image), n(snap.image_alt), snap.body, sections, related, n(snap.seo_title), n(snap.seo_description), snap.status, newRev, n(snap.first_published_at), t, deletedAt, snap.id, existing.rev),
    );
  }

  if (existing && existing.slug !== snap.slug) {
    stmts.push(db.prepare(`DELETE FROM redirects WHERE from_slug = ? AND ${guard}`).bind(snap.slug, snap.id, newRev));
    if (everPublished(existing)) {
      stmts.push(db.prepare(`UPDATE redirects SET to_slug = ? WHERE to_slug = ? AND ${guard}`).bind(snap.slug, existing.slug, snap.id, newRev));
      stmts.push(
        db.prepare(`INSERT OR REPLACE INTO redirects (from_slug, to_slug, status, created_at) SELECT ?, ?, 301, ? WHERE ${guard}`).bind(existing.slug, snap.slug, t, snap.id, newRev),
      );
    }
  }

  stmts.push(
    db
      .prepare(`INSERT INTO article_revisions (article_id, rev, snapshot, action, editor, request_id, created_at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${guard}`)
      .bind(snap.id, newRev, JSON.stringify(snap), action, n(ctx.editor), n(ctx.requestId), t, snap.id, newRev),
  );
  stmts.push(
    db
      .prepare(
        `INSERT INTO sync_log (sync_id, created_at, request_id, editor, article_id, slug, action, result, message, rev_before, rev_after) SELECT ?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?, ? WHERE ${guard}`,
      )
      .bind(crypto.randomUUID(), t, n(ctx.requestId), n(ctx.editor), snap.id, snap.slug, action, `${action} ok`, existing ? existing.rev : null, newRev, snap.id, newRev),
  );

  let results;
  try {
    results = await db.batch(stmts);
  } catch (error) {
    const kindOfError = classifyConstraintError(error);
    const revBefore = existing ? existing.rev : 0;
    // تعارض نسخ/معرّف متزامن = conflict؛ slug مستخدم = rejected. أي قيد آخر خطأ داخلي (يُسجَّل في الخادم فقط).
    if (kindOfError === "revision_conflict") return outcome(db, ctx, base, "conflict", "concurrent_modification", { rev_before: revBefore });
    if (kindOfError === "slug_taken") return outcome(db, ctx, base, "rejected", "slug_taken", { errors: [{ field: "slug", code: "slug_taken", message: "slug مستخدم لمقال آخر" }], rev_before: revBefore });
    throw error;
  }
  if (!results[1] || !results[1].meta || results[1].meta.changes !== 1) {
    return outcome(db, ctx, base, "conflict", "concurrent_modification", { rev_before: existing ? existing.rev : 0 });
  }
  return { id: snap.id, slug: snap.slug, action: base.action, result: "ok", message: `${action} ok`, rev: newRev };
}

// ---------------------------------------------------------------- مزامنة عنصر

export async function processItem(db, ctx, rawItem, allowedHosts = new Set()) {
  const validated = validateItem(rawItem, { allowedHosts });
  const rawId = rawItem && typeof rawItem.id === "string" ? rawItem.id.slice(0, 64) : null;
  const rawAction = rawItem && typeof rawItem.action === "string" ? rawItem.action.slice(0, 30) : "unknown";
  if (!validated.ok) {
    const summary = validated.errors.slice(0, 5).map((e) => `${e.field}:${e.code}`).join(", ");
    return outcome(db, ctx, { id: rawId, slug: null, action: rawAction }, "rejected", `validation_failed (${summary})`, { errors: validated.errors });
  }

  const item = validated.value;
  const existing = await loadById(db, item.id);
  const base = { id: item.id, slug: item.article ? item.article.slug : existing ? existing.slug : null, action: item.action };
  const reject = (code, message) => outcome(db, ctx, base, "rejected", code, { errors: [{ field: "item", code, message }], rev_before: existing ? existing.rev : null });
  const conflict = (code) => outcome(db, ctx, base, "conflict", code, { rev_before: existing ? existing.rev : null, current_rev: existing ? existing.rev : 0 });

  if (item.action === "delete") {
    if (!existing) return reject("not_found", "المقال غير موجود");
    if (existing.status === "deleted") return reject("already_deleted", "المقال محذوف مسبقاً");
    if (item.confirm_slug !== existing.slug) return reject("confirm_slug_mismatch", "confirm_slug لا يطابق slug المقال");
    if (item.base_rev !== existing.rev) return conflict("stale_revision");
    return commit(db, ctx, { existing, snap: { ...rowToSnapshot(existing), status: "deleted" }, action: "delete", base });
  }

  if (item.action === "unpublish") {
    if (!existing) return reject("not_found", "المقال غير موجود");
    if (existing.status !== "published") return reject("not_published", "المقال غير منشور");
    if (item.base_rev !== existing.rev) return conflict("stale_revision");
    return commit(db, ctx, { existing, snap: { ...rowToSnapshot(existing), status: "unpublished" }, action: "unpublish", base });
  }

  // publish | update
  const article = item.article;
  if (existing && existing.status === "deleted") return reject("article_deleted", "المقال محذوف؛ استخدم الاسترجاع لإعادته");
  if (!existing && item.base_rev !== 0) return reject("unknown_article", "مقال جديد يجب أن يكون base_rev = 0");
  if (existing && item.base_rev !== existing.rev) return conflict("stale_revision");

  if (await authorProblem(db, article.author_id)) return reject("unknown_author", "المؤلف غير موجود أو غير نشط");

  if (existing && existing.slug !== article.slug && (everPublished(existing) || existing.source === "legacy") && !item.allow_slug_change) {
    return reject("slug_change_not_allowed", "تغيير slug مقال منشور يتطلب allow_slug_change=true");
  }
  const slugIssue = await slugProblem(db, article.slug, existing);
  if (slugIssue) return reject(slugIssue, slugIssue === "slug_taken" ? "slug مستخدم لمقال آخر" : "slug محجوز كتحويل لمقال آخر");

  const relatedIssue = await relatedProblem(db, article.related, item.id);
  if (relatedIssue) return reject(relatedIssue.code, relatedIssue.message);

  const status = item.action === "publish" ? "published" : existing ? existing.status : "draft";
  const snap = {
    id: item.id,
    ...article,
    status,
    first_published_at: (existing && existing.first_published_at) || (status === "published" ? ctx.nowIso : null),
  };

  if (existing && contentKey(snap) === contentKey(rowToSnapshot(existing))) {
    return outcome(db, ctx, base, "unchanged", "no_changes", { rev_before: existing.rev, rev_after: existing.rev });
  }
  return commit(db, ctx, { existing, snap, action: item.action, base });
}

// ---------------------------------------------------------------- الاسترجاع

function snapshotShapeOk(s, articleId) {
  const text = (v) => typeof v === "string" && v.length > 0;
  return (
    s && typeof s === "object" && s.id === articleId && isValidSlug(s.slug) && text(s.title) && text(s.excerpt) && text(s.category) &&
    text(s.author_id) && text(s.date) && text(s.body) && Array.isArray(s.sections) && Array.isArray(s.related) && STATUSES.includes(s.status)
  );
}

/** يعيد المقال إلى حالة نسخة سابقة، ويكتبها كنسخة جديدة (لا يمسح التاريخ). */
export async function processRollback(db, ctx, v) {
  const base = { id: v.article_id, slug: null, action: "rollback" };
  const existing = await loadById(db, v.article_id);
  const reject = (code, message) => outcome(db, ctx, base, "rejected", code, { errors: [{ field: "rollback", code, message }], rev_before: existing ? existing.rev : null });
  if (!existing) return reject("not_found", "المقال غير موجود");
  base.slug = existing.slug;
  if (v.base_rev !== existing.rev) return outcome(db, ctx, base, "conflict", "stale_revision", { rev_before: existing.rev, current_rev: existing.rev });
  if (v.target_rev === existing.rev) return reject("already_at_revision", "المقال في هذه النسخة بالفعل");

  const row = await first(db, "SELECT snapshot FROM article_revisions WHERE article_id = ? AND rev = ?", v.article_id, v.target_rev);
  if (!row) return reject("revision_not_found", "النسخة المطلوبة غير موجودة");
  let snap;
  try {
    snap = JSON.parse(row.snapshot);
  } catch {
    return reject("revision_corrupt", "النسخة المخزّنة تالفة");
  }
  if (!snapshotShapeOk(snap, existing.id)) return reject("revision_corrupt", "النسخة المخزّنة تالفة");

  // لا نثق بالنسخة المخزّنة: نعيد التحقق منها بنفس قواعد المقال الحالية (الحقول، النص، الصور، التاريخ...).
  const check = validateArticle(
    {
      slug: snap.slug,
      title: snap.title,
      category: snap.category,
      excerpt: snap.excerpt,
      author: snap.author_id,
      date: snap.date,
      cover_image: snap.cover_image,
      image_alt: snap.image_alt,
      body: snap.body,
      related: snap.related,
      seo_title: snap.seo_title,
      seo_description: snap.seo_description,
    },
    { allowedHosts: ctx.allowedHosts || new Set(), now: ctx.now },
  );
  if (!check.ok) {
    const summary = check.errors.slice(0, 5).map((e) => `${e.field}:${e.code}`).join(", ");
    return outcome(db, ctx, base, "rejected", `revision_invalid (${summary})`, { errors: check.errors.slice(0, 10), rev_before: existing.rev });
  }
  const value = check.value;

  if (await authorProblem(db, value.author_id)) return reject("unknown_author", "مؤلف النسخة غير موجود أو غير نشط");
  const slugIssue = await slugProblem(db, value.slug, existing);
  if (slugIssue) return reject(slugIssue, "slug النسخة مستخدم أو محجوز الآن");
  const relatedIssue = await relatedProblem(db, value.related, existing.id);
  if (relatedIssue) return reject(relatedIssue.code, relatedIssue.message);

  // القيم المكتوبة تأتي من التحقق (بما فيها sections المشتقة من body)، لا من JSON المخزّن مباشرة.
  const snapFirstPublished = typeof snap.first_published_at === "string" ? snap.first_published_at : null;
  const snap2 = {
    id: existing.id,
    ...value,
    status: snap.status,
    first_published_at: existing.first_published_at || (snap.status === "published" ? ctx.nowIso : snapFirstPublished),
  };
  base.slug = snap2.slug;
  return commit(db, ctx, { existing, snap: snap2, action: `rollback:to-${v.target_rev}`, base });
}
