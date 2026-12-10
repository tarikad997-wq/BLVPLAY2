import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { onRequest as syncAny, onRequestPost as syncPost } from "../functions/api/sync.js";
import { onRequest as rollbackAny, onRequestPost as rollbackPost } from "../functions/api/rollback.js";
import { MAX_SKEW_SECONDS, NONCE_RETENTION_SECONDS, buildCanonical, isEditorAllowed, parseAllowedEditors, sha256Hex, signCanonical, verifySignature } from "../functions/_lib/auth.js";
import { EDITOR, NOW, NOW_SECONDS, SECRET, call, item, makeEnv, requestId, signedRequest, sync } from "./helpers/signing.mjs";

const validBody = () => ({ request_id: requestId(), items: [item()] });
const nonceCount = (env) => env.DB.row("SELECT COUNT(*) AS c FROM sync_nonces").c;

test("طلب موقَّع صحيح يُقبل", async () => {
  const env = makeEnv();
  const r = await call(env, "sync", { body: validBody() });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.results[0].result, "ok");
});

test("توقيع بسر خاطئ أو جسم معدَّل أو مسار مختلف يُرفض (401)", async () => {
  const env = makeEnv();
  assert.equal((await call(env, "sync", { body: validBody(), secret: "wrong-secret-".padEnd(48, "z") })).json.error, "invalid_signature");

  // جسم معدَّل بعد التوقيع
  const req = await signedRequest({ body: validBody() });
  const tamperedText = JSON.stringify({ ...validBody(), extra: 1 });
  const tamperedHeaders = new Headers(req.headers);
  tamperedHeaders.set("content-length", String(new TextEncoder().encode(tamperedText).byteLength)); // الطول صحيح: يُختبر التوقيع نفسه
  const tampered = new Request(req.url, { method: "POST", headers: tamperedHeaders, body: tamperedText });
  const { handleApiRequest } = await import("../functions/_lib/sync.js");
  const res = await handleApiRequest(tampered, env, "sync", NOW);
  assert.equal(res.status, 401);

  // موقَّع لمسار آخر
  const other = await call(env, "sync", { body: validBody(), signedPath: "/api/rollback" });
  assert.equal(other.status, 401);
  assert.equal(other.json.error, "invalid_signature");

  // محرر مختلف بعد التوقيع (المحرر داخل التوقيع)
  const req2 = await signedRequest({ body: validBody() });
  const headers = new Headers(req2.headers);
  headers.set("x-blv-editor", "other@example.com");
  const res2 = await handleApiRequest(new Request(req2.url, { method: "POST", headers, body: await req2.text() }), env, "sync", NOW);
  assert.equal(res2.status, 401);
});

test("ترويسات ناقصة أو مشوّهة تُرفض (401) ولا تُكتب أي nonce", async () => {
  const env = makeEnv();
  for (const [header, code] of [
    ["x-blv-timestamp", "invalid_timestamp"],
    ["x-blv-nonce", "invalid_nonce"],
    ["x-blv-signature", "invalid_signature"],
    ["x-blv-editor", "invalid_editor"],
  ]) {
    const r = await call(env, "sync", { body: validBody(), omit: [header] });
    assert.equal(r.status, 401, header);
    assert.equal(r.json.error, code, header);
  }
  assert.equal((await call(env, "sync", { body: validBody(), headers: { "x-blv-nonce": "short" } })).json.error, "invalid_nonce");
  assert.equal((await call(env, "sync", { body: validBody(), headers: { "x-blv-signature": "zz".repeat(32) } })).json.error, "invalid_signature");
  assert.equal(nonceCount(env), 0, "طلبات غير موثَّقة لا تملأ جدول nonce");
});

test("طابع زمني غير صالح: قديم، مستقبلي، غير رقمي، وحدّ ±300 ثانية", async () => {
  const env = makeEnv();
  const at = (timestamp) => call(env, "sync", { body: validBody(), timestamp });
  assert.equal((await at(NOW_SECONDS - MAX_SKEW_SECONDS - 1)).json.error, "timestamp_out_of_range");
  assert.equal((await at(NOW_SECONDS + MAX_SKEW_SECONDS + 1)).json.error, "timestamp_out_of_range");
  assert.equal((await at(NOW_SECONDS - 86400)).status, 401);
  assert.equal((await at("abc")).json.error, "invalid_timestamp");
  assert.equal((await at("12.5")).json.error, "invalid_timestamp");
  assert.equal((await at(NOW_SECONDS - MAX_SKEW_SECONDS)).status, 200, "الحد الأدنى مقبول");
  assert.equal((await at(NOW_SECONDS + MAX_SKEW_SECONDS)).status, 200, "الحد الأعلى مقبول");
  assert.equal(nonceCount(env), 2);
});

test("إعادة تشغيل نفس الطلب (نفس nonce) تُرفض 409 ولا تنفّذ ثانية", async () => {
  const env = makeEnv();
  const nonce = "replay-nonce-0123456789abcdef";
  const body = validBody();
  const first = await call(env, "sync", { body, nonce });
  assert.equal(first.status, 200);
  const second = await call(env, "sync", { body, nonce });
  assert.equal(second.status, 409);
  assert.equal(second.json.error, "replay_detected");
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM articles").c, 1);
  assert.equal(env.DB.row("SELECT COUNT(*) AS c FROM article_revisions").c, 1);
});

test("nonce أقدم من فترة الاحتفاظ يُنظَّف فلا يحجب طلباً جديداً بنفس القيمة", async () => {
  const env = makeEnv();
  const nonce = "old-nonce-0123456789abcdefg";
  env.DB.exec(`INSERT INTO sync_nonces (nonce, created_at) VALUES ('${nonce}', ${NOW_SECONDS - NONCE_RETENTION_SECONDS - 5})`);
  assert.equal((await call(env, "sync", { body: validBody(), nonce })).status, 200);
  // وnonce حديث يبقى محجوزاً
  env.DB.exec(`INSERT INTO sync_nonces (nonce, created_at) VALUES ('fresh-nonce-0123456789abcdef', ${NOW_SECONDS - 10})`);
  assert.equal((await call(env, "sync", { body: validBody(), nonce: "fresh-nonce-0123456789abcdef" })).status, 409);
});

test("قائمة المحررين: غير مضبوطة = رفض، غير مدرج = 403، المقارنة غير حساسة لحالة الأحرف", async () => {
  const body = validBody;
  assert.equal((await call(makeEnv({ ALLOWED_EDITORS: "" }), "sync", { body: body() })).json.error, "editors_not_configured");
  assert.equal((await call(makeEnv({ ALLOWED_EDITORS: undefined }), "sync", { body: body() })).status, 403);
  assert.equal((await call(makeEnv({ ALLOWED_EDITORS: "someone@example.com" }), "sync", { body: body() })).json.error, "editor_not_allowed");
  assert.equal((await call(makeEnv({ ALLOWED_EDITORS: "A@x.com, EDITOR@Example.com" }), "sync", { body: body() })).status, 200);
  assert.equal((await call(makeEnv(), "sync", { body: body(), editor: "Editor@Example.COM" })).status, 200);
  assert.equal((await call(makeEnv(), "sync", { body: body(), editor: "not-an-email" })).json.error, "invalid_editor");

  assert.deepEqual([...parseAllowedEditors(" a@b.co ,bad, C@D.co,")], ["a@b.co", "c@d.co"]);
  assert.equal(isEditorAllowed(new Set(), EDITOR), false);
});

test("إعداد خادم ناقص: سر قصير أو غير موجود أو بلا DB يعطي 500 دون كشف", async () => {
  for (const over of [{ SYNC_SECRET: "short" }, { SYNC_SECRET: undefined }, { DB: undefined }]) {
    const r = await call(makeEnv(over), "sync", { body: validBody() });
    assert.equal(r.status, 500);
    assert.equal(r.json.error, "server_not_configured");
    assert.ok(!r.text.includes(SECRET));
  }
});

test("طريقة HTTP، نوع المحتوى، وحجم الجسم", async () => {
  const env = makeEnv();
  const get = await call(env, "sync", { method: "GET", body: validBody() });
  assert.equal(get.status, 405);
  assert.equal((await call(env, "sync", { body: validBody(), contentType: "text/plain" })).status, 415);
  assert.equal((await call(env, "sync", { body: validBody(), omit: ["content-length"] })).status, 411);
  assert.equal((await call(env, "sync", { body: validBody(), contentLength: 600 * 1024 })).status, 413);
  const huge = JSON.stringify({ request_id: requestId(), items: [], pad: "x".repeat(520 * 1024) });
  assert.equal((await call(env, "sync", { rawBody: huge })).status, 413);
});

test("جسم غير JSON أو بنية خاطئة: 400 بعد المصادقة", async () => {
  const env = makeEnv();
  assert.equal((await call(env, "sync", { rawBody: "{not json" })).json.error, "invalid_json");
  assert.equal((await call(env, "sync", { body: [] })).json.error, "invalid_payload");
  assert.equal((await call(env, "sync", { body: { request_id: requestId(), items: [] } })).json.error, "invalid_payload");
  assert.equal((await call(env, "rollback", { body: { request_id: requestId() } })).json.error, "invalid_payload");
});

test("السر لا يظهر في أي استجابة ولا يُخزَّن في قاعدة البيانات", async () => {
  const env = makeEnv();
  const outputs = [
    await call(env, "sync", { body: validBody() }),
    await call(env, "sync", { body: validBody(), secret: "x".repeat(48) }),
    await call(env, "sync", { body: validBody(), timestamp: 1 }),
    await call(env, "sync", { rawBody: "{oops" }),
  ];
  for (const o of outputs) assert.ok(!o.text.includes(SECRET));
  const dump = JSON.stringify([env.DB.rows("SELECT * FROM sync_log"), env.DB.rows("SELECT * FROM sync_requests"), env.DB.rows("SELECT * FROM sync_nonces")]);
  assert.ok(!dump.includes(SECRET));
});

test("اتفاقية التوقيع: HMAC-SHA256 متوقَّع ومتوافق مع كود Apps Script لاحقاً", async () => {
  // قيمة معروفة لتثبيت الصيغة (الطريقة\nالمسار\nالوقت\nnonce\nالمحرر\nSHA256(الجسم)).
  const bodyHash = await sha256Hex("{}");
  assert.equal(bodyHash, "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
  const canonical = buildCanonical({ method: "post", path: "/api/sync", timestamp: "1765188000", nonce: "n".repeat(16), editor: EDITOR, bodyHash });
  assert.equal(canonical, ["POST", "/api/sync", "1765188000", "n".repeat(16), EDITOR, bodyHash].join("\n"));
  const sig = await signCanonical(SECRET, canonical);
  assert.match(sig, /^[0-9a-f]{64}$/);
  assert.equal(await verifySignature(SECRET, canonical, sig), true);
  assert.equal(await verifySignature(SECRET, canonical + "x", sig), false);
  assert.equal(await verifySignature(SECRET, canonical, sig.replace(/.$/, sig.endsWith("0") ? "1" : "0")), false);
  assert.equal(await verifySignature(SECRET, canonical, "nothex"), false);
});

test("مداخل Pages Functions: POST يعمل وأي طريقة أخرى 405", async () => {
  const env = makeEnv();
  // المداخل تستخدم الوقت الحقيقي، فنوقّع بالوقت الحالي.
  const timestamp = Math.floor(Date.now() / 1000);
  const ok = await syncPost({ request: await signedRequest({ body: validBody(), timestamp }), env });
  assert.equal(ok.status, 200);
  const rb = await rollbackPost({ request: await signedRequest({ path: "/api/rollback", timestamp, body: { request_id: requestId(), article_id: "art-00000099", target_rev: 1, base_rev: 1 } }), env });
  assert.equal(rb.status, 200);
  for (const handler of [syncAny, rollbackAny]) {
    const res = handler();
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
  }
  assert.equal(ok.headers.get("cache-control"), "no-store");
});

test("لا أسرار في الملفات المصدرية ولا في wrangler.toml", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(join(root, "functions"));
  files.push(join(root, "wrangler.toml"), join(root, "migrations", "0001_init.sql"));
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /SYNC_SECRET\s*[:=]\s*["'][^"']{8,}/, `${file}: سر مكتوب`);
    assert.doesNotMatch(text, /[0-9a-f]{64}/i, `${file}: سلسلة سداسية طويلة مشبوهة`);
    assert.doesNotMatch(text, /BEGIN (?:RSA |EC )?PRIVATE KEY/, `${file}: مفتاح خاص`);
  }
  assert.ok(files.length >= 6);
  assert.equal(typeof sync, "function");
});

// ------------------------------------------------------------------ حجم الطلب: قراءة محدودة وعدم الثقة بـ Content-Length

const streamRequest = async ({ declared, totalBytes, chunkSize = 64 * 1024, counter }) => {
  const base = await signedRequest({ body: {} });
  const headers = new Headers(base.headers);
  headers.set("content-length", String(declared));
  let sent = 0;
  const chunk = new Uint8Array(chunkSize).fill(97);
  const body = new ReadableStream({
    pull(controller) {
      if (sent >= totalBytes) return controller.close();
      const size = Math.min(chunkSize, totalBytes - sent);
      sent += size;
      counter.pulled = sent;
      controller.enqueue(size === chunkSize ? chunk : chunk.slice(0, size));
    },
  });
  return new Request(base.url, { method: "POST", headers, body, duplex: "half" });
};

test("Content-Length كاذب (صغير) مع جسم ضخم: 413 ويتوقف القراءة بعد الحد مباشرة", async () => {
  const { handleApiRequest } = await import("../functions/_lib/sync.js");
  const env = makeEnv();
  const counter = { pulled: 0 };
  const request = await streamRequest({ declared: 100, totalBytes: 40 * 1024 * 1024, counter });
  const res = await handleApiRequest(request, env, "sync", NOW);
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error, "payload_too_large");
  assert.ok(counter.pulled <= 512 * 1024 + 2 * 1024 * 1024, `قُرئ ${counter.pulled} بايت من 40MB`); // الحد + هامش التخزين المسبق للمجرى
  assert.ok(counter.pulled < 40 * 1024 * 1024 / 4, "لم يُستهلك الجسم كله");
  assert.equal(nonceCount(env), 0, "لا شيء يُكتب قبل التوقيع");
});

test("Content-Length لا يطابق الجسم الفعلي (أصغر أو أكبر ضمن الحد): 400 length_mismatch", async () => {
  const env = makeEnv();
  const body = JSON.stringify(validBody());
  const real = new TextEncoder().encode(body).byteLength;
  assert.equal((await call(env, "sync", { rawBody: body, contentLength: real + 10 })).json.error, "length_mismatch");
  assert.equal((await call(env, "sync", { rawBody: body, contentLength: real - 10 })).json.error, "length_mismatch");
  assert.equal(nonceCount(env), 0);
});

test("حدّ 512KB بالضبط: يُقبل عند الحد ويُرفض بعده بـ 413 (الجسم والترويسة)", async () => {
  const env = makeEnv();
  const limit = 512 * 1024;
  const make = (bytes) => {
    const head = `{"request_id":"${requestId()}","items":[],"pad":"`;
    const tail = `"}`;
    return head + "x".repeat(bytes - head.length - tail.length) + tail;
  };
  // عند الحد: يمرّ القراءة والتوقيع ثم يُرفض كحمولة غير صالحة (400) لا كحجم زائد.
  const atLimit = await call(env, "sync", { rawBody: make(limit) });
  assert.equal(atLimit.status, 400);
  assert.equal(atLimit.json.error, "invalid_payload");
  assert.equal((await call(env, "sync", { rawBody: make(limit + 1) })).status, 413);
  assert.equal((await call(env, "sync", { rawBody: make(limit), contentLength: limit + 1 })).status, 413, "ترويسة أكبر من الحد");
});

test("readLimited: قراءة محدودة تعمل مع جسم فارغ ومجزّأ", async () => {
  const { readLimited } = await import("../functions/_lib/sync.js");
  const mk = (body) => new Request("https://blvplay.site/x", { method: "POST", body, duplex: "half" });
  assert.equal((await readLimited(new Request("https://blvplay.site/x"), 10)).bytes.byteLength, 0);
  const small = await readLimited(mk("abcdef"), 10);
  assert.equal(new TextDecoder().decode(small.bytes), "abcdef");
  assert.equal((await readLimited(mk("abcdefghijk"), 10)).tooLarge, true);
  assert.equal((await readLimited(mk("abcdefghij"), 10)).tooLarge, undefined, "الحد نفسه مقبول");
});
