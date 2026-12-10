import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ARTICLES } from "../../data/articles";
import { Link, usePathname } from "../../lib/router";
import { useMeta } from "../../lib/useMeta";
import { ArticleEditor, STATUS_LABEL, actionLabel, fmtDateTime } from "./ArticleEditor";
import { api, describeError, needsSetup, type ArticleRow, type Author, type LogEntry, type Session, type Status } from "./api";
import "../../styles/admin.css";

const NAV = [
  { to: "/admin", label: "لوحة التحكم", exact: true },
  { to: "/admin/articles", label: "المقالات" },
  { to: "/admin/log", label: "سجل المزامنة" },
  { to: "/admin/authors", label: "المؤلفون" },
];

function useLoad<T>(load: () => Promise<T>, enabled: boolean) {
  const [state, setState] = useState<{ data: T | null; error: unknown; loading: boolean }>({ data: null, error: null, loading: enabled });
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    load().then((data) => alive && setState({ data, error: null, loading: false })).catch((error) => alive && setState({ data: null, error, loading: false }));
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);
  return state;
}

function SetupGuide() {
  return (
    <section className="adm-card adm-setup" aria-labelledby="setup-title">
      <h2 id="setup-title">ما يلزم لتشغيل اللوحة</h2>
      <ol>
        <li>ربط قاعدة D1 باسم <code>DB</code> من إعدادات Pages ثم تطبيق <code>migrations/0001_init.sql</code>.</li>
        <li>إضافة متغيرات الخادم: <code>SYNC_SECRET</code> و<code>ALLOWED_EDITORS</code> و<code>ALLOWED_IMAGE_HOSTS</code>.</li>
        <li>إنشاء تطبيق Cloudflare Access يحمي <code>/admin*</code> و<code>/api/admin/*</code>، ثم إضافة <code>ACCESS_TEAM_DOMAIN</code> و<code>ACCESS_AUD</code>.</li>
      </ol>
      <p className="adm-sub">التفاصيل في ملف ADMIN.md. المقالات المدمجة في الكود تبقى هي المصدر الإنتاجي حتى تُنفَّذ المرحلة B2.</p>
    </section>
  );
}

function StatusBadge({ status }: { status: Status }) {
  return <span className={`adm-badge adm-badge--${status}`}>{STATUS_LABEL[status]}</span>;
}

function Problem({ error }: { error: unknown }) {
  return (
    <>
      <div className="adm-banner adm-banner--err" role="alert">{describeError(error)}</div>
      {needsSetup(error) && <SetupGuide />}
    </>
  );
}

function Dashboard({ session }: { session: Session }) {
  const list = useLoad(api.articles, session.database);
  const log = useLoad(api.log, session.database);
  const counts = useMemo(() => {
    const m: Record<string, number> = { published: 0, draft: 0, unpublished: 0 };
    for (const c of list.data?.counts ?? []) if (c.status in m) m[c.status] = c.n;
    return m;
  }, [list.data]);

  return (
    <>
      <div className="adm-pagehead"><div><h1>لوحة التحكم</h1><p className="adm-sub">مرحباً {session.email}</p></div>
        <div className="adm-actions"><Link to="/admin/articles/new" className="adm-btn adm-btn--primary">مقال جديد</Link></div></div>
      {!session.database && <Problem error={{ code: "database_not_configured" }} />}
      {session.database && (
        <>
          <div className="adm-stats">
            {(["published", "draft", "unpublished"] as const).map((s) => (
              <div key={s} className="adm-stat"><b>{list.loading ? "…" : counts[s]}</b><span>{STATUS_LABEL[s]}</span></div>
            ))}
            <div className="adm-stat"><b>{ARTICLES.length}</b><span>مقالات مدمجة في الكود</span></div>
          </div>
          <div className="adm-twocol">
            <section className="adm-card"><h2>آخر المقالات تحديثاً</h2>
              {list.error ? <Problem error={list.error} /> : (list.data?.articles.length ?? 0) === 0 && !list.loading
                ? <p className="adm-empty">لا مقالات في قاعدة البيانات بعد. أنشئ أول مقال.</p>
                : <ul className="adm-list">{list.data?.articles.slice(0, 5).map((a) => (
                  <li key={a.id}><Link to={`/admin/articles/${a.id}`} className="adm-list__main">{a.title}</Link><StatusBadge status={a.status} /></li>))}</ul>}
            </section>
            <section className="adm-card"><h2>آخر العمليات</h2>
              {log.error ? <Problem error={log.error} /> : (log.data?.entries.length ?? 0) === 0 && !log.loading
                ? <p className="adm-empty">لا عمليات مسجّلة بعد.</p>
                : <ul className="adm-list">{log.data?.entries.slice(0, 5).map((e) => (
                  <li key={e.sync_id}><span className="adm-list__main">{actionLabel(e.action)} · {e.slug ?? "—"}</span><span className="adm-list__meta">{fmtDateTime(e.created_at)}</span><ResultBadge result={e.result} /></li>))}</ul>}
            </section>
          </div>
        </>
      )}
    </>
  );
}

const RESULT_LABEL: Record<string, string> = { ok: "تم", unchanged: "بلا تغيير", conflict: "تعارض", rejected: "مرفوض", error: "خطأ" };
const ResultBadge = ({ result }: { result: string }) => <span className={`adm-badge adm-badge--r-${result}`}>{RESULT_LABEL[result] ?? result}</span>;

function Articles({ session, problem }: { session: Session | null; problem: unknown }) {
  const live = session?.database === true;
  const list = useLoad(api.articles, live);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<Status | "all">("all");
  const rows: ArticleRow[] = list.data?.articles ?? [];
  const shown = rows.filter((a) => (status === "all" || a.status === status) && (!q.trim() || `${a.title} ${a.slug} ${a.category}`.toLowerCase().includes(q.trim().toLowerCase())));

  return (
    <>
      <div className="adm-pagehead"><div><h1>المقالات</h1><p className="adm-sub">{live ? `${rows.length} مقالاً في قاعدة البيانات` : "عرض للقراءة فقط"}</p></div>
        {live && <div className="adm-actions"><Link to="/admin/articles/new" className="adm-btn adm-btn--primary">مقال جديد</Link></div>}</div>
      {problem != null && <Problem error={problem} />}
      {list.error != null && <Problem error={list.error} />}
      {live && (
        <>
          <div className="adm-filters">
            <input type="search" aria-label="بحث في المقالات" placeholder="ابحث بالعنوان أو الرابط أو التصنيف" value={q} onChange={(e) => setQ(e.target.value)} />
            <div className="adm-chips" role="group" aria-label="تصفية بالحالة">
              {(["all", "published", "draft", "unpublished"] as const).map((s) => (
                <button key={s} type="button" className={status === s ? "is-on" : ""} aria-pressed={status === s} onClick={() => setStatus(s)}>{s === "all" ? "الكل" : STATUS_LABEL[s]}</button>))}
            </div>
          </div>
          {list.loading ? <p className="adm-empty">جارٍ التحميل…</p> : shown.length === 0 ? (
            <p className="adm-empty">{rows.length === 0 ? "لا مقالات بعد. أنشئ أول مقال." : "لا نتائج مطابقة."}</p>
          ) : (
            <div className="adm-card adm-tablewrap"><table className="adm-table">
              <thead><tr><th>العنوان</th><th>التصنيف</th><th>الحالة</th><th>النسخة</th><th>آخر تحديث</th></tr></thead>
              <tbody>{shown.map((a) => (
                <tr key={a.id}><td><Link to={`/admin/articles/${a.id}`} className="adm-rowlink">{a.title}</Link><small dir="ltr">{a.slug}</small></td>
                  <td>{a.category}</td><td><StatusBadge status={a.status} /></td><td>{a.rev}</td><td>{fmtDateTime(a.updated_at)}</td></tr>))}</tbody>
            </table></div>
          )}
        </>
      )}
      {!live && (
        <section className="adm-card">
          <h2>المقالات المدمجة في الكود ({ARTICLES.length})</h2>
          <p className="adm-sub">هذه هي المنشورة حالياً على الموقع. تصبح قابلة للتحرير من اللوحة بعد ربط D1 واستيرادها.</p>
          <ul className="adm-list">{[...ARTICLES].sort((a, b) => b.date.localeCompare(a.date)).map((a) => (
            <li key={a.slug}><a className="adm-list__main" href={`/football/${a.slug}`} target="_blank" rel="noreferrer">{a.title}</a><span className="adm-list__meta">{a.category} · {a.date}</span></li>))}</ul>
        </section>
      )}
    </>
  );
}

function LogView() {
  const log = useLoad(api.log, true);
  const rows: LogEntry[] = log.data?.entries ?? [];
  return (
    <>
      <div className="adm-pagehead"><div><h1>سجل المزامنة</h1><p className="adm-sub">آخر 100 عملية على المقالات.</p></div></div>
      {log.error != null && <Problem error={log.error} />}
      {log.loading ? <p className="adm-empty">جارٍ التحميل…</p> : rows.length === 0 && !log.error ? <p className="adm-empty">لا عمليات مسجّلة بعد.</p> : (
        <div className="adm-card adm-tablewrap"><table className="adm-table">
          <thead><tr><th>الوقت</th><th>العملية</th><th>المقال</th><th>المحرر</th><th>النتيجة</th><th>التفاصيل</th></tr></thead>
          <tbody>{rows.map((e) => (
            <tr key={e.sync_id}><td>{fmtDateTime(e.created_at)}</td><td>{actionLabel(e.action)}</td><td dir="ltr">{e.slug ?? "—"}</td><td dir="ltr">{e.editor ?? "—"}</td>
              <td><ResultBadge result={e.result} /></td><td>{e.message ?? ""}</td></tr>))}</tbody>
        </table></div>
      )}
    </>
  );
}

function Authors() {
  const res = useLoad(api.authors, true);
  const rows: Author[] = res.data?.authors ?? [];
  return (
    <>
      <div className="adm-pagehead"><div><h1>المؤلفون</h1><p className="adm-sub">الكاتب الافتراضي BLV Play. الإضافة والتعديل يتمّان حالياً عبر قاعدة البيانات.</p></div></div>
      {res.error != null && <Problem error={res.error} />}
      {res.loading ? <p className="adm-empty">جارٍ التحميل…</p> : (
        <div className="adm-card"><ul className="adm-list">{rows.map((a) => (
          <li key={a.author_id}><span className="adm-list__main">{a.name}</span><span className="adm-list__meta" dir="ltr">{a.author_id}</span><span className={`adm-badge adm-badge--${a.status === "active" ? "published" : "unpublished"}`}>{a.status === "active" ? "نشط" : "غير نشط"}</span></li>))}</ul></div>
      )}
    </>
  );
}

function EditorRoute({ id, session }: { id: string | null; session: Session }) {
  const authors = useLoad(api.authors, session.database);
  const list = useLoad(api.articles, session.database);
  if (!session.database) return <Problem error={{ code: "database_not_configured" }} />;
  if (authors.loading || list.loading) return <p className="adm-empty">جارٍ التحميل…</p>;
  const failed = authors.error ?? list.error;
  if (failed) return <Problem error={failed} />;
  return <ArticleEditor key={id ?? "new"} id={id} authors={authors.data?.authors ?? []} categories={list.data?.categories ?? []} limits={session.limits} email={session.email} />;
}

function Shell({ children, email }: { children: ReactNode; email?: string }) {
  const pathname = usePathname().replace(/\/+$/, "") || "/";
  return (
    <div className="adm" dir="rtl">
      <a href="#adm-main" className="skip-link">تخطي إلى المحتوى</a>
      <aside className="adm-side">
        <Link to="/admin" className="adm-brand" aria-label="BLV Play — لوحة الإدارة"><img src="/logo.webp" alt="" width={79} height={40} /><span>لوحة الإدارة</span></Link>
        <nav aria-label="أقسام اللوحة">
          {NAV.map((n) => {
            const on = n.exact ? pathname === n.to : pathname === n.to || pathname.startsWith(`${n.to}/`);
            return <Link key={n.to} to={n.to} className={on ? "is-on" : ""} aria-current={on ? "page" : undefined}>{n.label}</Link>;
          })}
          <a href="/" className="adm-side__out">العودة إلى الموقع</a>
        </nav>
        {email && <p className="adm-side__user" dir="ltr">{email}</p>}
      </aside>
      <main id="adm-main" className="adm-main">{children}</main>
    </div>
  );
}

export function AdminApp() {
  useMeta("لوحة الإدارة", "لوحة إدارة محتوى BLV Play.", { noindex: true });
  const pathname = usePathname().replace(/\/+$/, "") || "/";
  const [session, setSession] = useState<Session | null>(null);
  const [problem, setProblem] = useState<unknown>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    api.session().then(setSession).catch(setProblem).finally(() => setReady(true));
  }, []);

  const editMatch = /^\/admin\/articles\/([^/]+)$/.exec(pathname);
  let view: ReactNode;
  if (!ready) view = <p className="adm-empty">جارٍ التحقق من الدخول…</p>;
  else if (pathname === "/admin/articles") view = <Articles session={session} problem={problem} />;
  else if (!session) view = <Problem error={problem} />;
  else if (pathname === "/admin") view = <Dashboard session={session} />;
  else if (pathname === "/admin/log") view = <LogView />;
  else if (pathname === "/admin/authors") view = <Authors />;
  else if (pathname === "/admin/articles/new") view = <EditorRoute id={null} session={session} />;
  else if (editMatch) view = <EditorRoute id={editMatch[1]} session={session} />;
  else view = <p className="adm-empty">الصفحة غير موجودة.</p>;

  return <Shell email={session?.email}>{view}</Shell>;
}
