// تعريفات الأنواع لـ content-core.mjs حتى يستوردها src/data/articles.ts دون allowJs.
export const SNAPSHOT_SCHEMA_VERSION: number;
export const OFFICIAL_CATEGORIES: readonly string[];
export const TOMBSTONE_STATUSES: readonly string[];
export const MAX_LEGACY_REMOVAL_RATIO: number;
export const REDIRECT_STATUSES: readonly number[];
export const MAX_REDIRECT_CHAIN: number;
export interface ArticleRedirect {
  from_slug: string;
  to_slug: string;
  status: number;
}
export interface RedirectIssue {
  code: string;
  from: string | null;
  message: string;
  /** الوجهة النهائية، عند code = "dead_destination" */
  dest?: string;
}
export function resolveRedirects(
  redirects: unknown,
  context: { published: ReadonlySet<string>; tombstones: ReadonlyMap<string, string>; finalSlugs?: ReadonlySet<string> | null },
): { resolved: ArticleRedirect[]; errors: RedirectIssue[] };
export function isValidSlug(s: unknown): boolean;
export function isValidDate(s: unknown): boolean;
export function validateSnapshotContent(
  snapshot: unknown,
  options?: { tsSlugs?: readonly string[] },
): { ok: boolean; errors: string[]; redirects: ArticleRedirect[] };
export function mergeContent<T extends { slug: string }>(
  tsItems: readonly T[],
  snapshot: unknown,
): { articles: T[]; added: string[]; replaced: string[]; removed: string[] };
export function resolveContent<T extends { slug: string }>(
  tsItems: readonly T[],
  generated: unknown,
): { articles: T[]; source: "snapshot" | "ts"; reason?: string; added?: string[]; replaced?: string[]; removed?: string[]; redirects: ArticleRedirect[] };
export function buildRedirectLines(redirects: unknown, articleSlugs: Iterable<string>): string[];
