// يُشغَّل أول خطوة في npm run build. لا شبكة ولا D1: يقرأ content/snapshot.json فقط (إن وُجد)،
// يتحقق منه، ثم يكتب دائماً src/data/generated/articles.snapshot.json:
//   {status:"ok", ...}       إن كانت اللقطة سليمة
//   {status:"fallback", ...} إن غابت أو فشل التحقق (فيعود الموقع إلى مقالات TypeScript)
// CONTENT_SNAPSHOT_STRICT=1: أي غياب أو فشل يوقف البناء (رمز خروج 1).
// الخيار --check: تحقق وطباعة فقط دون كتابة الملف المولَّد (npm run snapshot:verify).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_GENERATED_PATH, ROOT, isStrictMode, loadSnapshot, readTsSlugs, resolvePath, toGeneratedFile } from "./lib/content-snapshot.mjs";

const checkOnly = process.argv.includes("--check");
const strict = isStrictMode();
const generatedPath = process.env.CONTENT_GENERATED_PATH || DEFAULT_GENERATED_PATH;
const out = resolvePath(ROOT, generatedPath);

const result = loadSnapshot({ tsSlugs: readTsSlugs() });
const generated = toGeneratedFile(result);

if (!checkOnly) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(generated)}\n`, "utf8");
}

if (result.status === "ok") {
  const s = result.snapshot;
  console.log(`CONTENT SOURCE: snapshot (${s.articles.length} منشور، ${s.tombstones.length} tombstone، sha256 ${s.sha256.slice(0, 12)}…)`);
  process.exit(0);
}

const label = result.status === "missing" ? "لا توجد لقطة" : "اللقطة مرفوضة";
console.warn(`CONTENT SOURCE: ts-fallback (${label}: ${result.reason})`);
for (const e of (result.errors ?? []).slice(0, 10)) console.warn(`  - ${e}`);
if (strict) {
  console.error("CONTENT_SNAPSHOT_STRICT مفعّل: إيقاف البناء لأن اللقطة غير متاحة أو غير سليمة.");
  process.exit(1);
}
