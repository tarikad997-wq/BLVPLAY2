// اختبار دخان بعد البناء: يفحص dist بلا أي مكتبات.
// الاستخدام: npm run build && npm test
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const root = process.cwd();
const dist = resolve(process.env.DIST_DIR || join(root, "dist"));
const site = (process.env.SITE_URL || "https://blvplay.site").trim().replace(/\/+$/, "");

// مسارات تطبيق الصفحة الواحدة التي لا تُولَّد مسبقاً عن قصد (تفتح عبر JavaScript).
const SPA_ONLY = [/^\/create\/[^/]+\/?$/, /^\/play\/[^/]+\/?$/, /^\/results\/?$/];

const errors = [];
const warnings = [];
const fail = (msg) => errors.push(msg);
const warn = (msg) => warnings.push(msg);

if (!existsSync(dist)) {
  console.error(`لا يوجد مجلد ${dist}. شغّل npm run build أولاً.`);
  process.exit(1);
}

// ---------- جمع صفحات HTML ----------
function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const allFiles = walk(dist);
const pageFiles = allFiles.filter((f) => {
  const rel = f.slice(dist.length).replace(/\\/g, "/");
  // صفحات الموقع المولَّدة فقط؛ نتجاهل فلتر legend ومجلدات الأصول.
  return rel.endsWith("/index.html") && !rel.startsWith("/legend/") && !rel.startsWith("/assets/");
});

const toUrlPath = (file) => {
  const rel = file.slice(dist.length).replace(/\\/g, "/").replace(/index\.html$/, "");
  return rel || "/";
};

const attr = (html, re) => (html.match(re) || [])[1];
const pages = pageFiles.map((file) => {
  const html = readFileSync(file, "utf8");
  return {
    file,
    path: toUrlPath(file),
    html,
    title: attr(html, /<title[^>]*>([\s\S]*?)<\/title>/i)?.trim(),
    description: attr(html, /<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i),
    robots: attr(html, /<meta\s+name=["']robots["']\s+content=["']([^"']*)["']/i),
    canonicals: [...html.matchAll(/<link\s+rel=["']canonical["']\s+href=["']([^"']*)["']/gi)].map((m) => m[1]),
  };
});

if (pages.length === 0) fail("لم يُعثر على أي صفحة HTML في dist.");

// ---------- فحوص كل صفحة ----------
const titles = new Map();
const canonicalSet = new Map();

for (const p of pages) {
  const where = p.path;

  if (!p.title) fail(`${where}: لا يوجد <title>`);
  else {
    if (titles.has(p.title)) fail(`${where}: عنوان مكرر مع ${titles.get(p.title)}`);
    titles.set(p.title, where);
  }

  if (!p.description || p.description.trim().length < 30) fail(`${where}: وصف meta مفقود أو قصير جداً`);

  if (p.robots && /noindex/i.test(p.robots)) fail(`${where}: صفحة عامة فيها noindex`);

  if (p.canonicals.length !== 1) {
    fail(`${where}: عدد وسوم canonical = ${p.canonicals.length} (المطلوب 1)`);
  } else {
    const c = p.canonicals[0];
    if (!c.startsWith(site + "/")) fail(`${where}: canonical خارج النطاق: ${c}`);
    if (canonicalSet.has(c)) fail(`${where}: canonical مكرر مع ${canonicalSet.get(c)}`);
    canonicalSet.set(c, where);
    if (c !== site + p.path) fail(`${where}: canonical (${c}) لا يطابق مسار الصفحة (${site + p.path})`);
  }

  for (const m of p.html.matchAll(/<script\s+type=["']application\/ld\+json["']>([\s\S]*?)<\/script>/gi)) {
    try {
      JSON.parse(m[1]);
    } catch {
      fail(`${where}: JSON-LD غير صالح`);
    }
  }

  if (!/<h1[\s>]/i.test(p.html)) warn(`${where}: لا يوجد عنوان h1 في HTML المولَّد`);
}

// ---------- خريطة الموقع ----------
const sitemapFile = join(dist, "sitemap.xml");
if (!existsSync(sitemapFile)) {
  fail("sitemap.xml غير موجود في dist");
} else {
  const locs = [...readFileSync(sitemapFile, "utf8").matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
  const unique = new Set(locs);
  if (unique.size !== locs.length) fail("sitemap.xml فيه روابط مكررة");

  for (const loc of locs) {
    if (!canonicalSet.has(loc)) fail(`sitemap: ${loc} لا يطابق أي canonical لصفحة مولَّدة`);
  }
  for (const c of canonicalSet.keys()) {
    if (!unique.has(c)) fail(`صفحة ${canonicalSet.get(c)} غير موجودة في sitemap.xml`);
  }
}

// ---------- robots.txt ----------
const robotsFile = join(dist, "robots.txt");
if (!existsSync(robotsFile)) fail("robots.txt غير موجود في dist");
else {
  const robots = readFileSync(robotsFile, "utf8");
  if (!/Sitemap:\s*\S+/i.test(robots)) fail("robots.txt بلا سطر Sitemap");
  if (/^\s*Disallow:\s*\/\s*$/im.test(robots)) fail("robots.txt يمنع الموقع كله (Disallow: /)");
}

// ---------- الروابط الداخلية ----------
function linkExists(href) {
  const clean = href.split("#")[0].split("?")[0];
  if (!clean) return true;
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    /* يبقى كما هو */
  }
  const target = join(dist, decoded);
  if (existsSync(target) && statSync(target).isFile()) return true;
  if (existsSync(join(target, "index.html"))) return true;
  return false;
}

const brokenSeen = new Set();
for (const p of pages) {
  for (const m of p.html.matchAll(/\s(?:href|src)=["'](\/[^"'#][^"']*|\/)["']/g)) {
    const href = m[1];
    if (href.startsWith("//")) continue;
    if (linkExists(href)) continue;
    const pathOnly = href.split("#")[0].split("?")[0];
    if (SPA_ONLY.some((re) => re.test(pathOnly))) continue;
    const key = `${pathOnly}`;
    if (brokenSeen.has(key)) continue;
    brokenSeen.add(key);
    fail(`رابط/ملف مفقود: ${href} (في ${p.path})`);
  }
}

// ---------- أصول مطلوبة ----------
for (const required of ["index.html", "logo.webp", "favicon.svg", "ads.txt"]) {
  if (!existsSync(join(dist, required))) fail(`ملف مطلوب مفقود في dist: ${required}`);
}

// ---------- النتيجة ----------
console.log(`فُحصت ${pages.length} صفحة.`);
for (const w of warnings) console.log(`تنبيه: ${w}`);
if (errors.length) {
  console.error(`\nفشل الاختبار (${errors.length} مشكلة):`);
  for (const e of errors) console.error(` - ${e}`);
  process.exit(1);
}
console.log("نجح اختبار الدخان.");
