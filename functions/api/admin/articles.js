// GET /api/admin/articles — قائمة المقالات، أو مقال واحد بـ ?id= (مع ?rev= لعرض نسخة سابقة).
import { handleAdminRead } from "../../_lib/admin.js";
export const onRequest = ({ request, env }) => handleAdminRead(request, env, "articles");
