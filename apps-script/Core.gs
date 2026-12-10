// BLV Play — Core.gs
// منطق نقي (بلا SpreadsheetApp ولا UrlFetchApp): بناء العناصر، التحقق المحلي، التوقيع، تحويل النتائج.
// يُختبر في Node (tests/appsscript.test.mjs) مقابل واجهة المزامنة الحقيقية. الخادم هو المرجع النهائي للتحقق.
var BLV = (function () {
  var ACTIONS = ["publish", "update", "unpublish", "delete"];
  var LIMITS = {
    maxItems: 20,
    title: [5, 160],
    excerpt: [30, 300],
    category: [2, 60],
    body: [100, 50000],
    alt: [5, 200],
    seoTitle: 70,
    seoDescription: 180,
    imageUrl: 500,
    related: 6,
  };
  var MAX_BATCH_BYTES = 400 * 1024; // أقل من حد الخادم (512KB)
  var REQUEST_ID_TTL_MS = 6 * 60 * 60 * 1000;
  var SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  var AUTHOR_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
  var CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
  var BIDI_RE = /[‪-‮⁦-⁩﻿]/;
  var HTML_RE = /<\s*\/?\s*[a-zA-Z!?]/;

  var ARTICLE_COLS = ["slug", "title", "category", "excerpt", "author", "date", "cover_image", "image_alt", "body", "related", "seo_title", "seo_description"];
  var OUTPUT_COLS = ["rev", "status", "last_sync", "result", "message"];
  var HEADERS = ["action", "id"].concat(ARTICLE_COLS, ["allow_slug_change", "confirm_slug"], OUTPUT_COLS);

  // ---------- ترميز وتوقيع ----------
  function utf8Bytes(text) {
    var out = [];
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
        var d = text.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
        }
      }
      var b = [];
      if (c < 0x80) b = [c];
      else if (c < 0x800) b = [0xc0 | (c >> 6), 0x80 | (c & 63)];
      else if (c < 0x10000) b = [0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)];
      else b = [0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)];
      for (var j = 0; j < b.length; j++) out.push(b[j] > 127 ? b[j] - 256 : b[j]); // Byte[] في Apps Script موقّعة
    }
    return out;
  }
  function utf8Length(text) {
    return utf8Bytes(text).length;
  }
  function toHex(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
      s += (b < 16 ? "0" : "") + b.toString(16);
    }
    return s;
  }
  function sha256Hex(text) {
    return toHex(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, utf8Bytes(text)));
  }
  function hmacHex(secret, text) {
    return toHex(Utilities.computeHmacSha256Signature(utf8Bytes(text), utf8Bytes(secret)));
  }
  function buildCanonical(method, path, timestamp, nonce, editor, bodyHash) {
    return [String(method).toUpperCase(), path, timestamp, nonce, editor, bodyHash].join("\n");
  }
  function validateEndpoint(url) {
    var m = /^https:\/\/([a-z0-9.-]+)(\/api\/sync)$/i.exec(String(url || "").trim());
    return m ? { ok: true, host: m[1], path: m[2] } : { ok: false };
  }
  /** يبني طلب UrlFetchApp موقّعاً. الجسم يُوقَّع كما سيُرسَل بالضبط (UTF-8). */
  function buildRequest(o) {
    var ep = validateEndpoint(o.endpoint);
    if (!ep.ok) throw new Error("endpoint_invalid");
    var bodyText = JSON.stringify({ request_id: o.requestId, items: o.items });
    var editor = String(o.editor || "").trim().toLowerCase();
    var bodyHash = sha256Hex(bodyText);
    var canonical = buildCanonical("POST", ep.path, o.timestamp, o.nonce, editor, bodyHash);
    return {
      url: o.endpoint.trim(),
      bodyText: bodyText,
      bodyHash: bodyHash,
      canonical: canonical,
      headers: {
        "x-blv-timestamp": o.timestamp,
        "x-blv-nonce": o.nonce,
        "x-blv-editor": editor,
        "x-blv-signature": hmacHex(o.secret, canonical),
      },
    };
  }

  // ---------- خلايا وتحقق محلي ----------
  function cell(value, ctx) {
    if (value === null || value === undefined) return "";
    if (Object.prototype.toString.call(value) === "[object Date]") return ctx.formatDate(value);
    return String(value).trim().normalize("NFC");
  }
  function isValidDate(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    var d = new Date(s + "T00:00:00Z");
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }
  function checkText(errors, field, v, o) {
    o = o || {};
    if (v === "") {
      if (o.required) errors.push({ field: field, message: "الحقل مطلوب" });
      return;
    }
    if (o.min !== undefined && v.length < o.min) errors.push({ field: field, message: "أقصر من الحد الأدنى (" + o.min + ")" });
    else if (o.max !== undefined && v.length > o.max) errors.push({ field: field, message: "أطول من الحد الأقصى (" + o.max + ")" });
    else if (CONTROL_RE.test(v) || BIDI_RE.test(v) || (!o.multiline && /[\r\n]/.test(v))) errors.push({ field: field, message: "أحرف غير مسموحة" });
    else if (HTML_RE.test(v)) errors.push({ field: field, message: "وسوم HTML غير مسموحة" });
  }
  function truthy(v) {
    return v === true || /^(true|yes|نعم|1)$/i.test(String(v === null || v === undefined ? "" : v).trim());
  }

  /** يحوّل صفاً (كائن بأسماء الأعمدة) إلى عنصر مزامنة. skip=true إن كان action فارغاً. */
  function rowToItem(row, ctx) {
    var errors = [];
    var action = cell(row.action, ctx).toLowerCase();
    if (!action) return { skip: true, errors: [] };
    if (ACTIONS.indexOf(action) === -1) return { errors: [{ field: "action", message: "action يجب أن يكون: " + ACTIONS.join(" / ") }] };

    var id = cell(row.id, ctx);
    var needsId = false;
    if (!id) {
      if (action === "publish" || action === "update") {
        id = ctx.newId();
        needsId = true;
      } else errors.push({ field: "id", message: "المعرّف مطلوب لهذا الإجراء" });
    } else if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) errors.push({ field: "id", message: "معرّف غير صالح" });

    var item = { id: id, action: action };
    var rev = cell(row.rev, ctx);
    if (rev !== "") {
      if (/^\d{1,9}$/.test(rev)) item.base_rev = Number(rev);
      else errors.push({ field: "rev", message: "rev يجب أن يكون رقماً" });
    }
    var slug = cell(row.slug, ctx);

    if (action === "publish" || action === "update") {
      var a = {};
      for (var i = 0; i < ARTICLE_COLS.length; i++) a[ARTICLE_COLS[i]] = cell(row[ARTICLE_COLS[i]], ctx);
      checkText(errors, "slug", a.slug, { required: true, max: 100 });
      if (a.slug && !SLUG_RE.test(a.slug)) errors.push({ field: "slug", message: "slug: أحرف لاتينية صغيرة وأرقام وشرطات فقط" });
      checkText(errors, "title", a.title, { required: true, min: LIMITS.title[0], max: LIMITS.title[1] });
      checkText(errors, "excerpt", a.excerpt, { required: true, min: LIMITS.excerpt[0], max: LIMITS.excerpt[1] });
      checkText(errors, "category", a.category, { required: true, min: LIMITS.category[0], max: LIMITS.category[1] });
      checkText(errors, "author", a.author, { max: 64 });
      if (a.author && !AUTHOR_RE.test(a.author)) errors.push({ field: "author", message: "author_id: أحرف لاتينية صغيرة وأرقام و- و_" });
      checkText(errors, "date", a.date, { required: true, max: 10 });
      if (a.date && !isValidDate(a.date)) errors.push({ field: "date", message: "التاريخ يجب أن يكون YYYY-MM-DD صحيحاً" });
      checkText(errors, "cover_image", a.cover_image, { max: LIMITS.imageUrl });
      checkText(errors, "image_alt", a.image_alt, { min: LIMITS.alt[0], max: LIMITS.alt[1] });
      if (a.cover_image && !a.image_alt) errors.push({ field: "image_alt", message: "وصف الصورة مطلوب مع الغلاف" });
      checkText(errors, "body", a.body, { required: true, min: LIMITS.body[0], max: LIMITS.body[1], multiline: true });
      checkText(errors, "seo_title", a.seo_title, { max: LIMITS.seoTitle });
      checkText(errors, "seo_description", a.seo_description, { max: LIMITS.seoDescription });
      if (a.related) {
        var list = a.related.split(/[,\n]/).map(function (s) { return s.trim(); }).filter(Boolean);
        if (list.length > LIMITS.related) errors.push({ field: "related", message: "الحد الأقصى " + LIMITS.related + " مقالات مرتبطة" });
        for (var k = 0; k < list.length; k++) {
          if (!SLUG_RE.test(list[k])) errors.push({ field: "related", message: "slug مرتبط غير صالح: " + list[k].slice(0, 40) });
          else if (list[k] === a.slug) errors.push({ field: "related", message: "لا يمكن ربط المقال بنفسه" });
        }
      }
      if (a.date && isValidDate(a.date)) {
        var limit = new Date(ctx.now.getTime());
        limit.setUTCFullYear(limit.getUTCFullYear() + 1);
        if (Number(a.date.slice(0, 4)) < 2000 || a.date > limit.toISOString().slice(0, 10)) errors.push({ field: "date", message: "التاريخ خارج المدى المعقول" });
      }
      item.article = a;
      if (truthy(row.allow_slug_change)) item.allow_slug_change = true;
    } else if (action === "delete") {
      var confirm = cell(row.confirm_slug, ctx);
      if (!SLUG_RE.test(slug)) errors.push({ field: "slug", message: "slug مطلوب للحذف" });
      else if (confirm !== slug) errors.push({ field: "confirm_slug", message: "اكتب الـslug نفسه في confirm_slug لتأكيد الحذف" });
      item.confirm_slug = confirm;
    }
    return { item: item, needsId: needsId, errors: errors, slug: slug || (item.article && item.article.slug) || "" };
  }

  /** تكرار id أو slug داخل الاختيار (الخادم يرفضه داخل الطلب الواحد). يعيد قائمة رسائل. */
  function crossCheck(items) {
    var ids = {}, slugs = {}, out = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (ids[it.id]) out.push("معرّف مكرر: " + it.id);
      ids[it.id] = true;
      var s = it.article && it.article.slug;
      if (s) {
        if (slugs[s]) out.push("slug مكرر داخل الاختيار: " + s);
        slugs[s] = true;
      }
    }
    return out;
  }

  function chunkItems(items, maxItems, maxBytes) {
    var chunks = [], cur = [], bytes = 0;
    for (var i = 0; i < items.length; i++) {
      var size = utf8Length(JSON.stringify(items[i]));
      if (cur.length && (cur.length >= maxItems || bytes + size > maxBytes)) {
        chunks.push(cur);
        cur = [];
        bytes = 0;
      }
      cur.push(items[i]);
      bytes += size;
    }
    if (cur.length) chunks.push(cur);
    return chunks;
  }

  /** نفس الدفعة (نفس المحتوى) ضمن المهلة تعيد استعمال request_id، فإعادة الإرسال بعد انقطاع آمنة. */
  function pickRequestId(stored, nowMs, newId) {
    if (stored && typeof stored.id === "string" && nowMs - stored.t < REQUEST_ID_TTL_MS) return { id: stored.id, reused: true };
    return { id: newId(), reused: false };
  }
  function fingerprint(items) {
    return sha256Hex(JSON.stringify(items));
  }

  // ---------- النتائج ----------
  function errorsText(errors) {
    if (!errors || !errors.length) return "";
    return errors.slice(0, 3).map(function (e) { return (e.field ? e.field + ": " : "") + (e.message || e.code || ""); }).join(" | ");
  }
  /** يحوّل نتيجة الخادم إلى قيم أعمدة الإخراج. status لا يُكتب إلا عند النجاح. */
  function resultToCells(item, res, nowIso) {
    var out = { last_sync: nowIso, result: (res && res.result) || "error", message: "" };
    if (!res) {
      out.result = "error";
      out.message = "لا توجد نتيجة لهذا الصف";
    } else if (res.result === "ok") {
      out.message = "حُفظ في D1";
      out.rev = res.rev;
      if (item.action === "publish") out.status = "published";
      else if (item.action === "unpublish") out.status = "unpublished";
      else if (item.action === "delete") out.status = "deleted";
      else out.status = "draft_if_empty";
    } else if (res.result === "conflict") {
      out.message = "تعارض: عُدّل المقال بعد آخر مزامنة" + (res.current_rev !== undefined && res.current_rev !== null ? " (الإصدار الحالي " + res.current_rev + ")" : "") + ". راجع النسخة ثم حدّث rev";
    } else {
      out.message = (errorsText(res.errors) || res.message || "رُفض").slice(0, 300);
    }
    return out;
  }
  var HTTP_ERRORS = {
    invalid_signature: "التوقيع مرفوض: تحقق من SYNC_SECRET",
    timestamp_out_of_range: "ساعة الطلب خارج النافذة المسموحة (5 دقائق)",
    editor_not_allowed: "بريدك غير مسموح في ALLOWED_EDITORS",
    editors_not_configured: "ALLOWED_EDITORS غير مضبوط في الخادم",
    server_not_configured: "الخادم غير مهيّأ (SYNC_SECRET أو DB)",
    replay_detected: "طلب مكرر (nonce). أعد المحاولة",
    payload_too_large: "الدفعة أكبر من الحد المسموح",
    unsupported_media_type: "نوع المحتوى غير مدعوم",
    invalid_json: "JSON غير صالح",
    method_not_allowed: "الطريقة غير مسموحة",
  };
  function describeHttpError(status, json) {
    var code = json && json.error;
    return (HTTP_ERRORS[code] || (code ? "خطأ: " + code : "خطأ HTTP " + status)) + " [" + status + "]";
  }

  return {
    ACTIONS: ACTIONS, LIMITS: LIMITS, HEADERS: HEADERS, ARTICLE_COLS: ARTICLE_COLS, OUTPUT_COLS: OUTPUT_COLS,
    MAX_BATCH_BYTES: MAX_BATCH_BYTES, AUTHOR_RE: AUTHOR_RE, SLUG_RE: SLUG_RE,
    utf8Bytes: utf8Bytes, utf8Length: utf8Length, toHex: toHex, sha256Hex: sha256Hex, hmacHex: hmacHex,
    buildCanonical: buildCanonical, validateEndpoint: validateEndpoint, buildRequest: buildRequest,
    rowToItem: rowToItem, crossCheck: crossCheck, chunkItems: chunkItems,
    pickRequestId: pickRequestId, fingerprint: fingerprint,
    resultToCells: resultToCells, describeHttpError: describeHttpError,
  };
})();
