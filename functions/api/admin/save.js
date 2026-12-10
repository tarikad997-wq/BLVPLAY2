// POST /api/admin/save — حفظ/نشر/إلغاء نشر/حذف ناعم عبر منطق المزامنة نفسه.
import { handleAdminWrite } from "../../_lib/admin.js";
export const onRequest = ({ request, env }) => handleAdminWrite(request, env, "sync");
