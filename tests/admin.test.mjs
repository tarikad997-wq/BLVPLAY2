// اختبارات لوحة الإدارة: التحقق من رمز Access، القراءة، والكتابة عبر المزامنة نفسها.
import test from "node:test";
import assert from "node:assert/strict";
import { handleAdminRead, handleAdminWrite } from "../functions/_lib/admin.js";
import { verifyAccessJwt } from "../functions/_lib/access.js";
import { articleFields, EDITOR, makeEnv, NOW, requestId } from "./helpers/signing.mjs";

const TEAM = "blv-team.cloudflareaccess.com";
const AUD = "a".repeat(64);
const b64u = (bytes) => Buffer.from(bytes).toString("base64url");
const enc = (obj) => b64u(new TextEncoder().encode(JSON.stringify(obj)));

const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const otherPair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const publicJwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" };
const getKeys = async () => [publicJwk];

async function makeToken(over = {}, { key = pair.privateKey, kid = "k1" } = {}) {
  const nowSeconds = Math.floor(NOW.getTime() / 1000);
  const head = enc({ alg: "RS256", kid, typ: "JWT" });
  const body = enc({ iss: `https://${TEAM}`, aud: [AUD], email: EDITOR, exp: nowSeconds + 600, iat: nowSeconds, ...over });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64u(sig)}`;
}

const accessEnv = (over = {}) => makeEnv({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ...over });
const verifyOpts = { teamDomain: TEAM, aud: AUD, now: NOW, getKeys };

test("access: رمز صحيح", async () => {
  const r = await verifyAccessJwt(await makeToken(), verifyOpts);
  assert.deepEqual(r, { ok: true, email: EDITOR });
});

test("access: يرفض التوقيع بمفتاح آخر", async () => {
  const r = await verifyAccessJwt(await makeToken({}, { key: otherPair.privateKey }), verifyOpts);
  assert.equal(r.ok, false);
  assert.equal(r.error, "invalid_signature");
});

test("access: يرفض aud ومُصدِراً خاطئين ورمزاً منتهياً", async () => {
  assert.equal((await verifyAccessJwt(await makeToken({ aud: ["b".repeat(64)] }), verifyOpts)).error, "invalid_audience");
  assert.equal((await verifyAccessJwt(await makeToken({ iss: "https://evil.cloudflareaccess.com" }), verifyOpts)).error, "invalid_issuer");
  const past = Math.floor(NOW.getTime() / 1000) - 3600;
  assert.equal((await verifyAccessJwt(await makeToken({ exp: past }), verifyOpts)).error, "token_expired");
});

test("access: يرفض kid مجهولاً وخوارزمية none وإعداداً ناقصاً", async () => {
  assert.equal((await verifyAccessJwt(await makeToken({}, { kid: "zzz" }), verifyOpts)).error, "unknown_key");
  const none = `${enc({ alg: "none", kid: "k1" })}.${enc({ email: EDITOR })}.AAAA`;
  assert.equal((await verifyAccessJwt(none, verifyOpts)).error, "malformed_token");
  assert.equal((await verifyAccessJwt(await makeToken(), { ...verifyOpts, teamDomain: "evil.example.com" })).error, "access_not_configured");
});

const get = (env, route, { token, path = `/api/admin/${route}` } = {}) =>
  handleAdminRead(new Request(`https://blvplay.site${path}`, { headers: token ? { "cf-access-jwt-assertion": token } : {} }), env, route, NOW, { getKeys });

test("read: بلا رمز = 401، وبريد غير مسموح = 403، وغير مضبوط = 500", async () => {
  assert.equal((await get(accessEnv(), "session")).status, 401);
  assert.equal((await get(accessEnv(), "session", { token: await makeToken({ email: "intruder@example.com" }) })).status, 403);
  assert.equal((await get(makeEnv(), "session", { token: await makeToken() })).status, 500);
  assert.equal((await get(accessEnv({ ALLOWED_EDITORS: "" }), "session", { token: await makeToken() })).status, 403);
});

test("read: لا يقبل بريد الترويسة وحده", async () => {
  const req = new Request("https://blvplay.site/api/admin/session", { headers: { "cf-access-authenticated-user-email": EDITOR } });
  assert.equal((await handleAdminRead(req, accessEnv(), "session", NOW, { getKeys })).status, 401);
});

test("read: تجاوز التطوير يعمل على localhost فقط", async () => {
  const env = makeEnv({ ADMIN_DEV_EMAIL: EDITOR });
  const local = await handleAdminRead(new Request("http://localhost:8788/api/admin/session"), env, "session", NOW);
  assert.equal(local.status, 200);
  const remote = await handleAdminRead(new Request("https://blvplay.site/api/admin/session"), env, "session", NOW);
  assert.notEqual(remote.status, 200);
});

const post = async (env, kind, payload, { token, headers = {}, raw } = {}) => {
  const text = raw ?? JSON.stringify(payload);
  const tokenValue = token ?? (await makeToken());
  const req = new Request(`https://blvplay.site/api/admin/${kind === "sync" ? "save" : "rollback"}`, {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(new TextEncoder().encode(text).byteLength), "x-blv-admin": "1", "cf-access-jwt-assertion": tokenValue, ...headers },
    body: text,
  });
  const res = await handleAdminWrite(req, env, kind, NOW, { getKeys });
  return { status: res.status, json: await res.json() };
};

const ID = "admin-art-0001";
const publishItem = (over = {}) => ({ id: ID, action: "publish", base_rev: 0, article: articleFields({ related: [] }), ...over });

test("write: ينشر مقالاً ثم تقرؤه القوائم والتفاصيل والسجل", async () => {
  const env = accessEnv();
  const saved = await post(env, "sync", { request_id: requestId(), items: [publishItem()] });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.results[0].result, "ok");

  const list = await (await get(env, "articles", { token: await makeToken() })).json();
  assert.equal(list.articles.length, 1);
  assert.equal(list.articles[0].status, "published");
  assert.ok(list.categories.includes("الكرة المغربية"));

  const detail = await (await get(env, "articles", { token: await makeToken(), path: `/api/admin/articles?id=${ID}` })).json();
  assert.equal(detail.article.slug, "test-article-one");
  assert.equal(detail.article.rev, 1);
  assert.equal(detail.revisions.length, 1);

  const log = await (await get(env, "log", { token: await makeToken() })).json();
  assert.equal(log.entries[0].editor, EDITOR);
});

test("write: تعارض النسخة يُرجع conflict ولا يكتب", async () => {
  const env = accessEnv();
  await post(env, "sync", { request_id: requestId(), items: [publishItem()] });
  const stale = await post(env, "sync", { request_id: requestId(), items: [publishItem({ action: "update", base_rev: 5, article: articleFields({ title: "عنوان مختلف تماماً للاختبار", related: [] }) })] });
  assert.equal(stale.json.results[0].result, "conflict");
});

test("write: الرجوع إلى نسخة سابقة يكتب نسخة جديدة", async () => {
  const env = accessEnv();
  await post(env, "sync", { request_id: requestId(), items: [publishItem()] });
  await post(env, "sync", { request_id: requestId(), items: [publishItem({ action: "update", base_rev: 1, article: articleFields({ title: "عنوان معدّل للاختبار الثاني", related: [] }) })] });
  const back = await post(env, "rollback", { request_id: requestId(), article_id: ID, target_rev: 1, base_rev: 2 });
  assert.equal(back.json.result.result, "ok");
  const detail = await (await get(env, "articles", { token: await makeToken(), path: `/api/admin/articles?id=${ID}` })).json();
  assert.equal(detail.article.rev, 3);
  assert.equal(detail.article.title, "عنوان مقال تجريبي للاختبار");
});

test("write: حماية CSRF ونوع المحتوى والحجم", async () => {
  const env = accessEnv();
  const payload = { request_id: requestId(), items: [publishItem()] };
  assert.equal((await post(env, "sync", payload, { headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await post(env, "sync", payload, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await post(env, "sync", payload, { headers: { "x-blv-admin": "0" } })).status, 403);
  assert.equal((await post(env, "sync", payload, { headers: { "content-type": "text/plain" } })).status, 415);
  assert.equal((await post(env, "sync", payload, { headers: { "content-length": "999999" } })).status, 413);
  assert.equal((await post(env, "sync", payload, { token: await makeToken({ email: "intruder@example.com" }) })).status, 403);
});

test("write: يرفض الحقول المجهولة والـ HTML بقواعد المزامنة نفسها", async () => {
  const env = accessEnv();
  const bad = await post(env, "sync", { request_id: requestId(), items: [publishItem({ article: articleFields({ related: [], title: "<b>عنوان</b> مقال تجريبي" }) })] });
  assert.equal(bad.json.results[0].result, "rejected");
});
test("access: يرفض nbf غير الرقمي", async () => {
  const r = await verifyAccessJwt(
    await makeToken({ nbf: "invalid" }),
    verifyOpts
  );
  assert.equal(r.error, "token_not_yet_valid");
});

test("access: يرفض nbf المستقبلي", async () => {
  const future = Math.floor(NOW.getTime() / 1000) + 300;
  const r = await verifyAccessJwt(
    await makeToken({ nbf: future }),
    verifyOpts
  );
  assert.equal(r.error, "token_not_yet_valid");
});

test("access: يرفض iat غير الرقمي", async () => {
  const r = await verifyAccessJwt(
    await makeToken({ iat: "invalid" }),
    verifyOpts
  );
  assert.equal(r.error, "invalid_issued_at");
});

test("access: يرفض iat المستقبلي", async () => {
  const future = Math.floor(NOW.getTime() / 1000) + 300;
  const r = await verifyAccessJwt(
    await makeToken({ iat: future }),
    verifyOpts
  );
  assert.equal(r.error, "invalid_issued_at");
});

// اختبارات تحديث مفاتيح Cloudflare Access (JWKS).

test("access: يحدّث JWKS عند ظهور kid جديد", async () => {
  const rotationTeam = "rotation-test.cloudflareaccess.com";

  const newPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  );

  const newPublicJwk = {
    ...(await crypto.subtle.exportKey("jwk", newPair.publicKey)),
    kid: "k2",
  };

  const originalFetch = globalThis.fetch;
  let fetchCount = 0;

  globalThis.fetch = async () => {
    fetchCount += 1;

    const keys = fetchCount === 1
      ? [publicJwk]
      : [newPublicJwk];

    return new Response(
      JSON.stringify({ keys }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      }
    );
  };

  try {
    const options = {
      teamDomain: rotationTeam,
      aud: AUD,
      now: NOW,
    };

    // تحميل المفتاح القديم إلى الذاكرة المؤقتة.
    const oldToken = await makeToken({
      iss: `https://${rotationTeam}`,
    });

    const first = await verifyAccessJwt(oldToken, options);

    assert.equal(first.ok, true);
    assert.equal(fetchCount, 1);

    // الرمز الجديد يستخدم kid مختلفاً ومفتاحاً جديداً.
    const newToken = await makeToken(
      { iss: `https://${rotationTeam}` },
      { key: newPair.privateKey, kid: "k2" }
    );

    const second = await verifyAccessJwt(newToken, options);

    assert.deepEqual(second, {
      ok: true,
      email: EDITOR,
    });

    // يجب أن يحدث جلب ثانٍ للمفاتيح.
    assert.equal(fetchCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("access: لا يعيد جلب JWKS إذا كان kid موجوداً في الذاكرة المؤقتة", async () => {
  const rotationTeam = "rotation-cache-test.cloudflareaccess.com";
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;

  globalThis.fetch = async () => {
    fetchCount += 1;

    return new Response(
      JSON.stringify({ keys: [publicJwk] }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      }
    );
  };

  try {
    const options = {
      teamDomain: rotationTeam,
      aud: AUD,
      now: NOW,
    };

    const token = await makeToken({
      iss: `https://${rotationTeam}`,
    });

    const first = await verifyAccessJwt(token, options);
    const second = await verifyAccessJwt(token, options);

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(fetchCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("access: يرفض kid مجهولاً حتى بعد تحديث JWKS", async () => {
  const rotationTeam = "rotation-unknown-test.cloudflareaccess.com";
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;

  globalThis.fetch = async () => {
    fetchCount += 1;

    return new Response(
      JSON.stringify({ keys: [publicJwk] }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      }
    );
  };

  try {
    const token = await makeToken(
      { iss: `https://${rotationTeam}` },
      { kid: "unknown-kid" }
    );

    const result = await verifyAccessJwt(token, {
      teamDomain: rotationTeam,
      aud: AUD,
      now: NOW,
    });

    assert.equal(result.ok, false);
    assert.equal(result.error, "unknown_key");
    assert.equal(fetchCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("access: فشل تحديث JWKS لا يسمح بقبول kid مجهول", async () => {
  const rotationTeam = "rotation-failure-test.cloudflareaccess.com";
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;

  globalThis.fetch = async () => {
    fetchCount += 1;

    if (fetchCount === 1) {
      return new Response(
        JSON.stringify({ keys: [publicJwk] }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      );
    }

    throw new Error("simulated_network_failure");
  };

  try {
    const options = {
      teamDomain: rotationTeam,
      aud: AUD,
      now: NOW,
    };

    // تحميل المفتاح الأول.
    const validToken = await makeToken({
      iss: `https://${rotationTeam}`,
    });

    assert.equal(
      (await verifyAccessJwt(validToken, options)).ok,
      true
    );

    // محاولة استخدام kid غير معروف مع فشل تحديث المفاتيح.
    const unknownToken = await makeToken(
      { iss: `https://${rotationTeam}` },
      { kid: "unknown-kid" }
    );

    const result = await verifyAccessJwt(unknownToken, options);

    assert.equal(result.ok, false);
    assert.equal(result.error, "jwks_unavailable");
    assert.equal(fetchCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});