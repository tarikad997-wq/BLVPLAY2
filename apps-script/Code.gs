
// BLV Play — Code.gs
// واجهة Google Sheets للمزامنة مع BLV Play.
// يعتمد على Core.gs.
// لا تضع الأسرار في هذا الملف.
// SYNC_SECRET و SYNC_ENDPOINT محفوظان في Script Properties.

var SHEET_NAME = "Articles";
var AUTHORS_SHEET = "Authors";
var SYNC_LOG_SHEET = "Sync Log";

var CATEGORIES = [
  "المنتخب المغربي",
  "الأندية المغربية",
  "المحترفون المغاربة",
  "المسابقات الإفريقية",
  "تاريخ وتحليلات",
  "دليل الاستخدام"
];

var MAX_ROWS_PER_RUN = 100;

var REQUIRED_AUXILIARY_HEADERS = {
  Authors: [
    "author_id", "name", "bio", "avatar_url", "social_url", "status"
  ],
  "Sync Log": [
    "sync_id", "date", "article_id", "action", "result", "message"
  ]
};

// ======================================================
// القائمة
// ======================================================

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("BLV Play")
    .addItem("فحص واستكمال الأعمدة الناقصة", "ensureArticleColumns")
    .addSeparator()
    .addItem("معاينة الصفوف المحددة (بلا إرسال)", "previewSelected")
    .addItem("مزامنة الصفوف المحددة", "syncSelected")
    .addSeparator()
    .addItem("إنشاء القالب (إن لم يوجد)", "setupTemplate")
    .addItem("ضبط الإعدادات", "configure")
    .addToUi();
}

// ======================================================
// الإعدادات
// ======================================================

function configure() {
  var ui = SpreadsheetApp.getUi();
  var props = PropertiesService.getScriptProperties();

  var ep = ui.prompt(
    "عنوان المزامنة",
    "مثال: https://blvplay.site/api/sync",
    ui.ButtonSet.OK_CANCEL
  );

  if (ep.getSelectedButton() !== ui.Button.OK) return;

  var endpoint = ep.getResponseText().trim();

  if (!BLV.validateEndpoint(endpoint).ok) {
    return ui.alert("العنوان يجب أن يكون https://…/api/sync");
  }

  var sec = ui.prompt(
    "SYNC_SECRET",
    "الصق السر (32 حرفاً فأكثر، أحرف ASCII). يُحفظ في Script Properties ولا يظهر في الورقة.",
    ui.ButtonSet.OK_CANCEL
  );

  if (sec.getSelectedButton() !== ui.Button.OK) return;

  var secret = sec.getResponseText().trim();

  if (secret.length < 32 || !/^[\x21-\x7e]+$/.test(secret)) {
    return ui.alert("السر قصير أو يحتوي أحرفاً غير ASCII.");
  }

  props.setProperties({
    SYNC_ENDPOINT: endpoint,
    SYNC_SECRET: secret
  });

  ui.alert("تم حفظ الإعدادات.");
}

// ======================================================
// التحقق من بنية الأوراق
// ======================================================

function getHeaders_(sh) {
  var lastCol = sh.getLastColumn();

  if (lastCol < 1) {
    throw new Error("الورقة " + sh.getName() + " لا تحتوي على رؤوس أعمدة.");
  }

  return sh.getRange(1, 1, 1, lastCol)
    .getValues()[0]
    .map(function (h) {
      return String(h).trim();
    });
}

function validateUniqueHeaders_(headers, sheetName) {
  var seen = {};

  headers.forEach(function (h) {
    if (!h) return;

    if (seen[h]) {
      throw new Error(
        "يوجد عمود مكرر في " + sheetName + ": " + h
      );
    }

    seen[h] = true;
  });
}

function validateSheetHeaders_(ss, sheetName, requiredHeaders) {
  var sh = ss.getSheetByName(sheetName);

  if (!sh) {
    throw new Error("الورقة " + sheetName + " غير موجودة.");
  }

  var headers = getHeaders_(sh);

  validateUniqueHeaders_(headers, sheetName);

  var missing = requiredHeaders.filter(function (h) {
    return headers.indexOf(h) === -1;
  });

  if (missing.length) {
    throw new Error(
      "أعمدة ناقصة في " + sheetName + ": " + missing.join(", ")
    );
  }

  return sh;
}

function validateAuxiliarySheets_(ss) {
  validateSheetHeaders_(
    ss,
    AUTHORS_SHEET,
    REQUIRED_AUXILIARY_HEADERS.Authors
  );

  validateSheetHeaders_(
    ss,
    SYNC_LOG_SHEET,
    REQUIRED_AUXILIARY_HEADERS["Sync Log"]
  );
}

// ======================================================
// استكمال أعمدة Articles دون حذف أو نقل البيانات
// ======================================================

function ensureArticleColumns() {
  var ui = SpreadsheetApp.getUi();

  try {
    var ss = SpreadsheetApp.getActive();
    var sh = ss.getSheetByName(SHEET_NAME);

    if (!sh) {
      throw new Error("الورقة Articles غير موجودة.");
    }

    var headers = getHeaders_(sh);

    validateUniqueHeaders_(headers, SHEET_NAME);

    var missing = BLV.HEADERS.filter(function (h) {
      return headers.indexOf(h) === -1;
    });

    if (!missing.length) {
      validateAuxiliarySheets_(ss);

      return ui.alert(
        "جميع الأعمدة المطلوبة موجودة في الأوراق الثلاث. لم يتم تعديل شيء."
      );
    }

    var confirm = ui.alert(
      "استكمال أعمدة Articles",
      "ستضاف الأعمدة التالية في نهاية الورقة فقط:\n\n" +
        missing.join("\n") +
        "\n\nلن تُحذف أو تُنقل أي بيانات. هل تريد المتابعة؟",
      ui.ButtonSet.OK_CANCEL
    );

    if (confirm !== ui.Button.OK) return;

    var startCol = headers.length + 1;

    sh.getRange(1, startCol, 1, missing.length)
      .setValues([missing])
      .setFontWeight("bold")
      .setBackground("#E0C477");

    var allowIndex = missing.indexOf("allow_slug_change");

    if (allowIndex !== -1) {
      sh.getRange(
        2,
        startCol + allowIndex,
        Math.max(sh.getMaxRows() - 1, 1),
        1
      ).insertCheckboxes();
    }

    sh.setFrozenRows(1);

    // التحقق من الأوراق المساعدة دون تعديلها.
    validateAuxiliarySheets_(ss);

    ui.alert(
      "تم استكمال أعمدة Articles:\n\n" +
        missing.join("\n") +
        "\n\nلم يتم حذف أو نقل أي بيانات."
    );

  } catch (e) {
    ui.alert(
      "تعذر استكمال الأعمدة:\n" +
      String(e.message || e)
    );
  }
}

// ======================================================
// إنشاء القالب - احتياطي فقط
// لا يستبدل ورقة موجودة
// ======================================================

function setupTemplate() {
  var ss = SpreadsheetApp.getActive();
  var ui = SpreadsheetApp.getUi();

  if (ss.getSheetByName(SHEET_NAME)) {
    return ui.alert(
      "الورقة Articles موجودة؛ لم يُغيَّر شيء."
    );
  }

  var sh = ss.insertSheet(SHEET_NAME);

  sh.setRightToLeft(true);

  sh.getRange(1, 1, 1, BLV.HEADERS.length)
    .setValues([BLV.HEADERS])
    .setFontWeight("bold")
    .setBackground("#E0C477");

  sh.setFrozenRows(1);

  var col = function (name) {
    return BLV.HEADERS.indexOf(name) + 1;
  };

  var rows = 500;

  sh.getRange(2, col("action"), rows, 1)
    .setDataValidation(
      SpreadsheetApp.newDataValidation()
        .requireValueInList(BLV.ACTIONS, true)
        .setAllowInvalid(false)
        .build()
    );

  sh.getRange(2, col("category"), rows, 1)
    .setDataValidation(
      SpreadsheetApp.newDataValidation()
        .requireValueInList(CATEGORIES, true)
        .setAllowInvalid(false)
        .build()
    );

  sh.getRange(2, col("allow_slug_change"), rows, 1)
    .insertCheckboxes();

  sh.getRange(2, col("date"), rows, 1)
    .setNumberFormat("yyyy-mm-dd");

  var out = sh.getRange(
    2,
    col("rev"),
    rows,
    BLV.OUTPUT_COLS.length
  );

  out.setBackground("#F5F5F3");

  sh.protect()
    .setRange(out)
    .setWarningOnly(true)
    .setDescription("تكتبها الأداة فقط");

  var au = ss.getSheetByName(AUTHORS_SHEET);

  if (!au) {
    au = ss.insertSheet(AUTHORS_SHEET);

    au.getRange(1, 1, 2, 2).setValues([
      ["author_id", "name"],
      ["blv-play", "BLV Play"]
    ]);
  }

  sh.getRange(2, col("author"), rows, 1)
    .setDataValidation(
      SpreadsheetApp.newDataValidation()
        .requireValueInRange(
          au.getRange("A2:A100"),
          true
        )
        .setAllowInvalid(false)
        .build()
    );

  ui.alert(
    "تم إنشاء القالب. اضبط الإعدادات من قائمة BLV Play."
  );
}

// ======================================================
// السياق
// ======================================================

function buildCtx_(ss) {
  var tz = ss.getSpreadsheetTimeZone();

  return {
    now: new Date(),

    newId: function () {
      return Utilities.getUuid().replace(/-/g, "");
    },

    formatDate: function (d) {
      return Utilities.formatDate(d, tz, "yyyy-MM-dd");
    }
  };
}

// ======================================================
// تحديد الصفوف
// ======================================================

function selectedRows_(sh) {
  var set = {};
  var list = sh.getActiveRangeList();

  var ranges = list
    ? list.getRanges()
    : [sh.getActiveRange()];

  ranges.forEach(function (r) {
    if (!r) return;

    for (var i = 0; i < r.getNumRows(); i++) {
      var row = r.getRow() + i;

      if (row > 1) {
        set[row] = true;
      }
    }
  });

  return Object.keys(set)
    .map(Number)
    .sort(function (a, b) {
      return a - b;
    });
}

// ======================================================
// قراءة الصفوف والتحقق منها
// ======================================================

function collect_(sh, ctx) {
  var rows = selectedRows_(sh);

  if (rows.length > MAX_ROWS_PER_RUN) {
    throw new Error(
      "حدّد " + MAX_ROWS_PER_RUN +
      " صفاً كحد أقصى في المرة الواحدة."
    );
  }

  var headers = getHeaders_(sh);

  validateUniqueHeaders_(headers, SHEET_NAME);

  var missing = BLV.HEADERS.filter(function (h) {
    return headers.indexOf(h) === -1;
  });

  if (missing.length) {
    throw new Error(
      "أعمدة ناقصة في Articles: " + missing.join(", ") +
      ". استخدم خيار فحص واستكمال الأعمدة."
    );
  }

  var entries = [];
  var errors = [];
  var skipped = 0;

  rows.forEach(function (rowNum) {
    var values = sh.getRange(
      rowNum,
      1,
      1,
      headers.length
    ).getValues()[0];

    var row = {};

    headers.forEach(function (h, i) {
      row[h] = values[i];
    });

    var r = BLV.rowToItem(row, ctx);

    if (r.skip) {
      skipped++;
      return;
    }

    if (r.errors.length) {
      r.errors.forEach(function (e) {
        errors.push(
          "صف " + rowNum + " — " +
          e.field + ": " + e.message
        );
      });
    } else {
      entries.push({
        rowNum: rowNum,
        item: r.item,
        needsId: r.needsId,
        headers: headers,
        values: values
      });
    }
  });

  BLV.crossCheck(
    entries.map(function (e) {
      return e.item;
    })
  ).forEach(function (m) {
    errors.push(m);
  });

  return {
    entries: entries,
    errors: errors,
    skipped: skipped
  };
}

// ======================================================
// المعاينة
// ======================================================

function previewSelected() {
  var ui = SpreadsheetApp.getUi();

  try {
    var ss = SpreadsheetApp.getActive();
    var sh = requireSheet_(ss);

    var c = collect_(sh, buildCtx_(ss));

    if (c.errors.length) {
      return ui.alert(
        "أخطاء (" + c.errors.length + "):\n" +
        c.errors.slice(0, 15).join("\n")
      );
    }

    ui.alert(
      "سليمة محلياً: " + c.entries.length +
      " صف.\nالصفوف المتجاهلة بلا action: " +
      c.skipped +
      ".\nلم يُرسل شيء."
    );

  } catch (e) {
    ui.alert(String(e.message || e));
  }
}

// ======================================================
// الورقة النشطة
// ======================================================

function requireSheet_(ss) {
  var sh = ss.getActiveSheet();

  if (sh.getName() !== SHEET_NAME) {
    throw new Error(
      "افتح الورقة Articles وحدّد الصفوف."
    );
  }

  return sh;
}

// ======================================================
// بريد المحرر
// ======================================================

function editorEmail_() {
  var e =
    Session.getActiveUser().getEmail() ||
    Session.getEffectiveUser().getEmail();

  if (!e) {
    throw new Error(
      "تعذّر معرفة بريدك. شغّل من حساب Google مصرَّح له."
    );
  }

  return e;
}

// ======================================================
// كتابة نتائج الصف حسب أسماء الأعمدة
// ======================================================

function writeCells_(sh, entry, cells) {
  var headers = entry.headers;
  var values = entry.values.slice();

  function set(name, value) {
    var index = headers.indexOf(name);

    if (index === -1) {
      throw new Error(
        "عمود غير موجود عند كتابة النتيجة: " + name
      );
    }

    values[index] = value;
  }

  if (cells.rev !== undefined && cells.rev !== null) {
    set("rev", cells.rev);
  }

  if (cells.status === "draft_if_empty") {
    var statusIndex = headers.indexOf("status");

    if (statusIndex === -1) {
      throw new Error("عمود status غير موجود.");
    }

    if (!values[statusIndex]) {
      set("status", "draft");
    }

  } else if (cells.status) {
    set("status", cells.status);
  }

  set("last_sync", cells.last_sync);
  set("result", cells.result);
  set("message", cells.message);

  if (entry.needsId && cells.result !== "error") {
    set("id", entry.item.id);
  }

  // الكتابة حسب الترتيب الحقيقي للأعمدة.
  sh.getRange(
    entry.rowNum,
    1,
    1,
    headers.length
  ).setValues([values]);
}

// ======================================================
// تسجيل نتائج الدفعة في Sync Log
// ======================================================

function appendSyncLog_(ss, entries, results, requestId) {
  var sh = validateSheetHeaders_(
    ss,
    SYNC_LOG_SHEET,
    REQUIRED_AUXILIARY_HEADERS[SYNC_LOG_SHEET]
  );

  var headers = getHeaders_(sh);
  var now = new Date();

  var rows = entries.map(function (entry, index) {
    var res = results[index] || null;

    if (res && res.id && res.id !== entry.item.id) {
      res = results.filter(function (r) {
        return r && r.id === entry.item.id;
      })[0] || null;
    }

    var cells = BLV.resultToCells(
      entry.item,
      res,
      now.toISOString()
    );

    var record = {
      sync_id: requestId + "-" + (index + 1),
      date: now,
      article_id: entry.item.id,
      action: entry.item.action,
      result: cells.result,
      message: cells.message
    };

    return headers.map(function (h) {
      return record[h] === undefined ? "" : record[h];
    });
  });

  if (rows.length) {
    var startRow = sh.getLastRow() + 1;

    sh.getRange(
      startRow,
      1,
      rows.length,
      headers.length
    ).setValues(rows);
  }
}

// ======================================================
// المزامنة
// ======================================================

function syncSelected() {
  var ui = SpreadsheetApp.getUi();

  try {
    var ss = SpreadsheetApp.getActive();
    var sh = requireSheet_(ss);

    // التحقق من الأوراق الثلاث قبل أي إرسال.
    validateAuxiliarySheets_(ss);

    var props = PropertiesService.getScriptProperties();

    var secret = props.getProperty("SYNC_SECRET");
    var endpoint = props.getProperty("SYNC_ENDPOINT");

    if (!secret || !BLV.validateEndpoint(endpoint).ok) {
      return ui.alert(
        "اضبط الإعدادات أولاً من قائمة BLV Play."
      );
    }

    var editor = editorEmail_();

    var c = collect_(sh, buildCtx_(ss));

    if (c.errors.length) {
      return ui.alert(
        "أصلح الأخطاء أولاً (" + c.errors.length + "):\n" +
        c.errors.slice(0, 15).join("\n")
      );
    }

    if (!c.entries.length) {
      return ui.alert("لا توجد صفوف فيها action.");
    }

    var counts = {};

    c.entries.forEach(function (e) {
      counts[e.item.action] =
        (counts[e.item.action] || 0) + 1;
    });

    var msg =
      "سيُرسَل: " +
      Object.keys(counts).map(function (k) {
        return k + "=" + counts[k];
      }).join("، ") +
      "\nالمحرر: " + editor +
      "\nيُحفظ في D1 فقط؛ ظهوره بالموقع يحتاج تصدير لقطة وبناءً جديداً.";

    if (counts.delete) {
      msg += "\n⚠ يوجد حذف.";
    }

    if (
      ui.alert(
        "تأكيد المزامنة",
        msg,
        ui.ButtonSet.OK_CANCEL
      ) !== ui.Button.OK
    ) {
      return;
    }

    var docProps = PropertiesService.getDocumentProperties();

    var chunks = BLV.chunkItems(
      c.entries.map(function (e) {
        return e.item;
      }),
      BLV.LIMITS.maxItems,
      BLV.MAX_BATCH_BYTES
    );

    var byId = {};

    c.entries.forEach(function (e) {
      byId[e.item.id] = e;
    });

    var done = {
      ok: 0,
      rejected: 0,
      conflict: 0,
      other: 0
    };

    for (var i = 0; i < chunks.length; i++) {
      var items = chunks[i];

      var key = "batch:" + BLV.fingerprint(items);
      var stored = null;

      try {
        stored = JSON.parse(
          docProps.getProperty(key) || "null"
        );
      } catch (x) {
        stored = null;
      }

      var pick = BLV.pickRequestId(
        stored,
        Date.now(),
        function () {
          return "gs" +
            Utilities.getUuid().replace(/-/g, "");
        }
      );

      if (!pick.reused) {
        docProps.setProperty(
          key,
          JSON.stringify({
            id: pick.id,
            t: Date.now()
          })
        );
      }

      var req = BLV.buildRequest({
        endpoint: endpoint,
        secret: secret,
        editor: editor,
        requestId: pick.id,
        items: items,
        timestamp: String(
          Math.floor(Date.now() / 1000)
        ),
        nonce: Utilities.getUuid().replace(/-/g, "")
      });

      var resp = UrlFetchApp.fetch(
        req.url,
        {
          method: "post",
          contentType: "application/json",
          payload: req.bodyText,
          headers: req.headers,
          muteHttpExceptions: true,
          followRedirects: false
        }
      );

      var status = resp.getResponseCode();
      var json = null;

      try {
        json = JSON.parse(resp.getContentText());
      } catch (x) {
        json = null;
      }

      if (
        status !== 200 ||
        !json ||
        !json.results ||
        !Array.isArray(json.results) ||
        json.results.length !== items.length
      ) {
        return ui.alert(
          "توقفت المزامنة عند الدفعة " + (i + 1) +
          ": " + BLV.describeHttpError(status, json) +
          "\nيمكنك مراجعة الخادم قبل إعادة المحاولة."
        );
      }

      var nowIso = new Date().toISOString();
      var batchEntries = [];
      var batchResults = [];

      items.forEach(function (it, idx) {
        var res = json.results[idx];

        if (res && res.id && res.id !== it.id) {
          res = json.results.filter(function (r) {
            return r && r.id === it.id;
          })[0] || null;
        }

        var cells = BLV.resultToCells(
          it,
          res,
          nowIso
        );

        var entry = byId[it.id];

        writeCells_(sh, entry, cells);

        batchEntries.push(entry);
        batchResults.push(res);

        var keyName =
          cells.result === "ok" ? "ok" :
          cells.result === "rejected" ? "rejected" :
          cells.result === "conflict" ? "conflict" :
          "other";

        done[keyName]++;
      });

      // يسجل نتائج الخادم بعد تحديث Articles.
      appendSyncLog_(
        ss,
        batchEntries,
        batchResults,
        pick.id
      );

      // لا نحذف مفتاح إعادة المحاولة إلا بعد تسجيل النتائج.
      docProps.deleteProperty(key);
    }

    ui.alert(
      "انتهت المزامنة:\n" +
      "نجح: " + done.ok +
      "\nمرفوض: " + done.rejected +
      "\nتعارض: " + done.conflict +
      (done.other ? "\nأخرى: " + done.other : "") +
      "\n\nراجع Articles وSync Log."
    );

  } catch (e) {
    ui.alert(
      "حدث خطأ:\n" +
      String(e.message || e) +
      "\n\nإذا وقع الخطأ أثناء المزامنة، تحقق من Articles وSync Log قبل إعادة المحاولة."
    );
  }
}
