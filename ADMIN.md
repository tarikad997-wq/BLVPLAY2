# لوحة إدارة BLV Play

المسار: `/admin` (غير مفهرس، ومحجوب في robots.txt وبترويسة `X-Robots-Tag` عبر `public/_headers`).

## ما تفعله اللوحة
- **لوحة التحكم:** أعداد المقالات حسب الحالة، آخر المقالات، آخر العمليات.
- **المقالات:** بحث وتصفية، إنشاء وتعديل (مسودة / نشر / إلغاء نشر)، معاينة فورية، حذف ناعم بتأكيد الـ slug.
- **سجل النسخ:** عرض النسخ السابقة والاسترجاع (يكتب نسخة جديدة ولا يمسح التاريخ).
- **سجل المزامنة** و**المؤلفون** (عرض).

الكتابة تمر عبر منطق `/api/sync` و`/api/rollback` نفسه (نفس التحقق: رفض HTML، حدود الأطوال، قائمة مضيفي الصور،
التزامن المتفائل `base_rev`، المراجعات، تحويلات 301). لا يوجد منطق كتابة مكرّر.

## كيف تُحمى
1. **Cloudflare Access** يحجب `/admin*` و`/api/admin/*` قبل وصول الطلب.
2. الخادم يتحقق بنفسه من رمز `Cf-Access-Jwt-Assertion` (توقيع RS256 من مفاتيح فريقك، والمُصدِر، و`aud`، والصلاحية).
   ترويسة البريد وحدها **لا تُقبل**.
3. البريد الموثَّق يجب أن يكون في `ALLOWED_EDITORS`.
4. الكتابة: نفس الأصل فقط + ترويسة `x-blv-admin` + `application/json` (حماية CSRF)، وحد الحجم 512KB.
5. يوقّع الخادم الطلب داخلياً بـ `SYNC_SECRET`؛ السر لا يصل المتصفح أبداً.

## الإعداد (بعد موافقتك؛ لم يُنفَّذ شيء منه)
1. ربط قاعدة D1 باسم `DB` وتطبيق `migrations/0001_init.sql`.
2. متغيرات/أسرار Pages: `SYNC_SECRET` (32+ حرفاً) و`ALLOWED_EDITORS` و`ALLOWED_IMAGE_HOSTS`.
3. Cloudflare Zero Trust → Access → Applications → Self-hosted:
   النطاق `blvplay.site` والمسارات `/admin*` و`/api/admin/*`، سياسة Allow لبريد المحررين.
4. أضف `ACCESS_TEAM_DOMAIN` (مثل `myteam.cloudflareaccess.com`) و`ACCESS_AUD` (Application Audience Tag من صفحة التطبيق).

## التطوير المحلي
```
npm run build
echo 'SYNC_SECRET=<32+ chars>'  >  .dev.vars
echo 'ALLOWED_EDITORS=you@example.com' >> .dev.vars
echo 'ADMIN_DEV_EMAIL=you@example.com' >> .dev.vars
npm run db:migrate:local
npx wrangler pages dev dist
```
`ADMIN_DEV_EMAIL` لا يعمل إلا على `localhost`. لا ترفع `.dev.vars` (إضافته إلى `.gitignore` بانتظار موافقتك).

## ما لا تشمله اللوحة بعد
- استيراد الـ 22 مقالاً المدمجة إلى D1 (تبقى `ARTICLES` المصدر الإنتاجي حتى المرحلة B2).
- إدارة المؤلفين (إضافة/تعديل) ورفع الصور (الصور روابط URL بلا R2).
- ظهور ما تحفظه اللوحة على الموقع العام يتطلب B2 (لقطة D1 عند البناء).

## الاختبارات
`npm run test:b1` — 99 اختباراً، منها 12 جديدة لـ Access والقراءة والكتابة وCSRF.
