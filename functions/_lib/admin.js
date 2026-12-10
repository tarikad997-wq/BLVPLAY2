// واجهة لوحة الإدارة. الهوية من Cloudflare Access (JWT موثَّق) + قائمة ALLOWED_EDITORS.
// الكتابة لا تكرّر منطق المزامنة: بعد المصادقة يوقّع الخادم الطلب بالسر المحفوظ عنده (SYNC_SECRET)
// ويمرّره إلى handleApiRequest نفسه، فتبقى كل قواعد التحقق والتزامن والمراجعات واحدة.

import { buildCanonical, isEditorAllowed, normalizeEditor, parseAllowedEditors, sha256Hex, signCanonical, MIN_SECRET_LENGTH } from "./auth.js";
import { jsonResponse, handleApiRequest, readLimited } from "./sync.js";
import { verifyAccessJwt } from "./access.js";
import { LIMITS } from "./validate.js";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PAGE_SIZE = 500;

/** يتحقق من هوية المحرر. يعيد { ok: true, email } أو { ok: false, response }. */
export async function authenticateAdmin(request, env, { now = new Date(), getKeys } = {}) {
  const fail = (status, error) => ({ ok: false, response: jsonResponse(status, { error }) });
  const allowed = parseAllowedEditors(env && env.ALLOWED_EDITORS);
  if (allowed.size === 0) return fail(403, "editors_not_configured");

  const url = new URL(request.url);
  // التطوير المحلي فقط: لا يعمل إلا على localhost وبمتغير صريح في .dev.vars.
  if (env.ADMIN_DEV_EMAIL && LOCAL_HOSTS.has(url.hostname)) {
    const dev = normalizeEditor(env.ADMIN_DEV_EMAIL);
    if (dev && isEditorAllowed(allowed, dev)) return { ok: true, email: dev };
  }

  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return fail(500, "admin_not_configured");
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return fail(401, "unauthenticated");
  const verified = await verifyAccessJwt(token, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD, now, ...(getKeys ? { getKeys } : {}) });
  if (!verified.ok) return fail(verified.error === "access_not_configured" ? 500 : 401, verified.error === "access_not_configured" ? "admin_not_configured" : "unauthenticated");
  const email = normalizeEditor(verified.email);
  if (!email || !isEditorAllowed(allowed, email)) return fail(403, "editor_not_allowed");
  return { ok: true, email };
}

function needsDb(env) {
  return env && env.DB ? null : jsonResponse(503, { error: "database_not_configured" });
}

const parseJsonField = (text, fallback) => {
  try {
    const v = JSON.parse(text);
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
};

const toEditorShape = (row) => ({
  id: row.id,
  slug: row.slug,
  title: row.title,
  category: row.category,
  excerpt: row.excerpt,
  author: row.author_id,
  date: row.published_date,
  cover_image: row.cover_image || "",
  image_alt: row.image_alt || "",
  body: row.body,
  related: parseJsonField(row.related_json, []),
  seo_title: row.seo_title || "",
  seo_description: row.seo_description || "",
  status: row.status,
  rev: row.rev,
  source: row.source,
  updated_at: row.updated_at,
  first_published_at: row.first_published_at,
});

/** قراءات لوحة الإدارة. route: session | articles | log | authors. */
export async function handleAdminRead(request, env, route, now = new Date(), opts = {}) {
  if (request.method !== "GET") return jsonResponse(405, { error: "method_not_allowed" }, { allow: "GET" });
  const auth = await authenticateAdmin(request, env, { now, ...opts });
  if (!auth.ok) return auth.response;
  if (route === "session") return jsonResponse(200, { email: auth.email, database: Boolean(env.DB), limits: LIMITS });
  const missing = needsDb(env);
  if (missing) return missing;
  const db = env.DB;
  const url = new URL(request.url);

  try {
    if (route === "articles") {
      const id = url.searchParams.get("id");
      if (id) return await readArticle(db, id, url.searchParams.get("rev"));
      const list = await db
        .prepare(
          `SELECT a.id, a.slug, a.title, a.status, a.rev, a.published_date AS date, a.updated_at, a.author_id AS author, c.name AS category
           FROM articles a JOIN categories c ON c.id = a.category_id
           WHERE a.status != 'deleted' ORDER BY a.updated_at DESC LIMIT ?`,
        )
        .bind(PAGE_SIZE)
        .all();
      const counts = await db.prepare("SELECT status, COUNT(*) AS n FROM articles GROUP BY status").all();
      const cats = await db.prepare("SELECT name FROM categories ORDER BY name").all();
      return jsonResponse(200, { articles: list.results || [], counts: counts.results || [], categories: (cats.results || []).map((c) => c.name) });
    }
    if (route === "log") {
      const rows = await db
        .prepare("SELECT sync_id, created_at, editor, article_id, slug, action, result, message, rev_before, rev_after FROM sync_log ORDER BY created_at DESC LIMIT 100")
        .all();
      return jsonResponse(200, { entries: rows.results || [] });
    }
    if (route === "authors") {
      const rows = await db.prepare("SELECT author_id, name, bio, avatar_url, social_url, status FROM authors ORDER BY name").all();
      return jsonResponse(200, { authors: rows.results || [] });
    }
    return jsonResponse(404, { error: "not_found" });
  } catch (error) {
    console.error("admin_read_error", route, error && error.message ? String(error.message).slice(0, 200) : "unknown");
    return jsonResponse(500, { error: "internal_error" });
  }
}

async function readArticle(db, id, revParam) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return jsonResponse(400, { error: "invalid_id" });
  const row = await db
    .prepare("SELECT a.*, c.name AS category FROM articles a JOIN categories c ON c.id = a.category_id WHERE a.id = ?")
    .bind(id)
    .first();
  if (!row) return jsonResponse(404, { error: "not_found" });
  if (revParam !== null) {
    if (!/^\d{1,9}$/.test(revParam)) return jsonResponse(400, { error: "invalid_rev" });
    const snap = await db.prepare("SELECT snapshot, action, editor, created_at FROM article_revisions WHERE article_id = ? AND rev = ?").bind(id, Number(revParam)).first();
    if (!snap) return jsonResponse(404, { error: "revision_not_found" });
    return jsonResponse(200, { revision: { rev: Number(revParam), action: snap.action, editor: snap.editor, created_at: snap.created_at, snapshot: parseJsonField(snap.snapshot, null) } });
  }
  const revisions = await db
    .prepare("SELECT rev, action, editor, created_at FROM article_revisions WHERE article_id = ? ORDER BY rev DESC LIMIT 100")
    .bind(id)
    .all();
  return jsonResponse(200, { article: toEditorShape(row), revisions: revisions.results || [] });
}

/** كتابة عبر المزامنة نفسها. kind = sync | rollback. */
export async function handleAdminWrite(request, env, kind, now = new Date(), opts = {}) {
  if (request.method !== "POST") return jsonResponse(405, { error: "method_not_allowed" }, { allow: "POST" });
  const auth = await authenticateAdmin(request, env, { now, ...opts });
  if (!auth.ok) return auth.response;

  // حماية CSRF: نفس الأصل فقط، وترويسة مخصّصة تستلزم preflight من أي أصل آخر.
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return jsonResponse(403, { error: "cross_origin_blocked" });
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return jsonResponse(403, { error: "cross_origin_blocked" });
  if (request.headers.get("x-blv-admin") !== "1") return jsonResponse(403, { error: "missing_admin_header" });
  if (!/^application\/json\b/i.test(request.headers.get("content-type") || "")) return jsonResponse(415, { error: "unsupported_media_type" });

  const secret = env.SYNC_SECRET;
  if (!env.DB || typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) return jsonResponse(500, { error: "server_not_configured" });

  // المتصفح لا يضمن إرسال Content-Length عبر HTTP/2؛ نقرأ الجسم بحدّ صارم ونحسب الطول بأنفسنا.
  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader !== null) {
    if (!/^\d{1,10}$/.test(lengthHeader)) return jsonResponse(400, { error: "invalid_length" });
    if (Number(lengthHeader) > LIMITS.maxBodyBytes) return jsonResponse(413, { error: "payload_too_large" });
  }
  const read = await readLimited(request, LIMITS.maxBodyBytes);
  if (read.tooLarge) return jsonResponse(413, { error: "payload_too_large" });
  if (lengthHeader !== null && read.bytes.byteLength !== Number(lengthHeader)) return jsonResponse(400, { error: "length_mismatch" });

  const path = `/api/${kind}`;
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const bodyHash = await sha256Hex(read.bytes);
  const signature = await signCanonical(secret, buildCanonical({ method: "POST", path, timestamp, nonce, editor: auth.email, bodyHash }));

  const signed = new Request(new URL(path, url.origin), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(read.bytes.byteLength),
      "x-blv-timestamp": timestamp,
      "x-blv-nonce": nonce,
      "x-blv-signature": signature,
      "x-blv-editor": auth.email,
    },
    body: read.bytes,
  });
  return handleApiRequest(signed, env, kind, now);
}
