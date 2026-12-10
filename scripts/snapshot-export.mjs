// تصدير لقطة المحتوى من D1 إلى content/snapshot.json. أمر يدوي منفصل؛ لا يعمل داخل npm run build.
// استعلامات SELECT ثابتة فقط (انظر EXPORT_QUERIES). لا كتابة إلى D1 إطلاقاً.
//
// الاستعمال (يجب اختيار وضع واحد صراحةً، ولا وضع افتراضي):
//   npm run snapshot:export -- --local                  قاعدة D1 المحلية (.wrangler)
//   npm run snapshot:export -- --remote                 قاعدة الإنتاج، قراءة فقط، يشغّلها المالك يدوياً
//   npm run snapshot:export -- --from-json rows.json    صفوف جاهزة {articles:[...], redirects:[...]} (اختبار/عدم اتصال)
// خيارات: --out <مسار> (الافتراضي content/snapshot.json)، --force للكتابة فوق ملف موجود.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DEFAULT_SNAPSHOT_PATH, EXPORT_QUERIES, ROOT, buildSnapshot, readTsSlugs, resolvePath } from "./lib/content-snapshot.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const valueOf = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function usage(code) {
  console.error("استعمل وضعاً واحداً صراحةً: --local | --remote | --from-json <ملف>  (اختياري: --out <مسار> --force)");
  process.exit(code);
}

const modes = ["--local", "--remote"].filter(flag);
const fromJson = valueOf("--from-json");
if (modes.length + (fromJson ? 1 : 0) !== 1) usage(2);
if (flag("--from-json") && !fromJson) usage(2);

// حماية إضافية: لا يُنفَّذ إلا ما يبدأ بـ SELECT ولا يحتوي فاصلة منقوطة أو كلمات كتابة.
for (const sql of Object.values(EXPORT_QUERIES)) {
  if (!/^SELECT\s/i.test(sql) || /;|\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA|ATTACH)\b/i.test(sql)) {
    console.error("استعلام تصدير غير مسموح: يجب أن يكون SELECT فقط.");
    process.exit(2);
  }
}

const outPath = resolvePath(ROOT, valueOf("--out") || DEFAULT_SNAPSHOT_PATH);
if (existsSync(outPath) && !flag("--force")) {
  console.error(`الملف موجود: ${outPath}\nلن أكتب فوقه دون --force.`);
  process.exit(1);
}

function runD1(sql, mode) {
  const wrangler = resolve(ROOT, "node_modules/wrangler/bin/wrangler.js");
  if (!existsSync(wrangler)) {
    console.error("wrangler غير مثبّت. شغّل npm install أولاً.");
    process.exit(1);
  }
  const out = execFileSync(process.execPath, [wrangler, "d1", "execute", "DB", mode, "--json", "--command", sql], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(out);
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!first || first.success === false || !Array.isArray(first.results)) throw new Error("استجابة wrangler غير متوقعة");
  return first.results;
}

let rows;
try {
  if (fromJson) {
    rows = JSON.parse(readFileSync(resolvePath(ROOT, fromJson), "utf8"));
    if (!Array.isArray(rows.articles)) throw new Error("الملف يجب أن يحتوي articles[]");
  } else {
    const mode = modes[0];
    if (mode === "--remote") console.error("تنبيه: قراءة SELECT فقط من قاعدة D1 البعيدة (الإنتاج).");
    rows = { articles: runD1(EXPORT_QUERIES.articles, mode), redirects: runD1(EXPORT_QUERIES.redirects, mode) };
  }
  const snapshot = buildSnapshot(rows, { tsSlugs: readTsSlugs() });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  console.log(`تمت كتابة ${outPath}: ${snapshot.stats.published} منشور، ${snapshot.stats.tombstones} tombstone.`);
  if (snapshot.stats.published === 0) console.warn("تنبيه: لا مقالات منشورة في اللقطة.");
} catch (error) {
  console.error(`فشل التصدير: ${error.message}`);
  process.exit(1);
}
