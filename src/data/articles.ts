import { resolveContent, type ArticleRedirect } from "../../scripts/lib/content-core.mjs";
import { MOROCCO_ARTICLES } from "./moroccoArticles";

/** صورة داخل public. الأبعاد اختيارية، الافتراضي 1600×900 (16:9). */
export interface ArticleImage {
  /** مثل "/articles/my-slug/cover.webp" */
  src: string;
  /** وصف حقيقي للصورة لقارئات الشاشة ومحركات البحث. */
  alt: string;
  /** سطر صغير تحت الصورة (مصدر أو توضيح). اختياري. */
  caption?: string;
  width?: number;
  height?: number;
}

export interface Article {
  slug: string;
  title: string;
  excerpt: string;
  /** ISO date the guide was written. */
  date: string;
  category: string;
  /** صورة الغلاف: تظهر في البطاقة وأعلى المقال. إن غابت يُرسم غلاف تلقائي. */
  image?: ArticleImage;
  /** Sections: heading + paragraphs (+ صورة اختيارية بعد العنوان). */
  sections: readonly {
    heading: string;
    paragraphs: readonly string[];
    image?: ArticleImage;
  }[];
  related: readonly string[];
}

/** التصنيفات الرياضية الرسمية الخمسة. أدلة الاستخدام خارجها عمداً. */
export const ARTICLE_CATEGORIES = [
  "المنتخب المغربي",
  "الأندية المغربية",
  "المحترفون المغاربة",
  "المسابقات الإفريقية",
  "تاريخ وتحليلات",
] as const;

/** تصنيف أدلة استخدام المنصة (ليس تصنيفاً رياضياً). */
export const GUIDE_CATEGORY = "دليل الاستخدام";

const GUIDE_ARTICLES: readonly Article[] = [
  {
    slug: "how-to-record-football-challenge-video",
    title: "كيف تصوّر فيديو تحدي كرة قدم عمودي ناجح",
    excerpt: "خطوات عملية لتسجيل تحدٍّ بصوتك وصورتك على الهاتف وإخراج فيديو جاهز لـ Reels وTikTok وShorts.",
    date: "2026-10-11",
    category: "دليل الاستخدام",
    sections: [
      {
        heading: "جهّز المكان والصوت قبل الضغط على التسجيل",
        paragraphs: [
          "أهم عنصرين في فيديو التحدي هما الصوت والإضاءة. اختر مكاناً هادئاً، وقف قرب النافذة أو مصدر ضوء أمامك لا خلفك، وأبعد الهاتف قليلاً حتى يظهر وجهك دون أن يغطي بطاقات اللاعبين في أسفل الشاشة.",
          "في BLV Play يُسجَّل الميكروفون مع الصورة، لذلك لا ترفع صوتك بشكل مبالغ فيه: تحدّث بنبرة طبيعية وواضحة، فالتعليق الصادق على الاختيارات هو ما يجعل المشاهد يكمل الفيديو."
        ]
      },
      {
        heading: "اقرأ التحدي قبل البدء",
        paragraphs: [
          "قبل التصوير تعرض المنصة تعليمات التحدي. خذ نصف دقيقة لتفكر في اختياراتك: من سيكون الأول في الترتيب؟ ما حجتك في مواجهة لاعب ضد لاعب؟ التردد الطويل أمام الكاميرا يضيّع إيقاع الفيديو، أما الاختيار الواثق مع جملة قصيرة تبرره فيعطيك مقطعاً أقوى.",
          "بعد الضغط على «ابدأ التسجيل» يظهر عدّ تنازلي من 3 ثوانٍ، فاستغله لتعديل وضعية الهاتف."
        ]
      },
      {
        heading: "اجعل الفيديو قصيراً ومباشراً",
        paragraphs: [
          "الفيديوهات العمودية القصيرة تُشاهد على الهاتف في ثوانٍ. تحدّي ترتيب 5 لاعبين يناسب فيديو حوالي دقيقة، أما مواجهة الفريقين بـ12 جولة فيحتاج إلى إيقاع أسرع: جملة واحدة لكل جولة تكفي.",
          "إذا لم يعجبك الناتج، اضغط «إعادة التصوير» من شاشة المعاينة وسجّل من جديد دون أن تخسر شيئاً."
        ]
      },
      {
        heading: "احفظ الفيديو وشاركه",
        paragraphs: [
          "من شاشة المعاينة اضغط «حفظ الفيديو». على الهواتف التي تدعم المشاركة ستفتح قائمة المشاركة مباشرة، وإلا يُنزَّل الملف إلى جهازك لتنشره من تطبيق المنصة التي تريدها. الفيديو لا يُرفع إلى أي خادم لدينا، لذلك احفظه قبل مغادرة الصفحة."
        ]
      }
    ],
    related: ["play-without-camera-guide", "build-your-best-xi-433"]
  },
  {
    slug: "play-without-camera-guide",
    title: "العب تحديات كرة القدم دون كاميرا: دليل وضع المشجع",
    excerpt: "كيف تستمتع بالتحديات وتشارك نتيجتك كصورة، دون تشغيل الكاميرا ولا الميكروفون ولا إنشاء حساب.",
    date: "2026-10-11",
    category: "دليل الاستخدام",
    sections: [
      {
        heading: "لمن هذا الوضع؟",
        paragraphs: [
          "ليس كل مشجع يريد أن يصوّر نفسه. وضع المشجع في BLV Play مخصص لمن يريد أن يلعب التحدي ويختار لاعبيه ويرى نتيجته فقط، دون أن تُطلب منه الكاميرا أو الميكروفون أو أي حساب."
        ]
      },
      {
        heading: "كيف تبدأ",
        paragraphs: [
          "اضغط «ابدأ اللعب» ثم اختر أحد التحديات المتاحة: ترتيب أفضل 5 لاعبين، أو مواجهة بطل 2025 ضد بطل 2026، أو بناء تشكيلة 4-3-3. في كل تحدٍّ يظهر السؤال بوضوح مع شريط تقدم يريك كم بقي لك.",
          "يمكنك في ترتيب اللاعبين وفي بناء التشكيلة أن تتراجع عن آخر اختيار أو أن تستبدل لاعباً قبل إنهاء التحدي."
        ]
      },
      {
        heading: "بطاقة النتيجة",
        paragraphs: [
          "عند انتهاء التحدي تحصل على بطاقة نتيجة تعرض اختياراتك. يمكنك تنزيلها كصورة أو مشاركتها أو نسخ نصها وإرسالها لأصدقائك لمقارنة اختياراتهم باختياراتك."
        ]
      }
    ],
    related: ["how-to-record-football-challenge-video", "build-your-best-xi-433"]
  },
 
];

/** مقالات الكرة المغربية أولاً، ثم أدلة استخدام المنصة. هذا هو المصدر الاحتياطي المضمون. */
const TS_ARTICLES: readonly Article[] = [...MOROCCO_ARTICLES, ...GUIDE_ARTICLES];

/**
 * لقطة المحتوى وقت البناء. الملف يولّده scripts/content-prepare.mjs (أول خطوة في npm run build)
 * ولا يحتوي إلا على لقطة اجتازت التحقق؛ وإن غاب (مثلاً npm run dev بلا تحضير) يعمل الاحتياط.
 * import.meta.glob يعيد {} حين لا يوجد الملف، فلا ينكسر الاستيراد.
 */
const generatedFiles = import.meta.glob("./generated/articles.snapshot.json", {
  eager: true,
  import: "default",
});

function pickContent(): {
  articles: readonly Article[];
  redirects: readonly ArticleRedirect[];
} {
  try {
    const generated = Object.values(generatedFiles)[0] ?? null;
    const resolved = resolveContent(TS_ARTICLES, generated);
    return { articles: resolved.articles, redirects: resolved.redirects };
  } catch {
    // أي خطأ: مقالات TypeScript فقط وبلا تحويلات (لا تُستعمل تحويلات غير موثوقة).
    return { articles: TS_ARTICLES, redirects: [] };
  }
}

const CONTENT = pickContent();

/** القائمة المعتمدة للواجهة وprerender: TypeScript مدموجاً مع لقطة سليمة إن وُجدت. */
export const ARTICLES: readonly Article[] = CONTENT.articles;

/**
 * تحويلات الروابط القديمة (بعد تغيير slug)، مسوّاة إلى الوجهة النهائية ومتحقق منها.
 * فارغة عند غياب اللقطة أو فشل التحقق منها. يستهلكها prerender لتوليد dist/_redirects.
 */
export const ARTICLE_REDIRECTS: readonly ArticleRedirect[] = CONTENT.redirects;

export function getArticle(slug: string): Article | undefined {
  return ARTICLES.find((a) => a.slug === slug);
}