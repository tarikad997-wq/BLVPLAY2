import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "../../lib/router";
import {
  api, describeError, fieldLabel, newArticleId,
  type ArticleFull, type Author, type FieldIssue, type ItemResult, type Limits, type RevisionDetail, type RevisionRow, type Status,
} from "./api";

interface Form {
  title: string; slug: string; category: string; excerpt: string; author: string; date: string;
  cover_image: string; image_alt: string; body: string; related: string; seo_title: string; seo_description: string;
}

const today = () => new Date().toISOString().slice(0, 10);
const EMPTY: Form = {
  title: "", slug: "", category: "", excerpt: "", author: "blv-play", date: "", cover_image: "", image_alt: "",
  body: "## المقدمة\n\nاكتب فقرتك الأولى هنا.\n", related: "", seo_title: "", seo_description: "",
};

const toForm = (a: ArticleFull): Form => ({
  title: a.title, slug: a.slug, category: a.category, excerpt: a.excerpt, author: a.author, date: a.date,
  cover_image: a.cover_image, image_alt: a.image_alt, body: a.body, related: a.related.join(", "),
  seo_title: a.seo_title, seo_description: a.seo_description,
});

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HTML_RE = /<\s*\/?\s*[a-zA-Z!?]/;

/** فحص سريع في المتصفح. الخادم هو المرجع النهائي لكل القواعد. */
function validate(f: Form, L: Limits): Record<string, string> {
  const e: Record<string, string> = {};
  const range = (key: keyof Form, [min, max]: [number, number], label: string) => {
    const n = f[key].trim().length;
    if (n === 0) e[key] = `${label} مطلوب`;
    else if (n < min || n > max) e[key] = `${label}: من ${min} إلى ${max} حرفاً`;
  };
  range("title", L.title, "العنوان");
  range("excerpt", L.excerpt, "المقتطف");
  range("category", L.category, "التصنيف");
  range("body", L.body, "نص المقال");
  if (!f.slug.trim()) e.slug = "الرابط مطلوب";
  else if (!SLUG_RE.test(f.slug.trim()) || f.slug.trim().length > 100) e.slug = "أحرف لاتينية صغيرة وأرقام وشرطات فقط، مثل my-article";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date)) e.date = "اختر تاريخاً صحيحاً";
  if (f.cover_image.trim() && !/^(https:\/\/|\/)/.test(f.cover_image.trim())) e.cover_image = "رابط https أو مسار محلي يبدأ بـ /";
  if (f.cover_image.trim() && f.image_alt.trim().length < L.alt[0]) e.image_alt = "وصف الصورة مطلوب مع صورة الغلاف";
  if (f.seo_title.length > L.seoTitle) e.seo_title = `الحد الأقصى ${L.seoTitle} حرفاً`;
  if (f.seo_description.length > L.seoDescription) e.seo_description = `الحد الأقصى ${L.seoDescription} حرفاً`;
  const related = parseRelated(f.related);
  if (related.length > L.related) e.related = `الحد الأقصى ${L.related} مقالات`;
  else if (related.some((s) => !SLUG_RE.test(s))) e.related = "افصل بين الروابط بفواصل، وكل رابط بصيغة slug صحيحة";
  else if (related.includes(f.slug.trim())) e.related = "لا يمكن ربط المقال بنفسه";
  for (const key of ["title", "excerpt", "category", "body", "image_alt", "seo_title", "seo_description"] as const) {
    if (!e[key] && HTML_RE.test(f[key])) e[key] = "وسوم HTML غير مسموحة";
  }
  return e;
}

const parseRelated = (text: string) => text.split(/[,،\s]+/).map((s) => s.trim()).filter(Boolean);

function toArticle(f: Form) {
  return {
    slug: f.slug.trim(), title: f.title.trim(), category: f.category.trim(), excerpt: f.excerpt.trim(), author: f.author.trim(),
    date: f.date, cover_image: f.cover_image.trim(), image_alt: f.image_alt.trim(), body: f.body, related: parseRelated(f.related),
    seo_title: f.seo_title.trim(), seo_description: f.seo_description.trim(),
  };
}

export const STATUS_LABEL: Record<Status, string> = { draft: "مسودة", published: "منشور", unpublished: "غير منشور", deleted: "محذوف" };
const ACTION_LABEL: Record<string, string> = { publish: "نشر", update: "تعديل", unpublish: "إلغاء نشر", delete: "حذف", rollback: "استرجاع" };
export const actionLabel = (a: string) => (a.startsWith("rollback") ? `استرجاع إلى نسخة ${a.split("-").pop()}` : ACTION_LABEL[a] ?? a);
export const fmtDateTime = (iso: string) => new Date(iso).toLocaleString("ar-MA", { dateStyle: "medium", timeStyle: "short" });

function Field({ label, error, hint, count, children }: { label: string; error?: string; hint?: string; count?: ReactNode; children: ReactNode }) {
  return (
    <label className="adm-field">
      <span className="adm-field__top"><span className="adm-field__label">{label}</span>{count !== undefined && <span className="adm-field__count">{count}</span>}</span>
      {children}
      {hint && !error && <span className="adm-field__hint">{hint}</span>}
      {error && <span className="adm-field__error" role="alert">{error}</span>}
    </label>
  );
}

const safeSrc = (url: string) => (/^(https:\/\/|\/)/.test(url) ? url : "");

/** معاينة بنفس ترميز الجسم: ## عنوان، فقرات، ![وصف](رابط). النص يُعرض كنص عادي ولا يُفسَّر كـ HTML. */
function Preview({ form }: { form: Form }) {
  const blocks = useMemo(() => {
    const out: { kind: "h" | "p" | "img"; text: string; src?: string }[] = [];
    let para: string[] = [];
    const flush = () => { if (para.length) out.push({ kind: "p", text: para.join(" ") }); para = []; };
    for (const line of form.body.replace(/\r\n?/g, "\n").split("\n")) {
      const t = line.trim();
      const img = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(t);
      if (!t) flush();
      else if (t.startsWith("## ")) { flush(); out.push({ kind: "h", text: t.slice(3) }); }
      else if (img) { flush(); out.push({ kind: "img", text: img[1], src: safeSrc(img[2]) }); }
      else para.push(t);
    }
    flush();
    return out;
  }, [form.body]);
  const cover = safeSrc(form.cover_image.trim());

  return (
    <article className="adm-preview" aria-label="معاينة المقال">
      <p className="adm-preview__meta">{form.category || "التصنيف"} · {form.date}</p>
      <h2 className="adm-preview__title">{form.title || "عنوان المقال"}</h2>
      <p className="adm-preview__excerpt">{form.excerpt}</p>
      {cover && <img className="adm-preview__img" src={cover} alt={form.image_alt} />}
      {blocks.map((b, i) =>
        b.kind === "h" ? <h3 key={i}>{b.text}</h3>
        : b.kind === "img" ? (b.src ? <img key={i} className="adm-preview__img" src={b.src} alt={b.text} /> : <p key={i} className="adm-preview__bad">صورة برابط غير مسموح</p>)
        : <p key={i}>{b.text}</p>)}
    </article>
  );
}

interface Props { id: string | null; authors: Author[]; categories: string[]; limits: Limits; email: string }

export function ArticleEditor({ id, authors, categories, limits }: Props) {
  const navigate = useNavigate();
  const isNew = id === null;
  const articleId = useRef(id ?? newArticleId());
  const [loaded, setLoaded] = useState<ArticleFull | null>(null);
  const [initial, setInitial] = useState<Form>({ ...EMPTY, date: today() });
  const [form, setForm] = useState<Form>({ ...EMPTY, date: today() });
  const [revisions, setRevisions] = useState<RevisionRow[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">(isNew ? "ready" : "loading");
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "warn" | "err"; text: string } | null>(null);
  const [serverIssues, setServerIssues] = useState<FieldIssue[]>([]);
  const [showErrors, setShowErrors] = useState(false);
  const [tab, setTab] = useState<"edit" | "preview">("edit");
  const [allowSlugChange, setAllowSlugChange] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmSlug, setConfirmSlug] = useState("");
  const [revView, setRevView] = useState<RevisionDetail | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(async () => {
    if (id === null) return;
    try {
      const { article, revisions: revs } = await api.article(id);
      const f = toForm(article);
      setLoaded(article); setInitial(f); setForm(f); setRevisions(revs); setState("ready");
    } catch (error) {
      setLoadError(describeError(error)); setState("error");
    }
  }, [id]);

  useEffect(() => { void load(); }, [load]);

  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  useEffect(() => {
    if (!dirty) return;
    const guard = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);

  const errors = useMemo(() => validate(form, limits), [form, limits]);
  const serverError = (field: string) => serverIssues.find((i) => i.field === field)?.message;
  const err = (field: keyof Form) => (showErrors ? errors[field] : undefined) ?? serverError(field);
  const set = (key: keyof Form) => (e: { target: { value: string } }) => { setForm((f) => ({ ...f, [key]: e.target.value })); setServerIssues([]); };

  const status: Status | null = loaded ? loaded.status : null;
  const slugChanged = loaded !== null && loaded.slug !== form.slug.trim();
  const needsSlugConsent = slugChanged && (loaded?.first_published_at !== null || loaded?.source === "legacy");

  function handleResult(result: ItemResult, successText: string) {
    if (result.result === "ok") {
      setNotice({ kind: "ok", text: successText });
      return true;
    }
    if (result.result === "unchanged") setNotice({ kind: "warn", text: "لا توجد تغييرات جديدة لحفظها." });
    else if (result.result === "conflict") setNotice({ kind: "err", text: "عدّل شخص آخر هذا المقال بعد أن فتحته. أعد تحميل الصفحة لرؤية آخر نسخة قبل الحفظ." });
    else {
      setServerIssues(result.errors ?? []);
      const first = result.errors?.[0];
      setNotice({ kind: "err", text: first ? `${fieldLabel(first.field)}: ${first.message}` : "رفض الخادم الطلب." });
    }
    return false;
  }

  async function submit(action: "update" | "publish" | "unpublish", successText: string) {
    setNotice(null);
    if (action !== "unpublish") {
      setShowErrors(true);
      if (Object.keys(errors).length) { setNotice({ kind: "err", text: "راجع الحقول المعلّمة بالأحمر ثم أعد المحاولة." }); setTab("edit"); return; }
    }
    setBusy(true);
    try {
      const { results } = await api.save({
        id: articleId.current, action, base_rev: loaded?.rev ?? 0,
        ...(action === "unpublish" ? {} : { article: toArticle(form), allow_slug_change: allowSlugChange && needsSlugConsent }),
      });
      if (handleResult(results[0], successText)) {
        setAllowSlugChange(false);
        if (isNew) navigate(`/admin/articles/${articleId.current}`, { replace: true });
        else await load();
      }
    } catch (error) {
      setNotice({ kind: "err", text: describeError(error) });
    } finally { setBusy(false); }
  }

  async function remove() {
    if (!loaded) return;
    setBusy(true); setNotice(null);
    try {
      const { results } = await api.save({ id: loaded.id, action: "delete", base_rev: loaded.rev, confirm_slug: confirmSlug.trim() });
      if (handleResult(results[0], "تم الحذف")) { setInitial(form); navigate("/admin/articles"); }
    } catch (error) {
      setNotice({ kind: "err", text: describeError(error) });
    } finally { setBusy(false); setDeleting(false); }
  }

  async function openRevision(rev: number) {
    if (!loaded) return;
    try { setRevView((await api.revision(loaded.id, rev)).revision); } catch (error) { setNotice({ kind: "err", text: describeError(error) }); }
  }

  async function restore(rev: number) {
    if (!loaded) return;
    setBusy(true); setNotice(null);
    try {
      const { result } = await api.rollback(loaded.id, rev, loaded.rev);
      if (handleResult(result, `تم الاسترجاع إلى النسخة ${rev} وكُتبت كنسخة جديدة`)) { setRevView(null); await load(); }
    } catch (error) {
      setNotice({ kind: "err", text: describeError(error) });
    } finally { setBusy(false); }
  }

  function insert(snippet: string) {
    const el = bodyRef.current;
    const start = el ? el.selectionStart : form.body.length;
    const end = el ? el.selectionEnd : form.body.length;
    const before = form.body.slice(0, start);
    const lead = before && !before.endsWith("\n\n") ? (before.endsWith("\n") ? "\n" : "\n\n") : "";
    setForm((f) => ({ ...f, body: `${before}${lead}${snippet}\n\n${f.body.slice(end)}`.replace(/\n{3,}/g, "\n\n") }));
  }

  if (state === "loading") return <p className="adm-empty">جارٍ تحميل المقال…</p>;
  if (state === "error") return <div className="adm-banner adm-banner--err" role="alert">{loadError}</div>;

  const published = status === "published";
  const authorOptions = authors.some((a) => a.author_id === form.author) || !form.author ? authors : [...authors, { author_id: form.author, name: form.author, bio: null, avatar_url: null, social_url: null, status: "active" }];

  return (
    <div className="adm-editor">
      <div className="adm-pagehead">
        <div>
          <h1>{isNew ? "مقال جديد" : form.title || "تعديل المقال"}</h1>
          <p className="adm-sub">
            {status && <span className={`adm-badge adm-badge--${status}`}>{STATUS_LABEL[status]}</span>}
            {loaded && <span>النسخة {loaded.rev} · آخر تحديث {fmtDateTime(loaded.updated_at)}</span>}
            {isNew && <span>سيُحفظ كمسودة ما لم تنشره.</span>}
          </p>
        </div>
        <div className="adm-actions">
          {published && <a className="adm-btn adm-btn--ghost" href={`/football/${loaded?.slug}`} target="_blank" rel="noreferrer">فتح في الموقع</a>}
          <button type="button" className="adm-btn adm-btn--ghost" disabled={busy} onClick={() => void submit("update", published ? "تم حفظ التعديلات" : "تم حفظ المسودة")}>
            {published ? "حفظ التعديلات" : "حفظ كمسودة"}
          </button>
          {published ? (
            <button type="button" className="adm-btn adm-btn--ghost" disabled={busy || dirty} title={dirty ? "احفظ تعديلاتك أولاً" : undefined} onClick={() => void submit("unpublish", "تم إلغاء النشر")}>إلغاء النشر</button>
          ) : (
            <button type="button" className="adm-btn adm-btn--primary" disabled={busy} onClick={() => void submit("publish", "تم نشر المقال")}>نشر</button>
          )}
        </div>
      </div>

      {notice && <div className={`adm-banner adm-banner--${notice.kind}`} role={notice.kind === "err" ? "alert" : "status"}>{notice.text}</div>}
      {dirty && !notice && <div className="adm-banner adm-banner--warn" role="status">لديك تعديلات غير محفوظة.</div>}

      <div className="adm-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "edit"} className={tab === "edit" ? "is-on" : ""} onClick={() => setTab("edit")}>التحرير</button>
        <button type="button" role="tab" aria-selected={tab === "preview"} className={tab === "preview" ? "is-on" : ""} onClick={() => setTab("preview")}>المعاينة</button>
      </div>

      <div className="adm-editor__grid">
        <div className={tab === "edit" ? "adm-card adm-form" : "adm-card adm-form is-hidden"}>
          <Field label="العنوان" error={err("title")} count={`${form.title.trim().length}/${limits.title[1]}`}>
            <input value={form.title} onChange={set("title")} maxLength={limits.title[1] + 40} />
          </Field>
          <div className="adm-row">
            <Field label="الرابط (slug)" error={err("slug")} hint="لاتينية صغيرة، مثل: morocco-world-cup-squad">
              <input dir="ltr" value={form.slug} onChange={set("slug")} spellCheck={false} />
            </Field>
            <Field label="التاريخ" error={err("date")}>
              <input type="date" value={form.date} onChange={set("date")} />
            </Field>
          </div>
          {needsSlugConsent && (
            <label className="adm-check">
              <input type="checkbox" checked={allowSlugChange} onChange={(e) => setAllowSlugChange(e.target.checked)} />
              <span>أسمح بتغيير رابط مقال نُشر سابقاً (يُنشأ تحويل 301 من الرابط القديم {loaded?.slug})</span>
            </label>
          )}
          <div className="adm-row">
            <Field label="التصنيف" error={err("category")}>
              <input list="adm-cats" value={form.category} onChange={set("category")} />
              <datalist id="adm-cats">{categories.map((c) => <option key={c} value={c} />)}</datalist>
            </Field>
            <Field label="المؤلف" error={err("author")}>
              <select value={form.author} onChange={set("author")}>
                {authorOptions.map((a) => <option key={a.author_id} value={a.author_id}>{a.name}</option>)}
              </select>
            </Field>
          </div>
          <Field label="المقتطف" error={err("excerpt")} count={`${form.excerpt.trim().length}/${limits.excerpt[1]}`}>
            <textarea rows={3} value={form.excerpt} onChange={set("excerpt")} />
          </Field>
          <div className="adm-row">
            <Field label="صورة الغلاف (رابط)" error={err("cover_image")} hint="https من نطاق معتمد، أو مسار محلي">
              <input dir="ltr" value={form.cover_image} onChange={set("cover_image")} spellCheck={false} />
            </Field>
            <Field label="وصف الصورة" error={err("image_alt")}>
              <input value={form.image_alt} onChange={set("image_alt")} />
            </Field>
          </div>
          <Field label="نص المقال" error={err("body")} count={`${form.body.length}/${limits.body[1]}`}>
            <div className="adm-toolbar">
              <button type="button" onClick={() => insert("## عنوان فرعي")}>عنوان فرعي</button>
              <button type="button" onClick={() => insert("![وصف الصورة](https://)")}>صورة</button>
              <span>فقرة جديدة = سطر فارغ. HTML غير مقبول.</span>
            </div>
            <textarea ref={bodyRef} className="adm-body" rows={16} value={form.body} onChange={set("body")} />
          </Field>
          <Field label="مقالات ذات صلة" error={err("related")} hint={`حتى ${limits.related} روابط (slug) مفصولة بفواصل`}>
            <input dir="ltr" value={form.related} onChange={set("related")} spellCheck={false} />
          </Field>
          <div className="adm-row">
            <Field label="عنوان SEO" error={err("seo_title")} count={`${form.seo_title.length}/${limits.seoTitle}`}>
              <input value={form.seo_title} onChange={set("seo_title")} />
            </Field>
            <Field label="وصف SEO" error={err("seo_description")} count={`${form.seo_description.length}/${limits.seoDescription}`}>
              <input value={form.seo_description} onChange={set("seo_description")} />
            </Field>
          </div>
        </div>

        <div className={tab === "preview" ? "adm-card" : "adm-card adm-preview-wrap"}>
          <Preview form={form} />
        </div>
      </div>

      {!isNew && loaded && (
        <section className="adm-card adm-revs" aria-labelledby="revs-title">
          <h2 id="revs-title">سجل النسخ</h2>
          <p className="adm-sub">الاسترجاع لا يمسح شيئاً: يكتب النسخة القديمة كنسخة جديدة.</p>
          <ul className="adm-list">
            {revisions.map((r) => (
              <li key={r.rev}>
                <span className="adm-list__main"><b>النسخة {r.rev}</b> {actionLabel(r.action)}</span>
                <span className="adm-list__meta">{r.editor ?? "—"} · {fmtDateTime(r.created_at)}</span>
                {r.rev === loaded.rev ? <span className="adm-badge adm-badge--published">الحالية</span> : <button type="button" className="adm-link" onClick={() => void openRevision(r.rev)}>عرض</button>}
              </li>
            ))}
          </ul>
          {revView && (
            <div className="adm-revview">
              <h3>النسخة {revView.rev}: {revView.snapshot?.title}</h3>
              <p className="adm-sub">الحالة {revView.snapshot?.status ? STATUS_LABEL[revView.snapshot.status] : "—"} · {revView.snapshot?.body?.length ?? 0} حرفاً في النص</p>
              <div className="adm-actions">
                <button type="button" className="adm-btn adm-btn--primary" disabled={busy || dirty} onClick={() => void restore(revView.rev)}>استرجاع هذه النسخة</button>
                <button type="button" className="adm-btn adm-btn--ghost" onClick={() => setRevView(null)}>إغلاق</button>
              </div>
              {dirty && <p className="adm-field__hint">احفظ تعديلاتك الحالية أو تجاهلها قبل الاسترجاع.</p>}
            </div>
          )}
        </section>
      )}

      {!isNew && loaded && (
        <section className="adm-card adm-danger" aria-labelledby="danger-title">
          <h2 id="danger-title">حذف المقال</h2>
          <p className="adm-sub">حذف ناعم: يختفي من الموقع وتبقى نسخه محفوظة.</p>
          {!deleting ? (
            <button type="button" className="adm-btn adm-btn--danger" onClick={() => setDeleting(true)}>حذف المقال</button>
          ) : (
            <div className="adm-confirm">
              <label className="adm-field">
                <span className="adm-field__label">اكتب الرابط <code dir="ltr">{loaded.slug}</code> للتأكيد</span>
                <input dir="ltr" value={confirmSlug} onChange={(e) => setConfirmSlug(e.target.value)} />
              </label>
              <div className="adm-actions">
                <button type="button" className="adm-btn adm-btn--danger" disabled={busy || confirmSlug.trim() !== loaded.slug} onClick={() => void remove()}>تأكيد الحذف</button>
                <button type="button" className="adm-btn adm-btn--ghost" onClick={() => { setDeleting(false); setConfirmSlug(""); }}>تراجع</button>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
