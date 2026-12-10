# BLV Play — Google Sheets → D1 (B3)

يحفظ المقالات في D1 عبر `/api/sync` الموقّعة. **لا ينشر الموقع**: بعد المزامنة يلزم تصدير لقطة (`npm run snapshot:export`) ثم بناء جديد.

## التركيب
1. أنشئ Google Sheet. من **الإضافات ← Apps Script** أنشئ ملفين بنفس المحتوى: `Core.gs` و`Code.gs`.
2. أعد تحميل الورقة، ثم قائمة **BLV Play ← إنشاء القالب** (لا يغيّر ورقة موجودة).
3. **ضبط الإعدادات**: عنوان `https://blvplay.site/api/sync` والسر `SYNC_SECRET` (نفس قيمة Cloudflare، 32+ حرفاً ASCII). يُحفظ في Script Properties لا في الورقة.
4. في Cloudflare (أنت تضبطه): `ALLOWED_EDITORS` = بريدك/بريدات المحررين، و`ALLOWED_IMAGE_HOSTS` إن استعملت صوراً https.

## الأعمدة
- **إدخال:** `action, id, slug, title, category, excerpt, author, date, cover_image, image_alt, body, related, seo_title, seo_description, allow_slug_change, confirm_slug`.
- **تكتبها الأداة:** `rev, status, last_sync, result, message` (محمية بتحذير).
- `action`: `update` (مسودة/تعديل)، `publish`، `unpublish`، `delete` (يتطلب `confirm_slug` = slug).
- `id` يُولَّد تلقائياً للصف الجديد ويُكتب في الورقة؛ لا تغيّره.
- `date`: `YYYY-MM-DD`. `body`: `## عنوان` ثم فقرات، وصورة داخلية `![وصف](رابط)`.
- `related`: slugs مفصولة بفاصلة، **ويجب أن تكون موجودة في D1** (الخادم يرفض غير الموجودة).

## الاستعمال
حدّد الصفوف ← **معاينة** (فحص محلي بلا إرسال) ← **مزامنة**. إعادة المحاولة بعد انقطاع آمنة (نفس `request_id` لنفس الدفعة ≤ 6 ساعات). `conflict` يعني تعديل أحدث في D1: راجع ثم حدّث `rev`.

## ملاحظات
- المحرر يؤخذ من حسابك في Google لا من خلية. حد 100 صف للتشغيل و20 عنصراً للطلب.
- تغيير slug مقال منشور يحتاج `allow_slug_change`.
- التحقق المحلي مرآة لقواعد الخادم؛ الخادم هو المرجع.
