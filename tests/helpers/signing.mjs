// مساعدات الاختبار: توقيع طلبات كما سيفعل Apps Script، وبيانات مقال تجريبية.
import { buildCanonical, sha256Hex, signCanonical } from "../../functions/_lib/auth.js";
import { handleApiRequest } from "../../functions/_lib/sync.js";
import { migratedDb } from "./d1-shim.mjs";

export const SECRET = "unit-test-secret-not-real-".padEnd(48, "k");
export const EDITOR = "editor@example.com";
export const NOW = new Date("2026-12-08T10:00:00.000Z");
export const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);

export function makeEnv(over = {}) {
  return {
    DB: migratedDb(),
    SYNC_SECRET: SECRET,
    ALLOWED_EDITORS: EDITOR,
    ALLOWED_IMAGE_HOSTS: "images.example.com",
    ...over,
  };
}

const randomId = () => crypto.randomUUID().replace(/-/g, "");

export async function signedRequest({
  path = "/api/sync",
  signedPath = path,
  body = {},
  rawBody,
  secret = SECRET,
  editor = EDITOR,
  timestamp = NOW_SECONDS,
  nonce = randomId(),
  method = "POST",
  contentType = "application/json",
  headers = {},
  omit = [],
  contentLength,
} = {}) {
  const text = rawBody ?? JSON.stringify(body);
  const bytes = new TextEncoder().encode(text);
  const bodyHash = await sha256Hex(bytes);
  const canonical = buildCanonical({ method, path: signedPath, timestamp: String(timestamp), nonce, editor, bodyHash });
  const signature = await signCanonical(secret, canonical);
  const h = {
    "content-type": contentType,
    "content-length": String(contentLength ?? bytes.byteLength),
    "x-blv-timestamp": String(timestamp),
    "x-blv-nonce": nonce,
    "x-blv-signature": signature,
    "x-blv-editor": editor,
    ...headers,
  };
  for (const key of omit) delete h[key];
  const init = { method, headers: h };
  if (method !== "GET" && method !== "HEAD") init.body = text;
  return new Request(`https://blvplay.site${path}`, init);
}

export async function call(env, kind, opts = {}, now = NOW) {
  const path = opts.path ?? (kind === "sync" ? "/api/sync" : "/api/rollback");
  const request = await signedRequest({ ...opts, path });
  const response = await handleApiRequest(request, env, kind, now);
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* ليس JSON */
  }
  return { status: response.status, json, text };
}

export const BODY =
  "## المقدمة\n\n" +
  "فقرة أولى طويلة بما يكفي لاجتياز الحد الأدنى لطول النص في الاختبار التجريبي الحالي.\n\n" +
  "## الخاتمة\n\n" +
  "فقرة ختامية للمقال التجريبي تحتوي معلومات كافية.";

export function articleFields(over = {}) {
  return {
    slug: "test-article-one",
    title: "عنوان مقال تجريبي للاختبار",
    excerpt: "ملخص مقال تجريبي طويل بما يكفي لاجتياز الحد الأدنى لطول الملخص.",
    category: "الكرة المغربية",
    author: "",
    date: "2026-12-01",
    cover_image: "/articles/test-article-one/cover.webp",
    image_alt: "وصف صورة الغلاف التجريبية",
    body: BODY,
    related: "",
    seo_title: "",
    seo_description: "",
    ...over,
  };
}

let counter = 0;
export function item(over = {}) {
  counter += 1;
  return { id: `art-${String(counter).padStart(8, "0")}`, action: "update", base_rev: 0, article: articleFields(), ...over };
}

export const requestId = () => `req-${randomId()}`;

/** يرسل عناصر مزامنة بطلب واحد ويعيد {status, json}. */
export const sync = (env, items, extra = {}) => call(env, "sync", { body: { request_id: requestId(), items }, ...extra });
export const rollback = (env, payload, extra = {}) => call(env, "rollback", { body: { request_id: requestId(), ...payload }, ...extra });
