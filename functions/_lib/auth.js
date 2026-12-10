// مصادقة HMAC-SHA256 لطلبات المزامنة. تعمل في Cloudflare Workers/Pages Functions وNode 22 (Web Crypto).
// لا يُكتب أي سر هنا: السر يأتي من env.SYNC_SECRET فقط.

export const MAX_SKEW_SECONDS = 300; // صلاحية الطلب ±5 دقائق
export const NONCE_RETENTION_SECONDS = 900; // أطول من نافذة الصلاحية الفعلية (±300 = 600 ثانية)
export const MIN_SECRET_LENGTH = 32;

const encoder = new TextEncoder();
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const TIMESTAMP_RE = /^\d{10}$/;
const EMAIL_RE = /^[^\s@,;<>"']{1,64}@[^\s@,;<>"']{1,190}\.[^\s@,;<>"']{2,}$/;
const HEX_RE = /^[0-9a-f]{64}$/;

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha256Hex(data) {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
}

async function importKey(secret, usages) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, usages);
}

/** النص المُوقَّع: يربط الطريقة والمسار والوقت وnonce والمحرر وبصمة الجسم. */
export function buildCanonical({ method, path, timestamp, nonce, editor, bodyHash }) {
  return [method.toUpperCase(), path, timestamp, nonce, editor, bodyHash].join("\n");
}

export async function signCanonical(secret, canonical) {
  const key = await importKey(secret, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(canonical)));
}

/** تحقق بزمن ثابت عبر crypto.subtle.verify (لا مقارنة نصية). */
export async function verifySignature(secret, canonical, signatureHex) {
  if (typeof signatureHex !== "string" || !HEX_RE.test(signatureHex)) return false;
  const key = await importKey(secret, ["verify"]);
  return crypto.subtle.verify("HMAC", key, hexToBytes(signatureHex), encoder.encode(canonical));
}

export function normalizeEditor(value) {
  const email = String(value ?? "").trim().toLowerCase();
  return email.length <= 254 && EMAIL_RE.test(email) ? email : null;
}

export function parseAuthHeaders(headers) {
  const timestamp = headers.get("x-blv-timestamp") || "";
  const nonce = headers.get("x-blv-nonce") || "";
  const signature = (headers.get("x-blv-signature") || "").toLowerCase();
  const editorRaw = headers.get("x-blv-editor") || "";

  if (!TIMESTAMP_RE.test(timestamp)) return { ok: false, error: "invalid_timestamp" };
  if (!NONCE_RE.test(nonce)) return { ok: false, error: "invalid_nonce" };
  if (!HEX_RE.test(signature)) return { ok: false, error: "invalid_signature" };
  const editor = normalizeEditor(editorRaw);
  if (!editor) return { ok: false, error: "invalid_editor" };
  // editorRaw هو ما يوقّعه العميل حرفياً؛ editor (مطبَّع) للمقارنة بالقائمة المسموحة.
  return { ok: true, timestamp, nonce, signature, editor, editorRaw: editorRaw.trim() };
}

export function checkTimestamp(timestamp, nowSeconds) {
  const ts = Number(timestamp);
  return Number.isInteger(ts) && Math.abs(nowSeconds - ts) <= MAX_SKEW_SECONDS;
}

/** قائمة المحررين المسموحين من env.ALLOWED_EDITORS (مفصولة بفواصل). فارغة = لا أحد مسموح. */
export function parseAllowedEditors(value) {
  const set = new Set();
  for (const part of String(value ?? "").split(",")) {
    const email = normalizeEditor(part);
    if (email) set.add(email);
  }
  return set;
}

export function isEditorAllowed(allowed, editor) {
  return allowed.size > 0 && allowed.has(editor);
}
