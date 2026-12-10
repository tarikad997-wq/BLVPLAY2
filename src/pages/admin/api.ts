/** عميل لوحة الإدارة. كل الطلبات إلى /api/admin/* والمصادقة عبر Cloudflare Access (ملف تعريف الارتباط). */

export type Status = "draft" | "published" | "unpublished" | "deleted";

export interface Limits {
  title: [number, number];
  excerpt: [number, number];
  category: [number, number];
  body: [number, number];
  seoTitle: number;
  seoDescription: number;
  alt: [number, number];
  related: number;
}

export interface Session { email: string; database: boolean; limits: Limits }

export interface ArticleRow {
  id: string; slug: string; title: string; status: Status; rev: number;
  date: string; updated_at: string; author: string; category: string;
}

export interface ArticleFull {
  id: string; slug: string; title: string; category: string; excerpt: string; author: string;
  date: string; cover_image: string; image_alt: string; body: string; related: string[];
  seo_title: string; seo_description: string; status: Status; rev: number; source: string;
  updated_at: string; first_published_at: string | null;
}

export interface RevisionRow { rev: number; action: string; editor: string | null; created_at: string }
export interface RevisionDetail extends RevisionRow { snapshot: Partial<ArticleFull> & { author_id?: string } | null }
export interface LogEntry {
  sync_id: string; created_at: string; editor: string | null; article_id: string | null; slug: string | null;
  action: string; result: string; message: string | null; rev_before: number | null; rev_after: number | null;
}
export interface Author { author_id: string; name: string; bio: string | null; avatar_url: string | null; social_url: string | null; status: string }

export interface FieldIssue { field: string; code: string; message: string }
export interface ItemResult {
  id: string | null; slug: string | null; action: string; result: "ok" | "unchanged" | "conflict" | "rejected" | "error";
  message?: string; rev_after?: number; current_rev?: number; errors?: FieldIssue[];
}

export class ApiError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { credentials: "same-origin", ...init });
  } catch {
    throw new ApiError(0, "network_error");
  }
  const type = response.headers.get("content-type") || "";
  // أثناء التطوير بـ vite وحده تعيد المسارات المجهولة index.html.
  if (!type.includes("application/json")) throw new ApiError(response.status === 200 ? 0 : response.status, response.status === 200 ? "api_unavailable" : "unauthenticated");
  const json = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new ApiError(response.status, json.error || "request_failed");
  return json;
}

const post = <T,>(path: string, body: unknown) =>
  request<T>(path, { method: "POST", headers: { "content-type": "application/json", "x-blv-admin": "1" }, body: JSON.stringify(body) });

export const newRequestId = () => `req${crypto.randomUUID().replace(/-/g, "")}`;
export const newArticleId = () => `art${crypto.randomUUID().replace(/-/g, "")}`;

export interface SaveItem {
  id: string;
  action: "publish" | "update" | "unpublish" | "delete";
  base_rev: number;
  article?: Record<string, unknown>;
  confirm_slug?: string;
  allow_slug_change?: boolean;
}

export const api = {
  session: () => request<Session>("/api/admin/session"),
  articles: () => request<{ articles: ArticleRow[]; counts: { status: Status; n: number }[]; categories: string[] }>("/api/admin/articles"),
  article: (id: string) => request<{ article: ArticleFull; revisions: RevisionRow[] }>(`/api/admin/articles?id=${encodeURIComponent(id)}`),
  revision: (id: string, rev: number) => request<{ revision: RevisionDetail }>(`/api/admin/articles?id=${encodeURIComponent(id)}&rev=${rev}`),
  log: () => request<{ entries: LogEntry[] }>("/api/admin/log"),
  authors: () => request<{ authors: Author[] }>("/api/admin/authors"),
  save: (item: SaveItem) => post<{ results: ItemResult[] }>("/api/admin/save", { request_id: newRequestId(), items: [item] }),
  rollback: (article_id: string, target_rev: number, base_rev: number) =>
    post<{ result: ItemResult }>("/api/admin/rollback", { request_id: newRequestId(), article_id, target_rev, base_rev }),
};

/** رسائل عربية واضحة للأخطاء الشائعة. */
export function describeError(error: unknown): string {
  if (!(error instanceof ApiError)) return "حدث خطأ غير متوقع. حاول مرة أخرى.";
  switch (error.code) {
    case "unauthenticated": return "لم تُسجَّل الدخول. افتح /admin من جديد ليظهر تسجيل الدخول عبر Cloudflare Access.";
    case "editor_not_allowed": return "هذا البريد غير مسموح له بالتحرير. أضفه إلى ALLOWED_EDITORS.";
    case "editors_not_configured": return "قائمة المحررين ALLOWED_EDITORS غير مضبوطة في الخادم.";
    case "admin_not_configured": return "إعداد Cloudflare Access غير مكتمل في الخادم (ACCESS_TEAM_DOMAIN وACCESS_AUD).";
    case "database_not_configured": return "قاعدة D1 غير مربوطة بعد بهذا الموقع.";
    case "server_not_configured": return "السر SYNC_SECRET أو قاعدة D1 غير مضبوطين في الخادم.";
    case "api_unavailable": return "واجهة API غير متاحة هنا. شغّل المشروع بـ wrangler pages dev أو انشره على Cloudflare Pages.";
    case "network_error": return "تعذّر الاتصال بالخادم. تحقق من الشبكة.";
    case "cross_origin_blocked": return "تم رفض الطلب لأنه جاء من أصل مختلف.";
    case "payload_too_large": return "حجم المقال أكبر من الحد المسموح (512KB).";
    default: return `تعذّر إكمال الطلب (${error.code}).`;
  }
}

export const needsSetup = (e: unknown) =>
  e instanceof ApiError && ["admin_not_configured", "database_not_configured", "server_not_configured", "editors_not_configured", "api_unavailable"].includes(e.code);

const FIELD_LABELS: Record<string, string> = {
  title: "العنوان", slug: "الرابط", excerpt: "المقتطف", category: "التصنيف", author: "المؤلف", date: "التاريخ",
  cover_image: "صورة الغلاف", image_alt: "وصف الصورة", body: "نص المقال", related: "المقالات ذات الصلة",
  seo_title: "عنوان SEO", seo_description: "وصف SEO", item: "المقال", rollback: "الاسترجاع", base_rev: "النسخة",
};
export const fieldLabel = (field: string) => FIELD_LABELS[field] ?? field;
