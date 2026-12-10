
// Generates public/sitemap.xml and public/robots.txt before a build.

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveContent } from "./lib/content-core.mjs";
import { isStrictMode, loadSnapshot, readTsSlugs, toGeneratedFile } from "./lib/content-snapshot.mjs";

const site = (process.env.SITE_URL || "https://blvplay.site")
  .trim()
  .replace(/\/+$/, "");

const pages = [
  "/",
  "/challenges/",
  "/create/",
  "/play/",
  "/how-it-works/",
  "/about/",
  "/contact/",
  "/football/",
  "/faq/",
  "/privacy-policy/",
  "/terms/",
  "/cookie-policy/",
];

// Article slugs: same source and rules as src/data/articles.ts (TypeScript articles
// plus the validated build-time snapshot when one exists). This script runs before
// Vite, so it reads content/snapshot.json itself instead of any generated file.
const tsSlugs = readTsSlugs();
const snapshotResult = loadSnapshot({ tsSlugs });

if (snapshotResult.status !== "ok" && isStrictMode()) {
  console.error(
    `CONTENT_SNAPSHOT_STRICT: ${snapshotResult.status} (${snapshotResult.reason})`
  );
  process.exit(1);
}

const resolved = resolveContent(
  tsSlugs.map((slug) => ({ slug })),
  snapshotResult.status === "ok" ? toGeneratedFile(snapshotResult) : null
);

for (const { slug } of resolved.articles) {
  pages.push(`/football/${slug}/`);
}

// Remove duplicate URLs.
const uniquePages = [...new Set(pages)];

// SEO_OUT_DIR is only meant for tests; by default files go to ../public/.
const outDir = process.env.SEO_OUT_DIR
  ? resolve(process.env.SEO_OUT_DIR)
  : fileURLToPath(new URL("../public/", import.meta.url));

mkdirSync(outDir, { recursive: true });

const robots = [
  "User-agent: *",
  "Allow: /",
  "Disallow: /results",
  "Disallow: /legend/",
  "Disallow: /admin",
  `Sitemap: ${site}/sitemap.xml`,
  "",
];

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${uniquePages
  .map((page) => `  <url><loc>${site}${page}</loc></url>`)
  .join("\n")}
</urlset>
`;

writeFileSync(join(outDir, "sitemap.xml"), xml);

writeFileSync(join(outDir, "robots.txt"), robots.join("\n"));

console.log(`Sitemap generated successfully: ${uniquePages.length} URLs`);
console.log(
  resolved.source === "snapshot"
    ? `Article source: snapshot (+${resolved.added.length} new, ${resolved.replaced.length} replaced, ${resolved.removed.length} removed)`
    : `Article source: TypeScript (${snapshotResult.status}: ${snapshotResult.reason})`
);

