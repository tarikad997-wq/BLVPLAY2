import assert from "node:assert/strict";
import { createHmac, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { LIMITS } from "../functions/_lib/validate.js";
import { handleApiRequest } from "../functions/_lib/sync.js";
import { verifySignature } from "../functions/_lib/auth.js";
import { BODY, EDITOR, NOW, NOW_SECONDS, SECRET, makeEnv } from "./helpers/signing.mjs";

// Utilities مطابقة لسلوك Apps Script: Byte[] موقّعة، ورفض النصوص المباشرة.
const signed = (buf) => [...buf].map((b) => (b > 127 ? b - 256 : b));
const unsigned = (arr) => {
  assert.ok(Array.isArray(arr), "Utilities يتوقع Byte[]");
  return Buffer.from(arr.map((b) => b & 0xff));
};
const Utilities = {
  DigestAlgorithm: { SHA_256: "SHA_256" },
  computeDigest: (_a, bytes) => signed(createHash("sha256").update(unsigned(bytes)).digest()),
  computeHmacSha256Signature: (v, k) => signed(createHmac("sha256", unsigned(k)).update(unsigned(v)).digest()),
};
const ctxVm = vm.createContext({ Utilities });
const core = readFileSync(new URL("../apps-script/Core.gs", import.meta.url), "utf8");
vm.runInContext(core, ctxVm);
const BLV = vm.runInContext("BLV", ctxVm);
const J = (x) => JSON.parse(JSON.stringify(x)); // يخرج الكائنات من سياق vm

const ctx = { now: NOW, newId: () => "id" + Math.random().toString(36).slice(2).padEnd(12, "x"), formatDate: (d) => d.toISOString().slice(0, 10) };
const goodRow = (over = {}) => ({
  action: "publish", id: "", slug: "gs-test-one", title: "عنوان مقال من Sheets", category: "الأندية المغربية",
  excerpt: "ملخص مقال تجريبي طويل بما يكفي لاجتياز الحد الأدنى لطول الملخص.", author: "", date: "2026-12-01",
  cover_image: "", image_alt: "", body: BODY, related: "", seo_title: "", seo_description: "", allow_slug_change: false, confirm_slug: "", rev: "",
  ...over,
});

async function send(env, items, opts = {}) {
  const req = BLV.buildRequest({
    endpoint: "https://blvplay.site/api/sync", secret: opts.secret ?? SECRET, editor: opts.editor ?? EDITOR,
    requestId: opts.requestId ?? "gs" + Math.random().toString(36).slice(2).padEnd(14, "q"), items,
    timestamp: String(NOW_SECONDS), nonce: opts.nonce ?? "n" + Math.random().toString(36).slice(2).padEnd(20, "z"),
  });
  const bytes = Buffer.from(req.bodyText, "utf8");
  const request = new Request(req.url, {
    method: "POST", body: req.bodyText,
    headers: { "content-type": "application/json", "content-length": String(bytes.byteLength), ...req.headers },
  });
  const res = await handleApiRequest(request, env, "sync", NOW);
  return { status: res.status, json: await res.json(), req };
}

test("التوقيع من Core.gs يطابق auth.js والبايتات الموقّعة تتحول صحيحاً", async () => {
  assert.equal(BLV.toHex(BLV.utf8Bytes("عربي")), Buffer.from("عربي").toString("hex"));
  assert.equal(BLV.utf8Length("مقال 😀"), Buffer.byteLength("مقال 😀"));
  const req = BLV.buildRequest({ endpoint: "https://blvplay.site/api/sync", secret: SECRET, editor: " Editor@Example.com ", requestId: "gs12345678", items: [], timestamp: String(NOW_SECONDS), nonce: "a".repeat(32) });
  assert.equal(req.bodyHash, createHash("sha256").update(req.bodyText, "utf8").digest("hex"));
  assert.equal(req.headers["x-blv-editor"], "editor@example.com");
  assert.equal(await verifySignature(SECRET, req.canonical, req.headers["x-blv-signature"]), true);
});

test("دورة كاملة عبر المعالج الحقيقي: مسودة، نشر، تحديث، تعارض، إلغاء نشر، حذف (نص عربي)", async () => {
  const env = makeEnv();
  const r = BLV.rowToItem(goodRow({ action: "update" }), ctx);
  assert.equal(r.errors.length, 0);
  assert.equal(r.needsId, true);
  const item = J(r.item);
  let out = await send(env, [item]);
  assert.equal(out.status, 200);
  assert.equal(out.json.results[0].result, "ok");
  let cells = BLV.resultToCells(item, out.json.results[0], "t");
  assert.equal(cells.rev, 1);
  assert.equal(cells.status, "draft_if_empty");

  const pub = J(BLV.rowToItem(goodRow({ id: item.id, rev: 1 }), ctx).item);
  out = await send(env, [pub]);
  assert.equal(out.json.results[0].result, "ok");
  assert.equal(BLV.resultToCells(pub, out.json.results[0], "t").status, "published");
  assert.equal(env.DB.row("SELECT status FROM articles WHERE id = ?", item.id).status, "published");

  const stale = J(BLV.rowToItem(goodRow({ id: item.id, rev: 1, action: "update", title: "عنوان معدّل بعد التعارض" }), ctx).item);
  out = await send(env, [stale]);
  const conflict = BLV.resultToCells(stale, out.json.results[0], "t");
  assert.equal(conflict.result, "conflict");
  assert.match(conflict.message, /تعارض/);
  assert.equal(conflict.rev, undefined);

  const ok2 = J(BLV.rowToItem(goodRow({ id: item.id, rev: 2, action: "unpublish" }), ctx).item);
  out = await send(env, [ok2]);
  assert.equal(BLV.resultToCells(ok2, out.json.results[0], "t").status, "unpublished");

  const delRow = BLV.rowToItem(goodRow({ id: item.id, rev: 3, action: "delete", confirm_slug: "gs-test-one" }), ctx);
  out = await send(env, [J(delRow.item)]);
  assert.equal(out.json.results[0].result, "ok");
  assert.equal(BLV.resultToCells(delRow.item, out.json.results[0], "t").status, "deleted");
});

test("توقيع بسر خاطئ أو محرر غير مسموح يُرفض برسالة عربية", async () => {
  const env = makeEnv();
  const item = J(BLV.rowToItem(goodRow(), ctx).item);
  let out = await send(env, [item], { secret: "x".repeat(40) });
  assert.equal(out.status, 401);
  assert.match(BLV.describeHttpError(out.status, out.json), /التوقيع/);
  out = await send(env, [item], { editor: "other@example.com" });
  assert.equal(out.status, 403);
  assert.match(BLV.describeHttpError(out.status, out.json), /ALLOWED_EDITORS/);
});

test("التحقق المحلي يتفق مع الخادم: ما يرفضه محلياً يرفضه الخادم ويتجاوز ما يقبله", async () => {
  const env = makeEnv();
  const bad = [
    { slug: "Bad_Slug" }, { title: "قصير" }, { date: "2026-13-40" }, { date: "2031-01-01" },
    { body: "<script>x</script>" + BODY }, { cover_image: "/a/b.webp", image_alt: "" }, { author: "Bad Author" },
    { related: "gs-test-one" }, { category: "" }, { excerpt: "قصير" },
  ];
  for (const over of bad) {
    const r = BLV.rowToItem(goodRow(over), ctx);
    assert.ok(r.errors.length > 0, `محلياً: ${JSON.stringify(over).slice(0, 50)}`);
  }
  const forced = [{ slug: "Bad_Slug" }, { title: "قصير" }, { date: "2026-13-40" }, { author: "Bad Author" }];
  for (const over of forced) {
    const it = { id: "idforced" + Math.random().toString(36).slice(2, 8), action: "update", article: { ...goodRow(over) } };
    for (const k of ["action", "id", "allow_slug_change", "confirm_slug", "rev"]) delete it.article[k];
    const out = await send(env, [it]);
    assert.equal(out.json.results[0].result, "rejected", JSON.stringify(over));
  }
  const good = J(BLV.rowToItem(goodRow({ slug: "gs-ok-two", cover_image: "/articles/gs-ok-two/cover.webp", image_alt: "وصف صورة الغلاف", related: "" }), ctx).item);
  const g = (await send(env, [good])).json.results[0];
  assert.equal(g.result, "ok", JSON.stringify(g));
});

test("الحذف يتطلب confirm_slug مطابقاً، والتكرار والدفعات والحدود", () => {
  assert.ok(BLV.rowToItem(goodRow({ action: "delete", id: "idabcdefgh", confirm_slug: "" }), ctx).errors.length);
  assert.ok(BLV.rowToItem(goodRow({ action: "delete", id: "idabcdefgh", confirm_slug: "other" }), ctx).errors.length);
  assert.equal(BLV.rowToItem(goodRow({ action: "delete", id: "idabcdefgh", confirm_slug: "gs-test-one" }), ctx).errors.length, 0);
  assert.ok(BLV.rowToItem(goodRow({ action: "unpublish", id: "" }), ctx).errors.length); // id مطلوب
  assert.equal(BLV.rowToItem(goodRow({ action: "" }), ctx).skip, true);
  const a = J(BLV.rowToItem(goodRow({ id: "idsame00001" }), ctx).item);
  assert.equal(BLV.crossCheck(J([a, a])).length >= 2, true);
  const many = Array.from({ length: 45 }, (_, i) => ({ id: "id" + String(i).padStart(8, "0"), action: "update" }));
  assert.deepEqual(J(BLV.chunkItems(many, 20, 1e6)).map((c) => c.length), [20, 20, 5]);
  const big = [{ x: "ا".repeat(300000) }, { x: "ا".repeat(300000) }];
  assert.equal(BLV.chunkItems(big, 20, BLV.MAX_BATCH_BYTES).length, 2);
});

test("request_id: يُعاد استعماله ضمن المهلة فقط، وبصمة الدفعة ثابتة", () => {
  const now = Date.now();
  assert.equal(BLV.pickRequestId({ id: "gsold", t: now - 1000 }, now, () => "gsnew").id, "gsold");
  assert.equal(BLV.pickRequestId({ id: "gsold", t: now - 7 * 3600e3 }, now, () => "gsnew").id, "gsnew");
  assert.equal(BLV.pickRequestId(null, now, () => "gsnew").id, "gsnew");
  assert.equal(BLV.fingerprint([{ a: 1 }]), BLV.fingerprint([{ a: 1 }]));
  assert.notEqual(BLV.fingerprint([{ a: 1 }]), BLV.fingerprint([{ a: 2 }]));
});

test("عنوان المزامنة: https و/api/sync فقط", () => {
  assert.equal(BLV.validateEndpoint("https://blvplay.site/api/sync").ok, true);
  for (const u of ["http://blvplay.site/api/sync", "https://blvplay.site/api/rollback", "https://blvplay.site/api/sync?x=1", "", "https://evil.com/x/api/sync"]) {
    assert.equal(BLV.validateEndpoint(u).ok, false, u);
  }
});

test("منع الانحراف: حدود Core.gs وأعمدته تطابق validate.js، ولا أسرار في الشيفرة", () => {
  const L = J(BLV.LIMITS);
  for (const k of ["maxItems", "title", "excerpt", "category", "body", "alt", "seoTitle", "seoDescription", "imageUrl", "related"]) assert.deepEqual(L[k], LIMITS[k], k);
  assert.equal(BLV.AUTHOR_RE.source, /^[a-z0-9][a-z0-9_-]{1,63}$/.source);
  const code = readFileSync(new URL("../apps-script/Code.gs", import.meta.url), "utf8");
  assert.match(code, /getProperty\("SYNC_SECRET"\)/);
  assert.doesNotMatch(code + core, /SYNC_SECRET\s*=\s*["']/);
  assert.doesNotMatch(code + core, /[0-9a-f]{40,}/i);
});
